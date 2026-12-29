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
import { renameSession, selectSession } from '../../services/chat/store.js'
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
  /** 位于「后台运行」分区时显示后台徽标与关闭后台运行按钮 */
  background?: boolean
  /** 该会话正在生成回复（可选状态点） */
  streaming?: boolean
  /** 该会话正在运行的小程序数量（可选徽标） */
  runningApps?: number
}) {
  const t = useTranslate()
  const [editing, setEditing] = useState(false)
  const isBackground = useBackgroundSessions((state) => state.ids.includes(session.id))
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
        {background ? (
          <span className={styles.bgBadge} data-testid="session-bg-badge">
            <span className={styles.bgDot} aria-hidden="true" />
            {t('sessionBackgroundBadge')}
          </span>
        ) : null}
        {streaming ? (
          <span
            className={styles.streamDot}
            aria-label={t('messageThinking')}
            title={t('messageThinking')}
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
