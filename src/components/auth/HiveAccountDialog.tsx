import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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

/** 从 409/400 的 details 中取出 activeOrder / 手动金额范围。 */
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
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [view, setView] = useState<'account' | 'recharge'>('account')

  // —— 充值视图状态 ——
  const [categories, setCategories] = useState<HiveProductCategory[]>([])
  const [categoriesLoading, setCategoriesLoading] = useState(false)
  const [rechargeError, setRechargeError] = useState<string | null>(null)
  const [activeCategory, setActiveCategory] = useState<string | null>(null)
  const [products, setProducts] = useState<HiveProduct[]>([])
  const [productsTotal, setProductsTotal] = useState(0)
  const [productsLoading, setProductsLoading] = useState(false)
  const [productsLoadingMore, setProductsLoadingMore] = useState(false)
  const [actionBusy, setActionBusy] = useState(false)
  const [activeOrder, setActiveOrder] = useState<HiveRechargeOrder | null>(null)
  const [recentOrders, setRecentOrders] = useState<HiveRechargeOrder[]>([])
  const [confirm, setConfirm] = useState<{ product: HiveProduct; order: HiveRechargeOrder | null } | null>(null)
  const [manual, setManual] = useState<{
    product: HiveProduct
    minCents: number
    maxCents: number
    amountText: string
    replacePending: boolean
    error: string | null
  } | null>(null)
  const [watchInfo, setWatchInfo] = useState<{ productId: string; product: HiveProduct | null } | null>(null)
  const [wsState, setWsState] = useState<RechargeState | null>(null)
  const [wsAuthFailed, setWsAuthFailed] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())

  // 在途请求/异步结果序号：关闭弹窗/切换账号后忽略迟到结果
  const seqRef = useRef(0)
  // 同一商品选品期间复用同一幂等键
  const idemRef = useRef<{ key: string; keyTag: string } | null>(null)
  // 已到 expiresAt 触发过的补刷新订单 id，避免每秒重复请求
  const expiryRefreshedRef = useRef<string | null>(null)
  const wsClientRef = useRef<RechargeQueueClient | null>(null)
  const activeOrderRef = useRef<HiveRechargeOrder | null>(null)
  const confirmRef = useRef<{ product: HiveProduct; order: HiveRechargeOrder | null } | null>(null)
  const watchProductRef = useRef<HiveProduct | null>(null)
  activeOrderRef.current = activeOrder
  confirmRef.current = confirm
  watchProductRef.current = watchInfo?.product ?? null

  const accountKey = account?.id ?? ''

  useEffect(() => {
    if (!open) {
      seqRef.current += 1
      setBusy(false)
      setError(null)
      setView('account')
      setCategories([])
      setActiveCategory(null)
      setProducts([])
      setProductsTotal(0)
      setActiveOrder(null)
      setRecentOrders([])
      setConfirm(null)
      setManual(null)
      setWatchInfo(null)
      setWsState(null)
      setWsAuthFailed(false)
      setRechargeError(null)
      setActionBusy(false)
      idemRef.current = null
      expiryRefreshedRef.current = null
      return
    }
    void refreshHiveMeta()
  }, [open])

  useEffect(() => {
    seqRef.current += 1
    setView('account')
    setCategories([])
    setActiveCategory(null)
    setProducts([])
    setActiveOrder(null)
    setRecentOrders([])
    setConfirm(null)
    setManual(null)
    setWatchInfo(null)
    setWsState(null)
    setWsAuthFailed(false)
  }, [accountKey])

  // 会话失效（退出/401）时退回账号视图，避免未登录仍停留在充值页
  useEffect(() => {
    if (!token && view === 'recharge') {
      resetRechargeTransient()
      setView('account')
    }
  }, [token, view])

  const recharge = rechargeState ?? runtime?.recharge ?? null
  const rechargeConfigured = Boolean(recharge?.enabled)
  const rechargeShowOpen = Boolean(account && key?.bound && rechargeConfigured)

  const refreshRecent = useCallback(async () => {
    const currentToken = getHiveToken()
    if (!currentToken) {
      return
    }
    try {
      const items = await fetchHiveRechargeOrders(currentToken, 20)
      setRecentOrders(items)
    } catch {
      // 列表刷新失败保持现状
    }
  }, [])

  const refreshCurrent = useCallback(async () => {
    const currentToken = getHiveToken()
    if (!currentToken) {
      return null
    }
    try {
      const order = await fetchHiveCurrentRechargeOrder(currentToken)
      setActiveOrder(order)
      return order
    } catch {
      return activeOrder
    }
  }, [activeOrder])

  const loadProducts = useCallback(async (category: string, offset: number) => {
    const currentToken = getHiveToken()
    if (!currentToken) {
      return
    }
    if (offset === 0) {
      setProductsLoading(true)
    } else {
      setProductsLoadingMore(true)
    }
    setRechargeError(null)
    try {
      const page = await fetchHiveProducts(currentToken, { category, limit: 20, offset })
      if (offset === 0) {
        setProducts(page.items)
      } else {
        setProducts((prev) => {
          const seen = new Set(prev.map((item) => item.id))
          return [...prev, ...page.items.filter((item) => !seen.has(item.id))]
        })
      }
      setProductsTotal(page.total)
    } catch (err) {
      setRechargeError(err instanceof Error ? err.message : String(err))
    } finally {
      setProductsLoading(false)
      setProductsLoadingMore(false)
    }
  }, [])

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
    fetchHiveCurrentRechargeOrder(token)
      .then((order) => {
        if (!cancelled) {
          setActiveOrder(order)
          if (order) {
            setWatchInfo((prev) => prev ?? { productId: order.productId, product: null })
          }
        }
      })
      .catch(() => {
        // 当前订单查询失败不阻塞商品列表
      })
    fetchHiveRechargeOrders(token, 20)
      .then((items) => {
        if (!cancelled) {
          setRecentOrders(items)
        }
      })
      .catch(() => {
        // 列表失败保持空
      })
    return () => {
      cancelled = true
    }
  }, [open, view, account, token])

  // 切换分类：重置并拉第一页
  useEffect(() => {
    if (!open || view !== 'recharge' || !token || !activeCategory) {
      return
    }
    setProducts([])
    setProductsTotal(0)
    void loadProducts(activeCategory, 0)
  }, [open, view, token, activeCategory, loadProducts])

  // 充值中订单 pending 时每秒刷新倒计时
  useEffect(() => {
    if (!open || view !== 'recharge' || !activeOrder || activeOrder.status !== 'pending') {
      return
    }
    setNowMs(Date.now())
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [open, view, activeOrder])

  // 到达 expiresAt：触发一次当前订单刷新
  useEffect(() => {
    if (!open || view !== 'recharge' || !activeOrder || activeOrder.status !== 'pending' || !activeOrder.expiresAt) {
      return
    }
    const expiresMs = Date.parse(activeOrder.expiresAt)
    if (!Number.isFinite(expiresMs) || nowMs < expiresMs) {
      return
    }
    if (expiryRefreshedRef.current === activeOrder.id) {
      return
    }
    expiryRefreshedRef.current = activeOrder.id
    void refreshCurrent().then(() => refreshRecent())
  }, [open, view, activeOrder, nowMs, refreshCurrent, refreshRecent])

  // WS：充值视图打开且选中带二维码池的商品或存在充值中订单时订阅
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
        setWsState(state)
        if (state.phase === 'order_active' && state.order) {
          setActiveOrder(state.order)
          setConfirm(null)
          setManual(null)
          expiryRefreshedRef.current = null
          void refreshRecent()
        }
        if (
          state.phase === 'manual_amount' &&
          typeof state.minPayableCents === 'number' &&
          typeof state.maxPayableCents === 'number'
        ) {
          const minCents = state.minPayableCents
          const maxCents = state.maxPayableCents
          const product = watchProductRef.current
          const current = activeOrderRef.current
          if (product && product.id === state.productId && !confirmRef.current && !(current && isHiveRechargeOrderActive(current))) {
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
    })
    wsClientRef.current = client
    client.subscribe(productId)
    return () => {
      client.close()
      if (wsClientRef.current === client) {
        wsClientRef.current = null
      }
    }
  }, [open, view, token, watchInfo?.productId, refreshRecent])

  if (!open) {
    return null
  }

  const resetRechargeTransient = () => {
    seqRef.current += 1
    setConfirm(null)
    setManual(null)
    setRechargeError(null)
    setActionBusy(false)
    idemRef.current = null
    setWsState(null)
    setWsAuthFailed(false)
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

  const goManual = (
    product: HiveProduct,
    options: { minCents?: number; maxCents?: number; replacePending?: boolean; error?: string | null } = {}
  ) => {
    const minCents = options.minCents ?? product.minPayableCents ?? product.priceCents - 10
    const maxCents = options.maxCents ?? product.maxPayableCents ?? product.priceCents + 10
    setConfirm(null)
    setManual({
      product,
      minCents,
      maxCents,
      amountText: formatPriceYuan(product.priceCents),
      replacePending: options.replacePending ?? false,
      error: options.error ?? null,
    })
    setWatchInfo({ productId: product.id, product })
  }

  const submitCreate = async (
    product: HiveProduct,
    options: { amountCents?: number; replace?: boolean } = {}
  ) => {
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
    if (manual) {
      setManual({ ...manual, error: null })
    }
    const seq = ++seqRef.current
    const tag = `${product.id}:${options.amountCents ?? ''}:${options.replace ? 'r' : ''}`
    if (!idemRef.current || idemRef.current.keyTag !== tag) {
      idemRef.current = { keyTag: tag, key: newRechargeIdempotencyKey() }
    }
    const idempotencyKey = idemRef.current.key
    try {
      const order = await createHiveRechargeOrder(currentToken, {
        productId: product.id,
        ...(typeof options.amountCents === 'number' ? { amountCents: options.amountCents } : {}),
        idempotencyKey,
        ...(options.replace ? { replace: true } : {}),
      })
      if (seq !== seqRef.current) {
        return
      }
      idemRef.current = null
      setConfirm(null)
      setManual(null)
      setActiveOrder(order)
      setWatchInfo({ productId: order.productId || product.id, product })
      expiryRefreshedRef.current = null
      void refreshRecent()
      // pending 订单：留在充值视图展示二维码/收银台；queued 订单：由 WS 推送排队/分配
      if (order.status === 'pending' && order.checkoutUrl) {
        // 不自动跳转：面板内展示二维码与「打开收银台」
      }
    } catch (err) {
      if (seq !== seqRef.current) {
        return
      }
      const active = extractActiveOrder(err)
      if (active) {
        setActiveOrder(active)
        setManual(null)
        setConfirm({ product, order: active })
        setWatchInfo({ productId: active.productId || product.id, product })
        return
      }
      const range = extractManualRange(err)
      if (range) {
        goManual(product, {
          minCents: range.minPayableCents,
          maxCents: range.maxPayableCents,
          replacePending: options.replace ?? false,
        })
        return
      }
      const message = err instanceof Error ? err.message : String(err)
      if (manual) {
        setManual({ ...manual, error: message })
      } else {
        setRechargeError(message)
      }
    } finally {
      if (seq === seqRef.current) {
        setActionBusy(false)
      }
    }
  }

  const handlePayClick = async (product: HiveProduct) => {
    if (actionBusy) {
      return
    }
    setConfirm(null)
    setManual(null)
    setRechargeError(null)
    // 有当前充值中订单（本地或服务端）→ 先提示选择「取消旧单并新建」或「继续原订单」
    let current = activeOrder
    const currentToken = getHiveToken()
    if (currentToken) {
      try {
        const serverOrder = await fetchHiveCurrentRechargeOrder(currentToken)
        if (serverOrder) {
          current = serverOrder
          setActiveOrder(serverOrder)
        } else if (current && isHiveRechargeOrderActive(current)) {
          current = null
          setActiveOrder(null)
        }
      } catch {
        // 查询失败沿用本地状态
      }
    }
    if (current) {
      setWatchInfo({ productId: current.productId || product.id, product })
      setConfirm({ product, order: current })
      return
    }
    if (product.qrPoolCount === 0) {
      goManual(product)
      return
    }
    setWatchInfo({ productId: product.id, product })
    await submitCreate(product)
  }

  const confirmReplace = async () => {
    if (!confirm || actionBusy) {
      return
    }
    const product = confirm.product
    if (product.qrPoolCount === 0) {
      goManual(product, { replacePending: true })
      setConfirm(null)
      return
    }
    await submitCreate(product, { replace: true })
  }

  const confirmContinue = () => {
    setConfirm(null)
    setManual(null)
    setWatchInfo((prev) =>
      prev && prev.productId === activeOrder?.productId ? prev : activeOrder ? { productId: activeOrder.productId, product: null } : null
    )
  }

  const submitManual = async () => {
    if (!manual || actionBusy) {
      return
    }
    const cents = parseYuanToCents(manual.amountText)
    const minYuan = formatPriceYuan(manual.minCents)
    const maxYuan = formatPriceYuan(manual.maxCents)
    if (cents === null || cents < manual.minCents || cents > manual.maxCents) {
      setManual({ ...manual, error: t('hiveRechargeManualInvalid', { min: minYuan, max: maxYuan }) })
      return
    }
    await submitCreate(manual.product, {
      amountCents: cents,
      ...(manual.replacePending ? { replace: true } : {}),
    })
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
    try {
      await cancelHiveRechargeOrder(currentToken, order.id)
      setActiveOrder((prev) => (prev && prev.id === order.id ? null : prev))
      setConfirm(null)
      if (watchInfo?.productId === order.productId) {
        setWatchInfo(null)
      }
      setWsState(null)
      await refreshRecent()
    } catch (err) {
      setRechargeError(err instanceof Error ? err.message : String(err))
      await refreshRecent()
    } finally {
      setActionBusy(false)
    }
  }

  const close = () => {
    if (busy) {
      return
    }
    seqRef.current += 1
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
  const activeOrderDeadlines = useMemo(() => {
    if (!activeOrder) {
      return null
    }
    const activatedMs = activeOrder.activatedAt ? Date.parse(activeOrder.activatedAt) : NaN
    const expiresMs = activeOrder.expiresAt
      ? Date.parse(activeOrder.expiresAt)
      : Number.isFinite(activatedMs)
        ? activatedMs + 300_000
        : NaN
    const recycleMs = activeOrder.recycleAt
      ? Date.parse(activeOrder.recycleAt)
      : Number.isFinite(activatedMs)
        ? activatedMs + 120_000
        : expiresMs
    return { expiresMs, recycleMs }
  }, [activeOrder])

  const activeOrderExpired =
    activeOrderDeadlines !== null &&
    Number.isFinite(activeOrderDeadlines.expiresMs) &&
    orderNowMs >= activeOrderDeadlines.expiresMs
  const activeOrderRecycled =
    activeOrderDeadlines !== null &&
    Number.isFinite(activeOrderDeadlines.recycleMs) &&
    orderNowMs >= activeOrderDeadlines.recycleMs
  const activeOrderMasked = activeOrderExpired || activeOrderRecycled
  const recycleRemaining =
    activeOrderDeadlines !== null && Number.isFinite(activeOrderDeadlines.recycleMs)
      ? Math.max(0, Math.ceil((activeOrderDeadlines.recycleMs - orderNowMs) / 1000))
      : secondsUntil(activeOrder?.expiresAt, orderNowMs)

  const wsProductId = watchInfo?.productId ?? null
  const wsForWatched = wsState && wsProductId && wsState.productId === wsProductId ? wsState : null
  const showWsQueueBanner =
    wsForWatched && (wsForWatched.phase === 'pool_busy' || wsForWatched.phase === 'queue_head_soon')
  const wsUnavailable = wsForWatched?.phase === 'unavailable'
  const rechargeUnavailable = !rechargeConfigured
  const hasMoreProducts = products.length < productsTotal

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
    const qrUrl = isPending && !activeOrderMasked ? checkoutQrUrl(activeOrder.checkoutUrl) : null
    const payable = activeOrder.payableCents ?? activeOrder.requestedCents ?? activeOrder.priceCents
    const tailText = tailCentsText(activeOrder.tailCents)
    const queueText = isQueued
      ? wsForWatched && (wsForWatched.phase === 'queue_head_soon' || wsForWatched.phase === 'queued' || wsForWatched.phase === 'pool_busy')
        ? queueCountdownText(wsForWatched)
        : t('hiveRechargeQueueWaiting')
      : null
    const canCancel = isHiveRechargeOrderActive(activeOrder)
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
            {qrUrl && !activeOrderMasked ? (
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
            ) : activeOrderMasked ? (
              <div className={styles.qrMasked} data-testid="account-topup-order-masked">
                <div className={styles.qrBlur} aria-hidden="true" />
                <span className={styles.qrMaskText}>
                  {activeOrderExpired ? t('hiveRechargeOrderExpired') : t('hiveRechargeOrderMayRecycled')}
                </span>
              </div>
            ) : null}
            {activeOrderRecycled && !activeOrderExpired ? (
              <p className={styles.warn} data-testid="account-topup-order-recycled">
                {t('hiveRechargeOrderMayRecycled')}
              </p>
            ) : null}
            {!activeOrderMasked && recycleRemaining !== null ? (
              <p className={styles.countdown} data-testid="account-topup-order-countdown">
                {t('hiveRechargeOrderCountdown', { time: formatCountdown(recycleRemaining) })}
              </p>
            ) : null}
            {!activeOrderMasked && activeOrder.checkoutUrl ? (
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
            {order.productName} · {t('hiveRechargeOrderAmount', { amount: formatPriceYuan(payable) })}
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
        <p className={styles.lead}>
          {t('hiveRechargeManualAmount', { min: minYuan, max: maxYuan })}
        </p>
        <input
          className={styles.input}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          placeholder={`${minYuan} – ${maxYuan}`}
          aria-label={t('hiveRechargeAmountLabel')}
          data-testid="account-topup-manual-input"
          value={manual.amountText}
          disabled={actionBusy}
          onChange={(event) => {
            setManual({ ...manual, amountText: event.target.value, error: null })
          }}
        />
        {manual.error ? (
          <p className={styles.error} role="alert" data-testid="account-topup-manual-error">
            {manual.error}
          </p>
        ) : null}
        <div className={styles.confirmActions}>
          <Button
            variant="outlined"
            size="s"
            disabled={actionBusy}
            onClick={() => {
              setManual(null)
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
          return (
            <div key={order.id} className={styles.recentItem} data-testid="account-topup-recent-item">
              <div className={styles.recentMain}>
                <span className={styles.recentName}>{order.productName}</span>
                <span className={styles.recentMeta}>
                  ¥{formatPriceYuan(payable)} · {formatOrderTime(order.createdAt)}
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
                  className={`${styles.categoryTab} ${cat.category === activeCategory ? styles.categoryTabActive : ''}`}
                  data-testid={`account-topup-category-${cat.category}`}
                  onClick={() => {
                    setActiveCategory(cat.category)
                    setConfirm(null)
                    setManual(null)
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
            <div className={styles.productList}>
              {products.map((product) => {
                const selected = watchInfo?.productId === product.id
                const queueBanner =
                  selected && wsForWatched && (wsForWatched.phase === 'pool_busy' || wsForWatched.phase === 'queue_head_soon')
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
