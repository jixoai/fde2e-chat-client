import clsx from 'clsx'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslate } from '../i18n/index.js'
import { setSiderCollapsed, useSettings } from '../services/settings.js'
import { useLayoutBreakpoint, useMobileViewport, usePreventPageScroll } from '../app/viewport.js'
import { groupSessions } from '../services/chat/sessionGroups.js'
import type { SessionSummary } from '../services/chat/types.js'
import { setDraftText, useDrafts } from '../services/chat/drafts.js'
import {
  queueShellSend,
  setActiveShellSession,
  useBootState,
  type PendingSend,
} from './bootState.js'
import { retryKernelLoad } from './kernelLoader.js'
import { BrandMark } from '../components/base/BrandMark.js'
import { useToast } from '../components/base/toastState.js'
import { BootIconMenu20, BootIconPanelLeft16, BootNewChatIcon, BootSendIcon16 } from './bootIcons.js'
import bootStyles from './BootShell.module.css'
import siderStyles from '../components/sider/Sider.module.css'
import sessionItemStyles from '../components/sider/SessionItem.module.css'
import viewStyles from '../components/session/SessionView.module.css'
import welcomeStyles from '../components/session/Welcome.module.css'
import mobileHeaderStyles from '../components/session/MobileHeader.module.css'
import chatInputStyles from '../components/chatInput/ChatInput.module.css'

const EMPTY_SESSION: SessionSummary = { id: '', title: '', createdAt: 0, updatedAt: 0 }

