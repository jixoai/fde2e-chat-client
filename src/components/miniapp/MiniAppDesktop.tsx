/**
 * 小程序桌面（iOS/Android 主屏风格）：网格图标 + 名称、搜索、导入、内置 6 预设区、
 * 我的小程序区（点击图标运行；hover/长按菜单：编辑图标/编辑元数据/删除）、空/加载/错误状态。
 *
 * 与面板标题栏/Dock 共用 `<AppIcon>`；testid 保留 `miniapp-presets` / `miniapp-preset-<id>` /
 * `miniapp-app-item` / `miniapp-run-button` / `miniapp-edit-button` / `miniapp-edit-name` /
 * `miniapp-edit-description` / `miniapp-edit-save` / `miniapp-delete-button` / `miniapp-import` /
 * `miniapp-notice`。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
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
import { useTheme } from '../../app/theme.js'
import { mountPaperMeshWallpaper, type PaperMeshMount } from '../../services/miniapp/paperShaders.js'
import { AppIcon } from './AppIcon.js'
import { IconDesigner } from './IconDesigner.js'
import { useAnchoredPosition, useDismiss } from '../base/anchored.js'
import {
  IconEllipsisOutline16,
  IconLoadingOutline16,
  IconSearchOutline16,
  IconUploadOutline14,
} from '../base/icons.js'
import styles from './MiniAppDesktop.module.css'

const EMPTY_INSTANCES: MiniAppInstance[] = []

/** 桌面壁纸配色：Paper Shaders mesh 渐变（深浅色主题各一套） */
const DESKTOP_WALLPAPER_COLORS: Record<'dark' | 'light', string[]> = {
  dark: ['#0B1220', '#312E81', '#7C3AED', '#C026D3', '#F43F5E', '#F59E0B', '#0EA5E9'],
  light: ['#FDF2F8', '#E0E7FF', '#BAE6FD', '#CFFAFE', '#FEF3C7', '#FBCFE8', '#BBF7D0'],
}

/**
 * 桌面动态壁纸：@paper-design/shaders 的 Mesh 渐变（ShaderMount，rAF 动画）。
 * 刚进入正常速度（1×），约 4s 后降到 0.1×；reduced-motion 时只渲染静止一帧；卸载/主题切换时 dispose。
 * 挂载失败时不阻塞任何交互（CSS 渐变继续兜底）。
 */
const DESKTOP_WALLPAPER_FAST_MS = 4000
const DESKTOP_WALLPAPER_SLOW_SPEED = 0.1

