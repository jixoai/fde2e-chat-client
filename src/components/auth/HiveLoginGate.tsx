import { Button } from '../base/Button.js'
import { useTranslate } from '../../i18n/index.js'
import { useRuntimeConfig } from '../../services/config.js'
import { HIVE_API_ORIGIN } from '../../services/hive.js'
import { openHiveLogin } from './hiveAuthState.js'
import styles from './HiveAuth.module.css'

/**
 * 未登录 Hive 或专属 Key 绑定失败时，欢迎页中的引导面板（替代输入框）。
 */
export const HiveLoginGate = () => {
  const t = useTranslate()
  const account = useRuntimeConfig((state) => state.hiveAccount)
  const keyError = useRuntimeConfig((state) => state.hiveKeyError)
  return (
    <div className={styles.gate}>
      <div className={styles.gateTitle}>
        {account ? t('hiveKeyGateTitle') : t('hiveLoginGateTitle')}
      </div>
      <p className={styles.lead}>
        {account
          ? keyError || t('hiveKeyGateLead')
          : t('hiveLoginGateLead')}
      </p>
      <div className={styles.gateActions}>
        <Button onClick={openHiveLogin}>
          {account ? t('hiveReloginAction') : t('hiveLoginAction')}
        </Button>
        <a
          className={styles.link}
          href={`${HIVE_API_ORIGIN || 'https://hive.fde2e.com'}/login`}
          target="_blank"
          rel="noreferrer"
        >
          {t('hiveOpenConsole')}
        </a>
      </div>
    </div>
  )
}
