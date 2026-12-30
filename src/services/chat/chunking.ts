import type { Message, SequencedMessage, Session } from './types.js'

/** 每块消息条数（固定分块；chunkIndex=(seq-1)/CHUNK_SIZE）。 */
export const CHUNK_SIZE = 32

/** 内存窗口最多保留的块数（12 块 = 384 条）；超出时丢弃最旧块。 */
export const MAX_WINDOW_CHUNKS = 12

/** 打开会话时首次加载的块数（最近 2 块 = ≤64 条）。 */
export const INITIAL_WINDOW_CHUNKS = 2

export const chunkIndexForSeq = (seq: number): number =>
  Math.floor((Math.max(1, seq) - 1) / CHUNK_SIZE)

export const chunkKey = (sessionId: string, index: number): string =>
  `${sessionId}\u0000${index}`

export const compactionKey = (sessionId: string, ordinal: number): string =>
  `${sessionId}\u0000${ordinal}`

export const messageIndexKey = (sessionId: string, messageId: string): string =>
  `${sessionId}\u0000${messageId}`

/** 一个块内消息的时间范围（块级时间游标剪枝用）。 */
export const sessionChunkMeta = (messages: { createdAt: number }[]): {
  firstCreatedAt: number
  lastCreatedAt: number
} => {
  let first = Number.POSITIVE_INFINITY
  let last = Number.NEGATIVE_INFINITY
  for (const message of messages) {
    if (message.createdAt < first) {
      first = message.createdAt
    }
    if (message.createdAt > last) {
      last = message.createdAt
    }
  }
  return {
    firstCreatedAt: Number.isFinite(first) ? first : 0,
    lastCreatedAt: Number.isFinite(last) ? last : 0,
  }
}

export const maxSeqOf = (messages: readonly Message[]): number => {
  let max = 0
  for (const message of messages) {
    const seq = (message as SequencedMessage).seq
    if (typeof seq === 'number' && seq > max) {
      max = seq
    }
  }
  return max
}

/** 给消息补追加序号（旧文档/导入的线性消息按数组顺序 1..N；保留已有 seq）。无改动时返回原数组。 */
export const withSeq = (messages: Message[], startSeq = 1): (Message & { seq: number })[] => {
  let next = Math.max(0, startSeq - 1)
  let changed = false
  const out = messages.map((message) => {
    const existing = (message as { seq?: number }).seq
    if (typeof existing === 'number' && Number.isInteger(existing) && existing > next) {
      next = existing
      return message as Message & { seq: number }
    }
    next += 1
    changed = true
    return { ...message, seq: next }
  })
  return changed ? out : (messages as (Message & { seq: number })[])
}

/** 沿 parentId 从叶子回溯当前可见路径（分页窗口可能不含 root，不能用 root 前进法）。 */
export const visiblePathFromLeaf = (
  messages: Message[],
  leafMessageId: string | null | undefined
): Message[] => {
  if (!leafMessageId) {
    return messages
  }
  const byId = new Map(messages.map((message) => [message.id, message]))
  const path: Message[] = []
  let id: string | null | undefined = leafMessageId
  const seen = new Set<string>()
  while (id) {
    if (seen.has(id)) {
      break
    }
    seen.add(id)
    const message = byId.get(id)
    if (!message) {
      break
    }
    path.push(message)
    id = message.parentId ?? null
  }
  return path.reverse()
}

/**
 * 窗口可见路径退化（P0-4 防御）：当 leaf 不在当前窗口消息中时，不返回空数组——
 * 先尝试沿窗口内 parentId 链（取窗口内最大 seq 消息回溯）；仍为空则返回窗口消息本身。
 */
export const visiblePathFallback = (messages: Message[]): Message[] => {
  if (messages.length === 0) {
    return messages
  }
  const byId = new Map(messages.map((message) => [message.id, message]))
  let tail: Message | null = null
  for (const message of messages) {
    if (!tail || ((message as SequencedMessage).seq ?? 0) > ((tail as SequencedMessage).seq ?? 0)) {
      tail = message
    }
  }
  if (!tail) {
    return messages
  }
  const path: Message[] = []
  let id: string | null | undefined = tail.id
  const seen = new Set<string>()
  while (id) {
    if (seen.has(id)) {
      break
    }
    seen.add(id)
    const message = byId.get(id)
    if (!message) {
      break
    }
    path.push(message)
    id = message.parentId ?? null
  }
  return path.length > 0 ? path.reverse() : messages
}

