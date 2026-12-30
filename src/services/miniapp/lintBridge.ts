/**
 * Lint 适配器（薄桥）：调用 lint-runtime 分支提供的 `src/lint/index.ts` 的 `lintHTML(html)`。
 *
 * 约定（与 lint-runtime 分支对齐）：
 *   export function lintHTML(html: string): Promise<{ diagnostics: LintDiagnostic[]; durationMs?: number }>
 *   LintDiagnostic { id, source: 'html'|'javascript'|'css', ruleId: string|null,
 *     severity: 'error'|'warning'|'info', message, location: { start:{line,column,offset}, end? },
 *     suggestion?, fix? }（line/column 1-based，offset 0-based UTF-16）
 *
 * 容错：lint-runtime 尚未合入时（模块不存在 / 加载失败 / lintHTML 抛错），返回
 * `{ available: false, diagnostics: [] }`，不编造诊断。合并后自动走真实 lintHTML。
 * 测试可通过 `setLintRunner(fn)` 注入 mock runner。
 */
import { utf8ByteLength } from './utf8.js'

export type LintDiagnosticSource = 'html' | 'javascript' | 'css'
export type LintDiagnosticSeverity = 'error' | 'warning' | 'info'

export type LintLocationPosition = {
  line: number
  column: number
  offset: number
}

export type LintDiagnostic = {
  id: string
  source: LintDiagnosticSource
  ruleId: string | null
  severity: LintDiagnosticSeverity
  message: string
  location: { start: LintLocationPosition; end?: LintLocationPosition }
  suggestion?: string
  fix?: unknown
}

export type LintResult = {
  diagnostics: LintDiagnostic[]
  durationMs?: number
  /** 部分/整体检查失败时的错误摘要（不得丢弃，配合 available:false） */
  error?: string
  /** 并发 lint 被更新请求取代（新结果优先，本结果诊断被丢弃；不得当作干净结果） */
  superseded?: boolean
}

export type LintRunner = (html: string) => Promise<LintResult> | LintResult

/** 交给工具结果的 lint 摘要（默认前 20 条；超出 truncated） */
export type LintSummary = {
  available: boolean
  count: number
  bySeverity: { error: number; warning: number; info: number }
  diagnostics: LintDiagnostic[]
  truncated?: boolean
  /** lint 引擎错误摘要（available:false 时给出原因，不伪装成干净结果） */
  error?: string
}

/** 全文件诊断最多返回的条数（工具结果 8KB 上限内的稳定截断点） */
export const LINT_SUMMARY_LIMIT = 20

let injectedRunner: LintRunner | null = null
let cachedRunner: LintRunner | null | undefined

/** 测试/探针注入 mock lint runner；传 null 恢复默认（动态加载 lint-runtime） */
export const setLintRunner = (runner: LintRunner | null): void => {
  injectedRunner = runner
  cachedRunner = undefined
}

type LintModuleShape = { lintHTML?: LintRunner }

/** 懒加载 lint-runtime 的 lintHTML；模块不存在时缓存 null（合并后再调用会自动重试） */
const resolveLintRunner = async (): Promise<LintRunner | null> => {
  if (injectedRunner) {
    return injectedRunner
  }
  if (cachedRunner !== undefined) {
    return cachedRunner
  }
  try {
    // 懒加载 src/lint/index.ts 的 lintHTML（Worker + WASM 在首次调用时初始化）
    const mod: LintModuleShape = await import('../../lint/index.js')
    if (mod && typeof mod.lintHTML === 'function') {
      cachedRunner = mod.lintHTML
      return cachedRunner
    }
    cachedRunner = null
    return null
  } catch {
    cachedRunner = null
    return null
  }
}

const errorMessageOf = (error: unknown): string => {
  if (error instanceof Error && error.message) {
    return error.message.slice(0, 300)
  }
  if (typeof error === 'string' && error) {
    return error.slice(0, 300)
  }
  return 'LINT_ENGINE_ERROR'
}

/**
 * 运行 lintHTML；模块不可用/抛错/runner 返回 error 时返回 `available:false`
 * （绝不把引擎失败伪装成 `available:true, diagnostics:[]` 的干净结果；保留 error 摘要）。
 */
export const runLint = async (html: string): Promise<{ available: boolean; result: LintResult }> => {
  const runner = await resolveLintRunner()
  if (!runner) {
    return { available: false, result: { diagnostics: [], error: 'LINT_UNAVAILABLE' } }
  }
  try {
    const raw = await runner(html)
    const list = raw && Array.isArray(raw.diagnostics) ? raw.diagnostics : []
    const engineError =
      raw && typeof raw.error === 'string' && raw.error.trim() !== ''
        ? raw.error.trim().slice(0, 300)
        : undefined
    // P2-新A：被更新请求取代的结果不是干净结果（诊断为被丢弃，不能当作 count:0）
    const superseded = raw?.superseded === true
    const error = engineError ?? (superseded ? 'LINT_SUPERSEDED' : undefined)
    return {
      available: error === undefined,
      result: {
        diagnostics: list,
        ...(typeof raw?.durationMs === 'number' ? { durationMs: raw.durationMs } : {}),
        ...(error !== undefined ? { error } : {}),
      },
    }
  } catch (error) {
    return {
      available: false,
      result: { diagnostics: [], error: errorMessageOf(error) },
    }
  }
}

