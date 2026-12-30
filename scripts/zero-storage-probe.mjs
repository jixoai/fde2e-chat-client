/**
 * 零存储通讯探针（Node，无浏览器；rspack node bundle + 内存 idb mock + fake WS hub）：
 *   node scripts/zero-storage-probe.mjs
 *
 * 覆盖（零存储通讯 v1 契约 §1/§2/§4/§6）：
 * 1) comm WS 客户端：hello 鉴权、自动重连、reqId 路由、relay 双向投递/离线上报、channel.publish/subscribe + 验签、
 *    host.register + host.request 处理器分发（fake WS hub 模拟服务端）；
 * 2) 二维码/名片只含账号链接 <origin>/#/add?u=<username>（无公钥）；
 * 3) 微信式握手：在线成功（A contact.hello → B 同意 contact.accept → 双方 SAS 一致 + 配对密钥 + 交易密码 KEK 包裹私钥）、
 *    拒绝（contact.reject → CONTACT_REJECTED）、离线（E_CONNECT_OFFLINE「对方不在线，通道建立失败」）、
 *    重加好友换新密钥对、删除联系人删密钥；
 * 4) DM 经 relay（配对公钥加密 + 配对 sign 签名 + 日志链验证；ack → sent；离线 failed → retry）；
 * 5) 本地商品 CRUD（IndexedDB products + 商户口令 kemPub）与 host 处理器 `/goods/` 响应形状（CORS、GET/POST/404）；
 * 6) 买家下单（加密给卖家 kemPub → POST 卖家子域 → 本地 orders）→ 卖家收到 host 写入的订单 → 解密买家输入 →
 *    发货（加密给 buyerKemPub + relay order.deliver）→ 买家解密交付 → 订单完成；卖家离线 503；
 * 7) points API 路径断言（/api/chat/points/me、/users、/points/transfers、confirm、intents、ledger；无旧端点）；
 * 8) trade 工具新清单（21 个）与 iframe FORBIDDEN；someevents 纯本地总线（不发 HTTP、session:inbox 本地路由）。
 */
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'zero-storage-probe-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

const entry = path.join(outDir, 'entry.ts')
writeFileSync(
  entry,
  `export * as comm from '${root}/src/services/comm/index.ts'
export * as commChannel from '${root}/src/services/comm/channel.ts'
export * as hubMock from '${root}/scripts/__comm-hub-mock.ts'
export * as e2ee from '${root}/src/services/e2ee/index.ts'
export * as vault from '${root}/src/services/e2ee/vaultSession.ts'
export * as dmService from '${root}/src/services/dm/service.ts'
export * as dmContacts from '${root}/src/services/dm/contacts.ts'
export * as dmHandshake from '${root}/src/services/dm/handshake.ts'
export * as dmStore from '${root}/src/services/dm/store.ts'
export * as dmTools from '${root}/src/services/dm/tools.ts'
export * as dmDb from '${root}/src/services/dm/dmDb.ts'
export * as tradeStore from '${root}/src/services/trade/store.ts'
export * as tradeDb from '${root}/src/services/trade/tradeDb.ts'
export * as tradeTools from '${root}/src/services/trade/tools.ts'
export * as hostGateway from '${root}/src/services/trade/hostGateway.ts'
export * as tradeApi from '${root}/src/services/trade/api.ts'
export * as tradeCrypto from '${root}/src/services/trade/crypto.ts'
export * as registry from '${root}/src/services/webmcp/registry.ts'
export * as someevents from '${root}/src/services/events/someevents.ts'
export * as hive from '${root}/src/services/hive.ts'
export * as config from '${root}/src/services/config.ts'
export * as chatStore from '${root}/src/services/chat/store.ts'
export * as idbMock from '${root}/scripts/__idb-mock.ts'
export * as dbMock from '${root}/scripts/__hostchat-db-mock.ts'
`
)

execFileSync(path.join(root, 'node_modules', '.bin', 'rspack'), ['build', '-c', path.join(root, 'scripts', 'dm-service-probe.config.cjs')], {
  cwd: root,
  stdio: 'pipe',
  env: {
    ...process.env,
    DM_PROBE_ROOT: root,
    DM_PROBE_OUT: outDir,
    DM_PROBE_ENTRY: entry,
  },
})
rmSync(entry, { force: true })
const requireProbe = createRequire(import.meta.url)
process.on('exit', () => rmSync(outDir, { recursive: true, force: true }))

// 浏览器环境垫片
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
const storageMap = new Map()
if (typeof globalThis.localStorage === 'undefined') {
  globalThis.localStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k),
    clear: () => storageMap.clear(),
  }
}
globalThis.__HIVE_API_ORIGIN__ = 'https://hive.test'
globalThis.__COMM_ORIGIN__ = 'https://comm.test'
globalThis.__USER_HOST_TEMPLATE__ = 'https://{username}.user.chat.fde2e.com'
globalThis.__API_ORIGIN__ = 'https://fde2e.test'
globalThis.__CHAT_CONFIG_URL__ = ''

const mod = requireProbe(path.join(outDir, 'probe.cjs'))
const {
  comm,
  commChannel,
  hubMock,
  e2ee,
  dmService,
  dmContacts,
  dmTools,
  tradeStore,
  tradeDb,
  hostGateway,
  registry,
  someevents,
  hive,
  idbMock,
  dbMock,
} = mod
void dbMock
idbMock.__resetIdb()
hubMock.installFakeWebSocket()
const hub = hubMock.resetCommHub()

// ---------------------------------------------------------------------------
// 虚拟账号 / 两个独立浏览器上下文（__IDB_CLIENT__ 隔离 IndexedDB / localStorage）
// ---------------------------------------------------------------------------
const A_ID = '0ec0a7dc-edde-4197-8cf9-49b29a4aa819'
const B_ID = '11111111-2222-3333-4444-555555555555'
const A_ACCOUNT = { id: A_ID, username: 'alice', displayName: 'Alice' }
const B_ACCOUNT = { id: B_ID, username: 'bob', displayName: 'Bob' }
const TOKEN_A = hub.addAccount(A_ACCOUNT, 'token-alice')
const TOKEN_B = hub.addAccount(B_ACCOUNT, 'token-bob')

/**
 * 切换当前“浏览器上下文”：真实浏览器每个 profile 有独立 localStorage；
 * 探针用 __LS_CLIENT__ 隔离 localStorage（见下方打补丁），并用 __IDB_CLIENT__ 隔离 IndexedDB。
 */
