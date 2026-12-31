/**
 * 启动壳 → 内核 chunk 加载调度：
 * - scheduleKernelLoad(root) 在首屏绘制后（双 rAF + setTimeout 0）动态 import 内核；
 * - loadKernel 单飞：loading/ready 状态复用同一任务，失败写 kernelError 并保持壳；
 * - retryKernelLoad 失败后重试（重试成功由内核接管渲染并置 bootPhase='kernel'）；
 * - 失败时把已排队文本回填草稿，不丢内容。
 */
import type { Root } from 'react-dom/client'
import { restorePendingSendsToDrafts, useBootState } from './bootState.js'

export type BootPhase = 'shell' | 'kernel'

export const setBootPhase = (phase: BootPhase): void => {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.bootPhase = phase
  }
}

let kernelRoot: Root | null = null
let kernelTask: Promise<boolean> | null = null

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
  const task = (async () => {
    try {
      const module = await import(/* webpackChunkName: "kernel" */ '../kernel.js')
      // 内核在 startKernel 内 render App 并等待其挂载完成；随后接管阶段。
      await module.startKernel(root)
      useBootState.setState({ kernelStatus: 'ready', kernelError: undefined })
      setBootPhase('kernel')
      return true
    } catch (error) {
      restorePendingSendsToDrafts()
      useBootState.setState({ kernelStatus: 'error', kernelError: describeError(error) })
      setBootPhase('shell')
      return false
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
