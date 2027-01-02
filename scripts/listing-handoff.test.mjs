/**
 * 上架交接包解码 / 路由 / 待消费状态单测。
 * 运行：node --test scripts/listing-handoff.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  decodeListing,
  listingSellerMismatch,
  rememberPendingListing,
  recallPendingListing,
  forgetPendingListing,
} from '../src/components/trade/listingHandoff.ts'
import { parseRoute } from '../src/app/router.ts'

const encode = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url')
const valid = {
  v: 1,
  productName: '体彩预测服务',
  description: '模型预测',
  seller: 'alice',
  priceCents: 100,
  tiers: [{ label: '单注许愿', priceCents: 100 }],
}

test('decodeListing accepts a pack and keeps the seller', () => {
  const result = decodeListing(encode(valid))
  assert.equal(result.ok, true)
  assert.equal(result.listing.productName, '体彩预测服务')
  assert.equal(result.listing.seller, 'alice')
  assert.equal(result.listing.priceCents, 100)
})

test('decodeListing requires seller (CONTRACTS §8 / Go contract)', () => {
  for (const pack of [
    { ...valid, seller: undefined },
    { ...valid, seller: '' },
    { ...valid, seller: '   ' },
    { ...valid, seller: 1 },
  ]) {
    const result = decodeListing(encode(pack))
    assert.equal(result.ok, false, `pack with seller=${JSON.stringify(pack.seller)} must be rejected`)
    assert.match(result.error, /卖家/)
  }
})

test('decodeListing falls back to tiers[0].priceCents', () => {
  const result = decodeListing(encode({ ...valid, priceCents: 0 }))
  assert.equal(result.ok, true)
  assert.equal(result.listing.priceCents, 100)
})

test('decodeListing rejects broken packs without throwing', () => {
  const cases = [
    '',
    '%%%not-base64%%%',
    Buffer.from('hello').toString('base64url'),
    encode({ ...valid, v: 2 }),
    encode({ ...valid, productName: ' ' }),
    encode({ ...valid, priceCents: 0, tiers: [] }),
    'a'.repeat(5000),
  ]
  for (const input of cases) {
    const result = decodeListing(input)
    assert.equal(result.ok, false)
    assert.ok(typeof result.error === 'string' && result.error.length > 0)
  }
})

test('listingSellerMismatch compares usernames', () => {
  assert.equal(listingSellerMismatch({ seller: 'alice' }, 'alice'), null)
  assert.equal(listingSellerMismatch({ seller: '@Alice' }, 'alice'), null)
  assert.equal(listingSellerMismatch({ seller: 'alice' }, null), null)
  assert.equal(listingSellerMismatch({ seller: 'alice' }, 'bob'), '该上架包属于 @alice，你当前是 @bob')
})

test('a listing route always lands on seller/products', () => {
  const route = parseRoute('#/trade?panel=trade&role=buyer&tab=orders&listing=abc123')
  assert.equal(route.kind, 'home')
  assert.equal(route.trade.role, 'seller')
  assert.equal(route.trade.tab, 'products')
  assert.equal(route.trade.hasTab, true)
  assert.equal(route.trade.listing, 'abc123')
})

test('pending listing survives reload and is forgotten on consume', () => {
  const memory = new Map()
  globalThis.sessionStorage = {
    getItem: (k) => (memory.has(k) ? memory.get(k) : null),
    setItem: (k, v) => memory.set(k, String(v)),
    removeItem: (k) => memory.delete(k),
  }
  rememberPendingListing('abc123')
  assert.equal(recallPendingListing(), 'abc123')
  forgetPendingListing()
  assert.equal(recallPendingListing(), null)
})
