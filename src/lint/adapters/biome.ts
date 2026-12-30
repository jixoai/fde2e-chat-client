/**
 * Biome 适配器：用官方 `@biomejs/js-api` + `@biomejs/wasm-web` 的 WASM lintContent
 * 检查提取出的 JS / CSS 代码块。
 *
 * 实测要点（Biome 2.6.12 / js-api 6.1.0）：
 * - `@biomejs/js-api/web` 的 `Biome` 构造函数会调用 `module.main()`（wasm-bindgen），
 *   必须先 `await wasmInit({ module_or_path })` 完成 WASM 实例化；本模块在
 *   `initBiomeEngine()` 里按此顺序初始化，全局只初始化一次并常驻复用。
 * - `biome.lintContent(projectKey, content, { filePath })` 返回完整诊断，但不附带
 *   code suggestion/fix（`tags: []`）。为获取 linter 给出的修复，用同一个 WASM 模块
 *   的公开 `Workspace` 打开同一路径再 `pullDiagnostics({ includeCodeFix: true })`
 *   取带 `codeSuggestion` 的富诊断；用 `maxDiagnostics` 限制富化数量，避免超大代码块
 *   （如 1.2MB、数千条可修复诊断）在 WASM 内重复计算修复导致数十秒耗时。
 * - `Diagnostic.location.span` 是 UTF-8 字节偏移，必须用
 *   `spanInBytesToSpanInCodeUnits(span, content)` 转成 UTF-16 code unit；禁止混用。
 * - `TextEdit` 的 `ops` 范围是 `dictionary` 的 UTF-8 字节偏移，解码后与原文做
 *   最小连续差异，得到统一协议里的单段 `fix`（仅当 linter 给出 codeSuggestion）。
 * - Biome 诊断 `severity`: fatal/error→error，warning→warning，information/hint→info；
 *   `ruleId` 取 `category`（如 lint/suspicious/noDebugger、parse）。
 * - 配置文件路径语义：Biome 把 `.js`/`.mjs` 当 module 解析，`.cjs` 当 classic script 解析。
 *   `<script>` 无 type/普通 JS MIME 用 `block-N.cjs`（真正的脚本语义：顶层 await/import/
 *   export 非法、await 可作标识符），`type="module"` 用 `block-N.mjs`；CSS 用 `block-N.css`。
 */
import * as wasmModule from '@biomejs/wasm-web'
import type {
  Advice,
  Configuration,
  Diagnostic,
  InitInput,
  TextEdit,
  Workspace as WasmWorkspace,
} from '@biomejs/wasm-web'
import { Biome, spanInBytesToSpanInCodeUnits } from '@biomejs/js-api/web'
import { mapBiomeSeverity } from '../diagnostics.js'
import type { BlockDiagnostic, SourceBlock } from '../types.js'

/** Biome 配置：recommended 规则 + CSS linter；放宽 maxSize（默认 1MiB 会跳过更大的内嵌脚本） */
export const BIOME_CONFIG: Configuration = {
  files: { maxSize: 64 * 1024 * 1024 },
  linter: {
    enabled: true,
    rules: { preset: 'recommended' },
  },
  css: { linter: { enabled: true } },
  javascript: { parser: { jsxEverywhere: false } },
}

/** 单块最多富化修复的诊断数（上限，避免超大块 × 多诊断时 WASM 计算耗时爆炸） */
export const MAX_FIX_ENRICHED_DIAGNOSTICS = 200

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export interface BiomeEngine {
  readonly biomeVersion: string
  readonly initMs: number
  /** 检查一个代码块，返回相对 block.content 的 UTF-16 偏移诊断 */
  lintBlock(block: SourceBlock): Promise<BlockDiagnostic[]>
}

interface EngineState {
  biome: Biome
  projectKey: number
  workspace: WasmWorkspace
  workspaceProjectKey: number
  initMs: number
}

