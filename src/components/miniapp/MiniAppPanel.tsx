import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import { useTranslate } from '../../i18n/index.js'
import { useIsMobile } from '../../app/viewport.js'
import { useChatStore } from '../../services/chat/store.js'
import {
  attachMiniAppSlot,
  deleteMiniAppById,
  focusMiniAppInstance,
  getInstanceOverlayContainer,
  getInstanceRecord,
  importMiniAppFile,
  loadMiniApps,
  markMiniAppLoaded,
  MAX_MINIAPP_PER_SESSION,
  runMiniAppInSession,
  setMiniAppNotice,
  setMiniAppPanelOpen,
  stopMiniAppInstance,
  stopMiniAppInSession,
  syncInstanceRecord,
  useMiniApp,
  type MiniAppInstance,
} from '../../services/miniapp/host.js'
import { openMobileSider } from '../sider/mobileSiderState.js'
import { selectSession } from '../../services/chat/store.js'
import {
  importMiniAppFromText,
  updateMiniAppMetadata,
  type MiniAppMeta,
} from '../../services/miniapp/storage.js'
import { MINI_APP_PRESETS, type MiniAppPreset } from '../../services/miniapp/presets.js'
import {
  IconChevronRightOutline14,
  IconCloseOutline16,
  IconEditOutline16,
  IconLoadingOutline16,
  IconMenuOutline20,
  IconRefreshOutline16,
  IconUploadOutline14,
} from '../base/icons.js'
import styles from './MiniAppPanel.module.css'


const EMPTY_INSTANCES: MiniAppInstance[] = []

/** 运行失败错误码 → 可读文案（上限错误读 i18n，其余用 host 返回的 message） */
const runErrorMessage = (
  code: string,
  message: string,
  t: (key: 'miniAppLimitReached') => string
): string => (code === 'MINIAPP_LIMIT_REACHED' ? t('miniAppLimitReached') : message || code)

/**
 * 右侧 HTML 小程序面板：按当前会话实例分 tab（每会话最多 4 个），列表/预设/导入入口。
 * - 桌面端：右侧栏面板，可关闭（面板收起只隐藏，不停止实例）；
 * - 移动端：全屏 Shell（顶部栏「返回会话」+ 会话切换 + 运行实例 tab/列表入口），
 *   「返回会话」只隐藏面板（setMiniAppPanelOpen(false)），实例 iframe 由模块级保活层继续持有；
 * - 运行实例的 iframe 由 services/miniapp/frameHost.ts 永久持有（模块级固定层），
 *   本组件只渲染槽位（<MiniAppInstanceSlot>）并把槽位登记给 frameHost；因此收起面板、
 *   切会话、切列表、返回会话、切换 tab 都不会卸载/重建 iframe，也不重新加载页面。
 */
