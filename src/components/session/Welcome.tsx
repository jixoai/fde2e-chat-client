import { useLayoutBreakpoint } from '../../app/viewport.js'
import { useTranslate } from '../../i18n/index.js'
import { IconButton } from '../base/IconButton.js'
import { IconMenuOutline20 } from '../base/icons.js'
import { openMobileSider } from '../sider/mobileSiderState.js'
import { useRuntimeConfig, HIVE_ENABLED } from '../../services/config.js'
import { HiveLoginGate } from '../auth/HiveLoginGate.js'
import { ChatInput } from '../chatInput/ChatInput.js'
import { MobileHeader } from './MobileHeader.js'
import styles from './Welcome.module.css'

/** 新对话：问候语 + 输入框（Hive 模式下未登录/未绑定时显示登录引导）。 */
export const Welcome = () => {
  const t = useTranslate()
  const breakpoint = useLayoutBreakpoint()
  const isMobile = breakpoint === 'mobile'
  const isTablet = breakpoint === 'tablet'
  const ready = useRuntimeConfig((state) => state.ready)
  const config = useRuntimeConfig((state) => state.config)
  // In Hive mode an unauthenticated/unbound visitor sees the Hive sign-in gate;
  // outside Hive (local development) the local key input stays available.
  const showHiveGate = HIVE_ENABLED && ready && !config
  return (
    <div className={styles.container}>
      {isMobile ? <MobileHeader /> : null}
      {isTablet ? (
        <div className={styles.tabletHeader}>
          <IconButton
            size="xl"
            tone="primary"
            icon={<IconMenuOutline20 />}
            aria-label={t('expandSiderbarButton')}
            data-testid="tablet-sider-open"
            onClick={openMobileSider}
          />
        </div>
      ) : null}
      <div className={styles.welcome}>
        <div className={styles.greeting}>{t('welcomeMessageChat250808')}</div>
        {showHiveGate ? <HiveLoginGate /> : <ChatInput sessionId={null} />}
        {isMobile ? <div className={styles.caveat}>{t('contentCaveat')}</div> : null}
      </div>
    </div>
  )
}
