/**
 * someevents：事件订阅与 SSE 消费（契约 §3，spec trade-e2ee / chat-trade-ui / miniapp-trade）。
 *
 * - API：`someevents.sub({topic,from,subid})` / `querySub({from})` / `unSub({subid,from})` / `publish(topic,data)`；
 * - SSE：登录且运行时配置就绪后，用 fetch 流 + 现有 `readServerSentEvents` 解析
 *   `GET /api/chat/events/stream`（Authorization: Bearer；非 EventSource），支持 Last-Event-Id / ?since 补发、
 *   忽略心跳、指数退避重连、切账号/登出断开；
 * - 事件分发：
 *   - `from` 为 chatSession.id → 调 chat store `injectEventUserMessage` 注入 `[FROM <topic>]` 用户消息并触发 AI 回复；
 *   - `from` 为 `miniapp:<appId>` → 调 host `deliverMiniAppEvent` 向打开的小程序 postMessage `fde2e:miniapp:event`；
 *   - 按 (seq, from, subid) 去重，防重连补发重复注入；
 * - 同步注册 WebMCP 工具：someevents_sub / someevents_query_sub / someevents_unsub / someevents_list / someevents_publish。
 */
import { create } from 'zustand'
import { HIVE_ENABLED, useRuntimeConfig } from '../config.js'
import { getHiveToken, useHiveSession } from '../hive.js'
import { readServerSentEvents } from '../api/sse.js'
import { dispatchDmRelay, hasDmRelayListener, setDmRelayListener } from '../dm/relayBus.js'
import { deliverMiniAppEvent, noteMiniAppFrom } from '../miniapp/host.js'
import {
  registerTool,
  WebMcpToolError,
  type WebMcpToolOutcome,
} from '../webmcp/registry.js'
import {
  deleteEventSubscription,
  listEventSubscriptions,
  publishEvent,
  createEventSubscription,
  openEventStream,
  type TradeSubscription,
} from '../trade/api.js'

export type SomeEventsState = {
  connected: boolean
  connecting: boolean
  /** 最近收到的事件 seq（用于 Last-Event-Id 补发） */
  lastSeq: number | null
  lastEventAt: number | null
  lastError: string | null
  retryAttempt: number
  subscriptions: TradeSubscription[]
  /** 最近一次事件（轻量摘要，UI 可订阅展示） */
  lastEvent: { seq: number; topic: string; from: string; subid: string; data: unknown; createdAt?: string } | null
}

export const useSomeEvents = create<SomeEventsState>(() => ({
  connected: false,
  connecting: false,
  lastSeq: null,
  lastEventAt: null,
  lastError: null,
  retryAttempt: 0,
  subscriptions: [],
  lastEvent: null,
}))

export type SomeEventFrame = {
  seq: number
  topic: string
  subid: string
  from: string
  data: unknown
  createdAt?: string
}

/** 全局唯一跨会话订阅（覆盖所有会话来源的消息）：session:inbox */
export const SESSION_INBOX_SUBID = 'session-inbox'
export const SESSION_INBOX_FROM = 'session:inbox'
export const SESSION_INBOX_TOPIC = 'session:inbox'

/** 跨会话消息 payload（someevents.publish('session:inbox', data)） */
export type CrossSessionMessage = {
  type: 'session.message'
  toSessionId: string
  fromSessionId: string
  text: string
  messageId: string
}

export type CrossSessionRouteResult =
  | { ok: true; sessionId: string; messageId: string }
  | { ok: false; error: string; message: string; sessionId?: string }

const crossSessionSeen = new Set<string>()
const crossSessionOrder: string[] = []
/** 正在注入中的 messageId（并发同 messageId 占用，防重复注入；失败释放、成功记 seen） */
const crossSessionInFlight = new Set<string>()
const CROSS_SESSION_SEEN_LIMIT = 2000

const rememberCrossMessage = (messageId: string): boolean => {
  if (crossSessionSeen.has(messageId)) {
    return false
  }
  crossSessionSeen.add(messageId)
  crossSessionOrder.push(messageId)
  if (crossSessionOrder.length > CROSS_SESSION_SEEN_LIMIT) {
    const oldest = crossSessionOrder.shift()
    if (oldest !== undefined) {
      crossSessionSeen.delete(oldest)
    }
  }
  return true
}

