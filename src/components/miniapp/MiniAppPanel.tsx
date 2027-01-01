import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import { useTranslate } from '../../i18n/index.js'
import { useIsMobile } from '../../app/viewport.js'
import { useChatStore } from '../../services/chat/store.js'
import {
  attachMiniAppSlot,
  focusMiniAppInstance,
  getInstanceOverlayContainer,
  getInstanceRecord,
  loadMiniApps,
  markMiniAppLoaded,
  MAX_MINIAPP_PER_SESSION,
  runMiniAppInSession,
  resumeMiniAppInstance,
  suspendMiniAppInstance,
  setMiniAppNotice,
  setMiniAppPanelOpen,
  stopMiniAppInstance,
  stopMiniAppInSession,
  useMiniApp,
  type MiniAppInstance,
} from '../../services/miniapp/host.js'
import { openMobileSider } from '../sider/mobileSiderState.js'
import { selectSession } from '../../services/chat/store.js'
import { scheduleFrameLayerSync } from '../../services/miniapp/frameHost.js'
import { preloadAllPresets } from '../../services/miniapp/presets.js'
import {
  IconChevronRightOutline14,
  IconCloseOutline16,
  IconColumnsOutline16,
  IconDesktopOutline16,
  IconLoadingOutline16,
  IconMenuOutline20,
  IconPauseOutline16,
  IconPlayOutline16,
  IconRefreshOutline16,
} from '../base/icons.js'
import { AppIcon } from './AppIcon.js'
import { MiniAppDesktop } from './MiniAppDesktop.js'
import {
  moveDockItem,
  readDockOrder,
  scrollDirections,
  sortDockInstances,
  writeDockOrder,
} from './dockOrder.js'
import styles from './MiniAppPanel.module.css'
import {
  adjustPanelWidthByKey,
  clampPanelWidth,
  clearStoredPanelRatio,
  defaultPanelRatio,
  panelWidthForHeight,
  panelWidthForPointer,
  ratioFromWidth,
  readStoredPanelRatio,
  readStoredSplit,
  resolvePanelBounds,
  splitColumnCount,
  writeStoredPanelRatio,
  writeStoredSplit,
} from './panelLayout.js'


const EMPTY_INSTANCES: MiniAppInstance[] = []

type PanelLayoutMetrics = {
  /** 面板父容器（.content）宽度：左侧栏 + 聊天列 + 面板可用总宽 */
  availableWidth: number
  viewportWidth: number
  /** 面板容器高度（.content 高度）：面板宽度 = round(height × ratio)，高度变化等比缩放 */
  height: number
}

const DEFAULT_VIEWPORT_WIDTH = 1280
const DEFAULT_PANEL_HEIGHT = 900

const readPanelLayoutMetrics = (panel: HTMLElement | null): PanelLayoutMetrics => {
  const rawViewport = typeof window !== 'undefined' ? window.innerWidth : 0
  const viewportWidth = rawViewport > 0 ? rawViewport : DEFAULT_VIEWPORT_WIDTH
  const rect =
    panel?.parentElement && typeof panel.parentElement.getBoundingClientRect === 'function'
      ? panel.parentElement.getBoundingClientRect()
      : null
  const height =
    rect && rect.height > 0
      ? Math.round(rect.height)
      : typeof window !== 'undefined' && window.innerHeight > 0
        ? window.innerHeight
        : DEFAULT_PANEL_HEIGHT
  return {
    viewportWidth,
    availableWidth: rect && rect.width > 0 ? Math.round(rect.width) : viewportWidth,
    height,
  }
}

/** 由（可选）比例 + 当前高度/可用宽度计算面板宽度（已在 bounds 内 clamp） */
const panelWidthForMetrics = (ratio: number | null, metrics: PanelLayoutMetrics): number => {
  const effectiveRatio = ratio ?? defaultPanelRatio()
  return clampPanelWidth(
    panelWidthForHeight(metrics.height, effectiveRatio),
    metrics.availableWidth,
    metrics.viewportWidth,
    metrics.height
  )
}

const initialPanelMetrics = (): PanelLayoutMetrics => {
  const viewportWidth =
    typeof window !== 'undefined' && window.innerWidth > 0
      ? window.innerWidth
      : DEFAULT_VIEWPORT_WIDTH
  const height =
    typeof window !== 'undefined' && window.innerHeight > 0
      ? window.innerHeight
      : DEFAULT_PANEL_HEIGHT
  return { viewportWidth, availableWidth: viewportWidth, height }
}

/** 运行失败错误码 → 可读文案（上限错误读 i18n，其余用 host 返回的 message） */
const runErrorMessage = (
  code: string,
  message: string,
  t: (key: 'miniAppLimitReached') => string
): string => (code === 'MINIAPP_LIMIT_REACHED' ? t('miniAppLimitReached') : message || code)

