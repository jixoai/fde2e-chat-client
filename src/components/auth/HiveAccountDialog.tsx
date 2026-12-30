import { useEffect, useState } from 'react'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { useTranslate } from '../../i18n/index.js'
import {
  HIVE_ENABLED,
  createHiveRechargeOrder,
  getHiveToken,
  logoutHive,
  startHiveOidcLogin,
  type HiveRechargePack,
} from '../../services/hive.js'
import { refreshHiveMeta, reloadRuntimeConfig, useRuntimeConfig } from '../../services/config.js'
import { closeHiveAccount, formatBalance, openHiveLogin, useHiveAuthDialog } from './hiveAuthState.js'
import { openTradePanel } from '../trade/tradeUiState.js'
import { IdentityQrBlock } from '../dm/IdentityQr.js'
import styles from './HiveAuth.module.css'

/** 价格展示：分 → 元（去掉多余的 .00 尾零，保留两位小数以内）。 */
export const formatPriceYuan = (cents: number): string => {
  const value = cents / 100
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0$/, '')
}

const newRechargeIdempotencyKey = (): string => {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let hex = ''
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0')
  }
  return `chat-recharge-${hex}`
}

/** 登录者账户与专属 Magpie Key 状态弹窗（含退出登录/切换账号）。 */
export const HiveAccountDialog = () => {
  const t = useTranslate()
  const open = useHiveAuthDialog((state) => state.accountOpen)
  const account = useRuntimeConfig((state) => state.hiveAccount)
  const key = useRuntimeConfig((state) => state.hiveKey)
  const keyError = useRuntimeConfig((state) => state.hiveKeyError)
  const runtime = useRuntimeConfig((state) => state.hiveRuntime)
  const rechargeState = useRuntimeConfig((state) => state.hiveRecharge)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [rechargeOpen, setRechargeOpen] = useState(false)
  const [rechargePackId, setRechargePackId] = useState<string | null>(null)
  const [rechargeBusy, setRechargeBusy] = useState(false)
  const [rechargeError, setRechargeError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) {
      setBusy(false)
      setError(null)
      setRechargeOpen(false)
      setRechargePackId(null)
      setRechargeBusy(false)
      setRechargeError(null)
      return
    }
    // 打开账号弹窗时轻量刷新积分与充值配置（不重建 Key）
    void refreshHiveMeta()
  }, [open])

  if (!open) {
    return null
  }

  const recharge = rechargeState ?? runtime?.recharge ?? null
  const rechargeEnabled = Boolean(recharge?.enabled && (recharge?.packs?.length ?? 0) > 0)
  const rechargePacks: HiveRechargePack[] = rechargeEnabled ? (recharge?.packs ?? []) : []
  const selectedPackId = rechargePacks.some((pack) => pack.id === rechargePackId)
    ? rechargePackId
    : (rechargePacks[0]?.id ?? null)

  const startRecharge = async () => {
    const packId = selectedPackId
    if (!packId || rechargeBusy) {
      return
    }
    setRechargeBusy(true)
    setRechargeError(null)
    try {
      const order = await createHiveRechargeOrder(getHiveToken(), packId, newRechargeIdempotencyKey())
      if (!order.checkoutUrl) {
        throw new Error('充值订单缺少收银台链接')
      }
      window.location.assign(order.checkoutUrl)
    } catch (err) {
      setRechargeError(err instanceof Error ? err.message : String(err))
      setRechargeBusy(false)
    }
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
              {rechargeEnabled ? (
                <div className={styles.rechargeEntry}>
                  <Button
                    variant="outlined"
                    size="s"
                    data-testid="account-topup-open"
                    disabled={busy}
                    onClick={() => {
                      setRechargeError(null)
                      setRechargePackId(rechargePacks[0]?.id ?? null)
                      setRechargeOpen(true)
                    }}
                  >
                    {t('hiveRechargeOpen')}
                  </Button>
                </div>
              ) : null}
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
      {rechargeOpen ? (
        <Modal
          title={t('hiveRechargeTitle')}
          closable
          onClose={() => {
            if (!rechargeBusy) {
              setRechargeOpen(false)
            }
          }}
          className={styles.dialog}
          footer={
            <div className={styles.actions}>
              <Button variant="outlined" disabled={rechargeBusy} onClick={() => setRechargeOpen(false)}>
                {t('hiveRechargeClose')}
              </Button>
              <Button
                data-testid="account-topup-pay"
                disabled={rechargeBusy || !selectedPackId}
                onClick={() => void startRecharge()}
              >
                {rechargeBusy ? t('hiveRechargeCreating') : t('hiveRechargePay')}
              </Button>
            </div>
          }
        >
          <p className={styles.lead}>{t('hiveRechargeLead')}</p>
          {rechargeError ? (
            <p className={styles.error} role="alert" data-testid="account-topup-error">
              {rechargeError}
            </p>
          ) : null}
          <div className={styles.packList} role="radiogroup" aria-label={t('hiveRechargeTitle')}>
            {rechargePacks.map((pack) => {
              const checked = pack.id === selectedPackId
              return (
                <label key={pack.id} className={`${styles.pack} ${checked ? styles.packChecked : ''}`}>
                  <input
                    type="radio"
                    name="recharge-pack"
                    value={pack.id}
                    checked={checked}
                    disabled={rechargeBusy}
                    onChange={() => setRechargePackId(pack.id)}
                    data-testid={`account-topup-pack-${pack.id}`}
                  />
                  <span className={styles.packTitle}>{pack.title}</span>
                  <span className={styles.packMeta}>
                    {t('hiveRechargePackMeta', { credits: pack.creditsCents, price: formatPriceYuan(pack.priceCents) })}
                  </span>
                </label>
              )
            })}
          </div>
        </Modal>
      ) : null}
    </Modal>
  )
}
