/**
 * 纯前端 HTML Lint Runtime 对外入口。
 *
 * 浏览器/生产：`lintHTML(html)` 经主线程单例 `LintClient` → 常驻 Web Worker
 * （html-validate + Biome WASM + parse5，全部在 Worker 中执行，不依赖 Node 服务端）。
 *
 * 非浏览器环境（Node 单测/探针）：`lintHTML` 若检测不到 Worker（或显式设置
 * `setLintRunner`），可直接使用注入的 Node 运行时（传入 WASM 字节），避免在
 * Node 里调用 `new Worker`。可通过 `setLintRunner(fn)` 注入自定义 runner。
 */
import { createLintClient, type LintClient, type LintClientOptions } from './client.js'
import type { LintResult } from './types.js'

export type * from './types.js'
export { createLintClient, type LintClient, type LintClientOptions } from './client.js'
export { createLintRuntime, type LintRuntime, type LintRuntimeOptions } from './runtime.js'
export { extractBlocks } from './extract.js'
export { LineIndex, offsetToPosition, positionToOffset } from './mapper.js'
export { HTML_VALIDATE_CONFIG } from './adapters/html.js'
export { BIOME_CONFIG, type BiomeEngine } from './adapters/biome.js'
export { createBlockCache, hashBlockContent, type MemoryBlockCache } from './cache.js'

export type LintRunner = (html: string) => Promise<LintResult> | LintResult

let singletonClient: LintClient | null = null
let injectedRunner: LintRunner | null = null
/** 为 true 时禁止自动创建 Web Worker（Node 等无 Worker 环境由调用方注入 runner） */
let workerDisabled = false

/** 取得（或创建）默认单例 LintClient；Worker 常驻复用 */
export const getLintClient = (options?: LintClientOptions): LintClient => {
  if (singletonClient === null) {
    singletonClient = createLintClient(options)
  }
  return singletonClient
}

/** 注入自定义 runner（测试 mock 或 Node 运行时）；传 null 恢复默认 Worker 路径 */
export const setLintRunner = (runner: LintRunner | null): void => {
  injectedRunner = runner
}

/** 禁用/恢复自动创建 Web Worker（Node 环境测试用） */
export const setWorkerDisabled = (disabled: boolean): void => {
  workerDisabled = disabled
}

/** 销毁默认单例 Worker（释放资源；下次调用会重新创建） */
export const disposeLintRuntime = (): void => {
  if (singletonClient !== null) {
    singletonClient.dispose()
    singletonClient = null
  }
}

/** 当前默认客户端的防抖配置（毫秒，0=不防抖）；可在首次 lint 前设置 */
export const setLintDebounceMs = (ms: number): void => {
  if (singletonClient !== null) {
    singletonClient.dispose()
    singletonClient = null
  }
  pendingDebounceMs = Math.max(0, Math.trunc(ms))
}

let pendingDebounceMs = 0

/**
 * 纯前端 HTML Lint 入口（与 shell 分支 `lintBridge.ts` 约定一致）。
 *
 * - 返回 `{ diagnostics, durationMs?, engine?, error?, superseded? }`；
 * - 新版本结果优先：并发调用时旧调用可能返回 `{ diagnostics: [], superseded: true }`；
 * - Worker/引擎初始化失败时 reject（lintBridge 捕获后返回 available:false）；
 * - 诊断坐标：line/column 1-based、offset 0-based UTF-16，可 `html.slice(offset)` 核对。
 */
export const lintHTML = async (html: string): Promise<LintResult> => {
  if (injectedRunner !== null) {
    return await injectedRunner(html)
  }
  if (workerDisabled || typeof Worker === 'undefined') {
    throw new Error(
      'lintHTML requires a browser Worker environment (or setLintRunner with a Node runtime)'
    )
  }
  const client = getLintClient(
    pendingDebounceMs > 0 ? { debounceMs: pendingDebounceMs } : undefined
  )
  return client.lint(html)
}

/** 可选防抖接口：等待 debounceMs 后再发送，被后续调用取代则 superseded */
export const lintHTMLDebounced = async (html: string, debounceMs: number): Promise<LintResult> => {
  if (injectedRunner !== null) {
    return await injectedRunner(html)
  }
  if (workerDisabled || typeof Worker === 'undefined') {
    throw new Error(
      'lintHTMLDebounced requires a browser Worker environment (or setLintRunner with a Node runtime)'
    )
  }
  const client = getLintClient()
  return client.lint(html, { debounceMs: Math.max(0, Math.trunc(debounceMs)) })
}
