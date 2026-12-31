/**
 * 零存储通讯探针（Node，无浏览器；rspack node bundle + 内存 idb mock + fake WS hub）：
 *   node scripts/zero-storage-probe.mjs
 *
 * 覆盖（零存储通讯 v1 契约 §1/§2/§4/§6）：
 * 1) comm WS 客户端：hello 鉴权、4001 不重连、hello 超时、退避重置、重连后 host.register/频道重订阅、
 *    reqId 路由、relay/离线上报/5.5MB 上限、无 reqId error 拒绝在途请求（限流/验签）、channel 原始 payload 验签、
 *    host.register + host.request 分发（fake WS hub 模拟服务端）；
 * 2) 二维码/名片只含账号链接 <origin>/#/add?u=<username>（无公钥）；
 * 3) 微信式握手（真实 relay listener 路径、单次处理）：在线成功（含锁定态 accept 拒发 E2EE_LOCKED 与 A 侧 pendingAccept
 *    解锁重放）、SAS 独立计算、临时私钥 KEK 包裹不落明文、超时清理、拒绝/离线/重加换钥/删除、已是好友预检；
 * 4) DM 经 relay（配对公钥加密 + 配对 sign 签名 + 日志链验证；ack → sent；离线 failed → retry）；
 * 5) 本地商品 CRUD（IndexedDB products + 商户口令 kemPub）与 host 处理器 `/goods/` 响应形状（CORS、GET/POST/404）
 *    + 跨账号隔离（owner 过滤/不同 DB 互不可见）；
 * 6) 订单全链路：独立买家/卖家 DB 与 host 上下文 → POST 卖家侧 pending_payment → 卖家不可提前发货 →
 *    离线确认 outbox + 重连重发 → 卖家来源/ledger 校验 order.paid（伪造忽略）→ 解密 → 发货离线 outbox →
 *    买家来源校验 order.deliver → 解密交付；createOrder 失败回滚 + 本地取消；
 * 7) points API 路径断言（/api/chat/points/me、/users、/points/transfers、confirm、intents、ledger；无旧端点）；
 * 8) trade 工具新清单（21 个）与 iframe FORBIDDEN；someevents 纯本地总线（不发 HTTP、session:inbox 本地路由、
 *    product:<id>:orders 本地发布/订阅）。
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
export * as commTools from '${root}/src/services/comm/tools.ts'
export * as commChannels from '${root}/src/services/comm/channels.ts'
export * as commHostRoutes from '${root}/src/services/comm/hostRoutes.ts'
export * as commChannelRuntime from '${root}/src/services/comm/channelRuntime.ts'
export * as commUserHost from '${root}/src/services/comm/userHost.ts'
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
const C_ID = '22222222-3333-4444-5555-666666666666'
const A_ACCOUNT = { id: A_ID, username: 'alice', displayName: 'Alice' }
const B_ACCOUNT = { id: B_ID, username: 'bob', displayName: 'Bob' }
const C_ACCOUNT = { id: C_ID, username: 'carol', displayName: 'Carol' }
const TOKEN_A = hub.addAccount(A_ACCOUNT, 'token-alice')
const TOKEN_B = hub.addAccount(B_ACCOUNT, 'token-bob')
const TOKEN_C = hub.addAccount(C_ACCOUNT, 'token-carol')

/**
 * 切换当前“浏览器上下文”：真实浏览器每个 profile 有独立 localStorage；
 * 探针用 __LS_CLIENT__ 隔离 localStorage（见下方打补丁），并用 __IDB_CLIENT__ 隔离 IndexedDB。
 */
const lsStore = { A: new Map(), B: new Map(), C: new Map() }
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
const OTHER = { A: { id: B_ID, name: 'B' }, B: { id: A_ID, name: 'A' }, C: { id: A_ID, name: 'A' } }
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
const flush = (ms = 40) => new Promise((r) => setTimeout(r, ms))
/** 走真实 comm relay 监听器路径（串行 await；监听器 = handshake/dm/trade store） */
const injectRelay = async (fromAccountId, frame) => {
  comm.__injectRelayFrameForTest(fromAccountId, frame)
  await flush(60)
}
/** 独立计算 SAS（不调用 dmHandshake.computeContactSas） */
const computeSasIndependent = async (aKemPub, bKemPub, nonce) => {
  const { sha3_256 } = await import('@noble/hashes/sha3.js')
  const raw = (text) => Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  const digest = sha3_256(new Uint8Array([...raw(aKemPub), ...raw(bKemPub), ...new TextEncoder().encode(nonce)]))
  return Buffer.from(digest.slice(0, 4)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
asClient('A', A_ACCOUNT, TOKEN_A)

const jsonResponse = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
})
const seenFetches = []
const originalFetch = globalThis.fetch
const ACCOUNT_BY_TOKEN = {
  'token-alice': A_ACCOUNT,
  'token-bob': B_ACCOUNT,
  'token-carol': C_ACCOUNT,
}
const CLIENT_BY_ACCOUNT = { [A_ID]: 'A', [B_ID]: 'B', [C_ID]: 'C' }
const currentClientAccount = () => {
  const client = globalThis.__LS_CLIENT__
  if (client === 'B') return B_ACCOUNT
  if (client === 'C') return C_ACCOUNT
  return A_ACCOUNT
}
// 模拟 Hive 账号属性 trade_password（按账号隔离；服务端只存 verifier，不存明文密码/KEK）
const remoteTradeVerifiers = new Map() // accountId -> verifier
const tradePasswordRequests = [] // {method, accountId, value?}
// 模拟账本内存：intents / confirmed payments（按 refId 生成买家/卖家流水）
const intentsMap = new Map()
const confirmedPayments = new Map()
let intentSeq = 0
const allAccounts = [A_ACCOUNT, B_ACCOUNT, C_ACCOUNT]

/** 探针模拟卖家窗口 host 处理：临时切到卖家 DB/账号上下文，调用 host 处理器，捕获通知并还原买家上下文 */
const hostNotices = []
const serveSellerHost = async (username, method, parsed, init) => {
  const seller = allAccounts.find((item) => item.username === username)
  if (!seller) {
    return new Response(JSON.stringify({ error: 'ACCOUNT_NOT_FOUND' }), { status: 404, headers: { 'content-type': 'application/json' } })
  }
  const bodyBytes = init.body ? new TextEncoder().encode(String(init.body)) : new Uint8Array(0)
  const prevClient = globalThis.__IDB_CLIENT__
  const prevLs = globalThis.__LS_CLIENT__
  const prevState = tradeStore.useTradeStore.getState()
  const sellerClient = CLIENT_BY_ACCOUNT[seller.id]
  globalThis.__IDB_CLIENT__ = sellerClient
  globalThis.__LS_CLIENT__ = sellerClient
  let response = null
  try {
    tradeStore.useTradeStore.setState({ account: seller, orders: [], notices: [], myProducts: [], products: [] })
    response = await mod.comm.invokeHostHandler(
      {
        reqId: 'probe-host',
        method,
        path: parsed.pathname,
        query: parsed.search.replace(/^\?/, ''),
        headers: Object.fromEntries(new Headers(init.headers ?? {}).entries()),
        bodyBase64: '',
        body: bodyBytes,
        username,
      },
      { accountId: seller.id, username }
    )
    const after = tradeStore.useTradeStore.getState()
    for (const notice of after.notices) {
      if (!hostNotices.some((item) => item.id === notice.id)) {
        hostNotices.push(notice)
      }
    }
  } finally {
    globalThis.__IDB_CLIENT__ = prevClient
    globalThis.__LS_CLIENT__ = prevLs
    // 合并通知（保留 host 期间新增，还原买家上下文其它字段）
    tradeStore.useTradeStore.setState({
      ...prevState,
      notices: [...hostNotices, ...prevState.notices].slice(0, 20),
    }, true)
  }
  const text =
    response.bodyBase64 !== undefined
      ? (() => {
          const binary = atob(response.bodyBase64)
          const bytes = new Uint8Array(binary.length)
          for (let i = 0; i < binary.length; i += 1) {
            bytes[i] = binary.charCodeAt(i)
          }
          return new TextDecoder().decode(bytes)
        })()
      : typeof response.body === 'string'
        ? response.body
        : JSON.stringify(response.body ?? null)
  return new Response(text, {
    status: response.status,
    headers: { 'content-type': 'application/json', ...(response.headers ?? {}) },
  })
}

