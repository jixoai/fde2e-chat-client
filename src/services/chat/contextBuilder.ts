/**
 * 请求上下文构造（分页窗口 + 隐藏压缩摘要 C_k）：
 * - 有效 active 摘要：加载摘要正文 + 从「预追加的可见路径末端」（request.history 末条）回溯加载
 *   seq > covers.toSeq 的未压缩可见路径轮次（含窗口外更早消息，按预算/上限有界）；
 * - 摘要失效/无摘要：同样从该锚点回溯加载未压缩可见路径轮次（有界）；
 * - 不整会话加载、不依赖新追加未落盘的 leaf（P0-2）。
 */
import { getVisibleMessages } from './branches.js'
import { iterateVisiblePathBackwards } from './path.js'
import { estimateMessageTokens } from './compactionText.js'
import type { Message, SequencedMessage, Session } from './types.js'

/** 无 maxContextTokens 配置时的历史加载字符上限（配合自动压缩阈值，防止无界加载）。 */
const DEFAULT_HISTORY_CHAR_CAP = 200_000

const seqOf = (message: Message): number => (message as SequencedMessage).seq ?? 0

export type OlderHistoryOptions = {
  /** 回溯锚点（预追加窗口可见路径末端消息 id）；缺省用窗口内末条 / leaf */
  anchorMessageId?: string | null
  /** 上限 seq（窗口首条之前）：只取 seq <= upperSeq 的更早消息 */
  upperSeq?: number
  /** 窗口内已有消息（同时作为索引 miss 的 fallback，避免新追加消息未落盘导致回溯断流） */
  fallbackMessages?: readonly Message[]
  maxContextTokens?: number | null
  /** 字符预算覆盖（测试） */
  maxChars?: number
}

/**
 * 从锚点回溯加载窗口外更早的「未压缩」可见路径历史（seq > coverToSeq 且 < 窗口起点）。
 * 返回 seq 升序；按 maxContextTokens*2 字符（上限 200000）有界，不整会话加载。
 */
export const loadOlderContextHistory = async (
  sessionId: string,
  session: Session,
  coverToSeq: number,
  options: OlderHistoryOptions = {}
): Promise<Message[]> => {
  const windowStart = session.windowStartSeq ?? 1
  const upper = Math.min(options.upperSeq ?? windowStart - 1, windowStart - 1)
  const lower = Math.max(1, coverToSeq + 1)
  if (upper < lower) {
    return []
  }
  const anchor =
    options.anchorMessageId ??
    (session.messages.at(-1) as SequencedMessage | undefined)?.id ??
    session.leafMessageId ??
    null
  if (!anchor) {
    return []
  }
  const maxChars =
    options.maxChars ??
    (typeof options.maxContextTokens === 'number' && options.maxContextTokens > 0
      ? Math.max(8000, options.maxContextTokens * 2)
      : DEFAULT_HISTORY_CHAR_CAP)
  const outDesc: Message[] = []
  let chars = 0
  for await (const message of iterateVisiblePathBackwards(
    sessionId,
    anchor,
    lower,
    options.fallbackMessages ?? session.messages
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

/** 当前窗口内未压缩可见路径尾部（seq > coverToSeq）。 */
export const visibleTail = (session: Session, coverToSeq: number): Message[] =>
  getVisibleMessages(session).filter((message) => seqOf(message) > coverToSeq)
