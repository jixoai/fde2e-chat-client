import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { useIsMobile } from '../../app/viewport.js'
import {
  buildMessageVersions,
  getVisibleMessages,
  type MessageVersions,
} from '../../services/chat/branches.js'
import { jumpToTime, loadEarlierMessages, selectMessageVersion } from '../../services/chat/store.js'
import { MAX_WINDOW_MESSAGES } from '../../services/chat/chunking.js'
import type { Session } from '../../services/chat/types.js'
import { closeSearchPanel } from '../search/searchPanelState.js'
import { AssistantMessage } from './AssistantMessage.js'
import { ScrollToBottomContext } from './scrollContext.js'
import { UserMessage } from './UserMessage.js'

import styles from './MessageList.module.css'

/** 距底部小于该值时视为在底部，流式内容增长时跟随 */
const STICKY_THRESHOLD = 40
const EMPTY_VERSIONS: MessageVersions = { ids: [], index: -1 }

export const MessageList = ({
  session,
  streaming,
  footer,
}: {
  session: Session
  streaming: boolean
  footer: React.ReactNode
}) => {
  const isMobile = useIsMobile()
  const t = useTranslate()
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const stickyRef = useRef(true)
  const scrollTopRef = useRef(0)
  const restoreScrollRef = useRef<{ messageId: string; top: number } | null>(null)
  const anchorTopRef = useRef<number | null>(null)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const [jumpValue, setJumpValue] = useState('')
  const [jumpError, setJumpError] = useState(false)
  // 协议 v3：hidden 通知仅供模型消费（如 AI 回合触发），只写会话/上下文，不在聊天消息列表渲染
  const allMessages = getVisibleMessages(session)
  const messages = allMessages.filter(
    (message) => !(message.role === 'user' && message.notice?.hidden === true)
  )
  const windowStartSeq = session.windowStartSeq ?? 1
  const hasOlderHistory = windowStartSeq > 1
  // P1-6：到达内存窗口上限（384 条）后不再提供加载更早按钮（更早内容走时间跳转）。
  const hasMoreBefore = hasOlderHistory && session.messages.length < MAX_WINDOW_MESSAGES
  const compactionCount = session.compactionCount ?? session.activeCompaction?.ordinal ?? 0
  const [previousVersions, setPreviousVersions] = useState(() =>
    buildMessageVersions(session, new Map())
  )
  const versions = useMemo(
    () => buildMessageVersions(session, previousVersions),
    [session, previousVersions]
  )
  if (versions !== previousVersions) {
    setPreviousVersions(versions)
  }
  const lastMessageId = messages.at(-1)?.id
  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (el && stickyRef.current) {
      el.scrollTop = el.scrollHeight
      scrollTopRef.current = el.scrollTop
    }
  }, [])

  // 内容、键盘和输入框高度变化时，继续遵循当前跟随状态。
  useLayoutEffect(() => {
    const content = contentRef.current
    const scroll = scrollRef.current
    if (!content || !scroll) {
      return
    }
    const observer = new ResizeObserver(scrollToBottom)
    observer.observe(content)
    observer.observe(scroll)
    return () => observer.disconnect()
  }, [isMobile, scrollToBottom])

  // 切换版本后将选择器留在原位置，避免回答长短变化导致操作区跳出视口。
  useLayoutEffect(() => {
    const anchor = restoreScrollRef.current
    const scroll = scrollRef.current
    if (anchor && scroll) {
      const switcher = scroll.querySelector<HTMLElement>(
        `[data-message-version="${CSS.escape(anchor.messageId)}"]`
      )
      if (switcher) {
        scroll.scrollTop += switcher.getBoundingClientRect().top - anchor.top
      }
      restoreScrollRef.current = null
      return
    }
    stickyRef.current = true
    scrollToBottom()
  }, [session.id, lastMessageId, scrollToBottom])

  useEffect(closeSearchPanel, [session.id, lastMessageId])

  const selectVersion = useCallback(
    (messageId: string, anchorTop: number) => {
      if (streaming) {
        return
      }
      restoreScrollRef.current = { messageId, top: anchorTop }
      stickyRef.current = false
      closeSearchPanel()
      selectMessageVersion(session.id, messageId)
    },
    [session.id, streaming]
  )

  // 分页：加载更早消息（保持当前阅读位置锚定，不跳到底部）。
  const loadEarlier = useCallback(async () => {
    if (!hasMoreBefore || loadingEarlier) {
      return
    }
    const el = scrollRef.current
    anchorTopRef.current = el ? el.scrollTop : null
    stickyRef.current = false
    setLoadingEarlier(true)
    try {
      await loadEarlierMessages(session.id)
    } finally {
      setLoadingEarlier(false)
    }
  }, [hasMoreBefore, loadingEarlier, session.id])

  // 加载更早后恢复滚动锚定（把原首条消息保持在原视口位置）。
  useLayoutEffect(() => {
    const el = scrollRef.current
    const anchor = anchorTopRef.current
    if (el && anchor !== null) {
      anchorTopRef.current = null
      el.scrollTop = anchor
      scrollTopRef.current = el.scrollTop
    }
  }, [windowStartSeq])

  // 时间跳转：解析输入时间，定位并加载目标时间附近窗口。
  const jump = useCallback(async () => {
    const raw = jumpValue.trim()
    if (!raw) {
      return
    }
    let ts: number
    if (/^\d+$/.test(raw)) {
      ts = Number(raw)
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      ts = Date.parse(`${raw}T00:00:00`)
    } else {
      ts = Date.parse(raw)
    }
    if (!Number.isFinite(ts)) {
      setJumpError(true)
      return
    }
    stickyRef.current = false
    const ok = await jumpToTime(session.id, ts)
    if (ok) {
      setJumpError(false)
      // 跳转后把视口定位到窗口首条（该时间附近），保持锚定。
      requestAnimationFrame(() => {
        const el = scrollRef.current
        if (el) {
          el.scrollTop = 0
          scrollTopRef.current = 0
        }
      })
    } else {
      setJumpError(true)
    }
  }, [jumpValue, session.id])

  // 跨移动端断点时切换滚动层，并保持输入框及当前阅读位置。
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    if (stickyRef.current) {
      scrollToBottom()
    } else {
      el.scrollTop = scrollTopRef.current
    }
    const onScroll = () => {
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < STICKY_THRESHOLD
      // 仅在用户向上滚动时停止跟随底部，布局或内容增高时保持跟随状态。
      if (nearBottom) {
        stickyRef.current = true
      } else if (el.scrollTop < scrollTopRef.current) {
        stickyRef.current = false
      }
      scrollTopRef.current = el.scrollTop
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [isMobile, scrollToBottom])

  const lastIndex = messages.length - 1
  return (
    <ScrollToBottomContext.Provider value={scrollToBottom}>
      <div ref={isMobile ? undefined : scrollRef} className={styles.container}>
        <div ref={isMobile ? scrollRef : undefined} className={styles.scroll}>
          <div ref={contentRef} className={styles.column}>
            {(hasOlderHistory || compactionCount > 0) && (
              <div className={styles.toolbar}>
                {hasMoreBefore && (
                  <button
                    type="button"
                    className={styles.toolbarButton}
                    disabled={loadingEarlier}
                    onClick={() => void loadEarlier()}
                  >
                    {loadingEarlier ? t('loadEarlierLoading') : t('loadEarlierMessages')}
                  </button>
                )}
                <input
                  className={styles.timeInput}
                  value={jumpValue}
                  placeholder={t('jumpToTimePlaceholder')}
                  aria-label={t('jumpToTimeLabel')}
                  onChange={(event) => setJumpValue(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      void jump()
                    }
                  }}
                />
                <button
                  type="button"
                  className={styles.toolbarButton}
                  onClick={() => void jump()}
                >
                  {t('jumpToTimeLabel')}
                </button>
                {jumpError && <span className={styles.toolbarButton}>{t('jumpToTimeFailed')}</span>}
                {compactionCount > 0 && (
                  <span className={styles.compactionBadge}>
                    {t('compactedNotice', { count: compactionCount })}
                  </span>
                )}
              </div>
            )}
            {messages.map((message, index) =>
              message.role === 'user' ? (
                <UserMessage
                  key={message.id}
                  sessionId={session.id}
                  message={message}
                  isFirst={index === 0}
                  isLast={index === lastIndex || index === lastIndex - 1}
                  busy={streaming}
                  versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                  onSelectVersion={selectVersion}
                />
              ) : (
                <AssistantMessage
                  key={message.id}
                  sessionId={session.id}
                  message={message}
                  isLast={index === lastIndex}
                  streaming={streaming && index === lastIndex}
                  busy={streaming}
                  versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                  onSelectVersion={selectVersion}
                />
              )
            )}
          </div>
        </div>
        {footer}
      </div>
    </ScrollToBottomContext.Provider>
  )
}
