/**
 * 内置 HTML 小程序预设（元数据 + 按需加载的 HTML）。
 *
 * - 预设与用户导入走同一条 `importMiniAppFromText` 校验/注入/存储路径：同一内容哈希得到同一 id，
 *   已存在则复用记录并保留原有 meta（标题/语义动作）。
 * - HTML 不再内联在 `MINI_APP_PRESETS`：`loadPresetHtml(id)` 动态 import 独立 chunk（构建后
 *   `dist/static/js/async/` 7 个预设 chunk），内存缓存；`preloadAllPresets()` 在空闲时按体积升序
 *   预取（math → dice → gomoku → mbti → doudizhu → guandan → xiangqi），不阻塞首屏。
 * - 未知 id 抛 `PRESET_NOT_FOUND`；动态 import 失败抛 `PRESET_LOAD_FAILED`（code 挂在 Error 上）。
 */
import type { MiniAppIcon } from './iconGen/types.js'
import { PRESET_ICONS } from './presetIcons.js'

export type MiniAppPreset = {
  /** 稳定预设标识（非存储 id；存储 id 由内容哈希推导） */
  id: string
  name: string
  description: string
  /** 页面声明的语义动作数量（用于列表展示） */
  actionCount: number
  /** 内置图标（液态玻璃生成器设计；首次导入写入记录） */
  icon: MiniAppIcon
}

export class PresetLoadError extends Error {
  readonly code: 'PRESET_NOT_FOUND' | 'PRESET_LOAD_FAILED'
  constructor(code: 'PRESET_NOT_FOUND' | 'PRESET_LOAD_FAILED', message: string) {
    super(message)
    this.name = 'PresetLoadError'
    this.code = code
  }
}

export const MINI_APP_PRESETS: readonly MiniAppPreset[] = [
  {
    id: 'xiangqi-3d',
    name: '玄枰 · 3D 中国象棋',
    description: '3D 中国象棋：人类与智能体（AI）对弈，支持工具化走棋、演算提示、悔棋、求和、认输、残局与视角翻转。',
    actionCount: 9,
    icon: PRESET_ICONS['xiangqi-3d'],
  },
  {
    id: 'gomoku-3d',
    name: '五子棋 · 3D',
    description: '3D 五子棋：双人或与机器人/智能体（AI）对弈，支持工具化落子、演算提示、悔棋、认输、求和与棋力设置。',
    actionCount: 9,
    icon: PRESET_ICONS['gomoku-3d'],
  },
  {
    id: 'doudizhu-3d',
    name: '斗地主 · 3D',
    description: '3D 斗地主：叫分、出牌、过牌、演算与提示，可与机器人或智能体（AI）同桌对局。',
    actionCount: 6,
    icon: PRESET_ICONS['doudizhu-3d'],
  },
  {
    id: 'guandan-3d',
    name: '掼蛋 · 3D',
    description: '3D 掼蛋：进贡、还贡、出牌、过牌与演算提示，支持机器人与智能体（AI）对手。',
    actionCount: 8,
    icon: PRESET_ICONS['guandan-3d'],
  },
  {
    id: 'dice-3d',
    name: '摇骰子 · 3D',
    description: '3D 骰子：1–6 颗骰子投掷、数量设置与历史记录。',
    actionCount: 4,
    icon: PRESET_ICONS['dice-3d'],
  },
  {
    id: 'math-3d',
    name: '加法练习 · 3D',
    description: '3D 加法练习：练习与口算挑战模式，自动统计正确率。',
    actionCount: 5,
    icon: PRESET_ICONS['math-3d'],
  },
  {
    id: 'mbti',
    name: 'MBTI · 人格香水',
    description: '四场景（社交/工作/居家/独处）112 题 + AI 深挖题：融合人格与前/中/后调三层画像、稀有度与多档案，约 30–40 分钟。',
    actionCount: 13,
    icon: PRESET_ICONS['mbti'],
  },
]

export const findMiniAppPreset = (id: string): MiniAppPreset | undefined =>
  MINI_APP_PRESETS.find((preset) => preset.id === id)

/**
 * 预加载顺序（按实际 HTML 字节数升序）：
 * math-3d 74,931 < dice-3d 75,289 < gomoku-3d 133,834 < mbti 162,267 < doudizhu-3d 229,570
 * < guandan-3d 255,610 < xiangqi-3d 1,366,183
 */
