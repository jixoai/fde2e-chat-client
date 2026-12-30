/**
 * html-validate 适配器（浏览器入口 `html-validate/browser`）。
 *
 * - 在 Worker 中直接 import `html-validate/browser` 可用（无 Node 内置依赖，实测通过）；
 *   入口带 `ajv`/`semver` 等纯 JS 依赖，rspack 打包为 Worker 的按需 chunk。
 * - 校验器常驻复用（模块级惰性创建一次），用官方公开异步入口 `validateString`。
 * - 坐标：html-validate 的 `offset` 是 0-based UTF-16 code unit 偏移，直接用；
 *   `line`/`column` 由统一 LineIndex 从 offset 重算，确保 CRLF / Emoji 一致。
 * - 修复：仅当 `message.fix` 存在且 `autofixCollectEdits` 产出单个连续编辑、且确实改变
 *   原文时提供 fix；多个编辑无法用单段 fix 表达时不提供（不伪造）。
 * - suggestion：取 `message.suggestions[0].message`（html-validate 给出的建议文案）。
 */
import {
  HtmlValidate,
  autofixCollectEdits,
  TextEditKind,
  version as htmlValidateVersion,
  type ConfigData,
  type Message,
  type TextEdit,
} from 'html-validate/browser'
import { mapHtmlValidateSeverity, type RawDiagnostic } from '../diagnostics.js'

/**
 * 针对单文件小程序（AI 生成/编辑的内嵌 HTML）的配置：
 * recommended 为基础，关闭与「内嵌在宿主 iframe 的小程序单文件」冲突的风格类规则
 * （属性引号/大小写/doctype 大小写/自闭合/行尾空白/script type、内联 style 等），
 * 保留结构/嵌套/无效属性/可访问性等真正错误。
 */
export const HTML_VALIDATE_CONFIG: ConfigData = {
  extends: ['html-validate:recommended'],
  rules: {
    'aria-label-misuse': 'off',
    'attr-case': 'off',
    'attr-quotes': 'off',
    'attribute-boolean-style': 'off',
    'attribute-empty-style': 'off',
    'doctype-style': 'off',
    'element-case': 'off',
    'no-implicit-close': 'off',
    'no-inline-style': 'off',
    'no-self-closing': 'off',
    'no-trailing-whitespace': 'off',
    'prefer-tbody': 'off',
    'script-type': 'off',
    'void-style': 'off',
  },
}

let htmlValidateInstance: HtmlValidate | null = null

const getHtmlValidate = (): HtmlValidate => {
  if (htmlValidateInstance === null) {
    htmlValidateInstance = new HtmlValidate(HTML_VALIDATE_CONFIG)
  }
  return htmlValidateInstance
}

const extractSuggestion = (message: Message): string | undefined => {
  if (!message.suggestions || message.suggestions.length === 0) {
    return undefined
  }
  return message.suggestions[0]?.message
}

/** html-validate 的 TextEdit → 单段连续替换 fix；非单段/不改变内容时不提供 */
const editsToFix = (
  edits: readonly TextEdit[],
  sourceLength: number,
  source: string
): RawDiagnostic['fix'] | undefined => {
  if (edits.length !== 1) {
    return undefined
  }
  const [edit] = edits
  if (!edit) {
    return undefined
  }
  const clamp = (value: number): number => Math.max(0, Math.min(Math.trunc(value), sourceLength))
  const offset = clamp(edit.location.offset)
  const size = Math.max(0, Math.min(Math.trunc(edit.location.size), sourceLength - offset))
  if (edit.kind === TextEditKind.Insert) {
    const replacement = edit.insert
    if (replacement === '') {
      return undefined
    }
    return { startOffset: offset, endOffset: offset, replacement }
  }
  if (edit.kind === TextEditKind.Remove) {
    if (size === 0) {
      return undefined
    }
    return { startOffset: offset, endOffset: offset + size, replacement: '' }
  }
  if (edit.kind === TextEditKind.Replace) {
    if (edit.replacement === source.slice(offset, offset + size)) {
      return undefined
    }
    return { startOffset: offset, endOffset: offset + size, replacement: edit.replacement }
  }
  return undefined
}

/** 收集 message.fix 的单段修复（异步，但 html-validate 的 autofix 回调都是同步实现） */
const collectFix = async (
  message: Message,
  sourceLength: number,
  source: string
): Promise<RawDiagnostic['fix']> => {
  if (!message.fix) {
    return undefined
  }
  try {
    const edits = await autofixCollectEdits(message.fix)
    return editsToFix(edits, sourceLength, source)
  } catch {
    // autofix 收集失败不影响诊断本身
    return undefined
  }
}

/**
 * 运行 html-validate 检查整份 HTML，返回原始诊断（坐标为原始 HTML 的 UTF-16 offset）。
 * @param options.includeFixes 是否尝试收集 fix（默认 true）
 */
export const lintHtmlSource = async (
  html: string,
  options: { includeFixes?: boolean } = {}
): Promise<RawDiagnostic[]> => {
  const includeFixes = options.includeFixes !== false
  const validator = getHtmlValidate()
  const report = await validator.validateString(html)
  const messages = report.results[0]?.messages ?? []
  const raw: RawDiagnostic[] = []
  for (const message of messages) {
    const startOffset = Math.max(0, Math.min(Math.trunc(message.offset), html.length))
    const size = Math.max(0, Math.min(Math.trunc(message.size), html.length - startOffset))
    const suggestion = extractSuggestion(message)
    const fix = includeFixes ? await collectFix(message, html.length, html) : undefined
    const diagnostic: RawDiagnostic = {
      source: 'html',
      ruleId: message.ruleId,
      severity: mapHtmlValidateSeverity(message.severity),
      message: message.message,
      startOffset,
      endOffset: startOffset + size,
    }
    if (suggestion !== undefined) {
      diagnostic.suggestion = suggestion
    }
    if (fix !== undefined) {
      diagnostic.fix = fix
    }
    raw.push(diagnostic)
  }
  return raw
}

export const getHtmlValidateVersion = (): string => htmlValidateVersion
