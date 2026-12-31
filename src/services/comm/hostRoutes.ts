/**
 * 本地子域自定义路由（`hostRoutes` store，DB v15（v14 建表），**按账号隔离**）与通用 `/*` 分发器：
 * - 记录 `{key:"<accountId>|<METHOD> <path>", accountId, method, path, status, headers, body, createdAt, updatedAt}`；
 * - 注册 `registerHostHandler('/*')` 兜底分发器（`/goods/` 优先：matchHandler 跳过 root `/*`，先精确/前缀）；
 * - 分发时按请求上下文 `ctx.accountId`（comm 连接账号 / host.request 所属账号）**只服务本人路由**，
 *   其它账号或未登录 → 404；命中返回静态 JSON（CORS `access-control-allow-origin: *`、`vary: Origin`、
 *   `cache-control: no-store`，不读/不发 cookie）；未命中 404 `{error:'NOT_FOUND'}`；
 * - 校验：path 以 `/` 开头、严格安全字符集（无 `//`、`%`、`\\`、空白、非 ASCII、`..`、`?`、`#`、控制字符，≤256；
 *   保留前缀 `/goods`/`/goods/...` 由内置商品处理器占用，拒绝）；method ∈ GET/POST/OPTIONS；
 *   status 100..599 整数；headers 自定义仅允许安全非保留头（拒绝 CR/LF/控制字符/非法头名，不可覆盖
 *   `access-control-*`/`vary`/`cache-control`/`content-type`/`set-cookie`/CSP/XFO 等）；body JSON ≤64KB。
 */
import type { LocalHostRouteRecord, HostRouteMethod } from '../chat/schema.js'
import {
  hasHostHandler,
  invokeHostHandler,
  registerHostHandler,
  type HostRequest,
  type HostResponse,
} from './client.js'
import {
  commAccountId,
  localDeleteHostRoute,
  localGetHostRoute,
  localListHostRoutes,
  localPutHostRoute,
} from './commDb.js'

export const HOST_ROUTE_METHODS: readonly HostRouteMethod[] = ['GET', 'POST', 'OPTIONS']
export const HOST_ROUTE_MAX_PATH_LENGTH = 256
export const HOST_ROUTE_MAX_BODY_BYTES = 64 * 1024
/** host_invoke 请求体上限（与网关 1MiB 请求体上限一致；路由静态 body 仍受 64KB 约束） */
export const HOST_INVOKE_MAX_BODY_BYTES = 1024 * 1024
export const HOST_ROUTE_MAX_HEADERS = 32
export const HOST_ROUTE_MAX_HEADER_NAME_LENGTH = 128
export const HOST_ROUTE_MAX_HEADER_VALUE_LENGTH = 4096

const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'Content-Type',
  vary: 'Origin',
  'cache-control': 'no-store',
}

const hostJsonHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
  'content-type': 'application/json; charset=utf-8',
  ...CORS_HEADERS,
  ...extra,
})

const hostJson = (status: number, body: unknown, extra: Record<string, string> = {}): HostResponse => ({
  status,
  headers: hostJsonHeaders(extra),
  body,
})

export class HostRouteError extends Error {
  readonly code: string
  constructor(message: string, code = 'E_VALIDATION') {
    super(message)
    this.name = 'HostRouteError'
    this.code = code
  }
}

/** 路径允许的 ASCII 字符集：字母数字与 `-._~/$`（无 `%`、反斜杠、空白、非 ASCII） */
const PATH_CHARSET_PATTERN = /^[A-Za-z0-9\-._~/$]+$/
/** RFC 7230 token（header 名） */
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

/** 自定义响应头不可覆盖的保留名（CORS 语义 + 安全头 + 响应控制头） */
const RESERVED_HEADER_NAMES = new Set([
  'access-control-allow-origin',
  'access-control-allow-methods',
  'access-control-allow-headers',
  'access-control-allow-credentials',
  'access-control-expose-headers',
  'access-control-max-age',
  'access-control-request-method',
  'access-control-request-headers',
  'vary',
  'cache-control',
  'content-type',
  'content-length',
  'content-encoding',
  'content-disposition',
  'set-cookie',
  'cookie',
  'strict-transport-security',
  'content-security-policy',
  'content-security-policy-report-only',
  'x-frame-options',
  'x-content-type-options',
  'referrer-policy',
  'permissions-policy',
  'cross-origin-opener-policy',
  'cross-origin-embedder-policy',
  'cross-origin-resource-policy',
  'location',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'proxy-connection',
  'www-authenticate',
  'server',
  'date',
])

const hasControlChars = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) {
      return true
    }
  }
  return false
}

