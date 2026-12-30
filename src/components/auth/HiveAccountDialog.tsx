import { useEffect, useState } from 'react'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { useTranslate } from '../../i18n/index.js'
import { HIVE_ENABLED, logoutHive, startHiveOidcLogin } from '../../services/hive.js'
import { reloadRuntimeConfig, useRuntimeConfig } from '../../services/config.js'
import { closeHiveAccount, formatBalance, openHiveLogin, useHiveAuthDialog } from './hiveAuthState.js'
import { openTradePanel } from '../trade/tradeUiState.js'
import { IdentityQrBlock } from '../dm/IdentityQr.js'
import styles from './HiveAuth.module.css'

/** 登录者账户与专属 Magpie Key 状态弹窗（含退出登录/切换账号）。 */
export const HiveAccountDialog = () => {
  const t = useTranslate()
  const open = useHiveAuthDialog((state) => state.accountOpen)
  const account = useRuntimeConfig((state) => state.hiveAccount)
  const key = useRuntimeConfig((state) => state.hiveKey)
  const keyError = useRuntimeConfig((state) => state.hiveKeyError)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) {
      setBusy(false)
      setError(null)
    }
  }, [open])

  if (!open) {
    return null
  }

  const close = () => {
    if (busy) {
      return
    }
    setError(null)
    closeHiveAccount()
  }

  const logout = async () => {
    if (busy) {
      return
    }
    setBusy(true)
    setError(null)
    try {
      await logoutHive()
      closeHiveAccount()
      await reloadRuntimeConfig()
    } finally {
      setBusy(false)
    }
  }

  const relogin = async () => {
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
      // 先清本地 chat 会话（服务端撤销尽力而为），再整页跳转 Hive OIDC 重新登录。
      await logoutHive()
      await startHiveOidcLogin()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(false)
      await reloadRuntimeConfig()
    }
  }

  return (
    <Modal
      title={t('hiveAccountTitle')}
      closable
      onClose={close}
      className={styles.dialog}
      footer={
        <div className={styles.actions}>
          {account ? (
            <Button
              variant="outlined"
              data-testid="account-open-trade-panel"
              disabled={busy}
              onClick={() => {
                closeHiveAccount()
                openTradePanel()
              }}
            >
              {t('tradePanelEntry')}
            </Button>
          ) : null}
          {account ? (
            <Button variant="dangerOutlined" disabled={busy} onClick={() => void relogin()}>
              {busy ? t('hiveLoggingIn') : t('hiveReloginAction')}
            </Button>
          ) : null}
          {account ? (
            <Button variant="outlined" disabled={busy} onClick={() => void logout()}>
              {t('hiveLogoutAction')}
            </Button>
          ) : (
            <Button
              variant="outlined"
              disabled={busy}
              onClick={() => {
                close()
                openHiveLogin()
              }}
            >
              {t('hiveLoginAction')}
            </Button>
          )}
        </div>
      }
    >
      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
      {!HIVE_ENABLED ? (
        <p className={styles.error} role="alert">
          {t('hiveOidcUnavailable')}
        </p>
      ) : null}
      {account ? (
        <div className={styles.details}>
          <div className={styles.row}>
            <span className={styles.label}>{t('hiveAccountName')}</span>
            <span className={styles.value}>{account.displayName || account.username}</span>
          </div>
          <div className={styles.row}>
            <span className={styles.label}>{t('hiveAccountUsername')}</span>
            <span className={styles.value}>{account.username}</span>
          </div>
          {key?.bound ? (
            <>
              <div className={styles.row}>
                <span className={styles.label}>{t('hiveKeyGroup')}</span>
                <span className={styles.value}>{key.groupName || key.groupKey || '—'}</span>
              </div>
              <div className={styles.row}>
                <span className={styles.label}>{t('hiveKeyBalance')}</span>
                <span className={styles.value} data-testid="account-points">
                  {formatBalance(key.balanceCents ?? 0)}
                  {typeof key.concurrency === 'number' ? ` · ${t('hiveKeyConcurrency', { count: key.concurrency })}` : ''}
                </span>
              </div>
              <p className={styles.note}>{t('hiveKeyTopUpHint')}</p>
              <IdentityQrBlock accountId={account.id} />
            </>
          ) : (
            <>
              <p className={styles.error} role="alert">
                {keyError || t('hiveKeyNotBound')}
              </p>
              <IdentityQrBlock accountId={account.id} />
            </>
          )}
        </div>
      ) : (
        <p className={styles.lead}>{t('hiveNotLoggedIn')}</p>
      )}
    </Modal>
  )
}
