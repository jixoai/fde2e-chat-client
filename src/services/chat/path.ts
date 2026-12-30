/**
 * 可见路径遍历（按块回溯/前进，不加载整会话）：
 * - backwards：从 leafMessageId 沿 parentId 向上逐条产出（降序 seq）；fallback 为内存窗口/未落盘
 *   新消息（索引 miss 时先查 fallback，再查当前块内消息，避免刚追加消息未建索引导致断流）；
 * - forward：从指定消息沿 selectedChildId 向下逐条产出（升序 seq），用于压缩作业输入与连续性校验。
 */
import * as db from './db.js'
import type { Message } from './types.js'

export type MessageFallback = {
  get?: (messageId: string) => db.StoredMessage | undefined
  map?: ReadonlyMap<string, db.StoredMessage>
}

const lookupFallback = (
  fallback: MessageFallback | undefined,
  messageId: string
): db.StoredMessage | undefined => {
  if (!fallback) {
    return undefined
  }
  if (fallback.get) {
    const found = fallback.get(messageId)
    if (found) {
      return found
    }
  }
  return fallback.map?.get(messageId)
}

const fromMessages = (messages: readonly Message[] | undefined): MessageFallback => {
  const map = new Map<string, db.StoredMessage>()
  for (const message of messages ?? []) {
    map.set(message.id, message as db.StoredMessage)
  }
  return { map }
}

export { fromMessages }

export async function* iterateVisiblePathBackwards(
  sessionId: string,
  leafMessageId: string | null | undefined,
  minSeq = 1,
  fallbackMessages?: readonly Message[]
): AsyncGenerator<db.StoredMessage> {
  const fallback = fromMessages(fallbackMessages)
  if (!leafMessageId) {
    const summary = await db.getStoredSummary(sessionId)
    if (!summary) {
      return
    }
    for (let index = summary.chunkCount - 1; index >= 0; index -= 1) {
      const chunk = await db.getChunk(sessionId, index)
      if (!chunk) {
        continue
      }
      for (let offset = chunk.messages.length - 1; offset >= 0; offset -= 1) {
        const message = chunk.messages[offset] as db.StoredMessage
        if (message.seq < minSeq) {
          return
        }
        yield message
      }
    }
    return
  }
  let cursorId: string | null | undefined = leafMessageId
  let currentChunk: db.SessionChunk | undefined
  let chunkById = new Map<string, db.StoredMessage>()
  const seen = new Set<string>()
  while (cursorId && !seen.has(cursorId)) {
    seen.add(cursorId)
    let message = chunkById.get(cursorId)
    if (!message) {
      message = lookupFallback(fallback, cursorId)
    }
    if (!message) {
      const entry = await db.getMessageIndexEntry(sessionId, cursorId)
      if (entry) {
        if (!currentChunk || currentChunk.index !== entry.chunkIndex) {
          currentChunk = await db.getChunk(sessionId, entry.chunkIndex)
          chunkById = new Map((currentChunk?.messages ?? []).map((item) => [item.id, item]))
        }
        message =
          chunkById.get(cursorId) ??
          currentChunk?.messages.find((item) => item.id === cursorId)
      }
    }
    if (!message) {
      // 索引 miss 且不在 fallback：退化为在当前块内按 id 查找（防御性），仍找不到才终止。
      message = currentChunk?.messages.find((item) => item.id === cursorId)
    }
    if (!message) {
      break
    }
    if (message.seq < minSeq) {
      return
    }
    yield message
    cursorId = message.parentId ?? null
  }
}

/**
 * 从 startMessageId 沿 selectedChildId 向前产出可见路径消息（升序 seq），直到 maxSeq / 链末端。
 * 每个块只加载一次；索引 miss 时用 fallback 与当前块内查找。
 */
export async function* iterateVisiblePathForward(
  sessionId: string,
  startMessageId: string | null | undefined,
  options: { maxSeq?: number; fallbackMessages?: readonly Message[] } = {}
): AsyncGenerator<db.StoredMessage> {
  const fallback = fromMessages(options.fallbackMessages)
  const maxSeq = options.maxSeq ?? Number.MAX_SAFE_INTEGER
  let cursorId: string | null | undefined = startMessageId
  let currentChunk: db.SessionChunk | undefined
  let chunkById = new Map<string, db.StoredMessage>()
  const seen = new Set<string>()
  while (cursorId && !seen.has(cursorId)) {
    seen.add(cursorId)
    let message = chunkById.get(cursorId) ?? lookupFallback(fallback, cursorId)
    if (!message) {
      const entry = await db.getMessageIndexEntry(sessionId, cursorId)
      if (entry) {
        if (!currentChunk || currentChunk.index !== entry.chunkIndex) {
          currentChunk = await db.getChunk(sessionId, entry.chunkIndex)
          chunkById = new Map((currentChunk?.messages ?? []).map((item) => [item.id, item]))
        }
        message =
          chunkById.get(cursorId) ??
          currentChunk?.messages.find((item) => item.id === cursorId)
      }
    }
    if (!message) {
      message = currentChunk?.messages.find((item) => item.id === cursorId)
    }
    if (!message) {
      break
    }
    if (message.seq > maxSeq) {
      return
    }
    yield message
    cursorId = message.selectedChildId ?? null
  }
}

/** 读取 [fromSeq,toSeq] 内当前可见路径消息（按 seq 升序）。 */
export const loadVisiblePathRange = async (
  sessionId: string,
  leafMessageId: string | null | undefined,
  fromSeq: number,
  toSeq: number,
  fallbackMessages?: readonly Message[]
): Promise<db.StoredMessage[]> => {
  const out: db.StoredMessage[] = []
  if (toSeq < fromSeq) {
    return out
  }
  for await (const message of iterateVisiblePathBackwards(
    sessionId,
    leafMessageId,
    fromSeq,
    fallbackMessages
  )) {
    if (message.seq <= toSeq) {
      out.push(message)
    }
  }
  return out.reverse()
}

/** 按 id 读取单条消息（索引 → 块内查找）；用于分支/压缩连续性校验。 */
export const getMessageById = async (
  sessionId: string,
  messageId: string,
  fallbackMessages?: readonly Message[]
): Promise<db.StoredMessage | undefined> => {
  const fallback = fromMessages(fallbackMessages)
  const fromFallback = lookupFallback(fallback, messageId)
  if (fromFallback) {
    return fromFallback
  }
  const entry = await db.getMessageIndexEntry(sessionId, messageId)
  if (!entry) {
    return undefined
  }
  const chunk = await db.getChunk(sessionId, entry.chunkIndex)
  return chunk?.messages.find((item) => item.id === messageId)
}
