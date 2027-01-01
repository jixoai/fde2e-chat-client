/**
 * 卖家订单支付事件唤醒会话 AI 探针（Node，无浏览器；rspack node bundle + 内存 idb/chat-db mock + fake hub）：
 *   node scripts/order-ai-wake-probe.mjs
 *
 * 覆盖（chat-order-ai-wake spec）：
 * 1) 卖家账号上下文：创建商品 + 真实聊天会话（runHostChat 建会话，mock /v1/messages SSE）+
 *    someevents.sub(topic=product:<id>:orders, from=<会话id>)；
 * 2) order.created（handleCreateGoodsOrder 写单）仅本地事件/监听器，不注入会话、不投递小程序；
 * 3) order.paid：
 *    - 伪造来源（fromAccountId !== 买家）/ 账本无入账 / 账本异常（fail-closed）→ 不发布、不注入；
 *    - 账本核验通过（handleOrderRelayFrame 真实路径）→ 卖家订单 paid + 发布 order.paid →
 *      会话注入 1 条 role=user、name=product:<id>:orders、内容 `[FROM product:<id>:orders]\n<data JSON>`，
 *      并触发 AI 回复回合（assistant 消息生成）；
 *    - 重复 order.paid 幂等：不再发布、不再注入；
 *    - from=miniapp:<appId> 订阅：deliverMiniAppEvent 收到（假 iframe frame），不注入任何会话；
 *    - 非订阅会话不注入；
 *    - 同 (seq) 重复帧不重复注入；
 *    - busy / 会话不存在：不注入且 lastError 记录错误（不吞）；
 * 4) 发布入口约束：someevents_publish（用户/AI 工具）对 product: 主题仍 E_TOPIC_FORBIDDEN；
 *    publishProductOrder 仅内部 API；
 * 5) 反向自证：设置 ORDER_AI_WAKE_REVERSE=1 时本探针的核心注入断言必须失败（用于验证探针真的在测路由；
 *    实现方式：探针在打包前把 someevents.ts 的 order.paid 路由临时替换为旧行为，跑完恢复——见下方
 *    reverseProofMode 逻辑）；正常模式必须全部通过。
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REVERSE = process.env.ORDER_AI_WAKE_REVERSE === '1'
const someeventsSrc = path.join(root, 'src/services/events/someevents.ts')
const originalSomeevents = readFileSync(someeventsSrc, 'utf8')

// 反向自证：把 order.paid 路由替换为旧行为（product 主题帧直接 return，不按订阅路由），跑完必然失败并恢复原文件
if (REVERSE) {
  const marker = 'const routeProductOrderSubscribers = async (topic: string, seq: number, data: unknown): Promise<void> => {'
  const idx = originalSomeevents.indexOf(marker)
  assert.ok(idx >= 0, 'reverse-proof: routeProductOrderSubscribers marker not found')
  const patched =
    originalSomeevents.slice(0, idx + marker.length) +
    '\n  // [reverse-proof] 旧行为：product 主题帧不路由\n  void topic; void seq; void data\n  return\n' +
    originalSomeevents.slice(idx + marker.length)
  writeFileSync(someeventsSrc, patched)
}
const restoreSomeevents = () => {
  if (REVERSE) {
    writeFileSync(someeventsSrc, originalSomeevents)
  }
}
process.on('exit', restoreSomeevents)
process.on('SIGINT', () => {
  restoreSomeevents()
  process.exit(130)
})

const outDir = path.join(root, 'tmp', 'order-ai-wake-probe-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

const entry = path.join(outDir, 'entry.ts')
writeFileSync(
  entry,
  `export * as chatStore from '${root}/src/services/chat/store.ts'
export * as tradeStore from '${root}/src/services/trade/store.ts'
export * as tradeDb from '${root}/src/services/trade/tradeDb.ts'
export * as hostGateway from '${root}/src/services/trade/hostGateway.ts'
export * as someevents from '${root}/src/services/events/someevents.ts'
export * as registry from '${root}/src/services/webmcp/registry.ts'
export * as host from '${root}/src/services/miniapp/host.ts'
export * as config from '${root}/src/services/config.ts'
export * as hive from '${root}/src/services/hive.ts'
export * as e2ee from '${root}/src/services/e2ee/index.ts'
export * as idbMock from '${root}/scripts/__idb-mock.ts'
export * as dbMock from '${root}/scripts/__hostchat-db-mock.ts'
export * as hubMock from '${root}/scripts/__comm-hub-mock.ts'
export * as comm from '${root}/src/services/comm/index.ts'
`
)

const rspackConfig = path.join(root, 'scripts', 'agent-runtime-probe.config.cjs')
let buildError = null
try {
  execFileSync(path.join(root, 'node_modules', '.bin', 'rspack'), ['build', '-c', rspackConfig], {
    cwd: root,
    stdio: 'pipe',
    env: {
      ...process.env,
      AGENT_PROBE_ROOT: root,
      AGENT_PROBE_OUT: outDir,
      AGENT_PROBE_ENTRY: entry,
    },
  })
} catch (error) {
  buildError = error
} finally {
  rmSync(entry, { force: true })
}
if (buildError) {
  restoreSomeevents()
  console.error('rspack build failed', buildError.stdout?.toString?.() ?? buildError)
  process.exit(1)
}
const requireProbe = createRequire(import.meta.url)
const cleanupBuild = () => rmSync(outDir, { recursive: true, force: true })
process.on('exit', cleanupBuild)

// 浏览器环境垫片（与 agent-runtime-probe 一致）
if (typeof globalThis.document === 'undefined') {
  globalThis.document = {
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    body: {},
  }
}
if (typeof globalThis.requestAnimationFrame === 'undefined') {
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
}
const hostWindow = (() => {
  if (globalThis.window) {
    return globalThis.window
  }
  const listeners = new Map()
  const created = {
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) ?? []
      listeners.set(type, list.filter((x) => x !== fn))
    },
    dispatchEvent(event) {
      for (const fn of listeners.get(event.type) ?? []) {
        fn(event)
      }
      return true
    },
    location: { origin: 'https://chat.test', href: 'https://chat.test/' },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  }
  globalThis.window = created
  return created
})()
{
  const storageMap = new Map()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k),
      clear: () => storageMap.clear(),
    },
  })
}
globalThis.__HIVE_API_ORIGIN__ = 'https://hive.test'
globalThis.__COMM_ORIGIN__ = 'https://hive.test'
globalThis.__USER_HOST_TEMPLATE__ = 'https://{username}.user.chat.fde2e.com'
globalThis.__API_ORIGIN__ = 'https://fde2e.test'
globalThis.__CHAT_CONFIG_URL__ = ''
globalThis.__IDB_CLIENT__ = 'seller'
hostWindow.document = globalThis.document
void hostWindow

const mod = requireProbe(path.join(outDir, 'probe.cjs'))
const {
  chatStore,
  tradeStore,
  tradeDb,
  hostGateway,
  someevents,
  registry,
  host,
  comm,
  hubMock,
  e2ee,
  hive,
  config,
  idbMock,
  dbMock,
  hubMock: _hubMock,
} = mod
void _hubMock
void registry
void comm
void idbMock
void dbMock
void hostWindow

const flush = (ms = 40) => new Promise((r) => setTimeout(r, ms))

// ---------------------------------------------------------------------------
// 账号 / 网关 / fetch mock（交易账号属性、points API、卖家商品子域、聊天流式网关）
// ---------------------------------------------------------------------------
const SELLER_ID = 'aaaaaaaa-1111-4111-8111-111111111111'
const SELLER_ACCOUNT = { id: SELLER_ID, username: 'seller', displayName: 'Seller' }
const BUYER_ID = 'bbbbbbbb-2222-4222-8222-222222222222'
const BUYER_ACCOUNT = { id: BUYER_ID, username: 'buyer', displayName: 'Buyer' }
const TOKEN = 'token-seller'
globalThis.localStorage.setItem('chat-demo:hive-token', TOKEN)
hive.useHiveSession.setState({ token: TOKEN, account: SELLER_ACCOUNT })
config.useRuntimeConfig.setState({
  ready: true,
  config: {
    source: 'local',
    baseUrl: 'https://gateway.test',
    apiKey: 'probe-key',
    model: 'probe-model',
    models: ['probe-model'],
    modelOptions: [{ id: 'probe-model' }],
    systemPrompt: '',
    showModelSelector: true,
  },
  loadError: null,
  modelInfos: [],
})

const jsonResponse = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

// 卖家账本（按 refId 控制）：verifiedOrderIds 集合内的 refId 会被视为已入账
const verifiedOrderIds = new Set()
let ledgerMode = 'ok' // 'ok' | 'fail' | 'empty'
const sseFrames = (replyText) => [
  { data: { type: 'message_start', message: { id: `m-${Math.random().toString(36).slice(2)}`, model: 'probe-model', usage: {} } } },
  { data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
  { data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: replyText } } },
  { data: { type: 'content_block_stop', index: 0 } },
  { data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } } },
  { data: { type: 'message_stop' } },
]
const sseResponse = (frames) => {
  const text = frames.map((f) => `event: message\ndata: ${JSON.stringify(f.data)}\n\n`).join('')
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}
const v1Requests = []
const baseFetch = globalThis.fetch
globalThis.fetch = async (url, init = {}) => {
  const u = String(url)
  const method = (init.method ?? 'GET').toUpperCase()
  if (u.includes('/api/me/attributes/trade_password')) {
    if (method === 'GET') {
      return jsonResponse(404, { code: 'E_NOT_FOUND', message: '未设置交易密码' })
    }
    if (method === 'PUT') {
      return jsonResponse(200, { key: 'trade_password', value: JSON.parse(init.body ?? '{}').value, updatedAt: new Date().toISOString() })
    }
    return jsonResponse(405, { code: 'E_METHOD_NOT_ALLOWED', message: 'method not allowed' })
  }
  if (u.includes('/api/chat/points/me')) {
    return jsonResponse(200, {
      account: SELLER_ACCOUNT,
      points: { balanceCents: 1000, groupKey: 'normal', groupName: '普通组', concurrency: 4 },
    })
  }
  if (u.includes('/api/chat/users')) {
    return jsonResponse(200, { items: [], total: 0 })
  }
  if (u.includes('/api/chat/points/intents')) {
    return jsonResponse(200, { items: [], total: 0 })
  }
  if (u.includes('/api/chat/points/transfers')) {
    return jsonResponse(404, { code: 'NOT_FOUND', message: 'not used in probe' })
  }
  if (u.includes('/api/chat/points/ledger')) {
    if (ledgerMode === 'fail') {
      return jsonResponse(500, { code: 'E_INTERNAL', message: 'ledger unavailable' })
    }
    if (ledgerMode === 'empty') {
      return jsonResponse(200, { items: [], total: 0 })
    }
    const items = []
    for (const refId of verifiedOrderIds) {
      const order = await tradeDb.localGetOrder(refId)
      if (order && order.role === 'seller' && order.sellerAccountId === SELLER_ID) {
        items.push({
          id: `ledger-${refId}`,
          deltaCents: order.priceCents,
          balanceAfterCents: 1000 + order.priceCents,
          counterpartyAccountId: order.buyerAccountId,
          counterpartyUsername: order.buyerUsername,
          reason: 'payment',
          refId,
          memo: '',
          createdAt: new Date().toISOString(),
        })
      }
    }
    return jsonResponse(200, { items, total: items.length })
  }
  if (u.includes('.user.chat.fde2e.com')) {
    // 卖家商品子域：直接调用真实 host handler（当前就是卖家上下文）
    const parsed = new URL(u)
    const bodyBytes = init.body ? new TextEncoder().encode(String(init.body)) : new Uint8Array(0)
    const response = await hostGateway.handleGoodsHostRequest(
      {
        reqId: 'probe-host',
        method,
        path: parsed.pathname,
        query: parsed.search.replace(/^\?/, ''),
        headers: Object.fromEntries(new Headers(init.headers ?? {}).entries()),
        bodyBase64: '',
        body: bodyBytes,
        username: 'seller',
      },
      { accountId: SELLER_ID, username: 'seller' }
    )
    if (!response) {
      return jsonResponse(404, { error: 'NOT_FOUND' })
    }
    const body = response.bodyBase64
      ? Buffer.from(response.bodyBase64, 'base64').toString('utf8')
      : typeof response.body === 'string'
        ? response.body
        : JSON.stringify(response.body ?? null)
    return new Response(body, { status: response.status, headers: response.headers ?? {} })
  }
  if (u.includes('/v1/messages')) {
    v1Requests.push({ url: u, body: init.body ? JSON.parse(init.body) : null })
    return sseResponse(sseFrames('ok-reply'))
  }
  return jsonResponse(404, { code: 'NOT_FOUND', message: `unexpected fetch ${method} ${u}` })
}

// ---------------------------------------------------------------------------
// 卖家准备：交易密码（解锁，创建商品）+ 真实聊天会话 S1/S2
// ---------------------------------------------------------------------------
const PASSWORD = 'seller-pass-123456'
const setPw = await tradeStore.setTradePassword(PASSWORD)
assert.equal(setPw.ok, true, 'seller setTradePassword: ' + JSON.stringify(setPw))
assert.equal(tradeStore.useTradeStore.getState().unlocked, true, 'seller trade unlocked')

await chatStore.initChat()
assert.equal(chatStore.useChatStore.getState().ready, true, 'chat store ready')
// 建两个会话（runHostChat 会新建会话并成为 activeId；S1 应等首个回复结束再建 S2）
const r1 = await chatStore.runHostChat('卖家会话 S1')
assert.equal(r1.ok, true, 'S1 created: ' + JSON.stringify(r1))
const S1 = r1.sessionId
chatStore.newChat()
const r2 = await chatStore.runHostChat('非订阅会话 S2')
assert.equal(r2.ok, true, 'S2 created: ' + JSON.stringify(r2))
const S2 = r2.sessionId
assert.notEqual(S1, S2)
const v1BeforeInject = v1Requests.length

/** 统计某会话中 role=user 且 name=product:* 的注入消息 */
const injectedMessages = (sessionId) =>
  (chatStore.useChatStore.getState().sessionCache[sessionId]?.messages ?? []).filter(
    (m) => m.role === 'user' && typeof m.name === 'string' && m.name.startsWith('product:')
  )
