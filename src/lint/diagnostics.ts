/**
 * 统一诊断协议：html-validate / Biome 适配器的原始诊断 → 统一 LintDiagnostic，
 * 以及合并、去重、按 (offset, source, ruleId) 排序与稳定 id 生成。
 */
import type { LineIndex } from './mapper.js'
import type { LintDiagnostic, LintFix, LintSeverity, LintSource } from './types.js'

/** 适配器输出的原始诊断：坐标为原始 HTML 的 0-based UTF-16 offset（fix 同） */
export interface RawDiagnostic {
  source: LintSource
  ruleId: string | null
  severity: LintSeverity
  message: string
  suggestion?: string
  fix?: LintFix
  startOffset: number
  endOffset: number
}

/** html-validate severity: 0 = disabled, 1 = warn, 2 = error */
export const mapHtmlValidateSeverity = (severity: number): LintSeverity => {
  if (severity >= 2) {
    return 'error'
  }
  if (severity === 1) {
    return 'warning'
  }
  return 'info'
}

/** Biome severity: fatal/error → error, warning → warning, information/hint → info */
export const mapBiomeSeverity = (severity: string): LintSeverity => {
  switch (severity) {
    case 'fatal':
    case 'error':
      return 'error'
    case 'warning':
      return 'warning'
    case 'information':
    case 'hint':
    default:
      return 'info'
  }
}

const severityRank: Record<LintSeverity, number> = {
  error: 0,
  warning: 1,
  info: 2,
}

export const compareDiagnostics = (a: LintDiagnostic, b: LintDiagnostic): number => {
  const startDiff = a.location.start.offset - b.location.start.offset
  if (startDiff !== 0) {
    return startDiff
  }
  if (a.source !== b.source) {
    return a.source < b.source ? -1 : 1
  }
  const ruleA = a.ruleId ?? ''
  const ruleB = b.ruleId ?? ''
  if (ruleA !== ruleB) {
    return ruleA < ruleB ? -1 : 1
  }
  const severityDiff = severityRank[a.severity] - severityRank[b.severity]
  if (severityDiff !== 0) {
    return severityDiff
  }
  const endDiff =
    (a.location.end?.offset ?? a.location.start.offset) -
    (b.location.end?.offset ?? b.location.start.offset)
  if (endDiff !== 0) {
    return endDiff
  }
  if (a.message !== b.message) {
    return a.message < b.message ? -1 : 1
  }
  return 0
}

/** 按 (startOffset, source, ruleId) 排序（其后以 severity / end / message 做确定性次序） */
export const sortDiagnostics = (diagnostics: LintDiagnostic[]): LintDiagnostic[] => {
  return [...diagnostics].sort(compareDiagnostics)
}

/**
 * 生成稳定诊断 id：`${source}:${ruleId ?? 'unknown'}:${startOffset}:${endOffset}`；
 * 同一输入重复运行得到相同 id；同一 (offset/source/ruleId/范围/文案) 重复出现时追加序号。
 */
export const assignDiagnosticIds = (diagnostics: LintDiagnostic[]): LintDiagnostic[] => {
  const seen = new Map<string, number>()
  return diagnostics.map((diagnostic) => {
    const base = `${diagnostic.source}:${diagnostic.ruleId ?? 'unknown'}:${diagnostic.location.start.offset}:${diagnostic.location.end?.offset ?? diagnostic.location.start.offset}`
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    return {
      ...diagnostic,
      id: count === 0 ? base : `${base}#${count}`,
    }
  })
}

const clampOffset = (offset: number, length: number): number => {
  if (!Number.isFinite(offset)) {
    return 0
  }
  return Math.max(0, Math.min(Math.trunc(offset), length))
}

/** 将原始诊断（offset）转换为统一 LintDiagnostic（含 1-based line/column） */
export const toLintDiagnostics = (
  raw: readonly RawDiagnostic[],
  lineIndex: LineIndex,
  htmlLength: number
): LintDiagnostic[] => {
  return raw.map((diagnostic) => {
    const startOffset = clampOffset(diagnostic.startOffset, htmlLength)
    const endOffset = Math.max(startOffset, clampOffset(diagnostic.endOffset, htmlLength))
    const { start, end } = lineIndex.positions(startOffset, endOffset)
    const result: LintDiagnostic = {
      id: '',
      source: diagnostic.source,
      ruleId: diagnostic.ruleId,
      severity: diagnostic.severity,
      message: diagnostic.message,
      location: { start, end },
    }
    if (diagnostic.suggestion !== undefined && diagnostic.suggestion !== '') {
      result.suggestion = diagnostic.suggestion
    }
    if (diagnostic.fix !== undefined) {
      const fixStart = clampOffset(diagnostic.fix.startOffset, htmlLength)
      const fixEnd = Math.max(fixStart, clampOffset(diagnostic.fix.endOffset, htmlLength))
      result.fix = {
        startOffset: fixStart,
        endOffset: fixEnd,
        replacement: diagnostic.fix.replacement,
      }
    }
    return result
  })
}

/** 去重 + 排序 + 生成 id */
export const finalizeFromDiagnostics = (diagnostics: LintDiagnostic[]): LintDiagnostic[] => {
  const unique: LintDiagnostic[] = []
  const seen = new Set<string>()
  for (const diagnostic of diagnostics) {
    const key = [
      diagnostic.source,
      diagnostic.ruleId ?? '',
      diagnostic.severity,
      diagnostic.location.start.offset,
      diagnostic.location.end?.offset ?? '',
      diagnostic.message,
      diagnostic.suggestion ?? '',
      diagnostic.fix
        ? `${diagnostic.fix.startOffset}:${diagnostic.fix.endOffset}:${diagnostic.fix.replacement}`
        : '',
    ].join('\u0000')
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    unique.push(diagnostic)
  }
  return assignDiagnosticIds(sortDiagnostics(unique))
}

/** 合并多个来源的诊断，去重 / 排序 / 生成 id */
export const mergeDiagnostics = (...groups: LintDiagnostic[][]): LintDiagnostic[] => {
  return finalizeFromDiagnostics(groups.flat())
}
