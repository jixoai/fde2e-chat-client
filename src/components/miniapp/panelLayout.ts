/**
 * 右侧小程序面板布局约束（纯函数，Node 探针可测；不依赖 React/DOM）。
 *
 * 语义（Owner 2026-12-31 需求 9：比例驱动）：
 * - 面板宽度由「比例 × 面板容器高度」决定：`panelWidth = clamp(round(height * ratio))`；
 *   默认比例 `PHONE_ASPECT = 390 / 844`（常用手机竖屏宽高比 ≈ 0.4616），即宽屏下右侧面板
 *   像一部竖屏手机的宽高比；窗口变高变矮时宽度随之等比缩放，比例保持不变；
 * - 持久化的是比例（`chat-demo:miniapp-panel-ratio`）；拖拽/键盘调整写入新比例
 *   `ratio = width / height`；之后高度变化仍按新比例等比缩放；
 * - 上下限保持：最小 320px；最大 min(80% 可用宽度, 可用宽度 - 主内容最小 360px)。
 *   可用宽度 = 面板父容器 `.content` 宽度（已扣除左侧栏；抽屉/收起侧栏后随之增大）。
 *   **可用宽度 ≥ 680px（= 320 + 360）时**保证聊天主列 ≥ 360px；可用宽度不足 680px 时
 *   「面板最小 320px」优先，主列可以低于 360px（例如 800 窗口 → 可用约 539 → max = 320）；
 * - 矮窗口下 `round(height * ratio)` 可能 < 320，会被 min 钳住（边界情形，比例暂时失真）；
 * - 旧像素键 `chat-demo:miniapp-panel-width` 只在读取比例时一次性换算为 ratio 并删除
 *   （无后续兼容分支）；
 * - 并排显示（split）仅桌面端且 ≥2 实例；面板宽度 ≥ 560px 时 2 列，否则单列堆叠（可滚动）。
 */

/** 比例持久化键（0..1） */
export const MINIAPP_PANEL_RATIO_KEY = 'chat-demo:miniapp-panel-ratio'
/** 旧像素宽度键：仅用于一次性迁移到 ratio 后删除 */
export const MINIAPP_PANEL_WIDTH_KEY = 'chat-demo:miniapp-panel-width'
export const MINIAPP_PANEL_MIN_WIDTH = 320
export const MINIAPP_PANEL_MAX_RATIO = 0.8
/** 默认比例 = 常用手机竖屏宽高比（390 / 844 ≈ 0.4616） */
export const PHONE_ASPECT = 390 / 844
/** 未提供高度时的默认面板容器高度（1440×900 桌面） */
export const MINIAPP_PANEL_DEFAULT_HEIGHT = 900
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

const safeHeight = (height: number | undefined): number =>
  typeof height === 'number' && Number.isFinite(height) && height > 0
    ? height
    : MINIAPP_PANEL_DEFAULT_HEIGHT

/** 默认比例：常用手机竖屏 390/844 */
export const defaultPanelRatio = (): number => PHONE_ASPECT

/** 面板宽度 = round(高度 × 比例)（非法参数回退默认高度/默认比例） */
export const panelWidthForHeight = (
  height: number,
  ratio: number = PHONE_ASPECT
): number => {
  const h = safeHeight(height)
  const r =
    typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0 ? ratio : PHONE_ASPECT
  return Math.round(h * r)
}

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

/** 任意数值 clamp 到允许范围；非有限值回退默认宽度（±Infinity 表示取 min/max） */
export const clampPanelWidth = (
  value: number,
  availableWidth: number,
  viewportWidth: number = availableWidth,
  height: number = MINIAPP_PANEL_DEFAULT_HEIGHT
): number => {
  const bounds = resolvePanelBounds(availableWidth)
  const min = bounds.min
  // 比例语义：面板宽高比上限 MAX_RATIO（0.8），与 bounds max 取较小值
  const maxByRatio = Math.round(safeHeight(height) * MINIAPP_PANEL_MAX_RATIO)
  const max = Math.max(min, Math.min(bounds.max, maxByRatio))
  if (value === Number.POSITIVE_INFINITY) {
    return max
  }
  if (value === Number.NEGATIVE_INFINITY) {
    return min
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return defaultPanelWidth(viewportWidth, availableWidth, height)
  }
  return Math.min(max, Math.max(min, Math.round(value)))
}

/** 默认宽度：round(高度 × 默认手机比例) 再 clamp 到当前 bounds（viewportWidth 仅保留旧签名占位） */
export const defaultPanelWidth = (
  viewportWidth: number,
  availableWidth: number = viewportWidth,
  height: number = MINIAPP_PANEL_DEFAULT_HEIGHT
): number =>
  clampPanelWidth(
    panelWidthForHeight(height, defaultPanelRatio()),
    availableWidth,
    viewportWidth,
    height
  )

/** 面板宽度 → 比例（width / height）；非法参数回退默认比例 */
export const ratioFromWidth = (width: number, height: number): number => {
  if (
    typeof width !== 'number' ||
    !Number.isFinite(width) ||
    width <= 0 ||
    typeof height !== 'number' ||
    !Number.isFinite(height) ||
    height <= 0
  ) {
    return defaultPanelRatio()
  }
  return width / height
}

