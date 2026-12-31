/**
 * HTML 小程序宿主运行时（按会话多实例，每会话上限 4）：
 * - 状态（zustand）：本地小程序列表、`instances: Record<sessionId, MiniAppInstance[]>`、
 *   面板开关与提示；旧单实例字段（activeId/record/status/title/actions/state）保留为
 *   「当前活跃会话最近操作实例」的兼容只读（旧 UI 组件仍可编译运行）；
 * - 实例：`runMiniAppInSession(appId, sessionId)` 创建（同会话同 appId 幂等，每会话 ≤ 4）；
 *   每个实例拥有独立 iframe 与 postMessage 通道，按 event.source 路由到对应实例；
 * - postMessage 桥：工具请求/结果、语义上报、host-call、push-chat、WebMCP 调用均按实例路由；
 * - `handleHostCall`：`window.FDE2E_HOST.call("chat", …)` 走正常会话/流式回复管线；
 * - WebMCP：`window.FDE2E_WEBMCP.listTools()/call(name,args)` 经 postMessage 调用统一注册表；
 * - 事件投递：`deliverMiniAppEvent` 按 `miniapp:<appId>` 投递到所有运行该 appId 的实例。
 */
import { create } from 'zustand'
import { getGatewayConfig } from '../config.js'
import { noteSessionMiniApp } from '../chat/backgroundSessions.js'
import {
  BridgeError,
  buildNoticeResultMessage,
  buildWebMcpResultMessage,
  clampToolResult,
  parseAnnouncement,
  parseHostCall,
  parseNoticeMessage,
  parsePushChat,
  parseResultMessage,
  parseWebMcpMessage,
  type NoticeMessage,
  type RuntimeAction,
} from './bridge.js'
import {
  HOST_CHAT_MAX_TOKENS_MAX,
  HOST_CHAT_MAX_TOKENS_MIN,
  HOST_CHAT_PROMPT_MAX_BYTES,
  HOST_CHAT_RESULT_MAX_BYTES,
  HOST_CHAT_SYSTEM_MAX_BYTES,
  HOST_CHAT_TIMEOUT_MS,
  HOST_CHAT_MAX_CONCURRENCY,
  MINIAPP_HOST_CALL_MESSAGE,
  MINIAPP_HOST_RESULT_MESSAGE,
  MINIAPP_IDENTITY_MESSAGE,
  MINIAPP_NOTICE_MESSAGE,
  MINIAPP_NOTICE_RESULT_MESSAGE,
  MINIAPP_NOTICE_TIMEOUT_MS,
  MINIAPP_PUSH_CHAT_MESSAGE,
  MINIAPP_READY_MESSAGE,
  MINIAPP_SEMANTIC_MESSAGE,
  MINIAPP_TOOL_MESSAGE,
  MINIAPP_RESULT_MESSAGE,
  MINIAPP_WEBMCP_MESSAGE,
  MINIAPP_WEBMCP_RESULT_MESSAGE,
  MINIAPP_EVENT_MESSAGE,
  MINIAPP_ENV_MESSAGE,
  MINIAPP_SCREENSHOT_MESSAGE,
  MINIAPP_SCREENSHOT_RESULT_MESSAGE,
  MAX_SCREENSHOT_MESSAGE_BYTES,
  SCREENSHOT_TIMEOUT_MS,
  MINIAPP_WEBMCP_ARGS_MAX_BYTES,
  MINIAPP_WEBMCP_RESULT_MAX_BYTES,
  TOOL_TIMEOUT_MS,
  WAIT_TIMEOUT_MS,
  MINIAPP_RUNTIME_VERSION,
} from './runtime.js'
import {
  deleteMiniApp,
  getMiniApp,
  importMiniAppFromText,
  listMiniApps,
  replaceMiniAppHtml,
  updateMiniAppMeta,
  type MiniAppMeta,
  type MiniAppRecord,
} from './storage.js'
import { utf8ByteLength, truncateUtf8 } from './utf8.js'
import { useSettings } from '../settings.js'
import { pushMiniAppDebugLog, summarizeValue } from './debugLog.js'
import {
  applyInstanceEnv,
  beginInstanceTempShow,
  ensureInstanceFrame,
  getInstanceFrame,
  isInstanceFrameReady,
  markInstanceFrameReadyMessage,
  noteInstanceFrameDocId,
  removeInstanceFrame,
  syncInstanceFrameRecord,
  waitForFrameReady,
  waitForTempShowPaint,
  type MiniAppFrameEnv,
} from './frameHost.js'
import { SNAPDOM_SOURCE } from '../../assets/snapdom-inline.js'

export type MiniAppStatus = 'closed' | 'loading' | 'ready' | 'error' | 'suspended'
export type MiniAppInstanceStatus = 'loading' | 'ready' | 'error' | 'suspended'

/** 每会话同时运行的小程序硬上限 */
export const MAX_MINIAPP_PER_SESSION = 4

/** 挂起时保存的内存截屏（不落库；恢复/停止即清） */
export type MiniAppScreenshotSnapshot = {
  dataUrl: string
  width: number
  height: number
  bytes: number
}

/** 会话中小程序运行实例（一个 appId 在一个 sessionId 中唯一） */
export type MiniAppInstance = {
  instanceId: string
  appId: string
  sessionId: string
  status: MiniAppInstanceStatus
  title: string
  actions: RuntimeAction[]
  state: unknown
  error: string | null
  /** 挂起时间戳（仅 status==='suspended' 时存在；恢复即清） */
  suspendedAt?: number
  /** 挂起前截屏（仅内存；状态置 suspended 时保存，恢复/停止即清） */
  screenshot?: MiniAppScreenshotSnapshot
}

type MiniAppState = {
  apps: MiniAppMeta[]
  loaded: boolean
  /** 面板是否打开 */
  panelOpen: boolean
  /** 按会话运行中的小程序实例 */
  instances: Record<string, MiniAppInstance[]>
  /** 兼容旧 UI：当前活跃会话/最近操作实例的单实例字段（只读镜像） */
  activeId: string | null
  record: MiniAppRecord | null
  status: MiniAppStatus
  error: string | null
  title: string
  actions: RuntimeAction[]
  state: unknown
  /** 最近一次操作提示（导入/打开/删除反馈） */
  notice: { text: string; error?: boolean } | null
  /** 列表加载失败信息（IndexedDB 读取异常；null=无错误） */
  loadError: string | null
  /** 最近聚焦的运行实例（响应式镜像；面板据此选中 tab；与模块内 lastFocusedInstanceId 同步） */
  focusedInstanceId: string | null
  /**
   * 外部「聚焦请求」计数器（Owner 复核 P1/P2-1）：每次显式请求聚焦（miniapp_run 激活 / 通知卡点击）
   * 自增；面板按 nonce 消费一次（切到目标 tab + 退出运行列表），不依赖 instances 引用变化，
   * 也不因 focusedInstanceId 同值而漏消费（同一实例重复激活也能重新选 tab / 退出列表）。
   */
  focusNonce: number
}

const LEGACY_CLOSED = {
  activeId: null,
  record: null,
  status: 'closed' as MiniAppStatus,
  error: null,
  title: '',
  actions: [] as RuntimeAction[],
  state: null,
}

export const useMiniApp = create<MiniAppState>(() => ({
  apps: [],
  loaded: false,
  panelOpen: false,
  instances: {},
  ...LEGACY_CLOSED,
  notice: null,
  loadError: null,
  focusedInstanceId: null,
  focusNonce: 0,
}))

export const setMiniAppPanelOpen = (open: boolean) => useMiniApp.setState({ panelOpen: open })

export const loadMiniApps = async (): Promise<void> => {
  try {
    const apps = await listMiniApps()
    useMiniApp.setState({ apps, loaded: true, loadError: null })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // 不丢弃已有 apps（若之前加载成功）：已有列表时后续刷新失败不遮挡列表（loadError 留空，
    // 仅在列表为空时才进入桌面错误态）；列表从未加载成功且为空时保留错误供 UI 显示与重试。
    useMiniApp.setState((state) => ({
      apps: state.apps,
      loaded: true,
      loadError: state.apps.length > 0 ? null : message || 'load_failed',
    }))
  }
}

export const setMiniAppNotice = (notice: { text: string; error?: boolean } | null) =>
  useMiniApp.setState({ notice })

/** 从文件导入：.html / .htm，单文件 ≤4MB 由 inject 校验 */
export const importMiniAppFile = async (
  file: File
): Promise<{ ok: boolean; id?: string; message: string }> => {
  if (!/\.html?$/i.test(file.name)) {
    return { ok: false, message: '请选择单文件 HTML（.html / .htm）' }
  }
  const text = await file.text()
  const result = await importMiniAppFromText(file.name, text)
  if (!result.ok) {
    return { ok: false, message: result.message }
  }
  await loadMiniApps()
  return { ok: true, id: result.record.id, message: `已导入「${result.record.name}」` }
}

export const deleteMiniAppById = async (id: string): Promise<void> => {
  // 运行中的所有该 appId 实例先停（跨会话）
  stopInstancesByAppId(id)
  await deleteMiniApp(id).catch(() => {})
  await loadMiniApps()
}

// ---------------------------------------------------------------------------
// 实例管理（按会话多实例）
// ---------------------------------------------------------------------------

type InstanceInternal = {
  record: MiniAppRecord
  frame: Window | null
}

/**
 * 模块级 iframe 保活：实例创建时即由 frameHost 创建并永久持有 iframe（不依赖 React 挂载），
 * 面板槽位只是登记位置。无 DOM 环境（Node 探针）返回 null（探针直接 attachMiniAppFrame）。
 */
const ensureInstanceFrameMount = (instanceId: string, record: MiniAppRecord): void => {
  try {
    let mounted: HTMLIFrameElement | null = null
    mounted = ensureInstanceFrame(instanceId, record, () => {
      if (mounted) {
        attachMiniAppFrame(instanceId, mounted)
      }
      markMiniAppLoaded(instanceId)
    })
    if (!mounted) {
      return
    }
    attachMiniAppFrame(instanceId, mounted)
  } catch {
    // 非浏览器环境或 DOM 不可用：由能力测试/调用方自行 attachMiniAppFrame
  }
}

const instanceInternals = new Map<string, InstanceInternal>()
/** 挂起实例的原始记录（内存；挂起时保存，恢复/停止即清）。保证挂起后可重新装载 injectedHtml。 */
const suspendedRecords = new Map<string, MiniAppRecord>()
/** iframe contentWindow → instanceId（onWindowMessage 按来源路由） */
const frameOwners = new Map<Window, string>()
/** 已停止实例的残留 iframe（仍发来消息时回 HTML_APP_UNAVAILABLE） */
const staleFrames = new WeakMap<Window, string>()
/** 当前活跃会话 id（由 chat store 通过 setActiveMiniAppSession 同步；用于默认解析与旧 UI 兼容） */
let activeSessionId: string | null = null
/** 最近操作 / 最近 ready 的实例 id（默认目标解析与旧 UI 镜像） */
let lastFocusedInstanceId: string | null = null
/** 同步聚焦实例到 zustand（面板 tab 选中跟随 AI 运行/通知卡聚焦） */
const setFocusedInstanceId = (id: string | null): void => {
  lastFocusedInstanceId = id
  if (useMiniApp.getState().focusedInstanceId !== id) {
    useMiniApp.setState({ focusedInstanceId: id })
  }
}

/** 同一 sessionId + appId → 内部幂等键（仅用于查找已有实例，不再作为对外 UUID） */
const instanceKey = (sessionId: string, appId: string): string => `${sessionId}::${appId}`
const instanceIdByKey = new Map<string, string>()

