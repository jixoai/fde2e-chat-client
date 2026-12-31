import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { useTranslate } from '../../i18n/index.js'
import {
  HIVE_ENABLED,
  HiveApiError,
  cancelHiveRechargeOrder,
  checkoutQrUrl,
  createHiveRechargeOrder,
  fetchHiveCurrentRechargeOrder,
  fetchHiveProductCategories,
  fetchHiveProducts,
  fetchHiveRechargeOrders,
  getHiveToken,
  isAllowedCheckoutUrl,
  isHiveRechargeOrderActive,
  logoutHive,
  rememberRechargeBaseline,
  startHiveOidcLogin,
  useHiveSession,
  type HiveProduct,
  type HiveProductCategory,
  type HiveRechargeOrder,
} from '../../services/hive.js'
import { refreshHiveMeta, reloadRuntimeConfig, useRuntimeConfig } from '../../services/config.js'
import {
  createRechargeQueueClient,
  orderActiveTransition,
  queueCountdownText,
  secondsUntil,
  tailCentsText,
  type RechargeQueueClient,
  type RechargeState,
} from '../../services/rechargeQueue.js'
import { closeHiveAccount, formatBalance, openHiveLogin, useHiveAuthDialog } from './hiveAuthState.js'
import { openTradePanel } from '../trade/tradeUiState.js'
import { IdentityQrBlock } from '../dm/IdentityQr.js'
import styles from './HiveAuth.module.css'

const PRODUCT_PAGE_SIZE = 20
/** 到期后补刷新的最小间隔（毫秒） */
const EXPIRY_REFRESH_INTERVAL_MS = 2500
/** WS 状态不符触发现单校验的最小间隔（毫秒） */
const WS_RECHECK_INTERVAL_MS = 800
/** expiresAt 到期后对同一订单的最大补刷新次数 */
const EXPIRY_REFRESH_MAX_ATTEMPTS = 6

/** 价格展示：分 → 元（去掉多余的 .00 尾零，保留两位小数以内）。 */
const formatPriceYuan = (cents: number): string => {
  const value = cents / 100
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0$/, '')
}

/** 金额输入（元，最多两位小数）→ 分；非法返回 null。 */
const parseYuanToCents = (raw: string): number | null => {
  const trimmed = raw.trim()
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) {
    return null
  }
  const [whole, frac = ''] = trimmed.split('.')
  const cents = Number(whole) * 100 + Number((frac + '00').slice(0, 2))
  return Number.isSafeInteger(cents) ? cents : null
}

const newRechargeIdempotencyKey = (): string => {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let hex = ''
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0')
  }
  return `chat-recharge-${hex}`
}

const formatCountdown = (seconds: number): string => {
  const safe = Math.max(0, Math.ceil(seconds))
  const minutes = Math.floor(safe / 60)
  return `${minutes}:${String(safe % 60).padStart(2, '0')}`
}

const formatOrderTime = (iso: string | undefined): string => {
  if (!iso) {
    return ''
  }
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) {
    return ''
  }
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

const ORDER_STATUS_KEY = {
  queued: 'hiveRechargeStatusActive',
  pending: 'hiveRechargeStatusActive',
  credited: 'hiveRechargeStatusCredited',
  cancelled: 'hiveRechargeStatusCancelled',
  expired: 'hiveRechargeStatusExpired',
} as const

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

type ManualState = {
  product: HiveProduct
  minCents: number
  maxCents: number
  amountText: string
  replacePending: boolean
  error: string | null
}

/** 从 409 的 details 中取出 activeOrder。 */
const extractActiveOrder = (err: unknown): HiveRechargeOrder | null => {
  if (!(err instanceof HiveApiError) || !isRecord(err.details)) {
    return null
  }
  const active = err.details.activeOrder
  if (isRecord(active) && typeof active.id === 'string' && typeof active.status === 'string') {
    return active as unknown as HiveRechargeOrder
  }
  return null
}

/** 从 400 的 details 中取出手动金额范围。 */
const extractManualRange = (err: unknown): { minPayableCents: number; maxPayableCents: number } | null => {
  if (!(err instanceof HiveApiError) || !isRecord(err.details)) {
    return null
  }
  const min = err.details.minPayableCents
  const max = err.details.maxPayableCents
  if (typeof min === 'number' && typeof max === 'number') {
    return { minPayableCents: min, maxPayableCents: max }
  }
  return null
}

const orderDeadlineMs = (order: HiveRechargeOrder | null): { expiresMs: number; recycleMs: number } | null => {
  if (!order) {
    return null
  }
  const activatedMs = order.activatedAt ? Date.parse(order.activatedAt) : NaN
  const expiresMs = order.expiresAt
    ? Date.parse(order.expiresAt)
    : Number.isFinite(activatedMs)
      ? activatedMs + 300_000
      : NaN
  const recycleMs = order.recycleAt
    ? Date.parse(order.recycleAt)
    : Number.isFinite(activatedMs)
      ? activatedMs + 120_000
      : expiresMs
  return { expiresMs, recycleMs }
}

