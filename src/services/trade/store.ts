/**
 * trade-points-p2p 状态层（zustand）：账户/积分/密钥状态、交易密码会话（仅内存）、
 * 意图/流水/商品/订单/订阅管理、全局确认图层与密码对话框状态。
 *
 * 安全边界：
 * - 交易密码只在设置/解锁/确认那一刻用于派生密钥，绝不写入 localStorage/IndexedDB/日志；
 * - 派生后的 ML-KEM-768 / ML-DSA-65 私钥只存在内存（unlocked + 共享 keyring），锁定/切账号/登出即丢弃；
 * - 交易与消息共用同一身份/公钥对：设置/解锁/轮换交易密码时同步注册/覆盖 /api/chat/message-keys；
 * - UI 只通过本 store 的状态与 actions 交互（确认图层、密码对话框由 UI 子代理渲染）。
 */
import { create } from 'zustand'
import { getHiveToken, useHiveSession } from '../hive.js'
import { refreshHiveMeta } from '../config.js'
import { setUnlockedE2eeKeys } from '../e2ee/keySession.js'
import {
  getMessageKey,
  registerMessageKey,
  rotateMessageKey,
  isKeyNotRegisteredError,
  type MessageKeyEntry,
} from '../dm/api.js'
import {
  TradeApiError,
  cancelTradeIntent,
  confirmTradeIntent,
  createTradeOrder,
  createTradeProduct,
  createTradeTransfer,
  deliverTradeOrder,
  fetchTradeMe,
  getTradeOrder,
  getTradeOrderDelivery,
  getTradeProduct,
  getTradeIntent,
  listTradeLedger,
  listTradeIntents,
  listTradeOrders,
  listTradeProducts,
  lookupTradeUsers,
  patchTradeProduct,
  registerTradeKey,
  rotateTradeKey,
  type TradeIntentFull,
  type TradeIntentSummary,
  type TradeLedgerEntry,
  type TradeLookupItem,
  type TradeMeResponse,
  type TradeOrderDTO,
  type TradeProductDTO,
  type TradeProductCreateRequest,
  type TradeProductPatchRequest,
  type TradeSubscription,
} from './api.js'
import {
  decryptEnvelope,
  deriveTradeKeys,
  encryptEnvelope,
  parseEnvelope,
  signCanonical,
  signRotate,
  validatePublicKey,
  type Envelope,
} from './crypto.js'

/** 仅内存保存的解锁私钥（刷新/锁定/登出即丢弃，绝不持久化） */
export type { TradeIntentFull, TradeIntentSummary, TradeLedgerEntry, TradeLookupItem, TradeMeResponse, TradeOrderDTO, TradeProductDTO, TradeSubscription, TradeIntentKind, TradeIntentStatus, TradeOrderStatus, TradeKeyInfo, TradePoints, TradeAccountRef } from './api.js'

export type TradeUnlockedKeys = {
  accountId: string
  /** ML-KEM-768 私钥（2400B；仅内存） */
  kemSecretKey: Uint8Array
  /** ML-DSA-65 私钥（4032B；仅内存） */
  signSecretKey: Uint8Array
  publicKeyEnc: string
  publicKeySign: string
  keyFingerprint: string
}

export type ConfirmDialogState = {
  /** pending 意图 id；用于确认图层展示并签名确认 */
  intentId: string
  /** 完整意图（含 canonicalString / confirmNonce / 金额/对象）；来自发起接口或列表 */
  intent: TradeIntentFull | null
  /** 展示摘要文本（发起方可读说明，如「向 @alice 转账 100 积分」） */
  summary?: string
  /** 发起来源：工具 / 面板 / 小程序（用于 UI 展示与埋点） */
  source?: 'tool' | 'ui' | 'miniapp'
  /** 订单支付时关联订单 id（payment 意图） */
  orderId?: string
}

export type PasswordDialogState = {
  mode: 'set' | 'unlock' | 'confirm' | 'rotate'
  /** 触发来源/目的说明 */
  reason?: string
  /** confirm 模式下待确认的意图（若有） */
  intentId?: string
  /** 是否在提交成功后续接确认动作 */
  pendingAction?: 'confirm_intent' | 'decrypt_order' | 'deliver_order' | 'read_delivery'
  /** 关联订单 */
  orderId?: string
  error?: string | null
}

export type TradeDialogState = {
  /** 全局确认图层（覆盖全屏） */
  confirmDialog: ConfirmDialogState | null
  /** 交易密码设置/解锁/确认/轮换对话框 */
  passwordDialog: PasswordDialogState | null
}

export type TradePayableOrder = {
  order: TradeOrderDTO
  intent: TradeIntentFull | null
  counterpartyPublicKeyEnc: string
  summary?: string
}

type TradeState = {
  loading: boolean
  lastError: string | null
  /** /api/chat/trade/me 结果 */
  account: TradeMeResponse['account'] | null
  points: TradeMeResponse['points'] | null
  trade: TradeMeResponse['trade'] | null
  /** 会话是否已解锁（仅内存私钥） */
  unlocked: boolean
  /** 解锁状态对应的账号 id（切换账号自动失效） */
  unlockedAccountId: string | null
  /** 本地公开信息（来自 /me，或已解锁时派生） */
  keyFingerprint: string | null
  publicKeyEnc: string | null
  publicKeySign: string | null
  intents: TradeIntentSummary[]
  intentsTotal: number
  ledger: TradeLedgerEntry[]
  ledgerTotal: number
  products: TradeProductDTO[]
  myProducts: TradeProductDTO[]
  orders: TradeOrderDTO[]
  subscriptions: TradeSubscription[]
  /** 全局对话框状态 */
  confirmDialog: ConfirmDialogState | null
  passwordDialog: PasswordDialogState | null
  /** 最近一次确认成功的结果（供 UI 展示/刷新） */
  lastConfirm: TradeIntentSummary | null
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
  orders: [],
  subscriptions: [],
  confirmDialog: null,
  passwordDialog: null,
  lastConfirm: null,
}