let initializationCount = 0
let state: EngineState | null = null
let initPromise: Promise<EngineState> | null = null
let initError: unknown = null

const BIOME_VERSION = '2.6.12'

/** Biome WASM 初始化次数（同一模块实例内常驻复用应恒为 1） */
export const getBiomeInitializationCount = (): number => initializationCount

export const isBiomeEngineInitialized = (): boolean => state !== null

export const getBiomeInitError = (): unknown => initError

/**
 * 初始化并常驻 Biome 引擎（全局只初始化一次）。
 * @param wasmInput WASM 输入：浏览器传 `@biomejs/wasm-web/biome_wasm_bg.wasm` 资源 URL；
 *   Node 测试传 `fs.readFileSync(...)` 的字节（Uint8Array）。
 */
export const initBiomeEngine = (
  wasmInput: InitInput | Promise<InitInput>
): Promise<BiomeEngine> => {
  if (initPromise === null) {
    const attempt = (async (): Promise<EngineState> => {
      const started = performance.now()
      let input: InitInput
      try {
        input = await wasmInput
      } catch (error) {
        initError = error
        throw error
      }
      try {
        // wasm-bindgen 模块必须先完成实例化，之后 `new Biome()` 里的 module.main() 才可用
        await wasmModule.default({ module_or_path: input })
        initializationCount += 1
        const biome = new Biome()
        const { projectKey } = biome.openProject()
        biome.applyConfiguration(projectKey, BIOME_CONFIG)
        // 同一个 WASM 模块上另开一个公开 Workspace，用于按需拉取带 codeSuggestion 的富诊断
        const workspace = new wasmModule.Workspace()
        const { projectKey: workspaceProjectKey } = workspace.openProject({
          path: '',
          openUninitialized: true,
        })
        workspace.updateSettings({
          projectKey: workspaceProjectKey,
          configuration: BIOME_CONFIG,
          workspaceDirectory: './',
        })
        const engineState: EngineState = {
          biome,
          projectKey,
          workspace,
          workspaceProjectKey,
          initMs: performance.now() - started,
        }
        state = engineState
        return engineState
      } catch (error) {
        initError = error
        throw error
      }
    })()
    // 初始化失败时允许下次重试（reset），错误仍通过 initError / 本次 await 暴露
    attempt.catch(() => {
      if (initPromise === attempt) {
        initPromise = null
      }
    })
    initPromise = attempt
  }
  return initPromise.then((engineState) => ({
    biomeVersion: BIOME_VERSION,
    initMs: engineState.initMs,
    lintBlock: (block: SourceBlock) => lintBlockWithBiome(engineState, block),
  }))
}

/** 把富诊断按 (category, severity, span) 建索引，用于和 lintContent 基线诊断配对 */
const diagnosticKey = (diagnostic: Diagnostic): string => {
  const span = diagnostic.location?.span ?? [0, 0]
  return `${diagnostic.category ?? ''}\u0000${diagnostic.severity}\u0000${span[0]}\u0000${span[1]}`
}

const flattenMarkup = (markup: Diagnostic['message']): string => {
  if (!Array.isArray(markup)) {
    return ''
  }
  return markup.map((node) => (typeof node?.content === 'string' ? node.content : '')).join('')
}

/** 从 advice 的 log 文案中提取修复建议（"Safe fix: ..." / "Unsafe fix: ..."） */
const extractSuggestionFromAdvices = (advices: readonly Advice[]): string | undefined => {
  for (const advice of advices) {
    if ('log' in advice && Array.isArray(advice.log) && advice.log[1]) {
      const text = flattenMarkup(advice.log[1]).trim()
      const match = /^(?:Safe|Unsafe) fix:\s*(.+)$/.exec(text)
      if (match?.[1]) {
        return match[1].trim()
      }
    }
  }
  return undefined
}

