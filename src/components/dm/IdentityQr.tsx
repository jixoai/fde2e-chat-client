import { useEffect, useMemo, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { copyText } from '../../utils/clipboard.js'
import { getOwnContactCard, type OwnContactCard } from '../../services/dm/index.js'
import { Button } from '../base/Button.js'
import { showToast } from '../base/toastState.js'
import { renderQrSvg } from './contactQr.js'
import styles from './IdentityQr.module.css'

/**
 * 账户弹窗「我的身份二维码」区块（零存储通讯 v1）：
 * - 二维码/名片只含账号链接 `<origin>/#/add?u=<username>`（不含任何公钥、不依赖密钥注册/交易密码）；
 * - 展示 username 与链接（均可复制）。
 */
export const IdentityQrBlock = ({ accountId }: { accountId: string }) => {
  const t = useTranslate()
  const [card, setCard] = useState<OwnContactCard | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    setBusy(true)
    setError(null)
    getOwnContactCard()
      .then((result) => {
        if (!cancelled) {
          setCard(result)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err))
        }
      })
      .finally(() => {
        if (!cancelled) {
          setBusy(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [accountId])

  const link = card?.link ?? ''
  const username = card?.username ?? ''
  const svg = useMemo(() => {
    if (!link) {
      return ''
    }
    try {
      return renderQrSvg(link, 'M')
    } catch {
      return ''
    }
  }, [link])

  const copyId = async () => {
    if (await copyText(accountId)) {
      showToast(t('copied'))
    } else {
      showToast(t('copyFailed'))
    }
  }

  const copyLink = async () => {
    if (!link) {
      return
    }
    if (await copyText(link)) {
      showToast(t('copied'))
    } else {
      showToast(t('copyFailed'))
    }
  }

  const ready = card?.registered === true && link !== '' && svg !== ''

  return (
    <div className={styles.block} data-testid="account-my-qr">
      <div className={styles.headerRow}>
        <span className={styles.title}>{t('dmMyQrTitle')}</span>
        <Button
          size="s"
          variant="outlined"
          data-testid="account-copy-id"
          onClick={() => void copyId()}
        >
          {t('dmCopyId')}
        </Button>
      </div>
      <div className={styles.idRow}>
        <span className={styles.idLabel}>{t('dmContactIdLabel')}</span>
        <span className={styles.idValue} data-testid="account-id">
          {accountId}
        </span>
      </div>

      {error ? (
        <p className={styles.error} role="alert" data-testid="account-qr-error">
          {t('dmMyQrError', { message: error })}
        </p>
      ) : busy && !card ? (
        <p className={styles.notice} data-testid="account-qr-loading">
          {t('dmMyQrLoading')}
        </p>
      ) : ready ? (
        <>
          <div className={styles.qrBox} data-testid="account-qr">
            <div
              className={styles.qrSvg}
              data-testid="account-qr-svg"
              data-qr-mode="account-link"
              data-payload-length={link.length}
              // 仅展示本地生成的 SVG（qrcode-generator 输出，无用户文本注入）
              dangerouslySetInnerHTML={{ __html: svg }}
            />
          </div>
          <div className={styles.metaRows}>
            <div className={styles.metaRow}>
              <span className={styles.metaLabel}>{t('dmContactUsernameLabel')}</span>
              <span className={styles.metaValue} data-testid="account-qr-username">
                {username}
              </span>
            </div>
            <div className={styles.metaRow}>
              <span className={styles.metaLabel}>{t('dmMyQrLinkLabel')}</span>
              <span className={styles.metaValueRow}>
                <span
                  className={`${styles.metaValue} ${styles.mono}`}
                  data-testid="account-qr-link"
                  data-payload-length={link.length}
                >
                  {link}
                </span>
                <Button
                  size="s"
                  variant="outlined"
                  data-testid="account-copy-link"
                  onClick={() => void copyLink()}
                >
                  {t('copy')}
                </Button>
              </span>
            </div>
          </div>
          <p className={styles.notice} data-testid="account-qr-hint">
            {t('dmMyQrLinkHint')}
          </p>
        </>
      ) : null}
    </div>
  )
}