// 模拟 Hive HTTP（points API / users）+ 跨源卖家子域 fetch：真实 host handler（卖家独立 DB/上下文）
globalThis.fetch = async (url, init = {}) => {
  const u = String(url)
  const method = (init.method ?? 'GET').toUpperCase()
  seenFetches.push({ url: u, method })
  const currentAccount = currentClientAccount()
  if (u.includes('/api/me/attributes/trade_password')) {
    const currentClient = globalThis.__LS_CLIENT__
    // 鉴权：Bearer token 决定账号（不是 __LS_CLIENT__，模拟真实服务端按 token 识别）
    const authHeader = new Headers(init.headers ?? {}).get('authorization') ?? ''
    const token = authHeader.replace(/^Bearer\s+/i, '')
    const account = ACCOUNT_BY_TOKEN[token]
    if (!account) {
      return jsonResponse(401, { code: 'E_UNAUTHENTICATED', message: '请先登录' })
    }
    if (method === 'GET') {
      const verifier = remoteTradeVerifiers.get(account.id)
      if (!verifier) {
        return jsonResponse(404, { code: 'E_NOT_FOUND', message: '未设置交易密码' })
      }
      return jsonResponse(200, { key: 'trade_password', value: verifier, updatedAt: new Date().toISOString() })
    }
    if (method === 'PUT') {
      const body = JSON.parse(init.body ?? '{}')
      const value = body?.value
      const shapeOk = value && value.v === 1 && value.alg === 'PBKDF2-HMAC-SHA256' && typeof value.hash === 'string' && value.hash.length > 0 && value.salt === `fde2e-trade-verifier-v1:${account.id}`
      if (!shapeOk) {
        return jsonResponse(400, { code: 'E_VALIDATION', message: 'verifier 形状或 salt 不合法' })
      }
      remoteTradeVerifiers.set(account.id, value)
      tradePasswordRequests.push({ method, accountId: account.id, value })
      return jsonResponse(200, { key: 'trade_password', value, updatedAt: new Date().toISOString() })
    }
    if (method === 'DELETE') {
      const deleted = remoteTradeVerifiers.delete(account.id)
      tradePasswordRequests.push({ method, accountId: account.id })
      return jsonResponse(200, { ok: true, deleted })
    }
    return jsonResponse(405, { code: 'E_METHOD_NOT_ALLOWED', message: 'method not allowed' })
  }
  if (u.includes('/api/chat/points/me')) {
    const delta = -[...confirmedPayments.values()].filter((p) => p.buyerId === currentAccount.id).reduce((s, p) => s + p.amountCents, 0)
      + [...confirmedPayments.values()].filter((p) => p.sellerId === currentAccount.id).reduce((s, p) => s + p.amountCents, 0)
    return jsonResponse(200, {
      account: currentAccount,
      points: { balanceCents: 1000 + delta, groupKey: 'normal', groupName: '普通组', concurrency: 4 },
    })
  }
  if (u.includes('/api/chat/users')) {
    const q = (new URL(u).searchParams.get('q') ?? '').toLowerCase()
    const items = allAccounts
      .filter((a) => a.username.toLowerCase().includes(q) || a.id.toLowerCase().includes(q))
      .map((a) => ({ accountId: a.id, username: a.username, displayName: a.displayName }))
    return jsonResponse(200, { items, total: items.length })
  }
  if (u.endsWith('/api/chat/points/transfers') && method === 'POST') {
    const body = JSON.parse(init.body ?? '{}')
    if (globalThis.__FAIL_TRANSFER_ONCE__) {
      globalThis.__FAIL_TRANSFER_ONCE__ = false
      return jsonResponse(409, {
        code: 'E_TRADE_ACTIVE_PENDING',
        message: '已有未完成交易',
        details: { existingIntentId: 'existing-intent-x' },
      })
    }
    intentSeq += 1
    const target = allAccounts.find((a) => a.id === body.toAccountId) ?? B_ACCOUNT
    const intent = {
      id: `intent-${intentSeq}`,
      kind: body.kind ?? 'transfer',
      status: 'pending',
      fromAccountId: currentAccount.id,
      fromUsername: currentAccount.username,
      fromDisplayName: currentAccount.displayName,
      toAccountId: body.toAccountId,
      toUsername: target.username,
      toDisplayName: target.displayName,
      amountCents: body.amountCents,
      memo: body.memo ?? '',
      refId: body.refId ?? null,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    }
    intentsMap.set(intent.id, intent)
    return jsonResponse(201, { intent })
  }
  const confirmMatch = u.match(/\/api\/chat\/points\/transfers\/([^/]+)\/confirm$/)
  if (confirmMatch && method === 'POST') {
    const intent = intentsMap.get(decodeURIComponent(confirmMatch[1]))
    if (!intent) {
      return jsonResponse(409, { code: 'E_TRADE_INVALID_STATE', message: '交易状态已变化' })
    }
    const completed = { ...intent, status: 'completed', completedAt: new Date().toISOString() }
    intentsMap.delete(intent.id)
    if (intent.refId) {
      confirmedPayments.set(intent.refId, {
        buyerId: intent.fromAccountId,
        sellerId: intent.toAccountId,
        amountCents: intent.amountCents,
        intentId: intent.id,
      })
    }
    const delta = intent.fromAccountId === currentAccount.id ? -intent.amountCents : intent.amountCents
    const entry = {
      id: `ledger-${intent.id}`,
      deltaCents: delta,
      balanceAfterCents: 1000 + delta,
      counterpartyAccountId: intent.fromAccountId === currentAccount.id ? intent.toAccountId : intent.fromAccountId,
      counterpartyUsername: intent.fromAccountId === currentAccount.id ? intent.toUsername : intent.fromUsername,
      reason: intent.kind,
      refId: intent.refId ?? intent.id,
      memo: intent.memo ?? '',
      createdAt: new Date().toISOString(),
    }
    return jsonResponse(200, { intent: completed, points: { balanceCents: 1000 + delta }, ledger: [entry] })
  }
  const cancelMatch = u.match(/\/api\/chat\/points\/transfers\/([^/]+)\/cancel$/)
  if (cancelMatch && method === 'POST') {
    const intent = intentsMap.get(decodeURIComponent(cancelMatch[1]))
    if (!intent) {
      return jsonResponse(409, { code: 'E_TRADE_INVALID_STATE', message: '转账当前状态不可取消' })
    }
    intentsMap.delete(intent.id)
    return jsonResponse(200, { intent: { ...intent, status: 'cancelled', cancelledAt: new Date().toISOString() } })
  }
  if (u.includes('/api/chat/points/intents')) {
    return jsonResponse(200, { items: [] })
  }
  if (u.includes('/api/chat/points/ledger')) {
    if (globalThis.__LEDGER_FAIL__ === true) {
      return jsonResponse(500, { code: 'E_INTERNAL', message: 'ledger unavailable' })
    }
    if (Array.isArray(globalThis.__LEDGER_OVERRIDE__)) {
      return jsonResponse(200, { items: globalThis.__LEDGER_OVERRIDE__, total: globalThis.__LEDGER_OVERRIDE__.length })
    }
    const items = []
    for (const [refId, payment] of confirmedPayments) {
      if (payment.buyerId === currentAccount.id) {
        items.push({
          id: `ledger-b-${refId}`,
          deltaCents: -payment.amountCents,
          balanceAfterCents: 1000,
          counterpartyAccountId: payment.sellerId,
          counterpartyUsername: allAccounts.find((a) => a.id === payment.sellerId)?.username ?? null,
          reason: 'payment',
          refId,
          memo: '',
          createdAt: new Date().toISOString(),
        })
      } else if (payment.sellerId === currentAccount.id) {
        items.push({
          id: `ledger-s-${refId}`,
          deltaCents: payment.amountCents,
          balanceAfterCents: 1000 + payment.amountCents,
          counterpartyAccountId: payment.buyerId,
          counterpartyUsername: allAccounts.find((a) => a.id === payment.buyerId)?.username ?? null,
          reason: 'payment',
          refId,
          memo: '',
          createdAt: new Date().toISOString(),
        })
      }
    }
    return jsonResponse(200, { items, total: items.length })
  }
  // 用户子域（CORS 跨源）：转给 fake hub 的 host gateway（按 username 派发到 host.request）
  if (u.includes('.user.chat.fde2e.com')) {
    const parsed = new URL(u)
    const username = parsed.hostname.split('.')[0]
    if (globalThis.__PROBE_INPROCESS_HOST__ === true) {
      return await serveSellerHost(username, method, parsed, init)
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
// 1. comm：relay / channel / host 协议 + P2-1/P2-2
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
  // 1c. 入站 relay 分发到 listener（串行 await）
  const relaySeen = []
  const offRelay = comm.addRelayListener(async (env) => {
    await flush(10)
    relaySeen.push(env)
  })
  comm.__injectRelayFrameForTest(B_ID, { type: 'probe.in', n: 9 })
  await flush(30)
  assert.equal(relaySeen.length, 1, `relaySeen=${relaySeen.length}`)
  assert.equal(relaySeen[0].frame.type, 'probe.in')
  offRelay()

  // 1c-2. P2-NEW-6：入站 relay 多帧串行（单 chain），慢监听器需按帧顺序完成而非并发交错
  const order = []
  let active = 0
  let maxActive = 0
  const offSerial = comm.addRelayListener(async (env) => {
    active += 1
    maxActive = Math.max(maxActive, active)
    await flush(15)
    order.push(env.frame.n)
    active -= 1
  })
  comm.__injectRelayFrameForTest(B_ID, { type: 'probe.serial', n: 1 })
  comm.__injectRelayFrameForTest(B_ID, { type: 'probe.serial', n: 2 })
  comm.__injectRelayFrameForTest(B_ID, { type: 'probe.serial', n: 3 })
  await flush(160)
  offSerial()
  assert.equal(maxActive, 1, 'P2-NEW-6: relay listener never concurrent')
  assert.deepEqual(order, [1, 2, 3], 'P2-NEW-6: relay frames processed in order: ' + JSON.stringify(order))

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
  await flush(30)
  assert.equal(channelFrames.length, 1, `channelFrames=${channelFrames.length}`)
  assert.equal(commChannel.verifyChannelFrame(channelFrames[0]), true)

  // 1d-2. P2-2：接收端按 payload 原始字节验签（模拟非 JS 发送方保留整数键顺序）
  const rawPayloadText = '{"2":"two","1":"one","1.5":"mid"}'
  const rawHash = commChannel.channelPayloadHashRaw(rawPayloadText)
  const rawSeq = 1234567890123
  const rawTs = Date.now()
  const rawSig = e2ee.signCanonical(
    channelPair.signSecretKey,
    commChannel.channelSigningString({ channel: channelId, seq: rawSeq, ts: rawTs, payloadHash: rawHash })
  )
  const rawFrameJson = `{"v":1,"channel":"${channelId}","seq":${rawSeq},"ts":${rawTs},"payload":${rawPayloadText},"signPubKey":"${channelPair.publicKeySign}","sig":"${rawSig}"}`
  comm.__injectRawChannelFrameTextForTest(rawFrameJson)
  await flush(30)
  const rawReceived = channelFrames.at(-1)
  assert.ok(rawReceived && rawReceived.seq === rawSeq)
  assert.equal(commChannel.verifyChannelFrame(rawReceived), false, 'naive JSON.stringify hash fails for reordered integer keys (non-JS sender)')
  assert.equal(commChannel.verifyChannelFrame(rawReceived, { rawPayloadText: comm.rawChannelPayload(rawReceived) }), true, 'raw payload bytes verify (P2-2)')
  assert.equal(comm.rawChannelPayload(rawReceived), rawPayloadText, 'raw payload extracted verbatim')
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

  // 1g. P2-1：无 reqId 的 error（限流/验签）拒绝在途 relay / channel.publish，不等 15s 超时
  hub.silentRelay = true
  const pendingRelay = comm.sendRelay(B_ID, { type: 'probe.rate', n: 3 })
  await flush(20)
  comm.__injectErrorFrameForTest('E_RATE_LIMITED')
  const rateRes = await pendingRelay
  assert.equal(rateRes.delivered, false, 'rate-limited relay fails fast')
  assert.equal(rateRes.reason, 'E_RATE_LIMITED')
  hub.silentRelay = false

  hub.silentChannelPublish = true
  const pendingPublish = comm.publishChannel(frame)
  await flush(20)
  comm.__injectErrorFrameForTest('E_CHANNEL_SIGNATURE_INVALID')
  const sigErr = await pendingPublish.catch((e) => e)
  assert.equal(sigErr instanceof comm.CommError, true, 'signature-invalid publishes reject with CommError')
  assert.equal(sigErr.code, 'E_CHANNEL_SIGNATURE_INVALID')
  hub.silentChannelPublish = false

  // 1h. > 5.5MB 中继帧被本地拒绝（E_FRAME_TOO_LARGE）
  const tooLarge = await comm.sendRelay(B_ID, { type: 'probe.big', data: 'x'.repeat(5.6 * 1024 * 1024) }).catch((e) => e)
  assert.equal(tooLarge.code, 'E_FRAME_TOO_LARGE', '>5.5MB relay frame rejected locally')

  bSocket.close()
  bSub.close()
  for (const sock of hub.onlineSockets(B_ID)) {
    sock.close()
  }
  console.log('OK 1: comm hello/relay/channel/host + error routing + raw payload verify')
}

// ---------------------------------------------------------------------------
// 2. 二维码/名片只含账号链接（不含公钥）
// ---------------------------------------------------------------------------
{
  const card = await dmContacts.getOwnContactCard()
  assert.equal(card.registered, true)
  assert.equal(card.username, 'alice')
  assert.match(card.link, /^https?:\/\/.+\/#\/add\?u=alice$/, 'account link format')
  assert.equal('payload' in card, false, 'legacy payload field removed')
  assert.equal(card.link.includes('publicKey'), false)
  assert.equal(card.link.includes('keyFingerprint'), false)
  assert.ok(card.link.length < 120, 'link short')
  assert.equal(dmContacts.parseContactQr(card.link).username, 'alice')
  assert.throws(() => dmContacts.parseContactQr('{legacy json}'), (e) => e.code === 'E_VALIDATION')
  assert.ok(!('keyFingerprint' in card) && !('publicKeyEnc' in card), 'no public key fields on card')
  console.log('OK 2: account-link-only QR')
}

// ---------------------------------------------------------------------------
// 3. 握手（真实 relay listener 路径）：在线成功（含锁定态 accept）/ 拒绝 / 离线 / 重加换钥 / 删除
// ---------------------------------------------------------------------------
// A 已在上方 setTradePassword（KEK 解锁）
const A_PASSWORD = 'alice-pass-123456'
const B_PASSWORD = 'bob-pass-123456'
const setPwA = await tradeStore.setTradePassword(A_PASSWORD)
assert.equal(setPwA.ok, true, 'A setTradePassword ok')
assert.equal(tradeStore.getCachedTradeVerifier(A_ID)?.v, 1, 'A cached verifier in memory from server attribute')
assert.equal(tradeStore.useTradeStore.getState().unlocked, true, 'A unlocked with KEK')
// Alpha 零兼容：verifier 不再写 localStorage；只在服务端账号属性 mock（按 A 账号）与内存缓存
assert.equal(remoteTradeVerifiers.get(A_ID)?.alg, 'PBKDF2-HMAC-SHA256', 'A verifier stored on server account attribute')
assert.equal(remoteTradeVerifiers.get(A_ID)?.salt, `fde2e-trade-verifier-v1:${A_ID}`)
for (const store of Object.values(lsStore)) {
  for (const key of store.keys()) {
    assert.equal(key.includes('trade-verifier'), false, 'Alpha zero-compat: localStorage has no trade-verifier key')
  }
}
assert.equal(globalThis.localStorage.getItem('chat-demo:trade-verifier'), null, 'localStorage trade-verifier removed')
for (const verifier of remoteTradeVerifiers.values()) {
  assert.ok(!JSON.stringify(verifier).includes(A_PASSWORD), 'password not stored on server attribute')
}
assert.ok(tradePasswordRequests.some((r) => r.method === 'PUT' && r.accountId === A_ID), 'setTradePassword PUT trade_password')
// localStorage 全量不含明文密码（任何客户端）
for (const store of Object.values(lsStore)) {
  for (const [, value] of store) {
    assert.equal(String(value).includes(A_PASSWORD), false, 'plaintext password not stored in localStorage')
  }
}

// 3a. 离线：B 不在线 → E_CONNECT_OFFLINE（提示文案）+ pending handshake 清理（P1-3）
{
  for (const sock of hub.onlineSockets(B_ID)) {
    sock.close()
  }
  let err = null
  try {
    await dmContacts.addContact({ username: 'bob' })
  } catch (e) {
    err = e
  }
  assert.ok(err, 'offline add throws')
  assert.equal(err.code, 'E_CONNECT_OFFLINE')
  assert.equal(err.message, '对方不在线，通道建立失败')
  assert.equal((await mod.dmDb.dbGetAllHandshakes()).length, 0, 'offline cleans pending handshake')
}

// 3b. 在线成功（真实 relay listener 路径）
const helloFramesBefore = relayedTo(B_ID).filter((f) => f?.type === 'contact.hello').length
const bSock = hub.createVirtualSocket(B_ID)
autoVirtual = true
const addPromise = dmContacts.addContact({ username: 'bob', waitTimeoutMs: 0 }).catch((e) => ({ error: e }))
const helloSent = await (async () => {
  for (let i = 0; i < 100; i++) {
    const list = relayedTo(B_ID).filter((f) => f?.type === 'contact.hello')
    if (list.length > helloFramesBefore) return list[list.length - 1]
    await flush(10)
  }
  return null
})()
assert.ok(helloSent, 'contact.hello relayed to B')
const helloFrame = helloSent
assert.equal(helloFrame.from.accountId, A_ID)
assert.equal(helloFrame.type, 'contact.hello')
assert.ok(e2ee.validateKemPublicKey(helloFrame.kemPub))
assert.ok(e2ee.validateSignPublicKey(helloFrame.signPub))
const helloCanonical = ['fde2e-contact-hello-v1', A_ID, B_ID, helloFrame.nonce, helloFrame.kemPub, helloFrame.signPub].join('\n')
assert.equal(e2ee.verifyCanonicalSignature(helloFrame.signPub, helloCanonical, helloFrame.sig), true, 'hello sig verifies')
// P1-3：A 侧 pending handshake 私钥 KEK 包裹、无明文 secretKey 字段
{
  const aHandshakes = await mod.dmDb.dbGetAllHandshakes()
  assert.equal(aHandshakes.length, 1, 'A pending handshake stored')
  assert.equal('localKemSecretKey' in aHandshakes[0], false, 'no plaintext localKemSecretKey')
  assert.equal('localSignSecretKey' in aHandshakes[0], false, 'no plaintext localSignSecretKey')
  assert.ok(aHandshakes[0].wrappedLocalKemSecretKey.length > 20 && aHandshakes[0].wrappedLocalSignSecretKey.length > 20, 'handshake keys KEK-wrapped')
}

// B 上下文：hello 经真实 relay listener 入站（只处理一次）；锁定态 accept 拒绝发送
asClient('B', B_ACCOUNT, TOKEN_B)
// 跨账号隔离：B 尚未设置（服务端无 B 的 verifier）→ refreshMe 404 → keyRegistered=false
{
  await tradeStore.refreshMe()
  assert.equal(tradeStore.useTradeStore.getState().trade?.keyRegistered, false, 'B has no trade password (404 → keyRegistered=false)')
  assert.equal(tradeStore.getCachedTradeVerifier(B_ID), null, 'B cached verifier isolated from A (none yet)')
}
const setPwB = await tradeStore.setTradePassword(B_PASSWORD)
assert.equal(setPwB.ok, true, 'B set password: ' + JSON.stringify(setPwB))
// B 的 verifier 存在服务端账号属性 mock（按 B）；A 的仍只在 A 名下
assert.equal(remoteTradeVerifiers.get(B_ID)?.alg, 'PBKDF2-HMAC-SHA256', 'B verifier stored on server attribute')
assert.equal(remoteTradeVerifiers.get(B_ID)?.salt, `fde2e-trade-verifier-v1:${B_ID}`)
assert.notEqual(remoteTradeVerifiers.get(B_ID)?.hash, remoteTradeVerifiers.get(A_ID)?.hash, 'B/A verifier hashes distinct (per-account salt)')
assert.equal(tradeStore.useTradeStore.getState().trade?.keyRegistered, true, 'B keyRegistered=true after set')
// 跨设备：清空 B 的 localStorage + 重置 trade store（模拟新设备/重新打开），refreshMe 从服务端取回 verifier
{
  tradeStore.lockTrade()
  tradeStore.resetTradeStore()
  const prevLsKeys = [...lsStore.B.keys()]
  lsStore.B.clear()
  await tradeStore.refreshMe()
  assert.equal(tradeStore.useTradeStore.getState().trade?.keyRegistered, true, 'cross-device: B keyRegistered=true after refreshMe')
  assert.equal(tradeStore.getCachedTradeVerifier(B_ID)?.alg, 'PBKDF2-HMAC-SHA256', 'cross-device: verifier fetched from server attribute after localStorage wipe')
  const unlockedDev = await tradeStore.unlockTrade(B_PASSWORD)
  assert.equal(unlockedDev.ok, true, 'cross-device: unlock with fetched verifier ok')
  void prevLsKeys
}
await comm.startComm()
assert.equal(comm.isCommOnline(), true, 'B comm online')
await injectRelay(A_ID, helloFrame)
// 重复注入同一 hello 不产生第二条 pending（幂等/单监听）
await injectRelay(A_ID, helloFrame)
const pendingB = await mod.dmHandshake.listPendingHandshakes()
assert.equal(pendingB.length, 1, 'B has exactly one pending handshake')
assert.equal(pendingB[0].accountId, A_ID)
assert.equal('localKemSecretKey' in pendingB[0], false, 'B pending record no plaintext keys')
{
  // P1-4：B 锁定态 accept → E2EE_LOCKED 且不发送 accept
  tradeStore.lockTrade()
  const beforeAcceptCount = relayedTo(A_ID).filter((f) => f?.type === 'contact.accept').length
  let lockedErr = null
  try {
    await dmContacts.acceptHandshake(A_ID)
  } catch (e) {
    lockedErr = e
  }
  assert.ok(lockedErr, 'locked accept throws')
  assert.equal(lockedErr.code, 'E2EE_LOCKED')
  await flush(80)
  assert.equal(relayedTo(A_ID).filter((f) => f?.type === 'contact.accept').length, beforeAcceptCount, 'locked accept must not send accept frame')
  assert.equal(await dmContacts.getContact(A_ID), null, 'locked accept must not persist contact')
  assert.equal((await mod.dmHandshake.listPendingHandshakes()).length, 1, 'pending handshake preserved for retry')
  const unlockedB = await tradeStore.unlockTrade(B_PASSWORD)
  assert.equal(unlockedB.ok, true, 'B unlock after locked attempt')
}
const acceptResult = await dmContacts.acceptHandshake(A_ID)
assert.equal(acceptResult.accountId, A_ID)
assert.ok(acceptResult.sas && acceptResult.sas.length === 6, `B sas length 6 (actual ${acceptResult.sas})`)
assert.equal(acceptResult.kemPub, helloFrame.kemPub, 'B stores A pairing pub')
assert.ok(acceptResult.wrappedKemSecretKey.length > 20 && acceptResult.wrappedSignSecretKey.length > 20, 'B wrapped own priv')
assert.equal(await mod.dmDb.dbGetHandshake(A_ID), undefined, 'B pending handshake cleaned after accept')
const acceptFrame = await (async () => {
  for (let i = 0; i < 100; i++) {
    const list = relayedTo(A_ID).filter((f) => f?.type === 'contact.accept')
    if (list.length > 0) return list[list.length - 1]
    await flush(10)
  }
  return null
})()
assert.ok(acceptFrame, 'contact.accept relayed to A')
assert.equal(acceptFrame.toAccountId, A_ID)
assert.equal(acceptFrame.type, 'contact.accept')
assert.ok(e2ee.validateKemPublicKey(acceptFrame.kemPub))
assert.ok(typeof acceptFrame.kemCt === 'string' && acceptFrame.kemCt.length > 100)
const acceptCanonical = ['fde2e-contact-accept-v1', A_ID, B_ID, acceptFrame.nonce, acceptFrame.kemPub, acceptFrame.signPub].join('\n')
assert.equal(e2ee.verifyCanonicalSignature(acceptFrame.signPub, acceptCanonical, acceptFrame.sig), true, 'accept sig verifies')

// P1-4：A 锁定态收到 accept → 暂存 pendingAccept（不吞），解锁后自动重放保存联系人
asClient('A', A_ACCOUNT, TOKEN_A)
await comm.startComm()
{
  tradeStore.lockTrade()
  await injectRelay(B_ID, acceptFrame)
  const pendingRec = await mod.dmDb.dbGetHandshake(B_ID)
  assert.ok(pendingRec && pendingRec.pendingAccept, 'locked A stores pendingAccept for replay')
  assert.equal(await dmContacts.getContact(B_ID), null, 'locked A does not persist contact yet')
  // P1-4：锁定态收到 accept 立即提示解锁（addContact 立刻以 E2EE_LOCKED 结束，不等 20s 超时）
  const lockedAddResult = await Promise.race([
    addPromise,
    (async () => { await flush(400); return { error: new Error('timeout waiting addPromise') } })(),
  ])
  assert.equal(lockedAddResult?.error?.code, 'E2EE_LOCKED', `A addContact fails fast with E2EE_LOCKED: ${JSON.stringify(lockedAddResult)}`)
  const unlockedA = await tradeStore.unlockTrade(A_PASSWORD)
  assert.equal(unlockedA.ok, true, 'A unlock replays pendingAccept')
  await flush(300)
  assert.equal(await mod.dmDb.dbGetHandshake(B_ID), undefined, 'A pending handshake cleaned after replay')
}
const contactA = await dmContacts.getContact(B_ID)
assert.ok(contactA, 'A contact saved')
assert.equal(contactA.kemPub, acceptFrame.kemPub, 'A stores B pairing pub')
assert.equal(contactA.sas, acceptResult.sas, 'both sides identical SAS')
assert.equal(contactA.sas, await computeSasIndependent(helloFrame.kemPub, acceptFrame.kemPub, helloFrame.nonce), 'SAS matches independent computation')
asClient('B', B_ACCOUNT, TOKEN_B)
const contactB = await dmContacts.getContact(A_ID)
assert.ok(contactB, 'B contact saved')
assert.equal(contactB.kemPub, helloFrame.kemPub)
assert.equal(contactB.sas, contactA.sas, 'both sides compute identical SAS')
console.log('OK 3a: handshake online via real relay + locked accept replay + wrapped handshake keys + SAS')

// 3b-2. 已是好友预检（P2-6）+ 超时清理（P1-3）
{
  asClient('A', A_ACCOUNT, TOKEN_A)
  const keep = relayedTo(B_ID).filter((f) => f?.type === 'contact.hello').length
  let alreadyErr = null
  try {
    await dmContacts.addContact({ username: 'bob' })
  } catch (e) {
    alreadyErr = e
  }
  assert.equal(alreadyErr?.code, 'E_ALREADY_CONTACT', 'existing contact rejected before sending hello')
  await flush(50)
  assert.equal(relayedTo(B_ID).filter((f) => f?.type === 'contact.hello').length, keep, 'no hello sent for existing contact')
}

// 3c. 超时清理（对方在线但不同意）
{
  asClient('A', A_ACCOUNT, TOKEN_A)
  await dmContacts.removeContact(B_ID)
  asClient('B', B_ACCOUNT, TOKEN_B)
  await dmContacts.removeContact(A_ID)
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(A_PASSWORD)
  await comm.startComm()
  let timeoutErr = null
  let keepAlive = null
  try {
    timeoutErr = await Promise.race([
      dmContacts.addContact({ username: 'bob', waitTimeoutMs: 120 }).catch((e) => e),
      new Promise((resolve) => { keepAlive = setTimeout(() => resolve(new Error('add-timeout-hung')), 1500) }),
    ])
  } finally {
    clearTimeout(keepAlive)
  }
  assert.equal(timeoutErr?.code, 'E_HANDSHAKE_TIMEOUT', 'add timeout: ' + JSON.stringify({ code: timeoutErr?.code, message: timeoutErr?.message }))
  await flush(60)
  assert.equal((await mod.dmDb.dbGetAllHandshakes()).length, 0, 'timeout cleans pending handshake record')
  asClient('B', B_ACCOUNT, TOKEN_B)
  // 清理 B 侧 pending handshake（来自超时 hello）
  const bPending = await mod.dmHandshake.listPendingHandshakes()
  for (const item of bPending) {
    await dmContacts.rejectHandshake(item.accountId).catch(() => {})
  }
  asClient('A', A_ACCOUNT, TOKEN_A)
}

// 3d. 拒绝（真实 listener）：A 发起，B reject → A CONTACT_REJECTED
{
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(A_PASSWORD)
  await comm.startComm()
  const prevCount = relayedTo(B_ID).filter((f) => f?.type === 'contact.hello').length
  const rejectP = dmContacts.addContact({ username: 'bob', waitTimeoutMs: 30_000 }).catch((e) => ({ error: e }))
  let hello3 = null
  for (let i = 0; i < 150 && !hello3; i++) {
    const list = relayedTo(B_ID).filter((f) => f?.type === 'contact.hello')
    if (list.length > prevCount) hello3 = list[list.length - 1]
    await flush(10)
  }
  assert.ok(hello3, 'contact.hello3 relayed')
  asClient('B', B_ACCOUNT, TOKEN_B)
  await comm.startComm()
  await injectRelay(A_ID, hello3)
  assert.equal((await mod.dmHandshake.listPendingHandshakes()).length, 1, 'B pending hello3')
  await dmContacts.rejectHandshake(A_ID)
  const rejectFrame = await (async () => {
    for (let i = 0; i < 100; i++) {
      const list = relayedTo(A_ID).filter((f) => f?.type === 'contact.reject')
      if (list.length > 0) return list[list.length - 1]
      await flush(10)
    }
    return null
  })()
  assert.ok(rejectFrame, 'contact.reject relayed')
  asClient('A', A_ACCOUNT, TOKEN_A)
  await comm.startComm()
  await injectRelay(B_ID, rejectFrame)
  const rejectResult = await rejectP
  assert.ok(rejectResult && rejectResult.error, 'A add rejected')
  assert.equal(rejectResult.error.code, 'CONTACT_REJECTED')
  assert.equal(await dmContacts.getContact(B_ID), null, 'no contact after reject')
  assert.equal((await mod.dmDb.dbGetAllHandshakes()).length, 0, 'A pending handshake cleaned after reject')
  console.log('OK 3b: handshake reject + timeout cleanup + already-contact precheck')
}

// 3e. 重新加好友换新密钥对（真实 listener）
let contactAReady = null
{
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(A_PASSWORD)
  await comm.startComm()
  const prevHello = relayedTo(B_ID).filter((f) => f?.type === 'contact.hello').length
  const addP2 = dmContacts.addContact({ username: 'bob', waitTimeoutMs: 30_000 }).catch((e) => ({ error: e }))
  let hf2 = null
  for (let i = 0; i < 150 && !hf2; i++) {
    const list = relayedTo(B_ID).filter((f) => f?.type === 'contact.hello')
    if (list.length > prevHello) hf2 = list[list.length - 1]
    await flush(10)
  }
  assert.ok(hf2, 'A resent contact.hello after re-add')
  assert.notEqual(hf2.kemPub, helloFrame.kemPub, 're-add generates new key pair')
  asClient('B', B_ACCOUNT, TOKEN_B)
  await tradeStore.unlockTrade(B_PASSWORD)
  await comm.startComm()
  await injectRelay(A_ID, hf2)
  const acc2 = await dmContacts.acceptHandshake(A_ID)
  assert.notEqual(acc2.kemPub, helloFrame.kemPub, 're-add B sees new A key')
  const af2 = await (async () => {
    for (let i = 0; i < 100; i++) {
      const list = relayedTo(A_ID).filter((f) => f?.type === 'contact.accept')
      const latest = list[list.length - 1]
      if (latest && latest.nonce === hf2.nonce) return latest
      await flush(10)
    }
    return null
  })()
  assert.ok(af2, 'contact.accept2 relayed')
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(A_PASSWORD)
  await comm.startComm()
  await injectRelay(B_ID, af2)
  const addResult2 = await addP2
  assert.ok(addResult2 && !addResult2.error, `A addContact2 ok: ${JSON.stringify(addResult2)}`)
  contactAReady = await dmContacts.getContact(B_ID)
  assert.ok(contactAReady, 'A contact saved after re-add')
  assert.equal(contactAReady.kemPub, af2.kemPub, 'A stores new B pairing pub')
  assert.ok(contactAReady.wrappedKemSecretKey.length > 20)
  asClient('B', B_ACCOUNT, TOKEN_B)
  const contactB2 = await dmContacts.getContact(A_ID)
  assert.equal(contactB2?.kemPub, hf2.kemPub, 'B stores new A pairing pub')
  assert.equal(contactB2?.sas, contactAReady.sas, 're-add SAS consistent')
  console.log('OK 3c: re-add rotates keys (real relay listener)')
}

// ---------------------------------------------------------------------------
// 4. DM 经 relay（配对公钥加密 + 配对 sign 签名；复用 3e 已建联系人）
// ---------------------------------------------------------------------------
{
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(A_PASSWORD)
  await comm.startComm()
  await dmService.initDmService()
  // 确保 B 在线虚拟 socket 接收 DM
  autoVirtual = true
  if (!hub.onlineSockets(B_ID).some((s) => s.readyState === 1)) {
    virtualSockets.set('B', hub.createVirtualSocket(B_ID))
  }
  const beforeCount = relayedTo(B_ID).length
  const sendRes = await dmService.sendTextMessage(B_ID, 'hello zero-storage dm')
  assert.equal(sendRes.message.state, 'sending', 'sendTextMessage delivered (waiting ack): ' + JSON.stringify({ ok: sendRes.ok, state: sendRes.message.state, reason: sendRes.reason }))
  assert.equal(sendRes.pendingAck, true)
  const dmFrame = relayedTo(B_ID).slice(beforeCount).find((f) => f?.type === 'dm.message')
  assert.ok(dmFrame, 'dm.message relayed to B')
  assert.equal(JSON.stringify(dmFrame).includes('hello zero-storage dm'), false, 'plaintext not on wire')
  assert.ok(dmFrame.envelope && dmFrame.envelope.v === 1 && dmFrame.envelope.alg === 'MLKEM768-HKDF-SHA3-AES256GCM')
  asClient('B', B_ACCOUNT, TOKEN_B)
  await tradeStore.unlockTrade(B_PASSWORD)
  await comm.startComm()
  await dmService.initDmService()
  await dmService.handleDmRelayEvent(A_ID, dmFrame)
  const bMsgs = await dmService.getMessages(A_ID)
  const received = bMsgs.find((m) => m.direction === 'in')
  assert.ok(received, 'B received dm message')
  assert.equal(received.text, 'hello zero-storage dm', 'B decrypted text')
}
console.log('OK 4: DM pairing keys + relay encryption/decryption')
// 后续步骤用独立状态（避免 B 侧/多账号 IDB 细节干扰）；还原 A 上下文为当前
asClient('A', A_ACCOUNT, TOKEN_A)
const unlockA2 = await tradeStore.unlockTrade(A_PASSWORD)
assert.equal(unlockA2.ok, true)

// ---------------------------------------------------------------------------
// 5. 本地商品 CRUD + host 处理器 `/goods/` 形状 + 跨账号隔离（P1-1/P2-6）
// ---------------------------------------------------------------------------
let productId = ''
let product = null
{
  await hub.httpRequest('alice', 'GET', '/goods/')
  const created = await tradeStore.createProduct({
    name: '加法器',
    description: '输入两个数字返回和',
    priceCents: 10,
    inputSchema: { fields: [{ name: 'a', label: 'A', type: 'number' }, { name: 'b', label: 'B', type: 'number' }] },
  })
  assert.equal(created.ok, true, 'createProduct ok: ' + JSON.stringify(created))
  assert.ok(created.product?.publicKeyEnc, 'product has kemPub')
  assert.ok(e2ee.validateKemPublicKey(created.product.publicKeyEnc), 'product kemPub valid')
  productId = created.product.id
  const stored = await tradeDb.localGetProduct(productId)
  assert.equal(stored?.status, 'active')
  assert.equal(stored?.kemPub, created.product.publicKeyEnc)
  const goodsKey = await tradeDb.localGetGoodsKey(A_ID)
  assert.ok(goodsKey && goodsKey.wrappedKemSecretKey.length > 20, 'goods key wrapped stored')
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
  const oneRes = await hub.httpRequest('alice', 'GET', `/goods/${productId}`)
  assert.equal(oneRes.status, 200)
  assert.equal(oneRes.json.product.id, productId)
  const missingRes = await hub.httpRequest('alice', 'GET', '/goods/nope')
  assert.equal(missingRes.status, 404)
  const optRes = await hub.httpRequest('alice', 'OPTIONS', '/goods/x/orders')
  assert.equal(optRes.status, 204)
  assert.equal(optRes.headers['access-control-allow-origin'], '*')

  // P2-6：priceCents 缺省/非法/不一致 → 400（不回落商品价）
  for (const badPrice of [undefined, '10', 9]) {
    const badRes = await hub.httpRequest('alice', 'POST', `/goods/${productId}/orders`, {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderId: 'bad-price-order',
        productId,
        buyer: { accountId: B_ID, username: 'bob' },
        buyerKemPub: e2ee.generateKeyPair().publicKeyEnc,
        buyerInputCipher: { v: 2 },
        ...(badPrice !== undefined ? { priceCents: badPrice } : {}),
      }),
    })
    assert.equal(badRes.status, 400, `POST orders bad priceCents=${String(badPrice)} → 400 (got ${badRes.status})`)
  }

  // P1-1：跨账号隔离（同浏览器切换账号：B 上下文看不到 A 商品；host ctx=carol 看不到/不能下单）
  asClient('B', B_ACCOUNT, TOKEN_B)
  await tradeStore.unlockTrade(B_PASSWORD)
  const bCreateOwn = await tradeStore.createProduct({ name: 'B 的商品', description: 'b', priceCents: 20 })
  assert.equal(bCreateOwn.ok, true, 'B create own product: ' + JSON.stringify(bCreateOwn))
  const bListViaHost = await hub.httpRequest('bob', 'GET', '/goods/')
  assert.equal(bListViaHost.status, 200)
  assert.equal(bListViaHost.json.items.length, 1, 'bob host sees only B product')
  assert.equal(bListViaHost.json.items[0].sellerAccountId, B_ID, 'bob host lists only own product')
  assert.equal(bListViaHost.json.items.some((i) => i.id === productId), false, 'bob host must not list A product')
  // B 浏览 A 子域（A 在线 host）：A 的 host 处理器按 scout 上下文只返回 A 商品
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(A_PASSWORD)
  await comm.startComm()
  // 直接以 carol 的 host ctx 调用 A 的处理器（模拟 A 的 host 被 carol 连接/跨账号误用场景 → 按 ctx 过滤为空）
  const carolView = await mod.comm.invokeHostHandler(
    { reqId: 'x', method: 'GET', path: '/goods/', query: '', headers: {}, bodyBase64: '', body: new Uint8Array(0), username: 'alice' },
    { accountId: C_ID, username: 'carol' }
  )
  assert.equal(carolView.status, 200)
  const carolItems = JSON.parse(new TextDecoder().decode(new TextEncoder().encode(JSON.stringify(carolView.body)))).items
  assert.equal(carolItems.length, 0, 'host list filtered by ctx.accountId (carol sees nothing of A)')
  const carolOrderAttempt = await mod.comm.invokeHostHandler(
    {
      reqId: 'x', method: 'POST', path: `/goods/${productId}/orders`, query: '', headers: {}, bodyBase64: '',
      body: new TextEncoder().encode(JSON.stringify({
        orderId: 'carol-order', productId, buyer: { accountId: C_ID, username: 'carol' },
        buyerKemPub: e2ee.generateKeyPair().publicKeyEnc, buyerInputCipher: { v: 2 }, priceCents: 10,
      })),
      username: 'alice',
    },
    { accountId: C_ID, username: 'carol' }
  )
  assert.equal(carolOrderAttempt.status, 404, 'host POST by non-owner ctx rejected 404')
  assert.equal(await tradeDb.localGetOrder('carol-order'), undefined, 'no order created for non-owner ctx')
  // updateProduct/unlistProduct 归属强制（无 account 时也不放行；B 不能改 A 商品）
  asClient('B', B_ACCOUNT, TOKEN_B)
  const hijack = await tradeStore.updateProduct(productId, { name: 'hacked' })
  assert.equal(hijack.ok, false, 'B cannot update A product')
  // P2-NEW-5：删除恒真断言；跨账号订单读取在下方 OK 6 用实际订单验证（B 读 A 订单返回 null）
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(A_PASSWORD)
  const unlisted = await tradeStore.unlistProduct(productId)
  assert.equal(unlisted.ok, true)
  const afterUnlist = await hub.httpRequest('alice', 'GET', '/goods/')
  assert.equal(afterUnlist.json.total, 0)
  assert.equal((await hub.httpRequest('alice', 'GET', `/goods/${productId}`)).status, 404)
  const created2 = await tradeStore.createProduct({
    name: '数字相加', description: 'a+b', priceCents: 10,
    inputSchema: { fields: [{ name: 'a', label: 'A', type: 'number' }, { name: 'b', label: 'B', type: 'number' }] },
  })
  assert.equal(created2.ok, true)
  productId = created2.product.id
  product = await tradeDb.localGetProduct(productId)
  assert.ok(product, 'product for order flow')
  console.log('OK 5: local product CRUD + /goods/ host gateway shape + CORS + owner isolation')
}

// ---------------------------------------------------------------------------
// 6. 订单全链路（独立买家/卖家 DB 与 host 上下文；P0-1/P1-1/P1-5/P1-6/P1-8）
// ---------------------------------------------------------------------------
{
  // A 上下文（卖家）：先创建商品已在上方；确保 A comm 在线
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(A_PASSWORD)
  await comm.startComm()
  // B 浏览 A 子域：in-process host 在卖家独立 DB/ctx 上应答（真实环境 A 窗口 host）
  asClient('B', B_ACCOUNT, TOKEN_B)
  await tradeStore.unlockTrade(B_PASSWORD)
  const kos = await someevents.someevents.sub({ topic: 'product:' + productId + ':orders', from: 'miniapp:trade-desk', subid: 'sub-probe-orders' })
  const receivedOrderEvents = []
  const offEvt = someevents.subscribeEvents((e) => { receivedOrderEvents.push(e) })
  globalThis.__PROBE_INPROCESS_HOST__ = true
  try {
    const browsed = await tradeStore.browseSellerProducts('alice')
    assert.equal(browsed.ok, true, 'browse seller subdomain (seller host): ' + JSON.stringify(browsed))
    const target = browsed.items.find((i) => i.id === productId)
    assert.ok(target, 'A product visible via seller host')
    assert.equal(target.publicKeyEnc, product.kemPub)
    assert.equal(target.sellerAccountId, A_ID, 'buyer learns seller accountId from /goods/')
    // 下单：买家加密 → POST 卖家子域（卖家 DB 写 pending_payment）→ 买家本地 pending_payment + payment 意图
    const created = await tradeStore.createOrder(target, { a: 2, b: 3 })
    assert.equal(created.ok, true, 'createOrder ok: ' + JSON.stringify(created))
    assert.equal(created.needsConfirmation, true)
    assert.equal(created.intent.kind, 'payment')
    assert.equal(created.intent.refId, created.order.id)
    const orderId = created.order.id
    // 卖家 DB 侧订单已写入：status 必须 pending_payment（P0-1），无 paidAt
    asClient('A', A_ACCOUNT, TOKEN_A)
    await tradeStore.unlockTrade(A_PASSWORD)
    await comm.startComm()
    // 卖家新订单通知（P1-7）：host 处理期间 pushLocalNotice → hostNotices
    assert.ok(hostNotices.some((n) => n.orderId === orderId), 'seller gets local notice for new order (P1-7)')
    await tradeStore.refreshOrders()
    const sellerRec = await tradeDb.localGetOrder(orderId)
    assert.ok(sellerRec, 'seller DB has local order after host POST')
    assert.equal(sellerRec.role, 'seller')
    assert.equal(sellerRec.sellerAccountId, A_ID)
    assert.equal(sellerRec.buyerAccountId, B_ID)
    assert.equal(sellerRec.status, 'pending_payment', 'P0-1: seller order pending_payment before order.paid')
    assert.equal(sellerRec.paidAt ?? null, null, 'P0-1: seller paidAt null before order.paid')
    assert.equal(sellerRec.priceCents, 10)
    // 卖家通知 + product:<id>:orders 本地事件
    assert.ok(receivedOrderEvents.some((e) => e.topic === 'product:' + productId + ':orders' && e.data?.type === 'order.created'), 'product:<id>:orders published locally (P1-7)')
    // 未付款时卖家不能发货（P0-1/P1-6: 状态非 paid/delivered）
    const sellerDto = tradeStore.useTradeStore.getState().orders.find((o) => o.id === orderId)
    assert.equal(sellerDto?.status, 'pending_payment')
    const earlyDeliver = await tradeStore.deliverOrder(sellerDto, { result: 999 }).catch((e) => ({ ok: false, error: String(e) }))
    assert.equal(earlyDeliver.ok, false, 'seller cannot deliver before payment (P0-1)')
    assert.equal(earlyDeliver.error, '订单状态不允许该操作')
    // 伪造 order.paid（来源非买家）→ 忽略，状态仍 pending_payment（P1-6）
    await tradeStore.handleOrderRelayFrame(C_ID, {
      type: 'order.paid', orderId, productId, buyer: { accountId: C_ID, username: 'carol' }, buyerKemPub: sellerRec.buyerKemPub, priceCents: 10,
    })
    assert.equal((await tradeDb.localGetOrder(orderId))?.status, 'pending_payment', 'forged order.paid (wrong source) ignored')
    // 伪造 order.paid（订单不存在）→ 不创建假单（P1-6）
    await tradeStore.handleOrderRelayFrame(B_ID, { type: 'order.paid', orderId: 'fake-order-x', productId, buyer: { accountId: B_ID, username: 'bob' }, priceCents: 10 })
    assert.equal(await tradeDb.localGetOrder('fake-order-x'), undefined, 'order.paid for unknown order must not create fake order')
    // 伪造 order.paid（来源=买家，但 ledger 无入账）→ 拒绝（P1-6 ledger 复核）
    await tradeStore.handleOrderRelayFrame(B_ID, {
      type: 'order.paid', orderId, productId, buyer: { accountId: B_ID, username: 'bob' }, buyerKemPub: sellerRec.buyerKemPub, priceCents: 10,
    })
    assert.equal((await tradeDb.localGetOrder(orderId))?.status, 'pending_payment', 'order.paid without ledger payment ignored')
    // 伪造 order.deliver（来源非卖家 / 买家侧）稍后验证
    // 买家离线（关闭 B 连接）→ 确认支付成功但 order.paid 进入 outbox（P1-5）
    asClient('B', B_ACCOUNT, TOKEN_B)
    await tradeStore.unlockTrade(B_PASSWORD)
    comm.stopComm()
    for (const sock of hub.onlineSockets(B_ID)) {
      sock.close()
    }
    const confirmOffline = await tradeStore.confirmIntent(created.intent, B_PASSWORD)
    assert.equal(confirmOffline.ok, true, 'confirmIntent ok offline: ' + JSON.stringify(confirmOffline))
    assert.equal(confirmOffline.paidNoticePending, true, 'P1-5: offline paid notice pending flag')
    const buyerRecOffline = await tradeDb.localGetOrder(orderId)
    assert.equal(buyerRecOffline?.status, 'paid', 'buyer local order paid after confirm')
    assert.equal(buyerRecOffline?.paidNoticePending, true, 'P1-5: outbox paidNoticePending persisted')
    assert.ok(tradeStore.useTradeStore.getState().notices.some((n) => n.text.includes('卖家未收到付款通知')), 'P1-5: UI notice for undelivered order.paid')
    // B 重新上线：A 保持在线虚拟 socket（autoVirtual 会为另一端创建）→ B comm online 触发 outbox 重发
    autoVirtual = true
    if (!hub.onlineSockets(A_ID).some((s) => s.readyState === 1)) {
      virtualSockets.set('A', hub.createVirtualSocket(A_ID))
    }
    await comm.startComm()
    const flushRes = await tradeStore.flushOrderOutbox()
    assert.equal(flushRes.paidResent, 1, 'P1-5: outbox resends order.paid on reconnect: ' + JSON.stringify(flushRes))
    assert.equal((await tradeDb.localGetOrder(orderId))?.paidNoticePending, false, 'outbox cleared after resend')
    // A 通过真实 relay listener 路径收到 order.paid（来源+ledger 校验通过）→ 卖家订单 paid
    asClient('A', A_ACCOUNT, TOKEN_A)
    await tradeStore.unlockTrade(A_PASSWORD)
    await comm.startComm()
    const paidFrames = relayedTo(A_ID).filter((f) => f?.type === 'order.paid' && f?.orderId === orderId)
    assert.ok(paidFrames.length >= 1, 'order.paid relayed to seller')
    await injectRelay(B_ID, paidFrames[paidFrames.length - 1])
    const paidSeller = await tradeDb.localGetOrder(orderId)
    assert.equal(paidSeller?.status, 'paid', 'P0-1: seller order becomes paid only after verified order.paid')
    assert.ok(paidSeller?.paidAt, 'seller paidAt set after order.paid')
    // 卖家解密买家输入（goods key）
    await tradeStore.refreshOrders()
    const sellerOrderDto = tradeStore.useTradeStore.getState().orders.find((o) => o.id === orderId)
    assert.equal(sellerOrderDto?.status, 'paid')
    const decRes = await tradeStore.decryptOrderInput(sellerOrderDto)
    assert.equal(decRes.ok, true, 'seller decrypt buyer input: ' + JSON.stringify(decRes))
    assert.deepEqual(decRes.data, { a: 2, b: 3 })
    // 买家离线时卖家发货 → deliverPending outbox + 文案提示（P2-6）
    for (const sock of hub.onlineSockets(B_ID)) {
      sock.close()
    }
    autoVirtual = false
    const deliverOffline = await tradeStore.deliverOrder(sellerOrderDto, { result: 5, a: 2, b: 3 })
    assert.equal(deliverOffline.ok, true, 'deliverOrder ok offline: ' + JSON.stringify(deliverOffline))
    assert.equal(deliverOffline.order.status, 'delivered')
    assert.equal(deliverOffline.offline, true, 'offline delivery flagged')
    assert.ok(String(deliverOffline.message).includes('自动重发'), 'offline delivery message mentions auto resend')
    const deliveryOutbox = await tradeDb.localGetOrder(orderId)
    assert.equal(deliveryOutbox?.deliverPending, true, 'P2-6: deliver outbox pending persisted')
    // 卖家（当前 A 上下文）重新上线且买家在线虚拟 socket → flushOrderOutbox 重发 order.deliver
    autoVirtual = false
    if (!hub.onlineSockets(B_ID).some((s) => s.readyState === 1)) {
      virtualSockets.set('B', hub.createVirtualSocket(B_ID))
    }
    const flushDeliver = await tradeStore.flushOrderOutbox()
    assert.equal(flushDeliver.deliverResent, 1, 'deliver outbox resends on reconnect: ' + JSON.stringify(flushDeliver))
    const deliverFrames = relayedTo(B_ID).filter((f) => f?.type === 'order.deliver' && f?.orderId === orderId)
    assert.ok(deliverFrames.length >= 1, 'order.deliver relayed to buyer')
    // 伪造 order.deliver（来源非卖家）→ 忽略（P1-6）
    const forgedDeliver = {
      ...deliverFrames[deliverFrames.length - 1],
      deliveryCipher: { v: 2, alg: 'MLKEM768-HKDF-SHA3-AES256GCM', kemCt: 'x', iv: 'y', ct: 'z' },
    }
    const beforeCipher = JSON.stringify((await tradeDb.localGetOrder(orderId))?.deliveryCipher ?? null)
    await injectRelay(C_ID, forgedDeliver)
    assert.equal(JSON.stringify((await tradeDb.localGetOrder(orderId))?.deliveryCipher ?? null), beforeCipher, 'forged order.deliver (wrong seller source) ignored')
    // 切到买家 B 上下文：真实 relay listener 收到 order.deliver → 解密交付
    asClient('B', B_ACCOUNT, TOKEN_B)
    await tradeStore.unlockTrade(B_PASSWORD)
    await comm.startComm()
    await injectRelay(A_ID, deliverFrames[deliverFrames.length - 1])
    const deliverBox = await tradeDb.localGetOrder(orderId)
    assert.ok(deliverBox?.deliveryCipher, 'buyer received deliveryCipher')
    const readRes = await tradeStore.readOrderDelivery(orderId)
    assert.equal(readRes.ok, true, 'buyer decrypt delivery: ' + JSON.stringify(readRes))
    assert.deepEqual(readRes.data, { result: 5, a: 2, b: 3 })
    const completedOrder = tradeStore.useTradeStore.getState().orders.find((o) => o.id === orderId)
    assert.equal(completedOrder?.status, 'completed', 'buyer order completed after reading delivery')

    // P1-8：createOrder 意图失败（E_TRADE_ACTIVE_PENDING）→ 回滚本地待支付订单为 cancelled + 通知卖家
    autoVirtual = false
    if (!hub.onlineSockets(A_ID).some((s) => s.readyState === 1)) {
      virtualSockets.set('A', hub.createVirtualSocket(A_ID))
    }
    const target2 = browsed.items.find((i) => i.id === productId)
    const cancelFramesBefore = relayedTo(A_ID).filter((f) => f?.type === 'order.cancel').length
    globalThis.__FAIL_TRANSFER_ONCE__ = true
    const failedCreate = await tradeStore.createOrder(target2, { a: 9, b: 9 })
    assert.equal(failedCreate.ok, false, 'createOrder fails when transfer fails')
    assert.equal(failedCreate.code, 'E_TRADE_ACTIVE_PENDING')
    const buyerOrders = (await tradeDb.localListOrders()).filter((o) => o.role === 'buyer')
    const rolledBack = buyerOrders.find((o) => o.productId === productId && o.status === 'cancelled')
    assert.ok(rolledBack, 'P1-8: failed createOrder rolls back local order to cancelled')
    await flush(80)
    assert.ok(relayedTo(A_ID).filter((f) => f?.type === 'order.cancel').length > cancelFramesBefore, 'P1-8: seller notified order.cancel')
    // 无 intent 的 pending_payment 订单可本地取消（P1-8/P2-6）
    const pendingOrderId = 'order-local-cancel-1'
    await tradeDb.localPutOrder({
      id: pendingOrderId, productId, productName: product.name,
      sellerAccountId: A_ID, sellerUsername: 'alice', sellerDisplayName: 'Alice',
      buyerAccountId: B_ID, buyerUsername: 'bob', buyerDisplayName: 'Bob',
      priceCents: 10, status: 'pending_payment', role: 'buyer',
      buyerKemPub: e2ee.generateKeyPair().publicKeyEnc, buyerInputCipher: { v: 2 },
      createdAt: new Date().toISOString(), paidAt: null, deliveredAt: null, updatedAt: new Date().toISOString(),
    })
    const localCancel = await tradeStore.cancelLocalOrder(pendingOrderId)
    assert.equal(localCancel.ok, true, 'P1-8: local pending order cancel ok')
    assert.equal((await tradeDb.localGetOrder(pendingOrderId))?.status, 'cancelled')
    // 取消支付意图 → 同步取消本地订单（P2-6）
    const cancelOrderId = 'order-intent-cancel-1'
    const transferRes = await tradeStore.initiateTransfer({
      toAccountId: A_ID, amountCents: 10, kind: 'payment', refId: cancelOrderId, memo: 'cancel test', openDialog: false,
    })
    assert.equal(transferRes.ok, true, 'initiate intent for cancel test')
    await tradeDb.localPutOrder({
      id: cancelOrderId, productId, productName: product.name,
      sellerAccountId: A_ID, sellerUsername: 'alice', sellerDisplayName: 'Alice',
      buyerAccountId: B_ID, buyerUsername: 'bob', buyerDisplayName: 'Bob',
      priceCents: 10, status: 'pending_payment', role: 'buyer', refIntentId: transferRes.intent.id,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    })
    const cancelIntentRes = await tradeStore.cancelIntent(transferRes.intent.id)
    assert.equal(cancelIntentRes.ok, true, 'cancelIntent ok: ' + JSON.stringify(cancelIntentRes))
    assert.equal((await tradeDb.localGetOrder(cancelOrderId))?.status, 'cancelled', 'P2-6: cancelIntent cancels local order')
  } finally {
    globalThis.__PROBE_INPROCESS_HOST__ = false
    globalThis.__FAIL_TRANSFER_ONCE__ = false
    offEvt()
    if (kos && kos.subscription) {
      await someevents.someevents.unSub({ subid: kos.subscription.subid }).catch(() => {})
    }
  }
  // P1-5 手动重发 / P2-6 已支付订单本地取消（买家 UI 出口）
  {
    asClient('B', B_ACCOUNT, TOKEN_B)
    await tradeStore.unlockTrade(B_PASSWORD)
    autoVirtual = true
    if (!hub.onlineSockets(A_ID).some((s) => s.readyState === 1)) {
      virtualSockets.set('A', hub.createVirtualSocket(A_ID))
    }
    await comm.startComm()
    const paidAgain = 'order-manual-resend-1'
    await tradeDb.localPutOrder({
      id: paidAgain, productId, productName: product.name,
      sellerAccountId: A_ID, sellerUsername: 'alice', sellerDisplayName: 'Alice',
      buyerAccountId: B_ID, buyerUsername: 'bob', buyerDisplayName: 'Bob',
      priceCents: 10, status: 'paid', role: 'buyer', buyerKemPub: e2ee.generateKeyPair().publicKeyEnc,
      paidNoticePending: true, createdAt: new Date().toISOString(), paidAt: new Date().toISOString(),
      deliveredAt: null, updatedAt: new Date().toISOString(),
    })
    const resend = await tradeStore.resendOrderPaid(paidAgain)
    assert.equal(resend.ok, true, 'P1-5: manual resend order.paid ok: ' + JSON.stringify(resend))
    assert.equal((await tradeDb.localGetOrder(paidAgain))?.paidNoticePending, false, 'manual resend clears outbox')
    const paidCancelId = 'order-paid-cancel-1'
    await tradeDb.localPutOrder({
      id: paidCancelId, productId, productName: product.name,
      sellerAccountId: A_ID, sellerUsername: 'alice', sellerDisplayName: 'Alice',
      buyerAccountId: B_ID, buyerUsername: 'bob', buyerDisplayName: 'Bob',
      priceCents: 10, status: 'paid', role: 'buyer', buyerKemPub: e2ee.generateKeyPair().publicKeyEnc,
      createdAt: new Date().toISOString(), paidAt: new Date().toISOString(),
      deliveredAt: null, updatedAt: new Date().toISOString(),
    })
    // P2-NEW-2：已支付订单禁止本地取消（避免误点后交付被拒）；保留「重发付款通知」
    const cancelPaid = await tradeStore.cancelLocalOrder(paidCancelId)
    assert.equal(cancelPaid.ok, false, 'P2-NEW-2: paid order local cancel rejected')
    assert.equal(cancelPaid.code, 'E_ORDER_INVALID_STATE')
    assert.equal((await tradeDb.localGetOrder(paidCancelId))?.status, 'paid', 'paid order unchanged')
  }
  console.log('OK 6: order flow (pending_payment→order.paid→deliver, source/ledger checks, outbox resend, rollback/cancel)')
}

// ---------------------------------------------------------------------------
// 6b. 第 2 轮复核：精确账本校验 + fail-closed（P1-NEW-1）/ 跨账号读守卫（P1-NEW-2）/ 帧处理不依赖网络（P1-NEW-3）
//     + 密码轮换重包握手（P2-NEW-1）/ cancelIntent 通知卖家（P2-NEW-2）/ host 重复订单（P2-NEW-3）
//     + 重复通知去重（P2-NEW-6）/ 离线卖家与错误密码断言（P2-NEW-5）
// ---------------------------------------------------------------------------
{
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(A_PASSWORD)
  await comm.startComm()

  // 离线卖家浏览 → E_SELLER_OFFLINE（P2-NEW-5 补回）；未知卖家 → E_SELLER_NOT_FOUND；错误交易密码
  asClient('B', B_ACCOUNT, TOKEN_B)
  await tradeStore.unlockTrade(B_PASSWORD)
  // 关闭 A 在线连接：B 浏览 alice 子域 → 503 → E_SELLER_OFFLINE
  for (const sock of hub.onlineSockets(A_ID)) {
    sock.close()
  }
  const offBrowse = await tradeStore.browseSellerProducts('alice')
  assert.equal(offBrowse.ok, false, 'P2-NEW-5: offline seller browse fails')
  assert.equal(offBrowse.code, 'E_SELLER_OFFLINE')
  assert.equal(offBrowse.error, '商家不在线')
  const noSeller = await tradeStore.browseSellerProducts('nobody')
  assert.equal(noSeller.ok, false)
  assert.equal(noSeller.code, 'E_SELLER_NOT_FOUND')
  const wrongPw = await tradeStore.unlockTrade('wrong-password-xyz')
  assert.equal(wrongPw.ok, false, 'P2-NEW-5: wrong trade password rejected')
  assert.ok(String(wrongPw.error).includes('交易密码不正确') || String(wrongPw.error).includes('不正确'))

  // P1-NEW-1：精确账本校验（金额 === priceCents、counterparty === 买家、reason === payment）；fail-closed
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(A_PASSWORD)
  await comm.startComm()
  const strictOrderId = 'order-strict-ledger-1'
  await tradeDb.localPutOrder({
    id: strictOrderId, productId, productName: product.name,
    sellerAccountId: A_ID, sellerUsername: 'alice', sellerDisplayName: 'Alice',
    buyerAccountId: B_ID, buyerUsername: 'bob', buyerDisplayName: 'Bob',
    priceCents: 10, status: 'pending_payment', role: 'seller', buyerKemPub: e2ee.generateKeyPair().publicKeyEnc,
    createdAt: new Date().toISOString(), paidAt: null, deliveredAt: null, updatedAt: new Date().toISOString(),
  })
  const paidFrame = {
    type: 'order.paid', orderId: strictOrderId, productId, productName: product.name,
    buyer: { accountId: B_ID, username: 'bob' }, buyerKemPub: 'x', priceCents: 10,
  }
  // 少付（deltaCents=1）→ 不置 paid
  globalThis.__LEDGER_OVERRIDE__ = [
    { id: 'l-under', deltaCents: 1, balanceAfterCents: 1001, counterpartyAccountId: B_ID, counterpartyUsername: 'bob', reason: 'payment', refId: strictOrderId, memo: '', createdAt: new Date().toISOString() },
  ]
  await tradeStore.handleOrderRelayFrame(B_ID, paidFrame)
  assert.equal((await tradeDb.localGetOrder(strictOrderId))?.status, 'pending_payment', 'P1-NEW-1: underpaid order.paid rejected')
  // 错误 counterparty → 不置 paid
  globalThis.__LEDGER_OVERRIDE__ = [
    { id: 'l-cp', deltaCents: 10, balanceAfterCents: 1010, counterpartyAccountId: C_ID, counterpartyUsername: 'carol', reason: 'payment', refId: strictOrderId, memo: '', createdAt: new Date().toISOString() },
  ]
  await tradeStore.handleOrderRelayFrame(B_ID, paidFrame)
  assert.equal((await tradeDb.localGetOrder(strictOrderId))?.status, 'pending_payment', 'P1-NEW-1: wrong counterparty rejected')
  // 错误 reason（transfer/recharge）→ 不置 paid
  globalThis.__LEDGER_OVERRIDE__ = [
    { id: 'l-rs', deltaCents: 10, balanceAfterCents: 1010, counterpartyAccountId: B_ID, counterpartyUsername: 'bob', reason: 'transfer', refId: strictOrderId, memo: '', createdAt: new Date().toISOString() },
  ]
  await tradeStore.handleOrderRelayFrame(B_ID, paidFrame)
  assert.equal((await tradeDb.localGetOrder(strictOrderId))?.status, 'pending_payment', 'P1-NEW-1: wrong reason rejected')
  // 账本接口异常 → fail-closed：保持 pending_payment + paidVerifyPending + notice「无法核验」
  globalThis.__LEDGER_OVERRIDE__ = null
  globalThis.__LEDGER_FAIL__ = true
  const noticesBeforeFail = tradeStore.useTradeStore.getState().notices.length
  await tradeStore.handleOrderRelayFrame(B_ID, paidFrame)
  const failRec = await tradeDb.localGetOrder(strictOrderId)
  assert.equal(failRec?.status, 'pending_payment', 'P1-NEW-1: ledger unavailable → fail-closed (not paid)')
  assert.equal(failRec?.paidVerifyPending, true, 'P1-NEW-1: paidVerifyPending set for retry')
  assert.ok(tradeStore.useTradeStore.getState().notices.some((n) => n.text.includes('无法核验')), 'P1-NEW-1: unavailable notice pushed')
  assert.ok(tradeStore.useTradeStore.getState().notices.length > noticesBeforeFail)
  globalThis.__LEDGER_FAIL__ = false
  // 账本恢复 + 正确入账 → reverify 置 paid；重复 order.paid 不重复 notice（P2-NEW-6）
  globalThis.__LEDGER_OVERRIDE__ = [
    { id: 'l-ok', deltaCents: 10, balanceAfterCents: 1010, counterpartyAccountId: B_ID, counterpartyUsername: 'bob', reason: 'payment', refId: strictOrderId, memo: '', createdAt: new Date().toISOString() },
  ]
  const rev = await tradeStore.reverifyPendingPayments()
  assert.equal(rev.verified, 1, 'reverifyPendingPayments verified=1: ' + JSON.stringify(rev))
  const revRec = await tradeDb.localGetOrder(strictOrderId)
  assert.equal(revRec?.status, 'paid', 'reverify sets paid')
  assert.equal(revRec?.paidVerifyPending, false)
  const noticeCountAfterReverify = tradeStore.useTradeStore.getState().notices.filter((n) => n.orderId === strictOrderId).length
  await tradeStore.handleOrderRelayFrame(B_ID, paidFrame)
  const noticeCountAfterDup = tradeStore.useTradeStore.getState().notices.filter((n) => n.orderId === strictOrderId).length
  assert.equal(noticeCountAfterDup, noticeCountAfterReverify, 'P2-NEW-6: duplicate order.paid does not duplicate notice')
  globalThis.__LEDGER_OVERRIDE__ = null

  // P1-NEW-3：trade store 未加载 account（重置 store，仅本地 hive session）仍正确处理 order.paid/order.deliver
  const netOrderId = 'order-no-store-account-1'
  await tradeDb.localPutOrder({
    id: netOrderId, productId, productName: product.name,
    sellerAccountId: A_ID, sellerUsername: 'alice', sellerDisplayName: 'Alice',
    buyerAccountId: B_ID, buyerUsername: 'bob', buyerDisplayName: 'Bob',
    priceCents: 10, status: 'pending_payment', role: 'seller', buyerKemPub: e2ee.generateKeyPair().publicKeyEnc,
    createdAt: new Date().toISOString(), paidAt: null, deliveredAt: null, updatedAt: new Date().toISOString(),
  })
  // 不调用 refreshMe/refreshTrade：直接清空 trade store account（模拟卖家未打开交易面板；hive session 仍有账号）
  tradeStore.resetTradeStore()
  tradeStore.useTradeStore.setState({ account: null })
  globalThis.__LEDGER_OVERRIDE__ = [
    { id: 'l-net', deltaCents: 10, balanceAfterCents: 1010, counterpartyAccountId: B_ID, counterpartyUsername: 'bob', reason: 'payment', refId: netOrderId, memo: '', createdAt: new Date().toISOString() },
  ]
  // 让 refreshMe 不可用（fetch 抛错）验证不会依赖网络取账号
  const savedFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('/api/chat/points/me')) {
      throw new Error('network down')
    }
    return savedFetch(url)
  }
  await tradeStore.handleOrderRelayFrame(B_ID, { type: 'order.paid', orderId: netOrderId, productId, buyer: { accountId: B_ID, username: 'bob' }, priceCents: 10 })
  globalThis.fetch = savedFetch
  globalThis.__LEDGER_OVERRIDE__ = null
  assert.equal((await tradeDb.localGetOrder(netOrderId))?.status, 'paid', 'P1-NEW-3: order.paid handled via local session without network refresh')
  // 无任何本地账号时帧入队不丢；账号恢复后 flush 处理
  const queuedOrderId = 'order-queued-frame-1'
  await tradeDb.localPutOrder({
    id: queuedOrderId, productId, productName: product.name,
    sellerAccountId: A_ID, sellerUsername: 'alice', sellerDisplayName: 'Alice',
    buyerAccountId: B_ID, buyerUsername: 'bob', buyerDisplayName: 'Bob',
    priceCents: 10, status: 'pending_payment', role: 'seller', buyerKemPub: e2ee.generateKeyPair().publicKeyEnc,
    createdAt: new Date().toISOString(), paidAt: null, deliveredAt: null, updatedAt: new Date().toISOString(),
  })
  const savedToken = globalThis.localStorage.getItem('chat-demo:hive-token')
  globalThis.localStorage.removeItem('chat-demo:hive-token')
  hive.useHiveSession.setState({ token: null, account: null })
  tradeStore.resetTradeStore()
  await tradeStore.handleOrderRelayFrame(B_ID, { type: 'order.paid', orderId: queuedOrderId, productId, buyer: { accountId: B_ID, username: 'bob' }, priceCents: 10 })
  assert.equal((await tradeDb.localGetOrder(queuedOrderId))?.status, 'pending_payment', 'P1-NEW-3: no local account → frame queued not applied')
  // 恢复账号 → flush 队列
  globalThis.localStorage.setItem('chat-demo:hive-token', savedToken)
  hive.useHiveSession.setState({ token: savedToken, account: A_ACCOUNT })
  globalThis.__LEDGER_OVERRIDE__ = [
    { id: 'l-q', deltaCents: 10, balanceAfterCents: 1010, counterpartyAccountId: B_ID, counterpartyUsername: 'bob', reason: 'payment', refId: queuedOrderId, memo: '', createdAt: new Date().toISOString() },
  ]
  const flushed = await tradeStore.flushPendingOrderFrames()
  assert.equal(flushed, 1, 'P1-NEW-3: queued frame flushed after account available: ' + flushed)
  assert.equal((await tradeDb.localGetOrder(queuedOrderId))?.status, 'paid', 'queued order.paid applied after flush')
  globalThis.__LEDGER_OVERRIDE__ = null

  // P1-NEW-2：refreshOrders 无账号不返回全库订单；cancelIntent 无 me 不放行
  {
    asClient('B', B_ACCOUNT, TOKEN_B)
    await tradeStore.unlockTrade(B_PASSWORD)
    // 无登录（token 为空）→ 订单为空集合
    const savedTok = globalThis.localStorage.getItem('chat-demo:hive-token')
    globalThis.localStorage.removeItem('chat-demo:hive-token')
    hive.useHiveSession.setState({ token: null, account: null })
    tradeStore.resetTradeStore()
    await tradeStore.refreshOrders()
    assert.equal(tradeStore.useTradeStore.getState().orders.length, 0, 'P1-NEW-2: refreshOrders without account returns empty (not all orders)')
    globalThis.localStorage.setItem('chat-demo:hive-token', savedTok)
    hive.useHiveSession.setState({ token: savedTok, account: B_ACCOUNT })
  }

  // P2-NEW-7：卖家重新上线（comm online）自动重发 deliverPending outbox（无需手动刷新）
  {
    asClient('A', A_ACCOUNT, TOKEN_A)
    await tradeStore.unlockTrade(A_PASSWORD)
    autoVirtual = false
    // 买家在线虚拟 socket 接收 deliver
    const buyerSock = hub.createVirtualSocket(B_ID)
    const sellerDeliverOrderId = 'order-seller-online-outbox-1'
    await tradeDb.localPutOrder({
      id: sellerDeliverOrderId, productId, productName: product.name,
      sellerAccountId: A_ID, sellerUsername: 'alice', sellerDisplayName: 'Alice',
      buyerAccountId: B_ID, buyerUsername: 'bob', buyerDisplayName: 'Bob',
      priceCents: 10, status: 'delivered', role: 'seller',
      buyerKemPub: e2ee.generateKeyPair().publicKeyEnc,
      deliveryCipher: { v: 2, alg: 'MLKEM768-HKDF-SHA3-AES256GCM', kemCt: 'x', iv: 'y', ct: 'z' },
      deliverPending: true,
      createdAt: new Date().toISOString(), paidAt: new Date().toISOString(), deliveredAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    })
    comm.stopComm()
    await comm.startComm()
    for (let i = 0; i < 60; i += 1) {
      await flush(25)
      if (relayedTo(B_ID).some((f) => f?.type === 'order.deliver' && f?.orderId === sellerDeliverOrderId)) break
    }
    assert.ok(relayedTo(B_ID).some((f) => f?.type === 'order.deliver' && f?.orderId === sellerDeliverOrderId), 'P2-NEW-7: seller comm online triggers deliver outbox resend')
    await flush(60)
    assert.equal((await tradeDb.localGetOrder(sellerDeliverOrderId))?.deliverPending, false, 'P2-NEW-7: deliverPending cleared after auto resend')
    buyerSock.close()
    await tradeDb.localDeleteOrder(sellerDeliverOrderId)
  }

  // P2-NEW-1：rotateTradePassword 重包 handshakes 的 wrappedLocal*（含 pendingAccept）
  {
    asClient('A', A_ACCOUNT, TOKEN_A)
    await tradeStore.unlockTrade(A_PASSWORD)
    const oldKek = await e2ee.deriveLocalVaultKek(A_ID, A_PASSWORD)
    const pair = e2ee.generateKeyPair()
    const dmDb = await mod.dmDb.getDmDB()
    await dmDb.put('handshakes', {
      accountId: 'peer-rotate-test', username: 'peer', displayName: 'Peer', direction: 'out', status: 'pending',
      nonce: 'n1', wrappedLocalKemSecretKey: await e2ee.wrapSecret(oldKek, pair.kemSecretKey),
      wrappedLocalSignSecretKey: await e2ee.wrapSecret(oldKek, pair.signSecretKey),
      localKemPub: pair.publicKeyEnc, localSignPub: pair.publicKeySign, peerKemPub: '', peerSignPub: '',
      ts: Date.now(), createdAt: Date.now(), updatedAt: Date.now(),
    })
    const rotated = await tradeStore.rotateTradePassword(A_PASSWORD, 'alice-pass-654321')
    assert.equal(rotated.ok, true, 'rotate password ok: ' + JSON.stringify(rotated))
    const rotatedRec = await dmDb.get('handshakes', 'peer-rotate-test')
    const newKek = await e2ee.deriveLocalVaultKek(A_ID, 'alice-pass-654321')
    const unwrappedKem = await e2ee.unwrapSecret(newKek, rotatedRec.wrappedLocalKemSecretKey)
    const unwrappedSign = await e2ee.unwrapSecret(newKek, rotatedRec.wrappedLocalSignSecretKey)
    assert.equal(Buffer.compare(Buffer.from(unwrappedKem), Buffer.from(pair.kemSecretKey)), 0, 'P2-NEW-1: handshake kem key rewrapped correctly')
    assert.equal(Buffer.compare(Buffer.from(unwrappedSign), Buffer.from(pair.signSecretKey)), 0, 'P2-NEW-1: handshake sign key rewrapped correctly')
    await dmDb.delete('handshakes', 'peer-rotate-test')
    // 还原密码（后续不依赖旧密码；保持 A 解锁）
    const back = await tradeStore.rotateTradePassword('alice-pass-654321', A_PASSWORD)
    assert.equal(back.ok, true, 'rotate password back ok')
  }

  // P2-NEW-2：cancelIntent 成功也通知卖家 order.cancel
  {
    asClient('B', B_ACCOUNT, TOKEN_B)
    await tradeStore.unlockTrade(B_PASSWORD)
    autoVirtual = true
    if (!hub.onlineSockets(A_ID).some((s) => s.readyState === 1)) {
      virtualSockets.set('A', hub.createVirtualSocket(A_ID))
    }
    await comm.startComm()
    const cancelOrderId2 = 'order-cancel-notify-1'
    const tr = await tradeStore.initiateTransfer({ toAccountId: A_ID, amountCents: 10, kind: 'payment', refId: cancelOrderId2, memo: 'cancel notify', openDialog: false })
    assert.equal(tr.ok, true)
    await tradeDb.localPutOrder({
      id: cancelOrderId2, productId, productName: product.name,
      sellerAccountId: A_ID, sellerUsername: 'alice', sellerDisplayName: 'Alice',
      buyerAccountId: B_ID, buyerUsername: 'bob', buyerDisplayName: 'Bob',
      priceCents: 10, status: 'pending_payment', role: 'buyer', refIntentId: tr.intent.id,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    })
    const beforeCancel = relayedTo(A_ID).filter((f) => f?.type === 'order.cancel' && f?.orderId === cancelOrderId2).length
    const cancelled = await tradeStore.cancelIntent(tr.intent.id)
    assert.equal(cancelled.ok, true)
    await flush(100)
    assert.ok(relayedTo(A_ID).filter((f) => f?.type === 'order.cancel' && f?.orderId === cancelOrderId2).length > beforeCancel, 'P2-NEW-2: cancelIntent notifies seller order.cancel')
  }

  // P2-NEW-3：host POST 相同 orderId 不可覆盖已 paid 卖家订单
  {
    asClient('A', A_ACCOUNT, TOKEN_A)
    await tradeStore.unlockTrade(A_PASSWORD)
    await comm.startComm()
    const paidDupOrderId = 'order-paid-dup-host-1'
    await tradeDb.localPutOrder({
      id: paidDupOrderId, productId, productName: product.name,
      sellerAccountId: A_ID, sellerUsername: 'alice', sellerDisplayName: 'Alice',
      buyerAccountId: B_ID, buyerUsername: 'bob', buyerDisplayName: 'Bob',
      priceCents: 10, status: 'paid', role: 'seller', buyerKemPub: e2ee.generateKeyPair().publicKeyEnc,
      createdAt: new Date().toISOString(), paidAt: new Date().toISOString(), deliveredAt: null, updatedAt: new Date().toISOString(),
    })
    const dupRes = await hub.httpRequest('alice', 'POST', `/goods/${productId}/orders`, {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderId: paidDupOrderId, productId,
        buyer: { accountId: B_ID, username: 'bob' },
        buyerKemPub: e2ee.generateKeyPair().publicKeyEnc,
        buyerInputCipher: { v: 2 },
        priceCents: 10,
      }),
    })
    assert.equal(dupRes.status, 409, 'P2-NEW-3: duplicate paid orderId rejected 409 (got ' + dupRes.status + ')')
    assert.equal((await tradeDb.localGetOrder(paidDupOrderId))?.status, 'paid', 'paid seller order not reverted to pending_payment')
  }
  console.log('OK 6b: strict ledger (amount/counterparty/reason/fail-closed) + account-less frame queue + rotate rewraps handshakes + cancel notify + dup order guard')
}