const isCrossSessionMessage = (value: unknown): value is CrossSessionMessage => {
  if (value === null || typeof value !== 'object') {
    return false
  }
  const record = value as Record<string, unknown>
  return (
    record.type === 'session.message' &&
    typeof record.toSessionId === 'string' &&
    record.toSessionId.length > 0 &&
    typeof record.fromSessionId === 'string' &&
    record.fromSessionId.length > 0 &&
    typeof record.text === 'string' &&
    typeof record.messageId === 'string' &&
    record.messageId.length > 0
  )
}

/**
 * 跨会话消息路由（全局订阅 / session_send_message 本地兜底共用；按 messageId 去重）：
 * 目标会话 busy 返回 SESSION_BUSY 不注入；不存在返回 SESSION_NOT_FOUND；
 * 注入内容 `[FROM session:<fromSessionId>]\n<text>`，name = `session:<fromSessionId>`。
 */
export const routeCrossSessionMessage = async (
  data: unknown
): Promise<CrossSessionRouteResult> => {
  if (!isCrossSessionMessage(data)) {
    return { ok: false, error: 'E_VALIDATION', message: '跨会话消息格式不合法' }
  }
  const { toSessionId, fromSessionId, text, messageId } = data
  if (toSessionId === fromSessionId) {
    return { ok: false, error: 'E_VALIDATION', message: '不能向来源会话本身发送跨会话消息' }
  }
  if (crossSessionSeen.has(messageId)) {
    return { ok: true, sessionId: toSessionId, messageId }
  }
  if (crossSessionInFlight.has(messageId)) {
    // 并发同 messageId：另一路正在注入，视为已接受（不会重复注入）
    return { ok: true, sessionId: toSessionId, messageId }
  }
  crossSessionInFlight.add(messageId)
  const name = `session:${fromSessionId}`
  const content = `[FROM ${name}]\n${text}`
  try {
    const chatStore = await import('../chat/store.js')
    const result = await chatStore.injectEventUserMessage(toSessionId, name, content)
    if (!result.ok) {
      // 忙/会话不可用时不去重：发送方可用同一 messageId 重试
      return {
        ok: false,
        error: result.error,
        message: result.message,
        sessionId: toSessionId,
      }
    }
    rememberCrossMessage(messageId)
    return { ok: true, sessionId: toSessionId, messageId }
  } catch (error) {
    return {
      ok: false,
      error: 'SESSION_INJECT_FAILED',
      message: error instanceof Error ? error.message : '会话注入失败',
      sessionId: toSessionId,
    }
  } finally {
    crossSessionInFlight.delete(messageId)
  }
}

export type SomeEventListener = (event: SomeEventFrame) => void
const eventListeners = new Set<SomeEventListener>()

/** 订阅所有已匹配事件（UI/调试用；返回取消函数） */
export const subscribeEvents = (listener: SomeEventListener): (() => void) => {
  eventListeners.add(listener)
  return () => {
    eventListeners.delete(listener)
  }
}

const emitEvent = (event: SomeEventFrame) => {
  for (const listener of [...eventListeners]) {
    try {
      listener(event)
    } catch {
      // 监听器异常不影响 SSE 消费
    }
  }
}

/** API 错误 → 可读文案（与 trade store 保持一致的 E_* 语义） */
const eventErrorMessage = (error: unknown): string => {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (code === 'E_SUBSCRIPTION_EXISTS') {
      return '订阅标识已存在但来源不同'
    }
    if (code === 'E_TOPIC_FORBIDDEN') {
      return '无权发布该主题'
    }
    if (typeof code === 'string' && code === 'E_NETWORK') {
      return '网络异常，请检查网络后重试'
    }
  }
  return error instanceof Error && error.message ? error.message : '事件服务请求失败'
}

// ---------------------------------------------------------------------------
// 本地订阅缓存
// ---------------------------------------------------------------------------

