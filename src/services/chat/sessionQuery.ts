/**
 * AI 会话查询（游标分页 ≤200）：
 * - 表面消息 = 当前可见路径上的全部消息（按追加序 seq 稳定全序）；
 * - 每次最多 200 条，返回 nextCursor/prevCursor/hasMore/total；
 * - 游标类型：计数/序号 `seq:<n>`、ID `id:<messageId>`（经 messageIndex 解析为 seq）、
 *   时间 `time:<since>:<until>:<lastCreatedAt>:<lastSeq>`（按 (createdAt,seq) 续读）；
 * - 返回体按 UTF-8 字节自适应 ≤8192 字节且游标完整（不依赖注册表截断）。
 * - 遍历按块回溯（path.ts），不加载整会话。
 */
import * as db from './db.js'
import { iterateVisiblePathBackwards } from './path.js'
import type { Session } from './types.js'

export const QUERY_MAX_LIMIT = 200
export const QUERY_DEFAULT_LIMIT = 50
export const QUERY_MAX_BYTES = 8 * 1024
const QUERY_SAFETY_MARGIN = 64

type CursorScope = { scopeMin?: number; scopeMax?: number }
export type QueryCursor = CursorScope &
  (
    | { kind: 'seq'; seq: number; reverse?: boolean }
    | { kind: 'id'; messageId: string; reverse?: boolean }
    | {
        kind: 'time'
        since: number | null
        until: number | null
        lastCreatedAt: number
        lastSeq: number
        reverse?: boolean
      }
  )

export const encodeSeqCursor = (seq: number): string => `seq:${seq}`
export const encodeIdCursor = (messageId: string): string => `id:${messageId}`
export const encodeTimeCursor = (
  since: number | null,
  until: number | null,
  lastCreatedAt: number,
  lastSeq: number
): string => `time:${since ?? ''}:${until ?? ''}:${lastCreatedAt}:${lastSeq}`

/** 反向游标前缀：prevCursor = `r:` + 边界消息的常规游标；携带方向与时间过滤条件，自包含。 */
const REVERSE_PREFIX = 'r:'

export const encodeReverseCursor = (baseCursor: string): string => `${REVERSE_PREFIX}${baseCursor}`

export const decodeCursor = (raw: string): QueryCursor | null => {
  const reverse = raw.startsWith(REVERSE_PREFIX)
  const rawBody = reverse ? raw.slice(REVERSE_PREFIX.length) : raw
  // 游标范围后缀 `~scopeMin:scopeMax`（锚点查询时携带原始范围，续读 total/prev 不漂移）。
  let body = rawBody
  let scope: CursorScope = {}
  const scopeMark = rawBody.lastIndexOf('~')
  if (scopeMark >= 0) {
    const parts = rawBody.slice(scopeMark + 1).split(':')
    if (parts.length !== 2) {
      return null
    }
    const scopeMin = Number(parts[0])
    const scopeMax = Number(parts[1])
    if (!Number.isInteger(scopeMin) || !Number.isInteger(scopeMax) || scopeMin < 1 || scopeMax < 1) {
      return null
    }
    scope = { scopeMin, scopeMax }
    body = rawBody.slice(0, scopeMark)
  }
  const mark = <T extends QueryCursor>(cursor: T): T =>
    reverse ? { ...cursor, ...scope, reverse: true } : { ...cursor, ...scope }
  if (body.startsWith('seq:')) {
    const seq = Number(body.slice(4))
    return Number.isInteger(seq) && seq >= 0 ? mark({ kind: 'seq', seq }) : null
  }
  if (body.startsWith('id:')) {
    const messageId = body.slice(3).trim()
    return messageId ? mark({ kind: 'id', messageId }) : null
  }
  if (body.startsWith('time:')) {
    const parts = body.split(':')
    if (parts.length !== 5) {
      return null
    }
    const parse = (value: string): number | null => {
      if (value === '') {
        return null
      }
      const num = Number(value)
      return Number.isFinite(num) ? num : Number.NaN
    }
    const since = parse(parts[1] as string)
    const until = parse(parts[2] as string)
    const lastCreatedAt = parse(parts[3] as string)
    const lastSeq = Number(parts[4])
    if (
      Number.isNaN(since) ||
      Number.isNaN(until) ||
      lastCreatedAt === null ||
      Number.isNaN(lastCreatedAt) ||
      !Number.isInteger(lastSeq) ||
      lastSeq < 0
    ) {
      return null
    }
    return mark({ kind: 'time', since, until, lastCreatedAt, lastSeq })
  }
  return null
}

