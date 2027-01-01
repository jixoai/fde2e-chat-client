/**
 * trade-points-p2p 状态层（zustand，零存储通讯 v1）：
 * 账户/积分（/api/chat/points/me）、交易密码（服务端账号属性 `trade_password` 存 verifier + 内存 KEK）、
 * 意图/流水（新 points API）、本地商品（IndexedDB products）、本地订单（IndexedDB orders）、
 * 全局确认图层与密码对话框状态。
 *
 * 安全边界：
 * - 交易密码落地为 Hive 账号属性 `/api/me/attributes/trade_password`（仅 PBKDF2-HMAC-SHA256 verifier，
 *   不含明文密码/KEK；KEK 仍由本地 PBKDF2 600k 派生、仅内存持有）；verifier 跨设备同步，不再写 localStorage；
 * - 包裹私钥（联系人配对私钥、商户口令私钥、订单临时私钥）只在解锁期间可由 KEK 解开；锁定/切账号即丢弃 KEK；
 * - 无交易签名：确认交易时输入交易密码，本地校验缓存 verifier 后才调用 confirm；
 * - 商品/订单/交付只存本地 `chat-demo` IndexedDB；商品子域 REST 由 hostGateway 应答。
 */
import { create } from 'zustand'
import { HiveAuthError, getHiveToken, syncHivePointsMeta, useHiveSession } from '../hive.js'
import {
  createTradeVerifier,
  deriveLocalVaultKek,
  verifyTradeVerifier,
  validateKeyPair,
  wrapSecret,
  generateKeyPair,
  type TradeVerifier,
} from '../e2ee/index.js'
import {
  encryptEnvelope,
  decryptEnvelope,
  parseEnvelope,
  validatePublicKey as validateKemPublicKey,
} from './crypto.js'
import { setUnlockedVault } from '../e2ee/vaultSession.js'
import { sendRelay, addRelayListener, isCommOnline, useCommStore } from '../comm/index.js'
import {
  TradeApiError,
  cancelTradeIntent,
  confirmTradeIntent,
  createTradeTransfer,
  fetchTradeMe,
  fetchTradePasswordVerifier,
  putTradePasswordVerifier,
  listTradeLedger,
  listTradeIntents,
  lookupTradeUsers,
  type TradeIntentFull,
  type TradeIntentSummary,
  type TradeLedgerEntry,
  type TradeLookupItem,
  type TradeMeResponse,
  type TradePoints,
} from './api.js'
import type { LocalOrderRecord, LocalProductRecord } from '../chat/schema.js'
import {
  localGetGoodsKey,
  localGetOrder,
  localGetProduct,
  localListOrders,
  localListProducts,
  localPutDelivery,
  localPutGoodsKey,
  localPutOrder,
  localPutProduct,
  newGoodsKeyPair,
  newId,
} from './tradeDb.js'
import { ensureGoodsHostHandlers, userHostUrl } from './hostGateway.js'
import { onLocalOrder } from './localEvents.js'

/** 仅内存保存的 KEK（刷新/锁定/登出即丢弃，绝不持久化） */
export type { TradeIntentFull, TradeIntentSummary, TradeLedgerEntry, TradeLookupItem, TradeMeResponse, TradePoints, TradeAccountRef, TradeIntentKind, TradeIntentStatus } from './api.js'

/** 面向 UI 的商品视图（sellerOnline 由 comm 在线 + 子域探活推断；本地商品恒为 true） */
export type TradeProductDTO = {
  id: string
  sellerAccountId: string
  sellerUsername: string
  sellerDisplayName: string
  name: string
  description: string
  priceCents: number
  inputSchema: unknown
  publicKeyEnc: string
  sellerOnline: boolean
  status: 'active' | 'unlisted'
  createdAt: string
  updatedAt?: string
  /** 'local' = 本机商品；'remote' = 浏览到的他人子域商品 */
  source?: 'local' | 'remote'
}

export type TradeOrderStatus = 'pending_payment' | 'paid' | 'delivered' | 'completed' | 'cancelled'

export type TradeOrderDTO = {
  id: string
  productId: string
  productName: string
  sellerAccountId: string
  sellerUsername: string
  sellerDisplayName: string
  buyerAccountId: string
  buyerUsername: string
  buyerDisplayName: string
  priceCents: number
  status: TradeOrderStatus
  role: 'buyer' | 'seller'
  refIntentId: string | null
  buyerKemPub?: string
  buyerInputCipher?: unknown
  buyerPublicKeyEnc?: string
  deliveryCipher?: unknown
  deliveryData?: unknown
  createdAt: string
  paidAt?: string | null
  deliveredAt?: string | null
  /** 卖家：收到 order.paid 但账本暂不可用核验（保留待支付，可重新核验） */
  paidVerifyPending?: boolean
}

export type TradeSubscription = {
  subid: string
  from: string
  topic: string
  createdAt: string
}

export type TradeProductCreateRequest = {
  name: string
  description?: string
  priceCents: number
  inputSchema?: Record<string, unknown>
}

export type TradeProductPatchRequest = {
  name?: string
  description?: string
  priceCents?: number
  inputSchema?: Record<string, unknown>
  status?: 'active' | 'unlisted'
}

export type ConfirmDialogState = {
  /** pending 意图 id；用于确认图层展示并输入交易密码确认 */
  intentId: string
  /** 完整意图（含金额/对象）；来自发起接口或列表 */
  intent: TradeIntentFull | null
  /** 展示摘要文本（发起方可读说明，如「向 @alice 转账 100 积分」） */
  summary?: string
  /** 发起来源：工具 / 面板 / 小程序 */
  source?: 'tool' | 'ui' | 'miniapp'
  /** 订单支付时关联订单 id（payment 意图） */
  orderId?: string
}

export type PasswordDialogState = {
  mode: 'set' | 'unlock' | 'confirm' | 'rotate'
  reason?: string
  intentId?: string
  pendingAction?: 'confirm_intent' | 'decrypt_order' | 'deliver_order' | 'read_delivery'
  orderId?: string
  error?: string | null
}

export type TradeDialogState = {
  confirmDialog: ConfirmDialogState | null
  passwordDialog: PasswordDialogState | null
}

type TradeState = {
  loading: boolean
  lastError: string | null
  /** /api/chat/points/me 结果 */
  account: TradeMeResponse['account'] | null
  points: TradePoints | null
  /** 账号是否已设置交易密码（服务端账号属性 trade_password / 内存缓存 verifier，按账号） */
  trade: { keyRegistered: boolean; keyFingerprint: string | null } | null
  /** 会话是否已解锁（仅内存 KEK） */
  unlocked: boolean
  unlockedAccountId: string | null
  keyFingerprint: string | null
  publicKeyEnc: string | null
  publicKeySign: string | null
  intents: TradeIntentSummary[]
  intentsTotal: number
  ledger: TradeLedgerEntry[]
  ledgerTotal: number
  /** 本机商品（全部状态） */
  products: TradeProductDTO[]
  myProducts: TradeProductDTO[]
  /** 浏览到的他人子域商品（按 seller username 搜索） */
  marketProducts: TradeProductDTO[]
  orders: TradeOrderDTO[]
  subscriptions: TradeSubscription[]
  confirmDialog: ConfirmDialogState | null
  passwordDialog: PasswordDialogState | null
  lastConfirm: TradeIntentSummary | null
  /** 本地通知（如卖家收到新订单 / 买家收到交付） */
  notices: Array<{ id: string; kind: 'order' | 'delivery'; text: string; orderId?: string; at: number }>
}

const INITIAL_STATE: TradeState = {
  loading: false,
  lastError: null,
  account: null,
  points: null,
  trade: null,
  unlocked: false,
  unlockedAccountId: null,
  keyFingerprint: null,
  publicKeyEnc: null,
  publicKeySign: null,
  intents: [],
  intentsTotal: 0,
  ledger: [],
  ledgerTotal: 0,
  products: [],
  myProducts: [],
  marketProducts: [],
  orders: [],
  subscriptions: [],
  confirmDialog: null,
  passwordDialog: null,
  lastConfirm: null,
  notices: [],
}

/** 仅内存的 KEK（不进 store 持久化；store 只暴露 unlocked 布尔） */
let unlockedKek: { accountId: string; kek: Uint8Array } | null = null
/** 本会话内已知的待确认意图（用于确认图层/工具） */
const knownIntents = new Map<string, TradeIntentFull>()

export const rememberIntent = (intent: TradeIntentFull): void => {
  knownIntents.set(intent.id, intent)
}

export const useTradeStore = create<TradeState>(() => ({ ...INITIAL_STATE }))

const { getState: getTrade, setState: setTrade } = useTradeStore

/** 错误码 → 可读文案（E_*），UI/工具共用 */
export const TRADE_ERROR_MESSAGES: Record<string, string> = {
  E_TRADE_ACTIVE_PENDING: '已有未完成交易',
  E_INSUFFICIENT_POINTS: '积分不足',
  TRADE_LOCKED: '请先验证交易密码',
  E_TRADE_KEY_NOT_SET: '尚未设置交易密码，请先设置交易密码',
  E_TRADE_PASSWORD_INVALID: '交易密码不正确',
  E_TRADE_INTENT_EXPIRED: '交易已过期，请重新发起',
  E_TRADE_INVALID_STATE: '交易状态已变化，请刷新后重试',
  E_POINTS_CAP_EXCEEDED: '对方积分已达上限',
  E_SELLER_OFFLINE: '商家不在线',
  E_ORDER_INVALID_STATE: '订单状态不允许该操作',
  E_ORDER_NOT_FOUND: '订单不存在',
  E_PRODUCT_NOT_FOUND: '商品不存在',
  E_PRODUCT_UNAVAILABLE: '商品已下架',
  E_CONNECT_OFFLINE: '对方不在线，通道建立失败',
  E_SUBSCRIPTION_EXISTS: '订阅标识已存在但来源不同',
  E_TOPIC_FORBIDDEN: '无权发布该主题',
  E_VALIDATION: '参数不合法',
  UNAUTHENTICATED: '请先登录 FDE2E 账号',
  E_NETWORK: '网络异常，请检查网络后重试',
  E_USER_NOT_FOUND: '未找到该用户',
  E_ALREADY_CONTACT: '对方已是你的好友',
  E_ORDER_PAID_NOTIFY_FAILED: '卖家未收到付款通知，请重试',
}

export const tradeErrorMessage = (error: unknown, fallback = '操作失败，请重试'): string => {
  if (error instanceof TradeApiError) {
    if (error.code && TRADE_ERROR_MESSAGES[error.code]) {
      return TRADE_ERROR_MESSAGES[error.code]
    }
    return error.message || fallback
  }
  if (error && typeof error === 'object' && 'code' in error) {
    const code = String((error as { code?: unknown }).code)
    if (TRADE_ERROR_MESSAGES[code]) {
      return TRADE_ERROR_MESSAGES[code]
    }
  }
  if (error instanceof Error && error.message) {
    return error.message
  }
  return fallback
}

/** 错误是否代表锁定（未解锁/未设密码） */
export const isTradeLockedError = (error: unknown): boolean =>
  error instanceof TradeApiError
    ? error.code === 'E_TRADE_KEY_NOT_SET'
    : tradeErrorMessage(error) === TRADE_ERROR_MESSAGES.TRADE_LOCKED

/** 当前登录账号 id；未登录返回 null */
export const currentTradeAccountId = (): string | null => {
  if (!getHiveToken()) {
    return null
  }
  return getTrade().account?.id ?? null
}

/**
 * 当前登录账号 id（零网络优先）：
 * 1) trade store 已加载 account.id；
 * 2) 本地 Hive 会话 `useHiveSession.getState().account?.id`（同步，不发起网络）；
 * 3) 仅当本地也没有时，才尝试 `refreshMe()`（网络）；失败返回 null。
 */
const resolveAccountId = async (): Promise<string | null> => {
  const existing = currentTradeAccountId()
  if (existing) {
    return existing
  }
  if (!getHiveToken()) {
    return null
  }
  const local = useHiveSession.getState().account?.id ?? null
  if (local) {
    return local
  }
  try {
    const me = await refreshMe()
    return me?.account.id ?? null
  } catch {
    return null
  }
}

/** 同步取本地登录账号 id（不发起网络；用于帧处理/隔离守卫） */
export const localAccountId = (): string | null => {
  if (!getHiveToken()) {
    return null
  }
  return getTrade().account?.id ?? useHiveSession.getState().account?.id ?? null
}

export const isTradeUnlocked = (): boolean =>
  getTrade().unlocked && unlockedKek !== null && unlockedKek.accountId === getTrade().account?.id

/** 当前解锁的 KEK（仅本地私钥解包用）；未解锁返回 null */
export const getUnlockedVaultKek = (): Uint8Array | null =>
  isTradeUnlocked() ? (unlockedKek?.kek ?? null) : null

const setUnlockedKek = (kek: { accountId: string; kek: Uint8Array } | null) => {
  unlockedKek = kek
  // 同步共享内存保险库会话（DM 服务/联系人工具据此解包联系人私钥；锁定/切账号时清空）
  setUnlockedVault(kek)
  setTrade({
    unlocked: kek !== null,
    unlockedAccountId: kek?.accountId ?? null,
  })
}

