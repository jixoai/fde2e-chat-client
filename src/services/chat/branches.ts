import type { Message, SequencedMessage, Session } from './types.js'
import {
  boundMessagesBySeq,
  MAX_WINDOW_MESSAGES,
  normalizeSessionRecord,
  visiblePathFallback,
  visiblePathFromLeaf,
} from './chunking.js'

/** 将线性消息列表规范化为单分支，保留消息 ID、内容、时间与追加序号 seq。 */
export const normalizeSession = (session: Session): Session => normalizeSessionRecord(session)

/**
 * 展示内容与请求上下文共用当前选中的分支路径。
 * 分页窗口内可能不含 root：优先按 leafMessageId 沿 parentId 回溯；旧文档无 leaf 时按 root 前进。
 */
export const getVisibleMessages = (session: Session): Message[] => {
  if (session.rootMessageId === undefined) {
    return session.messages
  }
  if (session.leafMessageId) {
    const path = visiblePathFromLeaf(session.messages, session.leafMessageId)
    if (path.length > 0) {
      const first = path[0] as { parentId?: string | null }
      // P1-C/P1-D：路径首条 parentId 非空但不在窗口 → 路径被窗口截断（祖先未加载）；
      // 若窗口内另有可达的更完整链则用 fallback（不返回被截断的少量消息）。
      const truncated = first?.parentId != null && !session.messages.some((m) => m.id === first.parentId)
      if (!truncated) {
        return path
      }
      // 路径被窗口截断：若路径只占窗口很小一部分（如窗口首条被编辑后新分支仅 2 条），
      // 退化返回窗口消息本身（按 seq 排序）以保留已加载历史与新消息，而不是只剩 2 条。
      if (path.length * 2 < session.messages.length) {
        return [...session.messages].sort(
          (a, b) => ((a as SequencedMessage).seq ?? 0) - ((b as SequencedMessage).seq ?? 0)
        )
      }
      const fallback = visiblePathFallback(session.messages)
      return fallback.length >= path.length ? fallback : path
    }
    // P0-4 防御：leaf 不在当前窗口（如分页/跳转后窗口替换）时退化，而不是返回空数组。
    return visiblePathFallback(session.messages)
  }
  const byId = new Map(session.messages.map((message) => [message.id, message]))
  const path: Message[] = []
  let id = session.rootMessageId
  while (id) {
    const message = byId.get(id)
    if (!message) {
      break
    }
    path.push(message)
    byId.delete(id)
    id = message.selectedChildId ?? null
  }
  return path.length > 0 ? path : visiblePathFallback(session.messages)
}

/** 从 startId 沿 selectedChildId 走到窗口内可见链的末端；链走出窗口时 complete=false。 */
const followSelectedChain = (
  messages: Message[],
  startId: string | null | undefined
): { id: string | null; complete: boolean } => {
  const byId = new Map(messages.map((message) => [message.id, message]))
  let id = startId ?? null
  const seen = new Set<string>()
  while (id && !seen.has(id)) {
    seen.add(id)
    const message = byId.get(id)
    if (!message) {
      return { id, complete: false }
    }
    const next = message.selectedChildId
    if (!next) {
      return { id, complete: true }
    }
    if (!byId.has(next)) {
      return { id, complete: false }
    }
    id = next
  }
  return { id, complete: false }
}

export type MessageVersions = { ids: string[]; index: number }

/** 一次遍历收集兄弟版本；版本列表未变化时复用旧对象与索引，避免流式正文更新重绘历史消息。 */
export const buildMessageVersions = (
  session: Session,
  previous: ReadonlyMap<string, MessageVersions>
): ReadonlyMap<string, MessageVersions> => {
  const groups = new Map<string | null | undefined, string[]>()
  for (const message of session.messages) {
    const key = session.rootMessageId === undefined ? message.id : message.parentId
    const ids = groups.get(key)
    if (ids) {
      ids.push(message.id)
    } else {
      groups.set(key, [message.id])
    }
  }

  const versions = new Map<string, MessageVersions>()
  let unchanged = previous.size === session.messages.length
  for (const ids of groups.values()) {
    const cachedIds = previous.get(ids[0])?.ids
    const stableIds =
      cachedIds?.length === ids.length && ids.every((id, index) => id === cachedIds[index])
        ? cachedIds
        : ids
    ids.forEach((id, index) => {
      const cached = previous.get(id)
      const version =
        cached?.ids === stableIds && cached.index === index ? cached : { ids: stableIds, index }
      versions.set(id, version)
      if (version !== cached) {
        unchanged = false
      }
    })
  }
  return unchanged ? previous : versions
}

/**
 * 新消息挂在指定父节点下，并选择新分支；原节点与其后续对话保持不变。
 * 新消息分配会话内单调追加序号（seq = 当前 lastSeq + 1 …），并推进 leafMessageId/totalMessages/lastSeq。
 */
export const appendBranch = (
  original: Session,
  parentId: string | null,
  messages: Message[]
): Session => {
  const session = normalizeSession(original)
  const first = messages[0]
  if (!first) {
    return session
  }
  const baseSeq = Math.max(
    session.lastSeq ?? 0,
    session.totalMessages ?? 0,
    ...session.messages.map((message) => (message as SequencedMessage).seq ?? 0)
  )
  const sequenced = messages.map((message, index) => ({
    ...message,
    seq: baseSeq + index + 1,
  })) as (Message & { seq: number })[]
  const lastNew = sequenced[sequenced.length - 1] as Message & { seq: number }
  const merged = [
    ...session.messages.map((message) =>
      message.id === parentId ? { ...message, selectedChildId: first.id } : message
    ),
    ...sequenced.map((message, index) => ({
      ...message,
      parentId: sequenced[index - 1]?.id ?? parentId,
      selectedChildId: sequenced[index + 1]?.id,
    })),
  ]
  // P0-5：追加后统一裁剪内存窗口到有界大小（保留最新消息，windowStartSeq 前移）。
  const bounded = boundMessagesBySeq(merged, MAX_WINDOW_MESSAGES, 'latest')
  return {
    ...session,
    // 根：仅显式挂到 null parent（真正的新根/根编辑）时切换；分页窗口首条编辑已改用消息自身 parentId，
    // 不会进入此分支（P1-C）。
    rootMessageId: parentId === null ? first.id : session.rootMessageId,
    leafMessageId: lastNew.id,
    lastSeq: lastNew.seq,
    totalMessages: (session.totalMessages ?? session.messages.length) + sequenced.length,
    windowStartSeq: bounded.windowStartSeq,
    messages: bounded.messages,
  }
}

/** 仅允许切换当前路径上某一节点的兄弟版本，恢复该版本已选中的后续分支。 */
export const selectVersion = (original: Session, messageId: string): Session => {
  const session = normalizeSession(original)
  const message = session.messages.find((item) => item.id === messageId)
  if (!message || !getVisibleMessages(session).some((item) => item.parentId === message.parentId)) {
    return original
  }
  const messages = session.messages.map((item) =>
    item.id === message.parentId ? { ...item, selectedChildId: message.id } : item
  )
  const followed = followSelectedChain(messages, message.id)
  // 分支在窗口外延续（窗口只含最近块）时，以窗口内可达的最深节点作为可见路径末端
  // （阶段 2 分页分支限制：窗外延续部分需重新加载窗口后可见）。
  const leafMessageId = followed.id ?? session.leafMessageId
  return {
    ...session,
    rootMessageId: message.parentId === null ? message.id : session.rootMessageId,
    leafMessageId,
    messages,
  }
}
