import clsx from 'clsx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslate } from '../../i18n/index.js'
import { HIVE_ENABLED, useHiveSession } from '../../services/hive.js'
import {
  acceptHandshake,
  deleteMessage,
  dmErrorMessage,
  editMessage,
  isContactOnline,
  isFailedAckConfirmedUndelivered,
  listPendingHandshakes,
  markThreadRead,
  recallMessage,
  refreshDmStore,
  refreshThreadMessages,
  rejectHandshake,
  removeContact,
  retryMessage,
  sendMiniAppMessage,
  sendTextMessage,
  setActiveContact,
  useDmStore,
  type DmContact,
  type DmHandshakeRecord,
  type DmMessage,
  type DmThread,
} from '../../services/dm/index.js'
import { openUnlock, useTradeStore } from '../../services/trade/store.js'
import { ensureActiveSession } from '../../services/chat/store.js'
import { getActiveMiniAppSessionId, runMiniAppInSession } from '../../services/miniapp/host.js'
import { Button } from '../base/Button.js'
import { IconButton } from '../base/IconButton.js'
import { showToast } from '../base/toastState.js'
import {
  IconArrowLeftOutline16,
  IconCheckDoubleOutline16,
  IconCheckOutline16,
  IconCloseOutline16,
  IconEditOutline16,
  IconLoadingOutline16,
  IconMessageOutline16,
  IconPlusOutline16,
  IconRecallOutline16,
  IconRefreshOutline16,
  IconSendOutline16,
  IconTrashOutline16,
  IconWarningOutline16,
} from '../base/icons.js'
import { openHiveLogin } from '../auth/hiveAuthState.js'
import {
  contactDisplayName,
  contactInitial,
  dmErrorCode,
  dmFailedReasonText,
  formatMessageTime,
  formatThreadTime,
} from './dmFormat.js'
import { closeMessagesPanel, useDmUiState } from './dmUiState.js'
import { AddContactDialog } from './AddContactDialog.js'
import { MiniAppPickerDialog } from './MiniAppPickerDialog.js'
import styles from './Messages.module.css'

const useIsMobilePanel = () => {
  const [mobile, setMobile] = useState(() =>
    typeof window === 'undefined' ? false : !window.matchMedia('(min-width: 768px)').matches
  )
  useEffect(() => {
    const query = window.matchMedia('(min-width: 768px)')
    const onChange = () => setMobile(!query.matches)
    onChange()
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  return mobile
}

/** 消息面板：联系人/线程列表 + 消息窗口 + 添加联系人/小程序选择器 */
export const MessagesPanel = () => {
  const t = useTranslate()
  const panelOpen = useDmUiState((state) => state.panelOpen)
  const mobile = useIsMobilePanel()

  useEffect(() => {
    if (!panelOpen) {
      return
    }
    void import('../../services/dm/service.js')
      .then((dm) => dm.initDmService())
      .catch(() => {})
    void refreshDmStore().catch(() => {})
  }, [panelOpen])

  useEffect(() => {
    if (!panelOpen) {
      return
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return
      }
      const ui = useDmUiState.getState()
      if (ui.addContactOpen || ui.miniappPickerOpen) {
        return
      }
      if (useTradeStore.getState().passwordDialog) {
        // 密码对话框在最上层，由 TradeDialogs 自己的 Esc 处理
        return
      }
      closeMessagesPanel()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [panelOpen])

  if (!panelOpen) {
    return null
  }

  return createPortal(
    <div
      className={clsx(styles.overlay, mobile && styles.overlayMobile)}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          closeMessagesPanel()
        }
      }}
    >
      <div
        className={clsx(styles.panel, mobile && styles.panelMobile)}
        role="dialog"
        aria-modal="true"
        aria-label={t('dmPanelTitle')}
        data-testid="dm-panel"
      >
        <MessagesPanelBody mobile={mobile} />
      </div>
    </div>,
    document.body
  )
}

