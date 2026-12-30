import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  mapBiomeSeverity,
  mapHtmlValidateSeverity,
  mergeDiagnostics,
  toLintDiagnostics,
  sortDiagnostics,
  type RawDiagnostic,
} from '../diagnostics.js'
import { LineIndex } from '../mapper.js'

test('diagnostics: html-validate severity 0/1/2 映射', () => {
  assert.equal(mapHtmlValidateSeverity(0), 'info')
  assert.equal(mapHtmlValidateSeverity(1), 'warning')
  assert.equal(mapHtmlValidateSeverity(2), 'error')
})

test('diagnostics: Biome severity 映射', () => {
  assert.equal(mapBiomeSeverity('fatal'), 'error')
  assert.equal(mapBiomeSeverity('error'), 'error')
  assert.equal(mapBiomeSeverity('warning'), 'warning')
  assert.equal(mapBiomeSeverity('information'), 'info')
  assert.equal(mapBiomeSeverity('hint'), 'info')
})

test('diagnostics: 按 (offset, source, ruleId) 排序并生成稳定 id', () => {
  const raw: RawDiagnostic[] = [
    {
      source: 'css',
      ruleId: 'b',
      severity: 'error',
      message: 'css',
      startOffset: 10,
      endOffset: 12,
    },
    {
      source: 'html',
      ruleId: 'h2',
      severity: 'warning',
      message: 'h2',
      startOffset: 5,
      endOffset: 6,
    },
    {
      source: 'html',
      ruleId: 'h1',
      severity: 'error',
      message: 'h1',
      startOffset: 5,
      endOffset: 6,
    },
    {
      source: 'javascript',
      ruleId: 'js',
      severity: 'warning',
      message: 'js',
      startOffset: 20,
      endOffset: 22,
    },
  ]
  const list = toLintDiagnostics(raw, new LineIndex('x'.repeat(30)), 30)
  const merged = mergeDiagnostics(list)
  assert.deepEqual(
    merged.map((d) => [d.location.start.offset, d.source, d.ruleId]),
    [
      [5, 'html', 'h1'],
      [5, 'html', 'h2'],
      [10, 'css', 'b'],
      [20, 'javascript', 'js'],
    ]
  )
  // 同内容重复调用 id 稳定
  const again = mergeDiagnostics(toLintDiagnostics(raw, new LineIndex('x'.repeat(30)), 30))
  assert.deepEqual(
    merged.map((d) => d.id),
    again.map((d) => d.id)
  )
})

test('diagnostics: 去重相同诊断、保留坐标与 fix', () => {
  const lineIndex = new LineIndex('abc\ndef')
  const raw: RawDiagnostic[] = [
    {
      source: 'javascript',
      ruleId: 'lint/x',
      severity: 'error',
      message: 'm',
      startOffset: 2,
      endOffset: 3,
      fix: { startOffset: 2, endOffset: 3, replacement: 'z' },
    },
    {
      source: 'javascript',
      ruleId: 'lint/x',
      severity: 'error',
      message: 'm',
      startOffset: 2,
      endOffset: 3,
      fix: { startOffset: 2, endOffset: 3, replacement: 'z' },
    },
  ]
  const merged = mergeDiagnostics(toLintDiagnostics(raw, lineIndex, 7))
  assert.equal(merged.length, 1)
  assert.deepEqual(merged[0]?.location.start, { line: 1, column: 3, offset: 2 })
  assert.deepEqual(merged[0]?.fix, { startOffset: 2, endOffset: 3, replacement: 'z' })
})

test('diagnostics: sortDiagnostics 不修改输入', () => {
  const a = toLintDiagnostics(
    [
      {
        source: 'html',
        ruleId: 'b',
        severity: 'error',
        message: 'm',
        startOffset: 5,
        endOffset: 6,
      },
    ],
    new LineIndex('1234567890'),
    10
  )
  const b = toLintDiagnostics(
    [
      {
        source: 'html',
        ruleId: 'a',
        severity: 'error',
        message: 'm',
        startOffset: 1,
        endOffset: 2,
      },
    ],
    new LineIndex('1234567890'),
    10
  )
  const sorted = sortDiagnostics([...a, ...b])
  assert.equal(sorted[0]?.location.start.offset, 1)
  assert.equal(sorted[1]?.location.start.offset, 5)
})
