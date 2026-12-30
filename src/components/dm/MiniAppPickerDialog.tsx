import { useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { listMiniApps, type MiniAppMeta } from '../../services/miniapp/storage.js'
import { Modal } from '../base/Modal.js'
import { closeMiniAppPicker, useDmUiState } from './dmUiState.js'
import styles from './Messages.module.css'

/** 发送小程序选择器：列出本地小程序，选中后回调 onPick(appId) */
export const MiniAppPickerDialog = ({
  onPick,
}: {
  onPick: (appId: string) => void
}) => {
  const t = useTranslate()
  const open = useDmUiState((state) => state.miniappPickerOpen)
  const [apps, setApps] = useState<MiniAppMeta[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) {
      setApps(null)
      setError(null)
      return
    }
    let cancelled = false
    listMiniApps()
      .then((list) => {
        if (!cancelled) {
          setApps(list)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err))
          setApps([])
        }
      })
    return () => {
      cancelled = true
    }
  }, [open])

  if (!open) {
    return null
  }

  const close = () => closeMiniAppPicker()

  return (
    <Modal
      title={t('dmMiniAppPickerTitle')}
      closable
      onClose={close}
      className={styles.pickerDialog}
    >
      {apps === null ? (
        <div className={styles.pickerState} data-testid="dm-miniapp-picker-loading">
          {t('dmMiniAppPickerLoading')}
        </div>
      ) : apps.length === 0 ? (
        <div className={styles.pickerState} data-testid="dm-miniapp-picker-empty">
          {error ? `${t('dmMiniAppPickerEmpty')}（${error}）` : t('dmMiniAppPickerEmpty')}
        </div>
      ) : (
        <div className={styles.pickerList} data-testid="dm-miniapp-picker-list">
          {apps.map((app) => (
            <button
              key={app.id}
              type="button"
              className={styles.pickerItem}
              data-testid="dm-miniapp-picker-item"
              data-app-id={app.id}
              onClick={() => {
                close()
                onPick(app.id)
              }}
            >
              <span className={styles.pickerName}>{app.name}</span>
              {app.description ? <span className={styles.pickerDesc}>{app.description}</span> : null}
            </button>
          ))}
        </div>
      )}
    </Modal>
  )
}