const MessagesPanelBody = ({ mobile }: { mobile: boolean }) => {
  const t = useTranslate()
  const token = useHiveSession((state) => state.token)
  const hiveAccount = useHiveSession((state) => state.account)
  const loggedIn = Boolean(token && hiveAccount)
  const loading = useDmStore((state) => state.loading)
  const lastError = useDmStore((state) => state.lastError)
  const inboxCount = useDmStore((state) => state.inboxCount)
  const unlocked = useTradeStore((state) => state.unlocked)
  const contacts = useDmStore((state) => state.contacts)
  const threads = useDmStore((state) => state.threads)
  const activeContactId = useDmStore((state) => state.activeContactId)
  const version = useDmStore((state) => state.version)

  const unreadTotal = useMemo(
    () => threads.reduce((sum, thread) => sum + Math.max(0, thread.unread), 0),
    [threads]
  )

  const [refreshing, setRefreshing] = useState(false)
  const [initialized, setInitialized] = useState(false)
  const [pendingHandshakes, setPendingHandshakes] = useState<DmHandshakeRecord[]>([])
  const [handshakeBusy, setHandshakeBusy] = useState<string | null>(null)
  const [handshakeError, setHandshakeError] = useState<string | null>(null)

  const reloadPendingHandshakes = useCallback(async () => {
    try {
      setPendingHandshakes(await listPendingHandshakes())
    } catch {
      // 未初始化/无 DB：忽略
    }
  }, [])

  useEffect(() => {
    if (!loggedIn) {
      setPendingHandshakes([])
      return
    }
    void reloadPendingHandshakes()
    const timer = window.setInterval(() => void reloadPendingHandshakes(), 3000)
    return () => window.clearInterval(timer)
  }, [loggedIn, reloadPendingHandshakes, version])

  const respondHandshake = async (accountId: string, accept: boolean) => {
    if (handshakeBusy) {
      return
    }
    setHandshakeBusy(accountId)
    setHandshakeError(null)
    const target = pendingHandshakes.find((item) => item.accountId === accountId)
    const targetName = target?.displayName || target?.username || accountId
    try {
      if (accept) {
        await acceptHandshake(accountId)
        showToast(t('dmAddSuccess', { name: targetName }))
      } else {
        await rejectHandshake(accountId)
      }
      await reloadPendingHandshakes()
      await refreshDmStore()
    } catch (err) {
      setHandshakeError(dmErrorMessage(err, t('dmAddErrorOffline')))
    } finally {
      setHandshakeBusy(null)
    }
  }
  const onRefresh = useCallback(async () => {
    if (refreshing) {
      return
    }
    setRefreshing(true)
    try {
      await refreshDmStore()
      if (activeContactId) {
        await refreshThreadMessages(activeContactId)
      }
    } finally {
      setRefreshing(false)
      setInitialized(true)
    }
  }, [refreshing, activeContactId])
  useEffect(() => {
    if (loggedIn && !initialized) {
      void onRefresh()
    }
    // 首次打开：等待本地 IndexedDB 载入完成后再判定空/错误态
  }, [loggedIn, initialized, onRefresh])

  const threadMap = useMemo(
    () => new Map(threads.map((thread) => [thread.accountId, thread])),
    [threads]
  )
  const contactMap = useMemo(
    () => new Map(contacts.map((contact) => [contact.accountId, contact])),
    [contacts]
  )
  const listItems = useMemo(() => {
    const seen = new Set<string>()
    const rows: Array<{ accountId: string; contact: DmContact | undefined; thread?: DmThread }> = []
    for (const thread of threads) {
      seen.add(thread.accountId)
      rows.push({ accountId: thread.accountId, contact: contactMap.get(thread.accountId), thread })
    }
    for (const contact of contacts) {
      if (!seen.has(contact.accountId)) {
        rows.push({ accountId: contact.accountId, contact })
      }
    }
    return rows
  }, [threads, contacts, contactMap])

  const activeContact = activeContactId ? contactMap.get(activeContactId) : undefined
  const activeThread = activeContactId ? threadMap.get(activeContactId) : undefined

  const noPermission = !HIVE_ENABLED || !loggedIn
  const initialLoading =
    loggedIn && !initialized && (loading || (contacts.length === 0 && threads.length === 0 && !lastError))
  const initialError =
    loggedIn && initialized && Boolean(lastError) && contacts.length === 0 && threads.length === 0

  return (
    <>
      <div className={styles.panelHeader}>
        <div className={styles.panelTitleRow}>
          {mobile && activeContactId ? (
            <IconButton
              size="m"
              tone="primary"
              icon={<IconArrowLeftOutline16 />}
              tooltip={t('dmThreadBack')}
              data-testid="dm-thread-back"
              onClick={() => void setActiveContact(null)}
            />
          ) : (
            <span className={styles.panelTitleIcon} aria-hidden="true">
              <IconMessageOutline16 />
            </span>
          )}
          <h2 className={styles.panelTitle}>
            {mobile && activeContactId
              ? contactDisplayName(
                  activeContact ?? {
                    accountId: activeContactId,
                    username: activeContactId,
                    displayName: activeContactId,
                  }
                )
              : t('dmPanelTitle')}
          </h2>
          {!activeContactId && unreadTotal > 0 ? (
            <span className={styles.unreadTotal} data-testid="dm-unread-total">
              {t('dmUnreadTotal', { count: unreadTotal })}
            </span>
          ) : null}
        </div>
        <div className={styles.panelHeaderActions}>
          {loggedIn ? (
            <IconButton
              icon={refreshing ? <IconLoadingOutline16 /> : <IconRefreshOutline16 />}
              tooltip={t('dmRefresh')}
              disabled={refreshing}
              data-testid="dm-refresh"
              onClick={() => void onRefresh()}
            />
          ) : null}
          <IconButton
            icon={<IconCloseOutline16 />}
            tooltip={t('close')}
            aria-label={t('close')}
            data-testid="dm-panel-close"
            onClick={() => closeMessagesPanel()}
          />
        </div>
      </div>

      {noPermission ? (
        <div className={styles.panelState} data-testid="dm-no-permission">
          <div className={styles.stateTitle}>{t('dmNoPermissionTitle')}</div>
          {HIVE_ENABLED ? (
            <Button
              size="m"
              data-testid="dm-login"
              onClick={() => {
                closeMessagesPanel()
                openHiveLogin()
              }}
            >
              {t('dmLoginAction')}
            </Button>
          ) : null}
        </div>
      ) : initialLoading ? (
        <div className={styles.panelState} role="status" data-testid="dm-loading">
          <IconLoadingOutline16 />
          <span>{t('dmLoading')}</span>
        </div>
      ) : initialError ? (
        <div className={styles.panelState} role="alert" data-testid="dm-error">
          <div className={styles.stateTitle}>{t('dmLoadErrorTitle')}</div>
          <p className={styles.error}>{lastError}</p>
          <Button size="m" variant="outlined" onClick={() => void onRefresh()}>
            {t('dmRetry')}
          </Button>
        </div>
      ) : (
        <div
          className={clsx(
            styles.columns,
            mobile && styles.columnsMobile,
            activeContactId && styles.hasActive
          )}
        >
          {(!mobile || !activeContactId) && (
            <aside className={styles.threadPane} aria-label={t('dmThreadListLabel')}>
              {!unlocked ? (
                <div className={styles.lockedBanner} data-testid="dm-locked">
                  <span className={styles.lockedText}>
                    {t('dmLockedNotice')}
                    {inboxCount > 0 ? ` · ${t('dmLockedInbox', { count: inboxCount })}` : ''}
                  </span>
                  <Button
                    size="s"
                    variant="outlined"
                    data-testid="dm-unlock"
                    onClick={() => openUnlock({ reason: '收发加密消息需要输入交易密码解锁' })}
                  >
                    {t('dmUnlockAction')}
                  </Button>
                </div>
              ) : null}

              {pendingHandshakes.length > 0 || handshakeError ? (
                <div className={styles.pendingHandshakes} data-testid="dm-pending-handshakes">
                  {pendingHandshakes.length > 0 ? (
                    <div className={styles.pendingTitle}>{t('dmPendingHandshakeTitle')}</div>
                  ) : null}
                  {pendingHandshakes.map((item) => (
                    <div
                      key={item.accountId}
                      className={styles.pendingItem}
                      data-testid="dm-pending-handshake-item"
                      data-account-id={item.accountId}
                    >
                      <span className={styles.pendingName}>
                        {item.displayName || item.username}（@{item.username}）
                      </span>
                      <div className={styles.pendingActions}>
                        <Button
                          size="s"
                          data-testid="dm-pending-accept"
                          disabled={handshakeBusy === item.accountId}
                          onClick={() => void respondHandshake(item.accountId, true)}
                        >
                          {t('dmPendingHandshakeAccept')}
                        </Button>
                        <Button
                          size="s"
                          variant="outlined"
                          data-testid="dm-pending-reject"
                          disabled={handshakeBusy === item.accountId}
                          onClick={() => void respondHandshake(item.accountId, false)}
                        >
                          {t('dmPendingHandshakeReject')}
                        </Button>
                      </div>
                    </div>
                  ))}
                  {handshakeError ? (
                    <p className={styles.error} role="alert" data-testid="dm-pending-error">
                      {handshakeError}
                    </p>
                  ) : null}
                </div>
              ) : null}

              <div className={styles.threadToolbar}>
                <Button
                  size="s"
                  variant="outlined"
                  data-testid="dm-add-contact"
                  onClick={() => useDmUiState.setState({ addContactOpen: true })}
                >
                  <span className={styles.buttonIcon}>
                    <IconPlusOutline16 />
                  </span>
                  {t('dmAddContact')}
                </Button>
              </div>

              {listItems.length === 0 ? (
                <div className={styles.emptyState} data-testid="dm-empty">
                  <div className={styles.emptyTitle}>{t('dmEmptyTitle')}</div>
                  <Button
                    size="m"
                    data-testid="dm-empty-add"
                    onClick={() => useDmUiState.setState({ addContactOpen: true })}
                  >
                    <span className={styles.buttonIcon}>
                      <IconPlusOutline16 />
                    </span>
                    {t('dmAddContact')}
                  </Button>
                </div>
              ) : (
                <div className={styles.threadList} data-testid="dm-thread-list" role="list">
                  {listItems.map(({ accountId, contact, thread }) => {
                    const name = contact ? contactDisplayName(contact) : accountId
                    const unread = thread?.unread ?? 0
                    const active = accountId === activeContactId
                    return (
                      <button
                        key={accountId}
                        type="button"
                        role="listitem"
                        className={clsx(styles.threadItem, active && styles.threadItemActive)}
                        data-testid="dm-thread-item"
                        data-contact-id={accountId}
                        onClick={() => {
                          void setActiveContact(accountId)
                        }}
                      >
                        <span className={styles.avatar} aria-hidden="true">
                          {contactInitial(name)}
                        </span>
                        <span className={styles.threadMain}>
                          <span className={styles.threadTop}>
                            <span className={styles.threadName}>{name}</span>
                            {thread?.lastMessageAt ? (
                              <span className={styles.threadTime}>
                                {formatThreadTime(thread.lastMessageAt)}
                              </span>
                            ) : null}
                          </span>
                          <span className={styles.threadBottom}>
                            <span className={styles.threadPreview}>
                              {unlocked
                                ? (thread?.lastPreview ?? contact?.username ?? '')
                                : contact?.username ?? t('dmLockedPreview')}
                            </span>
                            {unread > 0 ? (
                              <span className={styles.unreadBadge} data-testid="dm-thread-unread">
                                {unread > 99 ? '99+' : unread}
                              </span>
                            ) : null}
                          </span>
                        </span>
                      </button>
                    )
                  })}
                </div>
              )}
              <div className={styles.versionFooter} data-version={version} hidden />
            </aside>
          )}

          {(!mobile || activeContactId) && (
            <section className={styles.threadPaneRight}>
              {activeContactId ? (
                <ThreadView
                  key={activeContactId}
                  contactId={activeContactId}
                  contact={activeContact}
                  thread={activeThread}
                  mobile={mobile}
                />
              ) : (
                <div className={styles.threadPlaceholder} data-testid="dm-thread-placeholder">
                  <span className={styles.placeholderIcon} aria-hidden="true">
                    <IconMessageOutline16 />
                  </span>
                  <span>{t('dmThreadEmptyTitle')}</span>
                </div>
              )}
            </section>
          )}
        </div>
      )}

      <AddContactDialog />
    </>
  )
}