const ShellSessionList = ({
  onSelect,
  mobile = false,
  onClose,
}: {
  onSelect: (id: string | null) => void
  /** mobile/tablet 抽屉内：收起按钮改为关闭抽屉，不写入 desktop siderCollapsed 设置 */
  mobile?: boolean
  onClose?: () => void
}) => {
  const t = useTranslate()
  const sessions = useBootState((state) => state.summaries)
  const summariesLoaded = useBootState((state) => state.summariesLoaded)
  const activeId = useBootState((state) => state.activeId)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])
  const groups = useMemo(() => groupSessions(sessions, now, t), [sessions, now, t])
  return (
    <div className={siderStyles.sider}>
      <div className={siderStyles.top}>
        <div className={siderStyles.brand}>
          <BrandMark className={siderStyles.brandMark} />
          <span className={siderStyles.appName}>{t('appName')}</span>
        </div>
        <button
          type="button"
          className={bootStyles.iconButton}
          aria-label={t('collapseSiderbarButton')}
          data-testid="boot-sider-collapse"
          onClick={() => {
            if (mobile) {
              onClose?.()
              return
            }
            setSiderCollapsed(true)
          }}
        >
          <BootIconPanelLeft16 />
        </button>
      </div>
      <button
        type="button"
        className={siderStyles.newChat}
        data-testid="boot-new-chat"
        onClick={() => onSelect(null)}
      >
        <span className={siderStyles.newChatIcon}>
          <BootNewChatIcon />
        </span>
        {t('newChat')}
      </button>
      <div className={siderStyles.listWrap}>
        <div className={siderStyles.list} data-testid="boot-session-list">
          {!summariesLoaded ? (
            <div className={bootStyles.shellPlaceholder} role="status" aria-live="polite">
              {t('bootShellRestoring')}
            </div>
          ) : (
            groups.map((group) => (
              <div key={group.key} className={siderStyles.section}>
                <div className={siderStyles.sectionHeader}>{group.label}</div>
                {group.sessions.map((session) => (
                  <ShellSessionItem
                    key={session.id}
                    session={session}
                    active={session.id === activeId}
                    onSelect={() => onSelect(session.id)}
                  />
                ))}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}

const ShellSessionItem = ({
  session,
  active,
  onSelect,
}: {
  session: SessionSummary
  active: boolean
  onSelect: () => void
}) => {
  const t = useTranslate()
  const draftText = useDrafts((state) => state.drafts.get(session.id)?.text ?? '')
  return (
    <div
      className={clsx(sessionItemStyles.item, active && sessionItemStyles.active)}
      data-testid="boot-session-item"
      data-session-id={session.id}
      onClick={onSelect}
    >
      <div className={sessionItemStyles.titleRow}>
        <div className={sessionItemStyles.title}>
          {session.title || t('untitledChat')}
          {draftText ? <span className={bootStyles.draftDot} aria-hidden /> : null}
        </div>
      </div>
    </div>
  )
}

const ShellSiderDrawer = ({
  open,
  onClose,
  onSelect,
}: {
  open: boolean
  onClose: () => void
  onSelect: (id: string | null) => void
}) => {
  if (!open) {
    return null
  }
  return (
    <>
      <div className={bootStyles.drawerMask} data-testid="boot-sider-mask" onClick={onClose} />
      <div className={clsx(bootStyles.drawer, bootStyles.tabletDrawer)} data-testid="boot-sider-drawer">
        <ShellSessionList onSelect={onSelect} mobile onClose={onClose} />
      </div>
    </>
  )
}

const ShellChatInput = ({ targetSessionId }: { targetSessionId: string | null }) => {
  const t = useTranslate()
  const breakpoint = useLayoutBreakpoint()
  const isMobile = breakpoint === 'mobile'
  const text = useDrafts((state) => state.drafts.get(targetSessionId)?.text ?? '')
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const canSend = text.trim() !== ''

  const send = () => {
    if (!text.trim()) {
      return
    }
    queueShellSend({ targetSessionId, text })
    if (isMobile) {
      textareaRef.current?.blur()
    } else {
      textareaRef.current?.focus()
    }
  }

  return (
    <div
      className={clsx(
        chatInputStyles.wrapper,
        targetSessionId === null ? chatInputStyles.home : chatInputStyles.session
      )}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          textareaRef.current?.focus({ preventScroll: true })
        }
      }}
    >
      <div className={chatInputStyles.textareaWrapper}>
        <textarea
          ref={textareaRef}
          className={chatInputStyles.textarea}
          data-testid="boot-chat-input"
          placeholder={t('chatInputPlaceholderChat')}
          rows={2}
          // 移动端不自动聚焦，避免一打开就弹出键盘
          autoFocus={!isMobile}
          value={text}
          onChange={(event) => setDraftText(targetSessionId, event.target.value)}
          onMouseDown={(event) => {
            if (isMobile && event.button === 0 && document.activeElement !== event.currentTarget) {
              event.preventDefault()
              event.currentTarget.focus({ preventScroll: true })
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              send()
            }
          }}
        />
        <div className={chatInputStyles.mirror} aria-hidden>
          {`${text}\n`}
        </div>
      </div>
      <div className={chatInputStyles.functionRow}>
        <div className={chatInputStyles.toggles} />
        <div className={chatInputStyles.right}>
          <button
            type="button"
            className={clsx(chatInputStyles.sendButton, !canSend && chatInputStyles.disabled)}
            aria-label={t('send')}
            data-testid="boot-chat-send"
            aria-disabled={!canSend}
            onClick={send}
          >
            <BootSendIcon16 />
          </button>
        </div>
      </div>
    </div>
  )
}

const QueuedMessages = ({ targetSessionId }: { targetSessionId: string | null }) => {
  const t = useTranslate()
  const pending = useBootState((state) => state.pendingSends)
  const mine = useMemo(
    () => pending.filter((send: PendingSend) => send.targetSessionId === targetSessionId),
    [pending, targetSessionId]
  )
  if (mine.length === 0) {
    return null
  }
  return (
    <div className={bootStyles.queuedList}>
      <div className={bootStyles.queuedStatus} data-testid="boot-queued-status">
        {t('bootQueuedStatus', { count: String(mine.length) })}
      </div>
      {mine.map((send: PendingSend) => (
        <div key={send.id} className={bootStyles.queuedBubble} data-testid="boot-queued-message">
          {send.text}
        </div>
      ))}
    </div>
  )
}

const KernelErrorBanner = () => {
  const t = useTranslate()
  // 对外只展示固定友好文案（不带 chunk 路径/HTTP origin 等技术细节）；原始错误仅保留在 kernelError 字段供调试。
  const kernelErrorKind = useBootState((state) => state.kernelErrorKind)
  const kernelStatus = useBootState((state) => state.kernelStatus)
  const kernelRetrying = useBootState((state) => state.kernelRetrying)
  // 首次加载（loading 且无错误历史）不显示横幅；失败后重试中保留横幅（按钮禁用显示“正在重试…”）。
  const failed = kernelStatus === 'error'
  const retrying = kernelStatus === 'loading' && kernelRetrying === true
  if (!failed && !retrying) {
    return null
  }
  return (
    <div className={bootStyles.errorBanner} role="alert" data-testid="boot-kernel-error">
      <span>{kernelErrorKind === 'timeout' ? t('bootKernelLoadTimeout') : t('bootKernelLoadFailed')}</span>
      <button
        type="button"
        className={bootStyles.retryButton}
        data-testid="boot-kernel-retry"
        disabled={retrying}
        onClick={() => {
          void retryKernelLoad()
        }}
      >
        {retrying ? t('bootKernelRetrying') : t('retry')}
      </button>
    </div>
  )
}

const ShellMenuButton = ({ onOpen }: { onOpen: () => void }) => {
  const t = useTranslate()
  return (
    <button
      type="button"
      className={clsx(bootStyles.iconButton, bootStyles.iconButtonXl)}
      aria-label={t('expandSiderbarButton')}
      data-testid="boot-sider-open"
      onClick={onOpen}
    >
      <BootIconMenu20 />
    </button>
  )
}

const ShellActiveView = ({
  session,
  siderCollapsed,
  onOpenSider,
}: {
  session: SessionSummary
  siderCollapsed: boolean
  onOpenSider: () => void
}) => {
  const t = useTranslate()
  const breakpoint = useLayoutBreakpoint()
  const isMobile = breakpoint === 'mobile'
  const isTablet = breakpoint === 'tablet'
  const title = session.title || t('untitledChat')
  return (
    <div className={bootStyles.shellView}>
      {isMobile ? (
        <div className={mobileHeaderStyles.header}>
          <ShellMenuButton onOpen={onOpenSider} />
          <div className={mobileHeaderStyles.title}>{title}</div>
        </div>
      ) : (
        <div className={viewStyles.header}>
          {isTablet ? <ShellMenuButton onOpen={onOpenSider} /> : null}
          <div
            className={clsx(
              viewStyles.title,
              siderCollapsed && breakpoint === 'desktop' && viewStyles.withCollapsedSider
            )}
          >
            {title}
          </div>
        </div>
      )}
      <div className={bootStyles.shellMessages}>
        <div
          className={bootStyles.shellPlaceholder}
          data-testid="boot-kernel-loading"
          role="status"
          aria-live="polite"
        >
          {t('bootKernelLoading')}
        </div>
        <QueuedMessages targetSessionId={session.id} />
      </div>
      <div className={bootStyles.inputContainer}>
        <ShellChatInput targetSessionId={session.id} />
      </div>
    </div>
  )
}

const ShellWelcomeView = ({ onOpenSider }: { onOpenSider: () => void }) => {
  const t = useTranslate()
  const breakpoint = useLayoutBreakpoint()
  const isMobile = breakpoint === 'mobile'
  const isTablet = breakpoint === 'tablet'
  return (
    <div className={welcomeStyles.container}>
      {isMobile ? (
        <div className={mobileHeaderStyles.header}>
          <ShellMenuButton onOpen={onOpenSider} />
        </div>
      ) : null}
      {isTablet ? (
        <div className={bootStyles.tabletHeader}>
          <ShellMenuButton onOpen={onOpenSider} />
        </div>
      ) : null}
      <div className={welcomeStyles.welcome}>
        <div className={welcomeStyles.greeting}>{t('welcomeMessageChat250808')}</div>
        <QueuedMessages targetSessionId={null} />
        <ShellChatInput targetSessionId={null} />
        {isMobile ? <div className={welcomeStyles.caveat}>{t('contentCaveat')}</div> : null}
      </div>
    </div>
  )
}

const CollapsedShellSider = () => {
  const t = useTranslate()
  return (
    <div className={bootStyles.collapsed}>
      <div className={bootStyles.collapsedGroup}>
        <button
          type="button"
          className={bootStyles.iconButton}
          aria-label={t('expandSiderbarButton')}
          data-testid="boot-collapsed-open"
          onClick={() => setSiderCollapsed(false)}
        >
          <BootIconPanelLeft16 />
        </button>
        <button
          type="button"
          className={bootStyles.iconButton}
          aria-label={t('newChat')}
          data-testid="boot-collapsed-new"
          onClick={() => setActiveShellSession(null)}
        >
          <BootNewChatIcon />
        </button>
      </div>
    </div>
  )
}

/** 壳阶段轻提示（排队消息恢复等）；只依赖 toastState，不引入完整 base/icons/modules。 */
const BootShellToast = () => {
  const t = useTranslate()
  const { id, message } = useToast()
  if (!message) {
    return null
  }
  return (
    <div key={id} className={bootStyles.shellToast} role="status" data-testid="boot-toast">
      {typeof message === 'string' ? message : t(message.key, message.params)}
    </div>
  )
}

/** 启动壳：首帧轻量渲染（会话列表/草稿/输入/排队），内核 chunk 就绪后由 App 接管同一 React 根。 */
export const BootShell = () => {
  const breakpoint = useLayoutBreakpoint()
  const isMobile = breakpoint === 'mobile'
  const isTablet = breakpoint === 'tablet'
  // 移动端壳与完整 App 同款视口处理：跟随视觉视口（iOS 键盘不遮输入框）+ 阻止整页滚动。
  const frameRef = useMobileViewport(isMobile)
  usePreventPageScroll(isMobile)
  const siderCollapsed = useSettings((state) => state.siderCollapsed) && breakpoint === 'desktop'
  const locale = useSettings((state) => state.locale)
  const activeId = useBootState((state) => state.activeId)
  const summaries = useBootState((state) => state.summaries)
  const summariesLoaded = useBootState((state) => state.summariesLoaded)
  const [drawerOpen, setDrawerOpen] = useState(false)

  // 活跃会话优先取摘要（标题）；IDB 尚未返回时用占位摘要保持标题栏/输入框可用。
  const activeSession = useMemo<SessionSummary | null>(() => {
    if (activeId === null) {
      return null
    }
    return summaries.find((session) => session.id === activeId) ?? { ...EMPTY_SESSION, id: activeId }
  }, [summaries, activeId])

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  // IDB 摘要返回后：持久化的活跃会话已不存在则回到新对话（避免壳停留在悬空会话）。
  useEffect(() => {
    if (!summariesLoaded || activeId === null) {
      return
    }
    if (!summaries.some((session) => session.id === activeId)) {
      setActiveShellSession(null)
    }
  }, [summariesLoaded, summaries, activeId])

  const onSelect = (id: string | null) => {
    setActiveShellSession(id)
    setDrawerOpen(false)
  }

  return (
    <>
      <div ref={frameRef} className={bootStyles.shellFrame}>
      {isMobile || isTablet ? (
        <ShellSiderDrawer
          open={drawerOpen}
          onClose={() => setDrawerOpen(false)}
          onSelect={onSelect}
        />
      ) : siderCollapsed ? null : (
        <ShellSessionList onSelect={onSelect} />
      )}
      <main className={bootStyles.shellMain}>
        {siderCollapsed && !isMobile && !isTablet ? <CollapsedShellSider /> : null}
        <KernelErrorBanner />
        <div className={bootStyles.shellChatColumn}>
          {activeSession ? (
            <ShellActiveView
              session={activeSession}
              siderCollapsed={siderCollapsed}
              onOpenSider={() => setDrawerOpen(true)}
            />
          ) : (
            <ShellWelcomeView onOpenSider={() => setDrawerOpen(true)} />
          )}
        </div>
      </main>
      </div>
      <BootShellToast />
    </>
  )
}
