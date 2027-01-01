import { create } from 'zustand'
import { isThinkingEffort, type ThinkingEffort } from './api/types.js'

/**
 * Hive chat 登录会话与登录者专属 Magpie Key。
 *
 * 边界：
 * - chat 站点通过 Hive OIDC 授权码 + PKCE（公共客户端 chat-web）登录：跳转 Hive
 *   授权页 → 回调根路径用 code 换 OIDC access_token → 内存中立即换 chat Bearer
 *   会话令牌（只存本机 localStorage），令牌只作用于 /api/chat/*，不是 Hive 控制台
 *   cookie 会话。OIDC access_token 与 PKCE verifier 均不落盘、不写日志。
 * - 专属 gateway key 由 POST /api/chat/key/ensure 在首次使用时创建/返回，只保存在
 *   内存里（刷新页面后重新取回），不写入 localStorage；页面不展示共享管理员 key。
 */
export type HiveChatAccount = {
  id: string
  username: string
  displayName: string
}

export type HiveKeyInfo = {
  bound: boolean
  baseUrl?: string
  groupKey?: string
  groupName?: string
  /** 积分上限（分；Magpie total cost 上限），不是可花费余额 */
  balanceCents?: number
  /** 已用积分（分；来自 Magpie 用量缓存/刷新） */
  usedCents?: number
  /** 剩余积分（分；可空＝未知/无限；缺省时用 balanceCents - usedCents 回退） */
  remainingCents?: number | null
  /** 用量缓存最近同步时间（可空） */
  usageSyncedAt?: string | null
  concurrency?: number
  magpieKeyMasked?: string
  /** 仅当前登录者本人的专属 gateway key（内存态，不持久化） */
  apiKey?: string
  created?: boolean
}

/** 积分数值来源：key 元数据与 /api/chat/points/me 返回的 points 结构均满足。 */
export type HivePointsSource = {
  balanceCents?: number
  usedCents?: number
  remainingCents?: number | null
}

/**
 * 可花费积分（剩余额度）纯函数：
 * 1) 优先 remainingCents（number 即采用，0 也有效）；
 * 2) 否则 balanceCents - usedCents（不小于 0）；
 * 3) 再否则 balanceCents（旧服务端只给上限）；
 * 无任何上限字段返回 null（界面显示占位，不崩溃）。
 */
export const availablePoints = (key: HivePointsSource | null | undefined): number | null => {
  if (!key) {
    return null
  }
  if (typeof key.remainingCents === 'number' && Number.isFinite(key.remainingCents)) {
    return key.remainingCents
  }
  if (typeof key.balanceCents === 'number' && Number.isFinite(key.balanceCents)) {
    if (typeof key.usedCents === 'number' && Number.isFinite(key.usedCents)) {
      return Math.max(0, key.balanceCents - key.usedCents)
    }
    return key.balanceCents
  }
  return null
}

/** 积分 DTO（GET /api/chat/points/me 的 points；POST /api/chat/points/refresh 返回同结构）。 */
export type HivePoints = {
  balanceCents?: number
  usedCents?: number
  remainingCents?: number | null
  usageSyncedAt?: string | null
  groupKey?: string
  groupName?: string
  concurrency?: number
}

/**
 * 模型配置项：Hive 后端（含分组继承解析后）下发的最终模型列表条目。
 * 旧/兜底格式可能是 string[]；统一经 normalizeModelConfigs 归一化。
 */
export type ChatModelOption = {
  id: string
  displayName?: string
  thinkingEffort?: ThinkingEffort | null
  maxContextTokens?: number | null
  /** 采样温度 0..1（0 为合法显式值）；null/缺省未设置 */
  temperature?: number | null
  /** 最大思考量 thinking.budget_tokens（1024..1000000 整数）；null/缺省未设置 */
  thinkingBudgetTokens?: number | null
}

/** 模型参数约束（与 Hive 契约一致）。 */
export const THINKING_BUDGET_MIN = 1024
export const THINKING_BUDGET_MAX = 1000000

/** 归一化 temperature：有限数 0..1 才有效，其余忽略。 */
export const normalizeTemperature = (value: unknown): number | null => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    return null
  }
  return value
}

/** 归一化 thinkingBudgetTokens：1024..1000000 整数才有效，其余忽略。 */
export const normalizeThinkingBudgetTokens = (value: unknown): number | null => {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < THINKING_BUDGET_MIN ||
    value > THINKING_BUDGET_MAX
  ) {
    return null
  }
  return value
}

/** 模型列表条目原始形态：字符串（仅 id）或结构化对象 */
export type ChatModelConfig = string | ChatModelOption

/**
 * 向前兼容归一化模型配置列表：
 * - string → { id }
 * - 去除非法/空 id、重复 id（保留首次出现）
 * - 忽略非法 thinkingEffort、非法 displayName（非字符串/空串）
 * - maxContextTokens 仅接受正整数（忽略 <=0、非整数、非数字）
 */
