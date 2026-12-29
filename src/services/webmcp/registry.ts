/**
 * WebMCP 垫片与统一工具注册表。
 *
 * - 原生 `document.modelContext` 存在（且提供 registerTool）时：同步注册到原生注册表
 *   （每个工具一个 AbortController，注销或更新时 abort 清理）；
 * - 不存在时安装兼容垫片 `document.modelContext = { registerTool, getTools, executeTool }`
 *   （registerTool 返回清理函数并支持 AbortSignal）；
 * - 所有客户端工具（html_*、当前小程序 app_*、trade_*、someevents_*）都注册到本注册表：
 *   - `getChatToolDefs()` 给聊天循环返回 Anthropic `ClientToolDef[]`；
 *   - `executeTool(name, args)` 统一执行并路由（AI 与 iframe 共用同一执行器）；
 *   - `useWebMcpRegistry` / `subscribeTools` 供 UI 订阅当前工具列表（小程序开合时 live 更新）。
 */
import { create } from 'zustand'
import type { ClientToolDef } from '../api/types.js'
import { clampToolResult } from '../miniapp/bridge.js'
import { bridgeMessage } from '../miniapp/tools.js'
import { getToolOrigin } from './context.js'

export type WebMcpToolSource = 'html' | 'app' | 'trade' | 'events' | 'custom'

export type WebMcpTool = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations?: Record<string, unknown> & { readOnlyHint?: boolean; destructiveHint?: boolean }
  /** 来源分组（用于 UI 展示与按需过滤 html/app 工具） */
  source?: WebMcpToolSource
  /**
   * 是否允许小程序 iframe 通过 FDE2E_WEBMCP.call 调用（安全边界：iframe 是不可信页面）。
   * 缺省规则：html_* / app_* / trade_* / someevents_*（除 someevents_publish）可调；
   * miniapp_* / session_* / 自定义工具默认不可调（AI 工具循环仍可调）。
   */
  iframeCallable?: boolean
  /** 结果来自页面/用户可编辑内容时标记 untrusted:true（由 registry 在结果对象上加字段） */
  markUntrusted?: boolean
  execute: (args: Record<string, unknown>) => unknown | Promise<unknown>
}

export type WebMcpToolSummary = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations?: WebMcpTool['annotations']
  source?: WebMcpToolSource
  iframeCallable?: boolean
}

export type WebMcpToolOutcome = {
  ok: boolean
  /** 交给模型/页面的 JSON 文本（已按上限截断） */
  text: string
  /** 工具原始结果（未截断时与 text 对应） */
  value?: unknown
  /** 错误码（ok=false） */
  error?: string
  /** 可读错误信息（ok=false） */
  message?: string
  truncated?: boolean
}

/** 工具执行可抛出的结构化错误：registry 序列化为 `{error, message, ...details}` */
export class WebMcpToolError extends Error {
  readonly code: string
  readonly details?: Record<string, unknown>
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'WebMcpToolError'
    this.code = code
    this.details = details
  }
}

export const TOOL_RESULT_MAX_BYTES = 8 * 1024

type RegisteredEntry = {
  token: number
  tool: WebMcpTool
  nativeController?: AbortController
}

const tools = new Map<string, RegisteredEntry>()
const listeners = new Set<() => void>()
let registrationSeq = 0

export type WebMcpRegistryState = {
  /** 当前已注册工具的摘要列表（不含 execute） */
  tools: WebMcpToolSummary[]
  /** 浏览器是否提供原生 document.modelContext */
  native: boolean
  /** 每次注册表变化递增，便于 UI 订阅刷新 */
  version: number
}

const hasNativeModelContext = (): boolean => {
  if (typeof document === 'undefined') {
    return false
  }
  const candidate = (document as unknown as { modelContext?: { registerTool?: unknown } })
    .modelContext
  return !!candidate && typeof candidate.registerTool === 'function'
}

/**
 * iframe 可调用白名单（不可信页面只能使用 DOM/语义/交易/只读订阅类工具）：
 * - html_* / app_* / trade_*：可调；
 * - someevents_sub / someevents_query_sub / someevents_unsub / someevents_list：可调；
 * - someevents_publish：禁止（避免页面借用户身份向 session 主题发布事件）；
 * - miniapp_* / session_* / 未知自定义工具：禁止。
 */
export const isIframeCallable = (tool: Pick<WebMcpTool, 'name' | 'source' | 'iframeCallable'>): boolean => {
  if (typeof tool.iframeCallable === 'boolean') {
    return tool.iframeCallable
  }
  const source = tool.source ?? inferSource(tool.name)
  if (source === 'html' || source === 'app' || source === 'trade') {
    return true
  }
  if (source === 'events') {
    return tool.name !== 'someevents_publish'
  }
  return false
}

