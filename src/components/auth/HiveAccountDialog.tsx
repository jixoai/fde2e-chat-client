import { useEffect, useRef, useState } from 'react'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { useTranslate } from '../../i18n/index.js'
import {
  HIVE_ENABLED,
  createHiveRechargeOrder,
  getHiveToken,
  isAllowedCheckoutUrl,
  logoutHive,
  rememberRechargeBaseline,
  startHiveOidcLogin,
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
  // 同一积分包选品期间复用同一幂等键：超时/网络错误后重试落到同一 PAY 订单，不会重复下单。
  const rechargeIdemRef = useRef<{ packId: string; key: string } | null>(null)
  // 在途下单请求序号：账号切换/关闭后忽略迟到的结果，避免旧请求回写弹窗状态。
  const rechargeSeqRef = useRef(0)

  useEffect(() => {
    if (!open) {
      // 关闭账号弹窗即作废在途下单（迟到的 resolve 不得再跳转收银台/回写状态）。
      rechargeSeqRef.current += 1
      setBusy(false)
      setError(null)
      setRechargeOpen(false)
      setRechargePackId(null)
      setRechargeBusy(false)
      setRechargeError(null)
      rechargeIdemRef.current = null
      return
    }
    // 打开账号弹窗时轻量刷新积分与充值配置（不重建 Key）
    void refreshHiveMeta()
  }, [open])

  // 账号/会话变化（退出、401 清会话、切换账号）时关闭内层充值弹窗，避免外层「未登录」仍显示积分包。
  const accountKey = account?.id ?? ''
  useEffect(() => {
    rechargeSeqRef.current += 1
    setRechargeOpen(false)
    setRechargePackId(null)
    setRechargeBusy(false)
    setRechargeError(null)
    rechargeIdemRef.current = null
  }, [accountKey])

  if (!open) {
    return null
  }

  const recharge = rechargeState ?? runtime?.recharge ?? null
  const rechargePacks = recharge?.enabled ? (recharge.packs ?? []) : []
  const rechargeConfigured = Boolean(recharge?.enabled)
  const rechargeEnabled = rechargeConfigured && rechargePacks.length > 0
  const rechargeShowOpen = Boolean(account && key?.bound && rechargeEnabled)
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
    const seq = ++rechargeSeqRef.current
    try {
      if (!rechargeIdemRef.current || rechargeIdemRef.current.packId !== packId) {
        rechargeIdemRef.current = { packId, key: newRechargeIdempotencyKey() }
      }
      const order = await createHiveRechargeOrder(getHiveToken(), packId, rechargeIdemRef.current.key)
      if (seq !== rechargeSeqRef.current) {
        return
      }
      if (!order.checkoutUrl || !isAllowedCheckoutUrl(order.checkoutUrl)) {
        throw new Error('充值订单的收银台链接无效')
      }
      // 跳转前记下当前积分：回跳后作为「是否已到账」基线（重载可能已取到新余额）。
      rememberRechargeBaseline(useRuntimeConfig.getState().hiveKey?.balanceCents)
      window.location.assign(order.checkoutUrl)
    } catch (err) {
      if (seq !== rechargeSeqRef.current) {
        return
      }
      setRechargeError(err instanceof Error ? err.message : String(err))
      setRechargeBusy(false)
    }
  }

  const close = () => {
    if (busy) {
      return
    }
    rechargeSeqRef.current += 1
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
              {rechargeShowOpen ? (
                <div className={styles.rechargeEntry}>
                  <Button
                    variant="outlined"
                    size="s"
                    data-testid="account-topup-open"
                    disabled={busy}
                    onClick={() => {
                      setRechargeError(null)
                      setRechargePackId(rechargePacks[0]?.id ?? null)
                      rechargeIdemRef.current = null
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
      {rechargeOpen && account && key?.bound ? (
        <Modal
          title={t('hiveRechargeTitle')}
          closable
          onClose={() => {
            if (!rechargeBusy) {
              rechargeSeqRef.current += 1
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
          {!rechargeConfigured ? (
            <p className={styles.lead} data-testid="account-topup-unavailable">
              {t('hiveRechargeUnavailable')}
            </p>
          ) : rechargePacks.length === 0 ? (
            <p className={styles.lead} data-testid="account-topup-empty">
              {t('hiveRechargeEmptyPacks')}
            </p>
          ) : (
            <>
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
            </>
          )}
        </Modal>
      ) : null}
    </Modal>
  )
}
