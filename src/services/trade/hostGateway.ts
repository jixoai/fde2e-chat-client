/**
 * 用户子域 host gateway 处理器（零存储通讯 v1 契约 §4/§6）：
 *
 * - URL 模板 `__USER_HOST_TEMPLATE__`（env USER_HOST_TEMPLATE，默认 `https://{username}.user.chat.fde2e.com`）
 *   生成卖家子域：`{username}` 替换；`userHostUrl(username, path)`；
 * - 分辨率来自 host 请求的 `X-Forwarded-Host`/`Host` 头（网关保留 Host）或当前登录账号 username；
 * - 处理器（供 `services/comm` 的 `host.request` 调用）：
 *   - `GET /goods/` → 200 `{items:[{id,name,description,priceCents,inputSchema?,publicKeyEnc?,createdAt}],total}`（只列 active）
 *   - `GET /goods/{id}` → 200 `{product:{...}}` 或 404 `{error:'NOT_FOUND'}`
 *   - `OPTIONS /goods/*` → 204 + CORS（`Access-Control-Allow-Origin: *`、`Allow-Methods: GET, POST, OPTIONS`、
 *     `Allow-Headers: Content-Type`、`Vary: Origin`）
 *   - `POST /goods/{id}/orders` → 接受买家订单帧 `{orderId, productId, buyer:{accountId,username}, buyerKemPub,
 *     buyerInputCipher, priceCents}` → 校验商品/字段 → 写入本地 orders（role='seller'，status='paid'）→
 *     201 `{order:{orderId,accepted:true}}`（商品不存在 404；校验失败 400）；
 * - 所有响应带 CORS 头（浏览器直接 fetch 卖家子域；无 cookie/credentials）。
 */
import { registerHostHandler, type HostRequest, type HostResponse } from '../comm/index.js'
import { getHiveToken, useHiveSession } from '../hive.js'
import { validatePublicKey } from './crypto.js'
import { localGetProduct, localListProducts, localPutOrder, newId } from './tradeDb.js'
import type { LocalOrderRecord, LocalProductRecord } from '../chat/schema.js'
import { emitLocalOrder } from './localEvents.js'

/** 用户子域模板（`__USER_HOST_TEMPLATE__`，默认 `https://{username}.user.chat.fde2e.com`） */
export const userHostTemplate = (): string => {
  const template = typeof __USER_HOST_TEMPLATE__ === 'string' ? __USER_HOST_TEMPLATE__.trim() : ''
  return template || 'https://{username}.user.chat.fde2e.com'
}

/** 生成卖家子域 URL：`userHostUrl('alice', '/goods/')` */
export const userHostUrl = (username: string, path = '/goods/'): string => {
  const safe = typeof username === 'string' ? username.trim().toLowerCase() : ''
  if (!safe) {
    throw new Error('username 不能为空')
  }
  const base = userHostTemplate().replace('{username}', safe).replace(/\/+$/, '')
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  return `${base}${normalizedPath}`
}

const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'Content-Type',
  vary: 'Origin',
  'cache-control': 'no-store',
}

const jsonHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({
  'content-type': 'application/json; charset=utf-8',
  ...CORS_HEADERS,
  ...extra,
})

const json = (status: number, body: unknown): HostResponse => ({
  status,
  headers: jsonHeaders(),
  body,
})

const parseBody = (req: HostRequest): unknown => {
  if (!req.body || req.body.length === 0) {
    return null
  }
  try {
    return JSON.parse(new TextDecoder().decode(req.body)) as unknown
  } catch {
    return undefined
  }
}

const publicProduct = (product: LocalProductRecord) => ({
  id: product.id,
  name: product.name,
  description: product.description,
  priceCents: product.priceCents,
  inputSchema: product.inputSchema,
  publicKeyEnc: product.kemPub,
  createdAt: product.createdAt,
})

/** 处理 `GET /goods/` */
export const handleListGoods = async (): Promise<HostResponse> => {
  const all = await localListProducts()
  const items = all.filter((item) => item.status === 'active').map(publicProduct)
  return json(200, { items, total: items.length })
}

/** 处理 `GET /goods/{id}` */
export const handleGetGoods = async (id: string): Promise<HostResponse> => {
  const product = await localGetProduct(id)
  if (!product || product.status !== 'active') {
    return json(404, { error: 'NOT_FOUND' })
  }
  return json(200, { product: publicProduct(product) })
}

