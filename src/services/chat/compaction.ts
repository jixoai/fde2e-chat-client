/**
 * 会话自动压缩（隐藏摘要 C_k）：
 * - 表面消息 1..N（seq 追加序）永不删除；达到阈值时异步摘要为 C_{k+1}，
 *   请求上下文变为 [C_{k+1}, seq > covers.toSeq]；
 * - 独立流式请求，不占 streaming、不阻塞用户继续发送；
 * - 作业快照持久化在 sessionSummaries.compactionJob，失败重试/崩溃后幂等重跑。
 */
import { streamMessage } from '../api/client.js'
import type { MessageParam } from '../api/types.js'
import { getGatewayConfig } from '../config.js'
import { getVisibleMessages } from './branches.js'
import { estimateTextTokens } from './context.js'
import * as db from './db.js'
import { normalizeSummaryText } from './compactionText.js'
import { loadVisiblePathRange } from './path.js'
import type {
  CompactionJob,
  CompactionRecord,
  Message,
  Session,
  SequencedMessage,
} from './types.js'

export type CompactionConfig = {
  enabled: boolean
  /** 未压缩 token 估算 ≥ maxContextTokens * triggerRatio 时触发 */
  triggerRatio: number
  /** 未压缩轮次数 ≥ maxTurns 时触发 */
  maxTurns: number
  /** 最少轮次数（不足不压缩，避免碎片摘要） */
  minTurns: number
  /** 摘要正文最大字符数（防止摘要无限膨胀） */
  maxSummaryChars: number
}

export const DEFAULT_COMPACTION_CONFIG: CompactionConfig = {
  enabled: true,
  triggerRatio: 0.5,
  maxTurns: 24,
  minTurns: 2,
  maxSummaryChars: 8000,
}

const CONFIG_KEY = 'chat-demo:compaction'

export const loadCompactionConfig = (): CompactionConfig => {
  try {
    const raw = localStorage.getItem(CONFIG_KEY)
    if (!raw) {
      return { ...DEFAULT_COMPACTION_CONFIG }
    }
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') {
      return { ...DEFAULT_COMPACTION_CONFIG }
    }
    const record = parsed as Record<string, unknown>
    return {
      enabled: record.enabled !== false,
      triggerRatio:
        typeof record.triggerRatio === 'number' && record.triggerRatio > 0 && record.triggerRatio <= 1
          ? record.triggerRatio
          : DEFAULT_COMPACTION_CONFIG.triggerRatio,
      maxTurns:
        typeof record.maxTurns === 'number' && Number.isInteger(record.maxTurns) && record.maxTurns > 0
          ? record.maxTurns
          : DEFAULT_COMPACTION_CONFIG.maxTurns,
      minTurns:
        typeof record.minTurns === 'number' && Number.isInteger(record.minTurns) && record.minTurns >= 1
          ? record.minTurns
          : DEFAULT_COMPACTION_CONFIG.minTurns,
      maxSummaryChars:
        typeof record.maxSummaryChars === 'number' && Number.isInteger(record.maxSummaryChars) && record.maxSummaryChars > 0
          ? record.maxSummaryChars
          : DEFAULT_COMPACTION_CONFIG.maxSummaryChars,
    }
  } catch {
    return { ...DEFAULT_COMPACTION_CONFIG }
  }
}

export const saveCompactionConfig = (patch: Partial<CompactionConfig>): CompactionConfig => {
  const next = { ...loadCompactionConfig(), ...patch }
  try {
    localStorage.setItem(CONFIG_KEY, JSON.stringify(next))
  } catch {
    // 存储不可用时只在内存中生效
  }
  return next
}

const seqOf = (message: Message): number => (message as SequencedMessage).seq ?? 0

const messageText = (message: Message): string => {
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
      if (block.type === 'tool_use') {
        return [`[工具 ${block.name}] ${block.result ?? ''}`]
      }
      return []
    })
    .join('\n')
}

/** 估算一条表面消息的 token（2 字符/token 保守估算，与上下文预算同口径）。 */
export const estimateMessageTokens = (message: Message): number => {
  const filesTokens = message.role === 'user' ? message.files.length * 1600 : 0
  return estimateTextTokens(messageText(message)) + filesTokens
}

export const isUserTurnStart = (message: Message): boolean =>
  message.role === 'user' && !message.notice?.hidden

export type CompactionStats = {
  turns: number
  tokens: number
  firstSeq: number
  lastSeq: number
  messages: number
}

