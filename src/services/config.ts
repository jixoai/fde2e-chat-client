import { create } from 'zustand'
import { listModels } from './api/client.js'
import type { ModelInfo } from './api/types.js'
import {
  HIVE_API_ORIGIN,
  HIVE_ENABLED,
  ensureHiveKey,
  fetchHiveChatConfig,
  getHiveToken,
  normalizeModelConfigs,
  setHiveKeyMeta,
  useHiveSession,
  type ChatModelConfig,
  type ChatModelOption,
  type HiveChatAccount,
  type HiveKeyInfo,
  type HiveRechargePack,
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
  /** 可选模型 id 列表（由 modelOptions 派生，保持顺序） */
  models: string[]
  /** 可选模型完整配置（来自 Hive 配置或 /v1/models，已归一化） */
  modelOptions: ChatModelOption[]
  systemPrompt: string
  /** 是否展示模型选择器；缺省 true */
  showModelSelector: boolean
}

export type PublicChatConfig = {
  enabled?: boolean
  baseUrl?: string
  model?: string
  models?: ChatModelConfig[]
  systemPrompt?: string
  /** 是否展示模型选择器；缺省 true */
  showModelSelector?: boolean
  /** 分组信息（Hive 解析后下发，仅展示/传递，不参与前端模型解析） */
  groupKey?: string
  groupName?: string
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
  /** Hive 积分充值配置（登录后可用；匿名时为 null） */
  hiveRecharge: { enabled: boolean; packs: HiveRechargePack[] } | null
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
  hiveRecharge: null,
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

/** 解析默认模型：runtime.model 有效（在 models 中；models 为空时直接采用）→ models[0] → DEFAULT_MODEL */
const resolveDefaultModel = (runtimeModel: string | undefined, models: string[]): string => {
  const candidate = runtimeModel?.trim()
  if (models.length === 0) {
    return candidate || DEFAULT_MODEL
  }
  if (candidate && models.includes(candidate)) {
    return candidate
  }
  return models[0] || DEFAULT_MODEL
}

/** 记忆的旧模型 id 若不在当前可选列表（如分组变更后）则回退默认模型。 */
const resolveActiveModel = (
  remembered: string | null | undefined,
  models: string[],
  defaultModel: string
): string => {
  const candidate = remembered?.trim()
  if (!candidate) {
    return defaultModel
  }
  if (models.length === 0 || models.includes(candidate)) {
    return candidate
  }
  return defaultModel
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
  const modelOptions = normalizeModelConfigs(runtime?.models)
  const models = modelOptions.map((option) => option.id)
  const defaultModel = resolveDefaultModel(runtime?.model, models)
  return {
    config: {
      source: 'hive',
      baseUrl,
      apiKey: key.apiKey,
      model: resolveActiveModel(readLocalModel(), models, defaultModel),
      models,
      modelOptions,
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
    const modelOptions = normalizeModelConfigs(remote.models)
    const models = modelOptions.map((option) => option.id)
    const defaultModel = resolveDefaultModel(remote.model, models)
    const localKey = readLocalApiKey()?.trim()
    if (localKey) {
      return {
        config: {
          source: 'local',
          baseUrl,
          apiKey: localKey,
          model: resolveActiveModel(readLocalModel(), models, defaultModel),
          models,
          modelOptions,
          systemPrompt: remote.systemPrompt?.trim() || '',
          showModelSelector: remote.showModelSelector !== false,
        },
        runtime: {
          enabled: true,
          baseUrl,
          model: remote.model?.trim() || '',
          models: modelOptions,
          systemPrompt: remote.systemPrompt?.trim() || '',
          showModelSelector: remote.showModelSelector !== false,
          ...(remote.groupKey ? { groupKey: remote.groupKey } : {}),
          ...(remote.groupName ? { groupName: remote.groupName } : {}),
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
        models: modelOptions,
        systemPrompt: remote.systemPrompt?.trim() || '',
        showModelSelector: remote.showModelSelector !== false,
        ...(remote.groupKey ? { groupKey: remote.groupKey } : {}),
        ...(remote.groupName ? { groupName: remote.groupName } : {}),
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
        modelOptions: [],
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
        hiveRecharge: runtime?.recharge ? { enabled: runtime.recharge.enabled, packs: runtime.recharge.packs ?? [] } : null,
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
        const infoById = new Map(infos.map((item) => [item.id, item]))
        useRuntimeConfig.setState((state) => {
          if (!state.config || state.config.apiKey !== config.apiKey) {
            return state
          }
          // Hive 配置声明了 models 时保持其顺序与字段，仅用 /v1/models 补 displayName；
          // 否则用 /v1/models 全集（id + displayName）。
          const modelOptions: ChatModelOption[] =
            state.config.modelOptions.length > 0
              ? state.config.modelOptions.map((option) => {
                  if (option.displayName) {
                    return option
                  }
                  const info = infoById.get(option.id)
                  return info?.displayName ? { ...option, displayName: info.displayName } : option
                })
              : infos.map((info) => ({ id: info.id, displayName: info.displayName }))
          const models = modelOptions.map((option) => option.id)
          const defaultModel = resolveDefaultModel(
            useRuntimeConfig.getState().hiveRuntime?.model,
            models
          )
          return {
            modelInfos: infos,
            config: {
              ...state.config,
              models,
              modelOptions,
              // 记住的模型 id 不在新列表（分组变更等）时回退默认模型
              model: resolveActiveModel(state.config.model, models, defaultModel),
            },
          }
        })
      } catch (error) {
        if (generation !== loadGeneration) {
          return
        }
        // Hive 配置已声明 models 时，/v1/models 仅用于补 displayName；其失败（例如
        // 余额为 0 被 Magpie off-key 的 401）不应阻塞对话或弹出模型列表错误横幅，
        // 实际对话请求会把网关错误映射为余额不足提示。
        if (config.source === 'hive' && config.modelOptions.length > 0) {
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
    hiveRecharge: null,
    hiveKeyError: null,
  })
  await initRuntimeConfig()
}

export const getGatewayConfig = (): GatewayConfig | null => useRuntimeConfig.getState().config

/** 当前模型配置项（按 config.model 查 modelOptions）；找不到返回 undefined */
export const getModelOption = (
  config: Pick<GatewayConfig, 'model' | 'modelOptions'> | null,
  model = config?.model
): ChatModelOption | undefined => {
  if (!config || !model) {
    return undefined
  }
  const found = config.modelOptions.find((option) => option.id === model)
  if (found) {
    return found
  }
  // Hive 配置未列出的模型（如默认模型或旧记忆 id）：若 /v1/models 有元信息则构造选项
  const info = useRuntimeConfig.getState().modelInfos.find((item) => item.id === model)
  return info ? { id: model, displayName: info.displayName } : undefined
}

/** 切当前模型（持久化到本机，优先级高于默认模型）。 */
export const setActiveModel = (model: string) => {
  const current = useRuntimeConfig.getState().config
  if (current && current.modelOptions.length > 0 && !current.modelOptions.some((o) => o.id === model)) {
    return
  }
  try {
    localStorage.setItem('chat-demo:model', model)
  } catch {
    // 存储不可用时只在内存生效
  }
  useRuntimeConfig.setState((state) => {
    if (!state.config) {
      return state
    }
    const config = state.config
    if (config.modelOptions.some((option) => option.id === model)) {
      return { config: { ...config, model } }
    }
    // 当前模型不在列表时补一条选项，保证当前模型选项可查（displayName 取 /v1/models）
    const info = state.modelInfos.find((item) => item.id === model)
    const option: ChatModelOption = info?.displayName
      ? { id: model, displayName: info.displayName }
      : { id: model }
    const modelOptions = [...config.modelOptions, option]
    return {
      config: {
        ...config,
        model,
        modelOptions,
        models: modelOptions.map((item) => item.id),
      },
    }
  })
}

let metaRefreshSeq = 0

/**
 * 轻量刷新：只更新登录者 Key 元数据（积分）与充值配置，不重建 Key/模型校验。
 * 并发/乱序保护：reloadRuntimeConfig 递增 loadGeneration 后，在途旧响应作废；
 * 多次 refreshHiveMeta 只接受最后一次发起的响应，避免慢响应覆盖较新的状态。
 */
export const refreshHiveMeta = async (): Promise<void> => {
  if (!HIVE_ENABLED) {
    return
  }
  const token = getHiveToken()
  if (!token) {
    return
  }
  const generation = loadGeneration
  const seq = ++metaRefreshSeq
  try {
    const response = await fetchHiveChatConfig(token)
    if (getHiveToken() !== token || generation !== loadGeneration || seq !== metaRefreshSeq) {
      return
    }
    setHiveKeyMeta(response.key)
    useRuntimeConfig.setState({
      hiveRuntime: response.config,
      hiveRecharge: response.config?.recharge
        ? { enabled: response.config.recharge.enabled, packs: response.config.recharge.packs ?? [] }
        : null,
    })
  } catch {
    // 刷新失败保持现状，下次重载再取
  }
}

import {
  scheduleRechargeReturnRefresh as scheduleReturnRefreshPure,
  type RechargeReturnRefreshHandle,
} from './rechargeReturnRefresh.js'

export type { RechargeReturnRefreshHandle }

/** 收银台回跳后的补刷新：绑定当前会话余额与 refreshHiveMeta，默认退避序列见纯调度模块。
 * 基线（baselineBalance）由调用方在跳转收银台前记录；未传时退回当前余额。 */
export const scheduleRechargeReturnRefresh = (
  options: { baselineBalance?: number | null; delaysMs?: number[]; onCredited?: (balance: number) => void } = {}
): RechargeReturnRefreshHandle =>
  scheduleReturnRefreshPure({
    initialBalance:
      typeof options.baselineBalance === 'number'
        ? options.baselineBalance
        : (useRuntimeConfig.getState().hiveKey?.balanceCents ?? null),
    refresh: refreshHiveMeta,
    readBalance: () => useRuntimeConfig.getState().hiveKey?.balanceCents ?? null,
    ...(options.delaysMs ? { delaysMs: options.delaysMs } : {}),
    ...(options.onCredited ? { onCredited: options.onCredited } : {}),
  })

let pointsRechargeSubscribed = false

/**
 * 订阅账户积分事件（`account:<id>` 主题，data.type=points.recharged）：充值到账后轻量刷新
 * 积分与充值配置，不依赖交易面板是否已打开（trade store 的事件刷新要求已加载交易账户）。
 * 幂等，未登录或 events 服务不可用时静默。
 */
export const ensurePointsRechargeSubscription = (): void => {
  if (pointsRechargeSubscribed || typeof window === 'undefined') {
    return
  }
  pointsRechargeSubscribed = true
  void import('./events/someevents.js')
    .then((mod) => {
      mod.subscribeEvents((event) => {
        try {
          const data = event.data
          if (data === null || typeof data !== 'object') {
            return
          }
          if ((data as { type?: unknown }).type !== 'points.recharged') {
            return
          }
          if (!getHiveToken()) {
            return
          }
          void refreshHiveMeta()
        } catch {
          // 订阅回调异常不影响 SSE
        }
      })
    })
    .catch(() => {
      pointsRechargeSubscribed = false
    })
}

ensurePointsRechargeSubscription()

export { DEFAULT_BASE_URL, DEFAULT_MODEL, CHAT_CONFIG_URL, HIVE_API_ORIGIN, HIVE_ENABLED }
