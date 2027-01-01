/**
 * 会话引用格式与纯函数解析（不依赖 React/DOM，可 Node 直接导入）。
 *
 * 引用语法：`[#TITLE](#SESSION_ID)`
 * - URL 为 `#<sessionId>`（sessionId 为非空、不含空白、至多 256 字符的字符串）；
 * - 链接文本以 `#` 开头，去掉前导 `#` 即标题；标题在格式串里以数字实体（`&#NN;`）转义
 *   行内 Markdown 语法字符（见 sessionRefFormat.escapeSessionRefTitle），
 *   Markdown AST 路径由解析器解码，纯文本路径用 unescapeSessionRefTitle 解码；
 * - 是否存在由 resolver 决定：命中渲染芯片，未命中回退为标题纯文本（不产生死链）。
 */
export const SESSION_REF_URL_PREFIX = '#'

/** 会话 id 长度上限（与解析/复制格式共享） */
export const SESSION_REF_ID_MAX_LENGTH = 256

/** 引用标题转义与 `[#TITLE](#ID)` 格式单源：src/services/chat/sessionRefFormat.ts（S1/S2/S3 共用）。 */
export { escapeSessionRefTitle, formatSessionRef } from '../chat/sessionRefFormat.js'

/**
 * 纯文本路径还原标题：把 `&#NN;` 数字实体解码回原字符（与 escapeSessionRefTitle 互逆）。
 * 仅解码 escapeSessionRefTitle 产生的可打印 ASCII（32..126）；超出范围/非十进制实体（如 `&#99999999;`、
 * `&#0;`、`&#x41;`）原样保留，绝不抛异常（渲染期对任意用户消息文本调用，抛错会令整棵 React 根卸载白屏）。
 */
export const unescapeSessionRefTitle = (title: string): string =>
  title.replace(/&#(\d{1,7});/g, (match, code: string) => {
    const codePoint = Number(code)
    return Number.isInteger(codePoint) && codePoint >= 32 && codePoint <= 126
      ? String.fromCodePoint(codePoint)
      : match
  })

export type SessionRefInfo = { id: string; title: string }


/** sessionId 形态校验：非空、无空白、长度不超过 256。 */
export const isValidSessionRefId = (id: string): boolean =>
  id.length > 0 && id.length <= SESSION_REF_ID_MAX_LENGTH && !/\s/.test(id)

/** URL 形如 `#<sessionId>` 时返回 sessionId，否则 null。 */
export const parseSessionRefUrl = (url: string): string | null => {
  if (!url.startsWith(SESSION_REF_URL_PREFIX)) {
    return null
  }
  const sessionId = url.slice(SESSION_REF_URL_PREFIX.length)
  return isValidSessionRefId(sessionId) ? sessionId : null
}

/**
 * 解析 Markdown 链接节点是否为会话引用：
 * - url 为 `#<sessionId>` 且 id 合法；
 * - 链接文本（子树纯文本，mdast 已解码实体）以 `#` 开头，去掉前导 `#` 即标题。
 * 普通 `#heading` 锚点（文本不以 `#` 开头）与空锚点不会被当作会话引用。
 */
export const parseSessionRefLink = (
  url: string,
  childrenText: string
): { sessionId: string; title: string } | null => {
  const sessionId = parseSessionRefUrl(url)
  if (!sessionId || !childrenText.startsWith(SESSION_REF_URL_PREFIX)) {
    return null
  }
  const title = childrenText.slice(SESSION_REF_URL_PREFIX.length).trim()
  return { sessionId, title }
}

export type SessionRefResolution =
  | { kind: 'chip'; id: string; title: string }
  | { kind: 'text'; text: string }

/**
 * 依据 resolver 判断引用是否指向已存在的本地会话：
 * 命中 → 芯片（标题以当前会话标题为准，缺失时回退引用里的标题）；
 * 未命中 → 纯标题文本（无链接、不跳转）。
 */
export const resolveSessionRef = (
  { sessionId, title }: { sessionId: string; title: string },
  resolve: (id: string) => SessionRefInfo | null | undefined
): SessionRefResolution => {
  const resolved = resolve(sessionId)
  if (resolved) {
    return { kind: 'chip', id: resolved.id || sessionId, title: resolved.title || title }
  }
  return { kind: 'text', text: title || sessionId }
}

export type SessionRefTextSegment =
  | { type: 'text'; text: string }
  | { type: 'ref'; sessionId: string; title: string }

/**
 * 把纯文本按 Markdown 引用 `[#TITLE](#ID)` 分段（用于用户消息气泡等不走 Markdown AST 的场景）。
 * 标题以数字实体（`&#NN;`）转义 Markdown 语法字符，这里用 unescapeSessionRefTitle 解码；
 * 不完整的 `[#` / 非 `#ID` 目标保持原样文本。
 */
export const splitSessionRefs = (text: string): SessionRefTextSegment[] => {
  const segments: SessionRefTextSegment[] = []
  let cursor = 0
  let index = 0
  const flushText = (end: number) => {
    if (end > cursor) {
      segments.push({ type: 'text', text: text.slice(cursor, end) })
    }
  }
  while (index < text.length) {
    const start = text.indexOf('[#', index)
    if (start < 0) {
      break
    }
    // 标题：直到第一个 ]，不跨行（转义字符以 &#NN; 实体表示，标题内不会出现字面 ]）
    let pos = start + 2
    let title = ''
    let closed = false
    while (pos < text.length) {
      const ch = text[pos]
      if (ch === ']') {
        closed = true
        pos += 1
        break
      }
      if (ch === '\n' || ch === '\r') {
        break
      }
      title += ch
      pos += 1
    }
    if (!closed || text[pos] !== '(' || text[pos + 1] !== SESSION_REF_URL_PREFIX) {
      index = start + 2
      continue
    }
    // 目标：#ID)
    let target = pos + 2
    let sessionId = ''
    let valid = false
    while (target < text.length) {
      const ch = text[target]
      if (ch === ')') {
        valid = true
        break
      }
      if (/\s/.test(ch)) {
        break
      }
      sessionId += ch
      target += 1
    }
    if (!valid || !isValidSessionRefId(sessionId)) {
      index = start + 2
      continue
    }
    flushText(start)
    segments.push({ type: 'ref', sessionId, title: unescapeSessionRefTitle(title.trim()) })
    cursor = target + 1
    index = cursor
  }
  flushText(text.length)
  return segments
}

/** splitSessionRefs 的别名（按任务/设计里的命名） */
export const splitSessionRefText = splitSessionRefs