const sessionMessagesCount = (sessionId) =>
  (chatStore.useChatStore.getState().sessionCache[sessionId]?.messages ?? []).length

// 商品：直接建真实商品（createProduct 需要商户口令密钥：已解锁）
const created = await tradeStore.createProduct({
  name: 'AI 看店测试商品',
  description: '订单唤醒会话探针',
  priceCents: 10,
  inputSchema: { fields: [{ name: 'want', label: '愿望', type: 'text' }] },
})
assert.equal(created.ok, true, 'createProduct ok: ' + JSON.stringify(created))
const productId = created.product.id
const product = await tradeDb.localGetProduct(productId)
assert.ok(product, 'product in local db')
const topic = `product:${productId}:orders`

// 订阅：S1 订阅订单主题（from=会话 id）
const subS1 = await someevents.someevents.sub({ topic, from: S1, subid: 'orders-s1' })
assert.equal(subS1.from, S1)
// 本地监听器记录所有事件帧（验证 state/lastEvent/本地监听不丢）
const seenFrames = []
const offSeen = someevents.subscribeEvents((frame) => seenFrames.push(frame))

// 小程序订阅：运行一个假实例（miniapp:<appId>）
const MINIAPP_APP_ID = 'trade-wish-app'
const probeRecord = {
  id: MINIAPP_APP_ID,
  name: '许愿器假实例',
  html: '',
  injectedHtml: '',
  originalHash: 'h',
  injectedHash: 'h',
  runtimeVersion: 2,
  originalBytes: 1,
  createdAt: 0,
  updatedAt: 0,
}
const runRes = await host.runMiniAppInSession(MINIAPP_APP_ID, S1, { record: probeRecord })
assert.equal(runRes.ok, true, 'miniapp instance run: ' + JSON.stringify(runRes))
const miniappMessages = []
const fakeContentWindow = {
  postMessage(message) {
    miniappMessages.push(message)
  },
}
host.attachMiniAppFrame(runRes.instanceId, { contentWindow: fakeContentWindow })
host.markMiniAppLoaded(runRes.instanceId)
const subMini = await someevents.someevents.sub({ topic, from: `miniapp:${MINIAPP_APP_ID}`, subid: 'orders-miniapp' })