/** 锁定：丢弃内存 KEK */
export const lockTrade = () => {
  setUnlockedKek(null)
}

/** 登出/切换账号：清空所有交易状态与内存 KEK */
export const resetTradeStore = () => {
  unlockedKek = null
  cachedVerifier = null
  // 递增世代：作废在途的账号属性 GET（旧响应晚到不得回填已清空的缓存）
  verifierGeneration += 1
  setUnlockedVault(null)
  knownIntents.clear()
  setTrade({ ...INITIAL_STATE })
}

/** 对齐当前登录账号：账号变化时锁定并清状态；登出时重置 */
export const syncTradeAccount = (accountId: string | null) => {
  if (!accountId) {
    if (unlockedKek || getTrade().account) {
      resetTradeStore()
    }
    return
  }
  if (getTrade().account && getTrade().account?.id !== accountId) {
    resetTradeStore()
  }
}

// ---------------------------------------------------------------------------
// 交易密码 verifier（服务端账号属性 trade_password；内存缓存按账号）
// ---------------------------------------------------------------------------

/** 内存缓存的 verifier（按账号；refreshMe/refreshTrade 从账号属性读取，set/rotate 成功后更新，切账号清空） */
let cachedVerifier: { accountId: string; verifier: TradeVerifier } | null = null
/**
 * verifier 世代（并发守卫）：set/rotate 成功或 reset 时递增；
 * 在途 GET 回包前世代已变则丢弃该响应（旧 404/旧 500 不得覆盖新 verifier）。
 */
let verifierGeneration = 0

export const getCachedTradeVerifier = (accountId: string): TradeVerifier | null => {
  if (cachedVerifier && cachedVerifier.accountId === accountId) {
    return cachedVerifier.verifier
  }
  return null
}

// ---------------------------------------------------------------------------
// 对话框 actions（UI 与工具共用）
// ---------------------------------------------------------------------------

export const openConfirm = (
  intent: TradeIntentFull,
  options: { summary?: string; source?: ConfirmDialogState['source']; orderId?: string } = {}
) => {
  setTrade({
    confirmDialog: {
      intentId: intent.id,
      intent,
      ...(options.summary ? { summary: options.summary } : {}),
      ...(options.source ? { source: options.source } : {}),
      ...(options.orderId ? { orderId: options.orderId } : {}),
    },
  })
}

export const openConfirmById = async (intentId: string) => {
  const known = knownIntents.get(intentId)
  if (known && known.status === 'pending') {
    setTrade({
      confirmDialog: {
        intentId,
        intent: known,
        summary: `确认交易 ${known.id}`,
        source: 'ui',
      },
    })
    return
  }
  try {
    const list = await listTradeIntents()
    const found = list.items.find((item) => item.id === intentId && item.status === 'pending')
    if (found) {
      rememberIntent(found)
      setTrade({
        confirmDialog: {
          intentId,
          intent: found,
          summary: `确认交易 ${intentId}`,
          source: 'ui',
        },
      })
      return
    }
    setTrade({ lastError: TRADE_ERROR_MESSAGES.E_TRADE_INVALID_STATE })
  } catch (error) {
    setTrade({ lastError: tradeErrorMessage(error) })
  }
}

export const closeConfirm = () => setTrade({ confirmDialog: null })

export const openSetPassword = (reason?: string) =>
  setTrade({
    passwordDialog: {
      mode: 'set',
      ...(reason ? { reason } : {}),
      error: null,
    },
  })

export const openUnlock = (
  options: {
    reason?: string
    pendingAction?: PasswordDialogState['pendingAction']
    intentId?: string
    orderId?: string
  } = {}
) =>
  setTrade({
    passwordDialog: {
      mode: 'unlock',
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.pendingAction ? { pendingAction: options.pendingAction } : {}),
      ...(options.intentId ? { intentId: options.intentId } : {}),
      ...(options.orderId ? { orderId: options.orderId } : {}),
      error: null,
    },
  })

export const openRotatePassword = (reason?: string) =>
  setTrade({
    passwordDialog: { mode: 'rotate', ...(reason ? { reason } : {}), error: null },
  })

/** 确认图层点击确认时：若未解锁弹出解锁/确认密码对话框；已解锁则直接返回 true */
export const requireUnlockedForConfirm = (intentId?: string): boolean => {
  if (isTradeUnlocked()) {
    return true
  }
  const trade = getTrade()
  if (trade.trade && trade.trade.keyRegistered === false) {
    openSetPassword()
  } else {
    setTrade({
      passwordDialog: {
        mode: 'confirm',
        ...(intentId ? { intentId } : {}),
        pendingAction: 'confirm_intent',
        error: null,
      },
    })
  }
  return false
}

export const closeDialogs = () => setTrade({ confirmDialog: null, passwordDialog: null })

export const setPasswordDialogError = (error: string | null) =>
  setTrade((state) => ({
    passwordDialog: state.passwordDialog ? { ...state.passwordDialog, error } : null,
  }))

export const dismissDialogs = closeDialogs

export const pushLocalNotice = (notice: { kind: 'order' | 'delivery'; text: string; orderId?: string }) => {
  setTrade((state) => ({
    notices: [
      { id: newId('notice'), at: Date.now(), ...notice },
      ...state.notices.slice(0, 19),
    ],
  }))
  // 可见通知：面板未打开时也能看到（toast）；浏览器环境外（Node 探针）静默
  if (typeof window !== 'undefined') {
    void import('../../components/base/toastState.js')
      .then((mod) => mod.showToast(notice.text))
      .catch(() => {})
  }
}

export const dismissNotice = (id: string) => {
  setTrade((state) => ({ notices: state.notices.filter((item) => item.id !== id) }))
}

// ---------------------------------------------------------------------------
// 本地记录映射
// ---------------------------------------------------------------------------

const toProductDto = (product: LocalProductRecord, options: { sellerOnline?: boolean; source?: 'local' | 'remote' } = {}): TradeProductDTO => ({
  id: product.id,
  sellerAccountId: product.sellerAccountId,
  sellerUsername: product.sellerUsername,
  sellerDisplayName: product.sellerDisplayName,
  name: product.name,
  description: product.description,
  priceCents: product.priceCents,
  inputSchema: product.inputSchema,
  publicKeyEnc: product.kemPub,
  sellerOnline: options.sellerOnline ?? true,
  status: product.status,
  createdAt: product.createdAt,
  updatedAt: product.updatedAt,
  ...(options.source ? { source: options.source } : {}),
})

const toOrderDto = (order: LocalOrderRecord): TradeOrderDTO => ({
  id: order.id,
  productId: order.productId,
  productName: order.productName,
  sellerAccountId: order.sellerAccountId,
  sellerUsername: order.sellerUsername,
  sellerDisplayName: order.sellerDisplayName,
  buyerAccountId: order.buyerAccountId,
  buyerUsername: order.buyerUsername,
  buyerDisplayName: order.buyerDisplayName,
  priceCents: order.priceCents,
  status: order.role === 'buyer' && order.status === 'delivered' ? 'completed' : order.status,
  role: order.role,
  refIntentId: order.refIntentId ?? null,
  ...(order.buyerKemPub ? { buyerKemPub: order.buyerKemPub, buyerPublicKeyEnc: order.buyerKemPub } : {}),
  ...(order.buyerInputCipher !== undefined ? { buyerInputCipher: order.buyerInputCipher } : {}),
  ...(order.deliveryCipher !== undefined ? { deliveryCipher: order.deliveryCipher } : {}),
  ...(order.deliveryData !== undefined ? { deliveryData: order.deliveryData } : {}),
  createdAt: order.createdAt,
  paidAt: order.paidAt ?? null,
  deliveredAt: order.deliveredAt ?? null,
  ...(order.paidVerifyPending ? { paidVerifyPending: true } : {}),
})

const upsertOrderState = (order: LocalOrderRecord) => {
  const dto = toOrderDto(order)
  setTrade((state) => {
    const exists = state.orders.some((item) => item.id === dto.id)
    return {
      orders: exists
        ? state.orders.map((item) => (item.id === dto.id ? dto : item))
        : [dto, ...state.orders],
    }
  })
}

/**
 * 从 Hive 账号属性读取 trade_password verifier：
 * 200 → 校验 shape/salt 后缓存；404 → 未设置（清缓存）；其它错误（5xx/网络/401）→ 保留旧缓存，只返回可读错误
 * （不把瞬时错误误报成未设置）。世代守卫：请求发起后若 set/rotate/reset 已递增世代，丢弃该响应不覆盖缓存。
 */
const loadAccountTradeVerifier = async (
  accountId: string
): Promise<{ verifier: TradeVerifier | null; error?: string }> => {
  const startedGeneration = verifierGeneration
  try {
    const remote = await fetchTradePasswordVerifier()
    if (verifierGeneration !== startedGeneration) {
      return { verifier: getCachedTradeVerifier(accountId) }
    }
    if (!remote) {
      cachedVerifier = null
      return { verifier: null }
    }
    const usable =
      remote.v === 1 &&
      typeof remote.hash === 'string' &&
      remote.hash.length > 0 &&
      typeof remote.salt === 'string' &&
      remote.salt === `fde2e-trade-verifier-v1:${accountId}`
        ? remote
        : null
    if (!usable) {
      return {
        verifier: getCachedTradeVerifier(accountId),
        error: '读取交易密码设置失败，请稍后重试',
      }
    }
    cachedVerifier = { accountId, verifier: { ...usable } }
    return { verifier: usable }
  } catch (error) {
    // 非 404（5xx/网络/401）：保留旧缓存（按账号），只上报可读错误，绝不当作未设置
    const verifier = getCachedTradeVerifier(accountId)
    if (error instanceof HiveAuthError) {
      // 401 自己触发了 clearHiveSession → resetTradeStore（世代递增）：必须保留可读错误，不当作过期响应丢弃
      return { verifier, error: error.message }
    }
    if (verifierGeneration !== startedGeneration) {
      // 在途请求已被 set/rotate 取代：丢弃旧错误，不回写 lastError
      return { verifier }
    }
    return { verifier, error: tradeErrorMessage(error, '读取交易密码设置失败，请稍后重试') }
  }
}

const refreshLocalTradeData = async (accountId: string | null) => {
  const [products, orders] = await Promise.all([localListProducts(), localListOrders()])
  const myProducts = accountId ? products.filter((item) => item.sellerAccountId === accountId) : []
  const visibleProducts = myProducts
  const visibleOrders = accountId
    ? orders.filter((item) => item.buyerAccountId === accountId || item.sellerAccountId === accountId)
    : []
  setTrade({
    products: visibleProducts.map((item) => toProductDto(item, { sellerOnline: true, source: 'local' })),
    myProducts: myProducts.map((item) => toProductDto(item, { sellerOnline: true, source: 'local' })),
    orders: visibleOrders.map((item) => toOrderDto(item)),
  })
}

/** 刷新 me/intents/ledger/本地商品/本地订单（任一失败不阻塞其余，错误可读） */
export const refreshTrade = async (): Promise<{ ok: boolean; error?: string }> => {
  setTrade({ loading: true, lastError: null })
  try {
    const me = await fetchTradeMe()
    syncTradeAccount(me.account.id)
    const verifierState = await loadAccountTradeVerifier(me.account.id)
    setTrade({
      account: me.account,
      points: me.points,
      trade: { keyRegistered: verifierState.verifier !== null, keyFingerprint: null },
      lastError: verifierState.error ?? null,
    })
    syncHivePointsMeta(me.points)
    if (unlockedKek && unlockedKek.accountId !== me.account.id) {
      setUnlockedKek(null)
    }
    const results = await Promise.allSettled([
      listTradeIntents(),
      listTradeLedger({ limit: 50 }),
      refreshLocalTradeData(me.account.id),
    ])
    const [intentsRes, ledgerRes] = results
    if (intentsRes.status === 'fulfilled') {
      setTrade({ intents: intentsRes.value.items, intentsTotal: intentsRes.value.items.length })
    }
    if (ledgerRes.status === 'fulfilled') {
      setTrade({ ledger: ledgerRes.value.items, ledgerTotal: ledgerRes.value.total })
    }
    // 重连/刷新时重放暂存订单帧并重发未送达的 order.paid / order.deliver（outbox）
    void flushPendingOrderFrames().catch(() => {})
    void flushOrderOutbox().catch(() => {})
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
    return failed
      ? { ok: false, error: tradeErrorMessage(failed.reason) }
      : { ok: true }
  } catch (error) {
    const message = tradeErrorMessage(error)
    setTrade({ lastError: message })
    return { ok: false, error: message }
  } finally {
    setTrade({ loading: false })
  }
}

