import clsx from 'clsx'
import { useLayoutBreakpoint } from '../../app/viewport.js'
import { useTranslate } from '../../i18n/index.js'
import type { Session } from '../../services/chat/types.js'
import { IconButton } from '../base/IconButton.js'
import { IconMenuOutline20 } from '../base/icons.js'
import { openMobileSider } from '../sider/mobileSiderState.js'
import { ChatInput } from '../chatInput/ChatInput.js'
import { MessageList } from '../messages/MessageList.js'
import { MobileHeader } from './MobileHeader.js'
import { ContextStatusBar } from './ContextStatusBar.js'
import styles from './SessionView.module.css'

/** 会话页：标题栏（移动端为顶栏）+ 消息列表，输入框吸底 */
export const SessionView = ({
  session,
  streaming,
  siderCollapsed,
}: {
  session: Session
  streaming: boolean
  siderCollapsed: boolean
}) => {
  const t = useTranslate()
  const breakpoint = useLayoutBreakpoint()
  const isMobile = breakpoint === 'mobile'
  const isTablet = breakpoint === 'tablet'
  const title = session.title || t('untitledChat')
  return (
    <div className={styles.view}>
      {isMobile ? (
        <MobileHeader title={title} />
      ) : (
        <div className={styles.header}>
          {isTablet ? (
            <IconButton
              size="xl"
              tone="primary"
              icon={<IconMenuOutline20 />}
              aria-label={t('expandSiderbarButton')}
              data-testid="tablet-sider-open"
              onClick={openMobileSider}
            />
          ) : null}
          <div
            className={clsx(
              styles.title,
              siderCollapsed && breakpoint === 'desktop' && styles.withCollapsedSider
            )}
          >
            {title}
          </div>
        </div>
      )}
      <MessageList
        session={session}
        streaming={streaming}
        footer={
          <div className={styles.inputContainer}>
            <ChatInput sessionId={session.id} />
            <ContextStatusBar session={session} />
          </div>
        }
      />
    </div>
  )
}
