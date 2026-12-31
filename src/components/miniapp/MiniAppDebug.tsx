/**
 * 小程序调试面板（设置 `miniappDebug` 开启后显示贴边浮动球）。
 *
 * - 浮动球固定在页面右侧中下部，不遮挡输入框与右上角入口；
 * - 点击打开调试抽屉（桌面右侧抽屉，移动端全屏）；
 * - 展示宿主通信日志（工具/语义/host-call/push-chat/错误/生命周期），
 *   可清空、按类别筛选、展开 JSON；
 * - 手动调用 DOM 工具或当前小程序的语义动作；
 * - 快捷操作：重新加载、推送消息到对话、读取当前状态/语义快照。
 */
import clsx from 'clsx'
import { useEffect, useMemo, useState } from 'react'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import { useSettings } from '../../services/settings.js'
import { useIsMobile } from '../../app/viewport.js'
import { Button } from '../base/Button.js'
import {
  IconCloseOutline16,
  IconLoadingOutline16,
  IconRefreshOutline16,
} from '../base/icons.js'
import {
  clearMiniAppDebugLog,
  useMiniAppDebugLog,
  type MiniAppDebugCategory,
  type MiniAppDebugEntry,
} from '../../services/miniapp/debugLog.js'
import {
  getMiniAppActiveSnapshot,
  hasMiniAppPushChatListener,
  reloadMiniApp,
  requestMiniAppTool,
  triggerMiniAppPushChat,
  useMiniApp,
} from '../../services/miniapp/host.js'
import { HTML_TOOL_NAMES, displayToolName, toolRuntimeArgs } from '../../services/miniapp/tools.js'
import styles from './MiniAppDebug.module.css'

type FilterValue = 'all' | MiniAppDebugCategory

const FILTERS: { value: FilterValue; key: TranslationKey }[] = [
  { value: 'all', key: 'miniAppDebugCategoryAll' },
  { value: 'tool', key: 'miniAppDebugCategoryTool' },
  { value: 'semantic', key: 'miniAppDebugCategorySemantic' },
  { value: 'host-call', key: 'miniAppDebugCategoryHostCall' },
  { value: 'notice', key: 'miniAppDebugCategoryNotice' },
  { value: 'push-chat', key: 'miniAppDebugCategoryPushChat' },
  { value: 'error', key: 'miniAppDebugCategoryError' },
  { value: 'lifecycle', key: 'miniAppDebugCategoryLifecycle' },
]

const TOOL_EXAMPLES: Record<string, Record<string, unknown>> = {
  html_snapshot: {},
  html_click: { selector: '#app' },
  html_type: { selector: 'input', value: 'hello' },
  html_key: { key: 'Enter' },
  html_scroll: { to: 'top' },
  html_wait: { selector: 'body', timeout: 1000 },
  html_focus: { selector: 'input' },
}

const pad2 = (n: number) => String(n).padStart(2, '0')