const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) {return true}
  }
  return false
}

export const normalizeModelConfigs = (input: unknown): ChatModelOption[] => {
  if (!Array.isArray(input)) {
    return []
  }
  const result: ChatModelOption[] = []
  const seen = new Set<string>()
  for (const item of input) {
    let option: ChatModelOption | null = null
    if (typeof item === 'string') {
      const id = item.trim()
      if (id) {
        option = { id }
      }
    } else if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      const record = item as Record<string, unknown>
      if (typeof record.id === 'string' && record.id.trim()) {
        option = { id: record.id.trim() }
        if (typeof record.displayName === 'string') {
          const name = record.displayName.trim()
          // 与 Hive 契约一致：displayName 1..64 字符、无控制字符
          if (name && name.length <= 64 && !hasControlChar(name)) {
            option.displayName = name
          }
        }
        if (isThinkingEffort(record.thinkingEffort)) {
          option.thinkingEffort = record.thinkingEffort
        }
        if (
          typeof record.maxContextTokens === 'number' &&
          Number.isInteger(record.maxContextTokens) &&
          record.maxContextTokens > 0
        ) {
          // 与 Hive 契约一致：正整数 1..10000000
          option.maxContextTokens = Math.min(record.maxContextTokens, 10000000)
        }
        const temperature = normalizeTemperature(record.temperature)
        if (temperature !== null) {
          option.temperature = temperature
        }
        const budget = normalizeThinkingBudgetTokens(record.thinkingBudgetTokens)
        if (budget !== null) {
          option.thinkingBudgetTokens = budget
        }
      }
    }
    if (option && !seen.has(option.id)) {
      seen.add(option.id)
      result.push(option)
    }
  }
  return result
}

export type HiveRechargeConfig = {
  enabled: boolean
}

export type HiveRuntimeConfig = {
  enabled: boolean
  baseUrl?: string
  model?: string
  models?: ChatModelConfig[]
  systemPrompt?: string
  /** 是否展示模型选择器（管理员可关闭）；缺省 true */
  showModelSelector?: boolean
  /** 登录者分组信息（仅展示用，不参与模型解析逻辑） */
  groupKey?: string
  groupName?: string
  /** 积分充值配置（是否启用） */
  recharge?: HiveRechargeConfig
}

export type HiveChatConfigResponse = {
  config: HiveRuntimeConfig
  key: Omit<HiveKeyInfo, 'apiKey' | 'created'>
  account: HiveChatAccount
}

export const HIVE_API_ORIGIN =
  typeof __HIVE_API_ORIGIN__ === 'string' ? __HIVE_API_ORIGIN__.replace(/\/+$/, '') : ''

export const HIVE_ENABLED = HIVE_API_ORIGIN !== ''

/** Hive OIDC 公共客户端与 scope（PKCE S256 强制）。 */
export const HIVE_OIDC_CLIENT_ID = 'chat-web'
export const HIVE_OIDC_SCOPES = 'openid profile'

const TOKEN_KEY = 'chat-demo:hive-token'
const ACCOUNT_KEY = 'chat-demo:hive-account'
const OIDC_PENDING_KEY = 'chat-demo:hive-oidc-pending'
/** pending 仅用于一次回跳，超过该时长按过期处理（需重新发起登录） */
const OIDC_PENDING_MAX_AGE_MS = 10 * 60 * 1000

type HiveOidcPending = {
  state: string
  verifier: string
  createdAt: number
}

const readSessionStorage = (key: string): string | null => {
  try {
    return sessionStorage.getItem(key)
  } catch {
    return null
  }
}

const writeSessionStorage = (key: string, value: string | null): boolean => {
  try {
    if (value === null) {
      sessionStorage.removeItem(key)
    } else {
      sessionStorage.setItem(key, value)
    }
    return true
  } catch {
    return false
  }
}

const readOidcPending = (): HiveOidcPending | null => {
  const raw = readSessionStorage(OIDC_PENDING_KEY)
  if (!raw) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>
      if (
        typeof record.state === 'string' &&
        record.state &&
        typeof record.verifier === 'string' &&
        record.verifier &&
        typeof record.createdAt === 'number'
      ) {
        return { state: record.state, verifier: record.verifier, createdAt: record.createdAt }
      }
    }
  } catch {
    // 损坏的 pending 按不存在处理，回调会因 state 不匹配而失败并清理
  }
  return null
}

const writeOidcPending = (pending: HiveOidcPending): boolean =>
  writeSessionStorage(OIDC_PENDING_KEY, JSON.stringify(pending))

const clearOidcPending = (): void => {
  writeSessionStorage(OIDC_PENDING_KEY, null)
}

const readStorage = (key: string): string | null => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