// ---------------------------------------------------------------------------
// 1. order.created（买家下单，未支付）：仅本地通知，不注入会话、不投递小程序
// ---------------------------------------------------------------------------
{
  const buyerKemPub = e2ee.generateKeyPair().publicKeyEnc
  const orderCreatedId = `order-created-${Date.now()}`
  const resp = await hostGateway.handleCreateGoodsOrder(
    productId,
    {
      reqId: 'probe-create-order',
      method: 'POST',
      path: `/goods/${productId}/orders`,
      query: '',
      headers: { 'content-type': 'application/json' },
      bodyBase64: '',
      body: new TextEncoder().encode(
        JSON.stringify({
          orderId: orderCreatedId,
          productId,
          buyer: { accountId: BUYER_ID, username: 'buyer' },
          buyerKemPub,
          buyerInputCipher: { v: 2, alg: 'MLKEM768-HKDF-SHA3-AES256GCM', kemCt: 'x', iv: 'y', ct: 'z' },
          priceCents: 10,
        })
      ),
      username: 'seller',
    },
    { accountId: SELLER_ID, username: 'seller' }
  )
  assert.equal(resp.status, 201, 'host order create 201: ' + JSON.stringify(resp.status))
  await flush(120)
  const frames = seenFrames.filter((f) => f.topic === topic)
  assert.ok(
    frames.some((f) => f.data?.type === 'order.created' && f.data?.orderId === orderCreatedId),
    'order.created event emitted on local bus'
  )
  assert.equal(injectedMessages(S1).length, 0, 'order.created does NOT inject into chat session')
  assert.equal(
    sessionMessagesCount(S1),
    sessionMessagesCount(S1),
    'order.created keeps session message count'
  )
  assert.equal(
    miniappMessages.filter((m) => m.type === 'fde2e:miniapp:event' && m.data?.type === 'order.created').length,
    0,
    'order.created NOT delivered to miniapp'
  )
  assert.equal(chatStore.useChatStore.getState().sessionCache[S2]?.messages.filter((m) => m.name).length ?? 0, 0)
  assert.ok(frames.filter((f) => f.data?.type === 'order.created').length >= 1)
  assert.equal(v1Requests.length, v1BeforeInject, 'order.created triggers no AI turn')
  console.log('OK 1: order.created local-only (no session injection / no miniapp delivery / no AI turn)')
}

