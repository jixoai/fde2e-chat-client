/**
 * 小程序桌面（iOS/Android 主屏风格）：网格图标 + 名称、搜索、导入、内置 6 预设区、
 * 我的小程序区（点击图标运行；hover/长按菜单：编辑图标/编辑元数据/删除）、空/加载/错误状态。
 *
 * 与面板标题栏/Dock 共用 `<AppIcon>`；testid 保留 `miniapp-presets` / `miniapp-preset-<id>` /
 * `miniapp-app-item` / `miniapp-run-button` / `miniapp-edit-button` / `miniapp-edit-name` /
 * `miniapp-edit-description` / `miniapp-edit-save` / `miniapp-delete-button` / `miniapp-import` /
 * `miniapp-notice`。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import { useTranslate } from '../../i18n/index.js'
import {
  deleteMiniAppById,
  importMiniAppFile,
  loadMiniApps,
  runMiniAppInSession,
  setMiniAppNotice,
  syncInstanceRecord,
  useMiniApp,
  type MiniAppInstance,
} from '../../services/miniapp/host.js'
import {
  MINI_APP_PRESETS,
  loadPresetHtml,
  preloadAllPresets,
  type MiniAppPreset,
} from '../../services/miniapp/presets.js'
import {
  importMiniAppFromText,
  updateMiniAppMetadata,
  type MiniAppMeta,
  type MiniAppRecord,
} from '../../services/miniapp/storage.js'
import { AppIcon } from './AppIcon.js'
import { IconDesigner } from './IconDesigner.js'
import {
  IconEditOutline16,
  IconLoadingOutline16,
  IconSearchOutline16,
  IconUploadOutline14,
} from '../base/icons.js'
import styles from './MiniAppDesktop.module.css'

const EMPTY_INSTANCES: MiniAppInstance[] = []

/** 运行失败错误码 → 可读文案（上限错误读 i18n，其余用 host 返回的 message） */
const runErrorMessage = (
  code: string,
  message: string,
  t: (key: 'miniAppLimitReached') => string
): string => (code === 'MINIAPP_LIMIT_REACHED' ? t('miniAppLimitReached') : message || code)

