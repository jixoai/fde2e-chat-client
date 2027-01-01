/**
 * someevents：本地事件总线与订阅（零存储通讯 v1 契约 §4）。
 *
 * 服务端 `/api/chat/events/*`、SSE 事件流与事件日志/订阅持久化已全部删除；本模块是纯本地事件总线：
 * - `someevents.sub({topic,from,subid})` / `querySub({from})` / `unSub({subid,from})` / `publish(topic,data)`：
 *   订阅只存内存（按账号作用域，切账号/登出清空）；`publish` 只允许本人 `session:` 主题，同步分发给本地订阅者并
 *   即时投递（`session:inbox` → `routeCrossSessionMessage`；`miniapp:<appId>` → `deliverMiniAppEvent`；会话 id →
 *   `injectEventUserMessage`）；
 * - `session:inbox` 全局跨会话订阅（subid=session-inbox, from=session:inbox, topic=session:inbox）自动存在且不可取消；
 * - 同步注册 WebMCP 工具：someevents_sub / someevents_query_sub / someevents_unsub / someevents_list / someevents_publish。
 */
import { create } from 'zustand'
import { useHiveSession } from '../hive.js'
import { deliverMiniAppEvent, noteMiniAppFrom } from '../miniapp/host.js'
import { useCommStore } from '../comm/index.js'
import {
  registerTool,
  WebMcpToolError,
  type WebMcpToolOutcome,
} from '../webmcp/registry.js'

export type SomeEventSubscription = {
  subid: string
  from: string
  topic: string
  createdAt: string
}

export type SomeEventsState = {
  /** 本地事件总线是否可用（跟随登录态） */
  connected: boolean
  connecting: boolean
  lastSeq: number | null
  lastEventAt: number | null
  lastError: string | null
  retryAttempt: number
  subscriptions: SomeEventSubscription[]
  /** 最近一次事件（轻量摘要，UI 可订阅展示） */
  lastEvent: SomeEventFrame | null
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
 * 跨会话消息路由（本地事件总线 / session_send_message 共用；按 messageId 去重）：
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

/** 订阅所有本地事件（UI/调试用；返回取消函数） */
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
      // 监听器异常不影响总线
    }
  }
}

// ---------------------------------------------------------------------------
// 本地订阅表（纯内存）
// ---------------------------------------------------------------------------

const subscriptionCache = new Map<string, SomeEventSubscription>()

