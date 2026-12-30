import clsx from 'clsx'
import { useEffect, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { addContact, type DmContact } from '../../services/dm/index.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { showToast } from '../base/toastState.js'
import { dmAddErrorText } from './dmFormat.js'
import { closeAddContact, useDmUiState } from './dmUiState.js'
import { parseAccountLink } from './contactQr.js'
import styles from './Messages.module.css'

type AddTab = 'qr' | 'id'

const isBarcodeDetectorAvailable = (): boolean =>
  typeof window !== 'undefined' &&
  typeof (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector === 'function'

/** 添加联系人弹窗：粘贴身份二维码内容 / 输入账号 ID 或用户名（可选摄像头扫码） */
export const AddContactDialog = () => {
  const t = useTranslate()
  const open = useDmUiState((state) => state.addContactOpen)
  const [tab, setTab] = useState<AddTab>('qr')
  const [qrText, setQrText] = useState('')
  const [idText, setIdText] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [scanError, setScanError] = useState<string | null>(null)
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
      setBusy(false)
      setScanError(null)
      stopScan()
    }
  }, [open])

  useEffect(() => stopScan, [])

  if (!open) {
    return null
  }

  const showError = (err: unknown) => {
    setError(dmAddErrorText(err, idText.trim() || qrText.trim()))
  }

  const finishAdded = (contact: DmContact) => {
    setError(null)
    showToast(t('dmAddSuccess', { name: contact.displayName || contact.username }))
    closeAddContact()
  }

  /** 账号链接扫码/粘贴：解析 `<origin>/#/add?u=<username>` → username → 在线握手 */
  const addByQr = async (text: string) => {
    if (busy) {
      return
    }
    const trimmed = text.trim()
    if (!trimmed) {
      setError(t('dmAddQrEmpty'))
      return
    }
    const username = parseAccountLink(trimmed)
    if (!username) {
      setError(t('dmAddQrInvalid'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      const contact = await addContact({ username })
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
      // 也允许粘贴账号链接到用户名输入框
      const linkUsername = parseAccountLink(trimmed)
      const username = linkUsername ?? trimmed.replace(/^@/, '')
      const contact = await addContact({ username })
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
