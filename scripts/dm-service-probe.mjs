/**
 * DM 服务层探针（Node，无浏览器；rspack node bundle + 内存 idb mock + mock fetch/Hive）：
 *   node scripts/dm-service-probe.mjs
 *
 * 覆盖（A/B 两个虚拟账号在同一进程内，通过 __IDB_CLIENT__ 隔离各自 IndexedDB）：
 * 1) 密钥派生与 keyring 切换（A/B 公钥匹配；解锁/锁定/切账号清空）；
 * 2) 联系人：身份 QR payload 生成/解析/指纹校验；按 username/accountId 加好友（mock lookup +
 *    message-keys）；KEY_NOT_REGISTERED；contacts_list/remove；my_card 不含私钥；重名/自己拒绝；
 * 3) 在线发送文本：A send → relay delivered → mock 投给 B handleDmRelayEvent → B 解密/验签/写消息+thread(unread=1)
 *    +回 ack → 投回 A → A state=sent；B markThreadRead → dm.read → A state=read；双方内容一致、
 *    日志链 verifyLogChain 通过（A 链 anchor(A)+sent(B)+read(B) 与 B 链逐条 hash 一致；
 *    read 记录跨端 hash 相同）；
 * 4) 离线：relay delivered:false OFFLINE → A failed/OFFLINE + 本地保留；retry 在线后成功 → sent/no ack；
 * 5) 编辑/删除/撤回：A edit → B 文本更新；delete/recall → B 内容清空 + 状态 deleted/recalled；日志链追加并验证；
 *    篡改 log（payloadHash/seq 乱序/签名/signer）→ 拒绝应用（保留原状态）；
 * 6) 小程序消息：A 导入小 HTML → sendMiniAppMessage → B 收到并注入入本地小程序库、消息 miniapp 元数据；
 *    >4MB → DM_FRAME_TOO_LARGE；非法 HTML（<script src=https://...> 外链其实允许？用 <iframe> 拒绝）→
 *    B failed INVALID_MINIAPP 不写正文；
 * 7) 锁定收件：清空 B keyring → 发消息进 inbox → 解锁 → processPendingInbox 处理并回 ack；
 * 8) 工具面：contacts 5 + dm 10 工具注册、executeTool('dm_send_message') 未解锁 E2EE_LOCKED / 正常 ok、
 *    结果 JSON 无 SK/私钥/密码、iframe 选项执行 contacts_add/dm_send_message → FORBIDDEN、
 *    getChatToolDefs 包含 contacts_ 与 dm_ 工具、dm_get_messages 多条 >8KB 被 clamp（truncated）；
 * 9) SSE 路由：event: dm-relay（无 id，data.seq 1000000001）不推进 lastEventId/lastSeq、不被 trade-event
 *    去重吞掉、交给 dm listener；trade-event 正常（lastSeq 推进到 6，且后续同 seq trade-event 去重）。
 */
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { PASSWORD_DERIVED_GOLDEN } from './__e2ee-golden-vectors.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'dm-service-probe-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

const entry = path.join(outDir, 'entry.ts')
writeFileSync(
  entry,
  `export * as e2ee from '${root}/src/services/e2ee/index.ts'
export * as keySession from '${root}/src/services/e2ee/keySession.ts'
export * as tradeCrypto from '${root}/src/services/trade/crypto.ts'
export * as tradeStore from '${root}/src/services/trade/store.ts'
export * as dmService from '${root}/src/services/dm/service.ts'
export * as dmContacts from '${root}/src/services/dm/contacts.ts'
export * as dmStore from '${root}/src/services/dm/store.ts'
export * as dmTools from '${root}/src/services/dm/tools.ts'
export * as dmApi from '${root}/src/services/dm/api.ts'
export * as relayBus from '${root}/src/services/dm/relayBus.ts'
export * as miniappStorage from '${root}/src/services/miniapp/storage.ts'
export * as miniappInject from '${root}/src/services/miniapp/inject.ts'
export * as registry from '${root}/src/services/webmcp/registry.ts'
export * as someevents from '${root}/src/services/events/someevents.ts'
export * as sse from '${root}/src/services/api/sse.ts'
export * as hive from '${root}/src/services/hive.ts'
export * as config from '${root}/src/services/config.ts'
export * as chatStore from '${root}/src/services/chat/store.ts'
export * as idbMock from '${root}/scripts/__idb-mock.ts'
export * as dbMock from '${root}/scripts/__hostchat-db-mock.ts'
`
)