/** 生成运行实例 UUID（crypto.randomUUID；Node/无 crypto 环境回退 RFC4122 v4 随机十六进制） */
export const generateInstanceId = (): string => {
  try {
    const c = globalThis.crypto
    if (c && typeof c.randomUUID === 'function') {
      return c.randomUUID()
    }
  } catch {
    // fall through
  }
  const bytes = new Uint8Array(16)
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = Math.floor(Math.random() * 256)
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** 同一 sessionId + appId 得到稳定实例 UUID（幂等）；对外 instanceId 一律是 UUID */
export const instanceIdFor = (sessionId: string, appId: string): string => {
  const key = instanceKey(sessionId, appId)
  const existing = instanceIdByKey.get(key)
  if (existing) {
    return existing
  }
  const id = generateInstanceId()
  instanceIdByKey.set(key, id)
  return id
}

export const getSessionInstances = (sessionId: string): MiniAppInstance[] => {
  const map = useMiniApp.getState().instances
  return Object.prototype.hasOwnProperty.call(map, sessionId) ? map[sessionId] : []
}

export const getSessionRunningCount = (sessionId: string): number =>
  getSessionInstances(sessionId).length

export const getRunningInstances = (sessionId?: string): MiniAppInstance[] => {
  const map = useMiniApp.getState().instances
  if (sessionId !== undefined) {
    return getSessionInstances(sessionId)
  }
  return Object.values(map).flat()
}

/** 当前活跃会话 id（由 chat store 同步；未设置时为 null） */
export const getActiveMiniAppSessionId = (): string | null => activeSessionId

/** 当前聚焦的运行实例 id（探针/调试用） */
export const getFocusedMiniAppInstanceId = (): string | null => lastFocusedInstanceId

/** 当前活跃会话中的运行实例（无活跃会话时返回空数组，不泄漏旧会话实例） */
export const getActiveMiniAppInstances = (): MiniAppInstance[] => {
  if (!activeSessionId) {
    return []
  }
  return getSessionInstances(activeSessionId)
}

export const getInstance = (instanceId: string): MiniAppInstance | undefined => {
  for (const list of Object.values(useMiniApp.getState().instances)) {
    const found = list.find((item) => item.instanceId === instanceId)
    if (found) {return found}
  }
  return undefined
}

/** 获取实例对应的原始记录（含 injectedHtml，供 UI 渲染 srcdoc；挂起实例返回挂起时保存的记录） */
export const getInstanceRecord = (instanceId: string): MiniAppRecord | undefined =>
  instanceInternals.get(instanceId)?.record ?? suspendedRecords.get(instanceId)

/**
 * P2-2：元数据/源码编辑后同步运行中实例：所有 appId 相同的运行实例更新内部 record
 * （含 injectedHtml，UI 据此重渲染 srcDoc）与实例 title/actions（触发 zustand 重渲染）。
 * 无匹配实例时忽略。返回同步的实例数量。
 */
export const syncInstanceRecord = (appId: string, record: MiniAppRecord): number => {
  if (!appId || !record) {
    return 0
  }
  const targets = getRunningInstances().filter((item) => item.appId === appId)
  if (targets.length === 0) {
    return 0
  }
  for (const instance of targets) {
    if (suspendedRecords.has(instance.instanceId)) {
      suspendedRecords.set(instance.instanceId, record)
    }
    const internal = instanceInternals.get(instance.instanceId)
    if (internal) {
      internal.record = record
      // 模块级 iframe 宿主：只有 injectedHtml 变化才更新 srcdoc（重新加载该实例），否则不触碰 DOM
      syncInstanceFrameRecord(instance.instanceId, record)
    }
  }
  useMiniApp.setState((state) => {
    let changed = false
    const next: Record<string, MiniAppInstance[]> = {}
    for (const [sessionId, list] of Object.entries(state.instances)) {
      next[sessionId] = list.map((item) => {
        if (item.appId !== appId) {
          return item
        }
        changed = true
        return {
          ...item,
          title: record.title ?? item.title,
          actions: record.actions ?? item.actions,
        }
      })
    }
    return changed ? { instances: next } : state
  })
  // 若被同步的实例正是当前镜像实例，刷新旧单实例兼容字段（activeId/record/title/actions）
  const mirror = currentMirrorInstance()
  if (mirror && mirror.appId === appId) {
    syncLegacyFromInstance(mirror)
  }
  return targets.length
}

/** 由 chat store 同步当前活跃会话（切换会话时旧 UI 兼容字段与默认工具目标随之切换） */
export const setActiveMiniAppSession = (sessionId: string | null): void => {
  if (activeSessionId === sessionId) {
    return
  }
  activeSessionId = sessionId
  if (sessionId === null) {
    // 无活跃会话：清除聚焦并清空旧单实例镜像（不回退到其它会话的实例）
    setFocusedInstanceId(null)
    syncLegacyFromInstance(null)
    return
  }
  const list = getSessionInstances(sessionId)
  // P2-1/P2-3：切会话聚焦回退排除 suspended（挂起实例无 iframe 不可操作，不应成为默认工具目标）
  if (!lastFocusedInstanceId || !list.some((item) => item.instanceId === lastFocusedInstanceId && item.status !== 'suspended')) {
    setFocusedInstanceId(pickFallbackFocused(undefined, sessionId))
  }
  syncLegacyToActive()
}

const writeInstances = (
  update: (instances: Record<string, MiniAppInstance[]>) => Record<string, MiniAppInstance[]>
) => {
  useMiniApp.setState((state) => ({ instances: update(state.instances) }))
}

const patchInstanceState = (
  instanceId: string,
  patch: Partial<MiniAppInstance>
): MiniAppInstance | undefined => {
  let updated: MiniAppInstance | undefined
  useMiniApp.setState((state) => {
    let changed = false
    const next: Record<string, MiniAppInstance[]> = {}
    for (const [sessionId, list] of Object.entries(state.instances)) {
      const mapped = list.map((item) => {
        if (item.instanceId !== instanceId) {
          return item
        }
        changed = true
        // P2-10：仅删除 patch 中「显式传 undefined」的键（挂起恢复时清 screenshot/suspendedAt），
        // 其余既有字段一律保留（避免未来 patch 传 undefined 表示 no-op 时误删字段）
        const clearedKeys = new Set(
          Object.keys(patch).filter((key) => (patch as Record<string, unknown>)[key] === undefined)
        )
        const merged = Object.fromEntries(
          Object.entries({ ...item, ...patch }).filter(([key]) => !clearedKeys.has(key))
        ) as unknown as MiniAppInstance
        updated = merged
        return updated
      })
      next[sessionId] = mapped
    }
    return changed ? { instances: next } : state
  })
  if (updated && shouldMirror(updated)) {
    syncLegacyFromInstance(updated)
  }
  return updated
}

const shouldMirror = (instance: MiniAppInstance): boolean => {
  const mirror = currentMirrorInstance()
  return mirror?.instanceId === instance.instanceId
}

/** 把旧单实例兼容字段同步到指定实例（null 表示无实例） */
const syncLegacyFromInstance = (instance: MiniAppInstance | null): void => {
  if (!instance) {
    useMiniApp.setState({ ...LEGACY_CLOSED })
    return
  }
  const internal = instanceInternals.get(instance.instanceId)
  useMiniApp.setState({
    activeId: instance.appId,
    record: internal?.record ?? suspendedRecords.get(instance.instanceId) ?? null,
    status: instance.status,
    error: instance.error,
    title: instance.title,
    actions: instance.actions,
    state: instance.state,
  })
}

/**
 * 选当前镜像实例：仅在存在活跃会话时，从其运行实例中选最近聚焦的（lastFocusedInstanceId
 * 属于该会话且非 suspended）否则会话最后一个非 suspended 实例；无活跃会话时返回 null
 * （不回退到其它会话的旧实例，P2-9）。
 */
const currentMirrorInstance = (): MiniAppInstance | null => {
  if (!activeSessionId) {
    return null
  }
  const list = getSessionInstances(activeSessionId)
  if (list.length === 0) {
    return null
  }
  if (lastFocusedInstanceId) {
    const focused = list.find(
      (item) => item.instanceId === lastFocusedInstanceId && item.status !== 'suspended'
    )
    if (focused) {
      return focused
    }
  }
  // 回退取最后一个非 suspended 实例（挂起实例无 iframe，不应成为默认工具目标）
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const candidate = list[i]
    if (candidate && candidate.status !== 'suspended') {
      return candidate
    }
  }
  return null
}

/**
 * UI 聚焦某个运行实例（tab 切换时调用）：记录 lastFocusedInstanceId 并刷新旧单实例兼容镜像；
 * 传入空值/不属于活跃会话的实例则清除聚焦。返回是否聚焦成功。
 */
export const focusMiniAppInstance = (instanceId: string | null | undefined): boolean => {
  if (!instanceId) {
    setFocusedInstanceId(null)
    syncLegacyToActive()
    return false
  }
  const instance = getInstance(instanceId)
  if (!instance) {
    return false
  }
  setFocusedInstanceId(instanceId)
  // P2-9：无活跃会话时保持旧单实例镜像为空（不 syncLegacyFromInstance）；仅记录聚焦
  if (activeSessionId && instance.sessionId === activeSessionId) {
    syncLegacyFromInstance(instance)
  }
  return true
}

/**
 * 显式「聚焦请求」（miniapp_run 激活 / 通知卡点击）：在 focusMiniAppInstance 基础上自增 focusNonce，
 * 让面板无论 focusedInstanceId 是否变化（同一实例重复激活）都消费一次「选中该 tab 并退出运行列表」。
 * 面板内部同步（effectiveSelectedId → focusMiniAppInstance）不调用本函数，避免列表视图被状态更新关闭。
 */
export const requestMiniAppFocus = (instanceId: string | null | undefined): boolean => {
  const ok = focusMiniAppInstance(instanceId)
  if (ok) {
    useMiniApp.setState((state) => ({ focusNonce: state.focusNonce + 1 }))
  }
  return ok
}

const syncLegacyToActive = (): void => {
  syncLegacyFromInstance(currentMirrorInstance())
}

/**
 * 运行小程序后激活对应会话的右侧面板（Owner 2026-12-31）：
 * - 打开面板（桌面右侧展开；移动端进入小程序 Shell）；
 * - 目标会话不是当前 activeId 时切换过去（面板/侧栏都按 activeId 取实例）；
 * - 聚焦实例（面板 tab 选中并刷新旧单实例镜像）。
 * 仅由 miniapp_run 工具等「显式运行」入口调用；runHostChat/session_send_message 等不切换 activeId。
 */
export const activateMiniAppSessionPanel = async (
  instanceId: string,
  sessionId: string
): Promise<void> => {
  if (sessionId) {
    try {
      const chatStore = await import('../chat/store.js')
      const current = chatStore.useChatStore.getState().activeId
      if (current !== sessionId && typeof chatStore.selectSession === 'function') {
        chatStore.selectSession(sessionId)
      }
    } catch {
      // 会话不可用：仍打开面板并聚焦（不阻塞运行结果）
    }
  }
  setMiniAppPanelOpen(true)
  requestMiniAppFocus(instanceId)
}

/**
 * 选一个可聚焦的实例（回退聚焦用）：排除 `excludeId` 与 `suspended` 实例（挂起无 iframe 不可操作），
 * 限定 `sessionId`（缺省当前活跃会话）。无候选返回 null。
 */
const pickFallbackFocused = (excludeId?: string, sessionId: string | null = activeSessionId): string | null => {
  if (!sessionId) {
    return null
  }
  const candidates = getSessionInstances(sessionId).filter(
    (item) => item.status !== 'suspended' && item.instanceId !== excludeId
  )
  return candidates[candidates.length - 1]?.instanceId ?? null
}

/** 释放实例运行资源（iframe + 控制器/挂起工具/截图/内部记录），保留 instances 条目与 uuid 映射 */
const disposeInstanceRuntime = (instanceId: string): void => {
  const internal = instanceInternals.get(instanceId)
  if (internal?.frame) {
    frameOwners.delete(internal.frame)
    staleFrames.set(internal.frame, instanceId)
  }
  instanceInternals.delete(instanceId)
  removeInstanceFrame(instanceId)
  const controllers = hostChatControllers.get(instanceId)
  if (controllers) {
    for (const controller of controllers) {
      hostChatStoppedControllers.add(controller)
      try {
        controller.abort()
      } catch {
        // ignore
      }
    }
    hostChatControllers.delete(instanceId)
    hostChatInFlightByInstance.delete(instanceId)
  }
  abortInstanceNotices(instanceId)
  abortInstanceScreenshots(instanceId)
  for (const [requestId, pending] of [...pendingTools]) {
    if (pending.instanceId === instanceId) {
      pendingTools.delete(requestId)
      clearTimeout(pending.timer)
      pending.reject(new BridgeError('HTML_APP_STALE', '小程序已关闭或切换'))
    }
  }
}

export type RunMiniAppResult =
  | { ok: true; instanceId: string; sessionId: string; appId: string; name: string }
  | { ok: false; code: string; message: string }

type ResolveSessionResult =
  | { ok: true; sessionId: string }
  | { ok: false; code: string; message: string }

/**
 * 解析目标会话：显式 sessionId（须在 chat store 中存在且未在删除中，否则 SESSION_NOT_FOUND）
 * → 活跃会话 → 新建会话承载（Owner 原则：无会话自动建）。
 */
