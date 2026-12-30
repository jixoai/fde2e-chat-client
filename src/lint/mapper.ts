/**
 * 原始 HTML 的 UTF-16 offset ↔ (line, column) 互转。
 *
 * 约定：
 * - line 1-based，按 `\n` 分行（LF 与 CRLF 一致；CRLF 的 `\r` 计入上一行列宽，不单开一行）；
 * - column 1-based，按 UTF-16 code unit 计数；
 * - offset 0-based UTF-16 code unit 偏移（0 ≤ offset ≤ text.length）。
 *
 * 实现：预计算每行起始偏移表，查询用二分查找；O(n) 构建、O(log n) 查询。
 */
import type { LintPosition } from './types.js'

export class LineIndex {
  private readonly textLength: number
  /** 每行起始的 UTF-16 偏移：lineStarts[0] = 0，lineStarts[i] 为第 i+1 行起始 */
  private readonly lineStarts: readonly number[]

  constructor(text: string) {
    const starts: number[] = [0]
    for (let i = 0; i < text.length; i += 1) {
      if (text.charCodeAt(i) === 0x0a) {
        starts.push(i + 1)
      }
    }
    this.lineStarts = starts
    this.textLength = text.length
  }

  /** 行数（>= 1） */
  get lineCount(): number {
    return this.lineStarts.length
  }

  /** 将 0-based UTF-16 offset 转换为 1-based line/column 的 position */
  positionAt(offset: number): LintPosition {
    if (!Number.isFinite(offset)) {
      throw new RangeError(`offset must be finite: ${String(offset)}`)
    }
    const clamped = Math.max(0, Math.min(Math.trunc(offset), this.textLength))
    const lineIndex = this.findLineIndex(clamped)
    return {
      line: lineIndex + 1,
      column: clamped - this.lineStarts[lineIndex] + 1,
      offset: clamped,
    }
  }

  /** 将 1-based (line, column)（UTF-16 code unit）换算为 0-based UTF-16 offset */
  offsetAt(line: number, column: number): number {
    if (!Number.isInteger(line) || line < 1 || line > this.lineStarts.length) {
      throw new RangeError(`line out of range: ${line}`)
    }
    if (!Number.isInteger(column) || column < 1) {
      throw new RangeError(`column out of range: ${column}`)
    }
    const lineStart = this.lineStarts[line - 1]
    const lineEnd = line === this.lineStarts.length ? this.textLength : this.lineStarts[line] - 1
    // column 允许指向行尾（lineEnd + 1），不允许越出行尾之后
    const offset = lineStart + column - 1
    return Math.min(offset, lineEnd)
  }

  /** 返回一个区间 [startOffset, endOffset] 对应的 LintPosition 对（end 为 exclusive） */
  positions(
    startOffset: number,
    endOffset: number
  ): {
    start: LintPosition
    end: LintPosition
  } {
    return {
      start: this.positionAt(startOffset),
      end: this.positionAt(endOffset),
    }
  }

  private findLineIndex(offset: number): number {
    let lo = 0
    let hi = this.lineStarts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (this.lineStarts[mid] <= offset) {
        lo = mid
      } else {
        hi = mid - 1
      }
    }
    return lo
  }
}

/** 无状态便捷函数：将 0-based UTF-16 offset 换为 1-based line/column */
export function offsetToPosition(text: string, offset: number): LintPosition {
  return new LineIndex(text).positionAt(offset)
}

/** 无状态便捷函数：将 1-based (line, column) 换为 0-based UTF-16 offset */
export function positionToOffset(text: string, line: number, column: number): number {
  return new LineIndex(text).offsetAt(line, column)
}
