/**
 * DM 服务层探针（Node，无浏览器；rspack node bundle + 内存 idb mock + fake WS comm hub）：
 *   node scripts/dm-service-probe.mjs
 *
 * 零存储通讯 v1 契约（§4）下的 DM 核心链路：
 * 1) 联系人账号链接二维码（无公钥）+ 在线握手（contact.hello/accept + SAS + 配对密钥 + KEK 包裹）；
 * 2) 在线发送文本：A send → comm relay → B 解密/验签/写消息+thread(unread=1)+回 ack → A state=sent；
 *    B markThreadRead → dm.read → A state=read；双方日志链 verifyLogChain 通过；
 * 3) 离线：relay OFFLINE → A failed/OFFLINE 本地保留；retry 在线后成功 → sending（等待 ack）；
 * 4) 编辑/删除/撤回：A edit → B 文本更新；delete/recall → B 内容清空 + 状态；篡改日志拒绝应用；
 * 5) 小程序消息：合法可接收、不存在 appId→MINIAPP_NOT_FOUND；
 * 6) 锁定收件：B 锁定（无 KEK）→ 帧进 inbox → 解锁 → processPendingInbox 处理并回 ack；
 * 7) 工具面：contacts 8 + dm 10 工具注册、executeTool('dm_send_message') 未解锁 E2EE_LOCKED / 正常 ok、
 *    结果无 SK/私钥/密码、iframe FORBIDDEN、dm_get_messages 多条 >8KB 被 clamp；
 * 8) 旧端点零调用（/api/chat/message-keys*、/api/chat/dm/relay、/api/chat/dm/online 一律不请求）。
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// ---------------------------------------------------------------------------
// 反向突变自证：改源码 → 子探针必须失败 → 还原
// ---------------------------------------------------------------------------
const MUTATIONS = {
  // 缺陷 1 回归：DM_DB_VERSION 退回 1（v1 旧库不触发 upgrade → handshakes 缺失）
  'dm-db-version': {
    file: 'src/services/dm/dmDb.ts',
    from: 'export const DM_DB_VERSION = 2',
    to: 'export const DM_DB_VERSION = 1',
  },
}
const mutateArg = process.argv.find((arg) => arg.startsWith('--mutate='))
const mutateName = mutateArg?.slice('--mutate='.length)
if (mutateName) {
  const mutation = MUTATIONS[mutateName]
  assert.ok(mutation, `未知突变: ${mutateName}`)
  const filePath = path.join(root, mutation.file)
  const original = readFileSync(filePath, 'utf8')
  assert.ok(original.includes(mutation.from), `突变锚点不存在: ${mutation.file}`)
  writeFileSync(filePath, original.replace(mutation.from, mutation.to))
  let failed = false
  let output = ''
  try {
    execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--inner'], {
      cwd: root,
      stdio: 'pipe',
      encoding: 'utf8',
    })
  } catch (error) {
    failed = true
    output = `${error.stdout ?? ''}${error.stderr ?? ''}`
  } finally {
    writeFileSync(filePath, original)
  }
  assert.ok(failed, `突变 ${mutateName} 未被探针检出（应失败却通过）`)
  console.log(`MUTATION OK: ${mutateName} → 子探针 exit 1（已还原 ${mutation.file}）`)
  console.log(output.split('\n').filter((l) => l.includes('AssertionError') || l.includes('Error')).slice(0, 3).join('\n'))
  process.exit(0)
}

const outDir = path.join(root, 'tmp', 'dm-service-probe-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

const entry = path.join(outDir, 'entry.ts')
writeFileSync(
  entry,
  `export * as e2ee from '${root}/src/services/e2ee/index.ts'
export * as vault from '${root}/src/services/e2ee/vaultSession.ts'
export * as tradeStore from '${root}/src/services/trade/store.ts'
export * as tradeDb from '${root}/src/services/trade/tradeDb.ts'
export * as dmService from '${root}/src/services/dm/service.ts'
export * as dmContacts from '${root}/src/services/dm/contacts.ts'
export * as dmHandshake from '${root}/src/services/dm/handshake.ts'
export * as dmStore from '${root}/src/services/dm/store.ts'
export * as dmTools from '${root}/src/services/dm/tools.ts'
export * as dmDb from '${root}/src/services/dm/dmDb.ts'
export * as comm from '${root}/src/services/comm/index.ts'
export * as hubMock from '${root}/scripts/__comm-hub-mock.ts'
export * as miniappStorage from '${root}/src/services/miniapp/storage.ts'
export * as miniappInject from '${root}/src/services/miniapp/inject.ts'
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
  env: { ...process.env, DM_PROBE_ROOT: root, DM_PROBE_OUT: outDir, DM_PROBE_ENTRY: entry },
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
globalThis.__HIVE_API_ORIGIN__ = 'https://hive.test'
globalThis.__COMM_ORIGIN__ = 'https://comm.test'
globalThis.__USER_HOST_TEMPLATE__ = 'https://{username}.user.chat.fde2e.com'
globalThis.__API_ORIGIN__ = 'https://fde2e.test'
globalThis.__CHAT_CONFIG_URL__ = ''

const mod = requireProbe(path.join(outDir, 'probe.cjs'))
const { e2ee, tradeStore, dmService, dmContacts, dmHandshake, dmStore, dmTools, comm, hubMock, miniappStorage, registry, someevents, hive, idbMock, dbMock } = mod
void dbMock
void e2ee
void someevents
idbMock.__resetIdb()
// 全探针严格模式：未通过 upgrade/createObjectStore 创建的 store 访问即抛 NotFoundError
// （与真实 IndexedDB 一致；防「缺 store 也绿」的假绿 —— 生产 P0 handshakes 缺 store 回归）。
globalThis.__IDB_MOCK_STRICT__ = true
hubMock.installFakeWebSocket()
const hub = hubMock.resetCommHub()

// 独立 localStorage（按 __LS_CLIENT__ 隔离）与 IndexedDB（__IDB_CLIENT__）
const lsStore = { A: new Map(), B: new Map() }
globalThis.__LS_CLIENT__ = 'A'
globalThis.localStorage = {
  getItem: (k) => (lsStore[globalThis.__LS_CLIENT__].has(k) ? lsStore[globalThis.__LS_CLIENT__].get(k) : null),
  setItem: (k, v) => lsStore[globalThis.__LS_CLIENT__].set(k, String(v)),
  removeItem: (k) => lsStore[globalThis.__LS_CLIENT__].delete(k),
  clear: () => lsStore[globalThis.__LS_CLIENT__].clear(),
}

const A_ID = '0ec0a7dc-edde-4197-8cf9-49b29a4aa819'
const B_ID = '11111111-2222-3333-4444-555555555555'
const A_ACCOUNT = { id: A_ID, username: 'alice', displayName: 'Alice' }
const B_ACCOUNT = { id: B_ID, username: 'bob', displayName: 'Bob' }
const TOKEN_A = hub.addAccount(A_ACCOUNT, 'token-alice')
const TOKEN_B = hub.addAccount(B_ACCOUNT, 'token-bob')
const PASSWORD_A = 'alice-pass-123456'
const PASSWORD_B = 'bob-pass-123456'

const jsonResponse = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
})
// 模拟 Hive 账号属性 trade_password（按 token 账号隔离；服务端只存 verifier）
const remoteTradeVerifiers = new Map()
const TOKEN_BY_ACCOUNT = new Map([[A_ID, TOKEN_A], [B_ID, TOKEN_B]])
const ACCOUNT_BY_TOKEN = new Map([[TOKEN_A, A_ACCOUNT], [TOKEN_B, B_ACCOUNT]])
const seenFetches = []
globalThis.fetch = async (url, init = {}) => {
  const u = String(url)
  const method = (init.method ?? 'GET').toUpperCase()
  seenFetches.push({ url: u, method })
  if (u.includes('/api/me/attributes/trade_password')) {
    const auth = new Headers(init.headers ?? {}).get('authorization') ?? ''
    const token = auth.replace(/^Bearer\s+/i, '')
    const account = ACCOUNT_BY_TOKEN.get(token)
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
      return jsonResponse(200, { key: 'trade_password', value, updatedAt: new Date().toISOString() })
    }
    if (method === 'DELETE') {
      const deleted = remoteTradeVerifiers.delete(account.id)
      return jsonResponse(200, { ok: true, deleted })
    }
    return jsonResponse(405, { code: 'E_METHOD_NOT_ALLOWED', message: 'method not allowed' })
  }
  if (u.includes('/api/chat/users')) {
    const q = (new URL(u).searchParams.get('q') ?? '').toLowerCase()
    const items = [A_ACCOUNT, B_ACCOUNT]
      .filter((a) => a.username.toLowerCase().includes(q) || a.id.toLowerCase().includes(q))
      .map((a) => ({ accountId: a.id, username: a.username, displayName: a.displayName }))
    return jsonResponse(200, { items, total: items.length })
  }
  if (u.includes('/api/chat/points/me')) {
    const account = globalThis.__LS_CLIENT__ === 'B' ? B_ACCOUNT : A_ACCOUNT
    return jsonResponse(200, {
      account,
      points: { balanceCents: 1000, groupKey: 'normal', groupName: '普通组', concurrency: 4 },
    })
  }
  if (u.includes('/api/chat/points/intents')) {
    return jsonResponse(200, { items: [] })
  }
  if (u.includes('/api/chat/points/ledger')) {
    return jsonResponse(200, { items: [], total: 0 })
  }
  return jsonResponse(404, { code: 'NOT_FOUND', message: `unexpected fetch ${method} ${u}` })
}

// 自动虚拟 socket：非当前上下文的对端在线（接收 relay）
const virtualSockets = new Map()
const OTHER = { A: { id: B_ID, name: 'B' }, B: { id: A_ID, name: 'A' } }
let autoVirtual = false
const asClient = (client, account, token) => {
  comm.stopComm()
  globalThis.__IDB_CLIENT__ = client
  globalThis.__LS_CLIENT__ = client
  globalThis.localStorage.setItem('chat-demo:hive-token', token)
  hive.useHiveSession.setState({ token, account })
  tradeStore.resetTradeStore()
  tradeStore.useTradeStore.setState({ account })
  if (autoVirtual) {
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
const relayedTo = (accountId) => hub.relayLog().filter((r) => r.toAccountId === accountId && r.delivered).map((r) => r.frame)
const flush = (ms = 30) => new Promise((r) => setTimeout(r, ms))
// 独立计算 SAS（不调用 dmHandshake.computeContactSas）：base64url(sha3_256(A.kemPubRaw || B.kemPubRaw || utf8(nonce))[:4])
const e2eeKeyFingerprintSas = async (aKemPub, bKemPub, nonce) => {
  const { sha3_256 } = await import('@noble/hashes/sha3.js')
  const raw = (text) => Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  const digest = sha3_256(new Uint8Array([...raw(aKemPub), ...raw(bKemPub), ...new TextEncoder().encode(nonce)]))
  return Buffer.from(digest.slice(0, 4)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
/** P1-2：走真实 relay listener 路径（comm 入站 relay → 串行监听器），返回处理完成的等待 */
const injectRelay = async (fromAccountId, frame) => {
  comm.__injectRelayFrameForTest(fromAccountId, frame)
  await flush(40)
}

