/**
 * 交易工具面（trade_*，spec chat-trade-ui / miniapp-trade）：
 *
 * - 所有工具 `name/description/inputSchema/annotations(execute)` 注册进 WebMCP 统一注册表；
 * - execute 调 store/API 并返回 JSON 字符串（`JSON.stringify`；registry/chat 循环会裁剪到 ≤8KB）；
 * - 发起类工具（trade_initiate_transfer / trade_initiate_payment）只创建 pending 意图并调用
 *   `openConfirm` 打开全局确认图层（返回 `{needsConfirmation:true, intentId, summary}`），不完成确认；
 * - `trade_request_set_password` 只打开设置密码对话框（`{dialogOpened:true}`），不发起注册请求；
 * - `trade_unlock` 打开解锁对话框或若已解锁返回 `{unlocked:true}`；
 * - 不存在直接确认工具（确认只经全局图层 + 交易密码签名）；
 * - `trade_order_decrypt` / `trade_order_deliver` / `trade_order_read_delivery` 未解锁时打开解锁对话框
 *   并返回 `{error:"TRADE_LOCKED"}`；
 * - `trade_subscribe` / `trade_query_subscriptions` / `trade_unsubscribe` 与 events 服务联动；
 * - `trade_publish` 发布本人 session 主题事件。
 */
import {
  createProduct,
  createOrder,
  decryptOrderInput,
  deliverOrder,
  getOrder,
  getProduct,
  getUser,
  initiateTransfer,
  isTradeUnlocked,
  lookupUser,
  readOrderDelivery,
  refreshMe,
  refreshOrders,
  refreshProducts,
  refreshSubscriptions,
  subscribeTopic,
  unlistProduct,
  unsubscribeTopic,
  openSetPassword,
  openUnlock,
  publishSessionEvent,
  useTradeStore,
  type TradeIntentFull,
} from './store.js'
import {
  listTradeIntents,
  listTradeLedger,
  getTradeIntent,
  type TradeIntentSummary,
  type TradeOrderDTO,
  type TradeProductDTO,
} from './api.js'
import { registerTool, WebMcpToolError, type WebMcpTool } from '../webmcp/registry.js'
import type { ToolExecContext } from '../webmcp/context.js'