const cacheSubscription = (subscription: SomeEventSubscription) => {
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
  if (topic.length < 1 || topic.length > 200) {
    throw new WebMcpToolError('E_VALIDATION', 'topic 不合法')
  }
  if (!/^[A-Za-z0-9._:-]+$/.test(topic) && !isLocalProductOrderTopic(topic)) {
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
// 本地订阅 API：sub / querySub / unSub / publish
// ---------------------------------------------------------------------------

export type SomeEventsSubInput = { topic: string; from: string; subid?: string }

const sub = async (input: SomeEventsSubInput): Promise<SomeEventSubscription> => {
  const { topic, from, subid } = validateSubInput(input)
  const resolvedSubid = subid || randomSubid()
  const existing = subscriptionCache.get(resolvedSubid)
  if (existing) {
    if (existing.from !== from || existing.topic !== topic) {
      throw new WebMcpToolError('E_SUBSCRIPTION_EXISTS', '订阅标识已存在但来源不同')
    }
    return existing
  }
  // 同 (topic, from) 的另一个 subid：视为同一订阅的重复登记，直接复用
  const same = [...subscriptionCache.values()].find((item) => item.topic === topic && item.from === from)
  if (same) {
    return same
  }
  const subscription: SomeEventSubscription = {
    subid: resolvedSubid,
    from,
    topic,
    createdAt: new Date().toISOString(),
  }
  cacheSubscription(subscription)
  syncSubscriptionsState()
  return subscription
}

const querySub = async (params: { from?: string } = {}): Promise<SomeEventSubscription[]> => {
  if (!params.from) {
    // 本地总线：全局 session:inbox 始终存在
    ensureInboxSubscriptionLocal()
  }
  const items = [...subscriptionCache.values()]
    .filter((item) => (params.from ? item.from === params.from : true))
    .sort((a, b) => a.subid.localeCompare(b.subid))
  syncSubscriptionsState()
  return items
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
  subscriptionCache.delete(subid)
  syncSubscriptionsState()
  return { ok: true }
}

const MAX_EVENT_DATA_BYTES = 32 * 1024
const localSeqByAccount = new Map<string, number>()

const nextLocalSeq = (): number => {
  const accountId = useHiveSession.getState().account?.id ?? '__local__'
  const current = localSeqByAccount.get(accountId) ?? 0
  const next = Math.max(Date.now(), current + 1)
  localSeqByAccount.set(accountId, next)
  return next
}

/** 本机商品订单事件主题：`product:<商品ID>:orders`（hostGateway 订单写入时本地发布） */
export const PRODUCT_ORDER_TOPIC_RE = /^product:.{1,128}:orders$/
export const isLocalProductOrderTopic = (topic: string): boolean => PRODUCT_ORDER_TOPIC_RE.test(topic)

/**
 * 本地发布事件（不调服务端）：
 * - 用户/AI 工具仅可发布本人 `session:` 主题（其它主题 E_TOPIC_FORBIDDEN）；
 * - 本机商品订单主题 `product:<id>:orders` 仅允许内部调用 `{ localProductOrder: true }` 发布（订单写入时触发本地订阅者）；
 * 分配单调 seq → 更新 state/触发本地监听器 → 即时本地投递（session:inbox 路由 / miniapp 事件 / 会话注入 / 本地订阅）。
 * 返回 `{seq, topic, data, createdAt}`。
 */
const publish = async (
  topicInput: string,
  data: unknown,
  options: { localProductOrder?: boolean } = {}
): Promise<{ seq: number; topic: string; data: unknown; createdAt: string }> => {
  const topic = typeof topicInput === 'string' ? topicInput.trim() : ''
  if (!/^[A-Za-z0-9._:-]+$/.test(topic) || topic.length < 1 || topic.length > 200) {
    throw new WebMcpToolError('E_VALIDATION', 'topic 不合法')
  }
  const productOrderTopic = isLocalProductOrderTopic(topic)
  if (!topic.startsWith('session:') && !(productOrderTopic && options.localProductOrder === true)) {
    throw new WebMcpToolError('E_TOPIC_FORBIDDEN', '无权发布该主题（仅本人 session: 主题可发布）')
  }
  let dataBytes = 0
  try {
    dataBytes = new TextEncoder().encode(JSON.stringify(data ?? null)).length
  } catch {
    throw new WebMcpToolError('E_VALIDATION', '事件 data 无法序列化')
  }
  if (dataBytes > MAX_EVENT_DATA_BYTES) {
    throw new WebMcpToolError('E_VALIDATION', '事件 data 超过 32KB 上限')
  }
  const seq = nextLocalSeq()
  const createdAt = new Date(seq).toISOString()
  if (topic === SESSION_INBOX_TOPIC) {
    // 全局跨会话主题：报文由 session:inbox 承载（from=session:inbox）；本地即时路由
    await dispatchLocalFrame({
      seq,
      topic: SESSION_INBOX_TOPIC,
      subid: SESSION_INBOX_SUBID,
      from: SESSION_INBOX_FROM,
      data,
      createdAt,
    })
    return { seq, topic, data, createdAt }
  }
  if (productOrderTopic) {
    // 本地商品订单事件：帧只记一次（state/lastEvent/本地监听器），再按订阅者逐个路由（见 routeProductOrderSubscribers）
    const subscriber = [...subscriptionCache.values()].find((item) => item.topic === topic)
    await dispatchLocalFrame({
      seq,
      topic,
      subid: subscriber?.subid ?? '',
      from: subscriber?.from ?? '',
      data,
      createdAt,
    })
    return { seq, topic, data, createdAt }
  }
  const subscriber = [...subscriptionCache.values()].find((item) => item.topic === topic)
  await dispatchLocalFrame({
    seq,
    topic,
    subid: subscriber?.subid ?? '',
    from: subscriber?.from ?? '',
    data,
    createdAt,
  })
  return { seq, topic, data, createdAt }
}

// ---------------------------------------------------------------------------
// 本地事件分发（无网络；替代旧 SSE 循环）
// ---------------------------------------------------------------------------

const SEEN_EVENT_LIMIT = 5_000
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

/**
 * 本机商品订单事件按订阅来源路由（仅 `order.paid` 触发投递/注入；`order.created` 等保持仅本地通知）：
 * - `from` 为 `miniapp:<appId>`：`deliverMiniAppEvent` 投递给运行中的小程序实例，不注入会话；
 * - `from` 为聊天会话 id：注入 `[FROM <topic>]\n<data JSON>` 用户消息并触发该会话 AI 回合；
 *   busy/会话不存在不注入，错误写入 state.lastError；
 * - 每个订阅来源按 (seq, from) 去重，同一事件每个来源只路由一次。
 */
const routeProductOrderSubscribers = async (topic: string, seq: number, data: unknown): Promise<void> => {
  const dataRecord =
    data !== null && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : null
  if (dataRecord?.type !== 'order.paid') {
    // order.created 等：仅本地通知/本地监听（帧已更新 state 并 emitEvent），不注入会话、不投递小程序
    return
  }
  const subscribers = [...subscriptionCache.values()].filter((item) => item.topic === topic)
  if (subscribers.length === 0) {
    return
  }
  const content = `[FROM ${topic}]\n${JSON.stringify(data ?? null)}`
  let chatStore: typeof import('../chat/store.js') | null = null
  for (const subscription of subscribers) {
    const from = subscription.from
    if (!from || from === SESSION_INBOX_FROM) {
      continue
    }
    const deliveryKey = `product-route|${seq}|${from}`
    if (!rememberSeen(deliveryKey)) {
      continue
    }
    if (from.startsWith('miniapp:')) {
      deliverMiniAppEvent({
        from,
        topic,
        data,
        seq,
      })
      continue
    }
    try {
      if (!chatStore) {
        chatStore = await import('../chat/store.js')
      }
      const result = await chatStore.injectEventUserMessage(from, topic, content)
      if (!result.ok) {
        useSomeEvents.setState({
          lastError: result.error ?? result.message ?? '会话不存在或暂不可注入',
        })
      }
    } catch (error) {
      useSomeEvents.setState({
        lastError: error instanceof Error ? error.message : '会话注入失败',
      })
    }
  }
}

let lastSeq = 0
let lastEventAccountId: string | null = null

/** 分发一个已匹配的本地事件帧（同一帧在本地总线按 (seq, from) 去重） */
const dispatchLocalFrame = async (payload: unknown): Promise<void> => {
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
  const productOrderTopic = isLocalProductOrderTopic(topic)
  // 同 seq 同 from 只处理一次（同一 from 同主题多个 subid 不会重复注入/重复投递）；
  // 无 from 时退回 subid 维度。商品订单帧一份事件只记录/广播一次，再由 routeProductOrderSubscribers
  // 按订阅来源逐个路由（每个 from 各一次）。
  const dedupeKey = productOrderTopic
    ? `product-frame|${seq}|${topic}`
    : from
      ? `${seq}|${from}`
      : `${seq}|${subid}`
  if (!rememberSeen(dedupeKey)) {
    return
  }
  if (seq > lastSeq) {
    lastSeq = seq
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

  if (productOrderTopic) {
    // 本机商品订单事件：仅 order.paid 按订阅来源路由（miniapp 投递 / 会话注入）；order.created 仅本地通知
    await routeProductOrderSubscribers(topic, seq, data)
    return
  }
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

// ---------------------------------------------------------------------------
// 连接态（本地总线跟随登录/comm 状态；无 SSE）
// ---------------------------------------------------------------------------

let hadSession = false

/** 由登录态/通讯状态刷新本地总线状态（幂等；登出/切账号清空账号级订阅与去重） */
export const refreshConnection = (): void => {
  const token = useHiveSession.getState().token
  const accountId = useHiveSession.getState().account?.id ?? null
  if (!token || !accountId) {
    if (hadSession) {
      hadSession = false
      subscriptionCache.clear()
      syncSubscriptionsState()
      lastSeq = 0
      lastEventAccountId = null
      seenEventKeys.clear()
      seenOrder.length = 0
      crossSessionSeen.clear()
      crossSessionOrder.length = 0
      crossSessionInFlight.clear()
      localSeqByAccount.clear()
      useSomeEvents.setState({ lastSeq: null, lastEvent: null, connected: false, connecting: false })
    }
    return
  }
  hadSession = true
  if (lastEventAccountId !== accountId) {
    lastSeq = 0
    lastEventAccountId = accountId
    seenEventKeys.clear()
    seenOrder.length = 0
    subscriptionCache.clear()
    syncSubscriptionsState()
  }
  ensureInboxSubscriptionLocal()
  useSomeEvents.setState({ connected: true, connecting: false })
}

const ensureInboxSubscriptionLocal = (): boolean => {
  if (subscriptionCache.has(SESSION_INBOX_SUBID)) {
    return true
  }
  cacheSubscription({
    subid: SESSION_INBOX_SUBID,
    from: SESSION_INBOX_FROM,
    topic: SESSION_INBOX_TOPIC,
    createdAt: new Date().toISOString(),
  })
  syncSubscriptionsState()
  return true
}

/** 确保全局跨会话订阅存在（本地内存表，幂等；不可取消） */
export const ensureSessionInboxSubscription = (): Promise<boolean> => {
  ensureInboxSubscriptionLocal()
  return Promise.resolve(true)
}

export const resetEventsState = () => {
  lastSeq = 0
  lastEventAccountId = null
  seenEventKeys.clear()
  seenOrder.length = 0
  subscriptionCache.clear()
  crossSessionSeen.clear()
  crossSessionOrder.length = 0
  crossSessionInFlight.clear()
  localSeqByAccount.clear()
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

export const startEventsBridge = (): (() => void) => {
  const onStateChange = () => {
    refreshConnection()
  }
  const unsubscribeHive = useHiveSession.subscribe(onStateChange)
  const unsubscribeComm = useCommStore.subscribe(onStateChange)
  refreshConnection()
  return () => {
    unsubscribeHive()
    unsubscribeComm()
  }
}

/** 手动刷新本地总线状态（原 SSE 重连按钮；本地总线无网络连接，幂等） */
export const reconnectEvents = async (): Promise<void> => {
  refreshConnection()
}

export const getEventsSnapshot = () => useSomeEvents.getState()

// 对外 someevents API
export const someevents = {
  sub,
  querySub,
  unSub,
  publish,
  /** 内部：本机商品订单事件（仅 product:<id>:orders 主题，本地发布；order.paid 按订阅 from 路由：会话注入 / miniapp 投递） */
  publishProductOrder: (topic: string, data: unknown) => publish(topic, data, { localProductOrder: true }),
  /** 当前本地订阅 */
  list: (): SomeEventSubscription[] => [...subscriptionCache.values()],
  connect: reconnectEvents,
  disconnect: () => {
    refreshConnection()
  },
  reset: resetEventsState,
  getState: getEventsSnapshot,
  ensureInboxSubscription: ensureSessionInboxSubscription,
  routeCrossSessionMessage,
}

// 模块加载即挂登录态监听
if (typeof window !== 'undefined') {
  startEventsBridge()
}

// ---------------------------------------------------------------------------
// WebMCP 工具：someevents_*（本地事件总线）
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
      '创建本地事件订阅（纯本地内存，无服务端请求）：from 为会话 id（chatSession.id）或 miniapp:<appId>；topic 如 product:<productId>:orders、order:<orderId>、account:<accountId>、session:<...>。同 subid 幂等。返回订阅对象。',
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
    description: '查询当前账号的本地事件订阅列表（可按 from 过滤）。返回 {items,total}。',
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
    description: '取消一个本地事件订阅（不存在也返回 ok）；全局 session-inbox 订阅不可取消（FORBIDDEN）。',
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
    description: '列出本地事件的订阅（本地内存表）。返回 {items,total,connected,lastSeq}。',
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
      '向本人 session 主题本地发布事件（无服务端请求；topic 必须以 session: 开头，data 为任意 JSON ≤32KB）。本地订阅者与投递目标（session:inbox / miniapp / 会话注入）即时收到。返回 {event:{seq,topic,data,createdAt}}。',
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

/** 测试/调试：把事件帧直接喂给本地分发器（等价于本地 publish/投递） */
export const __handleLiveFrameForTest = async (payload: unknown): Promise<void> => {
  // 测试帧可能不带 createdAt；按 seq 补默认时间戳
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>
    if (typeof record.createdAt !== 'string' && typeof record.seq === 'number') {
      await dispatchLocalFrame({ ...record, createdAt: new Date(record.seq).toISOString() })
      return
    }
  }
  await dispatchLocalFrame(payload)
}


// 模块加载即注册 someevents_* 工具（幂等；ui/小程序/AI 共用同一注册表）
registerSomeEventsTools()
