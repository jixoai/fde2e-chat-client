/**
 * 摘要有效性判定（单一事实源，供 compaction / contextBuilder / store 共用）：
 * 分页窗口只含最近若干块，摘要起点 fromMessageId 通常在窗口外——不能因此判失效。
 * 规则（active = session.activeCompaction）：
 * - none：无 active；
 * - valid：windowStart > active.toSeq（窗口整体晚于覆盖区间，无分支破坏证据），或
 *   覆盖末尾 toMessageId 在当前可见路径上且其后继消息 seq 连续（无空洞）；
 * - invalid：窗口仍覆盖到 active.toSeq（windowStart <= toSeq）但 toMessageId 不在可见路径上，
 *   或 toMessageId 在路径上但后继 seq 不连续（分支/编辑破坏或遗留空洞）→ 回退未压缩并重建。
 */
import { getVisibleMessages } from './branches.js'
import { iterateVisiblePathBackwards } from './path.js'
import type { Session, SequencedMessage } from './types.js'

export type SummaryState = 'none' | 'valid' | 'invalid'

/** active 摘要对当前窗口是否可用（P0-1：fromMessageId 在窗口外不等于失效）。 */
export const isSummaryUsable = (session: Session): boolean => summaryState(session) === 'valid'

const seqOf = (message: { seq?: number }): number => (message as SequencedMessage).seq ?? 0

/**
 * 异步加强校验（分页窗口看不到摘要覆盖末端时）：沿可见路径从窗口/叶子回溯到 active.toSeq，
 * 路径上遇到的最后一条 seq >= toSeq 的消息必须正是 active.toMessageId；否则说明分支切换/编辑
 * 改变了覆盖末尾之前的路径 → invalid（回退未压缩并重建）。
 */
export const summaryStateAsync = async (sessionId: string, session: Session): Promise<SummaryState> => {
  const sync = summaryState(session)
  const active = session.activeCompaction
  if (sync !== 'valid' || !active) {
    return sync
  }
  const windowStart = session.windowStartSeq ?? 1
  if (windowStart <= active.toSeq) {
    return 'valid'
  }
  const visible = getVisibleMessages(session)
  const leaf = session.leafMessageId ?? visible.at(-1)?.id ?? null
  if (!leaf) {
    return 'invalid'
  }
  let last: { id: string; seq: number } | undefined
  for await (const message of iterateVisiblePathBackwards(
    sessionId,
    leaf,
    active.toSeq,
    session.messages
  )) {
    last = message
  }
  if (!last || last.seq !== active.toSeq || last.id !== active.toMessageId) {
    return 'invalid'
  }
  return 'valid'
}

/**
 * 同步快捷判定（不读块存储）：windowStart > active.toSeq 直接视为 valid，可能漏掉「窗口整体晚于覆盖末
 * 但分支已切」的情形；生产路径（streamReply/planCompaction）必须使用上面的 summaryStateAsync 做路径回溯校验。
 */
export const summaryState = (session: Session): SummaryState => {
  const active = session.activeCompaction
  if (!active) {
    return 'none'
  }
  const windowStart = session.windowStartSeq ?? 1
  if (windowStart > active.toSeq) {
    return 'valid'
  }
  const visible = getVisibleMessages(session)
  const toIndex = visible.findIndex((message) => message.id === active.toMessageId)
  if (toIndex < 0) {
    return 'invalid'
  }
  const toSeq = seqOf(visible[toIndex] as { seq?: number })
  if (toSeq !== active.toSeq) {
    return 'invalid'
  }
  // 后继消息（若存在）必须紧邻 toSeq，否则说明覆盖区间后有空洞（分支/遗留脏数据）→ 重建。
  const next = visible[toIndex + 1]
  if (next && seqOf(next as { seq?: number }) !== active.toSeq + 1) {
    return 'invalid'
  }
  return 'valid'
}