const writeStorage = (key: string, value: string | null) => {
  try {
    if (value === null) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, value)
    }
  } catch {
    // 存储不可用时只在内存中生效（刷新后需重新登录）
  }
}

const readStoredAccount = (): HiveChatAccount | null => {
  const raw = readStorage(ACCOUNT_KEY)
  if (!raw) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>
      if (
        typeof record.id === 'string' &&
        typeof record.username === 'string' &&
        typeof record.displayName === 'string'
      ) {
        return { id: record.id, username: record.username, displayName: record.displayName }
      }
    }
  } catch {
    // 损坏的缓存按未登录处理
  }
  return null
}

export class HiveApiError extends Error {
  readonly status?: number
  readonly code?: string
  /** 服务端错误附带的结构化 details（如 409 的 activeOrder、400 的手动金额范围） */
  readonly details?: unknown
  constructor(message: string, status?: number, code?: string, details?: unknown) {
    super(message)
    this.name = 'HiveApiError'
    this.status = status
    this.code = code
    this.details = details
  }
}

export class HiveAuthError extends HiveApiError {}

type HiveSessionState = {
  token: string | null
  account: HiveChatAccount | null
  key: HiveKeyInfo | null
  keyError: string | null
}

export const useHiveSession = create<HiveSessionState>(() => ({
  token: readStorage(TOKEN_KEY),
  account: readStoredAccount(),
  key: null,
  keyError: null,
}))

const saveSession = (token: string, account: HiveChatAccount) => {
  writeStorage(TOKEN_KEY, token)
  writeStorage(ACCOUNT_KEY, JSON.stringify(account))
  useHiveSession.setState({ token, account, key: null, keyError: null })
}

/** 清除本地登录态（令牌失效 / 退出登录）。 */
export const clearHiveSession = () => {
  writeStorage(TOKEN_KEY, null)
  writeStorage(ACCOUNT_KEY, null)
  useHiveSession.setState({ token: null, account: null, key: null, keyError: null })
}

export const getHiveToken = (): string | null => useHiveSession.getState().token

export const setHiveKeyMeta = (meta: Omit<HiveKeyInfo, 'apiKey' | 'created'>) => {
  useHiveSession.setState((state) => {
    if (!meta.bound) {
      return { key: null, keyError: null }
    }
    const current = state.key
    return {
      key: {
        ...(current ?? {}),
        ...meta,
        bound: true,
        // 保留内存里的 apiKey（/api/chat/config 不返回明文）
        ...(current?.apiKey ? { apiKey: current.apiKey } : {}),
      },
      keyError: null,
    }
  })
}

const parseHiveError = async (response: Response): Promise<HiveApiError> => {
  let message = `请求失败（${response.status}）`
  let code: string | undefined
  let details: unknown
  try {
    const body: unknown = await response.json()
    if (body !== null && typeof body === 'object') {
      const record = body as Record<string, unknown>
      if (typeof record.message === 'string' && record.message.trim()) {
        message = record.message
      } else if (typeof record.error_description === 'string' && record.error_description.trim()) {
        message = record.error_description
      } else if (typeof record.error === 'string' && record.error.trim()) {
        message = record.error
      }
      if (typeof record.code === 'string') {
        code = record.code
      } else if (typeof record.error === 'string') {
        code = record.error
      }
      if (record.details !== undefined) {
        details = record.details
      }
    }
  } catch {
    // 非 JSON 响应沿用默认文案
  }
  return new HiveApiError(message, response.status, code, details)
}

const hiveRequest = async <T>(
  token: string | null,
  path: string,
  init: RequestInit = {}
): Promise<T> => {
  if (!HIVE_API_ORIGIN) {
    throw new HiveApiError('FDE2E 登录未配置')
  }
  const headers = new Headers(init.headers)
  headers.set('Accept', 'application/json')
  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  if (token) {
    headers.set('Authorization', `Bearer ${token}`)
  }
  let response: Response
  try {
    response = await fetch(`${HIVE_API_ORIGIN}${path}`, { ...init, headers })
  } catch (error) {
    throw new HiveApiError(
      error instanceof Error && error.message ? error.message : '网络异常，请检查网络后重试'
    )
  }
  if (response.status === 401 && token) {
    // 仅当失效的仍是当前会话令牌时才清本地登录态，避免旧请求误清刚登录的新会话。
    if (getHiveToken() === token) {
      clearHiveSession()
    }
    throw new HiveAuthError('登录状态已失效，请重新登录', 401, 'E_UNAUTHENTICATED')
  }
  if (!response.ok) {
    throw await parseHiveError(response)
  }
  return (await response.json()) as T
}

const oidcRedirectUri = (): string => `${window.location.origin}/`

