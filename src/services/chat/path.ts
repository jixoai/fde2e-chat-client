/**
 * 可见路径遍历（按块回溯，不加载整会话）：
 * 从 leafMessageId 沿 parentId 向上逐条产出当前可见路径消息（降序 seq），
 * 每块最多加载一次 + 跨越块边界时一次 messageIndex 查询；旧数据无 leaf 时按块倒序线性扫描。
 */
import * as db from './db.js'

export async function* iterateVisiblePathBackwards(
  sessionId: string,
  leafMessageId: string | null | undefined,
  minSeq = 1
): AsyncGenerator<db.StoredMessage> {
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
      const entry = await db.getMessageIndexEntry(sessionId, cursorId)
      if (!entry) {
        message = currentChunk?.messages.find((item) => item.id === cursorId)
        if (!message) {
          break
        }
      } else {
        currentChunk = await db.getChunk(sessionId, entry.chunkIndex)
        chunkById = new Map((currentChunk?.messages ?? []).map((item) => [item.id, item]))
        message = chunkById.get(cursorId) ?? currentChunk?.messages[entry.offset]
        if (!message) {
          break
        }
      }
    }
    if (message.seq < minSeq) {
      return
    }
    yield message
    cursorId = message.parentId ?? null
  }
}

/** 读取 [fromSeq,toSeq] 内当前可见路径消息（按 seq 升序）。 */
export const loadVisiblePathRange = async (
  sessionId: string,
  leafMessageId: string | null | undefined,
  fromSeq: number,
  toSeq: number
): Promise<db.StoredMessage[]> => {
  const out: db.StoredMessage[] = []
  if (toSeq < fromSeq) {
    return out
  }
  for await (const message of iterateVisiblePathBackwards(sessionId, leafMessageId, fromSeq)) {
    if (message.seq <= toSeq) {
      out.push(message)
    }
    if (message.seq <= fromSeq) {
      // 继续读取 seq===fromSeq 的父链可能更小，由 iterator 内 minSeq 截断，这里无需处理。
    }
  }
  return out.reverse()
}
