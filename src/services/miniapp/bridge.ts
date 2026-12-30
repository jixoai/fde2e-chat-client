/**
 * 宿主侧 postMessage 协议解析与校验（全部输入来自 sandbox，不可信）。
 *
 * 校验消息形状、requestId 语法、JSON 可序列化性、单条消息与结果大小上限；
 * 不合法消息返回 null，由调用方丢弃并记审计（不改变 pending 请求）。
 */
import { utf8ByteLength } from './utf8.js'
import {
  MAX_BRIDGE_MESSAGE_BYTES,
  MAX_TOOL_RESULT_BYTES,
  MINIAPP_HOST_CALL_MESSAGE,
  MINIAPP_NOTICE_APP_MAX_BYTES,
  MINIAPP_NOTICE_COMMAND_MAX_BYTES,
  MINIAPP_NOTICE_KINDS,
  MINIAPP_NOTICE_MESSAGE,
  MINIAPP_NOTICE_TEXT_MAX_BYTES,
  MINIAPP_NOTICE_TITLE_MAX_BYTES,
  MINIAPP_PUSH_CHAT_MESSAGE,
  MINIAPP_READY_MESSAGE,
  MINIAPP_RESULT_MESSAGE,
  MINIAPP_SEMANTIC_MESSAGE,
  MINIAPP_WEBMCP_ARGS_MAX_BYTES,
  MINIAPP_WEBMCP_MESSAGE,
} from './runtime.js'

export type BridgeErrorCode =
  | 'HTML_APP_UNAVAILABLE'
  | 'HTML_APP_TIMEOUT'
  | 'HTML_APP_PROTOCOL'
  | 'HTML_APP_TOO_LARGE'
  | 'HTML_APP_STALE'
  | 'HTML_APP_ERROR'

export class BridgeError extends Error {
  readonly code: BridgeErrorCode

  constructor(code: BridgeErrorCode, message: string) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
  }
}

export type RuntimeAction = { name: string; description: string }

export type RuntimeAnnouncement = {
  version: number
  title: string
  actions: RuntimeAction[]
  state: unknown
  kind: 'ready' | 'semantic'
  /** 文档标识（runtime 每次文档执行生成；宿主据此忽略旧文档迟到的 ready） */
  docId?: string
}

export type ResultMessage = {
  requestId: string
  ok: boolean
  result?: unknown
  error?: string
}

export type HostCallMessage = {
  requestId: string
  name: 'chat'
  args: Record<string, unknown>
}

export type PushChatMessage = {
  requestId: string
  text: string
  system?: string
}

export type MiniAppNoticeKind = (typeof MINIAPP_NOTICE_KINDS)[number]

/** 结构化通知（iframe → host）：text 给用户看，command 给模型看且不渲染，kind 决定卡片图标 */
export type MiniAppNotice = {
  app?: string
  title: string
  text: string
  command?: string
  kind: MiniAppNoticeKind
}

export type NoticeMessage = {
  requestId: string
  notice: MiniAppNotice
  /** 默认触发模型回合；run=false 仅写卡片 */
  run: boolean
}

export type NoticeResult = {
  requestId: string
  ok: boolean
  result?: { sessionId: string; toolsCalled: number }
  error?: string
}

export type WebMcpMessage = {
  requestId: string
  op: 'listTools' | 'call'
  name?: string
  args?: Record<string, unknown>
}