export type QueryInput = {
  sessionId: string
  limit?: number
  cursor?: string
  afterSeq?: number
  beforeSeq?: number
  afterId?: string
  beforeId?: string
  since?: number
  until?: number
  order?: 'asc' | 'desc'
}

export type QueryMessage = {
  seq: number
  id: string
  role: 'user' | 'assistant'
  createdAt: number
  chars: number
  preview: string
}

export type QueryResult = {
  sessionId: string
  order: 'asc' | 'desc'
  total: number
  returned: number
  hasMore: boolean
  nextCursor: string | null
  prevCursor: string | null
  messages: QueryMessage[]
}

export class SessionQueryError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'SessionQueryError'
    this.code = code
  }
}

const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length

/** 消息纯文本（用于预览/全文字符数；不含搜索服务端细节）。 */
export const messagePlainText = (message: db.StoredMessage): string => {
  if (message.role === 'user') {
    if (message.content) {
      return message.content
    }
    const notice = message.notice
    if (!notice) {
      return ''
    }
    const name = notice.name || notice.title || ''
    const desc = notice.description || notice.text || ''
    return `[事件 ${notice.appName || notice.app || 'app'}] ${name}｜${desc}${notice.command ? `\n[指令] ${notice.command}` : ''}`
  }
  return message.blocks
    .flatMap((block) => {
      if (block.type === 'text') {
        return [block.text]
      }
      if (block.type === 'thinking') {
        return [block.thinking]
      }
      if (block.type === 'tool_use') {
        return [`[工具 ${block.name}] ${block.result ?? ''}`]
      }
      if (block.type === 'server_tool_use') {
        return [`[搜索] ${block.input.queries.join(' ')}`]
      }
      if (block.type === 'web_search_tool_result') {
        return [
          block.content
            .map((item) =>
              item.type === 'web_search_result'
                ? `${item.title} ${item.url}`
                : item.error_code
            )
            .join('\n'),
        ]
      }
      return []
    })
    .join('\n')
}

type QueryState = {
  order: 'asc' | 'desc'
  /** 总范围（锚点范围，不含 cursor 续读偏移）：total 统计用，不随续读缩减（P2-2） */
  scopeMinSeq: number
  scopeMaxSeq: number
  /** 迭代范围（含 cursor 续读偏移） */
  minSeq: number
  maxSeq: number
  since: number | null
  until: number | null
  /** 时间游标续读：asc 用 after 复合键，desc/reverse 用 before 复合键 */
  timeAfter: { createdAt: number; seq: number } | null
  timeBefore: { createdAt: number; seq: number } | null
  /** 反向游标（prevCursor 带 r: 前缀）：翻向上一页（同输出顺序的相邻页）。 */
  reverse: boolean
  limit: number
}

export type QueryDeps = {
  getSummary: (sessionId: string) => Promise<db.StoredSessionSummary | undefined>
  getMessageIndex: (sessionId: string, messageId: string) => Promise<db.MessageIndexEntry | undefined>
}

const defaultDeps: QueryDeps = {
  getSummary: db.getStoredSummary,
  getMessageIndex: db.getMessageIndexEntry,
}

