/**
 * 小程序运行实例的永久 iframe 宿主（模块级 DOM，不随 React 卸载）。
 *
 * 为什么不用「React 渲染 iframe + 隐藏时卸载/移动」：
 * - 浏览器对 iframe 跨父节点 appendChild 会重新加载文档（Chromium / WebKit 实测均会重建
 *   contentWindow，小游戏状态丢失）；`moveBefore` 仅 Chromium 支持，WebKit 不支持；
 * - 对祖先节点 `display:none` 隐藏/恢复不会卸载 iframe（两引擎实测保留 contentWindow 与 JS 状态）。
 *
 * 方案：
 * - 单一固定层 `#fde2e-miniapp-frame-layer`（position:fixed; inset:0; pointer-events:none; z-index:35）
 *   挂在 document.body，永久持有每个实例的 `<div holder><iframe sandbox="allow-scripts" srcdoc=...></iframe></div>`；
 * - 面板/Shell 只渲染一个空槽位 `<div data-testid="miniapp-instance">`，通过 `attachMiniAppSlot(instanceId, el)`
 *   登记；本模块读取槽位 getBoundingClientRect 把 holder 定位到同一矩形（不移动 DOM 节点）；
 *   可见时 holder `display:block`，不可见/收起/返回会话/切 tab 时 holder `display:none`（或整层 display:none），
 *   节点与 contentWindow 保留；
 * - 切会话/切列表/收起面板/移动端返回会话/切换 tab 只是改可见性，永不重新加载 iframe；仅源码编辑
 *   （injectedHtml 变化）或重新运行才更新 srcdoc；
 * - DPR 自适配：Chromium 对 sandbox iframe（OOPIF）在 device emulation/DPR≠1 时会把子文档
 *   innerWidth/innerHeight 按 1/dpr 缩小（390×695 → 260×463，导致小程序只渲染左上 ~4/9 区域）。
 *   运行时上报 `fde2e:miniapp:env {width,height}`，本模块比较“iframe 元素宽度 / 子文档 innerWidth”
 *   得到有效缩放比 r，设置 iframe 元素尺寸 = 槽位尺寸 × comp、CSS transform scale(1/comp)
 *   （comp = 槽位宽 × 当前comp / innerWidth，迭代收敛；普通浏览器 comp=1 无变化），
 *   使子文档拿到真实逻辑尺寸且视觉铺满槽位。
 */
import type { MiniAppRecord } from './storage.js'

export type MiniAppFrameEnv = {
  width: number
  height: number
  orientation: 'portrait' | 'landscape'
  device: 'mobile' | 'desktop'
}

type FrameEntry = {
  instanceId: string
  appId: string
  name: string
  holder: HTMLDivElement
  iframe: HTMLIFrameElement
  /** 覆盖层挂载点（loading/error；React portal 渲染，位于 iframe 之上、同在 holder 内） */
  overlay: HTMLDivElement
  injectedHtml: string
  slot: HTMLElement | null
  rect: { left: number; top: number; width: number; height: number } | null
  visible: boolean
  /** DPR/容器自适配缩放补偿（1=未补偿；仅当 iframe 内视口与元素尺寸不一致时 ≠1） */
  compW: number
  compH: number
  /** 锁定的内在缩放比（子文档视口 / 元素 CSS 尺寸）；首次显示时观测并锁定，避免 Chromium OOPIF 视口在
   *  resize 后偶发回退导致补偿振荡；槽位尺寸明显变化时解锁重新观测 */
  lockedScaleW: number | null
  lockedScaleH: number | null
  /** 上次解锁时的槽位尺寸（用于判断是否需要重新观测） */
  observedRectW: number
  observedRectH: number
  lastEnv: MiniAppFrameEnv | null
  onLoad: () => void
}

const FRAME_LAYER_ID = 'fde2e-miniapp-frame-layer'
const frames = new Map<string, FrameEntry>()
let layer: HTMLDivElement | null = null
let resizeObserver: ResizeObserver | null = null
let interval: ReturnType<typeof setInterval> | null = null
let listenersBound = false

