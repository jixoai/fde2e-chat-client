/**
 * HTML 小程序宿主运行时：
 * - 状态（zustand）：列表、当前打开的小程序、iframe 上报的语义动作/状态；
 * - postMessage 桥：iframe ↔ 宿主（工具请求/结果、语义上报、host-call、push-chat）；
 * - `requestTool`：AI 工具调用入口（html_* DOM 工具与 app 语义动作）；
 * - `handleHostCall`：`window.FDE2E_HOST.call("chat", …)` 能力（用当前网关配置直连）；
 * - push-chat：小程序主动发消息触发 AI 对话（回调由 chat store 注册）。
 */
import { create } from 'zustand'
import { completeMessage, ApiError } from '../api/client.js'
import { getGatewayConfig } from '../config.js'
import {
  BridgeError,
  clampToolResult,
  parseAnnouncement,
  parseHostCall,
  parsePushChat,
  parseResultMessage,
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
  MINIAPP_HOST_RESULT_MESSAGE,
  MINIAPP_TOOL_MESSAGE,
  TOOL_TIMEOUT_MS,
  WAIT_TIMEOUT_MS,
  MINIAPP_RUNTIME_VERSION,
} from './runtime.js'
import {
  deleteMiniApp,
  getMiniApp,
  importMiniAppFromText,
  listMiniApps,
  updateMiniAppMeta,
  type MiniAppMeta,
  type MiniAppRecord,
} from './storage.js'
import { utf8ByteLength, truncateUtf8 } from './utf8.js'

export type MiniAppStatus = 'closed' | 'loading' | 'ready' | 'error'

type MiniAppState = {
  apps: MiniAppMeta[]
  loaded: boolean
  /** 面板是否打开 */
  panelOpen: boolean
  activeId: string | null
  record: MiniAppRecord | null
  status: MiniAppStatus
  error: string | null
  title: string
  actions: RuntimeAction[]
  state: unknown
  /** 最近一次操作提示（导入/打开/删除反馈） */
  notice: { text: string; error?: boolean } | null
}

export const useMiniApp = create<MiniAppState>(() => ({
  apps: [],
  loaded: false,
  panelOpen: false,
  activeId: null,
  record: null,
  status: 'closed',
  error: null,
  title: '',
  actions: [],
  state: null,
  notice: null,
}))

export const setMiniAppPanelOpen = (open: boolean) => useMiniApp.setState({ panelOpen: open })

