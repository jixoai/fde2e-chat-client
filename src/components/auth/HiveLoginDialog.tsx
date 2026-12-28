import { useState } from 'react'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { useTranslate } from '../../i18n/index.js'
import { HIVE_API_ORIGIN, HIVE_ENABLED, startHiveOidcLogin } from '../../services/hive.js'
import { closeHiveLogin, useHiveAuthDialog } from './hiveAuthState.js'
import styles from './HiveAuth.module.css'

/**
 * Hive 账号登录弹窗：确认后整页跳转 Hive OIDC 登录（PKCE），
 * 回调换取 chat 站点专用 Bearer 会话后自动绑定/取回专属 Magpie Key。
 */
export const HiveLoginDialog = () => {
  const t = useTranslate()
  const open = useHiveAuthDialog((state) => state.loginOpen)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (!open) {
    return null
  }

  const close = () => {
    if (submitting) {
      return
    }
    setError(null)
    closeHiveLogin()
  }

  const submit = async () => {
    if (submitting) {
      return
    }
    if (!HIVE_ENABLED) {
      setError(t('hiveOidcUnavailable'))
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      await startHiveOidcLogin()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setSubmitting(false)
    }
  }

  return (
    <Modal
      title={t('hiveLoginTitle')}
      closable
      onClose={close}
      className={styles.dialog}
      footer={
        <div className={styles.actions}>
          <Button variant="outlined" disabled={submitting} onClick={close}>
            {t('cancel')}
          </Button>
          <Button disabled={submitting} onClick={() => void submit()}>
            {submitting ? t('hiveLoggingIn') : t('hiveLoginAction')}
          </Button>
        </div>
      }
    >
      <div className={styles.form}>
        <p className={styles.lead}>{t('hiveLoginLead')}</p>
        {!HIVE_ENABLED ? (
          <div className={styles.error} role="alert">
            {t('hiveOidcUnavailable')}
          </div>
        ) : null}
        {error ? (
          <div className={styles.error} role="alert">
            {error}
          </div>
        ) : null}
        {HIVE_ENABLED ? (
          <p className={styles.note}>
            {t('hiveLoginAccountHint')}{' '}
            <a
              className={styles.link}
              href={`${HIVE_API_ORIGIN || 'https://hive.fde2e.com'}/login`}
              target="_blank"
              rel="noreferrer"
            >
              hive.fde2e.com
            </a>
          </p>
        ) : null}
      </div>
    </Modal>
  )
}