const DesktopWallpaper = () => {
  const theme = useTheme()
  const hostRef = useRef<HTMLDivElement>(null)
  const [movie, setMovie] = useState(false)
  // 实时跟随系统「减少动态效果」设置（切换时重新挂载/停止动画）
  const [reducedMotion, setReducedMotion] = useState(() => {
    if (typeof window === 'undefined' || !window.matchMedia) {
      return false
    }
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  })
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) {
      return
    }
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = () => setReducedMotion(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  useEffect(() => {
    const host = hostRef.current
    if (!host) {
      return
    }
    const reduced = reducedMotion
    // 清掉上一个 mount（可能有旧 canvas）后重新挂载
    host.replaceChildren()
    let mount: PaperMeshMount | null = mountPaperMeshWallpaper(host, {
      colors: DESKTOP_WALLPAPER_COLORS[theme],
      distortion: 0.55,
      swirl: 0.3,
      grainMixer: 0.08,
      grainOverlay: 0.03,
      speed: reduced ? 0 : 1,
      frame: 0,
    })
    let timer: ReturnType<typeof setTimeout> | null = null
    setMovie(false)
    if (mount && !reduced) {
      // 进场 1× 正常速度，随后降到 0.1×（放慢 10 倍）直到离开
      timer = setTimeout(() => {
        mount?.setSpeed(DESKTOP_WALLPAPER_SLOW_SPEED)
        setMovie(true)
      }, DESKTOP_WALLPAPER_FAST_MS)
    }
    return () => {
      if (timer) {
        clearTimeout(timer)
      }
      mount?.dispose()
      mount = null
    }
  }, [theme, reducedMotion])
  return (
    <div
      ref={hostRef}
      className={styles.wallpaper}
      data-testid="miniapp-desktop-wallpaper"
      data-theme={theme}
      data-paper-movie={movie ? '1' : '0'}
      aria-hidden="true"
    />
  )
}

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
  /** 长按/右键触发菜单时的卡片运行按钮（无菜单 trigger 元素时的定位锚点） */
  const longPressAnchorRef = useRef<HTMLElement | null>(null)
  // 应用菜单：portal 到 body + fixed 定位 + 视口 clamp/翻面（挂在滚动容器内会被裁剪）
  const menuOpen = menuOpenId !== null
  const {
    anchorRef: menuAnchorRef,
    floatingRef: menuFloatingRef,
    position: menuPosition,
  } = useAnchoredPosition<HTMLElement, HTMLDivElement>(menuOpen, {
    side: 'bottom',
    align: 'start',
    offset: 4,
    measureKey: menuOpenId,
  })
  const closeMenu = useCallback(() => setMenuOpenId(null), [])
  useDismiss(menuOpen, [menuAnchorRef, menuFloatingRef], closeMenu)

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

  const openMenuAt = (appId: string, anchor: HTMLElement | null) => {
    if (anchor) {
      menuAnchorRef.current = anchor
    }
    setMenuOpenId(appId)
  }

  const openLongPressMenu = (appId: string, anchor: HTMLElement) => {
    cancelLongPressMenu()
    longPressAnchorRef.current = anchor
    longPressTimerRef.current = setTimeout(() => {
      longPressTimerRef.current = null
      longPressedRef.current = true
      openMenuAt(appId, longPressAnchorRef.current)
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

  const toggleMenuFor = (appId: string, trigger: HTMLElement | null) => {
    if (menuOpenId === appId) {
      setMenuOpenId(null)
      return
    }
    openMenuAt(appId, trigger)
  }

  // 键盘可达：打开（或换到另一个应用）时聚焦第一项；ArrowUp/Down 循环；Esc 由 useDismiss 关闭
  const menuFocusedForRef = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (!menuOpenId) {
      menuFocusedForRef.current = null
      return
    }
    // 定位测量完成（position 非 null，元素不再 visibility:hidden）后才可聚焦
    if (!menuPosition) {
      return
    }
    if (menuFocusedForRef.current === menuOpenId) {
      return
    }
    const menu = menuFloatingRef.current
    const first = menu?.querySelector<HTMLButtonElement>('[role="menuitem"]')
    if (first) {
      menuFocusedForRef.current = menuOpenId
      first.focus()
    }
  }, [menuOpenId, menuPosition, menuFloatingRef])

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setMenuOpenId(null)
      menuAnchorRef.current?.focus()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') {
      return
    }
    const menu = menuFloatingRef.current
    if (!menu) {
      return
    }
    const items = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    if (items.length === 0) {
      return
    }
    event.preventDefault()
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    let next = 0
    if (event.key === 'ArrowDown') {
      next = current < 0 ? 0 : (current + 1) % items.length
    } else if (event.key === 'ArrowUp') {
      next = current <= 0 ? items.length - 1 : current - 1
    } else if (event.key === 'End') {
      next = items.length - 1
    }
    items[next]?.focus()
  }

  return (
    <div className={styles.desktop} data-testid="miniapp-desktop">
      <DesktopWallpaper />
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
                      aria-busy={busy ? 'true' : undefined}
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
                      <span className={styles.iconName}>
                        {busy ? t('miniAppStarting') : preset.name}
                      </span>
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
                          aria-busy={runningId === app.id ? 'true' : undefined}
                          aria-label={
                            runningId === app.id
                              ? t('miniAppStarting')
                              : `${t('miniAppRun')} ${app.name}`
                          }
                          title={runningId === app.id ? t('miniAppStarting') : app.name}
                          onClick={() => onRunClick(app.id)}
                          onPointerDown={(event) => {
                            longPressedRef.current = false
                            openLongPressMenu(app.id, event.currentTarget)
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
                            openMenuAt(app.id, event.currentTarget)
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
                          <span className={styles.iconName}>
                            {runningId === app.id ? t('miniAppStarting') : app.name}
                          </span>
                        </button>
                        <button
                          type="button"
                          className={styles.menuTrigger}
                          aria-label={t('miniAppMoreActions')}
                          title={t('miniAppMoreActions')}
                          aria-haspopup="menu"
                          aria-expanded={menuOpen}
                          data-testid="miniapp-app-menu-trigger"
                          onClick={(event) => toggleMenuFor(app.id, event.currentTarget)}
                        >
                          <IconEllipsisOutline16 />
                        </button>
                      </>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </section>
      </div>

      {menuOpen && menuOpenId && typeof document !== 'undefined'
        ? (() => {
            const menuApp = apps.find((app) => app.id === menuOpenId)
            if (!menuApp) {
              return null
            }
            return createPortal(
              <div
                ref={menuFloatingRef}
                className={styles.menu}
                style={menuPosition ?? { visibility: 'hidden' }}
                role="menu"
                aria-label={`${menuApp.name} ${t('miniAppMoreActions')}`}
                data-testid="miniapp-app-menu"
                data-app-id={menuApp.id}
                onKeyDown={onMenuKeyDown}
              >
                <button
                  type="button"
                  role="menuitem"
                  className={styles.menuItem}
                  data-testid="miniapp-edit-icon-button"
                  onClick={() => void openDesigner(menuApp)}
                >
                  {t('miniAppEditIcon')}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={styles.menuItem}
                  data-testid="miniapp-edit-button"
                  onClick={() => startEdit(menuApp)}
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
                    void deleteMiniAppById(menuApp.id).then(() => {
                      setMiniAppNotice({ text: t('miniAppDeleted') })
                    })
                  }}
                >
                  {t('delete')}
                </button>
              </div>,
              document.body
            )
          })()
        : null}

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
