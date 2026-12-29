/**
 * trade-points-p2p HTTP API（契约 §1–§3，chat Bearer）。
 *
 * - 全部走 `${HIVE_API_ORIGIN}/api/chat/trade/*` 与 `/api/chat/events/*`；
 * - 401 区分鉴权失效（E_UNAUTHENTICATED/无 code → 清本地登录态）与业务 401（如
 *   E_TRADE_SIGNATURE_INVALID → 保留会话，返回 TradeApiError 供上层提示/重新解锁）；
 * - 错误信封 `{code,message,hint?,action?,technical?}` 解析为 TradeApiError（含 status/code/
 *   details 与 existingIntentId），供 store/UI/工具层给出可读错误。
 */
import {
  HIVE_API_ORIGIN,
  HiveAuthError,
  clearHiveSession,
  getHiveToken,
} from '../hive.js'
import type { Envelope } from './crypto.js'

export class TradeApiError extends Error {
  readonly status?: number
  readonly code?: string
  readonly hint?: string
  readonly action?: string
  readonly details?: unknown
  /** 409 E_TRADE_ACTIVE_PENDING 时服务端给出的既有 pending 意图 id */
  readonly existingIntentId?: string
  /** 409 时服务端可能附带的既有意图摘要 */
  readonly existingIntent?: unknown
  readonly raw?: unknown

  constructor(
    message: string,
    options: {
      status?: number
      code?: string
      hint?: string
      action?: string
      details?: unknown
      existingIntentId?: string
      existingIntent?: unknown
      raw?: unknown
    } = {}
  ) {
    super(message)
    this.name = 'TradeApiError'
    this.status = options.status
    this.code = options.code
    this.hint = options.hint
    this.action = options.action
    this.details = options.details
    this.existingIntentId = options.existingIntentId
    this.existingIntent = options.existingIntent
    this.raw = options.raw
  }
}

export type TradeAccountRef = {
  id: string
  username: string
  displayName: string
}

export type TradePoints = {
  balanceCents: number
  groupKey: string
  groupName: string
  concurrency: number
}

export type TradeKeyInfo = {
  keyRegistered: boolean
  keyFingerprint: string | null
  publicKeyEnc: string | null
  publicKeySign: string | null
}

export type TradeMeResponse = {
  account: TradeAccountRef
  points: TradePoints
  trade: TradeKeyInfo
}

export type TradeKeyRegisterResponse = TradeKeyInfo & {
  keyFingerprint: string
  publicKeyEnc: string
  publicKeySign: string
  created: boolean
}

export type TradeLookupItem = {
  accountId: string
  username: string
  displayName: string
  tradeReady: boolean
  keyFingerprint?: string
  publicKeyEnc?: string
}

export type TradeLookupResponse = {
  items: TradeLookupItem[]
  total: number
}

export type TradeIntentKind = 'transfer' | 'payment'
export type TradeIntentStatus = 'pending' | 'completed' | 'cancelled' | 'expired'

export type TradeIntentFull = {
  id: string
  kind: TradeIntentKind
  status: TradeIntentStatus
  fromAccountId: string
  fromUsername: string
  fromDisplayName: string
  toAccountId: string
  toUsername: string
  toDisplayName: string
  amountCents: number
  memo: string
  confirmNonce: string
  canonicalString: string
  createdAt: string
  expiresAt: string
  completedAt?: string
  cancelledAt?: string
  refOrderId?: string
}

export type TradeIntentSummary = Omit<TradeIntentFull, 'confirmNonce' | 'canonicalString'>

export type TradeCounterparty = {
  accountId: string
  username: string
  displayName: string
  publicKeyEnc: string
  publicKeySign: string
  keyFingerprint: string
}

export type TradeCreateTransferRequest = {
  toAccountId: string
  amountCents: number
  memo?: string
  idempotencyKey: string
}

export type TradeCreateTransferResponse = {
  intent: TradeIntentFull
  counterparty: TradeCounterparty
}

export type TradeLedgerEntry = {
  id: string
  deltaCents: number
  balanceAfterCents: number
  counterpartyAccountId: string | null
  counterpartyUsername: string | null
  reason: string
  refId: string | null
  createdAt: string
}

export type TradeLedgerResponse = {
  items: TradeLedgerEntry[]
  total: number
  nextCursor?: string
}

