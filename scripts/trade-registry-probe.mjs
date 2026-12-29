/**
 * 工具注册表 / 工具清单 / 依赖注入 smoke 测试（Node，无浏览器）：
 *   node scripts/trade-registry-probe.mjs
 * 编译 src 下的服务层到 tmp/trade-registry-build 后导入，验证：
 * - registry 垫片语义（registerTool 返回清理函数、AbortSignal 清理、getTools/executeTool）
 * - trade_* 24 个工具 + someevents_* 5 个工具全部注册，getChatToolDefs 给出合法 ClientToolDef
 * - 关键约束：initiate_transfer 不完成确认但打开 openConfirm；request_set_password 仅打开对话框不注册；
 *   trade_order_decrypt / deliver 未解锁返回 TRADE_LOCKED；executeTool 未知工具返回 UNKNOWN_TOOL
 * - 事件注入 / iframe 桥解析函数（bridge.parseWebMcpMessage / buildWebMcpResultMessage）
 */
import assert from 'node:assert/strict'
import { mkdirSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'trade-registry-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

// 编译一个入口 TS：显式列出要探测的模块
const entry = path.join(root, 'scripts', '__registry-probe-entry.ts')
const { writeFileSync } = await import('node:fs')
writeFileSync(
  entry,
  `export * as registry from '../src/services/webmcp/registry.js'
export * as tradeTools from '../src/services/trade/tools.js'
export * as tradeStore from '../src/services/trade/store.js'
export * as someevents from '../src/services/events/someevents.js'
export * as bridge from '../src/services/miniapp/bridge.js'
export * as miniappTools from '../src/services/miniapp/tools.js'
`
)

execFileSync(
  path.join(root, 'node_modules', '.bin', 'tsc'),
  [
    '--ignoreConfig',
    entry,
    path.join(root, 'src/env.d.ts'),
    '--outDir',
    outDir,
    '--rootDir',
    root,
    '--module',
    'NodeNext',
    '--moduleResolution',
    'NodeNext',
    '--target',
    'ESNext',
    '--skipLibCheck',
    '--lib',
    'DOM,DOM.Iterable,ESNext',
  ],
  { cwd: root, stdio: 'inherit' }
)

// 构造最小浏览器环境：Hive API origin、localStorage token、window（事件桥不启动）
globalThis.__HIVE_API_ORIGIN__ = 'https://hive.test'
const storage = new Map([['chat-demo:hive-token', 'probe-token']])
globalThis.localStorage = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
  clear: () => storage.clear(),
}
if (typeof globalThis.window === 'undefined') {
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    location: { origin: 'https://chat.test', href: 'https://chat.test/' },
  }
}
const mod = await import(pathToFileURL(path.join(outDir, 'scripts', '__registry-probe-entry.js')).href)
const { registry, tradeTools, someevents, bridge } = mod
rmSync(entry, { force: true })
process.on('exit', () => {
  rmSync(outDir, { recursive: true, force: true })
  rmSync(entry, { force: true })
})

// 1. 垫片注册语义
assert.equal(registry.getRegisteredTools().length >= 29, true, 'trade+someevents tools registered on import')
const names = registry.getRegisteredTools().map((t) => t.name)
for (const name of tradeTools.TRADE_TOOL_NAMES) {
  assert.ok(names.includes(name), `missing trade tool ${name}`)
}
for (const name of ['someevents_sub', 'someevents_query_sub', 'someevents_unsub', 'someevents_list', 'someevents_publish']) {
  assert.ok(names.includes(name), `missing events tool ${name}`)
}
const defs = registry.getChatToolDefs()
assert.ok(defs.every((d) => typeof d.name === 'string' && typeof d.description === 'string' && d.input_schema && typeof d.input_schema === 'object'))
assert.ok(defs.some((d) => d.name === 'trade_initiate_transfer'))
assert.ok(defs.some((d) => d.name === 'someevents_sub'))

// 2. 自定义注册 + 清理函数 + AbortSignal
let cleanupCalled = false
const cleanup = registry.registerTool({
  name: 'probe_tool',
  description: 'probe',
  inputSchema: { type: 'object', properties: {} },
  execute: (args) => ({ ok: true, args }),
})
assert.ok(registry.getRegisteredTools().some((t) => t.name === 'probe_tool'))
const outcome = await registry.executeTool('probe_tool', { a: 1 })
assert.equal(outcome.ok, true)
assert.equal(outcome.text, '{"ok":true,"args":{"a":1}}')
cleanup()
assert.equal(registry.getRegisteredTools().some((t) => t.name === 'probe_tool'), false)
const controller = new AbortController()
registry.registerTool(
  { name: 'probe_tool2', description: 'probe2', inputSchema: { type: 'object' }, execute: () => ({}) },
  { signal: controller.signal }
)
assert.ok(registry.getRegisteredTools().some((t) => t.name === 'probe_tool2'))
controller.abort()
assert.equal(registry.getRegisteredTools().some((t) => t.name === 'probe_tool2'), false)

// 3. 未知工具 / 错误码
const unknown = await registry.executeTool('nope_tool', {})
assert.equal(unknown.ok, false)
assert.equal(unknown.error, 'UNKNOWN_TOOL')