const base64UrlEncode = (bytes: Uint8Array): string => {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

const randomBase64Url = (byteLength: number): string => {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return base64UrlEncode(bytes)
}

/** 生成 PKCE S256 code_challenge（base64url(sha256(verifier))）。 */
const computePkceChallenge = async (verifier: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  return base64UrlEncode(new Uint8Array(digest))
}

/**
 * 发起 Hive OIDC 登录（授权码 + PKCE S256）。
 * 生成 verifier/challenge/state 存入 sessionStorage 后整页跳转 Hive 授权端点；
 * Hive 未登录会自行引导到其登录页，完成后 302 回当前 origin 根路径 `/?code=...&state=...`。
 */
export const startHiveOidcLogin = async (): Promise<void> => {
  if (!HIVE_API_ORIGIN) {
    throw new HiveApiError('FDE2E 登录未配置')
  }
  if (
    typeof crypto === 'undefined' ||
    !crypto.subtle ||
    typeof crypto.subtle.digest !== 'function'
  ) {
    throw new HiveApiError('当前页面无法使用 Web Crypto（需 HTTPS 或 localhost），不能发起 FDE2E 登录')
  }
  // 32 字节随机数 → 43 字符 base64url verifier（RFC 7636 要求 >=43）
  const verifier = randomBase64Url(32)
  const challenge = await computePkceChallenge(verifier)
  const state = randomBase64Url(24)
  if (!writeOidcPending({ state, verifier, createdAt: Date.now() })) {
    throw new HiveApiError('浏览器禁用了 sessionStorage，无法保存登录状态')
  }
  const query = [
    'response_type=code',
    `client_id=${encodeURIComponent(HIVE_OIDC_CLIENT_ID)}`,
    `redirect_uri=${encodeURIComponent(oidcRedirectUri())}`,
    `scope=${encodeURIComponent(HIVE_OIDC_SCOPES)}`,
    `state=${encodeURIComponent(state)}`,
    `code_challenge=${encodeURIComponent(challenge)}`,
    'code_challenge_method=S256',
  ].join('&')
  window.location.assign(`${HIVE_API_ORIGIN}/oauth/authorize?${query}`)
}

export type HiveOidcTokenResponse = {
  access_token: string
  token_type?: string
  expires_in?: number
  scope?: string
}

/** 用授权码 + PKCE verifier 向 Hive token 端点换取 OIDC access_token（仅内存持有）。 */
export const exchangeHiveOidcToken = async (
  code: string,
  verifier: string
): Promise<HiveOidcTokenResponse> => {
  if (!HIVE_API_ORIGIN) {
    throw new HiveApiError('FDE2E 登录未配置')
  }
  const form = new URLSearchParams()
  form.set('grant_type', 'authorization_code')
  form.set('code', code)
  form.set('redirect_uri', oidcRedirectUri())
  form.set('client_id', HIVE_OIDC_CLIENT_ID)
  form.set('code_verifier', verifier)
  const response = await hiveRequest<Partial<HiveOidcTokenResponse>>(null, '/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  })
  if (!response.access_token) {
    throw new HiveApiError('OIDC token 响应缺少 access_token')
  }
  return { ...response, access_token: response.access_token }
}

export type HiveOidcChatSession = {
  token: string
  account: HiveChatAccount
  expiresAt?: string
}

/** 用 OIDC access_token 换取 chat 站点专用 Bearer 会话（不落地 OIDC token）。 */
export const exchangeHiveOidcChatSession = async (
  accessToken: string
): Promise<HiveOidcChatSession> => {
  if (!HIVE_API_ORIGIN) {
    throw new HiveApiError('FDE2E 登录未配置')
  }
  let response: Response
  try {
    response = await fetch(`${HIVE_API_ORIGIN}/api/chat/auth/oidc/exchange`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: '{}',
    })
  } catch (error) {
    throw new HiveApiError(
      error instanceof Error && error.message ? error.message : '网络异常，请检查网络后重试'
    )
  }
  if (!response.ok) {
    throw await parseHiveError(response)
  }
  return (await response.json()) as HiveOidcChatSession
}

export type HiveOidcCallbackResult = {
  /** 当前 URL 是否携带 OIDC 回调参数（是否处理过） */
  handled: boolean
  /** 回调失败原因；成功后为 undefined */
  error?: string
}

const RECHARGE_BASELINE_KEY = 'chat-demo:recharge-baseline'

/** 下单前记下当前积分（sessionStorage；回跳后作为「已到账」判定的基线）。 */
export const rememberRechargeBaseline = (balanceCents: number | null | undefined): void => {
  try {
    if (typeof sessionStorage === 'undefined') {
      return
    }
    if (typeof balanceCents === 'number') {
      sessionStorage.setItem(RECHARGE_BASELINE_KEY, String(balanceCents))
    } else {
      sessionStorage.removeItem(RECHARGE_BASELINE_KEY)
    }
  } catch {
    // 存储不可用时不阻断充值
  }
}

/** 读取并清除回跳基线（无基线返回 null）。 */
export const takeRechargeBaseline = (): number | null => {
  try {
    if (typeof sessionStorage === 'undefined') {
      return null
    }
    const raw = sessionStorage.getItem(RECHARGE_BASELINE_KEY)
    sessionStorage.removeItem(RECHARGE_BASELINE_KEY)
    if (raw === null || !/^\d+$/.test(raw)) {
      return null
    }
    return Number(raw)
  } catch {
    return null
  }
}

/** PAY 收银台回跳标记（return_url 追加 `?recharge=return`）。 */
export const HiveRechargeReturnParam = 'recharge'
export const HiveRechargeReturnValue = 'return'

/** 当前 URL 是否带 PAY 收银台回跳标记（`?recharge=return`）。 */
export const hasHiveRechargeReturnParams = (): boolean => {
  try {
    const params = new URL(window.location.href).searchParams
    return params.get(HiveRechargeReturnParam) === HiveRechargeReturnValue
  } catch {
    return false
  }
}

/** 移除 PAY 回跳 query 参数，避免刷新时重复提示。 */
export const stripHiveRechargeReturnParams = (): void => {
  try {
    const url = new URL(window.location.href)
    url.searchParams.delete(HiveRechargeReturnParam)
    url.searchParams.delete('out_trade_no')
    const next = `${url.pathname}${url.search}${url.hash}`
    window.history.replaceState(window.history.state, '', next)
  } catch {
    // history 不可用时不阻断页面
  }
}

/** 当前 URL 是否携带 Hive OIDC 回调参数（code/state/error）。 */
export const hasHiveOidcCallbackParams = (): boolean => {
  try {
    const params = new URL(window.location.href).searchParams
    return (
      params.has('code') ||
      params.has('state') ||
      params.has('error') ||
      params.has('error_description')
    )
  } catch {
    return false
  }
}

const stripOidcQueryParams = (): void => {
  try {
    const url = new URL(window.location.href)
    url.searchParams.delete('code')
    url.searchParams.delete('state')
    url.searchParams.delete('error')
    url.searchParams.delete('error_description')
    const next = `${url.pathname}${url.search}${url.hash}`
    window.history.replaceState(window.history.state, '', next)
  } catch {
    // history 不可用时不阻断登录流程
  }
}

const runOidcCallback = async (): Promise<HiveOidcCallbackResult> => {
  const url = new URL(window.location.href)
  const code = url.searchParams.get('code')
  const state = url.searchParams.get('state')
  const oauthError = url.searchParams.get('error')
  const oauthErrorDescription = url.searchParams.get('error_description')
  if (!code && !state && !oauthError && !oauthErrorDescription) {
    return { handled: false }
  }
  // 回调参数只消费一次：无论成功失败都清掉 pending 与 URL 查询参数，避免刷新重复兑换/脏状态。
  const pending = readOidcPending()
  clearOidcPending()
  stripOidcQueryParams()
  // 回调失败（含 pending 缺失/过期）一律清掉本地 chat 会话，避免 UI 报错却残留旧登录态。
  const fail = (error: string): HiveOidcCallbackResult => {
    clearHiveSession()
    return { handled: true, error }
  }
  if (oauthError) {
    return fail(oauthErrorDescription || oauthError)
  }
  if (!code || !state) {
    return fail('FDE2E 登录回调缺少 code 或 state')
  }
  if (!pending || Date.now() - pending.createdAt > OIDC_PENDING_MAX_AGE_MS) {
    return fail('登录会话已过期或未发起登录，请重新登录')
  }
  if (pending.state !== state) {
    return fail('登录状态校验失败，请重新登录')
  }
  try {
    const tokenResponse = await exchangeHiveOidcToken(code, pending.verifier)
    const session = await exchangeHiveOidcChatSession(tokenResponse.access_token)
    if (!session.token || !session.account) {
      throw new HiveApiError('登录响应缺少会话令牌')
    }
    saveSession(session.token, session.account)
    return { handled: true }
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
}

let oidcCallbackTask: Promise<HiveOidcCallbackResult> | undefined

/**
 * 若当前 URL 是 Hive OIDC 回调则完成兑换（幂等，授权码只兑换一次）。
 * 返回值反映首次调用结果，后续调用复用同一结果，供 App 启动流程等待与展示错误。
 */
export const completeHiveOidcCallbackIfPresent = (): Promise<HiveOidcCallbackResult> => {
  if (!oidcCallbackTask) {
    oidcCallbackTask = runOidcCallback().catch((error: unknown): HiveOidcCallbackResult => ({
      handled: true,
      error: error instanceof Error ? error.message : String(error),
    }))
  }
  return oidcCallbackTask
}

const revokeHiveSession = async (token: string): Promise<void> => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 4000)
  try {
    await hiveRequest(token, '/api/chat/auth/logout', {
      method: 'POST',
      body: '{}',
      signal: controller.signal,
    })
  } catch {
    // 网络失败或超时忽略：本地登录态已先清除，服务端会话会自然过期
  } finally {
    clearTimeout(timer)
  }
}

