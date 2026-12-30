import clsx from 'clsx'
import { memo, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import {
  IconCloseOutline16,
  IconEditOutline16,
  IconEllipsisOutline16,
  IconPinOutline16,
  IconTrashOutline16,
} from '../base/icons.js'
import { renameSession, selectSession, useChatStore } from '../../services/chat/store.js'
import {
  resolveSessionStatus,
  sessionStatusLabelKey,
  type SessionStatus,
} from '../../services/chat/sessionStatus.js'
import {
  closeBackgroundSession,
  pinBackgroundSession,
  unpinBackgroundSession,
  useBackgroundSessions,
} from '../../services/chat/backgroundSessions.js'
import type { SessionSummary } from '../../services/chat/types.js'
import { IconButton } from '../base/IconButton.js'
import { Menu } from '../base/Menu.js'
import { closeMobileSider } from './mobileSiderState.js'
import styles from './SessionItem.module.css'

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

  if (editing) {
    const finish = (title: string) => {
      setEditing(false)
      if (title.trim() && title.trim() !== displayTitle) {
        renameSession(session.id, title.trim())
      }
    }
    return (
      <input
        className={styles.renameInput}
        defaultValue={displayTitle}
        autoFocus
        onFocus={(event) => event.target.select()}
        onBlur={(event) => finish(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            finish(event.currentTarget.value)
          } else if (event.key === 'Escape') {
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

  return (
    <div
      className={clsx(styles.item, active && styles.active)}
      data-testid={background ? 'session-bg-item' : 'session-item'}
      data-session-id={session.id}
      onClick={selectCurrent}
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
        <div className={styles.title}>{displayTitle}</div>
        {runningApps > 0 ? (
          <span className={styles.appCount} title={t('miniAppRunning')}>
            {runningApps}
          </span>
        ) : null}
      </div>
      {background ? (
        <button
          type="button"
          className={styles.bgClose}
          aria-label={t('sessionBackgroundClose')}
          title={t('sessionBackgroundCloseHint')}
          data-testid="session-bg-close"
          onClick={(event) => {
            event.stopPropagation()
            closeBackgroundSession(session.id)
          }}
        >
          <IconCloseOutline16 />
        </button>
      ) : null}
      <div className={styles.action} onClick={(event) => event.stopPropagation()}>
        <Menu
          options={[
            {
              key: 'rename',
              label: t('sessionItemMenuRenameOption'),
              icon: <IconEditOutline16 />,
              onSelect: () => setEditing(true),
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
          ]}
        >
          {({ toggle }) => (
            <IconButton icon={<IconEllipsisOutline16 />} aria-label={t('more')} onClick={toggle} />
          )}
        </Menu>
      </div>
    </div>
  )
})
