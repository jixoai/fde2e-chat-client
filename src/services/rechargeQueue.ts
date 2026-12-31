import type { TranslationKey } from '../i18n/index.js'
import { translate } from '../i18n/index.js'
import {
  getHiveToken,
  rechargeWsUrl,
  useHiveSession,
  type HiveRechargeOrder,
} from './hive.js'

export type RechargePhase =
  | 'unavailable'
  | 'manual_amount'
  | 'available'
  | 'order_active'
  | 'queued'
  | 'queue_head_soon'
  | 'pool_busy'

/** 服务端 WS 推送的全量快照（type 固定为 recharge.state）。 */
export type RechargeState = {
  type?: 'recharge.state'
  productId: string
  phase: RechargePhase
  serverTime?: string
  order?: HiveRechargeOrder
  position?: number
  etaAt?: string
  etaSeconds?: number
  qrPoolCount?: number
  qrPoolAvailable?: number
  minPayableCents?: number
  maxPayableCents?: number
  recycleSeconds?: number
  expireSeconds?: number
}

type TranslateFn = (key: TranslationKey, params?: Record<string, string | number>) => string

const pad2 = (value: number): string => String(value).padStart(2, '0')

/** etaAt（ISO）→ 本地时间 HH:MM（如 12:34）；无效/缺省返回空串。 */
export const formatEtaClock = (etaAtISO: string | null | undefined): string => {
  if (!etaAtISO) {
    return ''
  }
  const date = new Date(etaAtISO)
  const ms = date.getTime()
  if (!Number.isFinite(ms)) {
    return ''
  }
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

/** etaSeconds：显式值优先，否则由 etaAt - serverTime 推导；非正/无效返回 null。 */
export const etaSecondsOf = (state: Pick<RechargeState, 'etaSeconds' | 'etaAt' | 'serverTime'>): number | null => {
  if (typeof state.etaSeconds === 'number' && Number.isFinite(state.etaSeconds)) {
    return state.etaSeconds > 0 ? Math.ceil(state.etaSeconds) : null
  }
  if (state.etaAt) {
    const eta = new Date(state.etaAt).getTime()
    const base = state.serverTime ? new Date(state.serverTime).getTime() : Date.now()
    if (Number.isFinite(eta) && Number.isFinite(base)) {
      const diff = Math.ceil((eta - base) / 1000)
      return diff > 0 ? diff : null
    }
  }
  return null
}

/**
 * 队列/繁忙倒计时文案（i18n 组装）：
 * - pool_busy →「收银正忙，预计 HH:MM 之前给您分配订单」
 * - queue_head_soon →「请稍等，预计 N秒 内给您分配订单」（N ∈ 1..5）
 * - queued → 同样给 N 秒；无 etaSeconds 但有 position 时「前面还有 X 位」
 * 其他 phase 返回 null（不展示倒计时文案）。
 */
export const queueCountdownText = (
  state: Pick<RechargeState, 'phase' | 'etaAt' | 'etaSeconds' | 'serverTime' | 'position'>,
  t: TranslateFn = translate
): string | null => {
  if (state.phase === 'pool_busy') {
    const clock = formatEtaClock(state.etaAt)
    return clock
      ? t('hiveRechargePoolBusyEta', { time: clock })
      : t('hiveRechargePoolBusyNoEta')
  }
  if (state.phase === 'queue_head_soon') {
    const raw = state.etaSeconds
    const seconds = typeof raw === 'number' && Number.isFinite(raw)
      ? Math.min(Math.max(Math.ceil(raw), 1), 5)
      : 5
    return t('hiveRechargeQueueSoon', { seconds })
  }
  if (state.phase === 'queued') {
    const seconds = etaSecondsOf(state)
    if (seconds !== null) {
      return t('hiveRechargeQueueSoon', { seconds })
    }
    if (typeof state.position === 'number' && state.position >= 1) {
      return t('hiveRechargeQueuePosition', { count: state.position })
    }
    return t('hiveRechargeQueueWaiting')
  }
  return null
}

/** 金额尾差文案：tailCents<0 → 幸运红包 −¥0.01；>0 → 手续费 +¥0.01；0/缺省 → null。 */
export const tailCentsText = (
  tailCents: number | null | undefined,
  t: TranslateFn = translate
): string | null => {
  if (typeof tailCents !== 'number' || !Number.isFinite(tailCents) || tailCents === 0) {
    return null
  }
  const amount = (Math.abs(tailCents) / 100).toFixed(2)
  return tailCents < 0
    ? t('hiveRechargeTailRedpack', { amount })
    : t('hiveRechargeTailFee', { amount })
}

/** ISO 时刻距 nowMs 的剩余秒数（向上取整，≤0 返回 ≤0）。 */
export const secondsUntil = (deadlineISO: string | null | undefined, nowMs: number = Date.now()): number | null => {
  if (!deadlineISO) {
    return null
  }
  const target = new Date(deadlineISO).getTime()
  if (!Number.isFinite(target)) {
    return null
  }
  return Math.ceil((target - nowMs) / 1000)
}

type RechargeQueueSocket = {
  readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: ((event: { code?: number; reason?: string }) => void) | null
  onerror: ((event: unknown) => void) | null
}

type WebSocketCtor = new (url: string) => RechargeQueueSocket

export type RechargeQueueCloseInfo = {
  code: number
  reason: string
  /** true 表示 4401 鉴权失败，客户端已停止自动重连 */
  fatal: boolean
}

export type RechargeQueueClientOptions = {
  token?: string | null
  /** 动态读取当前会话令牌（优先于 token）；变更时自动重建连接 */
  getToken?: () => string | null
  onState: (state: RechargeState) => void
  onClose?: (info: RechargeQueueCloseInfo) => void
  /** 连接的 WS 地址；缺省 rechargeWsUrl() */
  url?: string
  /** 测试注入的 WebSocket 实现；缺省 globalThis.WebSocket */
  WebSocketImpl?: WebSocketCtor
  baseDelayMs?: number
  maxDelayMs?: number
}

export type RechargeQueueClient = {
  /** 订阅商品（null 取消订阅并断开）；同一商品重复调用幂等 */
  subscribe: (productId: string | null) => void
  /** 显式切换令牌（重建连接；空令牌断开） */
  setToken: (token: string | null) => void
  /** 完全清理（关闭连接、清退避定时器、取消会话订阅） */
  close: () => void
  /** 当前订阅的商品（null 未订阅） */
  subscribedProductId: () => string | null
}

// 鉴权失败关闭码：token 无效，禁止重连
export const RECHARGE_WS_AUTH_CLOSE_CODE = 4401

/**
 * 充值队列 WS 客户端：
 * 连接 → 首帧 hello {token} → subscribe {productId} → 分发 recharge.state；
 * 非 4401 断开按指数退避重连；4401 不重连；token 变更重建；close() 清理。
 */
export const createRechargeQueueClient = (
  options: RechargeQueueClientOptions
): RechargeQueueClient => {
  const baseDelayMs = options.baseDelayMs ?? 500
  const maxDelayMs = options.maxDelayMs ?? 10_000
  let closed = false
  let token: string | null = options.getToken ? options.getToken() : (options.token ?? getHiveToken())
  let productId: string | null = null
  let socket: RechargeQueueSocket | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let attempt = 0

  const resolveSocketCtor = (): WebSocketCtor | null => {
    if (options.WebSocketImpl) {
      return options.WebSocketImpl
    }
    const ctor = (globalThis as { WebSocket?: unknown }).WebSocket
    return typeof ctor === 'function' ? (ctor as WebSocketCtor) : null
  }
  // 非浏览器环境（探针/测试）可用 options.WebSocketImpl 或 globalThis.WebSocket

  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
  }

  const teardownSocket = () => {
    const current = socket
    socket = null
    if (!current) {
      return
    }
    current.onopen = null
    current.onmessage = null
    current.onclose = null
    current.onerror = null
    try {
      current.close(1000, 'client')
    } catch {
      // 关闭失败忽略
    }
  }

  const sendJson = (target: RechargeQueueSocket, payload: Record<string, unknown>) => {
    try {
      target.send(JSON.stringify(payload))
    } catch {
      // 发送失败由 onclose 触发重连
    }
  }

  const scheduleReconnect = () => {
    if (closed || !productId || !token || reconnectTimer !== null) {
      return
    }
    const delay = Math.min(baseDelayMs * 2 ** attempt, maxDelayMs)
    attempt += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connect()
    }, delay)
  }

  const connect = () => {
    if (closed || !productId || !token) {
      return
    }
    const Ctor = resolveSocketCtor()
    const url = options.url ?? rechargeWsUrl()
    if (!Ctor || !url) {
      return
    }
    clearReconnectTimer()
    teardownSocket()
    let ws: RechargeQueueSocket
    try {
      ws = new Ctor(url)
    } catch {
      scheduleReconnect()
      return
    }
    socket = ws
    ws.onopen = () => {
      if (socket !== ws) {
        return
      }
      attempt = 0
      sendJson(ws, { type: 'hello', token })
      if (productId) {
        sendJson(ws, { type: 'subscribe', productId })
      }
    }
    ws.onmessage = (event) => {
      if (socket !== ws) {
        return
      }
      let parsed: unknown
      try {
        parsed = typeof event.data === 'string' ? JSON.parse(event.data) : JSON.parse(String(event.data))
      } catch {
        return
      }
      if (parsed === null || typeof parsed !== 'object') {
        return
      }
      const record = parsed as Record<string, unknown>
      if (record.type === 'ping') {
        sendJson(ws, { type: 'pong' })
        return
      }
      if (record.type === 'recharge.state' && typeof record.phase === 'string') {
        const state = record as unknown as RechargeState
        if (state.productId === undefined && productId) {
          state.productId = productId
        }
        options.onState(state)
      }
    }
    ws.onclose = (event) => {
      if (socket !== ws) {
        return
      }
      socket = null
      const code = typeof event.code === 'number' ? event.code : 1006
      const reason = typeof event.reason === 'string' ? event.reason : ''
      const fatal = code === RECHARGE_WS_AUTH_CLOSE_CODE
      options.onClose?.({ code, reason, fatal })
      if (fatal) {
        // token 无效：不重连
        return
      }
      scheduleReconnect()
    }
    ws.onerror = () => {
      // 错误后浏览器会触发 onclose，由 onclose 统一重连
    }
  }

  const unsubscribeSession = useHiveSession.subscribe((state) => {
    if (closed || options.getToken) {
      return
    }
    const next = state.token
    if (next === token) {
      return
    }
    setTokenInternal(next)
  })

  const setTokenInternal = (next: string | null) => {
    if (closed) {
      return
    }
    token = next
    attempt = 0
    clearReconnectTimer()
    teardownSocket()
    if (token && productId) {
      connect()
    }
  }

  return {
    subscribe: (nextProductId) => {
      if (closed) {
        return
      }
      if (nextProductId === productId) {
        if (nextProductId && !socket && !reconnectTimer) {
          connect()
        }
        return
      }
      productId = nextProductId
      attempt = 0
      clearReconnectTimer()
      teardownSocket()
      if (productId && token) {
        connect()
      }
    },
    setToken: (next) => {
      setTokenInternal(next)
    },
    close: () => {
      if (closed) {
        return
      }
      closed = true
      productId = null
      token = null
      clearReconnectTimer()
      teardownSocket()
      unsubscribeSession()
    },
    subscribedProductId: () => productId,
  }
}