export type TradeConfirmResponse = {
  intent: TradeIntentSummary & { completedAt: string }
  points: { balanceCents: number }
  ledger: TradeLedgerEntry[]
  order: TradeOrderDTO | null
}

export type TradeCancelResponse = {
  intent: TradeIntentSummary & { cancelledAt: string }
}

export type TradeIntentListResponse = {
  items: TradeIntentSummary[]
  total: number
  nextCursor?: string
}

export type TradeProductDTO = {
  id: string
  sellerAccountId: string
  sellerUsername: string
  sellerDisplayName: string
  name: string
  description: string
  priceCents: number
  inputSchema: unknown
  publicKeyEnc: string
  sellerOnline: boolean
  status: 'active' | 'unlisted'
  createdAt: string
}

export type TradeProductCreateRequest = {
  name: string
  description?: string
  priceCents: number
  inputSchema?: Record<string, unknown>
  publicKeyEnc?: string
}

export type TradeProductPatchRequest = {
  name?: string
  description?: string
  priceCents?: number
  inputSchema?: Record<string, unknown>
  status?: 'active' | 'unlisted'
}

export type TradeOrderStatus = 'pending_payment' | 'paid' | 'delivered' | 'cancelled'

export type TradeOrderDTO = {
  id: string
  productId: string
  productName: string
  sellerAccountId: string
  sellerUsername: string
  sellerDisplayName: string
  buyerAccountId: string
  buyerUsername: string
  buyerDisplayName: string
  priceCents: number
  status: TradeOrderStatus
  refIntentId: string | null
  buyerInputCipher?: Envelope | null
  deliveryCipher?: Envelope | null
  buyerPublicKeyEnc: string
  createdAt: string
  paidAt?: string | null
  deliveredAt?: string | null
}

export type TradeOrderCreateRequest = {
  productId: string
  buyerInputCipher: Envelope
  idempotencyKey: string
}

export type TradeOrderCreateResponse = {
  order: TradeOrderDTO
  intent: TradeIntentFull
  counterparty: {
    accountId: string
    username: string
    displayName: string
    publicKeyEnc?: string
    publicKeySign?: string
    keyFingerprint?: string
  }
  payment: { amountCents: number; toAccountId: string; toUsername: string }
}

export type TradeOrderListResponse = { items: TradeOrderDTO[] }
export type TradeOrderDetailResponse = { order: TradeOrderDTO }
export type TradeOrderDeliveryResponse = { orderId: string; deliveryCipher: Envelope }
export type TradeOrderDeliverRequest = { deliveryCipher: Envelope; idempotencyKey?: string }

export type TradeSubscription = {
  subid: string
  from: string
  topic: string
  createdAt: string
}

export type TradeSubscriptionListResponse = { items: TradeSubscription[] }
export type TradeSubscriptionCreateResponse = { subscription: TradeSubscription }

export type TradePublishRequest = { topic: string; data: unknown }
export type TradePublishResponse = {
  event: { seq: number; topic: string; data: unknown; createdAt: string }
}

export type TradeKeyRegisterRequest = { publicKeyEnc: string; publicKeySign: string }
export type TradeKeyRotateRequest = TradeKeyRegisterRequest & { previousSignature: string }

export type TradeRequestOptions = {
  signal?: AbortSignal
  /** 测试/服务端注入用；默认取 getHiveToken() */
  token?: string | null
}

const errorMessageFromUnknown = (error: unknown): string =>
  error instanceof Error && error.message ? error.message : '网络异常，请检查网络后重试'

const readErrorBody = async (response: Response): Promise<TradeApiError> => {
  let message = `请求失败（${response.status}）`
  let code: string | undefined
  let hint: string | undefined
  let action: string | undefined
  let details: unknown
  let existingIntentId: string | undefined
  let existingIntent: unknown
  let raw: unknown
  try {
    raw = await response.json()
  } catch {
    raw = undefined
  }
  if (raw !== null && typeof raw === 'object') {
    const record = raw as Record<string, unknown>
    if (typeof record.message === 'string' && record.message.trim()) {
      message = record.message
    } else if (typeof record.error === 'string' && record.error.trim()) {
      message = record.error
    }
    if (typeof record.code === 'string') {
      code = record.code
    }
    if (typeof record.hint === 'string') {
      hint = record.hint
    }
    if (typeof record.action === 'string') {
      action = record.action
    }
    details = record.details
    if (typeof record.existingIntentId === 'string') {
      existingIntentId = record.existingIntentId
    } else if (details !== null && typeof details === 'object') {
      const detailRecord = details as Record<string, unknown>
      if (typeof detailRecord.existingIntentId === 'string') {
        existingIntentId = detailRecord.existingIntentId
      }
    }
    if (record.existingIntent !== undefined) {
      existingIntent = record.existingIntent
    } else if (details !== null && typeof details === 'object') {
      const detailRecord = details as Record<string, unknown>
      if (detailRecord.existingIntent !== undefined) {
        existingIntent = detailRecord.existingIntent
      }
    }
  }
  return new TradeApiError(message, {
    status: response.status,
    code,
    hint,
    action,
    details,
    existingIntentId,
    existingIntent,
    raw,
  })
}

