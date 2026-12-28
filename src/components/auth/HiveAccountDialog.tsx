import { useState } from 'react'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { useTranslate } from '../../i18n/index.js'
import { logoutHive } from '../../services/hive.js'
import { reloadRuntimeConfig, useRuntimeConfig } from '../../services/config.js'
import { closeHiveAccount, formatBalance, openHiveLogin, useHiveAuthDialog } from './hiveAuthState.js'
import styles from './HiveAuth.module.css'

/** 登录者账户与专属 Magpie Key 状态弹窗（含退出登录）。 */
export const HiveAccountDialog = () => {
  const t = useTranslate()
  const open = useHiveAuthDialog((state) => state.accountOpen)
  const account = useRuntimeConfig((state) => state.hiveAccount)
  const key = useRuntimeConfig((state) => state.hiveKey)
  const keyError = useRuntimeConfig((state) => state.hiveKeyError)
  const [busy, setBusy] = useState(false)

  if (!open) {
    return null
  }

  const logout = async () => {
    if (busy) {
      return
    }
    setBusy(true)
    try {
      await logoutHive()
      closeHiveAccount()
      await reloadRuntimeConfig()
    } finally {
      setBusy(false)
    }
  }

  const relogin = () => {
    setBusy(true)
    void logoutHive()
      .then(() => reloadRuntimeConfig())
      .finally(() => {
        setBusy(false)
        closeHiveAccount()
        openHiveLogin()
      })
  }

  return (
    <Modal
      title={t('hiveAccountTitle')}
      closable
      onClose={closeHiveAccount}
      className={styles.dialog}
      footer={
        <div className={styles.actions}>
          {account ? (
            <Button variant="dangerOutlined" disabled={busy} onClick={relogin}>
              {t('hiveReloginAction')}
            </Button>
          ) : null}
          {account ? (
            <Button variant="outlined" disabled={busy} onClick={() => void logout()}>
              {t('hiveLogoutAction')}
            </Button>
          ) : (
            <Button variant="outlined" disabled={busy} onClick={() => { closeHiveAccount(); openHiveLogin() }}>
              {t('hiveLoginAction')}
            </Button>
          )}
        </div>
      }
    >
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
                <span className={styles.value}>
                  {formatBalance(key.balanceCents ?? 0)}
                  {typeof key.concurrency === 'number' ? ` · ${t('hiveKeyConcurrency', { count: key.concurrency })}` : ''}
                </span>
              </div>
              <div className={styles.row}>
                <span className={styles.label}>{t('hiveKeyMask')}</span>
                <span className={styles.valueMono}>{key.magpieKeyMasked || '—'}</span>
              </div>
              <p className={styles.note}>{t('hiveKeyTopUpHint')}</p>
            </>
          ) : (
            <p className={styles.error} role="alert">
              {keyError || t('hiveKeyNotBound')}
            </p>
          )}
        </div>
      ) : (
        <p className={styles.lead}>{t('hiveNotLoggedIn')}</p>
      )}
    </Modal>
  )
}