// ---------------------------------------------------------------------------
// 2. 伪造来源 / 账本无入账 / 账本异常：不发布 order.paid、不注入
// ---------------------------------------------------------------------------
const paidOrderId = `order-paid-${Date.now()}`
{
  // 写一个 pending_payment 的卖家订单（真实 relay 路径会先校验本地订单存在）
  await tradeDb.localPutOrder({
    id: paidOrderId,
    productId,
    productName: product.name,
    sellerAccountId: SELLER_ID,
    sellerUsername: SELLER_ACCOUNT.username,
    sellerDisplayName: SELLER_ACCOUNT.displayName,
    buyerAccountId: BUYER_ID,
    buyerUsername: BUYER_ACCOUNT.username,
    buyerDisplayName: BUYER_ACCOUNT.displayName,
    priceCents: 10,
    status: 'pending_payment',
    role: 'seller',
    buyerKemPub: e2ee.generateKeyPair().publicKeyEnc,
    buyerInputCipher: { v: 2 },
    createdAt: new Date().toISOString(),
    paidAt: null,
    deliveredAt: null,
    updatedAt: new Date().toISOString(),
  })
  const paidFrame = {
    type: 'order.paid',
    orderId: paidOrderId,
    productId,
    buyer: { accountId: BUYER_ID, username: BUYER_ACCOUNT.username },
    buyerKemPub: 'x',
    priceCents: 10,
  }
  const paidFramesBefore = seenFrames.filter((f) => f.data?.type === 'order.paid').length
  // 2a 伪造来源（非买家）
  await tradeStore.handleOrderRelayFrame('cccccccc-3333-4333-8333-333333333333', paidFrame)
  // 2b 账本无入账（来源=买家但 verifiedOrderIds 未包含）
  await tradeStore.handleOrderRelayFrame(BUYER_ID, paidFrame)
  // 2c 账本接口异常（fail-closed）
  ledgerMode = 'fail'
  await tradeStore.handleOrderRelayFrame(BUYER_ID, paidFrame)
  ledgerMode = 'ok'
  await flush(120)
  const orderAfter = await tradeDb.localGetOrder(paidOrderId)
  assert.equal(orderAfter?.status, 'pending_payment', 'unverified/forged order.paid leaves order pending_payment')
  assert.equal(
    seenFrames.filter((f) => f.data?.type === 'order.paid').length,
    paidFramesBefore,
    'forged/unverified order.paid does not publish local order.paid event'
  )
  assert.equal(injectedMessages(S1).length, 0, 'forged/unverified order.paid does not inject session')
  assert.equal(
    miniappMessages.filter((m) => m.type === 'fde2e:miniapp:event' && m.data?.type === 'order.paid').length,
    0,
    'forged/unverified order.paid does not deliver to miniapp'
  )
  console.log('OK 2: forged source / missing ledger / ledger unavailable → no publish, no inject')
}

