/**
 * 会话自动压缩（隐藏摘要 C_k）：
 * - 表面消息 1..N（seq 追加序）永不删除；达到阈值时异步摘要为 C_{k+1}，
 *   请求上下文变为 [C_{k+1}, seq > covers.toSeq]；
 * - 独立流式请求，不占 streaming、不阻塞用户继续发送；
 * - 作业快照（含 snapshotLeafMessageId 与连续覆盖范围）持久化在 sessionSummaries.compactionJob，
 *   失败重试/崩溃后按同一快照幂等重跑；提交带守卫（ordinal/lastSeq/连续性/leaf 不变）。
 */
import { streamMessage } from '../api/client.js'
import type { MessageParam } from '../api/types.js'
import { getGatewayConfig } from '../config.js'
import { getVisibleMessages } from './branches.js'
import { normalizeSummaryText, estimateMessageTokens, isUserTurnStart } from './compactionText.js'
import { summaryState, summaryStateAsync } from './compactionState.js'
import * as db from './db.js'
import { getMessageById, iterateVisiblePathBackwards, iterateVisiblePathForward } from './path.js'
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

/** localStorage 契约：`chat-demo:compaction` 存 JSON（enabled/triggerRatio/maxTurns/minTurns/maxSummaryChars）。 */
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

export { estimateMessageTokens, isUserTurnStart }

const seqOf = (message: Message): number => (message as SequencedMessage).seq ?? 0

export type CompactionStats = {
  turns: number
  tokens: number
  firstSeq: number
  lastSeq: number
  messages: number
}

/** active 摘要是否仍与当前可见路径一致（P0-1：窗口起点之外不等于失效，见 summaryState）。 */
export const isActiveCompactionValid = (session: Session): boolean => summaryState(session) === 'valid'