const resolveAnchor = async (
  input: QueryInput,
  order: 'asc' | 'desc',
  deps: QueryDeps
): Promise<QueryState> => {
  const limit = input.limit ?? QUERY_DEFAULT_LIMIT
  if (!Number.isInteger(limit) || limit < 1 || limit > QUERY_MAX_LIMIT) {
    throw new SessionQueryError('E_VALIDATION', `limit 必须是 1..${QUERY_MAX_LIMIT} 的整数`)
  }
  const anchors = [
    input.afterSeq !== undefined ? 'afterSeq' : null,
    input.beforeSeq !== undefined ? 'beforeSeq' : null,
    input.afterId ? 'afterId' : null,
    input.beforeId ? 'beforeId' : null,
  ].filter((item): item is string => item !== null)
  if (input.cursor && anchors.length > 0) {
    throw new SessionQueryError('E_VALIDATION', 'cursor 与锚点参数不能同时使用')
  }
  if (anchors.length > 1) {
    throw new SessionQueryError('E_VALIDATION', `锚点参数互斥：${anchors.join('/')}`)
  }
  if (input.since !== undefined && (!Number.isFinite(input.since) || input.since < 0)) {
    throw new SessionQueryError('E_VALIDATION', 'since 必须是非负时间戳')
  }
  if (input.until !== undefined && (!Number.isFinite(input.until) || input.until < 0)) {
    throw new SessionQueryError('E_VALIDATION', 'until 必须是非负时间戳')
  }
  const state: QueryState = {
    order,
    scopeMinSeq: 1,
    scopeMaxSeq: Number.MAX_SAFE_INTEGER,
    minSeq: 1,
    maxSeq: Number.MAX_SAFE_INTEGER,
    since: input.since ?? null,
    until: input.until ?? null,
    timeAfter: null,
    timeBefore: null,
    reverse: false,
    limit,
  }
  // 非 cursor 锚点：既影响总范围（scope），也影响迭代范围。
  const applyAnchor = (seq: number, before: boolean) => {
    if (before) {
      state.maxSeq = seq - 1
      state.scopeMaxSeq = seq - 1
    } else {
      state.minSeq = seq + 1
      state.scopeMinSeq = seq + 1
    }
  }
  if (input.cursor) {
    const cursor = decodeCursor(input.cursor)
    if (!cursor) {
      throw new SessionQueryError('E_VALIDATION', '游标格式非法')
    }
    if (cursor.scopeMin !== undefined) {
      state.scopeMinSeq = cursor.scopeMin
    }
    if (cursor.scopeMax !== undefined) {
      state.scopeMaxSeq = cursor.scopeMax
    }
    if (cursor.kind === 'seq') {
      state.reverse = cursor.reverse === true
      // 方向：asc 常规游标向下（>seq）；desc 常规游标向上（<seq）；reverse 翻转方向。
      const backwards = (order === 'desc') !== (cursor.reverse === true)
      if (backwards) {
        state.maxSeq = cursor.seq - 1
      } else {
        state.minSeq = cursor.seq + 1
      }
      return state
    }
    if (cursor.kind === 'id') {
      state.reverse = cursor.reverse === true
      const entry = await deps.getMessageIndex(input.sessionId, cursor.messageId)
      if (!entry) {
        throw new SessionQueryError('E_VALIDATION', 'ID 游标对应的消息不存在')
      }
      const backwards = (order === 'desc') !== (cursor.reverse === true)
      if (backwards) {
        state.maxSeq = entry.seq - 1
      } else {
        state.minSeq = entry.seq + 1
      }
      return state
    }
    state.reverse = cursor.reverse === true
    state.since = cursor.since
    state.until = cursor.until
    // 时间游标带 since/until：续读保持同一时间范围；total 仍为范围总数（不含 timeAfter/timeBefore）。
    const key = { createdAt: cursor.lastCreatedAt, seq: cursor.lastSeq }
    const backwards = (order === 'desc') !== (cursor.reverse === true)
    if (backwards) {
      state.timeBefore = key
    } else {
      state.timeAfter = key
    }
    return state
  }
  if (input.afterSeq !== undefined) {
    applyAnchor(input.afterSeq, false)
  } else if (input.beforeSeq !== undefined) {
    applyAnchor(input.beforeSeq, true)
  } else if (input.afterId) {
    const entry = await deps.getMessageIndex(input.sessionId, input.afterId)
    if (!entry) {
      throw new SessionQueryError('E_VALIDATION', 'afterId 对应的消息不存在')
    }
    applyAnchor(entry.seq, false)
  } else if (input.beforeId) {
    const entry = await deps.getMessageIndex(input.sessionId, input.beforeId)
    if (!entry) {
      throw new SessionQueryError('E_VALIDATION', 'beforeId 对应的消息不存在')
    }
    applyAnchor(entry.seq, true)
  }
  return state
}