const hasDom = (): boolean =>
  typeof document !== 'undefined' &&
  typeof document.createElement === 'function' &&
  typeof window !== 'undefined'

const isMobileViewport = (): boolean => {
  if (!hasDom()) {
    return false
  }
  try {
    return window.matchMedia('(max-width: 767px)').matches
  } catch {
    return (window.innerWidth || 0) < 768
  }
}

const round3 = (value: number): number => Math.round(value * 1000) / 1000
const clampComp = (value: number): number => Math.min(4, Math.max(0.5, value))

const ensureLayer = (): HTMLDivElement | null => {
  if (!hasDom()) {
    return null
  }
  if (layer && layer.isConnected) {
    return layer
  }
  const existing = document.getElementById(FRAME_LAYER_ID)
  if (existing instanceof HTMLElement) {
    layer = existing as HTMLDivElement
    return layer
  }
  const body = document.body
  if (!body) {
    return null
  }
  const el = document.createElement('div')
  el.id = FRAME_LAYER_ID
  el.setAttribute('data-testid', 'miniapp-frame-layer')
  el.style.cssText =
    'position:fixed;left:0;top:0;right:0;bottom:0;z-index:35;pointer-events:none;display:none;overflow:visible;'
  body.appendChild(el)
  layer = el
  return el
}

const bindGlobalListeners = (): void => {
  if (listenersBound || !hasDom()) {
    return
  }
  listenersBound = true
  const sync = () => syncFrameLayer()
  window.addEventListener('resize', sync, { passive: true })
  window.addEventListener('scroll', sync, { capture: true, passive: true })
  try {
    window.visualViewport?.addEventListener('resize', sync)
    window.visualViewport?.addEventListener('scroll', sync)
  } catch {
    // ignore
  }
  document.addEventListener('visibilitychange', sync)
}

const ensureInterval = (): void => {
  if (!hasDom()) {
    return
  }
  if (frames.size === 0) {
    if (interval !== null) {
      clearInterval(interval)
      interval = null
    }
    return
  }
  if (interval === null) {
    // 兜底：槽位位置可能因头部/横幅/键盘变化而不触发 resize（位置变了尺寸没变）。
    interval = setInterval(() => syncFrameLayer(), 200)
  }
}

const applyIframeSize = (entry: FrameEntry): void => {
  const rect = entry.rect
  if (!rect) {
    return
  }
  const { iframe } = entry
  iframe.style.width = `${Math.max(1, round3(rect.width * entry.compW))}px`
  iframe.style.height = `${Math.max(1, round3(rect.height * entry.compH))}px`
  // DPR/容器补偿（Chromium sandbox OOPIF 在 DPR≠1/设备模拟下会把子文档视口按 1/dpr 缩小：
  // 390 元素 → 260 视口）：观测到内在缩放比后把元素 CSS 尺寸放大 1/scale 倍，使子文档拿到
  // 真实逻辑尺寸（innerWidth==槽位宽）；放大后的元素由 holder overflow:hidden 裁到槽位大小，
  // 子文档内容按 1:1 铺满槽位 → comp>1 不再叠加 transform（否则视觉二度缩小）。
  // 仅 comp<1（视口比元素大，如未来环境）才用 scale(1/comp) 放大视觉。
  iframe.style.transform =
    entry.compW < 1 || entry.compH < 1
      ? `scale(${round3(1 / entry.compW)}, ${round3(1 / entry.compH)})`
      : ''
}

const hideEntry = (entry: FrameEntry): void => {
  if (entry.visible) {
    entry.visible = false
  }
  entry.rect = null
  entry.holder.style.display = 'none'
}