/**
 * 解码 Biome 的 compressed diff `TextEdit`：`dictionary` 是「原文 + 所有插入片段」拼接，
 * `ops` 的 range 是 dictionary 的 UTF-8 字节范围；delete 跳过、equal/insert 取片段。
 */
export const decodeBiomeTextEdit = (textEdit: TextEdit): string => {
  const dictBytes = encoder.encode(textEdit.dictionary)
  let out = ''
  for (const op of textEdit.ops) {
    if (!('diffOp' in op)) {
      continue
    }
    const diffOp = op.diffOp
    if ('equal' in diffOp) {
      const [start, end] = diffOp.equal.range
      out += decoder.decode(dictBytes.slice(start, end))
    } else if ('insert' in diffOp) {
      const [start, end] = diffOp.insert.range
      out += decoder.decode(dictBytes.slice(start, end))
    }
  }
  return out
}

export interface MinimalFix {
  startOffset: number
  endOffset: number
  replacement: string
}

/**
 * 由「原文 → 修复后文本」计算单段连续替换（UTF-16 code unit 偏移，不切断代理对）。
 * 仅当修复确实改变了内容时返回；无法表示或内容相同时返回 null。
 */
export const computeMinimalFix = (original: string, fixed: string): MinimalFix | null => {
  if (original === fixed) {
    return null
  }
  let prefix = 0
  const minLength = Math.min(original.length, fixed.length)
  while (prefix < minLength && original.charCodeAt(prefix) === fixed.charCodeAt(prefix)) {
    prefix += 1
  }
  if (
    prefix > 0 &&
    prefix < original.length &&
    isHighSurrogate(original.charCodeAt(prefix - 1)) &&
    isLowSurrogate(original.charCodeAt(prefix))
  ) {
    prefix -= 1
  }
  let suffix = 0
  while (
    suffix < minLength - prefix &&
    original.charCodeAt(original.length - 1 - suffix) ===
      fixed.charCodeAt(fixed.length - 1 - suffix)
  ) {
    suffix += 1
  }
  if (suffix > 0) {
    const originalBoundary = original.length - suffix
    if (
      originalBoundary > 0 &&
      originalBoundary < original.length &&
      isLowSurrogate(original.charCodeAt(originalBoundary)) &&
      isHighSurrogate(original.charCodeAt(originalBoundary - 1))
    ) {
      suffix -= 1
    }
  }
  return {
    startOffset: prefix,
    endOffset: original.length - suffix,
    replacement: fixed.slice(prefix, fixed.length - suffix),
  }
}

const extractFixAndSuggestion = (
  richDiagnostic: Diagnostic | undefined,
  content: string
): { suggestion?: string; fix?: MinimalFix } => {
  if (!richDiagnostic) {
    return {}
  }
  const advices = richDiagnostic.advices?.advices ?? []
  const result: { suggestion?: string; fix?: MinimalFix } = {}
  const suggestion = extractSuggestionFromAdvices(advices)
  if (suggestion !== undefined) {
    result.suggestion = suggestion
  }
  for (const advice of advices) {
    if (!('codeSuggestion' in advice)) {
      continue
    }
    const textEdit = advice.codeSuggestion[1] as TextEdit | undefined
    if (textEdit && typeof textEdit.dictionary === 'string' && Array.isArray(textEdit.ops)) {
      const fixed = decodeBiomeTextEdit(textEdit)
      const fix = computeMinimalFix(content, fixed)
      if (fix !== null) {
        result.fix = fix
      }
    }
    break
  }
  return result
}