/** 退出登录：立即清除本地令牌与内存 Key，再后台尽力吊销服务端 chat 会话。 */
export const logoutHive = async (): Promise<void> => {
  const token = getHiveToken()
  clearHiveSession()
  if (token) {
    void revokeHiveSession(token)
  }
}

/** 读取 chat 运行时配置与当前登录者的专属 Key 状态（不含 Key 明文）。 */
export const fetchHiveChatConfig = (token: string): Promise<HiveChatConfigResponse> =>
  hiveRequest<HiveChatConfigResponse>(token, '/api/chat/config')

/** PAY 收银台链接校验：只允许 https（本地开发可 http loopback），拒绝其它 scheme/host。 */
export const isAllowedCheckoutUrl = (raw: string): boolean => {
  try {
    const url = new URL(raw)
    if (url.username || url.password) {
      return false
    }
    if (url.protocol === 'https:') {
      return true
    }
    if (url.protocol === 'http:') {
      const host = url.hostname.toLowerCase()
      return host === 'localhost' || host === '127.0.0.1'
    }
    return false
  } catch {
    return false
  }
}

export type HiveProductCategory = {
  category: string
  count: number
}

export type HiveProduct = {
  id: string
  category: string
  name: string
  description: string
  thumbnailUrl?: string
  priceCents: number
  creditsCents?: number
  minPayableCents: number
  maxPayableCents: number
  qrPoolCount: number
  qrPoolAvailable: number
  sortOrder: number
}