const categoryBadgeClass = (category: MiniAppDebugCategory): string => {
  if (category === 'tool') {return styles.badge_tool}
  if (category === 'semantic') {return styles.badge_semantic}
  if (category === 'host-call') {return styles.badge_hostCall}
  if (category === 'notice') {return styles.badge_notice}
  if (category === 'push-chat') {return styles.badge_pushChat}
  if (category === 'error') {return styles.badge_error}
  return ''
}
const formatTime = (time: number) => {
  const date = new Date(time)
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}.${String(date.getMilliseconds()).padStart(3, '0')}`
}

const stringifySafe = (value: unknown): string => {
  try {
    const text = JSON.stringify(value, null, 2)
    return typeof text === 'string' ? text : String(value)
  } catch {
    return String(value)
  }
}

/** 设置开启时才挂载的全局调试浮球 + 抽屉 */
export const MiniAppDebug = () => {
  const t = useTranslate()
  const enabled = useSettings((state) => state.miniappDebug)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (!enabled && open) {
      setOpen(false)
    }
  }, [enabled, open])

  if (!enabled) {
    return null
  }

  return (
    <>
      <button
        type="button"
        className={styles.ball}
        aria-label={t('miniAppDebugBallLabel')}
        title={t('miniAppDebugBallLabel')}
        data-testid="miniapp-debug-ball"
        onClick={() => setOpen((value) => !value)}
      >
        <span aria-hidden="true">DBG</span>
      </button>
      {open ? <MiniAppDebugPanel onClose={() => setOpen(false)} /> : null}
    </>
  )
}

const MiniAppDebugPanel = ({ onClose }: { onClose: () => void }) => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const entries = useMiniAppDebugLog((state) => state.entries)
  const activeId = useMiniApp((state) => state.activeId)
  const status = useMiniApp((state) => state.status)
  const [filter, setFilter] = useState<FilterValue>('all')
  const [newestFirst, setNewestFirst] = useState(true)
  const [activeTab, setActiveTab] = useState<'logs' | 'tools'>('logs')
  const [expanded, setExpanded] = useState<Record<number, boolean>>({})

  const filtered = useMemo(() => {
    const list = filter === 'all' ? entries : entries.filter((entry) => entry.category === filter)
    return newestFirst ? [...list].reverse() : list
  }, [entries, filter, newestFirst])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  return (
    <>
      <div className={styles.scrim} onMouseDown={onClose} />
      <aside
        className={clsx(styles.drawer, isMobile && styles.drawerMobile)}
        role="dialog"
        aria-modal="true"
        aria-label={t('miniAppDebugTitle')}
        data-testid="miniapp-debug-panel"
      >
        <header className={styles.header}>
          <div className={styles.headerTitle}>{t('miniAppDebugTitle')}</div>
          <div className={styles.headerMeta}>
            {activeId ? `${activeId} · ${status}` : t('miniAppDebugNoActive')}
          </div>
          <button
            type="button"
            className={styles.iconButton}
            aria-label={t('miniAppDebugClose')}
            onClick={onClose}
          >
            <IconCloseOutline16 />
          </button>
        </header>
        <div className={styles.tabs} role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'logs'}
            className={clsx(styles.tab, activeTab === 'logs' && styles.tabActive)}
            onClick={() => setActiveTab('logs')}
          >
            {t('miniAppDebugTabLogs')} <span className={styles.tabCount}>{entries.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'tools'}
            className={clsx(styles.tab, activeTab === 'tools' && styles.tabActive)}
            onClick={() => setActiveTab('tools')}
          >
            {t('miniAppDebugTabTools')}
          </button>
        </div>
        {activeTab === 'logs' ? (
          <LogsTab
            entries={filtered}
            totalCount={entries.length}
            filter={filter}
            onFilter={setFilter}
            newestFirst={newestFirst}
            onToggleOrder={() => setNewestFirst((value) => !value)}
            expanded={expanded}
            onToggleExpand={(seq) => setExpanded((prev) => ({ ...prev, [seq]: !prev[seq] }))}
          />
        ) : (
          <ToolsTab />
        )}
      </aside>
    </>
  )
}

const LogsTab = ({
  entries,
  totalCount,
  filter,
  onFilter,
  newestFirst,
  onToggleOrder,
  expanded,
  onToggleExpand,
}: {
  entries: MiniAppDebugEntry[]
  totalCount: number
  filter: FilterValue
  onFilter: (value: FilterValue) => void
  newestFirst: boolean
  onToggleOrder: () => void
  expanded: Record<number, boolean>
  onToggleExpand: (seq: number) => void
}) => {
  const t = useTranslate()
  return (
    <div className={styles.section}>
      <div className={styles.filterRow}>
        <div className={styles.filters} role="group" aria-label={t('miniAppDebugFilterLabel')}>
          {FILTERS.map((item) => (
            <button
              key={item.value}
              type="button"
              className={clsx(styles.filterChip, filter === item.value && styles.filterChipActive)}
              aria-pressed={filter === item.value}
              onClick={() => onFilter(item.value)}
            >
              {t(item.key)}
            </button>
          ))}
        </div>
        <div className={styles.logActions}>
          <span className={styles.metaText}>{t('miniAppDebugCount', { count: totalCount })}</span>
          <Button variant="outlined" size="s" onClick={onToggleOrder}>
            {newestFirst ? '↓' : '↑'}
          </Button>
          <Button variant="outlined" size="s" onClick={clearMiniAppDebugLog}>
            {t('miniAppDebugClear')}
          </Button>
        </div>
      </div>
      {entries.length === 0 ? (
        <div className={styles.empty}>{t('miniAppDebugEmpty')}</div>
      ) : (
        <ul className={styles.logList}>
          {entries.map((entry) => {
            const isOpen = !!expanded[entry.seq]
            return (
              <li
                key={entry.seq}
                className={styles.logItem}
                data-category={entry.category}
                data-testid="miniapp-debug-log"
              >
                <div className={styles.logHead}>
                  <span className={styles.logTime}>{formatTime(entry.time)}</span>
                  <span className={clsx(styles.badge, categoryBadgeClass(entry.category))}>
                    {entry.category}
                  </span>
                  <span className={styles.dir}>{entry.direction}</span>
                  <span className={styles.logName}>{displayToolName(entry.name)}</span>
                  {entry.ok !== undefined ? (
                    <span className={clsx(styles.status, entry.ok ? styles.statusOk : styles.statusFail)}>
                      {entry.ok ? t('miniAppDebugOk') : t('miniAppDebugFail')}
                    </span>
                  ) : null}
                  {entry.durationMs !== undefined ? (
                    <span className={styles.duration}>
                      {t('miniAppDebugDuration', { ms: Math.round(entry.durationMs) })}
                    </span>
                  ) : null}
                </div>
                <div className={styles.logSummary}>{entry.summary}</div>
                {entry.payload !== undefined ? (
                  <div className={styles.payloadBlock}>
                    <button
                      type="button"
                      className={styles.payloadToggle}
                      aria-expanded={isOpen}
                      onClick={() => onToggleExpand(entry.seq)}
                    >
                      {isOpen ? t('miniAppDebugCollapsePayload') : t('miniAppDebugExpandPayload')}
                    </button>
                    {isOpen ? (
                      <pre className={styles.payload}>{stringifySafe(entry.payload)}</pre>
                    ) : null}
                  </div>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

type CallResult =
  | { kind: 'ok'; text: string; durationMs: number; at: number }
  | { kind: 'error'; text: string; at: number }

const ToolsTab = () => {
  const t = useTranslate()
  const activeId = useMiniApp((state) => state.activeId)
  const status = useMiniApp((state) => state.status)
  const actions = useMiniApp((state) => state.actions)
  // P2-2：suspended 无 iframe 不可调工具 → 按「未打开」处理并提示先恢复
  const suspended = status === 'suspended'
  const openApp = !!activeId && status !== 'closed' && !suspended
  const toolOptions = useMemo(() => {
    const dom = HTML_TOOL_NAMES.map((name) => ({ value: name, label: name, description: '' }))
    const semantic = actions.map((action) => ({
      value: `app:${action.name}`,
      label: `app:${action.name}`,
      description: action.description,
    }))
    return { dom, semantic }
  }, [actions])
  const [tool, setTool] = useState<string>('html_snapshot')
  const [argsText, setArgsText] = useState('{}')
  const [argsError, setArgsError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [result, setResult] = useState<CallResult | null>(null)

  useEffect(() => {
    if (tool.startsWith('app:') && !actions.some((action) => `app:${action.name}` === tool)) {
      setTool('html_snapshot')
      setArgsText(stringifySafe(TOOL_EXAMPLES.html_snapshot ?? {}))
    }
  }, [actions, tool])

  const onSelectTool = (value: string) => {
    setTool(value)
    setArgsError(null)
    setResult(null)
    if (value.startsWith('app:')) {
      setArgsText('{}')
    } else {
      setArgsText(stringifySafe(TOOL_EXAMPLES[value] ?? {}))
    }
  }

  const sendTool = async () => {
    if (sending) {return}
    let parsed: unknown
    try {
      parsed = JSON.parse(argsText.trim() === '' ? '{}' : argsText)
    } catch (error) {
      setArgsError(
        t('miniAppDebugInvalidJson', {
          message: error instanceof Error ? error.message : String(error),
        })
      )
      return
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setArgsError(t('miniAppDebugInvalidJson', { message: 'expected a JSON object' }))
      return
    }
    setArgsError(null)
    setSending(true)
    const startedAt = Date.now()
    try {
      // 与 AI 路径一致：html_type 的 value→text 映射走 toolRuntimeArgs
      const value = await requestMiniAppTool(
        tool,
        toolRuntimeArgs(tool, parsed as Record<string, unknown>)
      )
      setResult({
        kind: 'ok',
        text: stringifySafe(value),
        durationMs: Date.now() - startedAt,
        at: startedAt,
      })
    } catch (error) {
      setResult({
        kind: 'error',
        text: error instanceof Error ? error.message : String(error),
        at: startedAt,
      })
    } finally {
      setSending(false)
    }
  }

  const [reloadNotice, setReloadNotice] = useState<{ text: string; error?: boolean } | null>(null)
  const [reloading, setReloading] = useState(false)
  const onReload = async () => {
    if (reloading || !activeId) {return}
    setReloading(true)
    setReloadNotice(null)
    try {
      await reloadMiniApp()
      setReloadNotice({ text: t('miniAppDebugReloadDone') })
    } catch (error) {
      setReloadNotice({
        text: t('miniAppDebugReloadFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
        error: true,
      })
    } finally {
      setReloading(false)
    }
  }

  const [pushText, setPushText] = useState('')
  const [pushSystem, setPushSystem] = useState('')
  const [pushNotice, setPushNotice] = useState<{ text: string; error?: boolean } | null>(null)
  const listenerReady = hasMiniAppPushChatListener()
  const onPush = () => {
    if (!pushText.trim()) {
      setPushNotice({ text: t('miniAppDebugPushEmpty'), error: true })
      return
    }
    if (!listenerReady) {
      setPushNotice({ text: t('miniAppDebugPushNoListener'), error: true })
      return
    }
    const ok = triggerMiniAppPushChat(pushText, pushSystem.trim() ? pushSystem : undefined)
    if (ok) {
      setPushNotice({ text: t('miniAppDebugPushDone') })
      setPushText('')
    } else {
      setPushNotice({ text: t('miniAppDebugPushFailed'), error: true })
    }
  }

  const [snapshot, setSnapshot] = useState<ReturnType<typeof getMiniAppActiveSnapshot> | null>(null)
  const onSnapshot = () => {
    setSnapshot(getMiniAppActiveSnapshot())
  }

  return (
    <div className={styles.section}>
      <section className={styles.toolSection}>
        <h3 className={styles.sectionTitle}>{t('miniAppDebugToolSection')}</h3>
        {!openApp ? <div className={styles.hint}>{suspended ? t('miniAppDebugToolSuspended') : t('miniAppDebugToolNoApp')}</div> : null}
        <label className={styles.fieldLabel} htmlFor="miniapp-debug-tool-select">
          {t('miniAppDebugToolSelectLabel')}
        </label>
        <select
          id="miniapp-debug-tool-select"
          className={styles.select}
          value={tool}
          disabled={!openApp}
          onChange={(event) => onSelectTool(event.target.value)}
          data-testid="miniapp-debug-tool-select"
        >
          {!openApp ? <option value={tool}>{t('miniAppDebugToolNoAppDisabled')}</option> : null}
          {openApp ? (
            <optgroup label={t('miniAppDebugToolDomGroup')}>
              {toolOptions.dom.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </optgroup>
          ) : null}
          {openApp && toolOptions.semantic.length > 0 ? (
            <optgroup label={t('miniAppDebugToolSemanticGroup')}>
              {toolOptions.semantic.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                  {option.description ? ` — ${option.description}` : ''}
                </option>
              ))}
            </optgroup>
          ) : null}
        </select>
        <label className={styles.fieldLabel} htmlFor="miniapp-debug-tool-args">
          {t('miniAppDebugArgsLabel')}
        </label>
        <textarea
          id="miniapp-debug-tool-args"
          className={clsx(styles.textarea, argsError && styles.textareaError)}
          value={argsText}
          disabled={!openApp}
          spellCheck={false}
          rows={4}
          onChange={(event) => {
            setArgsText(event.target.value)
            setArgsError(null)
          }}
          data-testid="miniapp-debug-tool-args"
        />
        {argsError ? <div className={styles.noticeError}>{argsError}</div> : null}
        <div className={styles.row}>
          <Button
            variant="primary"
            size="m"
            disabled={!openApp || sending}
            onClick={() => void sendTool()}
            data-testid="miniapp-debug-tool-send"
          >
            {sending ? <IconLoadingOutline16 /> : null}
            {sending ? t('miniAppDebugSending') : t('miniAppDebugSend')}
          </Button>
        </div>
        {result ? (
          <div className={clsx(styles.resultBox, result.kind === 'error' && styles.resultError)}>
            <div className={styles.resultHead}>
              <span>{result.kind === 'ok' ? t('miniAppDebugResultLabel') : t('miniAppDebugErrorLabel')}</span>
              {'durationMs' in result ? (
                <span className={styles.duration}>
                  {t('miniAppDebugDurationLabel', { ms: Math.round(result.durationMs) })}
                </span>
              ) : null}
            </div>
            <pre className={styles.payload} data-testid="miniapp-debug-tool-result">
              {result.text}
            </pre>
          </div>
        ) : null}
      </section>

      <section className={styles.toolSection}>
        <h3 className={styles.sectionTitle}>{t('miniAppDebugToolsTitle')}</h3>
        <div className={styles.row}>
          <Button
            variant="outlined"
            size="m"
            disabled={!activeId || reloading}
            onClick={() => void onReload()}
            data-testid="miniapp-debug-reload"
          >
            {reloading ? <IconLoadingOutline16 /> : <IconRefreshOutline16 />}
            {reloading ? t('miniAppDebugReloading') : t('miniAppDebugReload')}
          </Button>
        </div>
        {reloadNotice ? (
          <div className={clsx(styles.notice, reloadNotice.error && styles.noticeError)}>
            {reloadNotice.text}
          </div>
        ) : null}

        <div className={styles.subgroup}>
          <h4 className={styles.subTitle}>{t('miniAppDebugPushTitle')}</h4>
          <label className={styles.fieldLabel} htmlFor="miniapp-debug-push-text">
            {t('miniAppDebugPushTextLabel')}
          </label>
          <input
            id="miniapp-debug-push-text"
            className={styles.input}
            type="text"
            value={pushText}
            placeholder={t('miniAppDebugPushTextPlaceholder')}
            onChange={(event) => setPushText(event.target.value)}
            data-testid="miniapp-debug-push-text"
          />
          <label className={styles.fieldLabel} htmlFor="miniapp-debug-push-system">
            {t('miniAppDebugPushSystemLabel')}
          </label>
          <input
            id="miniapp-debug-push-system"
            className={styles.input}
            type="text"
            value={pushSystem}
            placeholder={t('miniAppDebugPushSystemPlaceholder')}
            onChange={(event) => setPushSystem(event.target.value)}
            data-testid="miniapp-debug-push-system"
          />
          <div className={styles.row}>
            <Button
              variant="outlined"
              size="m"
              onClick={onPush}
              data-testid="miniapp-debug-push-send"
            >
              {t('miniAppDebugPushSend')}
            </Button>
            {!listenerReady ? (
              <span className={styles.noticeError}>{t('miniAppDebugPushNoListener')}</span>
            ) : null}
          </div>
          {pushNotice ? (
            <div className={clsx(styles.notice, pushNotice.error && styles.noticeError)}>
              {pushNotice.text}
            </div>
          ) : null}
        </div>

        <div className={styles.subgroup}>
          <h4 className={styles.subTitle}>{t('miniAppDebugSnapshotTitle')}</h4>
          <div className={styles.row}>
            <Button
              variant="outlined"
              size="m"
              onClick={onSnapshot}
              data-testid="miniapp-debug-snapshot"
            >
              {t('miniAppDebugSnapshotButton')}
            </Button>
          </div>
          {snapshot ? (
            <div className={styles.snapshot} data-testid="miniapp-debug-snapshot-result">
              <div className={styles.snapshotLine}>
                <span>activeId</span>
                <code>{snapshot.activeId ?? t('miniAppDebugNoActive')}</code>
              </div>
              <div className={styles.snapshotLine}>
                <span>title</span>
                <code>{snapshot.title || t('miniAppDebugNoActive')}</code>
              </div>
              <div className={styles.snapshotLine}>
                <span>status</span>
                <code>{snapshot.status}</code>
              </div>
              <div className={styles.snapshotBlock}>
                <span>{t('miniAppDebugActionsLabel')}</span>
                <pre className={styles.payload}>{stringifySafe(snapshot.actions)}</pre>
              </div>
              <div className={styles.snapshotBlock}>
                <span>{t('miniAppDebugStateLabel')}</span>
                <pre className={styles.payload}>{stringifySafe(snapshot.state)}</pre>
              </div>
            </div>
          ) : (
            <div className={styles.hint}>{t('miniAppDebugSnapshotEmpty')}</div>
          )}
        </div>
      </section>
    </div>
  )
}
