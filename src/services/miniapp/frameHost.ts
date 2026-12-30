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
 *   挂在 document.body，永久持有每个实例的 `<div holder><iframe></iframe></div>`；
 * - 面板/Shell 只渲染一个空槽位 `<div data-testid="miniapp-instance">`，通过 `attachMiniAppSlot(instanceId, el)`
 *   登记；本模块读取槽位 getBoundingClientRect 把 holder 定位到同一矩形（不移动 DOM 节点）；
 *   可见时 holder `display:block`，不可见/收起/返回会话/切 tab 时 holder `display:none`（或整层 display:none），
 *   节点与 contentWindow 保留；
 * - 切会话/切列表/收起面板/移动端返回会话/切换 tab 只是改可见性，永不重新加载 iframe；仅源码编辑
 *   （injectedHtml 变化）或重新运行才重新加载文档；
 * - 文档装载（避开 Chromium 159/160 的 OOPIF 设备模拟 DPR 回归，crbug 590532657）：
 *   不再直接用 `srcdoc`，改为 `data:text/html` 极小引导页（初始 `sandbox="allow-scripts allow-same-origin"`，
 *   data: 文档仍是 opaque origin、读不到父页），引导页 load 后 postMessage `fde2e:frame-host:boot`，宿主先
 *   把 sandbox 降级为 `allow-scripts`，再把用户 HTML 通过 `fde2e:frame-host:mount` 交给引导页
 *   `document.open()/write()/close()` 写入。这样子文档在进程内渲染：视口=元素 CSS 尺寸、绘制不裁切，
 *   且用户脚本始终只运行在 allow-scripts（opaque origin）文档中，自导航到宿主源也会被 sandbox 拦截。
 *   若引导页被 CSP（frame-src 不允许 data:）阻止，boot 超时后回退到 srcdoc + DPR 补偿：
 *   Chromium 对 sandbox OOPIF 在 device emulation/DPR≠1 时会把子文档 innerWidth/innerHeight 按 1/dpr 缩小，
 *   本模块比较“iframe 元素宽度 / 子文档 innerWidth”得到有效缩放比 r，设置 iframe 元素尺寸 = 槽位尺寸 × comp；
 *   comp>1 时元素放大（子文档逻辑尺寸正确，仅回退路径会有 OOPIF 裁切），comp<1 才 scale(1/comp)。
 */
import type { MiniAppRecord } from './storage.js'

export type MiniAppFrameEnv = {
  width: number
  height: number
  orientation: 'portrait' | 'landscape'
  device: 'mobile' | 'desktop'
}

/**
 * 文档生命周期状态机（纯函数，探针可直接测）：
 * - 每次 srcdoc 变更（重新加载）generation+1、ready 置 false；
 * - 只有「当前 generation 的 load 事件已发生」后才接受 ready（避免旧文档迟到 ready 误标新文档）；
 *   新文档的 runtime 可能在 iframe load 事件前就发出 fde2e:miniapp:ready，此时先记 earlyReady，
 *   在 load 事件到来时一并解锁；
 * - load 后仍未收到 ready 时由 settle 兜底解锁（runtime 缺失/异常时不让等待方永远挂起）。
 */
export type FrameLifecycle = {
  generation: number
  /** 最近一次收到 iframe load 事件的 generation（0=尚未 load） */
  loadedGeneration: number
  ready: boolean
  /** 导航期间提前收到的 ready（等 load 后生效） */
  earlyReady: boolean
}

export const initialFrameLifecycle = (): FrameLifecycle => ({
  generation: 1,
  loadedGeneration: 0,
  ready: false,
  earlyReady: false,
})

export const beginFrameReload = (state: FrameLifecycle): FrameLifecycle => ({
  generation: state.generation + 1,
  loadedGeneration: state.loadedGeneration,
  ready: false,
  earlyReady: false,
})

export const applyFrameLoad = (state: FrameLifecycle): FrameLifecycle => {
  if (state.loadedGeneration === state.generation) {
    return state
  }
  return {
    generation: state.generation,
    loadedGeneration: state.generation,
    ready: state.earlyReady ? true : state.ready,
    earlyReady: false,
  }
}

