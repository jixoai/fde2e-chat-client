/**
 * Lint Web Worker 入口（rspack `new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })`）。
 *
 * 职责：
 * - 常驻初始化一次 Biome WASM 与 html-validate 校验器（不随请求重建）；
 * - 请求 ID 管理并发：每个请求独立响应 `{ id, diagnostics }`，客户端只采纳最新请求；
 * - 新版本结果优先：收到更新的 `id` 时，更旧 `id` 的进行中/排队请求结果会被标记 stale
 *   丢弃（返回 `stale: true` 且无诊断），不向客户端泄露过期诊断；
 * - 异常处理：单次 lint 抛出时返回 `{ id, error }`，Worker 不崩、后续请求继续可用；
 * - 代码块内容哈希缓存（runtime 内，LRU）常驻复用。
 *
 * WASM 加载：`import wasmUrl from '@biomejs/wasm-web/biome_wasm_bg.wasm'`（rspack 的
 * asset/resource 规则产出 `static/media/*.wasm` 并给出按 publicPath 解析的 URL），
 * 传给 wasm-bindgen 的 `__wbg_init({ module_or_path: wasmUrl })`（fetch + instantiateStreaming）。
 */
import wasmUrl from '@biomejs/wasm-web/biome_wasm_bg.wasm'
import { createLintRuntime } from './runtime.js'
import type { LintRequest, LintResponse } from './types.js'

interface WorkerScope {
  onmessage: ((event: MessageEvent<LintRequest>) => void) | null
  postMessage(message: LintResponse): void
}

const scope = self as unknown as WorkerScope

/** Worker 入口加载次数（同一 Worker 实例内应恒为 1） */
let workerStarts = 0
/** 已处理的 lint 请求数（含 stale 丢弃） */
let lintCount = 0
/** 当前最新的请求 ID（比它旧的请求完成时结果丢弃） */
let latestRequestId = 0
/** 正在执行的请求链（串行化请求，保证顺序可预期；每个请求仍是独立 Promise） */
let queue: Promise<void> = Promise.resolve()

/** worker 启动时立即初始化运行时（WASM 预加载 + html-validate 首次构造） */
const runtime = createLintRuntime({ wasm: wasmUrl })
workerStarts = 1
const engineInfo = () => ({ ...runtime.engineInfo(), workerStarts, lintCount })

const respond = (response: LintResponse): void => {
  scope.postMessage(response)
}

const processRequest = async (request: LintRequest): Promise<void> => {
  const { id, html } = request
  lintCount += 1
  if (id < latestRequestId) {
    // 到达时已有更新请求：直接丢弃
    respond({ id, stale: true, engine: engineInfo() })
    return
  }
  const started = performance.now()
  try {
    const result = await runtime.lint(html)
    if (id < latestRequestId) {
      // 检查期间收到更新请求：新结果优先，丢弃本次过期诊断
      respond({
        id,
        stale: true,
        durationMs: performance.now() - started,
        engine: engineInfo(),
      })
      return
    }
    respond({
      id,
      diagnostics: result.diagnostics,
      ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
      engine: engineInfo(),
      ...(result.error !== undefined ? { error: result.error } : {}),
    })
  } catch (error) {
    if (id < latestRequestId) {
      respond({
        id,
        stale: true,
        durationMs: performance.now() - started,
        engine: engineInfo(),
      })
      return
    }
    const message = error instanceof Error ? error.message || error.name : String(error)
    respond({
      id,
      error: message || 'lint failed',
      durationMs: performance.now() - started,
      engine: engineInfo(),
    })
  }
}

scope.onmessage = (event: MessageEvent<LintRequest>) => {
  const request = event.data
  if (
    !request ||
    typeof request !== 'object' ||
    typeof request.id !== 'number' ||
    typeof request.html !== 'string'
  ) {
    respond({ id: -1, error: 'invalid lint request' })
    return
  }
  if (request.id > latestRequestId) {
    latestRequestId = request.id
  }
  const task = queue.then(
    () => processRequest(request),
    () => processRequest(request)
  )
  // 队列继续执行（单次失败不阻断后续请求）
  queue = task.catch(() => undefined)
}

// 供单测/调试：Worker 内初始化计数与缓存探针（通过全局对象暴露，不依赖主线程）
;(scope as unknown as { __lintWorkerStats?: () => unknown }).__lintWorkerStats = () => ({
  workerStarts,
  lintCount,
  engine: runtime.engineInfo(),
})
