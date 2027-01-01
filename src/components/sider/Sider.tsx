import clsx from 'clsx'
import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslate } from '../../i18n/index.js'
import { IconAccountOutline16, IconMessageOutline16, IconPanelLeftOutline16, IconSettingsOutline16, IconStoreOutline16, IconTradeOutline16, NewChatIcon } from '../base/icons.js'
import { setSiderCollapsed } from '../../services/settings.js'
import { groupSessions } from '../../services/chat/sessionGroups.js'
import { newChat, removeSession, useChatStore } from '../../services/chat/store.js'
import { useBackgroundSessions } from '../../services/chat/backgroundSessions.js'
import { useMiniApp } from '../../services/miniapp/host.js'
import type { SessionSummary } from '../../services/chat/types.js'
import { Button } from '../base/Button.js'
import { IconButton } from '../base/IconButton.js'
import { Modal } from '../base/Modal.js'
import { showToast } from '../base/toastState.js'
import { openSettings } from '../settings/settingsDialogState.js'
import { HIVE_ENABLED, useRuntimeConfig } from '../../services/config.js'
import { availablePoints } from '../../services/hive.js'
import { openHiveAccount, openHiveLogin } from '../auth/hiveAuthState.js'
import { closeTradePanel, openTradePanel } from '../trade/tradeUiState.js'
import { withViewTransition } from '../../app/viewTransition.js'
import { isMerchant } from '../trade/merchant.js'
import { useTradeStore } from '../../services/trade/store.js'
import { closeMessagesPanel, openMessagesPanel } from '../dm/dmUiState.js'
import { BrandMark } from '../base/BrandMark.js'
import { closeMobileSider, useMobileSider } from './mobileSiderState.js'
import { SessionItem } from './SessionItem.js'
import styles from './Sider.module.css'

/** 展开的侧边栏：名称与收起按钮、开启新对话、按时间分组的会话列表、底部设置；移动端放在抽屉里，收起按钮关闭抽屉 */
export const Sider = ({ mobile = false }: { mobile?: boolean }) => {
  const t = useTranslate()
  const sessions = useChatStore((state) => state.sessions)
  const activeId = useChatStore((state) => state.activeId)
  const streamingMap = useChatStore((state) => state.streaming)
  const backgroundIds = useBackgroundSessions((state) => state.ids)
  const instancesBySession = useMiniApp((state) => state.instances)
  const tradeAccount = useTradeStore((state) => state.account)
  const tradeMyProducts = useTradeStore((state) => state.myProducts)
  const tradeOrders = useTradeStore((state) => state.orders)
  const tradeLedger = useTradeStore((state) => state.ledger)
  const merchant = isMerchant({
    myProducts: tradeMyProducts,
    orders: tradeOrders,
    ledger: tradeLedger,
    accountId: tradeAccount?.id ?? null,
  })
  const [now, setNow] = useState(Date.now)
  const backgroundSet = useMemo(() => new Set(backgroundIds), [backgroundIds])
  const normalSessions = useMemo(
    () => sessions.filter((session) => !backgroundSet.has(session.id)),
    [sessions, backgroundSet]
  )
  const backgroundSessions = useMemo(() => {
    const byId = new Map(sessions.map((session) => [session.id, session]))
    const list: SessionSummary[] = []
    // 最新加入运行中分区的会话排在最上面
    for (let i = backgroundIds.length - 1; i >= 0; i -= 1) {
      const found = byId.get(backgroundIds[i] ?? '')
      if (found) {
        list.push(found)
      }
    }
    return list
  }, [sessions, backgroundIds])
  const groups = useMemo(() => groupSessions(normalSessions, now, t), [normalSessions, now, t])
  const [deleting, setDeleting] = useState<SessionSummary | null>(null)
  const [deletePending, setDeletePending] = useState(false)

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const refresh = () => {
      clearTimeout(timer)
      const time = Date.now()
      setNow(time)
      const midnight = new Date(time).setHours(24, 0, 0, 0)
      timer = setTimeout(refresh, midnight - time)
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        refresh()
      }
    }
    refresh()
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('focus', refresh)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('focus', refresh)
    }
  }, [])

  return (
    <div className={clsx(styles.sider, mobile && styles.mobile)}>
      <div className={styles.top}>
        <div className={styles.brand}>
          <BrandMark className={styles.brandMark} />
          <span className={styles.appName}>{t('appName')}</span>
        </div>
        <IconButton
          size="m"
          icon={<IconPanelLeftOutline16 />}
          tooltip={t('collapseSiderbarButton')}
          tooltipPlacement="bottom"
          onClick={() => (mobile ? closeMobileSider() : setSiderCollapsed(true))}
        />
      </div>
      <button
        type="button"
        className={styles.newChat}
        onClick={() => {
          // 合并为一次视图过渡：关交易面板 + 新对话 + 收抽屉
          withViewTransition(() => {
            closeTradePanel()
            newChat()
            closeMobileSider()
          })
        }}
      >
        <span className={styles.newChatIcon}>
          <NewChatIcon />
        </span>
        {t('newChat')}
      </button>
      <div className={styles.listWrap}>
        <div className={styles.list}>
          {backgroundSessions.length > 0 ? (
            <div
              className={clsx(styles.section, styles.backgroundSection)}
              data-testid="session-bg-section"
            >
              <div className={styles.sectionHeader}>{t('backgroundSectionTitle')}</div>
              {backgroundSessions.map((session) => (
                <SessionItem
                  key={session.id}
                  session={session}
                  active={session.id === activeId}
                  background
                  streaming={Object.hasOwn(streamingMap, session.id)}
                  runningApps={instancesBySession[session.id]?.length ?? 0}
                  onDelete={() => setDeleting(session)}
                />
              ))}
            </div>
          ) : null}
          {groups.map((group) => (
            <div key={group.key} className={styles.section}>
              <div className={styles.sectionHeader}>{group.label}</div>
              {group.sessions.map((session) => (
                <SessionItem
                  key={session.id}
                  session={session}
                  active={session.id === activeId}
                  streaming={Object.hasOwn(streamingMap, session.id)}
                  runningApps={instancesBySession[session.id]?.length ?? 0}
                  onDelete={() => setDeleting(session)}
                />
              ))}
            </div>
          ))}
        </div>
      </div>
      <div className={styles.bottom}>
        {HIVE_ENABLED ? <HiveAccountButton /> : null}
        <button
          type="button"
          className={styles.settings}
          data-testid="open-messages-panel"
          onClick={() => {
            closeTradePanel()
            openMessagesPanel()
            if (mobile) {
              closeMobileSider()
            }
          }}
        >
          <span className={styles.settingsIcon}>
            <IconMessageOutline16 />
          </span>
          <span className={styles.settingsLabel}>{t('dmEntry')}</span>
        </button>
        <button
          type="button"
          className={styles.settings}
          data-testid="open-trade-panel"
          onClick={() => {
            closeMessagesPanel()
            withViewTransition(() => {
              openTradePanel({ role: 'buyer' })
              if (mobile) {
                closeMobileSider()
              }
            })
          }}
        >
          <span className={styles.settingsIcon}>
            <IconTradeOutline16 />
          </span>
          <span className={styles.settingsLabel}>{t('tradePanelEntry')}</span>
        </button>
        {merchant ? (
          <button
            type="button"
            className={styles.settings}
            data-testid="open-seller-panel"
            onClick={() => {
              closeMessagesPanel()
              withViewTransition(() => {
                openTradePanel({ role: 'seller' })
                if (mobile) {
                  closeMobileSider()
                }
              })
            }}
          >
            <span className={styles.settingsIcon}>
              <IconStoreOutline16 />
            </span>
            <span className={styles.settingsLabel}>{t('tradeSellerPanelEntry')}</span>
          </button>
        ) : null}
        <button type="button" className={styles.settings} onClick={() => openSettings('general')}>
          <span className={styles.settingsIcon}>
            <IconSettingsOutline16 />
          </span>
          <span className={styles.settingsLabel}>{t('settings')}</span>
        </button>
      </div>
      {deleting ? (
        <Modal
          title={t('deleteSessionModalContentTitle')}
          onClose={() => {
            if (!deletePending) {
              setDeleting(null)
            }
          }}
          footer={
            <>
              <Button variant="outlined" disabled={deletePending} onClick={() => setDeleting(null)}>
                {t('cancel')}
              </Button>
              <Button
                variant="danger"
                disabled={deletePending}
                onClick={async () => {
                  setDeletePending(true)
                  try {
                    if (await removeSession(deleting.id)) {
                      setDeleting(null)
                    } else {
                      showToast({ key: 'sessionDeleteFailed', type: 'error' })
                    }
                  } finally {
                    setDeletePending(false)
                  }
                }}
              >
                {t('delete')}
              </Button>
            </>
          }
        >
          {t('deleteSessionWithFilesDescription')}
        </Modal>
      ) : null}
    </div>
  )
}

