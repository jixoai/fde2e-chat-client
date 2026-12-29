/**
 * HTML 小程序宿主运行时：
 * - 状态（zustand）：列表、当前打开的小程序、iframe 上报的语义动作/状态；
 * - postMessage 桥：iframe ↔ 宿主（工具请求/结果、语义上报、host-call、push-chat）；
 * - `requestTool`：AI 工具调用入口（html_* DOM 工具与 app 语义动作）；
 * - `handleHostCall`：`window.FDE2E_HOST.call("chat", …)` 能力（用当前网关配置直连）；
 * - push-chat：小程序主动发消息触发 AI 对话（回调由 chat store 注册）；
 * - WebMCP：iframe `window.FDE2E_WEBMCP.listTools()/call(name,args)` 经 postMessage 调用统一注册表；
 * - 事件投递：`deliverMiniAppEvent` 向打开的小程序 postMessage `fde2e:miniapp:event`。
 */
import { create } from 'zustand'
import { completeMessage, ApiError } from '../api/client.js'
import { withToolOrigin } from '../webmcp/context.js'
import { getGatewayConfig } from '../config.js'
import {
  BridgeError,
  buildWebMcpResultMessage,
  clampToolResult,
  parseAnnouncement,
  parseHostCall,
  parsePushChat,
  parseResultMessage,
  parseWebMcpMessage,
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
  MINIAPP_PUSH_CHAT_MESSAGE,
  MINIAPP_READY_MESSAGE,
  MINIAPP_SEMANTIC_MESSAGE,
  MINIAPP_TOOL_MESSAGE,
  MINIAPP_RESULT_MESSAGE,
  MINIAPP_WEBMCP_MESSAGE,
  MINIAPP_WEBMCP_RESULT_MESSAGE,
  MINIAPP_EVENT_MESSAGE,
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
  updateMiniAppMeta,
  type MiniAppMeta,
  type MiniAppRecord,
} from './storage.js'
import { utf8ByteLength, truncateUtf8 } from './utf8.js'
import { useSettings } from '../settings.js'
import { pushMiniAppDebugLog, summarizeValue } from './debugLog.js'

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
    debugLog({
      category: 'lifecycle',
      direction: 'info',
      name: 'open',
      ok: false,
      summary: `打开失败：小程序不存在或已被删除 (${id})`,
    })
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
  debugLog({
    category: 'lifecycle',
    direction: 'info',
    name: 'open',
    summary: `打开小程序「${record.name}」(${record.id})`,
    payload: { id: record.id, name: record.name, bytes: record.originalBytes },
  })
}

export const reloadMiniApp = async (): Promise<void> => {
  const id = useMiniApp.getState().activeId
  if (id) {
    debugLog({
      category: 'lifecycle',
      direction: 'info',
      name: 'reload',
      summary: `重新加载小程序 (${id})`,
    })
    await openMiniApp(id, { keepPanel: true })
  }
}