/**
 * 右侧 HTML 小程序面板：按当前会话实例分 tab（每会话最多 4 个），列表/预设/导入入口。
 * - 桌面端：右侧栏面板，可关闭（面板收起只隐藏，不停止实例）；左边缘可拖拽/键盘调整宽度
 *   （宽度状态 + localStorage 持久化，clamp 见 panelLayout.ts；槽位尺寸随面板宽度变化，
 *   frameHost 通过 ResizeObserver + syncFrameLayer 自动跟随）；
 * - 桌面端同一会话 ≥2 实例时可切换「并排」（tab 栏右侧按钮，持久化）：每实例一格 2 列网格，
 *   点击格子标题栏的聚焦按钮切换激活实例（AI html_* 默认目标）；内容区由 frameHost 固定层的
 *   iframe 覆盖（指针事件落在 iframe 上，不会冒泡到格子），因此不提供整格点击聚焦；
 *   宽度不足 560px 时自动单列堆叠；
 * - 移动端：全屏 Shell（顶部栏「返回会话」+ 会话切换 + 运行实例 tab/列表入口），不提供 resize/并排，
 *   「返回会话」只隐藏面板（setMiniAppPanelOpen(false)），实例 iframe 由模块级保活层继续持有；
 * - 运行实例的 iframe 由 services/miniapp/frameHost.ts 永久持有（模块级固定层），
 *   本组件只渲染槽位（<MiniAppInstanceSlot>）并把槽位登记给 frameHost；因此收起面板、
 *   切会话、切列表、返回会话、切换 tab/并排都不会卸载/重建 iframe，也不重新加载页面。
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
  const focusNonce = useMiniApp((state) => state.focusNonce)
  const [showList, setShowList] = useState(false)
  const [suspendingId, setSuspendingId] = useState<string | null>(null)
  const [sessionPickerAnchor, setSessionPickerAnchor] = useState<{ top: number; left: number; width: number } | null>(null)
  const [splitView, setSplitView] = useState(() => readStoredSplit())
  const [dockOrder, setDockOrder] = useState<string[]>(() => readDockOrder())
  const [dockDraggingId, setDockDraggingId] = useState<string | null>(null)
  const [dockCanScrollLeft, setDockCanScrollLeft] = useState(false)
  const [dockCanScrollRight, setDockCanScrollRight] = useState(false)
  const dockRef = useRef<HTMLDivElement>(null)
  const dockDragRef = useRef<{
    appId: string
    startX: number
    dragging: boolean
    timer: ReturnType<typeof setTimeout> | null
    pointerId: number
    target: HTMLElement | null
  } | null>(null)
  const dockMovedRef = useRef(false)
  const [resizing, setResizing] = useState(false)
  const [layoutMetrics, setLayoutMetrics] = useState<PanelLayoutMetrics>(initialPanelMetrics)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startWidth: number
    rafId: number | null
    latestX: number
    moved: boolean
  } | null>(null)
  const panelRef = useRef<HTMLElement>(null)
  const headerRef = useRef<HTMLDivElement>(null)
  const showSessionPicker = sessionPickerAnchor !== null

  // 用户选择的持久化比例（null=跟随默认手机比例 390/844）；高度/宽度变化时按此比例重新计算宽度
  // 比例持久化：只解析新 ratio 键（不传高度 → 不做旧像素键迁移；迁移在 layout effect 拿到真实容器高度后执行）
  const [preferredRatio, setPreferredRatio] = useState<number | null>(() => readStoredPanelRatio())
  // 面板宽度由比例与容器高度推导（高度变化等比缩放，宽度/侧栏变化只影响 clamp 上下限）
  const panelWidth = panelWidthForMetrics(preferredRatio, layoutMetrics)
  const effectiveRatio = preferredRatio ?? defaultPanelRatio()

  // 面板父容器（.content）尺寸变化（窗口 resize / 高度变化 / 左侧栏展开收起）时更新 metrics
  useLayoutEffect(() => {
    const panel = panelRef.current
    if (!panel) {
      return
    }
    const update = () => {
      const metrics = readPanelLayoutMetrics(panel)
      setLayoutMetrics(metrics)
    }
    update()
    // 首次挂载后若比例尚未恢复，用真实容器高度做一次旧像素键迁移（已有 ratio 键时为空操作；
    // 旧键此时才换算、写入 ratio 并删除，保证使用真实高度而非默认值）
    setPreferredRatio((current) =>
      current ?? readStoredPanelRatio(readPanelLayoutMetrics(panel).height)
    )
    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined' && panel.parentElement) {
      observer = new ResizeObserver(update)
      observer.observe(panel.parentElement)
    }
    window.addEventListener('resize', update)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', update)
    }
  }, [])

  // 面板宽度变化时槽位 rect 自动变化 → frameHost 的 ResizeObserver / syncFrameLayer 跟随；
  // 这里再兜底触发一次（React 提交后布局变化，避免依赖 ResizeObserver 的异步时机）
  useLayoutEffect(() => {
    if (panelOpen && !isMobile) {
      scheduleFrameLayerSync()
    }
  }, [panelWidth, panelOpen, isMobile])

  const applyPanelWidth = (width: number, persist: boolean) => {
    const clamped = clampPanelWidth(
      width,
      layoutMetrics.availableWidth,
      layoutMetrics.viewportWidth,
      layoutMetrics.height
    )
    const ratio = ratioFromWidth(clamped, layoutMetrics.height)
    setPreferredRatio(ratio)
    if (persist) {
      writeStoredPanelRatio(ratio)
    }
  }

  const resetPanelWidth = () => {
    setPreferredRatio(null)
    clearStoredPanelRatio()
  }

  const isSplitActive = !isMobile && splitView && instances.length >= 2
  const splitColumns = isSplitActive
    ? splitColumnCount(instances.length, panelWidth, isMobile)
    : 1
  const widthBounds = resolvePanelBounds(layoutMetrics.availableWidth)
  const actualRatio = layoutMetrics.height > 0 ? panelWidth / layoutMetrics.height : effectiveRatio

  const toggleSplitView = () => {
    const next = !splitView
    setSplitView(next)
    writeStoredSplit(next)
  }

  const onResizerPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) {
      return
    }
    event.preventDefault()
    event.currentTarget.focus()
    setResizing(true)
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // 老浏览器/测试环境无 pointer capture 时降级为普通 pointermove
    }
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: panelWidth,
      rafId: null,
      latestX: event.clientX,
      moved: false,
    }
  }

  const onResizerPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) {
      return
    }
    drag.latestX = event.clientX
    if (drag.latestX !== drag.startX) {
      drag.moved = true
    }
    if (drag.rafId !== null) {
      return
    }
    const flush = () => {
      const active = dragRef.current
      if (!active) {
        return
      }
      active.rafId = null
      const width = panelWidthForPointer(
        active.startWidth,
        active.startX,
        active.latestX,
        layoutMetrics.availableWidth,
        layoutMetrics.height
      )
      const ratio = ratioFromWidth(width, layoutMetrics.height)
      setPreferredRatio(ratio)
    }
    drag.rafId = requestAnimationFrame(flush)
  }

  const finishResizerDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) {
      return
    }
    if (drag.rafId !== null) {
      cancelAnimationFrame(drag.rafId)
      drag.rafId = null
    }
    const width = panelWidthForPointer(
      drag.startWidth,
      drag.startX,
      drag.latestX,
      layoutMetrics.availableWidth,
      layoutMetrics.height
    )
    dragRef.current = null
    setResizing(false)
    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch {
      // ignore
    }
    if (!drag.moved) {
      return
    }
    const clamped = clampPanelWidth(
      width,
      layoutMetrics.availableWidth,
      layoutMetrics.viewportWidth,
      layoutMetrics.height
    )
    const ratio = ratioFromWidth(clamped, layoutMetrics.height)
    setPreferredRatio(ratio)
    writeStoredPanelRatio(ratio)
  }

  const onResizerKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const next = adjustPanelWidthByKey(panelWidth, event.key, {
      availableWidth: layoutMetrics.availableWidth,
      shift: event.shiftKey,
      height: layoutMetrics.height,
    })
    if (next === null) {
      return
    }
    event.preventDefault()
    applyPanelWidth(next, true)
  }

  useEffect(() => {
    if (!panelOpen) {
      return
    }
    void loadMiniApps()
    // 面板打开后空闲分段预取全部预设 HTML（独立 chunk，不阻塞首屏；unmount/关闭时取消）
    const cancelPreload = preloadAllPresets()
    return cancelPreload
  }, [panelOpen])

  // 会话切换、实例停止/变化时修正选中项
  const effectiveSelectedId = useMemo(() => {
    if (selectedInstanceId && instances.some((item) => item.instanceId === selectedInstanceId)) {
      return selectedInstanceId
    }
    return instances[instances.length - 1]?.instanceId ?? null
  }, [instances, selectedInstanceId])

  // Dock 显示顺序：持久化 appId 顺序优先，新实例追加到末尾
  const orderedInstances = useMemo(
    () => sortDockInstances(instances, dockOrder),
    [instances, dockOrder]
  )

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

  // 面板从关闭→打开时默认落在桌面（首页）；若同时存在外部聚焦请求（miniapp_run/通知卡），
  // 后声明的 focusNonce effect 会覆盖回目标实例视图。桌面与运行中实例共存（切桌面不停止/不卸载实例）。
  useEffect(() => {
    if (panelOpen) {
      setShowList(true)
    }
  }, [panelOpen])

  // 新建实例时自动选中并进入实例视图：只对「本次新出现的实例」触发（首次渲染/切会话时
  // 已有实例不触发，避免把用户刚切到的桌面强行关回实例视图；点桌面图标运行仍会因新增而进入实例）。
  const knownIdsRef = useRef<Set<string> | null>(null)
  useEffect(() => {
    const current = new Set(instances.map((item) => item.instanceId))
    const previous = knownIdsRef.current
    knownIdsRef.current = current
    if (previous === null) {
      return
    }
    for (const id of current) {
      if (!previous.has(id)) {
        setSelectedInstanceId(id)
        setShowList(false)
      }
    }
  }, [instances])

  // 外部「聚焦请求」（AI 工具 miniapp_run 激活 / 通知卡点击）按 focusNonce 消费一次：
  // 只在 requestMiniAppFocus 自增 nonce 时切到目标 tab 并退出运行列表；instances 数组因
  // ready/semantic 状态 patch 生成的引用变化不得再次触发（否则用户打开列表会被立刻关回；
  // 同一实例重复激活也能因 nonce 变化重新选 tab/退出列表）。instances 只用来判断目标可用。
  const lastHandledFocusNonceRef = useRef(0)
  useEffect(() => {
    if (focusNonce === 0 || focusNonce === lastHandledFocusNonceRef.current) {
      return
    }
    if (!focusedInstanceId) {
      lastHandledFocusNonceRef.current = focusNonce
      return
    }
    if (!instances.some((item) => item.instanceId === focusedInstanceId)) {
      // 目标实例尚未出现在当前会话（如刚运行/切换会话的渲染间隙）：保留 nonce 等下一次渲染
      return
    }
    lastHandledFocusNonceRef.current = focusNonce
    setSelectedInstanceId(focusedInstanceId)
    setShowList(false)
  }, [focusNonce, focusedInstanceId, instances])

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

  // Owner 2026-12-31 / 复核 P1-1：UI 挂起入口（中断）——调用同一 choke point suspendMiniAppInstance
  //（先截屏，再释放 iframe/控制器，保留实例为 suspended 并显示占位+「运行」按钮）。
  const suspendInstance = async (instance: MiniAppInstance) => {
    if (suspendingId) {
      return
    }
    if (instance.status === 'suspended') {
      return
    }
    setSuspendingId(instance.instanceId)
    try {
      const result = await suspendMiniAppInstance(instance.instanceId)
      if (!result.ok) {
        setMiniAppNotice({ text: result.message ?? t('miniAppRunFailed', { message: '' }), error: true })
      }
    } finally {
      setSuspendingId(null)
    }
  }

  const selected = instances.find((item) => item.instanceId === effectiveSelectedId) ?? null
  const selectedRecord = selected ? getInstanceRecord(selected.instanceId) : undefined
  const selectedRecordName = selected
    ? appName(selected.appId) ?? selectedRecord?.name ?? null
    : null
  const showInstances = instances.length > 0 && !showList

  // Dock 溢出方向指示：滚动/尺寸变化时更新 data-can-scroll-left/right 与边缘 mask
  const updateDockScroll = () => {
    const el = dockRef.current
    if (!el) {
      return
    }
    const dirs = scrollDirections({
      scrollLeft: el.scrollLeft,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    })
    setDockCanScrollLeft(dirs.canScrollLeft)
    setDockCanScrollRight(dirs.canScrollRight)
  }

  useEffect(() => {
    updateDockScroll()
    const el = dockRef.current
    if (!el) {
      return
    }
    const onScroll = () => updateDockScroll()
    el.addEventListener('scroll', onScroll, { passive: true })
    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => updateDockScroll())
      ro.observe(el)
    }
    window.addEventListener('resize', updateDockScroll)
    return () => {
      el.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', updateDockScroll)
      ro?.disconnect()
    }
  }, [instances.length, panelWidth, panelOpen, isMobile, showList])

  // Dock 排序：appId 顺序持久化 + 键盘 Alt+ArrowLeft/Right
  const persistDockOrder = (nextOrder: string[]) => {
    const unique: string[] = []
    for (const id of nextOrder) {
      if (id && !unique.includes(id)) {
        unique.push(id)
      }
    }
    setDockOrder(unique)
    writeDockOrder(unique)
  }

  const moveDockByAppId = (appId: string, direction: -1 | 1) => {
    const current = orderedInstances.map((item) => item.appId)
    const from = current.indexOf(appId)
    const to = from + direction
    if (from < 0 || to < 0 || to >= current.length) {
      return
    }
    persistDockOrder(moveDockItem(current, from, to))
  }

  const onDockItemKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, appId: string) => {
    if (!event.altKey || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) {
      return
    }
    event.preventDefault()
    moveDockByAppId(appId, event.key === 'ArrowLeft' ? -1 : 1)
  }

  const onDockPointerDown = (
    event: ReactPointerEvent<HTMLButtonElement>,
    instance: MiniAppInstance
  ) => {
    if (event.pointerType === 'mouse' && event.button !== 0) {
      return
    }
    // 多指/多指针：已有活跃拖动时忽略后续按下的 pointer，避免覆盖 dockDragRef 导致拖动卡死
    if (dockDragRef.current) {
      return
    }
    dockMovedRef.current = false
    // React 18 合成事件 dispatch 结束后 currentTarget 置 null：先把目标元素存进局部/ref
    const targetEl = event.currentTarget
    const pointerId = event.pointerId
    const drag = {
      appId: instance.appId,
      startX: event.clientX,
      dragging: false,
      timer: null as ReturnType<typeof setTimeout> | null,
      pointerId,
      target: targetEl,
    }
    drag.timer = setTimeout(() => {
      drag.dragging = true
      dockMovedRef.current = true
      setDockDraggingId(drag.appId)
      try {
        targetEl.setPointerCapture?.(pointerId)
      } catch {
        // ignore（pointer capture 失败时 window 监听兜底）
      }
    }, 500)
    dockDragRef.current = drag
  }

  // window 级 pointerup/pointercancel 兜底：指针在 Dock 外松手也能完成拖动/复位（不依赖 capture）
  useEffect(() => {
    const onWindowPointerUp = (event: PointerEvent) => {
      if (!dockDragRef.current) {
        return
      }
      // 多指：只响应发起拖动的那根指针的抬起/取消（其余 pointer 不影响当前拖动）
      if (typeof event.pointerId === 'number' && event.pointerId !== dockDragRef.current.pointerId) {
        return
      }
      finishDockDrag()
    }
    window.addEventListener('pointerup', onWindowPointerUp, true)
    window.addEventListener('pointercancel', onWindowPointerUp, true)
    return () => {
      window.removeEventListener('pointerup', onWindowPointerUp, true)
      window.removeEventListener('pointercancel', onWindowPointerUp, true)
    }
  }, [])

  const reorderDockAt = (clientX: number) => {
    const drag = dockDragRef.current
    if (!drag || !drag.dragging) {
      return
    }
    const el = dockRef.current
    if (!el) {
      return
    }
    const items = [...el.querySelectorAll<HTMLElement>('[data-testid="miniapp-instance-tab"]')]
    const target = items.find((item) => {
      const rect = item.getBoundingClientRect()
      return clientX >= rect.left && clientX <= rect.right
    })
    if (!target) {
      return
    }
    const targetAppId = target.getAttribute('data-app-id') ?? ''
    if (!targetAppId || targetAppId === drag.appId) {
      return
    }
    const current = items.map((item) => item.getAttribute('data-app-id') ?? '')
    const from = current.indexOf(drag.appId)
    const to = current.indexOf(targetAppId)
    if (from < 0 || to < 0) {
      return
    }
    const next = moveDockItem(current, from, to)
    setDockOrder(next)
  }

  const onDockPointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    // 多指：只跟踪发起拖动的指针
    if (dockDragRef.current && event.pointerId !== dockDragRef.current.pointerId) {
      return
    }
    reorderDockAt(event.clientX)
  }

  // capture 生效时 pointermove 会持续发到按钮；未 capture 时 window 监听兜底
  useEffect(() => {
    const onWindowPointerMove = (event: PointerEvent) => {
      if (dockDragRef.current?.dragging && event.pointerId === dockDragRef.current.pointerId) {
        reorderDockAt(event.clientX)
      }
    }
    window.addEventListener('pointermove', onWindowPointerMove, true)
    return () => {
      window.removeEventListener('pointermove', onWindowPointerMove, true)
    }
  }, [])

  const finishDockDrag = (event?: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dockDragRef.current
    if (!drag) {
      return
    }
    // 多指：按钮上的 pointerup/cancel 只处理发起拖动的指针
    if (event && typeof event.pointerId === 'number' && event.pointerId !== drag.pointerId) {
      return
    }
    // 先清 ref（防重入：pointerup 可能同时来自 window 与按钮），再处理释放/持久化
    dockDragRef.current = null
    if (drag.timer) {
      clearTimeout(drag.timer)
    }
    if (drag.target) {
      try {
        drag.target.releasePointerCapture?.(drag.pointerId)
      } catch {
        // ignore
      }
    }
    if (drag.dragging) {
      setDockDraggingId(null)
      // 持久化当前顺序（含拖动过的新顺序）
      const current = [...(dockRef.current?.querySelectorAll<HTMLElement>('[data-testid="miniapp-instance-tab"]') ?? [])].map(
        (item) => item.getAttribute('data-app-id') ?? ''
      )
      persistDockOrder(current)
    }
    // 延迟重置 click 抑制，保证 pointerup 后的 click 不触发选择
    setTimeout(() => {
      dockMovedRef.current = false
    }, 0)
  }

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
      ref={panelRef}
      className={clsx(
        styles.panel,
        isMobile && styles.mobile,
        !panelOpen && styles.panelHidden,
        resizing && styles.panelResizing
      )}
      style={
        isMobile
          ? undefined
          : {
              width: `${panelWidth}px`,
              // CSS 变量供内部/子元素使用；宽度唯一来源是 panelWidth 状态（已 clamp）
              ['--miniapp-panel-width' as string]: `${panelWidth}px`,
            }
      }
      aria-label={t('miniAppPanelTitle')}
      aria-hidden={!panelOpen}
      id="miniapp-panel"
      data-testid="miniapp-panel"
      data-open={panelOpen ? '1' : '0'}
      data-mobile={isMobile ? '1' : '0'}
      data-active-session={activeSessionId ?? ''}
      data-width={isMobile ? '' : String(panelWidth)}
      data-ratio={isMobile ? '' : actualRatio.toFixed(4)}
      data-split={isSplitActive ? '1' : '0'}
      data-split-columns={String(splitColumns)}
      data-show-list={showList ? '1' : '0'}
      data-selected-id={effectiveSelectedId ?? ''}
      data-instance-statuses={instances.map((item) => `${item.instanceId}:${item.status}:${item.title}:${item.actions.length}`).join(',')}
    >
      {!isMobile && panelOpen ? (
        <div
          className={styles.resizer}
          role="separator"
          aria-orientation="vertical"
          aria-label={t('miniAppResizePanel')}
          aria-controls="miniapp-panel"
          aria-valuemin={widthBounds.min}
          aria-valuemax={widthBounds.max}
          aria-valuenow={panelWidth}
          aria-valuetext={`${t('miniAppPanelWidthValue', { width: panelWidth })} · ${Math.round(actualRatio * 100)}%`}
          tabIndex={0}
          data-testid="miniapp-panel-resizer"
          onPointerDown={onResizerPointerDown}
          onPointerMove={onResizerPointerMove}
          onPointerUp={finishResizerDrag}
          onPointerCancel={finishResizerDrag}
          onKeyDown={onResizerKeyDown}
          onDoubleClick={resetPanelWidth}
        />
      ) : null}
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
          <span className={styles.headerTitle}>
            {showInstances ? t('miniAppPanelTitle') : t('miniAppDesktopTitle')}
          </span>
        )}
        {showInstances && instances.length > 0 ? (
          <span
            className={styles.headerMeta}
            title={selectedRecordName ?? selected?.title ?? undefined}
            data-testid="miniapp-header-current"
            data-app-id={selected?.appId ?? ''}
          >
            {selected ? (
              <span className={styles.headerIcon}>
                <AppIcon
                  icon={selectedRecord?.icon ?? apps.find((app) => app.id === selected.appId)?.icon}
                  appId={selected.appId}
                  name={selectedRecordName ?? selected.title ?? selected.appId}
                  size={24}
                />
              </span>
            ) : null}
            <span className={styles.headerCount}>
              {instances.length}/{MAX_MINIAPP_PER_SESSION}
            </span>
            {selected ? (
              <>
                {' · '}
                <span className={styles.headerName} data-testid="miniapp-header-name">
                  {selectedRecordName ?? selected.title ?? selected.appId}
                </span>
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
          {showInstances && selected && selected.status !== 'suspended' ? (
            <button
              type="button"
              className={styles.iconButton}
              aria-label={suspendingId === selected.instanceId ? t('miniAppSuspending') : t('miniAppSuspend')}
              title={suspendingId === selected.instanceId ? t('miniAppSuspending') : t('miniAppSuspendHint')}
              aria-busy={suspendingId === selected.instanceId ? 'true' : undefined}
              data-testid="miniapp-suspend-button"
              disabled={suspendingId === selected.instanceId}
              onClick={() => {
                void suspendInstance(selected)
              }}
            >
              {suspendingId === selected.instanceId ? (
                <span className={styles.spinIcon} aria-hidden="true">
                  <IconLoadingOutline16 />
                </span>
              ) : (
                <IconPauseOutline16 />
              )}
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
          {showInstances && !isMobile && instances.length >= 2 ? (
            <button
              type="button"
              className={clsx(styles.iconButton, splitView && styles.iconButtonActive)}
              aria-label={splitView ? t('miniAppSingleView') : t('miniAppSplitView')}
              aria-pressed={splitView}
              title={splitView ? t('miniAppSingleView') : t('miniAppSplitView')}
              data-testid="miniapp-split-toggle"
              onClick={toggleSplitView}
            >
              <IconColumnsOutline16 />
            </button>
          ) : null}
          {showInstances && !isMobile ? (
            <button
              type="button"
              className={styles.iconButton}
              aria-label={t('miniAppOpenDesktop')}
              title={t('miniAppOpenDesktop')}
              data-testid="miniapp-open-desktop"
              onClick={() => setShowList(true)}
            >
              <IconDesktopOutline16 />
            </button>
          ) : null}
          {instances.length > 0 ? (
            <button
              type="button"
              className={styles.backButton}
              aria-label={showList ? t('miniAppBackToRunning') : t('miniAppOpenFromList')}
              title={showList ? t('miniAppBackToRunning') : t('miniAppOpenFromList')}
              data-testid="miniapp-toggle-list"
              onClick={() => setShowList((value) => !value)}
            >
              {showList ? t('miniAppBackToRunning') : t('miniAppDesktopLabel')}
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
          {isSplitActive ? (
            <div
              className={styles.framesSplit}
              data-testid="miniapp-split-frames"
              data-columns={String(splitColumns)}
              style={{ ['--miniapp-split-columns' as string]: String(splitColumns) }}
            >
              {instances.map((instance) => {
                const label = appName(instance.appId) ?? instance.title ?? instance.appId
                const active = instance.instanceId === effectiveSelectedId
                return (
                  <div
                    key={instance.instanceId}
                    className={clsx(
                      styles.splitCell,
                      active && styles.splitCellActive,
                      splitColumns === 1 && styles.splitCellStacked
                    )}
                    data-testid="miniapp-split-cell"
                    data-instance-id={instance.instanceId}
                    data-active={active ? '1' : '0'}
                  >
                    <div className={styles.splitCellHeader}>
                      <button
                        type="button"
                        className={styles.splitCellFocus}
                        aria-label={`${t('miniAppFocus')} ${label}`}
                        aria-pressed={active}
                        title={label}
                        data-testid="miniapp-split-focus"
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
                        {instance.status === 'suspended' ? (
                          <span className={styles.tabSuspendedDot} aria-hidden="true" />
                        ) : null}
                        <span className={styles.splitCellName}>{label}</span>
                      </button>
                      <button
                        type="button"
                        className={styles.tabClose}
                        aria-label={
                          suspendingId === instance.instanceId
                            ? t('miniAppSuspending')
                            : `${t('miniAppSuspend')} ${label}`
                        }
                        title={
                          suspendingId === instance.instanceId
                            ? t('miniAppSuspending')
                            : t('miniAppSuspendHint')
                        }
                        aria-busy={suspendingId === instance.instanceId ? 'true' : undefined}
                        data-testid="miniapp-split-suspend"
                        data-instance-id={instance.instanceId}
                        disabled={instance.status === 'suspended' || suspendingId === instance.instanceId}
                        onClick={(event) => {
                          event.stopPropagation()
                          void suspendInstance(instance)
                        }}
                      >
                        {suspendingId === instance.instanceId ? (
                          <span className={styles.spinIcon} aria-hidden="true">
                            <IconLoadingOutline16 />
                          </span>
                        ) : (
                          <IconPauseOutline16 />
                        )}
                      </button>
                      <button
                        type="button"
                        className={styles.tabClose}
                        aria-label={`${t('miniAppStop')} ${label}`}
                        title={t('miniAppStop')}
                        data-testid="miniapp-split-close"
                        onClick={() => stopMiniAppInstance(instance.instanceId)}
                      >
                        <IconCloseOutline16 />
                      </button>
                    </div>
                    <MiniAppInstanceSlot
                      instance={instance}
                      visible
                      suspending={suspendingId === instance.instanceId}
                    />
                  </div>
                )
              })}
            </div>
          ) : (
            <div className={styles.frames}>
              {instances.map((instance) => (
                <MiniAppInstanceSlot
                  key={instance.instanceId}
                  instance={instance}
                  visible={instance.instanceId === effectiveSelectedId}
                  suspending={suspendingId === instance.instanceId}
                />
              ))}
            </div>
          )}

          {/* 底部 Dock（任务栏）：仅图标无标题；横向溢出隐藏滚动条 + 左右渐隐蒙层（MagicUI 风格）；
              长按 500ms 拖动重排（项间交换）+ 键盘 Alt+ArrowLeft/Right；持久化 chat-demo:miniapp-dock-order */}
          <div
            className={styles.dock}
            data-testid="miniapp-dock"
            data-can-scroll-left={dockCanScrollLeft ? '1' : '0'}
            data-can-scroll-right={dockCanScrollRight ? '1' : '0'}
            data-dragging-id={dockDraggingId ?? ''}
            data-dock-order={orderedInstances.map((item) => item.appId).join(',')}
          >
            {/* 常驻桌面/home 入口：任何实例状态下都能一键回桌面，不停止/不卸载运行中实例 */}
            <button
              type="button"
              className={styles.dockHome}
              aria-label={t('miniAppOpenDesktop')}
              title={t('miniAppOpenDesktop')}
              data-testid="miniapp-dock-desktop"
              onClick={() => setShowList(true)}
            >
              <IconDesktopOutline16 />
            </button>
            <div
              ref={dockRef}
              className={styles.dockScroller}
              role="tablist"
              aria-label={t('miniAppTabsLabel')}
              style={{
                maskImage:
                  dockCanScrollLeft && dockCanScrollRight
                    ? 'linear-gradient(to right, transparent, black 18px, black calc(100% - 18px), transparent)'
                    : dockCanScrollLeft
                      ? 'linear-gradient(to right, transparent, black 18px)'
                      : dockCanScrollRight
                        ? 'linear-gradient(to right, black calc(100% - 18px), transparent)'
                        : undefined,
                WebkitMaskImage:
                  dockCanScrollLeft && dockCanScrollRight
                    ? 'linear-gradient(to right, transparent, black 18px, black calc(100% - 18px), transparent)'
                    : dockCanScrollLeft
                      ? 'linear-gradient(to right, transparent, black 18px)'
                      : dockCanScrollRight
                        ? 'linear-gradient(to right, black calc(100% - 18px), transparent)'
                        : undefined,
              }}
            >
              {orderedInstances.map((instance) => {
                const label = appName(instance.appId) ?? instance.title ?? instance.appId
                const record = getInstanceRecord(instance.instanceId)
                const icon = record?.icon ?? apps.find((app) => app.id === instance.appId)?.icon
                const active = instance.instanceId === effectiveSelectedId
                const dragging = dockDraggingId === instance.appId
                return (
                  <div
                    key={instance.instanceId}
                    className={clsx(styles.dockItem, active && styles.dockItemActive, dragging && styles.dockItemDragging)}
                    data-testid="miniapp-instance-tab"
                    data-instance-id={instance.instanceId}
                    data-app-id={instance.appId}
                    data-status={instance.status}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={active}
                      className={styles.dockMain}
                      title={label}
                      aria-label={label}
                      onClick={() => {
                        if (dockMovedRef.current) {
                          return
                        }
                        setSelectedInstanceId(instance.instanceId)
                        focusMiniAppInstance(instance.instanceId)
                      }}
                      onKeyDown={(event) => onDockItemKeyDown(event, instance.appId)}
                      onPointerDown={(event) => onDockPointerDown(event, instance)}
                      onPointerMove={onDockPointerMove}
                      onPointerUp={(event) => finishDockDrag(event)}
                      onPointerCancel={(event) => finishDockDrag(event)}
                    >
                      <AppIcon
                        icon={icon}
                        appId={instance.appId}
                        name={label}
                        size={28}
                      />
                      {instance.status === 'loading' ? (
                        <span className={styles.dockSpinner} aria-hidden="true">
                          <IconLoadingOutline16 />
                        </span>
                      ) : null}
                      {instance.status === 'error' ? (
                        <span className={styles.dockError} aria-hidden="true" />
                      ) : null}
                      {instance.status === 'suspended' ? (
                        <span
                          className={styles.dockSuspendedDot}
                          aria-hidden="true"
                          data-testid="miniapp-tab-suspended-dot"
                        />
                      ) : null}
                    </button>
                    <button
                      type="button"
                      className={clsx(styles.dockClose, styles.dockSuspend)}
                      aria-label={
                        suspendingId === instance.instanceId
                          ? t('miniAppSuspending')
                          : `${t('miniAppSuspend')} ${label}`
                      }
                      title={
                        suspendingId === instance.instanceId
                          ? t('miniAppSuspending')
                          : t('miniAppSuspendHint')
                      }
                      aria-busy={suspendingId === instance.instanceId ? 'true' : undefined}
                      data-testid="miniapp-tab-suspend"
                      data-instance-id={instance.instanceId}
                      disabled={instance.status === 'suspended' || suspendingId === instance.instanceId}
                      onClick={(event) => {
                        event.stopPropagation()
                        void suspendInstance(instance)
                      }}
                    >
                      {suspendingId === instance.instanceId ? (
                        <span className={styles.spinIcon} aria-hidden="true">
                          <IconLoadingOutline16 />
                        </span>
                      ) : (
                        <IconPauseOutline16 />
                      )}
                    </button>
                    <button
                      type="button"
                      className={styles.dockClose}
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
                className={styles.dockAdd}
                aria-label={t('miniAppOpenFromList')}
                title={t('miniAppOpenFromList')}
                data-testid="miniapp-open-list"
                onClick={() => setShowList(true)}
              >
                +
              </button>
            </div>
            {dockCanScrollLeft ? (
              <button
                type="button"
                className={clsx(styles.dockFade, styles.dockFadeLeft)}
                aria-label={t('miniAppDockScrollLeft')}
                data-testid="miniapp-dock-scroll-left"
                onClick={() => dockRef.current?.scrollBy({ left: -160, behavior: 'smooth' })}
              >
                ‹
              </button>
            ) : null}
            {dockCanScrollRight ? (
              <button
                type="button"
                className={clsx(styles.dockFade, styles.dockFadeRight)}
                aria-label={t('miniAppDockScrollRight')}
                data-testid="miniapp-dock-scroll-right"
                onClick={() => dockRef.current?.scrollBy({ left: 160, behavior: 'smooth' })}
              >
                ›
              </button>
            ) : null}
          </div>
        </>
      ) : (
        <MiniAppDesktop
          activeSessionId={activeSessionId}
          onRunInstance={(instanceId) => {
            setSelectedInstanceId(instanceId)
            setShowList(false)
          }}
        />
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
  suspending = false,
}: {
  instance: MiniAppInstance
  visible: boolean
  /** 当前实例正处于挂起中（Owner 2026-12-31：覆盖层可见「挂起中…」） */
  suspending?: boolean
}) => {
  const t = useTranslate()
  const slotRef = useRef<HTMLDivElement>(null)
  // 每渲染读取最新记录（元数据/源码编辑后 host 会同步实例 record）；订阅 apps 使列表/元数据变更触发重渲染
  useMiniApp((state) => state.apps)
  const record = getInstanceRecord(instance.instanceId)
  const suspended = instance.status === 'suspended'
  // 恢复（「运行」）点击后的启动中状态：按钮禁用+spinner+「启动中…」，overlay 显示到实例
  // 进入 loading（由既有 loading overlay 以「启动中…」接管）或 ready/error（结束）
  const [starting, setStarting] = useState(false)

  useLayoutEffect(() => {
    attachMiniAppSlot(instance.instanceId, slotRef.current)
    return () => {
      attachMiniAppSlot(instance.instanceId, null)
    }
    // 挂起会移除 iframe 条目、恢复会新建 iframe 条目：suspended 变化时重新登记槽位
  }, [instance.instanceId, suspended])

  // 实例记录同步（如外部 miniapp_update 已更新 injectedHtml）时 frameHost 在 run 创建时已建 iframe；
  // 若因记录缺失尚未建（极少见），onLoad 兜底标记 ready。
  useEffect(() => {
    if (record) {
      markMiniAppLoaded(instance.instanceId)
    }
  }, [record, instance.instanceId])

  // 启动中结束：实例进入 ready/error（或已不再是 suspended/loading）时复位
  useEffect(() => {
    if (starting && instance.status !== 'suspended' && instance.status !== 'loading') {
      setStarting(false)
    }
  }, [starting, instance.status])

  const overlayHost = getInstanceOverlayContainer(instance.instanceId)
  const onResume = async () => {
    if (starting) {
      return
    }
    setStarting(true)
    const result = await resumeMiniAppInstance(instance.instanceId)
    if (!result.ok) {
      setMiniAppNotice({ text: result.message ?? t('miniAppRunFailed', { message: '' }), error: true })
      setStarting(false)
    }
  }

  const suspendingOverlay = suspending && !suspended && !starting ? (
    <div
      className={overlayHost ? clsx(styles.suspendingOverlay, styles.loadingOverlayLive) : clsx(styles.suspendingOverlay, styles.suspendingOverlaySlot)}
      role="status"
      aria-live="polite"
      data-testid="miniapp-suspending"
    >
      <span className={styles.spinIcon} aria-hidden="true">
        <IconLoadingOutline16 />
      </span>
      <span>{t('miniAppSuspending')}</span>
    </div>
  ) : null

  return (
    <div
      ref={slotRef}
      className={clsx(styles.frameWrap, !visible && styles.frameHidden)}
      data-testid="miniapp-instance"
      data-instance-id={instance.instanceId}
      data-visible={visible ? '1' : '0'}
      data-suspending={suspending ? '1' : undefined}
      data-starting={starting ? '1' : undefined}
    >
      {!record ? <div className={styles.empty}>{t('miniAppLoading')}</div> : null}
      {suspended ? (
        <div className={styles.suspended} data-testid="miniapp-suspended">
          {instance.screenshot ? (
            <img
              className={styles.suspendedShot}
              src={instance.screenshot.dataUrl}
              alt=""
              draggable={false}
              data-testid="miniapp-suspended-shot"
            />
          ) : (
            <div className={styles.suspendedFallback} aria-hidden="true" />
          )}
          <button
            type="button"
            className={styles.resumeButton}
            data-testid="miniapp-resume-button"
            aria-busy={starting ? 'true' : undefined}
            aria-label={starting ? t('miniAppStarting') : t('miniAppResume')}
            title={starting ? t('miniAppStarting') : t('miniAppResume')}
            disabled={starting}
            onClick={(event) => {
              event.stopPropagation()
              void onResume()
            }}
          >
            {starting ? (
              <span className={styles.spinIcon} aria-hidden="true">
                <IconLoadingOutline16 />
              </span>
            ) : (
              <IconPlayOutline16 />
            )}
            <span>{starting ? t('miniAppStarting') : t('miniAppResume')}</span>
          </button>
        </div>
      ) : null}
      {starting && suspended ? (
        <div
          className={styles.startingOverlay}
          role="status"
          aria-live="polite"
          data-testid="miniapp-starting"
        >
          <span className={styles.spinIcon} aria-hidden="true">
            <IconLoadingOutline16 />
          </span>
          <span>{t('miniAppStarting')}</span>
        </div>
      ) : null}
      {overlayHost
        ? createPortal(
            <>
              {suspendingOverlay}
              {instance.status === 'loading' ? (
                <div
                  className={clsx(styles.loadingOverlay, styles.loadingOverlayLive)}
                  role="status"
                  aria-live="polite"
                  data-testid={starting ? 'miniapp-starting' : 'miniapp-loading-overlay'}
                >
                  <span className={styles.spinIcon} aria-hidden="true">
                    <IconLoadingOutline16 />
                  </span>
                  <span>{starting ? t('miniAppStarting') : t('miniAppLoading')}</span>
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
        : suspendingOverlay}
    </div>
  )
}
