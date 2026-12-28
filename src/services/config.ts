import { create } from 'zustand'
import { listModels } from './api/client.js'
import type { ModelInfo } from './api/types.js'
import {
  HIVE_API_ORIGIN,
  HIVE_ENABLED,
  ensureHiveKey,
  fetchHiveChatConfig,
  getHiveToken,
  setHiveKeyMeta,
  useHiveSession,
  type HiveChatAccount,
  type HiveKeyInfo,
  type HiveRuntimeConfig,
} from './hive.js'

/**
 * 运行时网关配置：
 * 1) Hive 登录会话：登录后首次使用 Magpie 时向 Hive 取回登录者本人专属的 Magpie Key
 *    （/api/chat/key/ensure），网关地址取自该 Key 绑定的 Magpie 实例；
 * 2) 未登录且 Hive 公共配置未启用时，回退到本机设置里手填的 API Key（仅本地开/测试用）。
 */
export type GatewayConfig = {
  /** 配置来源：hive＝Hive 登录者专属 Key；local＝浏览器本地手填；remote＝仅有远端模型/提示词（无 Key） */
  source: 'hive' | 'local' | 'remote'
  baseUrl: string
  apiKey: string
  /** 默认模型 */
  model: string
  /** 可选模型（来自 /v1/models 或 Hive 配置） */
  models: string[]
  systemPrompt: string
  /** 是否展示模型选择器；缺省 true */
  showModelSelector: boolean
}

export type PublicChatConfig = {
  enabled?: boolean
  baseUrl?: string
  model?: string
  models?: string[]
  systemPrompt?: string
  /** 是否展示模型选择器；缺省 true */
  showModelSelector?: boolean
}

type RuntimeConfigState = {
  ready: boolean
  config: GatewayConfig | null
  /** 与服务端连通性/Key 校验的失败信息（无配置时为 null） */
  loadError: string | null
  modelInfos: ModelInfo[]
  /** Hive 账号登录态快照（与 services/hive.ts 同步，便于订阅） */
  hiveAccount: HiveChatAccount | null
  /** 登录者专属 Key 的状态（不含明文；已绑定时带掩码/分组/余额上限） */
  hiveKey: Omit<HiveKeyInfo, 'apiKey' | 'created'> | null
  /** 专属 Key 绑定/获取失败信息 */
  hiveKeyError: string | null
  /** Hive 运行时配置（模型/提示词；登录后可用） */
  hiveRuntime: HiveRuntimeConfig | null
}

export const useRuntimeConfig = create<RuntimeConfigState>(() => ({
  ready: false,
  config: null,
  loadError: null,
  modelInfos: [],
  hiveAccount: null,
  hiveKey: null,
  hiveKeyError: null,
  hiveRuntime: null,
}))

// Keep the runtime store in sync with the hive session store.
useHiveSession.subscribe((state) => {
  const record = ifKeyMeta(state.key)
  useRuntimeConfig.setState({
    hiveAccount: state.account,
    hiveKey: record,
    hiveKeyError: state.keyError,
  })
})

function ifKeyMeta(key: HiveKeyInfo | null): Omit<HiveKeyInfo, 'apiKey' | 'created'> | null {
  if (!key) {
    return null
  }
  return {
    bound: key.bound,
    baseUrl: key.baseUrl,
    groupKey: key.groupKey,
    groupName: key.groupName,
    balanceCents: key.balanceCents,
    concurrency: key.concurrency,
    magpieKeyMasked: key.magpieKeyMasked,
  }
}

const DEFAULT_BASE_URL = typeof __API_ORIGIN__ === 'string' ? __API_ORIGIN__ : 'https://fde2e.aiweb.xin'
const DEFAULT_MODEL = 'auto/deepseek-v4.1-flash'
const CHAT_CONFIG_URL =
  typeof __CHAT_CONFIG_URL__ === 'string' ? __CHAT_CONFIG_URL__ : ''

let loadTask: Promise<void> | undefined
let loadGeneration = 0

/** 读取 Hive 公共运行时配置（匿名 GET；只含模型/提示词，不含任何 Key）。失败返回 null。 */
const fetchPublicConfig = async (): Promise<PublicChatConfig | null> => {
  if (!CHAT_CONFIG_URL) {
    return null
  }
  try {
    const response = await fetch(CHAT_CONFIG_URL, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    })
    if (!response.ok) {
      return null
    }
    const body: unknown = await response.json()
    return body !== null && typeof body === 'object' ? (body as PublicChatConfig) : null
  } catch {
    return null
  }
}

