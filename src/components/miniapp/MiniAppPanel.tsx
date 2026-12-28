import { useEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import { useTranslate } from '../../i18n/index.js'
import { useIsMobile } from '../../app/viewport.js'
import {
  attachMiniAppFrame,
  closeMiniApp,
  deleteMiniAppById,
  importMiniAppFile,
  loadMiniApps,
  markMiniAppLoaded,
  openMiniApp,
  reloadMiniApp,
  setMiniAppNotice,
  setMiniAppPanelOpen,
  useMiniApp,
} from '../../services/miniapp/host.js'
import { importMiniAppFromText } from '../../services/miniapp/storage.js'
import { MINI_APP_PRESETS, type MiniAppPreset } from '../../services/miniapp/presets.js'
import { IconCloseOutline16, IconLoadingOutline16, IconRefreshOutline16, IconUploadOutline14 } from '../base/icons.js'
import styles from './MiniAppPanel.module.css'

/** 右侧 HTML 小程序面板：导入/列表/沙箱运行（iframe srcdoc，opaque origin） */
export const MiniAppPanel = () => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const panelOpen = useMiniApp((state) => state.panelOpen)
  const activeId = useMiniApp((state) => state.activeId)
  const status = useMiniApp((state) => state.status)
  const record = useMiniApp((state) => state.record)
  const title = useMiniApp((state) => state.title)
  const actions = useMiniApp((state) => state.actions)

  useEffect(() => {
    if (panelOpen) {
      void loadMiniApps()
    }
  }, [panelOpen])

  if (!panelOpen) {
    return null
  }

  const closePanel = () => {
    setMiniAppPanelOpen(false)
    if (activeId) {
      closeMiniApp()
    }
  }

  return (
    <aside
      className={clsx(styles.panel, isMobile && styles.mobile)}
      aria-label={t('miniAppPanelTitle')}
      data-testid="miniapp-panel"
    >
      <div className={styles.header}>
        <span className={styles.headerTitle}>{t('miniAppPanelTitle')}</span>
        {activeId ? (
          <span className={styles.headerMeta} title={title || record?.name}>
            {title || record?.name}
            {actions.length > 0 ? ` · ${actions.length}` : ''}
          </span>
        ) : null}
        <div className={styles.headerActions}>
          {activeId ? (
            <>
              <button
                type="button"
                className={styles.iconButton}
                aria-label={t('miniAppReload')}
                title={t('miniAppReload')}
                onClick={() => void reloadMiniApp()}
              >
                <IconRefreshOutline16 />
              </button>
              <button
                type="button"
                className={styles.backButton}
                onClick={() => {
                  closeMiniApp()
                  void loadMiniApps()
                }}
              >
                {t('miniAppBackToList')}
              </button>
            </>
          ) : null}
          <button
            type="button"
            className={styles.iconButton}
            aria-label={t('close')}
            onClick={closePanel}
          >
            <IconCloseOutline16 />
          </button>
        </div>
      </div>
      {activeId ? (
        <MiniAppFrame key={`${activeId}-${status === 'loading' ? 'load' : 'run'}`} record={record} status={status} />
      ) : (
        <MiniAppList />
      )}
    </aside>
  )
}

/** 已打开的小程序：iframe sandbox="allow-scripts"（无 same-origin → opaque origin） */
const MiniAppFrame = ({
  record,
  status,
}: {
  record: ReturnType<typeof useMiniApp.getState>['record']
  status: ReturnType<typeof useMiniApp.getState>['status']
}) => {
  const t = useTranslate()
  const iframeRef = useRef<HTMLIFrameElement>(null)

  useEffect(() => {
    attachMiniAppFrame(iframeRef.current)
    return () => {
      attachMiniAppFrame(null)
    }
  }, [record?.id])

  if (!record) {
    return <div className={styles.empty}>{t('miniAppLoading')}</div>
  }
  return (
    <div className={styles.frameWrap}>
      <iframe
        ref={iframeRef}
        className={styles.frame}
        title={record.name}
        sandbox="allow-scripts"
        srcDoc={record.injectedHtml}
        onLoad={() => markMiniAppLoaded()}
        data-testid="miniapp-frame"
      />
      {status === 'loading' ? (
        <div className={styles.loadingOverlay} role="status">
          <IconLoadingOutline16 />
          <span>{t('miniAppLoading')}</span>
        </div>
      ) : null}
    </div>
  )
}

