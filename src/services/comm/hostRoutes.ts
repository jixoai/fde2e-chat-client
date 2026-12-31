/**
 * 本地子域自定义路由（`hostRoutes` store，DB v14）与通用 `/*` 分发器：
 * - `hostRoutes` 记录 `{key:"<METHOD> <path>", method, path, status, headers, body, createdAt, updatedAt}`；
 * - 注册 `registerHostHandler('/*')` 作为兜底分发器（必须在 `/goods/` 之后注册，保证内置商品处理器优先）；
 * - 命中返回静态 JSON 响应（CORS `access-control-allow-origin: *`、`vary: Origin`、`cache-control: no-store`，
 *   不读/不发 cookie）；未命中返回 404 `{error:'NOT_FOUND'}`；
 * - `host_route_set` 校验：path 以 `/` 开头、不含 `..`/`?`/`#`、≤256；method ∈ GET/POST/OPTIONS；
 *   status 100..599 整数；headers 键值均为字符串；body JSON 序列化 ≤64KB（非法抛可读错误且不写库）。
 */
import type { LocalHostRouteRecord, HostRouteMethod } from '../chat/schema.js'
import { hasHostHandler, invokeHostHandler, registerHostHandler, type HostRequest, type HostResponse } from './client.js'
import {
  localDeleteHostRoute,
  localGetHostRoute,
  localListHostRoutes,
  localPutHostRoute,
} from './commDb.js'

export const HOST_ROUTE_METHODS: readonly HostRouteMethod[] = ['GET', 'POST', 'OPTIONS']
export const HOST_ROUTE_MAX_PATH_LENGTH = 256
export const HOST_ROUTE_MAX_BODY_BYTES = 64 * 1024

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

/** 校验路径：必须以 `/` 开头，不含 `..`、`?`、`#`，长度 ≤256，且不含控制字符 */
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
  if (value.includes('..') || value.includes('?') || value.includes('#')) {
    throw new HostRouteError('path 不得包含 ..、? 或 #')
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) {
      throw new HostRouteError('path 不得包含控制字符')
    }
  }
  return value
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
  const out: Record<string, string> = {}
  for (const [key, headerValue] of Object.entries(value as Record<string, unknown>)) {
    if (!key || !key.trim()) {
      throw new HostRouteError('headers 键不能为空')
    }
    if (typeof headerValue !== 'string') {
      throw new HostRouteError(`headers.${key} 必须是字符串`)
    }
    out[key.toLowerCase()] = headerValue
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

/** 校验输入并组装记录（不写库） */
export const buildHostRouteRecord = (input: HostRouteInput, existing?: LocalHostRouteRecord): LocalHostRouteRecord => {
  const method = validateHostRouteMethod(input.method)
  const path = validateHostRoutePath(input.path)
  const status = validateHostRouteStatus(input.status)
  const headers = validateHostRouteHeaders(input.headers)
  const body = validateHostRouteBody(input.body)
  const key = hostRouteKey(method, path)
  const now = new Date().toISOString()
  return {
    key,
    method,
    path,
    status,
    headers,
    body,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
}

/** host_route_set：校验 + upsert 本地 hostRoutes（校验失败抛 HostRouteError，不写库） */
export const setHostRoute = async (input: HostRouteInput): Promise<LocalHostRouteRecord> => {
  const method = validateHostRouteMethod(input.method)
  const path = validateHostRoutePath(input.path)
  const existing = await localGetHostRoute(hostRouteKey(method, path))
  const record = buildHostRouteRecord(input, existing)
  await localPutHostRoute(record)
  return record
}

/** host_route_delete：幂等删除（返回是否删除） */
export const deleteHostRoute = async (method: unknown, path: unknown): Promise<{ ok: true; deleted: boolean; key: string }> => {
  const m = validateHostRouteMethod(method)
  const p = validateHostRoutePath(path)
  const key = hostRouteKey(m, p)
  const deleted = await localDeleteHostRoute(key)
  return { ok: true, deleted, key }
}

export const listHostRoutes = async (): Promise<LocalHostRouteRecord[]> => await localListHostRoutes()

/** 内置 `/goods/` 处理器路由清单（供 host_routes_list 展示） */
export const BUILTIN_HOST_ROUTES = [
  { method: 'GET', path: '/goods/', builtin: true, description: '商品列表（仅 active）' },
  { method: 'GET', path: '/goods/{id}', builtin: true, description: '商品详情' },
  { method: 'POST', path: '/goods/{id}/orders', builtin: true, description: '创建订单' },
  { method: 'OPTIONS', path: '/goods/*', builtin: true, description: 'CORS 预检（204）' },
] as const

const normalizePath = (path: string): string => {
  const value = path.trim() || '/'
  return value.startsWith('/') ? value : `/${value}`
}

const normalizeMethod = (method: unknown): string =>
  typeof method === 'string' && method.trim() ? method.trim().toUpperCase() : 'GET'

const staticHeaders = (record: Pick<LocalHostRouteRecord, 'headers'>): Record<string, string> => {
  const merged: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    ...CORS_HEADERS,
  }
  for (const [key, value] of Object.entries(record.headers ?? {})) {
    const lower = key.toLowerCase()
    if (lower === 'access-control-allow-origin' || lower === 'vary' || lower === 'cache-control') {
      // 子域既有 CORS 语义不可被自定义路由覆盖
      continue
    }
    merged[lower] = value
  }
  return merged
}

/** 通用 `/*` 分发器：按 `(method, path)` 命中 hostRoutes 返回静态响应；未命中 404（CORS 无 cookie） */
export const handleHostRouteRequest = async (req: HostRequest): Promise<HostResponse> => {
  const method = normalizeMethod(req.method)
  const path = normalizePath(req.path)
  const record = await localGetHostRoute(hostRouteKey(method, path))
  if (!record) {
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
 * 注册 `/*` 兜底分发器（幂等）。必须在 `/goods/` 处理器注册之后调用（hostGateway 先注册 `/goods/*` 与 `/goods`），
 * 因为 comm 的 matchHandler 按注册顺序线性匹配，先注册先命中。
 */
export const ensureCommHostHandlers = (): void => {
  if (hostRouteRegistered && hasHostHandler('/*')) {
    return
  }
  hostRouteRegistered = registerHostHandler('/*', async (req) => await handleHostRouteRequest(req))
}

/** 测试/探针用：注销 `/*` 分发器（重注册可控制顺序） */
export const __disposeCommHostHandlersForTest = (): void => {
  hostRouteRegistered?.()
  hostRouteRegistered = null
}

/** host_invoke 的本机自测：调用已注册 host 处理器（不走网络）；返回 `{status, headers, body}` 或 404 */
export const invokeHostRoute = async (params: {
  method?: unknown
  path: unknown
  query?: unknown
  headers?: unknown
  body?: unknown
}): Promise<{ status: number; headers: Record<string, string>; body: unknown }> => {
  const method = normalizeMethod(params.method)
  const path = typeof params.path === 'string' ? params.path : ''
  if (!path.startsWith('/') || path.includes('..') || path.includes('?') || path.includes('#')) {
    throw new HostRouteError('path 必须以 / 开头且不得包含 ..、? 或 #')
  }
  const query = typeof params.query === 'string' ? params.query.replace(/^\?/, '') : ''
  const headers = validateHostRouteHeaders(params.headers)
  let bodyText = ''
  if (params.body !== undefined && params.body !== null) {
    try {
      bodyText = typeof params.body === 'string' ? params.body : JSON.stringify(params.body)
    } catch {
      throw new HostRouteError('body 无法序列化为 JSON')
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