export const MiniAppDesktop = ({
  activeSessionId,
  onRunInstance,
}: {
  activeSessionId: string | null
  /** 运行成功后回调（面板切到实例视图/选中） */
  onRunInstance?: (instanceId: string, sessionId: string) => void
}) => {
  const t = useTranslate()
  const apps = useMiniApp((state) => state.apps)
  const loaded = useMiniApp((state) => state.loaded)
  const loadError = useMiniApp((state) => state.loadError)
  const notice = useMiniApp((state) => state.notice)
  const instances = useMiniApp((state) =>
    activeSessionId ? state.instances[activeSessionId] : undefined
  ) ?? EMPTY_INSTANCES
  const inputRef = useRef<HTMLInputElement>(null)
  const [importing, setImporting] = useState(false)
  const [openingPreset, setOpeningPreset] = useState<string | null>(null)
  const [runningId, setRunningId] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [editDescription, setEditDescription] = useState('')
  const [designing, setDesigning] = useState<MiniAppRecord | null>(null)
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null)
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** 长按已弹出菜单：抑制随后的 click（不运行 app） */
  const longPressedRef = useRef(false)

  useEffect(() => {
    if (!loaded) {
      void loadMiniApps()
    }
    // 桌面打开即空闲分段预取全部预设 HTML（不阻塞首屏/渲染；卸载时取消）
    const cancelPreload = preloadAllPresets()
    return () => {
      cancelPreload()
      setMiniAppNotice(null)
    }
  }, [loaded])

  // 菜单点击外部关闭 / Esc 关闭
  useEffect(() => {
    if (!menuOpenId) {
      return
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null
      if (target && target.closest('[data-miniapp-menu-root]')) {
        return
      }
      setMenuOpenId(null)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMenuOpenId(null)
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [menuOpenId])

  useEffect(() => {
    return () => {
      if (longPressTimerRef.current) {
        clearTimeout(longPressTimerRef.current)
      }
    }
  }, [])

  const runInActiveSession = async (appId: string): Promise<boolean> => {
    const result = await runMiniAppInSession(appId, activeSessionId ?? '')
    if (!result.ok) {
      setMiniAppNotice({ text: runErrorMessage(result.code, result.message, t), error: true })
      return false
    }
    setMiniAppNotice(null)
    onRunInstance?.(result.instanceId, result.sessionId)
    return true
  }

  const onFiles = async (files: File[]) => {
    if (files.length === 0 || importing || openingPreset) {
      return
    }
    setImporting(true)
    for (const file of files) {
      const result = await importMiniAppFile(file)
      if (!result.ok) {
        setMiniAppNotice({ text: result.message, error: true })
        continue
      }
      if (result.id) {
        const runResult = await runMiniAppInSession(result.id, activeSessionId ?? '')
        if (!runResult.ok) {
          setMiniAppNotice({
            text: runErrorMessage(runResult.code, runResult.message, t),
            error: true,
          })
        } else {
          onRunInstance?.(runResult.instanceId, runResult.sessionId)
        }
      }
    }
    setImporting(false)
  }

  const onOpenPreset = async (preset: MiniAppPreset) => {
    if (importing || openingPreset) {
      return
    }
    setOpeningPreset(preset.id)
    try {
      let html: string
      try {
        html = await loadPresetHtml(preset.id)
      } catch (loadError) {
        const message = loadError instanceof Error ? loadError.message : t('unknownError')
        setMiniAppNotice({
          text: t('miniAppPresetFailed', { message }),
          error: true,
        })
        return
      }
      const result = await importMiniAppFromText(preset.name, html, { icon: preset.icon })
      if (!result.ok) {
        setMiniAppNotice({
          text: t('miniAppPresetFailed', { message: result.message }),
          error: true,
        })
        return
      }
      await loadMiniApps()
      await runInActiveSession(result.record.id)
    } catch {
      setMiniAppNotice({
        text: t('miniAppPresetFailed', { message: t('unknownError') }),
        error: true,
      })
    } finally {
      setOpeningPreset(null)
    }
  }

  const onRunApp = async (appId: string) => {
    if (runningId) {
      return
    }
    setRunningId(appId)
    try {
      await runInActiveSession(appId)
    } finally {
      setRunningId(null)
    }
  }

  const startEdit = (app: MiniAppMeta) => {
    setEditingId(app.id)
    setEditName(app.name)
    setEditDescription(app.description ?? '')
    setMenuOpenId(null)
    setMiniAppNotice(null)
  }

  const openDesigner = async (app: MiniAppMeta) => {
    setMenuOpenId(null)
    // 需要完整记录（含 html）供 IconDesigner 保存图标
    const record = await import('../../services/miniapp/storage.js').then((mod) =>
      mod.getMiniApp(app.id)
    )
    if (record) {
      setDesigning(record)
    }
  }

  const saveEdit = async () => {
    if (!editingId) {
      return
    }
    const result = await updateMiniAppMetadata(editingId, {
      name: editName,
      description: editDescription,
    })
    if (!result.ok) {
      setMiniAppNotice({ text: result.message, error: true })
      return
    }
    setEditingId(null)
    // 同步运行中实例 record（名称/描述/注入内容），再刷新列表
    syncInstanceRecord(result.record.id, result.record)
    await loadMiniApps()
    setMiniAppNotice({ text: t('miniAppSavedMeta') })
  }

  const filteredApps = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) {
      return apps
    }
    return apps.filter((app) => {
      const haystack = `${app.name} ${app.description ?? ''} ${app.title ?? ''}`.toLowerCase()
      return haystack.includes(needle)
    })
  }, [apps, query])

  const filteredPresets = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) {
      return MINI_APP_PRESETS
    }
    return MINI_APP_PRESETS.filter((preset) => {
      const haystack = `${preset.name} ${preset.description} ${preset.id}`.toLowerCase()
      return haystack.includes(needle)
    })
  }, [query])

  const openLongPressMenu = (appId: string) => {
    cancelLongPressMenu()
    longPressTimerRef.current = setTimeout(() => {
      longPressTimerRef.current = null
      longPressedRef.current = true
      setMenuOpenId(appId)
    }, 500)
  }

  const cancelLongPressMenu = () => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }
  }

  /** click 入口：若刚由长按弹出菜单，消费一次并抑制运行 */
  const onRunClick = (appId: string) => {
    if (longPressedRef.current) {
      longPressedRef.current = false
      cancelLongPressMenu()
      return
    }
    void onRunApp(appId)
  }

  return (
    <div className={styles.desktop} data-testid="miniapp-desktop">
      <div className={styles.topBar}>
        <label className={styles.searchBox}>
          <IconSearchOutline16 />
          <input
            type="search"
            className={styles.searchInput}
            value={query}
            placeholder={t('miniAppDesktopSearchPlaceholder')}
            aria-label={t('miniAppDesktopSearchPlaceholder')}
            data-testid="miniapp-search-input"
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <button
          type="button"
          className={styles.importButton}
          disabled={importing || openingPreset !== null}
          data-testid="miniapp-import"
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
          data-testid="miniapp-import-input"
          onChange={(event) => {
            void onFiles(Array.from(event.target.files ?? []))
            event.target.value = ''
          }}
        />
      </div>

      {notice ? (
        <div
          className={clsx(styles.notice, notice.error && styles.noticeError)}
          role={notice.error ? 'alert' : 'status'}
          data-testid="miniapp-notice"
        >
          {notice.text}
        </div>
      ) : null}

      <div className={styles.scrollArea}>
        <section
          className={styles.presets}
          aria-label={t('miniAppPresetsTitle')}
          data-testid="miniapp-presets"
        >
          <p className={styles.sectionTitle}>{t('miniAppPresetsTitle')}</p>
          {filteredPresets.length === 0 ? (
            <div className={styles.emptyInline}>{t('miniAppDesktopNoSearchResult')}</div>
          ) : (
            <ul className={styles.grid}>
              {filteredPresets.map((preset) => {
                const busy = openingPreset === preset.id
                return (
                  <li
                    key={preset.id}
                    className={styles.gridCell}
                    data-testid={`miniapp-preset-${preset.id}`}
                  >
                    <button
                      type="button"
                      className={styles.iconButtonCard}
                      disabled={importing || openingPreset !== null}
                      aria-label={`${t('miniAppOpen')} ${preset.name}`}
                      title={`${preset.name}\n${preset.description}`}
                      onClick={() => void onOpenPreset(preset)}
                    >
                      <span className={styles.iconWrap}>
                        <AppIcon icon={preset.icon} appId={preset.id} name={preset.name} size={64} />
                        {busy ? (
                          <span className={styles.iconBusy} aria-hidden="true">
                            <IconLoadingOutline16 />
                          </span>
                        ) : null}
                      </span>
                      <span className={styles.iconName}>{preset.name}</span>
                      <span className={styles.iconMeta}>
                        {t('miniAppActionCount', { count: preset.actionCount })}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </section>

        <section
          className={styles.myApps}
          aria-label={t('miniAppMyAppsTitle')}
          data-testid="miniapp-my-apps"
        >
          <p className={styles.sectionTitle}>{t('miniAppMyAppsTitle')}</p>
          {loadError ? (
            <div className={styles.errorState} role="alert" data-testid="miniapp-desktop-error">
              <span>{t('miniAppDesktopLoadFailed', { message: loadError })}</span>
              <button
                type="button"
                className={styles.openButton}
                data-testid="miniapp-desktop-retry"
                onClick={() => void loadMiniApps()}
              >
                {t('miniAppDesktopRetry')}
              </button>
            </div>
          ) : apps.length === 0 ? (
            <div className={styles.emptyState} data-testid="miniapp-desktop-empty">
              {loaded ? t('miniAppEmpty') : (
                <>
                  <IconLoadingOutline16 />
                  <span>{t('miniAppLoading')}</span>
                </>
              )}
            </div>
          ) : filteredApps.length === 0 ? (
            <div className={styles.emptyInline}>{t('miniAppDesktopNoSearchResult')}</div>
          ) : (
            <ul className={styles.grid}>
              {filteredApps.map((app) => {
                const running = instances.some((instance) => instance.appId === app.id)
                const editing = editingId === app.id
                const menuOpen = menuOpenId === app.id
                return (
                  <li
                    key={app.id}
                    className={styles.gridCell}
                    data-testid="miniapp-app-item"
                    data-app-id={app.id}
                    data-running={running ? '1' : '0'}
                    {...(menuOpen ? { 'data-miniapp-menu-root': '1' } : {})}
                  >
                    {editing ? (
                      <div className={styles.editForm}>
                        <label className={styles.field}>
                          <span className={styles.fieldLabel}>{t('miniAppNameLabel')}</span>
                          <input
                            className={styles.input}
                            value={editName}
                            maxLength={64}
                            data-testid="miniapp-edit-name"
                            onChange={(event) => setEditName(event.target.value)}
                          />
                        </label>
                        <label className={styles.field}>
                          <span className={styles.fieldLabel}>{t('miniAppDescriptionLabel')}</span>
                          <input
                            className={styles.input}
                            value={editDescription}
                            maxLength={500}
                            data-testid="miniapp-edit-description"
                            onChange={(event) => setEditDescription(event.target.value)}
                          />
                        </label>
                        <div className={styles.editActions}>
                          <button
                            type="button"
                            className={styles.smallButton}
                            onClick={() => setEditingId(null)}
                          >
                            {t('cancel')}
                          </button>
                          <button
                            type="button"
                            className={styles.openButton}
                            data-testid="miniapp-edit-save"
                            onClick={() => void saveEdit()}
                          >
                            {t('miniAppSave')}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <button
                          type="button"
                          className={styles.iconButtonCard}
                          data-testid="miniapp-run-button"
                          disabled={runningId === app.id}
                          aria-label={`${t('miniAppRun')} ${app.name}`}
                          title={app.name}
                          onClick={() => onRunClick(app.id)}
                          onPointerDown={() => {
                            longPressedRef.current = false
                            openLongPressMenu(app.id)
                          }}
                          onPointerUp={() => {
                            cancelLongPressMenu()
                            // 稍后复位长按标记（若菜单未弹出），避免影响后续 click
                            setTimeout(() => {
                              longPressedRef.current = false
                            }, 0)
                          }}
                          onPointerLeave={cancelLongPressMenu}
                          onPointerCancel={cancelLongPressMenu}
                          onContextMenu={(event) => {
                            event.preventDefault()
                            cancelLongPressMenu()
                            longPressedRef.current = false
                            setMenuOpenId(app.id)
                          }}
                        >
                          <span className={styles.iconWrap}>
                            <AppIcon icon={app.icon} appId={app.id} name={app.name} size={64} />
                            {running ? <span className={styles.runningDot} aria-hidden="true" /> : null}
                            {runningId === app.id ? (
                              <span className={styles.iconBusy} aria-hidden="true">
                                <IconLoadingOutline16 />
                              </span>
                            ) : null}
                          </span>
                          <span className={styles.iconName}>{app.name}</span>
                        </button>
                        <button
                          type="button"
                          className={styles.menuTrigger}
                          aria-label={t('miniAppMoreActions')}
                          title={t('miniAppMoreActions')}
                          aria-expanded={menuOpen}
                          data-testid="miniapp-app-menu-trigger"
                          onClick={() => setMenuOpenId(menuOpen ? null : app.id)}
                        >
                          <IconEditOutline16 />
                        </button>
                        {menuOpen ? (
                          <div
                            className={styles.menu}
                            role="menu"
                            aria-label={`${app.name} ${t('miniAppMoreActions')}`}
                            data-testid="miniapp-app-menu"
                          >
                            <button
                              type="button"
                              role="menuitem"
                              className={styles.menuItem}
                              data-testid="miniapp-edit-icon-button"
                              onClick={() => void openDesigner(app)}
                            >
                              {t('miniAppEditIcon')}
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              className={styles.menuItem}
                              data-testid="miniapp-edit-button"
                              onClick={() => startEdit(app)}
                            >
                              {t('miniAppEditMeta')}
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              className={clsx(styles.menuItem, styles.menuItemDanger)}
                              data-testid="miniapp-delete-button"
                              onClick={() => {
                                setMenuOpenId(null)
                                void deleteMiniAppById(app.id).then(() => {
                                  setMiniAppNotice({ text: t('miniAppDeleted') })
                                })
                              }}
                            >
                              {t('delete')}
                            </button>
                          </div>
                        ) : null}
                      </>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      </div>

      {designing ? (
        <IconDesigner
          record={designing}
          onClose={() => setDesigning(null)}
          onSaved={() => {
            setDesigning(null)
            void loadMiniApps()
            setMiniAppNotice({ text: t('miniAppIconSaved') })
          }}
        />
      ) : null}
    </div>
  )
}

/** 保留旧导出名（探针/外部可能引用）：桌面同义 */
export const MiniAppList = MiniAppDesktop
