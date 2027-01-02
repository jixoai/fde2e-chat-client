import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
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
import { Popover } from '../base/Popover.js'
import {
  IconAccountOutline16,
  IconChevronDownOutline14,
  IconCloseOutline16,
  IconLoadingOutline16,
  IconLockOutline16,
  IconPanelLeftOutline16,
  IconRefreshOutline16,
  IconStoreOutline16,
  IconUnlockOutline16,
  IconWarningOutline16,
} from '../base/icons.js'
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

/** 状态条 · 账号 chip：弹层展示账号、分组与并发 */
const AccountChip = ({
  accountName,
  username,
  groupName,
  concurrency,
}: {
  accountName: string
  username: string | null
  groupName: string
  concurrency: string
}) => {
  const [open, setOpen] = useState(false)
  const anchorRef = useRef<HTMLButtonElement>(null)
  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={styles.chip}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid="trade-account-chip"
        onClick={() => setOpen((value) => !value)}
      >
        <IconAccountOutline16 />
        <span className={styles.chipLabel} data-testid="trade-account">
          {accountName}
          {username ? <span className={styles.chipHandle}>（@{username}）</span> : null}
        </span>
        <span className={styles.chevron} aria-hidden="true">
          <IconChevronDownOutline14 />
        </span>
      </button>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={anchorRef}
        testId="trade-account-popover"
        label="当前账号"
      >
        <div className={styles.popoverTitle}>当前账号</div>
        <dl className={styles.popoverList}>
          <div className={styles.popoverRow}>
            <dt>账号</dt>
            <dd>{accountName || '—'}</dd>
          </div>
          <div className={styles.popoverRow}>
            <dt>用户名</dt>
            <dd>{username ? `@${username}` : '—'}</dd>
          </div>
          <div className={styles.popoverRow}>
            <dt>分组</dt>
            <dd>{groupName}</dd>
          </div>
          <div className={styles.popoverRow}>
            <dt>并发</dt>
            <dd>{concurrency}</dd>
          </div>
        </dl>
      </Popover>
    </>
  )
}

