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
export * as api from '../src/services/trade/api.js'
export * as context from '../src/services/webmcp/context.js'
export * as hive from '../src/services/hive.js'
export * as miniappManager from '../src/services/miniapp/managerTools.js'
export * as sessionToolsMod from '../src/services/chat/sessionTools.js'
export * as dmTools from '../src/services/dm/tools.js'
export * as commTools from '../src/services/comm/tools.js'
export * as idbMock from './__idb-mock.js'
export * as tradeDb from '../src/services/trade/tradeDb.js'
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
const { registry, tradeTools, someevents, bridge, miniappManager, sessionToolsMod, dmTools, commTools } = mod
mod.idbMock.__resetIdb()
// 注册小程序管理工具与后台会话工具（chat store 的 initToolRegistry 在浏览器里会注册它们）
miniappManager.registerMiniAppManagerTools()
sessionToolsMod.registerSessionTools()
dmTools.registerDmTools()
commTools.registerCommTools()
rmSync(entry, { force: true })
process.on('exit', () => {
  rmSync(outDir, { recursive: true, force: true })
  rmSync(entry, { force: true })
})

// 1. 垫片注册语义：trade_* (21) + someevents_* (5) + miniapp_* (18: 管理 10 含 suspend/resume + read_metadata/read_lines/replace/insert/append/screenshot/set_icon/generate_icon) + session_* (9: list/send/stop/interrupt/resume/set_background/request_user_input/messages/message_get) + contacts_* (8: list/get/add/remove/my_card/pending/accept/reject) + dm_* (10) + comm_* (12: channel_* 7 + host_* 5) = 83
assert.equal(registry.getRegisteredTools().length, 83, "trade(21)+someevents(5)+miniapp(18)+session(9)+contacts(8)+dm(10)+comm(12) tools registered")
const names = registry.getRegisteredTools().map((t) => t.name)
for (const name of miniappManager.MINIAPP_MANAGER_TOOL_NAMES) {
  assert.ok(names.includes(name), `missing miniapp tool ${name}`)
}
for (const name of sessionToolsMod.SESSION_TOOL_NAMES) {
  assert.ok(names.includes(name), `missing session tool ${name}`)
}
for (const name of tradeTools.TRADE_TOOL_NAMES) {
  assert.ok(names.includes(name), `missing trade tool ${name}`)
}
for (const name of ['someevents_sub', 'someevents_query_sub', 'someevents_unsub', 'someevents_list', 'someevents_publish']) {
  assert.ok(names.includes(name), `missing events tool ${name}`)
}
for (const name of dmTools.CONTACTS_TOOL_NAMES) {
  assert.ok(names.includes(name), `missing contacts tool ${name}`)
}
for (const name of dmTools.DM_TOOL_NAMES) {
  assert.ok(names.includes(name), `missing dm tool ${name}`)
}
for (const name of commTools.COMM_TOOL_NAMES) {
  assert.ok(names.includes(name), `missing comm tool ${name}`)
}
// contacts_*/dm_*/channel_*/host_* 不可被 iframe 调用（负向）
for (const tool of registry.getRegisteredTools().filter((t) => t.source === 'contacts' || t.source === 'dm' || t.source === 'comm')) {
  assert.equal(registry.isIframeCallable(tool), false, `${tool.name} must not be iframe-callable`)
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
  if (String(url).endsWith('/api/chat/points/transfers')) {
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
          refId: null,
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 600000).toISOString(),
        },
      }),
      { status: 201, headers: { 'Content-Type': 'application/json' } }
    )
  }
  if (String(url).endsWith('/api/chat/points/me')) {
    return new Response(
      JSON.stringify({
        account: { id: 'acct-a', username: 'alice', displayName: 'Alice' },
        points: { balanceCents: 100, groupKey: 'normal', groupName: '普通组', concurrency: 4 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )
  }
  if (String(url).endsWith('/api/chat/points/intents')) {
    return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  if (String(url).endsWith('/api/chat/points/ledger')) {
    return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  throw new Error('unexpected fetch ' + String(url) + ' ' + (init?.method ?? 'GET'))
}
// 预置账号（points 保持 null，验证发起只打开确认图层不改积分）
store.useTradeStore.setState({ account: { id: 'acct-a', username: 'alice', displayName: 'Alice' } })
// 关键约束：发起类工具只创建 pending 并打开确认图层（不调用确认）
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

// 6. 未解锁：trade_order_decrypt 打开解锁对话框并返回 TRADE_LOCKED（订单存本地 chat-demo.orders）
{
  await mod.tradeDb.localPutOrder({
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
    role: 'seller',
    buyerKemPub: 'x',
    buyerInputCipher: { v: 2, alg: 'MLKEM768-HKDF-SHA3-AES256GCM', kemCt: 'x', iv: 'y', ct: 'z' },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  })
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

// 10. 401 区分：业务错误码保留 Hive 会话；E_UNAUTHENTICATED 清会话（新 points API）
{
  const storageKey = 'chat-demo:hive-token'
  const savedToken = globalThis.localStorage.getItem(storageKey)
  assert.ok(savedToken, 'probe token exists')
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ code: 'E_TRADE_INVALID_STATE', message: '交易状态已变化' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    })
  const err = await mod.api.confirmTradeIntent('intent-1').catch((e) => e)
  assert.equal(err.code, 'E_TRADE_INVALID_STATE')
  assert.notEqual(err.name, 'HiveAuthError')
  assert.equal(globalThis.localStorage.getItem(storageKey), savedToken, 'business 401 must not clear session')
  // 真 E_UNAUTHENTICATED 仍然清会话
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ code: 'E_UNAUTHENTICATED', message: '请重新登录' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    })
  const authErr = await mod.api.fetchTradeMe().catch((e) => e)
  assert.equal(authErr.code, 'E_UNAUTHENTICATED')
  assert.equal(authErr.message, '登录状态已失效，请重新登录')
  assert.equal(globalThis.localStorage.getItem(storageKey), null, 'unauthenticated 401 clears session')
  // 恢复 token 供后续检查（同时恢复 hive 内存会话状态）
  globalThis.localStorage.setItem(storageKey, savedToken)
  mod.hive.useHiveSession.setState({
    token: savedToken,
    account: { id: 'acct-a', username: 'alice', displayName: 'Alice' },
  })
}

// 11. B-P2-3：同 seq 同 from 不同 subid 只处理一次
{
  const { someevents } = mod
  let frames = 0
  const unsubscribe = someevents.subscribeEvents(() => {
    frames += 1
  })
  const before = someevents.useSomeEvents.getState()
  void before
  await someevents.__handleLiveFrameForTest({
    seq: 9001,
    topic: 'account:acct-a',
    subid: 'sub-1',
    from: 'miniapp:probe',
    data: { type: 'order.paid' },
  })
  await someevents.__handleLiveFrameForTest({
    seq: 9001,
    topic: 'account:acct-a',
    subid: 'sub-2',
    from: 'miniapp:probe',
    data: { type: 'order.paid' },
  })
  unsubscribe()
  assert.equal(frames, 1, 'same seq+from deduped across subids')
  // 同 seq 但不同 from 仍分别处理
  let frames2 = 0
  const unsub2 = someevents.subscribeEvents(() => {
    frames2 += 1
  })
  await someevents.__handleLiveFrameForTest({
    seq: 9001,
    topic: 'account:acct-a',
    subid: 'sub-3',
    from: 'miniapp:other',
    data: { type: 'order.paid' },
  })
  unsub2()
  assert.equal(frames2, 1, 'different from not deduped')
}

// 12. B-P2-5/A2-P1-1：工具执行来源上下文改为显式 options/ctx（无全局栈）
{
  const { tradeStore: ts } = mod
  // initiate_transfer 在显式 origin='miniapp' 下写入 confirmDialog.source='miniapp'
  const keepFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/api/chat/points/transfers')) {
      return new Response(
        JSON.stringify({
          intent: {
            id: 'intent-mini',
            kind: 'transfer',
            status: 'pending',
            fromAccountId: 'acct-a',
            fromUsername: 'alice',
            fromDisplayName: 'Alice',
            toAccountId: 'acct-b',
            toUsername: 'bob',
            toDisplayName: 'Bob',
            amountCents: 5,
            memo: '',
            confirmNonce: 'nonce',
            canonicalString: 'fde2e-trade-confirm-v2\nintent-mini\ntransfer\nacct-a\nacct-b\n5\nnonce',
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 600000).toISOString(),
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      )
    }
    throw new Error('unexpected fetch ' + String(url))
  }
  const miniOutcome = await registry.executeTool(
    'trade_initiate_transfer',
    { toAccountId: 'acct-b', amountCents: 5 },
    { origin: 'miniapp' }
  )
  if (!miniOutcome.ok || !JSON.parse(miniOutcome.text).needsConfirmation) {
    throw new Error('miniapp initiate failed: ' + JSON.stringify(miniOutcome))
  }
  assert.equal(ts.useTradeStore.getState().confirmDialog?.source, 'miniapp')
  // 默认（未指定 origin）为 tool
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/api/chat/points/transfers')) {
      return new Response(
        JSON.stringify({
          intent: {
            id: 'intent-tool',
            kind: 'transfer',
            status: 'pending',
            fromAccountId: 'acct-a',
            fromUsername: 'alice',
            fromDisplayName: 'Alice',
            toAccountId: 'acct-b',
            toUsername: 'bob',
            toDisplayName: 'Bob',
            amountCents: 5,
            memo: '',
            refId: null,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 600000).toISOString(),
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      )
    }
    throw new Error('unexpected fetch ' + String(url))
  }
  const toolOutcome = await registry.executeTool('trade_initiate_transfer', { toAccountId: 'acct-b', amountCents: 5 })
  if (!toolOutcome.ok) { throw new Error('tool initiate failed: ' + JSON.stringify(toolOutcome)) }
  assert.equal(ts.useTradeStore.getState().confirmDialog?.source, 'tool')
  globalThis.fetch = keepFetch
}

// 13. B-P2-6：getUser 仅精确匹配；trade_list_products 读本地商品（并可用 seller 浏览子域）
{
  const { tradeStore: ts } = mod
  const keepFetch = globalThis.fetch
  const requested = []
  globalThis.fetch = async (url) => {
    const u = String(url)
    requested.push(u)
    if (u.includes('/api/chat/users')) {
      return new Response(
        JSON.stringify({ items: [{ accountId: 'acct-b1', username: 'bobby', displayName: 'Bobby' }], total: 1 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    if (u.includes('/goods/')) {
      return new Response(
        JSON.stringify({ items: [{ id: 'remote-p1', name: '远程商品', description: '', priceCents: 20, inputSchema: null, publicKeyEnc: 'x', createdAt: new Date().toISOString() }], total: 1 }),
        { status: 200, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
      )
    }
    throw new Error('unexpected fetch ' + u)
  }
  assert.equal(await ts.getUser('bob'), null, 'prefix query must not fallback to first item')
  assert.equal((await ts.getUser('bobby'))?.accountId, 'acct-b1')
  ts.useTradeStore.setState({ account: { id: 'acct-a', username: 'alice', displayName: 'Alice' } })
  await mod.tradeDb.localPutProduct({
    id: 'p1', sellerAccountId: 'acct-a', sellerUsername: 'alice', sellerDisplayName: 'Alice',
    name: '本地新商品', description: '', priceCents: 10, inputSchema: null, status: 'active', kemPub: 'x',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  })
  const listOut = await registry.executeTool('trade_list_products', {})
  assert.equal(listOut.ok, true)
  assert.ok(requested.every((u) => !u.includes('/api/chat/trade/')), 'no old /api/chat/trade endpoints')
  assert.ok(JSON.parse(listOut.text).items.some((item) => item.id === 'p1'), 'local product listed')
  const browseOut = await registry.executeTool('trade_browse_products', { username: 'bob' })
  assert.equal(browseOut.ok, true, JSON.stringify(browseOut))
  assert.ok(JSON.parse(browseOut.text).items.some((item) => item.id === 'remote-p1'), 'remote subdomain product browsed')
  assert.ok(requested.some((u) => u.endsWith('/goods/') && u.includes('.user.chat.fde2e.com')), 'fetch seller subdomain /goods/')
  globalThis.fetch = keepFetch
}

// 14. 订单 relay 帧来源校验 + ledger 复核（P0-1/P1-6）
{
  const { tradeStore: ts } = mod
  const keepFetch = globalThis.fetch
  let ledgerItems = []
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.endsWith('/api/chat/points/me')) {
      return new Response(JSON.stringify({
        account: { id: 'acct-a', username: 'alice', displayName: 'Alice' },
        points: { balanceCents: 100, groupKey: 'normal', groupName: '普通组', concurrency: 4 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (u.includes('/api/chat/points/intents')) {
      return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (u.includes('/api/chat/points/ledger')) {
      return new Response(JSON.stringify({ items: ledgerItems, total: ledgerItems.length }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    throw new Error('unexpected fetch ' + u)
  }
  await ts.refreshMe()
  // 无本地订单的 order.paid → 不创建假单（P1-6）
  await ts.handleOrderRelayFrame('acct-b', {
    type: 'order.paid', orderId: 'ord-relay-1', productId: 'p1',
    buyer: { accountId: 'acct-b', username: 'bob' }, buyerKemPub: 'x', priceCents: 10,
  })
  assert.equal(await mod.tradeDb.localGetOrder('ord-relay-1'), undefined, 'order.paid without local seller order ignored (no fake order)')
  // 本地 pending seller 订单 + 正确来源 + ledger 入账 → paid + 通知
  await mod.tradeDb.localPutOrder({
    id: 'ord-relay-1', productId: 'p1', productName: '本地新商品',
    sellerAccountId: 'acct-a', sellerUsername: 'alice', sellerDisplayName: 'Alice',
    buyerAccountId: 'acct-b', buyerUsername: 'bob', buyerDisplayName: 'Bob',
    priceCents: 10, status: 'pending_payment', role: 'seller', buyerKemPub: 'x',
    createdAt: new Date().toISOString(), paidAt: null, deliveredAt: null, updatedAt: new Date().toISOString(),
  })
  // 伪造来源（非买家）→ 忽略
  await ts.handleOrderRelayFrame('acct-c', {
    type: 'order.paid', orderId: 'ord-relay-1', productId: 'p1',
    buyer: { accountId: 'acct-b', username: 'bob' }, buyerKemPub: 'x', priceCents: 10,
  })
  assert.equal((await mod.tradeDb.localGetOrder('ord-relay-1'))?.status, 'pending_payment', 'forged source order.paid ignored')
  // 正确来源但 ledger 无入账 → 忽略
  await ts.handleOrderRelayFrame('acct-b', {
    type: 'order.paid', orderId: 'ord-relay-1', productId: 'p1',
    buyer: { accountId: 'acct-b', username: 'bob' }, buyerKemPub: 'x', priceCents: 10,
  })
  assert.equal((await mod.tradeDb.localGetOrder('ord-relay-1'))?.status, 'pending_payment', 'order.paid without ledger payment ignored')
  // ledger 有 refId=ord-relay-1 入账 → 接受
  ledgerItems = [{ id: 'l1', deltaCents: 10, balanceAfterCents: 110, counterpartyAccountId: 'acct-b', counterpartyUsername: 'bob', reason: 'payment', refId: 'ord-relay-1', memo: '', createdAt: new Date().toISOString() }]
  await ts.handleOrderRelayFrame('acct-b', {
    type: 'order.paid', orderId: 'ord-relay-1', productId: 'p1',
    buyer: { accountId: 'acct-b', username: 'bob' }, buyerKemPub: 'x', priceCents: 10,
  })
  assert.equal((await mod.tradeDb.localGetOrder('ord-relay-1'))?.status, 'paid', 'verified order.paid → paid')
  assert.ok(ts.useTradeStore.getState().notices.length >= 1, 'local notice pushed for paid order')
  // order.deliver：本地买家订单 + 来源=卖家才接受
  await mod.tradeDb.localPutOrder({
    id: 'ord-buyer-1', productId: 'p1', productName: '测试商品',
    sellerAccountId: 's1', sellerUsername: 's', sellerDisplayName: 'S',
    buyerAccountId: 'acct-a', buyerUsername: 'alice', buyerDisplayName: 'Alice',
    priceCents: 10, status: 'paid', role: 'buyer', buyerKemPub: 'x',
    buyerInputCipher: { v: 2, alg: 'MLKEM768-HKDF-SHA3-AES256GCM', kemCt: 'x', iv: 'y', ct: 'z' },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  })
  const forgedDeliver = { v: 2, alg: 'MLKEM768-HKDF-SHA3-AES256GCM', kemCt: 'forged', iv: 'y', ct: 'z' }
  await ts.handleOrderRelayFrame('other-seller', {
    type: 'order.deliver', orderId: 'ord-buyer-1', productId: 'p1',
    buyerAccountId: 'acct-a', buyerKemPub: 'x', deliveryCipher: forgedDeliver,
  })
  assert.equal((await mod.tradeDb.localGetOrder('ord-buyer-1'))?.deliveryCipher, undefined, 'forged seller order.deliver ignored')
  const realDeliver = { v: 2, alg: 'MLKEM768-HKDF-SHA3-AES256GCM', kemCt: 'real', iv: 'y', ct: 'z' }
  await ts.handleOrderRelayFrame('s1', {
    type: 'order.deliver', orderId: 'ord-buyer-1', productId: 'p1',
    buyerAccountId: 'acct-a', buyerKemPub: 'x', deliveryCipher: realDeliver,
  })
  const deliveredOrder = (await mod.tradeDb.localGetOrder('ord-buyer-1'))
  assert.equal(deliveredOrder?.status, 'delivered', 'verified order.deliver applied')
  assert.deepEqual(deliveredOrder?.deliveryCipher, realDeliver)
  await ts.refreshOrders()
  const visible = ts.useTradeStore.getState().orders.find((o) => o.id === 'ord-buyer-1')
  assert.equal(visible?.status, 'completed', 'buyer UI order delivered/completed')
  globalThis.fetch = keepFetch
}

globalThis.fetch = originalFetch
assert.equal(names.length, 83, "tool count = 21 trade + 5 someevents + 18 miniapp + 9 session + 8 contacts + 10 dm + 12 comm")
console.log('PROBE PASS: registry/tools/events/bridge checks ok; tool count =', names.length)
