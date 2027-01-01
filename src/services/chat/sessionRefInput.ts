/**
 * 输入框 `#` 会话补全纯逻辑（2027-01-01 chat-session-refs-router S3）。
 *
 * 触发语法（不依赖 DOM/React，Node 可测）：
 * - 从光标向前找最近的 `#`，`#` 到光标之间只能是查询词（不能含空白）；
 * - `#` 必须位于行首或紧挨空白（空格/制表/换行等），`abc#`、`(#` 不触发；
 * - 光标必须在 `#` 之后（紧接 `#` 之后或查询词末尾），光标在 `#` 前不触发；
 * - fenced code block（``` / ~~~ 行奇偶）与行内反引号未闭合内不触发；
 * - 查询词长度上限 64。
 *
 * 选中候选后把 `[start, caret)` 替换为 `[#TITLE](#ID)` 并在后方保留一个空格，
 * 光标置于引用 + 空格之后；标题转义 `]` 并把换行折成空格，空标题用调用方兜底文案。
 *
 * 标题转义与 `[#TITLE](#ID)` 格式统一来自 `sessionRefFormat.ts`（S1/S2/S3 共用单源）。
 */
import { formatSessionRef } from './sessionRefFormat.js'

export type SessionCompletionTrigger = {
  /** `#` 在原文中的下标 */
  start: number
  /** 光标位置（替换区间右端，不含） */
  end: number
  /** `#` 到光标之间的查询词 */
  query: string
}

export type SessionCompletionCandidate = {
  id: string
  /** 空串表示无标题，调用方显示「新对话」 */
  title: string
}

export type SessionCompletionSource = {
  id: string
  title?: string | null
  updatedAt: number
}

export const MAX_SESSION_COMPLETION_QUERY_LENGTH = 64
export const MAX_SESSION_COMPLETION_CANDIDATES = 8

const isBoundaryWhitespace = (char: string): boolean => /\s/.test(char)

const lineStartAt = (text: string, index: number): number => {
  const newline = text.lastIndexOf('\n', index - 1)
  return newline < 0 ? 0 : newline + 1
}

/** 从 text 开头到 `#` 所在行之前，统计行首 ``` / ~~~ 围栏的奇偶（奇数为围栏内）。 */
const isInsideFencedCode = (text: string, start: number): boolean => {
  const lineStart = lineStartAt(text, start)
  if (lineStart === 0) {
    return false
  }
  let fenceLines = 0
  for (const line of text.slice(0, lineStart).split('\n')) {
    const trimmed = line.trimStart()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      fenceLines += 1
    }
  }
  return fenceLines % 2 === 1
}

/** 简单可靠判定：`#` 之前同一行内反引号未闭合则视为行内 code。 */
const isInsideInlineCode = (text: string, start: number): boolean => {
  const lineStart = lineStartAt(text, start)
  const before = text.slice(lineStart, start)
  const ticks = before.match(/`/g)?.length ?? 0
  return ticks % 2 === 1
}

/**
 * 判断光标处是否处于 `#` 会话补全触发状态。
 * 返回 `{ start, end: caret, query: text.slice(start + 1, caret) }`，不满足返回 null。
 */
export const findSessionCompletionTrigger = (
  text: string,
  caret: number
): SessionCompletionTrigger | null => {
  if (typeof text !== 'string' || !Number.isInteger(caret)) {
    return null
  }
  if (caret <= 0 || caret > text.length) {
    return null
  }
  let start = -1
  for (let index = caret - 1; index >= 0; index -= 1) {
    const char = text[index]
    if (char === '#') {
      start = index
      break
    }
    if (isBoundaryWhitespace(char)) {
      return null
    }
  }
  if (start < 0 || caret <= start) {
    return null
  }
  // `#` 前必须是行首或空白；`abc#`、`(#`、`a#b` 等非空白前缀不触发。
  if (start > 0 && !isBoundaryWhitespace(text[start - 1])) {
    return null
  }
  const query = text.slice(start + 1, caret)
  if (query.length > MAX_SESSION_COMPLETION_QUERY_LENGTH || /\s/.test(query)) {
    return null
  }
  // 光标必须紧接 `#` 之后，或位于查询词末尾；停在查询词中间（下一个字符仍非空白）不触发。
  if (caret !== start + 1 && caret < text.length && !isBoundaryWhitespace(text[caret])) {
    return null
  }
  if (isInsideFencedCode(text, start) || isInsideInlineCode(text, start)) {
    return null
  }
  return { start, end: caret, query }
}

/**
 * 按标题/id 子串过滤会话候选（大小写不敏感、trim 查询），按 updatedAt 降序，最多 8 条。
 */
export const filterSessionCandidates = (
  sessions: ReadonlyArray<SessionCompletionSource>,
  query: string
): SessionCompletionCandidate[] => {
  const needle = query.trim().toLowerCase()
  return sessions
    .filter((session) => {
      if (!needle) {
        return true
      }
      const title = (session.title ?? '').toLowerCase()
      return title.includes(needle) || session.id.toLowerCase().includes(needle)
    })
    .slice()
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, MAX_SESSION_COMPLETION_CANDIDATES)
    .map((session) => ({ id: session.id, title: session.title ?? '' }))
}

/** 会话引用标题转义（单源：sessionRefFormat.ts）。 */
export { escapeSessionRefTitle } from './sessionRefFormat.js'

/** 生成引用 token `[#TITLE](#ID)`；空标题使用 fallbackTitle。 */
export const formatSessionRefToken = (
  session: { id: string; title?: string | null },
  fallbackTitle: string
): string => {
  const rawTitle = (session.title ?? '').trim()
  return formatSessionRef({ id: session.id, title: rawTitle || fallbackTitle })
}

/**
 * 把 `[trigger.start, trigger.end)`（即 `#查询词`）替换为 `[#TITLE](#ID)` 并补一个空格，
 * 光标置于引用 + 空格之后；原文后方已紧跟空白（空格/制表/全角空格）时不重复补空格。
 */
export const applySessionCompletion = (
  text: string,
  trigger: SessionCompletionTrigger,
  session: { id: string; title?: string | null },
  fallbackTitle: string
): { text: string; caret: number } => {
  const start = Math.max(0, Math.min(trigger.start, text.length))
  const end = Math.max(start, Math.min(trigger.end, text.length))
  const prefix = text.slice(0, start)
  const suffix = text.slice(end)
  const token = formatSessionRefToken(session, fallbackTitle)
  const existingGap = suffix.match(/^([ \t\u3000])/)
  const gap = existingGap ? existingGap[1] : ' '
  const rest = existingGap ? suffix.slice(1) : suffix
  return {
    text: `${prefix}${token}${gap}${rest}`,
    caret: prefix.length + token.length + gap.length,
  }
}