const matchesTime = (message: db.StoredMessage, state: QueryState): boolean => {
  if (state.since !== null && message.createdAt < state.since) {
    return false
  }
  if (state.until !== null && message.createdAt > state.until) {
    return false
  }
  if (state.timeAfter) {
    const { createdAt, seq } = state.timeAfter
    if (message.createdAt < createdAt) {
      return false
    }
    if (message.createdAt === createdAt && message.seq <= seq) {
      return false
    }
  }
  if (state.timeBefore) {
    const { createdAt, seq } = state.timeBefore
    if (message.createdAt > createdAt) {
      return false
    }
    if (message.createdAt === createdAt && message.seq >= seq) {
      return false
    }
  }
  return true
}

const previewOf = (text: string, maxChars: number): string => {
  if (text.length <= maxChars) {
    return text
  }
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`
}

const toQueryMessage = (message: db.StoredMessage, previewChars: number): QueryMessage => {
  const text = messagePlainText(message)
  return {
    seq: message.seq,
    id: message.id,
    role: message.role,
    createdAt: message.createdAt,
    chars: text.length,
    preview: previewOf(text, previewChars),
  }
}

/** 锚点查询范围后缀：非默认范围时随游标携带（total/prev 续读稳定）。 */
const scopeSuffix = (state: QueryState): string =>
  state.scopeMinSeq > 1 || state.scopeMaxSeq < Number.MAX_SAFE_INTEGER
    ? `~${state.scopeMinSeq}:${state.scopeMaxSeq}`
    : ''

/** 消息 → 常规游标（next 方向）：ID 优先，时间范围下用 time 复合游标。 */
const cursorForMessage = (state: QueryState, message: QueryMessage): string => {
  if (state.since !== null || state.until !== null || state.timeAfter || state.timeBefore) {
    return `${encodeTimeCursor(state.since, state.until, message.createdAt, message.seq)}${scopeSuffix(state)}`
  }
  if (message.id) {
    return `${encodeIdCursor(message.id)}${scopeSuffix(state)}`
  }
  return `${encodeSeqCursor(message.seq)}${scopeSuffix(state)}`
}

/** 消息 → 反向游标（prev 方向）：`r:` 前缀 + 同类型游标，含时间过滤条件，自包含。 */
const reverseCursorForMessage = (state: QueryState, message: QueryMessage): string =>
  encodeReverseCursor(cursorForMessage(state, message))

/** 构造返回对象（不含字节裁剪），游标由边界消息与方向推导。 */
const buildResult = (
  base: {
    sessionId: string
    order: 'asc' | 'desc'
  },
  page: db.StoredMessage[],
  count: number,
  previewChars: number,
  state: QueryState,
  flags: { hasMore: boolean; hasPrev: boolean; total: number }
): QueryResult => {
  const messages = page.slice(0, count).map((message) => toQueryMessage(message, previewChars))
  const first = messages[0]
  const last = messages[messages.length - 1]
  const nextCursor = flags.hasMore && last ? cursorForMessage(state, last) : null
  const prevCursor = flags.hasPrev && first ? reverseCursorForMessage(state, first) : null
  return {
    sessionId: base.sessionId,
    order: base.order,
    total: flags.total,
    returned: messages.length,
    hasMore: flags.hasMore,
    nextCursor,
    prevCursor,
    messages,
  }
}

/** 按「JSON.stringify 后的 UTF-8 字节」预算构造最终响应（P1-4：计入转义膨胀；游标始终完整）。 */
const fitResult = (
  base: { sessionId: string; order: 'asc' | 'desc' },
  page: db.StoredMessage[],
  state: QueryState,
  flags: { hasMoreRaw: boolean; hasPrevRaw: boolean; total: number }
): QueryResult => {
  const budget = QUERY_MAX_BYTES - QUERY_SAFETY_MARGIN
  let count = page.length
  let previewChars = 240
  const build = (): { result: QueryResult; bytes: number } => {
    const hasMore = flags.hasMoreRaw || count < page.length
    const result = buildResult(base, page, count, previewChars, state, {
      hasMore,
      hasPrev: flags.hasPrevRaw,
      total: flags.total,
    })
    return { result, bytes: utf8Bytes(JSON.stringify(result)) }
  }
  let built = build()
  while (built.bytes > budget && previewChars > 16) {
    previewChars = Math.max(16, Math.floor(previewChars * 0.7))
    built = build()
  }
  while (built.bytes > budget && count > 1) {
    count = Math.max(1, Math.floor(count * 0.8))
    built = build()
  }
  if (built.bytes > budget && page[0]) {
    const only = page[0]
    const full = messagePlainText(only)
    const skeletonHasMore = flags.hasMoreRaw || page.length > 1
    const skeleton: QueryResult = {
      sessionId: base.sessionId,
      order: base.order,
      total: flags.total,
      returned: 1,
      hasMore: skeletonHasMore,
      nextCursor: null,
      prevCursor: null,
      messages: [
        {
          seq: only.seq,
          id: only.id,
          role: only.role,
          createdAt: only.createdAt,
          chars: full.length,
          preview: '',
        },
      ],
    }
    const msg = skeleton.messages[0] as QueryMessage
    if (skeletonHasMore) {
      skeleton.nextCursor = cursorForMessage(state, msg)
    }
    if (flags.hasPrevRaw) {
      skeleton.prevCursor = reverseCursorForMessage(state, msg)
    }
    // 以最终 JSON 序列化字节为准，循环裁剪 preview（计入引号/反斜杠转义膨胀）。
    const roomForPreview = () => budget - utf8Bytes(JSON.stringify(skeleton)) - 0
    let preview = ''
    for (const char of full) {
      msg.preview = preview + char
      if (utf8Bytes(JSON.stringify(skeleton)) > budget) {
        msg.preview = preview
        break
      }
      preview += char
    }
    void roomForPreview
    built = { result: skeleton, bytes: utf8Bytes(JSON.stringify(skeleton)) }
  }
  return built.result
}

/**
 * 查询指定会话的表面消息（当前可见路径）。每次最多 200 条；返回自包含游标。
 * 不加载整会话：按需从 leaf 回溯，只保留至多 limit+1 条（有界内存），total 只计数。
 * total 定义：锚点/时间范围（不含 cursor 续读偏移）内的可见路径消息总数（P2-2 不随续读缩减）。
 */
export const querySessionMessages = async (
  input: QueryInput,
  deps: QueryDeps = defaultDeps
): Promise<QueryResult> => {
  const summary = await deps.getSummary(input.sessionId)
  if (!summary) {
    throw new SessionQueryError('SESSION_NOT_FOUND', '会话不存在')
  }
  const order = input.order === 'desc' ? 'desc' : 'asc'
  const empty: QueryResult = {
    sessionId: input.sessionId,
    order,
    total: 0,
    returned: 0,
    hasMore: false,
    nextCursor: null,
    prevCursor: null,
    messages: [],
  }
  if (summary.lastSeq <= 0 || summary.totalMessages <= 0) {
    return empty
  }
  const state = await resolveAnchor(input, order, deps)
  const toSeq = Math.min(summary.lastSeq, state.maxSeq)
  const fromSeq = Math.max(1, state.minSeq)
  const scopeToSeq = Math.min(summary.lastSeq, state.scopeMaxSeq)
  const scopeFromSeq = Math.max(1, state.scopeMinSeq)
  if (toSeq < fromSeq || scopeToSeq < scopeFromSeq) {
    return empty
  }
  const window: db.StoredMessage[] = []
  let total = 0
  let matched = 0
  let scopeForward = false
  let scopeLower = false
  // total 统计状态：去掉 timeAfter/timeBefore（续读偏移），保留 since/until 与 scope 范围。
  const totalState: QueryState = { ...state, timeAfter: null, timeBefore: null }
  const timeKeyOf = (message: db.StoredMessage): { createdAt: number; seq: number } => ({
    createdAt: message.createdAt,
    seq: message.seq,
  })
  const inTimeRange = (message: db.StoredMessage): boolean =>
    (state.since === null || message.createdAt >= state.since) &&
    (state.until === null || message.createdAt <= state.until)
  for await (const message of iterateVisiblePathBackwards(
    input.sessionId,
    summary.leafMessageId,
    scopeFromSeq
  )) {
    if (message.seq > scopeToSeq) {
      continue
    }
    const scopeMatch = matchesTime(message, totalState)
    if (scopeMatch) {
      total += 1
      // 反向游标页面的 next/prev 存在性：scope 内、与时间过滤兼容、位于当前迭代范围之外。
      if (inTimeRange(message)) {
        if (state.reverse && order === 'asc') {
          if (message.seq > toSeq) {
            scopeForward = true
          } else if (state.timeBefore) {
            const key = state.timeBefore
            const mKey = timeKeyOf(message)
            if (mKey.createdAt > key.createdAt || (mKey.createdAt === key.createdAt && mKey.seq > key.seq)) {
              scopeForward = true
            }
          }
        }
        if (state.reverse && order === 'desc') {
          if (message.seq < fromSeq) {
            scopeLower = true
          } else if (state.timeAfter) {
            const key = state.timeAfter
            const mKey = timeKeyOf(message)
            if (mKey.createdAt < key.createdAt || (mKey.createdAt === key.createdAt && mKey.seq < key.seq)) {
              scopeLower = true
            }
          }
        }
      }
    }
    if (message.seq > toSeq || message.seq < fromSeq) {
      continue
    }
    if (!matchesTime(message, state)) {
      continue
    }
    matched += 1
    if (state.reverse) {
      // 反向游标：始终沿回溯顺序取「最靠近当前页边界」的 limit+1 条（seq 最大一侧）。
      if (window.length < state.limit + 1) {
        window.push(message)
      }
      continue
    }
    if (order === 'desc') {
      if (window.length <= state.limit) {
        window.push(message)
      }
    } else {
      window.push(message)
      if (window.length > state.limit + 1) {
        window.shift()
      }
    }
  }
  let page: db.StoredMessage[]
  let hasMoreRaw: boolean
  let hasPrevRaw: boolean
  if (state.reverse) {
    if (order === 'asc') {
      hasPrevRaw = matched > state.limit
      hasMoreRaw = scopeForward
      page = [...window.slice(0, state.limit)].reverse()
    } else {
      hasPrevRaw = matched > state.limit
      hasMoreRaw = scopeLower
      page = window.slice(-state.limit)
    }
  } else if (order === 'desc') {
    hasMoreRaw = matched > state.limit
    page = window.slice(0, state.limit)
    // desc：prev = 向 seq 更大方向翻页（上一页）；时间游标或迭代上界被 cursor/锚点收窄时可用。
    hasPrevRaw = state.timeAfter !== null || state.timeBefore !== null || toSeq < scopeToSeq
  } else {
    const asc = [...window].reverse()
    hasMoreRaw = asc.length > state.limit
    page = hasMoreRaw ? asc.slice(0, state.limit) : asc
    // asc：prev = 向 seq 更小方向翻页（上一页）；时间游标或迭代下界被 cursor/锚点抬高时可用。
    hasPrevRaw = state.timeAfter !== null || state.timeBefore !== null || fromSeq > scopeFromSeq
  }
  return fitResult(
    { sessionId: input.sessionId, order },
    page,
    state,
    { hasMoreRaw, hasPrevRaw, total }
  )
}

export type MessageGetInput = {
  sessionId: string
  messageId?: string
  seq?: number
}

export type MessageGetResult = {
  sessionId: string
  seq: number
  id: string
  role: 'user' | 'assistant'
  createdAt: number
  status?: string
  chars: number
  text: string
  truncated: boolean
  attachments?: { name: string; size: number; isImage: boolean; mimeType: string }[]
  toolCalls?: { name: string; status: string; chars: number }[]
}

export const getSessionMessage = async (
  input: MessageGetInput,
  deps: QueryDeps = defaultDeps
): Promise<MessageGetResult> => {
  const summary = await deps.getSummary(input.sessionId)
  if (!summary) {
    throw new SessionQueryError('SESSION_NOT_FOUND', '会话不存在')
  }
  if (
    !input.messageId &&
    (input.seq === undefined || !Number.isInteger(input.seq) || input.seq < 1)
  ) {
    throw new SessionQueryError('E_VALIDATION', '需要 messageId 或合法的 seq')
  }
  let message: db.StoredMessage | undefined
  if (input.messageId) {
    const entry = await deps.getMessageIndex(input.sessionId, input.messageId)
    if (!entry) {
      throw new SessionQueryError('MESSAGE_NOT_FOUND', '消息不存在')
    }
    const chunk = await db.getChunk(input.sessionId, entry.chunkIndex)
    message = chunk?.messages.find((item) => item.id === input.messageId)
  } else {
    const seq = input.seq as number
    if (seq > summary.lastSeq) {
      throw new SessionQueryError('MESSAGE_NOT_FOUND', '消息不存在')
    }
    const chunk = await db.getChunk(input.sessionId, Math.floor((seq - 1) / 32))
    message = chunk?.messages.find((item) => item.seq === seq)
  }
  if (!message) {
    throw new SessionQueryError('MESSAGE_NOT_FOUND', '消息不存在')
  }
  const full = messagePlainText(message)
  // 完整结构化结果（附件/工具调用等字段始终保留；仅裁剪 text）。
  const result: MessageGetResult = {
    sessionId: input.sessionId,
    seq: message.seq,
    id: message.id,
    role: message.role,
    createdAt: message.createdAt,
    chars: full.length,
    text: full,
    truncated: false,
  }
  if (message.role === 'user' && message.files.length > 0) {
    result.attachments = message.files.map((file) => ({
      name: file.name,
      size: file.size,
      isImage: file.isImage,
      mimeType: file.mimeType,
    }))
  }
  if (message.role === 'assistant') {
    result.status = message.status
    const tools = message.blocks.filter((block) => block.type === 'tool_use')
    if (tools.length > 0) {
      result.toolCalls = tools.map((block) => ({
        name: block.name,
        status: block.status,
        chars: (block.result ?? '').length,
      }))
    }
  }
  // P1-4：以最终 JSON.stringify 的 UTF-8 字节为准（计入引号/反斜杠/换行转义膨胀），
  // 保证注册表不触发 8KB 截断、结构化字段（sessionId/seq/id/text/truncated/attachments/toolCalls）完整保留。
  const budget = QUERY_MAX_BYTES
  const suffix = '…（内容过长已截断）'
  if (utf8Bytes(JSON.stringify(result)) > budget) {
    result.truncated = true
    // 二分查找最大可行 text（含截断后缀）；序列化字节作判据。
    let lo = 0
    let hi = full.length
    let best = ''
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2)
      result.text = mid >= full.length ? full : `${full.slice(0, mid)}${suffix}`
      if (utf8Bytes(JSON.stringify(result)) <= budget) {
        best = result.text
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    result.text = best
  }
  return result
}

export type { Session }
