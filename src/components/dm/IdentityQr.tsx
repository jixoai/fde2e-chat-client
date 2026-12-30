import { useEffect, useMemo, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { copyText } from '../../utils/clipboard.js'
import { getOwnContactCard, type OwnContactCard } from '../../services/dm/index.js'
import { openSetPassword, openUnlock, useTradeStore } from '../../services/trade/store.js'
import { Button } from '../base/Button.js'
import { showToast } from '../base/toastState.js'
import {
  encodeCompactContactLink,
  renderQrSvg,
  splitContactQrPayload,
} from './contactQr.js'
import styles from './IdentityQr.module.css'

/**
 * 账户弹窗「我的身份二维码」区块：
 * - 已解锁/已注册：默认展示**单张紧凑二维码**（`fde2e-contact-link`，仅 accountId/username/
 *   keyFingerprint；公钥由对方从 Hive 公钥目录取回并用指纹校验），高容错单码即可扫码；
 *   下方显示账号 ID + 公钥指纹（均可复制）；
 * - 完整载荷（约 4.4KB，含两把抗量子公钥）仅作为离线兜底，折叠在「完整载荷（离线）」里，
 *   默认不展示多段分页大图；
 * - 未注册（未设置/未解锁交易密码）：提示先设置交易密码（可一键打开设置/解锁对话框）。
 */
export const IdentityQrBlock = ({ accountId }: { accountId: string }) => {
  const t = useTranslate()
  const unlocked = useTradeStore((state) => state.unlocked)
  const keyFingerprint = useTradeStore((state) => state.keyFingerprint)
  const [card, setCard] = useState<OwnContactCard | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [offlineOpen, setOfflineOpen] = useState(false)
  const [partIndex, setPartIndex] = useState(0)

  // 重新加载：解锁状态或指纹变化时刷新（keyring 公钥 → 载荷）
  useEffect(() => {
    let cancelled = false
    setBusy(true)
    setError(null)
    getOwnContactCard()
      .then((result) => {
        if (!cancelled) {
          setCard(result)
          setOfflineOpen(false)
          setPartIndex(0)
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
  }, [unlocked, keyFingerprint, accountId])

  const registered =
    card?.registered === true &&
    Boolean(card.keyFingerprint) &&
    Boolean(card.payload) &&
    Boolean(card.username)

  // 紧凑载荷：单张 QR（高容错 M），内容仅 accountId/username/keyFingerprint
  const compactPayload = useMemo(() => {
    if (!registered || !card?.keyFingerprint || !card.username) {
      return ''
    }
    return encodeCompactContactLink({
      accountId,
      username: card.username,
      keyFingerprint: card.keyFingerprint,
    })
  }, [registered, card, accountId])

  const compactSvg = useMemo(() => {
    if (!compactPayload) {
      return ''
    }
    try {
      return renderQrSvg(compactPayload, 'M')
    } catch {
      return ''
    }
  }, [compactPayload])

  // 离线兜底：完整载荷（含两把公钥）分帧
  const frames = useMemo(() => {
    if (!card?.payload) {
      return []
    }
    return splitContactQrPayload(card.payload)
  }, [card?.payload])

  const frameSvg = useMemo(() => {
    if (!offlineOpen) {
      return ''
    }
    const frame = frames[partIndex] ?? frames[0]
    if (!frame) {
      return ''
    }
    try {
      return renderQrSvg(frame)
    } catch {
      return ''
    }
  }, [frames, partIndex, offlineOpen])

  const copyId = async () => {
    if (await copyText(accountId)) {
      showToast(t('copied'))
    } else {
      showToast(t('copyFailed'))
    }
  }

  const copyFingerprint = async () => {
    if (!card?.keyFingerprint) {
      return
    }
    if (await copyText(card.keyFingerprint)) {
      showToast(t('copied'))
    } else {
      showToast(t('copyFailed'))
    }
  }

  const copyFullPayload = async () => {
    if (!card?.payload) {
      return
    }
    if (await copyText(card.payload)) {
      showToast(t('copied'))
    } else {
      showToast(t('copyFailed'))
    }
  }

  const hasCompactQr = registered && compactPayload !== '' && compactSvg !== ''
  const notRegistered = card !== null && !hasCompactQr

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
      ) : notRegistered ? (
        <div className={styles.notRegistered} data-testid="account-qr-not-registered">
          <p className={styles.notice}>{t('dmMyQrNotRegistered')}</p>
          <Button
            size="s"
            data-testid="account-qr-go-set"
            onClick={() => {
              if (unlocked) {
                openUnlock({ reason: '收发加密消息需要输入交易密码解锁' })
              } else {
                openSetPassword('设置交易密码后即可生成身份二维码')
              }
            }}
          >
            {t('dmMyQrGoSet')}
          </Button>
        </div>
      ) : hasCompactQr ? (
        <>
          <div className={styles.qrBox} data-testid="account-qr">
            <div
              className={styles.qrSvg}
              data-testid="account-qr-svg"
              data-qr-mode="compact"
              data-payload-length={compactPayload.length}
              // 仅展示本地生成的 SVG（qrcode-generator 输出，无用户文本注入）
              dangerouslySetInnerHTML={{ __html: compactSvg }}
            />
          </div>
          <div className={styles.metaRows}>
            <div className={styles.metaRow}>
              <span className={styles.metaLabel}>{t('dmContactUsernameLabel')}</span>
              <span className={styles.metaValue}>{card?.username}</span>
            </div>
            <div className={styles.metaRow}>
              <span className={styles.metaLabel}>{t('dmMyQrFingerprintLabel')}</span>
              <span className={styles.metaValueRow}>
                <span
                  className={`${styles.metaValue} ${styles.mono}`}
                  data-testid="account-key-fingerprint"
                >
                  {card?.keyFingerprint}
                </span>
                <Button
                  size="s"
                  variant="outlined"
                  data-testid="account-copy-fingerprint"
                  onClick={() => void copyFingerprint()}
                >
                  {t('copy')}
                </Button>
              </span>
            </div>
          </div>

          <div className={styles.offlineSection}>
            <Button
              size="s"
              variant="outlined"
              data-testid="account-qr-offline-toggle"
              aria-expanded={offlineOpen}
              onClick={() => setOfflineOpen((value) => !value)}
            >
              {offlineOpen ? t('dmMyQrOfflineHide') : t('dmMyQrOfflineShow')}
            </Button>
            {offlineOpen ? (
              <div className={styles.offlineBody} data-testid="account-qr-offline">
                <p className={styles.notice}>{t('dmMyQrOfflineHint')}</p>
                {frameSvg ? (
                  <div className={styles.qrBoxSmall} data-testid="account-qr-frame">
                    <div
                      className={`${styles.qrSvg} ${styles.qrSvgSmall}`}
                      data-testid="account-qr-frame-svg"
                      data-qr-mode="offline"
                      data-part-index={partIndex}
                      data-part-total={frames.length}
                      dangerouslySetInnerHTML={{ __html: frameSvg }}
                    />
                  </div>
                ) : null}
                {frames.length > 1 ? (
                  <div className={styles.pager} data-testid="account-qr-pager">
                    <Button
                      size="s"
                      variant="outlined"
                      disabled={partIndex <= 0}
                      data-testid="account-qr-prev"
                      onClick={() => setPartIndex((index) => Math.max(0, index - 1))}
                    >
                      {t('dmMyQrPrev')}
                    </Button>
                    <span className={styles.partLabel} data-testid="account-qr-part">
                      {t('dmMyQrPart', { index: partIndex + 1, total: frames.length })}
                    </span>
                    <Button
                      size="s"
                      variant="outlined"
                      disabled={partIndex >= frames.length - 1}
                      data-testid="account-qr-next"
                      onClick={() => setPartIndex((index) => Math.min(frames.length - 1, index + 1))}
                    >
                      {t('dmMyQrNext')}
                    </Button>
                  </div>
                ) : null}
                <Button
                  size="s"
                  variant="outlined"
                  data-testid="account-copy-full-payload"
                  onClick={() => void copyFullPayload()}
                >
                  {t('dmMyQrCopyOffline')}
                </Button>
              </div>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  )
}
