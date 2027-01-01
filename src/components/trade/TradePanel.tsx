import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useHiveSession, HIVE_ENABLED, availablePoints } from '../../services/hive.js'
import {
  dismissNotice,
  lockTrade,
  openRotatePassword,
  openSetPassword,
  openUnlock,
  refreshTrade,
  useTradeStore,
} from '../../services/trade/store.js'
import { Button } from '../base/Button.js'
import { IconButton } from '../base/IconButton.js'
import { IconCloseOutline16, IconLoadingOutline16, IconPanelLeftOutline16, IconRefreshOutline16 } from '../base/icons.js'
import { useLayoutBreakpoint } from '../../app/viewport.js'
import { useTranslate } from '../../i18n/index.js'
import { openMobileSider } from '../sider/mobileSiderState.js'
import { openHiveLogin } from '../auth/hiveAuthState.js'
import {
  closeTradePanel,
  setTradeRole,
  setTradeTab,
  useTradeUiState,
  type BuyerTab,
  type SellerTab,
} from './tradeUiState.js'
import { TransferTab } from './TransferTab.js'
import { IntentsTab } from './IntentsTab.js'
import { LedgerTab } from './LedgerTab.js'
import { ProductsTab } from './ProductsTab.js'
import { OrdersTab } from './OrdersTab.js'
import { SubscriptionsTab } from './SubscriptionsTab.js'
import styles from './Trade.module.css'

const BUYER_TABS: { key: BuyerTab; label: string }[] = [
  { key: 'products', label: '逛商品' },
  { key: 'orders', label: '我的订单' },
  { key: 'intents', label: '交易记录' },
  { key: 'ledger', label: '积分流水' },
  { key: 'transfer', label: '转账' },
]

const SELLER_TABS: { key: SellerTab; label: string }[] = [
  { key: 'products', label: '商品管理' },
  { key: 'orders', label: '订单' },
  { key: 'ledger', label: '销售流水' },
  { key: 'subscriptions', label: '订阅' },
]

/** 登录态/账号切换时触发一次交易信息刷新（不轮询） */
const useTradeBootstrap = () => {
  const token = useHiveSession((state) => state.token)
  const hiveAccount = useHiveSession((state) => state.account)
  const lastRefreshedRef = useRef<string | null>(null)
  useEffect(() => {
    const accountId = token && hiveAccount ? hiveAccount.id : null
    if (!accountId) {
      lastRefreshedRef.current = null
      return
    }
    if (lastRefreshedRef.current === accountId) {
      return
    }
    lastRefreshedRef.current = accountId
    void refreshTrade()
  }, [token, hiveAccount])
}

const KeyCard = () => {
  const trade = useTradeStore((state) => state.trade)
  const unlocked = useTradeStore((state) => state.unlocked)
  const registered = trade?.keyRegistered === true

  return (
    <div className={styles.summaryCard}>
      <span className={styles.summaryLabel}>交易密码</span>
      {registered ? (
        <>
          <span className={styles.summaryValue} data-testid="trade-key-fingerprint">
            交易密码已设置
          </span>
          <div className={styles.summaryActions}>
            {unlocked ? (
              <>
                <span className={styles.badge} data-testid="trade-key-status">
                  已验证 · 本次使用有效
                </span>
                <Button
                  size="s"
                  variant="outlined"
                  data-testid="trade-lock-password"
                  onClick={() => lockTrade()}
                >
                  退出验证
                </Button>
              </>
            ) : (
              <>
                <span className={styles.badge} data-testid="trade-key-status">
                  未验证
                </span>
                <Button
                  size="s"
                  data-testid="trade-unlock-password"
                  onClick={() => openUnlock({ reason: '确认交易、查看内容和发货前需要验证交易密码' })}
                >
                  验证交易密码
                </Button>
              </>
            )}
            <Button
              size="s"
              variant="outlined"
              data-testid="trade-rotate-password"
              onClick={() => openRotatePassword()}
            >
              修改交易密码
            </Button>
          </div>
        </>
      ) : (
        <>
          <span className={styles.summaryValue} data-testid="trade-key-status">
            未设置交易密码
          </span>
          <span className={styles.summaryActions}>
            <Button size="s" data-testid="trade-set-password" onClick={() => openSetPassword()}>
              设置交易密码
            </Button>
          </span>
        </>
      )}
    </div>
  )
}