const subscriptionCache = new Map<string, TradeSubscription>()

const cacheSubscription = (subscription: TradeSubscription) => {
  subscriptionCache.set(subscription.subid, subscription)
  if (subscription.from.startsWith('miniapp:')) {
    noteMiniAppFrom(subscription.from)
  }
}

const syncSubscriptionsState = () => {
  useSomeEvents.setState({
    subscriptions: [...subscriptionCache.values()].sort((a, b) => a.subid.localeCompare(b.subid)),
  })
}

const validateSubInput = (input: { topic?: unknown; from?: unknown; subid?: unknown }) => {
  const topic = typeof input.topic === 'string' ? input.topic.trim() : ''
  const from = typeof input.from === 'string' ? input.from.trim() : ''
  const subid = typeof input.subid === 'string' && input.subid.trim() ? input.subid.trim() : ''
  if (!/^[A-Za-z0-9._:-]+$/.test(topic) || topic.length < 1 || topic.length > 200) {
    throw new WebMcpToolError('E_VALIDATION', 'topic 不合法')
  }
  if (!from || from.length > 128) {
    throw new WebMcpToolError('E_VALIDATION', 'from 不合法')
  }
  if (subid && (!/^[A-Za-z0-9._:-]+$/.test(subid) || subid.length > 64)) {
    throw new WebMcpToolError('E_VALIDATION', 'subid 不合法')
  }
  return { topic, from, subid }
}

const randomSubid = (): string => {
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  return `sub-${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`
}

// ---------------------------------------------------------------------------
// API 封装：someevents.sub / querySub / unSub / publish
// ---------------------------------------------------------------------------

export type SomeEventsSubInput = { topic: string; from: string; subid?: string }

const sub = async (input: SomeEventsSubInput): Promise<TradeSubscription> => {
  const { topic, from, subid } = validateSubInput(input)
  const payload = { topic, from, subid: subid || randomSubid() }
  try {
    const res = await createEventSubscription(payload)
    cacheSubscription(res.subscription)
    syncSubscriptionsState()
    // 新订阅后确保 SSE 处于连接状态（可能之前未登录/断开）
    refreshConnection()
    return res.subscription
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error) {
      const code = (error as { code?: unknown }).code
      if (code === 'E_SUBSCRIPTION_EXISTS') {
        throw new WebMcpToolError('E_SUBSCRIPTION_EXISTS', '订阅标识已存在但来源不同')
      }
    }
    throw new WebMcpToolError(
      'E_EVENTS_REQUEST',
      eventErrorMessage(error)
    )
  }
}

const querySub = async (params: { from?: string } = {}): Promise<TradeSubscription[]> => {
  try {
    const res = await listEventSubscriptions(params.from ? { from: params.from } : {})
    for (const item of res.items) {
      cacheSubscription(item)
    }
    if (!params.from) {
      // 全量刷新时替换缓存中的服务端条目；保留全局 session-inbox 缓存（服务端可能因失败未回）
      const ids = new Set(res.items.map((item) => item.subid))
      for (const key of [...subscriptionCache.keys()]) {
        if (!ids.has(key) && key !== SESSION_INBOX_SUBID) {
          subscriptionCache.delete(key)
        }
      }
    }
    syncSubscriptionsState()
    return res.items
  } catch (error) {
    throw new WebMcpToolError('E_EVENTS_REQUEST', eventErrorMessage(error))
  }
}

const unSub = async (input: { subid: string; from?: string }): Promise<{ ok: boolean }> => {
  const subid = typeof input.subid === 'string' ? input.subid.trim() : ''
  if (!/^[A-Za-z0-9._:-]+$/.test(subid) || subid.length > 64) {
    throw new WebMcpToolError('E_VALIDATION', 'subid 不合法')
  }
  if (subid === SESSION_INBOX_SUBID || input.from === SESSION_INBOX_FROM) {
    // 全局跨会话订阅不可取消（AI/用户/失败重试共用）：按 subid 或 from=session:inbox 都拒绝
    throw new WebMcpToolError('FORBIDDEN', 'session:inbox 全局订阅不可取消')
  }
  try {
    await deleteEventSubscription(subid, input.from ? { from: input.from } : {})
    subscriptionCache.delete(subid)
    syncSubscriptionsState()
    return { ok: true }
  } catch (error) {
    throw new WebMcpToolError('E_EVENTS_REQUEST', eventErrorMessage(error))
  }
}