/* zero-storage: SSE event refresh removed; local order events handled via onLocalOrder/handleOrderRelayFrame */
export const refreshMe = async (): Promise<TradeMeResponse | null> => {
  try {
    const me = await fetchTradeMe()
    syncTradeAccount(me.account.id)
    const verifierState = await loadAccountTradeVerifier(me.account.id)
    setTrade({
      account: me.account,
      points: me.points,
      trade: { keyRegistered: verifierState.verifier !== null, keyFingerprint: null },
      lastError: verifierState.error ?? null,
    })
    syncHivePointsMeta(me.points)
    return me
  } catch (error) {
    setTrade({ lastError: tradeErrorMessage(error) })
    return null
  }
}

// ---------------------------------------------------------------------------
// 交易密码：设置 / 解锁 / 确认 / 修改（服务端账号属性 verifier + 本地 KEK；无签名）
// ---------------------------------------------------------------------------

/** 校验交易密码强度：至少 6 位（符合常见支付密码习惯；上限 128 防滥用） */
export const validateTradePassword = (password: string): string | null => {
  if (password.length < 6) {
    return '交易密码至少 6 位'
  }
  if (password.length > 128) {
    return '交易密码过长'
  }
  return null
}

export type PasswordActionOptions = {
  closeDialog?: boolean
  newPassword?: string
}

/**
 * 设置交易密码：本地生成 verifier（PBKDF2-HMAC-SHA256）→ PUT 到 Hive 账号属性 trade_password →
 * 成功后缓存 verifier + 本地派生 KEK（仅内存）解锁；PUT 失败不本地保存、返回可读错误。
 * 已有 verifier 时按原逻辑：用旧密码 verify 成功则解锁（不 PUT 新 verifier）。
 */
export const setTradePassword = async (
  password: string,
  options: PasswordActionOptions = {}
): Promise<{ ok: boolean; error?: string }> => {
  const problem = validateTradePassword(password)
  if (problem) {
    return { ok: false, error: problem }
  }
  const accountId = getTrade().account?.id ?? (await refreshMe())?.account.id
  if (!accountId) {
    return { ok: false, error: TRADE_ERROR_MESSAGES.UNAUTHENTICATED }
  }
  let existing = getCachedTradeVerifier(accountId)
  if (!existing) {
    // 缓存未加载（如首次直接进入设置）：先向服务端确认是否已设置
    const remote = await loadAccountTradeVerifier(accountId)
    if (remote.error) {
      return { ok: false, error: remote.error }
    }
    existing = remote.verifier
  }
  if (existing) {
    // 已有密码：设置模式不允许覆盖（用修改交易密码轮换）；但若尚未解锁，先校验旧密码
    const verified = await verifyTradeVerifier(accountId, password, existing)
    if (verified) {
      const kek = await deriveLocalVaultKek(accountId, password)
      setUnlockedKek({ accountId, kek })
      setTrade({
        trade: { keyRegistered: true, keyFingerprint: null },
        passwordDialog: options.closeDialog === false ? getTrade().passwordDialog : null,
      })
      return { ok: true }
    }
    return { ok: false, error: '该账号已设置过交易密码；如需更换请使用「修改交易密码」，或先验证原交易密码' }
  }
  try {
    const verifier = await createTradeVerifier(accountId, password)
    await putTradePasswordVerifier(verifier)
    verifierGeneration += 1
    cachedVerifier = { accountId, verifier: { ...verifier } }
    const kek = await deriveLocalVaultKek(accountId, password)
    setUnlockedKek({ accountId, kek })
    // 首次解锁后，若商家尚未生成 goods 密钥对，惰性生成（上架商品时也会生成）
    void ensureGoodsKeyPair(accountId).catch(() => {})
    setTrade({
      trade: { keyRegistered: true, keyFingerprint: null },
      passwordDialog: options.closeDialog === false ? getTrade().passwordDialog : null,
    })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: tradeErrorMessage(error, '保存交易密码失败，请稍后重试') }
  }
}

/**
 * 解锁交易密码：用服务端账号属性缓存的 verifier（无缓存时先 refreshMe 读取）校验 → 派生 KEK（仅内存）→ 解锁。
 * 无 verifier → E_TRADE_KEY_NOT_SET。
 */
