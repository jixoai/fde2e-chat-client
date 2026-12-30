import clsx from 'clsx'
import { useEffect, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import {
  addContact,
  encodeContactQr,
  getMessageKey,
  parseContactQr,
  type DmContact,
} from '../../services/dm/index.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { showToast } from '../base/toastState.js'
import { dmAddErrorText } from './dmFormat.js'
import { closeAddContact, useDmUiState } from './dmUiState.js'
import {
  assembleContactQrFrames,
  parseCompactContactLink,
  parseContactQrFrame,
} from './contactQr.js'
import styles from './Messages.module.css'

type AddTab = 'qr' | 'id'

type QrFrameState = {
  fingerprint: string
  total: number
  gathered: Map<number, ReturnType<typeof parseContactQrFrame> & object>
}

const isBarcodeDetectorAvailable = (): boolean =>
  typeof window !== 'undefined' &&
  typeof (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector === 'function'

/** 加好友本地错误：紧凑载荷指纹与服务器公钥目录不一致（防中间人/过期密钥） */
class FingerprintMismatchError extends Error {
  readonly code = 'FINGERPRINT_MISMATCH'
  constructor() {
    super('二维码指纹与服务器上的公钥指纹不一致')
    this.name = 'FingerprintMismatchError'
  }
}

/** 添加联系人弹窗：粘贴身份二维码内容 / 输入账号 ID 或用户名（可选摄像头扫码） */
export const AddContactDialog = () => {
  const t = useTranslate()
  const open = useDmUiState((state) => state.addContactOpen)
  const [tab, setTab] = useState<AddTab>('qr')
  const [qrText, setQrText] = useState('')
  const [idText, setIdText] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [frameHint, setFrameHint] = useState<string | null>(null)
  const [scanning, setScanning] = useState(false)
  const [scanError, setScanError] = useState<string | null>(null)
  const framesRef = useRef<QrFrameState | null>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const scanTimerRef = useRef<number | null>(null)
  const streamRef = useRef<MediaStream | null>(null)

  const stopScan = () => {
    if (scanTimerRef.current !== null) {
      window.clearInterval(scanTimerRef.current)
      scanTimerRef.current = null
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop()
      }
      streamRef.current = null
    }
    setScanning(false)
  }

  useEffect(() => {
    if (!open) {
      setQrText('')
      setIdText('')
      setError(null)
      setFrameHint(null)
      setBusy(false)
      setScanError(null)
      framesRef.current = null
      stopScan()
    }
  }, [open])

  useEffect(() => stopScan, [])

  if (!open) {
    return null
  }

  const showError = (err: unknown) => {
    if (err instanceof FingerprintMismatchError) {
      setError(t('dmAddErrorFingerprintMismatch'))
      return
    }
    setError(dmAddErrorText(err, idText.trim() || qrText.trim()))
  }

  const finishAdded = (contact: DmContact) => {
    setError(null)
    setFrameHint(null)
    framesRef.current = null
    showToast(t('dmAddSuccess', { name: contact.displayName || contact.username }))
    closeAddContact()
  }

  /** 紧凑载荷（fde2e-contact-link）：从公钥目录取回公钥，校验指纹一致后组装完整 v1 载荷再添加 */
  const addByCompactLink = async (compactText: string): Promise<DmContact> => {
    const link = parseCompactContactLink(compactText)
    if (!link) {
      throw new Error('紧凑载荷不合法')
    }
    const entry = await getMessageKey(link.accountId)
    if (entry.keyFingerprint !== link.keyFingerprint) {
      throw new FingerprintMismatchError()
    }
    const fullCard = {
      v: 1 as const,
      kind: 'fde2e-contact' as const,
      accountId: entry.accountId || link.accountId,
      username: link.username || entry.username,
      publicKeyEnc: entry.kemPublicKey,
      publicKeySign: entry.signPublicKey,
      keyFingerprint: entry.keyFingerprint,
    }
    // 先按服务层同一规则校验完整载荷（指纹/公钥形状），再组装传给 addContact
    parseContactQr(fullCard)
    return addContact({ qr: encodeContactQr(fullCard) })
  }

  const addByQr = async (text: string) => {
    if (busy) {
      return
    }
    const trimmed = text.trim()
    if (!trimmed) {
      setError(t('dmAddQrEmpty'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      // 1) 紧凑载荷（单张二维码默认）：查公钥目录 + 指纹校验
      if (parseCompactContactLink(trimmed)) {
        const contact = await addByCompactLink(trimmed)
        finishAdded(contact)
        return
      }
      // 2) 离线兜底：分帧载荷累积重组为完整 v1 载荷
      const frame = parseContactQrFrame(trimmed)
      let payload = trimmed
      if (frame) {
        const state = framesRef.current
        if (!state || state.fingerprint !== frame.keyFingerprint || state.total !== frame.total) {
          framesRef.current = {
            fingerprint: frame.keyFingerprint,
            total: frame.total,
            gathered: new Map(),
          }
        }
        const current = framesRef.current
        if (current && !current.gathered.has(frame.index)) {
          current.gathered.set(frame.index, frame)
        }
        const gathered = current ? [...current.gathered.values()] : []
        if (gathered.length < frame.total) {
          setFrameHint(t('dmQrFrameHint', { count: gathered.length, total: frame.total }))
          return
        }
        const assembled = assembleContactQrFrames(gathered)
        if (!assembled) {
          setFrameHint(t('dmQrFrameMismatch'))
          framesRef.current = null
          return
        }
        payload = assembled
      }
      parseContactQr(payload)
      const contact = await addContact({ qr: payload })
      finishAdded(contact)
    } catch (err) {
      showError(err)
    } finally {
      setBusy(false)
    }
  }

  const addById = async () => {
    if (busy) {
      return
    }
    const trimmed = idText.trim()
    if (!trimmed) {
      setError(t('dmAddIdEmpty'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      const looksLikeAccountId = /^[A-Za-z0-9_-]{16,128}$/.test(trimmed) && !trimmed.startsWith('@')
      const contact = await addContact(
        looksLikeAccountId ? { accountId: trimmed } : { username: trimmed.replace(/^@/, '') }
      )
      finishAdded(contact)
    } catch (err) {
      showError(err)
    } finally {
      setBusy(false)
    }
  }

  const startScan = async () => {
    setScanError(null)
    const DetectorCtor = (window as unknown as { BarcodeDetector?: new (opts?: { formats?: string[] }) => { detect: (input: CanvasImageSource) => Promise<Array<{ rawValue?: string }>> } }).BarcodeDetector
    if (!isBarcodeDetectorAvailable() || !DetectorCtor || !navigator.mediaDevices?.getUserMedia) {
      setScanError(t('dmAddScanUnsupported'))
      return
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })
      streamRef.current = stream
      const video = videoRef.current
      if (!video) {
        stopScan()
        return
      }
      video.srcObject = stream
      await video.play()
      setScanning(true)
      const detector = new DetectorCtor({ formats: ['qr_code'] })
      scanTimerRef.current = window.setInterval(() => {
        if (!videoRef.current) {
          return
        }
        void detector
          .detect(videoRef.current)
          .then((codes) => {
            const raw = codes[0]?.rawValue
            if (raw) {
              setQrText(raw)
              stopScan()
              void addByQr(raw)
            }
          })
          .catch(() => {})
      }, 400)
    } catch {
      setScanError(t('dmAddScanFailed'))
      stopScan()
    }
  }

  const tabButtons: Array<{ key: AddTab; label: string }> = [
    { key: 'qr', label: t('dmAddQrTab') },
    { key: 'id', label: t('dmAddIdTab') },
  ]

  return (
    <Modal
      title={t('dmAddTitle')}
      closable
      onClose={() => {
        if (!busy) {
          stopScan()
          closeAddContact()
        }
      }}
      className={styles.addDialog}
      footer={
        <div className={styles.addFooter}>
          <Button
            variant="outlined"
            disabled={busy}
            data-testid="dm-add-cancel"
            onClick={() => {
              stopScan()
              closeAddContact()
            }}
          >
            {t('cancel')}
          </Button>
          {tab === 'qr' ? (
            <Button
              disabled={busy}
              data-testid="dm-add-qr-submit"
              onClick={() => void addByQr(qrText)}
            >
              {t('dmAddQrSubmit')}
            </Button>
          ) : (
            <Button
              disabled={busy}
              data-testid="dm-add-id-submit"
              onClick={() => void addById()}
            >
              {t('dmAddIdSubmit')}
            </Button>
          )}
        </div>
      }
    >
      <div className={styles.addBody}>
        <div className={styles.addTabs} role="tablist" aria-label={t('dmAddTitle')}>
          {tabButtons.map((item) => (
            <button
              key={item.key}
              type="button"
              role="tab"
              aria-selected={tab === item.key}
              className={clsx(styles.addTab, tab === item.key && styles.addTabActive)}
              data-testid={item.key === 'qr' ? "dm-add-tab-qr" : "dm-add-tab-id"}
              onClick={() => {
                setTab(item.key)
                setError(null)
                setFrameHint(null)
              }}
            >
              {item.label}
            </button>
          ))}
        </div>

        {tab === 'qr' ? (
          <>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>{t('dmAddQrLabel')}</span>
              <textarea
                className={styles.textarea}
                value={qrText}
                placeholder={t('dmAddQrPlaceholder')}
                data-testid="dm-add-qr-input"
                onChange={(event) => {
                  setQrText(event.target.value)
                  setError(null)
                }}
              />
            </label>
            {frameHint ? (
              <p className={styles.notice} data-testid="dm-add-qr-frame-hint">
                {frameHint}
              </p>
            ) : null}
            <div className={styles.scanRow}>
              <Button
                size="s"
                variant="outlined"
                disabled={busy}
                data-testid="dm-add-scan"
                onClick={() => void startScan()}
              >
                {t('dmAddScan')}
              </Button>
              {scanning ? (
                <Button size="s" variant="outlined" onClick={stopScan}>
                  {t('dmAddScanStop')}
                </Button>
              ) : null}
            </div>
            {scanning ? (
              <video
                ref={videoRef}
                className={styles.scanVideo}
                muted
                playsInline
                data-testid="dm-add-scan-video"
              />
            ) : null}
            {scanError ? (
              <p className={styles.error} role="alert" data-testid="dm-add-scan-error">
                {scanError}
              </p>
            ) : null}
          </>
        ) : (
          <label className={styles.field}>
            <span className={styles.fieldLabel}>{t('dmAddIdLabel')}</span>
            <input
              className={styles.input}
              type="text"
              value={idText}
              placeholder={t('dmAddIdPlaceholder')}
              data-testid="dm-add-id-input"
              autoComplete="off"
              onChange={(event) => {
                setIdText(event.target.value)
                setError(null)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  void addById()
                }
              }}
            />
          </label>
        )}

        {error ? (
          <p className={styles.error} role="alert" data-testid="dm-add-error">
            {error}
          </p>
        ) : null}
      </div>
    </Modal>
  )
}