// 登录 A，设本地密码（KEK 解锁）
asClient('A', A_ACCOUNT, TOKEN_A)
await comm.startComm()
const setA = await tradeStore.setTradePassword(PASSWORD_A)
assert.equal(setA.ok, true, 'A set password: ' + JSON.stringify(setA))

// ---------------------------------------------------------------------------
// 1. 在线握手（A→B）与联系人
// ---------------------------------------------------------------------------
autoVirtual = true
const bVirtual = hub.createVirtualSocket(B_ID)
const addPromise = dmContacts.addContact({ username: 'bob', waitTimeoutMs: 30_000 }).catch((e) => ({ error: e }))
let helloFrame = null
for (let i = 0; i < 200 && !helloFrame; i++) {
  const list = relayedTo(B_ID).filter((f) => f?.type === 'contact.hello')
  if (list.length > 0) helloFrame = list[list.length - 1]
  await new Promise((r) => setTimeout(r, 10))
}
assert.ok(helloFrame, 'contact.hello relayed')
asClient('B', B_ACCOUNT, TOKEN_B)
const setB = await tradeStore.setTradePassword(PASSWORD_B)
assert.equal(setB.ok, true, 'B set password: ' + JSON.stringify(setB))
await comm.startComm()
// P1-2：走真实 relay listener 路径（contacts 模块已注册唯一 contact.* 监听；只处理一次）
await injectRelay(A_ID, helloFrame)
// 重复注入同一 hello 也不应产生第二条 pending / 不应报错
await injectRelay(A_ID, helloFrame)
const pending = await dmHandshake.listPendingHandshakes()
assert.equal(pending.length, 1, 'B pending handshake')
// P1-3：A 侧 pending handshake 记录不含明文 secretKey 字段，私钥经 KEK 包裹
asClient('A', A_ACCOUNT, TOKEN_A)
await tradeStore.unlockTrade(PASSWORD_A)
const aHandshakes = await mod.dmDb.dbGetAllHandshakes()
assert.equal(aHandshakes.length, 1, 'A pending handshake record exists')
assert.equal('localKemSecretKey' in aHandshakes[0], false, 'no plaintext localKemSecretKey in handshakes store')
assert.equal('localSignSecretKey' in aHandshakes[0], false, 'no plaintext localSignSecretKey in handshakes store')
assert.ok(aHandshakes[0].wrappedLocalKemSecretKey.length > 20 && aHandshakes[0].wrappedLocalSignSecretKey.length > 20, 'handshake secret keys wrapped by KEK')
asClient('B', B_ACCOUNT, TOKEN_B)
await tradeStore.unlockTrade(PASSWORD_B)
await comm.startComm()
const acceptRes = await dmContacts.acceptHandshake(A_ID)
assert.ok(acceptRes.sas && acceptRes.sas.length === 6, 'SAS generated')
let acceptFrame = null
for (let i = 0; i < 200 && !acceptFrame; i++) {
  const list = relayedTo(A_ID).filter((f) => f?.type === 'contact.accept')
  if (list.length > 0) acceptFrame = list[list.length - 1]
  await new Promise((r) => setTimeout(r, 10))
}
assert.ok(acceptFrame, 'contact.accept relayed to A')
asClient('A', A_ACCOUNT, TOKEN_A)
await tradeStore.unlockTrade(PASSWORD_A)
await comm.startComm()
// P1-2：accept 经真实 relay listener 路径处理（两条监听曾并发导致重复 persist + INVALID_HANDSHAKE）
const errBefore = dmStore.useDmStore.getState().lastError
await injectRelay(B_ID, acceptFrame)
const addDone = await addPromise
assert.ok(addDone && !addDone.error, 'A contact saved: ' + JSON.stringify(addDone))
const contactA = await dmContacts.getContact(B_ID)
assert.ok(contactA && contactA.sas && contactA.sas.length === 6, 'A contact has SAS')
assert.equal(dmStore.useDmStore.getState().lastError, errBefore, 'single relay listener: no duplicate-handshake error')
// 独立计算 SAS 与双方一致（P2-3：非恒真断言）
const expectSas = await e2eeKeyFingerprintSas(helloFrame.kemPub, acceptFrame.kemPub, helloFrame.nonce)
assert.equal(contactA.sas, expectSas, 'A SAS equals independently computed SAS')
// pending handshake 已被清理（P1-3）
assert.equal((await mod.dmDb.dbGetAllHandshakes()).length, 0, 'A pending handshake cleaned after accept')
console.log('OK 1: handshake online via real relay listener + contact saved (SAS=' + contactA.sas + ')')

