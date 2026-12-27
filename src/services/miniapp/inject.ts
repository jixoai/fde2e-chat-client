/**
 * 单文件 HTML 的静态校验与 bridge 注入。
 *
 * 边界：
 * - 页面在 `sandbox="allow-scripts"`（无 allow-same-origin，opaque origin）iframe 中经 srcdoc 加载；
 * - 网络默认允许 https 外部资源与 data: 内联；相对路径、javascript:/file:/data:text/html、
 *   嵌套 iframe/base/object/embed 与字面量 Worker URL 拒绝；
 * - 移除页面自带 CSP meta（安全边界由外层 sandbox 承担）；
 * - 在 </body> 前注入带版本号的 bridge runtime；同版本幂等。
 */
import { utf8ByteLength } from './utf8.js'
import {
  MAX_HTML_APP_BYTES,
  MINIAPP_RUNTIME_MARKER_BEGIN,
  MINIAPP_RUNTIME_MARKER_END,
  MINIAPP_RUNTIME_SCRIPT_ID,
  MINIAPP_RUNTIME_SOURCE,
  MINIAPP_RUNTIME_VERSION,
} from './runtime.js'

export type HtmlValidationCode =
  | 'EMPTY_FILE'
  | 'NOT_HTML'
  | 'FILE_TOO_LARGE'
  | 'EXTERNAL_RESOURCE'
  | 'UNSAFE_RESOURCE'

export class HtmlValidationError extends Error {
  readonly code: HtmlValidationCode
  readonly detail: string

  constructor(code: HtmlValidationCode, detail: string) {
    super(`${code}: ${detail}`)
    this.name = 'HtmlValidationError'
    this.code = code
    this.detail = detail
  }
}

export type HtmlInjection = {
  injectedHtml: string
  originalHash: string
  injectedHash: string
  runtimeVersion: number
  originalBytes: number
  injectedBytes: number
  changed: boolean
}

const HTTPS_URL = /^https:\/\/[^\s"'<>\\]+$/i
const DANGEROUS_SCHEME = /^(?:javascript|vbscript|file|filesystem):/i
const DANGEROUS_DATA = /^data:\s*(?:text\/html|application\/xhtml\+xml)\b/i
const BARE_SPECIFIER = /^[A-Za-z@][A-Za-z0-9@._~/-]*$/

const isDangerousUrl = (raw: string): boolean => {
  const lower = raw.trim().toLowerCase()
  return DANGEROUS_SCHEME.test(lower) || DANGEROUS_DATA.test(lower)
}

const allowedUrl = (raw: string): boolean => {
  const value = raw.trim()
  if (value === '' || value === '#' || value.startsWith('#')) {return true}
  if (isDangerousUrl(value)) {return false}
  const lower = value.toLowerCase()
  if (lower.startsWith('data:')) {return true}
  if (HTTPS_URL.test(value)) {return true}
  if (lower === 'about:blank' || lower === 'about:srcdoc') {return true}
  return false
}

const allowedModuleSpecifier = (raw: string): boolean => {
  const value = raw.trim()
  if (value === '' || value.startsWith('#')) {return false}
  if (isDangerousUrl(value)) {return false}
  if (allowedUrl(value)) {return true}
  if (!BARE_SPECIFIER.test(value)) {return false}
  return !value.split('/').includes('..') && !value.endsWith('/')
}

const rejectUrl = (raw: string, detail: string): never => {
  throw new HtmlValidationError(isDangerousUrl(raw) ? 'UNSAFE_RESOURCE' : 'EXTERNAL_RESOURCE', detail)
}

const attributesOf = (tag: string): Map<string, string> => {
  const attributes = new Map<string, string>()
  const pattern = /([A-Za-z_:][-A-Za-z0-9_:.]*)(?:\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+)))?/g
  const body = tag.replace(/^<\s*\/?\s*[A-Za-z][^\s/>]*/, '')
  let match: RegExpExecArray | null
  while ((match = pattern.exec(body)) !== null) {
    const name = (match[1] ?? '').toLowerCase()
    const value = match[3] ?? match[4] ?? match[5] ?? ''
    if (!attributes.has(name)) {attributes.set(name, value)}
  }
  return attributes
}

const withoutComments = (html: string): string => html.replace(/<!--[\s\S]*?-->/g, ' ')