/** 仅内存的解锁私钥（不进 store 持久化，只存模块变量；store 只暴露 unlocked 布尔与公钥信息） */
let unlockedKeys: TradeUnlockedKeys | null = null
/** 本会话内已知的完整 pending intent（含 canonicalString/confirmNonce；服务端列表接口不含） */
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
  TRADE_LOCKED: '交易密码未解锁，请先解锁',
  E_TRADE_KEY_NOT_SET: '尚未设置交易密码，请先设置交易密码',
  E_TRADE_KEY_EXISTS: '该账号已注册过交易公钥；如需更换请使用轮换',
  E_TRADE_SIGNATURE_INVALID: '签名校验失败，请确认交易密码是否正确',
  E_TRADE_INTENT_EXPIRED: '交易已过期，请重新发起',
  E_TRADE_INVALID_STATE: '交易状态已变化，请刷新后重试',
  E_POINTS_CAP_EXCEEDED: '对方积分已达上限',
  E_SELLER_OFFLINE: '商家不在线',
  E_ORDER_INVALID_STATE: '订单状态不允许该操作',
  E_SUBSCRIPTION_EXISTS: '订阅标识已存在但来源不同',
  E_TOPIC_FORBIDDEN: '无权发布该主题',
  E_VALIDATION: '参数不合法',
  UNAUTHENTICATED: '请先登录 FDE2E 账号',
  E_NETWORK: '网络异常，请检查网络后重试',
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
    ? error.code === 'E_TRADE_KEY_NOT_SET' || error.code === 'E_TRADE_SIGNATURE_INVALID'
    : tradeErrorMessage(error) === TRADE_ERROR_MESSAGES.TRADE_LOCKED

/** 当前登录账号 id（用于派生 salt/公钥比对）；未登录返回 null */
export const currentTradeAccountId = (): string | null => {
  if (!getHiveToken()) {
    return null
  }
  return getTrade().account?.id ?? null
}

export const isTradeUnlocked = (): boolean =>
  getTrade().unlocked && unlockedKeys !== null && unlockedKeys.accountId === getTrade().account?.id

/** 已解锁的 ML-KEM-768 私钥（仅解密/解密发货用）；未解锁返回 null */
export const getUnlockedEncScalar = (): Uint8Array | null =>
  isTradeUnlocked() ? (unlockedKeys?.kemSecretKey ?? null) : null

/** 已解锁的 ML-DSA-65 私钥；未解锁返回 null */
export const getUnlockedSignScalar = (): Uint8Array | null =>
  isTradeUnlocked() ? (unlockedKeys?.signSecretKey ?? null) : null

/** 新命名别名（语义清晰；旧名保留以兼容既有调用方） */
export const getUnlockedKemSecretKey = getUnlockedEncScalar
export const getUnlockedSignSecretKey = getUnlockedSignScalar

const setUnlocked = (keys: TradeUnlockedKeys | null) => {
  unlockedKeys = keys
  // 同步共享内存 keyring（DM 服务据此拿私钥；锁定/切账号/登出时清空）
  setUnlockedE2eeKeys(keys)
  setTrade({
    unlocked: keys !== null,
    unlockedAccountId: keys?.accountId ?? null,
    ...(keys
      ? {
          keyFingerprint: keys.keyFingerprint,
          publicKeyEnc: keys.publicKeyEnc,
          publicKeySign: keys.publicKeySign,
        }
      : {}),
  })
}

/** 锁定：丢弃内存私钥（保留已从 /me 拿到的公钥信息） */
export const lockTrade = () => {
  setUnlocked(null)
}

/** 登出/切换账号：清空所有交易状态与内存私钥 */
export const resetTradeStore = () => {
  unlockedKeys = null
  setUnlockedE2eeKeys(null)
  knownIntents.clear()
  setTrade({ ...INITIAL_STATE })
}

/**
 * 确保消息公钥目录与当前派生的公钥一致（trade 与消息共用同一身份）：
 * - 语义：GET /api/chat/message-keys/{own}；未注册（404 E_KEY_NOT_REGISTERED）→ PUT 补齐；
 *   已注册但指纹/公钥不一致（如轮换后）→ PUT 覆盖。PUT 无旧签要求（chat Bearer 即本人）。
 * - 用于 unlockTrade（限定：仅当未注册或指纹不一致才写）与 set/rotate 之后的强制覆盖。
 * 返回 `{ ok, entry? }`；网络/接口错误不抛，调用方决定是否阻断。
 */
const ensureOwnMessageKey = async (
  accountId: string,
  keys: { publicKeyEnc: string; publicKeySign: string; keyFingerprint: string }
): Promise<{ ok: boolean; synced: boolean; entry?: MessageKeyEntry; error?: string }> => {
  try {
    let existing: MessageKeyEntry | null = null
    try {
      existing = await getMessageKey(accountId)
    } catch (error) {
      if (!isKeyNotRegisteredError(error)) {
        return { ok: false, synced: false, error: tradeErrorMessage(error) }
      }
    }
    if (
      existing &&
      existing.kemPublicKey === keys.publicKeyEnc &&
      existing.signPublicKey === keys.publicKeySign &&
      existing.keyFingerprint === keys.keyFingerprint
    ) {
      return { ok: true, synced: false, entry: existing }
    }
    await rotateMessageKey({
      kemPublicKey: keys.publicKeyEnc,
      signPublicKey: keys.publicKeySign,
      keyFingerprint: keys.keyFingerprint,
    })
    return { ok: true, synced: true }
  } catch (error) {
    return { ok: false, synced: false, error: tradeErrorMessage(error) }
  }
}