export const emptyLintSummary = (available = false, error?: string): LintSummary => ({
  available,
  count: 0,
  bySeverity: { error: 0, warning: 0, info: 0 },
  diagnostics: [],
  ...(error ? { error } : {}),
})

const countBySeverity = (diagnostics: LintDiagnostic[]): LintSummary['bySeverity'] => {
  const bySeverity = { error: 0, warning: 0, info: 0 }
  for (const item of diagnostics) {
    if (item.severity === 'error' || item.severity === 'warning' || item.severity === 'info') {
      bySeverity[item.severity] += 1
    }
  }
  return bySeverity
}

/** 单条诊断压缩到工具结果可读体积（超长 message/suggestion 截断，保留坐标） */
const compactDiagnostic = (item: LintDiagnostic): LintDiagnostic => {
  const maxText = 300
  const message = typeof item.message === 'string' && item.message.length > maxText
    ? `${item.message.slice(0, maxText - 1)}…`
    : item.message
  const suggestion =
    typeof item.suggestion === 'string' && item.suggestion.length > 200
      ? `${item.suggestion.slice(0, 199)}…`
      : item.suggestion
  return {
    id: item.id,
    source: item.source,
    ruleId: item.ruleId ?? null,
    severity: item.severity,
    message,
    location: item.location,
    ...(suggestion !== undefined ? { suggestion } : {}),
    // fix 只在 fix 体积可控时附带（大段替换会撑爆 8KB 结果）
    ...(item.fix !== undefined && utf8ByteLength(JSON.stringify(item.fix) ?? '') <= 256 ? { fix: item.fix } : {}),
  }
}

/**
 * 把 lint 结果整理成工具结果里的 `lint` 字段：
 * - 全量计数 + bySeverity；
 * - 前 `limit` 条诊断（默认 20）+ truncated:true（诊断总数超过上限时）；
 * - 可选 filter：只保留满足条件的诊断（范围阅读用，按 offset 判断）。
 */
export const summarizeLint = (
  result: LintResult,
  options: { available?: boolean; limit?: number; filter?: (item: LintDiagnostic) => boolean } = {}
): LintSummary => {
  // 结果自带 error 或 available 显式 false 时，摘要必须标记不可用并保留错误摘要
  const error = typeof result.error === 'string' && result.error.trim() !== '' ? result.error : undefined
  const available = options.available !== false && error === undefined
  const all = result.diagnostics ?? []
  const filtered = options.filter ? all.filter(options.filter) : all
  const limit = options.limit ?? LINT_SUMMARY_LIMIT
  const shown = filtered.slice(0, limit).map(compactDiagnostic)
  const bySeverity = countBySeverity(filtered)
  return {
    available,
    count: filtered.length,
    bySeverity,
    diagnostics: shown,
    ...(filtered.length > shown.length ? { truncated: true } : {}),
    ...(error !== undefined ? { error } : {}),
  }
}

/** 诊断起始行的 1-based 行号（offset 优先；无 offset 时用 line） */
export const diagnosticLine = (item: LintDiagnostic): number => {
  const start = item.location?.start
  if (!start) {
    return 1
  }
  if (typeof start.line === 'number' && start.line > 0) {
    return Math.floor(start.line)
  }
  return 1
}

/** 诊断是否落在 [startLine,endLine] 闭区间（按行号判断；起点在范围内即算） */
export const diagnosticInLineRange = (
  item: LintDiagnostic,
  startLine: number,
  endLine: number
): boolean => {
  const line = diagnosticLine(item)
  return line >= startLine && line <= endLine
}

/**
 * 读取/编辑工具统一的自动 lint：
 * 全文件 `summarizeLint`；范围阅读按行范围过滤。
 */
export const lintForHtml = async (
  html: string,
  options: { startLine?: number; endLine?: number; limit?: number } = {}
): Promise<LintSummary> => {
  const { available, result } = await runLint(html)
  const filter =
    options.startLine !== undefined && options.endLine !== undefined
      ? (item: LintDiagnostic) => diagnosticInLineRange(item, options.startLine as number, options.endLine as number)
      : undefined
  return summarizeLint(result, {
    available,
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    ...(filter ? { filter } : {}),
  })
}