const toSummary = (tool: WebMcpTool): WebMcpToolSummary => ({
  name: tool.name,
  description: tool.description,
  inputSchema: tool.inputSchema,
  ...(tool.annotations ? { annotations: tool.annotations } : {}),
  ...(tool.source ? { source: tool.source } : {}),
  iframeCallable: isIframeCallable(tool),
})

const snapshot = (): WebMcpToolSummary[] =>
  [...tools.values()]
    .map((entry) => toSummary(entry.tool))
    .sort((a, b) => a.name.localeCompare(b.name))

export const useWebMcpRegistry = create<WebMcpRegistryState>(() => ({
  tools: snapshot(),
  native: hasNativeModelContext(),
  version: 0,
}))

const notify = () => {
  const list = snapshot()
  const native = hasNativeModelContext()
  useWebMcpRegistry.setState((state) => ({ tools: list, native, version: state.version + 1 }))
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // 订阅者异常不影响注册表
    }
  }
}

/** 订阅工具列表变化（返回取消函数）；与 useWebMcpRegistry 等价 */
export const subscribeTools = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 当前已注册工具（含 execute，内部/测试用） */
export const getRegisteredTools = (): WebMcpTool[] => [...tools.values()].map((entry) => entry.tool)

/**
 * 当前工具摘要列表。
 * `forIframe=true` 时只返回 iframe 可调用的工具（FDE2E_WEBMCP.listTools）——不可信页面
 * 不应看到管理/会话类工具。
 */
export const getToolSummaries = (options: { forIframe?: boolean } = {}): WebMcpToolSummary[] => {
  const list = snapshot()
  return options.forIframe ? list.filter((item) => item.iframeCallable === true) : list
}

const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

const inferSource = (name: string): WebMcpToolSource => {
  if (name.startsWith('html_')) {
    return 'html'
  }
  if (name.startsWith('app_')) {
    return 'app'
  }
  if (name.startsWith('trade_')) {
    return 'trade'
  }
  if (name.startsWith('someevents_')) {
    return 'events'
  }
  return 'custom'
}

const inferIframeCallable = (name: string, source: WebMcpToolSource): boolean => {
  if (source === 'html' || source === 'app' || source === 'trade') {
    return true
  }
  if (source === 'events') {
    return name !== 'someevents_publish'
  }
  return false
}

const normaliseTool = (input: WebMcpTool): WebMcpTool => {
  if (!input || typeof input !== 'object') {
    throw new TypeError('tool must be an object')
  }
  if (typeof input.name !== 'string' || !TOOL_NAME_PATTERN.test(input.name)) {
    throw new TypeError('tool.name must match /^[A-Za-z0-9_-]{1,64}$/')
  }
  if (typeof input.description !== 'string' || input.description.trim() === '') {
    throw new TypeError('tool.description must be a non-empty string')
  }
  if (
    input.inputSchema === null ||
    typeof input.inputSchema !== 'object' ||
    Array.isArray(input.inputSchema)
  ) {
    throw new TypeError('tool.inputSchema must be a JSON schema object')
  }
  if (typeof input.execute !== 'function') {
    throw new TypeError('tool.execute must be a function')
  }
  const source = input.source ?? inferSource(input.name)
  return {
    ...input,
    source,
    iframeCallable:
      typeof input.iframeCallable === 'boolean'
        ? input.iframeCallable
        : inferIframeCallable(input.name, source),
    inputSchema: { ...input.inputSchema },
  }
}

const registerNative = (tool: WebMcpTool): AbortController | undefined => {
  if (!hasNativeModelContext()) {
    return undefined
  }
  const nativeContext = (
    document as unknown as {
      modelContext: {
        registerTool?: (tool: Record<string, unknown>, options?: { signal?: AbortSignal }) => unknown
      }
    }
  ).modelContext
  const controller = new AbortController()
  try {
    const result = nativeContext.registerTool?.(
      {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
        execute: (args: Record<string, unknown>) => tool.execute(args ?? {}),
      },
      { signal: controller.signal }
    )
    if (result && typeof (result as Promise<unknown>).catch === 'function') {
      ;(result as Promise<unknown>).catch(() => {})
    }
  } catch {
    // 原生注册失败不阻塞本地注册表
  }
  return controller
}

const releaseNative = (entry: RegisteredEntry) => {
  try {
    entry.nativeController?.abort()
  } catch {
    // ignore
  }
  entry.nativeController = undefined
}