await dmService.initDmService()

/** 以 B 上下文处理一条 relay 帧（A 的 dm 帧 toAccountId=B_ID），处理后恢复 A 上下文 */
const deliverToB = async (frame) => {
  asClient('B', B_ACCOUNT, TOKEN_B)
  await tradeStore.unlockTrade(PASSWORD_B)
  await comm.startComm()
  await dmService.initDmService()
  await dmService.handleDmRelayEvent(A_ID, frame)
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(PASSWORD_A)
  await comm.startComm()
  await dmService.initDmService()
}

// ---------------------------------------------------------------------------
// 2. 在线发送文本 → B 解密/验签 + ack → sent；B mark_read → read
// ---------------------------------------------------------------------------
{
  const sendRes = await dmService.sendTextMessage(B_ID, 'hello e2ee')
  assert.equal(sendRes.message.state, 'sending', 'A sending after relay delivered')
  assert.equal(sendRes.pendingAck, true)
  const dmFrameA = relayedTo(B_ID).filter((f) => f?.type === 'dm.message').pop()
  assert.ok(dmFrameA, 'dm.message relayed')
  await deliverToB(dmFrameA)
  // B 上下文读消息（deliverToB 已恢复 A；重新切 B 读）
  asClient('B', B_ACCOUNT, TOKEN_B)
  await tradeStore.unlockTrade(PASSWORD_B)
  await dmService.initDmService()
  const bMsgs = await dmService.getMessages(A_ID)
  const inMsg = bMsgs.find((m) => m.direction === 'in' && m.text === 'hello e2ee')
  assert.ok(inMsg, 'B decrypted message')
  assert.equal(inMsg.state, 'sent')
  const ackFrame = relayedTo(A_ID).filter((f) => f?.type === 'dm.ack').pop()
  assert.ok(ackFrame, 'dm.ack relayed to A')
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(PASSWORD_A)
  await comm.startComm()
  await dmService.initDmService()
  await dmService.handleDmRelayEvent(B_ID, ackFrame)
  const aMsgs = await dmService.getMessages(B_ID)
  const outMsg = aMsgs.find((m) => m.direction === 'out' && m.text === 'hello e2ee')
  assert.ok(outMsg && outMsg.state === 'sent', 'A state sent after ack')
  // B 已读 → dm.read → A state read
  asClient('B', B_ACCOUNT, TOKEN_B)
  await tradeStore.unlockTrade(PASSWORD_B)
  await dmService.initDmService()
  const readRes = await dmService.markThreadRead(A_ID)
  assert.equal(readRes.ok, true)
  assert.ok(readRes.count >= 1, 'read log appended')
  const readFrame = relayedTo(A_ID).filter((f) => f?.type === 'dm.read').pop()
  assert.ok(readFrame, 'dm.read relayed to A')
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(PASSWORD_A)
  await comm.startComm()
  await dmService.initDmService()
  await dmService.handleDmRelayEvent(B_ID, readFrame)
  const aMsgs2 = await dmService.getMessages(B_ID)
  const outMsg2 = aMsgs2.find((m) => m.direction === 'out' && m.text === 'hello e2ee')
  assert.equal(outMsg2?.state, 'read', 'A state read after dm.read')
  const status = await dmService.getMessageStatus(outMsg2.id)
  assert.equal(status.chainValid, true, 'A chain valid: ' + status.chainError)
  assert.equal(JSON.stringify(dmFrameA).includes('hello e2ee'), false, 'no plaintext on wire')
  console.log('OK 2: send → ack/sent → read; chain valid; ciphertext only')
}