/** 本机设置里手填的 Key（localStorage `chat-demo:api-key`），由 settings.ts 维护 */
export const readLocalApiKey = (): string | null => {
  try {
    return localStorage.getItem('chat-demo:api-key')
  } catch {
    return null
  }
}

const readLocalModel = (): string | null => {
  try {
    return localStorage.getItem('chat-demo:model')
  } catch {
    return null
  }
}

/** Resolve the session's own Magpie gateway key (creating it on first use). */
const resolveHiveSession = async (): Promise<{
  config: GatewayConfig | null
  runtime: HiveRuntimeConfig | null
  keyError: string | null
}> => {
  if (!HIVE_ENABLED) {
    return { config: null, runtime: null, keyError: null }
  }
  const hiveState = useHiveSession.getState()
  if (!hiveState.account) {
    return { config: null, runtime: null, keyError: null }
  }
  if (!getHiveToken()) {
    return { config: null, runtime: null, keyError: '登录状态已失效，请重新登录' }
  }
  const token = getHiveToken()
  if (!token) {
    return { config: null, runtime: null, keyError: '登录状态已失效，请重新登录' }
  }
  const sessionStillActive = () => {
    const state = useHiveSession.getState()
    return state.token === token && !!state.account
  }
  let key: HiveKeyInfo | null = null
  let keyError: string | null = null
  try {
    key = await ensureHiveKey(token)
  } catch (error) {
    keyError = error instanceof Error ? error.message : String(error)
    useHiveSession.setState({ keyError })
  }
  if (!sessionStillActive()) {
    return { config: null, runtime: null, keyError: '登录状态已失效，请重新登录' }
  }
  let runtime: HiveRuntimeConfig | null = null
  try {
    const response = await fetchHiveChatConfig(token)
    if (!sessionStillActive()) {
      return { config: null, runtime: null, keyError: '登录状态已失效，请重新登录' }
    }
    runtime = response.config
    setHiveKeyMeta(response.key)
  } catch (error) {
    if (!sessionStillActive()) {
      return { config: null, runtime: null, keyError: '登录状态已失效，请重新登录' }
    }
    if (!keyError) {
      keyError = error instanceof Error ? error.message : String(error)
    }
    useHiveSession.setState({ keyError })
  }
  if (!key?.apiKey) {
    return { config: null, runtime, keyError: keyError ?? '专属 Magpie Key 尚未绑定' }
  }
  const baseUrl = (key.baseUrl || runtime?.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')
  const models = runtime?.models?.filter((item) => typeof item === 'string' && item) ?? []
  return {
    config: {
      source: 'hive',
      baseUrl,
      apiKey: key.apiKey,
      model: readLocalModel()?.trim() || runtime?.model?.trim() || models[0] || DEFAULT_MODEL,
      models,
      systemPrompt: runtime?.systemPrompt?.trim() || '',
      showModelSelector: runtime?.showModelSelector !== false,
    },
    runtime,
    keyError: null,
  }
}

/** 解析配置：Hive 登录者专属 Key 优先；否则匿名公共配置（仅模型/提示词）→ 本地 Key。 */
const resolveConfig = async (): Promise<{
  config: GatewayConfig | null
  runtime: HiveRuntimeConfig | null
  keyError: string | null
}> => {
  const hive = await resolveHiveSession()
  if (hive.config) {
    return hive
  }
  // 已登录 Hive 但专属 Key 绑定/取回失败时，不能静默回退到匿名配置或本地 Key，
  // 否则欢迎页会隐藏登录/重试引导。
  if (HIVE_ENABLED && useHiveSession.getState().account) {
    return {
      config: null,
      runtime: hive.runtime,
      keyError: hive.keyError ?? '专属 Magpie Key 尚未绑定',
    }
  }
  const remote = await fetchPublicConfig()
  if (remote?.enabled) {
    const baseUrl = (remote.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')
    const models = remote.models?.filter((item) => typeof item === 'string' && item) ?? []
    const localKey = readLocalApiKey()?.trim()
    if (localKey) {
      return {
        config: {
          source: 'local',
          baseUrl,
          apiKey: localKey,
          model: readLocalModel()?.trim() || remote.model?.trim() || models[0] || DEFAULT_MODEL,
          models,
          systemPrompt: remote.systemPrompt?.trim() || '',
          showModelSelector: remote.showModelSelector !== false,
        },
        runtime: {
          enabled: true,
          baseUrl,
          model: remote.model?.trim() || '',
          models,
          systemPrompt: remote.systemPrompt?.trim() || '',
          showModelSelector: remote.showModelSelector !== false,
        },
        keyError: hive.keyError,
      }
    }
    return {
      config: null,
      runtime: {
        enabled: true,
        baseUrl,
        model: remote.model?.trim() || '',
        models,
        systemPrompt: remote.systemPrompt?.trim() || '',
        showModelSelector: remote.showModelSelector !== false,
      },
      keyError: hive.keyError,
    }
  }
  const localKey = readLocalApiKey()?.trim()
  if (localKey) {
    return {
      config: {
        source: 'local',
        baseUrl: DEFAULT_BASE_URL,
        apiKey: localKey,
        model: readLocalModel()?.trim() || DEFAULT_MODEL,
        models: [],
        systemPrompt: '',
        showModelSelector: true,
      },
      runtime: null,
      keyError: hive.keyError,
    }
  }
  return { config: null, runtime: hive.runtime, keyError: hive.keyError }
}

/**
 * 初始化运行时配置（幂等）。有配置时顺带拉一次 /v1/models 校验 Key 并收集模型列表；
 * 校验失败仍保留配置，让聊天请求把具体错误（401 等）展示给用户。
 */
export const initRuntimeConfig = (): Promise<void> => {
  if (loadTask) {
    return loadTask
  }
  const generation = loadGeneration
  const task = (async () => {
    try {
      const { config, runtime, keyError } = await resolveConfig()
      if (generation !== loadGeneration) {
        return
      }
      useRuntimeConfig.setState({
        ready: true,
        config,
        hiveRuntime: runtime,
        loadError: null,
        hiveKeyError: keyError,
      })
      if (!config) {
        useRuntimeConfig.setState({ modelInfos: [] })
        return
      }
      try {
        const infos = await listModels(config.apiKey, config.baseUrl)
        if (generation !== loadGeneration) {
          return
        }
        const ids = infos.map((item) => item.id)
        useRuntimeConfig.setState((state) => {
          if (!state.config || state.config.apiKey !== config.apiKey) {
            return state
          }
          return {
            modelInfos: infos,
            config: {
              ...state.config,
              // Hive 配置声明了 models 时以管理员为准，否则用 /v1/models 的全集
              models: state.config.models.length > 0 ? state.config.models : ids,
            },
          }
        })
      } catch (error) {
        if (generation !== loadGeneration) {
          return
        }
        const message = error instanceof Error ? error.message : String(error)
        useRuntimeConfig.setState({ loadError: message })
      }
    } finally {
      if (loadGeneration === generation) {
        loadTask = undefined
      }
    }
  })()
  loadTask = task
  return task
}

/** 重载配置（登录/退出、管理员配置变更或本地 Key 变更后调用）。 */
export const reloadRuntimeConfig = async (): Promise<void> => {
  // 先同步丢弃旧配置（含内存里的专属 Key），再让在途解析结果作废。
  loadGeneration += 1
  loadTask = undefined
  useRuntimeConfig.setState({
    ready: false,
    config: null,
    loadError: null,
    modelInfos: [],
    hiveRuntime: null,
    hiveKeyError: null,
  })
  await initRuntimeConfig()
}

export const getGatewayConfig = (): GatewayConfig | null => useRuntimeConfig.getState().config

/** 切当前模型（持久化到本机，优先级高于默认模型）。 */
export const setActiveModel = (model: string) => {
  try {
    localStorage.setItem('chat-demo:model', model)
  } catch {
    // 存储不可用时只在内存生效
  }
  useRuntimeConfig.setState((state) =>
    state.config ? { config: { ...state.config, model } } : state
  )
}

export { DEFAULT_BASE_URL, DEFAULT_MODEL, CHAT_CONFIG_URL, HIVE_API_ORIGIN, HIVE_ENABLED }