export const TradePanel = () => {
  const t = useTranslate()
  const breakpoint = useLayoutBreakpoint()
  const panelOpen = useTradeUiState((state) => state.panelOpen)
  const role = useTradeUiState((state) => state.role)
  const buyerTab = useTradeUiState((state) => state.buyerTab)
  const sellerTab = useTradeUiState((state) => state.sellerTab)
  const tab = role === 'seller' ? sellerTab : buyerTab
  const tabs: { key: string; label: string }[] = role === 'seller' ? SELLER_TABS : BUYER_TABS
  const loading = useTradeStore((state) => state.loading)
  const lastError = useTradeStore((state) => state.lastError)
  const account = useTradeStore((state) => state.account)
  const points = useTradeStore((state) => state.points)
  const notices = useTradeStore((state) => state.notices)
  const token = useHiveSession((state) => state.token)
  const hiveAccount = useHiveSession((state) => state.account)

  useTradeBootstrap()

  // 打开面板时刷新一次（不轮询；loading 中不重复发起）
  useEffect(() => {
    if (!panelOpen) {
      return
    }
    if (!token || !hiveAccount) {
      return
    }
    if (useTradeStore.getState().loading) {
      return
    }
    void refreshTrade()
  }, [panelOpen, token, hiveAccount])

  // 交易面板打开期间点击任何会话项（桌面侧栏 / 中屏·移动抽屉）都要关闭交易面板——
  // 切到别的会话由 activeId 变化触发关闭；点击当前同一会话时 activeId 不变，需要这里补上。
  useEffect(() => {
    if (!panelOpen) {
      return
    }
    const onClickCapture = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Element)) {
        return
      }
      if (target.closest('[data-testid="session-item"], [data-testid="session-bg-item"]')) {
        closeTradePanel()
      }
    }
    document.addEventListener('click', onClickCapture, true)
    return () => document.removeEventListener('click', onClickCapture, true)
  }, [panelOpen])

  // Esc 关闭面板（确认图层/密码对话框打开时由 TradeDialogs 接管）
  useEffect(() => {
    if (!panelOpen) {
      return
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return
      }
      const trade = useTradeStore.getState()
      if (trade.confirmDialog || trade.passwordDialog) {
        return
      }
      closeTradePanel()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [panelOpen])

  // 焦点：打开时移入视图（标题容器），关闭时归还给触发元素（若仍在 DOM）
  const panelRef = useRef<HTMLDivElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const wasOpenRef = useRef(false)
  useEffect(() => {
    if (panelOpen && !wasOpenRef.current) {
      const active = document.activeElement
      previousFocusRef.current = active instanceof HTMLElement ? active : null
      headingRef.current?.focus()
    }
    if (!panelOpen && wasOpenRef.current) {
      const previous = previousFocusRef.current
      previousFocusRef.current = null
      if (previous && document.contains(previous)) {
        previous.focus()
      }
    }
    wasOpenRef.current = panelOpen
  }, [panelOpen])

  // 交易视图挂 body 顶层（createPortal + position:fixed），覆盖 <main> 区域：
  // <768px 时 .frame 为 position:fixed 会形成 stacking context，若视图留在 .content 内，z70 会被
  // 困在 .frame(z0) 内、低于 body 直挂的 frameHost 层(z35)，运行中小程序 iframe 会穿透盖住交易视图。
  // 挂到 body 后 z70 直接参与根层叠：高于 frameHost(35)/MiniAppDebug(≤61)，低于侧栏移动抽屉(800)、
  // SearchPanel(700)、MessagesPanel(990)、Modal(1000)、确认 1200、密码 1300、Toast 2000。
  const [panelRect, setPanelRect] = useState<{
    left: number
    top: number
    width: number
    height: number
  } | null>(null)
  useLayoutEffect(() => {
    if (!panelOpen) {
      return
    }
    const measure = () => {
      const main = document.querySelector<HTMLElement>('main')
      const rect = main?.getBoundingClientRect()
      if (!rect || rect.width <= 0 || rect.height <= 0) {
        setPanelRect(null)
        return
      }
      setPanelRect({
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      })
    }
    measure()
    const main = document.querySelector<HTMLElement>('main')
    let observer: ResizeObserver | null = null
    if (main && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measure)
      observer.observe(main)
    }
    window.addEventListener('resize', measure)
    window.addEventListener('orientationchange', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
      window.removeEventListener('orientationchange', measure)
    }
  }, [panelOpen])

  // 底层内容禁交互/焦点（仅 inert 属性；不隐藏、不卸载、不触碰 frameHost 的 iframe 层）。
  // 交易视图已 portal 到 body，故直接 inert <main>（覆盖 chatColumn + MiniAppPanel，侧栏仍可导航）。
  useEffect(() => {
    if (!panelOpen) {
      return
    }
    const main = document.querySelector<HTMLElement>('main')
    const nodes = main
      ? [main]
      : [
          document.querySelector<HTMLElement>('[data-testid="app-chat-column"]'),
          document.querySelector<HTMLElement>('#miniapp-panel'),
        ].filter((node): node is HTMLElement => node !== null)
    for (const node of nodes) {
      node.setAttribute('inert', '')
    }
    return () => {
      for (const node of nodes) {
        node.removeAttribute('inert')
      }
    }
  }, [panelOpen])

  if (!panelOpen) {
    return null
  }

  const loggedIn = Boolean(token && hiveAccount)
  const accountName = account ? account.displayName || account.username : ''
  const groupText = points
    ? `${points.groupName || points.groupKey || '—'} · 并发 ${points.concurrency}`
    : '—'
  const remainingPoints = points ? availablePoints(points) : null

  const noPermission = !HIVE_ENABLED || !loggedIn
  const initialLoading = !account && !lastError && (loading || loggedIn)
  const initialError = !account && Boolean(lastError)

  const panel = (
      <div
        ref={panelRef}
        className={styles.panel}
        style={
          panelRect
            ? {
                left: panelRect.left,
                top: panelRect.top,
                width: panelRect.width,
                height: panelRect.height,
              }
            : { inset: 0 }
        }
        role="region"
        aria-label="积分与交易"
        data-testid="trade-panel"
        data-presentation="main-panel"
        data-role={role}
        data-tab={tab}
      >
        <div className={styles.panelHeader}>
          {breakpoint !== 'desktop' ? (
            <IconButton
              size="xl"
              tone="primary"
              icon={<IconPanelLeftOutline16 />}
              tooltip={t('tradeOpenSider')}
              data-testid="trade-open-sider"
              onClick={openMobileSider}
            />
          ) : null}
          <h2 className={styles.panelTitle} tabIndex={-1} ref={headingRef}>
            积分与交易
          </h2>
          <div className={styles.panelHeaderActions}>
            {loggedIn ? (
              <IconButton
                icon={loading ? <IconLoadingOutline16 /> : <IconRefreshOutline16 />}
                tooltip="刷新交易信息"
                disabled={loading}
                data-testid="trade-refresh"
                onClick={() => void refreshTrade()}
              />
            ) : null}
            <IconButton
              icon={<IconCloseOutline16 />}
              tooltip="关闭"
              aria-label="关闭"
              data-testid="trade-panel-close"
              onClick={() => closeTradePanel()}
            />
          </div>
        </div>

        {noPermission ? (
          <div className={styles.panelBody}>
            <div className={styles.state} data-testid="trade-no-permission">
              <div className={styles.stateTitle}>需要登录 FDE2E 账号</div>
              <p className={styles.stateText}>
                {HIVE_ENABLED ? '登录 FDE2E 账号后使用积分与交易。' : '当前站点未配置 FDE2E 登录。'}
              </p>
              {HIVE_ENABLED ? (
                <div className={styles.stateActions}>
                  <Button
                    size="m"
                    onClick={() => {
                      closeTradePanel()
                      openHiveLogin()
                    }}
                  >
                    前往 FDE2E 登录
                  </Button>
                </div>
              ) : null}
            </div>
          </div>
        ) : initialLoading ? (
          <div className={styles.panelBody}>
            <div className={styles.state} role="status" data-testid="trade-loading">
              <div className={styles.stateTitle}>正在加载…</div>
            </div>
          </div>
        ) : initialError ? (
          <div className={styles.panelBody}>
            <div className={styles.state} role="alert" data-testid="trade-error">
              <div className={styles.stateTitle}>加载失败</div>
              <p className={styles.error}>{lastError}</p>
              <div className={styles.stateActions}>
                <Button size="m" onClick={() => void refreshTrade()}>
                  重试
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <>
            <div className={styles.panelBody}>
              <div className={styles.summary}>
                <div className={styles.summaryCard}>
                  <span className={styles.summaryLabel}>当前账号</span>
                  <span className={styles.summaryValue} data-testid="trade-account">
                    {accountName}
                    {account ? `（@${account.username}）` : ''}
                  </span>
                  <span className={styles.itemMeta}>分组：{groupText}</span>
                </div>
                <div className={styles.summaryCard}>
                  <span className={styles.summaryLabel}>剩余积分</span>
                  <span className={styles.summaryPoints} data-testid="trade-points">
                    {remainingPoints ?? '—'}
                    {remainingPoints !== null ? <span className={styles.itemMeta}> 积分</span> : null}
                  </span>
                </div>
                <KeyCard />
              </div>

              {notices.length > 0 ? (
                <div className={styles.notice} role="status" data-testid="trade-notices">
                  {notices.slice(0, 3).map((notice) => (
                    <div key={notice.id} className={styles.noticeRow} data-testid="trade-notice-item" data-order-id={notice.orderId ?? ''}>
                      <span>{notice.text}</span>
                      <span className={styles.noticeActions}>
                        {notice.orderId ? (
                          <Button
                            size="s"
                            variant="outlined"
                            data-testid="trade-notice-open-order"
                            onClick={() => setTradeTab('orders')}
                          >
                            查看订单
                          </Button>
                        ) : null}
                        <Button
                          size="s"
                          variant="outlined"
                          data-testid="trade-notice-dismiss"
                          onClick={() => dismissNotice(notice.id)}
                        >
                          知道了
                        </Button>
                      </span>
                    </div>
                  ))}
                </div>
              ) : null}

              {lastError ? (
                <div className={styles.errorBox} role="alert">
                  <p className={styles.error}>{lastError}</p>
                  <Button size="s" variant="outlined" onClick={() => void refreshTrade()}>
                    重试
                  </Button>
                </div>
              ) : null}
            </div>

            <div className={styles.roleRow}>
              <div className={styles.tabs} role="tablist" aria-label="积分与交易标签页">
                {tabs.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    role="tab"
                    id={`trade-tab-${item.key}`}
                    aria-selected={tab === item.key}
                    aria-controls={`trade-tabpanel-${item.key}`}
                    className={`${styles.tab}${tab === item.key ? ` ${styles.tabActive}` : ''}`}
                    data-testid={`trade-tab-${item.key}`}
                    onClick={() => setTradeTab(item.key)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              {role === 'buyer' ? (
                <Button
                  size="s"
                  variant="outlined"
                  className={styles.roleEntry}
                  data-testid="trade-seller-entry"
                  onClick={() => setTradeRole('seller')}
                >
                  卖家中心
                </Button>
              ) : (
                <Button
                  size="s"
                  variant="outlined"
                  className={styles.roleEntry}
                  data-testid="trade-buyer-entry"
                  onClick={() => setTradeRole('buyer')}
                >
                  返回买家
                </Button>
              )}
            </div>

            <div className={styles.tabBody}>
              <div className={styles.tabInner}>
                <div
                  className={styles.tabContent}
                  role="tabpanel"
                  id={`trade-tabpanel-${tab}`}
                  aria-labelledby={`trade-tab-${tab}`}
                  data-testid="trade-tab-body"
                >
                  {role === 'buyer' ? (
                    <>
                      {tab === 'products' ? <ProductsTab role="buyer" /> : null}
                      {tab === 'orders' ? <OrdersTab role="buyer" /> : null}
                      {tab === 'intents' ? <IntentsTab /> : null}
                      {tab === 'ledger' ? <LedgerTab mode="buyer" /> : null}
                      {tab === 'transfer' ? <TransferTab /> : null}
                    </>
                  ) : (
                    <>
                      {tab === 'products' ? <ProductsTab role="seller" /> : null}
                      {tab === 'orders' ? <OrdersTab role="seller" /> : null}
                      {tab === 'ledger' ? <LedgerTab mode="seller" /> : null}
                      {tab === 'subscriptions' ? <SubscriptionsTab /> : null}
                    </>
                  )}
                </div>
              </div>
            </div>
          </>
        )}
      </div>
  )

  return createPortal(panel, document.body)
}