const rspackConfig = path.join(root, 'scripts', 'dm-service-probe.config.cjs')
execFileSync(path.join(root, 'node_modules', '.bin', 'rspack'), ['build', '-c', rspackConfig], {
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

// 浏览器环境垫片（最小：document/window/localStorage；不启动真实 SSE）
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
globalThis.__API_ORIGIN__ = 'https://fde2e.test'
globalThis.__CHAT_CONFIG_URL__ = ''

const mod = requireProbe(path.join(outDir, 'probe.cjs'))
const {
  e2ee,
  keySession,
  dmService,
  dmContacts,
  dmStore,
  dmTools,
  relayBus,
  miniappStorage,
  miniappInject,
  registry,
  someevents,
  sse,
  hive,
  config,
  chatStore,
  idbMock,
} = mod

// ---------------------------------------------------------------------------
// 虚拟账号 + 内存 keyring 切换 + mock relay 中枢
// ---------------------------------------------------------------------------
const A_ID = '0ec0a7dc-edde-4197-8cf9-49b29a4aa819'
const B_ID = '11111111-2222-3333-4444-555555555555'
const C_ID = '22222222-3333-4444-5555-666666666666'
const A_ACCOUNT = { id: A_ID, username: 'alice', displayName: 'Alice' }
const B_ACCOUNT = { id: B_ID, username: 'bob', displayName: 'Bob' }

const keyA = await e2ee.deriveE2EEKeys(A_ID, PASSWORD_DERIVED_GOLDEN.password)
const keyB = await e2ee.deriveE2EEKeys(B_ID, 'bob-pass-123456')
const keyC = await e2ee.deriveE2EEKeys(C_ID, 'carol-pass-123456')
assert.equal(keyA.publicKeyEnc, PASSWORD_DERIVED_GOLDEN.derived.publicKeyEnc, 'A derived pubEnc golden')
assert.equal(keyA.keyFingerprint, PASSWORD_DERIVED_GOLDEN.derived.keyFingerprint, 'A derived fingerprint golden')
assert.notEqual(keyA.publicKeyEnc, keyB.publicKeyEnc)
assert.notEqual(keyA.keyFingerprint, keyB.keyFingerprint)

const keysByAccount = {
  [A_ID]: { kem: keyA.publicKeyEnc, sign: keyA.publicKeySign, fp: keyA.keyFingerprint, username: 'alice', displayName: 'Alice' },
  [B_ID]: { kem: keyB.publicKeyEnc, sign: keyB.publicKeySign, fp: keyB.keyFingerprint, username: 'bob', displayName: 'Bob' },
  [C_ID]: { kem: keyC.publicKeyEnc, sign: keyC.publicKeySign, fp: keyC.keyFingerprint, username: 'carol', displayName: 'Carol' },
}
const registeredKeys = new Map(Object.entries(keysByAccount))

let currentAccount = A_ACCOUNT
let clientId = 'A'
const relayQueue = []
let relayMode = 'auto' // 'auto' (deliver+route) | 'offline' | 'dropped' | 'hold' (queue only)
// 可选的按帧类型失败（P1-新B 复现 ack 帧 relay 失败/丢失）：Set<frame.type> 内的帧返回 delivered:false('DROPPED')
let relayFailTypes = new Set()
const relayLog = []

const loginAs = (account, client) => {
  currentAccount = account
  clientId = client
  globalThis.__IDB_CLIENT__ = client
  globalThis.localStorage.setItem('chat-demo:hive-token', 'probe-token')
  hive.useHiveSession.setState({ token: 'probe-token', account })
  const keys = account.id === A_ID ? keyA : account.id === B_ID ? keyB : keyC
  keySession.setUnlockedE2eeKeys({
    accountId: account.id,
    kemSecretKey: keys.kemSecretKey,
    signSecretKey: keys.signSecretKey,
    publicKeyEnc: keys.publicKeyEnc,
    publicKeySign: keys.publicKeySign,
    keyFingerprint: keys.keyFingerprint,
  })
}

const jsonResponse = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

const keyringForAccount = (accountId) => {
  const k = accountId === A_ID ? keyA : accountId === B_ID ? keyB : keyC
  return {
    accountId: accountId,
    kemSecretKey: k.kemSecretKey,
    signSecretKey: k.signSecretKey,
    publicKeyEnc: k.publicKeyEnc,
    publicKeySign: k.publicKeySign,
    keyFingerprint: k.keyFingerprint,
  }
}

/** 投递一个 dm-relay 帧给目标客户端（切换 client/keyring 上下文后调用 handleDmRelayEvent）。 */
const deliverTo = async (frame, fromAccountId, toAccountId, createdAt = new Date().toISOString(), options = {}) => {
  const target = toAccountId === A_ID ? A_ACCOUNT : toAccountId === B_ID ? B_ACCOUNT : C_ACCOUNT
  const targetClient = toAccountId === A_ID ? 'A' : toAccountId === B_ID ? 'B' : 'C'
  const prevAccount = currentAccount
  const prevClient = clientId
  const prevIdb = globalThis.__IDB_CLIENT__
  const prevLocalToken = globalThis.localStorage.getItem('chat-demo:hive-token')
  const prevKeys = keySession.getUnlockedE2eeKeys()
  currentAccount = target
  clientId = targetClient
  globalThis.__IDB_CLIENT__ = targetClient
  globalThis.localStorage.setItem('chat-demo:hive-token', 'probe-token')
  hive.useHiveSession.setState({ token: 'probe-token', account: target })
  // 目标客户端有自己的内存 keyring（模拟独立浏览器 profile）；locked 模式保持空 keyring
  keySession.setUnlockedE2eeKeys(options.locked === true ? null : keyringForAccount(toAccountId))
  try {
    await dmService.handleDmRelayEvent({
      seq: 1000000000 + Math.floor(Math.random() * 1e6),
      topic: 'dm',
      subid: '',
      from: `dm:${fromAccountId}`,
      data: { type: 'dm.relay', fromAccountId, toAccountId, frame },
      createdAt,
    })
  } finally {
    currentAccount = prevAccount
    clientId = prevClient
    globalThis.__IDB_CLIENT__ = prevIdb
    if (prevLocalToken) {
      globalThis.localStorage.setItem('chat-demo:hive-token', prevLocalToken)
    } else {
      globalThis.localStorage.removeItem('chat-demo:hive-token')
    }
    hive.useHiveSession.setState({ token: prevLocalToken ? prevLocalToken : 'probe-token', account: prevAccount })
    keySession.setUnlockedE2eeKeys(prevKeys)
  }
}

/** 处理 relayQueue：逐帧投递（loop until empty，支持 ack/read 链式回投）。 */
const flushRelayQueue = async () => {
  let guard = 0
  while (relayQueue.length > 0 && guard < 50) {
    guard += 1
    const item = relayQueue.shift()
    if (relayMode === 'offline' || relayMode === 'dropped' || relayMode === 'hold') {
      // 队列模式：不投递（保留在队列里直到 flush 模式切 auto）
      relayQueue.unshift(item)
      break
    }
    // 'lost-response' 模式下帧已入队（服务端受理），照常投递
    await deliverTo(item.frame, item.fromAccountId, item.toAccountId, item.createdAt)
  }
}

const baseFetch = globalThis.fetch
globalThis.fetch = async (url, init = {}) => {
  const u = String(url)
  const method = (init.method ?? 'GET').toUpperCase()
  if (u.includes('/api/chat/dm/relay')) {
    const body = init.body ? JSON.parse(init.body) : {}
    const fromAccountId = currentAccount.id
    const toAccountId = body.toAccountId
    const frame = body.frame
    relayLog.push({ fromAccountId, toAccountId, frame })
    const frameBytes = new TextEncoder().encode(JSON.stringify(frame)).length
    if (frameBytes > 6 * 1024 * 1024) {
      return jsonResponse(413, { code: 'E_VALIDATION', message: 'frame too large' })
    }
    if (relayMode === 'offline') {
      return jsonResponse(200, { delivered: false, online: false, reason: 'OFFLINE' })
    }
    if (relayMode === 'dropped') {
      return jsonResponse(200, { delivered: false, online: true, reason: 'DROPPED' })
    }
    if (relayFailTypes.has(frame?.type)) {
      return jsonResponse(200, { delivered: false, online: true, reason: 'DROPPED' })
    }
    // 在线：入队，稍后由 flushRelayQueue 投递
    relayQueue.push({ fromAccountId, toAccountId, frame, createdAt: new Date().toISOString() })
    if (relayMode === 'lost-response') {
      // P1-新A-残留：服务端已受理（帧已入队/将投递给 B），但 HTTP 响应在回程丢失 → 客户端拿网络错误
      throw new TypeError('response lost')
    }
    return jsonResponse(200, { delivered: true, online: true, relaySeq: 1000000000 + relayLog.length })
  }
  if (u.includes('/api/chat/message-keys/')) {
    const match = u.match(/\/api\/chat\/message-keys\/([^?]+)/)
    const accountId = decodeURIComponent(match ? match[1] : '')
    const entry = registeredKeys.get(accountId)
    if (!entry) {
      return jsonResponse(404, { code: 'E_KEY_NOT_REGISTERED', message: '该账号未注册消息公钥' })
    }
    return jsonResponse(200, {
      accountId,
      username: entry.username,
      displayName: entry.displayName,
      kemPublicKey: entry.kem,
      signPublicKey: entry.sign,
      keyFingerprint: entry.fp,
      algorithm: 'MLKEM768-MLDSA65-SHA3-AES256GCM',
      updatedAt: new Date().toISOString(),
    })
  }
  if (u.endsWith('/api/chat/message-keys')) {
    // 不应被调用（探针不测 trade store 的同步；直接失败以便发现）
    return jsonResponse(500, { code: 'E_UNEXPECTED', message: `unexpected message-keys ${method}` })
  }
  if (u.includes('/api/chat/trade/lookup')) {
    const q = decodeURIComponent((u.match(/[?&]q=([^&]*)/) ?? ['', ''])[1]).toLowerCase()
    const items = Object.entries(keysByAccount)
      .filter(([, v]) => v.username.includes(q))
      .map(([accountId, v]) => ({
        accountId,
        username: v.username,
        displayName: v.displayName,
        tradeReady: true,
        keyFingerprint: v.fp,
      }))
    return jsonResponse(200, { items, total: items.length })
  }
  if (u.includes('/api/chat/dm/online')) {
    return jsonResponse(200, { accountId: A_ID, online: relayMode === 'auto' })
  }
  if (u.includes('/api/chat/events/subscriptions')) {
    return jsonResponse(200, { items: [] })
  }
  return jsonResponse(404, { code: 'E_NOT_FOUND', message: `unexpected fetch ${method} ${u}` })
}

const resetCurrentClient = () => {
  globalThis.__IDB_CLIENT__ = clientId
}
loginAs(A_ACCOUNT, 'A')
resetCurrentClient()

// ---------------------------------------------------------------------------
// 1. 联系人：QR payload 生成/解析/指纹校验；加好友；KEY_NOT_REGISTERED；列表/删除；my_card
// ---------------------------------------------------------------------------
{
  // 先确保 B 的 my_card（keyring 已解锁）与 QR payload 可被 A 解析
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  const cardB = await dmContacts.getOwnContactCard()
  assert.equal(cardB.registered, true)
  assert.equal(cardB.accountId, B_ID)
  assert.equal(cardB.keyFingerprint, keyB.keyFingerprint)
  assert.ok(cardB.payload, 'payload present')
  assert.equal('kemSecretKey' in cardB, false, 'my_card must not expose private keys')
  assert.equal('signSecretKey' in cardB, false)
  // 篡改 QR → parse 拒绝（指纹不匹配 / 公钥长度非法 / 非法 JSON）
  const parsed = dmContacts.parseContactQr(cardB.payload)
  assert.equal(parsed.accountId, B_ID)
  assert.equal(parsed.keyFingerprint, keyB.keyFingerprint)
  const tampered = JSON.parse(cardB.payload)
  tampered.keyFingerprint = 'AAAAAAAAAAAAAAAAAAAAAA'
  assert.throws(() => dmContacts.parseContactQr(tampered), (error) => error.code === 'E_VALIDATION')
  assert.throws(() => dmContacts.parseContactQr('{bad json'), (error) => error.code === 'E_VALIDATION')
  const badPub = { ...JSON.parse(cardB.payload), publicKeyEnc: 'AAAA' }
  assert.throws(() => dmContacts.parseContactQr(badPub), (error) => error.code === 'E_VALIDATION')
  assert.throws(() => dmContacts.parseContactQr(null), (error) => error.code === 'E_VALIDATION')
  // encodeContactQr(parse QR) 往返
  const reencoded = dmContacts.encodeContactQr(parsed)
  assert.equal(dmContacts.parseContactQr(reencoded).accountId, B_ID)

  // A：QR 加 B（本地校验，不发网络）
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  const added = await dmContacts.addContact({ qr: cardB.payload })
  assert.equal(added.accountId, B_ID)
  assert.equal(added.publicKeyEnc, keyB.publicKeyEnc)
  assert.equal(added.publicKeySign, keyB.publicKeySign)
  assert.equal(added.keyFingerprint, keyB.keyFingerprint)
  assert.equal(added.username, 'bob')
  const listA = await dmContacts.listContacts()
  assert.equal(listA.length, 1)
  assert.equal(listA[0].accountId, B_ID)
  assert.equal(await dmContacts.getContact(B_ID).then((c) => c?.accountId), B_ID)
  assert.equal(await dmContacts.getContact('nope'), null)

  // A：按 username 加 C（走 lookup + message-keys）；再 removeContact 清理
  const addedC = await dmContacts.addContact({ username: 'carol' })
  assert.equal(addedC.accountId, C_ID)
  assert.equal(addedC.keyFingerprint, keyC.keyFingerprint)
  assert.equal((await dmContacts.listContacts()).length, 2)
  const removedC = await dmContacts.removeContact(C_ID)
  assert.equal(removedC.ok, true)
  assert.equal((await dmContacts.listContacts()).length, 1)
  assert.equal(await dmContacts.getContact(C_ID), null)
  // remove 幂等 + 不存在联系人
  assert.equal((await dmContacts.removeContact(C_ID)).ok, true)
  // 不能添加自己
  await assert.rejects(() => dmContacts.addContact({ accountId: A_ID }), (error) => error.code === 'E_VALIDATION')
  // 未注册公钥的账号 → KEY_NOT_REGISTERED（用 lookup 返回但 message-keys 404 的 mock 场景：移除 D 的公钥后查询）
  const D_ID = '33333333-4444-5555-6666-777777777777'
  keysByAccount[D_ID] = { kem: keyA.publicKeyEnc, sign: keyA.publicKeySign, fp: keyA.keyFingerprint, username: 'dave', displayName: 'Dave' }
  const saved = registeredKeys.get(D_ID)
  void saved
  // keysByAccount 含 D 但 registeredKeys 不含 → getMessageKey 404
  await assert.rejects(() => dmContacts.addContact({ username: 'dave' }), (error) => error.code === 'KEY_NOT_REGISTERED')
  delete keysByAccount[D_ID]
  // 未找到用户 → NOT_FOUND
  await assert.rejects(() => dmContacts.addContact({ username: 'zzz-nobody' }), (error) => error.code === 'NOT_FOUND')
  // 加好友无参 → E_VALIDATION
  await assert.rejects(() => dmContacts.addContact({}), (error) => error.code === 'E_VALIDATION')
  // A 的 my_card（keyring 解锁）注册状态
  const cardA = await dmContacts.getOwnContactCard()
  assert.equal(cardA.registered, true)
  assert.equal(cardA.accountId, A_ID)
  assert.equal(cardA.keyFingerprint, PASSWORD_DERIVED_GOLDEN.derived.keyFingerprint)
  // 实际 payload 能返回且可解析
  assert.equal(dmContacts.parseContactQr(cardA.payload).accountId, A_ID)
  // A 侧未解锁（keyring 为空）时 my_card 走 GET message-keys（已注册）也能得到名片——不含私钥
  keySession.setUnlockedE2eeKeys(null)
  const cardALocked = await dmContacts.getOwnContactCard()
  assert.equal(cardALocked.registered, true)
  assert.equal(cardALocked.accountId, A_ID)
  assert.equal(cardALocked.keyFingerprint, keyA.keyFingerprint)
  assert.equal(cardALocked.payload ? dmContacts.parseContactQr(cardALocked.payload).accountId : null, A_ID)
  // 未注册消息公钥（mock 未注册账号 D）→ registered:false + hint（负向）
  const D2_ID = '44444444-5555-6666-7777-888888888888'
  const prevAccountForD = currentAccount
  currentAccount = { id: D2_ID, username: 'dora', displayName: 'Dora' }
  hive.useHiveSession.setState({ token: 'probe-token', account: currentAccount })
  const cardUnregistered = await dmContacts.getOwnContactCard()
  assert.equal(cardUnregistered.registered, false)
  assert.ok(typeof cardUnregistered.hint === 'string' && cardUnregistered.hint.length > 0)
  assert.equal(cardUnregistered.payload, undefined)
  currentAccount = prevAccountForD
  hive.useHiveSession.setState({ token: 'probe-token', account: prevAccountForD })
  // 恢复 A 解锁
  keySession.setUnlockedE2eeKeys({
    accountId: A_ID,
    kemSecretKey: keyA.kemSecretKey,
    signSecretKey: keyA.signSecretKey,
    publicKeyEnc: keyA.publicKeyEnc,
    publicKeySign: keyA.publicKeySign,
    keyFingerprint: keyA.keyFingerprint,
  })
  console.log('OK 1: contacts QR/add/list/remove/my_card')
}

// ---------------------------------------------------------------------------
// 2. 在线发送文本 → B 解密验签 + ack → A sent；B mark_read → read
// ---------------------------------------------------------------------------
let textMessageId = null
{
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  relayMode = 'hold'
  const sendResult = await dmService.sendTextMessage(B_ID, '你好 Bob！这是第一条加密消息')
  assert.equal(sendResult.ok, false, 'hold relay → not yet acked')
  assert.equal(sendResult.message.state, 'sending')
  assert.ok(sendResult.message.id)
  textMessageId = sendResult.message.id
  assert.equal(relayQueue.length, 1, 'one frame queued')
  const queued = relayQueue[0]
  assert.equal(queued.frame.type, 'dm.message')
  assert.equal(queued.frame.v, 1)
  assert.equal(queued.frame.fromAccountId, A_ID)
  assert.equal(queued.frame.toAccountId, B_ID)
  assert.ok(queued.frame.envelope.kemCt && queued.frame.envelope.iv && queued.frame.envelope.ct)
  assert.equal(queued.frame.envelope.v, 1, 'DM envelope v=1')
  assert.equal(JSON.stringify(queued.frame).includes('你好 Bob'), false, 'ciphertext must not contain plaintext')
  assert.equal(queued.frame.log.type, 'anchor')
  assert.equal(queued.frame.log.seq, 0)
  assert.equal(queued.frame.log.prevHash, '')
  // 本地已落盘（先落盘后发送）：A 消息 state='sending'，thread 有记录
  const aMsgs0 = await dmService.getMessages(B_ID)
  assert.equal(aMsgs0.length, 1)
  assert.equal(aMsgs0[0].state, 'sending')
  assert.equal(aMsgs0[0].direction, 'out')
  assert.equal(aMsgs0[0].text, '你好 Bob！这是第一条加密消息')
  const aThread0 = (await dmService.listThreads())[0]
  assert.equal(aThread0.accountId, B_ID)
  assert.equal(aThread0.unread, 0)

  // 切换到 B：投递 dm.message → B 解密验签、写消息/thread、走 ack（ack 帧被 mock 入队）
  relayMode = 'auto'
  await flushRelayQueue()
  // 队列现在有 B 的 dm.ack（delivered 回 A 需要在 A 上下文处理）
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  await flushRelayQueue()
  // A 收到 dm.ack → sent
  const aMsgs1 = await dmService.getMessages(B_ID)
  assert.equal(aMsgs1[0].state, 'sent')
  assert.equal(aMsgs1[0].failedReason, undefined)
  assert.ok(aMsgs1[0].envelope, 'out message keeps envelope for retry')
  // A 的日志链：anchor(0, signer A) + sent(1, signer B：来自对端 ack 的签名记录)
  const aStatus = await dmService.getMessageStatus(textMessageId)
  assert.equal(aStatus.chainValid, true, 'A chain valid after ack')
  assert.deepEqual(aStatus.logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor', '1:sent'])

  // B 侧检查：解密成功、内容正确、thread unread=1、日志 anchor + sent(own) 且链可验证
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  const bMsgs = await dmService.getMessages(A_ID)
  assert.equal(bMsgs.length, 1)
  assert.equal(bMsgs[0].id, textMessageId)
  assert.equal(bMsgs[0].direction, 'in')
  assert.equal(bMsgs[0].state, 'sent')
  assert.equal(bMsgs[0].text, '你好 Bob！这是第一条加密消息')
  assert.equal(bMsgs[0].type, 'text')
  const bThread = (await dmService.listThreads())[0]
  assert.equal(bThread.accountId, A_ID)
  assert.equal(bThread.unread, 1)
  assert.ok(bThread.lastPreview && bThread.lastPreview.includes('你好 Bob'))
  const bStatus = await dmService.getMessageStatus(textMessageId)
  assert.equal(bStatus.chainValid, true, 'B chain valid')
  assert.deepEqual(bStatus.logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor', '1:sent'])
  assert.equal(bStatus.logs[1].signerAccountId, B_ID)
  assert.equal(await dmService.getUnreadTotal(), 1)
  assert.equal((await dmStore.useDmStore.getState()).contacts.length, 1, 'contacts auto-created stub on receive')

  // B markThreadRead → unread=0、追加 read 日志（seq=2, signer=B）→ 回 dm.read（投给 A）→ A read
  const mark = await dmService.markThreadRead(A_ID)
  assert.equal(mark.ok, true)
  assert.equal(mark.count, 1, 'B markThreadRead adds exactly one read log')
  assert.equal((await dmService.listThreads())[0].unread, 0)
  assert.equal(await dmService.getUnreadTotal(), 0)
  const bStatus2 = await dmService.getMessageStatus(textMessageId)
  assert.equal(bStatus2.chainValid, true)
  assert.deepEqual(bStatus2.logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor', '1:sent', '2:read'])
  // B 的 in 消息 state 保持 sent（已读只在本线程 unread 清零）
  assert.equal((await dmService.getMessages(A_ID))[0].state, 'sent')
  // 投递 dm.read 给 A
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  await flushRelayQueue()
  const aMsgs2 = await dmService.getMessages(B_ID)
  assert.equal(aMsgs2[0].state, 'read')
  const aStatus2 = await dmService.getMessageStatus(textMessageId)
  assert.equal(aStatus2.chainValid, true, 'A chain valid after read')
  assert.deepEqual(aStatus2.logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor', '1:sent', '2:read'])
  // 同一消息两侧日志链由同一组签名记录构成（anchor A + sent B + read B），逐条 hash 应完全一致：
  const bRecords = await bStatus2.logs
  const aRecords = await aStatus2.logs
  assert.equal(aStatus2.logs.every((l, i) => l.hash === bRecords[i].hash), true, 'full chain hash identical across peers')
  console.log('OK 2: online send → ack → sent → read + chain verify')
}

// ---------------------------------------------------------------------------
// 3. 离线：delivered:false OFFLINE → failed；retry 在线后成功 → sent
// ---------------------------------------------------------------------------
let offlineMessageId = null
{
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  relayMode = 'offline'
  const res = await dmService.sendTextMessage(B_ID, '离线消息（应失败并保留）')
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'OFFLINE')
  assert.equal(res.message.state, 'failed')
  assert.equal(res.message.failedReason, 'OFFLINE')
  offlineMessageId = res.message.id
  // 本地保留消息与锚点日志
  const msgs = await dmService.getMessages(B_ID)
  const found = msgs.find((m) => m.id === offlineMessageId)
  assert.ok(found, 'failed message persisted locally')
  assert.equal(found.text, '离线消息（应失败并保留）')
  const status = await dmService.getMessageStatus(offlineMessageId)
  assert.equal(status.chainValid, true)
  assert.deepEqual(status.logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor'])
  assert.equal(relayQueue.length, 0, 'offline produces no queued delivery')

  // dropped 也标 failed + reason
  relayMode = 'dropped'
  const resDropped = await dmService.sendTextMessage(B_ID, '丢弃消息')
  assert.equal(resDropped.ok, false)
  assert.equal(resDropped.message.state, 'failed')
  assert.equal(resDropped.message.failedReason, 'DROPPED')

  // retry 在线：重发同一 messageId/anchor → 队列投递 → B 收到 → ack → A sent
  relayMode = 'auto'
  const retried = await dmService.retryMessage(offlineMessageId)
  assert.equal(retried.message.id, offlineMessageId, 'retry reuses same messageId')
  assert.equal(relayQueue.length, 1)
  assert.equal(relayQueue[0].frame.messageId, offlineMessageId)
  assert.equal(relayQueue[0].frame.log.seq, 0)
  await flushRelayQueue()
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  await flushRelayQueue()
  const afterRetry = (await dmService.getMessages(B_ID)).find((m) => m.id === offlineMessageId)
  assert.equal(afterRetry.state, 'sent', 'retry online → acked sent')
  assert.equal(afterRetry.failedReason, undefined)
  // B 侧收到该消息（重试后唯一一条，不重复）
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  const bOffline = (await dmService.getMessages(A_ID)).filter((m) => m.id === offlineMessageId)
  assert.equal(bOffline.length, 1)
  assert.equal(bOffline[0].text, '离线消息（应失败并保留）')
  assert.equal(bOffline[0].state, 'sent')
  // B 重试 A 发来的 in 消息 → E_FORBIDDEN（负向）
  await assert.rejects(() => dmService.retryMessage(offlineMessageId), (error) => error.code === 'E_FORBIDDEN')
  // 清理：B 线程 unread 回 0（让后续计数断言简单）
  await dmService.markThreadRead(A_ID)
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  await flushRelayQueue()
  // A 重试已 sent 的消息 → E_STATE（负向）
  await assert.rejects(() => dmService.retryMessage(offlineMessageId), (error) => error.code === 'E_STATE')
  console.log('OK 3: offline failed + retry online → sent')
}

// ---------------------------------------------------------------------------
// 4. 编辑/删除/撤回；篡改日志拒绝
// ---------------------------------------------------------------------------
let editTargetId = null
{
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  relayMode = 'auto'
  const res = await dmService.sendTextMessage(B_ID, '原始文本')
  editTargetId = res.message.id
  await flushRelayQueue()
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  await flushRelayQueue()
  assert.equal((await dmService.getMessages(B_ID)).find((m) => m.id === editTargetId).state, 'sent')

  // A edit → 文本更新 + edit 日志 seq=2
  const edited = await dmService.editMessage(editTargetId, '编辑后的文本 ✨')
  assert.equal(edited.ok, true)
  assert.equal(edited.message.text, '编辑后的文本 ✨')
  await flushRelayQueue()
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  // 清理 A 收到的自己的回执？edit 帧只去 B（from=A, to=B），B 应用不 ack → 无回队列
  const aEditStatus = await dmService.getMessageStatus(editTargetId)
  assert.equal(aEditStatus.chainValid, true, 'A chain after edit')
  assert.deepEqual(aEditStatus.logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor', '1:sent', '2:edit'])

  // B 侧：收到 dm.edit → 解密新信封、更新 text、追加 edit 日志
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  const bEdited = (await dmService.getMessages(A_ID)).find((m) => m.id === editTargetId)
  assert.equal(bEdited.text, '编辑后的文本 ✨')
  assert.equal(bEdited.state, 'sent')
  const bEditStatus = await dmService.getMessageStatus(editTargetId)
  assert.equal(bEditStatus.chainValid, true, 'B chain after edit')
  assert.deepEqual(bEditStatus.logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor', '1:sent', '2:edit'])
  assert.ok(bEdited.envUpdatedAt)

  // A delete → B 内容清空 + state=deleted
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  const deleted = await dmService.deleteMessage(editTargetId)
  assert.equal(deleted.ok, true)
  assert.equal(deleted.message.state, 'deleted')
  assert.equal(deleted.message.text, undefined, 'deleted clears local text')
  assert.equal(deleted.message.envelope, undefined)
  await flushRelayQueue()
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  const bDeleted = (await dmService.getMessages(A_ID)).find((m) => m.id === editTargetId)
  assert.equal(bDeleted.state, 'deleted')
  assert.equal(bDeleted.text, undefined, 'peer deleted clears text')
  const bDelStatus = await dmService.getMessageStatus(editTargetId)
  assert.equal(bDelStatus.chainValid, true, 'B chain after delete')
  assert.deepEqual(bDelStatus.logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor', '1:sent', '2:edit', '3:delete'])
  // 删除后不可再编辑/删除/撤回（E_STATE 稳定错误）
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  await assert.rejects(() => dmService.editMessage(editTargetId, 'x'), (error) => error.code === 'E_STATE')
  await assert.rejects(() => dmService.deleteMessage(editTargetId), (error) => error.code === 'E_STATE')
  await assert.rejects(() => dmService.recallMessage(editTargetId), (error) => error.code === 'E_STATE')
  // 对 in 消息操作 → E_FORBIDDEN（A 尝试改 B 的入站消息）
  // 重新建一条 A→B 消息，然后 B 尝试删除 A 发来的 in 消息应 E_FORBIDDEN
  const second = await dmService.sendTextMessage(B_ID, '第二条')
  const secondId = second.message.id
  await flushRelayQueue()
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  await flushRelayQueue()
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  await assert.rejects(() => dmService.editMessage(secondId, 'hack'), (error) => error.code === 'E_FORBIDDEN')
  await assert.rejects(() => dmService.deleteMessage(secondId), (error) => error.code === 'E_FORBIDDEN')
  await assert.rejects(() => dmService.recallMessage(secondId), (error) => error.code === 'E_FORBIDDEN')

  // A recall 第二条 → B state=recalled + 内容清空
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  const recalled = await dmService.recallMessage(secondId)
  assert.equal(recalled.ok, true)
  assert.equal(recalled.message.state, 'recalled')
  assert.equal(recalled.message.text, undefined)
  await flushRelayQueue()
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  const bRecalled = (await dmService.getMessages(A_ID)).find((m) => m.id === secondId)
  assert.equal(bRecalled.state, 'recalled')
  assert.equal(bRecalled.text, undefined)
  const bRecStatus = await dmService.getMessageStatus(secondId)
  assert.equal(bRecStatus.chainValid, true, 'B chain after recall')
  assert.deepEqual(bRecStatus.logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor', '1:sent', '2:recall'])
  console.log('OK 4: edit/delete/recall + chain')
}

// ---------------------------------------------------------------------------
// 5. 篡改日志（payloadHash / seq 乱序 / 签名 / signer）→ 拒绝应用（保留原状态）
// ---------------------------------------------------------------------------
{
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  relayMode = 'auto'
  const res = await dmService.sendTextMessage(B_ID, '待篡改基线')
  const msgId = res.message.id
  await flushRelayQueue()
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  await flushRelayQueue()

  // 构造一条伪造的 dm.edit 帧：复制合法日志再篡改字段，直接投给 B（不经过 A 的日志链状态）
  const latestLog = relayLog.filter((r) => r.frame.messageId === msgId && r.frame.type === 'dm.message').slice(-1)[0].frame.log
  // 让 A 正常产生一条 edit 日志以取合法签名结构，然后篡改重放
  const edited = await dmService.editMessage(msgId, '合法编辑')
  const editFrameItem = relayQueue.shift()
  assert.ok(editFrameItem && editFrameItem.frame.type === 'dm.edit')
  const legalEdit = editFrameItem.frame
  // B 尚未应用合法 edit（被我们手动截获）→ 先投递合法 edit 让 B 到 seq=2
  await deliverTo(legalEdit, A_ID, B_ID)

  // 负向 1：修改 payloadHash（同长度改首字符）→ 形状/payloadHash 失败
  const forgedPayloadHash = {
    ...legalEdit,
    log: {
      ...legalEdit.log,
      seq: 3,
      type: 'edit',
      payload: { ...legalEdit.log.payload, at: '2099-01-01T00:00:00.000Z' },
      payloadHash: legalEdit.log.payloadHash,
      prevHash: legalEdit.log.hash,
      hash: legalEdit.log.hash,
    },
  }
  // 选一条更精确的：新 seq=2 但 payloadHash 篡改（prevHash 为 anchor 后 sent 的 hash）
  // 从 B 侧读取现有链尾
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  const bBase = await dmService.getMessageStatus(msgId)
  assert.equal(bBase.chainValid, true)
  assert.equal(bBase.logs.length, 3, 'anchor+sent+edit')
  const tailHash = bBase.logs[2].hash
  const baseEditData = legalEdit.log
  const makeLog = (patch) => ({ ...baseEditData, ...patch })
  // 构造 seq=3 的合法 edit（用 A 私钥签）然后逐字段篡改
  const forgeSeq3 = e2ee.createSignedLogRecord(keyA.signSecretKey, {
    messageId: msgId,
    seq: 3,
    type: 'edit',
    payload: { ...baseEditData.payload, at: '2099-01-01T00:00:00.000Z' },
    prevHash: tailHash,
    signerAccountId: A_ID,
  })
  const base3 = { v: 1, type: 'dm.edit', messageId: msgId, fromAccountId: A_ID, toAccountId: B_ID, log: forgeSeq3 }

  // (a) payload 篡改（保持 payloadHash 不变）→ 拒绝
  const tamperedPayload = { ...base3, log: { ...forgeSeq3, payload: { ...forgeSeq3.payload, at: 'TAMPERED' } } }
  await dmService.handleDmRelayEvent({
    seq: 1000000001, topic: 'dm', subid: '', from: `dm:${A_ID}`, createdAt: new Date().toISOString(),
    data: { type: 'dm.relay', fromAccountId: A_ID, toAccountId: B_ID, frame: tamperedPayload },
  })
  let st = await dmService.getMessageStatus(msgId)
  assert.equal(st.logs.length, 3, 'payload tamper rejected (no new log)')
  assert.equal(st.message.state, 'sent')

  // (b) payloadHash 篡改
  const tamperedHash = { ...base3, log: { ...forgeSeq3, payloadHash: forgeSeq3.payloadHash.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')) } }
  await dmService.handleDmRelayEvent({
    seq: 1000000002, topic: 'dm', subid: '', from: `dm:${A_ID}`, createdAt: new Date().toISOString(),
    data: { type: 'dm.relay', fromAccountId: A_ID, toAccountId: B_ID, frame: tamperedHash },
  })
  st = await dmService.getMessageStatus(msgId)
  assert.equal(st.logs.length, 3, 'payloadHash tamper rejected')

  // (c) 顺序错误：seq 跳到 5（prevHash 仍为 seq=2 尾）→ 拒绝
  const badSeq = e2ee.createSignedLogRecord(keyA.signSecretKey, {
    messageId: msgId,
    seq: 5,
    type: 'edit',
    payload: { ...baseEditData.payload, at: '2099-01-01T00:00:01.000Z' },
    prevHash: tailHash,
    signerAccountId: A_ID,
  })
  await dmService.handleDmRelayEvent({
    seq: 1000000003, topic: 'dm', subid: '', from: `dm:${A_ID}`, createdAt: new Date().toISOString(),
    data: { type: 'dm.relay', fromAccountId: A_ID, toAccountId: B_ID, frame: { ...base3, log: badSeq } },
  })
  st = await dmService.getMessageStatus(msgId)
  assert.equal(st.logs.length, 3, 'out-of-order seq rejected')

  // (d) prevHash 错误（seq=3 但 prevHash 指 anchor hash）
  const badPrev = e2ee.createSignedLogRecord(keyA.signSecretKey, {
    messageId: msgId,
    seq: 3,
    type: 'edit',
    payload: baseEditData.payload,
    prevHash: bBase.logs[0].hash,
    signerAccountId: A_ID,
  })
  await dmService.handleDmRelayEvent({
    seq: 1000000004, topic: 'dm', subid: '', from: `dm:${A_ID}`, createdAt: new Date().toISOString(),
    data: { type: 'dm.relay', fromAccountId: A_ID, toAccountId: B_ID, frame: { ...base3, log: badPrev } },
  })
  st = await dmService.getMessageStatus(msgId)
  assert.equal(st.logs.length, 3, 'prevHash mismatch rejected')

  // (e) 签名错误：用 C 的私钥签（signerAccountId 仍写 A）→ 拒绝
  const badSig = e2ee.createSignedLogRecord(keyC.signSecretKey, {
    messageId: msgId,
    seq: 3,
    type: 'edit',
    payload: baseEditData.payload,
    prevHash: tailHash,
    signerAccountId: A_ID,
  })
  await dmService.handleDmRelayEvent({
    seq: 1000000005, topic: 'dm', subid: '', from: `dm:${C_ID}`, createdAt: new Date().toISOString(),
    data: { type: 'dm.relay', fromAccountId: C_ID, toAccountId: B_ID, frame: { ...base3, fromAccountId: C_ID, log: badSig } },
  })
  st = await dmService.getMessageStatus(msgId)
  assert.equal(st.logs.length, 3, 'wrong-signer frame rejected')

  // (f) signerAccountId 与 from 不一致 → 拒绝
  const badSigner = e2ee.createSignedLogRecord(keyB.signSecretKey, {
    messageId: msgId,
    seq: 3,
    type: 'edit',
    payload: baseEditData.payload,
    prevHash: tailHash,
    signerAccountId: B_ID,
  })
  await dmService.handleDmRelayEvent({
    seq: 1000000006, topic: 'dm', subid: '', from: `dm:${A_ID}`, createdAt: new Date().toISOString(),
    data: { type: 'dm.relay', fromAccountId: A_ID, toAccountId: B_ID, frame: { ...base3, log: badSigner } },
  })
  st = await dmService.getMessageStatus(msgId)
  assert.equal(st.logs.length, 3, 'signer mismatch rejected')
  assert.equal(st.chainValid, true, 'existing chain still valid')
  // 篡改后应用两条空帧队列已清；继续后续用例前清空队列
  relayQueue.length = 0
  relayLog.length = 0
  void forgedPayloadHash
  void makeLog
  console.log('OK 5: tampered/out-of-order/wrong-signer logs rejected')
}

// ---------------------------------------------------------------------------
// 6. 小程序消息：合法可接收、>4MB→DM_FRAME_TOO_LARGE、非法 HTML→INVALID_MINIAPP
// ---------------------------------------------------------------------------
{
  const GOOD_HTML = '<!doctype html><html><body><h1>DM 小程序</h1><p>hello</p></body></html>'
  const GOOD_HTML_B = '<!doctype html><html><body><h1>DM 小程序 B</h1><p>hello2</p></body></html>'
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  // 写本地小程序库（走 injectHtmlApp 生成完整 record，避免 mock record 缺字段注入）
  const imported = await miniappStorage.importMiniAppFromText('dm-probe-app', GOOD_HTML, { description: '探针小程序' })
  assert.equal(imported.ok, true)
  assert.ok(imported.record.originalBytes <= 4 * 1024 * 1024)
  void miniappInject

  relayMode = 'auto'
  const res = await dmService.sendMiniAppMessage(B_ID, imported.record.id)
  assert.ok(res.message.id, 'miniapp sent returns message')
  const miniId = res.message.id
  assert.equal(res.message.type, 'miniapp')
  assert.equal(res.message.miniapp.name, 'dm-probe-app')
  assert.ok(res.message.state === 'sending' || res.message.state === 'sent')
  await flushRelayQueue()
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  await flushRelayQueue()
  const aMini = (await dmService.getMessages(B_ID)).find((m) => m.id === miniId)
  assert.equal(aMini.state, 'sent')

  // B 接收：校验注入 + 自动导入本地小程序库 + 消息 miniapp 元数据（appId 为本地 id）
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  const bMini = (await dmService.getMessages(A_ID)).find((m) => m.id === miniId)
  assert.equal(bMini.type, 'miniapp')
  assert.equal(bMini.state, 'sent')
  assert.equal(bMini.text, undefined, 'miniapp message has no text')
  assert.equal(bMini.miniapp.name, 'dm-probe-app')
  assert.equal(bMini.miniapp.description, '探针小程序')
  assert.ok(bMini.miniapp.appId && bMini.miniapp.appId.startsWith('html-'))
  const bRecord = await miniappStorage.getMiniApp(bMini.miniapp.appId)
  assert.ok(bRecord, 'miniapp imported into B local library')
  assert.equal(bRecord.name, 'dm-probe-app')
  assert.equal(bRecord.description, '探针小程序')
  assert.ok(bRecord.html.includes('DM 小程序'))
  // 注入 runtime 成功（injectedHtml 含 bridge marker）
  assert.ok(bRecord.injectedHtml.length > bRecord.html.length)

  // 非法 HTML（iframe 危险资源）→ 接收侧 failed INVALID_MINIAPP，不写正文/不导入
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  const badHtml = '<!doctype html><html><body><iframe src="https://evil.test"></iframe></body></html>'
  const badImport = await miniappStorage.importMiniAppFromText('dm-bad-app', badHtml)
  assert.equal(badImport.ok, false, 'iframe html rejected at import')
  // 绕过本地导入：直接用 dm 信封构造一条非法小程序消息（模拟恶意发送方）
  const badId = crypto.randomUUID()
  const badEnvelope = await e2ee.encryptEnvelope('dm', keyB.publicKeyEnc, { kind: 'miniapp', name: 'evil', description: 'x', html: badHtml })
  const badHash = e2ee.computeEnvelopeHash(badEnvelope)
  const badAnchor = e2ee.createSignedLogRecord(keyA.signSecretKey, {
    messageId: badId,
    seq: 0,
    type: 'anchor',
    payload: { messageId: badId, fromAccountId: A_ID, toAccountId: B_ID, messageType: 'miniapp', createdAt: new Date().toISOString(), envelopeHash: badHash },
    prevHash: '',
    signerAccountId: A_ID,
  })
  await deliverTo(
    { v: 1, type: 'dm.message', messageId: badId, fromAccountId: A_ID, toAccountId: B_ID, createdAt: new Date().toISOString(), envelope: badEnvelope, log: badAnchor },
    A_ID,
    B_ID
  )
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  const bBad = (await dmService.getMessages(A_ID)).find((m) => m.id === badId)
  assert.equal(bBad.state, 'failed')
  assert.equal(bBad.failedReason, 'INVALID_MINIAPP')
  assert.equal(bBad.miniapp, undefined, 'invalid miniapp rejected, no body stored')
  const bBadStatus = await dmService.getMessageStatus(badId)
  assert.equal(bBadStatus.logs.length, 1, 'no sent/ack log for rejected miniapp')

  // 帧/信封超限稳定错误：
  // (a) relayDm 本地预检：frame compact JSON > 5.5MB → DM_FRAME_TOO_LARGE（不发请求）
  const dmApi = mod.dmApi
  await assert.rejects(
    () => dmApi.relayDm({ toAccountId: B_ID, frame: { v: 1, type: 'dm.message', messageId: 'x', fromAccountId: A_ID, toAccountId: B_ID, blob: 'x'.repeat(5.6 * 1024 * 1024) } }),
    (error) => error.code === 'DM_FRAME_TOO_LARGE'
  )
  // (b) 发送侧：本地小程序记录的 HTML > 4MB（导入路径已拒绝；直接向 miniapp IDB mock 写入超限记录模拟损坏/恶意数据）
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  const miniDb = await mod.idbMock.openDB('fde2e-miniapp', 1)
  await miniDb.transaction('apps', 'readwrite').objectStore('apps').put({
    id: 'html-too-big',
    name: 'too-big',
    html: `<p>${'x'.repeat(4 * 1024 * 1024 + 64)}</p>`,
    injectedHtml: '<p>x</p>',
    originalHash: 'h',
    injectedHash: 'h',
    runtimeVersion: 2,
    originalBytes: 4 * 1024 * 1024 + 64,
    createdAt: 1,
    updatedAt: 1,
  })
  await assert.rejects(
    () => dmService.sendMiniAppMessage(B_ID, 'html-too-big'),
    (error) => error.code === 'DM_FRAME_TOO_LARGE'
  )
  // 真超 4MB HTML 本地导入被拒（FILE_TOO_LARGE，负向）
  const overImport = await miniappStorage.importMiniAppFromText('dm-over-app', `<!doctype html><html><body><p>${'y'.repeat(4 * 1024 * 1024)}</p></body></html>`)
  assert.equal(overImport.ok, false)
  assert.equal(overImport.code, 'FILE_TOO_LARGE')
  // (c) 4MB 以内的合法小程序仍可发送（帧 ≤5.5MB）
  const nearHtml = `<!doctype html><html><body><p>${'x'.repeat(Math.floor(3.9 * 1024 * 1024))}</p></body></html>`
  const nearImport = await miniappStorage.importMiniAppFromText('dm-near-app', nearHtml)
  assert.equal(nearImport.ok, true, '3.9MB html imports')
  const nearRes = await dmService.sendMiniAppMessage(B_ID, nearImport.record.id)
  assert.ok(nearRes.message.id, 'near-limit miniapp send produces a message')
  // 发送不存在的 appId → MINIAPP_NOT_FOUND
  await assert.rejects(() => dmService.sendMiniAppMessage(B_ID, 'html-nope'), (error) => error.code === 'MINIAPP_NOT_FOUND')
  void GOOD_HTML_B
  console.log('OK 6: miniapp message receive/import/invalid/oversize')
}

// ---------------------------------------------------------------------------
// 7. 锁定收件：清空 B keyring → 帧进 inbox → 解锁 → processPendingInbox 处理并回 ack
// ---------------------------------------------------------------------------
{
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  relayMode = 'auto'
  relayQueue.length = 0
  const res = await dmService.sendTextMessage(B_ID, '锁定期间收到')
  const lockedMsgId = res.message.id
  const queuedItem = relayQueue.find((item) => item.frame.messageId === lockedMsgId)
  assert.ok(queuedItem, 'locked-inbox frame queued')
  relayQueue.splice(relayQueue.indexOf(queuedItem), 1)

  // B 锁定：清 keyring，投递帧 → 进 inbox（不写消息）
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  keySession.setUnlockedE2eeKeys(null)
  await dmService.handleDmRelayEvent({
    seq: 1000000100, topic: 'dm', subid: '', from: `dm:${A_ID}`, createdAt: new Date().toISOString(),
    data: { type: 'dm.relay', fromAccountId: A_ID, toAccountId: B_ID, frame: queuedItem.frame },
  })
  const bLockedMsgs = await dmService.getMessages(A_ID)
  assert.equal(bLockedMsgs.some((m) => m.id === lockedMsgId), false, 'locked: message not written')
  const inboxBefore = dmStore.useDmStore.getState().inboxCount
  assert.ok(inboxBefore >= 1, 'locked: frame queued into inbox')
  assert.ok((await dmStore.useDmStore.getState()).inboxCount >= 1)
  // 重复投递去重：再投一次同帧不重复入 inbox
  await dmService.handleDmRelayEvent({
    seq: 1000000101, topic: 'dm', subid: '', from: `dm:${A_ID}`, createdAt: new Date().toISOString(),
    data: { type: 'dm.relay', fromAccountId: A_ID, toAccountId: B_ID, frame: queuedItem.frame },
  })
  // 解锁：设置 keyring（触发 subscribeE2eeKeyring → 自动 processPendingInbox）
  keySession.setUnlockedE2eeKeys({
    accountId: B_ID,
    kemSecretKey: keyB.kemSecretKey,
    signSecretKey: keyB.signSecretKey,
    publicKeyEnc: keyB.publicKeyEnc,
    publicKeySign: keyB.publicKeySign,
    keyFingerprint: keyB.keyFingerprint,
  })
  // processPendingInbox 是异步的（订阅回调里 void 调用）；显式再调一次等待串行队列完成
  const pending = await dmService.processPendingInbox()
  void pending
  const bUnlocked = await dmService.getMessages(A_ID)
  const received = bUnlocked.find((m) => m.id === lockedMsgId)
  assert.ok(received, 'unlocked: inbox frame processed into message')
  assert.equal(received.text, '锁定期间收到')
  assert.equal(received.state, 'sent')
  // 回 ack 已入 relay 队列 → 清空后 A 侧收到 ack → sent
  assert.equal(dmStore.useDmStore.getState().inboxCount, 0)
  await flushRelayQueue()
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  await flushRelayQueue()
  const aLocked = (await dmService.getMessages(B_ID)).find((m) => m.id === lockedMsgId)
  assert.equal(aLocked.state, 'sent', 'ack after unlock delivers to sender')
  console.log('OK 7: locked inbox → unlock → processPendingInbox + ack')
}

// ---------------------------------------------------------------------------
// 8. 工具面：注册数/名称、executeTool（未解锁/正常/私钥不泄露/iframe FORBIDDEN）、
//    getChatToolDefs、8KB clamp
// ---------------------------------------------------------------------------
{
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  chatStore.initToolRegistry()
  const toolNames = registry.getRegisteredTools().map((t) => t.name)
  for (const name of dmTools.CONTACTS_TOOL_NAMES) {
    assert.ok(toolNames.includes(name), `missing ${name}`)
  }
  for (const name of dmTools.DM_TOOL_NAMES) {
    assert.ok(toolNames.includes(name), `missing ${name}`)
  }
  assert.equal(dmTools.CONTACTS_TOOL_NAMES.length, 5)
  assert.equal(dmTools.DM_TOOL_NAMES.length, 10)
  const defs = registry.getChatToolDefs({ includeHtml: false })
  for (const name of [...dmTools.CONTACTS_TOOL_NAMES, ...dmTools.DM_TOOL_NAMES]) {
    assert.ok(defs.some((d) => d.name === name), `getChatToolDefs includes ${name}`)
  }
  const summaries = registry.getToolSummaries()
  assert.equal(summaries.find((t) => t.name === 'contacts_add').source, 'contacts')
  assert.equal(summaries.find((t) => t.name === 'dm_send_message').source, 'dm')
  assert.equal(summaries.find((t) => t.name === 'dm_send_message').iframeCallable, false)
  // iframe 视角不暴露 contacts_*/dm_*
  const forIframe = registry.getToolSummaries({ forIframe: true })
  assert.equal(forIframe.some((t) => t.name.startsWith('contacts_') || t.name.startsWith('dm_')), false)

  // 未解锁：dm_send_message → E2EE_LOCKED（且打开解锁对话框）
  keySession.setUnlockedE2eeKeys(null)
  const lockedOut = await registry.executeTool('dm_send_message', { contactId: B_ID, text: 'hi' })
  assert.equal(lockedOut.ok, false)
  assert.equal(lockedOut.error, 'E2EE_LOCKED')
  // 打开了解锁对话框（trade store）
  const tradeStore = mod.tradeStore
  assert.equal(tradeStore.useTradeStore.getState().passwordDialog?.mode, 'unlock')

  // 恢复正常 unlock（直接设置 keyring 避免 PBKDF2 与网络）
  keySession.setUnlockedE2eeKeys({
    accountId: A_ID,
    kemSecretKey: keyA.kemSecretKey,
    signSecretKey: keyA.signSecretKey,
    publicKeyEnc: keyA.publicKeyEnc,
    publicKeySign: keyA.publicKeySign,
    keyFingerprint: keyA.keyFingerprint,
  })
  // 联系人工具
  const listOut = await registry.executeTool('contacts_list', {})
  assert.equal(listOut.ok, true)
  assert.ok(JSON.parse(listOut.text).items.some((c) => c.accountId === B_ID))
  const getOut = await registry.executeTool('contacts_get', { accountId: B_ID })
  assert.equal(getOut.ok, true)
  assert.equal(JSON.parse(getOut.text).publicKeyEnc, keyB.publicKeyEnc)
  const getMissing = await registry.executeTool('contacts_get', { accountId: 'nope' })
  assert.equal(getMissing.ok, false)
  assert.equal(getMissing.error, 'NOT_FOUND')
  const cardOut = await registry.executeTool('contacts_my_card', {})
  assert.equal(cardOut.ok, true)
  assert.notEqual(cardOut.truncated, true, 'contacts_my_card must fit in 8KB (no truncation)')
  const cardParsed = JSON.parse(cardOut.text)
  assert.equal(cardParsed.accountId, A_ID)
  assert.equal(cardParsed.registered, true)
  assert.equal(typeof cardParsed.keyFingerprint, 'string')
  // payload 可解析为合法 v1 contact QR
  const cardQr = dmContacts.parseContactQr(cardParsed.payload)
  assert.equal(cardQr.accountId, A_ID)
  assert.equal(cardQr.keyFingerprint, keyA.keyFingerprint)
  assert.equal(cardOut.text.includes('SecretKey'), false, 'my_card result no private keys')
  assert.equal(cardOut.text.includes(PASSWORD_DERIVED_GOLDEN.password), false, 'no password')
  assert.ok(Buffer.byteLength(cardOut.text, 'utf8') <= 8 * 1024, 'contacts_my_card ≤8KB')
  // contacts_add 无参 → E_VALIDATION；按 username 添加（C）成功
  const badAdd = await registry.executeTool('contacts_add', {})
  assert.equal(badAdd.ok, false)
  assert.equal(badAdd.error, 'E_VALIDATION')
  const addC = await registry.executeTool('contacts_add', { username: 'carol' })
  assert.equal(addC.ok, true)
  assert.equal(JSON.parse(addC.text).contact.accountId, C_ID)
  const removeC = await registry.executeTool('contacts_remove', { accountId: C_ID })
  assert.equal(removeC.ok, true)
  // 线程/消息工具
  const threadsOut = await registry.executeTool('dm_list_threads', {})
  assert.equal(threadsOut.ok, true)
  const threadsParsed = JSON.parse(threadsOut.text)
  assert.ok(threadsParsed.items.some((t) => t.accountId === B_ID))
  const msgsOut = await registry.executeTool('dm_get_messages', { contactId: B_ID, limit: 5 })
  assert.equal(msgsOut.ok, true)
  assert.equal(JSON.parse(msgsOut.text).contactId, B_ID)
  // 正常发送
  relayMode = 'auto'
  const sendOut = await registry.executeTool('dm_send_message', { contactId: B_ID, text: '来自 AI 的回复' })
  assert.equal(sendOut.ok, true, sendOut.text)
  const sendParsed = JSON.parse(sendOut.text)
  // P2-7：已投递未收 ack → ok:true + pendingAck:true（与工具描述一致，不是失败）
  assert.equal(sendParsed.ok, true, 'relay queued but ack pending → ok=true (pendingAck)')
  assert.equal(sendParsed.pendingAck, true)
  assert.equal(sendParsed.reason, 'WAITING_ACK')
  assert.equal(sendParsed.message.state, 'sending')
  assert.equal(sendParsed.error, undefined, 'sending/waiting-ack is not an error')
  assert.ok(sendParsed.message.id)
  assert.equal(sendOut.text.includes('SecretKey'), false)
  await flushRelayQueue()
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  await flushRelayQueue()
  // 离线发送工具 → ok:false + error DM_OFFLINE
  relayMode = 'offline'
  const offlineOut = await registry.executeTool('dm_send_message', { contactId: B_ID, text: '离线工具消息' })
  assert.equal(offlineOut.ok, true, 'tool itself returns JSON object')
  const offlineParsed = JSON.parse(offlineOut.text)
  assert.equal(offlineParsed.ok, false)
  assert.equal(offlineParsed.error, 'DM_OFFLINE')
  assert.equal(offlineParsed.message.state, 'failed')
  assert.equal(offlineParsed.message.failedReason, 'OFFLINE')
  // 重试工具（先切在线）
  relayMode = 'auto'
  const retryOut = await registry.executeTool('dm_retry_message', { messageId: offlineParsed.message.id })
  assert.equal(retryOut.ok, true)
  await flushRelayQueue()
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  await flushRelayQueue()
  const retryStatus = JSON.parse((await registry.executeTool('dm_get_status', { messageId: offlineParsed.message.id })).text)
  assert.equal(retryStatus.chainValid, true)
  assert.equal(retryStatus.message.state, 'sent')
  // 编辑/删除/撤回 工具（用 sendOut 的消息）
  const editOut = await registry.executeTool('dm_edit_message', { messageId: sendParsed.message.id, text: 'AI 编辑后的回复' })
  assert.equal(editOut.ok, true)
  assert.equal(JSON.parse(editOut.text).message.text, 'AI 编辑后的回复')
  const deleteOut = await registry.executeTool('dm_delete_message', { messageId: sendParsed.message.id })
  assert.equal(deleteOut.ok, true)
  assert.equal(JSON.parse(deleteOut.text).message.state, 'deleted')
  // dm_send_miniapp 不存在 appId → MINIAPP_NOT_FOUND
  const badMini = await registry.executeTool('dm_send_miniapp', { contactId: B_ID, appId: 'html-nope' })
  assert.equal(badMini.ok, false)
  assert.equal(badMini.error, 'MINIAPP_NOT_FOUND')
  // dm_mark_read 工具
  const markOut = await registry.executeTool('dm_mark_read', { contactId: B_ID })
  assert.equal(markOut.ok, true)
  assert.equal(typeof JSON.parse(markOut.text).count, 'number')
  // dm_get_messages 8KB clamp：制造多条长文本（直接写 DB mock 避免反复加密/relay）
  const dmDbMod = await import('./dmDbProbe.js').catch(() => null)
  void dmDbMod
  // 使用大量消息：通过 handleDmRelayEvent 注入 B→A 的短消息过多会触发加密耗时；直接写本地 messages store
  //（通过 dmService 不暴露写接口；用 dmContacts 同库？用底层 service 的 handleDmRelayEvent 生成 200 条短消息）
  const simMessages = []
  // 直接构造一条长文本消息即可超 8KB（>4096 限制），改用 6 条 1500 字消息（B→A in）
  for (let i = 0; i < 6; i += 1) {
    const id = crypto.randomUUID()
    const text = `第${i}条-` + '长'.repeat(1200)
    const env = await e2ee.encryptEnvelope('dm', keyA.publicKeyEnc, { kind: 'text', text })
    const anchor = e2ee.createSignedLogRecord(keyB.signSecretKey, {
      messageId: id,
      seq: 0,
      type: 'anchor',
      payload: { messageId: id, fromAccountId: B_ID, toAccountId: A_ID, messageType: 'text', createdAt: new Date().toISOString(), envelopeHash: e2ee.computeEnvelopeHash(env) },
      prevHash: '',
      signerAccountId: B_ID,
    })
    await dmService.handleDmRelayEvent({
      seq: 1000000200 + i, topic: 'dm', subid: '', from: `dm:${B_ID}`, createdAt: new Date().toISOString(),
      data: { type: 'dm.relay', fromAccountId: B_ID, toAccountId: A_ID, frame: { v: 1, type: 'dm.message', messageId: id, fromAccountId: B_ID, toAccountId: A_ID, envelope: env, log: anchor } },
    })
    simMessages.push(id)
  }
  const clampedOut = await registry.executeTool('dm_get_messages', { contactId: B_ID, limit: 20 })
  assert.equal(clampedOut.ok, true)
  assert.equal(clampedOut.truncated, true, 'dm_get_messages must be clamped to ≤8KB')
  // 既有 clamp 语义：truncated + partial（partial 内部已是 ≤8KB-64 的 JSON 前缀；外层 JSON 转义可能使
  // 展示串略超 8KB，与既有实现一致——这里断言 partial 存在且是 JSON 前缀，且不含私钥）
  const clampParsed = JSON.parse(clampedOut.text)
  assert.equal(clampParsed.truncated, true)
  assert.equal(typeof clampParsed.partial, 'string')
  assert.ok(clampParsed.partial.length > 0)
  assert.ok(Buffer.byteLength(clampParsed.partial, 'utf8') <= 8 * 1024, 'partial payload ≤8KB')
  assert.ok(clampParsed.partial.includes('"items"'), 'partial is the JSON result prefix (not re-encoded)')
  assert.equal(clampedOut.text.includes('SecretKey'), false)
  // 未截断场景仍完整：limit=2 小结果
  const smallOut = await registry.executeTool('dm_get_messages', { contactId: B_ID, limit: 2 })
  assert.equal(smallOut.ok, true)
  assert.notEqual(smallOut.truncated, true)
  assert.equal(JSON.parse(smallOut.text).items.length, 2)
  void simMessages

  // iframe 选项执行 → FORBIDDEN（负向）
  const iframeAdd = await registry.executeTool('contacts_add', { username: 'carol' }, { iframe: true })
  assert.equal(iframeAdd.ok, false)
  assert.equal(iframeAdd.error, 'FORBIDDEN')
  const iframeSend = await registry.executeTool('dm_send_message', { contactId: B_ID, text: 'x' }, { iframe: true })
  assert.equal(iframeSend.ok, false)
  assert.equal(iframeSend.error, 'FORBIDDEN')
  const iframeList = await registry.executeTool('dm_list_threads', {}, { iframe: true })
  assert.equal(iframeList.ok, false)
  assert.equal(iframeList.error, 'FORBIDDEN')
  console.log('OK 8: tool surface / E2EE_LOCKED / no secrets / clamp / iframe FORBIDDEN')
}

// ---------------------------------------------------------------------------
// 9. SSE 路由：dm-relay 不推进 lastEventId/lastSeq、不被 trade-event 去重吞掉、交给 dm listener
// ---------------------------------------------------------------------------
{
  // 用真实 SSE 编码器构造帧序列：
  //   trade-event(id:5) + dm-relay（无 id，data.seq 1000000001）+ trade-event(id:6)
  const tradeEvent = (id, data) => `event: trade-event\nid: ${id}\ndata: ${JSON.stringify(data)}\n\n`
  const dmRelay = (data) =>
    `event: dm-relay\ndata: ${JSON.stringify(data)}\n\n`
  const frames =
    tradeEvent(5, { seq: 5, topic: 'product:p1:orders', subid: 's1', from: 'miniapp:probe', data: { type: 'order.paid' } }) +
    dmRelay({
      seq: 1000000001,
      topic: 'dm',
      subid: '',
      from: `dm:${B_ID}`,
      data: { type: 'dm.relay', fromAccountId: B_ID, toAccountId: A_ID, frame: { v: 1, type: 'dm.ack', messageId: 'm-sse', fromAccountId: B_ID, toAccountId: A_ID, log: null } },
      createdAt: new Date().toISOString(),
    }) +
    tradeEvent(6, { seq: 6, topic: 'order:o1', subid: 's2', from: 'miniapp:probe', data: { type: 'order.paid' } })

  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(frames))
      controller.close()
    },
  })
  const received = []
  const dmReceived = []
  let relayListenerCalls = 0
  const unregister = relayBus.setDmRelayListener(async (payload) => {
    relayListenerCalls += 1
    dmReceived.push(payload)
  })
  // 1) 解码器层：dm-relay 帧没有 id 行（lastEventId 保持上一帧值，不产生新 id）
  const decoded = []
  for await (const event of sse.readServerSentEvents(stream)) {
    decoded.push(event)
  }
  assert.equal(decoded.length, 3, 'decoder yields 3 SSE events (2 trade-event + 1 dm-relay)')
  assert.equal(decoded[0].event, 'trade-event')
  assert.equal(decoded[0].lastEventId, '5')
  assert.equal(decoded[1].event, 'dm-relay')
  assert.equal(decoded[1].lastEventId, '5', 'dm-relay frame carries no new SSE id')
  assert.equal(decoded[2].event, 'trade-event')
  assert.equal(decoded[2].lastEventId, '6')

  // 2) someevents 真实分发入口（与 SSE 循环同款 event 名分流）：dm-relay 走 DM listener，trade-event 走 handleFrameData
  for (const event of decoded) {
    const routed = await someevents.__dispatchServerSentEventForTest(event)
    if (routed.route === 'dm-relay') {
      // 已交给 relayBus listener
    } else if (routed.route === 'frame') {
      received.push(event)
    }
  }
  assert.equal(received.length, 2, 'two trade-events received')
  assert.equal(JSON.parse(received[0].data).seq, 5)
  assert.equal(JSON.parse(received[1].data).seq, 6)
  assert.equal(relayListenerCalls, 1, 'dm-relay handed to dm listener exactly once')
  assert.equal(dmReceived[0].seq, 1000000001)
  assert.equal(dmReceived[0].data.type, 'dm.relay')
  // trade-event 去重/游标按顺序推进：seq 5 → 6，不被 relaySeq 污染
  const stateAfter = someevents.useSomeEvents.getState()
  assert.equal(stateAfter.lastSeq, 6, 'lastSeq advanced only by trade-event seq (6)')
  // dm-relay 的 seq 1000000001 从未进入 seenEventKeys：若后续同 seq trade-event 到达应正常处理
  await someevents.__handleLiveFrameForTest({
    seq: 7,
    topic: 'order:o2',
    subid: 's3',
    from: 'miniapp:probe',
    data: { type: 'order.paid' },
  })
  assert.equal(someevents.useSomeEvents.getState().lastSeq, 7, 'subsequent trade-event advances cursor')
  // 同 seq trade-event 去重仍有效（负向：重复 seq 5 不再更新 lastEvent，但 lastSeq 不回退）
  await someevents.__handleLiveFrameForTest({
    seq: 5,
    topic: 'product:p1:orders',
    subid: 's1',
    from: 'miniapp:probe',
    data: { type: 'order.paid' },
  })
  assert.equal(someevents.useSomeEvents.getState().lastSeq, 7, 'duplicate older trade-event does not regress cursor')
  // 关键负向：dm-relay 的 seq（1000000001）不得被当成 trade-event 的 seq 推进 lastSeq
  assert.ok(stateAfter.lastSeq < 1_000_000_000, 'relay seq never written into lastSeq')
  unregister()
  assert.equal(relayBus.hasDmRelayListener(), false)
  console.log('OK 9: SSE dm-relay routing (no cursor pollution)')
}

// ---------------------------------------------------------------------------
// 10. trade store 与 message-keys 同步（set/rotate/unlock 时交易与消息公钥保持一致）
// ---------------------------------------------------------------------------
{
  const tradeStore = mod.tradeStore
  const tradeKeyMock = {
    tradeRegistered: null,
    messageKeys: new Map(),
    messageKeyPosts: [],
    messageKeyPuts: [],
    tradeKeyPuts: [],
    tradeKeyPosts: [],
  }
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    const method = (init.method ?? 'GET').toUpperCase()
    const body = init.body ? JSON.parse(init.body) : {}
    if (u.endsWith('/api/chat/trade/me')) {
      const reg = tradeKeyMock.tradeRegistered
      return jsonResponse(200, {
        account: { id: A_ID, username: 'alice', displayName: 'Alice' },
        points: { balanceCents: 100, groupKey: 'normal', groupName: '普通组', concurrency: 4 },
        trade: reg
          ? { keyRegistered: true, keyFingerprint: reg.fp, publicKeyEnc: reg.kem, publicKeySign: reg.sign }
          : { keyRegistered: false, keyFingerprint: null, publicKeyEnc: null, publicKeySign: null },
      })
    }
    if (u.endsWith('/api/chat/trade/key') && method === 'POST') {
      tradeKeyMock.tradeKeyPosts.push(body)
      const fp = e2ee.keyFingerprint(body.publicKeyEnc, body.publicKeySign)
      tradeKeyMock.tradeRegistered = { kem: body.publicKeyEnc, sign: body.publicKeySign, fp }
      return jsonResponse(201, { keyRegistered: true, keyFingerprint: fp, publicKeyEnc: body.publicKeyEnc, publicKeySign: body.publicKeySign, created: true })
    }
    if (u.endsWith('/api/chat/trade/key') && method === 'PUT') {
      tradeKeyMock.tradeKeyPuts.push(body)
      // 校验 previousSignature（rotate v2，旧公钥验签）
      const oldPub = tradeKeyMock.tradeRegistered
      const canonical = `fde2e-trade-rotate-v2\n${A_ID}\n${body.publicKeyEnc}\n${body.publicKeySign}`
      if (!oldPub || !e2ee.verifyCanonicalSignature(oldPub.sign, canonical, body.previousSignature)) {
        return jsonResponse(401, { code: 'E_TRADE_SIGNATURE_INVALID', message: '签名校验失败' })
      }
      const fp = e2ee.keyFingerprint(body.publicKeyEnc, body.publicKeySign)
      tradeKeyMock.tradeRegistered = { kem: body.publicKeyEnc, sign: body.publicKeySign, fp }
      return jsonResponse(200, { keyRegistered: true, keyFingerprint: fp, publicKeyEnc: body.publicKeyEnc, publicKeySign: body.publicKeySign, created: false })
    }
    if (u.endsWith('/api/chat/message-keys') && method === 'POST') {
      tradeKeyMock.messageKeyPosts.push(body)
      const existing = tradeKeyMock.messageKeys.get(A_ID)
      if (existing) {
        if (existing.kemPublicKey === body.kemPublicKey && existing.signPublicKey === body.signPublicKey && existing.keyFingerprint === body.keyFingerprint) {
          return jsonResponse(200, { accountId: A_ID, ...body, algorithm: 'MLKEM768-MLDSA65-SHA3-AES256GCM', created: false, updatedAt: new Date().toISOString() })
        }
        return jsonResponse(409, { code: 'E_MESSAGE_KEY_EXISTS', message: '消息公钥已存在且与提交值不同；如需更换请使用 PUT' })
      }
      tradeKeyMock.messageKeys.set(A_ID, { kemPublicKey: body.kemPublicKey, signPublicKey: body.signPublicKey, keyFingerprint: body.keyFingerprint, username: 'alice', displayName: 'Alice' })
      return jsonResponse(201, { accountId: A_ID, ...body, algorithm: 'MLKEM768-MLDSA65-SHA3-AES256GCM', created: true, updatedAt: new Date().toISOString() })
    }
    if (u.endsWith('/api/chat/message-keys') && method === 'PUT') {
      tradeKeyMock.messageKeyPuts.push(body)
      tradeKeyMock.messageKeys.set(A_ID, { kemPublicKey: body.kemPublicKey, signPublicKey: body.signPublicKey, keyFingerprint: body.keyFingerprint, username: 'alice', displayName: 'Alice' })
      const existed = tradeKeyMock.messageKeyPuts.length > 1
      return jsonResponse(existed ? 200 : 201, { accountId: A_ID, ...body, algorithm: 'MLKEM768-MLDSA65-SHA3-AES256GCM', created: !existed, updatedAt: new Date().toISOString() })
    }
    if (u.includes('/api/chat/message-keys/')) {
      const entry = tradeKeyMock.messageKeys.get(A_ID)
      if (!entry) {
        return jsonResponse(404, { code: 'E_KEY_NOT_REGISTERED', message: '未注册' })
      }
      return jsonResponse(200, { accountId: A_ID, ...entry, algorithm: 'MLKEM768-MLDSA65-SHA3-AES256GCM', updatedAt: new Date().toISOString() })
    }
    return jsonResponse(404, { code: 'E_NOT_FOUND', message: `unexpected trade-sync fetch ${method} ${u}` })
  }
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  keySession.setUnlockedE2eeKeys(null)
  tradeStore.useTradeStore.setState({
    account: A_ACCOUNT,
    points: { balanceCents: 100, groupKey: 'normal', groupName: '普通组', concurrency: 4 },
    trade: { keyRegistered: false, keyFingerprint: null, publicKeyEnc: null, publicKeySign: null },
    passwordDialog: null,
  })
  // (a0) Owner 2026-12-30：交易密码最短 6 位（不再是 8 位）：6 位通过、5 位被拒
  assert.equal(tradeStore.validateTradePassword('123456'), null, '6-char trade password accepted')
  assert.equal(tradeStore.validateTradePassword('12345'), '交易密码至少 6 位', '5-char rejected with readable message')
  assert.equal(tradeStore.validateTradePassword('x'.repeat(129)), '交易密码过长', 'over-128 rejected')
  // (a) setTradePassword：POST trade/key + POST message-keys（201）→ keyring 解锁
  const setRes = await tradeStore.setTradePassword(PASSWORD_DERIVED_GOLDEN.password)
  assert.equal(setRes.ok, true, JSON.stringify(setRes))
  assert.equal(tradeKeyMock.tradeKeyPosts.length, 1)
  assert.equal(tradeKeyMock.messageKeyPosts.length, 1)
  assert.equal(tradeKeyMock.messageKeyPosts[0].kemPublicKey, PASSWORD_DERIVED_GOLDEN.derived.publicKeyEnc)
  assert.equal(tradeKeyMock.messageKeyPosts[0].keyFingerprint, PASSWORD_DERIVED_GOLDEN.derived.keyFingerprint)
  assert.equal(keySession.getUnlockedE2eeKeys()?.accountId, A_ID)
  assert.equal(keySession.getUnlockedE2eeKeys()?.keyFingerprint, PASSWORD_DERIVED_GOLDEN.derived.keyFingerprint)
  // (b) 锁定 → keyring 清空；unlockTrade：派生比对 /me 公钥 + GET message-keys 一致（不再写 PUT）
  tradeStore.lockTrade()
  assert.equal(keySession.getUnlockedE2eeKeys() === null, true, 'lockTrade clears keyring')
  const putsBefore = tradeKeyMock.messageKeyPuts.length
  const unlockRes = await tradeStore.unlockTrade(PASSWORD_DERIVED_GOLDEN.password)
  assert.equal(unlockRes.ok, true, JSON.stringify(unlockRes))
  assert.equal(tradeKeyMock.messageKeyPuts.length, putsBefore, 'unlock with matching message key does not PUT')
  assert.equal(keySession.isE2eeUnlocked(), true)
  // (c) 消息公钥缺失/指纹不一致：锁定，清掉 message-keys，unlock → PUT 补齐（无旧签要求）
  tradeStore.lockTrade()
  tradeKeyMock.messageKeys.delete(A_ID)
  const unlockRes2 = await tradeStore.unlockTrade(PASSWORD_DERIVED_GOLDEN.password)
  assert.equal(unlockRes2.ok, true)
  assert.equal(tradeKeyMock.messageKeyPuts.length, putsBefore + 1, 'unlock PUT backfills missing message key')
  assert.equal(tradeKeyMock.messageKeyPuts.at(-1).keyFingerprint, PASSWORD_DERIVED_GOLDEN.derived.keyFingerprint)
  // (d) setTradePassword 遇 409 E_MESSAGE_KEY_EXISTS（旧密码派生的消息公钥）→ PUT 覆盖为当前派生公钥
  tradeStore.useTradeStore.setState({
    trade: { keyRegistered: false, keyFingerprint: null, publicKeyEnc: null, publicKeySign: null },
  })
  const stale = await e2ee.deriveE2EEKeys(A_ID, 'old-password-123')
  tradeKeyMock.tradeRegistered = null
  tradeKeyMock.messageKeys.set(A_ID, { kemPublicKey: stale.publicKeyEnc, signPublicKey: stale.publicKeySign, keyFingerprint: stale.keyFingerprint, username: 'alice', displayName: 'Alice' })
  const putsBefore2 = tradeKeyMock.messageKeyPuts.length
  const setRes2 = await tradeStore.setTradePassword(PASSWORD_DERIVED_GOLDEN.password)
  assert.equal(setRes2.ok, true, JSON.stringify(setRes2))
  assert.equal(tradeKeyMock.messageKeyPuts.length, putsBefore2 + 1, '409 E_MESSAGE_KEY_EXISTS → PUT overwrite')
  assert.equal(tradeKeyMock.messageKeys.get(A_ID).keyFingerprint, PASSWORD_DERIVED_GOLDEN.derived.keyFingerprint)
  // (e) rotateTradePassword：PUT trade/key（旧 sign 私钥签 rotate v2）+ PUT message-keys 覆盖
  const newPassword = 'new-trade-pass-789'
  const putsBefore3 = tradeKeyMock.messageKeyPuts.length
  const rotateRes = await tradeStore.rotateTradePassword(PASSWORD_DERIVED_GOLDEN.password, newPassword)
  assert.equal(rotateRes.ok, true, JSON.stringify(rotateRes))
  assert.equal(tradeKeyMock.tradeKeyPuts.length, 1)
  assert.equal(tradeKeyMock.messageKeyPuts.length, putsBefore3 + 1, 'rotate PUT message-keys')
  const rotatedKeys = await e2ee.deriveE2EEKeys(A_ID, newPassword)
  assert.equal(tradeKeyMock.messageKeys.get(A_ID).kemPublicKey, rotatedKeys.publicKeyEnc)
  assert.equal(tradeKeyMock.messageKeys.get(A_ID).keyFingerprint, rotatedKeys.keyFingerprint)
  assert.equal(keySession.getUnlockedE2eeKeys()?.keyFingerprint, rotatedKeys.keyFingerprint)
  // 失败密码解锁：错误密码 → 不匹配 /me → 拒绝
  tradeStore.lockTrade()
  const wrongUnlock = await tradeStore.unlockTrade('totally-wrong-pass')
  assert.equal(wrongUnlock.ok, false)
  assert.equal(keySession.isE2eeUnlocked(), false)
  // 恢复 A 的初始 keyring 供后续（无）
  globalThis.fetch = originalFetch
  tradeStore.resetTradeStore()
  keySession.setUnlockedE2eeKeys(null)
  console.log('OK 10: trade store ↔ message-keys sync (set/rotate/unlock/backfill/409 overwrite)')
}

// ---------------------------------------------------------------------------
// 11. P1-1：sending 态禁止 edit/delete/recall（seq=1 日志碰撞与双端链分叉）
// ---------------------------------------------------------------------------
{
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  relayMode = 'hold'
  relayQueue.length = 0
  const sent = await dmService.sendTextMessage(B_ID, 'sending-anchor')
  assert.equal(sent.message.state, 'sending', 'hold relay → sending window open')
  const msgId = sent.message.id
  const expectState = (label) => (error) => {
    assert.equal(error.code, 'E_STATE', `${label} must reject with E_STATE`)
    return true
  }
  await assert.rejects(() => dmService.editMessage(msgId, 'edited while sending'), expectState('sending edit'))
  await assert.rejects(() => dmService.deleteMessage(msgId), expectState('sending delete'))
  await assert.rejects(() => dmService.recallMessage(msgId), expectState('sending recall'))
  const statusBefore = await dmService.getMessageStatus(msgId)
  assert.deepEqual(statusBefore.logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor'], 'no seq=1 log appended while sending')
  assert.equal(statusBefore.chainValid, true)
  // 投递 anchor 后 B 回 ack（seq=1 sent）→ A 正常收到且链不分叉
  relayMode = 'auto'
  await flushRelayQueue()
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  await flushRelayQueue()
  const aAfter = (await dmService.getMessages(B_ID)).find((m) => m.id === msgId)
  assert.equal(aAfter.state, 'sent', 'after ack, message sent normally')
  const aStatus = await dmService.getMessageStatus(msgId)
  assert.deepEqual(aStatus.logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor', '1:sent'], 'single sent log, no seq=1 collision')
  assert.equal(aStatus.chainValid, true)
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  const bStatus = await dmService.getMessageStatus(msgId)
  const bMsgs = await dmService.getMessages(A_ID)
  assert.equal(bMsgs.find((m) => m.id === msgId).text, 'sending-anchor', 'B still shows original text')
  assert.equal(bStatus.chainValid, true)
  const aChainHash = (await dmService.getMessageStatus(msgId)).logs[1].hash
  assert.equal(bStatus.logs[1].hash, aChainHash, 'both sides share the same seq=1 sent hash (no fork)')
  console.log('OK 11: P1-1 sending 态拒绝 edit/delete/recall + 链不分叉')
}

// ---------------------------------------------------------------------------
// 12. P1-2：对端离线时状态日志（edit/recall/read）delivered:false → 在线后补发
// ---------------------------------------------------------------------------
{
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  relayMode = 'auto'
  relayQueue.length = 0
  const base = await dmService.sendTextMessage(B_ID, 'status-log base')
  const baseId = base.message.id
  await flushRelayQueue()
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  await flushRelayQueue()
  assert.equal((await dmService.getMessages(B_ID)).find((m) => m.id === baseId).state, 'sent')

  // B 离线时 A edit → 日志 delivered:false
  relayMode = 'offline'
  const edited = await dmService.editMessage(baseId, 'status-log edited')
  assert.equal(edited.message.text, 'status-log edited')
  const stOffline = await dmService.getMessageStatus(baseId)
  const editLog = stOffline.logs.find((l) => l.seq === 2 && l.type === 'edit')
  assert.ok(editLog, 'edit log appended')
  assert.equal(editLog.delivered, false, 'offline edit log delivered:false')
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  assert.equal((await dmService.getMessages(A_ID)).find((m) => m.id === baseId).text, 'status-log base', 'B not updated while offline')

  // B 上线：A retryMessage（放宽为有未送达状态日志可补发）→ edit 重发 → B 更新
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  relayMode = 'auto'
  const retried = await dmService.retryMessage(baseId)
  assert.equal(retried.ok, true, JSON.stringify(retried))
  assert.equal(retried.message.state, 'sent', 'retry does not re-anchor sent message')
  assert.equal((await dmService.getMessageStatus(baseId)).logs.find((l) => l.seq === 2).delivered, true, 'edit log marked delivered')
  await flushRelayQueue()
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  const bAfterEdit = (await dmService.getMessages(A_ID)).find((m) => m.id === baseId)
  assert.equal(bAfterEdit.text, 'status-log edited', 'B got offline edit after online retry')
  const bStatusAfterEdit = await dmService.getMessageStatus(baseId)
  assert.deepEqual(bStatusAfterEdit.logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor', '1:sent', '2:edit'])
  assert.equal(bStatusAfterEdit.chainValid, true)

  // B 在线时 A 离线 recall → delivered:false → 自动 flush（isContactOnline true 路径）
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  relayMode = 'offline'
  await dmService.recallMessage(baseId)
  const stRecalled = await dmService.getMessageStatus(baseId)
  const recallLog = stRecalled.logs.find((l) => l.type === 'recall')
  assert.ok(recallLog && recallLog.delivered === false, 'offline recall delivered:false')
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  assert.equal((await dmService.getMessages(A_ID)).find((m) => m.id === baseId).text, 'status-log edited', 'B not recalled yet')
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  relayMode = 'auto'
  const onlineFlag = await dmService.isContactOnline(B_ID)
  assert.equal(onlineFlag, true)
  // 自动 flush（isContactOnline → flushPendingStatusLogs，fire-and-forget）：轮询等待串行队列完成，不显式调用 flush
  let recallDelivered = false
  for (let i = 0; i < 50 && !recallDelivered; i += 1) {
    const st = await dmService.getMessageStatus(baseId)
    recallDelivered = st.logs.find((l) => l.type === 'recall')?.delivered === true
    if (!recallDelivered) {
      await new Promise((r) => setTimeout(r, 10))
    }
  }
  assert.equal(recallDelivered, true, 'recall log delivered after auto flush (isContactOnline)')
  await flushRelayQueue()
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  const bAfterRecall = (await dmService.getMessages(A_ID)).find((m) => m.id === baseId)
  assert.equal(bAfterRecall.state, 'recalled', 'B recalled after online flush')
  assert.equal(bAfterRecall.text, undefined, 'B content cleared')

  // read 日志补发：B 接收 A 的消息后 A 离线 → markThreadRead 的 read delivered:false → B 在线再 markThreadRead 补发
  const readMsgId = crypto.randomUUID()
  const atIso = new Date().toISOString()
  const readEnv = await e2ee.encryptEnvelope('dm', keyB.publicKeyEnc, { kind: 'text', text: 'read-status-msg' })
  const readAnchor = e2ee.createSignedLogRecord(keyA.signSecretKey, {
    messageId: readMsgId,
    seq: 0,
    type: 'anchor',
    payload: { messageId: readMsgId, fromAccountId: A_ID, toAccountId: B_ID, messageType: 'text', createdAt: atIso, envelopeHash: e2ee.computeEnvelopeHash(readEnv) },
    prevHash: '',
    signerAccountId: A_ID,
  })
  relayQueue.length = 0
  await deliverTo(
    { v: 1, type: 'dm.message', messageId: readMsgId, fromAccountId: A_ID, toAccountId: B_ID, createdAt: atIso, envelope: readEnv, log: readAnchor },
    A_ID, B_ID
  )
  relayQueue.length = 0
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  relayMode = 'offline'
  const markRes = await dmService.markThreadRead(A_ID)
  assert.equal(markRes.ok, true)
  const bReadStatus = await dmService.getMessageStatus(readMsgId)
  assert.deepEqual(bReadStatus.logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor', '1:sent', '2:read'])
  assert.equal(bReadStatus.logs.find((l) => l.type === 'read').delivered, false, 'offline read delivered:false')
  // 在线后再次 markThreadRead：已有 read 日志不重复追加，只补发
  relayMode = 'auto'
  const markAgain = await dmService.markThreadRead(A_ID)
  assert.equal(markAgain.count, 0, 'existing read log not duplicated')
  const bReadStatus2 = await dmService.getMessageStatus(readMsgId)
  assert.equal(bReadStatus2.logs.find((l) => l.type === 'read').delivered, true, 'read log delivered after re-mark online')

  // 离线 delete 后消息 state=deleted，仍能通过 retryMessage 补发 delete 日志
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  relayMode = 'auto'
  relayQueue.length = 0
  const delBase = await dmService.sendTextMessage(B_ID, 'offline-delete-base')
  const delId = delBase.message.id
  await flushRelayQueue()
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  await flushRelayQueue()
  relayMode = 'offline'
  const deletedOff = await dmService.deleteMessage(delId)
  assert.equal(deletedOff.message.state, 'deleted')
  const delStatus = await dmService.getMessageStatus(delId)
  const delLog = delStatus.logs.find((l) => l.type === 'delete')
  assert.ok(delLog && delLog.delivered === false, 'offline delete log delivered:false')
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  assert.equal((await dmService.getMessages(A_ID)).find((m) => m.id === delId).text, 'offline-delete-base', 'B still sees text while offline delete pending')
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  relayMode = 'auto'
  const delRetry = await dmService.retryMessage(delId)
  assert.equal(delRetry.ok, true, JSON.stringify(delRetry))
  assert.equal(delRetry.message.state, 'deleted', 'retry of cleared message only flushes pending logs')
  assert.equal((await dmService.getMessageStatus(delId)).logs.find((l) => l.type === 'delete').delivered, true, 'delete log delivered after retry')
  await flushRelayQueue()
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  const bDel = (await dmService.getMessages(A_ID)).find((m) => m.id === delId)
  assert.equal(bDel.state, 'deleted', 'B deleted after online retry')
  assert.equal(bDel.text, undefined, 'B text cleared')
  console.log('OK 12: P1-2 离线状态日志（edit/recall/delete/read）→ 在线 retry/自动 flush 补发')
}

// ---------------------------------------------------------------------------
// 13. P1-4：同一浏览器同一 DB 切换账号零泄漏 + 未解锁工具不返回正文
// ---------------------------------------------------------------------------
{
  const SAME_CLIENT = 'same-browser-profile'
  globalThis.__IDB_CLIENT__ = SAME_CLIENT
  currentAccount = A_ACCOUNT
  clientId = SAME_CLIENT
  globalThis.localStorage.setItem('chat-demo:hive-token', 'probe-token')
  hive.useHiveSession.setState({ token: 'probe-token', account: A_ACCOUNT })
  keySession.setUnlockedE2eeKeys({
    accountId: A_ID, kemSecretKey: keyA.kemSecretKey, signSecretKey: keyA.signSecretKey,
    publicKeyEnc: keyA.publicKeyEnc, publicKeySign: keyA.publicKeySign, keyFingerprint: keyA.keyFingerprint,
  })
  const addedCarol = await dmContacts.addContact({ username: 'carol' })
  assert.equal(addedCarol.accountId, C_ID)
  const aSecret = await dmService.sendTextMessage(C_ID, 'A secret to Carol')
  const secretId = aSecret.message.id
  assert.ok(secretId)
  assert.equal((await dmContacts.listContacts()).some((c) => c.accountId === C_ID), true, 'A sees C')
  assert.equal((await dmService.getMessages(C_ID)).some((m) => m.text === 'A secret to Carol'), true, 'A sees secret')

  // 切 B：同一 client id（同一浏览器），仅切换登录账号并清内存态后重新 init
  dmService.stopDmService()
  globalThis.localStorage.setItem('chat-demo:hive-token', 'probe-token')
  hive.useHiveSession.setState({ token: 'probe-token', account: B_ACCOUNT })
  keySession.setUnlockedE2eeKeys(null)
  dmStore.dmResetState()
  await dmService.initDmService()
  await dmStore.refreshDmStore()
  // B 未解锁：工具不得返回明文正文
  const lockedMessages = await registry.executeTool('dm_get_messages', { contactId: C_ID, limit: 10 })
  assert.equal(lockedMessages.ok, false)
  assert.equal(lockedMessages.error, 'E2EE_LOCKED')
  const lockedStatus = await registry.executeTool('dm_get_status', { messageId: secretId })
  assert.equal(lockedStatus.ok, false)
  assert.equal(lockedStatus.error, 'E2EE_LOCKED')
  // B 解锁后：工具/服务层/Store 均读不到 A 的任何数据（按 ownerAccountId 分库隔离）
  keySession.setUnlockedE2eeKeys({
    accountId: B_ID, kemSecretKey: keyB.kemSecretKey, signSecretKey: keyB.signSecretKey,
    publicKeyEnc: keyB.publicKeyEnc, publicKeySign: keyB.publicKeySign, keyFingerprint: keyB.keyFingerprint,
  })
  await dmStore.refreshDmStore()
  const bContacts = await dmContacts.listContacts()
  assert.equal(bContacts.some((c) => c.accountId === C_ID), false, 'B sees no A contact C')
  assert.deepEqual(bContacts, [], 'B contacts empty')
  assert.deepEqual(await dmService.listThreadSummaries(), [], 'B thread summaries empty')
  assert.deepEqual(await dmService.getMessages(C_ID), [], 'B no messages from A secret thread')
  assert.equal(await dmService.getUnreadTotal(), 0, 'B unread 0')
  const bListThreadsTool = JSON.parse((await registry.executeTool('dm_list_threads', {})).text)
  assert.deepEqual(bListThreadsTool.items, [], 'B tool list_threads empty')
  const bMessagesTool = JSON.parse((await registry.executeTool('dm_get_messages', { contactId: C_ID, limit: 10 })).text)
  assert.deepEqual(bMessagesTool.items, [], 'B tool dm_get_messages empty')
  assert.equal(JSON.stringify(bMessagesTool).includes('A secret to Carol'), false, 'no plaintext leak to B')
  const bContactsTool = JSON.parse((await registry.executeTool('contacts_list', {})).text)
  assert.equal(bContactsTool.items.some((c) => c.accountId === C_ID), false, 'contacts_list scoped to B')
  const bStatusTool = await registry.executeTool('dm_get_status', { messageId: secretId })
  assert.equal(bStatusTool.ok, false)
  assert.equal(bStatusTool.error, 'NOT_FOUND')
  const bStore = dmStore.useDmStore.getState()
  assert.deepEqual(bStore.contacts, [], 'store contacts empty for B')
  assert.deepEqual(bStore.threads, [], 'store threads empty for B')
  assert.equal(Object.values(bStore.messages).flat().some((m) => m.text === 'A secret to Carol'), false, 'store messages no leak')
  console.log('OK 13: P1-4 同一浏览器切换账号零泄漏 + 未解锁工具不返回正文')
}

// ---------------------------------------------------------------------------
// 14. P1-新A：failed/NO_ACK（对端已签 seq=1 sent、ack 丢失）后 delete/recall 被拒，链不分叉
// ---------------------------------------------------------------------------
{
  const realSetTimeout = globalThis.setTimeout
  let capturedAckTimer = null
  // 捕获 DM_ACK_TIMEOUT_MS 定时器（service 内 setTimeout(...) 后调用 .unref()）：不真实等 8s
  globalThis.setTimeout = (fn, delay, ...rest) => {
    if (delay === dmService.DM_ACK_TIMEOUT_MS) {
      capturedAckTimer = fn
      return { unref() {}, [Symbol.toPrimitive]() { return 0 } }
    }
    return realSetTimeout(fn, delay, ...rest)
  }
  try {
    loginAs(A_ACCOUNT, 'A')
    resetCurrentClient()
    relayMode = 'hold'
    relayQueue.length = 0
    relayFailTypes.clear()
    const sent = await dmService.sendTextMessage(B_ID, 'noack-collide-base')
    const noackId = sent.message.id
    assert.equal(sent.message.state, 'sending')
    assert.equal(relayQueue.length, 1, 'anchor queued while hold')
    // B 收到并签 seq=1 sent：把 anchor 投给 B（不投 ack 回 A）
    const anchorItem = relayQueue.shift()
    relayMode = 'auto'
    await deliverTo(anchorItem.frame, anchorItem.fromAccountId, anchorItem.toAccountId, anchorItem.createdAt)
    // B 回 ack 帧（die）→ 丢弃（ack 丢失），A 收不到 seq=1 sent
    const ackItem = relayQueue.shift()
    assert.ok(ackItem && ackItem.frame.type === 'dm.ack', 'B produced ack frame')
    // A 侧：anchor 已 delivered=true（relay 返回 delivered）但 ack 未回 → 触发 ack 超时 → failed/NO_ACK
    assert.equal((await dmService.getMessageStatus(noackId)).logs.find((l) => l.seq === 0).delivered, true, 'anchor delivered true')
    assert.ok(capturedAckTimer, 'ack timeout timer captured')
    capturedAckTimer()
    // 超时回调走 runSerial（异步）：轮询等待状态变为 failed/NO_ACK
    let aNoAck = null
    for (let i = 0; i < 80; i += 1) {
      aNoAck = (await dmService.getMessages(B_ID)).find((m) => m.id === noackId)
      if (aNoAck?.state === 'failed') break
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(aNoAck.state, 'failed', 'ack timeout → failed')
    assert.equal(aNoAck.failedReason, 'NO_ACK', 'failedReason NO_ACK')
    // A delete/recall 必须被拒 E_STATE（不得追加 seq=1 与 B 的 sent 碰撞）
    const expectState = (label) => (error) => {
      assert.equal(error.code, 'E_STATE', `${label} must reject with E_STATE`)
      return true
    }
    await assert.rejects(() => dmService.deleteMessage(noackId), expectState('NO_ACK delete'))
    await assert.rejects(() => dmService.recallMessage(noackId), expectState('NO_ACK recall'))
    await assert.rejects(() => dmService.editMessage(noackId, 'edited while noack'), expectState('NO_ACK edit'))
    const aStatus = await dmService.getMessageStatus(noackId)
    assert.deepEqual(aStatus.logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor'], 'A local chain still only 0:anchor (no seq=1 collision)')
    assert.equal(aStatus.message.state, 'failed', 'A message still failed/NO_ACK')
    // B 侧链仍 0:anchor,1:sent，文本保留
    loginAs(B_ACCOUNT, 'B')
    resetCurrentClient()
    const bNoAck = (await dmService.getMessageStatus(noackId))
    assert.deepEqual(bNoAck.logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor', '1:sent'], 'B chain 0:anchor,1:sent')
    assert.equal(bNoAck.chainValid, true)
    assert.equal((await dmService.getMessages(A_ID)).find((m) => m.id === noackId).text, 'noack-collide-base', 'B still shows original text')
    assert.equal(aStatus.logs.length, 1, 'A has no seq=1 log at all (no collision with B sent)')
    // 恢复 A：重试在线（delivered）→ 回到 sending；随后可正常操作
    loginAs(A_ACCOUNT, 'A')
    resetCurrentClient()
    relayMode = 'auto'
    relayQueue.length = 0
    const retry = await dmService.retryMessage(noackId)
    assert.equal(retry.message.state, 'sending', 'retry resends anchor → sending (ack pending)')
    await flushRelayQueue() // B 已存在同 messageId → 幂等回 ack
    loginAs(A_ACCOUNT, 'A')
    resetCurrentClient()
    await flushRelayQueue()
    const aAfter = (await dmService.getMessages(B_ID)).find((m) => m.id === noackId)
    assert.equal(aAfter.state, 'sent', 'ack after retry → sent')
    assert.deepEqual((await dmService.getMessageStatus(noackId)).logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor', '1:sent'])
    // 清理
    relayQueue.length = 0
    capturedAckTimer = null
    // P2-新F：anchor 已 delivered=true 但 failed（非 NO_ACK 原因）也须拒绝 delete/recall。
  // 用服务层同口径 helper 直接断言（白名单语义：仅 OFFLINE/DROPPED 且 anchor 未 delivered 允许）
  assert.equal(dmService.isFailedAckConfirmedUndelivered({ state: 'failed', failedReason: 'NO_ACK' }, false), false, 'NO_ACK is uncertain')
  assert.equal(dmService.isFailedAckConfirmedUndelivered({ state: 'failed', failedReason: 'DM_NETWORK' }, false), false, 'DM_NETWORK is uncertain')
  assert.equal(dmService.isFailedAckConfirmedUndelivered({ state: 'failed', failedReason: 'DROPPED' }, true), false, 'anchor delivered true overrides DROPPED')
  assert.equal(dmService.isFailedAckConfirmedUndelivered({ state: 'failed', failedReason: 'OFFLINE' }, true), false, 'anchor delivered true overrides OFFLINE')
  assert.equal(dmService.isFailedAckConfirmedUndelivered({ state: 'failed', failedReason: 'OFFLINE' }, false), true, 'OFFLINE + anchor not delivered allowed')
  assert.equal(dmService.isFailedAckConfirmedUndelivered({ state: 'failed', failedReason: 'DROPPED' }, false), true, 'DROPPED + anchor not delivered allowed')
  assert.equal(dmService.isFailedAckConfirmedUndelivered({ state: 'sent', failedReason: undefined }, false), false, 'non-failed not applicable')
  console.log('OK 14: P1-新A NO_ACK 后 delete/recall/edit 均拒 E_STATE，A 链 0:anchor，B 链 0:anchor,1:sent 不分叉')
  } finally {
    globalThis.setTimeout = realSetTimeout
    relayFailTypes.clear()
  }
}

// ---------------------------------------------------------------------------
// 15. P1-新B：续写日志按 seq 升序门控（乱序 flush 不丢更新/read 回执）
// ---------------------------------------------------------------------------
{
  // (1) 发送方：A 离线 edit(seq2) → 在线 edit(seq3，对端链停 seq1) → flush 按序只补 seq2，不丢 seq3
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  relayMode = 'auto'
  relayQueue.length = 0
  relayFailTypes.clear()
  const base = await dmService.sendTextMessage(B_ID, 'seqgap base')
  const baseId = base.message.id
  await flushRelayQueue()
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  await flushRelayQueue()
  assert.equal((await dmService.getMessages(B_ID)).find((m) => m.id === baseId).state, 'sent')
  // A 离线 edit → seq2 delivered:false
  relayMode = 'offline'
  await dmService.editMessage(baseId, 'offline edit')
  const st1 = await dmService.getMessageStatus(baseId)
  assert.equal(st1.logs.find((l) => l.seq === 2).delivered, false, 'seq2 edit delivered:false')
  // 精准复现复核 EXP：B 恢复在线后 A 再次在线 edit（seq3）。修复后 edit 内部按 seq 升序 flush：
  // 先发 seq2，再发 seq3（不得跳过 pending seq2 直接发 seq3 并标 delivered）。
  relayMode = 'auto'
  relayQueue.length = 0
  const editedOnline = await dmService.editMessage(baseId, 'online edit')
  assert.equal(editedOnline.message.text, 'online edit')
  assert.deepEqual(
    relayQueue.map((item) => `${item.frame.type}:${item.frame.log?.seq}`),
    ['dm.edit:2', 'dm.edit:3'],
    `online edit flushes seq2 before seq3: ${JSON.stringify(relayQueue.map((item) => `${item.frame.type}:${item.frame.log?.seq}`))}`
  )
  assert.deepEqual((await dmService.getMessageStatus(baseId)).logs.map((l) => `${l.seq}:d=${l.delivered}`), [
    '0:d=true', '1:d=true', '2:d=true', '3:d=true',
  ], 'both edits marked delivered only after sequential relay')
  await flushRelayQueue()
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  const bNow = (await dmService.getMessageStatus(baseId))
  assert.deepEqual(bNow.logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor', '1:sent', '2:edit', '3:edit'], 'B applied both edits in order')
  assert.equal(bNow.chainValid, true)
  assert.equal((await dmService.getMessages(A_ID)).find((m) => m.id === baseId).text, 'online edit', 'B text == A text (online edit)')
  // A 侧最终日志全 delivered
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  const aFinal = await dmService.getMessageStatus(baseId)
  assert.equal(aFinal.logs.every((l) => l.delivered === true), true, 'all A logs delivered after ordered flush')
  assert.equal(aFinal.chainValid, true)

  // (2) 发送方：A 离线 edit(seq2) → 在线 delete(seq3) → 按序 flush 后 B deleted（不丢 delete）
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  relayMode = 'auto'
  relayQueue.length = 0
  const base2 = await dmService.sendTextMessage(B_ID, 'seqgap base 2')
  const base2Id = base2.message.id
  await flushRelayQueue()
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  await flushRelayQueue()
  relayMode = 'offline'
  await dmService.editMessage(base2Id, 'offline edit 2')
  // 精准复现复核 EXP2：B 恢复在线后 A 在线 delete（seq3）。修复后 delete 内部按序先补发 seq2 再发 delete(3)。
  relayMode = 'auto'
  relayQueue.length = 0
  const delOnline = await dmService.deleteMessage(base2Id)
  assert.equal(delOnline.message.state, 'deleted')
  assert.deepEqual(
    relayQueue.map((item) => `${item.frame.type}:${item.frame.log?.seq}`),
    ['dm.edit:2', 'dm.delete:3'],
    `online delete flushes edit(2) before delete(3): ${JSON.stringify(relayQueue.map((item) => `${item.frame.type}:${item.frame.log?.seq}`))}`
  )
  const stDel = await dmService.getMessageStatus(base2Id)
  assert.equal(stDel.logs.find((l) => l.seq === 2).delivered, true, 'seq2 edit delivered before seq3 delete sent')
  assert.equal(stDel.logs.find((l) => l.seq === 3).delivered, true, 'seq3 delete delivered after ordered flush')
  await flushRelayQueue()
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  const bDelFinal = (await dmService.getMessageStatus(base2Id))
  assert.deepEqual(bDelFinal.logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor', '1:sent', '2:edit', '3:delete'], 'B applied edit then delete')
  assert.equal(bDelFinal.chainValid, true)
  const bDelMsg = (await dmService.getMessages(A_ID)).find((m) => m.id === base2Id)
  assert.equal(bDelMsg.state, 'deleted', 'B state deleted (delete not lost)')
  assert.equal(bDelMsg.text, undefined, 'B text cleared')
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  assert.equal((await dmService.getMessageStatus(base2Id)).logs.every((l) => l.delivered === true), true, 'all A logs delivered (edit+delete)')

  // (3) 接收方：B 收到消息但回 ack 的 relay 失败（in seq1 sent delivered:false）→ B markThreadRead
  //     不得先发 seq2 read；必须先补发 seq1 ack，再按序发 seq2 read；A 最终 state=read
  relayFailTypes.clear()
  relayFailTypes.add('dm.ack')
  relayQueue.length = 0
  const recvId = crypto.randomUUID()
  const atIso = new Date().toISOString()
  const recvEnv = await e2ee.encryptEnvelope('dm', keyB.publicKeyEnc, { kind: 'text', text: 'read-ack-fail' })
  const recvAnchor = e2ee.createSignedLogRecord(keyA.signSecretKey, {
    messageId: recvId,
    seq: 0,
    type: 'anchor',
    payload: { messageId: recvId, fromAccountId: A_ID, toAccountId: B_ID, messageType: 'text', createdAt: atIso, envelopeHash: e2ee.computeEnvelopeHash(recvEnv) },
    prevHash: '',
    signerAccountId: A_ID,
  })
  // A 先本地持有一条 out 消息（用于后续 A 侧状态断言）：直接让 A 通过 send 流程产生 message 记录不现实（消息 id 需一致），
  // 改为先让 A 向 B 发送并由 B 接收（但 ack relay 失败），A 侧保持 sending；随后 B markThreadRead。
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  await deliverTo(
    { v: 1, type: 'dm.message', messageId: recvId, fromAccountId: A_ID, toAccountId: B_ID, createdAt: atIso, envelope: recvEnv, log: recvAnchor },
    A_ID, B_ID
  )
  // B 收到后回 ack：relayFailTypes 使 dm.ack 投递失败 → B in seq1 sent delivered:false
  const bAfterRecv = await dmService.getMessageStatus(recvId)
  assert.deepEqual(bAfterRecv.logs.map((l) => `${l.seq}:${l.type}:d=${l.delivered}`), [
    '0:anchor:d=true', '1:sent:d=false',
  ], 'B sent ack delivered:false on ack relay failure')
  // 解除 ack 失败；B markThreadRead：先补发 seq1 sent ack，再发 seq2 read
  relayFailTypes.clear()
  relayQueue.length = 0
  relayMode = 'auto'
  const expectedMarkCount = await (async () => {
    let n = 0
    for (const m of await dmService.getMessages(A_ID)) {
      if (m.direction !== 'in') continue
      if (m.state === 'deleted' || m.state === 'recalled' || m.state === 'failed' || m.state === 'sending') continue
      const st = await dmService.getMessageStatus(m.id)
      if (!st.logs.some((l) => l.type === 'read')) n += 1
    }
    return n
  })()
  const mark = await dmService.markThreadRead(A_ID)
  assert.equal(mark.ok, true)
  assert.equal(mark.count, expectedMarkCount, `markThreadRead appends read for every in-message lacking read (${expectedMarkCount})`)
  const bAfterMark = await dmService.getMessageStatus(recvId)
  assert.deepEqual(bAfterMark.logs.map((l) => `${l.seq}:${l.type}:d=${l.delivered}`), [
    '0:anchor:d=true', '1:sent:d=true', '2:read:d=true',
  ], 'B flushed sent ack before read (both delivered, in seq order)')
  // 队列中帧顺序：先 dm.ack(seq1)，再 dm.read(seq2)
  const orderTypes = relayQueue.filter((item) => item.frame.messageId === recvId).map((item) => `${item.frame.type}:${item.frame.log?.seq}`)
  assert.deepEqual(orderTypes, ['dm.ack:1', 'dm.read:2'], `B sent ack before read: ${JSON.stringify(orderTypes)}`)
  // 投递到 A（A 需有该 out 消息记录）：用 A 的真实 send 流程重建更麻烦——这里直接验证投递顺序在 A 侧可被应用：
  // 让 A 以同一 messageId/envelope 拥有 out 消息：通过 A 接收 dm.ack/read 前先手动经 handleDmRelayEvent 不应失败；
  // 简化：把 dm.ack+dm.read 依次投给 A，A 无该消息会报 MESSAGE_NOT_FOUND，所以先写入 A 侧消息通过 A 自己发送更可靠。
  // → 改走真实发送路径见下方 (3b)
  relayQueue.length = 0

  // (3b) 端到端真实路径：A send → B 在线收但 ack 失败 → B markThreadRead → A 最终 read
  relayFailTypes.clear()
  relayFailTypes.add('dm.ack')
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  relayMode = 'auto'
  relayQueue.length = 0
  const realSend = await dmService.sendTextMessage(B_ID, 'read-ack-fail-real')
  const realId = realSend.message.id
  assert.equal(realSend.message.state, 'sending')
  // 投递 anchor 给 B（B 处理时会尝试回 ack，但 ack relay 失败）
  await flushRelayQueue() // B 收到；其 ack 帧因 relayFailTypes 未入队（delivered:false）
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  const bRealBefore = await dmService.getMessageStatus(realId)
  assert.deepEqual(bRealBefore.logs.map((l) => `${l.seq}:${l.type}:d=${l.delivered}`), [
    '0:anchor:d=true', '1:sent:d=false',
  ], 'B ack failed (delivered:false)')
  // B 解锁后正常 markThreadRead（B 已解锁）：补发 seq1 ack + seq2 read
  relayFailTypes.clear()
  relayQueue.length = 0
  const realMark = await dmService.markThreadRead(A_ID)
  // 该 realId 是本轮唯一新增消息（此前消息均已 read），精确为 1
  assert.equal(realMark.count, 1, `real markThreadRead exact count (${realMark.count})`)
  const bRealAfter = await dmService.getMessageStatus(realId)
  assert.equal(bRealAfter.logs.every((l) => l.delivered === true), true, 'B all logs delivered after ordered markThreadRead')
  assert.deepEqual(
    relayQueue.filter((item) => item.frame.messageId === realId).map((item) => `${item.frame.type}:${item.frame.log?.seq}`),
    ['dm.ack:1', 'dm.read:2'],
    `B real ordered frames: ${JSON.stringify(relayQueue.map((item) => `${item.frame.type}:${item.frame.messageId}:${item.frame.log?.seq}`))}`
  )
  // 投递给 A（按队列顺序）：A 应得到 sent → read
  await flushRelayQueue()
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  const aReal = (await dmService.getMessages(B_ID)).find((m) => m.id === realId)
  assert.equal(aReal.state, 'read', 'A state read (sent ack + read applied in order)')
  const aRealStatus = await dmService.getMessageStatus(realId)
  assert.deepEqual(aRealStatus.logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor', '1:sent', '2:read'], 'A chain complete')
  assert.equal(aRealStatus.chainValid, true)
  // (4) 按序门控：flush 中第一条 pending 的 relay 失败 → 后续 pending 不得越过它发送（保持 delivered:false）
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  relayMode = 'auto'
  relayQueue.length = 0
  relayFailTypes.clear()
  const gateBase = await dmService.sendTextMessage(B_ID, 'seq-gate-base')
  const gateId = gateBase.message.id
  await flushRelayQueue()
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  await flushRelayQueue()
  relayMode = 'offline'
  await dmService.editMessage(gateId, 'gate edit 1')
  await dmService.editMessage(gateId, 'gate edit 2')
  const gateBefore = await dmService.getMessageStatus(gateId)
  assert.deepEqual(gateBefore.logs.map((l) => `${l.seq}:d=${l.delivered}`), [
    '0:d=true', '1:d=true', '2:d=false', '3:d=false',
  ], 'two pending edits queued offline')
  // 只有 seq2 的 edit 帧被拒绝（按 sign 拒绝：relay 收到 seq2 → delivered:false，seq3 若被发送 → delivered:true 入队）
  relayMode = 'auto'
  relayQueue.length = 0
  relayFailTypes.clear()
  const realFetchNow = globalThis.fetch
  let rejectSeq2 = true
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/api/chat/dm/relay')) {
      const body = init.body ? JSON.parse(init.body) : {}
      if (rejectSeq2 && body.frame?.log?.seq === 2) {
        return jsonResponse(200, { delivered: false, online: true, reason: 'DROPPED' })
      }
    }
    return realFetchNow(url, init)
  }
  const flushRes = await dmService.flushPendingStatusLogs()
  rejectSeq2 = false
  globalThis.fetch = realFetchNow
  assert.equal(flushRes.delivered, 0, 'blocked flush delivers nothing when first pending fails')
  assert.equal(relayQueue.length, 0, 'no frame delivered/accepted after blocked first pending (seq3 not sent past failed seq2)')
  const gateMid = await dmService.getMessageStatus(gateId)
  assert.deepEqual(gateMid.logs.map((l) => `${l.seq}:d=${l.delivered}`), [
    '0:d=true', '1:d=true', '2:d=false', '3:d=false',
  ], 'seq3 NOT sent/marked while seq2 still pending (strict seq gate)')
  // 恢复 relay：flush 依次送达 seq2、seq3
  relayFailTypes.clear()
  relayQueue.length = 0
  await dmService.flushPendingStatusLogs()
  assert.deepEqual(relayQueue.map((item) => `${item.frame.type}:${item.frame.log?.seq}`), ['dm.edit:2', 'dm.edit:3'], 'flush sends both in order once relay recovers')
  await flushRelayQueue()
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  const bGate = await dmService.getMessageStatus(gateId)
  assert.deepEqual(bGate.logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor', '1:sent', '2:edit', '3:edit'], 'B applied both after recovery')
  assert.equal(bGate.chainValid, true)
  assert.equal((await dmService.getMessages(A_ID)).find((m) => m.id === gateId).text, 'gate edit 2', 'B text final == gate edit 2')
  // (5) P2-新B：非 failed 消息仍有未送达日志，retry 时 relay 不可达 → pendingDelivery:true 透传到工具结果
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  relayMode = 'offline'
  relayQueue.length = 0
  const pdBase = await dmService.sendTextMessage(B_ID, 'pending-delivery-base')
  const pdId = pdBase.message.id
  // 恢复在线投递 anchor 并 ack（让消息 state=sent），再离线 edit 使其有 pending 日志
  relayMode = 'auto'
  relayQueue.length = 0
  // 重新发送 retry 以投递（offline 下发的 anchor 已 failed）
  await dmService.retryMessage(pdId)
  await flushRelayQueue()
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  await flushRelayQueue()
  assert.equal((await dmService.getMessages(B_ID)).find((m) => m.id === pdId).state, 'sent')
  relayMode = 'offline'
  await dmService.editMessage(pdId, 'pending-delivery-edited')
  // 离线 retry：状态不变（sent），仍有未送达 → ok:false + pendingDelivery:true + reason WAITING_DELIVERY
  const pdRetry = await dmService.retryMessage(pdId)
  assert.equal(pdRetry.ok, false)
  assert.equal(pdRetry.reason, 'WAITING_DELIVERY')
  assert.equal(pdRetry.pendingDelivery, true, 'retryMessage reports pendingDelivery')
  const pdTool = JSON.parse((await registry.executeTool('dm_retry_message', { messageId: pdId })).text)
  assert.equal(pdTool.ok, true, 'tool pendingDelivery is not a failure (ok:true)')
  assert.equal(pdTool.pendingDelivery, true, 'tool passes pendingDelivery through')
  assert.equal(pdTool.reason, 'WAITING_DELIVERY')
  assert.equal(pdTool.error, undefined)
  // 上线后自动/手动 flush 送达
  relayMode = 'auto'
  relayQueue.length = 0
  await dmService.flushPendingStatusLogs()
  await flushRelayQueue()
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  const bPd = (await dmService.getMessages(A_ID)).find((m) => m.id === pdId)
  assert.equal(bPd.text, 'pending-delivery-edited', 'B gets edit after flush')
  relayFailTypes.clear()
  console.log('OK 15: P1-新B 按序 flush（离线 edit→在线 edit/delete 不丢更新；ack 失败后 markThreadRead 先 ack 后 read，A 变 read；失败门控不越序；P2-新B pendingDelivery 透传）')
}

// ---------------------------------------------------------------------------
// 16. P1-新A-残留：failed/DM_NETWORK（响应丢失但 B 已签 sent）后 delete/recall 被拒；OFFLINE/DROPPED 不误伤
// ---------------------------------------------------------------------------
{
  // (1) 服务端已受理并投递给 B（B 签 seq=1 sent），但 A 的 HTTP 响应丢失 → A failed/DM_NETWORK + anchor.delivered=false
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  relayMode = 'lost-response'
  relayQueue.length = 0
  relayFailTypes.clear()
  const lostRes = await dmService.sendTextMessage(B_ID, 'lost-response-fork')
  assert.equal(lostRes.ok, false, 'lost response → send not acked')
  assert.equal(lostRes.message.state, 'failed', 'state failed on network error')
  assert.equal(lostRes.message.failedReason, 'DM_NETWORK', 'failedReason DM_NETWORK')
  const lostId = lostRes.message.id
  // anchor.delivered 仍 false（客户端没拿到 delivered 响应）
  const aLostStatus = await dmService.getMessageStatus(lostId)
  assert.deepEqual(aLostStatus.logs.map((l) => `${l.seq}:${l.type}:d=${l.delivered}`), ['0:anchor:d=false'], 'A anchor delivered false on lost response')
  assert.equal(relayQueue.length, 1, 'server accepted frame and queued to B')
  // 投递到 B（只投 anchor；B 回 ack 留在队列但绝不投回 A，模拟 ack 丢失/响应丢失）
  const lostAnchorItem = relayQueue.shift()
  relayMode = 'auto'
  await deliverTo(lostAnchorItem.frame, lostAnchorItem.fromAccountId, lostAnchorItem.toAccountId, lostAnchorItem.createdAt)
  relayQueue.length = 0
  loginAs(B_ACCOUNT, 'B')
  resetCurrentClient()
  const bLost = await dmService.getMessageStatus(lostId)
  assert.deepEqual(bLost.logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor', '1:sent'], 'B received and signed seq=1 sent')
  assert.equal(bLost.chainValid, true)
  assert.equal((await dmService.getMessages(A_ID)).find((m) => m.id === lostId).text, 'lost-response-fork', 'B shows plaintext')
  // A delete/recall/edit 全部被拒 E_STATE
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  const expectState = (label) => (error) => {
    assert.equal(error.code, 'E_STATE', `${label} must reject with E_STATE`)
    return true
  }
  await assert.rejects(() => dmService.deleteMessage(lostId), expectState('DM_NETWORK delete'))
  await assert.rejects(() => dmService.recallMessage(lostId), expectState('DM_NETWORK recall'))
  await assert.rejects(() => dmService.editMessage(lostId, 'x'), expectState('DM_NETWORK edit'))
  const aAfter = await dmService.getMessageStatus(lostId)
  assert.deepEqual(aAfter.logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor'], 'A chain stays 0:anchor (no seq=1 delete collision)')
  // 工具层同样拒绝
  const toolDelete = await registry.executeTool('dm_delete_message', { messageId: lostId })
  assert.equal(toolDelete.ok, false)
  assert.equal(toolDelete.error, 'E_STATE')
  const toolRecall = await registry.executeTool('dm_recall_message', { messageId: lostId })
  assert.equal(toolRecall.ok, false)
  assert.equal(toolRecall.error, 'E_STATE')
  // 重试在线 → 收到 B 的 ack → sent（链与 B 一致）
  relayMode = 'auto'
  relayQueue.length = 0
  await dmService.retryMessage(lostId)
  await flushRelayQueue()
  loginAs(A_ACCOUNT, 'A')
  resetCurrentClient()
  await flushRelayQueue()
  assert.equal((await dmService.getMessages(B_ID)).find((m) => m.id === lostId).state, 'sent', 'retry acks and recovers')
  assert.deepEqual((await dmService.getMessageStatus(lostId)).logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor', '1:sent'])

  // (2) OFFLINE / DROPPED 明确未投递 → delete/recall 仍允许（不误伤）
  relayMode = 'offline'
  relayQueue.length = 0
  const offRes = await dmService.sendTextMessage(B_ID, 'offline-deletable')
  assert.equal(offRes.message.state, 'failed')
  assert.equal(offRes.message.failedReason, 'OFFLINE')
  const offId = offRes.message.id
  const offDel = await dmService.deleteMessage(offId)
  assert.equal(offDel.ok, true, 'OFFLINE failed message can be deleted')
  assert.equal(offDel.message.state, 'deleted')
  assert.deepEqual((await dmService.getMessageStatus(offId)).logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor', '1:delete'], 'OFFLINE delete appends seq=1 without peer collision')

  relayMode = 'dropped'
  relayQueue.length = 0
  const dropRes = await dmService.sendTextMessage(B_ID, 'dropped-recallable')
  assert.equal(dropRes.message.state, 'failed')
  assert.equal(dropRes.message.failedReason, 'DROPPED')
  const dropId = dropRes.message.id
  const dropRecall = await dmService.recallMessage(dropId)
  assert.equal(dropRecall.ok, true, 'DROPPED failed message can be recalled')
  assert.equal(dropRecall.message.state, 'recalled')
  assert.deepEqual((await dmService.getMessageStatus(dropId)).logs.map((l) => `${l.seq}:${l.type}`), ['0:anchor', '1:recall'], 'DROPPED recall appends seq=1')
  // 但 edit 仍拒绝（failed 不可编辑）
  relayMode = 'offline'
  const offRes2 = await dmService.sendTextMessage(B_ID, 'offline-no-edit')
  await assert.rejects(() => dmService.editMessage(offRes2.message.id, 'x'), (error) => error.code === 'E_STATE')
  relayMode = 'auto'
  relayQueue.length = 0
  relayFailTypes.clear()
  console.log('OK 16: P1-新A-残留 DM_NETWORK（响应丢失/B 已签 sent）删改撤全拒、链不分叉；OFFLINE/DROPPED 仍可删/撤；retry 恢复 sent')
}

// ---------------------------------------------------------------------------
// 清理
// ---------------------------------------------------------------------------
globalThis.fetch = baseFetch
dmService.stopDmService()
console.log('PROBE PASS: dm service (contacts/QR/online/offline/retry/edit/delete/recall/tamper/miniapp/locked-inbox/tools/SSE/clamp/trade-sync/sending-reject/status-flush/owner-isolation/noack-reject/ordered-flush/network-fail-reject)')
