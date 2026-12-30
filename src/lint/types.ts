/**
 * 纯前端 HTML Lint Runtime 的统一类型定义。
 *
 * 坐标约定（全套统一，html-validate / Biome / parse5 的坐标都换算到这一约定）：
 * - `line`：1-based 行号，与 AI 工具 `readLines(start, end)` 的 1-based 行号一致；
 *   行按 `\n` 分隔（LF 与 CRLF 行为一致：CRLF 的 `\r` 属于上一行末尾，不额外占列）。
 * - `column`：1-based 列号，按 **UTF-16 code unit** 计数（`String.prototype.slice` 的索引单位；
 *   中文 1 个 code unit、Emoji 代理对 2 个 code unit）。
 * - `offset`：0-based **UTF-16 code unit** 偏移，可直接用于 `html.slice(startOffset, endOffset)`。
 * - `end`：exclusive（指向最后一个字符之后的位置）。行尾时 column 可能等于 `行长 + 1`。
 */

export type LintSource = 'html' | 'javascript' | 'css'

export type LintSeverity = 'error' | 'warning' | 'info'

export interface LintPosition {
  /** 1-based 行号（按 \n 分行；LF/CRLF 一致） */
  line: number
  /** 1-based 列号（UTF-16 code unit 计数） */
  column: number
  /** 0-based UTF-16 code unit 偏移（可配合 String.prototype.slice 使用） */
  offset: number
}

export interface LintLocation {
  start: LintPosition
  /** 结束位置（exclusive） */
  end?: LintPosition
}

export interface LintFix {
  /** 原始 HTML 中的 0-based UTF-16 起始偏移 */
  startOffset: number
  /** 原始 HTML 中的 0-based UTF-16 结束偏移（exclusive） */
  endOffset: number
  replacement: string
}

export interface LintDiagnostic {
  /** 诊断唯一 id（按排序后的 (offset, source, ruleId) 稳定生成） */
  id: string
  source: LintSource
  /** 原始规则名：html-validate 的 ruleId；Biome 的 category（如 lint/suspicious/noDebugger、parse） */
  ruleId: string | null
  severity: LintSeverity
  message: string
  location: LintLocation
  /** 可选修复建议文本（linter 提供的建议/quick-fix 文案；无则省略） */
  suggestion?: string
  /** 单段连续替换修复；仅在 linter 给出可用修复时提供，不伪造 */
  fix?: LintFix
}

/** 提取出的内嵌 JS/CSS 代码块（坐标均为原始 HTML 的 UTF-16 偏移） */
export interface SourceBlock {
  /** 文档内代码块序号（0-based，script/style 混合计数），用于生成 Biome 虚拟路径 block-N */
  index: number
  /** 稳定 id，如 block-0 */
  id: string
  kind: 'javascript' | 'css'
  tagName: 'script' | 'style'
  /** JS 是否为 `type="module"` */
  module: boolean
  /**
   * 传给 Biome 的虚拟文件路径：classic JS → block-N.cjs（script 语义：顶层
   * await/import/export 非法）；module → block-N.mjs；CSS → block-N.css
   */
  filePath: string
  /** 代码块原始内容：直接来自原始 HTML 的 slice（保留 CRLF，不经 parse5 归一化） */
  content: string
  /** 代码块内容在原始 HTML 中的起始偏移（startTag 结束之后） */
  startOffset: number
  /** 代码块内容在原始 HTML 中的结束偏移（endTag 开始之前；缺结束标签时为文档末尾） */
  endOffset: number
}

/** 代码块内的局部诊断（offset/fix 均相对 block.content 的 UTF-16 偏移），用于内容哈希缓存 */
export interface BlockDiagnostic {
  source: 'javascript' | 'css'
  ruleId: string | null
  severity: LintSeverity
  message: string
  suggestion?: string
  /** 相对 block.content 的 0-based UTF-16 偏移 */
  startOffset: number
  endOffset: number
  /** 相对 block.content 的修复（仅单段连续替换） */
  fix?: LintFix
}

/** 预留：按 script/style 内容哈希缓存局部诊断的扩展接口（先完整检查，不做复杂增量解析） */
export interface LintBlockCache {
  get(key: string): readonly BlockDiagnostic[] | undefined
  set(key: string, diagnostics: readonly BlockDiagnostic[]): void
  /** 可选：当前缓存条目数（引擎信息上报） */
  size?(): number
  /** 可选：清空缓存 */
  clear?(): void
}

export interface LintEngineInfo {
  htmlValidate: string
  biome: string
  /** Biome WASM 初始化次数（常驻复用应恒为 1） */
  biomeInitializations: number
  /** Worker 入口加载次数（同一 Worker 实例内恒为 1） */
  workerStarts?: number
  /** 本 Worker 已处理的 lint 请求数 */
  lintCount?: number
  /** 首次 Biome WASM 初始化耗时（毫秒） */
  initMs?: number
  /** 代码块内容哈希缓存命中次数 */
  cacheHits?: number
  /** 代码块内容哈希缓存未命中次数 */
  cacheMisses?: number
  /** 当前代码块缓存条目数 */
  cacheSize?: number
}

export interface LintResult {
  diagnostics: LintDiagnostic[]
  /** Worker 侧本次 lint 耗时（毫秒） */
  durationMs?: number
  engine?: LintEngineInfo
  /**
   * 部分来源检查失败时的错误摘要（其余来源的诊断仍返回）。
   * 整体 lint 失败时 lintHTML 会 reject，而不是返回该字段。
   */
  error?: string
  /**
   * 该次请求的结果已被更新的请求取代（新版本结果优先），诊断被丢弃：
   * `diagnostics` 为空且不包含过期诊断。
   */
  superseded?: boolean
}

export interface LintRequest {
  id: number
  html: string
}

export interface LintResponse {
  id: number
  diagnostics?: LintDiagnostic[]
  error?: string
  /** 该请求的 HTML 在 Worker 完成检查前已被更新的请求取代，诊断被丢弃 */
  stale?: boolean
  durationMs?: number
  engine?: LintEngineInfo
}

/** core 返回的引擎信息（Worker 再补充 workerStarts/lintCount） */
export type CoreEngineInfo = Pick<
  LintEngineInfo,
  | 'htmlValidate'
  | 'biome'
  | 'biomeInitializations'
  | 'initMs'
  | 'cacheHits'
  | 'cacheMisses'
  | 'cacheSize'
>