export const loadMiniApps = async (): Promise<void> => {
  try {
    const apps = await listMiniApps()
    useMiniApp.setState({ apps, loaded: true })
  } catch {
    useMiniApp.setState({ apps: [], loaded: true })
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
  if (useMiniApp.getState().activeId === id) {
    closeMiniApp()
  }
  await deleteMiniApp(id).catch(() => {})
  await loadMiniApps()
}

/** 打开小程序：读记录、挂载 iframe（面板渲染）、等待 ready 上报 */
export const openMiniApp = async (id: string, options?: { keepPanel?: boolean }): Promise<void> => {
  const record = await getMiniApp(id).catch(() => undefined)
  if (!record) {
    useMiniApp.setState({ notice: { text: '小程序不存在或已被删除', error: true } })
    return
  }
  activeBridge.dispose()
  useMiniApp.setState({
    panelOpen: options?.keepPanel ?? true,
    activeId: record.id,
    record,
    status: 'loading',
    error: null,
    title: record.title ?? '',
    actions: record.actions ?? [],
    state: null,
  })
}

export const reloadMiniApp = async (): Promise<void> => {
  const id = useMiniApp.getState().activeId
  if (id) {
    await openMiniApp(id, { keepPanel: true })
  }
}

export const closeMiniApp = () => {
  activeBridge.dispose()
  useMiniApp.setState({
    activeId: null,
    record: null,
    status: 'closed',
    error: null,
    title: '',
    actions: [],
    state: null,
  })
}

/** 宿主侧当前打开小程序的上下文（给 system prompt / 工具面用） */
export const getOpenMiniApp = () => {
  const state = useMiniApp.getState()
  if (!state.activeId || state.status === 'closed' || !state.record) {return null}
  return {
    appId: state.activeId,
    name: state.record.name,
    title: state.title || state.record.title || state.record.name,
    actions: state.actions,
    state: state.state,
  }
}

// ---------------------------------------------------------------------------
// 桥：iframe ↔ 宿主
// ---------------------------------------------------------------------------

type PendingTool = {
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  timer: ReturnType<typeof setTimeout>
}

const pendingTools = new Map<string, PendingTool>()
let toolSeq = 0
let frameWindow: Window | null = null
let hostChatInFlight = 0

const postToFrame = (message: unknown) => {
  try {
    frameWindow?.postMessage(message, '*')
  } catch {
    // frame 已卸载
  }
}

/** 宿主调用 iframe 内工具（html_* 或 app:<action>） */
export const requestMiniAppTool = (
  name: string,
  args: Record<string, unknown>
): Promise<unknown> => {
  if (!frameWindow) {
    return Promise.reject(new BridgeError('HTML_APP_UNAVAILABLE', '小程序未打开'))
  }
  if (utf8ByteLength(JSON.stringify(args)) > 32 * 1024) {
    return Promise.reject(new BridgeError('HTML_APP_TOO_LARGE', '工具参数超过 32KB'))
  }
  const requestId = `t${++toolSeq}-${Date.now().toString(36)}`
  const timeout = name === 'html_wait' ? WAIT_TIMEOUT_MS : TOOL_TIMEOUT_MS
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingTools.delete(requestId)
      reject(new BridgeError('HTML_APP_TIMEOUT', `页面在 ${timeout / 1000}s 内没有响应`))
    }, timeout)
    pendingTools.set(requestId, { resolve, reject, timer })
    postToFrame({ type: MINIAPP_TOOL_MESSAGE, requestId, name, args })
  })
}

/** iframe 挂载后登记 contentWindow；卸载时调用 dispose */
export const attachMiniAppFrame = (iframe: HTMLIFrameElement | null) => {
  frameWindow = iframe ? iframe.contentWindow : null
}

/** 心跳式 ready 兜底：iframe 当前内容不重载时也标记 ready（onload 后调用） */
export const markMiniAppLoaded = () => {
  if (useMiniApp.getState().status === 'loading') {
    useMiniApp.setState({ status: 'ready' })
  }
}

export class MiniAppBridge {
  dispose() {
    frameWindow = null
    for (const pending of pendingTools.values()) {
      clearTimeout(pending.timer)
      pending.reject(new BridgeError('HTML_APP_STALE', '小程序已关闭或切换'))
    }
    pendingTools.clear()
  }
}

export const activeBridge = new MiniAppBridge()

// ---------------------------------------------------------------------------
// host-call: FDE2E_HOST.call("chat", …)
// ---------------------------------------------------------------------------

const hostChatError = (code: string, detail?: string) =>
  detail ? `${code}: ${detail}` : code