/**
 * 把窗口裁剪到最多 maxMessages 条（保留最新 seq 的消息）；返回裁剪后的消息与新的 windowStartSeq。
 * 用于 append 后内存窗口有界（P0-5）与分页读取窗口（P1-6）。
 */
export const boundMessagesBySeq = (
  messages: Message[],
  maxMessages: number,
  keep: 'latest' | 'earliest' = 'latest'
): { messages: Message[]; windowStartSeq: number } => {
  if (messages.length <= maxMessages) {
    const first = messages[0] as SequencedMessage | undefined
    return { messages, windowStartSeq: first?.seq ?? 1 }
  }
  const sorted = [...messages].sort(
    (a, b) => ((a as SequencedMessage).seq ?? 0) - ((b as SequencedMessage).seq ?? 0)
  )
  const kept = keep === 'latest' ? sorted.slice(sorted.length - maxMessages) : sorted.slice(0, maxMessages)
  return {
    messages: kept,
    windowStartSeq: (kept[0] as SequencedMessage | undefined)?.seq ?? 1,
  }
}

export const MAX_WINDOW_MESSAGES = MAX_WINDOW_CHUNKS * CHUNK_SIZE

/** 从 rootMessageId（缺省为首条）沿 selectedChildId 走到链尾；无链接字段时取末条。 */
export const deriveLeafMessageId = (
  messages: readonly Message[],
  rootMessageId: string | null | undefined
): string | null => {
  if (messages.length === 0) {
    return null
  }
  const byId = new Map(messages.map((message) => [message.id, message]))
  const hasLinks = messages.some(
    (message) =>
      (message as { selectedChildId?: string }).selectedChildId !== undefined ||
      (message as { parentId?: string | null }).parentId !== undefined
  )
  if (!hasLinks) {
    return messages[messages.length - 1]?.id ?? null
  }
  let id: string | null | undefined = rootMessageId ?? messages[0]?.id ?? null
  const seen = new Set<string>()
  let last: string | null = null
  while (id && !seen.has(id)) {
    seen.add(id)
    const message = byId.get(id)
    if (!message) {
      break
    }
    last = id
    id = (message as { selectedChildId?: string }).selectedChildId ?? null
  }
  if (last) {
    return last
  }
  // root 不在消息数组（分页窗口/异常数据）：退化取 parent 链末端 seq 最大者。
  let best: Message | null = null
  for (const message of messages) {
    if (!best || ((message as SequencedMessage).seq ?? 0) > ((best as SequencedMessage).seq ?? 0)) {
      best = message
    }
  }
  return best?.id ?? null
}

/**
 * 规范化会话文档（旧整文档或分块窗口均适用）：
 * 补 seq、rootMessageId、leafMessageId（当前可见路径末端）、windowStartSeq/totalMessages/lastSeq。
 */
export const normalizeSessionRecord = (session: Session): Session => {
  const seqMessages = withSeq(session.messages, 1)
  const rootMessageId =
    session.rootMessageId !== undefined
      ? session.rootMessageId
      : (seqMessages[0]?.id ?? null)
  const withLinks =
    session.rootMessageId !== undefined
      ? seqMessages
      : seqMessages.map((message, index) => ({
          ...message,
          parentId: seqMessages[index - 1]?.id ?? null,
          selectedChildId: seqMessages[index + 1]?.id,
        }))
  let leafMessageId = session.leafMessageId
  if (leafMessageId === undefined) {
    // 旧文档可见路径语义与旧版 getVisibleMessages 一致：从 root 沿 selectedChildId 走到链尾
    // （不要取「数组里第一个无 selectedChildId」的兄弟叶子，那可能是旧分支）。
    leafMessageId = deriveLeafMessageId(withLinks, rootMessageId)
  }
  const lastSeq = Math.max(maxSeqOf(withLinks), session.lastSeq ?? 0)
  const totalMessages = session.totalMessages ?? withLinks.length
  const windowStartSeq = session.windowStartSeq ?? (withLinks[0]?.seq ?? 1)
  const unchanged =
    withLinks === session.messages &&
    rootMessageId === session.rootMessageId &&
    leafMessageId === session.leafMessageId &&
    lastSeq === session.lastSeq &&
    totalMessages === session.totalMessages &&
    windowStartSeq === session.windowStartSeq
  if (unchanged) {
    return session
  }
  return {
    ...session,
    messages: withLinks,
    rootMessageId,
    leafMessageId,
    windowStartSeq,
    totalMessages,
    lastSeq,
  }
}