const resolveRunSessionId = async (
  sessionId: string | null | undefined,
  titleHint: string
): Promise<ResolveSessionResult> => {
  const explicit = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (explicit) {
    try {
      const chatStore = await import('../chat/store.js')
      const state = chatStore.useChatStore.getState()
      const exists = state.sessions.some((session) => session.id === explicit)
      const deleting =
        typeof chatStore.isSessionDeleting === 'function' && chatStore.isSessionDeleting(explicit)
      if (!exists || deleting) {
        return { ok: false, code: 'SESSION_NOT_FOUND', message: '会话不存在' }
      }
      return { ok: true, sessionId: explicit }
    } catch {
      return { ok: false, code: 'SESSION_UNAVAILABLE', message: '无法访问会话' }
    }
  }
  if (activeSessionId) {
    // 活跃会话可能已被删除（chat store 会清 activeId，但防御性检查）
    try {
      const chatStore = await import('../chat/store.js')
      const state = chatStore.useChatStore.getState()
      const deleting =
        typeof chatStore.isSessionDeleting === 'function' && chatStore.isSessionDeleting(activeSessionId)
      if (!deleting && state.sessions.some((session) => session.id === activeSessionId)) {
        return { ok: true, sessionId: activeSessionId }
      }
    } catch {
      // 无法校验时退回自动建会话流程
    }
  }
  try {
    const chatStore = await import('../chat/store.js')
    const resolved = await chatStore.ensureActiveSession(titleHint)
    if (!resolved) {
      return { ok: false, code: 'SESSION_UNAVAILABLE', message: '无法创建会话' }
    }
    activeSessionId = resolved
    return { ok: true, sessionId: resolved }
  } catch {
    return { ok: false, code: 'SESSION_UNAVAILABLE', message: '无法创建会话' }
  }
}

/**
 * 在指定会话中运行小程序：读记录 → 解析会话（缺省为活跃会话；无活跃会话时自动新建会话承载，
 * 标题取小程序名）→ 每会话上限 4（硬上限）→ 同会话同 appId 幂等 →
 * 创建实例（loading）并自动把会话加入后台运行。
 */
export const runMiniAppInSession = async (
  appId: string,
  sessionId?: string | null,
  options: { record?: MiniAppRecord } = {}
): Promise<RunMiniAppResult> => {
  let record = options.record ?? (await getMiniApp(appId).catch(() => undefined))
  if (!record) {
    debugLog({
      category: 'lifecycle',
      direction: 'info',
      name: 'run',
      ok: false,
      summary: `运行失败：小程序不存在 (${appId})`,
    })
    return { ok: false, code: 'MINIAPP_NOT_FOUND', message: '小程序不存在或已被删除' }
  }
  // 旧 runtime 版本（如 v3/v4）的已存记录在运行时自动重新注入当前 runtime（env/screenshot/docId 依赖 v5+）；
  // 不改 updatedAt，再次运行时已是最新版本则跳过。失败时沿用原记录。
  if (!options.record && record.runtimeVersion !== MINIAPP_RUNTIME_VERSION) {
    try {
      const refreshed = await replaceMiniAppHtml(record.id, record.html, { touch: false })
      if (refreshed.ok) {
        record = { ...refreshed.record, updatedAt: record.updatedAt }
      }
    } catch {
      // 探针传入的临时 record 不在 IndexedDB 中：忽略
    }
  }
  const resolvedSession = await resolveRunSessionId(sessionId, record.name)
  if (!resolvedSession.ok) {
    return resolvedSession
  }
  const targetSessionId: string = resolvedSession.sessionId
  const list = getSessionInstances(targetSessionId)
  const existing = list.find((item) => item.appId === appId)
  if (existing) {
    // 同会话幂等重开也要恢复后台运行（清除手动关闭 dismissed）；仅命中已存在实例时触发
    noteSessionMiniApp(targetSessionId)
    if (existing.status === 'suspended') {
      // Owner 2026-12-31：再次 run 挂起实例 = 等价恢复（重新装载记录并重启），不返回死实例。
      // P1-2 复核：恢复失败（record 已删除 MINIAPP_NOT_FOUND 等）不得返回假成功——移除该悬挂条目并
      // 按 runMiniAppInSession 既有失败形状返回 {ok:false, code, message}；再走下方正常新建路径。
      const resumed = await resumeMiniAppInstance(existing.instanceId)
      if (!resumed.ok) {
        stopMiniAppInstance(existing.instanceId)
        return { ok: false, code: resumed.code, message: resumed.message }
      }
    }
    if (activeSessionId === targetSessionId) {
      setFocusedInstanceId(existing.instanceId)
      const refreshed = getInstance(existing.instanceId) ?? existing
      syncLegacyFromInstance(refreshed)
    }
    return { ok: true, instanceId: existing.instanceId, sessionId: targetSessionId, appId: existing.appId, name: record.name }
  }
  if (list.length >= MAX_MINIAPP_PER_SESSION) {
    // P2-1：上限拒绝不应把会话加入后台运行（noteSessionMiniApp 仅在真正运行/已有实例时触发）
    return {
      ok: false,
      code: 'MINIAPP_LIMIT_REACHED',
      message: `每个会话最多同时运行 ${MAX_MINIAPP_PER_SESSION} 个小程序`,
    }
  }
  noteSessionMiniApp(targetSessionId)
  const instanceId = instanceIdFor(targetSessionId, appId)
  const instance: MiniAppInstance = {
    instanceId,
    appId,
    sessionId: targetSessionId,
    status: 'loading',
    title: record.title ?? '',
    actions: record.actions ?? [],
    state: null,
    error: null,
  }
  instanceInternals.set(instanceId, { record, frame: null })
  ensureInstanceFrameMount(instanceId, record)
  writeInstances((state) => {
    const current = Object.prototype.hasOwnProperty.call(state, targetSessionId) ? state[targetSessionId] : []
    return { ...state, [targetSessionId]: [...current, instance] }
  })
  if (activeSessionId === targetSessionId) {
    setFocusedInstanceId(instanceId)
    syncLegacyFromInstance(instance)
  }
  debugLog({
    category: 'lifecycle',
    direction: 'info',
    name: 'run',
    summary: `运行小程序「${record.name}」(${record.id}) in session ${targetSessionId}`,
    payload: { id: record.id, name: record.name, sessionId: targetSessionId, instanceId },
  })
  return { ok: true, instanceId, sessionId: targetSessionId, appId, name: record.name }
}

/**
 * 停止单个实例：移除实例、拒绝其 pending 工具、清理 iframe 归属；
 * 不影响同一会话中其它实例。对 suspended 实例同样有效（移除条目并清挂起记录）。
 */
export const stopMiniAppInstance = (instanceId: string): boolean => {
  const instance = getInstance(instanceId)
  if (!instance) {
    return false
  }
  disposeInstanceRuntime(instanceId)
  suspendedRecords.delete(instanceId)
  instanceIdByKey.delete(instanceKey(instance.sessionId, instance.appId))
  writeInstances((state) => {
    const current = Object.prototype.hasOwnProperty.call(state, instance.sessionId)
      ? state[instance.sessionId]
      : []
    const remaining = current.filter((item) => item.instanceId !== instanceId)
    if (remaining.length > 0) {
      return { ...state, [instance.sessionId]: remaining }
    }
    return Object.fromEntries(
      Object.entries(state).filter(([sessionId]) => sessionId !== instance.sessionId)
    )
  })
  if (lastFocusedInstanceId === instanceId) {
    setFocusedInstanceId(pickFallbackFocused())
  }
  syncLegacyToActive()
  debugLog({
    category: 'lifecycle',
    direction: 'info',
    name: 'stop',
    summary: `停止小程序实例 (${instance.appId}) in session ${instance.sessionId}`,
  })
  return true
}

export type SuspendMiniAppResult = {
  ok: boolean
  instanceId?: string
  screenshot?: boolean
  code?: string
  message?: string
}

export type ResumeMiniAppResult =
  | { ok: true; instanceId: string; sessionId: string; appId: string; name: string; status: MiniAppInstanceStatus }
  | { ok: false; code: string; message: string; instanceId?: string }

/**
 * 挂起实例（Owner 2026-12-31 / spec chat-session-runtime）：先截屏（隐藏槽位走既有 temp-show；
 * 失败也继续），再释放 iframe/控制器/pending（disposeInstanceRuntime），保留 instances 条目并置
 * suspended + 保存内存截屏（不落库）。再次挂起幂等返回现有截图标记。实例不存在返回 {ok:false}。
 */
export const suspendMiniAppInstance = async (instanceId: string): Promise<SuspendMiniAppResult> => {
  const instance = getInstance(instanceId)
  if (!instance) {
    return { ok: false, code: 'MINIAPP_INSTANCE_NOT_FOUND', message: '没有找到该运行实例' }
  }
  if (instance.status === 'suspended') {
    return { ok: true, instanceId, screenshot: Boolean(instance.screenshot) }
  }
  const internal = instanceInternals.get(instanceId)
  const record = internal?.record ?? suspendedRecords.get(instanceId) ?? null
  let shot: MiniAppScreenshotSnapshot | undefined
  if ((instance.status === 'ready' || instance.status === 'loading') && internal?.frame) {
    try {
      const captured = await requestMiniAppScreenshot({ instanceId })
      if (captured.dataUrl.startsWith('data:image/png;base64,')) {
        shot = {
          dataUrl: captured.dataUrl,
          width: captured.width,
          height: captured.height,
          bytes: captured.bytes,
        }
      }
    } catch {
      // 截屏失败（SCREENSHOT_FAILED / 超时 / HTML_APP_UNAVAILABLE 等）：仍然挂起，仅无图占位
      shot = undefined
    }
  }
  if (record) {
    suspendedRecords.set(instanceId, record)
  }
  disposeInstanceRuntime(instanceId)
  const suspendedAt = Date.now()
  const updated = patchInstanceState(instanceId, {
    status: 'suspended',
    error: null,
    actions: [],
    state: null,
    suspendedAt,
    screenshot: shot,
  })
  // 聚焦回退（聚焦的是它时改指向同会话其它非挂起实例；无其它实例则清空）
  if (lastFocusedInstanceId === instanceId) {
    setFocusedInstanceId(pickFallbackFocused(instanceId))
  }
  syncLegacyToActive()
  debugLog({
    category: 'lifecycle',
    direction: 'info',
    name: 'suspend',
    summary: `挂起小程序实例 (${instance.appId}) in session ${instance.sessionId}${shot ? '' : '（无截屏）'}`,
  })
  void updated
  return { ok: true, instanceId, screenshot: Boolean(shot) }
}

/**
 * 恢复挂起实例（Owner 2026-12-31）：重新装载挂起时保存的记录（instanceInternals.set +
 * ensureInstanceFrameMount），状态 loading→ready（ready 由 runtime load/ready 或 markMiniAppLoaded
 * 驱动），清除 screenshot/suspendedAt。等价重启，不从旧内存状态续跑。实例不存在返回可读错误。
 */
export const resumeMiniAppInstance = async (instanceId: string): Promise<ResumeMiniAppResult> => {
  const instance = getInstance(instanceId)
  if (!instance) {
    return { ok: false, code: 'MINIAPP_INSTANCE_NOT_FOUND', message: '没有找到该运行实例', instanceId }
  }
  const external = instanceInternals.get(instanceId)
  if (instance.status !== 'suspended' && external) {
    // 已运行中：幂等返回当前状态
    return {
      ok: true,
      instanceId,
      sessionId: instance.sessionId,
      appId: instance.appId,
      name: external.record.name,
      status: instance.status,
    }
  }
  let record = suspendedRecords.get(instanceId) ?? external?.record
  if (!record) {
    record = await getMiniApp(instance.appId).catch(() => undefined)
  }
  if (!record) {
    return { ok: false, code: 'MINIAPP_NOT_FOUND', message: '小程序不存在或已被删除', instanceId }
  }
  suspendedRecords.delete(instanceId)
  instanceInternals.set(instanceId, { record, frame: null })
  ensureInstanceFrameMount(instanceId, record)
  patchInstanceState(instanceId, {
    status: 'loading',
    title: record.title ?? instance.title,
    actions: record.actions ?? [],
    state: null,
    error: null,
    suspendedAt: undefined,
    screenshot: undefined,
  })
  if (activeSessionId === instance.sessionId) {
    setFocusedInstanceId(instanceId)
    const refreshed = getInstance(instanceId) ?? instance
    syncLegacyFromInstance(refreshed)
  }
  debugLog({
    category: 'lifecycle',
    direction: 'info',
    name: 'resume',
    summary: `恢复小程序「${record.name}」(${record.id}) in session ${instance.sessionId}`,
  })
  return {
    ok: true,
    instanceId,
    sessionId: instance.sessionId,
    appId: instance.appId,
    name: record.name,
    status: 'loading',
  }
}

