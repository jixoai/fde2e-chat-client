/**
 * 右侧小程序面板布局约束（纯函数，Node 探针可测；不依赖 React/DOM）。
 *
 * 语义：
 * - 默认宽度 min(480px, 42vw)（viewport 宽）；用户拖拽/键盘调整后的宽度存 localStorage；
 * - 最小 320px；最大 min(80% 可用宽度, 可用宽度 - 主内容最小 360px)（可用宽度=面板父容器 `.content`
 *   宽度，已扣除左侧栏；收起侧栏后最大宽度随之增大）。**可用宽度 ≥ 680px（= 320 + 360）时**保证
 *   聊天主列 ≥ 360px；可用宽度不足 680px 时「面板最小 320px」优先，主列可以低于 360px（例如 800
 *   窗口 + 261 侧栏 → 可用约 539 → max = 320，主列约 219）；
 * - 非法/缺失的持久化值回退默认；所有入口都 clamp 到 [min,max]；
 * - 并排显示（split）仅桌面端且 ≥2 实例；面板宽度 ≥ 560px 时 2 列，否则单列堆叠（可滚动）。
 */

export const MINIAPP_PANEL_WIDTH_KEY = 'chat-demo:miniapp-panel-width'
export const MINIAPP_PANEL_MIN_WIDTH = 320
export const MINIAPP_PANEL_DEFAULT_WIDTH = 480
export const MINIAPP_PANEL_DEFAULT_RATIO = 0.42
export const MINIAPP_PANEL_MAX_RATIO = 0.8
/** 可用宽度足够（≥ MIN_WIDTH + 此值 = 680px）时保证聊天主列的最小可用宽度；不足时面板最小 320 优先 */
export const MINIAPP_PANEL_MIN_MAIN_WIDTH = 360
/** 键盘方向键步长（按住 Shift 为大步长） */
export const MINIAPP_PANEL_KEYBOARD_STEP = 16
export const MINIAPP_PANEL_KEYBOARD_STEP_LARGE = 64
/** 并排两列所需的最小面板宽度（低于此值自动改为单列堆叠） */
export const MINIAPP_PANEL_SPLIT_MIN_WIDE = 560
/** 并排显示持久化键（'1'=开；缺失/其余=关；仅桌面端生效） */
export const MINIAPP_PANEL_SPLIT_KEY = 'chat-demo:miniapp-panel-split'

export type PanelWidthBounds = { min: number; max: number }

/** 可用宽度（面板父容器宽度）→ 面板允许的 [min,max] */
export const resolvePanelBounds = (availableWidth: number): PanelWidthBounds => {
  const width =
    Number.isFinite(availableWidth) && availableWidth > 0
      ? availableWidth
      : MINIAPP_PANEL_MIN_WIDTH + MINIAPP_PANEL_MIN_MAIN_WIDTH
  const maxByRatio = Math.floor(width * MINIAPP_PANEL_MAX_RATIO)
  const maxByMain = Math.floor(width - MINIAPP_PANEL_MIN_MAIN_WIDTH)
  return {
    min: MINIAPP_PANEL_MIN_WIDTH,
    max: Math.max(MINIAPP_PANEL_MIN_WIDTH, Math.min(maxByRatio, maxByMain)),
  }
}

/** 未持久化时的默认宽度：min(480px, 42vw)（viewport 宽），再 clamp 到当前 bounds */
export const defaultPanelWidth = (
  viewportWidth: number,
  availableWidth: number = viewportWidth
): number => {
  const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1280
  const preferred = Math.min(MINIAPP_PANEL_DEFAULT_WIDTH, Math.round(vw * MINIAPP_PANEL_DEFAULT_RATIO))
  const { min, max } = resolvePanelBounds(availableWidth)
  return Math.min(max, Math.max(min, preferred))
}

/** 任意数值 clamp 到允许范围；非有限值回退默认宽度（±Infinity 表示取 min/max） */
export const clampPanelWidth = (
  value: number,
  availableWidth: number,
  viewportWidth: number = availableWidth
): number => {
  const { min, max } = resolvePanelBounds(availableWidth)
  if (value === Number.POSITIVE_INFINITY) {
    return max
  }
  if (value === Number.NEGATIVE_INFINITY) {
    return min
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return defaultPanelWidth(viewportWidth, availableWidth)
  }
  return Math.min(max, Math.max(min, Math.round(value)))
}

/** 解析持久化字符串（非法/空/非数字 → 默认宽度；合法值 clamp） */
export const parseStoredPanelWidth = (
  raw: string | null | undefined,
  availableWidth: number,
  viewportWidth: number = availableWidth
): number => {
  if (typeof raw !== 'string') {
    return defaultPanelWidth(viewportWidth, availableWidth)
  }
  const trimmed = raw.trim()
  if (trimmed === '') {
    return defaultPanelWidth(viewportWidth, availableWidth)
  }
  const value = Number(trimmed)
  if (!Number.isFinite(value)) {
    return defaultPanelWidth(viewportWidth, availableWidth)
  }
  return clampPanelWidth(value, availableWidth, viewportWidth)
}

type WidthStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

const resolveStorage = (storage?: WidthStorage | null): WidthStorage | null => {
  if (storage) {
    return storage
  }
  try {
    if (typeof localStorage !== 'undefined') {
      return localStorage
    }
  } catch {
    // localStorage 不可用（隐私模式/非浏览器）
  }
  return null
}

/** 读取持久化宽度并 clamp 到当前 bounds（缺失/非法 → 默认宽度） */
export const readStoredPanelWidth = (
  availableWidth: number,
  viewportWidth: number = availableWidth,
  storage?: WidthStorage | null
): number => {
  try {
    const store = resolveStorage(storage)
    const raw = store ? store.getItem(MINIAPP_PANEL_WIDTH_KEY) : null
    return parseStoredPanelWidth(raw, availableWidth, viewportWidth)
  } catch {
    return defaultPanelWidth(viewportWidth, availableWidth)
  }
}

/** 读取用户持久化的宽度（未保存/非法 → null，调用方回退默认宽度；不按当前窗口 clamp） */
export const readRawStoredPanelWidth = (storage?: WidthStorage | null): number | null => {
  try {
    const store = resolveStorage(storage)
    const raw = store ? store.getItem(MINIAPP_PANEL_WIDTH_KEY) : null
    if (typeof raw !== 'string' || raw.trim() === '') {
      return null
    }
    const value = Number(raw.trim())
    if (!Number.isFinite(value)) {
      return null
    }
    return Math.max(MINIAPP_PANEL_MIN_WIDTH, Math.round(value))
  } catch {
    return null
  }
}

export const writeStoredPanelWidth = (width: number, storage?: WidthStorage | null): void => {
  if (typeof width !== 'number' || !Number.isFinite(width)) {
    return
  }
  try {
    const store = resolveStorage(storage)
    store?.setItem(MINIAPP_PANEL_WIDTH_KEY, String(Math.round(width)))
  } catch {
    // 存储不可用时只在内存中生效
  }
}

export const clearStoredPanelWidth = (storage?: WidthStorage | null): void => {
  try {
    const store = resolveStorage(storage)
    store?.removeItem(MINIAPP_PANEL_WIDTH_KEY)
  } catch {
    // ignore
  }
}

/** 并排显示开关持久化（'1'=开；其余/缺失=关） */
export const readStoredSplit = (storage?: WidthStorage | null): boolean => {
  try {
    const store = resolveStorage(storage)
    return store ? store.getItem(MINIAPP_PANEL_SPLIT_KEY) === '1' : false
  } catch {
    return false
  }
}

export const writeStoredSplit = (split: boolean, storage?: WidthStorage | null): void => {
  try {
    const store = resolveStorage(storage)
    if (!store) {
      return
    }
    if (split) {
      store.setItem(MINIAPP_PANEL_SPLIT_KEY, '1')
    } else {
      store.removeItem(MINIAPP_PANEL_SPLIT_KEY)
    }
  } catch {
    // 存储不可用时只在内存中生效
  }
}

/** 并排网格列数：桌面端宽度 ≥ 阈值且 ≥2 实例时 2 列，否则单列（堆叠/滚动） */
export const splitColumnCount = (
  instanceCount: number,
  panelWidth: number,
  isMobile: boolean
): number => {
  if (isMobile || instanceCount < 2 || !(panelWidth >= MINIAPP_PANEL_SPLIT_MIN_WIDE)) {
    return 1
  }
  return 2
}

/** 拖拽左边缘：向左拖（clientX 变小）变宽 */
export const panelWidthForPointer = (
  startWidth: number,
  startClientX: number,
  clientX: number,
  availableWidth: number
): number => clampPanelWidth(startWidth + (startClientX - clientX), availableWidth)

/** 键盘方向键/Home/End 调整；不支持的键返回 null（调用方不 preventDefault） */
export const adjustPanelWidthByKey = (
  width: number,
  key: string,
  options: { availableWidth: number; shift?: boolean }
): number | null => {
  const step = options.shift ? MINIAPP_PANEL_KEYBOARD_STEP_LARGE : MINIAPP_PANEL_KEYBOARD_STEP
  switch (key) {
    case 'ArrowLeft':
      return clampPanelWidth(width + step, options.availableWidth)
    case 'ArrowRight':
      return clampPanelWidth(width - step, options.availableWidth)
    case 'Home':
      return clampPanelWidth(Number.NEGATIVE_INFINITY, options.availableWidth)
    case 'End':
      return clampPanelWidth(Number.POSITIVE_INFINITY, options.availableWidth)
    default:
      return null
  }
}