export const applyFrameReadyMessage = (state: FrameLifecycle): FrameLifecycle => {
  if (state.loadedGeneration === state.generation) {
    return state.ready ? state : { ...state, ready: true, earlyReady: false }
  }
  // 新文档在 load 之前发 ready（或旧文档迟到 ready）：只记 earlyReady，等 load 解锁
  return { ...state, earlyReady: true }
}

export const settleFrameReady = (state: FrameLifecycle): FrameLifecycle => {
  if (state.loadedGeneration !== state.generation) {
    return state
  }
  return state.ready ? state : { ...state, ready: true, earlyReady: false }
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
  /** 文档生命周期（reload/ready 状态机） */
  lifecycle: FrameLifecycle
  /** 等待新文档就绪的回调集合（waitForFrameReady） */
  readyWaiters: Set<(ready: boolean) => void>
  /** iframe load 后的兜底就绪计时器 */
  readySettleTimer: ReturnType<typeof setTimeout> | null
  /** 上次可见时的槽位尺寸（隐藏后截图临时展示复用，避免 default 尺寸与用户实际看到的不一致） */
  lastShownRect: { width: number; height: number } | null
  /** 截屏临时展示（ref-count；仅当实例因 display:none/无槽位不可见时启用） */
  tempShow: {
    count: number
    rect: { left: number; top: number; width: number; height: number }
    saved: {
      display: string
      left: string
      top: string
      width: string
      height: string
      opacity: string
      pointerEvents: string
    }
  } | null
  /** 已见过/接受过的文档 docId（用于丢弃旧文档迟到的 ready/semantic 公告） */
  knownDocIds: Set<string>
  /** 当前文档 docId（最近接受的） */
  lastDocId: string | null
  /** true：当前装载走 data: 引导页 + document.write（避免 Chromium 159/160 OOPIF DPR 回归）；
   *  false：引导失败后回退为直接 srcdoc 装载（兼容 CSP frame-src 禁 data: 的部署） */
  dataMode: boolean
  /** 本次装载的引导页 token（boot/mounted/mount-error 必须匹配，过滤旧文档迟到消息） */
  bootToken: string
  /** 已向当前引导页发出 fde2e:frame-host:mount（发出后下一次 iframe load 才是用户文档 load） */
  mountIssued: boolean
  /** 等待引导页 boot 的兜底计时器（超时回退 srcdoc） */
  bootTimer: ReturnType<typeof setTimeout> | null
}

const FRAME_LAYER_ID = 'fde2e-miniapp-frame-layer'
/** 引导页 boot 等待上限（超时回退 srcdoc 直接装载） */
export const FRAME_BOOTSTRAP_TIMEOUT_MS = 1500
/** iframe load 后等待新文档 fde2e:miniapp:ready 的兜底解锁时间（之后仍未 ready 也视为可交互） */
export const FRAME_READY_SETTLE_MS = 1500
/** waitForFrameReady 默认等待上限 */
export const FRAME_READY_TIMEOUT_MS = 8000
const FRAME_HOST_BOOT_MESSAGE = 'fde2e:frame-host:boot'
const FRAME_HOST_MOUNT_MESSAGE = 'fde2e:frame-host:mount'
const FRAME_HOST_MOUNT_ERROR_MESSAGE = 'fde2e:frame-host:mount-error'
const BOOTSTRAP_SANDBOX = 'allow-scripts allow-same-origin'
const USER_SANDBOX = 'allow-scripts'

