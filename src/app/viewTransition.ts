/**
 * View Transitions 封装（chat-session-refs-router §5）。
 *
 * 行为：
 * - 特性检测：`typeof document !== 'undefined' && typeof document.startViewTransition === 'function'`；
 * - `prefers-reduced-motion: reduce` 时跳过过渡，直接同步执行 update；
 * - 悬置（启动归一 / 批量初始化，`runWithoutViewTransition`）或过渡回调内嵌套调用时直接 update；
 * - 仅 App 已挂载（存在 `[data-boot-app="1"]`）才发起过渡，避免内核启动前误触发；
 * - 单在途过渡：已有在途过渡时「忽略正在进行的过渡」——直接 update（不发起新过渡，
 *   避免连续调用 skipTransition 中断前一次更新回调）；
 * - update 在 `flushSync` 内执行，确保 DOM 变更在过渡快照前同步落地（React 18 并发渲染下必需）；
 * - 不支持的环境（Node 探针/老浏览器）直接 update()，不抛错。
 */
import { flushSync } from 'react-dom'

type ViewTransitionLike = {
  finished?: Promise<void>
  ready?: Promise<void>
  updateCallbackDone?: Promise<void>
  skipTransition?: () => void
}

type StartViewTransition = (callback: () => void) => ViewTransitionLike

let currentTransition: ViewTransitionLike | null = null
/** 悬置计数（>0 时跳过过渡） */
let suspendDepth = 0
/** 过渡回调执行深度（>0 时嵌套调用不发起新过渡） */
let transitionDepth = 0

const getStartViewTransition = (): StartViewTransition | null => {
  if (typeof document === 'undefined') {
    return null
  }
  const doc = document as Document & { startViewTransition?: StartViewTransition }
  return typeof doc.startViewTransition === 'function' ? doc.startViewTransition.bind(doc) : null
}

const appMounted = (): boolean => {
  if (typeof document === 'undefined') {
    return false
  }
  try {
    return document.querySelector('[data-boot-app="1"]') !== null
  } catch {
    return false
  }
}

/** 是否应启用动画过渡（特性可用、用户未要求减少动态效果、未悬置且 App 已挂载）。 */
export const supportsViewTransition = (): boolean => {
  if (typeof window === 'undefined' || suspendDepth > 0 || !appMounted()) {
    return false
  }
  if (!getStartViewTransition()) {
    return false
  }
  try {
    const media = window.matchMedia?.('(prefers-reduced-motion: reduce)')
    return !media?.matches
  } catch {
    return true
  }
}

export type WithViewTransitionOptions = {
  /** 强制跳过过渡（如批量初始化、启动恢复），直接执行 update */
  skip?: boolean
}

const applyUpdate = (update: () => void, flush: boolean): void => {
  if (flush) {
    try {
      flushSync(update)
      return
    } catch {
      // flushSync 在 React 生命周期/渲染中调用会抛错：退回普通 update
    }
  }
  update()
}

/**
 * 以 View Transition 包裹一次同步状态更新（DOM 变更在回调内同步提交）。
 * 返回的 Promise 在过渡结束后 settle（永不 reject）。
 */
export const withViewTransition = (
  update: () => void,
  options: WithViewTransitionOptions = {}
): Promise<void> => {
  const canTransition =
    !options.skip &&
    transitionDepth === 0 &&
    suspendDepth === 0 &&
    currentTransition === null &&
    supportsViewTransition() &&
    getStartViewTransition() !== null

  if (!canTransition) {
    // 无过渡：同步执行即可（调用方多为 zustand setState / 同步 set，React 自行调度渲染）
    applyUpdate(update, transitionDepth === 0)
    return Promise.resolve()
  }

  const start = getStartViewTransition() as StartViewTransition
  let transition: ViewTransitionLike | null = null
  const runUpdate = () => {
    transitionDepth += 1
    try {
      // 过渡快照前同步提交 React 更新（否则 React 18 会在微任务里渲染导致快照仍是旧 DOM）
      applyUpdate(update, true)
    } finally {
      transitionDepth -= 1
    }
  }
  try {
    transition = start(runUpdate)
  } catch {
    // startViewTransition 抛错（如非法调用）时退回直接更新
    runUpdate()
    return Promise.resolve()
  }
  currentTransition = transition
  const settle = transition?.finished ?? transition?.updateCallbackDone
  if (!settle || typeof settle.then !== 'function') {
    currentTransition = null
    return Promise.resolve()
  }
  return settle
    .catch(() => {
      // AbortError（过渡被跳过/中断）与浏览器内部错误一律静默
    })
    .then(() => {
      if (currentTransition === transition) {
        currentTransition = null
      }
    })
}

/** 在 fn 执行期间悬置 View Transition（启动归一、批量初始化等），返回后恢复。 */
export const runWithoutViewTransition = <T>(fn: () => T): T => {
  suspendDepth += 1
  try {
    return fn()
  } finally {
    suspendDepth -= 1
  }
}

/** 仅测试/探针用：重置在途过渡与悬置状态。 */
export const __resetViewTransitionForTests = (): void => {
  currentTransition = null
  suspendDepth = 0
  transitionDepth = 0
}

/** 仅测试/探针用：当前是否有在途过渡。 */
export const __hasActiveViewTransition = (): boolean => currentTransition !== null
