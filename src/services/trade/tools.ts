/**
 * 交易工具面（trade_*，零存储通讯 v1 契约 §4）：
 *
 * - 所有工具 `name/description/inputSchema/annotations(execute)` 注册进 WebMCP 统一注册表；
 * - execute 调 store/API 并返回 JSON 字符串（`JSON.stringify`；registry/chat 循环会裁剪到 ≤8KB）；
 * - 发起类工具（trade_initiate_transfer / trade_initiate_payment）只创建 pending 意图并调用
 *   `openConfirm` 打开全局确认图层（返回 `{needsConfirmation:true, intentId, summary}`），不完成确认；
 * - `trade_request_set_password` 只打开设置密码对话框（`{dialogOpened:true}`），不发起请求；
 * - `trade_unlock` 打开解锁对话框或若已解锁返回 `{unlocked:true}`；
 * - 不存在直接确认工具（确认只经全局图层 + 账号属性 trade_password 的 verifier 本地校验）；
 * - 商品/订单/交付全部本地（IndexedDB `chat-demo`）；转账/支付/意图/流水走 `/api/chat/points/*`；
 * - 旧的 trade key 工具（trade_register_key / trade_rotate_key）与事件工具（trade_subscribe /
 *   trade_query_subscriptions / trade_unsubscribe / trade_publish）已删除（事件工具面保留 someevents_* 本地总线）。
 */
import {
  browseSellerProducts,
  cancelIntent,
  confirmIntent,
  createOrder,
  createProduct,
  decryptOrderInput,
  deliverOrder,
  getOrder,
  getProduct,
  getUser,
  initiateTransfer,
  isTradeUnlocked,
  lookupUser,
  openSetPassword,
  openUnlock,
  readOrderDelivery,
  refreshMe,
  refreshOrders,
  refreshProducts,
  unlistProduct,
  useTradeStore,
  validateTradePassword,
  setTradePassword,
  unlockTrade,
  type TradeIntentFull,
  type TradeOrderDTO,
  type TradeProductDTO,
} from './store.js'
import {
  listTradeIntents,
  listTradeLedger,
  type TradeIntentSummary,
} from './api.js'
import { registerTool, WebMcpToolError, type WebMcpTool } from '../webmcp/registry.js'
import type { ToolExecContext } from '../webmcp/context.js'

/**
 * 工具结果安全截断（≤8KB 由 registry 统一处理；这里额外做不可信/大小保护，返回 JSON 字符串）。
 */
const json = (value: unknown): string => {
  try {
    const text = JSON.stringify(value) ?? 'null'
    return text
  } catch {
    return JSON.stringify({ error: 'RESULT_NOT_SERIALIZABLE' })
  }
}

const requireArgs = (args: Record<string, unknown>, field: string, type: 'string' | 'number'): string | number => {
  const value = args[field]
  if (type === 'string') {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new WebMcpToolError('E_VALIDATION', `${field} 必须是非空字符串`)
    }
    return value.trim()
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new WebMcpToolError('E_VALIDATION', `${field} 必须是数字`)
  }
  return value
}

const optionalString = (args: Record<string, unknown>, field: string): string | undefined => {
  const value = args[field]
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== 'string') {
    throw new WebMcpToolError('E_VALIDATION', `${field} 必须是字符串`)
  }
  return value
}

const readIntentOrThrow = async (intentId: string): Promise<TradeIntentSummary> => {
  const res = await listTradeIntents()
  const found = res.items.find((item) => item.id === intentId)
  if (!found) {
    throw new WebMcpToolError('E_NOT_FOUND', '交易意图不存在')
  }
  return found
}

