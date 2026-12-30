/**
 * Lint 核心编排（纯函数式，可注入引擎）：
 * 1. 整份 HTML 交给 html-validate；
 * 2. parse5 提取 script/style 代码块，整块交给 Biome（先查内容哈希缓存）；
 * 3. 所有诊断换算回原始 HTML 的 UTF-16 offset/line/column，合并去重排序。
 *
 * 单测与 Node 环境可直接用 `createLintRuntime`（runtime.ts）注入真实 WASM 字节运行，
 * 不依赖浏览器 Worker。
 */
import { extractBlocks } from './extract.js'
import { finalizeFromDiagnostics, toLintDiagnostics, type RawDiagnostic } from './diagnostics.js'
import { hashBlockContent } from './cache.js'
import { LineIndex } from './mapper.js'
import type {
  BlockDiagnostic,
  CoreEngineInfo,
  LintBlockCache,
  LintEngineInfo,
  LintResult,
  SourceBlock,
} from './types.js'

/** 整份 HTML 检查器：返回原始诊断（offset 为原始 HTML 的 UTF-16 偏移） */
export type HtmlLinter = (html: string) => Promise<RawDiagnostic[]>

/** 单个代码块检查器：返回相对 block.content 的局部诊断 */
export type BlockLinter = (block: SourceBlock) => Promise<BlockDiagnostic[]>

export interface LintCoreOptions {
  html: HtmlLinter
  blocks: BlockLinter
  cache?: LintBlockCache
  engineInfo?: () => Partial<CoreEngineInfo>
}

const now = (): number => performance.now()

export const describeError = (error: unknown): string => {
  if (error instanceof Error) {
    return error.message || error.name
  }
  return String(error)
}

const shiftBlockDiagnostic = (diagnostic: BlockDiagnostic, block: SourceBlock): RawDiagnostic => {
  const raw: RawDiagnostic = {
    source: block.kind,
    ruleId: diagnostic.ruleId,
    severity: diagnostic.severity,
    message: diagnostic.message,
    startOffset: block.startOffset + diagnostic.startOffset,
    endOffset: block.startOffset + diagnostic.endOffset,
  }
  if (diagnostic.suggestion !== undefined && diagnostic.suggestion !== '') {
    raw.suggestion = diagnostic.suggestion
  }
  if (diagnostic.fix !== undefined) {
    raw.fix = {
      startOffset: block.startOffset + diagnostic.fix.startOffset,
      endOffset: block.startOffset + diagnostic.fix.endOffset,
      replacement: diagnostic.fix.replacement,
    }
  }
  return raw
}

/** 运行一次完整 lint（HTML + 所有内嵌 JS/CSS 代码块） */
export const lintHtmlCore = async (html: string, options: LintCoreOptions): Promise<LintResult> => {
  const startedAt = now()
  const errors: string[] = []
  const raw: RawDiagnostic[] = []
  const cache = options.cache
  let cacheHits = 0
  let cacheMisses = 0

  // 1) 整份 HTML：html-validate
  try {
    const htmlDiagnostics = await options.html(html)
    for (const diagnostic of htmlDiagnostics) {
      raw.push(diagnostic)
    }
  } catch (error) {
    errors.push(`html: ${describeError(error)}`)
  }

  // 2) 提取内嵌代码块并逐块检查（Biome）
  let blocks: SourceBlock[] = []
  try {
    blocks = extractBlocks(html)
  } catch (error) {
    errors.push(`extract: ${describeError(error)}`)
  }

  for (const block of blocks) {
    const key = hashBlockContent(block.content, block.kind, block.module)
    let blockDiagnostics: readonly BlockDiagnostic[] | undefined
    if (cache) {
      blockDiagnostics = cache.get(key)
      if (blockDiagnostics !== undefined) {
        cacheHits += 1
      }
    }
    if (blockDiagnostics === undefined) {
      try {
        const computed = await options.blocks(block)
        if (cache) {
          cache.set(key, computed)
          cacheMisses += 1
        }
        blockDiagnostics = computed
      } catch (error) {
        errors.push(`${block.kind}:${block.id}: ${describeError(error)}`)
        continue
      }
    }
    for (const diagnostic of blockDiagnostics) {
      raw.push(shiftBlockDiagnostic(diagnostic, block))
    }
  }

  // 3) 统一坐标 / 排序 / id
  const lineIndex = new LineIndex(html)
  const diagnostics = finalizeFromDiagnostics(toLintDiagnostics(raw, lineIndex, html.length))

  const engine: LintEngineInfo = {
    htmlValidate: '',
    biome: '',
    biomeInitializations: 0,
    ...(options.engineInfo?.() ?? {}),
    cacheHits,
    cacheMisses,
    cacheSize: cache?.size?.() ?? 0,
  }

  const result: LintResult = {
    diagnostics,
    durationMs: now() - startedAt,
    engine,
  }
  if (errors.length > 0) {
    result.error = errors.join('; ')
  }
  return result
}
