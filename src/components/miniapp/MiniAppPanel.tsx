import { useEffect, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import { useTranslate } from '../../i18n/index.js'
import { useIsMobile } from '../../app/viewport.js'
import { useChatStore } from '../../services/chat/store.js'
import {
  attachMiniAppFrame,
  deleteMiniAppById,
  focusMiniAppInstance,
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
import {
  importMiniAppFromText,
  updateMiniAppMetadata,
  type MiniAppMeta,
} from '../../services/miniapp/storage.js'
import { MINI_APP_PRESETS, type MiniAppPreset } from '../../services/miniapp/presets.js'
import {
  IconCloseOutline16,
  IconEditOutline16,
  IconLoadingOutline16,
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

/** 右侧 HTML 小程序面板：按当前会话实例分 tab（每会话最多 4 个），列表/预设/导入入口 */
export const MiniAppPanel = () => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const panelOpen = useMiniApp((state) => state.panelOpen)
  const apps = useMiniApp((state) => state.apps)
  const activeSessionId = useChatStore((state) => state.activeId)
  const instances = useMiniApp((state) =>
    activeSessionId ? state.instances[activeSessionId] : undefined
  ) ?? EMPTY_INSTANCES
  const [selectedInstanceId, setSelectedInstanceId] = useState<string | null>(null)
  const [showList, setShowList] = useState(false)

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

  const closePanel = () => {
    // 仅收起面板，不停止实例（实例随会话保存；停止用 tab × 或工具 miniapp_stop）
    setMiniAppPanelOpen(false)
  }

  const appName = (appId: string): string | null =>
    apps.find((app) => app.id === appId)?.name ?? null

  const selected = instances.find((item) => item.instanceId === effectiveSelectedId) ?? null
  const selectedRecordName = selected
    ? appName(selected.appId) ?? getInstanceRecord(selected.instanceId)?.name ?? null
    : null
  const showInstances = instances.length > 0 && !showList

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
      data-active-session={activeSessionId ?? ''}
    >
      <div className={styles.header}>
        <span className={styles.headerTitle}>{t('miniAppPanelTitle')}</span>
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
          <button
            type="button"
            className={styles.iconButton}
            aria-label={t('close')}
            data-testid="miniapp-panel-close"
            onClick={closePanel}
          >
            <IconCloseOutline16 />
          </button>
        </div>
      </div>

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
              <MiniAppInstanceFrame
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

/** 单个运行实例的 iframe：常驻挂载（非选中隐藏），独立 contentWindow 路由 */
const MiniAppInstanceFrame = ({
  instance,
  visible,
}: {
  instance: MiniAppInstance
  visible: boolean
}) => {
  const t = useTranslate()
  const iframeRef = useRef<HTMLIFrameElement>(null)
  // 每渲染读取最新记录（元数据/源码编辑后 core 会同步实例 record）；订阅 apps 使列表/元数据变更触发重渲染
  useMiniApp((state) => state.apps)
  const record = getInstanceRecord(instance.instanceId)

  useEffect(() => {
    attachMiniAppFrame(instance.instanceId, iframeRef.current)
    return () => {
      attachMiniAppFrame(instance.instanceId, null)
    }
  }, [instance.instanceId])

  if (!record) {
    return (
      <div className={clsx(styles.frameWrap, !visible && styles.frameHidden)}>
        <div className={styles.empty}>{t('miniAppLoading')}</div>
      </div>
    )
  }
  return (
    <div
      className={clsx(styles.frameWrap, !visible && styles.frameHidden)}
      data-testid="miniapp-instance"
      data-instance-id={instance.instanceId}
    >
      <iframe
        ref={iframeRef}
        className={styles.frame}
        title={record.name}
        sandbox="allow-scripts"
        srcDoc={record.injectedHtml}
        onLoad={() => markMiniAppLoaded(instance.instanceId)}
        data-testid="miniapp-frame"
        data-instance-id={instance.instanceId}
        data-app-id={instance.appId}
      />
      {instance.status === 'loading' ? (
        <div className={styles.loadingOverlay} role="status">
          <IconLoadingOutline16 />
          <span>{t('miniAppLoading')}</span>
        </div>
      ) : null}
      {instance.status === 'error' ? (
        <div className={styles.loadingOverlay} role="alert">
          <span>{instance.error || t('miniAppRunFailed', { message: '' })}</span>
        </div>
      ) : null}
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