/** 底层 JSON 请求：加 chat Bearer、统一 401 清会话与错误信封解析。 */
export const tradeRequest = async <T>(
  path: string,
  init: RequestInit = {},
  options: TradeRequestOptions = {}
): Promise<T> => {
  if (!HIVE_API_ORIGIN) {
    throw new TradeApiError('FDE2E 登录未配置', { code: 'E_HIVE_NOT_CONFIGURED' })
  }
  const token = options.token !== undefined ? options.token : getHiveToken()
  if (!token) {
    throw new HiveAuthError('请先登录 FDE2E 账号', 401, 'E_UNAUTHENTICATED')
  }
  const headers = new Headers(init.headers)
  headers.set('Accept', 'application/json')
  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  headers.set('Authorization', `Bearer ${token}`)
  let response: Response
  try {
    response = await fetch(`${HIVE_API_ORIGIN}${path}`, {
      ...init,
      headers,
      ...(options.signal ? { signal: options.signal } : {}),
    })
  } catch (error) {
    throw new TradeApiError(errorMessageFromUnknown(error), { code: 'E_NETWORK' })
  }
  if (response.status === 401) {
    const err = await readErrorBody(response)
    // 401 不全是登录失效：confirm/rotate 验签失败返回 401 E_TRADE_SIGNATURE_INVALID，
    // 此时必须保留登录会话，只把错误码抛给上层（store 提示「交易密码不正确」/重新解锁）。
    if (err.code && err.code !== 'E_UNAUTHENTICATED') {
      throw err
    }
    if (token && getHiveToken() === token) {
      clearHiveSession()
    }
    throw new HiveAuthError('登录状态已失效，请重新登录', 401, 'E_UNAUTHENTICATED')
  }
  if (!response.ok) {
    throw await readErrorBody(response)
  }
  if (response.status === 204) {
    return undefined as T
  }
  try {
    return (await response.json()) as T
  } catch {
    throw new TradeApiError('响应不是合法 JSON', { status: response.status, code: 'E_PROTOCOL' })
  }
}

const query = (params: Record<string, string | number | boolean | undefined | null>): string => {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === false || value === '') {
      continue
    }
    search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

const enc = (value: string): string => encodeURIComponent(value)

// ---------------------------------------------------------------------------
// §1 trade 端点
// ---------------------------------------------------------------------------

export const fetchTradeMe = (options?: TradeRequestOptions): Promise<TradeMeResponse> =>
  tradeRequest<TradeMeResponse>('/api/chat/trade/me', { method: 'GET' }, options)

export const registerTradeKey = (
  body: TradeKeyRegisterRequest,
  options?: TradeRequestOptions
): Promise<TradeKeyRegisterResponse> =>
  tradeRequest<TradeKeyRegisterResponse>(
    '/api/chat/trade/key',
    { method: 'POST', body: JSON.stringify(body) },
    options
  )

export const rotateTradeKey = (
  body: TradeKeyRotateRequest,
  options?: TradeRequestOptions
): Promise<TradeKeyRegisterResponse> =>
  tradeRequest<TradeKeyRegisterResponse>(
    '/api/chat/trade/key',
    { method: 'PUT', body: JSON.stringify(body) },
    options
  )

export const lookupTradeUsers = (
  q: string,
  options?: TradeRequestOptions
): Promise<TradeLookupResponse> =>
  tradeRequest<TradeLookupResponse>(
    `/api/chat/trade/lookup${query({ q })}`,
    { method: 'GET' },
    options
  )

export const createTradeTransfer = (
  body: TradeCreateTransferRequest,
  options?: TradeRequestOptions
): Promise<TradeCreateTransferResponse> =>
  tradeRequest<TradeCreateTransferResponse>(
    '/api/chat/trade/transfers',
    { method: 'POST', body: JSON.stringify(body) },
    options
  )