/** 停止指定会话中的某个 app 实例（幂等；只按现有实例停止，不新建 UUID） */
export const stopMiniAppInSession = (appId: string, sessionId: string): boolean => {
  if (!sessionId || !appId) {
    return false
  }
  const existing = getSessionInstances(sessionId).find((item) => item.appId === appId)
  return existing ? stopMiniAppInstance(existing.instanceId) : false
}

/** 停止指定会话中的全部实例，返回停止数量 */
export const stopAllMiniAppsInSession = (sessionId: string): number => {
  const list = getSessionInstances(sessionId)
  let stopped = 0
  for (const instance of list) {
    if (stopMiniAppInstance(instance.instanceId)) {
      stopped += 1
    }
  }
  return stopped
}

/** 停止所有运行中的某个 app 实例（跨会话），返回停止数量 */
export const stopInstancesByAppId = (appId: string): number => {
  const targets = getRunningInstances().filter((item) => item.appId === appId)
  let stopped = 0
  for (const instance of targets) {
    if (stopMiniAppInstance(instance.instanceId)) {
      stopped += 1
    }
  }
  return stopped
}

/** 停止所有运行中的实例（跨会话），返回停止数量 */
export const stopAllMiniApps = (): number => {
  const targets = getRunningInstances()
  let stopped = 0
  for (const instance of targets) {
    if (stopMiniAppInstance(instance.instanceId)) {
      stopped += 1
    }
  }
  return stopped
}

/** 旧 UI 入口：打开小程序（在当前活跃会话中运行；无活跃会话时自动新建会话承载） */
export const openMiniApp = async (id: string, options?: { keepPanel?: boolean }): Promise<void> => {
  const result = await runMiniAppInSession(id, activeSessionId ?? '')
  if (!result.ok) {
    useMiniApp.setState({ notice: { text: result.message, error: true } })
    debugLog({
      category: 'lifecycle',
      direction: 'info',
      name: 'open',
      ok: false,
      summary: `打开失败：${result.code} ${result.message} (${id})`,
    })
    return
  }
  useMiniApp.setState({ panelOpen: options?.keepPanel ?? true })
}

export const reloadMiniApp = async (): Promise<void> => {
  const current = currentMirrorInstance()
  if (!current) {
    return
  }
  const { appId, sessionId } = current
  debugLog({
    category: 'lifecycle',
    direction: 'info',
    name: 'reload',
    summary: `重新加载小程序 (${appId}) in session ${sessionId}`,
  })
  const panelOpen = useMiniApp.getState().panelOpen
  stopMiniAppInstance(current.instanceId)
  await runMiniAppInSession(appId, sessionId)
  useMiniApp.setState({ panelOpen })
}

/** 旧 UI 入口：关闭当前活跃会话的当前实例（保留 session 其它实例与后台运行状态） */
export const closeMiniApp = (): void => {
  const current = currentMirrorInstance()
  if (current) {
    stopMiniAppInstance(current.instanceId)
  } else {
    syncLegacyFromInstance(null)
  }
}

/** 宿主侧当前（活跃会话最近）小程序的上下文（给 system prompt / 旧工具面用） */
export const getOpenMiniApp = () => {
  const instance = currentMirrorInstance()
  if (!instance) {
    return null
  }
  const internal = instanceInternals.get(instance.instanceId)
  return {
    appId: instance.appId,
    instanceId: instance.instanceId,
    sessionId: instance.sessionId,
    name: internal?.record.name ?? instance.appId,
    title: instance.title || internal?.record?.title || internal?.record?.name || instance.appId,
    actions: instance.actions,
    state: instance.state,
  }
}

// ---------------------------------------------------------------------------
// 桥：iframe ↔ 宿主（按实例路由）
// ---------------------------------------------------------------------------

type PendingTool = {
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  timer: ReturnType<typeof setTimeout>
  instanceId: string
}

const pendingTools = new Map<string, PendingTool>()
let toolSeq = 0
/** 每个实例的 in-flight host-call 数量与 AbortController（stop 实例时中止其 in-flight host-call） */
const hostChatInFlightByInstance = new Map<string, number>()
const hostChatControllers = new Map<string, Set<AbortController>>()
/** 因实例停止而中止的 host-call controller（用于区分 HTML_APP_STALE 与 HOST_TIMEOUT） */
const hostChatStoppedControllers = new WeakSet<AbortController>()

const instanceHostChatCount = (instanceId: string): number =>
  hostChatInFlightByInstance.get(instanceId) ?? 0

const postToInstance = (instanceId: string, message: unknown) => {
  const frame = instanceInternals.get(instanceId)?.frame
  if (!frame) {
    return
  }
  try {
    frame.postMessage(message, '*')
  } catch {
    // frame 已卸载
  }
}

// ---------------------------------------------------------------------------
// 事件投递：someevents → 打开的小程序（按 appId 投递到所有运行实例）
// ---------------------------------------------------------------------------

export type MiniAppEventPayload = {
  /** 订阅来源标识（miniapp:<appId>）；缺省投递到活跃会话的所有实例 */
  from?: string
  topic: string
  data: unknown
  seq: number
}

/** 记录哪些 miniapp:<appId> 来源曾订阅（用于诊断/按 appId 路由） */
const miniappFromTokens = new Set<string>()
export const noteMiniAppFrom = (from: string) => {
  if (typeof from === 'string' && from.startsWith('miniapp:')) {
    miniappFromTokens.add(from.slice('miniapp:'.length))
  }
}
export const getSubscribedMiniAppTokens = (): string[] => [...miniappFromTokens]

/**
 * 向运行中的小程序投递 someevents 事件（fde2e:miniapp:event）。
 * - from=miniapp:<appId>：投递到所有会话中运行该 appId 的实例；
 * - 无 from：投递到活跃会话的所有实例；
 * - 没有匹配实例返回 false（事件丢弃但不报错）。
 */
export const deliverMiniAppEvent = (event: MiniAppEventPayload): boolean => {
  const from = typeof event.from === 'string' ? event.from : ''
  let targets: MiniAppInstance[] = []
  if (from.startsWith('miniapp:')) {
    const appId = from.slice('miniapp:'.length)
    targets = getRunningInstances().filter((item) => item.appId === appId)
  } else if (!from) {
    targets = activeSessionId ? getSessionInstances(activeSessionId) : []
  }
  const message = {
    type: MINIAPP_EVENT_MESSAGE,
    ...(from ? { from } : {}),
    topic: event.topic,
    data: event.data,
    seq: event.seq,
  }
  let delivered = 0
  for (const instance of targets) {
    if (!instanceInternals.get(instance.instanceId)?.frame) {
      continue
    }
    postToInstance(instance.instanceId, message)
    delivered += 1
  }
  if (delivered === 0) {
    debugLog({
      category: 'error',
      direction: 'in',
      name: 'event',
      ok: false,
      summary: `事件未投递（无匹配实例）：${event.topic} #${event.seq}`,
    })
    return false
  }
  debugLog({
    category: 'semantic',
    direction: 'in',
    name: 'event',
    summary: `事件投递 ${event.topic} #${event.seq}（${from || 'active-session'} × ${delivered}）`,
    payload: { topic: event.topic, seq: event.seq, from },
  })
  return true
}

/** 调试日志开关：关闭时不构造摘要/payload，保持零行为变化 */
const debugEnabled = (): boolean => useSettings.getState().miniappDebug

const debugLog = (
  entry: Parameters<typeof pushMiniAppDebugLog>[0],
  build?: () => void
) => {
  if (!debugEnabled()) {return null}
  // 允许调用方在开启时才计算昂贵的 payload/摘要（build 仅用于提前短路，无副作用）
  build?.()
  return pushMiniAppDebugLog(entry)
}

export type RequestMiniAppToolOptions = {
  /** 目标实例 UUID（最高优先级；给出时严格路由，未知 UUID → TARGET_NOT_FOUND） */
  instanceId?: string
  /** 按 appId 解析目标（优先 opts.sessionId / 活跃会话；否则任一运行该 appId 的实例） */
  appId?: string
  /** 限定会话 */
  sessionId?: string
}

/**
 * 解析工具调用应发往的实例（P1-1）：
 * - 显式 instanceId 优先；
 * - opts.appId：在限定会话内优先聚焦实例（lastFocusedInstanceId 属于该会话且 appId 匹配），
 *   否则该会话内最后创建的匹配实例；无会话限定时优先聚焦的匹配实例，否则最后一个；
 * - 缺省（html_* 等）：opts.sessionId 为活跃会话/未指定时走 currentMirrorInstance()（优先属于
 *   活跃会话的 lastFocusedInstanceId，否则会话末尾实例）；显式指定非活跃会话时优先该会话内聚焦实例，
 *   否则该会话末尾实例；无活跃会话返回 null（P2-9）。
 */
const resolveTargetInstanceId = (opts: RequestMiniAppToolOptions): string | null => {
  if (opts.instanceId) {
    return instanceInternals.has(opts.instanceId) ? opts.instanceId : null
  }
  const explicitSession = typeof opts.sessionId === 'string' && opts.sessionId ? opts.sessionId : null
  const sessionId = explicitSession ?? activeSessionId
  if (opts.appId) {
    // suspended 实例无 iframe 不可操作，默认路由只从可操作实例中选
    const pool = getRunningInstances().filter((item) => item.status !== 'suspended')
    const candidates = pool.filter((item) => item.appId === opts.appId)
    if (sessionId) {
      const inSession = candidates.filter((item) => item.sessionId === sessionId)
      const focusedInSession = inSession.find((item) => item.instanceId === lastFocusedInstanceId)
      if (focusedInSession) {return focusedInSession.instanceId}
      if (inSession.length > 0) {return inSession[inSession.length - 1]?.instanceId ?? null}
      // 限定会话内无匹配实例：不回退到其它会话，返回 null（避免跨会话串扰）
      return null
    }
    const focused = candidates.find((item) => item.instanceId === lastFocusedInstanceId)
    if (focused) {return focused.instanceId}
    return candidates[candidates.length - 1]?.instanceId ?? null
  }
  if (!sessionId) {
    return null
  }
  if (sessionId === activeSessionId) {
    const mirror = currentMirrorInstance()
    return mirror?.instanceId ?? null
  }
  // 显式指定了非活跃会话：优先该会话内的聚焦实例，否则该会话末尾非 suspended 实例
  const list = getSessionInstances(sessionId).filter((item) => item.status !== 'suspended')
  if (list.length === 0) {
    return null
  }
  const focusedInSession = list.find((item) => item.instanceId === lastFocusedInstanceId)
  if (focusedInSession) {return focusedInSession.instanceId}
  return list[list.length - 1]?.instanceId ?? null
}

