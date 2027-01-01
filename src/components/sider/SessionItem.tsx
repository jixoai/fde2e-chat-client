import clsx from 'clsx'
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import { useTranslate } from '../../i18n/index.js'
import {
  IconCloseOutline16,
  IconCopyOutline16,
  IconEditOutline16,
  IconEllipsisOutline16,
  IconPinOutline16,
  IconTrashOutline16,
} from '../base/icons.js'
import {
  getSelectionEpoch,
  isLatestPendingTitleSelect,
  nextPendingTitleSelect,
  renameSession,
  selectSession,
  useChatStore,
} from '../../services/chat/store.js'
import { formatSessionRef } from '../../services/chat/sessionRefFormat.js'
import {
  resolveSessionStatus,
  sessionStatusLabelKey,
  type SessionStatus,
} from '../../services/chat/sessionStatus.js'
import {
  pinBackgroundSession,
  unpinBackgroundSession,
  useBackgroundSessions,
} from '../../services/chat/backgroundSessions.js'
import { closeRunningSession } from '../../services/chat/sessionLifecycle.js'
import type { SessionSummary } from '../../services/chat/types.js'
import { copyText } from '../../utils/clipboard.js'
import { IconButton } from '../base/IconButton.js'
import { Menu, type MenuOption } from '../base/Menu.js'
import { showToast } from '../base/toastState.js'
import { closeMobileSider } from './mobileSiderState.js'
import { SessionContextMenu } from './SessionContextMenu.js'
import styles from './SessionItem.module.css'

/** 标题单击延迟选中窗口（ms）：窗口内到达第二次点击（双击/双触）则进入重命名，不选中 */
const CLICK_SELECT_DELAY = 320
const DOUBLE_TAP_WINDOW = CLICK_SELECT_DELAY