const publish = async (
  topic: string,
  data: unknown
): Promise<{ seq: number; topic: string; data: unknown; createdAt: string }> => {
  try {
    const res = await publishEvent({ topic, data })
    return res.event
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error) {
      const code = (error as { code?: unknown }).code
      if (code === 'E_TOPIC_FORBIDDEN') {
        throw new WebMcpToolError('E_TOPIC_FORBIDDEN', '无权发布该主题（仅本人 session: 主题可发布）')
      }
    }
    throw new WebMcpToolError('E_EVENTS_REQUEST', eventErrorMessage(error))
  }
}

// ---------------------------------------------------------------------------
// SSE 连接：fetch 流 + Last-Event-Id 补发 + 指数退避重连
// ---------------------------------------------------------------------------

const RETRY_BASE_MS = 1_000
const RETRY_MAX_MS = 30_000
const SEEN_EVENT_LIMIT = 5_000

type ActiveStream = {
  controller: AbortController
  token: string
  generation: number
}

let activeStream: ActiveStream | null = null
let retryTimer: ReturnType<typeof setTimeout> | null = null
let generation = 0
let lastEventId: string | null = null
let lastSeq = 0
/** lastEventId 作用域账号：切账号后重置 */
let lastEventAccountId: string | null = null
const seenEventKeys = new Set<string>()
const seenOrder: string[] = []

const rememberSeen = (key: string): boolean => {
  if (seenEventKeys.has(key)) {
    return false
  }
  seenEventKeys.add(key)
  seenOrder.push(key)
  if (seenOrder.length > SEEN_EVENT_LIMIT) {
    const oldest = seenOrder.shift()
    if (oldest !== undefined) {
      seenEventKeys.delete(oldest)
    }
  }
  return true
}

export const resetEventsState = () => {
  generation += 1
  stopEventsStream()
  lastEventId = null
  lastSeq = 0
  lastEventAccountId = null
  seenEventKeys.clear()
  seenOrder.length = 0
  subscriptionCache.clear()
  crossSessionSeen.clear()
  crossSessionOrder.length = 0
  crossSessionInFlight.clear()
  useSomeEvents.setState({
    connected: false,
    connecting: false,
    lastSeq: null,
    lastEventAt: null,
    lastError: null,
    retryAttempt: 0,
    subscriptions: [],
    lastEvent: null,
  })
}

const clearRetryTimer = () => {
  if (retryTimer !== null) {
    clearTimeout(retryTimer)
    retryTimer = null
  }
}

const stopEventsStream = () => {
  clearRetryTimer()
  const current = activeStream
  activeStream = null
  if (current) {
    try {
      current.controller.abort()
    } catch {
      // ignore
    }
  }
  useSomeEvents.setState({ connected: false, connecting: false })
}

const eventsSessionReady = (): { token: string; accountId: string } | null => {
  if (!HIVE_ENABLED) {
    return null
  }
  const token = getHiveToken()
  const account = useHiveSession.getState().account
  if (!token || !account) {
    return null
  }
  // 配置就绪：Hive 模式下登录后 reloadRuntimeConfig 完成（ready=true 且 config 非空）
  const runtime = useRuntimeConfig.getState()
  if (!runtime.ready) {
    return null
  }
  return { token, accountId: account.id }
}

const scheduleReconnect = (streamGen: number) => {
  if (streamGen !== generation) {
    return
  }
  clearRetryTimer()
  const attempt = useSomeEvents.getState().retryAttempt
  const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** attempt)
  // 轻微抖动，避免多标签页同时重连
  const jitter = Math.floor(Math.random() * 250)
  useSomeEvents.setState({ retryAttempt: attempt + 1 })
  retryTimer = setTimeout(() => {
    retryTimer = null
    if (streamGen === generation) {
      void connectEventsStream()
    }
  }, delay + jitter)
}