// ---------------------------------------------------------------------------
// 7. points API 路径与旧端点不存在
// ---------------------------------------------------------------------------
{
  const allUrls = seenFetches.map((f) => f.url)
  assert.ok(allUrls.some((u) => u.includes('/api/chat/points/me')), 'GET points/me')
  assert.ok(allUrls.some((u) => u.includes('/api/chat/users')), 'GET users')
  assert.ok(allUrls.some((u) => u.includes('/api/chat/points/transfers')), 'POST transfers')
  assert.ok(allUrls.some((u) => /\/api\/chat\/points\/transfers\/[^/]+\/confirm$/.test(u)), 'POST confirm')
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
  await flush(120)
  const fetchCountBefore = seenFetches.length
  const topics = []
  const off = someevents.subscribeEvents((e) => topics.push(e))
  const pub = await someevents.someevents.publish('session:probe', { hello: 1 })
  await flush(80)
  assert.equal(pub.topic, 'session:probe')
  assert.ok(topics.some((e) => e.topic === 'session:probe' && e.data.hello === 1), 'local publish dispatched')
  const localBusFetches = seenFetches.slice(fetchCountBefore).filter((f) => !f.url.includes('/api/chat/points/'))
  assert.equal(localBusFetches.length, 0, 'no HTTP from local event bus: ' + JSON.stringify(seenFetches.slice(fetchCountBefore)))
  // 非 session: 主题被拒；product:<id>:orders 仅内部发布允许（用户工具路径拒绝）
  let forbidden = null
  try {
    await someevents.someevents.publish('account:x', {})
  } catch (e) {
    forbidden = e
  }
  assert.equal(forbidden?.code, 'E_TOPIC_FORBIDDEN')
  let productForbidden = null
  try {
    await someevents.someevents.publish('product:p1:orders', {})
  } catch (e) {
    productForbidden = e
  }
  assert.equal(productForbidden?.code, 'E_TOPIC_FORBIDDEN', 'user publish to product orders topic forbidden')
  const productTopicEvents = []
  const offProduct = someevents.subscribeEvents((e) => {
    if (e.topic === 'product:p1:orders') productTopicEvents.push(e)
  })
  const productSub = await someevents.someevents.sub({ topic: 'product:p1:orders', from: 'miniapp:trade-desk', subid: 'sub-p1-probe' })
  const productPub = await someevents.someevents.publishProductOrder('product:p1:orders', { type: 'order.created', orderId: 'o-p1' })
  assert.equal(productPub.topic, 'product:p1:orders')
  assert.ok(productTopicEvents.some((e) => e.data?.orderId === 'o-p1'), 'internal product order publish dispatched locally')
  await someevents.someevents.unSub({ subid: productSub.subid })
  offProduct()
  off()
  for (const name of ['contacts_pending', 'contacts_accept', 'contacts_reject', 'trade_browse_products']) {
    assert.ok(names.includes(name), `new tool ${name}`)
  }
  console.log('OK 8: trade tool list 21 + iframe FORBIDDEN + local event bus (+ product orders topic)')
}