/**
 * 校验路径（严格）：以 `/` 开头；≤256；无空白/尾空格；无 `..`/`?`/`#`/`//`/`%`/`\`/控制字符；仅 ASCII 安全字符。
 */
export const validateHostRoutePath = (value: unknown): string => {
  if (typeof value !== 'string' || value.length === 0) {
    throw new HostRouteError('path 必须是非空字符串')
  }
  if (!value.startsWith('/')) {
    throw new HostRouteError('path 必须以 / 开头')
  }
  if (value.length > HOST_ROUTE_MAX_PATH_LENGTH) {
    throw new HostRouteError(`path 长度不能超过 ${HOST_ROUTE_MAX_PATH_LENGTH}`)
  }
  if (hasControlChars(value)) {
    throw new HostRouteError('path 不得包含控制字符')
  }
  if (value !== value.trim() || /\s/.test(value)) {
    throw new HostRouteError('path 不得包含空白或尾随空格')
  }
  if (value.includes('..') || value.includes('?') || value.includes('#')) {
    throw new HostRouteError('path 不得包含 ..、? 或 #')
  }
  if (value.includes('//')) {
    throw new HostRouteError('path 不得包含空段（//）')
  }
  if (value.includes('%')) {
    throw new HostRouteError('path 不得包含编码字符（%）')
  }
  if (value.includes('\\')) {
    throw new HostRouteError('path 不得包含反斜杠')
  }
  if (!PATH_CHARSET_PATTERN.test(value)) {
    throw new HostRouteError('path 只允许 ASCII 字母数字与 - . _ ~ / $')
  }
  return value
}

/** 校验保留前缀：`/goods`、`/goods/...` 由内置商品处理器占用，禁止自定义路由覆盖（P2-5） */
export const validateHostRouteNotReserved = (path: string): void => {
  if (path === '/goods' || path.startsWith('/goods/')) {
    throw new HostRouteError('path 前缀 /goods 由内置商品处理器占用，不能自定义覆盖（可用 /goods 之外的前缀）')
  }
}

/** 校验 method：白名单 GET/POST/OPTIONS */
export const validateHostRouteMethod = (value: unknown): HostRouteMethod => {
  if (typeof value !== 'string') {
    throw new HostRouteError('method 必须是字符串')
  }
  const upper = value.trim().toUpperCase()
  if (!HOST_ROUTE_METHODS.includes(upper as HostRouteMethod)) {
    throw new HostRouteError(`method 必须是 ${HOST_ROUTE_METHODS.join('/')} 之一`)
  }
  return upper as HostRouteMethod
}

export const validateHostRouteStatus = (value: unknown): number => {
  if (value === undefined || value === null) {
    return 200
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new HostRouteError('status 必须是整数')
  }
  if (value < 100 || value > 599) {
    throw new HostRouteError('status 必须在 100..599 之间')
  }
  return value
}

export const validateHostRouteHeaders = (value: unknown): Record<string, string> => {
  if (value === undefined || value === null) {
    return {}
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new HostRouteError('headers 必须是对象')
  }
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length > HOST_ROUTE_MAX_HEADERS) {
    throw new HostRouteError(`headers 不能超过 ${HOST_ROUTE_MAX_HEADERS} 项`)
  }
  const out: Record<string, string> = {}
  for (const [key, headerValue] of entries) {
    if (!key || key.length > HOST_ROUTE_MAX_HEADER_NAME_LENGTH || !HEADER_NAME_PATTERN.test(key)) {
      throw new HostRouteError(`headers 键不合法：${JSON.stringify(key.slice(0, 40))}`)
    }
    if (typeof headerValue !== 'string') {
      throw new HostRouteError(`headers.${key} 必须是字符串`)
    }
    if (headerValue.length > HOST_ROUTE_MAX_HEADER_VALUE_LENGTH) {
      throw new HostRouteError(`headers.${key} 过长（上限 ${HOST_ROUTE_MAX_HEADER_VALUE_LENGTH}）`)
    }
    if (hasControlChars(headerValue)) {
      throw new HostRouteError(`headers.${key} 不得包含 CR/LF 或控制字符`)
    }
    const lower = key.toLowerCase()
    if (RESERVED_HEADER_NAMES.has(lower)) {
      throw new HostRouteError(`headers.${key} 是保留头（CORS/安全/响应控制头不可覆盖）`)
    }
    out[lower] = headerValue
  }
  return out
}