/**
 * 注册一个工具到统一注册表（并同步到原生 modelContext（若存在））。
 * 返回清理函数（幂等）；支持 AbortSignal 清理。
 */
export const registerTool = (
  input: WebMcpTool,
  options: { signal?: AbortSignal } = {}
): (() => void) => {
  const tool = normaliseTool(input)
  const previous = tools.get(tool.name)
  if (previous) {
    releaseNative(previous)
  }
  const entry: RegisteredEntry = {
    token: ++registrationSeq,
    tool,
  }
  entry.nativeController = registerNative(tool)
  tools.set(tool.name, entry)
  notify()
  let disposed = false
  const cleanup = () => {
    if (disposed) {
      return
    }
    disposed = true
    options.signal?.removeEventListener('abort', cleanup)
    const current = tools.get(tool.name)
    if (current?.token !== entry.token) {
      return
    }
    releaseNative(current)
    tools.delete(tool.name)
    notify()
  }
  if (options.signal) {
    if (options.signal.aborted) {
      cleanup()
    } else {
      options.signal.addEventListener('abort', cleanup, { once: true })
    }
  }
  return cleanup
}

/** 注销指定工具名（不存在时忽略） */
export const unregisterTool = (name: string): void => {
  const entry = tools.get(name)
  if (!entry) {
    return
  }
  releaseNative(entry)
  tools.delete(name)
  notify()
}

export const getTool = (name: string): WebMcpTool | undefined => tools.get(name)?.tool

export type ChatToolDefOptions = {
  /** 是否包含 html_* / app_* 工具（只在打开小程序时给模型暴露） */
  includeHtml?: boolean
}

/** 聊天循环用：Anthropic ClientToolDef[]（按 name 排序，过滤 execute/annotations 等内部字段） */
export const getChatToolDefs = (options: ChatToolDefOptions = {}): ClientToolDef[] => {
  const includeHtml = options.includeHtml !== false
  const defs: ClientToolDef[] = []
  for (const entry of [...tools.values()].sort((a, b) => a.tool.name.localeCompare(b.tool.name))) {
    const tool = entry.tool
    const source = tool.source ?? inferSource(tool.name)
    if (!includeHtml && (source === 'html' || source === 'app')) {
      continue
    }
    defs.push({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
    })
  }
  return defs
}

const errorCodeFromUnknown = (error: unknown): string => {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && code) {
      return code
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  if (/^[A-Z][A-Z0-9_]{1,40}$/.test(message)) {
    return message
  }
  return 'TOOL_ERROR'
}

const BRIDGE_ERROR_CODES = new Set([
  'FORBIDDEN',
  'HTML_APP_TIMEOUT',
  'HTML_APP_STALE',
  'HTML_APP_UNAVAILABLE',
  'HTML_APP_TOO_LARGE',
  'HTML_APP_PROTOCOL',
  'HTML_APP_ERROR',
  'TARGET_NOT_FOUND',
  'TARGET_REQUIRED',
  'TARGET_DISABLED',
  'INVALID_SELECTOR',
  'UNKNOWN_TOOL',
  'SEMANTIC_UNAVAILABLE',
])

const BRIDGE_ERROR_MESSAGES: Record<string, string> = {
  FORBIDDEN: '小程序无权调用这个工具',
}

const errorMessageFor = (code: string, error: unknown): string => {
  if (error instanceof WebMcpToolError) {
    return error.message
  }
  if (BRIDGE_ERROR_MESSAGES[code]) {
    return BRIDGE_ERROR_MESSAGES[code]
  }
  if (BRIDGE_ERROR_CODES.has(code)) {
    return bridgeMessage(code)
  }
  if (error instanceof Error && error.message && error.message !== code) {
    if (/^[A-Z][A-Z0-9_]{1,40}$/.test(error.message)) {
      return bridgeMessage(error.message)
    }
    return error.message
  }
  return bridgeMessage(code)
}

const markUntrusted = (value: unknown): unknown =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? { untrusted: true, ...(value as Record<string, unknown>) }
    : { untrusted: true, result: value }

/**
 * 统一执行器：AI 工具循环与小程序 iframe FDE2E_WEBMCP.call 共用。
 * 当来源为 iframe（`options.iframe === true` 或 withToolOrigin('miniapp')->getToolOrigin()==='miniapp'）
 * 时，iframeCallable=false 的工具一律拒绝（FORBIDDEN），避免不可信页面越权调用
 * miniapp_* / session_* / someevents_publish。
 */