export type HiveProductListResponse = {
  items: HiveProduct[]
  total: number
  limit: number
  offset: number
}

export type HiveRechargeOrderStatus = 'queued' | 'pending' | 'credited' | 'cancelled' | 'expired'

export type HiveRechargeOrder = {
  id: string
  productId: string
  productName: string
  productCategory: string
  creditsCents: number
  priceCents: number
  requestedCents?: number
  payableCents?: number
  tailCents?: number
  payOrderId?: string
  merchantOrderNo?: string
  checkoutUrl?: string
  status: HiveRechargeOrderStatus
  activatedAt?: string
  recycleAt?: string
  expiresAt?: string
  createdAt: string
  cancelledAt?: string
  closedReason?: string
  creditedAt?: string
}

/** 是否充值中（queued/pending）：可取消、占位。 */
export const isHiveRechargeOrderActive = (order: HiveRechargeOrder): boolean =>
  order.status === 'queued' || order.status === 'pending'

/** 商品列表分类（当前收款应用全部 listed 分类）。 */
export const fetchHiveProductCategories = async (
  token: string | null
): Promise<HiveProductCategory[]> => {
  if (!token) {
    throw new HiveAuthError('请先登录 FDE2E 账号', 401, 'E_UNAUTHENTICATED')
  }
  const response = await hiveRequest<{ categories: HiveProductCategory[] }>(
    token,
    '/api/chat/products/categories'
  )
  return response.categories ?? []
}

/** 按分类分页拉取上架商品（category 必填，limit ≤ 50）。 */
export const fetchHiveProducts = async (
  token: string | null,
  params: { category: string; limit?: number; offset?: number }
): Promise<HiveProductListResponse> => {
  if (!token) {
    throw new HiveAuthError('请先登录 FDE2E 账号', 401, 'E_UNAUTHENTICATED')
  }
  const query = new URLSearchParams()
  query.set('category', params.category)
  query.set('limit', String(Math.min(Math.max(params.limit ?? 20, 1), 50)))
  query.set('offset', String(Math.max(params.offset ?? 0, 0)))
  const response = await hiveRequest<HiveProductListResponse>(
    token,
    `/api/chat/products?${query.toString()}`
  )
  return {
    items: response.items ?? [],
    total: response.total ?? 0,
    limit: response.limit ?? (params.limit ?? 20),
    offset: response.offset ?? (params.offset ?? 0),
  }
}

export type HiveCreateRechargeOrderInput = {
  productId: string
  amountCents?: number
  idempotencyKey?: string
  replace?: boolean
}

/** 创建积分充值订单（返回充值订单；无池商品需显式 amountCents）。 */
export const createHiveRechargeOrder = async (
  token: string | null,
  input: HiveCreateRechargeOrderInput
): Promise<HiveRechargeOrder> => {
  if (!token) {
    throw new HiveAuthError('请先登录 FDE2E 账号', 401, 'E_UNAUTHENTICATED')
  }
  const body: {
    productId: string
    amountCents?: number
    idempotencyKey?: string
    replace?: boolean
  } = { productId: input.productId }
  if (typeof input.amountCents === 'number') {
    body.amountCents = input.amountCents
  }
  if (input.idempotencyKey) {
    body.idempotencyKey = input.idempotencyKey
  }
  if (input.replace) {
    body.replace = true
  }
  const response = await hiveRequest<{ order: HiveRechargeOrder }>(token, '/api/chat/recharge/orders', {
    method: 'POST',
    body: JSON.stringify(body),
  })
  if (getHiveToken() !== token) {
    throw new HiveAuthError('登录状态已失效，请重新登录', 401, 'E_UNAUTHENTICATED')
  }
  return response.order
}