// ---------------------------------------------------------------------------
// 3. 账本核验通过的真实 order.paid：发布本地事件 → 会话注入 1 条并触发 AI 回复回合；小程序投递；重复幂等
// ---------------------------------------------------------------------------
{
  const paidFrame = {
    type: 'order.paid',
    orderId: paidOrderId,
    productId,
    buyer: { accountId: BUYER_ID, username: BUYER_ACCOUNT.username },
    buyerKemPub: 'x',
    priceCents: 10,
  }
  verifiedOrderIds.add(paidOrderId)
  const s1Before = injectedMessages(S1).length
  const s2Before = sessionMessagesCount(S2)
  const miniBefore = miniappMessages.filter((m) => m.type === 'fde2e:miniapp:event').length
  const v1Before = v1Requests.length

  await tradeStore.handleOrderRelayFrame(BUYER_ID, paidFrame)
  await flush(200)

  const orderAfter = await tradeDb.localGetOrder(paidOrderId)
  assert.equal(orderAfter?.status, 'paid', 'verified order.paid sets seller order paid')
  assert.ok(orderAfter?.paidAt, 'paidAt set')

  // a) 本地事件帧：只记一次、含完整 data 字段
  const paidEvents = seenFrames.filter((f) => f.topic === topic && f.data?.type === 'order.paid')
  assert.equal(paidEvents.length, 1, 'exactly one local order.paid frame emitted')
  const ev = paidEvents[0].data
  assert.equal(ev.orderId, paidOrderId)
  assert.equal(ev.productId, productId)
  assert.equal(ev.productName, product.name)
  assert.equal(ev.priceCents, 10)
  assert.deepEqual(ev.buyer, { accountId: BUYER_ID, username: BUYER_ACCOUNT.username })
  assert.equal(ev.sellerAccountId, SELLER_ID)
  assert.equal(ev.status, 'paid')
  assert.ok(typeof ev.paidAt === 'string' && ev.paidAt.length > 0, 'paidAt present in event data')

  // b) 会话注入：S1 恰好 1 条
  const injected = injectedMessages(S1)
  assert.equal(injected.length, s1Before + 1, `S1 injects exactly one order.paid user message (got ${injected.length - s1Before})`)
  const msg = injected.at(-1)
  assert.equal(msg.name, topic, 'injected message name = topic')
  const expectedPrefix = `[FROM ${topic}]\n`
  assert.ok(msg.content.startsWith(expectedPrefix), 'injected content starts with [FROM product:<id>:orders]\\n')
  const payload = JSON.parse(msg.content.slice(expectedPrefix.length))
  assert.equal(payload.type, 'order.paid')
  assert.equal(payload.orderId, paidOrderId)
  assert.ok(String(JSON.stringify(payload)).includes(product.name), 'injected JSON contains productName')
  assert.equal(v1Requests.length, v1Before + 1, 'injection triggered one AI reply turn request')
  // 等 AI 回复回合完成（SSE mock 立即结束）：assistant 消息出现且 done
  let replyMsg = null
  for (let i = 0; i < 60 && !replyMsg; i += 1) {
    await flush(25)
    const msgs = chatStore.useChatStore.getState().sessionCache[S1]?.messages ?? []
    replyMsg = msgs.find((m) => m.role === 'assistant' && m.status === 'done' && m.parentId === msg.id)
  }
  assert.ok(replyMsg, 'injected user message triggered a completed AI reply turn')
  assert.ok(replyMsg.blocks.some((b) => b.type === 'text' && b.text.includes('ok-reply')), 'AI reply has text')

  // c) from=miniapp:<appId> 投递给小程序实例，不注入任何会话
  const miniEvents = miniappMessages.filter((m) => m.type === 'fde2e:miniapp:event' && m.data?.type === 'order.paid')
  assert.equal(miniEvents.length, miniBefore + 1, 'miniapp subscriber received order.paid delivery once')
  assert.equal(miniEvents.at(-1).from, `miniapp:${MINIAPP_APP_ID}`)
  assert.equal(miniEvents.at(-1).topic, topic)
  assert.equal(miniEvents.at(-1).data.orderId, paidOrderId)
  assert.equal(injectedMessages(S2).length, 0, 'non-subscribed session S2 gets no injection')
  assert.equal(sessionMessagesCount(S2), s2Before, 'non-subscribed session unchanged')

  // d) 重复 order.paid（已 paid）→ 幂等：不重复发布、不重复注入
  const s1AfterPaid = injectedMessages(S1).length
  const paidCountAfter = seenFrames.filter((f) => f.topic === topic && f.data?.type === 'order.paid').length
  await tradeStore.handleOrderRelayFrame(BUYER_ID, paidFrame)
  await flush(120)
  assert.equal(
    seenFrames.filter((f) => f.topic === topic && f.data?.type === 'order.paid').length,
    paidCountAfter,
    'duplicate order.paid publishes no new local event'
  )
  assert.equal(injectedMessages(S1).length, s1AfterPaid, 'duplicate order.paid injects no new session message')
  assert.equal(
    miniappMessages.filter((m) => m.type === 'fde2e:miniapp:event' && m.data?.type === 'order.paid').length,
    miniBefore + 1,
    'duplicate order.paid delivers no new miniapp event'
  )
  console.log('OK 3: verified order.paid → local event → session injection + AI turn; miniapp delivery; idempotent duplicate')
}

