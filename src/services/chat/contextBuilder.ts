/**
 * 请求上下文构造（分块存储 + 隐藏压缩摘要 C_k）：
 * - 有效 active 摘要：加载摘要正文 + 从 leaf 回溯加载 seq > covers.toSeq 的未压缩可见路径轮次；
 * - 无摘要/摘要失效：从 leaf 回溯加载未压缩可见路径轮次（按上下文预算反推加载量，有硬上限）；
 * - 不整会话加载；调用方再用 toRequestMessages/trimMessagesForContext 构造请求。
 */
import type { MessageParam } from '../api/types.js'
import { getVisibleMessages } from './branches.js'
import * as db from './db.js'
import { iterateVisiblePathBackwards } from './path.js'
import type { Message, SequencedMessage, Session } from './types.js'
import { estimateMessageTokens } from './compaction.js'

/** 无 maxContextTokens 配置时的历史加载字符上限（配合自动压缩阈值，防止无界加载）。 */
const DEFAULT_HISTORY_CHAR_CAP = 200_000

export type ContextHistory = {
  /** 未压缩的可见路径历史（seq 升序；可能只含尾部预算内部分） */
  history: Message[]
  /** 当前生效的压缩摘要正文（C_k）；不存在/失效时为 undefined */
  summaryText?: string
  /** 实际采用的摘要覆盖末 seq（无摘要为 0） */
  coverToSeq: number
  /** 是否因预算/上限截断了更早的未压缩历史 */
  truncated: boolean
}

const seqOf = (message: Message): number => (message as SequencedMessage).seq ?? 0

/**
 * 判定 active 摘要对当前可见路径是否仍有效：
 * - 覆盖末尾消息在窗口可见路径上且覆盖区内仍连续首尾匹配 → 有效；
 * - 覆盖末尾在窗口可见路径上但首尾不匹配（分支/编辑）→ 失效；
 * - 窗口整体已晚于覆盖末尾（windowStartSeq > toSeq）→ 无分支证据，按有效（覆盖区间在窗口外，
 *   摘要仍是最新且未被破坏）；
 * - 其它（窗口含覆盖区但找不到末尾）→ 失效（回退未压缩并重建）。
 */
export const isSummaryUsable = (session: Session): boolean => {
  const active = session.activeCompaction
  if (!active) {
    return false
  }
  const visible = getVisibleMessages(session)
  const windowStart = session.windowStartSeq ?? 1
  if (windowStart > active.toSeq) {
    return true
  }
  const coversVisible = visible.some((message) => message.id === active.toMessageId)
  if (!coversVisible) {
    return false
  }
  const inRange = visible.filter((message) => {
    const seq = seqOf(message)
    return seq >= active.fromSeq && seq <= active.toSeq
  })
  if (inRange.length === 0) {
    return false
  }
  return (
    visible.some((message) => message.id === active.fromMessageId) &&
    coversVisible
  )
}

export const loadContextHistory = async (
  sessionId: string,
  session: Session,
  options: { maxContextTokens?: number | null } = {}
): Promise<ContextHistory> => {
  const active = isSummaryUsable(session) ? session.activeCompaction : undefined
  let summaryText: string | undefined
  let coverToSeq = 0
  if (active) {
    const record = await db.getCompactionRecord(sessionId, active.ordinal)
    if (record && record.content.trim()) {
      summaryText = record.content
      coverToSeq = active.toSeq
    }
  }
  const minSeq = coverToSeq > 0 ? coverToSeq + 1 : 1
  const maxChars =
    typeof options.maxContextTokens === 'number' && options.maxContextTokens > 0
      ? Math.max(8000, options.maxContextTokens * 2)
      : DEFAULT_HISTORY_CHAR_CAP
  const collectedDesc: Message[] = []
  let chars = 0
  let truncated = false
  for await (const message of iterateVisiblePathBackwards(
    sessionId,
    session.leafMessageId ?? session.messages.at(-1)?.id ?? null,
    minSeq
  )) {
    const cost = estimateMessageTokens(message) * 2
    if (chars > 0 && chars + cost > maxChars) {
      truncated = true
      break
    }
    collectedDesc.push(message)
    chars += cost
  }
  return {
    history: collectedDesc.reverse(),
    ...(summaryText ? { summaryText } : {}),
    coverToSeq,
    truncated,
  }
}

export type { MessageParam }

/**
 * 分页窗口场景：从 leaf 回溯到 windowStartSeq 之前的未压缩区间 [coverToSeq+1, windowStartSeq-1]，
 * 按 maxContextTokens 预算（有硬上限）加载，用于把窗口外更早的未压缩轮次纳入本次请求。
 */
export const loadOlderContextHistory = async (
  sessionId: string,
  session: Session,
  coverToSeq: number,
  maxContextTokens?: number | null
): Promise<Message[]> => {
  const windowStart = session.windowStartSeq ?? 1
  if (windowStart <= 1) {
    return []
  }
  const upper = windowStart - 1
  const lower = Math.max(1, coverToSeq + 1)
  if (upper < lower) {
    return []
  }
  const maxChars =
    typeof maxContextTokens === 'number' && maxContextTokens > 0
      ? Math.max(8000, maxContextTokens * 2)
      : DEFAULT_HISTORY_CHAR_CAP
  const outDesc: Message[] = []
  let chars = 0
  for await (const message of iterateVisiblePathBackwards(
    sessionId,
    session.leafMessageId ?? session.messages.at(-1)?.id ?? null,
    lower
  )) {
    if (message.seq > upper) {
      continue
    }
    const cost = estimateMessageTokens(message) * 2
    if (chars > 0 && chars + cost > maxChars) {
      break
    }
    outDesc.push(message)
    chars += cost
  }
  return outDesc.reverse()
}
