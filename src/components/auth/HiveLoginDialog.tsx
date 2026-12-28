import { useState } from 'react'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { useTranslate } from '../../i18n/index.js'
import { HIVE_API_ORIGIN, loginHive } from '../../services/hive.js'
import { reloadRuntimeConfig } from '../../services/config.js'
import { closeHiveLogin, useHiveAuthDialog } from './hiveAuthState.js'
import styles from './HiveAuth.module.css'

/** Hive 账号登录弹窗：换取 chat 站点专用 Bearer 会话，随后自动绑定/取回专属 Magpie Key。 */
export const HiveLoginDialog = () => {
  const t = useTranslate()
  const open = useHiveAuthDialog((state) => state.loginOpen)
  const [identifier, setIdentifier] = useState('')
  const [password, setPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  if (!open) {
    return null
  }

  const close = () => {
    if (submitting) {
      return
    }
    setIdentifier('')
    setPassword('')
    setError(null)
    closeHiveLogin()
  }

  const submit = async () => {
    if (submitting) {
      return
    }
    const id = identifier.trim()
    if (!id || !password) {
      setError(t('hiveLoginRequired'))
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      await loginHive(id, password)
      setIdentifier('')
      setPassword('')
      closeHiveLogin()
      await reloadRuntimeConfig()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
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
        <label className={styles.field}>
          <span className={styles.label}>{t('hiveLoginIdentifierLabel')}</span>
          <input
            className={styles.input}
            type="text"
            value={identifier}
            placeholder={t('hiveLoginIdentifierPlaceholder')}
            autoComplete="username"
            spellCheck={false}
            autoFocus
            disabled={submitting}
            onChange={(event) => setIdentifier(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                void submit()
              }
            }}
          />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>{t('hiveLoginPasswordLabel')}</span>
          <input
            className={styles.input}
            type="password"
            value={password}
            placeholder={t('hiveLoginPasswordPlaceholder')}
            autoComplete="current-password"
            disabled={submitting}
            onChange={(event) => setPassword(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                void submit()
              }
            }}
          />
        </label>
        {error ? (
          <div className={styles.error} role="alert">
            {error}
          </div>
        ) : null}
        <p className={styles.note}>
          {t('hiveLoginAccountHint')}{' '}
          <a className={styles.link} href={`${HIVE_API_ORIGIN || 'https://hive.fde2e.com'}/login`} target="_blank" rel="noreferrer">
            hive.fde2e.com
          </a>
        </p>
      </div>
    </Modal>
  )
}