export const confirmTradeIntent = (
  intentId: string,
  signature: string,
  options?: TradeRequestOptions
): Promise<TradeConfirmResponse> =>
  tradeRequest<TradeConfirmResponse>(
    `/api/chat/trade/intents/${enc(intentId)}/confirm`,
    { method: 'POST', body: JSON.stringify({ signature }) },
    options
  )

export const cancelTradeIntent = (
  intentId: string,
  options?: TradeRequestOptions
): Promise<TradeCancelResponse> =>
  tradeRequest<TradeCancelResponse>(
    `/api/chat/trade/intents/${enc(intentId)}/cancel`,
    { method: 'POST', body: '{}' },
    options
  )

export const listTradeIntents = (
  params: { status?: TradeIntentStatus | 'all'; limit?: number; cursor?: string } = {},
  options?: TradeRequestOptions
): Promise<TradeIntentListResponse> =>
  tradeRequest<TradeIntentListResponse>(
    `/api/chat/trade/intents${query({
      status: params.status && params.status !== 'all' ? params.status : undefined,
      limit: params.limit,
      cursor: params.cursor,
    })}`,
    { method: 'GET' },
    options
  )

export const getTradeIntent = (
  intentId: string,
  options?: TradeRequestOptions
): Promise<{ intent: TradeIntentSummary }> =>
  tradeRequest<{ intent: TradeIntentSummary }>(
    `/api/chat/trade/intents/${enc(intentId)}`,
    { method: 'GET' },
    options
  )

export const listTradeLedger = (
  params: { limit?: number; cursor?: string } = {},
  options?: TradeRequestOptions
): Promise<TradeLedgerResponse> =>
  tradeRequest<TradeLedgerResponse>(
    `/api/chat/trade/ledger${query({ limit: params.limit, cursor: params.cursor })}`,
    { method: 'GET' },
    options
  )

// ---------------------------------------------------------------------------
// §2 商品与订单
// ---------------------------------------------------------------------------

export const listTradeProducts = (
  params: { q?: string; includeMine?: boolean } = {},
  options?: TradeRequestOptions
): Promise<{ items: TradeProductDTO[] }> =>
  tradeRequest<{ items: TradeProductDTO[] }>(
    `/api/chat/trade/products${query({
      q: params.q,
      includeMine: params.includeMine ? 1 : undefined,
    })}`,
    { method: 'GET' },
    options
  )

export const createTradeProduct = (
  body: TradeProductCreateRequest,
  options?: TradeRequestOptions
): Promise<{ product: TradeProductDTO }> =>
  tradeRequest<{ product: TradeProductDTO }>(
    '/api/chat/trade/products',
    { method: 'POST', body: JSON.stringify(body) },
    options
  )

export const patchTradeProduct = (
  productId: string,
  body: TradeProductPatchRequest,
  options?: TradeRequestOptions
): Promise<{ product: TradeProductDTO }> =>
  tradeRequest<{ product: TradeProductDTO }>(
    `/api/chat/trade/products/${enc(productId)}`,
    { method: 'PATCH', body: JSON.stringify(body) },
    options
  )

export const getTradeProduct = (
  productId: string,
  options?: TradeRequestOptions
): Promise<{ product: TradeProductDTO }> =>
  tradeRequest<{ product: TradeProductDTO }>(
    `/api/chat/trade/products/${enc(productId)}`,
    { method: 'GET' },
    options
  )

export const createTradeOrder = (
  body: TradeOrderCreateRequest,
  options?: TradeRequestOptions
): Promise<TradeOrderCreateResponse> =>
  tradeRequest<TradeOrderCreateResponse>(
    '/api/chat/trade/orders',
    { method: 'POST', body: JSON.stringify(body) },
    options
  )

export const listTradeOrders = (
  params: { role?: 'all' | 'buyer' | 'seller' } = {},
  options?: TradeRequestOptions
): Promise<TradeOrderListResponse> =>
  tradeRequest<TradeOrderListResponse>(
    `/api/chat/trade/orders${query({ role: params.role })}`,
    { method: 'GET' },
    options
  )

export const getTradeOrder = (
  orderId: string,
  options?: TradeRequestOptions
): Promise<TradeOrderDetailResponse> =>
  tradeRequest<TradeOrderDetailResponse>(
    `/api/chat/trade/orders/${enc(orderId)}`,
    { method: 'GET' },
    options
  )