/** 记录一次 env 观测：首次观测（或槽位尺寸变化后）锁定内在缩放比，comp = 1/scale 一次到位 */
const observeScale = (entry: FrameEntry, env: MiniAppFrameEnv): void => {
  const rect = entry.rect
  if (!rect || !entry.visible || !(env.width > 0) || !(env.height > 0)) {
    return
  }
  // 槽位尺寸明显变化（>8%）→ 解锁重新观测
  if (
    entry.lockedScaleW !== null &&
    (Math.abs(rect.width - entry.observedRectW) > rect.width * 0.08 ||
      Math.abs(rect.height - entry.observedRectH) > rect.height * 0.08)
  ) {
    entry.lockedScaleW = null
    entry.lockedScaleH = null
  }
  if (entry.lockedScaleW === null || entry.lockedScaleH === null) {
    // 首次观测：此时 comp 应为 1（元素 == 槽位），env / 槽位 = 内在缩放比（正常浏览器 1；Chromium OOPIF+DPR 为 1/dpr）
    const scaleW = env.width / rect.width
    const scaleH = env.height / rect.height
    if (!Number.isFinite(scaleW) || !Number.isFinite(scaleH) || scaleW <= 0 || scaleH <= 0) {
      return
    }
    entry.lockedScaleW = scaleW
    entry.lockedScaleH = scaleH
    entry.observedRectW = rect.width
    entry.observedRectH = rect.height
    const targetW = clampComp(1 / scaleW)
    const targetH = clampComp(1 / scaleH)
    if (Math.abs(targetW - entry.compW) > 0.01 || Math.abs(targetH - entry.compH) > 0.01) {
      entry.compW = round3(targetW)
      entry.compH = round3(targetH)
      applyIframeSize(entry)
    }
  }
}

const envHintFor = (rect: { width: number; height: number }): MiniAppFrameEnv => {
  const width = Math.max(1, Math.round(rect.width))
  const height = Math.max(1, Math.round(rect.height))
  return {
    width,
    height,
    orientation: width > height ? 'landscape' : 'portrait',
    device: isMobileViewport() ? 'mobile' : 'desktop',
  }
}

const postEnvHint = (entry: FrameEntry): void => {
  if (!entry.rect) {
    return
  }
  try {
    entry.iframe.contentWindow?.postMessage(
      { type: 'fde2e:miniapp:env', env: envHintFor(entry.rect) },
      '*'
    )
  } catch {
    // ignore
  }
}

/** 按当前槽位矩形成员同步所有 holder 的可见性与位置；不动 DOM 父子关系（保活） */
export const syncFrameLayer = (): void => {
  if (!hasDom()) {
    return
  }
  let anyVisible = false
  for (const entry of frames.values()) {
    const slot = entry.slot
    const connected = !!slot && slot.isConnected && !!(layer && layer.isConnected)
    let rect: DOMRect | null = null
    if (connected && slot) {
      const bounding = slot.getBoundingClientRect()
      if (bounding.width >= 2 && bounding.height >= 2) {
        rect = bounding
      }
    }
    if (!rect) {
      hideEntry(entry)
      continue
    }
    const prev = entry.rect
    const moved =
      !prev ||
      Math.abs(prev.left - rect.left) > 0.5 ||
      Math.abs(prev.top - rect.top) > 0.5 ||
      Math.abs(prev.width - rect.width) > 0.5 ||
      Math.abs(prev.height - rect.height) > 0.5
    entry.rect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
    const holder = entry.holder
    holder.style.display = 'block'
    holder.style.left = `${round3(rect.left)}px`
    holder.style.top = `${round3(rect.top)}px`
    holder.style.width = `${round3(rect.width)}px`
    holder.style.height = `${round3(rect.height)}px`
    const becameVisible = !entry.visible
    entry.visible = true
    if (moved || becameVisible) {
      applyIframeSize(entry)
    }
    if (becameVisible) {
      // 显示/尺寸变化时通知运行时设备与逻辑容器尺寸（会触发其派发 env 事件）
      postEnvHint(entry)
    } else if (moved) {
      postEnvHint(entry)
    }
    if (moved || becameVisible) {
      // 已有上次 env 观测时先按它计算补偿（避免等待回包期间闪一帧错误尺寸）
      if (entry.lastEnv) {
        observeScale(entry, entry.lastEnv)
      }
    }
    anyVisible = true
  }
  const el = ensureLayer()
  if (el) {
    el.style.display = anyVisible ? 'block' : 'none'
  }
}

