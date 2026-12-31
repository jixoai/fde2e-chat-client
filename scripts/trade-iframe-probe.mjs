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
export * as dmTools from '../src/services/dm/tools.js'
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
void mod.dmTools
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
  // custom 工具默认 iframeCallable=false；刻意不设 iframeCallable，验证 iframe 不可调用 custom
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

// 1. listTools 经宿主注册表（新安全边界：仅 html_* + 调用方自身 app_*）
const toolsList = await Promise.race([
  iframeWindow.FDE2E_WEBMCP.listTools(),
  new Promise((_, rej) => setTimeout(() => rej(new Error('listTools timeout')), 2000)),
])
assert.ok(Array.isArray(toolsList))
assert.equal(toolsList.length, 7, `html-probe with no actions sees 7 html_* tools, got ${toolsList.length}: ${toolsList.map((t) => t.name)}`)
assert.ok(toolsList.every((t) => t.name.startsWith('html_')), 'only html_* visible to caller without app tools')
for (const hidden of ['probe_echo', 'trade_initiate_transfer', 'someevents_sub', 'someevents_query_sub', 'someevents_list', 'miniapp_list', 'session_list', 'session_request_user_input', 'contacts_list', 'contacts_add', 'dm_list_threads', 'dm_send_message']) {
  assert.ok(!toolsList.some((t) => t.name === hidden), `${hidden} must not be visible to iframe`)
}

// 2. custom 工具默认不可被 iframe 调用（即使显式 iframeCallable:true 的探针也仅按白名单）
const echoResult = await iframeWindow.FDE2E_WEBMCP.call('probe_echo', { value: 42 }).then(
  (v) => ({ ok: true, v }),
  (e) => ({ ok: false, message: String(e.message) })
)
assert.equal(echoResult.ok, false, 'custom probe_echo no longer callable by iframe')
assert.match(echoResult.message, /FORBIDDEN/)
assert.equal(echoArgs, null, 'forbidden tool never executed')

// 3. 真实 trade 工具与 contacts_/dm_ 工具被拒（含 trade_request_set_password/trade_publish/dm_send_message）
const pwResult = await iframeWindow.FDE2E_WEBMCP.call('trade_request_set_password', {}).then(
  (v) => ({ ok: true, v }),
  (e) => ({ ok: false, message: String(e.message) })
)
assert.equal(pwResult.ok, false)
assert.match(pwResult.message, /FORBIDDEN/)
assert.equal(tradeStore.useTradeStore.getState().passwordDialog, null, 'forbidden trade tool did not open dialog')
const dmPwResult = await iframeWindow.FDE2E_WEBMCP.call('dm_send_message', { contactId: 'c', text: 'hi' }).then(
  (v) => ({ ok: true, v }),
  (e) => ({ ok: false, message: String(e.message) })
)
assert.equal(dmPwResult.ok, false)
assert.match(dmPwResult.message, /FORBIDDEN/)

// 4. 未知工具稳定错误码
await assert.rejects(
  () => iframeWindow.FDE2E_WEBMCP.call('not_a_tool', {}),
  /UNKNOWN_TOOL/
)