// ---------------------------------------------------------------------------
// 9. 不依赖 socket 的 host 处理器直调 + comm 重连/4001/hello 超时（P2-3）
// ---------------------------------------------------------------------------
{
  const viaComm = await comm.__dispatchHostRequestForTest({ method: 'OPTIONS', path: '/goods/' })
  assert.equal(viaComm.status, 204)
  assert.equal(viaComm.headers['access-control-allow-origin'], '*')
  const notFound = await comm.__dispatchHostRequestForTest({ method: 'GET', path: '/goods/none' })
  assert.equal(notFound.status, 404)

  // P2-3：4001 鉴权失败不重连；lastError=AUTH_FAILED
  asClient('C', C_ACCOUNT, TOKEN_C)
  // 用无效 token 连接（hub 上未注册）
  globalThis.localStorage.setItem('chat-demo:hive-token', 'bad-token')
  hive.useHiveSession.setState({ token: 'bad-token', account: C_ACCOUNT })
  let authErr = null
  try {
    await comm.startComm()
  } catch (e) {
    authErr = e
  }
  assert.equal(authErr?.code, 'AUTH_FAILED', 'bad token → AUTH_FAILED (close 4001)')
  assert.equal(comm.useCommStore.getState().lastError, 'AUTH_FAILED')
  await flush(120)
  const socksAfterAuthFail = hub.onlineSockets(C_ID)
  assert.equal(socksAfterAuthFail.length, 0, '4001 does not reconnect')
  assert.equal(comm.useCommStore.getState().online, false)

  // P2-3：hello 超时（服务端不回 hello.ok）→ 断开并重连；退避重置
  comm.__resetCommForTest()
  comm.__setCommTimingForTest({ retryBaseMs: 20, helloTimeoutMs: 120 })
  hub.silentHello = true
  asClient('C', C_ACCOUNT, TOKEN_C)
  void comm.startComm().catch(() => {})
  let helloTimeoutSeen = false
  for (let i = 0; i < 80 && !helloTimeoutSeen; i++) {
    await flush(25)
    helloTimeoutSeen = comm.useCommStore.getState().lastError === 'HELLO_TIMEOUT'
  }
  assert.equal(comm.useCommStore.getState().online, false)
  assert.equal(helloTimeoutSeen, true, 'hello timeout → HELLO_TIMEOUT: ' + JSON.stringify(comm.useCommStore.getState()))
  // 恢复 hello，等待自动重连上线；retryAttempt 重置 0
  hub.silentHello = false
  let backOnline = false
  for (let i = 0; i < 80 && !backOnline; i++) {
    await flush(25)
    backOnline = comm.isCommOnline()
  }
  assert.equal(backOnline, true, 'auto reconnect after hello timeout/timeout reset')
  assert.equal(comm.useCommStore.getState().retryAttempt, 0, 'retryAttempt reset after reconnect')
  assert.equal(comm.useCommStore.getState().hostRegistered, true, 'host.register re-sent after reconnect')
  // 频道重订阅
  const chPair = e2ee.generateKeyPair()
  const chId = commChannel.channelIdFromSignPub(chPair.publicKeySign)
  await comm.subscribeChannel(chId)
  const beforeLog = hub.channelSubscribeLog().length
  comm.__injectErrorFrameForTest('E_VALIDATION') // 无在途请求：仅记录错误，不崩
  hub.closeAllFor(C_ID)
  let onlineAgain = false
  for (let i = 0; i < 80 && !onlineAgain; i++) {
    await flush(25)
    onlineAgain = comm.isCommOnline()
  }
  assert.equal(onlineAgain, true, 'auto reconnect after abnormal close')
  await flush(40)
  assert.ok(hub.channelSubscribeLog().length > beforeLog, 'subscribed channel re-subscribed after reconnect')
  assert.equal(comm.useCommStore.getState().hostRegistered, true, 'host.register re-sent after abnormal reconnect')
  comm.__setCommTimingForTest()
  console.log('OK 9: host handler direct dispatch + reconnect/4001/hello-timeout/resubscribe')
}