const checkCss = (css: string, where: string): void => {
  const importPattern = /@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^)\s;]*))/gi
  let imported: RegExpExecArray | null
  while ((imported = importPattern.exec(css)) !== null) {
    const raw = imported[1] ?? imported[2] ?? imported[3] ?? ''
    if (!allowedUrl(raw)) {
      rejectUrl(raw, `${where} uses @import ${raw.trim().slice(0, 80)}`)
    }
  }
  const pattern = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi
  let match: RegExpExecArray | null
  while ((match = pattern.exec(css)) !== null) {
    const raw = match[1] ?? match[2] ?? match[3] ?? ''
    if (!allowedUrl(raw)) {
      rejectUrl(raw, `${where} uses url(${raw.trim().slice(0, 80)})`)
    }
  }
}

const checkImportMap = (json: string): void => {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    throw new HtmlValidationError('UNSAFE_RESOURCE', 'importmap is not valid JSON')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HtmlValidationError('UNSAFE_RESOURCE', 'importmap is not an object')
  }
  const record = parsed as Record<string, unknown>
  const maps: unknown[] = [record.imports]
  if (record.scopes !== undefined) {
    const scopes = record.scopes
    if (typeof scopes !== 'object' || scopes === null || Array.isArray(scopes)) {
      throw new HtmlValidationError('UNSAFE_RESOURCE', 'importmap scopes are invalid')
    }
    maps.push(...Object.values(scopes as Record<string, unknown>))
  }
  for (const entry of maps) {
    if (entry === undefined) {continue}
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new HtmlValidationError('UNSAFE_RESOURCE', 'importmap section is invalid')
    }
    for (const target of Object.values(entry as Record<string, unknown>)) {
      if (target === null) {continue}
      if (typeof target !== 'string') {
        throw new HtmlValidationError('UNSAFE_RESOURCE', 'importmap target is not a string')
      }
      if (isDangerousUrl(target)) {rejectUrl(target, 'importmap maps to a dangerous URL')}
      if (!HTTPS_URL.test(target.trim())) {
        throw new HtmlValidationError('EXTERNAL_RESOURCE', 'importmap target is not https')
      }
    }
  }
}

