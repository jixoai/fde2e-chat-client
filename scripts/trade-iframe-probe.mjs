/**
 * iframe 桥自测（Node + vm 运行注入 runtime 源码，无需浏览器/后台进程）：
 *   node scripts/trade-iframe-probe.mjs
 * 验证：
 * - 注入 runtime 暴露 window.FDE2E_WEBMCP.listTools()/call(name,args)；
 * - iframe 的 FDE2E_WEBMCP.call 经 fde2e:miniapp:webmcp + postMessage 到达宿主，调用同一注册表
 *   （自定义 probe 工具 + 真实 trade_request_set_password 工具）；
 * - 未知工具返回稳定错误码 UNKNOWN_TOOL；超限参数返回 HTML_APP_TOO_LARGE；
 * - 事件投递 fde2e:miniapp:event 到达页面（window message 与 FDE2E_APP.onEvent）；
 * - 未打开小程序时调用返回 HTML_APP_UNAVAILABLE。
 */
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'trade-iframe-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })
const entry = path.join(root, 'scripts', '__iframe-probe-entry.ts')
writeFileSync(
  entry,
  `export * as runtime from '../src/services/miniapp/runtime.js'
export * as host from '../src/services/miniapp/host.js'
export * as registry from '../src/services/webmcp/registry.js'
export * as tradeStore from '../src/services/trade/store.js'
export * as tradeTools from '../src/services/trade/tools.js'
export * as someevents from '../src/services/events/someevents.js'
export * as chatStore from '../src/services/chat/store.js'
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

// 浏览器环境垫片：host.ts 在模块加载时给 window 挂 message 监听
const hostListeners = new Map()
const hostWindow = {
  addEventListener(type, fn) {
    const list = hostListeners.get(type) ?? []
    list.push(fn)
    hostListeners.set(type, list)
  },
  removeEventListener(type, fn) {
    const list = hostListeners.get(type) ?? []
    hostListeners.set(type, list.filter((item) => item !== fn))
  },
  dispatchEvent(event) {
    for (const fn of hostListeners.get(event.type) ?? []) {
      fn(event)
    }
    return true
  },
}
hostWindow.location = { origin: 'https://chat.test', href: 'https://chat.test/' }
globalThis.window = hostWindow
globalThis.__HIVE_API_ORIGIN__ = 'https://hive.test'
const storage = new Map()
globalThis.localStorage = {
  getItem: (k) => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: (k) => storage.delete(k),
  clear: () => storage.clear(),
}

const mod = await import(pathToFileURL(path.join(outDir, 'scripts', '__iframe-probe-entry.js')).href)
const { runtime, host, registry, tradeStore } = mod
void mod.someevents
rmSync(entry, { force: true })
process.on('exit', () => {
  rmSync(outDir, { recursive: true, force: true })
  rmSync(entry, { force: true })
})

// 注册一个探针工具 + trade 工具已随模块加载注册
let echoArgs = null
registry.registerTool({
  name: 'probe_echo',
  description: 'echo test tool',
  inputSchema: { type: 'object', properties: { value: {} } },
  // custom 工具默认 iframeCallable=false；探针显式允许以验证 iframe 通道
  iframeCallable: true,
  execute: (args) => {
    echoArgs = args
    return { echoed: args.value, from: 'host-registry' }
  },
})

// 在 vm 中运行 iframe runtime
const iframeListeners = new Map()
const dispatchedEvents = []
const iframeWindow = {
  parent: null,
  addEventListener(type, fn) {
    const list = iframeListeners.get(type) ?? []
    list.push(fn)
    iframeListeners.set(type, list)
  },
  removeEventListener(type, fn) {
    const list = iframeListeners.get(type) ?? []
    iframeListeners.set(type, list.filter((item) => item !== fn))
  },
  dispatchEvent(event) {
    dispatchedEvents.push(event)
    for (const fn of iframeListeners.get(event.type) ?? []) {
      fn(event)
    }
    return true
  },
  setTimeout,
  clearTimeout,
  setInterval: () => 0,
  clearInterval() {},
  TextEncoder,
  MessageEvent,
  CustomEvent,
  Error,
  Promise,
  JSON,
  Date,
  Math,
  Object,
  Array,
  String,
  Number,
  isFinite,
  parseInt,
  encodeURIComponent,
  decodeURIComponent,
  POST_MESSAGE_NOOP: undefined,
}
iframeWindow.window = iframeWindow
iframeWindow.self = iframeWindow

// 宿主 frame 对象：宿主 postToFrame 调它的 postMessage → 投递到 iframe 的 message 事件，
// 事件 source 为 iframe 视角的 parent（按浏览器语义）。
const makeMessageEvent = (source, data) => ({ type: 'message', source, data })
const frameBridgeWindow = {
  postMessage(message) {
    iframeWindow.dispatchEvent(makeMessageEvent(iframeWindow.parent, message))
  },
}
// iframe 视角的 parent：runtime post() 调 window.parent.postMessage → 投递到宿主 message 事件，
// 事件 source 为宿主视角下的 frameWindow（frameBridgeWindow）。
iframeWindow.parent = {
  postMessage(message) {
    hostWindow.dispatchEvent(makeMessageEvent(frameBridgeWindow, message))
  },
}

const iframeDocument = {
  readyState: 'complete',
  title: 'Probe Page',
  body: { innerText: '', textContent: '' },
  documentElement: { scrollHeight: 100, scrollWidth: 100 },
  addEventListener() {},
  querySelectorAll: () => [],
  querySelector: () => null,
  activeElement: null,
  createEvent() {
    return { initCustomEvent() {} }
  },
}
const sandbox = {
  window: iframeWindow,
  self: iframeWindow,
  parent: iframeWindow.parent,
  document: iframeDocument,
  setTimeout,
  clearTimeout,
  setInterval: () => 0,
  clearInterval() {},
  TextEncoder,
  TextDecoder,
  MessageEvent,
  CustomEvent,
  Error,
  Promise,
  JSON,
  Date,
  Math,
  Object,
  Array,
  String,
  Number,
  isFinite,
  parseInt,
  encodeURIComponent,
  decodeURIComponent,
  console,
  Event: class Event {},
  KeyboardEvent: class KeyboardEvent {},
  MouseEvent: class MouseEvent {},
  PointerEvent: class PointerEvent {},
  InputEvent: class InputEvent {},
}
iframeWindow.document = iframeDocument

vm.runInNewContext(runtime.MINIAPP_RUNTIME_SOURCE, sandbox, { filename: 'miniapp-runtime.js' })

// FDE2E_WEBMCP 已注入
assert.equal(typeof iframeWindow.FDE2E_WEBMCP?.call, 'function')
assert.equal(typeof iframeWindow.FDE2E_WEBMCP?.listTools, 'function')

// 多实例：在当前活跃会话中运行一个 html-probe 实例（instanceId = `${session}::${appId}`）
// 会话必须存在于 chat store（P1-4 显式 sessionId 校验）；探针无 IndexedDB，直接注入内存会话摘要
const { chatStore } = mod
const seedSessions = (ids) => {
  chatStore.useChatStore.setState({
    ready: true,
    sessions: ids.map((id) => ({ id, title: id, createdAt: Date.now(), updatedAt: Date.now() })),
  })
}
seedSessions(['session-probe', 'session-limit'])
host.setActiveMiniAppSession('session-probe')
const probeRecord = {
  id: 'html-probe',
  name: 'probe',
  html: '',
  injectedHtml: '',
  originalHash: 'h',
  injectedHash: 'h',
  runtimeVersion: 2,
  originalBytes: 1,
  createdAt: 0,
  updatedAt: 0,
}
const runResult = await host.runMiniAppInSession('html-probe', 'session-probe', { record: probeRecord })
assert.equal(runResult.ok, true, JSON.stringify(runResult))
const probeInstanceId = runResult.instanceId
host.attachMiniAppFrame(probeInstanceId, { contentWindow: frameBridgeWindow })
host.markMiniAppLoaded(probeInstanceId)

// 1. listTools 经宿主注册表
const toolsList = await Promise.race([
  iframeWindow.FDE2E_WEBMCP.listTools(),
  new Promise((_, rej) => setTimeout(() => rej(new Error('listTools timeout')), 2000)),
])
assert.ok(Array.isArray(toolsList))
assert.ok(toolsList.some((t) => t.name === 'probe_echo'))
assert.ok(toolsList.some((t) => t.name === 'trade_initiate_transfer'))
assert.ok(toolsList.some((t) => t.name === 'someevents_sub'))

// 2. call 到达宿主注册表（自定义工具）
const echoResult = await iframeWindow.FDE2E_WEBMCP.call('probe_echo', { value: 42 })
assert.deepEqual(echoResult, { echoed: 42, from: 'host-registry' })
assert.deepEqual(JSON.parse(JSON.stringify(echoArgs)), { value: 42 })

// 3. call 真实 trade 工具（trade_request_set_password 仅打开对话框）
const pwResult = await iframeWindow.FDE2E_WEBMCP.call('trade_request_set_password', {})
assert.equal(pwResult.dialogOpened, true)
assert.equal(tradeStore.useTradeStore.getState().passwordDialog?.mode, 'set')

// 4. 未知工具稳定错误码
await assert.rejects(
  () => iframeWindow.FDE2E_WEBMCP.call('not_a_tool', {}),
  /UNKNOWN_TOOL/
)

// 5. 超限参数被拒（runtime 侧或宿主侧）
await assert.rejects(
  () => iframeWindow.FDE2E_WEBMCP.call('probe_echo', { value: 'x'.repeat(40000) }),
  /HTML_APP_TOO_LARGE/
)

// 6. 事件投递：fde2e:miniapp:event 到达页面
let onEventDetail = null
iframeWindow.FDE2E_APP = { onEvent: (detail) => { onEventDetail = detail } }
const delivered = host.deliverMiniAppEvent({ from: 'miniapp:html-probe', topic: 'product:p1:orders', data: { type: 'order.paid', orderId: 'o1' }, seq: 7 })
assert.equal(delivered, true)
await new Promise((r) => setTimeout(r, 10))
const msgEvent = dispatchedEvents.find((e) => e.type === 'fde2e:miniapp:event')
assert.ok(msgEvent, 'MessageEvent dispatched')
assert.deepEqual(JSON.parse(JSON.stringify(msgEvent.data)), {
  type: 'fde2e:miniapp:event',
  topic: 'product:p1:orders',
  data: { type: 'order.paid', orderId: 'o1' },
  seq: 7,
  from: 'miniapp:html-probe',
})
assert.deepEqual(JSON.parse(JSON.stringify(onEventDetail)), {
  type: 'fde2e:miniapp:event',
  topic: 'product:p1:orders',
  data: { type: 'order.paid', orderId: 'o1' },
  seq: 7,
  from: 'miniapp:html-probe',
})

// 7. 停止实例后（残留 iframe 仍在）宿主拒绝调用：返回 HTML_APP_UNAVAILABLE
host.stopMiniAppInstance(probeInstanceId)
const closedResult = await iframeWindow.FDE2E_WEBMCP.call('probe_echo', { value: 1 }).then(
  () => ({ ok: true }),
  (error) => ({ ok: false, message: String(error.message) })
)
assert.equal(closedResult.ok, false)
assert.match(closedResult.message, /HTML_APP_UNAVAILABLE/)
assert.equal(host.getSessionRunningCount('session-probe'), 0, 'stopped instance removed')

// 8. 每会话上限 4 + 幂等
host.setActiveMiniAppSession('session-limit')
const makeRecord = (id) => ({ id, name: id, html: '', injectedHtml: '', originalHash: id, injectedHash: id, runtimeVersion: 2, originalBytes: 1, createdAt: 0, updatedAt: 0 })
const ids = []
for (let i = 1; i <= 4; i += 1) {
  const r = await host.runMiniAppInSession(`app-${i}`, 'session-limit', { record: makeRecord(`app-${i}`) })
  assert.equal(r.ok, true, JSON.stringify(r))
  ids.push(r.instanceId)
}
const again = await host.runMiniAppInSession('app-1', 'session-limit', { record: makeRecord('app-1') })
assert.equal(again.ok, true)
assert.equal(again.instanceId, ids[0], 'same app in same session is idempotent')
const fifth = await host.runMiniAppInSession('app-5', 'session-limit', { record: makeRecord('app-5') })
assert.equal(fifth.ok, false)
assert.equal(fifth.code, 'MINIAPP_LIMIT_REACHED')
assert.match(fifth.message, /4/)
assert.equal(host.getSessionRunningCount('session-limit'), 4)
host.stopMiniAppInSession('app-2', 'session-limit')
assert.equal(host.getSessionRunningCount('session-limit'), 3)
const afterStop = await host.runMiniAppInSession('app-5', 'session-limit', { record: makeRecord('app-5') })
assert.equal(afterStop.ok, true, 'slot freed after stop')
assert.equal(host.getSessionRunningCount('session-limit'), 4)
const stoppedAll = host.stopAllMiniAppsInSession('session-limit')
assert.equal(stoppedAll, 4)
assert.equal(host.getRunningInstances('session-limit').length, 0)

// 9. P0-1：iframe 不可调 miniapp_* / session_* / someevents_publish（FORBIDDEN），也不在 listTools 可见；
//    AI 路径 executeTool 仍可调 miniapp_list
{
  // 重新跑一个实例用于 iframe 权限测试
  host.setActiveMiniAppSession('session-probe')
  const r2 = await host.runMiniAppInSession('html-probe', 'session-probe', { record: probeRecord })
  assert.equal(r2.ok, true, JSON.stringify(r2))
  host.attachMiniAppFrame(r2.instanceId, { contentWindow: frameBridgeWindow })
  host.markMiniAppLoaded(r2.instanceId)

  const iframeTools = await iframeWindow.FDE2E_WEBMCP.listTools()
  assert.ok(iframeTools.some((t) => t.name === 'trade_initiate_transfer'), 'trade_* visible to iframe')
  assert.ok(iframeTools.some((t) => t.name === 'someevents_sub'), 'someevents_sub visible to iframe')
  assert.ok(iframeTools.every((t) => t.iframeCallable === true), 'only iframeCallable tools returned')
  for (const hidden of ['miniapp_list', 'miniapp_delete', 'miniapp_get', 'miniapp_create', 'miniapp_update', 'miniapp_run', 'miniapp_stop', 'miniapp_list_running', 'session_list', 'session_send_message', 'session_stop', 'session_set_background', 'someevents_publish']) {
    assert.ok(!iframeTools.some((t) => t.name === hidden), `${hidden} must not be visible to iframe`)
  }
  // 通过 fde2e:miniapp:webmcp 直接调用被拒
  const callRaw = (name, args = {}) => new Promise((resolve) => {
    const requestId = `forbid-${name}-${Date.now().toString(36)}`
    const listen = (event) => {
      if (event.data && event.data.type === 'fde2e:miniapp:webmcp-result' && event.data.requestId === requestId) {
        iframeWindow.removeEventListener('message', listen)
        resolve(event.data)
      }
    }
    iframeWindow.addEventListener('message', listen)
    iframeWindow.parent.postMessage({ type: 'fde2e:miniapp:webmcp', requestId, op: 'call', name, args }, '*')
    setTimeout(() => resolve({ timeout: true, requestId }), 2000)
  })
  for (const name of ['miniapp_list', 'miniapp_delete', 'miniapp_get', 'session_list', 'session_send_message', 'session_set_background', 'someevents_publish']) {
    const res = await callRaw(name, { id: 'x' })
    assert.equal(res.timeout, undefined, `no timeout for ${name}`)
    assert.equal(res.ok, false, `${name} rejected for iframe: ${JSON.stringify(res)}`)
    assert.equal(res.error, 'FORBIDDEN', `${name} -> FORBIDDEN, got ${res.error}`)
  }
  // 数据未变：AI 路径 executeTool 可调 miniapp_list（不受 iframe 权限限制；无 IndexedDB 时可能业务失败但绝不是 FORBIDDEN）
  const aiOutcome = await registry.executeTool('miniapp_list', {})
  assert.notEqual(aiOutcome.error, 'FORBIDDEN', 'AI path is not subject to iframe whitelist')
  // session_list 同样 AI 可调
  const sessionOutcome = await registry.executeTool('session_list', {})
  assert.notEqual(sessionOutcome.error, 'FORBIDDEN', 'AI path can call session_list')
  // iframe 可调 someevents_sub 仍成功（白名单内）
  const subRes = await callRaw('someevents_sub', { topic: 'x:y', from: 'session:probe' })
  // 由于无后端会失败为 E_EVENTS_REQUEST，但绝不能是 FORBIDDEN
  assert.notEqual(subRes.error, 'FORBIDDEN', 'someevents_sub still callable from iframe')
  host.stopMiniAppInstance(r2.instanceId)
}

// 10. P1-2：双实例 pending 结果隔离（B 伪造同 requestId result 不得 resolve A 的 pending）
{
  host.setActiveMiniAppSession('session-limit')
  const frameA = { posted: [], postMessage(msg) { frameA.posted.push(msg) } }
  const frameB = { posted: [], postMessage(msg) { frameB.posted.push(msg) } }
  seedSessions(['session-limit', 'session-iso'])
  const aRes = await host.runMiniAppInSession('iso-a', 'session-iso', { record: { id: 'iso-a', name: 'a', html: '', injectedHtml: '', originalHash: 'ia', injectedHash: 'ia', runtimeVersion: 2, originalBytes: 1, createdAt: 0, updatedAt: 0 } })
  assert.equal(aRes.ok, true, JSON.stringify(aRes))
  const bRes = await host.runMiniAppInSession('iso-b', 'session-iso', { record: { id: 'iso-b', name: 'b', html: '', injectedHtml: '', originalHash: 'ib', injectedHash: 'ib', runtimeVersion: 2, originalBytes: 1, createdAt: 0, updatedAt: 0 } })
  assert.equal(bRes.ok, true, JSON.stringify(bRes))
  host.attachMiniAppFrame(aRes.instanceId, { contentWindow: frameA })
  host.attachMiniAppFrame(bRes.instanceId, { contentWindow: frameB })
  const pending = host.requestMiniAppTool('html_snapshot', {}, { instanceId: aRes.instanceId })
  assert.equal(frameA.posted.length, 1, 'request sent to instance A iframe')
  const reqId = frameA.posted[0].requestId
  // B 伪造 A 的 requestId 结果 → 被忽略
  hostWindow.dispatchEvent({ type: 'message', source: frameB, data: { type: 'fde2e:miniapp:result', requestId: reqId, ok: true, result: { forged: true } } })
  await new Promise((r) => setTimeout(r, 20))
  let settled = false
  pending.then(() => { settled = true }, () => { settled = true })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(settled, false, 'forged result from B must not settle A pending')
  // A 的真实结果才生效
  hostWindow.dispatchEvent({ type: 'message', source: frameA, data: { type: 'fde2e:miniapp:result', requestId: reqId, ok: true, result: { real: true } } })
  const real = await pending
  assert.deepEqual(real, { real: true })
  host.stopAllMiniAppsInSession('session-iso')
}

console.log('PROBE PASS: iframe FDE2E_WEBMCP listTools/call + 权限白名单 + 事件投递 + 关闭拒绝 + 上限/幂等 + 双实例结果隔离 ok')