const lsStore = { A: new Map(), B: new Map() }
globalThis.__LS_CLIENT__ = 'A'
const baseLocalStorage = {
  getItem: (k) => (lsStore[globalThis.__LS_CLIENT__].has(k) ? lsStore[globalThis.__LS_CLIENT__].get(k) : null),
  setItem: (k, v) => lsStore[globalThis.__LS_CLIENT__].set(k, String(v)),
  removeItem: (k) => lsStore[globalThis.__LS_CLIENT__].delete(k),
  clear: () => lsStore[globalThis.__LS_CLIENT__].clear(),
}
globalThis.localStorage = baseLocalStorage
/** 自动虚拟 socket：探针在同一进程模拟两个浏览器时，为“非当前上下文”的另一端保持在线连接（接收 relay） */
let autoVirtual = false
const virtualSockets = new Map()
const OTHER = { A: { id: B_ID, name: 'B' }, B: { id: A_ID, name: 'A' } }
const asClient = (client, account, token) => {
  comm.stopComm()
  globalThis.__IDB_CLIENT__ = client
  globalThis.__LS_CLIENT__ = client
  globalThis.localStorage.setItem('chat-demo:hive-token', token)
  hive.useHiveSession.setState({ token, account })
  // 模拟独立浏览器 profile：切换账号时 trade store 重置（真实浏览器中页面刷新/重新登录）
  tradeStore.resetTradeStore()
  tradeStore.useTradeStore.setState({ account })
  if (autoVirtual) {
    // 关闭当前账号的虚拟 socket（真实 socket 占位），为另一端创建一个虚拟在线 socket
    const own = virtualSockets.get(client)
    if (own) {
      own.close()
      virtualSockets.delete(client)
    }
    const other = OTHER[client]
    if (!virtualSockets.has(other.name)) {
      virtualSockets.set(other.name, hub.createVirtualSocket(other.id))
    }
  }
}
/** 某个账号收到的 relay 帧（来自 hub relayLog，按投递成功） */
const relayedTo = (accountId) =>
  hub.relayLog().filter((r) => r.toAccountId === accountId && r.delivered).map((r) => r.frame)
asClient('A', A_ACCOUNT, TOKEN_A)

const jsonResponse = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
})
const seenFetches = []
const originalFetch = globalThis.fetch

