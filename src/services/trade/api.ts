/**
 * 积分账本 HTTP API（零存储通讯 v1 契约 §2，chat Bearer）。
 *
 * - 全部走 `${HIVE_API_ORIGIN}/api/chat/points/*` 与 `/api/chat/users`；
 * - 旧 `/api/chat/trade/*`、`/api/chat/events/*`、`/api/chat/message-keys*`、`/api/chat/dm/*` 端点全部删除（Alpha 零兼容）；
 * - 401 区分鉴权失效（E_UNAUTHENTICATED/无 code → 清本地登录态）与业务 401（保留会话，返回 TradeApiError）；
 * - 错误信封 `{code,message,hint?,action?,technical?}` 解析为 TradeApiError（含 status/code/details/existingIntentId）。
 */
import { HIVE_API_ORIGIN, HiveAuthError, clearHiveSession, getHiveToken } from '../hive.js'

export class TradeApiError extends Error {
  readonly status?: number
  readonly code?: string
  readonly hint?: string
  readonly action?: string
  readonly details?: unknown
  /** 409 E_TRADE_ACTIVE_PENDING 时服务端给出的既有 pending 意图 id */
  readonly existingIntentId?: string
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
  /** 积分上限（分；Magpie total cost 上限），不是可花费余额 */
  balanceCents: number
  /** 已用积分（分） */
  usedCents?: number
  /** 剩余积分（分；可空）；缺省时用上限−已用回退 */
  remainingCents?: number | null
  /** 用量缓存最近同步时间（可空） */
  usageSyncedAt?: string | null
  groupKey: string
  groupName: string
  concurrency: number
}

/** GET /api/chat/points/me（无 trade key 字段） */
export type TradeMeResponse = {
  account: TradeAccountRef
  points: TradePoints
}

/** GET /api/chat/users?q= 候选（只读 accounts） */
export type TradeLookupItem = {
  accountId: string
  username: string
  displayName: string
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
  refId?: string | null
  createdAt: string
  expiresAt: string
  completedAt?: string
  cancelledAt?: string
}

export type TradeIntentSummary = TradeIntentFull

export type TradeCreateTransferRequest = {
  toAccountId: string
  amountCents: number
  memo?: string
  kind?: 'transfer' | 'payment'
  refId?: string
  idempotencyKey: string
}

export type TradeCreateTransferResponse = {
  intent: TradeIntentFull
}

export type TradeLedgerEntry = {
  id: string
  deltaCents: number
  balanceAfterCents: number
  counterpartyAccountId: string | null
  counterpartyUsername: string | null
  reason: string
  refId: string | null
  memo: string
  createdAt: string
}

export type TradeLedgerResponse = {
  items: TradeLedgerEntry[]
  total: number
  nextCursor?: string
}

export type TradeConfirmResponse = {
  intent: TradeIntentSummary & { completedAt: string }
  points: { balanceCents: number; usedCents?: number; remainingCents?: number | null }
  ledger: TradeLedgerEntry[]
}

export type TradeCancelResponse = {
  intent: TradeIntentSummary & { cancelledAt: string }
}

export type TradeIntentListResponse = {
  items: TradeIntentSummary[]
}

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
// 积分账本端点（契约 §2）
// ---------------------------------------------------------------------------

export const fetchTradeMe = (options?: TradeRequestOptions): Promise<TradeMeResponse> =>
  tradeRequest<TradeMeResponse>('/api/chat/points/me', { method: 'GET' }, options)

export const lookupTradeUsers = (
  q: string,
  options?: TradeRequestOptions
): Promise<TradeLookupResponse> =>
  tradeRequest<TradeLookupResponse>(`/api/chat/users${query({ q })}`, { method: 'GET' }, options)

export const createTradeTransfer = (
  body: TradeCreateTransferRequest,
  options?: TradeRequestOptions
): Promise<TradeCreateTransferResponse> =>
  tradeRequest<TradeCreateTransferResponse>(
    '/api/chat/points/transfers',
    { method: 'POST', body: JSON.stringify(body) },
    options
  )

export const confirmTradeIntent = (
  intentId: string,
  options?: TradeRequestOptions
): Promise<TradeConfirmResponse> =>
  tradeRequest<TradeConfirmResponse>(
    `/api/chat/points/transfers/${enc(intentId)}/confirm`,
    { method: 'POST', body: '{}' },
    options
  )

export const cancelTradeIntent = (
  intentId: string,
  options?: TradeRequestOptions
): Promise<TradeCancelResponse> =>
  tradeRequest<TradeCancelResponse>(
    `/api/chat/points/transfers/${enc(intentId)}/cancel`,
    { method: 'POST', body: '{}' },
    options
  )

export const listTradeIntents = (
  options?: TradeRequestOptions
): Promise<TradeIntentListResponse> =>
  tradeRequest<TradeIntentListResponse>('/api/chat/points/intents', { method: 'GET' }, options)

export const listTradeLedger = (
  params: { limit?: number; cursor?: string } = {},
  options?: TradeRequestOptions
): Promise<TradeLedgerResponse> =>
  tradeRequest<TradeLedgerResponse>(
    `/api/chat/points/ledger${query({ limit: params.limit, cursor: params.cursor })}`,
    { method: 'GET' },
    options
  )

// ---------------------------------------------------------------------------
// 账号属性 trade_password（Hive 账号域 /api/me/attributes/trade_password）
// ---------------------------------------------------------------------------

export type TradeVerifierValue = {
  v: 1
  alg: 'PBKDF2-HMAC-SHA256'
  iterations: number
  salt: string
  hash: string
}

export type AccountAttributeResponse = {
  key: string
  value: unknown
  updatedAt: string
}

const TRADE_PASSWORD_ATTR_PATH = '/api/me/attributes/trade_password'

/** GET 账号属性 trade_password：404（未设置）返回 null；其他错误抛出（由调用方映射可读错误）。 */
export const fetchTradePasswordVerifier = async (
  options?: TradeRequestOptions
): Promise<TradeVerifierValue | null> => {
  try {
    const res = await tradeRequest<AccountAttributeResponse>(TRADE_PASSWORD_ATTR_PATH, { method: 'GET' }, options)
    return (res?.value ?? null) as TradeVerifierValue | null
  } catch (error) {
    if (error instanceof TradeApiError && error.status === 404) {
      return null
    }
    throw error
  }
}

/** PUT 账号属性 trade_password：服务端校验 shape 后返回 {key,value,updatedAt}。 */
export const putTradePasswordVerifier = async (
  verifier: TradeVerifierValue,
  options?: TradeRequestOptions
): Promise<AccountAttributeResponse> =>
  tradeRequest<AccountAttributeResponse>(
    TRADE_PASSWORD_ATTR_PATH,
    { method: 'PUT', body: JSON.stringify({ value: verifier }) },
    options
  )

/** DELETE 账号属性 trade_password（幂等）：失败时抛 TradeApiError。 */
export const deleteTradePasswordVerifier = async (
  options?: TradeRequestOptions
): Promise<{ ok: boolean; deleted: boolean }> =>
  tradeRequest<{ ok: boolean; deleted: boolean }>(TRADE_PASSWORD_ATTR_PATH, { method: 'DELETE' }, options)