// 4. 关键约束：发起类工具只创建 pending 并打开确认图层（不调用确认）
const store = mod.tradeStore
// 通过篡改 fetch 模拟 /api/chat/trade/transfers，验证 initiate_transfer 打开 confirmDialog
const originalFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  if (String(url).endsWith('/api/chat/trade/transfers')) {
    return new Response(
      JSON.stringify({
        intent: {
          id: 'intent-1',
          kind: 'transfer',
          status: 'pending',
          fromAccountId: 'acct-a',
          fromUsername: 'alice',
          fromDisplayName: 'Alice',
          toAccountId: 'acct-b',
          toUsername: 'bob',
          toDisplayName: 'Bob',
          amountCents: 100,
          memo: '',
          confirmNonce: 'nonce',
          canonicalString: 'fde2e-trade-confirm-v1\nintent-1\ntransfer\nacct-a\nacct-b\n100\nnonce',
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 600000).toISOString(),
        },
        counterparty: {
          accountId: 'acct-b',
          username: 'bob',
          displayName: 'Bob',
          publicKeyEnc: 'x',
          publicKeySign: 'y',
          keyFingerprint: 'z',
        },
      }),
      { status: 201, headers: { 'Content-Type': 'application/json' } }
    )
  }
  throw new Error('unexpected fetch ' + String(url) + ' ' + (init?.method ?? 'GET'))
}
// trade_publish / subscribe also use events API; ensure not called in this probe except transfer
const resultText = await registry.executeTool('trade_initiate_transfer', {
  toAccountId: 'acct-b',
  amountCents: 100,
})
if (!resultText.ok) {
  throw new Error('initiate_transfer failed: ' + JSON.stringify(resultText))
}
assert.equal(resultText.ok, true)
const parsed = JSON.parse(resultText.text)
assert.equal(parsed.needsConfirmation, true)
assert.equal(parsed.intentId, 'intent-1')
assert.equal(typeof parsed.summary, 'string')
assert.equal(store.useTradeStore.getState().confirmDialog?.intentId, 'intent-1')
assert.equal(store.useTradeStore.getState().points, null)

// 5. request_set_password 只打开对话框
const setPw = JSON.parse((await registry.executeTool('trade_request_set_password', {})).text)
assert.equal(setPw.dialogOpened, true)
assert.equal(store.useTradeStore.getState().passwordDialog?.mode, 'set')

// 6. 未解锁：trade_order_decrypt 打开解锁对话框并返回 TRADE_LOCKED
// getTradeOrder -> /api/chat/trade/orders/ord-1
globalThis.fetch = async (url) => {
  if (String(url).endsWith('/api/chat/trade/orders/ord-1')) {
    return new Response(
      JSON.stringify({
        order: {
          id: 'ord-1',
          productId: 'p1',
          productName: '测试商品',
          sellerAccountId: 'acct-a',
          sellerUsername: 'alice',
          sellerDisplayName: 'Alice',
          buyerAccountId: 'acct-b',
          buyerUsername: 'bob',
          buyerDisplayName: 'Bob',
          priceCents: 10,
          status: 'paid',
          refIntentId: 'intent-1',
          buyerInputCipher: { v: 1, alg: 'P256-ECDH-AES-256-GCM', epk: 'x', iv: 'y', ct: 'z' },
          buyerPublicKeyEnc: 'x',
          createdAt: new Date().toISOString(),
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  }
  throw new Error('unexpected fetch ' + String(url))
}
store.closeDialogs()
const dec = await registry.executeTool('trade_order_decrypt', { orderId: 'ord-1' })
assert.equal(dec.ok, true)
const decParsed = JSON.parse(dec.text)
assert.equal(decParsed.error, 'TRADE_LOCKED')
assert.equal(decParsed.dialogOpened, true)
assert.equal(store.useTradeStore.getState().passwordDialog?.mode, 'unlock')

// 7. 没有直接确认工具
assert.ok(!names.some((n) => /confirm/i.test(n)), 'no direct confirm tool')

// 8. 事件工具 someevents_sub 校验（非法 topic 报 E_VALIDATION）
const badSub = await registry.executeTool('someevents_sub', { topic: 'bad topic', from: 's1' })
assert.equal(badSub.ok, false)
assert.equal(badSub.error, 'E_VALIDATION')

// 9. bridge 解析函数
assert.equal(bridge.parseWebMcpMessage({ type: 'fde2e:miniapp:webmcp', requestId: 'r1', op: 'listTools' })?.op, 'listTools')
assert.equal(
  bridge.parseWebMcpMessage({ type: 'fde2e:miniapp:webmcp', requestId: 'r1', op: 'call', name: 'trade_get_me', args: {} })?.name,
  'trade_get_me'
)
assert.equal(bridge.parseWebMcpMessage({ type: 'fde2e:miniapp:webmcp', requestId: 'r1', op: 'call', name: 'bad name!', args: {} }), null)
assert.equal(bridge.parseWebMcpMessage({ type: 'fde2e:miniapp:webmcp', requestId: 'r1', op: 'call', name: 'x', args: { big: 'x'.repeat(40000) } }), null)
assert.equal(bridge.parseWebMcpMessage({ type: 'fde2e:miniapp:webmcp', requestId: 'bad id!', op: 'listTools' }), null)
const resMsg = bridge.buildWebMcpResultMessage({ requestId: 'r1', ok: true, result: { a: 1 } })
assert.deepEqual(resMsg, { requestId: 'r1', ok: true, result: { a: 1 } })
assert.equal(bridge.buildWebMcpResultMessage({ requestId: 'r1', ok: true, result: { big: 'x'.repeat(70000) } }), null)

globalThis.fetch = originalFetch
console.log('PROBE PASS: registry/tools/events/bridge checks ok; tool count =', names.length)