/** active 摘要是否仍与当前可见路径一致（覆盖区间内可见消息数匹配且首尾消息都在路径上）。 */
export const isActiveCompactionValid = (session: Session): boolean => {
  const active = session.activeCompaction
  if (!active) {
    return false
  }
  const visible = getVisibleMessages(session)
  const inRange = visible.filter((message) => {
    const seq = seqOf(message)
    return seq >= active.fromSeq && seq <= active.toSeq
  })
  if (inRange.length === 0) {
    return false
  }
  return (
    visible.some((message) => message.id === active.fromMessageId) &&
    visible.some((message) => message.id === active.toMessageId)
  )
}

/** 计算当前未压缩尾部（有效 active 摘要之后）的轮次/token 统计。 */
export const uncompactedStats = (session: Session): CompactionStats => {
  const visible = getVisibleMessages(session)
  const active = isActiveCompactionValid(session) ? session.activeCompaction : undefined
  const fromSeq = active ? active.toSeq + 1 : 0
  const tail = visible.filter((message) => seqOf(message) > fromSeq)
  let turns = 0
  let tokens = 0
  for (const message of tail) {
    if (isUserTurnStart(message)) {
      turns += 1
    }
    tokens += estimateMessageTokens(message)
  }
  return {
    turns,
    tokens,
    firstSeq: tail[0] ? seqOf(tail[0]) : 0,
    lastSeq: tail.at(-1) ? seqOf(tail.at(-1) as Message) : 0,
    messages: tail.length,
  }
}

export const compactionThreshold = (config: CompactionConfig, maxContextTokens?: number | null): number =>
  Math.max(
    2048,
    Math.floor((typeof maxContextTokens === 'number' && maxContextTokens > 0 ? maxContextTokens : 32000) * config.triggerRatio)
  )

export type CompactionPlan =
  | { ready: true; job: CompactionJob }
  | { ready: false; reason: string }

/**
 * 判断是否应触发压缩并生成不可变快照作业。只读 session 内存窗口（含可见路径尾部）。
 * 返回 ready=false 时 reason 说明原因（阈值未到/已有作业/覆盖尾部不在路径等）。
 */
export const planCompaction = (
  session: Session,
  options: { config?: CompactionConfig; maxContextTokens?: number | null; now?: number } = {}
): CompactionPlan => {
  const config = options.config ?? loadCompactionConfig()
  if (!config.enabled) {
    return { ready: false, reason: 'disabled' }
  }
  if (session.compactionJob) {
    return { ready: false, reason: 'job-exists' }
  }
  const visible = getVisibleMessages(session).filter((message) => seqOf(message) > 0)
  if (visible.length === 0) {
    return { ready: false, reason: 'empty' }
  }
  const active = session.activeCompaction
  // active 有效性分三种：有效（覆盖末尾在当前可见路径）→ 压尾部；失效（被覆盖末尾仍可见但
  // 首尾不连续，如分支切换/编辑）→ 不回退旧摘要、从头重建；覆盖末尾已不在窗口（分页窗口
  // 未加载到旧摘要区域）→ 无法判定，暂不压缩（等待加载到摘要尾部后的回复再评估）。
  let tail = visible.filter((message) => seqOf(message) > (active?.toSeq ?? 0))
  let tailsFromVisibleStart = !active
  if (active) {
    const coversVisible = (id: string) => visible.some((message) => message.id === id)
    if (coversVisible(active.toMessageId)) {
      if (isActiveCompactionValid(session)) {
        tail = visible.filter((message) => seqOf(message) > active.toSeq)
      } else {
        // 重建模式：从可见路径起点开始新摘要；baseOrdinal 仍递增以保持 C_k 序号唯一。
        tail = visible
        tailsFromVisibleStart = true
      }
    } else {
      // 覆盖末尾不在当前窗口（分页窗口只含最近消息且 > covers.toSeq，仍可压尾部；
      // 若窗口整体位于 covers 内则无未压缩尾部 → 不压）。
      tail = visible.filter((message) => seqOf(message) > active.toSeq)
      if (tail.length === 0) {
        return { ready: false, reason: 'active-out-of-window' }
      }
      tailsFromVisibleStart = false
    }
  }
  if (tail.length === 0) {
    return { ready: false, reason: 'empty' }
  }
  let turns = 0
  let tokens = 0
  for (const message of tail) {
    if (isUserTurnStart(message)) {
      turns += 1
    }
    tokens += estimateMessageTokens(message)
  }
  if (turns < config.minTurns) {
    return { ready: false, reason: 'too-few-turns' }
  }
  const threshold = compactionThreshold(config, options.maxContextTokens)
  const hitThreshold = tokens >= threshold || turns >= config.maxTurns
  if (!hitThreshold) {
    return { ready: false, reason: 'below-threshold' }
  }
  const first = tail[0] as Message
  const last = tail[tail.length - 1] as Message
  const job: CompactionJob = {
    id: `job-${(options.now ?? Date.now())}-${(active?.ordinal ?? 0) + 1}`,
    baseOrdinal: active?.ordinal ?? 0,
    fromSeq: seqOf(first),
    toSeq: seqOf(last),
    fromMessageId: first.id,
    toMessageId: last.id,
    turnFrom: 1,
    turnTo: turns,
    createdAt: options.now ?? Date.now(),
    attempt: 0,
    status: 'pending',
  }
  void tailsFromVisibleStart
  return { ready: true, job }
}