// ---------------------------------------------------------------------------
// 3. 离线：relay OFFLINE → failed；retry 在线后成功
// ---------------------------------------------------------------------------
{
  autoVirtual = false
  for (const sock of hub.onlineSockets(B_ID)) {
    sock.close()
  }
  virtualSockets.delete('B')
  const sendOffline = await dmService.sendTextMessage(B_ID, 'offline msg')
  assert.equal(sendOffline.ok, false)
  assert.equal(sendOffline.reason, 'OFFLINE')
  assert.equal(sendOffline.message.state, 'failed')
  assert.equal(sendOffline.message.failedReason, 'OFFLINE')
  autoVirtual = true
  virtualSockets.set('B', hub.createVirtualSocket(B_ID))
  const retried = await dmService.retryMessage(sendOffline.message.id)
  assert.equal(retried.message.state, 'sending', 'retry delivered → sending (wait ack)')
  assert.equal(retried.reason, 'WAITING_ACK')
  const retryFrame = relayedTo(B_ID).filter((f) => f?.type === 'dm.message').pop()
  assert.ok(retryFrame && retryFrame.messageId === sendOffline.message.id, 'retry resends same messageId')
  console.log('OK 3: offline failed → retry online delivered')
}

// ---------------------------------------------------------------------------
// 4. 编辑/删除/撤回；篡改日志拒绝
// ---------------------------------------------------------------------------
{
  const sentMsg = (await dmService.getMessages(B_ID)).find((m) => m.direction === 'out' && m.state === 'read')
  assert.ok(sentMsg, 'need a sent/read out message')
  const targetId = sentMsg.id
  const editRes = await dmService.editMessage(targetId, 'hello (edited)')
  assert.equal(editRes.ok, true)
  const editFrame = relayedTo(B_ID).filter((f) => f?.type === 'dm.edit').pop()
  assert.ok(editFrame, 'dm.edit relayed')
  await deliverToB(editFrame)
  asClient('B', B_ACCOUNT, TOKEN_B)
  await tradeStore.unlockTrade(PASSWORD_B)
  await dmService.initDmService()
  const bMsg = (await dmService.getMessages(A_ID)).find((m) => m.id === targetId)
  assert.equal(bMsg?.text, 'hello (edited)', 'B updated text after edit')
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(PASSWORD_A)
  await comm.startComm()
  await dmService.initDmService()
  const send2 = await dmService.sendTextMessage(B_ID, 'to delete')
  const frame2 = relayedTo(B_ID).filter((f) => f?.type === 'dm.message').pop()
  await deliverToB(frame2)
  const ack2 = relayedTo(A_ID).filter((f) => f?.type === 'dm.ack').pop()
  await dmService.handleDmRelayEvent(B_ID, ack2)
  const delRes = await dmService.deleteMessage(send2.message.id)
  assert.equal(delRes.ok, true)
  assert.equal(delRes.message.state, 'deleted')
  assert.equal(delRes.message.text, undefined, 'delete clears content')
  const delFrame = relayedTo(B_ID).filter((f) => f?.type === 'dm.delete').pop()
  assert.ok(delFrame, 'dm.delete relayed')
  await deliverToB(delFrame)
  asClient('B', B_ACCOUNT, TOKEN_B)
  await tradeStore.unlockTrade(PASSWORD_B)
  await dmService.initDmService()
  const bDel = (await dmService.getMessages(A_ID)).find((m) => m.id === send2.message.id)
  assert.equal(bDel?.state, 'deleted', 'B applies delete')
  assert.equal(bDel?.text, undefined, 'B clears text')
  // 篡改日志：伪造 edit 帧（错误签名）→ B 拒绝，保留原状态
  const forged = { ...editFrame, log: { ...editFrame.log, signature: 'AAAA' } }
  await dmService.handleDmRelayEvent(A_ID, forged)
  const bAfterTamper = (await dmService.getMessages(A_ID)).find((m) => m.id === targetId)
  assert.equal(bAfterTamper?.text, 'hello (edited)', 'tampered log rejected (unchanged text)')
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(PASSWORD_A)
  await comm.startComm()
  await dmService.initDmService()
  console.log('OK 4: edit/delete propagate; tampered log rejected')
}