/** 比例 clamp：换算为宽度后按 bounds 钳制，再回算比例；非法值回退默认比例 */
export const clampPanelRatio = (
  ratio: number,
  availableWidth: number,
  height: number
): number => {
  const h = safeHeight(height)
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio <= 0) {
    return defaultPanelRatio()
  }
  const capped = Math.min(MINIAPP_PANEL_MAX_RATIO, ratio)
  const width = clampPanelWidth(Math.round(h * capped), availableWidth, availableWidth, h)
  return width / h
}

/** 解析持久化比例字符串（非法/空/非数字 → 默认比例；合法值上限 MAX_RATIO） */
export const parseStoredPanelRatio = (raw: string | null | undefined): number => {
  if (typeof raw !== 'string') {
    return defaultPanelRatio()
  }
  const trimmed = raw.trim()
  if (trimmed === '') {
    return defaultPanelRatio()
  }
  const value = Number(trimmed)
  if (!Number.isFinite(value) || value <= 0) {
    return defaultPanelRatio()
  }
  return Math.min(MINIAPP_PANEL_MAX_RATIO, value)
}

type RatioStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

const resolveStorage = (storage?: RatioStorage | null): RatioStorage | null => {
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

/**
 * 读取持久化比例；未保存/非法 → null（调用方回退默认比例）。
 * 一次性迁移：存在旧像素键 `chat-demo:miniapp-panel-width` 且无比例键时，按当前高度
 * 换算 ratio（width / height）写入比例键并删除旧键；之后代码不再读取旧键。
 */
export const readStoredPanelRatio = (
  height: number = MINIAPP_PANEL_DEFAULT_HEIGHT,
  storage?: RatioStorage | null
): number | null => {
  try {
    const store = resolveStorage(storage)
    if (!store) {
      return null
    }
    const rawRatio = store.getItem(MINIAPP_PANEL_RATIO_KEY)
    if (typeof rawRatio === 'string' && rawRatio.trim() !== '') {
      const parsed = Number(rawRatio.trim())
      if (Number.isFinite(parsed) && parsed > 0) {
        return Math.min(MINIAPP_PANEL_MAX_RATIO, parsed)
      }
      return null
    }
    const rawLegacy = store.getItem(MINIAPP_PANEL_WIDTH_KEY)
    if (typeof rawLegacy !== 'string' || rawLegacy.trim() === '') {
      return null
    }
    const legacyWidth = Number(rawLegacy.trim())
    if (!Number.isFinite(legacyWidth) || legacyWidth <= 0) {
      store.removeItem(MINIAPP_PANEL_WIDTH_KEY)
      return null
    }
    const migrated =
      Math.round(Math.min(MINIAPP_PANEL_MAX_RATIO, ratioFromWidth(legacyWidth, safeHeight(height))) * 10000) /
      10000
    store.setItem(MINIAPP_PANEL_RATIO_KEY, String(migrated))
    store.removeItem(MINIAPP_PANEL_WIDTH_KEY)
    return migrated
  } catch {
    return null
  }
}

/** 持久化比例（clamp 到 (0, MAX_RATIO]；非法值忽略） */
export const writeStoredPanelRatio = (
  ratio: number,
  storage?: RatioStorage | null
): void => {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio <= 0) {
    return
  }
  const clamped = Math.min(MINIAPP_PANEL_MAX_RATIO, ratio)
  try {
    const store = resolveStorage(storage)
    store?.setItem(MINIAPP_PANEL_RATIO_KEY, String(Math.round(clamped * 10000) / 10000))
  } catch {
    // 存储不可用时只在内存中生效
  }
}

export const clearStoredPanelRatio = (storage?: RatioStorage | null): void => {
  try {
    const store = resolveStorage(storage)
    store?.removeItem(MINIAPP_PANEL_RATIO_KEY)
    store?.removeItem(MINIAPP_PANEL_WIDTH_KEY)
  } catch {
    // ignore
  }
}

/** 并排显示开关持久化（'1'=开；其余/缺失=关） */
export const readStoredSplit = (storage?: RatioStorage | null): boolean => {
  try {
    const store = resolveStorage(storage)
    return store ? store.getItem(MINIAPP_PANEL_SPLIT_KEY) === '1' : false
  } catch {
    return false
  }
}

export const writeStoredSplit = (split: boolean, storage?: RatioStorage | null): void => {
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
  availableWidth: number,
  height: number = MINIAPP_PANEL_DEFAULT_HEIGHT
): number =>
  clampPanelWidth(startWidth + (startClientX - clientX), availableWidth, availableWidth, height)

/** 键盘方向键/Home/End 调整；不支持的键返回 null（调用方不 preventDefault） */
export const adjustPanelWidthByKey = (
  width: number,
  key: string,
  options: { availableWidth: number; shift?: boolean; height?: number }
): number | null => {
  const step = options.shift ? MINIAPP_PANEL_KEYBOARD_STEP_LARGE : MINIAPP_PANEL_KEYBOARD_STEP
  const height = options.height ?? MINIAPP_PANEL_DEFAULT_HEIGHT
  switch (key) {
    case 'ArrowLeft':
      return clampPanelWidth(width + step, options.availableWidth, options.availableWidth, height)
    case 'ArrowRight':
      return clampPanelWidth(width - step, options.availableWidth, options.availableWidth, height)
    case 'Home':
      return clampPanelWidth(Number.NEGATIVE_INFINITY, options.availableWidth, options.availableWidth, height)
    case 'End':
      return clampPanelWidth(Number.POSITIVE_INFINITY, options.availableWidth, options.availableWidth, height)
    default:
      return null
  }
}