/** 状态条 · 交易密码 chip：弹层承载验证/修改/设置/退出验证 */
const KeyChip = () => {
  const trade = useTradeStore((state) => state.trade)
  const unlocked = useTradeStore((state) => state.unlocked)
  const registered = trade?.keyRegistered === true
  const [open, setOpen] = useState(false)
  const anchorRef = useRef<HTMLButtonElement>(null)
  const close = () => setOpen(false)

  const statusText = registered ? (unlocked ? '已验证 · 本次使用有效' : '未验证') : '未设置'
  const stateClass = registered ? (unlocked ? styles.keyOk : styles.keyPending) : styles.keyIdle
  const LockIcon = registered && unlocked ? IconUnlockOutline16 : IconLockOutline16

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={styles.chip}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid="trade-key-chip"
        onClick={() => setOpen((value) => !value)}
      >
        <LockIcon />
        <span className={styles.chipLabel} data-testid="trade-key-fingerprint">
          交易密码
        </span>
        <span className={clsx(styles.keyDot, stateClass)} aria-hidden="true" />
        <span className={clsx(styles.keyState, stateClass)} data-testid="trade-key-status">
          {statusText}
        </span>
        <span className={styles.chevron} aria-hidden="true">
          <IconChevronDownOutline14 />
        </span>
      </button>
      <Popover
        open={open}
        onClose={close}
        anchorRef={anchorRef}
        align="end"
        testId="trade-key-popover"
        label="交易密码"
      >
        <div className={styles.popoverTitle}>交易密码</div>
        <div className={styles.popoverStatus}>
          <span className={clsx(styles.keyDot, stateClass)} aria-hidden="true" />
          <span className={clsx(styles.keyState, stateClass)}>
            {registered ? statusText : '未设置交易密码'}
          </span>
        </div>
        <div className={styles.popoverActions}>
          {!registered ? (
            <Button
              size="l"
              block
              className={styles.popoverAction}
              data-testid="trade-set-password"
              onClick={() => {
                close()
                openSetPassword()
              }}
            >
              设置交易密码
            </Button>
          ) : unlocked ? (
            <>
              <Button
                size="l"
                variant="outlined"
                block
                className={styles.popoverAction}
                data-testid="trade-lock-password"
                onClick={() => {
                  close()
                  lockTrade()
                }}
              >
                退出验证
              </Button>
              <Button
                size="l"
                variant="outlined"
                block
                className={styles.popoverAction}
                data-testid="trade-rotate-password"
                onClick={() => {
                  close()
                  openRotatePassword()
                }}
              >
                修改交易密码
              </Button>
            </>
          ) : (
            <>
              <Button
                size="l"
                block
                className={styles.popoverAction}
                data-testid="trade-unlock-password"
                onClick={() => {
                  close()
                  openUnlock({ reason: '确认交易、查看内容和发货前需要验证交易密码' })
                }}
              >
                验证交易密码
              </Button>
              <Button
                size="l"
                variant="outlined"
                block
                className={styles.popoverAction}
                data-testid="trade-rotate-password"
                onClick={() => {
                  close()
                  openRotatePassword()
                }}
              >
                修改交易密码
              </Button>
            </>
          )}
        </div>
      </Popover>
    </>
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

  // Esc 关闭面板（确认图层/密码对话框打开时由 TradeDialogs 接管；状态条弹层自行消费 Esc）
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
  const username = account ? account.username : null
  const groupName = points ? points.groupName || points.groupKey || '—' : '—'
  const concurrency = points ? String(points.concurrency) : '—'
  const balancePoints = points ? availablePoints(points) : null

  const noPermission = !HIVE_ENABLED || !loggedIn
  const initialLoading = !account && !lastError && (loading || loggedIn)
  const initialError = !account && Boolean(lastError)
  const ready = !noPermission && !initialLoading && !initialError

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
        <div className={styles.shell} data-testid="trade-shell">
          <div className={styles.shellTop}>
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
            {ready ? (
              <div className={styles.statusBar} data-testid="trade-status-bar">
                <AccountChip
                  accountName={accountName}
                  username={username}
                  groupName={groupName}
                  concurrency={concurrency}
                />
                <div className={styles.stat}>
                  <span className={styles.statLabel}>积分余额</span>
                  <span className={styles.statValue} data-testid="trade-points">
                    {balancePoints ?? '—'}
                    {balancePoints !== null ? <span className={styles.statUnit}> 积分</span> : null}
                  </span>
                </div>
                <KeyChip />
              </div>
            ) : null}
            {ready ? (
              <div className={styles.roleToggle} role="group" aria-label="交易角色">
                <button
                  type="button"
                  aria-pressed={role === 'buyer'}
                  className={clsx(styles.roleOption, role === 'buyer' && styles.roleOptionActive)}
                  data-testid="trade-buyer-entry"
                  onClick={() => setTradeRole('buyer')}
                >
                  <IconAccountOutline16 />
                  <span>买家</span>
                </button>
                <button
                  type="button"
                  aria-pressed={role === 'seller'}
                  className={clsx(styles.roleOption, role === 'seller' && styles.roleOptionActive)}
                  data-testid="trade-seller-entry"
                  onClick={() => setTradeRole('seller')}
                >
                  <IconStoreOutline16 />
                  <span>卖家</span>
                </button>
              </div>
            ) : null}
            <div className={styles.panelHeaderActions}>
              {loggedIn ? (
                <IconButton
                  icon={
                    loading ? (
                      <span className={styles.spin}>
                        <IconLoadingOutline16 />
                      </span>
                    ) : (
                      <IconRefreshOutline16 />
                    )
                  }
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

          {ready ? (
            <div className={styles.tabRow}>
              <div className={styles.tabs} role="tablist" aria-label="积分与交易标签页">
                {tabs.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    role="tab"
                    id={`trade-tab-${item.key}`}
                    aria-selected={tab === item.key}
                    aria-controls={`trade-tabpanel-${item.key}`}
                    className={clsx(styles.tab, tab === item.key && styles.tabActive)}
                    data-testid={`trade-tab-${item.key}`}
                    onClick={() => setTradeTab(item.key)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>

        {noPermission ? (
          <div className={styles.stateBody}>
            <div className={styles.stateCard} data-testid="trade-no-permission">
              <span className={styles.stateIcon} aria-hidden="true">
                <IconAccountOutline16 />
              </span>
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
          <div className={styles.stateBody}>
            <div className={styles.stateCard} role="status" data-testid="trade-loading">
              <span className={clsx(styles.stateIcon, styles.spin)} aria-hidden="true">
                <IconLoadingOutline16 />
              </span>
              <div className={styles.stateTitle}>正在加载…</div>
            </div>
          </div>
        ) : initialError ? (
          <div className={styles.stateBody}>
            <div className={styles.stateCard} role="alert" data-testid="trade-error">
              <span className={styles.stateIcon} aria-hidden="true">
                <IconWarningOutline16 />
              </span>
              <div className={styles.stateTitle}>加载失败</div>
              <p className={styles.stateText}>{lastError}</p>
              <div className={styles.stateActions}>
                <Button size="m" onClick={() => void refreshTrade()}>
                  重试
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <div className={styles.tabBody}>
            <div className={styles.tabInner}>
              {notices.length > 0 ? (
                <div className={styles.notices} role="status" data-testid="trade-notices">
                  {notices.slice(0, 3).map((notice) => (
                    <div
                      key={notice.id}
                      className={styles.noticeRow}
                      data-testid="trade-notice-item"
                      data-order-id={notice.orderId ?? ''}
                    >
                      <span className={styles.noticeText}>{notice.text}</span>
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
        )}
      </div>
  )

  return createPortal(panel, document.body)
}