/** 当前充值中（queued/pending）订单；无则返回 null。 */
export const fetchHiveCurrentRechargeOrder = async (
  token: string | null
): Promise<HiveRechargeOrder | null> => {
  if (!token) {
    throw new HiveAuthError('请先登录 FDE2E 账号', 401, 'E_UNAUTHENTICATED')
  }
  const response = await hiveRequest<{ order?: HiveRechargeOrder }>(
    token,
    '/api/chat/recharge/orders/current'
  )
  return response.order ?? null
}

/** 最近充值订单（含已到账/已取消/已过期）。 */
export const fetchHiveRechargeOrders = async (
  token: string | null,
  limit = 20
): Promise<HiveRechargeOrder[]> => {
  if (!token) {
    throw new HiveAuthError('请先登录 FDE2E 账号', 401, 'E_UNAUTHENTICATED')
  }
  const query = new URLSearchParams({ limit: String(Math.min(Math.max(limit, 1), 50)) })
  const response = await hiveRequest<{ items: HiveRechargeOrder[] }>(
    token,
    `/api/chat/recharge/orders?${query.toString()}`
  )
  return response.items ?? []
}

/** 取消充值中订单（已到账/已关闭返回 409）。 */
export const cancelHiveRechargeOrder = async (
  token: string | null,
  id: string
): Promise<HiveRechargeOrder> => {
  if (!token) {
    throw new HiveAuthError('请先登录 FDE2E 账号', 401, 'E_UNAUTHENTICATED')
  }
  const response = await hiveRequest<{ order: HiveRechargeOrder }>(
    token,
    `/api/chat/recharge/orders/${encodeURIComponent(id)}/cancel`,
    { method: 'POST', body: '{}' }
  )
  return response.order
}

/** 充值状态 WebSocket 地址（由 HIVE_API_ORIGIN 推导 http→ws / https→wss）。 */
export const rechargeWsUrl = (): string => {
  if (!HIVE_API_ORIGIN) {
    return ''
  }
  const wsOrigin = HIVE_API_ORIGIN.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:')
  return `${wsOrigin}/api/chat/recharge/ws`
}

/**
 * 由收银台 checkoutUrl（`https://pay.fde2e.com/checkout/<token>`）推导二维码图地址：
 * `https://pay.fde2e.com/api/public/v1/checkouts/<token>/qr.svg`。不合法/缺 token 返回 null。
 */
export const checkoutQrUrl = (checkoutUrl: string | null | undefined): string | null => {
  if (!checkoutUrl || !isAllowedCheckoutUrl(checkoutUrl)) {
    return null
  }
  try {
    const url = new URL(checkoutUrl)
    const match = url.pathname.match(/\/checkout\/([^/]+)\/?$/)
    if (!match) {
      return null
    }
    const token = decodeURIComponent(match[1])
    if (!token) {
      return null
    }
    return `${url.origin}/api/public/v1/checkouts/${encodeURIComponent(token)}/qr.svg`
  } catch {
    return null
  }
}

export const ensureHiveKey = async (
  token: string | null = getHiveToken(),
  options: { force?: boolean } = {}
): Promise<HiveKeyInfo> => {
  const current = useHiveSession.getState().key
  if (!options.force && current?.apiKey && current.bound) {
    return current
  }
  if (!token) {
    throw new HiveAuthError('请先登录 FDE2E 账号', 401, 'E_UNAUTHENTICATED')
  }
  const response = await hiveRequest<HiveKeyInfo>(token, '/api/chat/key/ensure', {
    method: 'POST',
    body: '{}',
  })
  if (getHiveToken() !== token) {
    throw new HiveAuthError('登录状态已失效，请重新登录', 401, 'E_UNAUTHENTICATED')
  }
  if (!response.bound || !response.apiKey) {
    throw new HiveApiError('绑定专属 Magpie Key 失败：响应缺少 apiKey')
  }
  const existing = useHiveSession.getState().key
  const key: HiveKeyInfo = {
    ...existing,
    ...response,
    bound: true,
    apiKey: response.apiKey,
  }
  useHiveSession.setState({ key, keyError: null })
  return key
}

/** 客户端积分刷新节流窗口（毫秒；与服务端每账号 2s 节流对齐）。 */
export const POINTS_REFRESH_THROTTLE_MS = 2000

