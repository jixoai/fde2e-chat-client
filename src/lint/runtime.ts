/**
 * 真实 Lint 运行时装配（Worker 与 Node 单测共用）：
 * - html-validate 浏览器入口检查整份 HTML；
 * - Biome WASM 检查 parse5 提取出的 JS/CSS 代码块；
 * - 代码块内容哈希缓存常驻在运行时实例上。
 *
 * 浏览器 Worker 里调用 `createLintRuntime({ wasm: wasmUrl })`；
 * Node 单测里传入 WASM 字节（Uint8Array）即可得到同一套引擎。
 */
import type { InitInput } from '@biomejs/wasm-web'
import { lintHtmlSource, getHtmlValidateVersion } from './adapters/html.js'
import { getBiomeEngineInfo, initBiomeEngine, type BiomeEngine } from './adapters/biome.js'
import { createBlockCache, type MemoryBlockCache } from './cache.js'
import { describeError, lintHtmlCore } from './core.js'
import type {
  BlockDiagnostic,
  CoreEngineInfo,
  LintBlockCache,
  LintResult,
  SourceBlock,
} from './types.js'

export interface LintRuntimeOptions {
  /** WASM 输入：浏览器传 wasm 资源 URL；Node 测试传 Uint8Array 字节 */
  wasm: InitInput | Promise<InitInput>
  /** 可注入的自定义代码块缓存（默认内存 LRU） */
  cache?: LintBlockCache
  /** 关闭代码块哈希缓存（默认开启） */
  enableCache?: boolean
}

export interface LintRuntime {
  lint(html: string): Promise<LintResult>
  engineInfo(): CoreEngineInfo
  clearCache(): void
  /** 仅当未注入自定义缓存时返回默认内存 LRU */
  readonly cache: MemoryBlockCache
}

/** 创建运行时（立即开始初始化 Biome WASM；首次 lint 会等待就绪，初始化只发生一次） */
export const createLintRuntime = (options: LintRuntimeOptions): LintRuntime => {
  const defaultCache: MemoryBlockCache = createBlockCache({ maxEntries: 256 })
  const enableCache = options.enableCache !== false
  const activeCache: LintBlockCache | undefined = enableCache
    ? (options.cache ?? defaultCache)
    : undefined

  // 注意：initBiomeEngine 幂等（模块级单例）——同一 Worker/模块内多次 createLintRuntime
  // 不会重复初始化 WASM。
  const enginePromise: Promise<BiomeEngine> = initBiomeEngine(options.wasm)
  enginePromise.catch(() => undefined)

  let engine: BiomeEngine | null = null
  let engineError: unknown = null

  const ensureEngine = async (): Promise<BiomeEngine> => {
    if (engine !== null) {
      return engine
    }
    if (engineError !== null) {
      throw engineError instanceof Error ? engineError : new Error(describeError(engineError))
    }
    try {
      engine = await enginePromise
      return engine
    } catch (error) {
      engineError = error
      throw error
    }
  }

  const blockLinter = async (block: SourceBlock): Promise<BlockDiagnostic[]> => {
    const ready = await ensureEngine()
    return ready.lintBlock(block)
  }

  const engineInfo = (): CoreEngineInfo => {
    const adapterInfo = getBiomeEngineInfo()
    return {
      htmlValidate: getHtmlValidateVersion(),
      biome: engine?.biomeVersion ?? adapterInfo?.biome ?? '',
      biomeInitializations: adapterInfo?.biomeInitializations ?? 0,
      ...(engine !== null
        ? { initMs: engine.initMs }
        : adapterInfo !== null
          ? { initMs: adapterInfo.initMs }
          : {}),
    }
  }

  /**
   * 开始在 Worker 中执行 lint：先把已启动的 WASM 初始化等待完成（成功则本次即可上报
   * biomeInitializations=1 与 initMs；失败记录 engineError，仅当存在 JS/CSS 块时才报错，
   * 纯 HTML 检查仍可用）。这样「首次调用」耗时自然包含引擎初始化，后续调用不重复初始化。
   */
  const prepareEngine = async (): Promise<void> => {
    if (engine !== null || engineError !== null) {
      return
    }
    try {
      engine = await enginePromise
    } catch (error) {
      engineError = error
    }
  }

  return {
    lint: async (html: string) => {
      await prepareEngine()
      return lintHtmlCore(html, {
        html: (source) => lintHtmlSource(source),
        blocks: blockLinter,
        cache: activeCache,
        engineInfo,
      })
    },
    engineInfo,
    clearCache: () => {
      activeCache?.clear?.()
    },
    cache: defaultCache,
  }
}