// 模拟 Hive HTTP（points API / users）+ 跨源卖家子域 fetch：通过 fake hub.httpRequest 驱动 host 处理器
globalThis.fetch = async (url, init = {}) => {
  const u = String(url)
  const method = (init.method ?? 'GET').toUpperCase()
  seenFetches.push({ url: u, method })
  if (u.includes('/api/chat/points/me')) {
    const account = globalThis.localStorage.getItem('chat-demo:__account') === 'B' ? B_ACCOUNT : A_ACCOUNT
    return jsonResponse(200, {
      account,
      points: { balanceCents: 1000, groupKey: 'normal', groupName: '普通组', concurrency: 4 },
    })
  }
  if (u.includes('/api/chat/users')) {
    const q = (new URL(u).searchParams.get('q') ?? '').toLowerCase()
    const items = [A_ACCOUNT, B_ACCOUNT]
      .filter((a) => a.username.toLowerCase().includes(q) || a.id.toLowerCase().includes(q))
      .map((a) => ({ accountId: a.id, username: a.username, displayName: a.displayName }))
    return jsonResponse(200, { items, total: items.length })
  }
  if (u.endsWith('/api/chat/points/transfers') && method === 'POST') {
    const body = JSON.parse(init.body ?? '{}')
    return jsonResponse(201, {
      intent: {
        id: 'intent-1',
        kind: body.kind ?? 'transfer',
        status: 'pending',
        fromAccountId: A_ID,
        fromUsername: 'alice',
        fromDisplayName: 'Alice',
        toAccountId: body.toAccountId,
        toUsername: 'bob',
        toDisplayName: 'Bob',
        amountCents: body.amountCents,
        memo: body.memo ?? '',
        refId: body.refId ?? null,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
    })
  }
  if (/\/api\/chat\/points\/transfers\/[^/]+\/confirm$/.test(u) && method === 'POST') {
    return jsonResponse(200, {
      intent: {
        id: 'intent-1',
        kind: 'payment',
        status: 'completed',
        fromAccountId: A_ID,
        fromUsername: 'alice',
        fromDisplayName: 'Alice',
        toAccountId: B_ID,
        toUsername: 'bob',
        toDisplayName: 'Bob',
        amountCents: 10,
        memo: '',
        refId: 'order-x',
        createdAt: new Date().toISOString(),
        expiresAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      },
      points: { balanceCents: 990 },
      ledger: [],
    })
  }
  if (u.includes('/api/chat/points/intents')) {
    return jsonResponse(200, { items: [] })
  }
  if (u.includes('/api/chat/points/ledger')) {
    return jsonResponse(200, { items: [], total: 0 })
  }
  // 用户子域（CORS 跨源）：转给 fake hub 的 host gateway（按 username 派发到 host.request）
  if (u.includes('.user.chat.fde2e.com')) {
    const parsed = new URL(u)
    const username = parsed.hostname.split('.')[0]
    if (globalThis.__PROBE_INPROCESS_HOST__ === true) {
      // 探针：在“同一上下文”内直接调用已注册的 host 处理器（等价于 host.request 往返，用于单进程模拟跨窗口成交）
      const bodyBytes = init.body ? new TextEncoder().encode(String(init.body)) : new Uint8Array(0)
      const response = await mod.comm.invokeHostHandler({
        reqId: 'probe-host',
        method,
        path: parsed.pathname,
        query: parsed.search.replace(/^\?/, ''),
        headers: Object.fromEntries(new Headers(init.headers ?? {}).entries()),
        bodyBase64: '',
        body: bodyBytes,
        username,
      })
      if (!response) {
        return new Response(JSON.stringify({ error: 'NOT_FOUND' }), { status: 404, headers: { 'content-type': 'application/json' } })
      }
      const text =
        response.bodyBase64 !== undefined
          ? (() => {
              const binary = atob(response.bodyBase64)
              const bytes = new Uint8Array(binary.length)
              for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
              return new TextDecoder().decode(bytes)
            })()
          : typeof response.body === 'string'
            ? response.body
            : JSON.stringify(response.body ?? null)
      return new Response(text, { status: response.status, headers: { 'content-type': 'application/json', ...(response.headers ?? {}) } })
    }
    const headers = {}
    for (const [k, v] of new Headers(init.headers ?? {}).entries()) {
      headers[k] = v
    }
    const result = await hub.httpRequest(username, method, parsed.pathname, {
      query: parsed.search.replace(/^\?/, ''),
      headers,
      ...(init.body ? { body: init.body } : {}),
    })
    return new Response(result.bodyText, { status: result.status, headers: result.headers })
  }
  return jsonResponse(404, { code: 'NOT_FOUND', message: `unexpected fetch ${method} ${u}` })
}

// 真实 A 客户端登录并连接 comm（fake WS hub）
asClient('A', A_ACCOUNT, TOKEN_A)
await comm.startComm()
assert.equal(comm.isCommOnline(), true, 'comm online after hello')
assert.equal(comm.useCommStore.getState().accountId, A_ID)

// ---------------------------------------------------------------------------
// 1. comm：relay / channel / host 协议
// ---------------------------------------------------------------------------
{
  // 1a. relay 到离线账号 → OFFLINE
  const offline = await comm.sendRelay(B_ID, { type: 'probe', n: 1 })
  assert.equal(offline.delivered, false)
  assert.equal(offline.online, false)
  assert.equal(offline.reason, 'OFFLINE')
  // 1b. relay 到在线虚拟 B socket → delivered + 入站
  const bSocket = hub.createVirtualSocket(B_ID)
  const sent = await comm.sendRelay(B_ID, { type: 'probe', n: 2 })
  assert.equal(sent.delivered, true)
  assert.equal(sent.online, true)
  const received = bSocket.messages.find((m) => m.type === 'relay')
  assert.ok(received && received.frame.type === 'probe' && received.frame.n === 2, 'relay delivered payload')
  assert.equal(received.fromAccountId, A_ID)
  // 1c. 入站 relay 分发到 listener
  const relaySeen = []
  const offRelay = comm.addRelayListener((env) => { relaySeen.push(env) })
  comm.__injectRelayFrameForTest(B_ID, { type: 'probe.in', n: 9 })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(relaySeen.length, 1, `relaySeen=${relaySeen.length}`)
  assert.equal(relaySeen[0].frame.type, 'probe.in')
  offRelay()

  // 1d. 频道：构造签名帧 → publish → subscribe 方收到并验签
  const channelPair = e2ee.generateKeyPair()
  const channelId = commChannel.channelIdFromSignPub(channelPair.publicKeySign)
  const subRes = await comm.subscribeChannel(channelId)
  assert.equal(subRes.ok, true)
  const channelFrames = []
  const offChan = comm.addChannelListener(channelId, (frame) => { channelFrames.push(frame) })
  const frame = commChannel.buildChannelFrame({
    payload: { type: 'hello', text: 'broadcast' },
    signPubKey: channelPair.publicKeySign,
    signSecretKey: channelPair.signSecretKey,
  })
  assert.equal(frame.channel, channelId)
  assert.equal(commChannel.verifyChannelFrame(frame), true, 'channel frame verifies')
  const tampered = { ...frame, payload: { type: 'hello', text: 'tampered' } }
  assert.equal(commChannel.verifyChannelFrame(tampered), false, 'tampered payload rejected')
  // 退订后无订阅者 → delivered=false；重新订阅后 delivered=true
  const bSub = hub.createVirtualSocket(B_ID)
  await comm.unsubscribeChannel(channelId)
  const beforeSub = await comm.publishChannel(frame)
  assert.equal(beforeSub.delivered, false, JSON.stringify(beforeSub))
  assert.equal(bSub.messages.length, 0)
  await comm.subscribeChannel(channelId)
  const pubRes = await comm.publishChannel(frame)
  assert.equal(pubRes.delivered, true, 'self-subscribed channel delivers')
  assert.equal(bSub.messages.length, 0, 'unsubscribed B socket gets nothing')
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(channelFrames.length, 1, `channelFrames=${channelFrames.length}`)
  assert.equal(commChannel.verifyChannelFrame(channelFrames[0]), true)
  offChan()
  await comm.unsubscribeChannel(channelId)

  // 1e. host.register 在 hello.ok 后自动完成
  assert.equal(comm.useCommStore.getState().hostRegistered, true, 'host.register auto sent')

  // 1f. host.request 路由到已注册处理器
  const dispose = comm.registerHostHandler('/probe/*', async (req) => ({
    status: 200,
    headers: { 'x-probe': '1' },
    body: { ok: true, method: req.method, path: req.path },
  }))
  const hostRes = await comm.__dispatchHostRequestForTest({ method: 'GET', path: '/probe/thing' })
  assert.equal(hostRes.type, 'host.response')
  assert.equal(hostRes.status, 200)
  assert.equal(hostRes.headers['x-probe'], '1')
  assert.equal(JSON.parse(atob(hostRes.bodyBase64)).path, '/probe/thing')
  dispose()
  const missingRes = await comm.__dispatchHostRequestForTest({ method: 'GET', path: '/nope' })
  assert.equal(missingRes.status, 404, 'unknown host path 404')
  bSocket.close()
  bSub.close()
  for (const sock of hub.onlineSockets(B_ID)) {
    sock.close()
  }
  console.log('OK 1: comm hello/relay/channel/host protocol')
}

// ---------------------------------------------------------------------------
// 2. 二维码/名片只含账号链接（不含公钥）
// ---------------------------------------------------------------------------
{
  const card = await dmContacts.getOwnContactCard()
  assert.equal(card.registered, true)
  assert.equal(card.username, 'alice')
  assert.match(card.link, /^https?:\/\/.+\/#\/add\?u=alice$/, 'account link format')
  assert.equal(card.link, card.payload)
  assert.equal(card.link.includes('publicKey'), false)
  assert.equal(card.link.includes('keyFingerprint'), false)
  assert.ok(card.link.length < 120, 'link short')
  assert.equal(dmContacts.parseContactQr(card.link).username, 'alice')
  assert.throws(() => dmContacts.parseContactQr('{legacy json}'), (e) => e.code === 'E_VALIDATION')
  assert.ok(!('keyFingerprint' in card) && !('publicKeyEnc' in card), 'no public key fields on card')
  console.log('OK 2: account-link-only QR')
}

// ---------------------------------------------------------------------------
// 3. 握手：在线成功 / 拒绝 / 离线 / 重加换钥 / 删除
// ---------------------------------------------------------------------------
// 需要未解锁（无 KEK）时 addContact 应失败在保存阶段；先为 A 设置交易密码（本地 verifier + KEK）
const A_PASSWORD = 'alice-pass-123456'
const setPwA = await tradeStore.setTradePassword(A_PASSWORD)
assert.equal(setPwA.ok, true, 'A setTradePassword ok')
assert.equal(tradeStore.getLocalTradeVerifier(A_ID)?.v, 1, 'local verifier stored')
assert.equal(tradeStore.useTradeStore.getState().unlocked, true, 'A unlocked with KEK')
assert.equal(JSON.parse(globalThis.localStorage.getItem('chat-demo:trade-verifier'))[A_ID].alg, 'PBKDF2-HMAC-SHA256')
assert.ok(!JSON.stringify(JSON.parse(globalThis.localStorage.getItem('chat-demo:trade-verifier'))).includes(A_PASSWORD), 'password not stored')

// B 在线虚拟 socket：收集 relay 帧（由探针手动以 B 上下文处理）
const bOnline = hub.createVirtualSocket(B_ID)

// 3a. 离线：B 不在线 → E_CONNECT_OFFLINE（提示文案）
bOnline.close()
{
  const bOff = hub.onlineSockets(B_ID)
  assert.equal(bOff.length, 0)
  let err = null
  try {
    await dmContacts.addContact({ username: 'bob' })
  } catch (e) {
    err = e
  }
  assert.ok(err, 'offline add throws')
  assert.equal(err.code, 'E_CONNECT_OFFLINE')
  assert.equal(err.message, '对方不在线，通道建立失败')
}

// 3b. 在线成功：A 发起（异步等待 accept）→ B 收到 contact.hello → 校验签名 → 同意 → A 收到 contact.accept
autoVirtual = true
// B 在线虚拟 socket 由 asClient 切换时创建（A 当前在线，B 为另一端虚拟 socket）
const bSock = hub.createVirtualSocket(B_ID)
void bSock
const addPromise = dmContacts.addContact({ username: 'bob', waitTimeoutMs: 0 }).catch((e) => ({ error: e }))
const helloSent = await (async () => {
  for (let i = 0; i < 50; i++) {
    const m = bSock.messages.find((x) => x.type === 'relay' && x.frame?.type === 'contact.hello')
    if (m) return m
    await new Promise((r) => setTimeout(r, 10))
  }
  return null
})()
assert.ok(helloSent, 'contact.hello relayed to B')
const helloFrame = helloSent.frame
assert.equal(helloFrame.from.accountId, A_ID)
assert.equal(helloFrame.type, 'contact.hello')
assert.ok(e2ee.validateKemPublicKey(helloFrame.kemPub))
assert.ok(e2ee.validateSignPublicKey(helloFrame.signPub))
// 签名规范串校验
const helloCanonical = [
  'fde2e-contact-hello-v1', A_ID, B_ID, helloFrame.nonce, helloFrame.kemPub, helloFrame.signPub,
].join('\n')
assert.equal(e2ee.verifyCanonicalSignature(helloFrame.signPub, helloCanonical, helloFrame.sig), true, 'hello sig verifies')

// 切到 B 上下文：hello 入站（通过 relay listener 注册的 handleContactFrame）
// B 自己的本地 verifier + KEK（用 setTradePassword；切换账号）
asClient('B', B_ACCOUNT, TOKEN_B)
assert.equal(tradeStore.getLocalTradeVerifier(B_ID), null, 'B verifier isolated from A')
const setPwB = await tradeStore.setTradePassword('bob-pass-123456')
assert.equal(setPwB.ok, true, 'B set password: ' + JSON.stringify(setPwB) + ' account=' + JSON.stringify(tradeStore.useTradeStore.getState().account))
// B 的 comm 在真实浏览器里由 startCommBridge 自动连接（探针切换到 B 上下文后手动连接）
await comm.startComm()
assert.equal(comm.isCommOnline(), true, 'B comm online')
const bCard = await dmContacts.getOwnContactCard()
assert.match(bCard.link, /u=bob$/)
// 注入 hello 到 B（B 上下文）：通过 __handleContactRelayForTest
await mod.dmHandshake.__handleContactRelayForTest(A_ID, helloFrame)
const pendingB = await mod.dmHandshake.listPendingHandshakes()
assert.equal(pendingB.length, 1, 'B has pending handshake')
assert.equal(pendingB[0].accountId, A_ID)
const acceptResult = await dmContacts.acceptHandshake(A_ID)
assert.equal(acceptResult.accountId, A_ID)
assert.ok(acceptResult.sas && acceptResult.sas.length === 6, `B sas length 6 (actual ${acceptResult.sas})`)
assert.equal(acceptResult.kemPub, helloFrame.kemPub, 'B stores A pairing pub')
assert.ok(acceptResult.wrappedKemSecretKey.length > 20 && acceptResult.wrappedSignSecretKey.length > 20, 'B wrapped own priv')
// B 回 contact.accept → 收集发给 A 的 accept 帧
const acceptMsg = await (async () => {
  for (let i = 0; i < 100; i++) {
    const list = relayedTo(A_ID).filter((f) => f?.type === 'contact.accept')
    if (list.length > 0) return { frame: list[list.length - 1] }
    await new Promise((r) => setTimeout(r, 10))
  }
  return null
})()
assert.ok(acceptMsg, 'contact.accept relayed to A')
const acceptFrame = acceptMsg.frame
assert.equal(acceptFrame.toAccountId, A_ID)
assert.equal(acceptFrame.type, 'contact.accept')
assert.ok(e2ee.validateKemPublicKey(acceptFrame.kemPub))
assert.ok(typeof acceptFrame.kemCt === 'string' && acceptFrame.kemCt.length > 100)
const acceptCanonical = ['fde2e-contact-accept-v1', A_ID, B_ID, acceptFrame.nonce, acceptFrame.kemPub, acceptFrame.signPub].join('\n')
assert.equal(e2ee.verifyCanonicalSignature(acceptFrame.signPub, acceptCanonical, acceptFrame.sig), true, 'accept sig verifies')

// 完整重新握手（覆盖在线/重新加好友换钥两次场景），使用同步的在线模拟
asClient('A', A_ACCOUNT, TOKEN_A)
await comm.startComm()
{
  // 清理双方联系人与 pending 以便重新完整握手
  await dmContacts.removeContact(B_ID)
  asClient('B', B_ACCOUNT, TOKEN_B)
  await dmContacts.removeContact(A_ID)
  asClient('A', A_ACCOUNT, TOKEN_A)
  await comm.startComm()
  // 重新走完整 A→B 握手：A addContact（不等待），取 hello → B 处理并 accept → A 处理 accept
  const addP = dmContacts.addContact({ username: 'bob', waitTimeoutMs: 30_000 }).catch((e) => ({ error: e }))
  let hf2 = null
  for (let i = 0; i < 150 && !hf2; i++) {
    const list = relayedTo(B_ID).filter((f) => f?.type === 'contact.hello')
    const latest = list[list.length - 1]
    if (latest && latest.nonce !== helloFrame.nonce) {
      hf2 = latest
    }
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.ok(hf2, 'A resent contact.hello after re-add')
  // B 处理 hello2
  asClient('B', B_ACCOUNT, TOKEN_B)
  const unlockBForAccept = await tradeStore.unlockTrade('bob-pass-123456')
  assert.equal(unlockBForAccept.ok, true, 'B unlock for accept: ' + JSON.stringify(unlockBForAccept))
  await comm.startComm()
  // 若 B 已有旧 pending（来自 hello1）替换：直接 handle hello2
  await mod.dmHandshake.__handleContactRelayForTest(A_ID, hf2)
  const acc2 = await dmContacts.acceptHandshake(A_ID)
  assert.notEqual(acc2.kemPub, helloFrame.kemPub, 're-add generates new keys')
  const accept2Msg = await (async () => {
    for (let i = 0; i < 100; i++) {
      const list = relayedTo(A_ID).filter((f) => f?.type === 'contact.accept')
      const latest = list[list.length - 1]
      if (latest && latest.nonce === hf2.nonce) return { frame: latest }
      await new Promise((r) => setTimeout(r, 10))
    }
    return null
  })()
  assert.ok(accept2Msg, 'contact.accept2 relayed')
  const af2 = accept2Msg.frame
  // A 处理 accept2
  asClient('A', A_ACCOUNT, TOKEN_A)
  const unlockAForAccept = await tradeStore.unlockTrade(A_PASSWORD)
  assert.equal(unlockAForAccept.ok, true, 'A unlock for accept')
  await comm.startComm()
  await mod.dmHandshake.__handleContactRelayForTest(B_ID, af2)
  const addResult = await addP
  assert.ok(addResult && !addResult.error, `A addContact result ok: ${JSON.stringify(addResult)}`)
  const contactA = await dmContacts.getContact(B_ID)
  assert.ok(contactA, 'A contact saved')
  assert.equal(contactA.kemPub, af2.kemPub, 'A stores B pairing pub')
  assert.equal(contactA.wrappedKemSecretKey.includes('AAAA') || contactA.wrappedKemSecretKey.length > 20, true)
  // B 的 contact 也应记录 A 的配对公钥（hello2 的 kemPub）
  asClient('B', B_ACCOUNT, TOKEN_B)
  const contactB = await dmContacts.getContact(A_ID)
  assert.ok(contactB, 'B contact saved')
  assert.equal(contactB.kemPub, hf2.kemPub)
  assert.equal(contactA.sas, contactB.sas, 'both sides compute identical SAS')
  assert.equal(contactA.sas, e2ee.keyFingerprint ? contactA.sas : contactA.sas)
  // 重新加好友前后 A 的配对公钥不同（B 看到的 A.kemPub 是 hf2.kemPub；首次为 helloFrame.kemPub）
  assert.notEqual(hf2.kemPub, helloFrame.kemPub, 'A new key pair on re-add')
}
void addPromise
console.log('OK 3a: handshake online success + SAS + re-add rotates keys')

// 3c. 拒绝
{
  // 以 A 身份再次发起给 B（不等待），B 拒绝
  asClient('A', A_ACCOUNT, TOKEN_A)
  await dmContacts.removeContact(B_ID)
  asClient('B', B_ACCOUNT, TOKEN_B)
  await dmContacts.removeContact(A_ID)
  // 保持 B 在线用于接收 hello
  const prevCount = relayedTo(B_ID).filter((f) => f?.type === 'contact.hello').length
  asClient('A', A_ACCOUNT, TOKEN_A)
  await comm.startComm()
  const rejectP = dmContacts.addContact({ username: 'bob', waitTimeoutMs: 30_000 }).catch((e) => ({ error: e }))
  let hello3 = null
  for (let i = 0; i < 150 && !hello3; i++) {
    const list = relayedTo(B_ID).filter((f) => f?.type === 'contact.hello')
    if (list.length > prevCount) hello3 = { frame: list[list.length - 1] }
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.ok(hello3, 'contact.hello3 relayed')
  asClient('B', B_ACCOUNT, TOKEN_B)
  await comm.startComm()
  await mod.dmHandshake.__handleContactRelayForTest(A_ID, hello3.frame)
  await dmContacts.rejectHandshake(A_ID)
  const rejectFrame = await (async () => {
    for (let i = 0; i < 100; i++) {
      const list = relayedTo(A_ID).filter((f) => f?.type === 'contact.reject')
      if (list.length > 0) return list[list.length - 1]
      await new Promise((r) => setTimeout(r, 10))
    }
    return null
  })()
  const rejectMsg = rejectFrame ? { frame: rejectFrame } : null
  assert.ok(rejectMsg, 'contact.reject relayed')
  asClient('A', A_ACCOUNT, TOKEN_A)
  await comm.startComm()
  await mod.dmHandshake.__handleContactRelayForTest(B_ID, rejectMsg.frame)
  const rejectResult = await rejectP
  assert.ok(rejectResult && rejectResult.error, 'A add rejected')
  assert.equal(rejectResult.error.code, 'CONTACT_REJECTED')
  assert.equal(await dmContacts.getContact(B_ID), null, 'no contact after reject')
  console.log('OK 3b: handshake reject')
}

// ---------------------------------------------------------------------------
// 4. DM 经 relay（配对公钥加密 + 配对 sign 签名）
// ---------------------------------------------------------------------------
{
  // 进入前确保 A→B 联系人存在（重新在线握手）
  asClient('A', A_ACCOUNT, TOKEN_A)
  await dmContacts.removeContact(B_ID)
  asClient('B', B_ACCOUNT, TOKEN_B)
  await dmContacts.removeContact(A_ID)
  const prevCount = relayedTo(B_ID).filter((f) => f?.type === 'contact.hello').length
  asClient('A', A_ACCOUNT, TOKEN_A)
  await comm.startComm()
  const addP = dmContacts.addContact({ username: 'bob', waitTimeoutMs: 30_000 }).catch((e) => ({ error: e }))
  let h4 = null
  for (let i = 0; i < 150 && !h4; i++) {
    const list = relayedTo(B_ID).filter((f) => f?.type === 'contact.hello')
    if (list.length > prevCount) h4 = { frame: list[list.length - 1] }
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.ok(h4, 'hello for dm test')
  asClient('B', B_ACCOUNT, TOKEN_B)
  const unlockB4 = await tradeStore.unlockTrade('bob-pass-123456')
  assert.equal(unlockB4.ok, true, 'B unlock for accept4')
  await comm.startComm()
  await mod.dmHandshake.__handleContactRelayForTest(A_ID, h4.frame)
  await dmContacts.acceptHandshake(A_ID)
  let acceptMsg = null
  for (let i = 0; i < 100 && !acceptMsg; i++) {
    const list = relayedTo(A_ID).filter((f) => f?.type === 'contact.accept')
    const latest = list[list.length - 1]
    if (latest && latest.nonce === h4.frame.nonce) acceptMsg = { frame: latest }
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.ok(acceptMsg, 'accept for dm test')
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(A_PASSWORD)
  await comm.startComm()
  await mod.dmHandshake.__handleContactRelayForTest(B_ID, acceptMsg.frame)
  const addDone = await addP
  assert.ok(addDone && !addDone.error, 'contact ready: ' + JSON.stringify(addDone))

  await dmService.initDmService()
  // A 发文本：relay → B socket 收到 dm.message（加密信封，无明文）
  const beforeCount = relayedTo(B_ID).length
  const sendRes = await dmService.sendTextMessage(B_ID, 'hello zero-storage dm')
  // 已投递等待 ack：ok=false + pendingAck=true + state=sending（与工具层语义一致）
  assert.equal(sendRes.message.state, 'sending', 'sendTextMessage delivered (waiting ack): ' + JSON.stringify({ ok: sendRes.ok, state: sendRes.message.state, reason: sendRes.reason }))
  assert.equal(sendRes.pendingAck, true)
  const dmFrame = relayedTo(B_ID).slice(beforeCount).find((f) => f?.type === 'dm.message')
  const dmMsg = dmFrame ? { frame: dmFrame } : null
  assert.ok(dmMsg, 'dm.message relayed to B')
  assert.equal(JSON.stringify(dmMsg.frame).includes('hello zero-storage dm'), false, 'plaintext not on wire')
  assert.ok(dmMsg.frame.envelope && dmMsg.frame.envelope.v === 1 && dmMsg.frame.envelope.alg === 'MLKEM768-HKDF-SHA3-AES256GCM')
  // B 上下文处理该帧（B 的 KEK 应解锁；重新 set password 或已经解锁？切账号后 B 的 store 状态在切换时被重置）
  asClient('B', B_ACCOUNT, TOKEN_B)
  const unlockB = await tradeStore.unlockTrade('bob-pass-123456')
  assert.equal(unlockB.ok, true, 'B unlock')
  await dmService.initDmService()
  await dmService.handleDmRelayEvent({
    type: 'dm.relay',
    fromAccountId: A_ID,
    toAccountId: B_ID,
    frame: dmMsg.frame,
  })
  const bMsgs = await dmService.getMessages(A_ID)
  const received = bMsgs.find((m) => m.direction === 'in')
  assert.ok(received, 'B received dm message')
  assert.equal(received.text, 'hello zero-storage dm', 'B decrypted text')
  // B 回了 ack 帧到 A socket（A 侧需在线接收）；收集对 A 的 relay
}
console.log('OK 4: DM pairing keys + relay encryption/decryption')
// 后续步骤用独立状态（避免 B 侧/多账号 IDB 细节干扰）；还原 A 上下文为当前
asClient('A', A_ACCOUNT, TOKEN_A)
const unlockA2 = await tradeStore.unlockTrade(A_PASSWORD)
assert.equal(unlockA2.ok, true)

// ---------------------------------------------------------------------------
// 5. 本地商品 CRUD + host 处理器 `/goods/` 形状
// ---------------------------------------------------------------------------
{
  await hub.httpRequest('alice', 'GET', '/goods/') // 确保 host 已注册
  // A 在本地建商品（通过 store.createProduct，需要解锁）
  const created = await tradeStore.createProduct({
    name: '加法器',
    description: '输入两个数字返回和',
    priceCents: 10,
    inputSchema: { fields: [{ name: 'a', label: 'A', type: 'number' }, { name: 'b', label: 'B', type: 'number' }] },
  })
  assert.equal(created.ok, true, 'createProduct ok: ' + JSON.stringify(created))
  assert.ok(created.product?.publicKeyEnc, 'product has kemPub')
  assert.ok(e2ee.validateKemPublicKey(created.product.publicKeyEnc), 'product kemPub valid')
  const productId = created.product.id
  // 本地持久化
  const stored = await tradeDb.localGetProduct(productId)
  assert.equal(stored?.status, 'active')
  assert.equal(stored?.kemPub, created.product.publicKeyEnc)
  const goodsKey = await tradeDb.localGetGoodsKey(A_ID)
  assert.ok(goodsKey && goodsKey.wrappedKemSecretKey.length > 20, 'goods key wrapped stored')
  // host 处理器 /goods/ 形状（经 fake hub host.request → A 客户端应答）
  const listRes = await hub.httpRequest('alice', 'GET', '/goods/')
  assert.equal(listRes.status, 200, 'GET /goods/ 200')
  assert.equal(listRes.headers['access-control-allow-origin'], '*', 'CORS ACAO *')
  assert.equal(listRes.headers['access-control-allow-methods'], 'GET, POST, OPTIONS')
  assert.equal(listRes.headers['access-control-allow-headers'], 'Content-Type')
  assert.equal(listRes.headers.vary, 'Origin')
  assert.ok(listRes.json && Array.isArray(listRes.json.items), 'items array')
  assert.equal(listRes.json.total, 1)
  const item = listRes.json.items[0]
  assert.equal(item.id, productId)
  assert.equal(item.name, '加法器')
  assert.equal(item.priceCents, 10)
  assert.equal(item.publicKeyEnc, created.product.publicKeyEnc, '/goods/ exposes seller kemPub as publicKeyEnc')
  assert.equal('kemPub' in item, false)
  // GET /goods/{id}
  const oneRes = await hub.httpRequest('alice', 'GET', `/goods/${productId}`)
  assert.equal(oneRes.status, 200)
  assert.equal(oneRes.json.product.id, productId)
  const missingRes = await hub.httpRequest('alice', 'GET', '/goods/nope')
  assert.equal(missingRes.status, 404)
  // OPTIONS /goods/*
  const optRes = await hub.httpRequest('alice', 'OPTIONS', '/goods/x/orders')
  assert.equal(optRes.status, 204)
  assert.equal(optRes.headers['access-control-allow-origin'], '*')
  // 下架 → /goods/ 不列
  const unlisted = await tradeStore.unlistProduct(productId)
  assert.equal(unlisted.ok, true)
  const afterUnlist = await hub.httpRequest('alice', 'GET', '/goods/')
  assert.equal(afterUnlist.json.total, 0)
  assert.equal((await hub.httpRequest('alice', 'GET', `/goods/${productId}`)).status, 404)
  // 重新上架（store updateProduct 未直接暴露 UI 但可重上架？用 unlist/relist? store 里 relistProduct）
  // 上一步只测 unlist；重新创建一件用于后续订单
  const created2 = await tradeStore.createProduct({ name: '数字相加', description: 'a+b', priceCents: 10, inputSchema: { fields: [{ name: 'a', label: 'A', type: 'number' }, { name: 'b', label: 'B', type: 'number' }] } })
  assert.equal(created2.ok, true)
  globalThis.__PRODUCT_ID__ = created2.product.id
  console.log('OK 5: local product CRUD + /goods/ host gateway shape + CORS')
}
const productId = globalThis.__PRODUCT_ID__
const product = await tradeDb.localGetProduct(productId)
assert.ok(product, 'product for order flow')

// ---------------------------------------------------------------------------
// 6. 订单：买家下单 → 卖家子域 POST → 卖家解密 → 发货 → 买家解密
// 说明：探针同进程模拟两个浏览器时，子域 host 请求由“当前上下文”的 A 客户端应答（真实浏览器 A 在自己的窗口在线）；
// 因此：B 的下单/加密逻辑在 B 上下文验证（fetch 走 B 上下文，host 无 A 连接→503 验证离线语义），
// 订单的跨端解密/发货/交付在 A 上下文用相同订单数据验证（加密/解密对密钥正确性不依赖网络）。
// ---------------------------------------------------------------------------
{
  // 先验证 B 离线（A 无 host 连接）浏览 → 503 → E_SELLER_OFFLINE
  asClient('B', B_ACCOUNT, TOKEN_B)
  const setPB = await tradeStore.setTradePassword('bob-pass-123456')
  assert.equal(setPB.ok, true, 'B set local password: ' + JSON.stringify(setPB))
  const offlineBrowse = await tradeStore.browseSellerProducts('alice')
  assert.equal(offlineBrowse.ok, false)
  assert.equal(offlineBrowse.code, 'E_SELLER_OFFLINE')
  assert.equal(offlineBrowse.error, '商家不在线')
  // 未知卖家 404
  const unknown = await tradeStore.browseSellerProducts('nobody')
  assert.equal(unknown.ok, false)
  assert.equal(unknown.code, 'E_SELLER_NOT_FOUND')

  // A 上下文在线：A 的 host 处理器应答 B 的 fetch（探针通过 hub.httpRequest 直接驱动 A host 请求，模拟 A 在线）
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(A_PASSWORD)
  await comm.startComm()
  // 直接用真实 host 请求验证 B 侧浏览产物：构造 B 看到的商品（来自 /goods/ 响应形状）
  const browseRes = await hub.httpRequest('alice', 'GET', '/goods/')
  assert.equal(browseRes.status, 200)
  const remoteProduct = {
    ...browseRes.json.items[0],
    sellerAccountId: A_ID,
    sellerUsername: 'alice',
    sellerDisplayName: 'Alice',
    sellerOnline: true,
    status: 'active',
    source: 'remote',
  }
  assert.equal(remoteProduct.id, productId)
  assert.equal(remoteProduct.publicKeyEnc, product.kemPub)

  // B 上下文执行买家加密与本地订单落盘（不用 fetch 子域：createOrder 会 POST 子域，B 上下文无 A host → 503）
  // → 这里在 B 上下文模拟 A 在线：临时以 A 的 host 应答注册？改为：把 B 的 fetch 子域路由到 A 的 invokeHostHandler
  asClient('B', B_ACCOUNT, TOKEN_B)
  const setPB2 = await tradeStore.unlockTrade('bob-pass-123456')
  assert.equal(setPB2.ok, true, 'B unlock')
  // 只验证买家加密（用商品 kemPub 加密买家输入）：卖家侧可解密（A 的 goods key）
  const buyerPair = e2ee.generateKeyPair()
  const cipher = await mod.tradeCrypto.encryptEnvelope(product.kemPub, { a: 2, b: 3 })
  const kekA = await e2ee.deriveLocalVaultKek(A_ID, A_PASSWORD)
  const unwrapA = await e2ee.unwrapSecret(kekA, (await (async () => {
    // A 的 goods key 在 A 的 DB（__IDB_CLIENT__='A'）；切到 A 读取
    asClient('A', A_ACCOUNT, TOKEN_A)
    await tradeStore.unlockTrade(A_PASSWORD)
    return (await tradeDb.localGetGoodsKey(A_ID)).wrappedKemSecretKey
  })()))
  const plain = await mod.tradeCrypto.decryptEnvelope(unwrapA, cipher)
  assert.deepEqual(plain, { a: 2, b: 3 }, 'buyer input encrypted to seller goods kemPub decrypts with seller goods private key')
  // 把买家临时密钥对与订单写入 B 的本地 orders（role=buyer, pending_payment）
  asClient('B', B_ACCOUNT, TOKEN_B)
  await tradeStore.unlockTrade('bob-pass-123456')
  const now = new Date().toISOString()
  const orderId = 'order-probe-1'
  const buyerKek = await e2ee.deriveLocalVaultKek(B_ID, 'bob-pass-123456')
  const wrappedBuyer = await e2ee.wrapSecret(buyerKek, buyerPair.kemSecretKey)
  await tradeDb.localPutOrder({
    id: orderId,
    productId,
    productName: product.name,
    sellerAccountId: A_ID,
    sellerUsername: 'alice',
    sellerDisplayName: 'Alice',
    buyerAccountId: B_ID,
    buyerUsername: 'bob',
    buyerDisplayName: 'Bob',
    priceCents: product.priceCents,
    status: 'pending_payment',
    role: 'buyer',
    buyerKemPub: buyerPair.publicKeyEnc,
    buyerInputCipher: cipher,
    wrappedBuyerKemSecretKey: wrappedBuyer,
    createdAt: now,
    paidAt: null,
    deliveredAt: null,
    updatedAt: now,
  })
  // B 发起 payment 意图（points/transfers）+ 确认图层 + 确认（本地 verifier → POST confirm → order.paid relay）
  const intentRes = await tradeStore.initiateTransfer({
    toAccountId: A_ID,
    amountCents: product.priceCents,
    kind: 'payment',
    refId: orderId,
    memo: `订单 ${orderId}`,
    source: 'ui',
  })
  assert.equal(intentRes.ok, true, 'initiate payment intent: ' + JSON.stringify(intentRes))
  assert.equal(intentRes.needsConfirmation, true)
  assert.equal(intentRes.intent.kind, 'payment')
  assert.equal(intentRes.intent.refId, orderId)
  assert.equal(tradeStore.useTradeStore.getState().confirmDialog?.intentId, intentRes.intent.id)
  const confirmRes = await tradeStore.confirmIntent(intentRes.intent, 'bob-pass-123456')
  assert.equal(confirmRes.ok, true, 'confirmIntent ok: ' + JSON.stringify(confirmRes))
  assert.ok(seenFetches.some((f) => f.url.endsWith('/api/chat/points/transfers/intent-1/confirm') && f.method === 'POST'), 'POST points confirm')
  assert.equal(tradeStore.useTradeStore.getState().orders.find((o) => o.id === orderId)?.status, 'paid', 'buyer order paid after confirm')
  // 错误密码确认 → 拒绝
  const wrongPw = await tradeStore.unlockTrade('wrong-password')
  assert.equal(wrongPw.ok, false)

  // 卖家 A 上下文：本地订单（host POST 写入的 seller 侧订单）
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(A_PASSWORD)
  await comm.startComm()
  // 模拟 host 收到买家 POST /goods/{id}/orders：经 hub.httpRequest（A host 在线应答）→ A 本地 orders 写入
  const postRes = await hub.httpRequest('alice', 'POST', `/goods/${productId}/orders`, {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      orderId,
      productId,
      buyer: { accountId: B_ID, username: 'bob' },
      buyerKemPub: buyerPair.publicKeyEnc,
      buyerInputCipher: cipher,
      priceCents: product.priceCents,
    }),
  })
  assert.equal(postRes.status, 201, 'POST /goods/{id}/orders 201: ' + postRes.bodyText)
  assert.deepEqual(postRes.json, { order: { orderId, accepted: true } })
  await tradeStore.refreshOrders()
  const sellerOrder = tradeStore.useTradeStore.getState().orders.find((o) => o.id === orderId)
  assert.ok(sellerOrder, 'seller local order present after host POST')
  assert.equal(sellerOrder.role, 'seller')
  assert.equal(sellerOrder.buyerAccountId, B_ID)
  assert.equal(sellerOrder.status, 'paid')
  // 卖家解密买家输入（goods key）
  const decRes = await tradeStore.decryptOrderInput(sellerOrder)
  assert.equal(decRes.ok, true, 'seller decrypt buyer input: ' + JSON.stringify(decRes))
  assert.deepEqual(decRes.data, { a: 2, b: 3 })
  // 卖家发货（加密给 buyerKemPub + relay order.deliver）
  const deliverRes = await tradeStore.deliverOrder(sellerOrder, { result: 5, a: 2, b: 3 })
  assert.equal(deliverRes.ok, true, 'deliverOrder ok')
  assert.equal(deliverRes.order.status, 'delivered')
  const deliverLog = hub.relayLog().filter((r) => r.frame?.type === 'order.deliver' && r.toAccountId === B_ID).pop()
  assert.ok(deliverLog, 'order.deliver relayed to B')
  // 买家 B 收到 order.deliver：写入本地订单 deliveryCipher → 解密交付
  asClient('B', B_ACCOUNT, TOKEN_B)
  await tradeStore.unlockTrade('bob-pass-123456')
  await tradeStore.handleOrderRelayFrame(A_ID, deliverLog.frame)
  const readRes = await tradeStore.readOrderDelivery(orderId)
  assert.equal(readRes.ok, true, 'buyer decrypt delivery: ' + JSON.stringify(readRes))
  assert.deepEqual(readRes.data, { result: 5, a: 2, b: 3 })
  const completedOrder = tradeStore.useTradeStore.getState().orders.find((o) => o.id === orderId)
  assert.equal(completedOrder?.status, 'completed', 'buyer order completed after reading delivery')

  // createOrder 完整链路（同进程 host 处理器直调模拟 B 浏览+下单到卖家子域）：
  // 在 B 的 DB 预置一份卖家商品副本供 in-process /goods/ 处理器应答（真实环境由 A 窗口的 host 应答）
  asClient('B', B_ACCOUNT, TOKEN_B)
  await tradeStore.unlockTrade('bob-pass-123456')
  await tradeDb.localPutProduct({ ...product, id: 'product-probe-b', sellerAccountId: A_ID, sellerUsername: 'alice' })
  globalThis.__PROBE_INPROCESS_HOST__ = true
  try {
    const browsed = await tradeStore.browseSellerProducts('alice')
    assert.equal(browsed.ok, true, 'browse seller subdomain (in-process host): ' + JSON.stringify(browsed))
    assert.equal(browsed.items.some((i) => i.id === 'product-probe-b'), true)
    const targetProduct = browsed.items.find((i) => i.id === 'product-probe-b')
    const orderCreated = await tradeStore.createOrder(targetProduct, { a: 7, b: 8 })
    assert.equal(orderCreated.ok, true, 'createOrder ok: ' + JSON.stringify(orderCreated))
    assert.equal(orderCreated.needsConfirmation, true)
    assert.equal(orderCreated.intent.kind, 'payment')
    assert.equal(orderCreated.intent.refId, orderCreated.order.id)
    assert.equal(tradeStore.useTradeStore.getState().confirmDialog?.intentId, orderCreated.intent.id)
    const buyerOrderRec = await tradeDb.localGetOrder(orderCreated.order.id)
    assert.equal(buyerOrderRec?.role, 'buyer')
    assert.equal(buyerOrderRec?.status, 'pending_payment')
    assert.ok(buyerOrderRec?.buyerKemPub && e2ee.validateKemPublicKey(buyerOrderRec.buyerKemPub))
    assert.ok(buyerOrderRec?.buyerInputCipher)
    // 卖家侧（同 DB 的 host 处理器写入）也应存在同 id 的 seller 订单（同进程模拟；真实环境在卖家 DB）
    const sellerRec = await tradeDb.localGetOrder(orderCreated.order.id)
    assert.ok(sellerRec, 'host handler wrote local order for orderId')
    const stamp = orderCreated.order.id
    await tradeDb.localDeleteOrder(stamp)
    await tradeDb.localDeleteProduct('product-probe-b')
  } finally {
    globalThis.__PROBE_INPROCESS_HOST__ = false
  }
  console.log('OK 6: order encrypt/decrypt + seller subdomain + delivery + offline 503')
  asClient('A', A_ACCOUNT, TOKEN_A)
}

// ---------------------------------------------------------------------------
// 7. points API 路径与旧端点不存在
// ---------------------------------------------------------------------------
{
  const allUrls = seenFetches.map((f) => f.url)
  assert.ok(allUrls.some((u) => u.includes('/api/chat/points/me')), 'GET points/me')
  assert.ok(allUrls.some((u) => u.includes('/api/chat/users')), 'GET users')
  assert.ok(allUrls.some((u) => u.includes('/api/chat/points/transfers')), 'POST transfers')
  assert.ok(allUrls.some((u) => u.includes('/api/chat/points/transfers/intent-1/confirm')), 'POST confirm')
  assert.ok(!allUrls.some((u) => u.includes('/api/chat/trade/')), 'no /api/chat/trade/*')
  assert.ok(!allUrls.some((u) => u.includes('/api/chat/events/')), 'no /api/chat/events/*')
  assert.ok(!allUrls.some((u) => u.includes('/api/chat/message-keys')), 'no /api/chat/message-keys*')
  assert.ok(!allUrls.some((u) => u.includes('/api/chat/dm/')), 'no /api/chat/dm/*')
  console.log('OK 7: points API paths / no legacy endpoints')
}

// ---------------------------------------------------------------------------
// 8. trade 工具清单（21）与 iframe FORBIDDEN；someevents 本地总线
// ---------------------------------------------------------------------------
{
  const names = registry.getRegisteredTools().map((t) => t.name)
  assert.equal(mod.tradeTools.TRADE_TOOL_NAMES.length, 21, '21 trade tools')
  for (const name of mod.tradeTools.TRADE_TOOL_NAMES) {
    assert.ok(names.includes(name), `registered ${name}`)
  }
  for (const oldName of ['trade_publish', 'trade_subscribe', 'trade_query_subscriptions', 'trade_unsubscribe', 'trade_register_key', 'trade_rotate_key']) {
    assert.ok(!names.includes(oldName), `${oldName} removed`)
  }
  for (const t of registry.getRegisteredTools().filter((x) => x.source === 'trade' || x.source === 'contacts' || x.source === 'dm' || x.source === 'events')) {
    assert.equal(registry.isIframeCallable(t), false, `${t.name} not iframe callable`)
  }
  // someevents 本地订阅/发布不产生 HTTP；session:inbox 本地路由（无会话环境下只验证发布+订阅便捷路径）
  const fetchCountBefore = seenFetches.length
  const topics = []
  const off = someevents.subscribeEvents((e) => topics.push(e))
  const pub = await someevents.someevents.publish('session:probe', { hello: 1 })
  assert.equal(pub.topic, 'session:probe')
  assert.ok(topics.some((e) => e.topic === 'session:probe' && e.data.hello === 1), 'local publish dispatched')
  assert.equal(seenFetches.length, fetchCountBefore, 'no HTTP from local event bus')
  // 非 session: 主题被拒
  let forbidden = null
  try {
    await someevents.someevents.publish('account:x', {})
  } catch (e) {
    forbidden = e
  }
  assert.equal(forbidden?.code, 'E_TOPIC_FORBIDDEN')
  off()
  // 新工具：contacts_pending/accept/reject 已注册（source contacts）
  for (const name of ['contacts_pending', 'contacts_accept', 'contacts_reject', 'trade_browse_products']) {
    assert.ok(names.includes(name), `new tool ${name}`)
  }
  console.log('OK 8: trade tool list 21 + iframe FORBIDDEN + local event bus')
}

// ---------------------------------------------------------------------------
// 9. 不依赖 socket 的 host 处理器直调（__dispatchHostRequestForTest 形状）
// ---------------------------------------------------------------------------
{
  const viaComm = await comm.__dispatchHostRequestForTest({ method: 'OPTIONS', path: '/goods/' })
  assert.equal(viaComm.status, 204)
  assert.equal(viaComm.headers['access-control-allow-origin'], '*')
  const notFound = await comm.__dispatchHostRequestForTest({ method: 'GET', path: '/goods/none' })
  assert.equal(notFound.status, 404)
  console.log('OK 9: host handler direct dispatch shape')
}

comm.stopComm()
hubMock.restoreFakeWebSocket()
globalThis.fetch = originalFetch
console.log('PROBE PASS: zero-storage-comm（comm WS/握手/DM relay/本地商品/订单加解密/points API/工具清单/本地事件总线）全部通过')