export const getTradeOrderDelivery = (
  orderId: string,
  options?: TradeRequestOptions
): Promise<TradeOrderDeliveryResponse> =>
  tradeRequest<TradeOrderDeliveryResponse>(
    `/api/chat/trade/orders/${enc(orderId)}/delivery`,
    { method: 'GET' },
    options
  )

export const deliverTradeOrder = (
  orderId: string,
  body: TradeOrderDeliverRequest,
  options?: TradeRequestOptions
): Promise<TradeOrderDetailResponse> =>
  tradeRequest<TradeOrderDetailResponse>(
    `/api/chat/trade/orders/${enc(orderId)}/deliver`,
    { method: 'POST', body: JSON.stringify(body) },
    options
  )

// ---------------------------------------------------------------------------
// §3 事件订阅与 SSE
// ---------------------------------------------------------------------------

export const createEventSubscription = (
  body: { subid: string; from: string; topic: string },
  options?: TradeRequestOptions
): Promise<TradeSubscriptionCreateResponse> =>
  tradeRequest<TradeSubscriptionCreateResponse>(
    '/api/chat/events/subscriptions',
    { method: 'POST', body: JSON.stringify(body) },
    options
  )

export const listEventSubscriptions = (
  params: { from?: string } = {},
  options?: TradeRequestOptions
): Promise<TradeSubscriptionListResponse> =>
  tradeRequest<TradeSubscriptionListResponse>(
    `/api/chat/events/subscriptions${query({ from: params.from })}`,
    { method: 'GET' },
    options
  )

export const deleteEventSubscription = (
  subid: string,
  params: { from?: string } = {},
  options?: TradeRequestOptions
): Promise<{ ok: boolean }> =>
  tradeRequest<{ ok: boolean }>(
    `/api/chat/events/subscriptions/${enc(subid)}${query({ from: params.from })}`,
    { method: 'DELETE' },
    options
  )

export const publishEvent = (
  body: TradePublishRequest,
  options?: TradeRequestOptions
): Promise<TradePublishResponse> =>
  tradeRequest<TradePublishResponse>(
    '/api/chat/events/publish',
    { method: 'POST', body: JSON.stringify(body) },
    options
  )

/**
 * 打开 SSE 事件流（`GET /api/chat/events/stream`）。
 * 返回原始 Response 供 events 服务用现有 SSE 解析器消费；非 2xx 抛 TradeApiError/HiveAuthError。
 */
export const openEventStream = async (
  options: TradeRequestOptions & { lastEventId?: string; since?: number } = {}
): Promise<Response> => {
  if (!HIVE_API_ORIGIN) {
    throw new TradeApiError('FDE2E 登录未配置', { code: 'E_HIVE_NOT_CONFIGURED' })
  }
  const token = options.token !== undefined ? options.token : getHiveToken()
  if (!token) {
    throw new HiveAuthError('请先登录 FDE2E 账号', 401, 'E_UNAUTHENTICATED')
  }
  const headers = new Headers()
  headers.set('Accept', 'text/event-stream')
  // 注意：不要在这里设置 Cache-Control 请求头——它会触发 CORS 预检且不在服务端
  // Access-Control-Allow-Headers 白名单（Accept, Content-Type, Authorization, Last-Event-Id）；
  // 禁用缓存由下方 fetch 的 cache: 'no-store' 完成。
  headers.set('Authorization', `Bearer ${token}`)
  if (options.lastEventId) {
    headers.set('Last-Event-Id', options.lastEventId)
  }
  const path = `/api/chat/events/stream${query({ since: options.since })}`
  let response: Response
  try {
    response = await fetch(`${HIVE_API_ORIGIN}${path}`, {
      method: 'GET',
      headers,
      cache: 'no-store',
      ...(options.signal ? { signal: options.signal } : {}),
    })
  } catch (error) {
    throw new TradeApiError(errorMessageFromUnknown(error), { code: 'E_NETWORK' })
  }
  if (response.status === 401) {
    if (getHiveToken() === token) {
      clearHiveSession()
    }
    throw new HiveAuthError('登录状态已失效，请重新登录', 401, 'E_UNAUTHENTICATED')
  }
  if (!response.ok) {
    throw await readErrorBody(response)
  }
  return response
}