/**
 * 创建/复用实例 iframe（模块级持有；仅创建一次；记录 injectedHtml 不重复设置 srcdoc）。
 * 返回 iframe（Node 环境返回 null）。
 */
export const ensureInstanceFrame = (
  instanceId: string,
  record: MiniAppRecord,
  onLoad: () => void
): HTMLIFrameElement | null => {
  bindGlobalListeners()
  const existing = frames.get(instanceId)
  if (existing) {
    syncInstanceFrameRecord(instanceId, record)
    return existing.iframe
  }
  const el = ensureLayer()
  if (!el) {
    return null
  }
  const holder = document.createElement('div')
  holder.setAttribute('data-testid', 'miniapp-frame-holder')
  holder.setAttribute('data-instance-id', instanceId)
  holder.setAttribute('data-stashed', '1')
  holder.style.cssText =
    'position:fixed;left:0;top:0;width:0;height:0;display:none;overflow:hidden;pointer-events:auto;background:transparent;'
  const iframe = document.createElement('iframe')
  iframe.setAttribute('data-testid', 'miniapp-frame')
  iframe.setAttribute('data-instance-id', instanceId)
  iframe.setAttribute('data-app-id', record.id)
  iframe.setAttribute('sandbox', 'allow-scripts')
  iframe.setAttribute('title', record.name)
  iframe.style.cssText =
    'display:block;position:absolute;left:0;top:0;width:100%;height:100%;border:0;background:#ffffff;transform-origin:0 0;'
  const overlay = document.createElement('div')
  overlay.setAttribute('data-testid', 'miniapp-frame-overlay')
  overlay.style.cssText = 'position:absolute;inset:0;display:block;pointer-events:none;'
  const entry: FrameEntry = {
    instanceId,
    appId: record.id,
    name: record.name,
    holder,
    iframe,
    overlay,
    injectedHtml: record.injectedHtml,
    slot: null,
    rect: null,
    visible: false,
    compW: 1,
    compH: 1,
    lockedScaleW: null,
    lockedScaleH: null,
    observedRectW: 0,
    observedRectH: 0,
    lastEnv: null,
    onLoad,
  }
  iframe.addEventListener('load', () => {
    entry.onLoad()
  })
  holder.appendChild(iframe)
  holder.appendChild(overlay)
  // 先加入层（display:none 层内）再设置 srcdoc，创建后即开始加载且不依赖 React 生命周期
  el.appendChild(holder)
  iframe.setAttribute('srcdoc', record.injectedHtml)
  frames.set(instanceId, entry)
  ensureInterval()
  syncFrameLayer()
  return iframe
}

/** 元数据/源码编辑同步：只有 injectedHtml 变化才更新 srcdoc（会重新加载该实例，既有编辑语义） */
export const syncInstanceFrameRecord = (instanceId: string, record: MiniAppRecord): void => {
  const entry = frames.get(instanceId)
  if (!entry) {
    return
  }
  const name = record.name || entry.name
  entry.name = name
  entry.appId = record.id
  if (entry.iframe.getAttribute('title') !== name) {
    entry.iframe.setAttribute('title', name)
  }
  if (entry.iframe.getAttribute('data-app-id') !== record.id) {
    entry.iframe.setAttribute('data-app-id', record.id)
  }
  if (record.injectedHtml !== entry.injectedHtml) {
    entry.injectedHtml = record.injectedHtml
    entry.iframe.setAttribute('srcdoc', record.injectedHtml)
    // 新文档加载后重新测量；保留当前补偿（同容器同一浏览器行为下收敛一致）
    syncFrameLayer()
  }
}