const handleHostCall = async (requestId: string, args: Record<string, unknown>) => {
  const respond = (ok: boolean, payload: { text?: string; error?: string }) => {
    postToFrame(
      ok
        ? { type: MINIAPP_HOST_RESULT_MESSAGE, requestId, ok: true, result: { text: payload.text ?? '' } }
        : { type: MINIAPP_HOST_RESULT_MESSAGE, requestId, ok: false, error: payload.error ?? 'CHAT_FAILED' }
    )
  }
  const prompt = typeof args.prompt === 'string' ? args.prompt : ''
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
  if (hostChatInFlight >= HOST_CHAT_MAX_CONCURRENCY) {
    respond(false, { error: hostChatError('RATE_LIMITED', '同一小程序最多 2 个在途请求') })
    return
  }
  const config = getGatewayConfig()
  if (!config) {
    respond(false, { error: hostChatError('HOST_UNAVAILABLE', '网关尚未配置') })
    return
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), HOST_CHAT_TIMEOUT_MS)
  hostChatInFlight += 1
  try {
    const text = await completeMessage(
      config.apiKey,
      config.baseUrl,
      {
        model: config.model,
        ...(system ? { system } : {}),
        messages: [{ role: 'user', content: prompt }],
        max_tokens: maxTokens,
      },
      controller.signal
    )
    respond(true, { text: truncateUtf8(text, HOST_CHAT_RESULT_MAX_BYTES) })
  } catch (error) {
    if (controller.signal.aborted) {
      respond(false, { error: hostChatError('HOST_TIMEOUT', '宿主请求超时') })
    } else if (error instanceof ApiError) {
      switch (error.status) {
        case 401:
          respond(false, { error: hostChatError('API_KEY_FAILED', 'API Key 已失效') })
          break
        case 403:
          respond(false, { error: hostChatError('CHAT_FAILED', '网关拒绝了这次请求') })
          break
        case 409:
          respond(false, { error: hostChatError('INSUFFICIENT_POINTS', '余额不足') })
          break
        case 429:
          respond(false, { error: hostChatError('RATE_LIMITED', '请求太频繁，请稍后重试') })
          break
        default:
          respond(false, { error: hostChatError('CHAT_FAILED', '网关暂时不可用') })
      }
    } else {
      respond(false, { error: hostChatError('CHAT_FAILED', '对话网关暂时不可用') })
    }
  } finally {
    clearTimeout(timer)
    hostChatInFlight = Math.max(0, hostChatInFlight - 1)
  }
}

// ---------------------------------------------------------------------------
// push-chat：小程序主动发消息触发 AI 对话
// ---------------------------------------------------------------------------

export type PushChatListener = (text: string, system?: string) => void
let pushChatListener: PushChatListener | null = null
export const setPushChatListener = (listener: PushChatListener | null) => {
  pushChatListener = listener
}

const handlePushChat = (value: unknown) => {
  const message = parsePushChat(value)
  if (!message) {return}
  if (!pushChatListener) {return}
  pushChatListener(message.text, message.system)
}

// ---------------------------------------------------------------------------
// 全局 message 监听（只认当前 iframe 的 contentWindow）
// ---------------------------------------------------------------------------

const onWindowMessage = (event: MessageEvent) => {
  if (!frameWindow || event.source !== frameWindow) {
    return
  }
  const data: unknown = event.data
  if (!data || typeof data !== 'object') {return}

  const result = parseResultMessage(data)
  if (result) {
    const pending = pendingTools.get(result.requestId)
    if (!pending) {return}
    pendingTools.delete(result.requestId)
    clearTimeout(pending.timer)
    if (result.ok) {
      pending.resolve(result.result)
    } else {
      pending.reject(new BridgeError('HTML_APP_ERROR', result.error ?? 'HTML_APP_ERROR'))
    }
    return
  }

  const announcement = parseAnnouncement(data)
  if (announcement) {
    if (announcement.version > 0 && announcement.version > MINIAPP_RUNTIME_VERSION) {
      return
    }
    const current = useMiniApp.getState()
    if (!current.activeId || !current.record) {return}
    useMiniApp.setState({
      status: 'ready',
      error: null,
      title: announcement.title || current.title,
      actions: announcement.actions,
      state: announcement.state,
    })
    void updateMiniAppMeta(current.activeId, {
      title: announcement.title,
      actions: announcement.actions,
    }).then(() => {
      // 刷新列表元信息（轻量）
      const meta = useMiniApp.getState().apps.map((item) =>
        item.id === current.activeId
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
    void handleHostCall(hostCall.requestId, hostCall.args)
    return
  }

  if (data && typeof data === 'object' && (data as { type?: unknown }).type === 'fde2e:miniapp:push-chat') {
    handlePushChat(data)
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('message', onWindowMessage)
}

/** 供工具执行层把工具结果裁剪成模型可读文本（≤8KB，带 untrusted 标记） */
export const wrapToolResultForModel = (value: unknown): { text: string; truncated: boolean } => {
  const marked =
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? { untrusted: true, ...(value as Record<string, unknown>) }
      : { untrusted: true, result: value }
  return clampToolResult(marked)
}

export { parseResultMessage, parseAnnouncement, parseHostCall, parsePushChat, type RuntimeAction }
