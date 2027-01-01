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

type BarcodeDetectorLike = {
  detect: (input: CanvasImageSource) => Promise<Array<{ rawValue?: string }>>
}
type BarcodeDetectorCtor = new (opts?: { formats?: string[] }) => BarcodeDetectorLike
type QrFrameDecoder = (video: HTMLVideoElement) => Promise<string | null> | string | null
type JsQrDecoder = (
  data: Uint8ClampedArray,
  width: number,
  height: number,
  options?: { inversionAttempts?: 'dontInvert' | 'onlyInvert' | 'attemptBoth' | 'invertFirst' }
) => { data: string } | null

/** jsqr 为 CJS（module.exports = jsQR，带 __esModule/default）；动态 import 的互操作按运行时形状取函数 */
const loadJsQr = async (): Promise<JsQrDecoder> => {
  const mod = await import('jsqr')
  const loaded = mod as unknown as { default?: unknown }
  const candidate = typeof mod === 'function' ? mod : loaded.default
  if (typeof candidate !== 'function') {
    throw new Error('jsqr decoder unavailable')
  }
  return candidate as JsQrDecoder
}

const SCAN_INTERVAL_MS = 300
/** 离屏 canvas 最大边长（像素）：限制 jsQR 单帧解码耗时，同时保留足够扫码分辨率 */
const SCAN_MAX_EDGE = 1024

const getBarcodeDetectorCtor = (): BarcodeDetectorCtor | null => {
  const ctor = (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector
  return typeof ctor === 'function' ? (ctor as BarcodeDetectorCtor) : null
}

const waitForVideoElement = async (
  ref: { current: HTMLVideoElement | null },
  attempts = 50
): Promise<HTMLVideoElement | null> => {
  for (let i = 0; i < attempts; i += 1) {
    if (ref.current) {
      return ref.current
    }
    await new Promise<void>((resolve) => window.setTimeout(resolve, 20))
  }
  return ref.current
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
  const [scanning, setScanning] = useState(false)
  const [scanError, setScanError] = useState<string | null>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const scanTimerRef = useRef<number | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const scanningRef = useRef(false)
  const decodingRef = useRef(false)
  const scanGenerationRef = useRef(0)

  /** 停止某条已被取消的扫码：只清理属于它的流/定时器，不得动新代际已接管的共享状态 */
  const releaseScan = (stream: MediaStream | null, timer: number | null) => {
    if (timer !== null) {
      window.clearInterval(timer)
    }
    if (stream) {
      for (const track of stream.getTracks()) {
        track.stop()
      }
      if (streamRef.current === stream) {
        streamRef.current = null
      }
    }
  }

  const stopScan = () => {
    scanGenerationRef.current += 1
    scanningRef.current = false
    decodingRef.current = false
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

  /** 摄像头扫码：通用能力只需 getUserMedia；优先 BarcodeDetector（若存在），否则按需加载 jsQR 解码 */
  const startScan = async () => {
    setScanError(null)
    const mediaDevices = navigator.mediaDevices
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
      setScanError(t('dmAddScanUnsupported'))
      return
    }
    // 重复点击/已在校验中：先停掉旧流与定时器，再以新 generation 启动
    stopScan()
    const generation = scanGenerationRef.current
    const isCurrent = () => scanGenerationRef.current === generation
    let stream: MediaStream | null = null
    let timer: number | null = null
    try {
      stream = await mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
      })
      // 打开摄像头期间弹窗被关闭/重新发起扫码：只释放本次流，不碰新代际状态
      if (!isCurrent()) {
        releaseScan(stream, null)
        return
      }
      streamRef.current = stream
      scanningRef.current = true
      setScanning(true)
      const video = await waitForVideoElement(videoRef)
      if (!isCurrent()) {
        releaseScan(stream, null)
        return
      }
      if (!video) {
        if (isCurrent()) {
          setScanError(t('dmAddScanFailed'))
          stopScan()
        }
        return
      }
      video.srcObject = stream
      video.muted = true
      await video.play()
      if (!isCurrent()) {
        releaseScan(stream, null)
        return
      }
      const DetectorCtor = getBarcodeDetectorCtor()
      let decoder: QrFrameDecoder
      if (DetectorCtor) {
        const detector = new DetectorCtor({ formats: ['qr_code'] })
        decoder = async (frame) => {
          const codes = await detector.detect(frame)
          return codes[0]?.rawValue ?? null
        }
      } else {
        // jsQR 仅扫码时动态加载（不进首屏/主包首载）
        const jsQR = await loadJsQr()
        const canvas = document.createElement('canvas')
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        decoder = (frame) => {
          if (!ctx) {
            return null
          }
          const width = frame.videoWidth
          const height = frame.videoHeight
          if (!width || !height) {
            return null
          }
          const scale = Math.min(1, SCAN_MAX_EDGE / Math.max(width, height))
          const targetW = Math.max(1, Math.round(width * scale))
          const targetH = Math.max(1, Math.round(height * scale))
          if (canvas.width !== targetW || canvas.height !== targetH) {
            canvas.width = targetW
            canvas.height = targetH
          }
          ctx.drawImage(frame, 0, 0, targetW, targetH)
          const imageData = ctx.getImageData(0, 0, targetW, targetH)
          const code = jsQR(imageData.data, targetW, targetH, { inversionAttempts: 'dontInvert' })
          return code?.data ?? null
        }
      }
      if (!isCurrent()) {
        releaseScan(stream, null)
        return
      }
      timer = window.setInterval(() => {
        if (
          scanGenerationRef.current !== generation ||
          !scanningRef.current ||
          decodingRef.current
        ) {
          return
        }
        const current = videoRef.current
        if (!current) {
          return
        }
        decodingRef.current = true
        void Promise.resolve()
          .then(() => decoder(current))
          .then((raw) => {
            if (raw && scanGenerationRef.current === generation) {
              setQrText(raw)
              stopScan()
              void addByQr(raw)
            }
          })
          .catch(() => {})
          .finally(() => {
            decodingRef.current = false
          })
      }, SCAN_INTERVAL_MS)
      scanTimerRef.current = timer
    } catch {
      // 只有当前代际才能报错/停止；过期的错误（如上一轮被拒绝的请求）静默丢弃
      if (isCurrent()) {
        setScanError(t('dmAddScanFailed'))
        stopScan()
      } else {
        releaseScan(stream, timer)
      }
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
                stopScan()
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