/** React 槽位登记（useLayoutEffect 调用；cleanup 传 null）。槽位卸载/面板隐藏只是隐藏 holder，iframe 保活。 */
export const attachMiniAppSlot = (instanceId: string, slot: HTMLElement | null): void => {
  const entry = frames.get(instanceId)
  if (!entry) {
    return
  }
  if (entry.slot && entry.slot !== slot && resizeObserver) {
    try {
      resizeObserver.unobserve(entry.slot)
    } catch {
      // ignore
    }
  }
  entry.slot = slot
  if (slot && typeof ResizeObserver !== 'undefined') {
    if (!resizeObserver) {
      resizeObserver = new ResizeObserver(() => syncFrameLayer())
    }
    try {
      resizeObserver.observe(slot)
    } catch {
      // ignore
    }
  }
  entry.holder.setAttribute('data-stashed', slot ? '0' : '1')
  syncFrameLayer()
  if (slot) {
    postEnvHint(entry)
  }
}

/** 运行时上报 env：按「元素尺寸 / 子文档 innerWidth」迭代补偿 Chromium sandbox OOPIF DPR 缩视口问题 */
export const applyInstanceEnv = (instanceId: string, env: MiniAppFrameEnv): void => {
  const entry = frames.get(instanceId)
  if (!entry) {
    return
  }
  entry.lastEnv = env
  observeScale(entry, env)
}

/** 实例停止：从层中移除 iframe（真正销毁） */
export const removeInstanceFrame = (instanceId: string): void => {
  const entry = frames.get(instanceId)
  if (!entry) {
    return
  }
  if (entry.slot && resizeObserver) {
    try {
      resizeObserver.unobserve(entry.slot)
    } catch {
      // ignore
    }
  }
  frames.delete(instanceId)
  try {
    entry.holder.remove()
  } catch {
    // ignore
  }
  ensureInterval()
  syncFrameLayer()
}

/** 获取实例 iframe（供宿主绑定 contentWindow 与 onLoad 兜底） */
export const getInstanceFrame = (instanceId: string): HTMLIFrameElement | null =>
  frames.get(instanceId)?.iframe ?? null

/** 获取实例覆盖层挂载点（loading/error React portal 用）；实例不存在返回 null */
export const getInstanceOverlayContainer = (instanceId: string): HTMLElement | null =>
  frames.get(instanceId)?.overlay ?? null

/** 当前层与各实例节点快照（探针/调试用） */
export const getFrameHostSnapshot = (): {
  layerExists: boolean
  layerVisible: boolean
  entries: {
    instanceId: string
    connected: boolean
    holderParentIsLayer: boolean
    iframeSame: boolean
    visible: boolean
    stashed: boolean
    compW: number
    compH: number
    rect: { left: number; top: number; width: number; height: number } | null
  }[]
} => {
  const el = layer && layer.isConnected ? layer : null
  return {
    layerExists: !!el,
    layerVisible: !!el && el.style.display !== 'none',
    entries: [...frames.values()].map((entry) => ({
      instanceId: entry.instanceId,
      connected: entry.iframe.isConnected,
      holderParentIsLayer: !!el && entry.holder.parentElement === el,
      iframeSame: entry.holder.querySelector('iframe') === entry.iframe,
      visible: entry.visible,
      stashed: entry.holder.getAttribute('data-stashed') !== '0' || entry.holder.style.display === 'none',
      compW: entry.compW,
      compH: entry.compH,
      rect: entry.rect ? { ...entry.rect } : null,
    })),
  }
}

/** 测试辅助：强制按当前槽位重算（React 布局后/探针手动触发） */
export const scheduleFrameLayerSync = (): void => {
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => syncFrameLayer())
  } else {
    syncFrameLayer()
  }
}

/** 仅测试/清理用：销毁全部实例 frame */
export const disposeAllInstanceFrames = (): void => {
  for (const entry of frames.values()) {
    try {
      entry.holder.remove()
    } catch {
      // ignore
    }
  }
  frames.clear()
  if (interval !== null) {
    clearInterval(interval)
    interval = null
  }
  if (layer && layer.isConnected) {
    layer.remove()
  }
  layer = null
}