/** 登录者账户与专属 Magpie Key 状态弹窗（含退出登录/切换账号/充值积分视图）。 */
export const HiveAccountDialog = () => {
  const t = useTranslate()
  const open = useHiveAuthDialog((state) => state.accountOpen)
  const account = useRuntimeConfig((state) => state.hiveAccount)
  const key = useRuntimeConfig((state) => state.hiveKey)
  const keyError = useRuntimeConfig((state) => state.hiveKeyError)
  const runtime = useRuntimeConfig((state) => state.hiveRuntime)
  const rechargeState = useRuntimeConfig((state) => state.hiveRecharge)
  const token = useHiveSession((state) => state.token)
  const manualErrorId = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [view, setView] = useState<'account' | 'recharge'>('account')

  // —— 充值视图状态 ——
  const [categories, setCategories] = useState<HiveProductCategory[]>([])
  const [categoriesLoading, setCategoriesLoading] = useState(false)
  const [rechargeError, setRechargeError] = useState<string | null>(null)
  const [activeCategory, setActiveCategory] = useState<string | null>(null)
  const [products, setProducts] = useState<HiveProduct[]>([])
  const [hasMoreProducts, setHasMoreProducts] = useState(false)
  const [productsLoading, setProductsLoading] = useState(false)
  const [productsLoadingMore, setProductsLoadingMore] = useState(false)
  const [actionBusy, setActionBusy] = useState(false)
  const [activeOrder, setActiveOrder] = useState<HiveRechargeOrder | null>(null)
  const [recentOrders, setRecentOrders] = useState<HiveRechargeOrder[]>([])
  const [confirm, setConfirm] = useState<{ product: HiveProduct; order: HiveRechargeOrder | null } | null>(null)
  const [manual, setManual] = useState<ManualState | null>(null)
  const [watchInfo, setWatchInfo] = useState<{ productId: string; product: HiveProduct | null } | null>(null)
  const [wsState, setWsState] = useState<(RechargeState & { receivedAtMs?: number }) | null>(null)
  const [wsAuthFailed, setWsAuthFailed] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())

  // 异步结果守卫：关闭弹窗/切换账号/重置时递增 epoch，迟到的旧结果一律丢弃
  const epochRef = useRef(0)
  // 当前下单/取消动作序号
  const actionSeqRef = useRef(0)
  const productsReqRef = useRef(0)
  const currentReqRef = useRef(0)
  const recentReqRef = useRef(0)
  const wsRecheckAtRef = useRef(0)
  // 同一商品选品期间复用同一幂等键
  const idemRef = useRef<{ key: string; keyTag: string } | null>(null)
  // 到期后已尝试刷新当前订单的次数/时间点（有限重试）
  const expiryAttemptRef = useRef<{ id: string | null; at: number; count: number }>({ id: null, at: 0, count: 0 })
  const wsClientRef = useRef<RechargeQueueClient | null>(null)
  const activeOrderRef = useRef<HiveRechargeOrder | null>(null)
  const confirmRef = useRef<{ product: HiveProduct; order: HiveRechargeOrder | null } | null>(null)
  const manualRef = useRef<ManualState | null>(null)
  const watchProductRef = useRef<HiveProduct | null>(null)
  const watchInfoRef = useRef<{ productId: string; product: HiveProduct | null } | null>(null)
  activeOrderRef.current = activeOrder
  confirmRef.current = confirm
  manualRef.current = manual
  watchProductRef.current = watchInfo?.product ?? null
  watchInfoRef.current = watchInfo

  const accountKey = account?.id ?? ''

  const setManualState = useCallback((next: ManualState | null) => {
    manualRef.current = next
    setManual(next)
  }, [])

  const resetRechargeTransient = useCallback(() => {
    epochRef.current += 1
    actionSeqRef.current += 1
    productsReqRef.current += 1
    currentReqRef.current += 1
    recentReqRef.current += 1
    setConfirm(null)
    setManualState(null)
    setRechargeError(null)
    setActionBusy(false)
    idemRef.current = null
    setWsState(null)
    setWsAuthFailed(false)
  }, [setManualState])

  useEffect(() => {
    if (!open) {
      resetRechargeTransient()
      setBusy(false)
      setError(null)
      setView('account')
      setCategories([])
      setCategoriesLoading(false)
      setActiveCategory(null)
      setProducts([])
      setHasMoreProducts(false)
      setProductsLoading(false)
      setProductsLoadingMore(false)
      setActiveOrder(null)
      setRecentOrders([])
      setWatchInfo(null)
      expiryAttemptRef.current = { id: null, at: 0, count: 0 }
      return
    }
    void refreshHiveMeta()
  }, [open, resetRechargeTransient])

  useEffect(() => {
    resetRechargeTransient()
    setView('account')
    setCategories([])
    setActiveCategory(null)
    setProducts([])
    setHasMoreProducts(false)
    setActiveOrder(null)
    setRecentOrders([])
    setWatchInfo(null)
    expiryAttemptRef.current = { id: null, at: 0, count: 0 }
  }, [accountKey, resetRechargeTransient])

  // 会话失效（退出/401）时退回账号视图，避免未登录仍停留在充值页
  useEffect(() => {
    if (!token && view === 'recharge') {
      resetRechargeTransient()
      setView('account')
    }
  }, [token, view, resetRechargeTransient])

  const recharge = rechargeState ?? runtime?.recharge ?? null
  const rechargeConfigured = Boolean(recharge?.enabled)
  const rechargeShowOpen = Boolean(account && key?.bound && rechargeConfigured)

  const refreshRecent = useCallback(async (): Promise<HiveRechargeOrder[] | undefined> => {
    const currentToken = getHiveToken()
    if (!currentToken) {
      return undefined
    }
    const epoch = epochRef.current
    const req = ++recentReqRef.current
    try {
      const items = await fetchHiveRechargeOrders(currentToken, 20)
      if (epoch !== epochRef.current || req !== recentReqRef.current) {
        return undefined
      }
      setRecentOrders(items)
      return items
    } catch {
      // 列表刷新失败保持现状
      return undefined
    }
  }, [])

  /** 以服务端为准刷新当前充值中订单；返回 undefined 表示请求失败/已过期被丢弃。 */
  const refreshCurrent = useCallback(async (): Promise<HiveRechargeOrder | null | undefined> => {
    const currentToken = getHiveToken()
    if (!currentToken) {
      return undefined
    }
    const epoch = epochRef.current
    const req = ++currentReqRef.current
    try {
      const order = await fetchHiveCurrentRechargeOrder(currentToken)
      if (epoch !== epochRef.current || req !== currentReqRef.current) {
        return undefined
      }
      setActiveOrder(order)
      if (order) {
        setWatchInfo((prev) => prev ?? { productId: order.productId, product: null })
      }
      return order
    } catch {
      return undefined
    }
  }, [])

  const loadProducts = useCallback(async (category: string, offset: number): Promise<void> => {
    const currentToken = getHiveToken()
    if (!currentToken) {
      return
    }
    const epoch = epochRef.current
    const req = ++productsReqRef.current
    if (offset === 0) {
      setProductsLoading(true)
    } else {
      setProductsLoadingMore(true)
    }
    setRechargeError(null)
    try {
      const page = await fetchHiveProducts(currentToken, {
        category,
        limit: PRODUCT_PAGE_SIZE,
        offset,
      })
      if (epoch !== epochRef.current || req !== productsReqRef.current) {
        return
      }
      if (offset === 0) {
        setProducts(page.items)
      } else {
        setProducts((prev) => {
          const seen = new Set(prev.map((item) => item.id))
          return [...prev, ...page.items.filter((item) => !seen.has(item.id))]
        })
      }
      // 后端 total 是「本页条数」：按本页是否拉满推导是否还有下一页
      const pageLimit = page.limit > 0 ? page.limit : PRODUCT_PAGE_SIZE
      setHasMoreProducts(page.items.length >= pageLimit)
    } catch (err) {
      if (epoch !== epochRef.current || req !== productsReqRef.current) {
        return
      }
      setRechargeError(err instanceof Error ? err.message : String(err))
    } finally {
      if (epoch === epochRef.current && req === productsReqRef.current) {
        setProductsLoading(false)
        setProductsLoadingMore(false)
      }
    }
  }, [])

  // WS 状态与本地充值中订单不符时，以服务端 current 为准刷新；订单消失则补刷余额与最近订单
  const recheckCurrentOrder = useCallback(async (): Promise<void> => {
    // 正在看的商品 ≠ 活跃订单所属商品时（例如在无池商品上确认替换）跳过轮询：
    // 该商品的快照本来就不含活跃订单，持续 1Hz 请求没有意义。
    const watching = watchInfoRef.current?.productId
    const active = activeOrderRef.current
    if (watching && active && isHiveRechargeOrderActive(active) && watching !== active.productId) {
      return
    }
    const now = Date.now()
    if (now - wsRecheckAtRef.current < WS_RECHECK_INTERVAL_MS) {
      return
    }
    wsRecheckAtRef.current = now
    const before = activeOrderRef.current
    const serverOrder = await refreshCurrent()
    if (serverOrder === undefined) {
      return
    }
    if (serverOrder) {
      return
    }
    if (before && isHiveRechargeOrderActive(before)) {
      setConfirm((prev) => (prev && prev.order?.id === before.id ? null : prev))
      setManualState(null)
      await Promise.all([refreshRecent(), refreshHiveMeta()])
    }
  }, [refreshCurrent, refreshRecent, setManualState])

  // 打开充值视图：拉分类、当前充值中订单、最近订单
  useEffect(() => {
    if (!open || view !== 'recharge' || !account || !token) {
      return
    }
    let cancelled = false
    setCategoriesLoading(true)
    setRechargeError(null)
    fetchHiveProductCategories(token)
      .then((items) => {
        if (cancelled) {
          return
        }
        setCategories(items)
        setActiveCategory((prev) => prev ?? items[0]?.category ?? null)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setRechargeError(err instanceof Error ? err.message : String(err))
        }
      })
      .finally(() => {
        if (!cancelled) {
          setCategoriesLoading(false)
        }
      })
    void refreshCurrent()
    void refreshRecent()
    return () => {
      cancelled = true
    }
  }, [open, view, account, token, refreshCurrent, refreshRecent])

  // 切换分类：重置并拉第一页
  useEffect(() => {
    if (!open || view !== 'recharge' || !token || !activeCategory) {
      return
    }
    setProducts([])
    setHasMoreProducts(false)
    void loadProducts(activeCategory, 0)
  }, [open, view, token, activeCategory, loadProducts])

  // 充值视图打开期间每秒刷新本地时钟（订单倒计时、排队倒计时本地递减）
  useEffect(() => {
    if (!open || view !== 'recharge') {
      return
    }
    setNowMs(Date.now())
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [open, view])

  // 到达 expiresAt：刷新当前订单；若服务端仍为 pending 则每隔一段时间重试直到状态变化
  useEffect(() => {
    if (!open || view !== 'recharge' || !activeOrder || activeOrder.status !== 'pending') {
      return
    }
    const deadlines = orderDeadlineMs(activeOrder)
    if (!deadlines || !Number.isFinite(deadlines.expiresMs) || nowMs < deadlines.expiresMs) {
      return
    }
    const last = expiryAttemptRef.current
    const attempts = last.id === activeOrder.id ? last.count : 0
    if (attempts >= EXPIRY_REFRESH_MAX_ATTEMPTS) {
      return
    }
    if (last.id === activeOrder.id && nowMs - last.at < EXPIRY_REFRESH_INTERVAL_MS) {
      return
    }
    expiryAttemptRef.current = { id: activeOrder.id, at: nowMs, count: attempts + 1 }
    void refreshCurrent().then((serverOrder) => {
      if (serverOrder === null) {
        void refreshRecent()
        void refreshHiveMeta()
      }
    })
  }, [open, view, activeOrder, nowMs, refreshCurrent, refreshRecent])

  // WS：充值视图打开且选中商品或存在充值中订单时订阅
  useEffect(() => {
    if (!open || view !== 'recharge' || !token) {
      return
    }
    const productId = watchInfo?.productId ?? null
    if (!productId) {
      return
    }
    setWsState(null)
    setWsAuthFailed(false)
    const client = createRechargeQueueClient({
      getToken: () => token,
      onState: (state) => {
        if (state.productId !== productId) {
          return
        }
        setWsState({ ...state, receivedAtMs: Date.now() })
        if (state.phase === 'order_active' && state.order) {
          // 每 tick 全量快照：只在订单变化时才做副作用/清面板；确认面板里的同一单不能被
          // 每 tick 的快照清掉（重复充值提示流程需要用户选择替换/继续）。
          const transition = orderActiveTransition({
            prevOrder: activeOrderRef.current,
            pushedOrder: state.order,
            confirmOrderId: confirmRef.current?.order?.id ?? null,
            manualProductId: manualRef.current?.product.id ?? null,
          })
          activeOrderRef.current = state.order
          setActiveOrder(state.order)
          if (transition.clearConfirm) {
            setConfirm(null)
          }
          if (transition.clearManual) {
            setManualState(null)
          }
          if (transition.changed) {
            expiryAttemptRef.current = { id: null, at: 0, count: 0 }
            void refreshRecent()
          }
          return
        }
        const current = activeOrderRef.current
        if (current && isHiveRechargeOrderActive(current)) {
          const stateOrder = state.order
          const matches =
            stateOrder !== undefined &&
            stateOrder.id === current.id &&
            isHiveRechargeOrderActive(stateOrder)
          if (!matches) {
            // 入账/回收/过期/替换后，快照不再包含当前订单：以服务端为准刷新
            void recheckCurrentOrder()
          }
        }
        if (
          state.phase === 'manual_amount' &&
          typeof state.minPayableCents === 'number' &&
          typeof state.maxPayableCents === 'number'
        ) {
          const minCents = state.minPayableCents
          const maxCents = state.maxPayableCents
          const product = watchProductRef.current
          const currentOrder = activeOrderRef.current
          if (
            product &&
            product.id === state.productId &&
            !confirmRef.current &&
            !(currentOrder && isHiveRechargeOrderActive(currentOrder))
          ) {
            setManual((prev) => {
              if (prev) {
                return prev.product.id === product.id ? { ...prev, minCents, maxCents } : prev
              }
              return {
                product,
                minCents,
                maxCents,
                amountText: formatPriceYuan(product.priceCents),
                replacePending: false,
                error: null,
              }
            })
          } else if (product && product.id === state.productId) {
            setManual((prev) => (prev && prev.product.id === product.id ? { ...prev, minCents, maxCents } : prev))
          }
        }
      },
      onClose: (info) => {
        if (info.fatal) {
          setWsAuthFailed(true)
        }
      },
      onOpen: () => {
        // 首次连接/重连后补拉一次当前订单与列表，避免断线期间漏掉入账/分配推送；
        // 若期间有 create/cancel 在途（actionSeq 变化）则丢弃这次迟到的旧值。
        const openSeq = actionSeqRef.current
        void refreshCurrent().then((serverOrder) => {
          if (openSeq !== actionSeqRef.current) {
            return
          }
          if (serverOrder === null) {
            void refreshHiveMeta()
          }
        })
        void refreshRecent()
      },
    })
    wsClientRef.current = client
    client.subscribe(productId)
    return () => {
      client.close()
      if (wsClientRef.current === client) {
        wsClientRef.current = null
      }
    }
  }, [open, view, token, watchInfo?.productId, refreshCurrent, refreshRecent, recheckCurrentOrder, setManualState])

  // 所有 hook 必须在条件 return 之前（react/rules-of-hooks）
  if (!open) {
    return null
  }

  const rememberBaselineBeforeCheckout = () => {
    rememberRechargeBaseline(useRuntimeConfig.getState().hiveKey?.balanceCents)
  }

  const openCheckout = (order: HiveRechargeOrder) => {
    if (!order.checkoutUrl || !isAllowedCheckoutUrl(order.checkoutUrl)) {
      setRechargeError('充值订单的收银台链接无效')
      return
    }
    rememberBaselineBeforeCheckout()
    window.location.assign(order.checkoutUrl)
  }

  const openManual = (
    product: HiveProduct,
    options: { minCents?: number; maxCents?: number; replacePending?: boolean } = {}
  ) => {
    const minCents = options.minCents ?? product.minPayableCents ?? product.priceCents - 10
    const maxCents = options.maxCents ?? product.maxPayableCents ?? product.priceCents + 10
    setConfirm(null)
    setManualState({
      product,
      minCents,
      maxCents,
      amountText: formatPriceYuan(product.priceCents),
      replacePending: options.replacePending ?? false,
      error: null,
    })
    setWatchInfo({ productId: product.id, product })
  }

  /** 真正下单：调用方已置 actionBusy 并持有 seq。 */
  const createOrderFlow = async (
    product: HiveProduct,
    options: { amountCents?: number; replace?: boolean },
    seq: number
  ): Promise<void> => {
    const currentToken = getHiveToken()
    if (!currentToken) {
      setRechargeError(t('hiveRechargeAuthFailed'))
      return
    }
    setRechargeError(null)
    const currentManual = manualRef.current
    if (currentManual) {
      setManualState({ ...currentManual, error: null })
    }
    const tag = `${product.id}:${options.amountCents ?? ''}:${options.replace ? 'r' : ''}`
    if (!idemRef.current || idemRef.current.keyTag !== tag) {
      idemRef.current = { keyTag: tag, key: newRechargeIdempotencyKey() }
    }
    const idempotencyKey = idemRef.current.key
    // 创建期间到达的旧 /orders/current 不能回写覆盖本次结果
    currentReqRef.current += 1
    try {
      const order = await createHiveRechargeOrder(currentToken, {
        productId: product.id,
        ...(typeof options.amountCents === 'number' ? { amountCents: options.amountCents } : {}),
        idempotencyKey,
        ...(options.replace ? { replace: true } : {}),
      })
      if (seq !== actionSeqRef.current) {
        return
      }
      currentReqRef.current += 1
      idemRef.current = null
      setConfirm(null)
      setManualState(null)
      setActiveOrder(order)
      setWatchInfo({ productId: order.productId || product.id, product })
      expiryAttemptRef.current = { id: null, at: 0, count: 0 }
      void refreshRecent()
    } catch (err) {
      if (seq !== actionSeqRef.current) {
        return
      }
      const active = extractActiveOrder(err)
      if (active) {
        setActiveOrder(active)
        setManualState(null)
        setConfirm({ product, order: active })
        setWatchInfo({ productId: active.productId || product.id, product })
        return
      }
      const range = extractManualRange(err)
      if (range) {
        openManual(product, {
          minCents: range.minPayableCents,
          maxCents: range.maxPayableCents,
          replacePending: options.replace ?? false,
        })
        return
      }
      const message = err instanceof Error ? err.message : String(err)
      const pendingManual = manualRef.current
      if (pendingManual && pendingManual.product.id === product.id) {
        setManualState({ ...pendingManual, error: message })
      } else {
        setRechargeError(message)
      }
    }
  }

  const handlePayClick = async (product: HiveProduct) => {
    if (actionBusy) {
      return
    }
    setConfirm(null)
    setManualState(null)
    setRechargeError(null)
    setActionBusy(true)
    const seq = ++actionSeqRef.current
    try {
      // 有当前充值中订单（本地或服务端）→ 先提示选择「取消旧单并新建」或「继续原订单」
      let current = activeOrder
      const currentToken = getHiveToken()
      if (currentToken) {
        try {
          const serverOrder = await fetchHiveCurrentRechargeOrder(currentToken)
          if (seq !== actionSeqRef.current) {
            return
          }
          if (serverOrder) {
            current = serverOrder
            setActiveOrder(serverOrder)
          } else if (current && isHiveRechargeOrderActive(current)) {
            current = null
            setActiveOrder(null)
          }
        } catch {
          if (seq !== actionSeqRef.current) {
            return
          }
          // 查询失败沿用本地状态
        }
      }
      if (seq !== actionSeqRef.current) {
        return
      }
      if (current) {
        setWatchInfo({ productId: current.productId || product.id, product })
        setConfirm({ product, order: current })
        return
      }
      if (product.qrPoolCount === 0) {
        openManual(product)
        return
      }
      setWatchInfo({ productId: product.id, product })
      await createOrderFlow(product, {}, seq)
    } finally {
      if (seq === actionSeqRef.current) {
        setActionBusy(false)
      }
    }
  }

  const confirmReplace = async () => {
    if (!confirm || actionBusy) {
      return
    }
    const product = confirm.product
    if (product.qrPoolCount === 0) {
      openManual(product, { replacePending: true })
      return
    }
    setActionBusy(true)
    const seq = ++actionSeqRef.current
    try {
      await createOrderFlow(product, { replace: true }, seq)
    } finally {
      if (seq === actionSeqRef.current) {
        setActionBusy(false)
      }
    }
  }

  const confirmContinue = () => {
    setConfirm(null)
    setManualState(null)
    setWatchInfo((prev) =>
      prev && prev.productId === activeOrder?.productId
        ? prev
        : activeOrder
          ? { productId: activeOrder.productId, product: null }
          : null
    )
  }

  const submitManual = async () => {
    const currentManual = manualRef.current
    if (!currentManual || actionBusy) {
      return
    }
    const cents = parseYuanToCents(currentManual.amountText)
    const minYuan = formatPriceYuan(currentManual.minCents)
    const maxYuan = formatPriceYuan(currentManual.maxCents)
    if (cents === null || cents < currentManual.minCents || cents > currentManual.maxCents) {
      setManualState({
        ...currentManual,
        error: t('hiveRechargeManualInvalid', { min: minYuan, max: maxYuan }),
      })
      return
    }
    setActionBusy(true)
    const seq = ++actionSeqRef.current
    try {
      await createOrderFlow(
        currentManual.product,
        {
          amountCents: cents,
          ...(currentManual.replacePending ? { replace: true } : {}),
        },
        seq
      )
    } finally {
      if (seq === actionSeqRef.current) {
        setActionBusy(false)
      }
    }
  }

  const cancelOrder = async (order: HiveRechargeOrder) => {
    if (actionBusy) {
      return
    }
    const currentToken = getHiveToken()
    if (!currentToken) {
      setRechargeError(t('hiveRechargeAuthFailed'))
      return
    }
    setActionBusy(true)
    setRechargeError(null)
    const epoch = epochRef.current
    const seq = ++actionSeqRef.current
    currentReqRef.current += 1
    try {
      await cancelHiveRechargeOrder(currentToken, order.id)
      if (epoch !== epochRef.current || seq !== actionSeqRef.current) {
        return
      }
      currentReqRef.current += 1
      setActiveOrder((prev) => (prev && prev.id === order.id ? null : prev))
      setConfirm(null)
      if (watchInfo?.productId === order.productId) {
        setWatchInfo(null)
      }
      setWsState(null)
      await refreshRecent()
    } catch (err) {
      if (epoch !== epochRef.current || seq !== actionSeqRef.current) {
        return
      }
      setRechargeError(err instanceof Error ? err.message : String(err))
      if (err instanceof HiveApiError && err.status === 409) {
        // 订单已被回收/入账/过期：同步当前订单与余额
        const serverOrder = await refreshCurrent()
        if (serverOrder === null) {
          await refreshHiveMeta()
        }
      }
      await refreshRecent()
    } finally {
      if (epoch === epochRef.current && seq === actionSeqRef.current) {
        setActionBusy(false)
      }
    }
  }

  const close = () => {
    if (busy) {
      return
    }
    epochRef.current += 1
    actionSeqRef.current += 1
    setError(null)
    closeHiveAccount()
  }

  const logout = async () => {
    if (busy) {
      return
    }
    setBusy(true)
    setError(null)
    try {
      await logoutHive()
      closeHiveAccount()
      await reloadRuntimeConfig()
    } finally {
      setBusy(false)
    }
  }

  const relogin = async () => {
    if (busy) {
      return
    }
    if (!HIVE_ENABLED) {
      setError(t('hiveOidcUnavailable'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      // 先清本地 chat 会话（服务端撤销尽力而为），再整页跳转 Hive OIDC 重新登录。
      await logoutHive()
      await startHiveOidcLogin()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(false)
      await reloadRuntimeConfig()
    }
  }

  const orderNowMs = nowMs
  const deadlines = orderDeadlineMs(activeOrder)
  const activeOrderExpired =
    deadlines !== null && Number.isFinite(deadlines.expiresMs) && orderNowMs >= deadlines.expiresMs
  const activeOrderRecycled =
    deadlines !== null &&
    !activeOrderExpired &&
    Number.isFinite(deadlines.recycleMs) &&
    orderNowMs >= deadlines.recycleMs
  const recycleRemaining =
    deadlines !== null && Number.isFinite(deadlines.recycleMs)
      ? Math.max(0, Math.ceil((deadlines.recycleMs - orderNowMs) / 1000))
      : secondsUntil(activeOrder?.expiresAt, orderNowMs)
  const expiresRemaining =
    deadlines !== null && Number.isFinite(deadlines.expiresMs)
      ? Math.max(0, Math.ceil((deadlines.expiresMs - orderNowMs) / 1000))
      : secondsUntil(activeOrder?.expiresAt, orderNowMs)

  const wsProductId = watchInfo?.productId ?? null
  const wsForWatched =
    wsState && wsProductId && wsState.productId === wsProductId
      ? { ...wsState, nowMs: orderNowMs }
      : null
  const showWsQueueBanner =
    wsForWatched &&
    (wsForWatched.phase === 'pool_busy' ||
      wsForWatched.phase === 'queue_head_soon' ||
      wsForWatched.phase === 'queued')
  const wsUnavailable = wsForWatched?.phase === 'unavailable'
  const rechargeUnavailable = !rechargeConfigured

  const renderAccountView = () => (
    <>
      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
      {!HIVE_ENABLED ? (
        <p className={styles.error} role="alert">
          {t('hiveOidcUnavailable')}
        </p>
      ) : null}
      {account ? (
        <div className={styles.details}>
          <div className={styles.row}>
            <span className={styles.label}>{t('hiveAccountName')}</span>
            <span className={styles.value}>{account.displayName || account.username}</span>
          </div>
          <div className={styles.row}>
            <span className={styles.label}>{t('hiveAccountUsername')}</span>
            <span className={styles.value}>{account.username}</span>
          </div>
          {key?.bound ? (
            <>
              <div className={styles.row}>
                <span className={styles.label}>{t('hiveKeyGroup')}</span>
                <span className={styles.value}>{key.groupName || key.groupKey || '—'}</span>
              </div>
              <div className={styles.row}>
                <span className={styles.label}>{t('hiveKeyBalance')}</span>
                <span className={styles.value} data-testid="account-points">
                  {formatBalance(key.balanceCents ?? 0)}
                  {typeof key.concurrency === 'number' ? ` · ${t('hiveKeyConcurrency', { count: key.concurrency })}` : ''}
                </span>
              </div>
              <p className={styles.note}>{t('hiveKeyTopUpHint')}</p>
              <IdentityQrBlock accountId={account.id} />
              {rechargeShowOpen ? (
                <div className={styles.rechargeEntry}>
                  <Button
                    variant="outlined"
                    size="s"
                    data-testid="account-topup-open"
                    disabled={busy}
                    onClick={() => {
                      resetRechargeTransient()
                      setView('recharge')
                    }}
                  >
                    {t('hiveRechargeOpen')}
                  </Button>
                </div>
              ) : null}
            </>
          ) : (
            <>
              <p className={styles.error} role="alert">
                {keyError || t('hiveKeyNotBound')}
              </p>
              <IdentityQrBlock accountId={account.id} />
            </>
          )}
        </div>
      ) : (
        <p className={styles.lead}>{t('hiveNotLoggedIn')}</p>
      )}
    </>
  )

  const renderOrderPanel = () => {
    if (!activeOrder) {
      return null
    }
    const isPending = activeOrder.status === 'pending'
    const isQueued = activeOrder.status === 'queued'
    const qrUrl = isPending && !activeOrderExpired ? checkoutQrUrl(activeOrder.checkoutUrl) : null
    const payable = activeOrder.payableCents ?? activeOrder.requestedCents ?? activeOrder.priceCents
    const tailText = tailCentsText(activeOrder.tailCents)
    const queueText = isQueued
      ? wsForWatched &&
        (wsForWatched.phase === 'queue_head_soon' ||
          wsForWatched.phase === 'queued' ||
          wsForWatched.phase === 'pool_busy')
        ? queueCountdownText(wsForWatched)
        : t('hiveRechargeQueueWaiting')
      : null
    const canCancel = isHiveRechargeOrderActive(activeOrder)
    const countdownSeconds = activeOrderRecycled ? expiresRemaining : recycleRemaining
    return (
      <div className={styles.orderPanel} data-testid="account-topup-order">
        <div className={styles.orderHeader}>
          <span className={styles.orderTitle}>{t('hiveRechargeOrderTitle')}</span>
          <span className={styles.statusTag}>{t(ORDER_STATUS_KEY[activeOrder.status])}</span>
        </div>
        <div className={styles.orderProduct}>{activeOrder.productName}</div>
        <div className={styles.orderAmountRow}>
          <span className={styles.orderAmount} data-testid="account-topup-order-amount">
            {t('hiveRechargeOrderAmount', { amount: formatPriceYuan(payable) })}
          </span>
          {tailText ? <span className={styles.orderTail}>{tailText}</span> : null}
        </div>
        {isPending ? (
          <>
            {activeOrderExpired ? (
              <div className={styles.qrMasked} data-testid="account-topup-order-masked">
                <div className={styles.qrBlur} aria-hidden="true" />
                <span className={styles.qrMaskText}>{t('hiveRechargeOrderExpired')}</span>
              </div>
            ) : qrUrl ? (
              <div className={styles.qrWrap}>
                <img
                  className={styles.qrImage}
                  src={qrUrl}
                  alt={t('hiveRechargeOrderQrAlt')}
                  data-testid="account-topup-order-qr"
                  onError={(event) => {
                    event.currentTarget.style.display = 'none'
                  }}
                />
              </div>
            ) : null}
            {activeOrderRecycled ? (
              <p className={styles.warn} data-testid="account-topup-order-recycled">
                {t('hiveRechargeOrderMayRecycled')}
              </p>
            ) : null}
            {!activeOrderExpired && countdownSeconds !== null ? (
              <p className={styles.countdown} data-testid="account-topup-order-countdown">
                {t('hiveRechargeOrderCountdown', { time: formatCountdown(countdownSeconds) })}
              </p>
            ) : null}
            {!activeOrderExpired && activeOrder.checkoutUrl ? (
              <Button
                variant="primary"
                size="m"
                block
                data-testid="account-topup-order-checkout"
                disabled={actionBusy}
                onClick={() => openCheckout(activeOrder)}
              >
                {t('hiveRechargeOrderOpenCheckout')}
              </Button>
            ) : null}
          </>
        ) : null}
        {isQueued ? (
          <p className={styles.queueText} data-testid="account-topup-queue">
            {queueText ?? t('hiveRechargeQueueWaiting')}
          </p>
        ) : null}
        {canCancel ? (
          <Button
            variant="outlined"
            size="s"
            data-testid="account-topup-order-cancel"
            disabled={actionBusy}
            onClick={() => void cancelOrder(activeOrder)}
          >
            {t('hiveRechargeOrderCancel')}
          </Button>
        ) : null}
      </div>
    )
  }

  const renderConfirmPanel = () => {
    if (!confirm) {
      return null
    }
    const order = confirm.order
    const payable = order?.payableCents ?? order?.requestedCents ?? order?.priceCents ?? confirm.product.priceCents
    return (
      <div className={styles.confirmPanel} data-testid="account-topup-confirm">
        <div className={styles.confirmTitle}>{t('hiveRechargeConfirmTitle')}</div>
        {order ? (
          <div className={styles.confirmSummary}>
            <span className={styles.confirmProduct}>{order.productName}</span>
            <span className={styles.confirmAmount}>
              {t('hiveRechargeOrderAmount', { amount: formatPriceYuan(payable) })}
            </span>
          </div>
        ) : null}
        <div className={styles.confirmActions}>
          <Button
            variant="outlined"
            size="s"
            data-testid="account-topup-confirm-continue"
            disabled={actionBusy}
            onClick={confirmContinue}
          >
            {t('hiveRechargeConfirmContinue')}
          </Button>
          <Button
            variant="primary"
            size="s"
            data-testid="account-topup-confirm-replace"
            disabled={actionBusy}
            onClick={() => void confirmReplace()}
          >
            {t('hiveRechargeConfirmReplace')}
          </Button>
        </div>
      </div>
    )
  }

  const renderManualPanel = () => {
    if (!manual) {
      return null
    }
    const minYuan = formatPriceYuan(manual.minCents)
    const maxYuan = formatPriceYuan(manual.maxCents)
    return (
      <div className={styles.manualPanel} data-testid="account-topup-manual">
        <div className={styles.confirmTitle}>{manual.product.name}</div>
        <p className={styles.lead}>{t('hiveRechargeManualAmount', { min: minYuan, max: maxYuan })}</p>
        <input
          className={styles.input}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          placeholder={`${minYuan} – ${maxYuan}`}
          aria-label={t('hiveRechargeAmountLabel')}
          aria-invalid={manual.error ? true : undefined}
          aria-describedby={manual.error ? manualErrorId : undefined}
          data-testid="account-topup-manual-input"
          value={manual.amountText}
          disabled={actionBusy}
          onChange={(event) => {
            if (manual) {
              setManualState({ ...manual, amountText: event.target.value, error: null })
            }
          }}
        />
        {manual.error ? (
          <p
            id={manualErrorId}
            className={styles.error}
            role="alert"
            data-testid="account-topup-manual-error"
          >
            {manual.error}
          </p>
        ) : null}
        <div className={styles.confirmActions}>
          <Button
            variant="outlined"
            size="s"
            disabled={actionBusy}
            onClick={() => {
              setManualState(null)
              setConfirm(null)
            }}
          >
            {t('cancel')}
          </Button>
          <Button
            variant="primary"
            size="s"
            data-testid="account-topup-pay"
            disabled={actionBusy}
            onClick={() => void submitManual()}
          >
            {actionBusy ? t('hiveRechargeCreating') : t('hiveRechargePay')}
          </Button>
        </div>
      </div>
    )
  }

  const renderRecentOrders = () => {
    if (recentOrders.length === 0) {
      return null
    }
    return (
      <div className={styles.recentList} data-testid="account-topup-recent">
        <div className={styles.sectionTitle}>{t('hiveRechargeRecentTitle')}</div>
        {recentOrders.map((order) => {
          const payable = order.payableCents ?? order.requestedCents ?? order.priceCents
          const time = formatOrderTime(order.createdAt)
          return (
            <div key={order.id} className={styles.recentItem} data-testid="account-topup-recent-item">
              <div className={styles.recentMain}>
                <span className={styles.recentName}>{order.productName}</span>
                <span className={styles.recentMeta}>
                  <span className={styles.recentAmount}>¥{formatPriceYuan(payable)}</span>
                  {time ? <span className={styles.recentTime}>{time}</span> : null}
                </span>
              </div>
              <span className={styles.statusTag}>{t(ORDER_STATUS_KEY[order.status])}</span>
              {isHiveRechargeOrderActive(order) ? (
                <Button
                  variant="outlined"
                  size="s"
                  data-testid="account-topup-recent-cancel"
                  disabled={actionBusy}
                  onClick={() => void cancelOrder(order)}
                >
                  {t('hiveRechargeOrderCancel')}
                </Button>
              ) : null}
            </div>
          )
        })}
      </div>
    )
  }

  const renderRechargeView = () => (
    <div className={styles.rechargeView}>
      {rechargeUnavailable ? (
        <p className={styles.lead} data-testid="account-topup-unavailable">
          {t('hiveRechargeUnavailable')}
        </p>
      ) : (
        <>
          {wsAuthFailed ? (
            <p className={styles.error} role="alert">
              {t('hiveRechargeAuthFailed')}
            </p>
          ) : null}
          {rechargeError ? (
            <p className={styles.error} role="alert" data-testid="account-topup-error">
              {rechargeError}
            </p>
          ) : null}
          {renderConfirmPanel()}
          {renderOrderPanel()}
          {showWsQueueBanner && !activeOrder ? (
            <p className={styles.queueBanner} data-testid="account-topup-queue-banner">
              {queueCountdownText(wsForWatched)}
            </p>
          ) : null}
          {wsUnavailable ? (
            <p className={styles.lead} data-testid="account-topup-product-unavailable">
              {t('hiveRechargeUnavailable')}
            </p>
          ) : null}
          {renderManualPanel()}
          {categoriesLoading && categories.length === 0 ? (
            <p className={styles.lead}>{t('hiveRechargeLoading')}</p>
          ) : null}
          {!categoriesLoading && categories.length === 0 && !rechargeError ? (
            <p className={styles.lead} data-testid="account-topup-empty">
              {t('hiveRechargeEmptyProducts')}
            </p>
          ) : null}
          {categories.length > 0 ? (
            <div className={styles.categoryTabs} role="tablist" aria-label={t('hiveRechargeTitle')}>
              {categories.map((cat) => (
                <button
                  key={cat.category}
                  type="button"
                  role="tab"
                  aria-selected={cat.category === activeCategory}
                  aria-controls="hive-recharge-products-panel"
                  className={`${styles.categoryTab} ${cat.category === activeCategory ? styles.categoryTabActive : ''}`}
                  data-testid={`account-topup-category-${cat.category}`}
                  onClick={() => {
                    if (cat.category === activeCategory) {
                      return
                    }
                    productsReqRef.current += 1
                    setActiveCategory(cat.category)
                    setProducts([])
                    setHasMoreProducts(false)
                    setConfirm(null)
                    setManualState(null)
                    setRechargeError(null)
                  }}
                >
                  {cat.category}
                </button>
              ))}
            </div>
          ) : null}
          {productsLoading ? <p className={styles.lead}>{t('hiveRechargeLoading')}</p> : null}
          {!productsLoading && activeCategory && products.length === 0 && !rechargeError ? (
            <p className={styles.lead} data-testid="account-topup-empty">
              {t('hiveRechargeEmptyProducts')}
            </p>
          ) : null}
          {products.length > 0 ? (
            <div
              className={styles.productList}
              id="hive-recharge-products-panel"
              role="tabpanel"
              aria-label={activeCategory ?? undefined}
            >
              {products.map((product) => {
                const selected = watchInfo?.productId === product.id
                const queueBanner =
                  selected &&
                  wsForWatched &&
                  (wsForWatched.phase === 'pool_busy' ||
                    wsForWatched.phase === 'queue_head_soon' ||
                    wsForWatched.phase === 'queued')
                    ? queueCountdownText(wsForWatched)
                    : null
                return (
                  <div
                    key={product.id}
                    className={`${styles.product} ${selected ? styles.productSelected : ''}`}
                    data-testid={`account-topup-product-${product.id}`}
                  >
                    {product.thumbnailUrl ? (
                      <img
                        className={styles.productThumb}
                        src={product.thumbnailUrl}
                        alt=""
                        loading="lazy"
                        onError={(event) => {
                          event.currentTarget.style.display = 'none'
                        }}
                      />
                    ) : null}
                    <div className={styles.productBody}>
                      <div className={styles.productName}>{product.name}</div>
                      {product.description ? <div className={styles.productDesc}>{product.description}</div> : null}
                      <div className={styles.productMeta}>
                        <span className={styles.productPrice}>¥{formatPriceYuan(product.priceCents)}</span>
                        {typeof product.creditsCents === 'number' ? (
                          <span className={styles.productCredits}>
                            {t('hiveRechargeCredits', { credits: product.creditsCents })}
                          </span>
                        ) : null}
                      </div>
                      {queueBanner ? <div className={styles.queueBanner}>{queueBanner}</div> : null}
                    </div>
                    <Button
                      variant="primary"
                      size="s"
                      data-testid={`account-topup-buy-${product.id}`}
                      aria-label={`${t('hiveRechargePay')} ${product.name}`}
                      disabled={actionBusy}
                      onClick={() => void handlePayClick(product)}
                    >
                      {actionBusy && selected ? t('hiveRechargeCreating') : t('hiveRechargePay')}
                    </Button>
                  </div>
                )
              })}
            </div>
          ) : null}
          {hasMoreProducts && !productsLoading ? (
            <div className={styles.loadMoreRow}>
              <Button
                variant="outlined"
                size="s"
                data-testid="account-topup-load-more"
                disabled={productsLoadingMore || actionBusy}
                onClick={() => {
                  if (activeCategory) {
                    void loadProducts(activeCategory, products.length)
                  }
                }}
              >
                {productsLoadingMore ? t('hiveRechargeLoading') : t('hiveRechargeLoadMore')}
              </Button>
            </div>
          ) : null}
          {renderRecentOrders()}
        </>
      )}
    </div>
  )

  const rechargeViewFooter = (
    <div className={styles.actions}>
      <Button
        variant="outlined"
        data-testid="account-topup-back"
        disabled={busy || actionBusy}
        onClick={() => {
          resetRechargeTransient()
          setView('account')
        }}
      >
        {t('hiveRechargeBack')}
      </Button>
    </div>
  )

  const accountFooter = (
    <div className={styles.actions}>
      {account ? (
        <Button
          variant="outlined"
          data-testid="account-open-trade-panel"
          disabled={busy}
          onClick={() => {
            closeHiveAccount()
            openTradePanel()
          }}
        >
          {t('tradePanelEntry')}
        </Button>
      ) : null}
      {account ? (
        <Button variant="dangerOutlined" disabled={busy} onClick={() => void relogin()}>
          {busy ? t('hiveLoggingIn') : t('hiveReloginAction')}
        </Button>
      ) : null}
      {account ? (
        <Button variant="outlined" disabled={busy} onClick={() => void logout()}>
          {t('hiveLogoutAction')}
        </Button>
      ) : (
        <Button
          variant="outlined"
          disabled={busy}
          onClick={() => {
            close()
            openHiveLogin()
          }}
        >
          {t('hiveLoginAction')}
        </Button>
      )}
    </div>
  )

  return (
    <Modal
      title={view === 'recharge' ? t('hiveRechargeTitle') : t('hiveAccountTitle')}
      closable
      onClose={close}
      className={view === 'recharge' ? `${styles.dialog} ${styles.dialogWide}` : styles.dialog}
      footer={view === 'recharge' ? rechargeViewFooter : accountFooter}
    >
      {view === 'recharge' ? renderRechargeView() : renderAccountView()}
    </Modal>
  )
}