const handleFrameData = async (payload: unknown): Promise<void> => {
  if (payload === null || typeof payload !== 'object') {
    return
  }
  const record = payload as Record<string, unknown>
  const seq = typeof record.seq === 'number' ? record.seq : Number(record.seq)
  const topic = typeof record.topic === 'string' ? record.topic : ''
  const from = typeof record.from === 'string' ? record.from : ''
  const subid = typeof record.subid === 'string' ? record.subid : ''
  const data = record.data
  const createdAt = typeof record.createdAt === 'string' ? record.createdAt : undefined
  if (!Number.isFinite(seq) || seq <= 0 || !topic) {
    return
  }
  // 同 seq 同 from 只处理一次（同一 from 同主题多个 subid 会各收一帧，避免重复注入/重复投递）；
  // 无 from（如发布事件/账户主题广播）时退回 subid 维度。
  const dedupeKey = from ? `${seq}|${from}` : `${seq}|${subid}`
  if (!rememberSeen(dedupeKey)) {
    return
  }
  if (seq > lastSeq) {
    lastSeq = seq
    lastEventId = String(seq)
  }
  const frame: SomeEventFrame = {
    seq,
    topic,
    subid,
    from,
    data,
    ...(createdAt ? { createdAt } : {}),
  }
  useSomeEvents.setState({
    lastSeq: lastSeq || null,
    lastEventAt: Date.now(),
    lastEvent: frame,
  })
  emitEvent(frame)

  if (from === SESSION_INBOX_FROM) {
    // 全局跨会话订阅：事件 data 是 {type:'session.message', toSessionId, fromSessionId, text, messageId}
    const routed = await routeCrossSessionMessage(data)
    if (!routed.ok) {
      useSomeEvents.setState({ lastError: routed.message })
    }
    return
  }
  if (from.startsWith('miniapp:')) {
    deliverMiniAppEvent({
      from,
      topic,
      data,
      seq,
    })
    return
  }
  if (from) {
    // from 视为 chatSession.id：注入 [FROM topic] 用户消息并触发 AI 回复
    const dataText = JSON.stringify(data ?? null)
    const content = `[FROM ${topic}]\n${dataText}`
    try {
      const chatStore = await import('../chat/store.js')
      const result = await chatStore.injectEventUserMessage(from, topic, content)
      useSomeEvents.setState((state) => ({
        lastError: result.ok ? state.lastError : result.error ?? '会话不存在或暂不可注入',
      }))
    } catch (error) {
      useSomeEvents.setState({
        lastError: error instanceof Error ? error.message : '会话注入失败',
      })
    }
  }
}