let lastPointsRefreshAt = 0
let pointsRefreshInFlight: Promise<HivePoints | null> | null = null

const pointsFromKey = (key: HiveKeyInfo | null): HivePoints | null => {
  if (!key?.bound) {
    return null
  }
  return {
    balanceCents: key.balanceCents,
    usedCents: key.usedCents,
    remainingCents: key.remainingCents ?? null,
    usageSyncedAt: key.usageSyncedAt ?? null,
    groupKey: key.groupKey,
    groupName: key.groupName,
    concurrency: key.concurrency,
  }
}

/**
 * 把积分快照（/api/chat/points/me、交易确认或刷新返回）同步到会话 Key 元数据，
 * 让侧栏/账号弹窗（订阅 useHiveSession.key）与交易面板显示同一份剩余额度。
 * 仅在已绑定专属 Key 时生效（避免把未绑定状态误标为 bound）；保留内存 apiKey。
 */
export const syncHivePointsMeta = (points: HivePointsSource | null | undefined): void => {
  if (!points || !useHiveSession.getState().key?.bound) {
    return
  }
  const hasFields =
    typeof points.balanceCents === 'number' ||
    typeof points.usedCents === 'number' ||
    typeof points.remainingCents === 'number'
  if (!hasFields) {
    return
  }
  const record = points as HivePoints
  setHiveKeyMeta({
    bound: true,
    ...(typeof record.balanceCents === 'number' ? { balanceCents: record.balanceCents } : {}),
    ...(typeof record.usedCents === 'number' ? { usedCents: record.usedCents } : {}),
    ...('remainingCents' in record
      ? { remainingCents: typeof record.remainingCents === 'number' ? record.remainingCents : null }
      : {}),
    ...('usageSyncedAt' in record
      ? { usageSyncedAt: typeof record.usageSyncedAt === 'string' ? record.usageSyncedAt : null }
      : {}),
    ...(typeof record.groupKey === 'string' && record.groupKey ? { groupKey: record.groupKey } : {}),
    ...(typeof record.groupName === 'string' && record.groupName ? { groupName: record.groupName } : {}),
    ...(typeof record.concurrency === 'number' ? { concurrency: record.concurrency } : {}),
  })
}

/** 重置刷新节流（供探针/测试在用例间隔离；正常业务不调用）。 */
export const resetHivePointsRefreshThrottle = (): void => {
  lastPointsRefreshAt = 0
  pointsRefreshInFlight = null
}

/**
 * 按需刷新登录者积分用量：POST /api/chat/points/refresh（Bearer）。
 * - 返回与 /api/chat/points/me 相同的 points 结构（兼容直接 points 或 {points} 包装）；
 * - 客户端 2s 节流：窗口内/在途直接复用当前缓存或同一 Promise，不发新请求；
 * - 成功：更新 useHiveSession.key（保留内存 apiKey；useRuntimeConfig.hiveKey 由订阅同步）；
 * - 失败/未登录：静默返回 null，保留现值，不抛错、不改会话状态。
 */
export const refreshHivePoints = async (
  token: string | null = getHiveToken()
): Promise<HivePoints | null> => {
  if (!token) {
    return null
  }
  if (!useHiveSession.getState().key?.bound) {
    // 尚无已绑定的专属 Key 元数据：没有可更新的缓存，避免把未绑定状态误标为已绑定。
    return null
  }
  const now = Date.now()
  if (now - lastPointsRefreshAt < POINTS_REFRESH_THROTTLE_MS) {
    if (pointsRefreshInFlight) {
      return pointsRefreshInFlight
    }
    return pointsFromKey(useHiveSession.getState().key)
  }
  lastPointsRefreshAt = now
  const attempt: Promise<HivePoints | null> = (async (): Promise<HivePoints | null> => {
    try {
      const response = await hiveRequest<HivePoints | { points?: HivePoints }>(
        token,
        '/api/chat/points/refresh',
        { method: 'POST', body: '{}' }
      )
      if (getHiveToken() !== token) {
        return null
      }
      if (response === null || typeof response !== 'object') {
        return null
      }
      const record = response as Record<string, unknown>
      const raw =
        record.points !== null && typeof record.points === 'object'
          ? (record.points as HivePoints)
          : (response as HivePoints)
      if (!raw || typeof raw !== 'object') {
        return null
      }
      const hasUsageFields =
        typeof raw.balanceCents === 'number' ||
        typeof raw.usedCents === 'number' ||
        typeof raw.remainingCents === 'number'
      if (!hasUsageFields) {
        return null
      }
      syncHivePointsMeta(raw)
      return pointsFromKey(useHiveSession.getState().key)
    } catch {
      // 刷新失败保留现值、不打断对话
      return null
    } finally {
      pointsRefreshInFlight = null
    }
  })()
  pointsRefreshInFlight = attempt
  return attempt
}