export const PRESET_PRELOAD_ORDER: readonly string[] = [
  'math-3d',
  'dice-3d',
  'gomoku-3d',
  'mbti',
  'doudizhu-3d',
  'guandan-3d',
  'xiangqi-3d',
]

const htmlCache = new Map<string, string>()
const htmlInflight = new Map<string, Promise<string>>()

const loaders: Record<string, () => Promise<{ presetHtml: string }>> = {
  'dice-3d': () => import(/* webpackChunkName: "preset-dice-3d" */ './presetHtml/dice-3d.js'),
  'math-3d': () => import(/* webpackChunkName: "preset-math-3d" */ './presetHtml/math-3d.js'),
  'gomoku-3d': () => import(/* webpackChunkName: "preset-gomoku-3d" */ './presetHtml/gomoku-3d.js'),
  'doudizhu-3d': () => import(/* webpackChunkName: "preset-doudizhu-3d" */ './presetHtml/doudizhu-3d.js'),
  'guandan-3d': () => import(/* webpackChunkName: "preset-guandan-3d" */ './presetHtml/guandan-3d.js'),
  'xiangqi-3d': () => import(/* webpackChunkName: "preset-xiangqi-3d" */ './presetHtml/xiangqi-3d.js'),
  'mbti': () => import(/* webpackChunkName: "preset-mbti" */ './presetHtml/mbti.js'),
}

/** 已加载的预设 HTML（缓存命中返回同步读取，供探针断言不重复 import） */
export const peekPresetHtml = (id: string): string | undefined => htmlCache.get(id)

/**
 * 动态加载预设 HTML（独立 chunk + 内存缓存）。
 * 未知 id 抛 `PRESET_NOT_FOUND`；模块加载失败抛 `PRESET_LOAD_FAILED`。
 */
export const loadPresetHtml = async (id: string): Promise<string> => {
  if (!findMiniAppPreset(id)) {
    throw new PresetLoadError('PRESET_NOT_FOUND', `未知预设：${id}`)
  }
  const cached = htmlCache.get(id)
  if (cached !== undefined) {
    return cached
  }
  const inflight = htmlInflight.get(id)
  if (inflight) {
    return inflight
  }
  const loader = loaders[id]
  if (!loader) {
    throw new PresetLoadError('PRESET_NOT_FOUND', `未知预设：${id}`)
  }
  const promise = loader()
    .then((mod) => {
      const html = typeof mod?.presetHtml === 'string' ? mod.presetHtml : ''
      if (!html) {
        throw new PresetLoadError('PRESET_LOAD_FAILED', `预设「${id}」内容为空`)
      }
      htmlCache.set(id, html)
      return html
    })
    .catch((error: unknown) => {
      if (error instanceof PresetLoadError) {
        throw error
      }
      throw new PresetLoadError(
        'PRESET_LOAD_FAILED',
        `预设「${id}」加载失败：${error instanceof Error ? error.message : String(error)}`
      )
    })
    .finally(() => {
      htmlInflight.delete(id)
    })
  htmlInflight.set(id, promise)
  return promise
}

const isPrefetchReady = (id: string): boolean =>
  findMiniAppPreset(id) !== undefined && htmlCache.has(id)

/** 预加载单个预设 HTML（已缓存/未知 id 立即 resolve true/false；失败返回 false 不抛错） */
export const preloadPreset = async (id: string): Promise<boolean> => {
  if (findMiniAppPreset(id) === undefined) {
    return false
  }
  if (htmlCache.has(id)) {
    return true
  }
  try {
    await loadPresetHtml(id)
    return true
  } catch {
    return false
  }
}

type PreloadRun = {
  cancelled: boolean
  pending: string[]
  waiters: Array<() => void>
  cancelTimer: () => void
  /** 当前持有该 run 的活跃消费者数（Panel + Desktop 各自注册；任一 unmount 只释放自己的引用） */
  refs: number
}

let preloadRun: PreloadRun | null = null
const PRELOAD_IDLE_TIMEOUT_MS = 1500
/** 每个 idle 回调最多预取 1 个预设（分段，不长时间占用主线程/不阻塞首屏） */
const PRELOAD_ITEMS_PER_SLICE = 1