const COMPACTION_SYSTEM_PROMPT =
  '你是对话压缩助手。把给出的历史对话（含用户提问、助手回答、工具与事件要点）压缩为简洁但信息完整的摘要，' +
  '保留：用户目标与约束、已确认的事实/决定、关键数字与名称、未完成事项与待办、重要的用户偏好。' +
  '使用第三人称条目式中文（或原文语言）输出；不要编造，不要输出无关客套。'

/** 单次请求允许的摘要输入最大字符数；超过时分批折叠（保持内存有界）。 */
const MAX_TRANSCRIPT_CHARS = 40000
const COMPACTION_MAX_TOKENS = 2048
const COMPACTION_TEMPERATURE = 0.3
const COMPACTION_SOURCE_MAX_CHARS = 30000

const formatTranscriptLine = (message: Message & { seq: number }): string => {
  const role = message.role === 'user' ? '用户' : '助手'
  let text = messageText(message)
  if (text.length > COMPACTION_SOURCE_MAX_CHARS) {
    text = `${text.slice(0, COMPACTION_SOURCE_MAX_CHARS)}\n…（本条过长已截断）`
  }
  return `#${message.seq} ${role}: ${text}`
}

const callSummaryModel = async (input: { summary?: string; transcript: string }, signal: AbortSignal): Promise<string> => {
  const config = getGatewayConfig()
  if (!config) {
    throw new Error('missing-gateway-config')
  }
  const model = config.model
  const messages: MessageParam[] = []
  const summaryText = input.summary?.trim()
    ? `【已有摘要（C_prev）】\n${input.summary.trim()}\n\n【新增对话】\n${input.transcript}`
    : `【对话】\n${input.transcript}`
  messages.push({
    role: 'user',
    content: `${summaryText}\n\n请输出合并后的最新摘要（只输出摘要正文）。`,
  })
  let text = ''
  const events = streamMessage(
    config.apiKey,
    config.baseUrl,
    {
      model,
      system: COMPACTION_SYSTEM_PROMPT,
      messages,
      thinking: { type: 'disabled' },
      temperature: COMPACTION_TEMPERATURE,
      max_tokens: COMPACTION_MAX_TOKENS,
    },
    signal
  )
  for await (const event of events) {
    if (event.type === 'content_block_start' && event.content_block.type === 'text') {
      text += event.content_block.text
    } else if (
      event.type === 'content_block_delta' &&
      event.delta.type === 'text_delta'
    ) {
      text += event.delta.text
    }
  }
  return text.trim()
}

export type RunCompactionResult =
  | { ok: true; record: CompactionRecord }
  | { ok: false; error: string; aborted?: boolean }

export type RunCompactionOptions = {
  signal?: AbortSignal
  /** 覆盖模型配置（探针/测试） */
  maxSummaryChars?: number
  /** 单批 transcript 最大字符数（测试可调小以验证折叠） */
  maxTranscriptChars?: number
  now?: number
}

/**
 * 执行压缩作业：按块读取快照范围（fromSeq..toSeq）的可见路径消息并摘要；
 * 输入超过单批上限时按批次滚动折叠（内存有界）。成功后单事务写 CompactionRecord 与摘要引用。
 */