const useOnline = (contactId: string) => {
  const [online, setOnline] = useState<boolean | null>(null)
  useEffect(() => {
    let cancelled = false
    const check = () => {
      void isContactOnline(contactId).then((value) => {
        if (!cancelled) {
          setOnline(value)
        }
      })
    }
    check()
    const timer = window.setInterval(check, 30_000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [contactId])
  return online
}

const ThreadView = ({
  contactId,
  contact,
  thread,
  mobile,
}: {
  contactId: string
  contact: DmContact | undefined
  thread: DmThread | undefined
  mobile: boolean
}) => {
  const t = useTranslate()
  const messages = useDmStore((state) => state.messages[contactId]) ?? []
  const unlocked = useTradeStore((state) => state.unlocked)
  const online = useOnline(contactId)
  const listRef = useRef<HTMLDivElement>(null)
  const [composerError, setComposerError] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [editingBusy, setEditingBusy] = useState(false)

  const name = contact ? contactDisplayName(contact) : contactId

  // 有未读且已解锁时自动标记已读（追加 read 日志并回 dm.read）
  useEffect(() => {
    if (!unlocked) {
      return
    }
    if (!thread || thread.unread <= 0) {
      return
    }
    void markThreadRead(contactId).catch(() => {})
  }, [contactId, thread, unlocked])

  // 新消息到达时滚动到底部
  const lastMessageKey = messages.length > 0 ? messages[messages.length - 1]?.id : undefined
  useEffect(() => {
    const list = listRef.current
    if (!list) {
      return
    }
    list.scrollTop = list.scrollHeight
  }, [lastMessageKey, contactId])

  const handleSendError = (error: unknown, fallback: string) => {
    const code = dmErrorCode(error)
    if (code === 'E2EE_LOCKED') {
      setComposerError(t('dmComposerErrorLocked'))
      openUnlock({ reason: '发送加密消息需要先解锁交易密码' })
      return
    }
    setComposerError(dmErrorMessage(error, fallback))
  }

  const sendText = async (text: string) => {
    if (sending) {
      return
    }
    setSending(true)
    setComposerError(null)
    try {
      const result = await sendTextMessage(contactId, text)
      if (!result.ok && result.message.state === 'failed') {
        setComposerError(dmFailedReasonText(result.reason))
      }
    } catch (error) {
      handleSendError(error, t('dmComposerErrorFailed', { message: '' }))
    } finally {
      setSending(false)
    }
  }

  const sendMiniApp = async (appId: string) => {
    if (sending) {
      return
    }
    setSending(true)
    setComposerError(null)
    try {
      const result = await sendMiniAppMessage(contactId, appId)
      if (!result.ok && result.message.state === 'failed') {
        setComposerError(dmFailedReasonText(result.reason))
      }
    } catch (error) {
      handleSendError(error, t('dmComposerErrorFailed', { message: '' }))
    } finally {
      setSending(false)
    }
  }

  const runMiniApp = async (appId: string | undefined) => {
    if (!appId) {
      setComposerError(t('dmMiniAppMissing'))
      return
    }
    let sessionId = getActiveMiniAppSessionId()
    if (!sessionId) {
      const resolved = await ensureActiveSession()
      if (resolved) {
        sessionId = resolved
      }
    }
    const result = await runMiniAppInSession(appId, sessionId ?? undefined)
    if (!result.ok) {
      const message =
        result.code === 'MINIAPP_NOT_FOUND' ? t('dmMiniAppMissing') : result.message || result.code
      showToast(t('dmMiniAppRunFailed', { message }))
    }
  }

  const bubbleError = (error: unknown) => {
    const code = dmErrorCode(error)
    if (code === 'E2EE_LOCKED') {
      setComposerError(t('dmComposerErrorLocked'))
      openUnlock({ reason: '发送加密消息需要先解锁交易密码' })
      return
    }
    showToast(dmErrorMessage(error, t('dmComposerErrorFailed', { message: '' })))
  }

  return (
    <div className={styles.thread} data-testid="dm-thread" data-contact-id={contactId}>
      <div className={styles.threadHeader}>
        <div className={styles.threadHeaderMain}>
          <span className={styles.avatarSmall} aria-hidden="true">
            {contactInitial(name)}
          </span>
          <div className={styles.threadHeaderText}>
            <span className={styles.threadHeaderName}>{name}</span>
            <span className={styles.threadHeaderMeta}>
              {contact?.username ? `@${contact.username}` : contactId}
              {online !== null ? (
                <span
                  className={clsx(
                    styles.onlineDot,
                    online ? styles.onlineDotOn : styles.onlineDotOff
                  )}
                >
                  {online ? t('dmOnline') : t('dmOffline')}
                </span>
              ) : null}
            </span>
          </div>
        </div>
        {contact ? (
          <IconButton
            icon={<IconTrashOutline16 />}
            tooltip={t('delete')}
            tooltipPlacement="bottom"
            data-testid="dm-contact-remove"
            onClick={() => {
              void removeContact(contactId).then(() => {
                void setActiveContact(null)
              })
            }}
          />
        ) : null}
      </div>

      <div
        className={styles.messageList}
        ref={listRef}
        data-testid="dm-message-list"
        role="log"
        aria-live="polite"
      >
        {messages.length === 0 ? (
          <div className={styles.emptyThread} data-testid="dm-thread-empty">
            {t('dmThreadNoMessages')}
          </div>
        ) : !unlocked ? (
          <div className={styles.emptyThread} data-testid="dm-messages-locked">
            {t('dmLockedContentNotice')}
          </div>
        ) : (
          <div className={styles.messageColumn}>
            {messages.map((message) => (
              <MessageBubble
                key={message.id}
                message={message}
                onEdit={editMessage}
                onDelete={deleteMessage}
                onRecall={recallMessage}
                onRetry={retryMessage}
                onRunMiniApp={(appId) => void runMiniApp(appId)}
                onError={bubbleError}
                editing={editingId === message.id}
                setEditingId={setEditingId}
                editingBusy={editingBusy}
                setEditingBusy={setEditingBusy}
              />
            ))}
          </div>
        )}
      </div>

      {!unlocked ? (
        <div className={styles.threadLocked} data-testid="dm-thread-locked">
          <span>{t('dmLockedNotice')}</span>
          <Button
            size="s"
            variant="outlined"
            data-testid="dm-thread-unlock"
            onClick={() => openUnlock({ reason: '收发加密消息需要输入交易密码解锁' })}
          >
            {t('dmUnlockAction')}
          </Button>
        </div>
      ) : null}

      <Composer
        sending={sending}
        error={composerError}
        onSendText={(text) => void sendText(text)}
        onSendMiniApp={(appId) => void sendMiniApp(appId)}
        mobile={mobile}
      />
    </div>
  )
}

const MessageBubble = ({
  message,
  onEdit,
  onDelete,
  onRecall,
  onRetry,
  onRunMiniApp,
  onError,
  editing,
  setEditingId,
  editingBusy,
  setEditingBusy,
}: {
  message: DmMessage
  onEdit: (id: string, text: string) => Promise<{ ok: boolean; message: DmMessage }>
  onDelete: (id: string) => Promise<{ ok: boolean; message: DmMessage }>
  onRecall: (id: string) => Promise<{ ok: boolean; message: DmMessage }>
  onRetry: (id: string) => Promise<unknown>
  onRunMiniApp: (appId: string | undefined) => void
  onError: (error: unknown) => void
  editing: boolean
  setEditingId: (id: string | null) => void
  editingBusy: boolean
  setEditingBusy: (busy: boolean) => void
}) => {
  const t = useTranslate()
  const out = message.direction === 'out'
  const cleared = message.state === 'deleted' || message.state === 'recalled'
  const [draft, setDraft] = useState(message.text ?? '')

  useEffect(() => {
    if (editing) {
      setDraft(message.text ?? '')
    }
  }, [editing, message.text])

  const stateVisible = out && !cleared
  const statusText = dmFailedReasonText(message.failedReason)

  const submitEdit = async () => {
    const trimmed = draft.trim()
    if (!trimmed || editingBusy) {
      return
    }
    setEditingBusy(true)
    try {
      await onEdit(message.id, trimmed)
      setEditingId(null)
    } catch (error) {
      onError(error)
    } finally {
      setEditingBusy(false)
    }
  }

  return (
    <div
      className={clsx(styles.messageRow, out ? styles.messageRowOut : styles.messageRowIn)}
      data-testid="dm-message"
      data-message-id={message.id}
      data-state={message.state}
      data-type={message.type}
      data-direction={message.direction}
    >
      <div
        className={clsx(
          styles.bubble,
          out ? styles.bubbleOut : styles.bubbleIn,
          cleared && styles.bubbleCleared
        )}
      >
        {editing ? (
          <div className={styles.editBox}>
            <textarea
              className={styles.editInput}
              value={draft}
              maxLength={4096}
              autoFocus
              aria-label={t('dmMsgEditInput')}
              data-testid="dm-message-edit-input"
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  void submitEdit()
                }
                if (event.key === 'Escape') {
                  setEditingId(null)
                }
              }}
            />
            <div className={styles.editActions}>
              <Button
                size="s"
                variant="outlined"
                disabled={editingBusy}
                data-testid="dm-message-edit-cancel"
                onClick={() => setEditingId(null)}
              >
                {t('dmMsgEditCancel')}
              </Button>
              <Button
                size="s"
                disabled={editingBusy || draft.trim() === ''}
                data-testid="dm-message-edit-save"
                onClick={() => void submitEdit()}
              >
                {t('dmMsgEditSave')}
              </Button>
            </div>
          </div>
        ) : cleared ? (
          <span className={styles.clearedText} data-testid="dm-message-placeholder">
            {message.state === 'deleted' ? t('dmMsgDeleted') : t('dmMsgRecalled')}
          </span>
        ) : message.state === 'failed' && message.failedReason === 'DECRYPT_FAILED' ? (
          <span className={styles.clearedText}>{t('dmMsgDecryptFailed')}</span>
        ) : message.type === 'miniapp' && message.miniapp ? (
          <div className={styles.miniappCard} data-testid="dm-miniapp-card">
            <div className={styles.miniappName}>{message.miniapp.name}</div>
            {message.miniapp.description ? (
              <div className={styles.miniappDesc}>{message.miniapp.description}</div>
            ) : null}
            <div className={styles.miniappActions}>
              <Button
                size="s"
                variant="outlined"
                data-testid="dm-miniapp-run"
                onClick={() => onRunMiniApp(message.miniapp?.appId)}
              >
                {t('dmMiniAppRun')}
              </Button>
            </div>
          </div>
        ) : (
          <span className={styles.text}>{message.text ?? ''}</span>
        )}

        <div className={styles.messageMeta}>
          <span className={styles.messageTime}>{formatMessageTime(message.createdAt)}</span>
          {stateVisible ? (
            <span
              className={clsx(
                styles.messageState,
                message.state === 'failed' && styles.messageStateFailed
              )}
              data-testid="dm-message-state"
              data-state={message.state}
              title={message.state === 'failed' ? statusText : undefined}
            >
              {message.state === 'sending' ? (
                <span
                  className={styles.stateIcon}
                  aria-label={t('dmMsgSending')}
                  data-testid="dm-message-sending-icon"
                >
                  <IconLoadingOutline16 />
                </span>
              ) : message.state === 'sent' ? (
                <span
                  className={styles.stateIcon}
                  aria-label={t('dmMsgSent')}
                  data-testid="dm-message-sent-icon"
                >
                  <IconCheckOutline16 />
                </span>
              ) : message.state === 'read' ? (
                <span
                  className={styles.stateIcon}
                  aria-label={t('dmMsgRead')}
                  data-testid="dm-message-read-icon"
                >
                  <IconCheckDoubleOutline16 />
                </span>
              ) : message.state === 'failed' ? (
                <span
                  className={styles.stateIcon}
                  aria-label={t('dmMsgFailed')}
                  data-testid="dm-message-failed-icon"
                >
                  <IconWarningOutline16 />
                </span>
              ) : null}
            </span>
          ) : null}
        </div>
      </div>

      {out && !cleared && !editing ? (
        <div className={styles.messageActions}>
          {message.state === 'failed' ? (
            <>
              <span className={styles.failedText} data-testid="dm-message-failed-reason">
                {statusText}
              </span>
              <Button
                size="s"
                variant="outlined"
                data-testid="dm-message-retry"
                onClick={() => {
                  void onRetry(message.id)
                    .then(() => {})
                    .catch((error) => onError(error))
                }}
              >
                {t('dmMsgRetry')}
              </Button>
            </>
          ) : null}
          {/* P1-1/P1-新A：sending 或 failed 态禁止编辑；撤回/删除对 sending 与「响应未知 failed」隐藏，
              仅服务端明确确认未投递的 failed（OFFLINE/DROPPED）允许删除/撤回（P2-新G，与服务层共用判定） */}
          {message.state !== 'failed' && message.state !== 'sending' && message.type === 'text' ? (
            <IconButton
              icon={<IconEditOutline16 />}
              tooltip={t('dmMsgEdit')}
              tooltipPlacement="bottom"
              data-testid="dm-message-edit"
              onClick={() => setEditingId(message.id)}
            />
          ) : null}
          {message.state !== 'sending' &&
          (message.state !== 'failed' || isFailedAckConfirmedUndelivered(message)) ? (
            <>
              <IconButton
                icon={<IconRecallOutline16 />}
                tooltip={t('dmMsgRecall')}
                tooltipPlacement="bottom"
                data-testid="dm-message-recall"
                onClick={() => {
                  void onRecall(message.id).catch((error) => onError(error))
                }}
              />
              <IconButton
                icon={<IconTrashOutline16 />}
                tooltip={t('dmMsgDelete')}
                tooltipPlacement="bottom"
                data-testid="dm-message-delete"
                onClick={() => {
                  void onDelete(message.id).catch((error) => onError(error))
                }}
              />
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

const Composer = ({
  sending,
  error,
  onSendText,
  onSendMiniApp,
  mobile,
}: {
  sending: boolean
  error: string | null
  onSendText: (text: string) => void
  onSendMiniApp: (appId: string) => void
  mobile: boolean
}) => {
  const t = useTranslate()
  const [text, setText] = useState('')
  const unlocked = useTradeStore((state) => state.unlocked)

  const canSend = !sending && text.trim() !== ''

  const submit = () => {
    const trimmed = text.trim()
    if (!trimmed || sending) {
      return
    }
    setText('')
    onSendText(trimmed)
  }

  return (
    <div className={clsx(styles.composer, mobile && styles.composerMobile)} data-testid="dm-composer">
      {error ? (
        <p className={styles.composerError} role="alert" data-testid="dm-composer-error">
          {error}
        </p>
      ) : null}
      <div className={styles.composerRow}>
        <IconButton
          size="m"
          tone="primary"
          icon={<IconPlusOutline16 />}
          tooltip={t('dmComposerMiniapp')}
          tooltipPlacement="top"
          disabled={sending || !unlocked}
          data-testid="dm-composer-miniapp"
          onClick={() => useDmUiState.setState({ miniappPickerOpen: true })}
        />
        <textarea
          className={styles.composerInput}
          rows={1}
          value={text}
          maxLength={4096}
          placeholder={t('dmComposerPlaceholder')}
          aria-label={t('dmComposerPlaceholder')}
          data-testid="dm-composer-input"
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              submit()
            }
          }}
        />
        <Button size="m" disabled={!canSend} data-testid="dm-composer-send" onClick={submit}>
          <span className={styles.buttonIcon}>
            <IconSendOutline16 />
          </span>
          {t('dmComposerSend')}
        </Button>
      </div>
      <MiniAppPickerDialog onPick={onSendMiniApp} />
    </div>
  )
}