/** 宿主调用 iframe 内工具（html_* 或 app:<action>），按实例路由 */
export const requestMiniAppTool = (
  name: string,
  args: Record<string, unknown>,
  opts: RequestMiniAppToolOptions = {}
): Promise<unknown> => {
  const startedAt = Date.now()
  const logging = debugEnabled()
  const logFailure = (error: unknown, durationMs: number) => {
    if (!logging) {return}
    const code = error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code)
      : error instanceof Error ? error.message : String(error)
    pushMiniAppDebugLog({
      category: 'tool',
      direction: 'in',
      name,
      ok: false,
      summary: `${code}${error instanceof Error && error.message ? `: ${error.message}` : ''}`,
      durationMs,
      payload: logging ? { args, error: code } : undefined,
    })
  }
  const logRequest = () => {
    if (!logging) {return}
    pushMiniAppDebugLog({
      category: 'tool',
      direction: 'out',
      name,
      summary: summarizeValue(args),
      payload: { name, args },
    })
  }
  const instanceId = resolveTargetInstanceId(opts)
  if (opts.instanceId && !instanceInternals.has(opts.instanceId)) {
    const error = new BridgeError('TARGET_NOT_FOUND', '没有找到该运行实例（instanceId 不存在）')
    logFailure(error, 0)
    return Promise.reject(error)
  }
  const frame = instanceId ? instanceInternals.get(instanceId)?.frame : null
  if (!instanceId || !frame) {
    const error = new BridgeError('HTML_APP_UNAVAILABLE', '小程序未打开')
    logFailure(error, 0)
    return Promise.reject(error)
  }
  let argsText = ''
  try {
    argsText = JSON.stringify(args)
  } catch {
    argsText = ''
  }
  if (utf8ByteLength(argsText) > 32 * 1024) {
    const error = new BridgeError('HTML_APP_TOO_LARGE', '工具参数超过 32KB')
    logFailure(error, 0)
    return Promise.reject(error)
  }
  logRequest()
  const timeout = name === 'html_wait' ? WAIT_TIMEOUT_MS : TOOL_TIMEOUT_MS
  // reload 窗口（源码编辑后 srcdoc 重载）先等新文档就绪再 postMessage；超时/停止 → HTML_APP_STALE。
  // 工具响应超时从真正 post 之后开始计时（等待就绪的时间不扣减响应预算）。
  // 已就绪 / 无 frameHost 记录（Node 探针）时走同步路径：立刻 postMessage（保持既有同步行为与最低延迟）。
  const send = (): Promise<unknown> => {
    const requestId = `t${++toolSeq}-${Date.now().toString(36)}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingTools.delete(requestId)
        const error = new BridgeError('HTML_APP_TIMEOUT', `页面在 ${timeout / 1000}s 内没有响应`)
        logFailure(error, Date.now() - startedAt)
        reject(error)
      }, timeout)
      pendingTools.set(requestId, { resolve, reject: (error: unknown) => {
        logFailure(error, Date.now() - startedAt)
        reject(error)
      }, timer, instanceId })
      postToInstance(instanceId, { type: MINIAPP_TOOL_MESSAGE, requestId, name, args })
    })
  }
  const pending = isInstanceFrameReady(instanceId)
    ? send()
    : waitForInstanceReady(instanceId, timeout + EDIT_READY_WAIT_MS).then(send)
  return pending.catch((error) => {
    logFailure(error, Date.now() - startedAt)
    throw error
  }).then((result) => {
    if (logging) {
      pushMiniAppDebugLog({
        category: 'tool',
        direction: 'in',
        name,
        ok: true,
        summary: summarizeValue(result),
        durationMs: Date.now() - startedAt,
        payload: result,
      })
    }
    return result
  })
}

/**
 * iframe 挂载后登记 contentWindow；卸载时调用 attachMiniAppFrame(instanceId, null)。
 * 兼容旧 UI 的单参数调用：attachMiniAppFrame(iframe) 会绑定到当前镜像实例。
 */
export function attachMiniAppFrame(instanceId: string, iframe: HTMLIFrameElement | null): void
export function attachMiniAppFrame(iframe: HTMLIFrameElement | null): void
export function attachMiniAppFrame(
  instanceIdOrIframe: string | HTMLIFrameElement | null,
  iframe?: HTMLIFrameElement | null
): void {
  let instanceId: string | null
  let targetFrame: HTMLIFrameElement | null
  if (typeof instanceIdOrIframe === 'string') {
    instanceId = instanceIdOrIframe
    targetFrame = iframe ?? null
  } else {
    instanceId = currentMirrorInstance()?.instanceId ?? null
    targetFrame = instanceIdOrIframe
  }
  if (!instanceId) {
    return
  }
  const internal = instanceInternals.get(instanceId)
  if (!internal) {
    return
  }
  if (internal.frame) {
    frameOwners.delete(internal.frame)
    staleFrames.delete(internal.frame)
  }
  internal.frame = targetFrame ? targetFrame.contentWindow : null
  if (internal.frame) {
    frameOwners.set(internal.frame, instanceId)
    staleFrames.delete(internal.frame)
    // 身份消息：运行实例 UUID（页面 FDE2E_HOST.instanceId 可读，用于 command 拼接 instanceId）
    postIdentityToInstance(instanceId, internal.frame)
  }
}

/** iframe onLoad 兜底：把 loading 实例标记 ready */
export const markMiniAppLoaded = (instanceId?: string): void => {
  const targetId = instanceId ?? currentMirrorInstance()?.instanceId
  if (!targetId) {
    return
  }
  const instance = getInstance(targetId)
  if (instance?.status === 'loading') {
    patchInstanceState(targetId, { status: 'ready' })
  }
}

/** 源码编辑触发 reload 后，host 侧等待新文档就绪的默认上限（编辑工具返回前最多等这么久） */
export const EDIT_READY_WAIT_MS = 6000

/** 实例当前文档是否可交互（无 frameHost 记录 / Node 探针视为可用） */
export const isInstanceReady = (instanceId: string): boolean => {
  if (!getInstance(instanceId)) {
    return false
  }
  return isInstanceFrameReady(instanceId)
}

/**
 * 等待实例新文档就绪（srcdoc reload 期间等待新文档 fde2e:miniapp:ready / load 后 settle 兜底）。
 * - 实例不存在/已停止/等待期间被停 → reject HTML_APP_UNAVAILABLE / HTML_APP_STALE；
 * - 超过 timeoutMs 仍未就绪 → reject HTML_APP_STALE（小程序仍在重新加载）；
 * - 已就绪或 Node 探针无 DOM（无 frameHost 记录）→ 立即 resolve，不阻塞。
 * 调用方应在 await 之后再启动「工具响应超时」计时并从真正 postMessage 开始计时。
 */
export const waitForInstanceReady = (
  instanceId: string,
  timeoutMs: number = EDIT_READY_WAIT_MS
): Promise<void> => {
  if (!instanceId) {
    return Promise.reject(new BridgeError('HTML_APP_UNAVAILABLE', '小程序未打开'))
  }
  const internal = instanceInternals.get(instanceId)
  if (!internal || !internal.frame) {
    return Promise.reject(new BridgeError('HTML_APP_UNAVAILABLE', '小程序未打开'))
  }
  return waitForFrameReady(instanceId, Math.max(1, timeoutMs)).then((ok) => {
    // 等待期间实例被停止（frameHost 会移除并 resolve(false)）：优先报 STALE
    if (!instanceInternals.has(instanceId)) {
      throw new BridgeError('HTML_APP_STALE', '小程序已关闭或切换')
    }
    if (!ok) {
      // 区分：graceful=false（stop/remove）已在上面处理；这里为等待超时
      throw new BridgeError('HTML_APP_STALE', '小程序正在重新加载，请稍后重试')
    }
  })
}

/** 等待某 appId 的所有运行实例（跨会话）新文档就绪；超时/失败不抛出（写入已成功，后续工具调用会各自等待） */
export const waitForAppInstancesReady = async (
  appId: string,
  timeoutMs: number = EDIT_READY_WAIT_MS
): Promise<number> => {
  const targets = getRunningInstances().filter((item) => item.appId === appId)
  if (targets.length === 0) {
    return 0
  }
  let readyCount = 0
  await Promise.all(
    targets.map(async (instance) => {
      try {
        await waitForInstanceReady(instance.instanceId, timeoutMs)
        readyCount += 1
      } catch {
        // 写入已成功；就绪等待失败不阻断编辑工具（后续工具调用会再次等待就绪）
      }
    })
  )
  return readyCount
}

// ---------------------------------------------------------------------------
// screenshot: 宿主 → iframe（内嵌 SnapDOM）→ PNG dataURL
// ---------------------------------------------------------------------------

export type MiniAppScreenshotRequestOptions = RequestMiniAppToolOptions & {
  selector?: string
}

export type MiniAppScreenshotResult = {
  instanceId: string
  dataUrl: string
  width: number
  height: number
  bytes: number
}

type PendingScreenshot = {
  resolve: (value: MiniAppScreenshotResult) => void
  reject: (error: unknown) => void
  timer: ReturnType<typeof setTimeout>
  instanceId: string
}

const pendingScreenshots = new Map<string, PendingScreenshot>()
let screenshotSeq = 0

/**
 * 请求目标实例截图：postMessage `fde2e:miniapp:screenshot` 到 iframe，runtime 用内嵌 SnapDOM
 * 把 documentElement（或 selector）渲染成 PNG dataURL 回传（单独 6MB 上限，不占用 64KB 常规桥消息）。
 * 失败返回稳定错误码：HTML_APP_UNAVAILABLE / HTML_APP_TIMEOUT / INVALID_SELECTOR / TARGET_NOT_FOUND /
 * SNAPDOM_UNAVAILABLE / SCREENSHOT_FAILED / SCREENSHOT_TOO_LARGE / HTML_APP_STALE。
 */
export const requestMiniAppScreenshot = (
  opts: MiniAppScreenshotRequestOptions = {}
): Promise<MiniAppScreenshotResult> => {
  const instanceId = resolveTargetInstanceId(opts)
  if (opts.instanceId && !instanceInternals.has(opts.instanceId)) {
    return Promise.reject(new BridgeError('TARGET_NOT_FOUND', '没有找到该运行实例（instanceId 不存在）'))
  }
  const internal = instanceId ? instanceInternals.get(instanceId) : null
  if (!instanceId || !internal || !internal.frame) {
    return Promise.reject(new BridgeError('HTML_APP_UNAVAILABLE', '小程序未打开'))
  }
  const selector = typeof opts.selector === 'string' ? opts.selector.trim() : ''
  if (selector.length > 200) {
    return Promise.reject(new BridgeError('HTML_APP_ERROR', 'INVALID_SELECTOR'))
  }
  // reload 窗口先等新文档就绪再发截图请求；截图超时从 post 之后开始计时。
  // 已就绪 / 无 frameHost 记录（Node 探针）时同步发请求。
  const send = (): Promise<MiniAppScreenshotResult> => {
    const requestId = `s${++screenshotSeq}-${Date.now().toString(36)}`
    return new Promise<MiniAppScreenshotResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingScreenshots.delete(requestId)
        reject(new BridgeError('HTML_APP_TIMEOUT', `截图在 ${SCREENSHOT_TIMEOUT_MS / 1000}s 内没有完成`))
      }, SCREENSHOT_TIMEOUT_MS)
      pendingScreenshots.set(requestId, { resolve, reject, timer, instanceId })
      postToInstance(instanceId, {
        type: MINIAPP_SCREENSHOT_MESSAGE,
        requestId,
        ...(selector ? { selector } : {}),
        source: SNAPDOM_SOURCE,
      })
    })
  }
  // 被隐藏（display:none / 面板收起 / 切会话 / 槽位不在 DOM）时 iframe 布局尺寸为 0，
  // SnapDOM 会截出空白/0×0：截图前临时把 holder 挂到视口内按原槽位尺寸渲染，截完（成功/失败/超时）
  // 一律 finally 恢复原隐藏状态；本来可见的实例不动可见状态。
  const withTempVisible = async (): Promise<MiniAppScreenshotResult> => {
    const temp = beginInstanceTempShow(instanceId)
    try {
      if (temp.active) {
        await waitForTempShowPaint()
      }
      return await send()
    } finally {
      temp.restore()
    }
  }
  const readyPromise = isInstanceFrameReady(instanceId)
    ? Promise.resolve()
    : waitForInstanceReady(instanceId, SCREENSHOT_TIMEOUT_MS)
  return readyPromise.then(withTempVisible)
}

/** 停止实例时拒绝其 pending 截图（HTML_APP_STALE） */
const abortInstanceScreenshots = (instanceId: string): void => {
  for (const [requestId, pending] of [...pendingScreenshots]) {
    if (pending.instanceId !== instanceId) {
      continue
    }
    pendingScreenshots.delete(requestId)
    clearTimeout(pending.timer)
    pending.reject(new BridgeError('HTML_APP_STALE', '小程序已关闭或切换'))
  }
}

/** 解析 iframe 的 screenshot-result 消息（严格校验形状、dataURL 前缀与上限）；不合法返回 null */
const parseScreenshotResultMessage = (
  value: unknown
): {
  requestId: string
  ok: boolean
  dataUrl?: string
  width?: number
  height?: number
  bytes?: number
  error?: string
} | null => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null
  }
  const record = value as Record<string, unknown>
  if (record.type !== MINIAPP_SCREENSHOT_RESULT_MESSAGE) {
    return null
  }
  const requestId = typeof record.requestId === 'string' ? record.requestId : ''
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(requestId)) {
    return null
  }
  if (typeof record.ok !== 'boolean') {
    return null
  }
  if (!record.ok) {
    const error = typeof record.error === 'string' && record.error ? record.error.slice(0, 80) : 'SCREENSHOT_FAILED'
    return { requestId, ok: false, error }
  }
  const dataUrl = typeof record.dataUrl === 'string' ? record.dataUrl : ''
  if (!dataUrl.startsWith('data:image/png;base64,') || !dataUrl.includes(',')) {
    return null
  }
  if (utf8ByteLength(dataUrl) > MAX_SCREENSHOT_MESSAGE_BYTES) {
    return { requestId, ok: false, error: 'SCREENSHOT_TOO_LARGE' }
  }
  const width = typeof record.width === 'number' && Number.isFinite(record.width) && record.width > 0
    ? Math.round(record.width)
    : 0
  const height = typeof record.height === 'number' && Number.isFinite(record.height) && record.height > 0
    ? Math.round(record.height)
    : 0
  const bytes = typeof record.bytes === 'number' && Number.isFinite(record.bytes) && record.bytes > 0
    ? Math.round(record.bytes)
    : Math.round(((dataUrl.length - dataUrl.indexOf(',') - 1) * 3) / 4)
  return { requestId, ok: true, dataUrl, width, height, bytes }
}

/** 处理 iframe 上报的环境（DPR 自适配补偿；env 事件已由 runtime 自身驱动页面） */
const handleEnvMessage = (instanceId: string, value: unknown): void => {
  if (typeof value !== 'object' || value === null) {
    return
  }
  const record = value as Record<string, unknown>
  const raw = record.env
  if (typeof raw !== 'object' || raw === null) {
    return
  }
  const envRecord = raw as Record<string, unknown>
  const width = Number(envRecord.width)
  const height = Number(envRecord.height)
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return
  }
  const env: MiniAppFrameEnv = {
    width: Math.round(width),
    height: Math.round(height),
    orientation: width > height ? 'landscape' : 'portrait',
    device: envRecord.device === 'mobile' || envRecord.device === 'desktop'
      ? envRecord.device
      : width < 768
        ? 'mobile'
        : 'desktop',
  }
  try {
    const iframe = getInstanceFrame(instanceId)
    if (iframe && iframe.ownerDocument === (typeof document !== 'undefined' ? document : null)) {
      applyInstanceEnv(instanceId, env)
    }
  } catch {
    // 非 DOM 环境（Node 探针）忽略
  }
}

export {
  attachMiniAppSlot,
  beginInstanceTempShow,
  getFrameHostSnapshot,
  getInstanceOverlayContainer,
  disposeAllInstanceFrames,
  resolveScreenshotTempRect,
  SCREENSHOT_DEFAULT_VIEWPORT,
} from './frameHost.js'

// ---------------------------------------------------------------------------
// host-call: FDE2E_HOST.call("chat", …)
// ---------------------------------------------------------------------------

const hostChatError = (code: string, detail?: string) =>
  detail ? `${code}: ${detail}` : code

const handleHostCall = async (instanceId: string, requestId: string, args: Record<string, unknown>) => {
  const startedAt = Date.now()
  // 捕获实例 iframe：实例被 stop 后 internal 被移除，仍需把中止结果（HTML_APP_STALE）发回页面
  const frameAtStart = instanceInternals.get(instanceId)?.frame ?? null
  const postHostResult = (message: unknown) => {
    if (frameAtStart) {
      try {
        frameAtStart.postMessage(message, '*')
        return
      } catch {
        // frame 已卸载，退回当前实例 frame
      }
    }
    postToInstance(instanceId, message)
  }
  const respond = (ok: boolean, payload: { text?: string; error?: string }) => {
    postHostResult(
      ok
        ? { type: MINIAPP_HOST_RESULT_MESSAGE, requestId, ok: true, result: { text: payload.text ?? '' } }
        : { type: MINIAPP_HOST_RESULT_MESSAGE, requestId, ok: false, error: payload.error ?? 'CHAT_FAILED' }
    )
    if (debugEnabled()) {
      // 不记录 chat 结果全文，只记录长度/错误码
      pushMiniAppDebugLog({
        category: 'host-call',
        direction: 'out',
        name: 'chat',
        ok,
        summary: ok
          ? `返回文本 ${(payload.text ?? '').length} 字符`
          : payload.error ?? 'CHAT_FAILED',
        durationMs: Date.now() - startedAt,
        payload: ok
          ? { requestId, textLength: (payload.text ?? '').length }
          : { requestId, error: payload.error ?? 'CHAT_FAILED' },
      })
    }
  }
  const prompt = typeof args.prompt === 'string' ? args.prompt : ''
  if (debugEnabled()) {
    pushMiniAppDebugLog({
      category: 'host-call',
      direction: 'in',
      name: 'chat',
      summary: `prompt ${prompt.length} 字符${args.system ? ` · system ${typeof args.system === 'string' ? args.system.length : 0} 字符` : ''} · maxTokens ${args.maxTokens ?? '默认'}`,
      payload: { requestId, args },
    })
  }
  if (prompt.trim() === '') {
    respond(false, { error: hostChatError('CHAT_FAILED', '缺少 prompt') })
    return
  }
  if (utf8ByteLength(prompt) > HOST_CHAT_PROMPT_MAX_BYTES) {
    respond(false, { error: hostChatError('CHAT_FAILED', 'prompt 超过 16KB') })
    return
  }
  let system: string | undefined
  if (args.system !== undefined) {
    if (typeof args.system !== 'string') {
      respond(false, { error: hostChatError('CHAT_FAILED', 'system 必须是字符串') })
      return
    }
    if (utf8ByteLength(args.system) > HOST_CHAT_SYSTEM_MAX_BYTES) {
      respond(false, { error: hostChatError('CHAT_FAILED', 'system 超过 4KB') })
      return
    }
    if (args.system.trim()) {system = args.system}
  }
  let maxTokens = 256
  if (args.maxTokens !== undefined) {
    const raw = args.maxTokens
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < HOST_CHAT_MAX_TOKENS_MIN || raw > HOST_CHAT_MAX_TOKENS_MAX) {
      respond(false, { error: hostChatError('CHAT_FAILED', 'maxTokens 超出 1..1024') })
      return
    }
    maxTokens = raw
  }
  if (instanceHostChatCount(instanceId) >= HOST_CHAT_MAX_CONCURRENCY) {
    respond(false, { error: hostChatError('RATE_LIMITED', '同一小程序最多 2 个在途请求') })
    return
  }
  const config = getGatewayConfig()
  if (!config) {
    respond(false, { error: hostChatError('HOST_UNAVAILABLE', '网关尚未配置') })
    return
  }
  // P1-6：host-call 归属调用实例所属会话（不写到全局活跃会话）
  const ownerSessionId = getInstance(instanceId)?.sessionId ?? null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), HOST_CHAT_TIMEOUT_MS)
  hostChatInFlightByInstance.set(instanceId, instanceHostChatCount(instanceId) + 1)
  const controllers = hostChatControllers.get(instanceId) ?? new Set<AbortController>()
  controllers.add(controller)
  hostChatControllers.set(instanceId, controllers)
  try {
    // 统一走正常会话/流式回复管线：在该实例所属会话中承载本次调用（无活跃会话时才新建会话）。
    const chatStore = await import('../chat/store.js')
    const result = await chatStore.runHostChat(prompt, {
      ...(system ? { system } : {}),
      maxTokens,
      signal: controller.signal,
      ...(ownerSessionId ? { sessionId: ownerSessionId } : {}),
    })
    if (result.ok) {
      respond(true, { text: truncateUtf8(result.text, HOST_CHAT_RESULT_MAX_BYTES) })
    } else if (hostChatStoppedControllers.has(controller)) {
      // 实例被 stop 中止了 in-flight host-call
      respond(false, { error: hostChatError('HTML_APP_STALE', '小程序已关闭或切换') })
    } else {
      respond(false, { error: hostChatError(result.error, result.message) })
    }
  } catch {
    if (hostChatStoppedControllers.has(controller)) {
      respond(false, { error: hostChatError('HTML_APP_STALE', '小程序已关闭或切换') })
    } else if (controller.signal.aborted) {
      respond(false, { error: hostChatError('HOST_TIMEOUT', '宿主请求超时') })
    } else {
      respond(false, { error: hostChatError('CHAT_FAILED', '对话网关暂时不可用') })
    }
  } finally {
    clearTimeout(timer)
    controllers.delete(controller)
    if (controllers.size === 0) {
      hostChatControllers.delete(instanceId)
    }
    const remaining = Math.max(0, instanceHostChatCount(instanceId) - 1)
    if (remaining === 0) {
      hostChatInFlightByInstance.delete(instanceId)
    } else {
      hostChatInFlightByInstance.set(instanceId, remaining)
    }
  }
}

// ---------------------------------------------------------------------------
// notice: FDE2E_HOST.notify(notice, options?) → 结构化通知卡片 + 可选模型回合
// ---------------------------------------------------------------------------

type PendingNotice = {
  instanceId: string
  requestId: string
  frame: Window | null
  controller: AbortController
  timer: ReturnType<typeof setTimeout>
  /** 原始结果回发（不受 stopped 影响；abort 时用它回 HTML_APP_STALE） */
  post: (ok: boolean, payload?: { sessionId?: string; toolsCalled?: number; error?: string }) => void
  /** 当前回合的响应函数（带调试日志与 stopped 保护），运行开始后由 runNoticeTurn 设置 */
  respond: (ok: boolean, payload?: { sessionId?: string; toolsCalled?: number; error?: string }) => void
  stopped: boolean
}

/** 在途通知（requestId → pending）；实例 stop 时中止并回 HTML_APP_STALE */
const pendingNotices = new Map<string, PendingNotice>()
/** 每个实例的通知串行队列（同一实例多个 notify 排队执行，不并发抢会话） */
const noticeQueueByInstance = new Map<string, Promise<void>>()

const postNoticeResultToFrame = (
  frame: Window | null,
  instanceId: string,
  requestId: string,
  ok: boolean,
  payload: { sessionId?: string; toolsCalled?: number; error?: string } = {}
) => {
  const built = buildNoticeResultMessage({
    requestId,
    ok,
    ...(ok ? { result: { sessionId: payload.sessionId ?? '', toolsCalled: payload.toolsCalled ?? 0 } } : { error: payload.error ?? 'CHAT_FAILED' }),
  })
  if (!built) {
    return
  }
  const message = { type: MINIAPP_NOTICE_RESULT_MESSAGE, ...built }
  if (frame) {
    try {
      frame.postMessage(message, '*')
      return
    } catch {
      // frame 已卸载，退回当前实例 frame
    }
  }
  postToInstance(instanceId, message)
}

/** 中止某实例的所有在途通知（stop 实例 / 删除会话时调用）：回 HTML_APP_STALE 并 abort 控制器 */
function abortInstanceNotices(instanceId: string): void {
  for (const [requestId, pending] of [...pendingNotices]) {
    if (pending.instanceId !== instanceId) {
      continue
    }
    pending.stopped = true
    pendingNotices.delete(requestId)
    clearTimeout(pending.timer)
    try {
      pending.controller.abort()
    } catch {
      // ignore
    }
    pending.post(false, { error: 'HTML_APP_STALE' })
  }
  noticeQueueByInstance.delete(instanceId)
}

const runNoticeTurn = async (
  instanceId: string,
  message: NoticeMessage,
  pending: PendingNotice
): Promise<void> => {
  if (pending.stopped) {
    return
  }
  const instance = getInstance(instanceId)
  if (!instance) {
    pending.respond(false, { error: 'HTML_APP_STALE' })
    return
  }
  const internal = instanceInternals.get(instanceId)
  const appName = internal?.record.name ?? instance.appId
  const startedAt = Date.now()
  // 实例绑定：notice 的 instanceId 一律以调用方 iframe 实例为准（不信任页面传的其它实例 UUID）；
  // 外部 AI/工具通知（如 runMiniAppNotice 直接调用）可显式传 instanceId。
  const boundInstanceId = instance.instanceId
  if (message.notice.instanceId && message.notice.instanceId !== boundInstanceId) {
    debugLog({
      category: 'error',
      direction: 'in',
      name: 'notice',
      ok: false,
      summary: `notice.instanceId(${message.notice.instanceId}) 与调用实例(${boundInstanceId}) 不符，已忽略页面值`,
    })
  }
  if (debugEnabled()) {
    pushMiniAppDebugLog({
      category: 'notice',
      direction: 'in',
      name: 'notice',
      summary: `${message.notice.kind}${message.notice.name ? ` · ${message.notice.name}` : ''} · ${summarizeValue(message.notice.text, 80)}${message.notice.command ? ' · command' : ''}${message.hidden ? ' · hidden' : ''}`,
      payload: { requestId: message.requestId, notice: message.notice, run: message.run, hidden: message.hidden },
    })
  }
  const respond = (ok: boolean, payload: { sessionId?: string; toolsCalled?: number; error?: string } = {}) => {
    if (pending.stopped) {
      return
    }
    pending.post(ok, payload)
    if (debugEnabled()) {
      pushMiniAppDebugLog({
        category: 'notice',
        direction: 'out',
        name: 'notice',
        ok,
        summary: ok
          ? `session ${payload.sessionId ?? ''} · toolsCalled ${payload.toolsCalled ?? 0} · ${Date.now() - startedAt}ms`
          : payload.error ?? 'CHAT_FAILED',
        durationMs: Date.now() - startedAt,
        payload: ok ? { requestId: message.requestId, sessionId: payload.sessionId, toolsCalled: payload.toolsCalled } : { requestId: message.requestId, error: payload.error },
      })
    }
  }
  pending.respond = respond
  const notice = {
    app: instance.appId,
    appName,
    instanceId: boundInstanceId,
    name: message.notice.name,
    description: message.notice.description,
    ...(message.notice.shortDescription ? { shortDescription: message.notice.shortDescription } : {}),
    text: message.notice.text,
    ...(message.notice.command ? { command: message.notice.command } : {}),
    kind: message.notice.kind,
  } as const
  // 网关未配置：仍写卡片（run=false），再回 HOST_UNAVAILABLE（不丢通知、不 hang）
  const gatewayMissing = message.run && !getGatewayConfig()
  try {
    const chatStore = await import('../chat/store.js')
    const result = await chatStore.runMiniAppNotice(notice, {
      sessionId: instance.sessionId,
      run: gatewayMissing ? false : message.run,
      signal: pending.controller.signal,
      hidden: message.hidden,
    })
    if (gatewayMissing) {
      if (result.ok) {
        respond(false, { error: 'HOST_UNAVAILABLE' })
      } else {
        respond(false, { error: result.error })
      }
      return
    }
    if (pending.stopped) {
      // stop 已回 HTML_APP_STALE（respond 幂等，不再重复 post）
      return
    }
    if (result.ok) {
      respond(true, { sessionId: result.sessionId, toolsCalled: result.toolsCalled })
    } else {
      respond(false, { error: result.error })
    }
  } catch {
    if (pending.stopped) {
      return
    }
    if (pending.controller.signal.aborted) {
      respond(false, { error: 'HOST_TIMEOUT' })
    } else {
      respond(false, { error: 'CHAT_FAILED' })
    }
  }
}

const handleNotice = (instanceId: string, value: unknown, frameAtStart: Window | null) => {
  const message = parseNoticeMessage(value)
  if (!message) {
    debugLog({
      category: 'error',
      direction: 'in',
      name: 'notice',
      ok: false,
      summary: 'notice 消息格式不合法，已丢弃',
      payload: value,
    })
    // 若 requestId 合法，回失败结果避免页面一直等超时
    const rawRequestId = (value as { requestId?: unknown })?.requestId
    if (typeof rawRequestId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(rawRequestId)) {
      postNoticeResultToFrame(frameAtStart, instanceId, rawRequestId, false, { error: 'CHAT_FAILED' })
    }
    return
  }
  if (!getInstance(instanceId)) {
    postNoticeResultToFrame(frameAtStart, instanceId, message.requestId, false, { error: 'HTML_APP_STALE' })
    return
  }
  if (pendingNotices.has(message.requestId)) {
    // P2-4：重复 requestId 不再静默忽略（调用方会等 60s 超时）→ 回 CHAT_FAILED 结果
    debugLog({
      category: 'error',
      direction: 'in',
      name: 'notice',
      ok: false,
      summary: `重复的 notice requestId (${message.requestId})，已回 CHAT_FAILED`,
    })
    postNoticeResultToFrame(frameAtStart, instanceId, message.requestId, false, { error: 'CHAT_FAILED' })
    return
  }
  const controller = new AbortController()
  const timer = setTimeout(() => {
    if (!pendingNotices.has(message.requestId)) {
      return
    }
    controller.abort()
  }, MINIAPP_NOTICE_TIMEOUT_MS)
  const post = (ok: boolean, payload?: { sessionId?: string; toolsCalled?: number; error?: string }) => {
    postNoticeResultToFrame(frameAtStart, instanceId, message.requestId, ok, payload)
  }
  const pending: PendingNotice = {
    instanceId,
    requestId: message.requestId,
    frame: frameAtStart,
    controller,
    timer,
    stopped: false,
    post,
    respond: post,
  }
  pendingNotices.set(message.requestId, pending)
  const cleanupPending = () => {
    clearTimeout(timer)
    pendingNotices.delete(message.requestId)
  }
  const run = async () => {
    try {
      await runNoticeTurn(instanceId, message, pending)
    } finally {
      cleanupPending()
    }
  }
  const previous = noticeQueueByInstance.get(instanceId) ?? Promise.resolve()
  const tail = previous.then(run, run).catch(() => {})
  noticeQueueByInstance.set(instanceId, tail)
  void tail.then(() => {
    if (noticeQueueByInstance.get(instanceId) === tail) {
      noticeQueueByInstance.delete(instanceId)
    }
  })
}

// ---------------------------------------------------------------------------
// WebMCP：iframe FDE2E_WEBMCP.listTools()/call(name,args) → 统一注册表
// ---------------------------------------------------------------------------

const sendWebMcpResult = (
  instanceId: string,
  payload: {
    requestId: string
    ok: boolean
    result?: unknown
    error?: string
    message?: string
  }
) => {
  const built = buildWebMcpResultMessage(payload)
  if (!built) {
    postToInstance(instanceId, {
      type: MINIAPP_WEBMCP_RESULT_MESSAGE,
      requestId: payload.requestId,
      ok: false,
      error: payload.ok ? 'HTML_APP_TOO_LARGE' : (payload.error ?? 'TOOL_ERROR'),
      message: payload.ok ? '工具结果超过 64KB 上限' : (payload.message ?? ''),
    })
    return false
  }
  const serialized = JSON.stringify(built)
  if (utf8ByteLength(serialized) > MINIAPP_WEBMCP_RESULT_MAX_BYTES) {
    postToInstance(instanceId, {
      type: MINIAPP_WEBMCP_RESULT_MESSAGE,
      requestId: payload.requestId,
      ok: false,
      error: 'HTML_APP_TOO_LARGE',
      message: '工具结果超过 64KB 上限',
    })
    return false
  }
  postToInstance(instanceId, { type: MINIAPP_WEBMCP_RESULT_MESSAGE, ...built })
  return true
}

const handleWebMcpMessage = async (
  instanceId: string,
  message: ReturnType<typeof parseWebMcpMessage>
) => {
  if (!message) {
    return
  }
  const internal = instanceInternals.get(instanceId)
  if (!internal || !internal.frame) {
    sendWebMcpResult(instanceId, {
      requestId: message.requestId,
      ok: false,
      error: 'HTML_APP_UNAVAILABLE',
      message: '小程序未打开',
    })
    return
  }
  // 未知/不存在的工具统一稳定错误码（不依赖 registry 是否加载成功）
  if (message.op === 'call') {
    const name = message.name ?? ''
    const args = message.args ?? {}
    if (utf8ByteLength(JSON.stringify(args)) > MINIAPP_WEBMCP_ARGS_MAX_BYTES) {
      sendWebMcpResult(instanceId, {
        requestId: message.requestId,
        ok: false,
        error: 'HTML_APP_TOO_LARGE',
        message: '工具参数超过 32KB',
      })
      return
    }
    let registry: typeof import('../webmcp/registry.js') | null = null
    try {
      registry = await import('../webmcp/registry.js')
    } catch {
      sendWebMcpResult(instanceId, {
        requestId: message.requestId,
        ok: false,
        error: 'WEBMCP_UNAVAILABLE',
        message: '工具注册表暂不可用',
      })
      return
    }
    const tool = registry.getTool(name)
    if (!tool) {
      sendWebMcpResult(instanceId, {
        requestId: message.requestId,
        ok: false,
        error: 'UNKNOWN_TOOL',
        message: '未知工具或页面不支持这个操作',
      })
      return
    }
    if (!registry.isIframeCallable(tool)) {
      // P0-1：小程序是不可信页面，拒绝管理/会话/发布类工具（AI 工具循环不受限）
      sendWebMcpResult(instanceId, {
        requestId: message.requestId,
        ok: false,
        error: 'FORBIDDEN',
        message: '小程序无权调用这个工具',
      })
      debugLog({
        category: 'error',
        direction: 'in',
        name,
        ok: false,
        summary: `拒绝 iframe 调用不可用工具 ${name} (FORBIDDEN)`,
      })
      return
    }
    const startedAt = Date.now()
    debugLog({
      category: 'tool',
      direction: 'in',
      name,
      summary: `webmcp call ${name}(${summarizeValue(args, 120)})`,
      payload: { name, args },
    })
    try {
      const outcome = await registry.executeTool(name, args, {
        iframe: true,
        instanceId,
        origin: 'miniapp',
      })
      if (outcome.ok) {
        let result: unknown = outcome.value
        if (result === undefined) {
          try {
            result = JSON.parse(outcome.text) as unknown
          } catch {
            result = outcome.text
          }
        }
        const ok = sendWebMcpResult(instanceId, { requestId: message.requestId, ok: true, result })
        if (debugEnabled()) {
          pushMiniAppDebugLog({
            category: 'tool',
            direction: 'out',
            name,
            ok,
            summary: summarizeValue(result),
            durationMs: Date.now() - startedAt,
            payload: result,
          })
        }
      } else {
        sendWebMcpResult(instanceId, {
          requestId: message.requestId,
          ok: false,
          error: outcome.error ?? 'TOOL_ERROR',
          ...(outcome.message ? { message: outcome.message } : {}),
        })
        if (debugEnabled()) {
          pushMiniAppDebugLog({
            category: 'tool',
            direction: 'out',
            name,
            ok: false,
            summary: outcome.error ?? 'TOOL_ERROR',
            durationMs: Date.now() - startedAt,
          })
        }
      }
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code)
        : 'TOOL_ERROR'
      sendWebMcpResult(instanceId, {
        requestId: message.requestId,
        ok: false,
        error: code,
        message: error instanceof Error ? error.message : '工具执行失败',
      })
    }
    return
  }
  if (message.op === 'listTools') {
    try {
      const registry = await import('../webmcp/registry.js')
      // P0-1：iframe 只看到可调用工具（不暴露 miniapp_* / session_* / someevents_publish）
      // 仅暴露 html_* 与调用方自身 appId 的 app_*
      const callerAppId = getInstance(instanceId)?.appId ?? null
      const tools = registry.getToolSummaries({ forIframe: true, appId: callerAppId })
      sendWebMcpResult(instanceId, { requestId: message.requestId, ok: true, result: tools })
    } catch (error) {
      sendWebMcpResult(instanceId, {
        requestId: message.requestId,
        ok: false,
        error: 'WEBMCP_UNAVAILABLE',
        message: error instanceof Error ? error.message : '注册表暂不可用',
      })
    }
    return
  }
}

// ---------------------------------------------------------------------------
// push-chat：小程序主动发消息触发 AI 对话
// ---------------------------------------------------------------------------

/** push-chat listener：text/system，可选第三个参数为实例所属会话 id（P1-6 归属实例会话） */
export type PushChatListener = (
  text: string,
  system?: string,
  sessionId?: string
) => boolean | Promise<boolean>
let pushChatListener: PushChatListener | null = null
export const setPushChatListener = (listener: PushChatListener | null) => {
  pushChatListener = listener
}

const handlePushChat = async (instanceId: string, value: unknown) => {
  const message = parsePushChat(value)
  if (!message) {
    debugLog({
      category: 'error',
      direction: 'in',
      name: 'push-chat',
      ok: false,
      summary: 'push-chat 消息格式不合法，已忽略',
      payload: value,
    })
    return
  }
  if (!pushChatListener) {
    debugLog({
      category: 'push-chat',
      direction: 'in',
      name: 'push-chat',
      ok: false,
      summary: `收到 push-chat 但对话监听尚未注册：${summarizeValue(message.text, 80)}`,
      payload: message,
    })
    return
  }
  debugLog({
    category: 'push-chat',
    direction: 'in',
    name: 'push-chat',
    summary: `文本 ${message.text.length} 字符${message.system ? ` · system ${message.system.length} 字符` : ''}：${summarizeValue(message.text, 120)}`,
    payload: message,
  })
  const ownerSessionId = getInstance(instanceId)?.sessionId
  let result: boolean | Promise<boolean>
  try {
    result = pushChatListener(message.text, message.system, ownerSessionId)
  } catch {
    result = false
  }
  const accepted = await Promise.resolve(result) !== false
  if (!accepted) {
    debugLog({
      category: 'push-chat',
      direction: 'in',
      name: 'push-chat',
      ok: false,
      summary: 'push-chat 未加入对话：对话正在生成或尚未就绪',
      payload: message,
    })
  }
}

/** 向实例 postMessage 身份消息（运行实例 UUID；多实例并发时页面可用作 instanceId 参数） */
const postIdentityToInstance = (instanceId: string, frame: Window | null) => {
  if (!frame) {
    return
  }
  try {
    frame.postMessage({ type: MINIAPP_IDENTITY_MESSAGE, instanceId }, '*')
  } catch {
    // frame 已卸载
  }
}

/** 向实例 postMessage 身份消息（按当前登记的 frame） */
export const postInstanceIdentity = (instanceId: string): void => {
  const frame = instanceInternals.get(instanceId)?.frame ?? null
  if (frame) {
    postIdentityToInstance(instanceId, frame)
  }
}

/** 调试面板手动触发 push-chat：走与 iframe 相同的 listener（仅当 listener 已注册） */
export const triggerMiniAppPushChat = (text: string, system?: string): boolean => {
  const trimmed = text.trim()
  if (!pushChatListener) {
    debugLog({
      category: 'push-chat',
      direction: 'in',
      name: 'push-chat',
      ok: false,
      summary: '手动 push-chat 失败：对话监听尚未注册',
      payload: { text, system },
    })
    return false
  }
  if (!trimmed) {
    debugLog({
      category: 'push-chat',
      direction: 'in',
      name: 'push-chat',
      ok: false,
      summary: '手动 push-chat 失败：消息为空',
    })
    return false
  }
  const message = {
    type: MINIAPP_PUSH_CHAT_MESSAGE,
    requestId: `manual-${Date.now().toString(36)}`,
    text: trimmed.slice(0, 4000),
    ...(system && system.trim() ? { system: system.slice(0, 2000) } : {}),
  }
  const accepted = pushChatListener(message.text, message.system) !== false
  debugLog({
    category: 'push-chat',
    direction: 'in',
    name: 'push-chat',
    ok: accepted,
    summary: accepted
      ? `手动推送 ${message.text.length} 字符${message.system ? ` · system ${message.system.length} 字符` : ''}：${summarizeValue(message.text, 120)}`
      : '手动 push-chat 失败：对话正在生成或尚未就绪',
    payload: message,
  })
  return accepted
}

export const hasMiniAppPushChatListener = (): boolean => pushChatListener !== null

/** 调试面板查询当前 active 状态 / 语义快照（兼容旧 UI） */
export const getMiniAppActiveSnapshot = () => {
  const state = useMiniApp.getState()
  return {
    activeId: state.activeId,
    title: state.title || state.record?.title || state.record?.name || '',
    name: state.record?.name ?? '',
    status: state.status,
    error: state.error,
    actions: state.actions,
    state: state.state,
    instances: state.instances,
  }
}

// ---------------------------------------------------------------------------
// 全局 message 监听（按 event.source 找到对应实例，只认已登记 iframe）
// ---------------------------------------------------------------------------

const onWindowMessage = (event: MessageEvent) => {
  const source = event.source as Window | null
  if (!source) {
    return
  }
  const data: unknown = event.data
  if (!data || typeof data !== 'object') {return}
  const messageType = typeof (data as { type?: unknown }).type === 'string'
    ? (data as { type: string }).type
    : ''
  const mapped = frameOwners.get(source)
  const resolvedInstanceId = mapped && instanceInternals.has(mapped) ? mapped : undefined
  if (
    !resolvedInstanceId &&
    staleFrames.has(source) &&
    (messageType === MINIAPP_WEBMCP_MESSAGE || messageType === MINIAPP_NOTICE_MESSAGE)
  ) {
    // 已停止实例的残留 iframe：对 WebMCP 调用立即回稳定错误码（不让页面一直等超时）
    const requestId = typeof (data as { requestId?: unknown }).requestId === 'string'
      ? (data as { requestId: string }).requestId
      : ''
    if (requestId) {
      if (messageType === MINIAPP_NOTICE_MESSAGE) {
        const built = buildNoticeResultMessage({ requestId, ok: false, error: 'HTML_APP_STALE' })
        try {
          source.postMessage({ type: MINIAPP_NOTICE_RESULT_MESSAGE, ...built }, '*')
        } catch {
          // frame 已卸载
        }
      } else {
        try {
          source.postMessage(
            {
              type: MINIAPP_WEBMCP_RESULT_MESSAGE,
              requestId,
              ok: false,
              error: 'HTML_APP_UNAVAILABLE',
              message: '小程序未打开',
            },
            '*'
          )
        } catch {
          // frame 已卸载
        }
      }
    }
    return
  }
  if (!resolvedInstanceId) {
    // 未登记/已停止实例的消息：保留协议错误日志（原有 WebMCP 协议错误可观测性）
    if (messageType.startsWith('fde2e:miniapp:')) {
      debugLog({
        category: 'error',
        direction: 'in',
        name: 'message',
        ok: false,
        summary: `未知来源消息 ${messageType}，已忽略`,
        payload: { requestId: (data as { requestId?: unknown }).requestId },
      })
    }
    return
  }

  const result = parseResultMessage(data)
  if (result) {
    const pending = pendingTools.get(result.requestId)
    if (!pending) {
      debugLog({
        category: 'error',
        direction: 'in',
        name: 'result',
        ok: false,
        summary: `收到未知 requestId 的工具结果 (${result.requestId})`,
        payload: { requestId: result.requestId, ok: result.ok },
      })
      return
    }
    if (pending.instanceId !== resolvedInstanceId) {
      // 跨实例伪造/串扰的 result：不得删除或 resolve 其他实例的 pending
      debugLog({
        category: 'error',
        direction: 'in',
        name: 'result',
        ok: false,
        summary: `实例 ${resolvedInstanceId} 伪造了其他实例的 pending 结果 (${result.requestId})，已忽略`,
        payload: { requestId: result.requestId, instanceId: resolvedInstanceId },
      })
      return
    }
    pendingTools.delete(result.requestId)
    clearTimeout(pending.timer)
    if (result.ok) {
      pending.resolve(result.result)
    } else {
      pending.reject(new BridgeError('HTML_APP_ERROR', result.error ?? 'HTML_APP_ERROR'))
    }
    return
  }
  if (messageType === MINIAPP_RESULT_MESSAGE) {
    debugLog({
      category: 'error',
      direction: 'in',
      name: 'result',
      ok: false,
      summary: '工具结果消息协议错误，已丢弃',
      payload: data,
    })
    return
  }

  const webMcp = parseWebMcpMessage(data)
  if (webMcp) {
    void handleWebMcpMessage(resolvedInstanceId, webMcp)
    return
  }
  if (messageType === MINIAPP_WEBMCP_MESSAGE) {
    debugLog({
      category: 'error',
      direction: 'in',
      name: 'webmcp',
      ok: false,
      summary: 'WebMCP 消息协议错误，已丢弃',
      payload: data,
    })
    return
  }

  const announcement = parseAnnouncement(data)
  if (announcement) {
    if (announcement.version > 0 && announcement.version > MINIAPP_RUNTIME_VERSION) {
      debugLog({
        category: 'error',
        direction: 'in',
        name: announcement.kind,
        ok: false,
        summary: `页面 runtime 版本 ${announcement.version} 高于宿主 ${MINIAPP_RUNTIME_VERSION}，已忽略`,
      })
      return
    }
    const instance = getInstance(resolvedInstanceId)
    if (!instance) {return}
    // 只有 ready 消息驱动 frameHost 文档就绪状态机（semantic 只记录 docId）；load 后的 ready 解锁 reload 等待方
    // docId：runtime 每次文档执行生成唯一值，旧文档迟到的 ready 会被 frameHost 按已知旧 docId 丢弃。
    if (announcement.kind === 'ready') {
      markInstanceFrameReadyMessage(resolvedInstanceId, announcement.docId)
      // 页面 runtime 已就绪：补发身份消息（首次 attach 时脚本可能尚未执行而丢失）
      postInstanceIdentity(resolvedInstanceId)
    } else {
      noteInstanceFrameDocId(resolvedInstanceId, announcement.docId)
    }
    const internal = instanceInternals.get(resolvedInstanceId)
    const appName = internal?.record.name ?? instance.appId
    if (debugEnabled()) {
      const actionNames = announcement.actions.map((action) => action.name).join(', ')
      pushMiniAppDebugLog({
        category: 'semantic',
        direction: 'in',
        name: announcement.kind,
        summary: `${announcement.kind === 'ready' ? 'ready' : 'semantic'} · 标题「${announcement.title || instance.title || appName}」 · actions ${announcement.actions.length}${actionNames ? ` (${actionNames})` : ''} · state ${summarizeValue(announcement.state, 120)}`,
        payload: {
          version: announcement.version,
          title: announcement.title,
          actions: announcement.actions,
          state: announcement.state,
        },
      })
    }
    if (activeSessionId === instance.sessionId) {
      // P1-2：ready/semantic 仅当尚无有效聚焦（为空/不属于活跃会话/已停）时才设置，
      // 用户手动选中的 tab 焦点不被后台实例的上报覆盖。
      const list = getSessionInstances(activeSessionId)
      const hasValidFocus =
        lastFocusedInstanceId !== null &&
        list.some((item) => item.instanceId === lastFocusedInstanceId)
      if (!hasValidFocus) {
        setFocusedInstanceId(resolvedInstanceId)
      }
    }
    patchInstanceState(resolvedInstanceId, {
      status: 'ready',
      error: null,
      title: announcement.title || instance.title,
      actions: announcement.actions,
      state: announcement.state,
    })
    if (internal) {
      internal.record = {
        ...internal.record,
        title: announcement.title || internal.record.title,
        actions: announcement.actions,
      }
    }
    void updateMiniAppMeta(internal?.record.id ?? instance.appId, {
      title: announcement.title,
      actions: announcement.actions,
    }).then(() => {
      const meta = useMiniApp.getState().apps.map((item) =>
        item.id === (internal?.record.id ?? instance.appId)
          ? {
              ...item,
              title: announcement.title || item.title,
              actions: announcement.actions,
            }
          : item
      )
      useMiniApp.setState({ apps: meta })
    })
    return
  }

  const hostCall = parseHostCall(data)
  if (hostCall) {
    void handleHostCall(resolvedInstanceId, hostCall.requestId, hostCall.args)
    return
  }
  if (messageType === MINIAPP_HOST_CALL_MESSAGE) {
    debugLog({
      category: 'error',
      direction: 'in',
      name: 'host-call',
      ok: false,
      summary: 'host-call 消息协议错误，已丢弃',
      payload: data,
    })
    return
  }

  if (messageType === MINIAPP_PUSH_CHAT_MESSAGE) {
    void handlePushChat(resolvedInstanceId, data)
    return
  }

  if (messageType === MINIAPP_NOTICE_MESSAGE) {
    const frameAtStart = instanceInternals.get(resolvedInstanceId)?.frame ?? source
    handleNotice(resolvedInstanceId, data, frameAtStart)
    return
  }

  if (messageType === MINIAPP_ENV_MESSAGE) {
    handleEnvMessage(resolvedInstanceId, data)
    return
  }

  if (messageType === MINIAPP_SCREENSHOT_RESULT_MESSAGE) {
    const result = parseScreenshotResultMessage(data)
    if (!result) {
      debugLog({
        category: 'error',
        direction: 'in',
        name: 'screenshot',
        ok: false,
        summary: '截图结果消息协议错误，已丢弃',
        payload: { requestId: (data as { requestId?: unknown }).requestId },
      })
      return
    }
    const pending = pendingScreenshots.get(result.requestId)
    if (!pending) {
      return
    }
    if (pending.instanceId !== resolvedInstanceId) {
      return
    }
    pendingScreenshots.delete(result.requestId)
    clearTimeout(pending.timer)
    if (result.ok && result.dataUrl) {
      pending.resolve({
        instanceId: resolvedInstanceId,
        dataUrl: result.dataUrl,
        width: result.width ?? 0,
        height: result.height ?? 0,
        bytes: result.bytes ?? 0,
      })
    } else {
      pending.reject(new BridgeError('HTML_APP_ERROR', result.error ?? 'SCREENSHOT_FAILED'))
    }
    return
  }

  if (messageType.startsWith('fde2e:miniapp:')) {
    debugLog({
      category: 'error',
      direction: 'in',
      name: 'message',
      ok: false,
      summary: `未知消息类型 ${messageType}，已忽略`,
      payload: data,
    })
  } else if (messageType === MINIAPP_READY_MESSAGE || messageType === MINIAPP_SEMANTIC_MESSAGE) {
    debugLog({
      category: 'error',
      direction: 'in',
      name: 'announcement',
      ok: false,
      summary: '语义公告消息协议错误，已丢弃',
      payload: data,
    })
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('message', onWindowMessage)
}

/** 供工具执行层把工具结果裁剪成模型可读文本（≤8KB，带 untrusted 标记） */
export const wrapToolResultForModel = (value: unknown): { text: string; truncated: boolean } => {
  const marked =
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? { ...(value as Record<string, unknown>), untrusted: true }
      : { untrusted: true, result: value }
  return clampToolResult(marked)
}

export {
  parseResultMessage,
  parseAnnouncement,
  parseHostCall,
  parseNoticeMessage,
  parsePushChat,
  type RuntimeAction,
  type MiniAppRecord,
  type MiniAppMeta,
}