export const closeMiniApp = () => {
  const closingId = useMiniApp.getState().activeId
  activeBridge.dispose()
  if (closingId) {
    debugLog({
      category: 'lifecycle',
      direction: 'info',
      name: 'close',
      summary: `关闭小程序 (${closingId})`,
    })
  }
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

/** 小程序事件投递：宿主 → 当前打开的小程序 iframe（fde2e:miniapp:event） */
export type MiniAppEventPayload = {
  /** 订阅来源标识（miniapp:<appId>；v1 只有一个打开的小程序，直接投递到当前 frame） */
  from?: string
  topic: string
  data: unknown
  seq: number
}

/** 记录哪些 miniapp:<appId> 来源曾订阅（用于诊断/未来多小程序路由） */
const miniappFromTokens = new Set<string>()
export const noteMiniAppFrom = (from: string) => {
  if (typeof from === 'string' && from.startsWith('miniapp:')) {
    miniappFromTokens.add(from.slice('miniapp:'.length))
  }
}
export const getSubscribedMiniAppTokens = (): string[] => [...miniappFromTokens]

/**
 * 向打开的小程序投递 someevents 事件。未打开小程序时返回 false（事件丢弃但不报错）。
 * 边界（v1）：同一时刻仅一个打开的小程序，不按 appId 做多路路由；事件携带 from 供页面自判。
 */
export const deliverMiniAppEvent = (event: MiniAppEventPayload): boolean => {
  const state = useMiniApp.getState()
  if (!frameWindow || !state.activeId || state.status === 'closed') {
    debugLog({
      category: 'error',
      direction: 'in',
      name: 'event',
      ok: false,
      summary: `事件未投递（小程序未打开）：${event.topic} #${event.seq}`,
    })
    return false
  }
  const message = {
    type: MINIAPP_EVENT_MESSAGE,
    ...(event.from ? { from: event.from } : {}),
    topic: event.topic,
    data: event.data,
    seq: event.seq,
  }
  postToFrame(message)
  debugLog({
    category: 'semantic',
    direction: 'in',
    name: 'event',
    summary: `事件投递 ${event.topic} #${event.seq}（${event.from ?? 'miniapp'}）`,
    payload: { topic: event.topic, seq: event.seq, from: event.from },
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

/** 宿主调用 iframe 内工具（html_* 或 app:<action>） */
export const requestMiniAppTool = (
  name: string,
  args: Record<string, unknown>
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
  if (!frameWindow) {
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
  const requestId = `t${++toolSeq}-${Date.now().toString(36)}`
  const timeout = name === 'html_wait' ? WAIT_TIMEOUT_MS : TOOL_TIMEOUT_MS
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
    }, timer })
    postToFrame({ type: MINIAPP_TOOL_MESSAGE, requestId, name, args })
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
  const startedAt = Date.now()
  const respond = (ok: boolean, payload: { text?: string; error?: string }) => {
    postToFrame(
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
          respond(false, { error: hostChatError('INSUFFICIENT_POINTS', '积分不足') })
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
// WebMCP：iframe FDE2E_WEBMCP.listTools()/call(name,args) → 统一注册表
// ---------------------------------------------------------------------------

const sendWebMcpResult = (payload: {
  requestId: string
  ok: boolean
  result?: unknown
  error?: string
  message?: string
}) => {
  const built = buildWebMcpResultMessage(payload)
  if (!built) {
    postToFrame({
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
    postToFrame({
      type: MINIAPP_WEBMCP_RESULT_MESSAGE,
      requestId: payload.requestId,
      ok: false,
      error: 'HTML_APP_TOO_LARGE',
      message: '工具结果超过 64KB 上限',
    })
    return false
  }
  postToFrame({ type: MINIAPP_WEBMCP_RESULT_MESSAGE, ...built })
  return true
}

const handleWebMcpMessage = async (message: ReturnType<typeof parseWebMcpMessage>) => {
  if (!message) {
    return
  }
  // 未知/不存在的工具统一稳定错误码（不依赖 registry 是否加载成功）
  if (message.op === 'call') {
    const name = message.name ?? ''
    const args = message.args ?? {}
    const currentApp = useMiniApp.getState()
    if (!frameWindow || !currentApp.activeId || currentApp.status === 'closed') {
      sendWebMcpResult({
        requestId: message.requestId,
        ok: false,
        error: 'HTML_APP_UNAVAILABLE',
        message: '小程序未打开',
      })
      return
    }
    if (utf8ByteLength(JSON.stringify(args)) > MINIAPP_WEBMCP_ARGS_MAX_BYTES) {
      sendWebMcpResult({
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
      sendWebMcpResult({
        requestId: message.requestId,
        ok: false,
        error: 'WEBMCP_UNAVAILABLE',
        message: '工具注册表暂不可用',
      })
      return
    }
    if (!registry.getTool(name)) {
      sendWebMcpResult({
        requestId: message.requestId,
        ok: false,
        error: 'UNKNOWN_TOOL',
        message: '未知工具或页面不支持这个操作',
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
      const outcome = await withToolOrigin('miniapp', () => registry.executeTool(name, args))
      if (outcome.ok) {
        let result: unknown = outcome.value
        if (result === undefined) {
          try {
            result = JSON.parse(outcome.text) as unknown
          } catch {
            result = outcome.text
          }
        }
        const ok = sendWebMcpResult({ requestId: message.requestId, ok: true, result })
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
        sendWebMcpResult({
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
      sendWebMcpResult({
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
      const tools = registry.getToolSummaries()
      sendWebMcpResult({ requestId: message.requestId, ok: true, result: tools })
    } catch (error) {
      sendWebMcpResult({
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

export type PushChatListener = (text: string, system?: string) => boolean
let pushChatListener: PushChatListener | null = null
export const setPushChatListener = (listener: PushChatListener | null) => {
  pushChatListener = listener
}

const handlePushChat = (value: unknown) => {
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
  const accepted = pushChatListener(message.text, message.system) !== false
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

/** 调试面板查询当前 active 状态 / 语义快照 */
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
  }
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

  const messageType = typeof (data as { type?: unknown }).type === 'string'
    ? (data as { type: string }).type
    : ''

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
    void handleWebMcpMessage(webMcp)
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
    const current = useMiniApp.getState()
    if (!current.activeId || !current.record) {return}
    if (debugEnabled()) {
      const actionNames = announcement.actions.map((action) => action.name).join(', ')
      pushMiniAppDebugLog({
        category: 'semantic',
        direction: 'in',
        name: announcement.kind,
        summary: `${announcement.kind === 'ready' ? 'ready' : 'semantic'} · 标题「${announcement.title || current.title || current.record.name}」 · actions ${announcement.actions.length}${actionNames ? ` (${actionNames})` : ''} · state ${summarizeValue(announcement.state, 120)}`,
        payload: {
          version: announcement.version,
          title: announcement.title,
          actions: announcement.actions,
          state: announcement.state,
        },
      })
    }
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
    handlePushChat(data)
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
      ? { untrusted: true, ...(value as Record<string, unknown>) }
      : { untrusted: true, result: value }
  return clampToolResult(marked)
}

export { parseResultMessage, parseAnnouncement, parseHostCall, parsePushChat, type RuntimeAction }