export const unlockTrade = async (
  password: string,
  options: PasswordActionOptions = {}
): Promise<{ ok: boolean; error?: string }> => {
  if (!password) {
    return { ok: false, error: '请输入交易密码' }
  }
  let accountId = getTrade().account?.id ?? null
  if (!accountId) {
    const me = await refreshMe()
    accountId = me?.account.id ?? null
  }
  if (!accountId) {
    return { ok: false, error: TRADE_ERROR_MESSAGES.UNAUTHENTICATED }
  }
  let verifier = getCachedTradeVerifier(accountId)
  if (!verifier) {
    const remote = await loadAccountTradeVerifier(accountId)
    if (remote.error) {
      return { ok: false, error: remote.error }
    }
    verifier = remote.verifier
  }
  if (!verifier) {
    return { ok: false, error: TRADE_ERROR_MESSAGES.E_TRADE_KEY_NOT_SET }
  }
  try {
    const verified = await verifyTradeVerifier(accountId, password, verifier)
    if (!verified) {
      return { ok: false, error: TRADE_ERROR_MESSAGES.E_TRADE_PASSWORD_INVALID }
    }
    const kek = await deriveLocalVaultKek(accountId, password)
    setUnlockedKek({ accountId, kek })
    setTrade({
      trade: { keyRegistered: true, keyFingerprint: null },
      passwordDialog: options.closeDialog === false ? getTrade().passwordDialog : null,
    })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

/**
 * 修改交易密码（服务端属性轮换）：旧 verifier（缓存/服务端）校验旧密码 → 生成新 verifier 且先 PUT 到服务端
 * （失败即中止、本地不变）→ 成功后以旧 KEK 解包/新 KEK 重新包裹所有本地包裹私钥 → 缓存新 verifier + 解锁。
 * 若 rewrap 失败：尝试 PUT 回旧 verifier（best-effort）并返回可读错误。
 */
export const rotateTradePassword = async (
  oldPassword: string,
  newPassword: string,
  options: PasswordActionOptions = {}
): Promise<{ ok: boolean; error?: string }> => {
  const problem = validateTradePassword(newPassword)
  if (problem) {
    return { ok: false, error: problem }
  }
  if (oldPassword === newPassword) {
    return { ok: false, error: '新密码不能与旧密码相同' }
  }
  let accountId = getTrade().account?.id ?? null
  if (!accountId) {
    const me = await refreshMe()
    accountId = me?.account.id ?? null
  }
  if (!accountId) {
    return { ok: false, error: TRADE_ERROR_MESSAGES.UNAUTHENTICATED }
  }
  let verifier = getCachedTradeVerifier(accountId)
  if (!verifier) {
    const remote = await loadAccountTradeVerifier(accountId)
    if (remote.error) {
      return { ok: false, error: remote.error }
    }
    verifier = remote.verifier
  }
  if (!verifier) {
    return { ok: false, error: TRADE_ERROR_MESSAGES.E_TRADE_KEY_NOT_SET }
  }
  try {
    const verified = await verifyTradeVerifier(accountId, oldPassword, verifier)
    if (!verified) {
      return { ok: false, error: '交易密码不正确' }
    }
    const oldKek = await deriveLocalVaultKek(accountId, oldPassword)
    const newKek = await deriveLocalVaultKek(accountId, newPassword)
    const newVerifier = await createTradeVerifier(accountId, newPassword)
    // 先 PUT 新 verifier：失败则中止，本地 KEK/包裹私钥/缓存都不变
    try {
      await putTradePasswordVerifier(newVerifier)
    } catch (error) {
      return { ok: false, error: tradeErrorMessage(error, '保存新交易密码失败，请稍后重试') }
    }
    try {
      await rewrapLocalSecrets(accountId, oldKek, newKek)
    } catch (error) {
      // 回滚服务端 verifier（best-effort），本地保持旧 KEK/旧包裹不变
      await putTradePasswordVerifier(verifier).catch(() => {})
      return { ok: false, error: tradeErrorMessage(error, '修改交易密码失败，请稍后重试') }
    }
    verifierGeneration += 1
    cachedVerifier = { accountId, verifier: { ...newVerifier } }
    setUnlockedKek({ accountId, kek: newKek })
    setTrade({
      trade: { keyRegistered: true, keyFingerprint: null },
      passwordDialog: options.closeDialog === false ? getTrade().passwordDialog : null,
    })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

/**
 * 以旧 KEK 解包、新 KEK 重新包裹：goodsKeys / 联系人凭证 / 订单临时私钥。
 * 两阶段：阶段 1 全量解包收集待写闭包（任何解包失败在写之前返回，仅抛错未落盘）；
 * 阶段 2 逐条 wrapSecret(newKek) + localPut。
 */
const rewrapLocalSecrets = async (
  accountId: string,
  oldKek: Uint8Array,
  newKek: Uint8Array
): Promise<void> => {
  const { unwrapSecret } = await import('../e2ee/index.js')
  const pendingWrites: Array<() => Promise<void>> = []

  // 1) 商户口令私钥
  const goodsKey = await localGetGoodsKey(accountId)
  if (goodsKey) {
    const raw = await unwrapSecret(oldKek, goodsKey.wrappedKemSecretKey)
    pendingWrites.push(async () => {
      const wrappedKemSecretKey = await wrapSecret(newKek, raw)
      await localPutGoodsKey({ ...goodsKey, wrappedKemSecretKey, updatedAt: Date.now() })
    })
  }

  // 2) 联系人配对私钥 + 握手记录中的临时私钥（当前账号 DB；无 DB 时忽略）
  let dmDb: Awaited<ReturnType<typeof import('../dm/dmDb.js').getDmDB>> | null = null
  try {
    const dmDbMod = await import('../dm/dmDb.js')
    dmDb = await dmDbMod.getDmDB()
  } catch {
    dmDb = null
  }
  if (dmDb) {
    const db = dmDb
    const contacts = (await db.getAll('contacts')) as Array<{
      accountId: string
      wrappedKemSecretKey: string
      wrappedSignSecretKey: string
    }>
    for (const contact of contacts) {
      const kemRaw = await unwrapSecret(oldKek, contact.wrappedKemSecretKey)
      const signRaw = await unwrapSecret(oldKek, contact.wrappedSignSecretKey)
      pendingWrites.push(async () => {
        await db.put('contacts', {
          ...(contact as Record<string, unknown>),
          wrappedKemSecretKey: await wrapSecret(newKek, kemRaw),
          wrappedSignSecretKey: await wrapSecret(newKek, signRaw),
        } as never)
      })
    }
    // 2b) 握手记录中的临时私钥（含 pendingAccept，P2-NEW-1：轮换后仍可解包）
    const handshakes = (await db.getAll('handshakes')) as Array<{
      accountId: string
      wrappedLocalKemSecretKey?: string
      wrappedLocalSignSecretKey?: string
    }>
    for (const handshake of handshakes) {
      if (!handshake.wrappedLocalKemSecretKey || !handshake.wrappedLocalSignSecretKey) {
        continue
      }
      const kemRaw = await unwrapSecret(oldKek, handshake.wrappedLocalKemSecretKey)
      const signRaw = await unwrapSecret(oldKek, handshake.wrappedLocalSignSecretKey)
      pendingWrites.push(async () => {
        await db.put('handshakes', {
          ...(handshake as Record<string, unknown>),
          wrappedLocalKemSecretKey: await wrapSecret(newKek, kemRaw),
          wrappedLocalSignSecretKey: await wrapSecret(newKek, signRaw),
        } as never)
      })
    }
  }

  // 2c) 本地频道签名私钥（channels store；按账号过滤；缺失/无包裹的监听记录跳过）
  try {
    const commChannels = await import('../comm/channels.js')
    const channelRecords = await commChannels.listLocalChannels()
    for (const record of channelRecords) {
      if (!record.wrappedSignSecretKey || !record.signPubKey) {
        continue
      }
      const signRaw = await unwrapSecret(oldKek, record.wrappedSignSecretKey)
      pendingWrites.push(async () => {
        const matched = (await commChannels.listLocalChannels()).find((item) => item.channelId === record.channelId)
        if (!matched || !matched.wrappedSignSecretKey) {
          return
        }
        const wrappedSignSecretKey = await wrapSecret(newKek, signRaw)
        const { localPutChannel } = await import('../comm/commDb.js')
        await localPutChannel({
          ...matched,
          wrappedSignSecretKey,
          updatedAt: new Date().toISOString(),
        })
      })
    }
  } catch {
    // 无 comm/未登录/无 channels store 时忽略
  }

  // 3) 订单临时私钥（仅当前账号的买家订单）
  const orders = (await localListOrders()).filter((order) => order.buyerAccountId === accountId)
  for (const order of orders) {
    if (order.role === 'buyer' && order.wrappedBuyerKemSecretKey) {
      const raw = await unwrapSecret(oldKek, order.wrappedBuyerKemSecretKey)
      pendingWrites.push(async () => {
        await localPutOrder({
          ...order,
          wrappedBuyerKemSecretKey: await wrapSecret(newKek, raw),
          updatedAt: new Date().toISOString(),
        })
      })
    }
  }

  // 阶段 2：全部解包成功后逐条写入新包裹
  for (const write of pendingWrites) {
    await write()
  }
}

/** 校验输入的交易密码（服务端账号属性缓存 verifier）；错误返回可读错误 */
export const verifyTradePassword = async (password: string): Promise<{ ok: boolean; error?: string }> => {
  let accountId = getTrade().account?.id ?? null
  if (!accountId) {
    accountId = (await refreshMe())?.account.id ?? null
  }
  if (!accountId) {
    return { ok: false, error: TRADE_ERROR_MESSAGES.UNAUTHENTICATED }
  }
  let verifier = getCachedTradeVerifier(accountId)
  if (!verifier) {
    const remote = await loadAccountTradeVerifier(accountId)
    if (remote.error) {
      return { ok: false, error: remote.error }
    }
    verifier = remote.verifier
  }
  if (!verifier) {
    return { ok: false, error: TRADE_ERROR_MESSAGES.E_TRADE_KEY_NOT_SET }
  }
  const ok = await verifyTradeVerifier(accountId, password, verifier)
  return ok ? { ok: true } : { ok: false, error: '交易密码不正确' }
}

// ---------------------------------------------------------------------------
// 查询
// ---------------------------------------------------------------------------

export const lookupUser = async (q: string): Promise<{ items: TradeLookupItem[]; total: number }> => {
  const trimmed = q.trim()
  if (!trimmed) {
    return { items: [], total: 0 }
  }
  try {
    return await lookupTradeUsers(trimmed)
  } catch (error) {
    setTrade({ lastError: tradeErrorMessage(error) })
    throw error
  }
}

/** 获取某个用户：仅精确匹配 username 或 accountId 才命中（避免前缀查询误把第一个候选当目标） */
export const getUser = async (q: string): Promise<TradeLookupItem | null> => {
  const result = await lookupUser(q)
  const trimmed = q.trim()
  return result.items.find((item) => item.username === trimmed || item.accountId === trimmed) ?? null
}

// ---------------------------------------------------------------------------
// 发起 / 确认 / 取消（新 points API，无钥匙/无签名；确认输入交易密码校验缓存 verifier）
// ---------------------------------------------------------------------------

export const createIdempotencyKey = (): string => {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
  return `idem-${Date.now().toString(36)}-${hex}`
}

export type InitiateTransferInput = {
  toAccountId: string
  amountCents: number
  memo?: string
  kind?: 'transfer' | 'payment'
  refId?: string
  idempotencyKey?: string
  source?: ConfirmDialogState['source']
  openDialog?: boolean
}

export type InitiateTransferResult =
  | {
      ok: true
      intent: TradeIntentFull
      summary: string
      needsConfirmation: true
      existing?: false
    }
  | {
      ok: false
      error: string
      code?: string
      existingIntentId?: string
      existingIntent?: unknown
    }

const describeTransferSummary = (
  intent: Pick<TradeIntentFull, 'amountCents' | 'toDisplayName' | 'toUsername' | 'memo' | 'kind'>
): string => {
  const amount = `${intent.amountCents} 积分`
  const target = intent.toDisplayName || intent.toUsername || '对方'
  const action = intent.kind === 'payment' ? '支付' : '转账'
  return `向 ${target} ${action} ${amount}${intent.memo ? `（备注：${intent.memo}）` : ''}`
}

export const initiateTransfer = async (
  input: InitiateTransferInput
): Promise<InitiateTransferResult> => {
  try {
    const res = await createTradeTransfer({
      toAccountId: input.toAccountId,
      amountCents: input.amountCents,
      ...(input.memo ? { memo: input.memo } : {}),
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.refId ? { refId: input.refId } : {}),
      idempotencyKey: input.idempotencyKey ?? createIdempotencyKey(),
    })
    rememberIntent(res.intent)
    const summary = describeTransferSummary(res.intent)
    const source = input.source ?? 'ui'
    if (input.openDialog !== false) {
      openConfirm(res.intent, { summary, source, ...(input.refId ? { orderId: input.refId } : {}) })
    }
    return { ok: true, intent: res.intent, summary, needsConfirmation: true }
  } catch (error) {
    if (error instanceof TradeApiError) {
      if (error.code === 'E_TRADE_ACTIVE_PENDING') {
        return {
          ok: false,
          error: TRADE_ERROR_MESSAGES.E_TRADE_ACTIVE_PENDING,
          code: error.code,
          ...(error.existingIntentId ? { existingIntentId: error.existingIntentId } : {}),
          ...(error.existingIntent ? { existingIntent: error.existingIntent } : {}),
        }
      }
      if (error.code === 'E_INSUFFICIENT_POINTS') {
        return { ok: false, error: TRADE_ERROR_MESSAGES.E_INSUFFICIENT_POINTS, code: error.code }
      }
      return {
        ok: false,
        error: tradeErrorMessage(error),
        ...(error.code ? { code: error.code } : {}),
      }
    }
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

export type ConfirmIntentResult = {
  ok: boolean
  error?: string
  locked?: boolean
  /** 支付已确认但卖家尚未收到 order.paid（已入 outbox，重连/刷新自动重发） */
  paidNoticePending?: boolean
  result?: { intent: TradeIntentSummary; points: { balanceCents: number }; ledger: TradeLedgerEntry[] }
}

/**
 * 确认一笔 pending 意图：
 * - 未解锁且未给密码 → 打开解锁/确认密码对话框返回 TRADE_LOCKED；
 * - 密码校验缓存 verifier（服务端账号属性 trade_password）→ POST /api/chat/points/transfers/{id}/confirm（无签名）；
 * - 支付意图（kind=payment, refId=orderId）确认成功后经 relay 发 `order.paid` 给卖家并标记本地订单 paid。
 */
export const confirmIntent = async (
  intent: TradeIntentFull,
  password?: string
): Promise<ConfirmIntentResult> => {
  // 未解锁需输入密码校验
  if (!isTradeUnlocked()) {
    if (password === undefined || password === null || password === '') {
      const trade = getTrade()
      if (trade.trade && trade.trade.keyRegistered === false) {
        openSetPassword()
      } else {
        setTrade({
          passwordDialog: {
            mode: 'confirm',
            intentId: intent.id,
            pendingAction: 'confirm_intent',
            error: null,
          },
        })
      }
      return { ok: false, error: 'TRADE_LOCKED', locked: true }
    }
    // 校验缓存 verifier 并用该密码解锁（派生 KEK）
    const unlocked = await unlockTrade(password, { closeDialog: true })
    if (!unlocked.ok) {
      return { ok: false, error: unlocked.error ?? '交易密码不正确', locked: true }
    }
  }
  const check = password ? await verifyTradePassword(password) : { ok: true }
  if (!check.ok) {
    setTrade({
      passwordDialog: {
        mode: 'confirm',
        intentId: intent.id,
        pendingAction: 'confirm_intent',
        error: '交易密码不正确，请重新输入',
      },
    })
    return { ok: false, error: '交易密码不正确', locked: true }
  }
  try {
    const result = await confirmTradeIntent(intent.id)
    setTrade((state) => ({
      confirmDialog: null,
      passwordDialog: null,
      lastConfirm: result.intent,
      intents: state.intents.map((item) => (item.id === intent.id ? result.intent : item)),
      points: {
        ...(state.points ?? { groupKey: 'normal', groupName: '普通组', concurrency: 4, balanceCents: 0 }),
        balanceCents: result.points.balanceCents,
        ...(typeof result.points.usedCents === 'number' ? { usedCents: result.points.usedCents } : {}),
        ...('remainingCents' in result.points
          ? { remainingCents: typeof result.points.remainingCents === 'number' ? result.points.remainingCents : null }
          : {}),
      },
      ledger: result.ledger.length > 0 ? [...result.ledger, ...state.ledger].slice(0, 200) : state.ledger,
    }))
    syncHivePointsMeta(result.points)
    let paidNoticePending = false
    if (intent.kind === 'payment' && intent.refId) {
      await markLocalOrderPaid(intent)
      // P1-5：确认成功立即写 outbox（paidNoticePending=true），再尝试发送 order.paid；
      // 离线/未送达保留 outbox，comm 重连或刷新时重发，并 toast 提示「卖家未收到付款通知，请重试」。
      const notified = await sendOrderPaidForOrder(intent.refId, intent.toAccountId)
      paidNoticePending = !notified
      if (!notified) {
        pushLocalNotice({ kind: 'order', text: TRADE_ERROR_MESSAGES.E_ORDER_PAID_NOTIFY_FAILED, orderId: intent.refId })
      }
    }
    void refreshTrade()
    return { ok: true, result, ...(paidNoticePending ? { paidNoticePending: true } : {}) }
  } catch (error) {
    if (error instanceof TradeApiError && error.code === 'E_INSUFFICIENT_POINTS') {
      return { ok: false, error: TRADE_ERROR_MESSAGES.E_INSUFFICIENT_POINTS }
    }
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

/** 构建 order.paid 帧（卖家仅接受 fromAccountId === 订单买家） */
const buildOrderPaidFrame = (order: LocalOrderRecord): Record<string, unknown> => ({
  type: 'order.paid',
  orderId: order.id,
  productId: order.productId,
  buyer: { accountId: order.buyerAccountId, username: order.buyerUsername },
  buyerKemPub: order.buyerKemPub ?? '',
  priceCents: order.priceCents,
})

/** 发送 order.paid 并返回是否送达（离线/未送达保留 outbox 标记） */
const sendOrderPaidForOrder = async (orderId: string, sellerAccountId?: string): Promise<boolean> => {
  const record = await localGetOrder(orderId)
  if (!record || record.role !== 'buyer') {
    return false
  }
  if (record.status === 'pending_payment' || record.status === 'cancelled') {
    return false
  }
  // 先落 outbox（paidNoticePending=true）：即使发送过程中断线/崩溃，重启后仍可重发
  if (!record.paidNoticePending) {
    await localPutOrder({ ...record, paidNoticePending: true, updatedAt: new Date().toISOString() })
  }
  const to = sellerAccountId || record.sellerAccountId
  if (!isCommOnline() || !to) {
    return false
  }
  const sent = await sendRelay(to, buildOrderPaidFrame(record)).catch(() => ({
    delivered: false,
    online: false,
    reason: 'E_COMM_OFFLINE',
  }))
  if (!sent.delivered) {
    return false
  }
  const fresh = (await localGetOrder(orderId)) ?? record
  await localPutOrder({ ...fresh, paidNoticePending: false, updatedAt: new Date().toISOString() })
  return true
}

/**
 * 重发 outbox：
 * - 买家 pending_payment 以外的 paidNoticePending 订单 → 重发 order.paid；
 * - 卖家 deliverPending 订单 → 重发 order.deliver（买家方仅接受 fromAccountId === 订单卖家）。
 */
export const flushOrderOutbox = async (): Promise<{ paidResent: number; deliverResent: number; failed: number }> => {
  const me = await resolveAccountId()
  if (!me || !isCommOnline()) {
    return { paidResent: 0, deliverResent: 0, failed: 0 }
  }
  let paidResent = 0
  let deliverResent = 0
  let failed = 0
  const all = await localListOrders()
  for (const order of all) {
    if (order.role === 'buyer' && order.buyerAccountId === me && order.paidNoticePending) {
      const ok = await sendOrderPaidForOrder(order.id)
      if (ok) {
        paidResent += 1
      } else {
        failed += 1
      }
    }
    if (order.role === 'seller' && order.sellerAccountId === me && order.deliverPending) {
      const buyerPub = order.buyerKemPub ?? ''
      if (!order.buyerAccountId || !order.deliveryCipher || !buyerPub) {
        continue
      }
      const sent = await sendRelay(order.buyerAccountId, {
        type: 'order.deliver',
        orderId: order.id,
        productId: order.productId,
        buyerAccountId: order.buyerAccountId,
        buyerKemPub: buyerPub,
        deliveryCipher: order.deliveryCipher,
      }).catch(() => ({ delivered: false, online: false, reason: 'E_COMM_OFFLINE' }))
      if (sent.delivered) {
        // 重发时重新读取最新记录，避免覆盖并发状态
        const fresh = (await localGetOrder(order.id)) ?? order
        const updated: LocalOrderRecord = { ...fresh, deliverPending: false, updatedAt: new Date().toISOString() }
        await localPutOrder(updated)
        upsertOrderState(updated)
        deliverResent += 1
      } else {
        failed += 1
      }
    }
  }
  return { paidResent, deliverResent, failed }
}

const markLocalOrderPaid = async (intent: TradeIntentFull): Promise<void> => {
  const orderId = intent.refId ?? ''
  if (!orderId) {
    return
  }
  const order = await localGetOrder(orderId)
  if (!order) {
    return
  }
  const updated: LocalOrderRecord = {
    ...order,
    status: 'paid',
    refIntentId: intent.id,
    paidAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  await localPutOrder(updated)
  upsertOrderState(updated)
  pushLocalNotice({ kind: 'order', text: `已支付订单「${updated.productName}」`, orderId: updated.id })
}

/** 取消 pending 意图（仅发起方）；成功后刷新列表 */
export const cancelIntent = async (
  intentId: string
): Promise<{ ok: boolean; error?: string }> => {
  try {
    const res = await cancelTradeIntent(intentId)
    const intent = res.intent ?? knownIntents.get(intentId) ?? null
    const refId = intent && intent.kind === 'payment' ? intent.refId ?? null : null
    setTrade((state) => ({
      confirmDialog: state.confirmDialog?.intentId === intentId ? null : state.confirmDialog,
      intents: state.intents.map((item) =>
        item.id === intentId ? { ...item, status: 'cancelled' as const } : item
      ),
    }))
    // P2-6：取消支付意图后同步取消对应的本地买家订单（pending_payment → cancelled）并通知卖家（P2-NEW-2）
    const orderId = refId ?? getTrade().confirmDialog?.orderId ?? null
    if (orderId) {
      const me = await resolveAccountId()
      const record = await localGetOrder(orderId)
      if (
        me &&
        record &&
        record.role === 'buyer' &&
        record.buyerAccountId === me &&
        record.status === 'pending_payment'
      ) {
        const updated: LocalOrderRecord = {
          ...record,
          status: 'cancelled',
          updatedAt: new Date().toISOString(),
        }
        await localPutOrder(updated)
        upsertOrderState(updated)
        notifySellerOrderCancel(updated)
      }
    }
    void refreshTrade()
    return { ok: true }
  } catch (error) {
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

/**
 * 买家取消本地待支付订单（无关联 pending 意图或意图已失效时的本地出口）：
 * - 仅订单买家可取消；仅 pending_payment 可取消；
 * - 尝试取消已知 pending 意图（若非 pending 仅本地信息）；本地订单置 cancelled；尽力通知卖家（order.cancel）。
 */
/** 买家重发付款通知（outbox 手动触发；订单 not found/非买家返回错误） */
export const resendOrderPaid = async (orderId: string): Promise<{ ok: boolean; error?: string }> => {
  const me = await resolveAccountId()
  if (!me) {
    return { ok: false, error: TRADE_ERROR_MESSAGES.UNAUTHENTICATED }
  }
  const record = await localGetOrder(orderId)
  if (!record || record.role !== 'buyer' || record.buyerAccountId !== me) {
    return { ok: false, error: TRADE_ERROR_MESSAGES.E_ORDER_NOT_FOUND }
  }
  if (record.status === 'pending_payment' || record.status === 'cancelled') {
    return { ok: false, error: TRADE_ERROR_MESSAGES.E_ORDER_INVALID_STATE }
  }
  const ok = await sendOrderPaidForOrder(orderId)
  if (!ok) {
    return { ok: false, error: TRADE_ERROR_MESSAGES.E_ORDER_PAID_NOTIFY_FAILED }
  }
  upsertOrderState((await localGetOrder(orderId)) ?? record)
  return { ok: true }
}

export const cancelLocalOrder = async (
  orderId: string
): Promise<{ ok: boolean; error?: string; code?: string }> => {
  const me = await resolveAccountId()
  if (!me) {
    return { ok: false, error: TRADE_ERROR_MESSAGES.UNAUTHENTICATED, code: 'UNAUTHENTICATED' }
  }
  const record = await localGetOrder(orderId)
  if (!record || record.buyerAccountId !== me || record.role !== 'buyer') {
    return { ok: false, error: TRADE_ERROR_MESSAGES.E_ORDER_NOT_FOUND, code: 'E_ORDER_NOT_FOUND' }
  }
  // P2-NEW-2：仅 pending_payment 可取消；已支付订单不可本地取消（退款走账本转账；保留「重发付款通知」）
  if (record.status !== 'pending_payment') {
    return { ok: false, error: TRADE_ERROR_MESSAGES.E_ORDER_INVALID_STATE, code: 'E_ORDER_INVALID_STATE' }
  }
  const intentId =
    record.refIntentId ??
    getTrade().intents.find(
      (item) => item.status === 'pending' && item.refId === orderId && item.fromAccountId === me
    )?.id ??
    null
  if (intentId) {
    // 取消 pending 意图；若服务端已失效（409/已过期/已取消），忽略并继续本地取消
    const cancelled = await cancelTradeIntent(intentId).catch(() => null)
    if (!cancelled) {
      try {
        const list = await listTradeIntents()
        const stillPending = list.items.find((item) => item.id === intentId && item.status === 'pending')
        if (stillPending) {
          return { ok: false, error: TRADE_ERROR_MESSAGES.E_TRADE_INVALID_STATE, code: 'E_TRADE_INVALID_STATE' }
        }
      } catch {
        // 查询失败：按已失效处理（本地取消仍可进行）
      }
    }
    setTrade((state) => ({
      confirmDialog: state.confirmDialog?.intentId === intentId ? null : state.confirmDialog,
      intents: state.intents.map((item) =>
        item.id === intentId ? { ...item, status: 'cancelled' as const } : item
      ),
    }))
  }
  const fresh = (await localGetOrder(orderId)) ?? record
  if (fresh.status !== 'pending_payment') {
    return { ok: false, error: TRADE_ERROR_MESSAGES.E_ORDER_INVALID_STATE, code: 'E_ORDER_INVALID_STATE' }
  }
  const updated: LocalOrderRecord = {
    ...fresh,
    status: 'cancelled',
    paidNoticePending: false,
    updatedAt: new Date().toISOString(),
  }
  await localPutOrder(updated)
  upsertOrderState(updated)
  notifySellerOrderCancel(fresh)
  return { ok: true }
}

/** 尽力通知卖家取消待支付订单（order.cancel；离线/异常静默） */
const notifySellerOrderCancel = (order: LocalOrderRecord): void => {
  if (!order.sellerAccountId || !isCommOnline()) {
    return
  }
  void sendRelay(order.sellerAccountId, {
    type: 'order.cancel',
    orderId: order.id,
    productId: order.productId,
    buyer: { accountId: order.buyerAccountId, username: order.buyerUsername },
  }).catch(() => {})
}

// ---------------------------------------------------------------------------
// 本地商品 CRUD（IndexedDB products；商户口令密钥 kemPub）
// ---------------------------------------------------------------------------

/**
 * 确保本账号的商户口令密钥对（随机 ML-KEM-768，私钥交易密码 KEK 包裹存 goodsKeys）；
 * 未解锁抛 E2EE_LOCKED。返回 kemPub。
 */
export const ensureGoodsKeyPair = async (accountId?: string): Promise<{ kemPub: string }> => {
  const me = accountId ?? getTrade().account?.id ?? null
  if (!me) {
    throw new Error(TRADE_ERROR_MESSAGES.UNAUTHENTICATED)
  }
  const kek = getUnlockedVaultKek()
  if (!kek) {
    throw Object.assign(new Error(TRADE_ERROR_MESSAGES.TRADE_LOCKED), { code: 'E2EE_LOCKED' })
  }
  const existing = await localGetGoodsKey(me)
  if (existing) {
    return { kemPub: existing.kemPub }
  }
  const pair = newGoodsKeyPair()
  if (!validateKeyPair(pair.publicKeyEnc, pair.publicKeySign)) {
    throw new Error('商户口令密钥生成失败')
  }
  const wrappedKemSecretKey = await wrapSecret(kek, pair.kemSecretKey)
  await localPutGoodsKey({
    accountId: me,
    kemPub: pair.publicKeyEnc,
    wrappedKemSecretKey,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  return { kemPub: pair.publicKeyEnc }
}

export const refreshProducts = async (): Promise<{ ok: boolean; error?: string }> => {
  try {
    await refreshLocalTradeData(getTrade().account?.id ?? null)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

export const getProduct = async (productId: string): Promise<TradeProductDTO | null> => {
  try {
    const me = await resolveAccountId()
    const record = await localGetProduct(productId)
    if (record && me && record.sellerAccountId === me) {
      return toProductDto(record, { sellerOnline: true, source: 'local' })
    }
    return getTrade().marketProducts.find((item) => item.id === productId) ?? null
  } catch (error) {
    setTrade({ lastError: tradeErrorMessage(error) })
    return null
  }
}

export const createProduct = async (
  input: TradeProductCreateRequest
): Promise<{ ok: boolean; product?: TradeProductDTO; error?: string }> => {
  try {
    const me = getTrade()
    const account = me.account ?? (await refreshMe())?.account ?? null
    if (!account) {
      return { ok: false, error: TRADE_ERROR_MESSAGES.UNAUTHENTICATED }
    }
    if (!isTradeUnlocked()) {
      return { ok: false, error: TRADE_ERROR_MESSAGES.TRADE_LOCKED }
    }
    const { kemPub } = await ensureGoodsKeyPair(account.id)
    const now = new Date().toISOString()
    const record: LocalProductRecord = {
      id: newId('product'),
      sellerAccountId: account.id,
      sellerUsername: account.username,
      sellerDisplayName: account.displayName || account.username,
      name: input.name,
      description: input.description ?? '',
      priceCents: input.priceCents,
      inputSchema: input.inputSchema ?? null,
      status: 'active',
      kemPub,
      createdAt: now,
      updatedAt: now,
    }
    await localPutProduct(record)
    const dto = toProductDto(record, { sellerOnline: true, source: 'local' })
    setTrade((state) => ({
      products: [dto, ...state.products.filter((item) => item.id !== record.id)],
      myProducts: [dto, ...state.myProducts.filter((item) => item.id !== record.id)],
    }))
    return { ok: true, product: dto }
  } catch (error) {
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

export const updateProduct = async (
  productId: string,
  patch: TradeProductPatchRequest
): Promise<{ ok: boolean; product?: TradeProductDTO; error?: string }> => {
  try {
    const me = await resolveAccountId()
    if (!me) {
      return { ok: false, error: TRADE_ERROR_MESSAGES.UNAUTHENTICATED }
    }
    const record = await localGetProduct(productId)
    if (!record || record.sellerAccountId !== me) {
      return { ok: false, error: TRADE_ERROR_MESSAGES.E_PRODUCT_NOT_FOUND }
    }
    const updated: LocalProductRecord = {
      ...record,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.priceCents !== undefined ? { priceCents: patch.priceCents } : {}),
      ...(patch.inputSchema !== undefined ? { inputSchema: patch.inputSchema } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      updatedAt: new Date().toISOString(),
    }
    await localPutProduct(updated)
    const dto = toProductDto(updated, { sellerOnline: true, source: 'local' })
    const replace = (list: TradeProductDTO[]) => list.map((item) => (item.id === productId ? dto : item))
    setTrade((state) => ({
      products:
        updated.status === 'active'
          ? replace(state.products)
          : state.products.filter((item) => item.id !== productId),
      myProducts: replace(state.myProducts),
    }))
    return { ok: true, product: dto }
  } catch (error) {
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

/** 下架商品（status='unlisted'）；不删除 */
export const unlistProduct = async (
  productId: string
): Promise<{ ok: boolean; product?: TradeProductDTO; error?: string }> =>
  updateProduct(productId, { status: 'unlisted' })

/** 重新上架 */
export const relistProduct = async (
  productId: string
): Promise<{ ok: boolean; product?: TradeProductDTO; error?: string }> =>
  updateProduct(productId, { status: 'active' })

// ---------------------------------------------------------------------------
// 浏览任意卖家子域 `GET {USER_HOST_TEMPLATE}/goods/`
// ---------------------------------------------------------------------------

export type MarketProduct = LocalProductRecord & {
  sellerUsername: string
  sellerDisplayName: string
  sellerAccountId: string
  kemPub: string
}

export type BrowseMarketResult =
  | { ok: true; username: string; items: TradeProductDTO[]; sellerOnline: boolean }
  | { ok: false; error: string; code?: string }

/**
 * 浏览任意卖家的子域商品（浏览器直接 fetch `{seller}.user.chat.fde2e.com/goods/`，CORS `*`）：
 * - 成功 200：解析 `{items,total}` 合并进 store.marketProducts（本地 id 去重；商城商品带 sellerUsername 等）；
 * - 503（卖家不在线/子域网关 OFFLINE）/网络错误：返回 `E_SELLER_OFFLINE`（「商家不在线」）。
 */
export const browseSellerProducts = async (username: string): Promise<BrowseMarketResult> => {
  const normalized = username.trim().replace(/^@/, '').toLowerCase()
  if (!normalized) {
    return { ok: false, error: '请输入卖家用户名', code: 'E_VALIDATION' }
  }
  let url: string
  try {
    url = userHostUrl(normalized, '/goods/')
  } catch {
    return { ok: false, error: '卖家用户名不合法', code: 'E_VALIDATION' }
  }
  let response: Response
  try {
    response = await fetch(url, { method: 'GET', headers: { Accept: 'application/json' } })
  } catch {
    return { ok: false, error: TRADE_ERROR_MESSAGES.E_SELLER_OFFLINE, code: 'E_SELLER_OFFLINE' }
  }
  if (response.status === 404) {
    return { ok: false, error: '卖家不存在', code: 'E_SELLER_NOT_FOUND' }
  }
  if (response.status === 503 || response.status === 502 || response.status === 504) {
    return { ok: false, error: TRADE_ERROR_MESSAGES.E_SELLER_OFFLINE, code: 'E_SELLER_OFFLINE' }
  }
  if (!response.ok) {
    return {
      ok: false,
      error: `浏览商品失败（${response.status}）`,
      code: `HTTP_${response.status}`,
    }
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return { ok: false, error: '商品响应不是合法 JSON', code: 'E_PROTOCOL' }
  }
  const record = body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  const rawItems = Array.isArray(record.items) ? (record.items as Array<Record<string, unknown>>) : []
  const sellerAccountId =
    typeof rawItems[0]?.sellerAccountId === 'string' ? (rawItems[0].sellerAccountId as string) : ''
  const sellerDisplayName =
    typeof rawItems[0]?.sellerDisplayName === 'string' && rawItems[0].sellerDisplayName
      ? (rawItems[0].sellerDisplayName as string)
      : normalized
  const now = new Date().toISOString()
  const products: TradeProductDTO[] = rawItems
    .filter((item) => typeof item?.id === 'string' && typeof item?.name === 'string')
    .map((item) => ({
      id: String(item.id),
      sellerAccountId: typeof item.sellerAccountId === 'string' ? item.sellerAccountId : sellerAccountId,
      sellerUsername: normalized,
      sellerDisplayName: typeof item.sellerDisplayName === 'string' ? item.sellerDisplayName : sellerDisplayName,
      name: String(item.name),
      description: typeof item.description === 'string' ? item.description : '',
      priceCents: typeof item.priceCents === 'number' ? item.priceCents : 0,
      inputSchema: item.inputSchema ?? null,
      publicKeyEnc: typeof item.publicKeyEnc === 'string' ? item.publicKeyEnc : '',
      sellerOnline: true,
      status: 'active',
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : now,
      source: 'remote',
    }))
  setTrade((state) => {
    const others = state.marketProducts.filter((item) => item.sellerUsername !== normalized)
    return { marketProducts: [...products, ...others] }
  })
  return { ok: true, username: normalized, items: products, sellerOnline: true }
}

// ---------------------------------------------------------------------------
// 订单：创建（买家：加密 → POST 卖家子域 → 发起 payment 意图 → 确认图层）
// ---------------------------------------------------------------------------

export type CreateOrderOptions = {
  idempotencyKey?: string
  source?: ConfirmDialogState['source']
  openDialog?: boolean
  summary?: string
  /** 可选：已加密好的买家输入信封 */
  buyerInputCipher?: unknown
  /** 可选：订单中的买家临时公钥/私钥（若调用方已生成；否则内部生成） */
  buyerKemPub?: string
  buyerKemSecretKey?: Uint8Array
  buyerKemSecretKeyWrapped?: string
  orderId?: string
}

export type CreateOrderResult =
  | {
      ok: true
      order: TradeOrderDTO
      intent: TradeIntentFull
      summary: string
      needsConfirmation: true
    }
  | {
      ok: false
      error: string
      code?: string
      existingIntentId?: string
    }

/**
 * 买家下单：
 * 1) 生成订单 id + 买家临时 ML-KEM-768 密钥对（KEK 包裹私钥存本地订单）；
 * 2) 用卖家商品 `publicKeyEnc`（goods kemPub）加密买家输入；
 * 3) `POST https://{seller}.user.chat.fde2e.com/goods/{productId}/orders`（跨源 fetch）；卖家不在线/503 → E_SELLER_OFFLINE；
 * 4) 写本地 orders（role='buyer', status='pending_payment'）；
 * 5) 发起 `points/transfers`（kind='payment', refId=orderId, amount=priceCents, to=seller）→ 打开确认图层。
 */
export const createOrder = async (
  product: TradeProductDTO,
  buyerPayload: unknown,
  options: CreateOrderOptions = {}
): Promise<CreateOrderResult> => {
  try {
    const me = getTrade().account ?? (await refreshMe())?.account ?? null
    if (!me) {
      return { ok: false, error: TRADE_ERROR_MESSAGES.UNAUTHENTICATED, code: 'UNAUTHENTICATED' }
    }
    if (product.status !== 'active') {
      return { ok: false, error: TRADE_ERROR_MESSAGES.E_PRODUCT_UNAVAILABLE, code: 'E_PRODUCT_UNAVAILABLE' }
    }
    if (!validateKemPublicKey(product.publicKeyEnc)) {
      return { ok: false, error: '商家加密公钥不合法，无法下单', code: 'E_INVALID_SELLER_KEY' }
    }
    const kek = getUnlockedVaultKek()
    if (!kek) {
      return { ok: false, error: TRADE_ERROR_MESSAGES.TRADE_LOCKED, code: 'E2EE_LOCKED' }
    }
    // 求卖家 accountId：商品需包含 sellerAccountId（来自子域响应或本地）；否则通过用户名查
    let sellerAccountId = product.sellerAccountId
    if (!sellerAccountId && product.sellerUsername) {
      const looked = await getUser(product.sellerUsername)
      sellerAccountId = looked?.accountId ?? ''
    }
    if (!sellerAccountId) {
      return { ok: false, error: '无法确定卖家账号 ID', code: 'E_SELLER_UNKNOWN' }
    }
    const orderId = options.orderId ?? newId('order')
    const pair = generateKeyPair()
    const buyerKemPub = options.buyerKemPub ?? pair.publicKeyEnc
    const buyerKemSecretKey = options.buyerKemSecretKey ?? pair.kemSecretKey
    const wrappedBuyerKemSecretKey =
      options.buyerKemSecretKeyWrapped ?? (await wrapSecret(kek, buyerKemSecretKey))
    const buyerInputCipher =
      options.buyerInputCipher ?? (await encryptEnvelope(product.publicKeyEnc, buyerPayload ?? {}))
    // POST 卖家子域 /goods/{id}/orders（CORS *）
    let orderUrl: string
    try {
      orderUrl = userHostUrl(product.sellerUsername, `/goods/${encodeURIComponent(product.id)}/orders`)
    } catch {
      return { ok: false, error: '卖家用户名不合法', code: 'E_VALIDATION' }
    }
    let response: Response
    try {
      response = await fetch(orderUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          orderId,
          productId: product.id,
          buyer: { accountId: me.id, username: me.username },
          buyerKemPub,
          buyerInputCipher,
          priceCents: product.priceCents,
        }),
      })
    } catch {
      return { ok: false, error: TRADE_ERROR_MESSAGES.E_SELLER_OFFLINE, code: 'E_SELLER_OFFLINE' }
    }
    if (response.status === 503 || response.status === 502 || response.status === 504) {
      return { ok: false, error: TRADE_ERROR_MESSAGES.E_SELLER_OFFLINE, code: 'E_SELLER_OFFLINE' }
    }
    if (!response.ok) {
      return {
        ok: false,
        error: response.status === 404 ? TRADE_ERROR_MESSAGES.E_PRODUCT_NOT_FOUND : `下单失败（${response.status}）`,
        code: response.status === 404 ? 'E_PRODUCT_NOT_FOUND' : `HTTP_${response.status}`,
      }
    }
    const now = new Date().toISOString()
    const order: LocalOrderRecord = {
      id: orderId,
      productId: product.id,
      productName: product.name,
      sellerAccountId,
      sellerUsername: product.sellerUsername,
      sellerDisplayName: product.sellerDisplayName || product.sellerUsername,
      buyerAccountId: me.id,
      buyerUsername: me.username,
      buyerDisplayName: me.displayName || me.username,
      priceCents: product.priceCents,
      status: 'pending_payment',
      role: 'buyer',
      buyerKemPub,
      buyerInputCipher,
      wrappedBuyerKemSecretKey,
      createdAt: now,
      paidAt: null,
      deliveredAt: null,
      updatedAt: now,
    }
    await localPutOrder(order)
    upsertOrderState(order)
    // 发起 payment 意图（points/transfers）→ 打开确认图层
    let intent: TradeIntentFull
    try {
      const intentResult = await createTradeTransfer({
        toAccountId: sellerAccountId,
        amountCents: product.priceCents,
        kind: 'payment',
        refId: orderId,
        memo: `订单 ${orderId}`,
        idempotencyKey: options.idempotencyKey ?? createIdempotencyKey(),
      })
      intent = intentResult.intent
    } catch (intentError) {
      // P1-8：意图创建失败（E_TRADE_ACTIVE_PENDING/余额不足等）→ 回滚本地订单（置 cancelled）并尽力通知卖家取消
      const rolled: LocalOrderRecord = {
        ...order,
        status: 'cancelled',
        updatedAt: new Date().toISOString(),
      }
      await localPutOrder(rolled).catch(() => {})
      upsertOrderState(rolled)
      notifySellerOrderCancel(rolled)
      throw intentError
    }
    rememberIntent(intent)
    order.refIntentId = intent.id
    await localPutOrder(order)
    upsertOrderState(order)
    const summary =
      options.summary ?? `购买「${product.name}」，支付 ${product.priceCents} 积分给 ${product.sellerDisplayName || product.sellerUsername}`
    if (options.openDialog !== false) {
      openConfirm(intent, { summary, source: options.source ?? 'ui', orderId })
    }
    return {
      ok: true,
      order: toOrderDto(order),
      intent,
      summary,
      needsConfirmation: true,
    }
  } catch (error) {
    if (error instanceof TradeApiError && error.code === 'E_TRADE_ACTIVE_PENDING') {
      return {
        ok: false,
        error: TRADE_ERROR_MESSAGES.E_TRADE_ACTIVE_PENDING,
        code: error.code,
        ...(error.existingIntentId ? { existingIntentId: error.existingIntentId } : {}),
      }
    }
    if (error instanceof TradeApiError && error.code) {
      return { ok: false, error: tradeErrorMessage(error), code: error.code }
    }
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

/**
 * 刷新本地订单到 store.orders：始终加载当前账号的全部可见订单（买+卖），不用 role 参数过滤覆盖
 * （商户信号 isMerchant 依赖 store.orders 包含卖家订单；按角色展示由各 Tab 自行过滤）。
 * role 参数仅为兼容旧调用保留（已忽略）。
 */
export const refreshOrders = async (
  role: 'all' | 'buyer' | 'seller' = 'all'
): Promise<{ ok: boolean; error?: string }> => {
  // role 仅保留兼容旧调用（始终加载全部可见订单，避免买方刷新清掉卖家订单影响商户信号）
  void role
  try {
    const me = (await resolveAccountId()) ?? null
    if (!me) {
      // P1-NEW-2：未登录/无账号不返回全库订单（防跨账号读残留）
      setTrade({ orders: [] })
      return { ok: true }
    }
    const orders = await localListOrders()
    const visible = orders.filter(
      (item) => item.buyerAccountId === me || item.sellerAccountId === me
    )
    setTrade({ orders: visible.map((item) => toOrderDto(item)) })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

export const getOrder = async (orderId: string): Promise<TradeOrderDTO | null> => {
  try {
    const me = await resolveAccountId()
    const record = await localGetOrder(orderId)
    if (record && me && (record.buyerAccountId === me || record.sellerAccountId === me)) {
      const dto = toOrderDto(record)
      upsertOrderState(record)
      return dto
    }
    const visible = getTrade().orders.find((item) => item.id === orderId)
    if (visible && me && (visible.buyerAccountId === me || visible.sellerAccountId === me)) {
      return visible
    }
    return null
  } catch (error) {
    setTrade({ lastError: tradeErrorMessage(error) })
    return null
  }
}

/** 解密信封的通用内部辅助：未解锁返回 TRADE_LOCKED 并打开解锁对话框（若 openDialog） */
const decryptWithKemSecret = async (
  kemSecretKey: Uint8Array,
  envelope: unknown
): Promise<{ ok: true; data: unknown } | { ok: false; error: string; locked?: boolean }> => {
  const parsed = parseEnvelope(envelope)
  if (!parsed) {
    return { ok: false, error: 'INVALID_ENVELOPE' }
  }
  try {
    const data = await decryptEnvelope(kemSecretKey, parsed)
    return { ok: true, data }
  } catch (error) {
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

/**
 * 卖家解密订单的买家输入（buyerInputCipher）：
 * 用交易密码 KEK 解包 goodsKeys 的私钥 → decryptEnvelope；未解锁返回 TRADE_LOCKED 并打开解锁对话框。
 */
export const decryptOrderInput = async (
  order: TradeOrderDTO,
  options: { openDialog?: boolean } = {}
): Promise<{ ok: true; data: unknown; orderId: string } | { ok: false; error: string; locked?: boolean }> => {
  const me = await resolveAccountId()
  if (!me) {
    return { ok: false, error: TRADE_ERROR_MESSAGES.UNAUTHENTICATED }
  }
  if (order.sellerAccountId !== me || order.role === 'buyer') {
    return { ok: false, error: '只有卖家可以解密买家输入' }
  }
  const cipher = order.buyerInputCipher ?? null
  if (!cipher) {
    return { ok: false, error: '订单尚无买家输入密文' }
  }
  const kek = getUnlockedVaultKek()
  if (!kek) {
    if (options.openDialog !== false) {
      openUnlock({
        reason: '解密订单内容需要输入交易密码',
        pendingAction: 'decrypt_order',
        orderId: order.id,
      })
    }
    return { ok: false, error: 'TRADE_LOCKED', locked: true }
  }
  try {
    const { unwrapSecret } = await import('../e2ee/index.js')
    const goodsKey = me ? await localGetGoodsKey(me) : undefined
    if (!goodsKey) {
      return { ok: false, error: '尚未生成本地商户口令密钥' }
    }
    const kemSecret = await unwrapSecret(kek, goodsKey.wrappedKemSecretKey)
    const result = await decryptWithKemSecret(kemSecret, cipher)
    if (!result.ok) {
      return result
    }
    return { ok: true, data: result.data, orderId: order.id }
  } catch (error) {
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

/**
 * 卖家发货：用订单里的 `buyerKemPub`（买家临时公钥）加密 deliveryPayload → 经 relay 发 `order.deliver`
 * 给买家 → 本地订单标 delivered；买家不在线时 relay 返回 OFFLINE，本地订单保持 paid 但标记 deliveredAt（可重发）。
 */
export const deliverOrder = async (
  order: TradeOrderDTO,
  deliveryPayload: unknown
): Promise<{ ok: true; order: TradeOrderDTO; offline?: boolean; message?: string } | { ok: false; error: string; locked?: boolean }> => {
  const me = await resolveAccountId()
  if (!me) {
    return { ok: false, error: TRADE_ERROR_MESSAGES.UNAUTHENTICATED }
  }
  if (order.sellerAccountId !== me || order.role === 'buyer') {
    return { ok: false, error: '只有卖家可以发货' }
  }
  if (!isTradeUnlocked()) {
    openUnlock({
      reason: '发货前需要验证交易密码',
      pendingAction: 'deliver_order',
      orderId: order.id,
    })
    return { ok: false, error: 'TRADE_LOCKED', locked: true }
  }
  if (order.status !== 'paid' && order.status !== 'delivered') {
    return { ok: false, error: TRADE_ERROR_MESSAGES.E_ORDER_INVALID_STATE }
  }
  const buyerPub = order.buyerKemPub ?? order.buyerPublicKeyEnc ?? ''
  if (!validateKemPublicKey(buyerPub)) {
    return { ok: false, error: '买家加密公钥不合法' }
  }
  try {
    const record = await localGetOrder(order.id)
    if (!record || record.sellerAccountId !== me) {
      return { ok: false, error: TRADE_ERROR_MESSAGES.E_ORDER_NOT_FOUND }
    }
    if (record.status !== 'paid' && record.status !== 'delivered') {
      return { ok: false, error: TRADE_ERROR_MESSAGES.E_ORDER_INVALID_STATE }
    }
    const deliveryCipher = await encryptEnvelope(buyerPub, deliveryPayload ?? {})
    const deliveredAt = new Date().toISOString()
    // 先落 outbox（deliverPending=true）：离线/未送达保留，comm 重连或刷新时自动重发
    const updated: LocalOrderRecord = {
      ...record,
      status: 'delivered',
      deliveryCipher,
      deliveredAt,
      deliverPending: true,
      updatedAt: deliveredAt,
    }
    await localPutOrder(updated)
    upsertOrderState(updated)
    const relayed = await sendRelay(record.buyerAccountId, {
      type: 'order.deliver',
      orderId: record.id,
      productId: record.productId,
      buyerAccountId: record.buyerAccountId,
      buyerKemPub: buyerPub,
      deliveryCipher,
    }).catch(() => ({ delivered: false, online: false, reason: 'E_COMM_OFFLINE' }))
    if (!relayed.delivered) {
      const message = `买家不在线，发货内容已加密保存；买家上线/重连后将自动重发（也可手动重新发货，订单 ${record.id}）`
      pushLocalNotice({ kind: 'order', text: message, orderId: record.id })
      return { ok: true, order: toOrderDto(updated), offline: true, message }
    }
    const fresh: LocalOrderRecord = { ...updated, deliverPending: false, updatedAt: new Date().toISOString() }
    await localPutOrder(fresh)
    upsertOrderState(fresh)
    return { ok: true, order: toOrderDto(fresh) }
  } catch (error) {
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

/** 买家读取并解密交付内容（本地订单的 deliveryCipher + KEK 解包临时私钥；或已收到 deliveryData） */
export const readOrderDelivery = async (
  orderId: string,
  options: { openDialog?: boolean } = {}
): Promise<{ ok: true; data: unknown; orderId: string } | { ok: false; error: string; locked?: boolean }> => {
  const me = await resolveAccountId()
  if (!me) {
    return { ok: false, error: TRADE_ERROR_MESSAGES.UNAUTHENTICATED }
  }
  const record = await localGetOrder(orderId)
  if (!record || record.buyerAccountId !== me) {
    return { ok: false, error: '订单不存在' }
  }
  if (record.deliveryData !== undefined && record.deliveryData !== null) {
    return { ok: true, data: record.deliveryData, orderId }
  }
  if (!record.deliveryCipher) {
    return { ok: false, error: '订单尚未交付' }
  }
  const kek = getUnlockedVaultKek()
  if (!kek) {
    if (options.openDialog !== false) {
      openUnlock({
        reason: '读取交付内容需要输入交易密码',
        pendingAction: 'read_delivery',
        orderId,
      })
    }
    return { ok: false, error: 'TRADE_LOCKED', locked: true }
  }
  try {
    const { unwrapSecret } = await import('../e2ee/index.js')
    if (!record.wrappedBuyerKemSecretKey) {
      return { ok: false, error: '订单缺少临时解密密钥' }
    }
    const kemSecret = await unwrapSecret(kek, record.wrappedBuyerKemSecretKey)
    const result = await decryptWithKemSecret(kemSecret, record.deliveryCipher)
    if (!result.ok) {
      return result
    }
    const updated: LocalOrderRecord = {
      ...record,
      status: 'delivered',
      deliveryData: result.data,
      deliveredAt: record.deliveredAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    await localPutOrder(updated)
    await localPutDelivery({ orderId, data: result.data, receivedAt: Date.now() })
    upsertOrderState(updated)
    return { ok: true, data: result.data, orderId }
  } catch (error) {
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

// ---------------------------------------------------------------------------
// relay 入站处理：order.paid（卖家收到订单通知）/ order.deliver（买家收到交付）
// ---------------------------------------------------------------------------

/** 待处理订单 relay 帧队列（P1-NEW-3：本地无账号时不丢帧，账号可用后重放） */
const pendingOrderRelayFrames: Array<{ fromAccountId: string; frame: Record<string, unknown> }> = []
let flushingPendingFrames = false

/** 账号可用/重连/刷新时重放暂存的订单 relay 帧（幂等去重） */
export const flushPendingOrderFrames = async (): Promise<number> => {
  if (flushingPendingFrames || pendingOrderRelayFrames.length === 0) {
    return 0
  }
  if (!localAccountId()) {
    return 0
  }
  flushingPendingFrames = true
  let processed = 0
  try {
    while (pendingOrderRelayFrames.length > 0) {
      const next = pendingOrderRelayFrames.shift()
      if (!next) {
        break
      }
      try {
        await processOrderRelayFrame(next.fromAccountId, next.frame)
        processed += 1
      } catch {
        // 单帧失败不阻塞后续；帧不重新入队（避免死循环）
      }
    }
  } finally {
    flushingPendingFrames = false
  }
  return processed
}

/** 入队暂存订单帧（按 type+orderId+密文/状态去重） */
const queueOrderRelayFrame = (fromAccountId: string, frame: Record<string, unknown>): void => {
  const type = typeof frame.type === 'string' ? frame.type : ''
  const orderId = typeof frame.orderId === 'string' ? frame.orderId : ''
  const signature = `${type}|${orderId}|${JSON.stringify(frame.deliveryCipher ?? null)}`
  if (pendingOrderRelayFrames.some((item) => `${item.frame.type}|${String(item.frame.orderId)}|${JSON.stringify(item.frame.deliveryCipher ?? null)}` === signature)) {
    return
  }
  pendingOrderRelayFrames.push({ fromAccountId, frame })
}

/** 本地事件总线发布商品订单事件（无 server 请求；失败静默） */
const publishProductOrderEvent = (productId: string, data: Record<string, unknown>): void => {
  void import('../events/someevents.js')
    .then((mod) => mod.someevents.publishProductOrder(`product:${productId}:orders`, data))
    .catch(() => {})
}

/**
 * 卖家订单支付事件（账本核验通过、状态变为 paid 后发布到本地事件总线）：
 * 订阅 `from=<会话id>` 的 product:<id>:orders 订阅会被 someevents 注入会话并唤醒 AI 回合；
 * `from=miniapp:<appId>` 仅投递小程序。重复 order.paid 不会走到这里（幂等返回）。
 */
const publishSellerOrderPaidEvent = (order: LocalOrderRecord, paidAt: string): void => {
  publishProductOrderEvent(order.productId, {
    type: 'order.paid',
    orderId: order.id,
    productId: order.productId,
    productName: order.productName,
    priceCents: order.priceCents,
    buyer: { accountId: order.buyerAccountId, username: order.buyerUsername },
    sellerAccountId: order.sellerAccountId,
    status: 'paid',
    paidAt,
  })
}

/**
 * 处理 relay 帧的 order.paid / order.deliver / order.cancel；返回是否已处理。
 * 来源校验（P1-6，伪造帧一律忽略并记 notice/日志）：
 * - 卖家收 order.paid：fromAccountId 必须 === 本地 seller 订单的 buyerAccountId，当前账号必须是该单卖家；
 *   本地必须有该 pending_payment 订单（不凭帧创建假单）；并以 points ledger 精确复核：
 *   refId=orderId && deltaCents===order.priceCents && counterpartyAccountId===buyerAccountId && reason==='payment'；
 *   账本接口不可用 → fail-closed（保持 pending_payment + paidVerifyPending，提示并允许重新核验/重试）；
 * - 买家收 order.deliver：fromAccountId 必须 === 本地 buyer 订单的 sellerAccountId，当前账号必须是该单买家；
 * - 买家收 order.cancel：fromAccountId 必须 === 本地 buyer 订单的 buyerAccountId（同步取消 pending_payment）。
 * P1-NEW-3：取账号走同步本地会话（不发起网络）；本地无账号时帧入队等待账号可用后重放，不静默丢弃。
 */
export const handleOrderRelayFrame = async (
  fromAccountId: string,
  frame: Record<string, unknown>
): Promise<boolean> => {
  const type = frame.type
  if (type !== 'order.paid' && type !== 'order.deliver' && type !== 'order.cancel') {
    return false
  }
  const me = localAccountId()
  if (!me) {
    // 本地会话无账号（登录 bootstrap 中/未登录）：暂存待账号可用后重放，不吞帧
    queueOrderRelayFrame(fromAccountId, frame)
    return true
  }
  return await processOrderRelayFrame(fromAccountId, frame)
}

const processOrderRelayFrame = async (
  fromAccountId: string,
  frame: Record<string, unknown>
): Promise<boolean> => {
  const type = frame.type
  const me = localAccountId()
  if (!me) {
    return false
  }
  if (type === 'order.paid') {
    const orderId = typeof frame.orderId === 'string' ? frame.orderId : ''
    if (!orderId) {
      return true
    }
    const record = await localGetOrder(orderId)
    // 不凭据创建假单：必须已有本地 pending seller 订单；来源必须是该单买家；本人必须是该单卖家
    if (!record || record.role !== 'seller' || record.sellerAccountId !== me) {
      return true
    }
    if (record.buyerAccountId !== fromAccountId) {
      return true
    }
    if (record.status !== 'pending_payment' && record.status !== 'paid' && record.status !== 'delivered') {
      return true
    }
    if (record.status === 'paid' || record.status === 'delivered') {
      // 重复 order.paid（已核验已置 paid）：幂等忽略，不重复 notice（P2-NEW-6）
      return true
    }
    const ledger = await verifySellerPaymentInLedger(record)
    const frameKemPub = typeof frame.buyerKemPub === 'string' && frame.buyerKemPub ? frame.buyerKemPub : undefined
    if (ledger === 'not_found') {
      // 账本中无精确匹配入账（少付/非买家/非 payment/旧 refId 复用）→ 拒绝
      pushLocalNotice({
        kind: 'order',
        text: `订单「${record.productName}」付款校验失败，已忽略付款通知（订单 ${orderId}）`,
        orderId,
      })
      return true
    }
    if (ledger === 'unavailable') {
      // fail-closed（P1-NEW-1）：账本核实不可用时不置 paid；保留 pending_payment + 待核验标记，
      // 提示卖家并可在账本恢复后「重新核验」（不发货）
      const pending: LocalOrderRecord = {
        ...record,
        status: 'pending_payment',
        paidVerifyPending: true,
        buyerKemPub: record.buyerKemPub ?? frameKemPub,
        updatedAt: new Date().toISOString(),
      }
      await localPutOrder(pending)
      upsertOrderState(pending)
      pushLocalNotice({
        kind: 'order',
        text: `无法核验订单「${record.productName}」的付款，卖家暂不能发货（账本恢复后可重新核验，订单 ${orderId}）`,
        orderId,
      })
      return true
    }
    const now = new Date().toISOString()
    const updated: LocalOrderRecord = {
      ...record,
      status: 'paid',
      buyerKemPub: record.buyerKemPub ?? frameKemPub,
      paidAt: record.paidAt ?? now,
      paidVerifyPending: false,
      updatedAt: now,
    }
    await localPutOrder(updated)
    upsertOrderState(updated)
    pushLocalNotice({
      kind: 'order',
      text: `收到买家 @${record.buyerUsername} 的付款，订单「${record.productName}」待发货`,
      orderId,
    })
    // 账本核验通过、状态 pending_payment → paid：发布本地 order.paid 事件（订阅 from=会话 的会话 AI 被唤醒；
    // from=miniapp:* 仅投递小程序；order.created 不经过此分支）
    publishSellerOrderPaidEvent(updated, updated.paidAt ?? now)
    return true
  }
  if (type === 'order.deliver') {
    const orderId = typeof frame.orderId === 'string' ? frame.orderId : ''
    if (!orderId) {
      return true
    }
    const record = await localGetOrder(orderId)
    // 买家收交付：本地必须是该单买家，来源必须是该单卖家
    if (!record || record.role !== 'buyer' || record.buyerAccountId !== me) {
      return true
    }
    if (record.sellerAccountId !== fromAccountId) {
      return true
    }
    if (record.status === 'cancelled' || record.status === 'pending_payment') {
      return true
    }
    const deliveryCipher = frame.deliveryCipher
    if (deliveryCipher === undefined || deliveryCipher === null) {
      return true
    }
    // 重复交付（同一密文已应用）：幂等忽略，不重复 notice（P2-NEW-6）
    if (JSON.stringify(record.deliveryCipher ?? null) === JSON.stringify(deliveryCipher)) {
      return true
    }
    const now = new Date().toISOString()
    const updated: LocalOrderRecord = {
      ...record,
      deliveryCipher,
      status: 'delivered',
      deliveredAt: record.deliveredAt ?? now,
      updatedAt: now,
    }
    await localPutOrder(updated)
    upsertOrderState(updated)
    pushLocalNotice({
      kind: 'delivery',
      text: `卖家已发货：订单「${updated.productName}」，请查看交付内容`,
      orderId,
    })
    return true
  }
  if (type === 'order.cancel') {
    const orderId = typeof frame.orderId === 'string' ? frame.orderId : ''
    if (!orderId) {
      return true
    }
    const record = await localGetOrder(orderId)
    if (!record || record.role !== 'seller' || record.sellerAccountId !== me) {
      return true
    }
    if (record.buyerAccountId !== fromAccountId) {
      return true
    }
    if (record.status !== 'pending_payment') {
      return true
    }
    const updated: LocalOrderRecord = {
      ...record,
      status: 'cancelled',
      updatedAt: new Date().toISOString(),
    }
    await localPutOrder(updated)
    upsertOrderState(updated)
    return true
  }
  return false
}

/**
 * 卖家复核买家付款（精确匹配 + fail-closed）：
 * 查询本人 points ledger 是否存在 `refId===order.id && deltaCents===order.priceCents &&
 * counterpartyAccountId===order.buyerAccountId && reason==='payment'` 的入账。
 * 返回 'verified' | 'not_found'（接口成功但无匹配）| 'unavailable'（接口不可用，调用方 fail-closed）。
 */
const verifySellerPaymentInLedger = async (
  order: LocalOrderRecord
): Promise<'verified' | 'not_found' | 'unavailable'> => {
  if (typeof fetch !== 'function') {
    return 'unavailable'
  }
  const matches = (entry: TradeLedgerEntry): boolean =>
    entry.refId === order.id &&
    entry.deltaCents === order.priceCents &&
    entry.counterpartyAccountId === order.buyerAccountId &&
    entry.reason === 'payment'
  try {
    let cursor: string | undefined
    for (let page = 0; page < 20; page += 1) {
      const res = await listTradeLedger({ limit: 100, ...(cursor ? { cursor } : {}) })
      if (res.items.some(matches)) {
        return 'verified'
      }
      cursor = res.nextCursor
      if (!cursor || res.items.length === 0) {
        return 'not_found'
      }
    }
    return 'not_found'
  } catch {
    return 'unavailable'
  }
}

/**
 * 卖家重新核验仍待确认的付款（paidVerifyPending 订单）：账本恢复后重新查询，
 * 通过则置 paid 并通知；否则保持 pending。返回核验结果统计。
 */
export const reverifyPendingPayments = async (): Promise<{ verified: number; notFound: number; unavailable: number }> => {
  const me = localAccountId()
  if (!me) {
    return { verified: 0, notFound: 0, unavailable: 0 }
  }
  const result = { verified: 0, notFound: 0, unavailable: 0 }
  const orders = (await localListOrders()).filter(
    (item) => item.role === 'seller' && item.sellerAccountId === me && item.status === 'pending_payment' && item.paidVerifyPending
  )
  for (const order of orders) {
    const ledger = await verifySellerPaymentInLedger(order)
    if (ledger === 'verified') {
      const updated: LocalOrderRecord = {
        ...order,
        status: 'paid',
        paidAt: order.paidAt ?? new Date().toISOString(),
        paidVerifyPending: false,
        updatedAt: new Date().toISOString(),
      }
      await localPutOrder(updated)
      upsertOrderState(updated)
      pushLocalNotice({
        kind: 'order',
        text: `付款核验通过：订单「${order.productName}」待发货`,
        orderId: order.id,
      })
      // 账本重新核验通过、状态 pending_payment → paid：同样发布 order.paid 本地事件（唤醒订阅会话 AI）
      publishSellerOrderPaidEvent(updated, updated.paidAt ?? updated.updatedAt)
      result.verified += 1
    } else if (ledger === 'not_found') {
      result.notFound += 1
    } else {
      result.unavailable += 1
    }
  }
  return result
}

// ---------------------------------------------------------------------------
// 订阅（本地事件总线）与发布
// ---------------------------------------------------------------------------

export type SubscribeInput = { topic: string; from: string; subid?: string }
export type UnsubscribeInput = { subid: string; from?: string }

const generateSubid = (): string => {
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  return `sub-${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`
}

/** 创建本地订阅（更新 store 缓存；无服务端请求） */
export const subscribeTopic = async (
  input: SubscribeInput
): Promise<{ ok: boolean; subscription?: TradeSubscription; error?: string }> => {
  const topic = input.topic.trim()
  const from = input.from.trim()
  if (!/^[A-Za-z0-9._:-]+$/.test(topic) || topic.length < 1 || topic.length > 200) {
    return { ok: false, error: '主题格式不合法' }
  }
  if (!from || from.length > 128) {
    return { ok: false, error: 'from 不合法' }
  }
  const subid = input.subid?.trim() || generateSubid()
  if (!/^[A-Za-z0-9._:-]+$/.test(subid) || subid.length > 64) {
    return { ok: false, error: 'subid 不合法' }
  }
  try {
    const mod = await import('../events/someevents.js')
    const subscription = await mod.someevents.sub({ topic, from, subid })
    setTrade((state) => ({
      subscriptions: [
        ...state.subscriptions.filter((item) => item.subid !== subscription.subid),
        subscription,
      ],
    }))
    return { ok: true, subscription }
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : ''
    if (code === 'E_SUBSCRIPTION_EXISTS') {
      return { ok: false, error: TRADE_ERROR_MESSAGES.E_SUBSCRIPTION_EXISTS }
    }
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

export const unsubscribeTopic = async (
  input: UnsubscribeInput
): Promise<{ ok: boolean; error?: string }> => {
  try {
    const mod = await import('../events/someevents.js')
    await mod.someevents.unSub({ subid: input.subid, ...(input.from ? { from: input.from } : {}) })
    setTrade((state) => ({
      subscriptions: state.subscriptions.filter((item) => item.subid !== input.subid),
    }))
    return { ok: true }
  } catch (error) {
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

export const refreshSubscriptions = async (
  from?: string
): Promise<{ ok: boolean; items: TradeSubscription[]; error?: string }> => {
  try {
    const mod = await import('../events/someevents.js')
    const items = await mod.someevents.querySub(from ? { from } : {})
    setTrade({ subscriptions: items })
    return { ok: true, items }
  } catch (error) {
    return { ok: false, items: [], error: tradeErrorMessage(error) }
  }
}

/** 发布事件到本人 session 主题（本地事件总线，无服务端请求） */
export const publishSessionEvent = async (
  topic: string,
  data: unknown
): Promise<{ ok: boolean; event?: { seq: number; topic: string; data: unknown; createdAt: string }; error?: string }> => {
  try {
    const mod = await import('../events/someevents.js')
    const event = await mod.someevents.publish(topic, data)
    return { ok: true, event }
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : ''
    if (code === 'E_TOPIC_FORBIDDEN') {
      return { ok: false, error: TRADE_ERROR_MESSAGES.E_TOPIC_FORBIDDEN }
    }
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

// UI 友好的动作别名
export {
  refreshTrade as refresh,
  setTradePassword as setPassword,
  unlockTrade as unlock,
  lockTrade as lock,
  rotateTradePassword as rotatePassword,
  confirmIntent as confirm,
}

// 登录态/账号变化时自动锁定与清态（切账号或登出丢弃内存 KEK）
useHiveSession.subscribe((state) => {
  syncTradeAccount(getHiveToken() ? (state.account?.id ?? null) : null)
})

// 本地事件总线订阅：刷新积分（充值回跳补刷新/本地通知）；商品订单事件仅本地反馈 UI（无服务端 SSE）。
// P2-5：充值到账由 App 回跳 scheduleRechargeReturnRefresh + 面板打开 refreshTrade 负责，
// 这里仅保留本地商品订单事件（product:<id>:orders 已由 hostGateway 在订单写入时发布到本地总线）。
let localEventSubscribed = false
const ensureLocalEventRefresh = (): void => {
  if (localEventSubscribed) {
    return
  }
  localEventSubscribed = true
  void import('../events/someevents.js')
    .then((mod) => {
      mod.subscribeEvents((event) => {
        try {
          const topic = event.topic
          const isProductOrder = /^product:[^:]+:orders$/.test(topic)
          if (!isProductOrder) {
            return
          }
          const data = event.data
          if (data === null || typeof data !== 'object') {
            return
          }
          const type = (data as { type?: unknown }).type
          if (type === 'order.created') {
            // 订单通知由 onLocalOrder/emitLocalOrder 负责卖家本机订单；此处刷新本地交易数据并给订阅者一条本地提示
            const acct = getTrade().account?.id ?? (getHiveToken() ? useHiveSession.getState().account?.id ?? null : null)
            void refreshLocalTradeData(acct).catch(() => {})
            const dataRec = data as { orderId?: unknown; productName?: unknown; buyer?: { username?: unknown } }
            const orderId = typeof dataRec.orderId === 'string' ? dataRec.orderId : undefined
            const productName = typeof dataRec.productName === 'string' ? dataRec.productName : '商品'
            const buyerName = typeof dataRec.buyer?.username === 'string' ? dataRec.buyer.username : '买家'
            // 仅当当前账号是该商品卖家时提示（订阅者是卖家；买家订阅他人商品仅作本地事件提示）
            pushLocalNotice({
              kind: 'order',
              text: `商品订单事件：${productName}（买家 @${buyerName}）`,
              ...(orderId ? { orderId } : {}),
            })
          }
        } catch {
          // 订阅回调异常不影响本地总线
        }
      })
    })
    .catch(() => {
      localEventSubscribed = false
    })
}
ensureLocalEventRefresh()

// 模块加载即注册商品子域 host 处理器 + relay 监听（order.paid / order.deliver / order.cancel）+ 本地订单通知
ensureGoodsHostHandlers()
addRelayListener(async (envelope) => {
  const type = envelope.frame && typeof envelope.frame.type === 'string' ? envelope.frame.type : ''
  if (type === 'order.paid' || type === 'order.deliver' || type === 'order.cancel') {
    await handleOrderRelayFrame(envelope.fromAccountId, envelope.frame)
  }
})
onLocalOrder((order) => {
  if (order.role === 'seller') {
    const me =
      getTrade().account?.id ?? (getHiveToken() ? useHiveSession.getState().account?.id ?? null : null)
    if (me && order.sellerAccountId !== me) {
      return
    }
    upsertOrderState(order)
    pushLocalNotice({
      kind: 'order',
      text: `收到新订单「${order.productName}」（买家 @${order.buyerUsername}）`,
      orderId: order.id,
    })
  }
})

// P1-5：comm 连接状态变为 online（首次/重连）时重发 outbox（order.paid / order.deliver）
let outboxFlushInFlight = false
useCommStore.subscribe((state, prev) => {
  if (!state.online || prev.online) {
    return
  }
  if (outboxFlushInFlight) {
    return
  }
  outboxFlushInFlight = true
  void (async () => {
    try {
      await flushPendingOrderFrames()
      await flushOrderOutbox()
    } catch {
      // 忽略
    } finally {
      outboxFlushInFlight = false
    }
  })()
})
