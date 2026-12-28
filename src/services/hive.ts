import { create } from 'zustand'

/**
 * Hive chat 登录会话与登录者专属 Magpie Key。
 *
 * 边界：
 * - chat 站点通过 Hive 账号登录换取 Bearer 会话令牌（只存本机 localStorage），
 *   令牌只作用于 /api/chat/*，不是 Hive 控制台 cookie 会话。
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
  balanceCents?: number
  concurrency?: number
  magpieKeyMasked?: string
  /** 仅当前登录者本人的专属 gateway key（内存态，不持久化） */
  apiKey?: string
  created?: boolean
}

export type HiveRuntimeConfig = {
  enabled: boolean
  baseUrl?: string
  model?: string
  models?: string[]
  systemPrompt?: string
  /** 是否展示模型选择器（管理员可关闭）；缺省 true */
  showModelSelector?: boolean
}

export type HiveChatConfigResponse = {
  config: HiveRuntimeConfig
  key: Omit<HiveKeyInfo, 'apiKey' | 'created'>
  account: HiveChatAccount
}

export const HIVE_API_ORIGIN =
  typeof __HIVE_API_ORIGIN__ === 'string' ? __HIVE_API_ORIGIN__.replace(/\/+$/, '') : ''

export const HIVE_ENABLED = HIVE_API_ORIGIN !== ''

const TOKEN_KEY = 'chat-demo:hive-token'
const ACCOUNT_KEY = 'chat-demo:hive-account'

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
  constructor(message: string, status?: number, code?: string) {
    super(message)
    this.name = 'HiveApiError'
    this.status = status
    this.code = code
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
  try {
    const body: unknown = await response.json()
    if (body !== null && typeof body === 'object') {
      const record = body as Record<string, unknown>
      if (typeof record.message === 'string' && record.message.trim()) {
        message = record.message
      }
      if (typeof record.code === 'string') {
        code = record.code
      }
    }
  } catch {
    // 非 JSON 响应沿用默认文案
  }
  return new HiveApiError(message, response.status, code)
}

const hiveRequest = async <T>(
  token: string | null,
  path: string,
  init: RequestInit = {}
): Promise<T> => {
  if (!HIVE_API_ORIGIN) {
    throw new HiveApiError('Hive 登录未配置')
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

/** 登录 Hive 账号（用户名或邮箱 + 密码），只保存 chat Bearer 令牌。 */
export const loginHive = async (
  identifier: string,
  password: string
): Promise<HiveChatAccount> => {
  const response = await hiveRequest<{
    token: string
    account: HiveChatAccount
    expiresAt?: string
  }>(null, '/api/chat/auth/login', {
    method: 'POST',
    body: JSON.stringify({ identifier, password }),
  })
  if (!response.token || !response.account) {
    throw new HiveApiError('登录响应缺少会话令牌')
  }
  saveSession(response.token, response.account)
  return response.account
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

/** 首次使用或刷新时，取回/创建登录者本人的专属 Magpie Key。 */
export const ensureHiveKey = async (
  token: string | null = getHiveToken(),
  options: { force?: boolean } = {}
): Promise<HiveKeyInfo> => {
  const current = useHiveSession.getState().key
  if (!options.force && current?.apiKey && current.bound) {
    return current
  }
  if (!token) {
    throw new HiveAuthError('请先登录 Hive 账号', 401, 'E_UNAUTHENTICATED')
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