/** 校验并序列化 body：必须可 JSON 序列化且 UTF-8 字节 ≤64KB（不写库） */
export const validateHostRouteBody = (value: unknown): unknown => {
  const body = value === undefined ? null : value
  let text: string
  try {
    text = JSON.stringify(body)
  } catch {
    throw new HostRouteError('body 无法序列化为 JSON')
  }
  if (typeof text !== 'string') {
    throw new HostRouteError('body 无法序列化为 JSON')
  }
  if (new TextEncoder().encode(text).length > HOST_ROUTE_MAX_BODY_BYTES) {
    throw new HostRouteError(`body 序列化后不能超过 ${HOST_ROUTE_MAX_BODY_BYTES} 字节（64KB）`)
  }
  return body
}

export const hostRouteKey = (method: string, path: string): string => `${method.toUpperCase()} ${path}`

export type HostRouteInput = {
  method: unknown
  path: unknown
  status?: unknown
  headers?: unknown
  body?: unknown
}

/** 校验输入并组装记录（不写库；path 含保留前缀校验） */
export const buildHostRouteRecord = (
  input: HostRouteInput,
  accountId: string,
  existing?: LocalHostRouteRecord
): LocalHostRouteRecord => {
  const method = validateHostRouteMethod(input.method)
  const path = validateHostRoutePath(input.path)
  validateHostRouteNotReserved(path)
  const status = validateHostRouteStatus(input.status)
  const headers = validateHostRouteHeaders(input.headers)
  const body = validateHostRouteBody(input.body)
  const logicalKey = hostRouteKey(method, path)
  const now = new Date().toISOString()
  return {
    key: `${accountId}|${logicalKey}`,
    accountId,
    method,
    path,
    status,
    headers,
    body,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
}

/** host_route_set：校验 + upsert 当前账号的本地 hostRoutes（校验失败抛 HostRouteError，不写库） */
export const setHostRoute = async (input: HostRouteInput): Promise<LocalHostRouteRecord> => {
  const accountId = commAccountId()
  if (!accountId) {
    throw new HostRouteError('请先登录 FDE2E 账号', 'UNAUTHENTICATED')
  }
  const method = validateHostRouteMethod(input.method)
  const path = validateHostRoutePath(input.path)
  validateHostRouteNotReserved(path)
  const logicalKey = hostRouteKey(method, path)
  const existing = await localGetHostRoute(logicalKey, accountId)
  const record = buildHostRouteRecord(input, accountId, existing)
  await localPutHostRoute(record)
  return record
}

/** host_route_delete：幂等删除当前账号路由（返回是否删除） */
export const deleteHostRoute = async (
  method: unknown,
  path: unknown
): Promise<{ ok: true; deleted: boolean; key: string }> => {
  const accountId = commAccountId()
  if (!accountId) {
    throw new HostRouteError('请先登录 FDE2E 账号', 'UNAUTHENTICATED')
  }
  const m = validateHostRouteMethod(method)
  const p = validateHostRoutePath(path)
  const key = hostRouteKey(m, p)
  const deleted = await localDeleteHostRoute(key, accountId)
  return { ok: true, deleted, key }
}

export const listHostRoutes = async (): Promise<LocalHostRouteRecord[]> => await localListHostRoutes()

/** 内置 `/goods/` 处理器路由清单（供 host_routes_list 展示） */
export const BUILTIN_HOST_ROUTES = [
  { method: 'GET', path: '/goods', builtin: true, description: '商品列表（仅 active；精确 /goods 同 /goods/）' },
  { method: 'GET', path: '/goods/', builtin: true, description: '商品列表（仅 active）' },
  { method: 'GET', path: '/goods/{id}', builtin: true, description: '商品详情' },
  { method: 'POST', path: '/goods/{id}/orders', builtin: true, description: '创建订单' },
  { method: 'OPTIONS', path: '/goods/*', builtin: true, description: 'CORS 预检（204）' },
] as const

const staticHeaders = (record: Pick<LocalHostRouteRecord, 'headers'>): Record<string, string> => {
  const merged: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    ...CORS_HEADERS,
  }
  for (const [key, value] of Object.entries(record.headers ?? {})) {
    const lower = key.toLowerCase()
    if (RESERVED_HEADER_NAMES.has(lower)) {
      // 旧数据/非法数据防线：保留头仍不可覆盖
      continue
    }
    merged[lower] = value
  }
  return merged
}

/**
 * 通用 `/*` 分发器（host gateway 处理器）：按请求上下文账号 `ctx.accountId` 只服务本人路由；
 * 命中返回静态响应（CORS 无 cookie）；未命中/非本人 → 404 `{error:'NOT_FOUND'}`。
 * 注意：委托调用时 ctx.accountId 是 comm 连接/请求所属账号，必须与记录 accountId 一致。
 */
