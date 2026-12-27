import { create } from 'zustand'
import { listModels } from './api/client.js'
import type { ModelInfo } from './api/types.js'

/**
 * 运行时网关配置：优先使用 Hive `/api/chat/public-config` 下发的管理员配置
 * （访客无需填 Key）；不可用时回退到本机设置里手填的 API Key（本地开/测试用）。
 */
export type GatewayConfig = {
  /** 配置来源：remote＝管理员在 Hive 配置；local＝浏览器本地手填 */
  source: 'remote' | 'local'
  baseUrl: string
  apiKey: string
  /** 默认模型 */
  model: string
  /** 可选模型（来自 /v1/models 或管理员配置） */
  models: string[]
  systemPrompt: string
}

export type PublicChatConfig = {
  baseUrl?: string
  apiKey?: string
  model?: string
  models?: string[]
  systemPrompt?: string
}

type RuntimeConfigState = {
  ready: boolean
  config: GatewayConfig | null
  /** 与服务端连通性/Key 校验的失败信息（无配置时为 null） */
  loadError: string | null
  modelInfos: ModelInfo[]
}

export const useRuntimeConfig = create<RuntimeConfigState>(() => ({
  ready: false,
  config: null,
  loadError: null,
  modelInfos: [],
}))

const DEFAULT_BASE_URL = typeof __API_ORIGIN__ === 'string' ? __API_ORIGIN__ : 'https://fde2e.aiweb.xin'
const DEFAULT_MODEL = 'auto/deepseek-v4.1-flash'
const CHAT_CONFIG_URL =
  typeof __CHAT_CONFIG_URL__ === 'string' ? __CHAT_CONFIG_URL__ : ''

let loadTask: Promise<void> | undefined

/** 读取 Hive 公共配置（匿名 GET；CORS 仅放行 chat 站点源）。失败返回 null。 */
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

/** 解析配置：公共配置优先（管理员配置后全站生效），否则用本地 Key。 */
const resolveConfig = async (): Promise<GatewayConfig | null> => {
  const remote = await fetchPublicConfig()
  if (remote?.apiKey?.trim()) {
    const baseUrl = (remote.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')
    const models = remote.models?.filter((item) => typeof item === 'string' && item) ?? []
    return {
      source: 'remote',
      baseUrl,
      apiKey: remote.apiKey.trim(),
      model: remote.model?.trim() || models[0] || DEFAULT_MODEL,
      models,
      systemPrompt: remote.systemPrompt?.trim() || '',
    }
  }
  const localKey = readLocalApiKey()?.trim()
  if (localKey) {
    return {
      source: 'local',
      baseUrl: DEFAULT_BASE_URL,
      apiKey: localKey,
      model: readLocalModel()?.trim() || DEFAULT_MODEL,
      models: [],
      systemPrompt: '',
    }
  }
  return null
}

/**
 * 初始化运行时配置（幂等）。有配置时顺带拉一次 /v1/models 校验 Key 并收集模型列表；
 * 校验失败仍保留配置，让聊天请求把具体错误（401 等）展示给用户。
 */
export const initRuntimeConfig = (): Promise<void> => {
  if (loadTask) {
    return loadTask
  }
  loadTask = (async () => {
    try {
      const config = await resolveConfig()
      if (!config) {
        useRuntimeConfig.setState({ ready: true, config: null, loadError: null, modelInfos: [] })
        return
      }
      useRuntimeConfig.setState({ ready: true, config, loadError: null })
      try {
        const infos = await listModels(config.apiKey, config.baseUrl)
        const ids = infos.map((item) => item.id)
        useRuntimeConfig.setState((state) => {
          if (!state.config || state.config.apiKey !== config.apiKey) {
            return state
          }
          return {
            modelInfos: infos,
            config: {
              ...state.config,
              // 远端配置声明了 models 时以管理员为准，否则用 /v1/models 的全集
              models: state.config.models.length > 0 ? state.config.models : ids,
            },
          }
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        useRuntimeConfig.setState({ loadError: message })
      }
    } finally {
      loadTask = undefined
    }
  })()
  return loadTask
}

/** 重载配置（管理员配置变更或本地 Key 变更后调用）。 */
export const reloadRuntimeConfig = async (): Promise<void> => {
  loadTask = undefined
  useRuntimeConfig.setState({ ready: false })
  await initRuntimeConfig()
}

export const getGatewayConfig = (): GatewayConfig | null => useRuntimeConfig.getState().config

/** 切当前模型（持久化到本机，优先级高于管理员默认模型）。 */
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

export { DEFAULT_BASE_URL, DEFAULT_MODEL, CHAT_CONFIG_URL }
