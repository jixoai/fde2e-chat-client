/**
 * 启动壳 → 内核 chunk 加载调度：
 * - scheduleKernelLoad(root) 在首屏绘制后（双 rAF + setTimeout 0）动态 import 内核；
 * - loadKernel 单飞：loading/ready 状态复用同一任务，失败写 kernelError 并保持壳；
 * - retryKernelLoad 失败后重试（重试成功由内核接管渲染并置 bootPhase='kernel'）；
 * - 失败时把已排队文本回填草稿，不丢内容。
 */
import type { Root } from 'react-dom/client'
import { translate } from '../i18n/index.js'
import { restorePendingSendsToDrafts, useBootState } from './bootState.js'

export type BootPhase = 'shell' | 'kernel'

export const setBootPhase = (phase: BootPhase): void => {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.bootPhase = phase
  }
}

let kernelRoot: Root | null = null
let kernelTask: Promise<boolean> | null = null
let kernelAttempt = 0

/** 内核 chunk 加载超时（ms）：超时按失败处理（错误态 + 重试，排队文本回填草稿）。 */
export const KERNEL_LOAD_TIMEOUT_MS = 20_000

const describeError = (error: unknown): string => {
  if (error instanceof Error && error.message) {
    return error.message
  }
  if (typeof error === 'string' && error) {
    return error
  }
  return 'unknown error'
}

/** 动态加载内核 chunk 并启动（内核渲染 App 后由调用方确认接管阶段）。 */
export const loadKernel = (): Promise<boolean> => {
  if (kernelTask) {
    return kernelTask
  }
  const root = kernelRoot
  if (!root) {
    return Promise.resolve(false)
  }
  const status = useBootState.getState().kernelStatus
  if (status === 'ready') {
    return Promise.resolve(true)
  }
  useBootState.setState({ kernelStatus: 'loading', kernelError: undefined })
  const attempt = ++kernelAttempt
  const task = (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error('timeout'))
      }, KERNEL_LOAD_TIMEOUT_MS)
    })
    try {
      const module = await Promise.race([
        import(/* webpackChunkName: "kernel" */ '../kernel.js'),
        timeout,
      ])
      if (attempt !== kernelAttempt) {
        // 已被超时/新一次重试取代：忽略迟到的成功结果。
        return false
      }
      // 内核在 startKernel 内 render App 并等待其挂载完成；随后接管阶段。
      await Promise.race([module.startKernel(root), timeout])
      if (attempt !== kernelAttempt) {
        return false
      }
      useBootState.setState({ kernelStatus: 'ready', kernelError: undefined })
      setBootPhase('kernel')
      return true
    } catch (error) {
      if (attempt !== kernelAttempt) {
        return false
      }
      // 超时后的迟到成功不得接管渲染，重试时重新开始。
      kernelAttempt += 1
      restorePendingSendsToDrafts()
      const message =
        error instanceof Error && error.message === 'timeout'
          ? translate('bootKernelLoadTimeout')
          : describeError(error)
      useBootState.setState({ kernelStatus: 'error', kernelError: message })
      setBootPhase('shell')
      return false
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer)
      }
    }
  })()
  kernelTask = task
  void task.finally(() => {
    if (kernelTask === task) {
      kernelTask = null
    }
  })
  return task
}

/** 首屏绘制后再触发内核加载（双 rAF + 宏任务，避免与首帧绘制争抢）。 */
export const scheduleKernelLoad = (root: Root): void => {
  kernelRoot = root
  const raf =
    typeof requestAnimationFrame === 'function'
      ? (callback: FrameRequestCallback): number => requestAnimationFrame(callback)
      : (callback: FrameRequestCallback): number =>
          Number(setTimeout(() => callback(Date.now()), 0))
  raf(() => {
    raf(() => {
      setTimeout(() => {
        void loadKernel()
      }, 0)
    })
  })
}

/** 内核加载失败后的重试入口（壳错误态按钮）。 */
export const retryKernelLoad = (): Promise<boolean> => loadKernel()