/** 强制以当前派生公钥覆盖 message-keys（set/rotate 成功后必须一致）。 */
const overwriteOwnMessageKey = async (keys: {
  publicKeyEnc: string
  publicKeySign: string
  keyFingerprint: string
}): Promise<{ ok: boolean; error?: string }> => {
  try {
    await rotateMessageKey({
      kemPublicKey: keys.publicKeyEnc,
      signPublicKey: keys.publicKeySign,
      keyFingerprint: keys.keyFingerprint,
    })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

/** 对齐当前登录账号：账号变化时锁定并清状态；登出时重置 */
export const syncTradeAccount = (accountId: string | null) => {
  if (!accountId) {
    if (unlockedKeys || getTrade().account) {
      resetTradeStore()
    }
    return
  }
  if (getTrade().account && getTrade().account?.id !== accountId) {
    resetTradeStore()
  }
}

// ---------------------------------------------------------------------------
// 对话框 actions（UI 与工具共用）
// ---------------------------------------------------------------------------

/** 打开全局确认图层（发起转账/支付后调用；不完成确认） */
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

/** 仅已知 intentId/摘要时打开确认图层（如从交易列表点击确认）；完整 canonical 需再拉取 */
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
    const detail = await getTradeIntent(intentId)
    // 列表接口不含 canonicalString/confirmNonce；若服务端包含则可用，否则打开为摘要态
    const intent = detail.intent as TradeIntentSummary & Partial<TradeIntentFull>
    setTrade({
      confirmDialog: {
        intentId,
        intent: intent.canonicalString && intent.confirmNonce
          ? (intent as TradeIntentFull)
          : null,
        summary: `确认交易 ${intentId}`,
        source: 'ui',
      },
    })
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

/** 关闭确认图层（取消按钮未取消意图时）与对话框 */
export const dismissDialogs = closeDialogs

// ---------------------------------------------------------------------------
// 数据刷新
// ---------------------------------------------------------------------------

const upsertOrder = (order: TradeOrderDTO) => {
  setTrade((state) => {
    const exists = state.orders.some((item) => item.id === order.id)
    return {
      orders: exists
        ? state.orders.map((item) => (item.id === order.id ? order : item))
        : [order, ...state.orders],
    }
  })
}

/** 刷新 me/intents/ledger/products/orders/subscriptions（任一失败不阻塞其余，错误可读） */
export const refreshTrade = async (): Promise<{ ok: boolean; error?: string }> => {
  setTrade({ loading: true, lastError: null })
  try {
    const me = await fetchTradeMe()
    syncTradeAccount(me.account.id)
    setTrade({
      account: me.account,
      points: me.points,
      trade: me.trade,
      keyFingerprint: me.trade.keyFingerprint ?? getTrade().keyFingerprint,
      publicKeyEnc: me.trade.publicKeyEnc ?? getTrade().publicKeyEnc,
      publicKeySign: me.trade.publicKeySign ?? getTrade().publicKeySign,
    })
    // 若解锁的账号与 /me 不一致，强制锁定
    if (unlockedKeys && unlockedKeys.accountId !== me.account.id) {
      setUnlocked(null)
    }
    const results = await Promise.allSettled([
      listTradeIntents({ limit: 50 }),
      listTradeLedger({ limit: 50 }),
      listTradeProducts({ includeMine: true }),
      listTradeOrders(),
      listSubscriptionsSafe(),
    ])
    const [intentsRes, ledgerRes, productsRes, ordersRes, subsRes] = results
    if (intentsRes.status === 'fulfilled') {
      setTrade({ intents: intentsRes.value.items, intentsTotal: intentsRes.value.total })
    }
    if (ledgerRes.status === 'fulfilled') {
      setTrade({ ledger: ledgerRes.value.items, ledgerTotal: ledgerRes.value.total })
    }
    if (productsRes.status === 'fulfilled') {
      const items = productsRes.value.items
      setTrade({
        products: items,
        myProducts: items.filter((item) => item.sellerAccountId === me.account.id),
      })
    }
    if (ordersRes.status === 'fulfilled') {
      setTrade({ orders: ordersRes.value.items })
    }
    if (subsRes.status === 'fulfilled') {
      setTrade({ subscriptions: subsRes.value })
    }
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

// ---------------------------------------------------------------------------
// SSE 事件驱动刷新：收到订单/账户/商品相关事件后自动刷新订单与交易数据
// ---------------------------------------------------------------------------

const EVENT_REFRESH_DEBOUNCE_MS = 200
const EVENT_REFRESH_TOPIC_PREFIXES = ['order:', 'account:', 'product:']
const EVENT_REFRESH_DATA_TYPES = new Set([
  'trade.transfer.completed',
  'trade.payment.completed',
  'order.paid',
  'order.delivered',
  'points.recharged',
])

let eventRefreshTimer: ReturnType<typeof setTimeout> | null = null
let eventRefreshInFlight = false
let eventRefreshPending = false
let eventRefreshSubscribed = false
let eventRefreshUnsubscribe: (() => void) | null = null

const eventNeedsRefresh = (event: { topic?: unknown; data?: unknown }): boolean => {
  const topic = typeof event.topic === 'string' ? event.topic : ''
  if (EVENT_REFRESH_TOPIC_PREFIXES.some((prefix) => topic.startsWith(prefix))) {
    return true
  }
  const data = event.data
  if (data !== null && typeof data === 'object') {
    const type = (data as { type?: unknown }).type
    if (typeof type === 'string' && EVENT_REFRESH_DATA_TYPES.has(type)) {
      return true
    }
  }
  return false
}

const runEventRefresh = async (): Promise<void> => {
  if (eventRefreshInFlight) {
    eventRefreshPending = true
    return
  }
  // 未登录/无令牌时直接跳过（SSE 断开期间的事件不应触发请求）
  if (!getHiveToken() || !getTrade().account) {
    return
  }
  eventRefreshInFlight = true
  try {
    // 充值到账等积分变动事件同时刷新运行时 Key/积分展示（auth 面板与侧栏）
    void refreshHiveMeta()
    await refreshOrders()
    await refreshTrade()
  } catch {
    // 刷新失败不打断事件流；错误已落到 lastError 或忽略
  } finally {
    eventRefreshInFlight = false
    if (eventRefreshPending) {
      eventRefreshPending = false
      scheduleEventRefresh()
    }
  }
}

const scheduleEventRefresh = () => {
  if (typeof setTimeout !== 'function') {
    void runEventRefresh()
    return
  }
  if (eventRefreshTimer !== null) {
    clearTimeout(eventRefreshTimer)
  }
  eventRefreshTimer = setTimeout(() => {
    eventRefreshTimer = null
    void runEventRefresh()
  }, EVENT_REFRESH_DEBOUNCE_MS)
}

/**
 * 挂一次 SSE 事件订阅（动态导入 events 服务避免循环依赖；幂等，未登录/无 SSE 时静默）。
 * someevents 的 SSE 在模块加载即 startEventsBridge()；这里订阅其分发出来的事件，
 * 只要当前已登录且已有账号数据才触发刷新。
 */
export const ensureEventRefreshSubscription = (): void => {
  if (eventRefreshSubscribed) {
    return
  }
  eventRefreshSubscribed = true
  void import('../events/someevents.js')
    .then((mod) => {
      const unsubscribe = mod.subscribeEvents((event) => {
        try {
          if (!getHiveToken() || !getTrade().account) {
            return
          }
          if (eventNeedsRefresh(event)) {
            scheduleEventRefresh()
          }
        } catch {
          // 订阅回调异常不影响 SSE
        }
      })
      // 仅保留一个订阅（防模块重载/测试重复挂载）
      if (eventRefreshUnsubscribe) {
        eventRefreshUnsubscribe()
      }
      eventRefreshUnsubscribe = unsubscribe
    })
    .catch(() => {
      // events 服务不可用（如 SSR/无窗环境）：允许后续重试
      eventRefreshSubscribed = false
    })
}

const listSubscriptionsSafe = async (): Promise<TradeSubscription[]> => {
  // events 服务负责订阅缓存；此处动态导入避免循环依赖
  const mod = await import('../events/someevents.js')
  const items = await mod.someevents.querySub({})
  return items
}

export const refreshMe = async (): Promise<TradeMeResponse | null> => {
  try {
    const me = await fetchTradeMe()
    syncTradeAccount(me.account.id)
    setTrade({
      account: me.account,
      points: me.points,
      trade: me.trade,
      keyFingerprint: me.trade.keyFingerprint ?? getTrade().keyFingerprint,
      publicKeyEnc: me.trade.publicKeyEnc ?? getTrade().publicKeyEnc,
      publicKeySign: me.trade.publicKeySign ?? getTrade().publicKeySign,
    })
    return me
  } catch (error) {
    setTrade({ lastError: tradeErrorMessage(error) })
    return null
  }
}

// ---------------------------------------------------------------------------
// 交易密码：设置 / 解锁 / 确认签名 / 轮换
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
  /** 设置/解锁后是否关闭密码对话框 */
  closeDialog?: boolean
  /** 轮换：新密码 */
  newPassword?: string
}

/**
 * 设置交易密码：派生密钥 → POST /api/chat/trade/key 注册公钥 → 内存解锁。
 * 交易密码不发服务端。
 */
export const setTradePassword = async (
  password: string,
  options: PasswordActionOptions = {}
): Promise<{ ok: boolean; error?: string; keys?: TradeUnlockedKeys }> => {
  const problem = validateTradePassword(password)
  if (problem) {
    return { ok: false, error: problem }
  }
  const accountId = getTrade().account?.id ?? (await refreshMe())?.account.id
  if (!accountId) {
    return { ok: false, error: TRADE_ERROR_MESSAGES.UNAUTHENTICATED }
  }
  try {
    const keys = await deriveTradeKeys(accountId, password)
    const res = await registerTradeKey({
      publicKeyEnc: keys.publicKeyEnc,
      publicKeySign: keys.publicKeySign,
    })
    // 交易与消息共用同一身份：消息公钥目录同步到本次派生公钥。
    // POST 首次 201/幂等 200；409 E_MESSAGE_KEY_EXISTS（消息公钥是旧密码派生）→ PUT 覆盖。
    try {
      await registerMessageKey({
        kemPublicKey: keys.publicKeyEnc,
        signPublicKey: keys.publicKeySign,
        keyFingerprint: keys.keyFingerprint,
      })
    } catch (error) {
      const code = (error as { code?: unknown })?.code
      if (code !== 'E_MESSAGE_KEY_EXISTS') {
        throw error
      }
      const overwritten = await overwriteOwnMessageKey({
        publicKeyEnc: keys.publicKeyEnc,
        publicKeySign: keys.publicKeySign,
        keyFingerprint: keys.keyFingerprint,
      })
      if (!overwritten.ok) {
        throw new Error(overwritten.error ?? '消息公钥同步失败')
      }
    }
    const unlocked: TradeUnlockedKeys = {
      accountId,
      kemSecretKey: keys.kemSecretKey,
      signSecretKey: keys.signSecretKey,
      publicKeyEnc: res.publicKeyEnc,
      publicKeySign: res.publicKeySign,
      keyFingerprint: res.keyFingerprint,
    }
    setUnlocked(unlocked)
    setTrade({
      trade: {
        keyRegistered: true,
        keyFingerprint: res.keyFingerprint,
        publicKeyEnc: res.publicKeyEnc,
        publicKeySign: res.publicKeySign,
      },
      keyFingerprint: res.keyFingerprint,
      publicKeyEnc: res.publicKeyEnc,
      publicKeySign: res.publicKeySign,
      passwordDialog: options.closeDialog === false ? getTrade().passwordDialog : null,
    })
    return { ok: true, keys: unlocked }
  } catch (error) {
    // 409 E_TRADE_KEY_EXISTS：已注册过公钥，说明账号此前有密码，引导解锁/轮换
    if (error instanceof TradeApiError && error.code === 'E_TRADE_KEY_EXISTS') {
      return { ok: false, error: TRADE_ERROR_MESSAGES.E_TRADE_KEY_EXISTS }
    }
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

/**
 * 解锁交易密码：派生密钥并与已注册公钥比对（/me 或本地公开信息），一致即仅内存解锁。
 * 交易与消息共用同一身份：解锁成功后若消息公钥未注册或指纹不一致，PUT 补齐（无旧签要求）。
 * 错误密码给出可读错误。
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
  const registered = getTrade().trade
  if (!registered?.keyRegistered) {
    // 未注册公钥：直接按设置密码流程？解锁模式不应注册；提示先设置
    return { ok: false, error: TRADE_ERROR_MESSAGES.E_TRADE_KEY_NOT_SET }
  }
  try {
    const keys = await deriveTradeKeys(accountId, password)
    if (
      registered.publicKeyEnc &&
      (keys.publicKeyEnc !== registered.publicKeyEnc ||
        (registered.publicKeySign && keys.publicKeySign !== registered.publicKeySign))
    ) {
      return { ok: false, error: TRADE_ERROR_MESSAGES.E_TRADE_SIGNATURE_INVALID }
    }
    // 最佳努力补齐消息公钥目录（不阻塞解锁；网络失败可稍后解锁时再补）
    await ensureOwnMessageKey(accountId, {
      publicKeyEnc: keys.publicKeyEnc,
      publicKeySign: keys.publicKeySign,
      keyFingerprint: keys.keyFingerprint,
    })
    const unlocked: TradeUnlockedKeys = {
      accountId,
      kemSecretKey: keys.kemSecretKey,
      signSecretKey: keys.signSecretKey,
      publicKeyEnc: keys.publicKeyEnc,
      publicKeySign: keys.publicKeySign,
      keyFingerprint: keys.keyFingerprint,
    }
    setUnlocked(unlocked)
    setTrade({
      passwordDialog: options.closeDialog === false ? getTrade().passwordDialog : null,
    })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

/**
 * 轮换交易密码：旧密码派生旧密钥 → 新密码派生新密钥 → 旧 sign 私钥签轮换规范串
 * → PUT /api/chat/trade/key → 内存切换为新密钥。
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
  try {
    const oldKeys = await deriveTradeKeys(accountId, oldPassword)
    // 先与已注册公钥比对：旧密码错误时派生出的公钥不匹配，直接可读报错，不发轮换请求
    let registered = getTrade().trade
    if (!registered?.publicKeyEnc || !registered?.publicKeySign) {
      const me = await refreshMe()
      registered = me?.trade ?? getTrade().trade
    }
    if (
      registered?.publicKeyEnc &&
      (oldKeys.publicKeyEnc !== registered.publicKeyEnc ||
        (registered.publicKeySign && oldKeys.publicKeySign !== registered.publicKeySign))
    ) {
      return { ok: false, error: '交易密码不正确' }
    }
    const newKeys = await deriveTradeKeys(accountId, newPassword)
    const previousSignature = signRotate(oldKeys.signSecretKey, {
      accountId,
      newPublicKeyEnc: newKeys.publicKeyEnc,
      newPublicKeySign: newKeys.publicKeySign,
    })
    const res = await rotateTradeKey({
      publicKeyEnc: newKeys.publicKeyEnc,
      publicKeySign: newKeys.publicKeySign,
      previousSignature,
    })
    // 轮换后消息公钥必须与交易公钥一致：PUT 覆盖 /api/chat/message-keys
    const synced = await overwriteOwnMessageKey({
      publicKeyEnc: res.publicKeyEnc,
      publicKeySign: res.publicKeySign,
      keyFingerprint: res.keyFingerprint,
    })
    if (!synced.ok) {
      return { ok: false, error: synced.error ?? '消息公钥同步失败' }
    }
    const unlocked: TradeUnlockedKeys = {
      accountId,
      kemSecretKey: newKeys.kemSecretKey,
      signSecretKey: newKeys.signSecretKey,
      publicKeyEnc: res.publicKeyEnc,
      publicKeySign: res.publicKeySign,
      keyFingerprint: res.keyFingerprint,
    }
    setUnlocked(unlocked)
    setTrade({
      trade: {
        keyRegistered: true,
        keyFingerprint: res.keyFingerprint,
        publicKeyEnc: res.publicKeyEnc,
        publicKeySign: res.publicKeySign,
      },
      keyFingerprint: res.keyFingerprint,
      publicKeyEnc: res.publicKeyEnc,
      publicKeySign: res.publicKeySign,
      passwordDialog: options.closeDialog === false ? getTrade().passwordDialog : null,
    })
    return { ok: true }
  } catch (error) {
    if (error instanceof TradeApiError && error.code === 'E_TRADE_SIGNATURE_INVALID') {
      return { ok: false, error: '交易密码不正确' }
    }
    return { ok: false, error: tradeErrorMessage(error) }
  }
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

/**
 * 获取某个用户的可交易信息：仅精确匹配 username 或 accountId 才命中（避免前缀查询误把
 * 第一个候选当作目标用户）；未命中返回 null。
 */
export const getUser = async (q: string): Promise<TradeLookupItem | null> => {
  const result = await lookupUser(q)
  const trimmed = q.trim()
  return (
    result.items.find(
      (item) => item.username === trimmed || item.accountId === trimmed
    ) ?? null
  )
}

// ---------------------------------------------------------------------------
// 发起 / 确认 / 取消
// ---------------------------------------------------------------------------

/** 生成幂等键（当前会话内唯一；重试使用同一键） */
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
  idempotencyKey?: string
  source?: ConfirmDialogState['source']
  /** 是否打开全局确认图层（默认 true） */
  openDialog?: boolean
}

export type InitiateTransferResult =
  | {
      ok: true
      intent: TradeIntentFull
      summary: string
      /** 确认图层是否打开 */
      needsConfirmation: true
      existing?: false
    }
  | {
      ok: false
      error: string
      code?: string
      /** 409 E_TRADE_ACTIVE_PENDING 时的既有 pending 意图 id */
      existingIntentId?: string
      existingIntent?: unknown
    }

const describeTransferSummary = (
  intent: Pick<TradeIntentFull, 'amountCents' | 'toDisplayName' | 'toUsername' | 'memo'>
): string =>
  `向 ${intent.toDisplayName || intent.toUsername || '对方'} 转账 ${intent.amountCents} 积分${intent.memo ? `（备注：${intent.memo}）` : ''}`

export const initiateTransfer = async (
  input: InitiateTransferInput
): Promise<InitiateTransferResult> => {
  try {
    const res = await createTradeTransfer({
      toAccountId: input.toAccountId,
      amountCents: input.amountCents,
      ...(input.memo ? { memo: input.memo } : {}),
      idempotencyKey: input.idempotencyKey ?? createIdempotencyKey(),
    })
    rememberIntent(res.intent)
    const summary = describeTransferSummary(res.intent)
    const source = input.source ?? 'ui'
    if (input.openDialog !== false) {
      openConfirm(res.intent, { summary, source })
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

/** 确认一笔 pending 意图：未解锁则打开密码对话框返回 TRADE_LOCKED，不提交；已解锁直接签名提交 */
export const confirmIntent = async (
  intent: TradeIntentFull,
  password?: string
): Promise<{ ok: boolean; error?: string; locked?: boolean; result?: unknown }> => {
  let signScalar = getUnlockedSignScalar()
  if (!signScalar) {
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
    const unlocked = await unlockTrade(password)
    if (!unlocked.ok) {
      return { ok: false, error: unlocked.error ?? '交易密码不正确' }
    }
    signScalar = getUnlockedSignScalar()
  }
  if (!signScalar) {
    return { ok: false, error: 'TRADE_LOCKED', locked: true }
  }
  if (!intent.canonicalString) {
    return { ok: false, error: '缺少待签名规范串，请刷新后重试' }
  }
  try {
    const signature = signCanonical(signScalar, intent.canonicalString)
    const result = await confirmTradeIntent(intent.id, signature)
    setTrade((state) => ({
      confirmDialog: null,
      passwordDialog: null,
      lastConfirm: result.intent,
      points: { ...(state.points ?? { groupKey: 'normal', groupName: '普通组', concurrency: 4 }), balanceCents: result.points.balanceCents },
    }))
    // 刷新列表/流水/订单（不阻塞确认结果返回）
    void refreshTrade()
    return { ok: true, result }
  } catch (error) {
    if (error instanceof TradeApiError && error.code === 'E_TRADE_SIGNATURE_INVALID') {
      // 服务端验签失败：当前内存私钥可能已过期/账号密钥已轮换 → 锁定并重新要求输入交易密码
      lockTrade()
      setTrade({
        passwordDialog: {
          mode: 'confirm',
          intentId: intent.id,
          pendingAction: 'confirm_intent',
          error: '交易密码不正确，请重新输入',
        },
      })
      return { ok: false, error: TRADE_ERROR_MESSAGES.E_TRADE_SIGNATURE_INVALID, locked: true }
    }
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

/** 取消 pending 意图（仅发起方）；成功后刷新列表 */
export const cancelIntent = async (
  intentId: string
): Promise<{ ok: boolean; error?: string }> => {
  try {
    await cancelTradeIntent(intentId)
    setTrade((state) => ({
      confirmDialog: state.confirmDialog?.intentId === intentId ? null : state.confirmDialog,
      intents: state.intents.map((item) =>
        item.id === intentId ? { ...item, status: 'cancelled' as const } : item
      ),
    }))
    void refreshTrade()
    return { ok: true }
  } catch (error) {
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

// ---------------------------------------------------------------------------
// 商品 CRUD
// ---------------------------------------------------------------------------

export const refreshProducts = async (
  params: { q?: string; includeMine?: boolean } = {}
): Promise<{ ok: boolean; error?: string }> => {
  try {
    const res = await listTradeProducts({ includeMine: true, ...params })
    const accountId = getTrade().account?.id
    setTrade({
      products: res.items,
      ...(accountId
        ? { myProducts: res.items.filter((item) => item.sellerAccountId === accountId) }
        : {}),
    })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

export const getProduct = async (productId: string): Promise<TradeProductDTO | null> => {
  try {
    const res = await getTradeProduct(productId)
    return res.product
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
    if (!me.trade?.keyRegistered) {
      return { ok: false, error: TRADE_ERROR_MESSAGES.E_TRADE_KEY_NOT_SET }
    }
    const body: TradeProductCreateRequest = {
      name: input.name,
      priceCents: input.priceCents,
      ...(input.description ? { description: input.description } : {}),
      ...(input.inputSchema ? { inputSchema: input.inputSchema } : {}),
      publicKeyEnc: input.publicKeyEnc ?? me.trade.publicKeyEnc ?? undefined,
    }
    if (!body.publicKeyEnc) {
      return { ok: false, error: TRADE_ERROR_MESSAGES.E_TRADE_KEY_NOT_SET }
    }
    if (!validatePublicKey(body.publicKeyEnc)) {
      return { ok: false, error: '卖家加密公钥不合法' }
    }
    const res = await createTradeProduct(body)
    setTrade((state) => ({
      products: [res.product, ...state.products.filter((item) => item.id !== res.product.id)],
      myProducts: [res.product, ...state.myProducts.filter((item) => item.id !== res.product.id)],
    }))
    return { ok: true, product: res.product }
  } catch (error) {
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

export const updateProduct = async (
  productId: string,
  patch: TradeProductPatchRequest
): Promise<{ ok: boolean; product?: TradeProductDTO; error?: string }> => {
  try {
    const res = await patchTradeProduct(productId, patch)
    const replace = (list: TradeProductDTO[]) =>
      list.map((item) => (item.id === productId ? res.product : item))
    setTrade((state) => ({
      products:
        res.product.status === 'active'
          ? replace(state.products)
          : state.products.filter((item) => item.id !== productId),
      myProducts: replace(state.myProducts),
    }))
    return { ok: true, product: res.product }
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
// 订单：创建（买家）/ 读取 / 解密 / 发货
// ---------------------------------------------------------------------------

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
 * 针对商品发起购买：用卖家 publicKeyEnc 加密买家输入（明文字段），创建 pending_payment 订单与
 * payment intent，并打开全局确认图层；确认支付由 confirmIntent 完成。
 */
export type CreateOrderOptions = {
  /** 幂等键（同一订单重试复用）；缺省自动生成 */
  idempotencyKey?: string
  /** 可选：直接传已加密好的信封（工具/小程序预加密） */
  buyerInputCipher?: Envelope
  source?: ConfirmDialogState['source']
  openDialog?: boolean
  summary?: string
}

const isEnvelopeLike = (value: unknown): value is Envelope =>
  value !== null &&
  typeof value === 'object' &&
  'v' in value &&
  'alg' in value &&
  'kemCt' in value &&
  'iv' in value &&
  'ct' in value

/**
 * 针对商品发起购买。支持两种调用形态：
 *   createOrder(product, buyerPayload, options?)
 *   createOrder(product, buyerPayload, buyerInputCipher?, idempotencyKey?)
 */
export const createOrder = async (
  product: TradeProductDTO,
  buyerPayload: unknown,
  third?: Envelope | CreateOrderOptions,
  fourth?: string
): Promise<CreateOrderResult> => {
  const options: CreateOrderOptions = isEnvelopeLike(third)
    ? { buyerInputCipher: third, ...(fourth ? { idempotencyKey: fourth } : {}) }
    : (third ?? {})
  try {
    let buyerInputCipher = options.buyerInputCipher
    if (!buyerInputCipher) {
      if (!validatePublicKey(product.publicKeyEnc)) {
        return { ok: false, error: '商家加密公钥不合法，无法下单' }
      }
      buyerInputCipher = await encryptEnvelope(product.publicKeyEnc, buyerPayload ?? {})
    }
    const res = await createTradeOrder({
      productId: product.id,
      buyerInputCipher,
      idempotencyKey: options.idempotencyKey ?? createIdempotencyKey(),
    })
    upsertOrder(res.order)
    rememberIntent(res.intent)
    const summary =
      options.summary ??
      `购买「${res.order.productName}」，支付 ${res.order.priceCents} 积分给 ${res.order.sellerDisplayName || res.order.sellerUsername}`
    if (options.openDialog !== false) {
      openConfirm(res.intent, { summary, source: options.source ?? 'ui', orderId: res.order.id })
    }
    return {
      ok: true,
      order: res.order,
      intent: res.intent,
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

export const refreshOrders = async (
  role: 'all' | 'buyer' | 'seller' = 'all'
): Promise<{ ok: boolean; error?: string }> => {
  try {
    const res = await listTradeOrders({ role })
    setTrade({ orders: res.items })
    return { ok: true }
  } catch (error) {
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

export const getOrder = async (orderId: string): Promise<TradeOrderDTO | null> => {
  try {
    const res = await getTradeOrder(orderId)
    upsertOrder(res.order)
    return res.order
  } catch (error) {
    setTrade({ lastError: tradeErrorMessage(error) })
    return null
  }
}

/** 解密信封的通用内部辅助：未解锁返回 TRADE_LOCKED 并打开解锁对话框（若 openDialog） */
const decryptWithUnlocked = async (
  envelope: Envelope | unknown,
  options: { openDialog?: boolean; orderId?: string; pendingAction?: PasswordDialogState['pendingAction'] } = {}
): Promise<{ ok: true; data: unknown } | { ok: false; error: string; locked?: boolean }> => {
  // 未解锁优先返回 TRADE_LOCKED（并打开解锁对话框）：契约要求未解锁时稳定返回该错误码
  const scalar = getUnlockedEncScalar()
  if (!scalar) {
    if (options.openDialog !== false) {
      openUnlock({
        reason: '解密交易内容需要输入交易密码',
        ...(options.pendingAction ? { pendingAction: options.pendingAction } : {}),
        ...(options.orderId ? { orderId: options.orderId } : {}),
      })
    }
    return { ok: false, error: 'TRADE_LOCKED', locked: true }
  }
  const parsed = parseEnvelope(envelope)
  if (!parsed) {
    return { ok: false, error: 'INVALID_ENVELOPE' }
  }
  try {
    const data = await decryptEnvelope(scalar, parsed)
    return { ok: true, data }
  } catch (error) {
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

/**
 * 卖家解密订单的买家输入（buyerInputCipher）；未解锁时打开解锁对话框并返回 TRADE_LOCKED。
 * 解密前会确认当前账号是卖家（否则服务端已保证仅参与方可见密文）。
 */
export const decryptOrderInput = async (
  order: TradeOrderDTO,
  options: { openDialog?: boolean } = {}
): Promise<{ ok: true; data: unknown; orderId: string } | { ok: false; error: string; locked?: boolean }> => {
  const me = getTrade().account?.id
  if (me && order.sellerAccountId !== me) {
    return { ok: false, error: '只有卖家可以解密买家输入' }
  }
  const cipher = order.buyerInputCipher ?? null
  if (!cipher) {
    return { ok: false, error: '订单尚无买家输入密文' }
  }
  const result = await decryptWithUnlocked(cipher, {
    openDialog: options.openDialog,
    orderId: order.id,
    pendingAction: 'decrypt_order',
  })
  if (!result.ok) {
    return result
  }
  return { ok: true, data: result.data, orderId: order.id }
}

/**
 * 买家读取并解密交付内容：GET /orders/{id}/delivery → decryptEnvelope。
 * 未解锁时打开解锁对话框并返回 TRADE_LOCKED。
 */
export const readOrderDelivery = async (
  orderId: string,
  options: { openDialog?: boolean } = {}
): Promise<{ ok: true; data: unknown; orderId: string } | { ok: false; error: string; locked?: boolean }> => {
  try {
    const delivery = await getTradeOrderDelivery(orderId)
    const result = await decryptWithUnlocked(delivery.deliveryCipher, {
      openDialog: options.openDialog,
      orderId,
      pendingAction: 'read_delivery',
    })
    if (!result.ok) {
      return result
    }
    // 重新拉取订单列表：卖家交付后买家侧订单应从 paid 更新为 delivered
    try {
      await refreshOrders()
    } catch {
      // 状态刷新失败不阻塞交付内容展示
    }
    return { ok: true, data: result.data, orderId }
  } catch (error) {
    if (error instanceof TradeApiError && error.status === 409) {
      return { ok: false, error: '订单尚未交付' }
    }
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

/**
 * 卖家发单：用 buyerPublicKeyEnc 加密 deliveryPayload 并提交 deliver。
 * 未解锁返回 TRADE_LOCKED（打开解锁对话框）；order 必须 paid。
 */
export const deliverOrder = async (
  order: TradeOrderDTO,
  deliveryPayload: unknown,
  options: { idempotencyKey?: string; openDialog?: boolean } = {}
): Promise<{ ok: true; order: TradeOrderDTO } | { ok: false; error: string; locked?: boolean }> => {
  const me = getTrade().account?.id
  if (me && order.sellerAccountId !== me) {
    return { ok: false, error: '只有卖家可以发货' }
  }
  if (!isTradeUnlocked()) {
    if (options.openDialog !== false) {
      openUnlock({
        reason: '发货需要输入交易密码加密交付内容',
        pendingAction: 'deliver_order',
        orderId: order.id,
      })
    }
    return { ok: false, error: 'TRADE_LOCKED', locked: true }
  }
  const buyerPub = order.buyerPublicKeyEnc
  if (!validatePublicKey(buyerPub, 'kem')) {
    return { ok: false, error: '买家加密公钥不合法' }
  }
  if (order.status !== 'paid') {
    return { ok: false, error: TRADE_ERROR_MESSAGES.E_ORDER_INVALID_STATE }
  }
  try {
    const deliveryCipher = await encryptEnvelope(buyerPub, deliveryPayload ?? {})
    const res = await deliverTradeOrder(order.id, {
      deliveryCipher,
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    })
    upsertOrder(res.order)
    return { ok: true, order: res.order }
  } catch (error) {
    return { ok: false, error: tradeErrorMessage(error) }
  }
}

// ---------------------------------------------------------------------------
// 订阅与发布（委托 events 服务，保持 store 作为 UI 唯一入口）
// ---------------------------------------------------------------------------

export type SubscribeInput = { topic: string; from: string; subid?: string }
export type UnsubscribeInput = { subid: string; from?: string }

const generateSubid = (): string => {
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  return `sub-${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`
}

/** 创建订阅：自动生成合法 subid，更新 store 缓存并通知 events 重连/匹配 */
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

/** 取消订阅 */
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

/** 刷新订阅列表（委托 events 服务） */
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

/** 发布事件到本人 session 主题 */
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

// UI 友好的动作别名（与任务命名对齐）
export {
  refreshTrade as refresh,
  setTradePassword as setPassword,
  unlockTrade as unlock,
  lockTrade as lock,
  rotateTradePassword as rotatePassword,
  confirmIntent as confirm,
}

// 登录态/账号变化时自动锁定与清态（切账号或登出丢弃内存私钥）
useHiveSession.subscribe((state) => {
  syncTradeAccount(getHiveToken() ? (state.account?.id ?? null) : null)
})

// 模块加载即挂一次 SSE 事件驱动刷新订阅（动态导入，无浏览器/未登录时静默失败）
ensureEventRefreshSubscription()