export const executeTool = async (
  name: string,
  args: Record<string, unknown> = {},
  options: { iframe?: boolean } = {}
): Promise<WebMcpToolOutcome> => {
  const entry = typeof name === 'string' ? tools.get(name) : undefined
  if (!entry) {
    const message = bridgeMessage('UNKNOWN_TOOL')
    return {
      ok: false,
      text: JSON.stringify({ error: 'UNKNOWN_TOOL', message }),
      error: 'UNKNOWN_TOOL',
      message,
    }
  }
  const fromIframe =
    options.iframe === true || getToolOrigin() === 'miniapp'
  if (fromIframe && !isIframeCallable(entry.tool)) {
    const message = '小程序无权调用这个工具'
    return {
      ok: false,
      text: JSON.stringify({ error: 'FORBIDDEN', message }),
      error: 'FORBIDDEN',
      message,
    }
  }
  const input =
    args !== null && typeof args === 'object' && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : {}
  try {
    const raw = await entry.tool.execute(input)
    const source = entry.tool.source ?? inferSource(entry.tool.name)
    let value: unknown = raw
    if (typeof raw === 'string') {
      // trade_* / someevents_* 等工具直接返回 JSON 字符串：解析后统一裁剪并重新序列化，
      // 避免把 JSON 文本再当成字符串二次编码。
      try {
        value = JSON.parse(raw) as unknown
      } catch {
        value = raw
      }
    }
    if (source === 'html' || source === 'app' || entry.tool.markUntrusted === true) {
      value = markUntrusted(value)
    }
    const clamped = clampToolResult(value)
    let parsed: unknown = value
    if (clamped.truncated) {
      try {
        parsed = JSON.parse(clamped.text) as unknown
      } catch {
        parsed = value
      }
    }
    return {
      ok: true,
      text: clamped.text,
      value: parsed,
      ...(clamped.truncated ? { truncated: true } : {}),
    }
  } catch (error) {
    const code = errorCodeFromUnknown(error)
    const message = errorMessageFor(code, error)
    const payload: Record<string, unknown> = { error: code, message }
    if (error instanceof WebMcpToolError && error.details) {
      Object.assign(payload, error.details)
    }
    let text: string
    try {
      text = JSON.stringify(payload)
    } catch {
      text = JSON.stringify({ error: code, message })
    }
    const clamped = clampToolResult(JSON.parse(text) as unknown)
    return {
      ok: false,
      text: clamped.text,
      error: code,
      message,
      ...(clamped.truncated ? { truncated: true } : {}),
    }
  }
}

// ---------------------------------------------------------------------------
// 兼容垫片：document.modelContext
// ---------------------------------------------------------------------------

type ModelContextLike = {
  registerTool: (
    tool: WebMcpTool | Record<string, unknown>,
    options?: { signal?: AbortSignal }
  ) => unknown
  getTools?: () => unknown
  executeTool?: (name: string, args?: Record<string, unknown>) => Promise<unknown>
}

const createShim = (): ModelContextLike => ({
  registerTool: (tool, options) => {
    const candidate = tool as WebMcpTool
    if (typeof candidate.execute !== 'function') {
      throw new TypeError('tool.execute must be a function')
    }
    return registerTool(candidate, options?.signal ? { signal: options.signal } : {})
  },
  getTools: () => getRegisteredTools(),
  executeTool: async (name, args) => {
    const outcome = await executeTool(name, args ?? {})
    if (!outcome.ok) {
      throw new Error(outcome.error ? `${outcome.error}: ${outcome.message ?? ''}` : 'TOOL_ERROR')
    }
    if (outcome.value !== undefined) {
      return outcome.value
    }
    try {
      return JSON.parse(outcome.text) as unknown
    } catch {
      return outcome.text
    }
  },
})

/** 无原生 modelContext 时安装兼容垫片；返回当前 document.modelContext（原生或垫片） */
export const ensureModelContext = (): ModelContextLike | null => {
  if (typeof document === 'undefined') {
    return null
  }
  const doc = document as unknown as { modelContext?: ModelContextLike }
  if (doc.modelContext && typeof doc.modelContext.registerTool === 'function') {
    return doc.modelContext
  }
  const shim = createShim()
  try {
    Object.defineProperty(document, 'modelContext', {
      value: shim,
      configurable: true,
      writable: true,
    })
  } catch {
    try {
      doc.modelContext = shim
    } catch {
      return null
    }
  }
  notify()
  return shim
}

// 模块加载即安装/识别 modelContext（浏览器环境）
if (typeof document !== 'undefined') {
  ensureModelContext()
}