export const handleHostRouteRequest = async (
  req: HostRequest,
  ctx: { accountId: string }
): Promise<HostResponse> => {
  if (!ctx.accountId) {
    return hostJson(404, { error: 'NOT_FOUND' })
  }
  const method = typeof req.method === 'string' ? req.method.toUpperCase() : 'GET'
  const path = req.path
  // 仅接受规范路径（防止 trim/编码绕过错配）
  let normalizedPath: string
  try {
    normalizedPath = validateHostRoutePath(path)
  } catch {
    return hostJson(404, { error: 'NOT_FOUND' })
  }
  const record = await localGetHostRoute(hostRouteKey(method, normalizedPath), ctx.accountId)
  if (!record || record.accountId !== ctx.accountId) {
    return hostJson(404, { error: 'NOT_FOUND' })
  }
  if (record.status === 204 || record.status === 304) {
    return { status: record.status, headers: staticHeaders(record), bodyBase64: '' }
  }
  return {
    status: record.status,
    headers: staticHeaders(record),
    body: record.body,
  }
}

let hostRouteRegistered: (() => void) | null = null

/**
 * 注册 `/*` 兜底分发器（幂等）。内置 `/goods/` 处理器注册更早且 matchHandler 跳过 root `/*` 先精确/前缀，
 * 因此 `/goods/` 永远优先。
 */
export const ensureCommHostHandlers = (): void => {
  if (hostRouteRegistered && hasHostHandler('/*')) {
    return
  }
  hostRouteRegistered = registerHostHandler('/*', async (req, ctx) => await handleHostRouteRequest(req, ctx))
}

/** 测试/探针用：注销 `/*` 分发器（重注册可控制顺序） */
export const __disposeCommHostHandlersForTest = (): void => {
  hostRouteRegistered?.()
  hostRouteRegistered = null
}

export type HostInvokeParams = {
  method?: unknown
  path: unknown
  query?: unknown
  headers?: unknown
  body?: unknown
}

/**
 * host_invoke 的本机自测：复用与 host_route_set 等价的校验（path 严格校验+保留前缀、method 白名单、
 * headers 校验、body 可序列化且 ≤1MiB 网关请求体上限；路由静态 body 仍 ≤64KB）→ 调用已注册 host 处理器
 * （走网关相同分发、不走网络）；返回 `{status, headers, body}`；未命中 404。
 */
export const invokeHostRoute = async (
  params: HostInvokeParams
): Promise<{ status: number; headers: Record<string, string>; body: unknown }> => {
  const method = validateHostRouteMethod(params.method ?? 'GET')
  // /goods* 保留前缀允许调用内置处理器（仅 host_route_set 禁止自定义覆盖）
  const path = validateHostRoutePath(params.path)
  const query = typeof params.query === 'string' ? params.query.replace(/^\?/, '') : ''
  const headers = validateHostRouteHeaders(params.headers)
  let bodyText = ''
  if (params.body !== undefined && params.body !== null) {
    try {
      bodyText = typeof params.body === 'string' ? params.body : JSON.stringify(params.body)
    } catch {
      throw new HostRouteError('body 无法序列化为 JSON')
    }
    if (typeof bodyText !== 'string') {
      throw new HostRouteError('body 无法序列化为 JSON')
    }
    if (new TextEncoder().encode(bodyText).length > HOST_INVOKE_MAX_BODY_BYTES) {
      throw new HostRouteError(`host_invoke body 不能超过 ${HOST_INVOKE_MAX_BODY_BYTES} 字节（1MiB）`)
    }
  }
  const body = bodyText ? new TextEncoder().encode(bodyText) : new Uint8Array(0)
  const response = await invokeHostHandler({
    reqId: 'host-invoke',
    method,
    path,
    query,
    headers,
    bodyBase64: '',
    body,
  })
  if (!response) {
    return { status: 404, headers: hostJsonHeaders(), body: { error: 'NOT_FOUND' } }
  }
  let parsedBody: unknown = response.body
  if (response.bodyBase64 !== undefined) {
    const binary = atob(response.bodyBase64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    const text = new TextDecoder().decode(bytes)
    try {
      parsedBody = text ? JSON.parse(text) : null
    } catch {
      parsedBody = text
    }
  } else if (typeof parsedBody === 'string') {
    try {
      parsedBody = JSON.parse(parsedBody)
    } catch {
      // keep string
    }
  }
  return {
    status: response.status,
    headers: response.headers ?? {},
    body: parsedBody ?? null,
  }
}

export { CORS_HEADERS }