export const SessionItem = memo(function SessionItem({
  session,
  active,
  onDelete,
  background = false,
  streaming = false,
  runningApps = 0,
}: {
  session: SessionSummary
  active: boolean
  onDelete: () => void
  /** 位于「运行中」分区时显示状态点与关闭运行中按钮 */
  background?: boolean
  /** 该会话正在生成回复（状态点呼吸） */
  streaming?: boolean
  /** 该会话正在运行的小程序数量（可选徽标） */
  runningApps?: number
}) {
  const t = useTranslate()
  const [editing, setEditing] = useState(false)
  const renameInputRef = useRef<HTMLInputElement | null>(null)
  /** Esc 取消后抑制随后的 blur 提交 */
  const cancelRenameRef = useRef(false)
  /** 标题单击的延迟选中定时器（双击时取消） */
  const selectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** 标题最近一次单击时间：仅用于触屏 double tap 识别（鼠标走 detail/dblclick，时间窗会误伤慢速两次单击） */
  const lastTitleClickRef = useRef(0)
  /** 最近一次在标题上按下时的指针类型（触屏 click.detail 不递增，需要按时间窗识别 double tap） */
  const lastPointerTypeRef = useRef<string>('mouse')
  /** 右键菜单的视口坐标；null = 未打开 */
  const [menuPoint, setMenuPoint] = useState<{ x: number; y: number } | null>(null)
  // 运行中分区关闭按钮双重确认：首次点击只进入红色「确认」态（不关闭），再次点击才执行
  // closeRunningSession；3 秒无二次点击或失焦复位（Owner 2026-12-31 / spec chat-session-runtime）。
  const [confirmingClose, setConfirmingClose] = useState(false)
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clearConfirmTimer = () => {
    if (confirmTimerRef.current !== null) {
      clearTimeout(confirmTimerRef.current)
      confirmTimerRef.current = null
    }
  }
  const resetConfirming = () => {
    clearConfirmTimer()
    setConfirmingClose(false)
  }
  useEffect(() => {
    if (!confirmingClose) {
      clearConfirmTimer()
      return
    }
    clearConfirmTimer()
    confirmTimerRef.current = setTimeout(() => {
      confirmTimerRef.current = null
      setConfirmingClose(false)
    }, 3000)
    return clearConfirmTimer
  }, [confirmingClose])
  // 会话 id 变化（同一组件复用于另一条目）时复位确认态
  useEffect(() => {
    resetConfirming()
  }, [session.id])
  const isBackground = useBackgroundSessions((state) => state.ids.includes(session.id))
  // 会话状态点来源（优先级见 sessionStatus.ts：error > waiting-input > streaming > unread > default）
  const unread = useChatStore((state) => state.unreadSessions[session.id] === true)
  // 取舍（P2-4）：红点 = AI-API 回复异常（sessionErrors）+ 本地会话读取失败（sessionLoadErrors）。
  // 二者都意味着「该会话当前不可正常继续」，Owner 口径为「有会话异常（AI-API 异常）」；
  // 本地读取失败保留为红色（否则用户完全看不到该会话加载失败、只会在点开后才发现）。
  const hasError = useChatStore(
    (state) =>
      state.sessionErrors[session.id] === true || state.sessionLoadErrors[session.id] === true
  )
  const waitingInputEntry = useChatStore((state) =>
    Object.hasOwn(state.waitingInputSessions, session.id)
      ? state.waitingInputSessions[session.id]
      : undefined
  )
  const waitingInput = waitingInputEntry !== undefined
  const status: SessionStatus = resolveSessionStatus({ error: hasError, waitingInput, streaming, unread })
  // 状态点只替代原「运行中分区徽标 + streamDot」：运行中分区的会话始终显示；普通列表仅在
  // 有状态信号（输出中/未读/异常/等待输入）时显示，避免给全部普通会话铺蓝点。
  const showStatusDot = background || status !== 'default'
  const statusLabel = t(sessionStatusLabelKey(status))
  // P2-6：prompt 最多 2000 字符，原生 tooltip 过长；展示截断（存储保留全文）。
  const waitingPrompt = waitingInputEntry?.prompt
    ? waitingInputEntry.prompt.length > 120
      ? `${waitingInputEntry.prompt.slice(0, 120)}…`
      : waitingInputEntry.prompt
    : ''
  const statusTitle = status === 'waiting-input' && waitingPrompt ? waitingPrompt : statusLabel
  const displayTitle = session.title || t('untitledChat')

  const clearPendingSelect = useCallback(() => {
    if (selectTimerRef.current !== null) {
      clearTimeout(selectTimerRef.current)
      selectTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    return () => {
      if (selectTimerRef.current !== null) {
        clearTimeout(selectTimerRef.current)
        selectTimerRef.current = null
      }
    }
  }, [session.id])

  // 进入行内重命名：聚焦并全选标题文本（双击/菜单/键盘均经此入口）
  const startEditing = useCallback(() => {
    clearPendingSelect()
    setMenuPoint(null)
    cancelRenameRef.current = false
    setEditing(true)
  }, [clearPendingSelect])

  useEffect(() => {
    if (editing) {
      renameInputRef.current?.focus()
      renameInputRef.current?.select()
    }
  }, [editing])

  if (editing) {
    const finish = (title: string) => {
      if (cancelRenameRef.current) {
        cancelRenameRef.current = false
        return
      }
      setEditing(false)
      if (title.trim() && title.trim() !== displayTitle) {
        renameSession(session.id, title.trim())
      }
    }
    return (
      <input
        ref={renameInputRef}
        className={styles.renameInput}
        defaultValue={displayTitle}
        data-testid="session-rename-input"
        data-session-id={session.id}
        aria-label={t('sessionItemMenuRenameOption')}
        onFocus={(event) => event.target.select()}
        onBlur={(event) => finish(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            finish(event.currentTarget.value)
          } else if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            cancelRenameRef.current = true
            setEditing(false)
          }
        }}
      />
    )
  }

  const selectCurrent = () => {
    selectSession(session.id)
    closeMobileSider()
  }

  /** 复制当前会话的 Markdown 引用 `[#TITLE](#ID)`，成功/失败给 toast */
  const copySessionRef = async () => {
    const text = formatSessionRef({ id: session.id, title: displayTitle })
    if (await copyText(text)) {
      showToast({ key: 'sessionRefCopied' })
    } else {
      showToast({ key: 'copyFailed' })
    }
  }

  // 省略号按钮菜单与右键菜单共用同一选项集合，避免两套逻辑漂移
  const menuOptions: MenuOption[] = [
    {
      key: 'rename',
      label: t('sessionItemMenuRenameOption'),
      icon: <IconEditOutline16 />,
      onSelect: startEditing,
    },
    {
      key: 'copy-ref',
      label: t('sessionItemMenuCopyRef'),
      icon: <IconCopyOutline16 />,
      onSelect: () => void copySessionRef(),
    },
    isBackground
      ? {
          key: 'unpin-background',
          label: t('sessionItemMenuUnpinBackground'),
          icon: <IconPinOutline16 />,
          onSelect: () => unpinBackgroundSession(session.id),
        }
      : {
          key: 'pin-background',
          label: t('sessionItemMenuPinBackground'),
          icon: <IconPinOutline16 />,
          onSelect: () => pinBackgroundSession(session.id),
        },
    {
      key: 'delete',
      label: t('delete'),
      icon: <IconTrashOutline16 />,
      danger: true,
      onSelect: onDelete,
    },
  ]

  /** 右键菜单：按鼠标视口坐标定位（clamp 在 SessionContextMenu 内完成） */
  const openMenuAtPoint = (event: ReactMouseEvent) => {
    setEditing(false)
    setMenuPoint({ x: event.clientX, y: event.clientY })
  }

  const closeMenu = () => setMenuPoint(null)

  return (
    <div
      className={clsx(styles.item, active && styles.active)}
      data-testid={background ? 'session-bg-item' : 'session-item'}
      data-session-id={session.id}
      onClick={(event) => {
        if (event.detail >= 2) {
          // 双击的第二次 click：不选中（双击标题进入重命名）
          clearPendingSelect()
          return
        }
        selectCurrent()
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        event.stopPropagation()
        clearPendingSelect()
        openMenuAtPoint(event)
      }}
    >
      <div className={styles.titleRow}>
        {showStatusDot ? (
          <span
            className={styles.statusDot}
            data-testid="session-status-dot"
            data-status={status}
            role="status"
            aria-label={statusLabel}
            title={statusTitle}
          />
        ) : null}
        <div
          className={styles.title}
          data-testid="session-title"
          // 双击标题进入行内重命名：阻止默认选中文本与冒泡（不触发选中会话/菜单）
          onPointerDown={(event) => {
            lastPointerTypeRef.current = event.pointerType || 'mouse'
          }}
          onDoubleClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            startEditing()
          }}
          onClick={(event) => {
            event.stopPropagation()
            const tappish = lastPointerTypeRef.current !== 'mouse'
            const now = Date.now()
            const isDoubleTap =
              event.detail >= 2 || (tappish && now - lastTitleClickRef.current < DOUBLE_TAP_WINDOW)
            if (tappish) {
              lastTitleClickRef.current = now
            }
            if (isDoubleTap) {
              // 双击/双触：进入重命名，不选中会话（鼠标 dblclick 随后也会调用 startEditing，幂等）
              event.preventDefault()
              startEditing()
              return
            }
            if (active) {
              selectCurrent()
              return
            }
            // 延迟选中：若双击（第二次 click）在窗口内到达则取消，不 selectSession；
            // 若窗口内用户已通过其它入口切换了会话（行点击/newChat/路由回放），显式意图世代号已变 → 定时器作废；
            // 若窗口内又点了另一条会话标题，票据已更新（后点击者胜出）→ 旧定时器作废。
            clearPendingSelect()
            const epochAtSchedule = getSelectionEpoch()
            const ticketAtSchedule = nextPendingTitleSelect()
            selectTimerRef.current = setTimeout(() => {
              selectTimerRef.current = null
              if (!isLatestPendingTitleSelect(ticketAtSchedule) || getSelectionEpoch() !== epochAtSchedule) {
                return
              }
              selectCurrent()
            }, CLICK_SELECT_DELAY)
          }}
        >
          {displayTitle}
        </div>
        {runningApps > 0 ? (
          <span className={styles.appCount} title={t('miniAppRunning')}>
            {runningApps}
          </span>
        ) : null}
      </div>
      {background ? (
        <button
          type="button"
          className={clsx(styles.bgClose, confirmingClose && styles.bgCloseConfirm)}
          aria-label={
            confirmingClose
              ? t('sessionBackgroundCloseConfirmHint')
              : t('sessionBackgroundClose')
          }
          title={
            confirmingClose
              ? t('sessionBackgroundCloseConfirmHint')
              : t('sessionBackgroundCloseHint')
          }
          data-testid="session-bg-close"
          data-confirming={confirmingClose ? '1' : '0'}
          onBlur={resetConfirming}
          onClick={(event) => {
            event.stopPropagation()
            if (!confirmingClose) {
              setConfirmingClose(true)
              return
            }
            resetConfirming()
            closeRunningSession(session.id)
          }}
        >
          {confirmingClose ? (
            <span className={styles.bgCloseConfirmLabel}>{t('sessionBackgroundCloseConfirm')}</span>
          ) : (
            <IconCloseOutline16 />
          )}
        </button>
      ) : null}
      <div className={styles.action} onClick={(event) => event.stopPropagation()}>
        <Menu options={menuOptions}>
          {({ toggle }) => (
            <IconButton icon={<IconEllipsisOutline16 />} aria-label={t('more')} onClick={toggle} />
          )}
        </Menu>
      </div>
      {menuPoint ? (
        <SessionContextMenu
          point={menuPoint}
          options={menuOptions}
          onClose={closeMenu}
          label={displayTitle}
        />
      ) : null}
    </div>
  )
})