/**
 * 工具结果安全截断（≤8KB 由 registry 统一处理；这里额外做不可信/大小保护，返回 JSON 字符串）。
 * 工具返回对象会被 JSON.stringify；超限时 registry 返回 `{truncated:true, partial}`。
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
  const res = await getTradeIntent(intentId)
  return res.intent
}

/** 构造 trade_* 工具清单（注册前可用于单测/UI 展示）；每个 execute 统一返回 JSON 字符串 */
export const createTradeTools = (): TradeMcpTool[] => {
  const tools: TradeMcpTool[] = [
    {
      name: 'trade_get_me',
      source: 'trade',
      description: '读取当前登录账号的交易信息：account、积分 points（balanceCents 单位积分）、公钥注册状态 trade（keyRegistered/keyFingerprint/publicKeyEnc/publicKeySign）以及是否已解锁。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: async () => {
        const me = await refreshMe()
        if (!me) {
          return { error: 'UNAUTHENTICATED', message: '请先登录 FDE2E 账号' }
        }
        return {
          ...me,
          unlocked: isTradeUnlocked(),
        }
      },
    },
    {
      name: 'trade_lookup_user',
      source: 'trade',
      description: '按用户名或账号 id 查询可交易对象（GET /api/chat/trade/lookup?q=）。返回候选列表 {items:[{accountId,username,displayName,tradeReady,keyFingerprint?,publicKeyEnc?}],total}。',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', minLength: 1, maxLength: 64 } },
        required: ['query'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const q = requireArgs(args, 'query', 'string') as string
        // 兼容 query / q 两种字段名
        const result = await lookupUser(q)
        return result
      },
    },
    {
      name: 'trade_get_user',
      source: 'trade',
      description: '查询某个用户（用户名或账号 id）的交易信息：精确匹配优先；返回 {found, user:{accountId,username,displayName,tradeReady,keyFingerprint?,publicKeyEnc?}}。',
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
        '打开设置交易密码对话框（用户输入两次密码并提交后由客户端派生密钥并注册公钥）。不会立即注册公钥或产生任何请求，也不返回/接收明文密码。',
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
        '确保交易密码已解锁（仅内存保留派生私钥）。已解锁返回 {unlocked:true}；未解锁时打开解锁对话框并返回 {unlocked:false, dialogOpened:true}。',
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
        openUnlock({ reason: '交易密码未解锁，请先输入交易密码' })
        return { unlocked: false, dialogOpened: true, mode: 'unlock' }
      },
    },
    {
      name: 'trade_initiate_transfer',
      source: 'trade',
      description:
        '发起一笔积分转账：创建 pending 意图并打开全局确认图层（不会直接完成确认，用户需在图层输入交易密码签名确认）。参数 toAccountId（可用 trade_lookup_user 获取）、amountCents（正整数积分）、可选 memo、可选 idempotencyKey。返回 {needsConfirmation:true,intentId,summary,intent}；若已有未完成交易返回 {error:"E_TRADE_ACTIVE_PENDING",message:"已有未完成交易",existingIntentId}。',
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
          // 兼容模型传 to / toUser / query / username：按 lookup 精确匹配解析 accountId
          const hint = optionalString(args, 'to') ?? optionalString(args, 'toUser') ?? optionalString(args, 'query') ?? optionalString(args, 'username')
          if (hint && hint.trim()) {
            const found = await getUser(hint.trim())
            if (!found) {
              return { error: 'E_USER_NOT_FOUND', message: '未找到该用户（可用 trade_lookup_user 查询 accountId）' }
            }
            if (!found.tradeReady) {
              return { error: 'E_USER_NOT_READY', message: '对方尚未设置交易密码，暂不可交易' }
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
        // 注意：tools.ts 外层会统一 json(await tool.execute(args)) 把对象序列化为字符串；
        // 内部 return 必须返回对象而非 JSON 字符串（否则被二次编码）。见 createTradeTools 尾部包装。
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
        '针对商品发起购买（order + payment 意图）：用加密信封提交买家输入，创建 pending_payment 订单并打开全局确认图层（不直接完成支付；用户确认签名后订单变 paid 并发布 order.paid）。参数 productId、buyerInput（任意 JSON 对象，会加密给卖家）、可选 idempotencyKey。返回 {needsConfirmation:true,intentId,orderId,summary}。',
      inputSchema: {
        type: 'object',
        properties: {
          productId: { type: 'string', minLength: 1, maxLength: 128 },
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
        const product = await getProduct(productId)
        if (!product) {
          return { error: 'E_NOT_FOUND', message: '商品不存在' }
        }
        if (product.status !== 'active') {
          return { error: 'E_PRODUCT_UNAVAILABLE', message: '商品已下架' }
        }
        if (!product.sellerOnline) {
          return { error: 'E_SELLER_OFFLINE', message: '商家不在线' }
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
      description: '取消本人发起的 pending 意图（仅发起方；成功后状态 cancelled）。参数 intentId。',
      inputSchema: {
        type: 'object',
        properties: { intentId: { type: 'string', minLength: 1, maxLength: 128 } },
        required: ['intentId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      execute: async (args) => {
        const intentId = requireArgs(args, 'intentId', 'string') as string
        const { cancelIntent } = await import('./store.js')
        const result = await cancelIntent(intentId)
        return result.ok
          ? { ok: true, intentId, status: 'cancelled' }
          : { error: 'CANCEL_FAILED', message: result.error ?? '取消失败' }
      },
    },
    {
      name: 'trade_list_intents',
      source: 'trade',
      description: '列出本人相关（from 或 to）的交易意图（按 createdAt desc）。可选 status（pending|completed|cancelled|expired|all）、limit（≤100）。返回 {items,total,nextCursor?}；不含 confirmNonce 与签名。',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['pending', 'completed', 'cancelled', 'expired', 'all'] },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
          cursor: { type: 'string' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const status = optionalString(args, 'status') as
          | 'pending'
          | 'completed'
          | 'cancelled'
          | 'expired'
          | 'all'
          | undefined
        const limit = typeof args.limit === 'number' && Number.isFinite(args.limit)
          ? Math.min(100, Math.max(1, Math.floor(args.limit)))
          : 50
        const cursor = optionalString(args, 'cursor')
        return await listTradeIntents({
          ...(status ? { status } : {}),
          limit,
          ...(cursor ? { cursor } : {}),
        })
      },
    },
    {
      name: 'trade_get_intent',
      source: 'trade',
      description: '读取单条交易意图（仅参与方）。返回 {intent}。',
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
      description: '列出本人积分流水（desc）。可选 limit（≤100）、cursor。返回 {items:[{id,deltaCents,balanceAfterCents,counterpartyAccountId,counterpartyUsername,reason,refId,createdAt}],total,nextCursor?}。',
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
      description: '浏览商品（默认 active；includeMine=true 包含自己的 unlisted）。返回 {items:[{id,sellerAccountId,sellerUsername,sellerDisplayName,name,description,priceCents,inputSchema,publicKeyEnc,sellerOnline,status,createdAt}]}。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', maxLength: 100 },
          q: { type: 'string', maxLength: 100 },
          includeMine: { type: 'boolean' },
          refresh: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const q = (optionalString(args, 'query') ?? optionalString(args, 'q') ?? '').trim()
        const includeMine = args.includeMine === true
        // 始终先刷新远端：新会话/缓存过期时也能拿到当前可售商品与最新 sellerOnline；
        // 过滤在客户端按 includeMine/active 与 q 再收敛（列表接口对卖家隐私只返回 active）。
        const refreshed = await refreshProducts({ ...(q ? { q } : {}), includeMine: true })
        // 刷新失败（如未登录）时退回本地缓存，仍由调用方看到可读错误由上层处理
        void refreshed
        const state = useTradeStore.getState()
        const items = state.products
          .filter((item) => (includeMine ? true : item.status === 'active'))
          .filter((item) => (q ? item.name.includes(q) || item.description.includes(q) : true))
        return { items }
      },
    },
    {
      name: 'trade_get_product',
      source: 'trade',
      description: '读取单个商品详情。返回 {product}。',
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
        '卖家上架/创建商品：需要已设置交易密码（keyRegistered）；publicKeyEnc 缺省取本人加密公钥。参数 name（1..80）、priceCents（整数 1..100000000）、可选 description（≤500）、inputSchema（JSON 对象 ≤4KB）。返回 {product}。',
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
          return { error: 'CREATE_PRODUCT_FAILED', message: result.error ?? '上架失败' }
        }
        return { product: result.product }
      },
    },
    {
      name: 'trade_unlist_product',
      source: 'trade',
      description: '下架自己的商品（status=unlisted，不删除）。参数 productId。返回 {product}。',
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
      description: '列出本人参与（role=all|buyer|seller，默认 all）的订单。返回 {items:[orderDTO...]}。',
      inputSchema: {
        type: 'object',
        properties: { role: { type: 'string', enum: ['all', 'buyer', 'seller'] } },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const roleRaw = optionalString(args, 'role')
        const role = roleRaw === 'buyer' || roleRaw === 'seller' ? roleRaw : 'all'
        if (role === 'all') {
          await refreshOrders('all')
          return { items: useTradeStore.getState().orders }
        }
        const { listTradeOrders } = await import('./api.js')
        return await listTradeOrders({ role })
      },
    },
    {
      name: 'trade_get_order',
      source: 'trade',
      description: '读取单个订单详情（仅参与方）。返回 {order}。',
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
        '卖家解密订单的买家输入密文（buyerInputCipher）。需要交易密码已解锁；未解锁时打开解锁对话框并返回 {error:"TRADE_LOCKED"}。参数 orderId。返回 {orderId, data}（data 为原买家输入 JSON）。',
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
        '卖家发货：用买家 publicKeyEnc 加密 deliveryPayload 并提交 deliver（订单必须 paid）。需要已解锁交易密码；未解锁返回 {error:"TRADE_LOCKED"} 并打开解锁对话框。参数 orderId、deliveryPayload（任意 JSON 对象）。返回 {order}。',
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
        const payload = args.deliveryPayload ?? args.payload ?? {}
        const idempotencyKey = optionalString(args, 'idempotencyKey')
        const result = await deliverOrder(order, payload, {
          ...(idempotencyKey ? { idempotencyKey } : {}),
        })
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
        '买家读取并解密订单交付内容（GET /orders/{id}/delivery → 解密）。需要已解锁交易密码；未解锁返回 {error:"TRADE_LOCKED"} 并打开解锁对话框。参数 orderId。返回 {orderId, data}。',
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
    {
      name: 'trade_subscribe',
      source: 'trade',
      description:
        '订阅事件主题（POST /api/chat/events/subscriptions）：topic 如 product:<productId>:orders、order:<orderId>、account:<accountId>、session:<...>；from 为会话 id（chatSession.id）或 miniapp:<appId>；可选 subid。返回 {subscription}。',
      inputSchema: {
        type: 'object',
        properties: {
          topic: { type: 'string', minLength: 1, maxLength: 200 },
          from: { type: 'string', minLength: 1, maxLength: 128 },
          subid: { type: 'string', minLength: 1, maxLength: 64 },
        },
        required: ['topic', 'from'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      execute: async (args) => {
        const topic = requireArgs(args, 'topic', 'string') as string
        const from = requireArgs(args, 'from', 'string') as string
        const subid = optionalString(args, 'subid')
        const result = await subscribeTopic({ topic, from, ...(subid ? { subid } : {}) })
        return result.ok
          ? { subscription: result.subscription }
          : { error: 'SUBSCRIBE_FAILED', message: result.error ?? '订阅失败' }
      },
    },
    {
      name: 'trade_query_subscriptions',
      source: 'trade',
      description: '查询当前账号事件订阅（可按 from 过滤）。返回 {items:[{subid,from,topic,createdAt}],total}。',
      inputSchema: {
        type: 'object',
        properties: { from: { type: 'string', maxLength: 128 } },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const from = optionalString(args, 'from')
        const result = await refreshSubscriptions(from)
        return result.ok
          ? { items: result.items, total: result.items.length }
          : { error: 'QUERY_FAILED', message: result.error ?? '查询失败' }
      },
    },
    {
      name: 'trade_unsubscribe',
      source: 'trade',
      description: '取消事件订阅（DELETE /api/chat/events/subscriptions/{subid}?from=）。参数 subid、可选 from。返回 {ok:true}。',
      inputSchema: {
        type: 'object',
        properties: {
          subid: { type: 'string', minLength: 1, maxLength: 64 },
          from: { type: 'string', maxLength: 128 },
        },
        required: ['subid'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      execute: async (args) => {
        const subid = requireArgs(args, 'subid', 'string') as string
        const from = optionalString(args, 'from')
        const result = await unsubscribeTopic({ subid, ...(from ? { from } : {}) })
        return result.ok
          ? { ok: true, subid }
          : { error: 'UNSUBSCRIBE_FAILED', message: result.error ?? '取消订阅失败' }
      },
    },
    {
      name: 'trade_publish',
      source: 'trade',
      description:
        '向本人 session 主题发布事件（POST /api/chat/events/publish；topic 必须以 session: 开头；data 任意 JSON ≤32KB）。返回 {event:{seq,topic,data,createdAt}}。',
      inputSchema: {
        type: 'object',
        properties: {
          topic: { type: 'string', minLength: 1, maxLength: 200 },
          data: {},
        },
        required: ['topic'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      execute: async (args) => {
        const topic = requireArgs(args, 'topic', 'string') as string
        const result = await publishSessionEvent(topic, args.data ?? null)
        return result.ok
          ? { event: result.event }
          : { error: 'PUBLISH_FAILED', message: result.error ?? '发布失败' }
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
  'trade_get_product',
  'trade_create_product',
  'trade_unlist_product',
  'trade_list_orders',
  'trade_get_order',
  'trade_order_decrypt',
  'trade_order_deliver',
  'trade_order_read_delivery',
  'trade_subscribe',
  'trade_query_subscriptions',
  'trade_unsubscribe',
  'trade_publish',
] as const

export type TradeToolName = (typeof TRADE_TOOL_NAMES)[number]

export type { TradeIntentFull, TradeOrderDTO, TradeProductDTO }

// 模块加载即注册 trade_* 工具（幂等；ui/小程序/AI 共用同一注册表）
registerTradeTools()