// ---------------------------------------------------------------------------
// 5. 小程序消息
// ---------------------------------------------------------------------------
{
  const grepHtml = '<!DOCTYPE html><html><body><h1>hi</h1><script>console.log(1)</script></body></html>'
  const imported = await miniappStorage.importMiniAppFromText('probe-mini', grepHtml, { description: 'probe' })
  assert.equal(imported.ok, true, 'import miniapp: ' + JSON.stringify(imported))
  const sendMini = await dmService.sendMiniAppMessage(B_ID, imported.record.id)
  assert.equal(sendMini.message.state, 'sending', 'miniapp sent (waiting ack): ' + JSON.stringify({ state: sendMini.message.state, reason: sendMini.reason }))
  const miniFrame = relayedTo(B_ID).filter((f) => f?.type === 'dm.message').pop()
  assert.ok(miniFrame, 'miniapp frame relayed')
  await deliverToB(miniFrame)
  asClient('B', B_ACCOUNT, TOKEN_B)
  await tradeStore.unlockTrade(PASSWORD_B)
  await dmService.initDmService()
  const bMsgs = await dmService.getMessages(A_ID)
  const miniRecv = bMsgs.find((m) => m.type === 'miniapp' && m.direction === 'in')
  assert.ok(miniRecv && miniRecv.miniapp?.name === 'probe-mini', 'B received miniapp')
  assert.ok(miniRecv.miniapp.appId, 'B imported miniapp into local library')
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(PASSWORD_A)
  await comm.startComm()
  await dmService.initDmService()
  let badMini = null
  try {
    await dmService.sendMiniAppMessage(B_ID, 'html-nope')
  } catch (e) {
    badMini = e
  }
  assert.equal(badMini?.code, 'MINIAPP_NOT_FOUND')
  console.log('OK 5: miniapp message receive/import + missing appId error')
}

// ---------------------------------------------------------------------------
// 6. 锁定收件：B 锁定（无 KEK）→ 帧进 inbox → 解锁 → processPendingInbox 处理并回 ack
// ---------------------------------------------------------------------------
{
  const before = relayedTo(B_ID).filter((f) => f?.type === 'dm.message').length
  const sendLocked = await dmService.sendTextMessage(B_ID, 'locked inbox msg')
  assert.equal(sendLocked.message.state, 'sending')
  const lockedFrame = relayedTo(B_ID).filter((f) => f?.type === 'dm.message')[before]
  assert.ok(lockedFrame, 'locked test frame relayed')
  asClient('B', B_ACCOUNT, TOKEN_B)
  await dmService.initDmService()
  await dmService.handleDmRelayEvent(A_ID, lockedFrame)
  const inbox = await dmStore.useDmStore.getState().inboxCount
  assert.ok(inbox >= 1, 'frame stored in inbox while locked')
  await tradeStore.unlockTrade(PASSWORD_B)
  // 解锁会通过 subscribeVault 自动触发 processPendingInbox；显式再调用一次兜底
  await new Promise((r) => setTimeout(r, 80))
  const proc = await dmService.processPendingInbox()
  const bMsgs = await dmService.getMessages(A_ID)
  assert.ok(bMsgs.some((m) => m.direction === 'in' && m.text === 'locked inbox msg'), `B decrypted inbox message (proc=${JSON.stringify(proc)} inbox=${await dmStore.useDmStore.getState().inboxCount})`)
  const ackFrame = relayedTo(A_ID).filter((f) => f?.type === 'dm.ack').pop()
  assert.ok(ackFrame, 'ack relayed after processing inbox')
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(PASSWORD_A)
  await comm.startComm()
  await dmService.initDmService()
  await dmService.handleDmRelayEvent(B_ID, ackFrame)
  const aMsg = (await dmService.getMessages(B_ID)).find((m) => m.id === sendLocked.message.id)
  assert.equal(aMsg?.state, 'sent', 'A sent after B unlock-inbox ack')
  console.log('OK 6: locked inbox → unlock → processPendingInbox + ack')
}

