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

export type QueryCursor =
  | { kind: 'seq'; seq: number }
  | { kind: 'id'; messageId: string }
  | {
      kind: 'time'
      since: number | null
      until: number | null
      lastCreatedAt: number
      lastSeq: number
    }

export const encodeSeqCursor = (seq: number): string => `seq:${seq}`
export const encodeIdCursor = (messageId: string): string => `id:${messageId}`
export const encodeTimeCursor = (
  since: number | null,
  until: number | null,
  lastCreatedAt: number,
  lastSeq: number
): string => `time:${since ?? ''}:${until ?? ''}:${lastCreatedAt}:${lastSeq}`

export const decodeCursor = (raw: string): QueryCursor | null => {
  if (raw.startsWith('seq:')) {
    const seq = Number(raw.slice(4))
    return Number.isInteger(seq) && seq >= 0 ? { kind: 'seq', seq } : null
  }
  if (raw.startsWith('id:')) {
    const messageId = raw.slice(3).trim()
    return messageId ? { kind: 'id', messageId } : null
  }
  if (raw.startsWith('time:')) {
    const parts = raw.split(':')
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
    return { kind: 'time', since, until, lastCreatedAt, lastSeq }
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
  minSeq: number
  maxSeq: number
  since: number | null
  until: number | null
  timeAfter: { createdAt: number; seq: number } | null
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
    minSeq: 1,
    maxSeq: Number.MAX_SAFE_INTEGER,
    since: input.since ?? null,
    until: input.until ?? null,
    timeAfter: null,
    limit,
  }
  let exclusiveStartSeq: number | null = null
  let beforeAnchor = false
  if (input.cursor) {
    const cursor = decodeCursor(input.cursor)
    if (!cursor) {
      throw new SessionQueryError('E_VALIDATION', '游标格式非法')
    }
    if (cursor.kind === 'seq') {
      exclusiveStartSeq = cursor.seq
    } else if (cursor.kind === 'id') {
      const entry = await deps.getMessageIndex(input.sessionId, cursor.messageId)
      if (!entry) {
        throw new SessionQueryError('E_VALIDATION', 'ID 游标对应的消息不存在')
      }
      exclusiveStartSeq = entry.seq
    } else {
      state.since = cursor.since
      state.until = cursor.until
      state.timeAfter = { createdAt: cursor.lastCreatedAt, seq: cursor.lastSeq }
      return state
    }
    // 游标自身带有方向语义：asc 游标向下（更大 seq）；desc 游标向上（更小 seq）。
    beforeAnchor = order === 'desc'
  } else if (input.afterSeq !== undefined) {
    exclusiveStartSeq = input.afterSeq
  } else if (input.beforeSeq !== undefined) {
    exclusiveStartSeq = input.beforeSeq
    beforeAnchor = true
  } else if (input.afterId) {
    const entry = await deps.getMessageIndex(input.sessionId, input.afterId)
    if (!entry) {
      throw new SessionQueryError('E_VALIDATION', 'afterId 对应的消息不存在')
    }
    exclusiveStartSeq = entry.seq
  } else if (input.beforeId) {
    const entry = await deps.getMessageIndex(input.sessionId, input.beforeId)
    if (!entry) {
      throw new SessionQueryError('E_VALIDATION', 'beforeId 对应的消息不存在')
    }
    exclusiveStartSeq = entry.seq
    beforeAnchor = true
  }
  if (exclusiveStartSeq !== null) {
    if (beforeAnchor) {
      state.maxSeq = exclusiveStartSeq - 1
    } else {
      state.minSeq = exclusiveStartSeq + 1
    }
  }
  return state
}