export const MiniAppPanel = () => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const panelOpen = useMiniApp((state) => state.panelOpen)
  const apps = useMiniApp((state) => state.apps)
  const activeSessionId = useChatStore((state) => state.activeId)
  const sessions = useChatStore((state) => state.sessions)
  const instances = useMiniApp((state) =>
    activeSessionId ? state.instances[activeSessionId] : undefined
  ) ?? EMPTY_INSTANCES
  const [selectedInstanceId, setSelectedInstanceId] = useState<string | null>(null)
  const focusedInstanceId = useMiniApp((state) => state.focusedInstanceId)
  const [showList, setShowList] = useState(false)
  const [sessionPickerAnchor, setSessionPickerAnchor] = useState<{ top: number; left: number; width: number } | null>(null)
  const headerRef = useRef<HTMLDivElement>(null)
  const showSessionPicker = sessionPickerAnchor !== null

  useEffect(() => {
    if (panelOpen) {
      void loadMiniApps()
    }
  }, [panelOpen])

  // 会话切换、实例停止/变化时修正选中项
  const effectiveSelectedId = useMemo(() => {
    if (selectedInstanceId && instances.some((item) => item.instanceId === selectedInstanceId)) {
      return selectedInstanceId
    }
    return instances[instances.length - 1]?.instanceId ?? null
  }, [instances, selectedInstanceId])

  // 选中/聚焦实例变化时同步给 host：AI 的 html_* 默认目标与系统提示镜像跟随当前 tab
  // （无选中时由 host 的 stopMiniAppInstance 自动回退聚焦，无需在此清除以免影响其它会话）
  useEffect(() => {
    if (effectiveSelectedId) {
      focusMiniAppInstance(effectiveSelectedId)
    }
  }, [effectiveSelectedId])

  // 实例全部停止后回到列表视图（若用户不在列表视图且没有实例）
  useEffect(() => {
    if (instances.length === 0 && !showList) {
      setShowList(true)
    }
  }, [instances.length, showList])

  // 切换会话时回到该会话的实例视图（若有）或列表视图
  useEffect(() => {
    setShowList(false)
    setSelectedInstanceId(null)
    setSessionPickerAnchor(null)
  }, [activeSessionId])

  // 新建实例时自动选中
  const knownIdsRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    const current = new Set(instances.map((item) => item.instanceId))
    for (const id of current) {
      if (!knownIdsRef.current.has(id)) {
        setSelectedInstanceId(id)
        setShowList(false)
      }
    }
    knownIdsRef.current = current
  }, [instances])

  // 外部聚焦（AI 工具 miniapp_run 激活 / 通知卡点击）时自动切到对应 tab 并回到实例视图
  useEffect(() => {
    if (!focusedInstanceId) {
      return
    }
    if (!instances.some((item) => item.instanceId === focusedInstanceId)) {
      return
    }
    setSelectedInstanceId(focusedInstanceId)
    setShowList(false)
  }, [focusedInstanceId, instances, activeSessionId])

  // 面板关闭/移动端返回会话时收起会话选择浮层（仅 UI 状态）
  useEffect(() => {
    if (!panelOpen) {
      setSessionPickerAnchor(null)
    }
  }, [panelOpen])

  const closePanel = () => {
    // 仅收起面板，不停止实例（实例与 iframe 由保活层持有；停止用 tab × 或工具 miniapp_stop）
    setMiniAppPanelOpen(false)
  }

  const appName = (appId: string): string | null =>
    apps.find((app) => app.id === appId)?.name ?? null

  const selected = instances.find((item) => item.instanceId === effectiveSelectedId) ?? null
  const selectedRecordName = selected
    ? appName(selected.appId) ?? getInstanceRecord(selected.instanceId)?.name ?? null
    : null
  const showInstances = instances.length > 0 && !showList

  const switchSession = (sessionId: string) => {
    setSessionPickerAnchor(null)
    selectSession(sessionId)
  }

  const toggleSessionPicker = () => {
    if (showSessionPicker) {
      setSessionPickerAnchor(null)
      return
    }
    const rect = headerRef.current?.getBoundingClientRect()
    if (!rect) {
      return
    }
    setSessionPickerAnchor({
      top: Math.round(rect.bottom + 4),
      left: 8,
      width: Math.max(200, Math.round(window.innerWidth - 16)),
    })
  }

  // 会话切换列表：当前会话在前，其余按最近更新排序（最多 12 条）
  const otherSessions = useMemo(() => {
    const rest = sessions.filter((session) => session.id !== activeSessionId)
    rest.sort((a, b) => b.updatedAt - a.updatedAt)
    return rest.slice(0, 12)
  }, [sessions, activeSessionId])

  return (
    <aside
      className={clsx(
        styles.panel,
        isMobile && styles.mobile,
        !panelOpen && styles.panelHidden
      )}
      aria-label={t('miniAppPanelTitle')}
      aria-hidden={!panelOpen}
      data-testid="miniapp-panel"
      data-open={panelOpen ? '1' : '0'}
      data-mobile={isMobile ? '1' : '0'}
      data-active-session={activeSessionId ?? ''}
    >
      <div className={styles.header} data-testid="miniapp-panel-header" ref={headerRef}>
        {isMobile ? (
          <button
            type="button"
            className={styles.backToChat}
            data-testid="miniapp-back-to-chat"
            onClick={closePanel}
          >
            <IconChevronRightOutline14 />
            <span>{t('miniAppBackToChat')}</span>
          </button>
        ) : null}
        {isMobile && showInstances ? null : (
          <span className={styles.headerTitle}>{t('miniAppPanelTitle')}</span>
        )}
        {showInstances && instances.length > 0 ? (
          <span
            className={styles.headerMeta}
            title={selectedRecordName ?? selected?.title ?? undefined}
          >
            {instances.length}/{MAX_MINIAPP_PER_SESSION}
            {selected ? (
              <>
                {' · '}
                {selectedRecordName ?? selected.title ?? selected.appId}
                {selected.actions.length > 0 ? ` · ${selected.actions.length}` : ''}
              </>
            ) : null}
          </span>
        ) : (
          <span className={styles.headerMeta} />
        )}
        <div className={styles.headerActions}>
          {isMobile ? (
            <button
              type="button"
              className={styles.iconButton}
              aria-label={t('miniAppSessionSwitch')}
              title={t('miniAppSessionSwitch')}
              data-testid="miniapp-panel-session-switch"
              onClick={toggleSessionPicker}
            >
              <IconMenuOutline20 />
            </button>
          ) : null}
          {showInstances && selected ? (
            <button
              type="button"
              className={styles.iconButton}
              aria-label={t('miniAppReload')}
              title={t('miniAppReload')}
              data-testid="miniapp-instance-reload"
              onClick={() => {
                const { appId, sessionId } = selected
                stopMiniAppInSession(appId, sessionId)
                void runMiniAppInSession(appId, sessionId).then((result) => {
                  if (result.ok) {
                    setSelectedInstanceId(result.instanceId)
                    focusMiniAppInstance(result.instanceId)
                  } else {
                    setMiniAppNotice({
                      text: runErrorMessage(result.code, result.message, t),
                      error: true,
                    })
                  }
                })
              }}
            >
              <IconRefreshOutline16 />
            </button>
          ) : null}
          {instances.length > 0 ? (
            <button
              type="button"
              className={styles.backButton}
              data-testid="miniapp-toggle-list"
              onClick={() => setShowList((value) => !value)}
            >
              {showList ? t('miniAppRunning') : t('miniAppOpenFromList')}
            </button>
          ) : null}
          {!isMobile ? (
            <button
              type="button"
              className={styles.iconButton}
              aria-label={t('close')}
              data-testid="miniapp-panel-close"
              onClick={closePanel}
            >
              <IconCloseOutline16 />
            </button>
          ) : null}
        </div>
      </div>

      {sessionPickerAnchor && typeof document !== 'undefined'
        ? createPortal(
            <>
              <div
                className={styles.pickerScrim}
                data-testid="miniapp-session-picker-scrim"
                onClick={() => setSessionPickerAnchor(null)}
              />
              <div
                className={styles.sessionPicker}
                role="dialog"
                aria-label={t('miniAppSessionListTitle')}
                data-testid="miniapp-session-picker"
                style={{
                  top: sessionPickerAnchor.top,
                  left: sessionPickerAnchor.left,
                  width: sessionPickerAnchor.width,
                }}
              >
                <div className={styles.sessionPickerTitle}>{t('miniAppSessionListTitle')}</div>
                <button
                  type="button"
                  className={styles.sessionPickerAction}
                  data-testid="miniapp-session-picker-all"
                  onClick={() => {
                    setSessionPickerAnchor(null)
                    openMobileSider()
                  }}
                >
                  {t('expandSiderbarButton')}
                </button>
                {otherSessions.length === 0 ? (
                  <div className={styles.sessionPickerEmpty}>{t('miniAppSessionListEmpty')}</div>
                ) : (
                  <ul className={styles.sessionPickerList}>
                    {otherSessions.map((session) => {
                      const running = otherSessionsRunning(session.id)
                      return (
                        <li key={session.id}>
                          <button
                            type="button"
                            className={styles.sessionPickerItem}
                            data-testid="miniapp-session-picker-item"
                            data-session-id={session.id}
                            onClick={() => switchSession(session.id)}
                          >
                            <span className={styles.sessionPickerName}>
                              {session.title || t('untitledChat')}
                            </span>
                            <span className={styles.sessionPickerMeta}>
                              {running > 0 ? `${running} · ${t('miniAppRunning')}` : ''}
                            </span>
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            </>,
            document.body
          )
        : null}

      {showInstances ? (
        <>
          <div className={styles.tabs} role="tablist" aria-label={t('miniAppTabsLabel')}>
            {instances.map((instance) => {
              const label = appName(instance.appId) ?? instance.title ?? instance.appId
              const active = instance.instanceId === effectiveSelectedId
              return (
                <div
                  key={instance.instanceId}
                  className={clsx(styles.tab, active && styles.tabActive)}
                  data-testid="miniapp-instance-tab"
                  data-instance-id={instance.instanceId}
                  data-status={instance.status}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={styles.tabMain}
                    title={label}
                    onClick={() => {
                      setSelectedInstanceId(instance.instanceId)
                      focusMiniAppInstance(instance.instanceId)
                    }}
                  >
                    {instance.status === 'loading' ? (
                      <span className={styles.tabSpinner} aria-hidden="true">
                        <IconLoadingOutline16 />
                      </span>
                    ) : null}
                    <span className={styles.tabName}>{label}</span>
                  </button>
                  <button
                    type="button"
                    className={styles.tabClose}
                    aria-label={`${t('miniAppStop')} ${label}`}
                    title={t('miniAppStop')}
                    data-testid="miniapp-instance-close"
                    onClick={() => stopMiniAppInstance(instance.instanceId)}
                  >
                    <IconCloseOutline16 />
                  </button>
                </div>
              )
            })}
            <button
              type="button"
              className={styles.tabAdd}
              aria-label={t('miniAppOpenFromList')}
              title={t('miniAppOpenFromList')}
              data-testid="miniapp-open-list"
              onClick={() => setShowList(true)}
            >
              +
            </button>
          </div>
          <div className={styles.frames}>
            {instances.map((instance) => (
              <MiniAppInstanceSlot
                key={instance.instanceId}
                instance={instance}
                visible={instance.instanceId === effectiveSelectedId}
              />
            ))}
          </div>
        </>
      ) : (
        <MiniAppList activeSessionId={activeSessionId} />
      )}
    </aside>
  )
}

/** 当前会话运行小数（用于 session picker 徽标；轻量读取 store 状态） */
const otherSessionsRunning = (sessionId: string): number => {
  const map = useMiniApp.getState().instances
  return Object.prototype.hasOwnProperty.call(map, sessionId) ? map[sessionId].length : 0
}

/**
 * 单个运行实例的槽位：本身不渲染 iframe（iframe 由 frameHost 模块级固定层永久持有，
 * 隐藏时只 display:none 不卸载）；这里只登记槽位位置，并用 portal 把 loading/error 覆盖层
 * 渲染到 frameHost 的 holder overlay 里（覆盖在 iframe 之上，随实例存在，不随面板卸载）。
 */
const MiniAppInstanceSlot = ({
  instance,
  visible,
}: {
  instance: MiniAppInstance
  visible: boolean
}) => {
  const t = useTranslate()
  const slotRef = useRef<HTMLDivElement>(null)
  // 每渲染读取最新记录（元数据/源码编辑后 host 会同步实例 record）；订阅 apps 使列表/元数据变更触发重渲染
  useMiniApp((state) => state.apps)
  const record = getInstanceRecord(instance.instanceId)

  useLayoutEffect(() => {
    attachMiniAppSlot(instance.instanceId, slotRef.current)
    return () => {
      attachMiniAppSlot(instance.instanceId, null)
    }
  }, [instance.instanceId])

  // 实例记录同步（如外部 miniapp_update 已更新 injectedHtml）时 frameHost 在 run 创建时已建 iframe；
  // 若因记录缺失尚未建（极少见），onLoad 兜底标记 ready。
  useEffect(() => {
    if (record) {
      markMiniAppLoaded(instance.instanceId)
    }
  }, [record, instance.instanceId])

  const overlayHost = getInstanceOverlayContainer(instance.instanceId)

  return (
    <div
      ref={slotRef}
      className={clsx(styles.frameWrap, !visible && styles.frameHidden)}
      data-testid="miniapp-instance"
      data-instance-id={instance.instanceId}
      data-visible={visible ? '1' : '0'}
    >
      {!record ? <div className={styles.empty}>{t('miniAppLoading')}</div> : null}
      {overlayHost
        ? createPortal(
            <>
              {instance.status === 'loading' ? (
                <div className={clsx(styles.loadingOverlay, styles.loadingOverlayLive)} role="status" data-testid="miniapp-loading-overlay">
                  <IconLoadingOutline16 />
                  <span>{t('miniAppLoading')}</span>
                </div>
              ) : null}
              {instance.status === 'error' ? (
                <div className={clsx(styles.loadingOverlay, styles.loadingOverlayLive)} role="alert">
                  <span>{instance.error || t('miniAppRunFailed', { message: '' })}</span>
                </div>
              ) : null}
            </>,
            overlayHost
          )
        : null}
    </div>
  )
}

/** 小程序列表 + 预设 + 导入入口 */
const MiniAppList = ({ activeSessionId }: { activeSessionId: string | null }) => {
  const t = useTranslate()
  const apps = useMiniApp((state) => state.apps)
  const loaded = useMiniApp((state) => state.loaded)
  const notice = useMiniApp((state) => state.notice)
  const instances = useMiniApp((state) =>
    activeSessionId ? state.instances[activeSessionId] : undefined
  ) ?? EMPTY_INSTANCES
  const inputRef = useRef<HTMLInputElement>(null)
  const [importing, setImporting] = useState(false)
  const [openingPreset, setOpeningPreset] = useState<string | null>(null)
  const [runningId, setRunningId] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [editDescription, setEditDescription] = useState('')

  useEffect(() => {
    if (!loaded) {
      void loadMiniApps()
    }
    return () => setMiniAppNotice(null)
  }, [loaded])

  const runInActiveSession = async (appId: string): Promise<boolean> => {
    // 无活跃会话也直接运行：core 会在无活跃会话时自动新建会话并设为 active
    const result = await runMiniAppInSession(appId, activeSessionId ?? '')
    if (!result.ok) {
      setMiniAppNotice({ text: runErrorMessage(result.code, result.message, t), error: true })
      return false
    }
    setMiniAppNotice(null)
    return true
  }

  const onFiles = async (files: File[]) => {
    if (files.length === 0 || importing || openingPreset) {return}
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
        }
      }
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
    if (runningId) {return}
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
    setMiniAppNotice(null)
  }

  const saveEdit = async () => {
    if (!editingId) {return}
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
            data-testid="miniapp-notice"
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
          {apps.map((app) => {
            const running = instances.some((instance) => instance.appId === app.id)
            const editing = editingId === app.id
            return (
              <li key={app.id} className={styles.appItem} data-testid="miniapp-app-item">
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
                    <div className={styles.appInfo}>
                      <div className={styles.appName}>{app.name}</div>
                      {app.description ? (
                        <div className={styles.presetDescription}>{app.description}</div>
                      ) : null}
                      <div className={styles.appMeta}>
                        {app.actions && app.actions.length > 0
                          ? t('miniAppActionCount', { count: app.actions.length })
                          : t('miniAppNoActions')}
                        {running ? ` · ${t('miniAppRunning')}` : ''}
                      </div>
                    </div>
                    <div className={styles.appActions}>
                      <button
                        type="button"
                        className={styles.smallButton}
                        aria-label={t('miniAppEditMeta')}
                        title={t('miniAppEditMeta')}
                        data-testid="miniapp-edit-button"
                        onClick={() => startEdit(app)}
                      >
                        <IconEditOutline16 />
                      </button>
                      <button
                        type="button"
                        className={styles.openButton}
                        disabled={runningId === app.id}
                        data-testid="miniapp-run-button"
                        onClick={() => void onRunApp(app.id)}
                      >
                        {runningId === app.id ? <IconLoadingOutline16 /> : null}
                        {runningId === app.id ? t('miniAppPresetOpening') : t('miniAppRun')}
                      </button>
                      <button
                        type="button"
                        className={styles.smallButton}
                        aria-label={t('delete')}
                        title={t('delete')}
                        data-testid="miniapp-delete-button"
                        onClick={() => {
                          void deleteMiniAppById(app.id).then(() => {
                            setMiniAppNotice({ text: t('miniAppDeleted') })
                          })
                        }}
                      >
                        <IconCloseOutline16 />
                      </button>
                    </div>
                  </>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