/** 移动端抽屉：浮在页面上方，点空白区域关闭。 */
export const MobileSider = () => {
  const open = useMobileSider((state) => state.open)
  if (!open || typeof document === 'undefined') {
    return null
  }
  // 挂到 body 顶层：<768px 时 .frame 为 position:fixed 形成 stacking context，留在 .frame 内的 z800
  // 会被 body 层的交易面板 portal（z70）压住；挂 body 后抽屉参与根层叠，高于交易面板（覆盖修复）。
  return createPortal(
    <>
      <div
        className={styles.drawerMask}
        data-testid="mobile-sider-mask"
        onClick={closeMobileSider}
      />
      <div className={styles.drawer} data-testid="mobile-sider">
        <Sider mobile />
      </div>
    </>,
    document.body
  )
}

/**
 * 中屏（竖屏 pad）抽屉：复用 mobileSider 开合状态，默认收起；浮在内容之上不占布局流，
 * 菜单按钮打开、点遮罩/切换会话/新对话收起。
 */
export const TabletSider = () => {
  const open = useMobileSider((state) => state.open)
  if (!open || typeof document === 'undefined') {
    return null
  }
  return createPortal(
    <>
      <div
        className={styles.drawerMask}
        data-testid="tablet-sider-mask"
        onClick={closeMobileSider}
      />
      <div className={clsx(styles.drawer, styles.tabletDrawer)} data-testid="tablet-sider">
        <Sider mobile />
      </div>
    </>,
    document.body
  )
}


/** Hive account entry at the bottom of the sider: sign in or view own balance/key. */
const HiveAccountButton = () => {
  const t = useTranslate()
  const account = useRuntimeConfig((state) => state.hiveAccount)
  const key = useRuntimeConfig((state) => state.hiveKey)
  const points = key?.bound ? availablePoints(key) : null
  return (
    <button
      type="button"
      className={styles.settings}
      onClick={() => (account ? openHiveAccount() : openHiveLogin())}
    >
      <span className={styles.settingsIcon}>
        <IconAccountOutline16 />
      </span>
      <span className={styles.settingsLabel}>
        {account
          ? `${account.displayName || account.username}${typeof points === 'number' ? ` · ${points} 积分` : ''}`
          : t('hiveAccountButton')}
      </span>
    </button>
  )
}