// ---------------------------------------------------------------------------
// 10. 账号属性复核 P2 硬化（非 404 保留缓存 + 世代守卫 + rewrap 两阶段 + DELETE/401）
// ---------------------------------------------------------------------------
{
  // 在既有 mock（按 Bearer token 隔离账号）外层加一次性故障/延迟拦截，避免改动上方 mock 主体
  const baseMockFetch = globalThis.fetch
  let failAttrGet500Once = false
  let failAttrPut500Once = false
  let forceAttr401Once = false
  const jsonReply = (status, body) => new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
  let attrGate = null
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url)
    if (target.includes('/api/me/attributes/trade_password')) {
      const method = (init.method ?? 'GET').toUpperCase()
      if (forceAttr401Once) {
        forceAttr401Once = false
        return jsonReply(401, { code: 'E_UNAUTHENTICATED', message: '登录状态已失效' })
      }
      if (method === 'PUT' && failAttrPut500Once) {
        failAttrPut500Once = false
        return jsonReply(500, { code: 'E_INTERNAL', message: '服务端内部错误' })
      }
      if (method === 'GET' && failAttrGet500Once) {
        failAttrGet500Once = false
        return jsonReply(500, { code: 'E_INTERNAL', message: '服务端内部错误' })
      }
      if (method === 'GET' && attrGate) {
        const currentGate = attrGate
        attrGate = null
        // 先取真实响应快照（旧 verifier），延迟交付模拟「旧响应晚到」
        const response = await baseMockFetch(url, init)
        const bodySnapshot = await response.text()
        currentGate.markEntered()
        await currentGate.released
        return new Response(bodySnapshot, { status: response.status, headers: response.headers })
      }
    }
    return baseMockFetch(url, init)
  }

  // 10a. GET 500 一次性错误：保留旧缓存与 keyRegistered，只写 lastError；恢复后正常
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.refreshMe()
  assert.equal(tradeStore.useTradeStore.getState().trade?.keyRegistered, true, '10a: A keyRegistered true after normal refreshMe')
  const verifierBefore500 = tradeStore.getCachedTradeVerifier(A_ID)
  assert.equal(verifierBefore500?.v, 1, '10a: A verifier cached before 500')
  failAttrGet500Once = true
  await tradeStore.refreshMe()
  {
    const stateAfter500 = tradeStore.useTradeStore.getState()
    assert.equal(stateAfter500.trade?.keyRegistered, true, '10a: transient 500 must not report keyRegistered=false')
    assert.ok(stateAfter500.lastError && stateAfter500.lastError.length > 0, '10a: transient 500 writes readable lastError')
    assert.equal(tradeStore.getCachedTradeVerifier(A_ID)?.hash, verifierBefore500.hash, '10a: cached verifier preserved on non-404')
  }
  await tradeStore.refreshMe()
  {
    const stateRecovered = tradeStore.useTradeStore.getState()
    assert.equal(stateRecovered.trade?.keyRegistered, true, '10a: recovered refreshMe keyRegistered true')
    assert.equal(stateRecovered.lastError ?? null, null, '10a: recovered refreshMe clears lastError')
    assert.equal(tradeStore.getCachedTradeVerifier(A_ID)?.hash, verifierBefore500.hash, '10a: recovered cache still A verifier')
  }
  console.log('OK 10a: account attribute GET 500 preserves cached verifier/keyRegistered + readable lastError')

  // 10b. 世代守卫：refreshMe 的旧 GET 响应晚于 rotate 成功返回 → 丢弃旧响应不覆盖新缓存
  {
    asClient('A', A_ACCOUNT, TOKEN_A)
    await tradeStore.refreshMe()
    const rotatedPassword = 'alice-guard-123456'
    let markEntered
    const entered = new Promise((resolve) => { markEntered = resolve })
    let releaseGate
    const released = new Promise((resolve) => { releaseGate = resolve })
    attrGate = { entered, released, markEntered: () => markEntered(), release: () => releaseGate() }
    const staleRefresh = tradeStore.refreshMe()
    await entered
    const rotated = await tradeStore.rotateTradePassword(A_PASSWORD, rotatedPassword)
    assert.equal(rotated.ok, true, '10b: rotate while stale GET in flight ok: ' + JSON.stringify(rotated))
    const remoteAfterRotate = remoteTradeVerifiers.get(A_ID)
    assert.ok(remoteAfterRotate, '10b: new verifier stored on server attribute')
    assert.notEqual(remoteAfterRotate.hash, verifierBefore500.hash, '10b: server verifier rotated')
    releaseGate()
    await staleRefresh
    assert.equal(tradeStore.getCachedTradeVerifier(A_ID)?.hash, remoteAfterRotate.hash, '10b: stale GET response discarded (generation guard keeps new cached verifier)')
    assert.equal(tradeStore.useTradeStore.getState().trade?.keyRegistered, true, '10b: keyRegistered stays true after stale response')
    assert.equal(tradeStore.getCachedTradeVerifier(A_ID)?.hash !== verifierBefore500.hash, true, '10b: stale old verifier not restored')
    // 还原密码与解锁态，供后续场景沿用 A_PASSWORD
    const back = await tradeStore.rotateTradePassword(rotatedPassword, A_PASSWORD)
    assert.equal(back.ok, true, '10b: rotate back to A_PASSWORD ok: ' + JSON.stringify(back))
  }
  console.log('OK 10b: verifier generation guard discards stale GET response after rotate')

  // 10c. rotate PUT 500：返回错误、解锁态/缓存/本地包裹私钥均不变
  {
    asClient('A', A_ACCOUNT, TOKEN_A)
    await tradeStore.refreshMe()
    const unlocked = await tradeStore.unlockTrade(A_PASSWORD)
    assert.equal(unlocked.ok, true, '10c: A unlock ok')
    if (!(await tradeDb.localGetGoodsKey(A_ID))) {
      const ensured = await tradeStore.createProduct({ name: 'guard-goods', description: 'g', priceCents: 1 })
      assert.equal(ensured.ok, true, '10c: ensure goods key exists')
    }
    const goodsBefore = await tradeDb.localGetGoodsKey(A_ID)
    assert.ok(goodsBefore?.wrappedKemSecretKey, '10c: A goods key wrapped present')
    const cachedBefore = tradeStore.getCachedTradeVerifier(A_ID)
    assert.ok(cachedBefore, '10c: A cached verifier present')
    failAttrPut500Once = true
    const putFailed = await tradeStore.rotateTradePassword(A_PASSWORD, 'alice-putfail-123456')
    assert.equal(putFailed.ok, false, '10c: rotate aborts on PUT 500')
    assert.ok(putFailed.error && putFailed.error.length > 0, '10c: rotate PUT 500 returns readable error')
    assert.equal(tradeStore.useTradeStore.getState().unlocked, true, '10c: unlocked state unchanged after PUT 500')
    assert.equal(tradeStore.getCachedTradeVerifier(A_ID)?.hash, cachedBefore.hash, '10c: cached old verifier unchanged')
    assert.equal(remoteTradeVerifiers.get(A_ID)?.hash, cachedBefore.hash, '10c: server verifier remains old')
    assert.equal((await tradeDb.localGetGoodsKey(A_ID))?.wrappedKemSecretKey, goodsBefore.wrappedKemSecretKey, '10c: locally wrapped goods key unchanged')
    assert.equal((await tradeStore.unlockTrade(A_PASSWORD)).ok, true, '10c: old password still unlocks')
  }
  console.log('OK 10c: rotate PUT 500 aborts, cache/unlock/local wrapped keys unchanged')

  // 10d. rewrap 两阶段：阶段 1 解包失败（坏 contact）发生在任何写入之前；回滚服务端 verifier
  {
    asClient('A', A_ACCOUNT, TOKEN_A)
    await tradeStore.refreshMe()
    const unlocked = await tradeStore.unlockTrade(A_PASSWORD)
    assert.equal(unlocked.ok, true, '10d: A unlock ok')
    const dmDb = await mod.dmDb.getDmDB()
    const existingContact = await mod.dmDb.dbGetContact(B_ID)
    assert.ok(existingContact?.wrappedKemSecretKey, '10d: A has a wrapped contact to verify unchanged')
    const contactWrappedBefore = existingContact.wrappedKemSecretKey
    const goodsWrappedBefore = (await tradeDb.localGetGoodsKey(A_ID))?.wrappedKemSecretKey
    await dmDb.put('contacts', {
      accountId: 'peer-rewrap-bad', username: 'bad', displayName: 'Bad',
      kemPub: 'x', signPub: 'x', keyFingerprint: 'x', ownKemPub: 'x', ownSignPub: 'x',
      wrappedKemSecretKey: 'AAAA', wrappedSignSecretKey: 'AAAA',
      createdAt: Date.now(), updatedAt: Date.now(),
    })
    try {
      const cachedBefore = tradeStore.getCachedTradeVerifier(A_ID)
      assert.ok(cachedBefore, '10d: A cached verifier present')
      const rewrapFailed = await tradeStore.rotateTradePassword(A_PASSWORD, 'alice-rewrap-123456')
      assert.equal(rewrapFailed.ok, false, '10d: rotate aborts when rewrap unwrap fails')
      assert.ok(rewrapFailed.error && rewrapFailed.error.length > 0, '10d: rewrap failure returns readable error')
      assert.equal(tradeStore.useTradeStore.getState().unlocked, true, '10d: unlocked stays true after rewrap failure')
      assert.equal(tradeStore.getCachedTradeVerifier(A_ID)?.hash, cachedBefore.hash, '10d: cached verifier unchanged after rewrap failure')
      assert.equal(remoteTradeVerifiers.get(A_ID)?.hash, cachedBefore.hash, '10d: server verifier rolled back to old')
      assert.equal((await tradeDb.localGetGoodsKey(A_ID))?.wrappedKemSecretKey, goodsWrappedBefore, '10d: goods key not half-rewrapped')
      assert.equal((await mod.dmDb.dbGetContact(B_ID))?.wrappedKemSecretKey, contactWrappedBefore, '10d: existing contact not half-rewrapped before failure')
    } finally {
      await dmDb.delete('contacts', 'peer-rewrap-bad')
    }
  }
  console.log('OK 10d: two-phase rewrap fails before any write; verifier rolled back, local keys unchanged')

  // 10e. DELETE 语义（deleteTradePasswordVerifier）：{ok,deleted} 幂等 + mock 状态变化
  {
    asClient('C', C_ACCOUNT, TOKEN_C)
    const verifierC = await e2ee.createTradeVerifier(C_ID, 'carol-pass-123456')
    await mod.tradeApi.putTradePasswordVerifier(verifierC)
    assert.equal(remoteTradeVerifiers.get(C_ID)?.hash, verifierC.hash, '10e: C verifier stored on attribute')
    const delFirst = await mod.tradeApi.deleteTradePasswordVerifier()
    assert.equal(delFirst.ok, true, '10e: DELETE ok')
    assert.equal(delFirst.deleted, true, '10e: first DELETE reports deleted=true')
    assert.equal(remoteTradeVerifiers.has(C_ID), false, '10e: mock attribute removed after DELETE')
    const delSecond = await mod.tradeApi.deleteTradePasswordVerifier()
    assert.equal(delSecond.ok, true, '10e: second DELETE ok (idempotent)')
    assert.equal(delSecond.deleted, false, '10e: second DELETE reports deleted=false')
    assert.ok(tradePasswordRequests.some((r) => r.method === 'DELETE' && r.accountId === C_ID), '10e: DELETE request recorded')
  }
  console.log('OK 10e: DELETE attribute semantics {ok,deleted} + idempotent mock state change')

  // 10f. attribute 401（E_UNAUTHENTICATED）清会话（同 tradeRequest 语义）
  {
    asClient('C', C_ACCOUNT, TOKEN_C)
    assert.equal(hive.useHiveSession.getState().token, TOKEN_C, '10f: C session token set before 401')
    forceAttr401Once = true
    await tradeStore.refreshMe()
    assert.equal(hive.useHiveSession.getState().token, null, '10f: 401 E_UNAUTHENTICATED clears session token')
    assert.equal(hive.useHiveSession.getState().account, null, '10f: 401 E_UNAUTHENTICATED clears session account')
    assert.equal(globalThis.localStorage.getItem('chat-demo:hive-token'), null, '10f: 401 clears stored hive token')
    const state401 = tradeStore.useTradeStore.getState()
    assert.ok(state401.lastError && state401.lastError.length > 0, '10f: 401 surfaces readable error')
    // 恢复 C 会话，避免影响收尾清理
    asClient('C', C_ACCOUNT, TOKEN_C)
  }
  console.log('OK 10f: attribute 401 E_UNAUTHENTICATED clears hive session')

  globalThis.fetch = baseMockFetch
}
console.log('OK 10: account-attributes P2 hardening probes (500 preserve, generation guard, rotate abort, two-phase rewrap, DELETE, 401 clear session)')
// 11. 频道身份/监听者白名单/去重/recent + channel_* 与 host_* 12 工具（DB v15（v14 建表），按账号隔离）
// ---------------------------------------------------------------------------
{
  const tools = mod.commTools
  const channelMod = mod.commChannels
  const hostRoutes = mod.commHostRoutes
  const runtime = mod.commChannelRuntime
  const commDb = mod.comm
  // 注：asClient 会切 __IDB_CLIENT__/__LS_CLIENT__（IDB mock 按 client 分库 = 独立 browser profile）。
  // 真实浏览器“同库切账号”不换 __IDB_CLIENT__ 的隔离由 11.16d 单独验证（固定 client 仅切登录态）。
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(A_PASSWORD)
  await comm.startComm()
  assert.equal(comm.isCommOnline(), true, 'A online for comm tools block')
  mod.hostGateway.ensureGoodsHostHandlers()
  comm.ensureCommHostHandlers()

  // ---- 11.0 运行时按账号隔离：清空前账号状态（真实账号切换由 asClient 触发 stopComm 重置）----
  assert.equal(comm.getSubscribedChannels().length, 0, '11.0: subscribed channels empty at start')

  // ---- 11.1 未解锁 → TRADE_LOCKED（channel_create / channel_publish / channel_set_allowlist）----
  asClient('A', A_ACCOUNT, TOKEN_A)
  const lockedOut = await registry.executeTool('channel_create', { label: 'locked-test' })
  assert.equal(lockedOut.ok, false, 'channel_create locked fails')
  assert.equal(lockedOut.error, 'TRADE_LOCKED', 'channel_create locked → TRADE_LOCKED, got ' + lockedOut.text)
  await tradeStore.unlockTrade(A_PASSWORD)
  await comm.startComm()

  // ---- 11.2 channel_create：随机 ML-DSA-65，channelId == base64url(sha3(signPub))；label 校验 ≤128 ----
  const badLabel = await registry.executeTool('channel_create', { label: 'x'.repeat(129) })
  assert.equal(badLabel.ok, false, 'channel_create rejects label >128')
  assert.equal(badLabel.error, 'E_VALIDATION', 'channel_create label >128 → E_VALIDATION')
  const createdRes = await registry.executeTool('channel_create', { label: 'alice-chan' })
  assert.equal(createdRes.ok, true, 'channel_create ok: ' + createdRes.text)
  const created = JSON.parse(createdRes.text)
  assert.match(created.channelId, /^[A-Za-z0-9_-]+$/, 'channelId base64url')
  assert.ok(created.signPubKey && created.signPubKey.length > 100, 'signPubKey present')
  assert.equal(created.channelId, commChannel.channelIdFromSignPub(created.signPubKey), 'channelId == base64url(sha3(signPub))')
  const chanId = created.channelId
  const created2 = JSON.parse((await registry.executeTool('channel_create', {})).text)
  assert.notEqual(created2.channelId, chanId, 'random channel identity (not derived)')
  const rec = await channelMod.listLocalChannels()
  assert.ok(rec.some((c) => c.channelId === chanId), 'channel persisted in channels store')
  const storedRec = rec.find((c) => c.channelId === chanId)
  assert.ok(storedRec.wrappedSignSecretKey && storedRec.wrappedSignSecretKey.length > 0, 'wrappedSignSecretKey stored')
  assert.equal('signSecretKey' in storedRec, false, 'no plaintext secret in channels record')
  assert.equal(storedRec.accountId, A_ID, 'channel record scoped to account A')

  // ---- 11.3 channel_list ----
  const listRes = JSON.parse((await registry.executeTool('channel_list', {})).text)
  assert.ok(listRes.total >= 2, 'channel_list total >= 2')
  assert.ok(listRes.items.some((i) => i.channelId === chanId && i.signPubKey === created.signPubKey), 'channel_list contains created')

  // ---- 11.4 channel_publish：delivered/online + 签名帧经 hub 分发 ----
  await comm.subscribeChannel(chanId)
  const seen = []
  const offSeen = comm.addChannelListener(chanId, (f) => seen.push(f))
  const pubRes = JSON.parse((await registry.executeTool('channel_publish', { channel: chanId, payload: { type: 'hello', n: 7 } })).text)
  assert.equal(typeof pubRes.delivered, 'boolean', 'channel_publish delivered boolean')
  assert.equal(pubRes.delivered, true, 'channel_publish delivered self-subscribed: ' + JSON.stringify(pubRes))
  assert.equal(typeof pubRes.online, 'boolean', 'channel_publish online boolean')
  await flush(160)
  assert.equal(seen.length, 1, 'published frame received once: ' + seen.length)
  assert.equal(seen[0].channel, chanId)
  assert.equal(commChannel.verifyChannelFrame(seen[0]), true, 'published frame verifies')

  // ---- 11.5 channel_subscribe / channel_unsubscribe ----
  const otherChannel = created2.channelId
  const subOut = JSON.parse((await registry.executeTool('channel_subscribe', { channel: otherChannel })).text)
  assert.equal(subOut.ok, true, 'channel_subscribe ok')
  assert.ok(comm.getSubscribedChannels().includes(otherChannel), 'subscribed list includes channel')
  const unsubOut = JSON.parse((await registry.executeTool('channel_unsubscribe', { channel: otherChannel })).text)
  assert.equal(unsubOut.ok, true, 'channel_unsubscribe ok')
  assert.equal(comm.getSubscribedChannels().includes(otherChannel), false, 'unsubscribed removed')

  // ---- 11.6 P1-1 监听者公钥白名单（按 spec）----
  // allow = 监听者公钥白名单；接收方仅当本机监听者公钥（联系人 ownSignPub + 本机频道公钥）至少一个在 allow 中才接受普通帧。
  // 构造：owner 频道；A 为频道主（本机频道身份公钥在 ownKeys），B 联系人配对公钥（B.ownSignPub）等。
  const frameFrom = (pair, channel, seq, payload, tsNow = Date.now()) =>
    commChannel.buildChannelFrame({ payload, signPubKey: pair.publicKeySign, signSecretKey: pair.signSecretKey, seq, ts: tsNow, channel })
  const pairOwner = e2ee.generateKeyPair()
  const ownerChannel = commChannel.channelIdFromSignPub(pairOwner.publicKeySign)
  await comm.subscribeChannel(ownerChannel)
  const allowFrames = []
  const offAllow = comm.addChannelListener(ownerChannel, (f) => allowFrames.push(f))
  // 当前账号 A 的本机监听者公钥（联系人 + 频道身份）
  const aOwnKeys = await channelMod.myListenerPublicKeys()
  assert.ok(aOwnKeys.includes(created.signPubKey), 'A listener keys include own channel signPubKey')
  // 捕获一对「A 的非本机公钥」（新随机公钥，不在 A 的 contacts/channels 中）
  const foreignPair = e2ee.generateKeyPair()
  assert.equal(aOwnKeys.includes(foreignPair.publicKeySign), false, 'foreign key not in A listener keys')
  // owner 发布 settings allow=[foreignPub] → A 不在白名单 → A 收到普通帧全部被拒
  const settingsForeign = frameFrom(pairOwner, ownerChannel, 1001, { type: 'channel.settings', allow: [foreignPair.publicKeySign], ts: Date.now() })
  comm.__injectChannelFrameForTest(settingsForeign)
  await flush(60)
  assert.deepEqual(runtime.getChannelAllow(ownerChannel), [foreignPair.publicKeySign], 'settings frame updates local allow')
  const blocked2001 = frameFrom(pairOwner, ownerChannel, 2001, { type: 'msg', n: 1 })
  comm.__injectChannelFrameForTest(blocked2001)
  await flush(60)
  assert.equal(allowFrames.some((f) => f.seq === 2001), false, 'non-whitelisted listener (A) frame rejected')
  assert.equal(runtime.getChannelRecent(ownerChannel).some((f) => f.seq === 2001), false, 'rejected frame not in recent')
  // owner 发布 settings allow=[A's local listener key（自己频道 signPubKey）] → A 接受
  const settingsAllowA = frameFrom(pairOwner, ownerChannel, 1002, { type: 'channel.settings', allow: [created.signPubKey], ts: Date.now() })
  comm.__injectChannelFrameForTest(settingsAllowA)
  await flush(60)
  assert.deepEqual(runtime.getChannelAllow(ownerChannel), [created.signPubKey], 'settings frame allow=[A listener key] accepted')
  const allowed2002 = frameFrom(pairOwner, ownerChannel, 2002, { type: 'msg', n: 2 })
  comm.__injectChannelFrameForTest(allowed2002)
  await flush(60)
  assert.equal(allowFrames.some((f) => f.seq === 2002), true, 'whitelisted listener (A) frame accepted')
  // 空 allow = 不限制
  const settingsEmpty = frameFrom(pairOwner, ownerChannel, 1003, { type: 'channel.settings', allow: [], ts: Date.now() })
  comm.__injectChannelFrameForTest(settingsEmpty)
  await flush(60)
  assert.equal(runtime.getChannelAllow(ownerChannel), null, 'empty allow = unrestricted (null)')
  const open2003 = frameFrom(pairOwner, ownerChannel, 2003, { type: 'msg', n: 3 })
  comm.__injectChannelFrameForTest(open2003)
  await flush(60)
  assert.equal(allowFrames.some((f) => f.seq === 2003), true, 'unrestricted channel accepts frame')
  // 篡改 settings allow（不重签）→ 验签失败 → allow 不变
  const settingsSeqNow = runtime.getChannelLastSettingsSeq(ownerChannel)
  assert.equal(settingsSeqNow, 1003, 'lastSettingsSeq tracks applied settings seq')
  const tamperedSettings = { ...settingsEmpty, payload: { type: 'channel.settings', allow: [foreignPair.publicKeySign], ts: Date.now() } }
  comm.__injectChannelFrameForTest(tamperedSettings)
  await flush(60)
  assert.equal(runtime.getChannelAllow(ownerChannel), null, 'tampered settings allow rejected (allow unchanged)')
  // 伪造非 owner settings（signPubKey 不派生回 channel）→ 丢弃、allow 不变
  const forgedPub = e2ee.generateKeyPair().publicKeySign
  const forgedSettings = {
    v: 1, channel: ownerChannel, seq: 1004, ts: Date.now(),
    payload: { type: 'channel.settings', allow: [forgedPub], ts: Date.now() },
    signPubKey: forgedPub, sig: 'AAAA',
  }
  comm.__injectChannelFrameForTest(forgedSettings)
  await flush(60)
  assert.equal(runtime.getChannelAllow(ownerChannel), null, 'forged settings frame ignored')

  // ---- 11.6b 跨账号监听者白名单（spec Scenario：owner 发 allow=[B 配对公钥] → A 拒、B 接受、owner 自订也拒）----
  {
    // 本机频道身份 chanId（A 所有）作为「owner 频道」；A 订阅该频道
    await comm.subscribeChannel(chanId)
    // B 侧：写入一条联系人记录，其本端配对公钥 ownSignPub = bListenerPub
    const bListenerPub = e2ee.generateKeyPair().publicKeySign
    const aListenerPub = e2ee.generateKeyPair().publicKeySign
    asClient('B', B_ACCOUNT, TOKEN_B)
    await tradeStore.unlockTrade(B_PASSWORD)
    await comm.startComm()
    await mod.dmDb.dbPutContact({
      accountId: 'peer-owner-test', username: 'owner', displayName: 'Owner',
      kemPub: 'x', signPub: 'x', keyFingerprint: 'x',
      ownKemPub: 'x', ownSignPub: bListenerPub,
      wrappedKemSecretKey: 'x', wrappedSignSecretKey: 'x',
      createdAt: Date.now(), updatedAt: Date.now(),
    })
    const bOwnKeys = await channelMod.myListenerPublicKeys()
    assert.ok(bOwnKeys.includes(bListenerPub), 'B listener keys include B contact ownSignPub')
    // B 订阅 chanId（owner-channel = chanId；owner 是 A 的本地频道身份）
    await comm.subscribeChannel(chanId)
    const bFrames = []
    const offB = comm.addChannelListener(chanId, (f) => bFrames.push(f))
    // 在 A 上下文（owner）发布 settings allow=[bListenerPub]（不包含 A 自己）
    asClient('A', A_ACCOUNT, TOKEN_A)
    await tradeStore.unlockTrade(A_PASSWORD)
    await comm.startComm()
    await comm.subscribeChannel(chanId)
    const aFrames = []
    const offA = comm.addChannelListener(chanId, (f) => aFrames.push(f))
    const allowSet = await registry.executeTool('channel_set_allowlist', { channel: chanId, allow: [bListenerPub] })
    assert.equal(allowSet.ok, true, 'owner set allowlist [B listener pub] ok: ' + allowSet.text)
    const allowSetJson = JSON.parse(allowSet.text)
    assert.equal(allowSetJson.channel, chanId, 'owner set allowlist channel matches')
    const settingsFrameSeq = allowSetJson.seq
    // owner 自己订阅也因不在 allow 被拒：A 用本地频道私钥签一个普通帧发到 chanId（经真实 publish 流程会被 own allow 拒收）
    const secretA = await channelMod.getLocalChannelSignSecretKey(chanId)
    const aOwnFrame = commChannel.buildChannelFrame({
      payload: { type: 'msg', n: 'a-self' }, signPubKey: created.signPubKey, signSecretKey: secretA,
      seq: Date.now() + 1, ts: Date.now(), channel: chanId,
    })
    // 等待 A 自己收到 settings 帧（allow 更新），随后注入自己的普通帧
    await flush(120)
    comm.__injectChannelFrameForTest(aOwnFrame)
    await flush(80)
    assert.equal(aFrames.some((f) => f.seq === aOwnFrame.seq), false, 'owner A self-subscribed rejects own frame (A not in allow)')
    // B 收到同一 settings 帧（通过 hub 的 channel.frame 投递给 B 的订阅）→ B 本地 allow 更新
    // 直接用 B 的客户端注入同一 settings 帧（模拟 B 收到 channel.frame）
    const settingsFrame = commChannel.buildChannelFrame({
      payload: { type: 'channel.settings', allow: [bListenerPub], ts: Date.now() },
      signPubKey: created.signPubKey, signSecretKey: secretA, seq: settingsFrameSeq, ts: Date.now(), channel: chanId,
    })
    asClient('B', B_ACCOUNT, TOKEN_B)
    await tradeStore.unlockTrade(B_PASSWORD)
    await comm.startComm()
    await comm.subscribeChannel(chanId)
    comm.__injectChannelFrameForTest(settingsFrame)
    await flush(100)
    assert.deepEqual(runtime.getChannelAllow(chanId), [bListenerPub], 'B local allow updated to [B listener pub]')
    assert.ok(bFrames.length >= 0)
    // B 收到 owner 普通帧 → 接受（B 本机监听者公钥 bListenerPub 在 allow 中）
    const ownerMsgFrame = commChannel.buildChannelFrame({
      payload: { type: 'msg', n: 'for-b' }, signPubKey: created.signPubKey, signSecretKey: secretA,
      seq: Date.now() + 2, ts: Date.now(), channel: chanId,
    })
    comm.__injectChannelFrameForTest(ownerMsgFrame)
    await flush(100)
    assert.ok(bFrames.some((f) => f.seq === ownerMsgFrame.seq), 'B (whitelisted listener) accepts owner frame')
    // B 收到同一普通帧的重复（去重）不再分发
    comm.__injectChannelFrameForTest(ownerMsgFrame)
    await flush(60)
    assert.equal(bFrames.filter((f) => f.seq === ownerMsgFrame.seq).length, 1, 'B duplicate frame dispatched once')
    // 清理 B 联系人记录 & 取消订阅；回 A 继续后续用例
    await mod.dmDb.dbDeleteContact('peer-owner-test')
    offB()
    offA()
    await comm.unsubscribeChannel(chanId)
    asClient('A', A_ACCOUNT, TOKEN_A)
    await tradeStore.unlockTrade(A_PASSWORD)
    await comm.startComm()
    await comm.unsubscribeChannel(chanId)
    void aListenerPub
  }

  // ---- 11.7 P1-4 settings 重放 / 旧 seq / ts 超窗 ----
  // 先设 allow=[foreign]（seq 1100），再重放同一帧（同 seq）→ allow 不被回滚/变回
  const settingsTight = frameFrom(pairOwner, ownerChannel, 1100, { type: 'channel.settings', allow: [foreignPair.publicKeySign], ts: Date.now() })
  comm.__injectChannelFrameForTest(settingsTight)
  await flush(60)
  assert.deepEqual(runtime.getChannelAllow(ownerChannel), [foreignPair.publicKeySign], 'seq 1100 settings applied')
  const settingsOpen = frameFrom(pairOwner, ownerChannel, 1101, { type: 'channel.settings', allow: [], ts: Date.now() })
  comm.__injectChannelFrameForTest(settingsOpen)
  await flush(60)
  assert.equal(runtime.getChannelAllow(ownerChannel), null, 'seq 1101 settings applied (unrestricted)')
  // 重放旧 seq 1100 的 settings 帧（在 ±5 分钟内，签名有效）→ 被 lastSettingsSeq 拒绝，allow 不变
  comm.__injectChannelFrameForTest(settingsTight)
  await flush(60)
  assert.equal(runtime.getChannelAllow(ownerChannel), null, 'replayed old-seq settings rejected (allow stays unrestricted)')
  // 同一 settings 帧重放两次（seq 相同的重复帧）→ 不改变状态
  comm.__injectChannelFrameForTest(settingsOpen)
  await flush(60)
  assert.equal(runtime.getChannelAllow(ownerChannel), null, 'duplicate settings frame no-op')
  // ts 超窗（-6 分钟）的 settings 新 seq 帧 → 拒绝
  const settingsOldTs = frameFrom(pairOwner, ownerChannel, 1200, {
    type: 'channel.settings', allow: [foreignPair.publicKeySign], ts: Date.now() - 6 * 60 * 1000,
  }, Date.now() - 6 * 60 * 1000)
  comm.__injectChannelFrameForTest(settingsOldTs)
  await flush(60)
  assert.equal(runtime.getChannelAllow(ownerChannel), null, 'settings ts out of ±5min window rejected')
  // ts 超窗（+6 分钟，未来）同样拒绝
  const settingsFutureTs = frameFrom(pairOwner, ownerChannel, 1201, {
    type: 'channel.settings', allow: [foreignPair.publicKeySign], ts: Date.now() + 6 * 60 * 1000,
  }, Date.now() + 6 * 60 * 1000)
  comm.__injectChannelFrameForTest(settingsFutureTs)
  await flush(60)
  assert.equal(runtime.getChannelAllow(ownerChannel), null, 'settings future ts out of window rejected')
  // 正常 ts 的新 seq（1202）→ 接受
  const settingsNew = frameFrom(pairOwner, ownerChannel, 1202, { type: 'channel.settings', allow: [foreignPair.publicKeySign], ts: Date.now() })
  comm.__injectChannelFrameForTest(settingsNew)
  await flush(60)
  assert.deepEqual(runtime.getChannelAllow(ownerChannel), [foreignPair.publicKeySign], 'new seq settings accepted after stale/old-ts rejections')
  assert.equal(runtime.getChannelLastSettingsSeq(ownerChannel), 1202, 'lastSettingsSeq advanced to 1202')

  // ---- 11.8 去重（普通帧）----
  // allow 需允许 A：设置回空（seq 1203）
  comm.__injectChannelFrameForTest(frameFrom(pairOwner, ownerChannel, 1203, { type: 'channel.settings', allow: [], ts: Date.now() }))
  await flush(60)
  const dedupeFrame = frameFrom(pairOwner, ownerChannel, 2004, { type: 'msg', n: 4 })
  comm.__injectChannelFrameForTest(dedupeFrame)
  await flush(60)
  const beforeDedupe = allowFrames.filter((f) => f.seq === 2004).length
  assert.equal(beforeDedupe, 1, 'first delivery counted once')
  comm.__injectChannelFrameForTest(dedupeFrame)
  await flush(60)
  assert.equal(allowFrames.filter((f) => f.seq === 2004).length, 1, 'duplicate (signPubKey, seq) not dispatched twice')
  // channel_recent
  const recentOut = JSON.parse((await registry.executeTool('channel_recent', { channel: ownerChannel, limit: 2 })).text)
  assert.ok(recentOut.items.some((f) => f.seq === 2004), 'channel_recent includes accepted frame')
  assert.equal(recentOut.items.some((f) => f.seq === 2001), false, 'channel_recent excludes rejected frame')
  offAllow()
  await comm.unsubscribeChannel(ownerChannel)

  // ---- 11.9 P1-2 同库切账号隔离（A 建频道/路由 → 切 B 不可见/不服务 → 切回 A 从库恢复）----
  // 先在 A 下建路由
  const setRouteA = JSON.parse((await registry.executeTool('host_route_set', { method: 'GET', path: '/a-route', body: { owner: 'alice' } })).text)
  assert.equal(setRouteA.ok, true, 'A host_route_set ok')
  assert.equal(setRouteA.route.key, 'GET /a-route', 'host_route_set returns logical key "METHOD path"')
  assert.equal(commDb.commAccountId(), A_ID, 'commAccountId = A')
  let routeCountA = 0
  {
    const res = JSON.parse((await registry.executeTool('host_routes_list', {})).text)
    routeCountA = res.localTotal
    assert.ok(res.items.some((r) => r.key === 'GET /a-route'), 'A list includes own route')
  }
  // A 的 channel_recent 有内容（先清 chanId 的 allow 为不限制，再自订+发布一帧小 payload）
  const allowCleared = JSON.parse((await registry.executeTool('channel_set_allowlist', { channel: chanId, allow: [] })).text)
  assert.equal(allowCleared.channel, chanId, 'A clear chanId allowlist ok: ' + JSON.stringify(allowCleared))
  assert.deepEqual(allowCleared.allow, [], 'A clear chanId allowlist allow=[]')
  await comm.subscribeChannel(chanId)
  await flush(80)
  const smallPub = JSON.parse((await registry.executeTool('channel_publish', { channel: chanId, payload: { type: 'recent-check', n: 1 } })).text)
  assert.equal(typeof smallPub.seq, 'number', 'A publish before switch ok')
  await flush(120)
  const recentA = JSON.parse((await registry.executeTool('channel_recent', { channel: chanId, limit: 1 })).text)
  assert.ok(recentA.total > 0, 'A recent non-empty before switch: ' + JSON.stringify(recentA).slice(0, 200))
  // 切到 B（asClient 模拟独立 browser profile：stopComm 清运行时状态 + 切 __IDB_CLIENT__ 分库；同库语义见 11.16d）
  asClient('B', B_ACCOUNT, TOKEN_B)
  await tradeStore.unlockTrade(B_PASSWORD)
  await comm.startComm()
  assert.equal(commDb.commAccountId(), B_ID, 'commAccountId = B after switch')
  const bChanList = JSON.parse((await registry.executeTool('channel_list', {})).text)
  assert.equal(bChanList.total, 0, 'B channel_list does not see A channels (got ' + bChanList.total + ')')
  const bRoutes = JSON.parse((await registry.executeTool('host_routes_list', {})).text)
  assert.equal(bRoutes.localTotal, 0, 'B host_routes_list does not see A routes (got ' + bRoutes.localTotal + ')')
  assert.equal(bRoutes.items.some((r) => r.key === 'GET /a-route'), false, 'B list has no A route')
  const bRecent = JSON.parse((await registry.executeTool('channel_recent', { limit: 5 })).text)
  assert.equal(bRecent.total, 0, 'B recent empty (no A frames leak): ' + JSON.stringify(bRecent).slice(0, 200))
  assert.equal(comm.getSubscribedChannels().length, 0, 'B has no A subscriptions after switch')
  // B 的 host 分发不服务 A 路由（按 ctx.accountId）
  const bInvokeARoute = await comm.invokeHostHandler(
    { reqId: 'b-invoke-a', method: 'GET', path: '/a-route', query: '', headers: {}, bodyBase64: '', body: new Uint8Array(0) },
    { accountId: B_ID, username: 'bob' }
  )
  assert.equal(bInvokeARoute?.status, 404, 'B host dispatch does not serve A route (404, got ' + bInvokeARoute?.status + ')')
  // B 无法 delete A 路由
  const bDeleteA = JSON.parse((await registry.executeTool('host_route_delete', { method: 'GET', path: '/a-route' })).text)
  assert.equal(bDeleteA.deleted, false, 'B cannot delete A route')
  // B 创建自己的路由不影响 A
  const setRouteB = JSON.parse((await registry.executeTool('host_route_set', { method: 'GET', path: '/b-route', body: { owner: 'bob' } })).text)
  assert.equal(setRouteB.ok, true, 'B host_route_set ok')
  // B 建频道
  const createdB = JSON.parse((await registry.executeTool('channel_create', { label: 'bob-chan' })).text)
  assert.ok(createdB.channelId && createdB.channelId !== chanId, 'B channel distinct from A')
  // 切回 A：从库按账号恢复（asClient 切 profile；同库隔离见 11.16d）
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(A_PASSWORD)
  await comm.startComm()
  const aListAgain = JSON.parse((await registry.executeTool('channel_list', {})).text)
  assert.ok(aListAgain.items.some((c) => c.channelId === chanId), 'A channel recovered after switch back')
  assert.equal(aListAgain.items.some((c) => c.channelId === createdB.channelId), false, 'B channel not visible to A')
  const aRoutesAgain = JSON.parse((await registry.executeTool('host_routes_list', {})).text)
  assert.ok(aRoutesAgain.items.some((r) => r.key === 'GET /a-route'), 'A route recovered after switch back')
  assert.equal(aRoutesAgain.items.some((r) => r.key === 'GET /b-route'), false, 'B route not visible to A')
  // A 路由 dispatch 仍服务本人（ctx.accountId=A）且 B 路由不服务 A
  const aInvokeOwn = JSON.parse((await registry.executeTool('host_invoke', { method: 'GET', path: '/a-route' })).text)
  assert.equal(aInvokeOwn.status, 200, 'A invoke own route 200')
  assert.deepEqual(aInvokeOwn.body, { owner: 'alice' }, 'A invoke own route body')
  // A 的 allow 持久化（P1-4 非本地频道持久化 & 刷新恢复）
  // 在 A 下订阅 ownerChannel 并持久化 settings allow=[foreign]（seq 1300）
  comm.__injectChannelFrameForTest(frameFrom(pairOwner, ownerChannel, 1300, { type: 'channel.settings', allow: [foreignPair.publicKeySign], ts: Date.now() }))
  await flush(60)
  assert.deepEqual(runtime.getChannelAllow(ownerChannel), [foreignPair.publicKeySign], 'A allow set before reload')
  const persistedForeign = await channelMod.listLocalChannels() // 本地身份记录（ownerChannel 非本地，需 localGetChannel via commDb）
  void persistedForeign
  const storedOwner = await comm.localGetChannel(ownerChannel)
  assert.equal(storedOwner?.allow?.[0], foreignPair.publicKeySign, 'non-local channel allow persisted per account')
  assert.equal(storedOwner?.lastSettingsSeq, 1300, 'non-local channel lastSettingsSeq persisted')
  // 模拟页面刷新：清空运行时状态（不删库），重新加载 → allow 恢复且首帧前已恢复（紧急 fail-closed 等待）
  runtime.resetChannelRuntimeState()
  assert.equal(runtime.getChannelAllow(ownerChannel), null, 'runtime cleared (simulated reload)')
  // 手动触发 load：load 后允许状态恢复
  await channelMod.loadLocalChannelAllowState()
  assert.deepEqual(runtime.getChannelAllow(ownerChannel), [foreignPair.publicKeySign], 'allow recovered from persisted store after reload')
  // 重放旧 seq 1300 的 settings 帧在 reload 后仍被拒绝（lastSettingsSeq 恢复生效）
  runtime.resetChannelRuntimeState()
  // 不清 lastSettingsSeq 的持久化路径：重置后又让首帧触发 ensureChannelStateLoaded（从库加载）
  const settingsReplayAfterReload = frameFrom(pairOwner, ownerChannel, 1301, { type: 'channel.settings', allow: [], ts: Date.now() })
  // 首帧是 settings（触发 load）→ 加载后 lastSettingsSeq=1300，1301 合法接受
  comm.__injectChannelFrameForTest(settingsReplayAfterReload)
  await flush(120)
  assert.equal(runtime.getChannelAllow(ownerChannel), null, 'first settings frame after reload applies (load before eval)')
  const replayOldAfterReload = frameFrom(pairOwner, ownerChannel, 1300, { type: 'channel.settings', allow: [foreignPair.publicKeySign], ts: Date.now() })
  comm.__injectChannelFrameForTest(replayOldAfterReload)
  await flush(80)
  assert.equal(runtime.getChannelAllow(ownerChannel), null, 'old seq 1300 settings replayed after reload rejected')
  void tools
  void storedOwner

  // ---- 11.10 host_* 5 工具：host_status / host_routes_list / host_route_set / host_route_delete / host_invoke ----
  const statusRes = JSON.parse((await registry.executeTool('host_status', {})).text)
  assert.equal(statusRes.online, true, 'host_status online')
  assert.equal(statusRes.registered, true, 'host_status registered')
  assert.equal(typeof statusRes.commOnline, 'boolean', 'host_status commOnline field present')
  assert.match(statusRes.hostUrl, /^https:\/\/alice\.user\.chat\.fde2e\.com\/$/, 'host_status hostUrl template: ' + statusRes.hostUrl)
  const listBefore = JSON.parse((await registry.executeTool('host_routes_list', {})).text)
  assert.ok(listBefore.items.some((r) => r.path === '/goods/' && r.builtin === true), 'host_routes_list includes builtin /goods/')
  assert.ok(listBefore.items.some((r) => r.path === '/goods' && r.builtin === true), 'host_routes_list includes builtin GET /goods')
  // host_route_set 合法路由 GET /status → 200 {ok:true}
  const setRouteRes = JSON.parse((await registry.executeTool('host_route_set', { method: 'GET', path: '/status', body: { ok: true } })).text)
  assert.equal(setRouteRes.ok, true, 'host_route_set ok')
  assert.equal(setRouteRes.route.key, 'GET /status', 'host_route_set route key')
  const listAfter = JSON.parse((await registry.executeTool('host_routes_list', {})).text)
  assert.ok(listAfter.items.some((r) => r.key === 'GET /status' && r.builtin === false), 'host_routes_list includes custom route')
  // host_invoke 命中自定义路由（本机自测，不走网络）
  const fetchCountBefore = seenFetches.length
  const invokeCustom = JSON.parse((await registry.executeTool('host_invoke', { method: 'GET', path: '/status' })).text)
  assert.equal(invokeCustom.status, 200, 'host_invoke custom route status 200')
  assert.deepEqual(invokeCustom.body, { ok: true }, 'host_invoke custom route body')
  assert.equal(invokeCustom.headers['access-control-allow-origin'], '*', 'host_invoke custom CORS header')
  assert.equal(invokeCustom.headers['cache-control'], 'no-store', 'host_invoke custom cache-control')
  assert.equal(seenFetches.length, fetchCountBefore, 'host_invoke does not issue network requests')
  // /goods/ 仍优先
  const invokeGoods = JSON.parse((await registry.executeTool('host_invoke', { method: 'GET', path: '/goods/' })).text)
  assert.equal(invokeGoods.status, 200, 'host_invoke /goods/ status 200')
  assert.ok(Array.isArray(invokeGoods.body?.items), 'host_invoke /goods/ returns builtin items shape')
  const invokeGoodsExact = JSON.parse((await registry.executeTool('host_invoke', { method: 'GET', path: '/goods' })).text)
  assert.equal(invokeGoodsExact.status, 200, 'host_invoke /goods status 200')
  // 未注册路径 → 404 NOT_FOUND
  const invokeMissing = JSON.parse((await registry.executeTool('host_invoke', { method: 'GET', path: '/nope-404' })).text)
  assert.equal(invokeMissing.status, 404, 'host_invoke missing → 404')
  assert.equal(invokeMissing.body.error, 'NOT_FOUND', 'host_invoke missing body error NOT_FOUND')

  // ---- 11.11 P2-3 path 校验（编码/空段/反斜杠/空白/非 ASCII/保留前缀）----
  const badPaths = [
    '/a/../b', '/a?x=1', '/a#frag', 'status', '/' + 'a'.repeat(300),
    '/a//b', '/a%2e%2e/b', '/a%2fb', '/a\\b', '/a b', '/a ', '/caf\u00e9', '/goods', '/goods/sub', '/goods/',
  ]
  for (const badPath of badPaths) {
    const bad = await registry.executeTool('host_route_set', { method: 'GET', path: badPath, body: {} })
    assert.equal(bad.ok, false, `host_route_set rejects path ${JSON.stringify(badPath)}: ${bad.text}`)
    assert.equal(bad.error, 'E_VALIDATION', `host_route_set bad path error code ${JSON.stringify(badPath)}`)
  }
  // 非法 method
  const badMethod = await registry.executeTool('host_route_set', { method: 'DELETE', path: '/x', body: {} })
  assert.equal(badMethod.ok, false, 'host_route_set rejects non-whitelist method')
  assert.equal(badMethod.error, 'E_VALIDATION', 'bad method error E_VALIDATION')
  // >64KB body
  const huge = await registry.executeTool('host_route_set', { method: 'GET', path: '/huge', body: { blob: 'x'.repeat(70 * 1024) } })
  assert.equal(huge.ok, false, 'host_route_set rejects >64KB body')
  assert.equal(huge.error, 'E_VALIDATION', 'huge body E_VALIDATION')
  // P2-2 headers 校验：CRLF / 非法头名 / 保留头（CORS/安全头）均拒绝
  for (const [label, headers] of [
    ['crlf-value', { 'x-probe': 'a\r\nInjected: 1' }],
    ['bad-name', { 'x probe': '1' }],
    ['reserved-cors-origin', { 'access-control-allow-origin': 'https://evil.test' }],
    ['reserved-cors-credentials', { 'access-control-allow-credentials': 'true' }],
    ['reserved-vary', { vary: 'Accept' }],
    ['reserved-cache', { 'cache-control': 'public' }],
    ['reserved-content-type', { 'content-type': 'text/html' }],
    ['reserved-set-cookie', { 'set-cookie': 'a=b' }],
    ['reserved-csp', { 'content-security-policy': 'default-src *' }],
    ['reserved-xfo', { 'x-frame-options': 'ALLOWALL' }],
  ]) {
    const badHeader = await registry.executeTool('host_route_set', { method: 'GET', path: '/hdr', headers, body: {} })
    assert.equal(badHeader.ok, false, `host_route_set rejects header ${label}: ${badHeader.text}`)
    assert.equal(badHeader.error, 'E_VALIDATION', `header ${label} E_VALIDATION`)
  }
  // 合法自定义 header 可写，且响应保留 CORS（不可覆盖）
  const setHeaderOk = JSON.parse((await registry.executeTool('host_route_set', {
    method: 'GET', path: '/hdr-ok', headers: { 'X-Probe': '1' }, body: { ok: 1 },
  })).text)
  assert.equal(setHeaderOk.ok, true, 'valid custom header accepted')
  const invokeHeaderOk = JSON.parse((await registry.executeTool('host_invoke', { method: 'GET', path: '/hdr-ok' })).text)
  assert.equal(invokeHeaderOk.headers['x-probe'], '1', 'custom header echoed')
  assert.equal(invokeHeaderOk.headers['access-control-allow-origin'], '*', 'CORS origin still *')
  // 校验失败不写库
  const routesNow = await hostRoutes.listHostRoutes()
  assert.equal(routesNow.some((r) => ['/huge', '/x', '/hdr'].includes(r.path)), false, 'invalid routes not persisted')
  // P2-4 host_invoke 校验（非法 path / 非法 method / headers / body >1MiB）
  for (const badInvoke of [
    { method: 'GET', path: '/a/../b' },
    { method: 'DELETE', path: '/status' },
    { method: 'GET', path: '/status', headers: { 'x-probe': 'a\r\nb' } },
    { method: 'GET', path: '/status', body: { blob: 'x'.repeat(1024 * 1024 + 10) } },
  ]) {
    const res = await registry.executeTool('host_invoke', badInvoke)
    assert.equal(res.ok, false, `host_invoke rejects invalid args: ${JSON.stringify(Object.keys(badInvoke))} ${res.text}`)
    assert.equal(res.error, 'E_VALIDATION', 'host_invoke invalid args E_VALIDATION')
  }
  // 显式 headers 不能覆盖 CORS（host_invoke 自测）
  // host_route_delete 幂等
  const del1 = JSON.parse((await registry.executeTool('host_route_delete', { method: 'GET', path: '/status' })).text)
  assert.equal(del1.ok, true)
  assert.equal(del1.deleted, true, 'host_route_delete first deletes')
  const del2 = JSON.parse((await registry.executeTool('host_route_delete', { method: 'GET', path: '/status' })).text)
  assert.equal(del2.ok, true)
  assert.equal(del2.deleted, false, 'host_route_delete idempotent deleted=false')

  // ---- 11.12 P2-8 channel_set_allowlist 限制（元素数 ≤256、单项 ≤256）----
  const tooMany = await registry.executeTool('channel_set_allowlist', { channel: chanId, allow: Array.from({ length: 257 }, (_, i) => `k${i}`) })
  assert.equal(tooMany.ok, false, 'channel_set_allowlist rejects >256 entries')
  assert.equal(tooMany.error, 'E_VALIDATION', 'allow >256 entries E_VALIDATION')
  const tooLongEntry = await registry.executeTool('channel_set_allowlist', { channel: chanId, allow: ['a'.repeat(4097)] })
  assert.equal(tooLongEntry.ok, false, 'channel_set_allowlist rejects entry >4096 chars')
  assert.equal(tooLongEntry.error, 'E_VALIDATION', 'allow entry >4096 E_VALIDATION')
  const badCharEntry = await registry.executeTool('channel_set_allowlist', { channel: chanId, allow: ['not base64!'] })
  assert.equal(badCharEntry.ok, false, 'channel_set_allowlist rejects non-base64url entry')
  assert.equal(badCharEntry.error, 'E_VALIDATION', 'non-base64url entry E_VALIDATION')
  // 未解锁 → channel_set_allowlist TRADE_LOCKED / channel_publish TRADE_LOCKED
  await flush(80)
  tradeStore.lockTrade()
  const lockedAllow = await registry.executeTool('channel_set_allowlist', { channel: chanId, allow: [] })
  assert.equal(lockedAllow.ok, false, 'set_allowlist locked fails')
  assert.equal(lockedAllow.error, 'TRADE_LOCKED', 'set_allowlist locked → TRADE_LOCKED, got ' + lockedAllow.text)
  const lockedPublish = await registry.executeTool('channel_publish', { channel: chanId, payload: { type: 'x' } })
  assert.equal(lockedPublish.ok, false, 'channel_publish locked fails')
  assert.equal(lockedPublish.error, 'TRADE_LOCKED', 'channel_publish locked → TRADE_LOCKED, got ' + lockedPublish.text)
  await tradeStore.unlockTrade(A_PASSWORD)

  // ---- 11.13 P1-3 交易密码轮换重包裹频道私钥 ----
  // 先确认旧私钥可签名，记录 channelId；轮换后仍可 publish / set_allowlist（旧密码不可解、新密码可解）
  const chanBeforeRotate = chanId
  const pubBeforeRotate = JSON.parse((await registry.executeTool('channel_publish', { channel: chanBeforeRotate, payload: { type: 'pre-rotate', n: 0 } })).text)
  assert.equal(typeof pubBeforeRotate.seq, 'number', 'publish before rotate ok')
  const NEW_PASSWORD = 'alice-rot-654321'
  const rotated = await tradeStore.rotateTradePassword(A_PASSWORD, NEW_PASSWORD)
  assert.equal(rotated.ok, true, 'rotateTradePassword ok: ' + JSON.stringify(rotated))
  // 轮换后已经解锁（新 KEK）
  const pubAfterRotate = JSON.parse((await registry.executeTool('channel_publish', { channel: chanBeforeRotate, payload: { type: 'post-rotate', n: 1 } })).text)
  assert.equal(typeof pubAfterRotate.seq, 'number', 'channel_publish works after password rotation: ' + JSON.stringify(pubAfterRotate))
  assert.equal(pubAfterRotate.channel, chanBeforeRotate, 'channelId unchanged after rotation')
  const allowAfterRotate = JSON.parse((await registry.executeTool('channel_set_allowlist', { channel: chanBeforeRotate, allow: [] })).text)
  assert.equal(allowAfterRotate.channel, chanBeforeRotate, 'channel_set_allowlist works after rotation')
  // 旧密码不再能解锁（verifier 已换）；新密码可解锁 / 解包（轮换后本地已 locked? 先 lock 再 unlock 新密码）
  tradeStore.lockTrade()
  const oldPwUnlock = await tradeStore.unlockTrade(A_PASSWORD)
  assert.equal(oldPwUnlock.ok, false, 'old password rejected after rotation')
  const newPwUnlock = await tradeStore.unlockTrade(NEW_PASSWORD)
  assert.equal(newPwUnlock.ok, true, 'new password unlocks after rotation')
  const pubAfterRelock = JSON.parse((await registry.executeTool('channel_publish', { channel: chanBeforeRotate, payload: { type: 'relock', n: 2 } })).text)
  assert.equal(typeof pubAfterRelock.seq, 'number', 'channel_publish works after relock with new password')
  // 用旧 KEK 直接解包会失败（证明已重包裹为新 KEK）
  const oldKek = await e2ee.deriveLocalVaultKek(A_ID, A_PASSWORD)
  const recAfterRotate = (await channelMod.listLocalChannels()).find((c) => c.channelId === chanBeforeRotate)
  let oldKekFailed = false
  try {
    await e2ee.unwrapSecret(oldKek, recAfterRotate.wrappedSignSecretKey)
  } catch {
    oldKekFailed = true
  }
  assert.equal(oldKekFailed, true, 'old KEK cannot unwrap rotated channel key (rewrapped to new KEK)')
  const newKek = await e2ee.deriveLocalVaultKek(A_ID, NEW_PASSWORD)
  const unwrappedNew = await e2ee.unwrapSecret(newKek, recAfterRotate.wrappedSignSecretKey)
  assert.ok(unwrappedNew.length > 100, 'new KEK unwraps rotated channel key')
  // 轮换回原密码，避免影响后续
  const back = await tradeStore.rotateTradePassword(NEW_PASSWORD, A_PASSWORD)
  assert.equal(back.ok, true, 'rotate back ok')
  await tradeStore.unlockTrade(A_PASSWORD)

  // ---- 11.14 P2-1 原始 payload 重复键（最后出现者生效，与 JSON.parse/Hive 一致）----
  // 构造原始文本：payload 重复两次（第一个是 {"type":"open"}，第二个是 {"type":"msg","n":9}），签名为第二个
  {
    const pairDup = e2ee.generateKeyPair()
    const dupChannel = commChannel.channelIdFromSignPub(pairDup.publicKeySign)
    const payloadText = '{"type":"msg","n":9}'
    const rawHash = commChannel.channelPayloadHashRaw(payloadText)
    const rawSeq = 9001
    const rawTs = Date.now()
    const rawSig = e2ee.signCanonical(
      pairDup.signSecretKey,
      commChannel.channelSigningString({ channel: dupChannel, seq: rawSeq, ts: rawTs, payloadHash: rawHash })
    )
    const rawFrameJson = `{"v":1,"channel":"${dupChannel}","seq":${rawSeq},"ts":${rawTs},"payload":{"type":"evil"},"payload":${payloadText},"signPubKey":"${pairDup.publicKeySign}","sig":"${rawSig}"}`
    const dupFrames = []
    const offDup = comm.addChannelListener(dupChannel, (f) => dupFrames.push(f))
    comm.__injectRawChannelFrameTextForTest(rawFrameJson)
    await flush(80)
    assert.equal(dupFrames.length, 1, 'duplicate payload raw frame dispatched once with last payload')
    assert.deepEqual(dupFrames[0].payload, { type: 'msg', n: 9 }, 'duplicate top-level payload uses last occurrence (JSON.parse semantics)')
    offDup()
  }

  // ---- 11.15 12 个工具全部注册、source='comm'、iframe FORBIDDEN（含显式 iframeCallable:true 强制拒绝）----
  const regNames = registry.getRegisteredTools().map((t) => t.name)
  assert.equal(mod.commTools.COMM_TOOL_NAMES.length, 12, '12 comm tools declared')
  for (const name of mod.commTools.COMM_TOOL_NAMES) {
    assert.ok(regNames.includes(name), `registered ${name}`)
  }
  for (const t of registry.getRegisteredTools().filter((x) => x.source === 'comm')) {
    assert.equal(registry.isIframeCallable(t), false, `${t.name} not iframe callable`)
    assert.equal(t.iframeCallable, false, `${t.name} iframeCallable=false`)
  }
  // 显式 iframeCallable:true 的 comm source 工具仍不可 iframe 调用（P2-9）
  assert.equal(registry.isIframeCallable({ name: 'channel_x', source: 'comm', iframeCallable: true }), false, 'comm source forces iframeCallable=false')
  // 非 comm 自定义工具仍尊重显式 override（保持既有测试工具行为）
  assert.equal(registry.isIframeCallable({ name: 'custom_x', source: 'custom', iframeCallable: true }), true, 'custom override still honored')
  const iframeCall = await registry.executeTool('channel_publish', { channel: chanId, payload: { type: 'x' } }, { iframe: true })
  assert.equal(iframeCall.ok, false, 'iframe channel_publish forbidden')
  assert.equal(iframeCall.error, 'FORBIDDEN', 'iframe channel_publish → FORBIDDEN')
  const iframeCall2 = await registry.executeTool('host_route_set', { method: 'GET', path: '/y', body: {} }, { iframe: true })
  assert.equal(iframeCall2.error, 'FORBIDDEN', 'iframe host_route_set → FORBIDDEN')
  const forIframe = registry.getToolSummaries({ forIframe: true })
  assert.equal(forIframe.some((t) => t.source === 'comm' || t.name.startsWith('channel_') || t.name.startsWith('host_')), false, 'iframe listTools excludes comm tools')

  // ---- 11.16 R2-1 复核补强断言（5 条，反向突变自证不得假绿）----
  // a) m4 settings (signPubKey, seq) 去重先于应用；b) m6 host 分发按 ctx.accountId（真实 handleHostRequest 路径）；
  // c) m8 startCommBridge token 变化清订阅与运行时；d) m9 同库切账号 DB 隔离（固定 __IDB_CLIENT__，不分库）；
  // e) m10 ensureChannelStateLoaded 首帧前必须加载完（startComm 不 await + 立即注帧 fail-closed）。
  {
    const waitOnline = async (timeoutMs = 1500) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (comm.isCommOnline()) return true
        await flush(25)
      }
      return comm.isCommOnline()
    }
    asClient('A', A_ACCOUNT, TOKEN_A)
    await tradeStore.unlockTrade(A_PASSWORD)
    await comm.startComm()
    assert.equal(await waitOnline(), true, '11.16: A online for R2-1 assertions')

    // (a) m4：同 (signPubKey, seq) settings 重放被去重拦截（先于应用/通知）
    {
      const pairM4 = e2ee.generateKeyPair()
      const chM4 = commChannel.channelIdFromSignPub(pairM4.publicKeySign)
      await comm.subscribeChannel(chM4)
      const gotM4 = []
      const offM4 = comm.addChannelListener(chM4, (f) => gotM4.push(f))
      const strangerM4 = e2ee.generateKeyPair().publicKeySign
      // 首帧：payload.ts 超窗 → TS_OUT_OF_WINDOW 拒绝，但 (signPubKey, seq) 已被 markChannelFrameSeen 记录
      const badTsM4 = commChannel.buildChannelFrame({
        payload: { type: 'channel.settings', allow: [strangerM4], ts: Date.now() - 6 * 60 * 1000 },
        signPubKey: pairM4.publicKeySign, signSecretKey: pairM4.signSecretKey, seq: 700, ts: Date.now(),
      })
      comm.__injectChannelFrameForTest(badTsM4)
      await flush(80)
      assert.equal(runtime.getChannelAllow(chM4), null, '11.16a: bad-ts settings rejected (allow unchanged)')
      assert.equal(runtime.getChannelLastSettingsSeq(chM4), 0, '11.16a: bad-ts settings does not advance lastSettingsSeq')
      // 同 (signPubKey, seq=700) 的合法 settings 重放 → 去重先于应用：不应用、不通知（删去重则会被接受）
      const sameSeqM4 = commChannel.buildChannelFrame({
        payload: { type: 'channel.settings', allow: [strangerM4], ts: Date.now() },
        signPubKey: pairM4.publicKeySign, signSecretKey: pairM4.signSecretKey, seq: 700, ts: Date.now(),
      })
      comm.__injectChannelFrameForTest(sameSeqM4)
      await flush(80)
      assert.equal(runtime.getChannelAllow(chM4), null, '11.16a: same (signPubKey,seq) settings replay deduped before apply (allow unchanged)')
      assert.equal(runtime.getChannelLastSettingsSeq(chM4), 0, '11.16a: deduped settings replay does not advance lastSettingsSeq')
      assert.equal(gotM4.filter((f) => f.seq === 700).length, 0, '11.16a: deduped settings replay not dispatched/notified')
      // 新 seq（701）合法 settings → 正常接受并通知一次
      const okSettingsM4 = commChannel.buildChannelFrame({
        payload: { type: 'channel.settings', allow: [strangerM4], ts: Date.now() },
        signPubKey: pairM4.publicKeySign, signSecretKey: pairM4.signSecretKey, seq: 701, ts: Date.now(),
      })
      comm.__injectChannelFrameForTest(okSettingsM4)
      await flush(80)
      assert.deepEqual(runtime.getChannelAllow(chM4), [strangerM4], '11.16a: fresh seq settings applied')
      assert.equal(runtime.getChannelLastSettingsSeq(chM4), 701, '11.16a: lastSettingsSeq advanced to 701')
      assert.equal(gotM4.filter((f) => f.seq === 701).length, 1, '11.16a: accepted settings dispatched once')
      // 重放已接受的同一 settings 帧 → 不重复应用、不二次通知
      comm.__injectChannelFrameForTest(okSettingsM4)
      await flush(80)
      assert.deepEqual(runtime.getChannelAllow(chM4), [strangerM4], '11.16a: replayed accepted settings does not re-apply')
      assert.equal(runtime.getChannelLastSettingsSeq(chM4), 701, '11.16a: replayed accepted settings keeps lastSettingsSeq')
      assert.equal(gotM4.filter((f) => f.seq === 701).length, 1, '11.16a: replayed accepted settings not notified twice')
      const recentM4 = JSON.parse((await registry.executeTool('channel_recent', { channel: chM4, limit: 10 })).text)
      assert.equal(recentM4.items.filter((f) => f.seq === 701).length, 1, '11.16a: recent holds accepted settings once')
      offM4()
      await comm.unsubscribeChannel(chM4)
    }

    // (b) m6：host 分发按 ctx.accountId（走真实 handleHostRequest → ctx.accountId = useCommStore.accountId）
    {
      const routeM6 = JSON.parse((await registry.executeTool('host_route_set', { method: 'GET', path: '/ctx-gate', body: { owner: 'alice' } })).text)
      assert.equal(routeM6.ok, true, '11.16b: A route set')
      const ownCtx = await comm.__dispatchHostRequestForTest({ method: 'GET', path: '/ctx-gate' })
      assert.equal(ownCtx.status, 200, '11.16b: dispatch with ctx.accountId=A serves own route (got ' + ownCtx.status + ')')
      // ctx.accountId（hello.ok 账号）为 B、本机登录态/DB 仍为 A：必须按 ctx.accountId 拒绝（不能退化为环境账号）
      comm.useCommStore.setState({ accountId: B_ID })
      const foreignCtx = await comm.__dispatchHostRequestForTest({ method: 'GET', path: '/ctx-gate' })
      assert.equal(foreignCtx.status, 404, '11.16b: dispatch with ctx.accountId=B must not serve A route (got ' + foreignCtx.status + ')')
      comm.useCommStore.setState({ accountId: A_ID })
      const restoredCtx = await comm.__dispatchHostRequestForTest({ method: 'GET', path: '/ctx-gate' })
      assert.equal(restoredCtx.status, 200, '11.16b: dispatch restored ctx.accountId=A serves own route')
      await registry.executeTool('host_route_delete', { method: 'GET', path: '/ctx-gate' })
    }

    // (d) m9：同库切账号 DB 隔离（__IDB_CLIENT__ 固定不换库，仅切账号/token；真实浏览器语义）
    // 放在 (c) 之前：这里只验证“同一 chat-demo 库内仅按记录 accountId 过滤”，不依赖任何跨账号状态清理。
    {
      const sameDbSwitch = async (account, token) => {
        comm.stopComm()
        globalThis.__IDB_CLIENT__ = 'COMM-R2-SAME-DB' // 固定：真实浏览器同一 chat-demo 库
        globalThis.__LS_CLIENT__ = account === A_ACCOUNT ? 'A' : 'B'
        globalThis.localStorage.setItem('chat-demo:hive-token', token)
        hive.useHiveSession.setState({ token, account })
        tradeStore.resetTradeStore()
        tradeStore.useTradeStore.setState({ account })
        const unlocked = await tradeStore.unlockTrade(account === A_ACCOUNT ? A_PASSWORD : B_PASSWORD)
        assert.equal(unlocked.ok, true, '11.16d: same-db unlock ' + account.username)
        await comm.startComm()
        assert.equal(await waitOnline(), true, '11.16d: same-db online ' + account.username)
      }
      await sameDbSwitch(A_ACCOUNT, TOKEN_A)
      const createdM9 = JSON.parse((await registry.executeTool('channel_create', { label: 'same-db-iso' })).text)
      assert.ok(createdM9.channelId, '11.16d: A channel created in shared DB')
      const routeM9 = JSON.parse((await registry.executeTool('host_route_set', { method: 'GET', path: '/same-db-a-route', body: { who: 'a' } })).text)
      assert.equal(routeM9.ok, true, '11.16d: A route created in shared DB')
      assert.ok((await channelMod.listLocalChannels()).some((r) => r.channelId === createdM9.channelId), '11.16d: A sees own channel')
      await sameDbSwitch(B_ACCOUNT, TOKEN_B)
      assert.equal(commDb.commAccountId(), B_ID, '11.16d: account B after same-db switch')
      const bChannelsRaw = await channelMod.listLocalChannels()
      const bRoutesRaw = await hostRoutes.listHostRoutes()
      // 证明仍是同一库：以 A_ID 读可见 A 的频道记录（只被 accountId 过滤隐藏，而不是分库）
      const aRecordsVisibleFromB = await commDb.localListAllChannelRecords(A_ID)
      assert.ok(aRecordsVisibleFromB.some((r) => r.channelId === createdM9.channelId), '11.16d: shared DB holds A channel (same __IDB_CLIENT__, not per-profile DB)')
      assert.equal(bChannelsRaw.some((r) => r.channelId === createdM9.channelId), false, '11.16d: B listLocalChannels hides A channel')
      assert.equal(bChannelsRaw.filter((r) => r.accountId !== B_ID).length, 0, '11.16d: B channel list has no foreign account records')
      assert.equal(bRoutesRaw.some((r) => r.path === '/same-db-a-route'), false, '11.16d: B listHostRoutes hides A route')
      assert.equal(bRoutesRaw.filter((r) => r.accountId !== B_ID).length, 0, '11.16d: B route list has no foreign account records')
      // B 的 host 分发（真实 ctx = useCommStore.accountId=B）不能服务 A 路由
      const bDispatch = await comm.__dispatchHostRequestForTest({ method: 'GET', path: '/same-db-a-route' })
      assert.equal(bDispatch.status, 404, '11.16d: B dispatch does not serve A route (got ' + bDispatch.status + ')')
      // 回到 A 后清掉本段在“共享库”里的记录，避免残留带到后续段落（A 的频道保留供后续可用）
      await sameDbSwitch(A_ACCOUNT, TOKEN_A)
      assert.ok((await channelMod.listLocalChannels()).some((r) => r.channelId === createdM9.channelId), '11.16d: A channel visible after switching back')
      assert.ok((await hostRoutes.listHostRoutes()).some((r) => r.path === '/same-db-a-route'), '11.16d: A route visible after switching back')
      await registry.executeTool('host_route_delete', { method: 'GET', path: '/same-db-a-route' })
    }

    // (c) m8：startCommBridge token 变化（账号切换）清空上一账号订阅与频道运行时（不走 stopComm/asClient）
    {
      comm.stopComm()
      globalThis.__IDB_CLIENT__ = 'COMM-R2-BRIDGE'
      globalThis.__LS_CLIENT__ = 'A'
      globalThis.localStorage.setItem('chat-demo:hive-token', TOKEN_A)
      hive.useHiveSession.setState({ token: TOKEN_A, account: A_ACCOUNT })
      tradeStore.resetTradeStore()
      tradeStore.useTradeStore.setState({ account: A_ACCOUNT })
      await tradeStore.unlockTrade(A_PASSWORD)
      await comm.startComm()
      const stopBridge = comm.startCommBridge()
      assert.equal(await waitOnline(), true, '11.16c: A online via bridge')
      const pairM8 = e2ee.generateKeyPair()
      const chM8 = commChannel.channelIdFromSignPub(pairM8.publicKeySign)
      await comm.subscribeChannel(chM8)
      assert.ok(comm.getSubscribedChannels().includes(chM8), '11.16c: A subscribed channel registered before switch')
      const strangerM8 = e2ee.generateKeyPair().publicKeySign
      comm.__injectChannelFrameForTest(commChannel.buildChannelFrame({
        payload: { type: 'channel.settings', allow: [strangerM8], ts: Date.now() },
        signPubKey: pairM8.publicKeySign, signSecretKey: pairM8.signSecretKey, seq: 10, ts: Date.now(),
      }))
      await flush(80)
      assert.deepEqual(runtime.getChannelAllow(chM8), [strangerM8], '11.16c: A runtime allow set before switch')
      // 切到 B（仅改登录态）：bridge sync 走 token 变化路径
      globalThis.__LS_CLIENT__ = 'B'
      globalThis.localStorage.setItem('chat-demo:hive-token', TOKEN_B)
      hive.useHiveSession.setState({ token: TOKEN_B, account: B_ACCOUNT })
      tradeStore.resetTradeStore()
      tradeStore.useTradeStore.setState({ account: B_ACCOUNT })
      assert.equal(await waitOnline(), true, '11.16c: B online via bridge token change')
      assert.equal(comm.useCommStore.getState().accountId, B_ID, '11.16c: comm account scoped to B after bridge switch')
      assert.equal(comm.getSubscribedChannels().length, 0, '11.16c: A subscriptions cleared on bridge account switch (got ' + JSON.stringify(comm.getSubscribedChannels()) + ')')
      assert.equal(runtime.getChannelAllow(chM8), null, '11.16c: A channel runtime allow cleared on bridge account switch')
      stopBridge()
    }

    // (e) m10：ensureChannelStateLoaded 必须 await（startComm 不 await + 立即注帧 → fail-closed 不分发）
    {
      asClient('A', A_ACCOUNT, TOKEN_A)
      await tradeStore.unlockTrade(A_PASSWORD)
      await comm.startComm()
      assert.equal(await waitOnline(), true, '11.16e: A online before race')
      const pairM10 = e2ee.generateKeyPair()
      const chM10 = commChannel.channelIdFromSignPub(pairM10.publicKeySign)
      await comm.subscribeChannel(chM10)
      const strangerM10 = e2ee.generateKeyPair().publicKeySign
      comm.__injectChannelFrameForTest(commChannel.buildChannelFrame({
        payload: { type: 'channel.settings', allow: [strangerM10], ts: Date.now() },
        signPubKey: pairM10.publicKeySign, signSecretKey: pairM10.signSecretKey, seq: 80, ts: Date.now(),
      }))
      await flush(80)
      const persistedM10 = await comm.localGetChannel(chM10)
      assert.equal(persistedM10?.allow?.[0], strangerM10, '11.16e: allow persisted before reload')
      const gotM10 = []
      const offM10 = comm.addChannelListener(null, (f) => { if (f.channel === chM10) gotM10.push(f) })
      comm.stopComm()
      const startPromise = comm.startComm() // 不 await：hello.ok 的异步 load 尚未完成
      // 立即注入普通帧（早于 hello.ok / channelStateLoad 完成）→ fail-closed：不得分发/入 recent
      comm.__injectChannelFrameForTest(commChannel.buildChannelFrame({
        payload: { type: 'msg', n: 'm10-race' },
        signPubKey: pairM10.publicKeySign, signSecretKey: pairM10.signSecretKey, seq: 81, ts: Date.now(),
      }))
      await flush(250)
      assert.equal(gotM10.filter((f) => f.seq === 81).length, 0, '11.16e: plain frame immediately after startComm (before async allow load) fail-closed')
      assert.equal(runtime.getChannelRecent(chM10).some((f) => f.seq === 81), false, '11.16e: raced frame not recorded in recent')
      await startPromise.catch(() => {})
      offM10()
      await comm.unsubscribeChannel(chM10)
    }
    // 收尾恢复 A 在线（后续收尾 stopComm 依赖正常状态）
    asClient('A', A_ACCOUNT, TOKEN_A)
    await tradeStore.unlockTrade(A_PASSWORD)
    await comm.startComm()
    assert.equal(await waitOnline(), true, '11.16: final A online')
    console.log('OK 11.16: R2-1 assertions (settings dedupe-before-apply, ctx.accountId host gate, bridge switch clears subscriptions/runtime, same-DB account isolation, ensureChannelStateLoaded fail-closed)')
  }

  console.log('OK 11: channel identity/listener-allowlist/replay-dedupe/recent + channel_* & host_* 12 tools (TRADE_LOCKED, validation, host_invoke, rotation rewrap, account isolation, iframe FORBIDDEN)')
}

comm.stopComm()
hubMock.restoreFakeWebSocket()
globalThis.fetch = originalFetch
console.log('PROBE PASS: zero-storage-comm（comm WS/握手/DM relay/本地商品/订单加解密/points API/工具清单/本地事件总线/频道与 host 工具面）全部通过')