/** 处理 `POST /goods/{id}/orders` */
export const handleCreateGoodsOrder = async (id: string, req: HostRequest): Promise<HostResponse> => {
  const product = await localGetProduct(id)
  if (!product || product.status !== 'active') {
    return json(404, { error: 'NOT_FOUND' })
  }
  const parsed = parseBody(req)
  if (parsed === undefined) {
    return json(400, { error: 'E_VALIDATION', message: '订单内容不是合法 JSON' })
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return json(400, { error: 'E_VALIDATION', message: '订单内容必须是 JSON 对象' })
  }
  const body = parsed as Record<string, unknown>
  const orderId = typeof body.orderId === 'string' && body.orderId.trim() ? body.orderId.trim() : newId('order')
  const buyer = body.buyer !== null && typeof body.buyer === 'object' && !Array.isArray(body.buyer)
    ? (body.buyer as Record<string, unknown>)
    : null
  const buyerAccountId = typeof buyer?.accountId === 'string' ? buyer.accountId : ''
  const buyerUsername = typeof buyer?.username === 'string' ? buyer.username : ''
  const buyerKemPub = typeof body.buyerKemPub === 'string' ? body.buyerKemPub : ''
  const buyerInputCipher = body.buyerInputCipher
  if (!buyerAccountId || !buyerKemPub) {
    return json(400, { error: 'E_VALIDATION', message: '缺少 buyer.accountId 或 buyerKemPub' })
  }
  if (!validatePublicKey(buyerKemPub, 'kem')) {
    return json(400, { error: 'E_VALIDATION', message: 'buyerKemPub 不合法' })
  }
  if (buyerInputCipher === undefined || buyerInputCipher === null) {
    return json(400, { error: 'E_VALIDATION', message: '缺少 buyerInputCipher' })
  }
  const priceCents =
    typeof body.priceCents === 'number' && Number.isFinite(body.priceCents)
      ? Math.floor(body.priceCents)
      : product.priceCents
  if (priceCents !== product.priceCents) {
    return json(400, { error: 'E_VALIDATION', message: 'priceCents 与商品价格不一致' })
  }
  const sellerAccountId =
    typeof req.headers['x-seller-account-id'] === 'string' && req.headers['x-seller-account-id']
      ? req.headers['x-seller-account-id']
      : product.sellerAccountId
  const now = new Date().toISOString()
  const order: LocalOrderRecord = {
    id: orderId,
    productId: product.id,
    productName: product.name,
    sellerAccountId: product.sellerAccountId || sellerAccountId,
    sellerUsername: product.sellerUsername,
    sellerDisplayName: product.sellerDisplayName,
    buyerAccountId,
    buyerUsername: buyerUsername || buyerAccountId,
    buyerDisplayName: buyerUsername || buyerAccountId,
    priceCents: product.priceCents,
    status: 'paid',
    role: 'seller',
    buyerKemPub,
    buyerInputCipher,
    createdAt: now,
    paidAt: now,
    deliveredAt: null,
    updatedAt: now,
  }
  await localPutOrder(order)
  emitLocalOrder(order)
  return json(201, { order: { orderId: order.id, accepted: true } })
}

/** 路由 `/goods/*`（返回 null 表示未匹配到任何 goods 路由 → 交回 comm 404） */
export const handleGoodsHostRequest = async (req: HostRequest): Promise<HostResponse | null> => {
  const path = req.path
  if (req.method === 'OPTIONS' && (path === '/goods' || path.startsWith('/goods/'))) {
    return {
      status: 204,
      headers: { ...CORS_HEADERS },
      bodyBase64: '',
    }
  }
  if (path === '/goods' || path === '/goods/') {
    if (req.method === 'GET') {
      return await handleListGoods()
    }
    return json(405, { error: 'METHOD_NOT_ALLOWED' })
  }
  const orderMatch = path.match(/^\/goods\/([^/]+)\/orders$/)
  if (orderMatch) {
    if (req.method === 'POST') {
      return await handleCreateGoodsOrder(decodeURIComponent(orderMatch[1] ?? ''), req)
    }
    return json(405, { error: 'METHOD_NOT_ALLOWED' })
  }
  const itemMatch = path.match(/^\/goods\/([^/]+)$/)
  if (itemMatch) {
    if (req.method === 'GET') {
      return await handleGetGoods(decodeURIComponent(itemMatch[1] ?? ''))
    }
    return json(405, { error: 'METHOD_NOT_ALLOWED' })
  }
  return null
}

let registered = false

/** 注册 /goods/ 到根 handler */
export const registerGoodsHostHandlers = (): (() => void) => {
  const dispose = registerHostHandler('/goods/*', async (req) => {
    const response = await handleGoodsHostRequest(req)
    if (response) {
      return response
    }
    return { status: 404, headers: jsonHeaders(), body: { error: 'NOT_FOUND' } }
  })
  const disposeRoot = registerHostHandler('/goods', async (req) => {
    const response = await handleGoodsHostRequest(req)
    if (response) {
      return response
    }
    return { status: 404, headers: jsonHeaders(), body: { error: 'NOT_FOUND' } }
  })
  return () => {
    disposeRoot()
    dispose()
  }
}

/** 幂等注册（模块加载 / 登录初始化时调用） */
export const ensureGoodsHostHandlers = (): void => {
  if (registered) {
    return
  }
  registered = true
  registerGoodsHostHandlers()
}

/** 当前登录账号的 username（host 处理器无 Host 头时按连接账号=子域账号判定） */
export const currentAccountUsername = (): string | null => {
  if (!getHiveToken()) {
    return null
  }
  return useHiveSession.getState().account?.username ?? null
}

export { CORS_HEADERS }