/** 计算当前未压缩尾部（有效 active 摘要之后）的轮次/token 统计（P2-4：> active.toSeq，含 toSeq+1）。 */
export const uncompactedStats = (session: Session): CompactionStats => {
  const visible = getVisibleMessages(session)
  const active = summaryState(session) === 'valid' ? session.activeCompaction : undefined
  const fromExclusive = active ? active.toSeq : 0
  const tail = visible.filter((message) => seqOf(message) > fromExclusive)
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

export type PlanCompactionOptions = {
  config?: CompactionConfig
  maxContextTokens?: number | null
  now?: number
}

/**
 * 判断是否应触发压缩并生成不可变快照作业（P0-3：覆盖区间必须连续，不允许窗口尾部缺口）：
 * - summaryState valid：fromSeq = active.toSeq+1，baseOrdinal = active.ordinal；
 * - summaryState invalid（分支/编辑破坏）：重建，fromSeq = 当前可见路径实际首条 seq（`rebuild=true`），
 *   不注入旧前序摘要，ordinal = active.ordinal+1；
 * - summaryState none：fromSeq = 当前可见路径实际首条 seq，baseOrdinal = 0；
 * - 可见路径首条 seq 可 > 1（根被编辑/重发后新分支 seq 从会话级 lastSeq 递增）：P1-B 不再硬编码 1，
 *   取 rootMessageId 的 seq（缺失/不在库时退化沿路径回溯到链尾）；提交守卫校验 parentId===null 根约束；
 * - toSeq/ snapshotLeaf = 当前可见路径末端（session 最新叶子；调用方应保证已落盘）。
 * 阈值统计从快照叶子沿可见路径回溯到 fromSeq（按块/fallback，有界），命中即提前停止。
 */
export const planCompaction = async (
  sessionId: string,
  session: Session,
  options: PlanCompactionOptions = {}
): Promise<CompactionPlan> => {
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
  const lastVisible = visible[visible.length - 1] as Message
  const toSeq = seqOf(lastVisible)
  const snapshotLeaf = lastVisible.id
  if (toSeq <= 0) {
    return { ready: false, reason: 'empty' }
  }
  // 可见路径实际起点（P1-B）：rootMessageId 对应消息的 seq（根被编辑后可为 641 等 >1），
  // 缺失或不在库时沿当前可见路径回溯到链尾取最低 seq 消息。
  let pathStart: { id: string; seq: number } | undefined
  if (session.rootMessageId) {
    const root = await getMessageById(sessionId, session.rootMessageId, session.messages)
    if (root) {
      pathStart = { id: root.id, seq: root.seq }
    }
  }
  if (!pathStart) {
    for await (const message of iterateVisiblePathBackwards(
      sessionId,
      snapshotLeaf,
      1,
      session.messages
    )) {
      pathStart = { id: message.id, seq: message.seq }
    }
  }
  if (!pathStart) {
    return { ready: false, reason: 'empty' }
  }
  // 窗口看不到覆盖末端时异步校验可见路径上 toMessageId 仍是对应边界；分支切换 → 重建。
  const state = await summaryStateAsync(sessionId, session)
  const active = state === 'valid' || state === 'invalid' ? session.activeCompaction : undefined
  let baseOrdinal = 0
  let fromSeq = pathStart.seq
  let rebuild = false
  if (state === 'valid' && active) {
    baseOrdinal = active.ordinal
    fromSeq = active.toSeq + 1
  } else if (state === 'invalid' && active) {
    baseOrdinal = active.ordinal
    fromSeq = pathStart.seq
    rebuild = true
  }
  if (fromSeq > toSeq) {
    return { ready: false, reason: 'up-to-date' }
  }
  // 阈值统计：从快照叶子回溯到 fromSeq；命中阈值且满足 minTurns 即停止（避免扫描整段历史）。
  const threshold = compactionThreshold(config, options.maxContextTokens)
  let turns = 0
  let tokens = 0
  let hit = false
  for await (const message of iterateVisiblePathBackwards(
    sessionId,
    snapshotLeaf,
    fromSeq,
    session.messages
  )) {
    if (message.seq > toSeq) {
      continue
    }
    if (isUserTurnStart(message)) {
      turns += 1
    }
    tokens += estimateMessageTokens(message)
    if (turns >= config.minTurns && (tokens >= threshold || turns >= config.maxTurns)) {
      hit = true
      break
    }
  }
  if (!hit) {
    return { ready: false, reason: 'below-threshold' }
  }
  // 首条 id：从快照叶子沿可见路径回溯到 fromSeq 且 seq 匹配（分支稀疏/窗口截断时不能盲取 root）。
  // 无 active / rebuild 时 fromSeq 为路径实际首条，直接采用 pathStart（其必为路径首条且 seq===fromSeq）。
  let firstId = ''
  if (!(active && state === 'valid') && fromSeq === pathStart.seq) {
    firstId = pathStart.id
  } else {
    for await (const message of iterateVisiblePathBackwards(
      sessionId,
      snapshotLeaf,
      fromSeq,
      session.messages
    )) {
      if (message.seq === fromSeq) {
        firstId = message.id
        break
      }
    }
  }
  if (!firstId) {
    return { ready: false, reason: 'path-discontinuous' }
  }
  const job: CompactionJob = {
    id: `job-${(options.now ?? Date.now())}-${baseOrdinal + 1}`,
    ordinal: baseOrdinal + 1,
    baseOrdinal,
    ...(rebuild ? { rebuild: true } : {}),
    fromSeq,
    toSeq,
    fromMessageId: firstId,
    toMessageId: lastVisible.id,
    snapshotLeafMessageId: snapshotLeaf,
    turnFrom: 1,
    turnTo: turns,
    createdAt: options.now ?? Date.now(),
    attempt: 0,
    status: 'pending',
  }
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
  const plain = message.role === 'user'
    ? message.content || (message.notice ? `${message.notice.name || message.notice.title || ''}｜${message.notice.description || message.notice.text || ''}` : '')
    : message.blocks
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
  let text = plain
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
  | { ok: false; error: string; aborted?: boolean; stale?: boolean }

export type RunCompactionOptions = {
  signal?: AbortSignal
  /** 覆盖模型配置（探针/测试） */
  maxSummaryChars?: number
  /** 单批 transcript 最大字符数（测试可调小以验证折叠） */
  maxTranscriptChars?: number
  now?: number
}

/**
 * 执行压缩作业（P1-2：快照自包含不可变）：
 * - 用 job.snapshotLeafMessageId 与 job.fromMessageId/toMessageId 校验快照仍连续；
 * - 从 fromMessageId 沿 selectedChildId 正向逐条流式读取（内存有界），seq 必须连续无空洞；
 * - 前序摘要仅在非 rebuild 且 previous.toSeq === job.fromSeq-1 且首条 parentId 对齐时注入；
 * - 提交带守卫（expectedLeaf=snapshotLeaf），陈旧/重复/低序/覆盖不连续返回 stale，不覆盖 active。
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
    const ordinal = job.ordinal ?? job.baseOrdinal + 1
    // 幂等：目标记录已存在且快照完全一致 → 复用（若提交守卫判定 stale 则按 stale 返回）。
    const existing = await db.getCompactionRecord(sessionId, ordinal)
    if (
      existing &&
      existing.ordinal === ordinal &&
      existing.baseOrdinal === job.baseOrdinal &&
      existing.covers.fromSeq === job.fromSeq &&
      existing.covers.toSeq === job.toSeq &&
      existing.covers.toMessageId === job.toMessageId
    ) {
      const status = await db.commitCompactionResult(sessionId, existing, {
        expectedLeafMessageId: job.snapshotLeafMessageId,
      })
      if (status === 'committed' || status === 'idempotent') {
        return { ok: true, record: existing }
      }
      return { ok: false, error: status === 'missing' ? 'SESSION_GONE' : 'SNAPSHOT_STALE', stale: true }
    }
    // 快照首条与连续性校验从 fromMessageId 正向读取（流式，不整体加载）。
    const first = await getMessageById(sessionId, job.fromMessageId, undefined)
    if (!first || first.seq !== job.fromSeq) {
      return { ok: false, error: 'SNAPSHOT_STALE', stale: true }
    }
    let previousSummary = ''
    if (!job.rebuild && job.baseOrdinal > 0) {
      const previous = await db.getCompactionRecord(sessionId, job.baseOrdinal)
      if (previous) {
        // 非重建必须紧接前序摘要覆盖末尾：首条父节点即前序 toMessageId（seq 可因分支稀疏 > toSeq+1）。
        if (first.parentId !== previous.covers.toMessageId) {
          return { ok: false, error: 'SNAPSHOT_STALE', stale: true }
        }
        previousSummary = previous.content
      }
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
    let prev: db.StoredMessage | undefined
    let lastSeq = 0
    let lastId = ''
    let turns = 0
    let streamed = 0
    let sawFrom = false
    for await (const message of iterateVisiblePathForward(sessionId, job.fromMessageId, {
      maxSeq: job.toSeq,
    })) {
      if (!prev) {
        if (message.seq !== job.fromSeq) {
          return { ok: false, error: 'SNAPSHOT_STALE', stale: true }
        }
        sawFrom = true
      } else {
        // 可见路径必须沿 parentId 相邻且 seq 严格递增（分支选择可在 seq 上跳跃，但路径覆盖
        // [fromSeq..toSeq] 内所有可见消息，无空洞；P0-3/P1-2）。
        if (message.parentId !== prev.id || message.seq <= prev.seq) {
          return { ok: false, error: 'SNAPSHOT_STALE', stale: true }
        }
      }
      if (isUserTurnStart(message)) {
        turns += 1
      }
      prev = message
      streamed += 1
      lastSeq = message.seq
      lastId = message.id
      const line = formatTranscriptLine(message)
      if (batchChars > 0 && batchChars + line.length > batchLimit) {
        await flush()
      }
      batch.push(line)
      batchChars += line.length
    }
    if (!sawFrom || !prev || lastSeq !== job.toSeq || lastId !== job.toMessageId) {
      return { ok: false, error: 'SNAPSHOT_STALE', stale: true }
    }
    await flush()
    if (!rollingSummary) {
      return { ok: false, error: 'EMPTY_SUMMARY' }
    }
    const now = options.now ?? Date.now()
    const record: CompactionRecord = {
      id: `C${ordinal}`,
      sessionId,
      ordinal,
      content: rollingSummary,
      covers: {
        fromSeq: job.fromSeq,
        toSeq: job.toSeq,
        fromMessageId: job.fromMessageId,
        toMessageId: job.toMessageId,
        turnFrom: 1,
        turnTo: turns,
        messageCount: streamed,
      },
      baseOrdinal: job.baseOrdinal,
      ...(job.rebuild ? { rebuild: true } : {}),
      model: getGatewayConfig()?.model ?? null,
      createdAt: now,
      source: 'auto',
    }
    const status = await db.commitCompactionResult(sessionId, record, {
      expectedLeafMessageId: job.snapshotLeafMessageId,
    })
    if (status === 'committed' || status === 'idempotent') {
      return { ok: true, record }
    }
    if (status === 'missing') {
      return { ok: false, error: 'SESSION_GONE' }
    }
    return { ok: false, error: 'SNAPSHOT_STALE', stale: true }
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