// ---------------------------------------------------------------------------
// 7. 工具面：注册数/名称、executeTool、iframe FORBIDDEN、8KB clamp
// ---------------------------------------------------------------------------
{
  asClient('A', A_ACCOUNT, TOKEN_A)
  await tradeStore.unlockTrade(PASSWORD_A)
  await comm.startComm()
  await dmService.initDmService()
  const toolNames = registry.getRegisteredTools().map((t) => t.name)
  for (const name of dmTools.CONTACTS_TOOL_NAMES) {
    assert.ok(toolNames.includes(name), `missing ${name}`)
  }
  for (const name of dmTools.DM_TOOL_NAMES) {
    assert.ok(toolNames.includes(name), `missing ${name}`)
  }
  assert.equal(dmTools.CONTACTS_TOOL_NAMES.length, 8, 'contacts 8 tools')
  assert.equal(dmTools.DM_TOOL_NAMES.length, 10, 'dm 10 tools')
  const defs = registry.getChatToolDefs({ includeHtml: false })
  for (const name of [...dmTools.CONTACTS_TOOL_NAMES, ...dmTools.DM_TOOL_NAMES]) {
    assert.ok(defs.some((d) => d.name === name), `getChatToolDefs includes ${name}`)
  }
  const summaries = registry.getToolSummaries()
  assert.equal(summaries.find((t) => t.name === 'contacts_add').source, 'contacts')
  assert.equal(summaries.find((t) => t.name === 'dm_send_message').source, 'dm')
  assert.equal(summaries.find((t) => t.name === 'dm_send_message').iframeCallable, false)
  const forIframe = registry.getToolSummaries({ forIframe: true })
  assert.equal(forIframe.some((t) => t.name.startsWith('contacts_') || t.name.startsWith('dm_')), false)

  tradeStore.lockTrade()
  const lockedOut = await registry.executeTool('dm_send_message', { contactId: B_ID, text: 'hi' })
  assert.equal(lockedOut.ok, false)
  assert.equal(lockedOut.error, 'E2EE_LOCKED')
  assert.equal(tradeStore.useTradeStore.getState().passwordDialog?.mode, 'unlock')
  await tradeStore.unlockTrade(PASSWORD_A)

  const listOut = await registry.executeTool('contacts_list', {})
  assert.equal(listOut.ok, true)
  assert.ok(JSON.parse(listOut.text).items.some((c) => c.accountId === B_ID))
  const getOut = await registry.executeTool('contacts_get', { accountId: B_ID })
  assert.equal(getOut.ok, true)
  assert.equal(JSON.parse(getOut.text).publicKeyEnc, contactA.kemPub)
  assert.equal(getOut.text.includes('wrapped'), false, 'contacts_get does not leak wrapped private key')
  const getMissing = await registry.executeTool('contacts_get', { accountId: 'nope' })
  assert.equal(getMissing.ok, false)
  assert.equal(getMissing.error, 'NOT_FOUND')
  const cardOut = await registry.executeTool('contacts_my_card', {})
  assert.equal(cardOut.ok, true)
  assert.notEqual(cardOut.truncated, true)
  const cardParsed = JSON.parse(cardOut.text)
  assert.equal(cardParsed.accountId, A_ID)
  assert.equal(cardParsed.registered, true)
  assert.ok(cardParsed.link.includes('#/add?u=alice'), 'card link')
  assert.equal(cardOut.text.includes('publicKey'), false, 'my_card has no public keys')
  assert.equal(cardOut.text.includes('SecretKey'), false, 'my_card no private keys')
  assert.equal(cardOut.text.includes(PASSWORD_A), false, 'no password')
  assert.ok(Buffer.byteLength(cardOut.text, 'utf8') <= 8 * 1024, 'contacts_my_card ≤8KB')
  const badAdd = await registry.executeTool('contacts_add', {})
  assert.equal(badAdd.ok, false)
  assert.equal(badAdd.error, 'E_VALIDATION')
  const pendOut = await registry.executeTool('contacts_pending', {})
  assert.equal(pendOut.ok, true)
  const acceptNone = await registry.executeTool('contacts_accept', { accountId: 'no-such' })
  assert.equal(acceptNone.ok, false)
  assert.equal(acceptNone.error, 'NOT_FOUND')

  const threadsOut = await registry.executeTool('dm_list_threads', {})
  assert.equal(threadsOut.ok, true)
  assert.ok(JSON.parse(threadsOut.text).items.some((t) => t.accountId === B_ID))
  const msgsOut = await registry.executeTool('dm_get_messages', { contactId: B_ID, limit: 5 })
  assert.equal(msgsOut.ok, true)
  assert.ok(JSON.parse(msgsOut.text).items.length > 0)
  const sendOut = await registry.executeTool('dm_send_message', { contactId: B_ID, text: '来自 AI 的回复' })
  assert.equal(sendOut.ok, true, JSON.stringify(sendOut))
  assert.equal(sendOut.text.includes('SecretKey'), false, 'dm_send_message result no private keys')
  // 离线（关闭 B 虚拟 socket）→ 工具返回 ok:false + DM_OFFLINE
  for (const sock of hub.onlineSockets(B_ID)) {
    sock.close()
  }
  virtualSockets.delete('B')
  const offlineOut = await registry.executeTool('dm_send_message', { contactId: B_ID, text: '离线工具消息' })
  const offlineParsed = JSON.parse(offlineOut.text)
  assert.equal(offlineParsed.ok, false)
  assert.equal(offlineParsed.error, 'DM_OFFLINE')
  const delOut = await registry.executeTool('dm_delete_message', { messageId: offlineParsed.message.id })
  assert.equal(delOut.ok, true)
  // 恢复 B 在线：处理 A 刚发的消息 → ack；edit/delete 工具
  virtualSockets.set('B', hub.createVirtualSocket(B_ID))
  // deliverToB 里会切 B 并恢复 A；但 B 的 ack 会发给 A（A 在线）
  const aiFrame = relayedTo(B_ID).filter((f) => f?.type === 'dm.message').pop()
  await deliverToB(aiFrame)
  const ackForAi = relayedTo(A_ID).filter((f) => f?.type === 'dm.ack').pop()
  await dmService.handleDmRelayEvent(B_ID, ackForAi)
  const sentAi = (await dmService.getMessages(B_ID)).find((m) => m.direction === 'out' && m.text === '来自 AI 的回复')
  assert.ok(sentAi && sentAi.state === 'sent', 'AI message sent via ack')
  const editOut = await registry.executeTool('dm_edit_message', { messageId: sentAi.id, text: 'AI 编辑后的回复' })
  assert.equal(editOut.ok, true)
  const deleteOut = await registry.executeTool('dm_delete_message', { messageId: sentAi.id })
  assert.equal(deleteOut.ok, true)
  // 撤回工具：需要一条 sent 的 out 消息（先发一条并让 B 处理 ack）
  const recallSend = await registry.executeTool('dm_send_message', { contactId: B_ID, text: 'to recall' })
  assert.equal(recallSend.ok, true)
  const recallFrame = relayedTo(B_ID).filter((f) => f?.type === 'dm.message').pop()
  await deliverToB(recallFrame)
  const ackRecall = relayedTo(A_ID).filter((f) => f?.type === 'dm.ack').pop()
  await dmService.handleDmRelayEvent(B_ID, ackRecall)
  const recallId = JSON.parse(recallSend.text).message.id
  const recallOut = await registry.executeTool('dm_recall_message', { messageId: recallId })
  assert.equal(recallOut.ok, true)
  // dm_send_miniapp 不存在 appId → MINIAPP_NOT_FOUND
  const badMiniOut = await registry.executeTool('dm_send_miniapp', { contactId: B_ID, appId: 'html-nope' })
  assert.equal(badMiniOut.ok, false)
  assert.equal(badMiniOut.error, 'MINIAPP_NOT_FOUND')
  // dm_get_status
  const statusOut = await registry.executeTool('dm_get_status', { messageId: sentAi.id })
  assert.equal(statusOut.ok, true)
  assert.equal(JSON.parse(statusOut.text).chainValid, true)
  // 8KB clamp：制造多条长文本（直接写 DB mock 避免反复加密/relay）
  const dmDb = await mod.dmDb.getDmDB()
  for (let i = 0; i < 30; i += 1) {
    await dmDb.put('messages', {
      id: `clamp-${i}`,
      threadId: B_ID,
      direction: 'in',
      state: 'sent',
      type: 'text',
      text: 'x'.repeat(400),
      createdAt: Date.now() - 1000 + i,
      updatedAt: Date.now(),
    })
  }
  const clampedOut = await registry.executeTool('dm_get_messages', { contactId: B_ID, limit: 20 })
  assert.equal(clampedOut.truncated, true, 'dm_get_messages must be clamped to ≤8KB')
  for (let i = 0; i < 30; i += 1) {
    await dmDb.delete('messages', `clamp-${i}`)
  }
  // iframe FORBIDDEN
  const iframeAdd = await registry.executeTool('contacts_add', { username: 'carol' }, { iframe: true })
  assert.equal(iframeAdd.ok, false)
  assert.equal(iframeAdd.error, 'FORBIDDEN')
  const iframeSend = await registry.executeTool('dm_send_message', { contactId: B_ID, text: 'x' }, { iframe: true })
  assert.equal(iframeSend.ok, false)
  assert.equal(iframeSend.error, 'FORBIDDEN')
  const iframeList = await registry.executeTool('dm_list_threads', {}, { iframe: true })
  assert.equal(iframeList.ok, false)
  assert.equal(iframeList.error, 'FORBIDDEN')
  console.log('OK 7: tools registry + executeTool + iframe FORBIDDEN + 8KB clamp')
}