export type WebMcpResultMessage = {
  requestId: string
  ok: boolean
  result?: unknown
  error?: string
  message?: string
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const WEBMCP_TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const ACTION_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/
const MAX_ACTIONS = 24

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const isSerializableAtMost = (value: unknown, maxBytes: number): boolean => {
  try {
    const text = JSON.stringify(value)
    if (typeof text !== 'string') {return false}
    return utf8ByteLength(text) <= maxBytes
  } catch {
    return false
  }
}

/** 页面→宿主消息总大小上限（以 JSON 序列化近似） */
export const isBridgeMessageSized = (value: unknown) =>
  isSerializableAtMost(value, MAX_BRIDGE_MESSAGE_BYTES)

export const parseResultMessage = (value: unknown): ResultMessage | null => {
  if (!isPlainObject(value) || value.type !== MINIAPP_RESULT_MESSAGE) {return null}
  const requestId = value.requestId
  if (typeof requestId !== 'string' || !REQUEST_ID_PATTERN.test(requestId)) {return null}
  if (typeof value.ok !== 'boolean') {return null}
  if (value.ok) {
    if (!('result' in value)) {return null}
    if (!isSerializableAtMost(value.result, MAX_BRIDGE_MESSAGE_BYTES)) {return null}
    return { requestId, ok: true, result: value.result }
  }
  const error = typeof value.error === 'string' ? value.error.slice(0, 200) : 'HTML_APP_ERROR'
  return { requestId, ok: false, error }
}

const cleanActionName = (name: string) => ACTION_NAME_PATTERN.test(name)

const parseActions = (value: unknown): RuntimeAction[] => {
  if (!Array.isArray(value)) {return []}
  const out: RuntimeAction[] = []
  for (const entry of value.slice(0, MAX_ACTIONS)) {
    if (!isPlainObject(entry) || typeof entry.name !== 'string' || !cleanActionName(entry.name)) {
      continue
    }
    const description = typeof entry.description === 'string' ? entry.description.slice(0, 200) : ''
    if (out.some((item) => item.name === entry.name)) {continue}
    out.push({ name: entry.name, description })
  }
  return out
}

export const parseAnnouncement = (value: unknown): RuntimeAnnouncement | null => {
  if (!isPlainObject(value)) {return null}
  if (value.type !== MINIAPP_READY_MESSAGE && value.type !== MINIAPP_SEMANTIC_MESSAGE) {return null}
  const version = typeof value.version === 'number' ? value.version : 0
  const title = typeof value.title === 'string' ? value.title.slice(0, 120) : ''
  const state = isSerializableAtMost(value.state, MAX_BRIDGE_MESSAGE_BYTES)
    ? value.state
    : null
  const docId = typeof value.docId === 'string' && value.docId.length > 0 && value.docId.length <= 96
    ? value.docId
    : undefined
  return {
    version,
    title,
    actions: parseActions(value.actions),
    state,
    kind: value.type === MINIAPP_READY_MESSAGE ? 'ready' : 'semantic',
    ...(docId !== undefined ? { docId } : {}),
  }
}

export const parseHostCall = (value: unknown): HostCallMessage | null => {
  if (!isPlainObject(value) || value.type !== MINIAPP_HOST_CALL_MESSAGE) {return null}
  const requestId = value.requestId
  if (typeof requestId !== 'string' || !REQUEST_ID_PATTERN.test(requestId)) {return null}
  if (value.name !== 'chat') {return null}
  if (!isPlainObject(value.args)) {return null}
  if (!isSerializableAtMost(value.args, MAX_BRIDGE_MESSAGE_BYTES)) {return null}
  return { requestId, name: 'chat', args: value.args }
}

export const parsePushChat = (value: unknown): PushChatMessage | null => {
  if (!isPlainObject(value) || value.type !== MINIAPP_PUSH_CHAT_MESSAGE) {return null}
  const requestId = typeof value.requestId === 'string' && REQUEST_ID_PATTERN.test(value.requestId)
    ? value.requestId
    : null
  if (requestId === null) {return null}
  if (typeof value.text !== 'string' || value.text.trim() === '') {return null}
  const system = typeof value.system === 'string' ? value.system.slice(0, 2000) : undefined
  return { requestId, text: value.text.slice(0, 4000), ...(system ? { system } : {}) }
}

/**
 * 解析 iframe → 宿主的结构化通知消息（fde2e:miniapp:notice）：
 *   { type, requestId, notice: { app?, title, text, command?, kind? }, options?: { run?: boolean } }
 * 校验：notice 为对象；text 非空字符串 ≤ 2048 字节；title 可选 ≤ 120 字节；command 可选 ≤ 2048 字节；
 * app 可选 ≤ 64 字节；kind ∈ info|move|result|hint|error（缺省 info）；options.run 可选布尔；
 * 整条消息 JSON ≤ 64KB。不合法返回 null（调用方丢弃并记录错误，不写入会话）。
 */
export const parseNoticeMessage = (value: unknown): NoticeMessage | null => {
  if (!isPlainObject(value) || value.type !== MINIAPP_NOTICE_MESSAGE) {return null}
  const requestId = value.requestId
  if (typeof requestId !== 'string' || !REQUEST_ID_PATTERN.test(requestId)) {return null}
  if (!isSerializableAtMost(value, MAX_BRIDGE_MESSAGE_BYTES)) {return null}
  const notice = value.notice
  if (!isPlainObject(notice)) {return null}
  if (typeof notice.text !== 'string' || notice.text.trim() === '') {return null}
  if (utf8ByteLength(notice.text) > MINIAPP_NOTICE_TEXT_MAX_BYTES) {return null}
  let title = ''
  if (notice.title !== undefined && notice.title !== null) {
    if (typeof notice.title !== 'string') {return null}
    if (utf8ByteLength(notice.title) > MINIAPP_NOTICE_TITLE_MAX_BYTES) {return null}
    title = notice.title
  }
  let command: string | undefined
  if (notice.command !== undefined && notice.command !== null) {
    if (typeof notice.command !== 'string') {return null}
    if (utf8ByteLength(notice.command) > MINIAPP_NOTICE_COMMAND_MAX_BYTES) {return null}
    if (notice.command !== '') {command = notice.command}
  }
  let app: string | undefined
  if (notice.app !== undefined && notice.app !== null) {
    if (typeof notice.app !== 'string') {return null}
    if (utf8ByteLength(notice.app) > MINIAPP_NOTICE_APP_MAX_BYTES) {return null}
    if (notice.app !== '') {app = notice.app}
  }
  let kind: MiniAppNoticeKind = 'info'
  if (notice.kind !== undefined && notice.kind !== null) {
    if (typeof notice.kind !== 'string' || !(MINIAPP_NOTICE_KINDS as readonly string[]).includes(notice.kind)) {
      return null
    }
    kind = notice.kind as MiniAppNoticeKind
  }
  let run = true
  const options = value.options
  if (options !== undefined && options !== null) {
    if (!isPlainObject(options)) {return null}
    if (options.run !== undefined && typeof options.run !== 'boolean') {return null}
    if (options.run === false) {run = false}
  }
  return {
    requestId,
    notice: {
      ...(app !== undefined ? { app } : {}),
      title,
      text: notice.text,
      ...(command !== undefined ? { command } : {}),
      kind,
    },
    run,
  }
}

/** 校验宿主 → iframe 的通知结果消息（fde2e:miniapp:notice-result） */
export const parseNoticeResult = (value: unknown): NoticeResult | null => {
  if (!isPlainObject(value) || value.type !== MINIAPP_NOTICE_MESSAGE + '-result') {return null}
  const requestId = value.requestId
  if (typeof requestId !== 'string' || !REQUEST_ID_PATTERN.test(requestId)) {return null}
  if (typeof value.ok !== 'boolean') {return null}
  if (value.ok) {
    const result = value.result
    if (!isPlainObject(result)) {return null}
    const sessionId = typeof result.sessionId === 'string' ? result.sessionId : ''
    const toolsCalled = typeof result.toolsCalled === 'number' && Number.isFinite(result.toolsCalled) && result.toolsCalled >= 0
      ? Math.floor(result.toolsCalled)
      : 0
    return { requestId, ok: true, result: { sessionId, toolsCalled } }
  }
  const error = typeof value.error === 'string' && value.error !== '' ? value.error.slice(0, 200) : 'CHAT_FAILED'
  return { requestId, ok: false, error }
}

/** 构造宿主 → iframe 的通知结果消息 */
export const buildNoticeResultMessage = (input: {
  requestId: string
  ok: boolean
  result?: { sessionId: string; toolsCalled: number }
  error?: string
}): NoticeResult | null => {
  if (typeof input.requestId !== 'string' || !REQUEST_ID_PATTERN.test(input.requestId)) {
    return null
  }
  if (input.ok) {
    const sessionId = typeof input.result?.sessionId === 'string' ? input.result.sessionId : ''
    const toolsCalled = typeof input.result?.toolsCalled === 'number' && Number.isFinite(input.result.toolsCalled) && input.result.toolsCalled >= 0
      ? Math.floor(input.result.toolsCalled)
      : 0
    return { requestId: input.requestId, ok: true, result: { sessionId, toolsCalled } }
  }
  return {
    requestId: input.requestId,
    ok: false,
    error: typeof input.error === 'string' && input.error !== '' ? input.error.slice(0, 200) : 'CHAT_FAILED',
  }
}

/**
 * 解析 iframe → 宿主的 WebMCP 调用消息（fde2e:miniapp:webmcp）：
 *   { type, requestId, op: 'listTools' } 或 { type, requestId, op: 'call', name, args }
 * 校验 requestId、工具名、args 为对象且 JSON ≤ 32KB；不合法返回 null。
 */
export const parseWebMcpMessage = (value: unknown): WebMcpMessage | null => {
  if (!isPlainObject(value) || value.type !== MINIAPP_WEBMCP_MESSAGE) {return null}
  const requestId = value.requestId
  if (typeof requestId !== 'string' || !REQUEST_ID_PATTERN.test(requestId)) {return null}
  const op = value.op
  if (op === 'listTools') {
    return { requestId, op: 'listTools' }
  }
  if (op !== 'call') {return null}
  const name = value.name
  if (typeof name !== 'string' || !WEBMCP_TOOL_NAME_PATTERN.test(name)) {return null}
  const args = value.args ?? {}
  if (!isPlainObject(args)) {return null}
  if (!isSerializableAtMost(args, MINIAPP_WEBMCP_ARGS_MAX_BYTES)) {return null}
  return { requestId, op: 'call', name, args }
}

/** 宿主 → iframe 的 WebMCP 结果消息（fde2e:miniapp:webmcp-result）；结果大小上限 64KB */
export const buildWebMcpResultMessage = (input: {
  requestId: string
  ok: boolean
  result?: unknown
  error?: string
  message?: string
}): WebMcpResultMessage | null => {
  if (typeof input.requestId !== 'string' || !REQUEST_ID_PATTERN.test(input.requestId)) {
    return null
  }
  if (input.ok) {
    if (!('result' in input)) {return null}
    if (!isSerializableAtMost(input.result, MAX_BRIDGE_MESSAGE_BYTES)) {return null}
    return { requestId: input.requestId, ok: true, result: input.result }
  }
  const error = typeof input.error === 'string' ? input.error.slice(0, 80) : 'TOOL_ERROR'
  const message = typeof input.message === 'string' ? input.message.slice(0, 400) : undefined
  return { requestId: input.requestId, ok: false, error, ...(message ? { message } : {}) }
}

/** 校验 WebMCP 结果消息是否在 64KB 以内 */
export const isWebMcpResultSized = (value: unknown): boolean =>
  isSerializableAtMost(value, MAX_BRIDGE_MESSAGE_BYTES)

/** 工具结果交给模型前的截断（8KB） */
export const clampToolResult = (value: unknown): { text: string; truncated: boolean } => {
  let text: string
  try {
    text = JSON.stringify(value) ?? String(value)
  } catch {
    text = String(value)
  }
  if (utf8ByteLength(text) <= MAX_TOOL_RESULT_BYTES) {
    return { text, truncated: false }
  }
  // 截断到上限以内（按字符累加，不切坏代理对）
  let bytes = 0
  let out = ''
  for (const char of text) {
    const size = utf8ByteLength(char)
    if (bytes + size > MAX_TOOL_RESULT_BYTES - 64) {break}
    out += char
    bytes += size
  }
  return { text: JSON.stringify({ truncated: true, partial: out }), truncated: true }
}