const idleOnce = (task: (deadline: { timeRemaining: () => number; didTimeout?: boolean }) => void): (() => void) => {
  try {
    const g = globalThis as {
      requestIdleCallback?: (cb: (d: { timeRemaining: () => number; didTimeout?: boolean }) => void, opts?: { timeout: number }) => number
      cancelIdleCallback?: (handle: number) => void
    }
    if (typeof g.requestIdleCallback === 'function') {
      const handle = g.requestIdleCallback(task, { timeout: PRELOAD_IDLE_TIMEOUT_MS })
      return () => {
        try {
          g.cancelIdleCallback?.(handle)
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // fall through
  }
  const id = setTimeout(() => task({ timeRemaining: () => 10, didTimeout: true }), 0)
  return () => clearTimeout(id)
}

const finishRun = (run: PreloadRun): void => {
  if (preloadRun === run) {
    preloadRun = null
  }
  run.cancelTimer()
  for (const resolve of run.waiters.splice(0)) {
    resolve()
  }
}

const pumpPreload = (run: PreloadRun): void => {
  if (run.cancelled || preloadRun !== run || run.pending.length === 0) {
    finishRun(run)
    return
  }
  const slice = run.pending.splice(0, PRELOAD_ITEMS_PER_SLICE)
  void (async () => {
    for (const id of slice) {
      if (run.cancelled) {
        break
      }
      await preloadPreset(id)
    }
    if (run.cancelled || preloadRun !== run) {
      finishRun(run)
      return
    }
    if (run.pending.length === 0) {
      finishRun(run)
      return
    }
    run.cancelTimer = idleOnce((deadline) => {
      if (run.cancelled || preloadRun !== run) {
        finishRun(run)
        return
      }
      if (!deadline.didTimeout && deadline.timeRemaining() <= 0) {
        // 空闲预算耗尽：排到下一帧
        run.cancelTimer = idleOnce(() => pumpPreload(run))
        return
      }
      pumpPreload(run)
    })
  })()
}

/**
 * 空闲分段预加载全部预设（requestIdleCallback 优先，回退 setTimeout）：
 * - 每个 idle 回调只加载 1 个预设（不长时间占用主线程、不阻塞首屏）；
 * - 按实际体积升序（PRESET_PRELOAD_ORDER）；去重（已缓存跳过）；
 * - 可取消：返回的函数只释放**本次调用**的引用（引用计数递减；仍有其它活跃消费者时
 *   run 继续加载并保留缓存；最后一个引用释放才停止后续加载）；panel/desktop unmount 时调用；
 * - 失败后可重试（run 结束即清除；单个失败不阻塞其余）。
 */
export const preloadAllPresets = (): (() => void) => {
  const ensureRun = (): PreloadRun | null => {
    if (preloadRun) {
      return preloadRun
    }
    const pending = PRESET_PRELOAD_ORDER.filter((id) => !isPrefetchReady(id))
    if (pending.length === 0) {
      return null
    }
    const run: PreloadRun = {
      cancelled: false,
      pending: [...pending],
      waiters: [],
      cancelTimer: () => {},
      refs: 0,
    }
    preloadRun = run
    run.cancelTimer = idleOnce(() => pumpPreload(run))
    return run
  }
  const run = ensureRun()
  if (!run) {
    return () => {}
  }
  run.refs += 1
  let released = false
  return () => {
    if (released) {
      return
    }
    released = true
    run.refs = Math.max(0, run.refs - 1)
    // 仍有其它活跃消费者（例如 Panel 还在挂载）→ 不取消共享 run
    if (run.refs > 0) {
      return
    }
    run.cancelled = true
    finishRun(run)
  }
}

/** 取消预加载（等价于调用 preloadAllPresets 返回的 cancel 函数） */
export const cancelPreloadAllPresets = (): void => {
  if (preloadRun) {
    preloadRun.cancelled = true
    finishRun(preloadRun)
  }
}

/** 等待当前预加载 run 结束（无 run 立即 resolve；探针用） */
export const waitForPreloadIdle = (): Promise<void> => {
  if (!preloadRun) {
    return Promise.resolve()
  }
  const run = preloadRun
  return new Promise((resolve) => {
    run.waiters.push(resolve)
  })
}

/** 探针/测试重置缓存 */
export const __resetPresetCache = (): void => {
  htmlCache.clear()
  htmlInflight.clear()
  preloadRun = null
}