const matchesTime = (
  message: db.StoredMessage,
  state: QueryState,
  direction: 'asc' | 'desc'
): boolean => {
  if (state.since !== null && message.createdAt < state.since) {
    return false
  }
  if (state.until !== null && message.createdAt > state.until) {
    return false
  }
  if (state.timeAfter) {
    const { createdAt, seq } = state.timeAfter
    if (direction === 'asc') {
      if (message.createdAt < createdAt) {
        return false
      }
      if (message.createdAt === createdAt && message.seq <= seq) {
        return false
      }
    } else {
      if (message.createdAt > createdAt) {
        return false
      }
      if (message.createdAt === createdAt && message.seq >= seq) {
        return false
      }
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

const cursorForMessage = (state: QueryState, message: QueryMessage): string => {
  if (state.since !== null || state.until !== null || state.timeAfter) {
    return encodeTimeCursor(state.since, state.until, message.createdAt, message.seq)
  }
  if (message.id) {
    return encodeIdCursor(message.id)
  }
  return encodeSeqCursor(message.seq)
}

/** 按字节预算构造最终响应：先压缩 preview，再减少条数（游标始终完整）。 */
const fitResult = (
  base: {
    sessionId: string
    order: 'asc' | 'desc'
    total: number
  },
  page: db.StoredMessage[],
  state: QueryState,
  hasMoreRaw: boolean,
  hasPrevRaw: boolean
): QueryResult => {
  const budget = QUERY_MAX_BYTES - QUERY_SAFETY_MARGIN
  let count = page.length
  let previewChars = 240
  const build = (): { result: QueryResult; bytes: number } => {
    const messages = page.slice(0, count).map((message) => toQueryMessage(message, previewChars))
    const hasMore = hasMoreRaw || count < page.length
    const last = messages[messages.length - 1]
    const first = messages[0]
    const nextCursor = hasMore && last ? cursorForMessage(state, last) : null
    const prevCursor = hasPrevRaw && first ? encodeSeqCursor(first.seq) : null
    const result: QueryResult = {
      sessionId: base.sessionId,
      order: base.order,
      total: base.total,
      returned: messages.length,
      hasMore,
      nextCursor,
      prevCursor,
      messages,
    }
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
    const skeleton: QueryResult = {
      sessionId: base.sessionId,
      order: base.order,
      total: base.total,
      returned: 1,
      hasMore: hasMoreRaw,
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
    const room = Math.max(0, budget - utf8Bytes(JSON.stringify(skeleton)) - 8)
    let preview = ''
    for (const char of full) {
      if (utf8Bytes(preview + char) > room) {
        break
      }
      preview += char
    }
    msg.preview = preview
    if (hasMoreRaw) {
      skeleton.nextCursor = cursorForMessage(state, msg)
    }
    built = { result: skeleton, bytes: utf8Bytes(JSON.stringify(skeleton)) }
  }
  return built.result
}

/**
 * 查询指定会话的表面消息（当前可见路径）。每次最多 200 条；返回自包含游标。
 * 不加载整会话：按需从 leaf 回溯（asc 需要从小到大；通过倒序读取再反转实现）。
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
  if (toSeq < fromSeq) {
    return empty
  }
  // 收集满足时间过滤与 [fromSeq,toSeq] 的可见路径消息（seq 降序回溯，按块读取）。
  // 内存有界：只保留当前方向所需的至多 limit+1 条（asc 保留最小 limit+1 条，desc 保留最大
  // limit+1 条）；total 只计数不保留消息对象。total 是时间范围（since/until）内且满足锚点范围
  // 的总数，不随游标续读缩减（续读偏移由 timeAfter 控制）。
  const window: db.StoredMessage[] = []
  let total = 0
  let matched = 0
  const timeAfterState: QueryState = { ...state, timeAfter: null }
  for await (const message of iterateVisiblePathBackwards(
    input.sessionId,
    summary.leafMessageId,
    fromSeq
  )) {
    if (message.seq > toSeq) {
      continue
    }
    if (matchesTime(message, timeAfterState, order === 'desc' ? 'desc' : 'asc')) {
      total += 1
    }
    if (!matchesTime(message, state, order === 'desc' ? 'desc' : 'asc')) {
      continue
    }
    matched += 1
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
  if (order === 'desc') {
    hasMoreRaw = matched > state.limit
    page = window.slice(0, state.limit)
    hasPrevRaw = matched > state.limit
  } else {
    const asc = [...window].reverse()
    hasMoreRaw = asc.length > state.limit
    page = hasMoreRaw ? asc.slice(0, state.limit) : asc
    // asc 方向：有时间游标时，前面还有更早匹配则可 prev；否则锚点范围起点 > 1 表示存在更早消息。
    hasPrevRaw = state.timeAfter !== null || fromSeq > 1
  }
  return fitResult(
    { sessionId: input.sessionId, order, total },
    page,
    state,
    hasMoreRaw,
    hasPrevRaw
  )
}

export type MessageGetInput = {
  sessionId: string
  messageId?: string
  seq?: number
  maxBytes?: number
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
  const budget = Math.max(512, (input.maxBytes ?? QUERY_MAX_BYTES) - 400)
  let text = full
  let truncated = false
  if (utf8Bytes(text) > budget) {
    const suffix = '…（内容过长已截断）'
    const room = Math.max(0, budget - utf8Bytes(suffix))
    let acc = ''
    for (const char of full) {
      if (utf8Bytes(acc + char) > room) {
        break
      }
      acc += char
    }
    text = `${acc}${suffix}`
    truncated = true
  }
  const result: MessageGetResult = {
    sessionId: input.sessionId,
    seq: message.seq,
    id: message.id,
    role: message.role,
    createdAt: message.createdAt,
    chars: full.length,
    text,
    truncated,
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
  return result
}

export type { Session }
