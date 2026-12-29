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

host.attachMiniAppFrame({ contentWindow: frameBridgeWindow })
host.useMiniApp.setState({
  activeId: 'html-probe',
  status: 'ready',
  record: { id: 'html-probe', name: 'probe', html: '', injectedHtml: '', originalHash: 'h', injectedHash: 'h', runtimeVersion: 2, originalBytes: 1, createdAt: 0, updatedAt: 0 },
  actions: [],
  state: null,
})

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
const delivered = host.deliverMiniAppEvent({ from: 'miniapp:trade-market', topic: 'product:p1:orders', data: { type: 'order.paid', orderId: 'o1' }, seq: 7 })
assert.equal(delivered, true)
await new Promise((r) => setTimeout(r, 10))
const msgEvent = dispatchedEvents.find((e) => e.type === 'fde2e:miniapp:event')
assert.ok(msgEvent, 'MessageEvent dispatched')
assert.deepEqual(JSON.parse(JSON.stringify(msgEvent.data)), {
  type: 'fde2e:miniapp:event',
  topic: 'product:p1:orders',
  data: { type: 'order.paid', orderId: 'o1' },
  seq: 7,
  from: 'miniapp:trade-market',
})
assert.deepEqual(JSON.parse(JSON.stringify(onEventDetail)), {
  type: 'fde2e:miniapp:event',
  topic: 'product:p1:orders',
  data: { type: 'order.paid', orderId: 'o1' },
  seq: 7,
  from: 'miniapp:trade-market',
})

// 7. 未打开小程序时宿主拒绝调用（状态关闭但 frame 仍在，模拟关闭瞬间的残留调用）
host.useMiniApp.setState({ activeId: null, status: 'closed', record: null })
const closedResult = await iframeWindow.FDE2E_WEBMCP.call('probe_echo', { value: 1 }).then(
  () => ({ ok: true }),
  (error) => ({ ok: false, message: String(error.message) })
)
assert.equal(closedResult.ok, false)
assert.match(closedResult.message, /HTML_APP_UNAVAILABLE/)

console.log('PROBE PASS: iframe FDE2E_WEBMCP listTools/call + event delivery + closed rejection ok')
