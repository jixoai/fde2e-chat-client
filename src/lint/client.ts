/**
 * 主线程 Lint 客户端：管理唯一的常驻 Web Worker、请求 ID、新结果优先、防抖与
 * 初始化失败处理；对外暴露 `lintHTML(html)`（供 lintBridge 调用）。
 *
 * 浏览器端 Worker 创建：`new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })`
 * 由 rspack 打成独立 chunk（rspack 2.0.2 实测可用）。
 */
import type { LintRequest, LintResponse, LintResult } from './types.js'

export interface LintClientOptions {
  /** 可选：注入 Worker 工厂（测试/非浏览器环境） */
  workerFactory?: () => Worker
  /** 默认防抖毫秒数（0 表示不防抖）；单次调用可覆盖 */
  debounceMs?: number
}

export interface LintClient {
  /**
   * 运行 lint；同一时刻多次调用时只采纳最新一次的结果，
   * 被取代的旧调用返回 `{ diagnostics: [], superseded: true }`。
   */
  lint(html: string, options?: { debounceMs?: number }): Promise<LintResult>
  /** 取消尚未发出的防抖请求并把在途结果标记为 superseded */
  cancel(): void
  /** 当前 Worker 是否已创建 */
  isStarted(): boolean
  /** 最近一次 Worker/通信错误（无错误为 null） */
  getLastError(): string | null
  /** 销毁 Worker（释放资源） */
  dispose(): void
}

const defaultWorkerFactory = (): Worker =>
  new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })

interface PendingCall {
  resolve: (result: LintResult) => void
  reject: (error: Error) => void
}

const supersededResult = (): LintResult => ({ diagnostics: [], superseded: true })

export const createLintClient = (options: LintClientOptions = {}): LintClient => {
  const factory = options.workerFactory ?? defaultWorkerFactory
  const defaultDebounceMs = Math.max(0, Math.trunc(options.debounceMs ?? 0))

  let worker: Worker | null = null
  let workerFailed: string | null = null
  let disposed = false
  let nextRequestId = 1
  let latestRequestId = 0
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  /** 已进入防抖窗口但尚未发送的调用（新调用到来时全部以 superseded 结束） */
  let debounceQueue: PendingCall[] = []
  /** 已发送、等待 Worker 响应的请求 */
  const inFlight = new Map<number, PendingCall>()

  const failAllInFlight = (message: string): void => {
    const entries = [...inFlight.values()]
    inFlight.clear()
    for (const entry of entries) {
      entry.reject(new Error(message))
    }
  }

  const failAll = (message: string): void => {
    workerFailed = message
    failAllInFlight(message)
    for (const entry of debounceQueue) {
      entry.reject(new Error(message))
    }
    debounceQueue = []
  }

  const flushDebounceAsSuperseded = (): void => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    if (debounceQueue.length > 0) {
      const entries = debounceQueue
      debounceQueue = []
      for (const entry of entries) {
        entry.resolve(supersededResult())
      }
    }
  }

  const ensureWorker = (): Worker => {
    if (disposed) {
      throw new Error('lint client disposed')
    }
    if (workerFailed !== null) {
      throw new Error(workerFailed)
    }
    if (worker !== null) {
      return worker
    }
    let created: Worker
    try {
      created = factory()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      workerFailed = `lint worker failed to start: ${message}`
      throw new Error(workerFailed)
    }
    worker = created
    created.onmessage = (event: MessageEvent<LintResponse>) => {
      const response = event.data
      if (!response || typeof response.id !== 'number') {
        return
      }
      const entry = inFlight.get(response.id)
      if (!entry) {
        return
      }
      inFlight.delete(response.id)
      // 新版本结果优先：只有最新请求的结果会被采纳，过期诊断直接丢弃
      if (response.id < latestRequestId || response.stale) {
        entry.resolve(supersededResult())
        return
      }
      if (response.error !== undefined && response.diagnostics === undefined) {
        // 整体失败（Worker 内部抛错）：reject，由调用方（lintBridge）兜底
        entry.reject(new Error(response.error))
        return
      }
      // 部分来源失败时仍返回其余来源的诊断，并附带 error 摘要
      const result: LintResult = {
        diagnostics: response.diagnostics ?? [],
        ...(response.durationMs !== undefined ? { durationMs: response.durationMs } : {}),
        ...(response.engine ? { engine: response.engine } : {}),
        ...(response.error !== undefined ? { error: response.error } : {}),
      }
      entry.resolve(result)
    }
    created.onerror = (event: ErrorEvent) => {
      failAll(event.message || 'lint worker error')
      created.terminate()
      if (worker === created) {
        worker = null
      }
    }
    created.onmessageerror = () => {
      failAll('lint worker message error')
    }
    return created
  }

  const send = (html: string, call: PendingCall): void => {
    let activeWorker: Worker
    try {
      activeWorker = ensureWorker()
    } catch (error) {
      call.reject(error instanceof Error ? error : new Error(String(error)))
      return
    }
    const id = nextRequestId
    nextRequestId += 1
    latestRequestId = id
    inFlight.set(id, call)
    const request: LintRequest = { id, html }
    try {
      activeWorker.postMessage(request)
    } catch (error) {
      inFlight.delete(id)
      call.reject(error instanceof Error ? error : new Error(String(error)))
    }
  }

  const lint = (html: string, callOptions?: { debounceMs?: number }): Promise<LintResult> => {
    const debounceMs = Math.max(0, Math.trunc(callOptions?.debounceMs ?? defaultDebounceMs))
    return new Promise<LintResult>((resolve, reject) => {
      // 新的调用总是取代尚未发出/在途的旧请求
      flushDebounceAsSuperseded()
      if (!disposed && debounceMs > 0) {
        debounceQueue.push({ resolve, reject })
        debounceTimer = setTimeout(() => {
          debounceTimer = null
          const entries = debounceQueue
          debounceQueue = []
          for (let i = 0; i < entries.length - 1; i += 1) {
            entries[i]?.resolve(supersededResult())
          }
          const latest = entries[entries.length - 1]
          if (latest) {
            send(html, latest)
          }
        }, debounceMs)
        return
      }
      send(html, { resolve, reject })
    })
  }

  return {
    lint,
    cancel: () => {
      flushDebounceAsSuperseded()
      // 先推进 latestRequestId，再立即以 superseded 结束在途调用（Worker 响应到达时被丢弃）
      latestRequestId = nextRequestId
      const entries = [...inFlight.values()]
      inFlight.clear()
      for (const entry of entries) {
        entry.resolve(supersededResult())
      }
    },
    isStarted: () => worker !== null,
    getLastError: () => workerFailed,
    dispose: () => {
      disposed = true
      flushDebounceAsSuperseded()
      failAll('lint client disposed')
      if (worker !== null) {
        worker.terminate()
        worker = null
      }
    },
  }
}