const connectEventsStream = async (): Promise<void> => {
  const session = eventsSessionReady()
  if (!session) {
    return
  }
  if (activeStream && activeStream.token === session.token && activeStream.generation === generation) {
    return
  }
  if (activeStream) {
    const previous = activeStream
    activeStream = null
    try {
      previous.controller.abort()
    } catch {
      // ignore
    }
  }
  if (lastEventAccountId !== session.accountId) {
    lastEventId = null
    lastSeq = 0
    lastEventAccountId = session.accountId
    seenEventKeys.clear()
    seenOrder.length = 0
  }
  const controller = new AbortController()
  const streamGen = generation
  const stream: ActiveStream = { controller, token: session.token, generation: streamGen }
  activeStream = stream
  useSomeEvents.setState({ connecting: true, lastError: null, connected: false })
  try {
    const response = await openEventStream({
      token: session.token,
      signal: controller.signal,
      ...(lastEventId ? { lastEventId } : {}),
      ...(lastSeq > 0 ? { since: lastSeq } : {}),
    })
    if (streamGen !== generation || activeStream !== stream) {
      try {
        response.body?.cancel().catch(() => {})
      } catch {
        // ignore
      }
      return
    }
    useSomeEvents.setState({ connected: true, connecting: false, retryAttempt: 0 })
    // 连接建立时同步服务端订阅列表（恢复 miniapp from 映射），并确保跨会话全局订阅存在
    void querySub()
      .catch(() => {})
      .finally(() => {
        void ensureSessionInboxSubscription()
        // P1-2：SSE（重）连接成功 → 对方可能已上线，补发未送达的 DM 续写日志
        void import('../dm/service.js')
          .then((dm) => dm.flushPendingStatusLogs())
          .catch(() => {})
      })
    if (!response.body) {
      throw new Error('事件流响应缺少 body')
    }
    for await (const event of readServerSentEvents(response.body, controller.signal)) {
      if (streamGen !== generation) {
        break
      }
      // 心跳注释帧不会派发事件
      if (event.data.trim() === '') {
        continue
      }
      let payload: unknown
      try {
        payload = JSON.parse(event.data)
      } catch {
        continue
      }
      // `event: dm-relay` 帧走独立瞬时通道（不落 event_log、无 SSE id 行）：
      // 绝不进入 handleFrameData，也不更新 lastEventId/lastSeq/seenEventKeys（避免 relaySeq 污染补发游标）；
      // 只交给 DM 服务（通过 relayBus 注册的 listener，避免循环依赖）。
      if (event.event === 'dm-relay') {
        await dispatchDmRelay(payload)
        continue
      }
      if (event.lastEventId) {
        // 框架自带 id（seq），与 payload 一致；补发以 payload seq 为准
      }
      await handleFrameData(payload)
    }
    if (streamGen === generation && activeStream === stream && !controller.signal.aborted) {
      // 服务端正常断开：重连
      activeStream = null
      useSomeEvents.setState({ connected: false })
      scheduleReconnect(streamGen)
    }
  } catch (error) {
    if (controller.signal.aborted || streamGen !== generation) {
      return
    }
    if (activeStream === stream) {
      activeStream = null
    }
    useSomeEvents.setState({
      connected: false,
      connecting: false,
      lastError: eventErrorMessage(error),
    })
    // 401 已清本地会话；不重连（等重新登录触发 refreshConnection）
    if (error && typeof error === 'object' && 'status' in error) {
      const status = (error as { status?: unknown }).status
      if (status === 401 || status === 403) {
        return
      }
    }
    // 401 的 HiveAuthError 带 status=401
    scheduleReconnect(streamGen)
  }
}

let hadSession = false

/** 根据登录态与配置状态连接或断开 SSE（幂等；可在登录/登出/配置变化时调用） */
export const refreshConnection = (): void => {
  const session = eventsSessionReady()
  if (!session) {
    if (activeStream) {
      generation += 1
      stopEventsStream()
    } else {
      clearRetryTimer()
    }
    if (hadSession) {
      // 登出/会话失效：清空账号级订阅缓存与游标，避免泄漏给下一个账号
      hadSession = false
      subscriptionCache.clear()
      syncSubscriptionsState()
      lastEventId = null
      lastSeq = 0
      lastEventAccountId = null
      seenEventKeys.clear()
      seenOrder.length = 0
      crossSessionSeen.clear()
      crossSessionOrder.length = 0
      crossSessionInFlight.clear()
      useSomeEvents.setState({ lastSeq: null, lastEvent: null, connected: false, connecting: false })
    }
    return
  }
  hadSession = true
  if (activeStream && activeStream.token === session.token && activeStream.generation === generation) {
    return
  }
  if (activeStream && activeStream.token !== session.token) {
    // 切账号：重置补发游标与去重
    generation += 1
    stopEventsStream()
    lastEventId = null
    lastSeq = 0
    lastEventAccountId = null
    seenEventKeys.clear()
    seenOrder.length = 0
    subscriptionCache.clear()
    syncSubscriptionsState()
  }
  void connectEventsStream()
}

let sessionInboxPromise: Promise<boolean> | null = null

/**
 * 确保全局跨会话订阅存在（subid=session-inbox, from=session:inbox, topic=session:inbox）：
 * 只创建一个；已存在（本地缓存/服务端查询命中）不重复创建；409 E_SUBSCRIPTION_EXISTS 忽略；
 * 登录/连接就绪后调用，登出不清除服务端订阅（重连后仍命中已有订阅）。
 */