const checkScript = (script: string): void => {
  if (/\bimportScripts\s*\(/.test(script)) {
    throw new HtmlValidationError('EXTERNAL_RESOURCE', 'script uses importScripts()')
  }
  if (/\bimport\s*\(/.test(script)) {
    const pattern = /\bimport\s*\(\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`)\s*[,)]/g
    let match: RegExpExecArray | null
    let found = 0
    while ((match = pattern.exec(script)) !== null) {
      found += 1
      const raw = match[1] ?? match[2] ?? match[3] ?? ''
      if (!allowedModuleSpecifier(raw)) {rejectUrl(raw, 'script uses an unsafe dynamic import()')}
    }
    if (found === 0) {
      throw new HtmlValidationError('EXTERNAL_RESOURCE', 'script uses a non-literal dynamic import()')
    }
  }
  const staticImport = /\bimport\s+[^;]{0,400}?\bfrom\s*["']([^"']+)["']/g
  let imported: RegExpExecArray | null
  while ((imported = staticImport.exec(script)) !== null) {
    const raw = imported[1] ?? ''
    if (!allowedModuleSpecifier(raw)) {rejectUrl(raw, 'script uses an unsafe ES module import')}
  }
  if (/\bnew\s+(?:Shared)?Worker\s*\(\s*["'`]/.test(script)) {
    throw new HtmlValidationError('EXTERNAL_RESOURCE', 'script starts a Worker from a URL')
  }
}

const checkSrcset = (value: string): void => {
  for (const part of value.split(',')) {
    const url = part.trim().split(/\s+/)[0] ?? ''
    if (url === '' || url.endsWith('x') || url.endsWith('w')) {continue}
    if (!allowedUrl(url)) {rejectUrl(url, `srcset references ${url.slice(0, 80)}`)}
  }
}

const RESOURCE_ATTRS: Readonly<Record<string, readonly string[]>> = {
  script: ['src'],
  link: ['href'],
  img: ['src', 'srcset'],
  source: ['src', 'srcset'],
  audio: ['src'],
  video: ['src', 'poster'],
  track: ['src'],
  input: ['src'],
  embed: ['src'],
  object: ['data'],
  use: ['href', 'xlink:href'],
  image: ['href', 'xlink:href'],
}

/** 校验 HTML 是否为合法的单文件/网络资源页面。失败抛 HtmlValidationError。 */
export const validateSingleFileHtml = (html: string): void => {
  if (typeof html !== 'string' || html.trim().length === 0) {
    throw new HtmlValidationError('EMPTY_FILE', 'file is empty')
  }
  const bytes = utf8ByteLength(html)
  if (bytes > MAX_HTML_APP_BYTES) {
    throw new HtmlValidationError('FILE_TOO_LARGE', `${bytes} bytes > ${MAX_HTML_APP_BYTES}`)
  }
  const scan = withoutComments(html)
  if (!/<[A-Za-z][^>]*>/.test(scan)) {
    throw new HtmlValidationError('NOT_HTML', 'no HTML tags found')
  }
  if (/<base\b/i.test(scan)) {
    throw new HtmlValidationError('UNSAFE_RESOURCE', 'base element changes relative URL resolution')
  }
  if (/<iframe\b/i.test(scan)) {
    throw new HtmlValidationError('UNSAFE_RESOURCE', 'nested iframe is not a single page')
  }

  const tagPattern = /<([A-Za-z][A-Za-z0-9:-]*)\b([^>]*)>/g
  let tag: RegExpExecArray | null
  while ((tag = tagPattern.exec(scan)) !== null) {
    const name = (tag[1] ?? '').toLowerCase()
    const attributes = attributesOf(tag[0] ?? '')
    const resourceAttrs = RESOURCE_ATTRS[name]
    if (resourceAttrs !== undefined) {
      for (const attr of resourceAttrs) {
        const value = attributes.get(attr)
        if (value === undefined) {continue}
        if (attr === 'srcset') {
          checkSrcset(value)
          continue
        }
        if (!allowedUrl(value)) {
          rejectUrl(value, `<${name} ${attr}="${value.trim().slice(0, 80)}"> is not an allowed URL`)
        }
      }
    }
    if (name === 'script') {
      const src = attributes.get('src')
      if (src !== undefined && !allowedUrl(src)) {
        rejectUrl(src, `script src="${src.slice(0, 80)}" is not allowed`)
      }
    }
    if (name === 'object' || name === 'embed') {
      throw new HtmlValidationError('UNSAFE_RESOURCE', `<${name}> is not allowed`)
    }
    if (name === 'link') {
      const href = attributes.get('href')
      if (href !== undefined && !allowedUrl(href)) {
        rejectUrl(href, `link href="${href.slice(0, 80)}" is not allowed`)
      }
    }
    if (name === 'meta') {
      const httpEquiv = (attributes.get('http-equiv') ?? '').toLowerCase()
      if (httpEquiv === 'refresh') {
        throw new HtmlValidationError('UNSAFE_RESOURCE', 'meta refresh navigates the sandbox')
      }
    }
    const styleAttr = attributes.get('style')
    if (styleAttr !== undefined) {checkCss(styleAttr, 'style attribute')}
  }

  const stylePattern = /<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi
  let style: RegExpExecArray | null
  while ((style = stylePattern.exec(scan)) !== null) {
    const css = style[1]
    if (css !== undefined) {
      checkCss(css, 'style block')
    }
  }

  const scriptPattern = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi
  let script: RegExpExecArray | null
  while ((script = scriptPattern.exec(scan)) !== null) {
    const attributes = attributesOf(`<script ${script[1] ?? ''}>`)
    const src = attributes.get('src')
    if (src !== undefined) {continue}
    const type = (attributes.get('type') ?? '').toLowerCase()
    if (type === 'importmap') {
      checkImportMap(script[2] ?? '')
      continue
    }
    checkScript(script[2] ?? '')
  }
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const INJECTED_BLOCK = new RegExp(
  `<!--\\s*${escapeRegExp(MINIAPP_RUNTIME_MARKER_BEGIN)}[^>]*-->[\\s\\S]*?<!--\\s*${escapeRegExp(MINIAPP_RUNTIME_MARKER_END)}\\s*-->`,
  'gi'
)

const INJECTED_SCRIPT = new RegExp(
  `<script\\b[^>]*\\bid\\s*=\\s*["']${escapeRegExp(MINIAPP_RUNTIME_SCRIPT_ID)}["'][^>]*>[\\s\\S]*?<\\/script\\s*>`,
  'gi'
)

const CURRENT_MARKER = new RegExp(
  `<!--\\s*${escapeRegExp(MINIAPP_RUNTIME_MARKER_BEGIN)}\\s+v${MINIAPP_RUNTIME_VERSION}\\b[^>]*-->`,
  'i'
)

const runtimeScript = (): string => {
  const source = MINIAPP_RUNTIME_SOURCE.replace(/<\/script/gi, '<\\/script')
  return `<script id="${MINIAPP_RUNTIME_SCRIPT_ID}" data-fde2e-version="${MINIAPP_RUNTIME_VERSION}">${source}</script>`
}

const injectionBlock = (): string =>
  [
    '',
    `<!-- ${MINIAPP_RUNTIME_MARKER_BEGIN} v${MINIAPP_RUNTIME_VERSION} -->`,
    runtimeScript(),
    `<!-- ${MINIAPP_RUNTIME_MARKER_END} -->`,
    '',
  ].join('\n')

export const stripInjectedRuntime = (html: string): string =>
  html.replace(INJECTED_BLOCK, '').replace(INJECTED_SCRIPT, '')

export const hasCurrentRuntime = (html: string): boolean =>
  CURRENT_MARKER.test(html) && html.includes(`data-fde2e-version="${MINIAPP_RUNTIME_VERSION}"`)

export const stripPagePolicyMeta = (html: string): string =>
  html
    .replace(/<meta\b[^>]*\bhttp-equiv\s*=\s*["']?\s*content-security-policy\s*["']?[^>]*>/gi, '')
    .replace(/<meta\b[^>]*\bhttp-equiv\s*=\s*["']?\s*refresh\s*["']?[^>]*>/gi, '')

const injectBeforeBodyEnd = (html: string, block: string): string => {
  const lower = html.toLowerCase()
  const bodyEnd = lower.lastIndexOf('</body')
  if (bodyEnd >= 0) {
    const closing = html.indexOf('>', bodyEnd)
    if (closing >= 0) {return html.slice(0, bodyEnd) + `${block}\n` + html.slice(bodyEnd)}
  }
  const htmlEnd = lower.lastIndexOf('</html')
  if (htmlEnd >= 0) {return html.slice(0, htmlEnd) + `${block}\n` + html.slice(htmlEnd)}
  return `${html}${block}\n`
}

/** 本地 sha256（hex）：优先 WebCrypto，不可用（非安全上下文）时回退简单 FNV 摘要。 */
export const hashHtml = async (text: string): Promise<string> => {
  try {
    if (globalThis.crypto?.subtle) {
      const data = new TextEncoder().encode(text)
      const digest = await crypto.subtle.digest('SHA-256', data)
      return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
    }
  } catch {
    // 回退
  }
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `fnv1a-${hash.toString(16).padStart(8, '0')}-${text.length}`
}

/** 校验 + 注入 + 哈希。已注入当前版本时原样返回（changed:false）。 */
export const injectHtmlApp = async (html: string): Promise<HtmlInjection> => {
  validateSingleFileHtml(html)
  const originalHash = await hashHtml(html)
  const originalBytes = utf8ByteLength(html)
  if (hasCurrentRuntime(html)) {
    return {
      injectedHtml: html,
      originalHash,
      injectedHash: originalHash,
      runtimeVersion: MINIAPP_RUNTIME_VERSION,
      originalBytes,
      injectedBytes: originalBytes,
      changed: false,
    }
  }
  const withoutOld = stripInjectedRuntime(html)
  const stripped = stripPagePolicyMeta(withoutOld)
  const injectedHtml = injectBeforeBodyEnd(stripped, injectionBlock())
  return {
    injectedHtml,
    originalHash,
    injectedHash: await hashHtml(injectedHtml),
    runtimeVersion: MINIAPP_RUNTIME_VERSION,
    originalBytes,
    injectedBytes: utf8ByteLength(injectedHtml),
    changed: true,
  }
}

/** 校验失败的人话（UI 直接展示；不含整段 HTML）。 */
export const htmlValidationMessage = (code: HtmlValidationCode): string => {
  switch (code) {
    case 'EMPTY_FILE':
      return '这个文件是空的'
    case 'NOT_HTML':
      return '这不是一个 HTML 文件'
    case 'FILE_TOO_LARGE':
      return '文件太大（单文件上限 4MB）'
    case 'EXTERNAL_RESOURCE':
      return '只允许 https 外链与 data: 内联资源；请移除相对路径或不受支持的 URL'
    case 'UNSAFE_RESOURCE':
      return '文件里有不安全的导航/资源写法（如 javascript:/file:/data:text/html、iframe、base 或外部 Worker），请移除后再导入'
    default:
      return 'HTML 校验失败，请检查文件'
  }
}