/** 小程序列表 + 预设 + 导入入口 */
const MiniAppList = () => {
  const t = useTranslate()
  const apps = useMiniApp((state) => state.apps)
  const loaded = useMiniApp((state) => state.loaded)
  const notice = useMiniApp((state) => state.notice)
  const inputRef = useRef<HTMLInputElement>(null)
  const [importing, setImporting] = useState(false)
  const [openingPreset, setOpeningPreset] = useState<string | null>(null)

  useEffect(() => {
    if (!loaded) {
      void loadMiniApps()
    }
    return () => setMiniAppNotice(null)
  }, [loaded])

  const onFiles = async (files: File[]) => {
    if (files.length === 0 || importing || openingPreset) {return}
    setImporting(true)
    for (const file of files) {
      const result = await importMiniAppFile(file)
      setMiniAppNotice({ text: result.message, error: !result.ok })
    }
    setImporting(false)
  }

  const onOpenPreset = async (preset: MiniAppPreset) => {
    if (importing || openingPreset) {return}
    setOpeningPreset(preset.id)
    try {
      const result = await importMiniAppFromText(preset.name, preset.html)
      if (!result.ok) {
        setMiniAppNotice({
          text: t('miniAppPresetFailed', { message: result.message }),
          error: true,
        })
        return
      }
      await loadMiniApps()
      await openMiniApp(result.record.id)
      setMiniAppNotice(null)
    } catch {
      setMiniAppNotice({
        text: t('miniAppPresetFailed', { message: t('unknownError') }),
        error: true,
      })
    } finally {
      setOpeningPreset(null)
    }
  }

  return (
    <div className={styles.list}>
      <section className={styles.presets} aria-label={t('miniAppPresetsTitle')} data-testid="miniapp-presets">
        <p className={styles.sectionTitle}>{t('miniAppPresetsTitle')}</p>
        <ul className={styles.apps}>
          {MINI_APP_PRESETS.map((preset) => {
            const busy = openingPreset === preset.id
            return (
              <li key={preset.id} className={styles.presetItem} data-testid={`miniapp-preset-${preset.id}`}>
                <div className={styles.appInfo}>
                  <div className={styles.appName}>{preset.name}</div>
                  <div className={styles.presetDescription}>{preset.description}</div>
                  <div className={styles.appMeta}>
                    {t('miniAppActionCount', { count: preset.actionCount })}
                  </div>
                </div>
                <div className={styles.appActions}>
                  <button
                    type="button"
                    className={styles.openButton}
                    disabled={importing || openingPreset !== null}
                    onClick={() => void onOpenPreset(preset)}
                  >
                    {busy ? <IconLoadingOutline16 /> : null}
                    {busy ? t('miniAppPresetOpening') : t('miniAppOpen')}
                  </button>
                </div>
              </li>
            )
          })}
        </ul>
      </section>
      <div className={styles.intro}>
        <p className={styles.introTitle}>{t('miniAppIntroTitle')}</p>
        <p className={styles.introText}>{t('miniAppIntroText')}</p>
        <button
          type="button"
          className={styles.importButton}
          disabled={importing || openingPreset !== null}
          onClick={() => inputRef.current?.click()}
        >
          {importing ? <IconLoadingOutline16 /> : <IconUploadOutline14 />}
          {t('miniAppImport')}
        </button>
        <input
          ref={inputRef}
          type="file"
          accept=".html,.htm,text/html"
          hidden
          onChange={(event) => {
            void onFiles(Array.from(event.target.files ?? []))
            event.target.value = ''
          }}
        />
        {notice ? (
          <div
            className={clsx(styles.notice, notice.error && styles.noticeError)}
            role={notice.error ? 'alert' : 'status'}
          >
            {notice.text}
          </div>
        ) : null}
      </div>
      <p className={styles.sectionTitle}>{t('miniAppMyAppsTitle')}</p>
      {apps.length === 0 ? (
        <div className={styles.empty}>{loaded ? t('miniAppEmpty') : t('miniAppLoading')}</div>
      ) : (
        <ul className={styles.apps}>
          {apps.map((app) => (
            <li key={app.id} className={styles.appItem}>
              <div className={styles.appInfo}>
                <div className={styles.appName}>{app.name}</div>
                <div className={styles.appMeta}>
                  {app.actions && app.actions.length > 0
                    ? t('miniAppActionCount', { count: app.actions.length })
                    : t('miniAppNoActions')}
                </div>
              </div>
              <div className={styles.appActions}>
                <button
                  type="button"
                  className={styles.openButton}
                  onClick={() => void openMiniApp(app.id)}
                >
                  {t('miniAppOpen')}
                </button>
                <button
                  type="button"
                  className={styles.iconButton}
                  aria-label={t('delete')}
                  title={t('delete')}
                  onClick={() => {
                    void deleteMiniAppById(app.id).then(() => {
                      setMiniAppNotice({ text: t('miniAppDeleted') })
                    })
                  }}
                >
                  <IconCloseOutline16 />
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