export const ensureSessionInboxSubscription = (): Promise<boolean> => {
  if (sessionInboxPromise) {
    return sessionInboxPromise
  }
  if (!eventsSessionReady()) {
    return Promise.resolve(false)
  }
  if (subscriptionCache.has(SESSION_INBOX_SUBID)) {
    return Promise.resolve(true)
  }
  sessionInboxPromise = (async () => {
    try {
      let existing: TradeSubscription[] = []
      try {
        existing = await querySub()
      } catch {
        // querySub 失败（网络/未就绪）仍继续尝试创建订阅；创建失败再整体失败
        existing = subscriptionCache.has(SESSION_INBOX_SUBID)
          ? [subscriptionCache.get(SESSION_INBOX_SUBID) as TradeSubscription]
          : []
      }
      if (existing.some((item) => item.subid === SESSION_INBOX_SUBID)) {
        const found = existing.find((item) => item.subid === SESSION_INBOX_SUBID)
        if (found) {
          cacheSubscription(found)
          syncSubscriptionsState()
        }
        return true
      }
      try {
        const created = await createEventSubscription({
          subid: SESSION_INBOX_SUBID,
          from: SESSION_INBOX_FROM,
          topic: SESSION_INBOX_TOPIC,
        })
        cacheSubscription(created.subscription)
        syncSubscriptionsState()
        return true
      } catch (error) {
        const code =
          error && typeof error === 'object' && 'code' in error
            ? (error as { code?: unknown }).code
            : undefined
        if (code === 'E_SUBSCRIPTION_EXISTS') {
          // 409：同 subid 已存在但来源不同 → 复用本地已知的 inbox 订阅信息
          cacheSubscription({
            subid: SESSION_INBOX_SUBID,
            from: SESSION_INBOX_FROM,
            topic: SESSION_INBOX_TOPIC,
            createdAt: new Date().toISOString(),
          })
          syncSubscriptionsState()
          return true
        }
        return false
      }
    } catch {
      return false
    } finally {
      sessionInboxPromise = null
    }
  })()
  return sessionInboxPromise
}

export const startEventsBridge = (): (() => void) => {
  if (typeof window === 'undefined') {
    return () => {}
  }
  const onStateChange = () => {
    refreshConnection()
  }
  const unsubscribeHive = useHiveSession.subscribe(onStateChange)
  const unsubscribeRuntime = useRuntimeConfig.subscribe(onStateChange)
  refreshConnection()
  return () => {
    unsubscribeHive()
    unsubscribeRuntime()
    generation += 1
    stopEventsStream()
  }
}

/** 手动重连（UI 重试按钮） */
export const reconnectEvents = async (): Promise<void> => {
  generation += 1
  stopEventsStream()
  clearRetryTimer()
  await connectEventsStream()
}

export const getEventsSnapshot = () => useSomeEvents.getState()

// ---------------------------------------------------------------------------
// 对外 someevents API
// ---------------------------------------------------------------------------

export const someevents = {
  sub,
  querySub,
  unSub,
  publish,
  /** 当前本地缓存的订阅 */
  list: (): TradeSubscription[] => [...subscriptionCache.values()],
  connect: reconnectEvents,
  disconnect: () => {
    generation += 1
    stopEventsStream()
  },
  reset: resetEventsState,
  getState: getEventsSnapshot,
  ensureInboxSubscription: ensureSessionInboxSubscription,
  routeCrossSessionMessage,
}

// 模块加载即根据登录/配置状态建立监听（若运行时已就绪则立即连接）
if (typeof window !== 'undefined') {
  startEventsBridge()
}

// ---------------------------------------------------------------------------
// WebMCP 工具：someevents_*
// ---------------------------------------------------------------------------

const JSON_SCHEMA = { type: 'object' as const }

let someEventsToolsRegistered = false