export const runCompactionJob = async (
  sessionId: string,
  job: CompactionJob,
  options: RunCompactionOptions = {}
): Promise<RunCompactionResult> => {
  const controller = new AbortController()
  const onOuterAbort = () => controller.abort()
  options.signal?.addEventListener('abort', onOuterAbort, { once: true })
  const maxChars = options.maxSummaryChars ?? loadCompactionConfig().maxSummaryChars
  const batchLimit = Math.max(2000, options.maxTranscriptChars ?? MAX_TRANSCRIPT_CHARS)
  try {
    const summary = await db.getStoredSummary(sessionId)
    if (!summary) {
      return { ok: false, error: 'SESSION_NOT_FOUND' }
    }
    const baseOrdinal = job.baseOrdinal
    const nextOrdinal = baseOrdinal + 1
    // 幂等：目标序号的记录已存在且覆盖末尾一致 → 复用并按需补齐摘要引用。
    const existing = await db.getCompactionRecord(sessionId, nextOrdinal)
    if (existing && existing.covers.toSeq === job.toSeq && existing.covers.toMessageId === job.toMessageId) {
      await db.commitCompactionResult(sessionId, existing)
      return { ok: true, record: existing }
    }
    let previousSummary = ''
    if (baseOrdinal > 0 && job.fromSeq > 1) {
      const previous = await db.getCompactionRecord(sessionId, baseOrdinal)
      // 前序摘要已缺失（如切换分支重建时不复用旧摘要）：允许无前序新建。
      if (previous) {
        previousSummary = previous.content
      }
    }
    // 读取快照范围（可见路径消息，按块读取，单批 ≤ batchLimit 字符）。
    const leafMessageId = summary.leafMessageId
    const messages = await loadVisiblePathRange(sessionId, leafMessageId, job.fromSeq, job.toSeq)
    if (messages.length === 0) {
      return { ok: false, error: 'EMPTY_COMPACTION_RANGE' }
    }
    const first = messages[0]
    const last = messages[messages.length - 1]
    if (!first || !last) {
      return { ok: false, error: 'EMPTY_COMPACTION_RANGE' }
    }
    let rollingSummary = previousSummary
    let batch: string[] = []
    let batchChars = 0
    const flush = async () => {
      if (batch.length === 0) {
        return
      }
      const transcript = batch.join('\n')
      const result = await callSummaryModel(
        rollingSummary ? { summary: rollingSummary, transcript } : { transcript },
        controller.signal
      )
      rollingSummary = normalizeSummaryText(result, maxChars)
      batch = []
      batchChars = 0
    }
    for (const message of messages) {
      const line = formatTranscriptLine(message)
      if (batchChars > 0 && batchChars + line.length > batchLimit) {
        await flush()
      }
      batch.push(line)
      batchChars += line.length
    }
    await flush()
    if (!rollingSummary) {
      return { ok: false, error: 'EMPTY_SUMMARY' }
    }
    // 轮次统计（user 轮次数）
    let turns = 0
    for (const message of messages) {
      if (isUserTurnStart(message)) {
        turns += 1
      }
    }
    const now = options.now ?? Date.now()
    const record: CompactionRecord = {
      id: `C${nextOrdinal}`,
      sessionId,
      ordinal: nextOrdinal,
      content: rollingSummary,
      covers: {
        fromSeq: job.fromSeq,
        toSeq: job.toSeq,
        fromMessageId: first.id,
        toMessageId: last.id,
        turnFrom: 1,
        turnTo: turns,
        messageCount: messages.length,
      },
      baseOrdinal,
      model: getGatewayConfig()?.model ?? null,
      createdAt: now,
      source: 'auto',
    }
    const committed = await db.commitCompactionResult(sessionId, record)
    if (!committed) {
      return { ok: false, error: 'SESSION_GONE' }
    }
    return { ok: true, record }
  } catch (error) {
    if (controller.signal.aborted || options.signal?.aborted) {
      return { ok: false, error: 'ABORTED', aborted: true }
    }
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    options.signal?.removeEventListener('abort', onOuterAbort)
  }
}

/** 将作业标记为失败（attempt+1，保留同一快照供重试/恢复）。 */
export const markJobFailed = async (sessionId: string, job: CompactionJob, error: string): Promise<CompactionJob> => {
  const next: CompactionJob = {
    ...job,
    attempt: job.attempt + 1,
    status: 'failed',
    error,
  }
  await db.setCompactionJob(sessionId, next)
  return next
}

/** 会话列表/工具面展示的压缩元数据（不含摘要正文）。 */
export const compactionMetaOf = (session: Session): {
  activeOrdinal: number
  activeCoversToSeq: number
  activeCoversToMessageId: string
  compactedCount: number
  jobPending: boolean
} | null => {
  const active = session.activeCompaction
  if (!active && !session.compactionJob) {
    return null
  }
  return {
    activeOrdinal: active?.ordinal ?? 0,
    activeCoversToSeq: active?.toSeq ?? 0,
    activeCoversToMessageId: active?.toMessageId ?? '',
    compactedCount: session.compactionCount ?? active?.ordinal ?? 0,
    jobPending: Boolean(session.compactionJob),
  }
}

