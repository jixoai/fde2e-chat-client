import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useHiveSession, HIVE_ENABLED } from '../../services/hive.js'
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
import { IconCloseOutline16, IconLoadingOutline16, IconRefreshOutline16 } from '../base/icons.js'
import { openHiveLogin } from '../auth/hiveAuthState.js'
import { closeTradePanel, setTradeTab, useTradeUiState, type TradeTab } from './tradeUiState.js'
import { TransferTab } from './TransferTab.js'
import { IntentsTab } from './IntentsTab.js'
import { LedgerTab } from './LedgerTab.js'
import { ProductsTab } from './ProductsTab.js'
import { OrdersTab } from './OrdersTab.js'
import { SubscriptionsTab } from './SubscriptionsTab.js'
import styles from './Trade.module.css'

const TABS: { key: TradeTab; label: string }[] = [
  { key: 'transfer', label: '转账' },
  { key: 'intents', label: '交易记录' },
  { key: 'ledger', label: '积分流水' },
  { key: 'products', label: '商品' },
  { key: 'orders', label: '订单' },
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
            本地交易密码已设置
          </span>
          <div className={styles.summaryActions}>
            {unlocked ? (
              <>
                <span className={styles.badge} data-testid="trade-key-status">
                  已解锁
                </span>
                <Button
                  size="s"
                  variant="outlined"
                  data-testid="trade-lock-password"
                  onClick={() => lockTrade()}
                >
                  锁定
                </Button>
              </>
            ) : (
              <>
                <span className={styles.badge} data-testid="trade-key-status">
                  未解锁
                </span>
                <Button
                  size="s"
                  data-testid="trade-unlock-password"
                  onClick={() => openUnlock({ reason: '输入交易密码解锁后即可确认交易、解密与发货' })}
                >
                  解锁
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
  const panelOpen = useTradeUiState((state) => state.panelOpen)
  const tab = useTradeUiState((state) => state.tab)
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

  if (!panelOpen) {
    return null
  }

  const loggedIn = Boolean(token && hiveAccount)
  const accountName = account ? account.displayName || account.username : ''
  const groupText = points
    ? `${points.groupName || points.groupKey || '—'} · 并发 ${points.concurrency}`
    : '—'

  const noPermission = !HIVE_ENABLED || !loggedIn
  const initialLoading = !account && !lastError && (loading || loggedIn)
  const initialError = !account && Boolean(lastError)

  return createPortal(
    <div
      className={styles.overlay}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          closeTradePanel()
        }
      }}
    >
      <div
        className={styles.panel}
        role="dialog"
        aria-modal="true"
        aria-label="积分与交易"
        data-testid="trade-panel"
      >
        <div className={styles.panelHeader}>
          <h2 className={styles.panelTitle}>积分与交易</h2>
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
          <div className={styles.tabBody}>
            <div className={styles.state} data-testid="trade-no-permission">
              <div className={styles.stateTitle}>需要登录 FDE2E 账号</div>
              <p className={styles.stateText}>
                {HIVE_ENABLED
                  ? '积分与交易使用 FDE2E 账号与积分，请先登录 FDE2E 账号后使用。'
                  : '当前站点未配置 FDE2E 登录，无法使用积分与交易。'}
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
          <div className={styles.tabBody}>
            <div className={styles.state} role="status" data-testid="trade-loading">
              <div className={styles.stateTitle}>正在加载交易信息…</div>
              <p className={styles.stateText}>正在读取账号、积分、交易密码与商品订单数据。</p>
            </div>
          </div>
        ) : initialError ? (
          <div className={styles.tabBody}>
            <div className={styles.state} role="alert" data-testid="trade-error">
              <div className={styles.stateTitle}>交易信息加载失败</div>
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
                <span className={styles.summaryLabel}>积分</span>
                <span className={styles.summaryPoints} data-testid="trade-points">
                  {points ? points.balanceCents : '—'}
                  {points ? <span className={styles.itemMeta}> 积分</span> : null}
                </span>
                <span className={styles.itemMeta}>积分可用于转账与购买商品</span>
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
              <div className={styles.tabBodyCompact} role="alert">
                <div className={styles.errorBox}>
                  <p className={styles.error}>{lastError}</p>
                  <Button size="s" variant="outlined" onClick={() => void refreshTrade()}>
                    重试
                  </Button>
                </div>
              </div>
            ) : null}

            <div className={styles.tabs} role="tablist" aria-label="积分与交易标签页">
              {TABS.map((item) => (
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

            <div
              className={styles.tabBody}
              role="tabpanel"
              id={`trade-tabpanel-${tab}`}
              aria-labelledby={`trade-tab-${tab}`}
              data-testid="trade-tab-body"
            >
              {tab === 'transfer' ? <TransferTab /> : null}
              {tab === 'intents' ? <IntentsTab /> : null}
              {tab === 'ledger' ? <LedgerTab /> : null}
              {tab === 'products' ? <ProductsTab /> : null}
              {tab === 'orders' ? <OrdersTab /> : null}
              {tab === 'subscriptions' ? <SubscriptionsTab /> : null}
            </div>
          </>
        )}
      </div>
    </div>,
    document.body
  )
}
