import { useEffect, useMemo, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { copyText } from '../../utils/clipboard.js'
import { getOwnContactCard, type OwnContactCard } from '../../services/dm/index.js'
import { openSetPassword, openUnlock, useTradeStore } from '../../services/trade/store.js'
import { Button } from '../base/Button.js'
import { showToast } from '../base/toastState.js'
import { renderQrSvg, splitContactQrPayload } from './contactQr.js'
import styles from './IdentityQr.module.css'

/**
 * 账户弹窗「我的身份二维码」区块：
 * - 已解锁/已注册：本地渲染身份二维码（载荷过大时按多段展示，可翻页）；
 * - 未注册（未设置/未解锁交易密码）：提示先设置交易密码（可一键打开设置/解锁对话框）；
 * - 复制账号 ID。
 */
export const IdentityQrBlock = ({ accountId }: { accountId: string }) => {
  const t = useTranslate()
  const unlocked = useTradeStore((state) => state.unlocked)
  const keyFingerprint = useTradeStore((state) => state.keyFingerprint)
  const [card, setCard] = useState<OwnContactCard | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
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

  const frames = useMemo(() => {
    if (!card?.payload) {
      return []
    }
    return splitContactQrPayload(card.payload)
  }, [card?.payload])

  const frameSvg = useMemo(() => {
    const frame = frames[partIndex] ?? frames[0]
    if (!frame) {
      return ''
    }
    try {
      return renderQrSvg(frame)
    } catch {
      return ''
    }
  }, [frames, partIndex])

  const payloadText = card?.payload ?? ''

  const copyId = async () => {
    if (await copyText(accountId)) {
      showToast(t('copied'))
    } else {
      showToast(t('copyFailed'))
    }
  }

  const registered = card?.registered === true && frames.length > 0 && frameSvg !== ''
  const notRegistered =
    card !== null && (!card.registered || card.payload === undefined || frames.length === 0)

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
      ) : registered ? (
        <>
          <div className={styles.qrBox} data-testid="account-qr">
            <div
              className={styles.qrSvg}
              data-testid="account-qr-svg"
              data-payload-length={payloadText.length}
              data-part-index={partIndex}
              data-part-total={frames.length}
              // 仅展示本地生成的 SVG（qrcode-generator 输出，无用户文本注入）
              dangerouslySetInnerHTML={{ __html: frameSvg }}
            />
          </div>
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
          {card?.keyFingerprint ? (
            <p className={styles.fingerprint} data-testid="account-key-fingerprint">
              {card.keyFingerprint}
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  )
}