// ---------------------------------------------------------------------------
// 8. 旧端点零调用
// ---------------------------------------------------------------------------
{
  const urls = seenFetches.map((f) => f.url)
  assert.ok(!urls.some((u) => u.includes('/api/chat/message-keys')), 'no message-keys calls')
  assert.ok(!urls.some((u) => u.includes('/api/chat/dm/relay')), 'no dm relay HTTP')
  assert.ok(!urls.some((u) => u.includes('/api/chat/dm/online')), 'no dm online HTTP')
  assert.ok(!urls.some((u) => u.includes('/api/chat/events/')), 'no events API')
  console.log('OK 8: legacy endpoints never called')
}

// ---------------------------------------------------------------------------
// 9. IndexedDB fde2e-dm 版本升级（v1 旧库只有 5 个 store → v2 新增 handshakes）严格模式
//    复现生产 P0：旧 v1 库不触发 upgrade，db.put('handshakes') 抛 NotFoundError。
// ---------------------------------------------------------------------------
{
  const LEGACY_DM_STORES = ['contacts', 'threads', 'messages', 'logs', 'inbox']
  const dmDb = mod.dmDb
  const legacyContact = (accountId, username) => ({
    accountId,
    username,
    displayName: username,
    kemPub: 'legacy-kem',
    signPub: 'legacy-sign',
    keyFingerprint: 'legacy-fp',
    ownKemPub: 'legacy-own-kem',
    ownSignPub: 'legacy-own-sign',
    wrappedKemSecretKey: 'legacy-wrapped-kem',
    wrappedSignSecretKey: 'legacy-wrapped-sign',
    createdAt: 1000,
    updatedAt: 1000,
  })
  const legacyThread = (accountId, preview) => ({
    accountId,
    lastMessageAt: 1000,
    lastPreview: preview,
    unread: 1,
    updatedAt: 1000,
  })
  const legacyHandshake = (accountId) => ({
    accountId,
    username: 'legacy-peer',
    displayName: 'LegacyPeer',
    direction: 'out',
    status: 'pending',
    nonce: 'legacy-nonce',
    wrappedLocalKemSecretKey: 'wrapped-kem',
    wrappedLocalSignSecretKey: 'wrapped-sign',
    localKemPub: 'local-kem-pub',
    localSignPub: 'local-sign-pub',
    peerKemPub: '',
    peerSignPub: '',
    ts: 1000,
    createdAt: 1000,
    updatedAt: 1000,
  })
  const seedLegacyV1 = async (dbName, accountId) => {
    // 模拟历史 5f1e23e 之前的已发布 v1 库：仅 contacts/threads/messages/logs/inbox，无 handshakes
    const legacy = await idbMock.openDB(dbName, 1, {
      upgrade(db) {
        for (const name of LEGACY_DM_STORES) {
          if (!db.objectStoreNames.contains(name)) {
            db.createObjectStore(name, {
              keyPath:
                name === 'contacts' || name === 'threads'
                  ? 'accountId'
                  : name === 'messages'
                    ? 'id'
                    : name === 'logs'
                      ? 'key'
                      : 'id',
            })
          }
        }
      },
    })
    await legacy.put('contacts', legacyContact(accountId, 'legacy-user'))
    await legacy.put('threads', legacyThread(accountId, 'legacy preview'))
    const info = idbMock.__databaseInfo(dbName)
    assert.equal(info.version, 1, `${dbName} 预置旧库为 v1`)
    assert.deepEqual([...info.stores].sort(), [...LEGACY_DM_STORES].sort(), `${dbName} v1 仅 5 个旧 store（无 handshakes）`)
    assert.equal(info.counts.contacts, 1, `${dbName} v1 旧 contact 已种入`)
  }
  const verifyUpgraded = (dbName, label) => {
    const info = idbMock.__databaseInfo(dbName)
    assert.equal(info.version, 2, `${label}: 打开后升级为 v2`)
    for (const store of [...LEGACY_DM_STORES, 'handshakes']) {
      assert.ok(info.stores.includes(store), `${label}: v2 应有 ${store} store`)
    }
  }

  // 严格模式已在文件头开启（全探针生效）
  try {
    // 9a) 登录账号的旧 v1 库 → 新代码打开 → 升 v2、旧数据保留、handshakes 可写可读
    globalThis.__IDB_CLIENT__ = 'DM-LEGACY-V1'
    globalThis.__LS_CLIENT__ = 'DM-LEGACY-V1'
    hive.useHiveSession.setState({ token: TOKEN_A, account: A_ACCOUNT })
    const accountDbName = `fde2e-dm:${A_ID}`
    await seedLegacyV1(accountDbName, B_ID)
    dmDb.resetDmDbConnection()
    const upgraded = await dmDb.getDmDB()
    assert.equal(upgraded.objectStoreNames.contains('handshakes'), true, '升级后 handshakes store 存在')
    verifyUpgraded(accountDbName, '登录账号旧 v1 库')
    const oldContact = await dmDb.dbGetContact(B_ID)
    assert.equal(oldContact?.username, 'legacy-user', 'v1 旧 contact 保留')
    const oldThread = await dmDb.dbGetThread(B_ID)
    assert.equal(oldThread?.lastPreview, 'legacy preview', 'v1 旧 thread 保留')
    await dmDb.dbPutHandshake(legacyHandshake(B_ID))
    const handshakes = await dmDb.dbGetAllHandshakes()
    assert.equal(handshakes.length, 1, '旧库升级后 dbPutHandshake/dbGetAllHandshakes 不抛错且可读回')
    assert.equal(handshakes[0].accountId, B_ID)

    // 9b) 未登录匿名库 fde2e-dm:__anonymous__ 同理
    hive.useHiveSession.setState({ token: null, account: null })
    const anonDbName = 'fde2e-dm:__anonymous__'
    await seedLegacyV1(anonDbName, B_ID)
    dmDb.resetDmDbConnection()
    const anonDb = await dmDb.getDmDB()
    assert.equal(anonDb.objectStoreNames.contains('handshakes'), true, '匿名库升级后 handshakes store 存在')
    verifyUpgraded(anonDbName, '匿名旧 v1 库')
    assert.equal((await dmDb.dbGetContact(B_ID))?.username, 'legacy-user', '匿名库旧 contact 保留')
    await dmDb.dbPutHandshake(legacyHandshake(B_ID))
    assert.equal((await dmDb.dbGetAllHandshakes()).length, 1, '匿名库升级后可写 handshakes')

    // 9c) 全新安装（无旧库）严格模式：upgrade(0→2) 必须建齐 6 个 store；写 handshakes 不抛错
    globalThis.__IDB_CLIENT__ = 'DM-FRESH'
    globalThis.__LS_CLIENT__ = 'DM-FRESH'
    hive.useHiveSession.setState({ token: TOKEN_A, account: A_ACCOUNT })
    dmDb.resetDmDbConnection()
    await dmDb.getDmDB()
    verifyUpgraded(accountDbName, '全新安装库')
    await dmDb.dbPutHandshake(legacyHandshake(B_ID))
    assert.equal((await dmDb.dbGetAllHandshakes()).length, 1, '全新安装可写 handshakes')
  } finally {
    // 恢复 A 上下文，避免污染后续收尾
    globalThis.__IDB_CLIENT__ = 'A'
    globalThis.__LS_CLIENT__ = 'A'
    hive.useHiveSession.setState({ token: TOKEN_A, account: A_ACCOUNT })
    dmDb.resetDmDbConnection()
    try {
      await comm.startComm()
      await tradeStore.unlockTrade(PASSWORD_A)
    } catch {}
  }
  console.log('OK 9: fde2e-dm v1→v2 upgrade (account + anonymous legacy DBs + fresh install) 严格模式通过')
}

// 注：整个探针（含 OK 1~9 既有 DM 用例）全程在 __IDB_MOCK_STRICT__ = true 下运行（文件头 idbMock.__resetIdb() 之后设置）。

for (const sock of virtualSockets.values()) {
  sock.close()
}
comm.stopComm()
hubMock.restoreFakeWebSocket()
console.log('PROBE PASS: dm service (pairing handshake / relay DM / ack/read / offline retry / edit-delete / tamper / miniapp / locked inbox / tools) 全部通过')