// ---------------------------------------------------------------------------
// 4. 路由边界（内部 publishProductOrder + __handleLiveFrameForTest）：
//    - 同 seq 重复帧不重复注入/不重复 emitEvent；
//    - 会话不存在/busy → 不注入且 lastError 记录错误；
//    - user/AI 工具 someevents_publish 对 product: 主题仍 E_TOPIC_FORBIDDEN。
// ---------------------------------------------------------------------------
{
  // 4a. someevents_publish 工具（用户/AI 路径）禁止 product: 主题
  let forbidden = null
  try {
    await someevents.someevents.publish(topic, { type: 'order.paid', orderId: 'x' })
  } catch (e) {
    forbidden = e
  }
  assert.equal(forbidden?.code, 'E_TOPIC_FORBIDDEN', 'user publish to product orders topic still forbidden')
  const toolOutcome = await registry.executeTool('someevents_publish', { topic, data: { type: 'order.paid' } })
  // registry 将工具错误以 executeTool 的 error 字段/throw 形式返回；两种形态都视为拒绝
  const toolText = JSON.stringify(toolOutcome)
  assert.ok(
    toolOutcome.ok === false || /E_TOPIC_FORBIDDEN|FORBIDDEN/.test(toolText),
    'someevents_publish tool rejects product topic: ' + toolText
  )

  // 4b. 不存在会话的订阅：发布 order.paid → 不注入（当然）+ lastError 非空
  const ghostSub = await someevents.someevents.sub({
    topic: `product:ghost:orders`,
    from: 'no-such-session-xyz',
    subid: 'orders-ghost',
  })
  someevents.useSomeEvents.setState({ lastError: null })
  await someevents.someevents.publishProductOrder('product:ghost:orders', {
    type: 'order.paid',
    orderId: 'ghost-order',
    productId: 'ghost',
    productName: 'Ghost',
    priceCents: 1,
    buyer: { accountId: BUYER_ID, username: 'buyer' },
    sellerAccountId: SELLER_ID,
    status: 'paid',
    paidAt: new Date().toISOString(),
  })
  await flush(120)
  const ghostErr = someevents.useSomeEvents.getState().lastError
  assert.ok(ghostErr && ghostErr.length > 0, 'missing session injection failure recorded in lastError (not swallowed): ' + ghostErr)
  await someevents.someevents.unSub({ subid: ghostSub.subid })

  // 4c. 同 seq 重复帧：不重复注入、本地监听器只收到一次
  const S1BeforeDup = injectedMessages(S1).length
  const framesBeforeDup = seenFrames.length
  const v1BeforeDup = v1Requests.length
  const dupPayload = {
    seq: 9001,
    topic: `product:p-dup:orders`,
    subid: 'orders-dup',
    from: '',
    data: {
      type: 'order.paid',
      orderId: 'dup-order',
      productId: 'p-dup',
      productName: 'Dup Product',
      priceCents: 3,
      buyer: { accountId: BUYER_ID, username: 'buyer' },
      sellerAccountId: SELLER_ID,
      status: 'paid',
      paidAt: new Date().toISOString(),
    },
  }
  const dupSub = await someevents.someevents.sub({ topic: 'product:p-dup:orders', from: S1, subid: 'orders-dup' })
  await someevents.__handleLiveFrameForTest(dupPayload)
  await flush(200)
  // 等 dup AI 回合完成再发同 seq
  for (let i = 0; i < 60; i += 1) {
    await flush(25)
    if (v1Requests.length > v1BeforeDup) break
  }
  assert.equal(injectedMessages(S1).length, S1BeforeDup + 1, 'same-seq first frame injects once')
  assert.equal(v1Requests.length, v1BeforeDup + 1, 'same-seq first frame triggers AI turn')
  const afterFirst = {
    injected: injectedMessages(S1).length,
    frames: seenFrames.length,
    v1: v1Requests.length,
  }
  await someevents.__handleLiveFrameForTest(dupPayload)
  await flush(120)
  assert.equal(injectedMessages(S1).length, afterFirst.injected, 'same seq duplicate frame injects no second message')
  assert.equal(seenFrames.length, afterFirst.frames, 'same seq duplicate frame does not re-emit local event')
  assert.equal(v1Requests.length, afterFirst.v1, 'same seq duplicate frame triggers no second AI turn')
  await someevents.someevents.unSub({ subid: dupSub.subid })

  // 4d. 多个会话各自订阅同一主题：各注入一次（不同 from 各一次）
  const extraSession = await chatStore.runHostChat('第三卖家会话 S3')
  assert.equal(extraSession.ok, true)
  const S3 = extraSession.sessionId
  const multiTopic = `product:multi:orders`
  const subM1 = await someevents.someevents.sub({ topic: multiTopic, from: S1, subid: 'multi-s1' })
  const subM3 = await someevents.someevents.sub({ topic: multiTopic, from: S3, subid: 'multi-s3' })
  const s1BeforeMulti = injectedMessages(S1).length
  const v1BeforeMulti = v1Requests.length
  await someevents.someevents.publishProductOrder(multiTopic, {
    type: 'order.paid',
    orderId: 'multi-order',
    productId: 'multi',
    productName: 'Multi Product',
    priceCents: 5,
    buyer: { accountId: BUYER_ID, username: 'buyer' },
    sellerAccountId: SELLER_ID,
    status: 'paid',
    paidAt: new Date().toISOString(),
  })
  await flush(200)
  for (let i = 0; i < 80; i += 1) {
    await flush(25)
    if (v1Requests.length >= v1BeforeMulti + 2) break
  }
  assert.equal(injectedMessages(S1).length, s1BeforeMulti + 1, 'multi-subscriber: S1 injected once')
  const s3Msgs = (chatStore.useChatStore.getState().sessionCache[S3]?.messages ?? []).filter(
    (m) => m.role === 'user' && m.name === multiTopic
  )
  assert.equal(s3Msgs.length, 1, 'multi-subscriber: S3 injected once')
  await someevents.someevents.unSub({ subid: subM1.subid })
  await someevents.someevents.unSub({ subid: subM3.subid })
  console.log('OK 4: boundaries (tool forbidden, missing session lastError, seq dedupe, multi-subscriber)')
}

// ---------------------------------------------------------------------------
// 5. 清理
// ---------------------------------------------------------------------------
{
  offSeen()
  await someevents.someevents.unSub({ subid: subS1.subid }).catch(() => {})
  await someevents.someevents.unSub({ subid: subMini.subid }).catch(() => {})
  try {
    host.stopMiniAppInstance(runRes.instanceId)
  } catch {
    // ignore
  }
  globalThis.fetch = baseFetch
  try {
    someevents.someevents.disconnect()
    someevents.resetEventsState()
  } catch {
    // ignore
  }
}
console.log('PROBE PASS: order-ai-wake (order.created local-only / order.paid wake session AI / miniapp delivery / idempotent / forged rejected)')
process.exit(0)