const nextBootToken = (): string =>
  `b-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

/**
 * 极小引导页 HTML（纯函数，探针可测）：以 data: URL 装载，初始 sandbox 带 allow-same-origin
 * （data: 文档仍是 opaque origin，读不到父页）以留在进程内渲染；收到宿主 mount 消息后
 * document.write 用户 HTML。不含任何用户内容。
 */
export const buildFrameBootstrapHtml = (token: string): string => {
  const tokenLiteral = JSON.stringify(token)
  return (
    '<!doctype html><html><head><meta charset="utf-8"></head><body><script>' +
    '(function(){var T=' + tokenLiteral + ';' +
    'window.addEventListener("message",function(e){var d=e.data;' +
    'if(!d||d.type!=="fde2e:frame-host:mount"||d.token!==T)return;' +
    'try{document.open();document.write(String(d.html||""));document.close();}' +
    'catch(err){try{window.parent.postMessage({type:"fde2e:frame-host:mount-error",token:T},"*");}catch(_){}}});' +
    'try{window.parent.postMessage({type:"fde2e:frame-host:boot",token:T},"*");}catch(_){}' +
    '})();' +
    '</script></body></html>'
  )
}

/** 引导页 data: URL（charset=utf-8，百分号编码，无 base64 依赖） */
export const frameBootstrapDataUrl = (token: string): string =>
  `data:text/html;charset=utf-8,${encodeURIComponent(buildFrameBootstrapHtml(token))}`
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

/**
 * DPR/容器补偿算式（纯函数，探针可测）：
 * - 正常（data: 引导页路径 / 非 OOPIF）：子文档 innerWidth == 槽位宽 → comp = 1（元素 == 槽位，无裁切）；
 * - 回退 srcdoc OOPIF 路径：子文档视口被按 1/dpr 缩小 → comp = 槽位 / env（如 390/260 = 1.5），
 *   元素放大 comp 倍后子文档逻辑宽度回到槽位宽；comp<1（视口大于元素）时用 transform 缩放视觉。
 */
export const frameCompFor = (
  slotW: number,
  slotH: number,
  envW: number,
  envH: number
): { compW: number; compH: number } => {
  if (!(slotW > 0) || !(slotH > 0) || !(envW > 0) || !(envH > 0)) {
    return { compW: 1, compH: 1 }
  }
  const scaleW = envW / slotW
  const scaleH = envH / slotH
  if (!Number.isFinite(scaleW) || !Number.isFinite(scaleH) || scaleW <= 0 || scaleH <= 0) {
    return { compW: 1, compH: 1 }
  }
  return { compW: round3(clampComp(1 / scaleW)), compH: round3(clampComp(1 / scaleH)) }
}

const ensureLayer = (): HTMLDivElement | null => {
  if (!hasDom()) {
    return null
  }
  if (layer && layer.isConnected) {
    return layer
  }
  const existing = document.getElementById(FRAME_LAYER_ID) as HTMLElement | null
  // 不用 instanceof HTMLElement：Node 探针/最小 DOM mock 下可能没有该全局构造器
  if (existing && typeof existing.setAttribute === 'function') {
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
  window.addEventListener('message', onFrameHostMessage)
}

const clearBootTimer = (entry: FrameEntry): void => {
  if (entry.bootTimer !== null) {
    clearTimeout(entry.bootTimer)
    entry.bootTimer = null
  }
}

/** 回退到直接 srcdoc 装载（CSP 阻止 data: 引导页、或引导页 mount 失败） */
const fallbackToSrcdoc = (entry: FrameEntry): void => {
  if (!entry.dataMode) {
    return
  }
  clearBootTimer(entry)
  entry.dataMode = false
  entry.bootToken = ''
  entry.mountIssued = true
  // 回退到 srcdoc：可能被 chromium OOPIF DPR 缩视口；清掉旧的锁定缩放比，让 env 重新观测补偿
  entry.lockedScaleW = null
  entry.lockedScaleH = null
  entry.iframe.setAttribute('sandbox', USER_SANDBOX)
  entry.iframe.removeAttribute('src')
  entry.iframe.setAttribute('srcdoc', entry.injectedHtml)
}

/**
 * 以 data: 引导页装载用户 HTML（document.write）。
 * 为什么：Chromium 159/160 在设备模拟 DPR 与宿主不同时，沙箱跨进程 iframe（OOPIF）会把子视口
 * 按 1/dpr 缩放并把绘制裁到约 1.3× 视口宽（crbug 590532657）。data: 文档配 allow-same-origin
 * 仍是 opaque origin（读不到父页/localStorage/cookie），但能留在渲染进程内：视口=元素 CSS 尺寸、
 * 绘制不裁切。引导页 boot 后把 sandbox 降回 allow-scripts 再写入用户 HTML，用户脚本始终只能在
 * allow-scripts 文档里运行，自导航到宿主源被 sandbox 拦截。
 */
const loadInstanceDocument = (entry: FrameEntry, html: string): void => {
  entry.injectedHtml = html
  entry.dataMode = true
  entry.mountIssued = false
  entry.bootToken = nextBootToken()
  entry.lockedScaleW = null
  entry.lockedScaleH = null
  entry.compW = 1
  entry.compH = 1
  if (entry.rect) {
    entry.iframe.style.transform = ''
    applyIframeSize(entry)
  }
  clearBootTimer(entry)
  entry.bootTimer = setTimeout(() => {
    entry.bootTimer = null
    fallbackToSrcdoc(entry)
  }, FRAME_BOOTSTRAP_TIMEOUT_MS)
  entry.iframe.setAttribute('sandbox', BOOTSTRAP_SANDBOX)
  entry.iframe.removeAttribute('srcdoc')
  entry.iframe.setAttribute('src', frameBootstrapDataUrl(entry.bootToken))
}

/** 宿主侧引导页协议（boot / mount-error，按 contentWindow + token 过滤旧文档迟到消息） */
const onFrameHostMessage = (event: MessageEvent): void => {
  const data: unknown = event.data
  if (!data || typeof data !== 'object') {
    return
  }
  const type = (data as { type?: unknown }).type
  if (type !== FRAME_HOST_BOOT_MESSAGE && type !== FRAME_HOST_MOUNT_ERROR_MESSAGE) {
    return
  }
  const source = event.source as Window | null
  if (!source) {
    return
  }
  for (const entry of frames.values()) {
    if (entry.iframe.contentWindow !== source) {
      continue
    }
    const token = (data as { token?: unknown }).token
    if (!entry.dataMode || typeof token !== 'string' || token !== entry.bootToken) {
      // 旧文档迟到（或已回退 srcdoc）：忽略
      return
    }
    if (type === FRAME_HOST_MOUNT_ERROR_MESSAGE) {
      fallbackToSrcdoc(entry)
      return
    }
    if (entry.mountIssued) {
      return
    }
    clearBootTimer(entry)
    // 先降级 sandbox（不重载引导页），再发 mount：用户脚本在写入瞬间即运行在 allow-scripts 文档里
    entry.iframe.setAttribute('sandbox', USER_SANDBOX)
    entry.mountIssued = true
      try {
      source.postMessage(
        { type: FRAME_HOST_MOUNT_MESSAGE, token: entry.bootToken, html: entry.injectedHtml },
        '*'
      )
    } catch {
      fallbackToSrcdoc(entry)
    }
    return
  }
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
  // data: 引导页（in-process 渲染）视口 == 元素 CSS 尺寸，永远无需补偿：
  // 槽位尺寸变化时（面板拖拽/并排切换）env 消息有节流延迟/可能滞后，若参与观测会把滞后的 env
  // 误判为内在缩放比并放大 iframe 元素，随后新的 env 又反馈回来形成缩放振荡/裁切；
  // 补偿只用于 srcdoc 回退路径（OOPIF DPR 缩视口），fallbackToSrcdoc 已重置 lockedScale/comp。
  if (entry.dataMode) {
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
    // 观测内在缩放比 = 子文档视口 / 元素当前 CSS 尺寸（= 槽位 × 当前 comp）；
    // comp!=1 时（srcdoc 回退路径缩放中）必须除以当前 comp，否则用 env/rect 会算错并振荡
    const elementW = rect.width * entry.compW
    const elementH = rect.height * entry.compH
    const scaleW = env.width / elementW
    const scaleH = env.height / elementH
    if (!Number.isFinite(scaleW) || !Number.isFinite(scaleH) || scaleW <= 0 || scaleH <= 0) {
      return
    }
    entry.lockedScaleW = scaleW
    entry.lockedScaleH = scaleH
    entry.observedRectW = rect.width
    entry.observedRectH = rect.height
    const { compW, compH } = frameCompFor(elementW, elementH, env.width, env.height)
    if (Math.abs(compW - entry.compW) > 0.01 || Math.abs(compH - entry.compH) > 0.01) {
      entry.compW = compW
      entry.compH = compH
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

/** 截屏临时展示默认尺寸（类手机竖屏视口；实例从未显示过且无 env/槽位记录时使用） */
export const SCREENSHOT_DEFAULT_VIEWPORT = { width: 390, height: 844 } as const

export type MiniAppScreenshotRect = { left: number; top: number; width: number; height: number }

/**
 * 截屏临时展示矩形（纯函数，探针可测）：
 * - 优先复用实例此前可见时的槽位尺寸（用户实际看到的布局）；
 * - 其次复用运行时上报的 env 尺寸；
 * - 再次调用方 fallback；最后 390×844 类手机视口。
 * 一律放在视口左上角 (0,0)（必须在视口内，离屏/不可见会导致浏览器不布局），由 holder 的
 * opacity:0.01 + pointer-events:none 抑制闪现与误触。
 */
export const resolveScreenshotTempRect = (
  lastShown: { width: number; height: number } | null | undefined,
  lastEnv: { width: number; height: number } | null | undefined,
  fallback?: { width: number; height: number } | null
): MiniAppScreenshotRect => {
  const pick = (width: unknown, height: unknown): { width: number; height: number } | null => {
    const w = Number(width)
    const h = Number(height)
    return Number.isFinite(w) && Number.isFinite(h) && w >= 2 && h >= 2
      ? { width: Math.round(w), height: Math.round(h) }
      : null
  }
  const base =
    pick(lastShown?.width, lastShown?.height) ??
    pick(lastEnv?.width, lastEnv?.height) ??
    pick(fallback?.width, fallback?.height) ??
    SCREENSHOT_DEFAULT_VIEWPORT
  return { left: 0, top: 0, width: base.width, height: base.height }
}

/** 槽位当前是否真实可见（已连接 + 有效矩形）；不可见/未挂载返回 null */
const slotRectFor = (entry: FrameEntry): { left: number; top: number; width: number; height: number } | null => {
  const slot = entry.slot
  const connected = !!slot && slot.isConnected && !!(layer && layer.isConnected)
  if (!connected || !slot) {
    return null
  }
  const bounding = slot.getBoundingClientRect()
  if (bounding.width >= 2 && bounding.height >= 2) {
    return { left: bounding.left, top: bounding.top, width: bounding.width, height: bounding.height }
  }
  return null
}

/** 按当前槽位矩形成员同步所有 holder 的可见性与位置；不动 DOM 父子关系（保活） */
export const syncFrameLayer = (): void => {
  if (!hasDom()) {
    return
  }
  let anyVisible = false
  for (const entry of frames.values()) {
    const slotRect = slotRectFor(entry)
    let rect: { left: number; top: number; width: number; height: number } | null = slotRect
    if (slotRect) {
      // 仅记录真实槽位尺寸，供隐藏后截屏临时展示复用
      entry.lastShownRect = { width: slotRect.width, height: slotRect.height }
    } else if (entry.tempShow) {
      // 截屏临时展示：无槽位（面板收起/切会话等）时也按临时矩形渲染 iframe
      rect = { ...entry.tempShow.rect }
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

/** 通知等待方该实例当前就绪情况（graceful=false 用于实例被停止/移除） */
const flushFrameWaiters = (entry: FrameEntry, graceful: boolean): void => {
  if (entry.readyWaiters.size === 0) {
    return
  }
  const waiters = [...entry.readyWaiters]
  entry.readyWaiters.clear()
  for (const resolve of waiters) {
    resolve(graceful)
  }
}

const clearReadySettle = (entry: FrameEntry): void => {
  if (entry.readySettleTimer !== null) {
    clearTimeout(entry.readySettleTimer)
    entry.readySettleTimer = null
  }
}

/** 在 load 后兜底解锁（runtime 缺失/异常时不让等待方挂死）；真实 runtime 通常先发 ready */
const scheduleReadySettle = (entry: FrameEntry, delayMs: number): void => {
  clearReadySettle(entry)
  entry.readySettleTimer = setTimeout(() => {
    entry.readySettleTimer = null
    if (!entry.lifecycle.ready) {
      entry.lifecycle = settleFrameReady(entry.lifecycle)
      if (entry.lifecycle.ready) {
        flushFrameWaiters(entry, true)
      }
    }
  }, delayMs)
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
    lifecycle: initialFrameLifecycle(),
    readyWaiters: new Set(),
    readySettleTimer: null,
    lastShownRect: null,
    tempShow: null,
    knownDocIds: new Set(),
    lastDocId: null,
    dataMode: false,
    bootToken: '',
    mountIssued: false,
    bootTimer: null,
  }
  iframe.addEventListener('load', () => {
    // data: 引导页自身的 load（尚未 mount 用户文档）：不推进用户文档生命周期
    if (entry.dataMode && !entry.mountIssued) {
      return
    }
    entry.lifecycle = applyFrameLoad(entry.lifecycle)
    entry.onLoad()
    if (entry.lifecycle.ready) {
      flushFrameWaiters(entry, true)
    } else {
      // load 已发生，但新文档 runtime 尚未上报 ready：短兜底（正常会在毫秒内收到 ready）
      scheduleReadySettle(entry, FRAME_READY_SETTLE_MS)
    }
  })
  holder.appendChild(iframe)
  holder.appendChild(overlay)
  // 先加入层（display:none 层内）再装载文档，创建后即开始加载且不依赖 React 生命周期
  el.appendChild(holder)
  frames.set(instanceId, entry)
  loadInstanceDocument(entry, record.injectedHtml)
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
    // 进入 reloading：generation+1、ready=false；旧文档迟到 ready 只会记 earlyReady，不会误标新文档
    // （applyFrameReadyMessage 在 load 前只记 earlyReady，load 时若已 earlyReady 才解锁；旧文档在
    //  beginFrameReload 之后才到达的 ready 也会落到 earlyReady，load 后即视为新文档可用——
    //  对「立即可交互」的判断足够保守：总是等新文档 load 之后才 postMessage）。
    clearReadySettle(entry)
    // 重载开始：当前文档（旧 docId）的后续迟到公告一律视为旧文档（从 lastDocId 移入 knownDocIds 旧集合）
    if (entry.lastDocId) {
      entry.knownDocIds.add(entry.lastDocId)
      entry.lastDocId = null
    }
    entry.lifecycle = beginFrameReload(entry.lifecycle)
    loadInstanceDocument(entry, record.injectedHtml)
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

/** 截屏临时展示句柄：active=true 表示本次确实把隐藏实例临时挂到了可渲染位置 */
export type InstanceTempShowHandle = {
  active: boolean
  rect: MiniAppScreenshotRect | null
  restore: () => void
}

const NOOP_TEMP_SHOW = (): InstanceTempShowHandle => ({ active: false, rect: null, restore: () => {} })

/**
 * 截屏前临时展示被隐藏的实例（Owner 2026-12-31）：holder display:none / 面板关闭 / 切会话 /
 * 槽位不在 DOM 时 iframe 布局尺寸为 0，SnapDOM 截出来可能空白或 0×0。
 * - 实例已经通过槽位可见 → 不动任何样式，返回 active=false；
 * - 否则在固定层里把 holder 临时显示到视口内 (0,0)、使用上次槽位尺寸（或 env / 默认 390×844），
 *   保存原 inline style，holder 设 opacity:0.01 + pointer-events:none 抑制闪现/误触；
 * - ref-count：同一实例并发截图多次开始/结束，最后一次 restore 才恢复原样式（syncFrameLayer 决定）；
 * - restore 后调用 syncFrameLayer 恢复 display:none / 整层隐藏（不改 slot 绑定）。
 */
export const beginInstanceTempShow = (instanceId: string): InstanceTempShowHandle => {
  if (!hasDom()) {
    return NOOP_TEMP_SHOW()
  }
  const entry = frames.get(instanceId)
  if (!entry) {
    return NOOP_TEMP_SHOW()
  }
  if (slotRectFor(entry)) {
    // 已可见：无需临时展示，也不改用户可见状态
    return NOOP_TEMP_SHOW()
  }
  let restored = false
  const restore = () => {
    if (restored) {
      return
    }
    restored = true
    endInstanceTempShow(entry)
  }
  if (entry.tempShow) {
    entry.tempShow.count += 1
    return { active: true, rect: { ...entry.tempShow.rect }, restore }
  }
  const rect = resolveScreenshotTempRect(
    entry.lastShownRect,
    entry.lastEnv ? { width: entry.lastEnv.width, height: entry.lastEnv.height } : null
  )
  const holder = entry.holder
  const saved = {
    display: holder.style.display,
    left: holder.style.left,
    top: holder.style.top,
    width: holder.style.width,
    height: holder.style.height,
    opacity: holder.style.opacity,
    pointerEvents: holder.style.pointerEvents,
  }
  entry.tempShow = { count: 1, rect, saved }
  holder.setAttribute('data-temp-show', '1')
  holder.style.opacity = '0.01'
  holder.style.pointerEvents = 'none'
  syncFrameLayer()
  return { active: true, rect: { ...rect }, restore }
}

const endInstanceTempShow = (entry: FrameEntry): void => {
  const state = entry.tempShow
  if (!state) {
    return
  }
  state.count -= 1
  if (state.count > 0) {
    return
  }
  const saved = state.saved
  entry.tempShow = null
  // 实例可能已被 stop/remove：仅当 entry 仍登记时恢复其 inline style 并重算层可见性
  if (frames.get(entry.instanceId) === entry) {
    entry.holder.removeAttribute('data-temp-show')
    entry.holder.style.display = saved.display
    entry.holder.style.left = saved.left
    entry.holder.style.top = saved.top
    entry.holder.style.width = saved.width
    entry.holder.style.height = saved.height
    entry.holder.style.opacity = saved.opacity
    entry.holder.style.pointerEvents = saved.pointerEvents
  }
  syncFrameLayer()
}

/** 等一帧/两帧渲染（截屏临时展示后让布局/绘制落定）；无 rAF 的 Node 探针 50ms 兜底 */
export const waitForTempShowPaint = (): Promise<void> =>
  new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) {
        return
      }
      settled = true
      resolve()
    }
    const timer = setTimeout(finish, 50)
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          clearTimeout(timer)
          finish()
        })
      })
    }
  })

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
  clearReadySettle(entry)
  clearBootTimer(entry)
  frames.delete(instanceId)
  flushFrameWaiters(entry, false)
  try {
    entry.holder.remove()
  } catch {
    // ignore
  }
  ensureInterval()
  syncFrameLayer()
}

/** 当前实例文档是否处于可交互状态（无 frameHost 记录时视为可用——兼容 Node 探针无 DOM 环境） */
export const isInstanceFrameReady = (instanceId: string): boolean => {
  const entry = frames.get(instanceId)
  if (!entry) {
    return true
  }
  return entry.lifecycle.ready
}

/** 当前实例文档是否正在 reload（srcdoc 已更新但新文档尚未 ready） */
export const isInstanceFrameReloading = (instanceId: string): boolean => {
  const entry = frames.get(instanceId)
  if (!entry) {
    return false
  }
  return !entry.lifecycle.ready
}

/** 读取当前生命周期快照（探针/调试） */
export const getInstanceFrameLifecycle = (instanceId: string): FrameLifecycle | null => {
  const entry = frames.get(instanceId)
  return entry ? { ...entry.lifecycle } : null
}

/**
 * 记录运行时（新文档）上报的 fde2e:miniapp:ready：只有在 load 之后才解锁；
 * load 前收到（或旧文档迟到）只记 earlyReady。返回是否使当前文档变为 ready。
 */
export const markInstanceFrameReadyMessage = (instanceId: string, docId?: string): boolean => {
  const entry = frames.get(instanceId)
  if (!entry) {
    return true
  }
  if (docId) {
    if (entry.knownDocIds.has(docId) && entry.lastDocId !== docId) {
      // 旧文档的迟到公告（docId 曾属于更早的文档）：不改变当前状态
      return entry.lifecycle.ready
    }
    if (entry.lastDocId && entry.lastDocId !== docId) {
      entry.knownDocIds.add(entry.lastDocId)
    }
    entry.lastDocId = docId
    entry.knownDocIds.add(docId)
  }
  const before = entry.lifecycle.ready
  entry.lifecycle = applyFrameReadyMessage(entry.lifecycle)
  if (!before && entry.lifecycle.ready) {
    clearReadySettle(entry)
    flushFrameWaiters(entry, true)
    return true
  }
  return false
}

/** 记录 semantic 等文档公告携带的 docId（不改变就绪状态，只用于过滤旧文档迟到消息） */
export const noteInstanceFrameDocId = (instanceId: string, docId?: string): void => {
  const entry = frames.get(instanceId)
  if (!entry || !docId) {
    return
  }
  if (entry.knownDocIds.has(docId) && entry.lastDocId !== docId) {
    // 旧文档迟到消息：忽略
    return
  }
  if (entry.lastDocId && entry.lastDocId !== docId) {
    entry.knownDocIds.add(entry.lastDocId)
  }
  entry.lastDocId = docId
  entry.knownDocIds.add(docId)
}

/**
 * 等待实例新文档就绪（reload 期间等待 新 doc ready / load 后 settle 兜底）。
 * - graceful=false：实例被 stop/移除（→ HTML_APP_STALE）；
 * - 超时：resolve(false)（调用方映射 HTML_APP_STALE 并说明仍在重载）；
 * - 无 DOM / Node 探针（无 frameHost 记录）：立即 resolve(true)，不阻塞。
 */
export const waitForFrameReady = (
  instanceId: string,
  timeoutMs: number = FRAME_READY_TIMEOUT_MS
): Promise<boolean> => {
  const entry = frames.get(instanceId)
  if (!entry) {
    return Promise.resolve(true)
  }
  if (entry.lifecycle.ready) {
    return Promise.resolve(true)
  }
  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const waiter = (graceful: boolean) => {
      if (settled) {
        return
      }
      settled = true
      if (timer !== null) {
        clearTimeout(timer)
      }
      resolve(graceful)
    }
    entry.readyWaiters.add(waiter)
    timer = setTimeout(() => {
      if (settled) {
        return
      }
      entry.readyWaiters.delete(waiter)
      settled = true
      resolve(false)
    }, Math.max(1, timeoutMs))
  })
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
    tempVisible: boolean
    tempShowCount: number
    compW: number
    compH: number
    rect: { left: number; top: number; width: number; height: number } | null
    generation: number
    loadedGeneration: number
    ready: boolean
    earlyReady: boolean
    docId: string | null
    dataMode: boolean
    mountIssued: boolean
    sandbox: string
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
      tempVisible: !!entry.tempShow,
      tempShowCount: entry.tempShow?.count ?? 0,
      compW: entry.compW,
      compH: entry.compH,
      rect: entry.rect ? { ...entry.rect } : null,
      generation: entry.lifecycle.generation,
      loadedGeneration: entry.lifecycle.loadedGeneration,
      ready: entry.lifecycle.ready,
      earlyReady: entry.lifecycle.earlyReady,
      docId: entry.lastDocId,
      dataMode: entry.dataMode,
      mountIssued: entry.mountIssued,
      sandbox: entry.iframe.getAttribute('sandbox') ?? '',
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
    clearReadySettle(entry)
    clearBootTimer(entry)
    flushFrameWaiters(entry, false)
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
