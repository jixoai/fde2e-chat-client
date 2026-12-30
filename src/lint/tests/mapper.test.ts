import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LineIndex, offsetToPosition, positionToOffset } from '../mapper.js'

test('mapper: LF 下的 offset ↔ line/column（1-based）', () => {
  const text = 'abc\ndef\nghi'
  const idx = new LineIndex(text)
  assert.deepEqual(idx.positionAt(0), { line: 1, column: 1, offset: 0 })
  assert.deepEqual(idx.positionAt(4), { line: 2, column: 1, offset: 4 })
  assert.deepEqual(idx.positionAt(8), { line: 3, column: 1, offset: 8 })
  assert.deepEqual(idx.positionAt(11), { line: 3, column: 4, offset: 11 })
  assert.equal(idx.offsetAt(2, 1), 4)
  assert.equal(idx.offsetAt(3, 4), 11)
  assert.equal(idx.lineCount, 3)
})

test('mapper: CRLF 不额外产生空行，\\r 计入上一行列宽', () => {
  const text = 'ab\r\ncd\r\nef'
  const idx = new LineIndex(text)
  assert.equal(idx.lineCount, 3)
  assert.deepEqual(idx.positionAt(4), { line: 2, column: 1, offset: 4 })
  assert.deepEqual(idx.positionAt(8), { line: 3, column: 1, offset: 8 })
  assert.deepEqual(idx.positionAt(3), { line: 1, column: 4, offset: 3 })
  assert.equal(idx.offsetAt(2, 1), 4)
})

test('mapper: 中文 1 code unit、Emoji 代理对 2 code units', () => {
  const text = '中文😀x\ny😀中文'
  // '中'(0) '文'(1) '😀'(2-3) 'x'(4) '\n'(5) 'y'(6) '😀'(7-8) '中'(9) '文'(10)
  assert.deepEqual(offsetToPosition(text, 4), { line: 1, column: 5, offset: 4 })
  assert.deepEqual(offsetToPosition(text, 2), { line: 1, column: 3, offset: 2 })
  assert.deepEqual(offsetToPosition(text, 6), { line: 2, column: 1, offset: 6 })
  assert.deepEqual(offsetToPosition(text, 9), { line: 2, column: 4, offset: 9 })
  assert.equal(positionToOffset(text, 2, 4), 9)
  assert.equal(positionToOffset(text, 1, 5), 4)
})

test('mapper: 越界 clamp 与非法参数抛错', () => {
  const idx = new LineIndex('ab')
  assert.deepEqual(idx.positionAt(-5), { line: 1, column: 1, offset: 0 })
  assert.deepEqual(idx.positionAt(99), { line: 1, column: 3, offset: 2 })
  assert.throws(() => idx.offsetAt(0, 1), RangeError)
  assert.throws(() => idx.offsetAt(1, 0), RangeError)
  // column 超出该行长度时 clamp 到行尾
  const idx2 = new LineIndex('ab\ncd')
  assert.equal(idx2.offsetAt(1, 100), 2)
})