const toBlockDiagnostic = (
  diagnostic: Diagnostic,
  richDiagnostic: Diagnostic | undefined,
  content: string,
  source: BlockDiagnostic['source']
): BlockDiagnostic => {
  const rawSpan = diagnostic.location?.span ?? [0, 0]
  const [cuStart, cuEnd] = spanInBytesToSpanInCodeUnits(rawSpan, content)
  const startOffset = Math.max(0, Math.min(Math.trunc(cuStart), content.length))
  const endOffset = Math.max(startOffset, Math.min(Math.trunc(cuEnd), content.length))
  const message = diagnostic.description || flattenMarkup(diagnostic.message)
  const { suggestion, fix } = extractFixAndSuggestion(richDiagnostic, content)
  const result: BlockDiagnostic = {
    source,
    ruleId: diagnostic.category ?? null,
    severity: mapBiomeSeverity(diagnostic.severity),
    message,
    startOffset,
    endOffset,
  }
  if (suggestion !== undefined) {
    result.suggestion = suggestion
  }
  if (fix !== undefined) {
    result.fix = fix
  }
  return result
}

/** 拉取带 code suggestion 的富诊断（仅前 maxDiagnostics 条），失败时返回空数组 */
const pullRichDiagnostics = (
  engineState: EngineState,
  block: SourceBlock,
  maxDiagnostics: number
): Diagnostic[] => {
  if (maxDiagnostics <= 0) {
    return []
  }
  const { workspace, workspaceProjectKey: projectKey } = engineState
  const path = block.filePath
  try {
    workspace.openFile({
      projectKey,
      path,
      content: { type: 'fromClient', content: block.content, version: 0 },
    })
    try {
      const result = workspace.pullDiagnostics({
        projectKey,
        path,
        categories: ['syntax', 'lint', 'action'],
        includeCodeFix: true,
        maxDiagnostics,
      })
      return result.diagnostics
    } finally {
      workspace.closeFile({ projectKey, path })
    }
  } catch {
    // 富化失败不影响基线诊断（只是这些诊断没有 fix/suggestion）
    return []
  }
}

const lintBlockWithBiome = async (
  engineState: EngineState,
  block: SourceBlock
): Promise<BlockDiagnostic[]> => {
  // 基线：lintContent 返回完整诊断（syntax + lint + action），无修复信息
  const base = engineState.biome.lintContent(engineState.projectKey, block.content, {
    filePath: block.filePath,
  })
  const baseDiagnostics = base.diagnostics
  if (baseDiagnostics.length === 0) {
    return []
  }

  // 富化：只对前 N 条诊断拉取带 codeSuggestion 的版本；note: base 的 diagnostics 已经是
  // 可修复诊断优先的前序集合，maxDiagnostics 截断后的前 N 条与 base 前 N 条顺序一致（已实测）。
  const richDiagnostics = pullRichDiagnostics(
    engineState,
    block,
    Math.min(baseDiagnostics.length, MAX_FIX_ENRICHED_DIAGNOSTICS)
  )
  const richByKey = new Map<string, Diagnostic[]>()
  for (const rich of richDiagnostics) {
    const key = diagnosticKey(rich)
    const list = richByKey.get(key)
    if (list) {
      list.push(rich)
    } else {
      richByKey.set(key, [rich])
    }
  }

  return baseDiagnostics.map((diagnostic) => {
    const list = richByKey.get(diagnosticKey(diagnostic))
    const rich = list?.shift()
    return toBlockDiagnostic(diagnostic, rich, block.content, block.kind)
  })
}

/** 等待引擎就绪并检查代码块（引擎未初始化时抛错；用于已通过 initBiomeEngine 初始化的场景） */
export const lintBlock = (block: SourceBlock): Promise<BlockDiagnostic[]> => {
  if (state === null) {
    return Promise.reject(new Error('Biome engine is not initialized'))
  }
  return lintBlockWithBiome(state, block)
}

/** 当前引擎信息（未初始化时为 null） */
export const getBiomeEngineInfo = (): {
  biome: string
  biomeInitializations: number
  initMs: number
} | null => {
  if (state === null) {
    return null
  }
  return {
    biome: BIOME_VERSION,
    biomeInitializations: initializationCount,
    initMs: state.initMs,
  }
}
