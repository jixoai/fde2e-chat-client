import { useEffect, useState } from 'react'
import { Button } from '../base/Button.js'
import { useTranslate } from '../../i18n/index.js'
import { reloadRuntimeConfig, useRuntimeConfig } from '../../services/config.js'
import { HIVE_API_ORIGIN, HIVE_ENABLED, logoutHive, startHiveOidcLogin } from '../../services/hive.js'
import styles from './HiveAuth.module.css'

/**
 * 未登录 Hive 或专属 Key 绑定失败时，欢迎页中的引导面板（替代输入框）。
 * 登录按钮走统一的 Hive OIDC 跳转流程；已登录但 Key 不可用时先清本地 chat 会话再重新登录。
 */
export const HiveLoginGate = () => {
  const t = useTranslate()
  const account = useRuntimeConfig((state) => state.hiveAccount)
  const keyError = useRuntimeConfig((state) => state.hiveKeyError)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setBusy(false)
  }, [account])

  const goLogin = async () => {
    if (busy) {
      return
    }
    if (!HIVE_ENABLED) {
      setError(t('hiveOidcUnavailable'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      // 已登录但专属 Key 不可用时先清本地 chat 会话（服务端撤销尽力而为），再整页跳转 OIDC 重新登录。
      if (account) {
        await logoutHive()
      }
      await startHiveOidcLogin()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(false)
      if (account) {
        await reloadRuntimeConfig()
      }
    }
  }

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
      {!HIVE_ENABLED ? (
        <p className={styles.error} role="alert">
          {t('hiveOidcUnavailable')}
        </p>
      ) : null}
      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
      <div className={styles.gateActions}>
        <Button disabled={busy} onClick={() => void goLogin()}>
          {busy
            ? t('hiveLoggingIn')
            : account
              ? t('hiveReloginAction')
              : t('hiveLoginAction')}
        </Button>
        {HIVE_ENABLED ? (
          <a
            className={styles.link}
            href={`${HIVE_API_ORIGIN || 'https://hive.fde2e.com'}/login`}
            target="_blank"
            rel="noreferrer"
          >
            {t('hiveOpenConsole')}
          </a>
        ) : null}
      </div>
    </div>
  )
}