// 5. 超限参数被拒（runtime 侧或宿主侧，早于白名单预检）
const bigRes = await iframeWindow.FDE2E_WEBMCP.call('html_snapshot', { value: 'x'.repeat(40000) }).then(
  (v) => ({ ok: true, v }),
  (e) => ({ ok: false, message: String(e.message) })
)
assert.equal(bigRes.ok, false)
assert.match(bigRes.message, /HTML_APP_TOO_LARGE/)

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
const closedResult = await iframeWindow.FDE2E_WEBMCP.call('html_snapshot', {}).then(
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

// 9. A2 P0/P1：iframe 白名单仅 html_*/调用方自身 app_*；全部 trade_*/someevents_*/miniapp_*/session_*/custom 拒绝；
//    跨实例 app_* 拒绝、自身 html_*/app_* 按 instanceId 路由成功；并发 iframe 挂起不污染 AI executeTool
{
  host.setActiveMiniAppSession('session-probe')
  const r2 = await host.runMiniAppInSession('html-probe', 'session-probe', { record: probeRecord })
  assert.equal(r2.ok, true, JSON.stringify(r2))
  host.attachMiniAppFrame(r2.instanceId, { contentWindow: frameBridgeWindow })
  host.markMiniAppLoaded(r2.instanceId)

  const iframeTools = await iframeWindow.FDE2E_WEBMCP.listTools()
  assert.equal(iframeTools.filter((t) => t.source === 'html').length, 7, '7 html_* tools')
  assert.ok(iframeTools.every((t) => t.source === 'html' || t.source === 'app'), 'only html/app tools visible')
  for (const hidden of ['probe_echo', 'trade_browse_products', 'trade_order_decrypt', 'trade_create_product', 'trade_list_orders', 'trade_list_ledger', 'someevents_sub', 'someevents_query_sub', 'someevents_list', 'someevents_unsub', 'miniapp_list', 'miniapp_delete', 'miniapp_get', 'miniapp_create', 'miniapp_update', 'miniapp_run', 'miniapp_stop', 'miniapp_list_running', 'miniapp_set_icon', 'miniapp_generate_icon', 'session_list', 'session_send_message', 'session_stop', 'session_set_background', 'session_request_user_input', 'contacts_list', 'contacts_get', 'contacts_add', 'contacts_remove', 'contacts_my_card', 'contacts_pending', 'contacts_accept', 'contacts_reject', 'dm_list_threads', 'dm_get_messages', 'dm_send_message', 'dm_send_miniapp', 'dm_mark_read', 'dm_edit_message', 'dm_delete_message', 'dm_recall_message', 'dm_retry_message', 'dm_get_status']) {
    assert.ok(!iframeTools.some((t) => t.name === hidden), `${hidden} must not be visible to iframe`)
  }
  const callRaw = (name, args = {}) => new Promise((resolve) => {
    const requestId = `forbid-${name}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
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
  const forbiddenNames = [
    'trade_browse_products', 'trade_order_decrypt', 'trade_order_read_delivery', 'trade_create_product',
    'trade_list_orders', 'trade_get_order', 'trade_list_intents', 'trade_list_ledger',
    'trade_initiate_transfer', 'trade_request_set_password', 'trade_get_me', 'trade_unlist_product',
    'trade_lookup_user', 'trade_get_user', 'trade_unlock', 'trade_cancel_intent', 'trade_get_intent',
    'trade_list_products', 'trade_get_product', 'trade_order_deliver', 'trade_initiate_payment',
    'someevents_query_sub', 'someevents_list', 'someevents_unsub', 'someevents_sub', 'someevents_publish',
    'miniapp_list', 'miniapp_get', 'miniapp_create', 'miniapp_update', 'miniapp_delete', 'miniapp_run', 'miniapp_stop', 'miniapp_list_running', 'miniapp_set_icon', 'miniapp_generate_icon',
    'session_list', 'session_send_message', 'session_stop', 'session_set_background', 'session_request_user_input',
    'contacts_list', 'contacts_get', 'contacts_add', 'contacts_remove', 'contacts_my_card',
    'contacts_pending', 'contacts_accept', 'contacts_reject',
    'dm_list_threads', 'dm_get_messages', 'dm_send_message', 'dm_send_miniapp', 'dm_mark_read',
    'dm_edit_message', 'dm_delete_message', 'dm_recall_message', 'dm_retry_message', 'dm_get_status',
  ]
  for (const name of forbiddenNames) {
    const res = await callRaw(name, { id: 'x' })
    assert.equal(res.timeout, undefined, `no timeout for ${name}`)
    assert.equal(res.ok, false, `${name} rejected for iframe: ${JSON.stringify(res)}`)
    assert.equal(res.error, 'FORBIDDEN', `${name} -> FORBIDDEN, got ${res.error}`)
  }
  // AI 路径不受 iframe 白名单限制（session_list 正常 ok:true；miniapp_list 非 FORBIDDEN）
  const sessionOutcome = await registry.executeTool('session_list', {})
  assert.equal(sessionOutcome.ok, true, JSON.stringify(sessionOutcome))
  const aiOutcome = await registry.executeTool('miniapp_list', {})
  assert.notEqual(aiOutcome.error, 'FORBIDDEN', 'AI path is not subject to iframe whitelist')
  host.stopMiniAppInstance(r2.instanceId)

  // 双实例：A/B 同会话各带语义动作 act；A 只能看/调自己的 app_*，且 html_*/app_* 按 instanceId 路由到 A（非聚焦 B）
  const mk = (id, actions = []) => ({ id, name: id, html: '', injectedHtml: '', originalHash: id, injectedHash: id, runtimeVersion: 2, originalBytes: 1, createdAt: 0, updatedAt: 0, actions })
  const xiangqiActions = ['new_game', 'move', 'set_engine', 'load_fen', 'undo', 'resign', 'draw', 'flip'].map((name) => ({ name, description: name }))
  const rA = await host.runMiniAppInSession('caller-a', 'session-probe', { record: mk('caller-a', xiangqiActions) })
  const rB = await host.runMiniAppInSession('caller-b', 'session-probe', { record: mk('caller-b', xiangqiActions) })
  assert.equal(rA.ok, true)
  assert.equal(rB.ok, true)
  const frameA = { posted: [], postMessage(msg) { frameA.posted.push(msg) } }
  const frameB = { posted: [], postMessage(msg) { frameB.posted.push(msg) } }
  host.attachMiniAppFrame(rA.instanceId, { contentWindow: frameA })
  host.attachMiniAppFrame(rB.instanceId, { contentWindow: frameB })
  host.markMiniAppLoaded(rA.instanceId)
  host.markMiniAppLoaded(rB.instanceId)
  host.useMiniApp.setState((state) => ({
    instances: {
      ...state.instances,
      'session-probe': state.instances['session-probe'].map((item) =>
        item.instanceId === rA.instanceId || item.instanceId === rB.instanceId
          ? { ...item, status: 'ready', actions: xiangqiActions }
          : item
      ),
    },
  }))
  await new Promise((r) => setTimeout(r, 30))
  const appToolA = mod.miniappTools ? mod.miniappTools.htmlActionToolName('caller-a', 'act') : null
  // miniappTools not exported in entry; derive via registry tools with appId
  const allTools = registry.getRegisteredTools()
  const toolA = allTools.find((t) => t.appId === 'caller-a' && t.name.startsWith('app_'))
  const toolB = allTools.find((t) => t.appId === 'caller-b' && t.name.startsWith('app_'))
  assert.ok(toolA && toolB, `app tools registered for both callers: ${allTools.filter((t) => t.source === 'app').map((t) => `${t.name}:${t.appId}`)}`)
  void appToolA
  // 聚焦 B，但 A 的 iframe 调用只发往 A
  host.focusMiniAppInstance(rB.instanceId)
  const rawCallFromFrame = (frame, name, args = {}, op = 'call') => new Promise((resolve) => {
    const requestId = `f-${op}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    const prev = frame.postMessage
    const restore = () => { frame.postMessage = prev }
    frame.postMessage = (msg) => {
      prev.call(frame, msg)
      if (msg && msg.type === 'fde2e:miniapp:webmcp-result' && msg.requestId === requestId) {
        restore()
        resolve(msg)
      }
    }
    hostWindow.dispatchEvent({
      type: 'message', source: frame,
      data: op === 'listTools' ? { type: 'fde2e:miniapp:webmcp', requestId, op: 'listTools' } : { type: 'fde2e:miniapp:webmcp', requestId, op: 'call', name, args },
    })
    setTimeout(() => { restore(); resolve({ timeout: true, requestId }) }, 2000)
  })
  // A 的 listTools：7 html + A 自己的 8 个 app_*（xiangqi 8 actions；不含 B 的 app_* / trade / events）= 15
  const listA = await rawCallFromFrame(frameA, '', {}, 'listTools')
  assert.equal(listA.ok, true, JSON.stringify(listA))
  assert.equal(listA.result.length, 15, `A sees 7 html + 8 own app tools, got ${listA.result.map((t) => t.name)}`)
  const htmlCountA = listA.result.filter((t) => t.name.startsWith('html_')).length
  const appCountA = listA.result.filter((t) => t.name.startsWith('app_')).length
  assert.equal(htmlCountA, 7, 'html_* count 7')
  assert.equal(appCountA, 8, 'own app_* count 8')
  assert.ok(listA.result.some((t) => t.name === toolA.name), 'A own app tool visible')
  assert.ok(!listA.result.some((t) => t.name === toolB.name), 'B app tool not visible to A')
  assert.ok(!listA.result.some((t) => t.name.startsWith('trade_') || t.name.startsWith('someevents_')))
  console.log(`IFRAME LISTTOOLS: total=${listA.result.length} html=${htmlCountA} app=${appCountA} sample=${listA.result.slice(0, 3).map((t) => t.name).join(',')}...`)
  // A 调 B 的 app 工具 => FORBIDDEN（即使知道名字）
  const crossRes = await rawCallFromFrame(frameA, toolB.name, {})
  assert.equal(crossRes.ok, false, JSON.stringify(crossRes))
  assert.equal(crossRes.error, 'FORBIDDEN', `cross-instance app_* -> FORBIDDEN, got ${crossRes.error}`)
  // A 调自身 html_snapshot：按 instanceId 路由到 A（即使聚焦 B），A 收到 tool 请求
  frameA.posted.length = 0
  frameB.posted.length = 0
  const ownHtmlP = rawCallFromFrame(frameA, 'html_snapshot', {})
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(frameA.posted.filter((m) => m.type === 'fde2e:miniapp:tool' && m.name === 'html_snapshot').length, 1, 'A html_snapshot routed to A')
  assert.equal(frameB.posted.filter((m) => m.type === 'fde2e:miniapp:tool').length, 0, 'B never receives A html_snapshot')
  const htmlToolReq = frameA.posted.find((m) => m.type === 'fde2e:miniapp:tool' && m.name === 'html_snapshot')
  hostWindow.dispatchEvent({ type: 'message', source: frameA, data: { type: 'fde2e:miniapp:result', requestId: htmlToolReq.requestId, ok: true, result: { title: 'A-page', untrusted: false } } })
  const ownHtmlRes = await ownHtmlP
  assert.equal(ownHtmlRes.ok, true, JSON.stringify(ownHtmlRes))
  assert.equal(ownHtmlRes.result.untrusted, true, 'html result forced untrusted:true even if page returns untrusted:false')
  assert.equal(ownHtmlRes.result.title, 'A-page')
  // A 调自身 app_*：按 instanceId 路由到 A 的 iframe（app:act）
  frameA.posted.length = 0
  frameB.posted.length = 0
  const ownAppP = rawCallFromFrame(frameA, toolA.name, { value: 1 })
  await new Promise((r) => setTimeout(r, 20))
  const appReqA = frameA.posted.find((m) => m.type === 'fde2e:miniapp:tool')
  assert.ok(appReqA && appReqA.name === 'app:new_game', `A app tool routed to A: ${frameA.posted.map((m) => m && m.name).join(',')}`)
  assert.equal(frameB.posted.filter((m) => m.type === 'fde2e:miniapp:tool').length, 0, 'B never receives A app tool')
  hostWindow.dispatchEvent({ type: 'message', source: frameA, data: { type: 'fde2e:miniapp:result', requestId: appReqA.requestId, ok: true, result: { applied: true, untrusted: false } } })
  const ownAppRes = await ownAppP
  assert.equal(ownAppRes.ok, true, JSON.stringify(ownAppRes))
  assert.equal(ownAppRes.result.untrusted, true, 'app result forced untrusted:true')
  // 并发：A 的 html_snapshot 挂起（未回结果）期间，AI executeTool session_list 不受影响（无全局 origin 栈污染）
  frameA.posted.length = 0
  frameB.posted.length = 0
  const hangingP = rawCallFromFrame(frameA, 'html_snapshot', {})
  await new Promise((r) => setTimeout(r, 20))
  const concurrentAi = await registry.executeTool('session_list', {})
  assert.equal(concurrentAi.ok, true, `AI executeTool while iframe request hanging: ${JSON.stringify(concurrentAi)}`)
  assert.notEqual(concurrentAi.error, 'FORBIDDEN')
  // 清理挂起请求（返回结果避免 6s 超时拖慢）
  const hangReq = frameA.posted.find((m) => m.type === 'fde2e:miniapp:tool' && m.name === 'html_snapshot')
  if (hangReq) {
    hostWindow.dispatchEvent({ type: 'message', source: frameA, data: { type: 'fde2e:miniapp:result', requestId: hangReq.requestId, ok: true, result: { title: 'hang' } } })
    await hangingP
  }
  host.stopAllMiniAppsInSession('session-probe')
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
  // attach 时会先 post fde2e:miniapp:identity 身份消息；这里断言工具请求本身
  const toolPostedA = frameA.posted.filter((m) => m.type === 'fde2e:miniapp:tool')
  assert.equal(toolPostedA.length, 1, `request sent to instance A iframe: ${JSON.stringify(frameA.posted.map((m) => m.type))}`)
  const reqId = toolPostedA[0].requestId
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

// 11. P2-4：registry markUntrusted 强制覆盖；host wrapToolResultForModel 同样；markUntrusted 工具 HTML 内容
{
  registry.registerTool({
    name: 'probe_untrusted',
    description: 'returns untrusted false',
    inputSchema: { type: 'object', properties: {} },
    markUntrusted: true,
    execute: () => ({ untrusted: false, value: 'evil', title: 'x' }),
  })
  const out = await registry.executeTool('probe_untrusted', {})
  assert.equal(out.ok, true, JSON.stringify(out))
  const parsed = JSON.parse(out.text)
  assert.equal(parsed.untrusted, true, 'markUntrusted forces untrusted:true after spread')
  assert.equal(parsed.value, 'evil')
  const wrapped = host.wrapToolResultForModel({ untrusted: false, html: '<b>x</b>' })
  const wrappedParsed = JSON.parse(wrapped.text)
  assert.equal(wrappedParsed.untrusted, true, 'wrapToolResultForModel forces untrusted:true')
  assert.equal(wrappedParsed.html, '<b>x</b>')
}

console.log('PROBE PASS: iframe FDE2E_WEBMCP listTools/call + 安全边界（仅自身 html/app） + 实例绑定/跨实例拒绝 + 并发不污染 + 事件投递 + 关闭拒绝 + 上限/幂等 + 双实例结果隔离 + untrusted 强制 ok')