/** 构造 trade_* 工具清单（注册前可用于单测/UI 展示）；每个 execute 统一返回 JSON 字符串 */
export const createTradeTools = (): TradeMcpTool[] => {
  const tools: TradeMcpTool[] = [
    {
      name: 'trade_get_me',
      source: 'trade',
      description:
        '读取当前登录账号的积分信息（GET /api/chat/points/me）：account、积分 points（balanceCents=积分余额、usedCents=已使用）以及交易密码是否已设置（账号属性 trade_password）/已验证。无服务端密钥字段。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: async () => {
        const me = await refreshMe()
        if (!me) {
          return { error: 'UNAUTHENTICATED', message: '请先登录 FDE2E 账号' }
        }
        const state = useTradeStore.getState()
        return {
          ...me,
          unlocked: isTradeUnlocked(),
          keyRegistered: state.trade?.keyRegistered === true,
        }
      },
    },
    {
      name: 'trade_lookup_user',
      source: 'trade',
      description:
        '按用户名或账号 id 前缀查询用户（GET /api/chat/users?q=）。返回候选列表 {items:[{accountId,username,displayName}],total}。',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', minLength: 1, maxLength: 64 } },
        required: ['query'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const q = requireArgs(args, 'query', 'string') as string
        return await lookupUser(q)
      },
    },
    {
      name: 'trade_get_user',
      source: 'trade',
      description:
        '查询某个用户（用户名或账号 id，精确匹配优先；GET /api/chat/users?q=）。返回 {found, user:{accountId,username,displayName}}。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 64 },
          user: { type: 'string', minLength: 1, maxLength: 64 },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const q = (optionalString(args, 'query') ?? optionalString(args, 'user') ?? '').trim()
        if (!q) {
          throw new WebMcpToolError('E_VALIDATION', '需要 query 或 user')
        }
        const user = await getUser(q)
        return { found: user !== null, ...(user ? { user } : {}) }
      },
    },
    {
      name: 'trade_request_set_password',
      source: 'trade',
      description:
        '打开设置交易密码对话框（用户输入两次密码并提交后本地生成 verifier + KEK）；不会立即发起任何请求，也不返回/接收明文密码。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false },
      execute: async () => {
        openSetPassword()
        return { dialogOpened: true }
      },
    },
    {
      name: 'trade_unlock',
      source: 'trade',
      description:
        '确保交易密码已验证（服务端账号属性 trade_password 下发的 verifier 本地校验，仅内存保留 KEK）。已验证返回 {unlocked:true}；未验证时打开验证对话框并返回 {unlocked:false, dialogOpened:true}。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: async () => {
        if (isTradeUnlocked()) {
          return { unlocked: true }
        }
        if (useTradeStore.getState().trade?.keyRegistered === false) {
          openSetPassword()
          return { unlocked: false, dialogOpened: true, mode: 'set' }
        }
        openUnlock({ reason: '请先验证交易密码' })
        return { unlocked: false, dialogOpened: true, mode: 'unlock' }
      },
    },
    {
      name: 'trade_initiate_transfer',
      source: 'trade',
      description:
        '发起一笔积分转账（POST /api/chat/points/transfers）：创建 pending 意图并打开全局确认图层（不会直接完成确认，用户需在图层输入交易密码确认）。参数 toAccountId（可用 trade_lookup_user 获取）或 to/username、amountCents（正整数积分）、可选 memo、可选 idempotencyKey。返回 {needsConfirmation:true,intentId,summary,intent}；若已有未完成交易返回 {error:"E_TRADE_ACTIVE_PENDING",message:"已有未完成交易",existingIntentId}。',
      inputSchema: {
        type: 'object',
        properties: {
          toAccountId: { type: 'string', maxLength: 128 },
          to: { type: 'string', maxLength: 64 },
          username: { type: 'string', maxLength: 64 },
          amountCents: { type: 'integer', minimum: 1, maximum: 100000000 },
          memo: { type: 'string', maxLength: 200 },
          idempotencyKey: { type: 'string', maxLength: 128 },
        },
        required: ['amountCents'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      execute: async (args, ctx: ToolExecContext) => {
        let toAccountId: string | undefined
        if (typeof args.toAccountId === 'string' && args.toAccountId.trim()) {
          toAccountId = args.toAccountId.trim()
        } else {
          const hint = optionalString(args, 'to') ?? optionalString(args, 'toUser') ?? optionalString(args, 'query') ?? optionalString(args, 'username')
          if (hint && hint.trim()) {
            const found = await getUser(hint.trim())
            if (!found) {
              return { error: 'E_USER_NOT_FOUND', message: '未找到该用户（可用 trade_lookup_user 查询 accountId）' }
            }
            toAccountId = found.accountId
          }
        }
        if (!toAccountId) {
          throw new WebMcpToolError('E_VALIDATION', 'toAccountId 必须是非空字符串')
        }
        const amountCents = requireArgs(args, 'amountCents', 'number') as number
        if (!Number.isInteger(amountCents) || amountCents < 1 || amountCents > 100000000) {
          throw new WebMcpToolError('E_VALIDATION', 'amountCents 必须是 1..100000000 的整数')
        }
        const memo = optionalString(args, 'memo')
        const idempotencyKey = optionalString(args, 'idempotencyKey')
        const result = await initiateTransfer({
          toAccountId,
          amountCents,
          ...(memo ? { memo } : {}),
          ...(idempotencyKey ? { idempotencyKey } : {}),
          source: ctx.origin === 'miniapp' ? 'miniapp' : 'tool',
        })
        if (!result.ok) {
          return {
            error: result.code ?? 'TRADE_ERROR',
            message: result.error,
            ...(result.existingIntentId ? { existingIntentId: result.existingIntentId } : {}),
          }
        }
        return {
          needsConfirmation: true,
          intentId: result.intent.id,
          summary: result.summary,
          intent: {
            id: result.intent.id,
            kind: result.intent.kind,
            status: result.intent.status,
            amountCents: result.intent.amountCents,
            toAccountId: result.intent.toAccountId,
            toUsername: result.intent.toUsername,
            toDisplayName: result.intent.toDisplayName,
            memo: result.intent.memo,
            expiresAt: result.intent.expiresAt,
          },
        }
      },
    },
    {
      name: 'trade_initiate_payment',
      source: 'trade',
      description:
        '针对商品发起购买：用商品 kemPub 加密买家输入 → POST 卖家子域 /goods/{id}/orders → 发起 points payment 意图并打开全局确认图层（不直接完成支付；用户输入交易密码确认后订单变 paid 并发 order.paid relay）。参数 productId（来自 trade_list_products 或 trade_browse_products）、buyerInput（任意 JSON 对象，会加密给卖家）、可选 sellerUsername（冷启动时本地无该商品则先拉取该卖家目录再重试）、可选 idempotencyKey。返回 {needsConfirmation:true,intentId,orderId,summary}。',
      inputSchema: {
        type: 'object',
        properties: {
          productId: { type: 'string', minLength: 1, maxLength: 128 },
          sellerUsername: { type: 'string', minLength: 1, maxLength: 64 },
          buyerInput: {},
          buyerInputCipher: { type: 'object' },
          idempotencyKey: { type: 'string', maxLength: 128 },
        },
        required: ['productId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      execute: async (args, ctx: ToolExecContext) => {
        const productId = requireArgs(args, 'productId', 'string') as string
        let product = await getProduct(productId)
        if (!product) {
          // 冷启动：商品在本机目录/内存里还没有。带上 sellerUsername 时先拉一次卖家目录再重试。
          const sellerUsername = optionalString(args, 'sellerUsername')?.trim()
          if (sellerUsername) {
            const browsed = await browseSellerProducts(sellerUsername)
            if (browsed.ok) {
              product = await getProduct(productId)
            }
          }
        }
        if (!product) {
          return { error: 'E_NOT_FOUND', message: '商品不存在' }
        }
        if (product.status !== 'active') {
          return { error: 'E_PRODUCT_UNAVAILABLE', message: '商品已下架' }
        }
        const idempotencyKey = optionalString(args, 'idempotencyKey')
        let buyerInput: unknown = args.buyerInput ?? {}
        if (typeof buyerInput === 'string') {
          try {
            buyerInput = JSON.parse(buyerInput) as unknown
          } catch {
            buyerInput = { text: buyerInput }
          }
        }
        const result = await createOrder(product, buyerInput, {
          ...(idempotencyKey ? { idempotencyKey } : {}),
          source: ctx.origin === 'miniapp' ? 'miniapp' : 'tool',
          ...(args.buyerInputCipher && typeof args.buyerInputCipher === 'object' ? { buyerInputCipher: args.buyerInputCipher } : {}),
        })
        if (!result.ok) {
          return {
            error: result.code ?? 'TRADE_ERROR',
            message: result.error,
            ...(result.existingIntentId ? { existingIntentId: result.existingIntentId } : {}),
          }
        }
        return {
          needsConfirmation: true,
          intentId: result.intent.id,
          orderId: result.order.id,
          summary: result.summary,
          order: {
            id: result.order.id,
            productId: result.order.productId,
            productName: result.order.productName,
            priceCents: result.order.priceCents,
            status: result.order.status,
          },
        }
      },
    },
    {
      name: 'trade_cancel_intent',
      source: 'trade',
      description: '取消本人发起的 pending 意图（POST /api/chat/points/transfers/{id}/cancel；仅发起方）。参数 intentId。',
      inputSchema: {
        type: 'object',
        properties: { intentId: { type: 'string', minLength: 1, maxLength: 128 } },
        required: ['intentId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      execute: async (args) => {
        const intentId = requireArgs(args, 'intentId', 'string') as string
        const result = await cancelIntent(intentId)
        return result.ok
          ? { ok: true, intentId, status: 'cancelled' }
          : { error: 'CANCEL_FAILED', message: result.error ?? '取消失败' }
      },
    },
    {
      name: 'trade_list_intents',
      source: 'trade',
      description:
        '列出本人 pending 交易意图（GET /api/chat/points/intents）。返回 {items:[intent...]}（内存 pending，过期/重启即丢）。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: async () => {
        return await listTradeIntents()
      },
    },
    {
      name: 'trade_get_intent',
      source: 'trade',
      description: '读取单条 pending 交易意图（GET /api/chat/points/intents 列表中查找）。返回 {intent}。',
      inputSchema: {
        type: 'object',
        properties: { intentId: { type: 'string', minLength: 1, maxLength: 128 } },
        required: ['intentId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const intentId = requireArgs(args, 'intentId', 'string') as string
        return { intent: await readIntentOrThrow(intentId) }
      },
    },
    {
      name: 'trade_list_ledger',
      source: 'trade',
      description:
        '列出本人积分流水（GET /api/chat/points/ledger，desc）。可选 limit（≤100）、cursor。返回 {items:[{id,deltaCents,balanceAfterCents,counterpartyAccountId,counterpartyUsername,reason,refId,memo,createdAt}],total,nextCursor?}。',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 100 },
          cursor: { type: 'string' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const limit = typeof args.limit === 'number' && Number.isFinite(args.limit)
          ? Math.min(100, Math.max(1, Math.floor(args.limit)))
          : 50
        const cursor = optionalString(args, 'cursor')
        return await listTradeLedger({ limit, ...(cursor ? { cursor } : {}) })
      },
    },
    {
      name: 'trade_list_products',
      source: 'trade',
      description:
        '列出本机商品（本地 IndexedDB，含本人 unlisted 商品；默认只列 active，includeMine=true 包含全部）。可选 q 名称/描述过滤、seller（按 username 浏览该卖家子域 /goods/）。返回 {items:[{id,sellerAccountId,sellerUsername,sellerDisplayName,name,description,priceCents,inputSchema,publicKeyEnc,sellerOnline,status,createdAt}], total, market?}。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', maxLength: 100 },
          q: { type: 'string', maxLength: 100 },
          includeMine: { type: 'boolean' },
          seller: { type: 'string', maxLength: 64 },
          refresh: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const q = (optionalString(args, 'query') ?? optionalString(args, 'q') ?? '').trim()
        const includeMine = args.includeMine === true
        const seller = (optionalString(args, 'seller') ?? '').trim()
        await refreshProducts()
        if (seller) {
          const browsed = await browseSellerProducts(seller)
          if (!browsed.ok) {
            return { error: browsed.code ?? 'E_SELLER_OFFLINE', message: browsed.error, items: [], total: 0 }
          }
          const items = browsed.items.filter((item) =>
            q ? item.name.includes(q) || item.description.includes(q) : true
          )
          return {
            items,
            total: items.length,
            market: { seller: browsed.username, sellerOnline: browsed.sellerOnline },
          }
        }
        const state = useTradeStore.getState()
        const local = state.products
          .filter((item) => (includeMine ? true : item.status === 'active'))
          .filter((item) => (q ? item.name.includes(q) || item.description.includes(q) : true))
        const market = !includeMine ? state.marketProducts : []
        const items = [...local, ...market]
        return { items, total: items.length }
      },
    },
    {
      name: 'trade_browse_products',
      source: 'trade',
      description:
        '浏览任意卖家的子域商品（GET {USER_HOST_TEMPLATE}/goods/，跨源 CORS）：参数 username（卖家用户名）。卖家不在线/子域 503 返回 {error:"E_SELLER_OFFLINE",message:"商家不在线"}。返回 {items:[{id,sellerAccountId,sellerUsername,sellerDisplayName,name,description,priceCents,inputSchema,publicKeyEnc,createdAt}],total,sellerOnline}。',
      inputSchema: {
        type: 'object',
        properties: { username: { type: 'string', minLength: 1, maxLength: 64 } },
        required: ['username'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const username = requireArgs(args, 'username', 'string') as string
        const browsed = await browseSellerProducts(username)
        if (!browsed.ok) {
          return { error: browsed.code ?? 'E_SELLER_OFFLINE', message: browsed.error, items: [], total: 0 }
        }
        return {
          items: browsed.items,
          total: browsed.items.length,
          sellerOnline: browsed.sellerOnline,
        }
      },
    },
    {
      name: 'trade_get_product',
      source: 'trade',
      description: '读取单个商品详情（本地商品或已浏览的卖家子域商品）。返回 {product}。',
      inputSchema: {
        type: 'object',
        properties: { productId: { type: 'string', minLength: 1, maxLength: 128 } },
        required: ['productId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const productId = requireArgs(args, 'productId', 'string') as string
        const product = await getProduct(productId)
        return product ? { product } : { error: 'E_NOT_FOUND', message: '商品不存在' }
      },
    },
    {
      name: 'trade_create_product',
      source: 'trade',
      description:
        '卖家上架/创建商品（写入本机 IndexedDB；子域 /goods/ 由本机 host 处理器应答）：需要交易密码已验证（生成/读取商户口令密钥 kemPub）。参数 name（1..80）、priceCents（整数 1..100000000）、可选 description（≤500）、inputSchema（JSON 对象 ≤4KB）。返回 {product}。',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 80 },
          description: { type: 'string', maxLength: 500 },
          priceCents: { type: 'integer', minimum: 1, maximum: 100000000 },
          inputSchema: { type: 'object' },
        },
        required: ['name', 'priceCents'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      execute: async (args) => {
        const name = requireArgs(args, 'name', 'string') as string
        const priceCents = requireArgs(args, 'priceCents', 'number') as number
        if (!Number.isInteger(priceCents) || priceCents < 1 || priceCents > 100000000) {
          throw new WebMcpToolError('E_VALIDATION', 'priceCents 必须是 1..100000000 的整数')
        }
        const description = optionalString(args, 'description')
        const inputSchema =
          args.inputSchema !== null && typeof args.inputSchema === 'object' && !Array.isArray(args.inputSchema)
            ? (args.inputSchema as Record<string, unknown>)
            : undefined
        const result = await createProduct({
          name,
          priceCents,
          ...(description ? { description } : {}),
          ...(inputSchema ? { inputSchema } : {}),
        })
        if (!result.ok) {
          return { error: result.error === '请先验证交易密码' ? 'TRADE_LOCKED' : 'CREATE_PRODUCT_FAILED', message: result.error ?? '上架失败' }
        }
        return { product: result.product }
      },
    },
    {
      name: 'trade_unlist_product',
      source: 'trade',
      description: '下架自己的商品（本地 status=unlisted，不删除；重新上架用 trade_list_products 后 UI）。参数 productId。返回 {product}。',
      inputSchema: {
        type: 'object',
        properties: { productId: { type: 'string', minLength: 1, maxLength: 128 } },
        required: ['productId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      execute: async (args) => {
        const productId = requireArgs(args, 'productId', 'string') as string
        const result = await unlistProduct(productId)
        return result.ok
          ? { product: result.product }
          : { error: 'UNLIST_FAILED', message: result.error ?? '下架失败' }
      },
    },
    {
      name: 'trade_list_orders',
      source: 'trade',
      description: '列出本机订单（本地 IndexedDB orders；role=all|buyer|seller，默认 all）。返回 {items:[order...]}。',
      inputSchema: {
        type: 'object',
        properties: { role: { type: 'string', enum: ['all', 'buyer', 'seller'] } },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const roleRaw = optionalString(args, 'role')
        const role = roleRaw === 'buyer' || roleRaw === 'seller' ? roleRaw : 'all'
        await refreshOrders(role)
        const all = useTradeStore.getState().orders
        const items =
          role === 'all' ? all : all.filter((order) => order.role === role)
        return { items }
      },
    },
    {
      name: 'trade_get_order',
      source: 'trade',
      description: '读取单个本地订单详情。返回 {order}。',
      inputSchema: {
        type: 'object',
        properties: { orderId: { type: 'string', minLength: 1, maxLength: 128 } },
        required: ['orderId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const orderId = requireArgs(args, 'orderId', 'string') as string
        const order = await getOrder(orderId)
        return order ? { order } : { error: 'E_NOT_FOUND', message: '订单不存在' }
      },
    },
    {
      name: 'trade_order_decrypt',
      source: 'trade',
      description:
        '卖家解密订单的买家输入密文（buyerInputCipher，用本地商户口令私钥）。需要交易密码已验证；未验证时打开验证对话框并返回 {error:"TRADE_LOCKED"}。参数 orderId。返回 {orderId, data}（data 为原买家输入 JSON）。',
      inputSchema: {
        type: 'object',
        properties: { orderId: { type: 'string', minLength: 1, maxLength: 128 } },
        required: ['orderId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const orderId = requireArgs(args, 'orderId', 'string') as string
        const order = await getOrder(orderId)
        if (!order) {
          return { error: 'E_NOT_FOUND', message: '订单不存在' }
        }
        const result = await decryptOrderInput(order)
        if (!result.ok) {
          return {
            ...(result.locked ? { error: 'TRADE_LOCKED', dialogOpened: true } : { error: 'DECRYPT_FAILED' }),
            message: result.error,
          }
        }
        return { orderId: result.orderId, data: result.data }
      },
    },
    {
      name: 'trade_order_deliver',
      source: 'trade',
      description:
        '卖家发货：用订单里的 buyerKemPub 加密 deliveryPayload 并标记订单 delivered，同时经 relay 发 order.deliver 给买家（离线时本地保留，提示买家不在线）。需要已验证交易密码；未验证返回 {error:"TRADE_LOCKED"} 并打开验证对话框。参数 orderId、deliveryPayload（任意 JSON 对象）。返回 {order, deliveredAt}。',
      inputSchema: {
        type: 'object',
        properties: {
          orderId: { type: 'string', minLength: 1, maxLength: 128 },
          deliveryPayload: {},
          payload: {},
          idempotencyKey: { type: 'string', maxLength: 128 },
        },
        required: ['orderId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      execute: async (args) => {
        const orderId = requireArgs(args, 'orderId', 'string') as string
        const order = await getOrder(orderId)
        if (!order) {
          return { error: 'E_NOT_FOUND', message: '订单不存在' }
        }
        const deliveryPayload = args.deliveryPayload ?? args.payload ?? {}
        const result = await deliverOrder(order, deliveryPayload)
        if (!result.ok) {
          return {
            ...(result.locked ? { error: 'TRADE_LOCKED', dialogOpened: true } : { error: 'DELIVER_FAILED' }),
            message: result.error,
          }
        }
        return {
          order: result.order,
          deliveredAt: result.order.deliveredAt ?? null,
        }
      },
    },
    {
      name: 'trade_order_read_delivery',
      source: 'trade',
      description:
        '买家读取并解密本地订单的交付内容（deliveryCipher，用订单临时私钥）。需要已验证交易密码；未验证返回 {error:"TRADE_LOCKED"} 并打开验证对话框。参数 orderId。返回 {orderId, data}。',
      inputSchema: {
        type: 'object',
        properties: { orderId: { type: 'string', minLength: 1, maxLength: 128 } },
        required: ['orderId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const orderId = requireArgs(args, 'orderId', 'string') as string
        const result = await readOrderDelivery(orderId)
        if (!result.ok) {
          return {
            ...(result.locked ? { error: 'TRADE_LOCKED', dialogOpened: true } : { error: 'READ_DELIVERY_FAILED' }),
            message: result.error,
          }
        }
        return { orderId: result.orderId, data: result.data }
      },
    },
  ]
  // 契约要求工具 execute 返回 JSON 字符串（registry 统一裁剪到 ≤8KB）
  return tools.map((tool) => ({
    ...tool,
    execute: async (args: Record<string, unknown>, ctx: ToolExecContext) => json(await tool.execute(args, ctx)),
  }))
}

type TradeMcpTool = WebMcpTool & {
  name: string
  source: 'trade'
}

let registered = false

/** 注册全部 trade_* 工具到 WebMCP 注册表（幂等；小程序/工具列表可从注册表读取） */
export const registerTradeTools = (): void => {
  if (registered) {
    return
  }
  registered = true
  for (const tool of createTradeTools()) {
    registerTool(tool)
  }
}

/** 供测试/UI 查看工具名清单 */
export const TRADE_TOOL_NAMES = [
  'trade_get_me',
  'trade_lookup_user',
  'trade_get_user',
  'trade_request_set_password',
  'trade_unlock',
  'trade_initiate_transfer',
  'trade_initiate_payment',
  'trade_cancel_intent',
  'trade_list_intents',
  'trade_get_intent',
  'trade_list_ledger',
  'trade_list_products',
  'trade_browse_products',
  'trade_get_product',
  'trade_create_product',
  'trade_unlist_product',
  'trade_list_orders',
  'trade_get_order',
  'trade_order_decrypt',
  'trade_order_deliver',
  'trade_order_read_delivery',
] as const

export type TradeToolName = (typeof TRADE_TOOL_NAMES)[number]

export type { TradeIntentFull, TradeOrderDTO, TradeProductDTO }
export { confirmIntent, setTradePassword, unlockTrade, validateTradePassword }

// 模块加载即注册 trade_* 工具（幂等；ui/小程序/AI 共用同一注册表）
registerTradeTools()