export const registerSomeEventsTools = (): void => {
  if (someEventsToolsRegistered) {
    return
  }
  someEventsToolsRegistered = true
  registerTool({
    name: 'someevents_sub',
    source: 'events',
    description:
      '订阅事件主题（POST /api/chat/events/subscriptions）。from 为会话 id（chatSession.id）或 miniapp:<appId>；topic 如 product:<productId>:orders、order:<orderId>、account:<accountId>、session:<...>。同 subid 幂等。返回订阅对象。',
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', minLength: 1, maxLength: 200 },
        from: { type: 'string', minLength: 1, maxLength: 128 },
        subid: { type: 'string', minLength: 1, maxLength: 64 },
      },
      required: ['topic', 'from'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    execute: async (args) => {
      const subscription = await sub({
        topic: String(args.topic ?? ''),
        from: String(args.from ?? ''),
        ...(typeof args.subid === 'string' ? { subid: args.subid } : {}),
      })
      return { subscription }
    },
  })
  registerTool({
    name: 'someevents_query_sub',
    source: 'events',
    description: '查询当前账号的事件订阅列表（可按 from 过滤）。返回 {items,total}。',
    inputSchema: {
      type: 'object',
      properties: { from: { type: 'string', maxLength: 128 } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    execute: async (args) => {
      const items = await querySub(typeof args.from === 'string' ? { from: args.from } : {})
      return { items, total: items.length }
    },
  })
  registerTool({
    name: 'someevents_unsub',
    source: 'events',
    description: '取消一个事件订阅（DELETE /api/chat/events/subscriptions/{subid}?from=）；不存在也返回 ok；全局 session-inbox 订阅不可取消（FORBIDDEN）。',
    inputSchema: {
      type: 'object',
      properties: {
        subid: { type: 'string', minLength: 1, maxLength: 64 },
        from: { type: 'string', maxLength: 128 },
      },
      required: ['subid'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    execute: async (args) => {
      return await unSub({
        subid: String(args.subid ?? ''),
        ...(typeof args.from === 'string' ? { from: args.from } : {}),
      })
    },
  })
  registerTool({
    name: 'someevents_list',
    source: 'events',
    description: '列出本地缓存的订阅（同步服务端列表前可先调用 someevents_query_sub）。返回 {items,total,connected,lastSeq}。',
    inputSchema: JSON_SCHEMA,
    annotations: { readOnlyHint: true },
    execute: async () => {
      const state = useSomeEvents.getState()
      const items = [...subscriptionCache.values()]
      return {
        items,
        total: items.length,
        connected: state.connected,
        lastSeq: state.lastSeq,
      }
    },
  })
  registerTool({
    name: 'someevents_publish',
    source: 'events',
    description:
      '向本人 session 主题发布事件（POST /api/chat/events/publish；topic 必须以 session: 开头，data 为任意 JSON ≤32KB）。返回 {event:{seq,topic,data,createdAt}}。',
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', minLength: 1, maxLength: 200 },
        data: {},
      },
      required: ['topic'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    execute: async (args) => {
      const event = await publish(String(args.topic ?? ''), args.data ?? null)
      return { event }
    },
  })
}

export type { WebMcpToolOutcome }

/** 测试/调试：把 SSE 帧直接喂给分发器（不经过网络） */
export const __handleLiveFrameForTest = handleFrameData

/** 测试/调试：按 SSE event 名分发（event='dm-relay' 走 DM listener；其它走 handleFrameData） */
export const __dispatchServerSentEventForTest = async (
  event: { event: string; data: string; lastEventId?: string }
): Promise<{ route: 'dm-relay' | 'frame' | 'ignored' }> => {
  if (event.data.trim() === '') {
    return { route: 'ignored' }
  }
  let payload: unknown
  try {
    payload = JSON.parse(event.data)
  } catch {
    return { route: 'ignored' }
  }
  if (event.event === 'dm-relay') {
    await dispatchDmRelay(payload)
    return { route: 'dm-relay' }
  }
  await handleFrameData(payload)
  return { route: 'frame' }
}

export { setDmRelayListener, hasDmRelayListener }

// 模块加载即注册 someevents_* 工具（幂等；ui/小程序/AI 共用同一注册表）
registerSomeEventsTools()
