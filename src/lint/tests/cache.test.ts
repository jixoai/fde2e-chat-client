import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createBlockCache, hashBlockContent } from '../cache.js'

test('cache: 内容哈希稳定，前置变化不影响同内容块的键', () => {
  const a = hashBlockContent('let x = 1;', 'javascript', false)
  const b = hashBlockContent('let x = 1;', 'javascript', false)
  assert.equal(a, b)
  assert.notEqual(a, hashBlockContent('let x = 2;', 'javascript', false))
  assert.notEqual(a, hashBlockContent('let x = 1;', 'javascript', true))
  assert.notEqual(a, hashBlockContent('let x = 1;', 'css', false))
})

test('cache: LRU 容量淘汰与命中刷新', () => {
  const cache = createBlockCache({ maxEntries: 2 })
  cache.set('k1', [])
  cache.set('k2', [])
  assert.equal(cache.get('k1')?.length, 0)
  cache.set('k3', [])
  // k2 最久未用被淘汰
  assert.equal(cache.get('k2'), undefined)
  assert.deepEqual(cache.get('k1'), [])
  assert.deepEqual(cache.get('k3'), [])
  assert.equal(cache.size(), 2)
  cache.clear()
  assert.equal(cache.size(), 0)
})
