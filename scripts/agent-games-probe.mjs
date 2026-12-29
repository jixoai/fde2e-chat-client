/**
 * Agent games 探针（Node，无浏览器；rspack node bundle + 内存 idb/db mock）：
 *   node scripts/agent-games-probe.mjs
 *
 * 覆盖（宿主层 + 协议 + 卡片数据 + 工具路由；不依赖预设 HTML 的实际 AI 行为）：
 * 1) runtime：FDE2E_HOST.notify 合法 → post fde2e:miniapp:notice（归一 kind/options.run）→ notice-result 解析
 *    {ok, sessionId, toolsCalled}；非法（缺 text/非字符串/超 2KB/kind 非法/非对象）→ 拒绝（CHAT_FAILED）；
 * 2) bridge：parseNoticeMessage / parseNoticeResult / buildNoticeResultMessage；
 * 3) host：notify 写入 UserMessage.notice（app=实例 appId、appName=record.name、name='app:<appName>'），
 *    content 投影含 `[FROM app:<appName>] <text>` 与 `[指令] <command>`，持久化到 db；
 *    模型请求体 user 文本含同样投影；卡片数据 notice.text 不含 command；run=false 不触发模型回合；
 * 4) 工具：AI notice 回合（含后台运行会话）请求体工具包含该会话实例的 app_<token>_move/analyze；
 *    模型 tool_use 调用 move → 路由到该会话实例 iframe 并 apply；toolsCalled>0；
 *    无实例会话不暴露 html_ 与 app_ 工具；重复调用幂等由预设负责（宿主保证按实例路由）；
 * 5) 会话忙 → CHAT_BUSY（不写入）；实例 stop → pending notice 回 HTML_APP_STALE + abort；
 * 6) 卡片：MiniAppNoticeCard 组件源码/ testid / 不渲染 command / UserMessage notice 分支 / i18n keys 同步。
 */
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'agent-games-probe-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

const entry = path.join(outDir, 'entry.ts')
writeFileSync(
  entry,
  `export * as chatStore from '${root}/src/services/chat/store.ts'
export * as host from '${root}/src/services/miniapp/host.ts'
export * as registry from '${root}/src/services/webmcp/registry.ts'
export * as runtime from '${root}/src/services/miniapp/runtime.ts'
export * as bridge from '${root}/src/services/miniapp/bridge.ts'
export * as miniappTools from '${root}/src/services/miniapp/tools.ts'
export * as config from '${root}/src/services/config.ts'
export * as hive from '${root}/src/services/hive.ts'
export * as dbMock from '${root}/scripts/__hostchat-db-mock.ts'
`
)

const rspackConfig = path.join(root, 'scripts', 'agent-runtime-probe.config.cjs')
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
rmSync(entry, { force: true })
const requireProbe = createRequire(import.meta.url)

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
const hostWindow = (() => {
  if (globalThis.window) {
    return globalThis.window
  }
  const listeners = new Map()
  const created = {
    __listeners: listeners,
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
  }
  globalThis.window = created
  return created
})()
{
  const storageMap = new Map([['chat-demo:hive-token', 'probe-token']])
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
globalThis.__API_ORIGIN__ = 'https://fde2e.test'
globalThis.__CHAT_CONFIG_URL__ = ''

const mod = requireProbe(path.join(outDir, 'probe.cjs'))
const { chatStore, host, registry, runtime, bridge, miniappTools, config, hive, dbMock } = mod
process.on('exit', () => rmSync(outDir, { recursive: true, force: true }))

const gatewayConfig = () => ({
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
hive.useHiveSession.setState({ token: 'probe-token', account: { id: 'acct-a', username: 'alice', displayName: 'Alice' } })
config.useRuntimeConfig.setState(gatewayConfig())

// ---------------------------------------------------------------------------
// 1. runtime VM：FDE2E_HOST.notify 协议（合法/非法/结果/超时拒绝）
// ---------------------------------------------------------------------------
const iframeListeners = new Map()
const postedToHost = []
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
}
iframeWindow.window = iframeWindow
iframeWindow.self = iframeWindow
iframeWindow.parent = {
  postMessage(message) {
    postedToHost.push(message)
  },
}
const iframeDocument = {
  readyState: 'complete',
  title: 'Games Probe Page',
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

assert.equal(typeof iframeWindow.FDE2E_HOST?.notify, 'function', 'FDE2E_HOST.notify exposed')
assert.equal(typeof iframeWindow.FDE2E_HOST?.call, 'function', 'FDE2E_HOST.call kept')
assert.equal(typeof iframeWindow.FDE2E_HOST?.pushChat, 'function', 'FDE2E_HOST.pushChat kept')
const deliverToIframe = (data) => {
  iframeWindow.dispatchEvent({ type: 'message', source: iframeWindow.parent, data })
}
{
  // 合法：post notice，收到 notice-result 后 resolve {ok, sessionId, toolsCalled}
  postedToHost.length = 0
  const pending = iframeWindow.FDE2E_HOST.notify(
    { title: '玄枰', text: '轮到智能体思考', command: '调用 app_xxx_move 工具走棋', kind: 'move', app: 'xiangqi-3d' },
    { run: true }
  )
  assert.equal(postedToHost.length, 1, 'one notice message posted')
  const msg = postedToHost[0]
  assert.equal(msg.type, 'fde2e:miniapp:notice')
  assert.match(msg.requestId, /^n\d+-/)
  assert.equal(msg.notice.text, '轮到智能体思考')
  assert.equal(msg.notice.command, '调用 app_xxx_move 工具走棋')
  assert.equal(msg.notice.kind, 'move')
  assert.equal(msg.notice.title, '玄枰')
  assert.equal(msg.notice.app, 'xiangqi-3d')
  assert.equal(msg.options.run, true)
  // 宿主回 ok
  deliverToIframe({
    type: 'fde2e:miniapp:notice-result',
    requestId: msg.requestId,
    ok: true,
    result: { sessionId: 's-1', toolsCalled: 2 },
  })
  const res = await pending
  assert.deepEqual(JSON.parse(JSON.stringify(res)), { ok: true, sessionId: 's-1', toolsCalled: 2 })

  // kind 缺省 info；options 缺省 run=true；command/app 缺省不出现
  postedToHost.length = 0
  const p2 = iframeWindow.FDE2E_HOST.notify({ text: '简单通知' })
  assert.equal(postedToHost[0].notice.kind, 'info')
  assert.equal('command' in postedToHost[0].notice, false)
  assert.equal('app' in postedToHost[0].notice, false)
  assert.equal(postedToHost[0].options.run, true)
  deliverToIframe({ type: 'fde2e:miniapp:notice-result', requestId: postedToHost[0].requestId, ok: true, result: { sessionId: '', toolsCalled: 0 } })
  await p2

  // run=false
  postedToHost.length = 0
  const p3 = iframeWindow.FDE2E_HOST.notify({ text: '只写卡片', kind: 'hint' }, { run: false })
  assert.equal(postedToHost[0].options.run, false)
  deliverToIframe({ type: 'fde2e:miniapp:notice-result', requestId: postedToHost[0].requestId, ok: true, result: { sessionId: 's', toolsCalled: 0 } })
  await p3

  // 宿主回错误 → reject 稳定错误码
  postedToHost.length = 0
  const pErr = iframeWindow.FDE2E_HOST.notify({ text: '忙' })
  deliverToIframe({ type: 'fde2e:miniapp:notice-result', requestId: postedToHost[0].requestId, ok: false, error: 'CHAT_BUSY' })
  await assert.rejects(() => pErr, /CHAT_BUSY/)

  // 非法校验 → reject CHAT_FAILED（不 post）
  const badCases = [
    null,
    'text',
    [],
    {},
    { text: '' },
    { text: '   ' },
    { text: 123 },
    { text: 'x'.repeat(2049) },
    { text: 'ok', title: 5 },
    { text: 'ok', title: '标'.repeat(41) }, // 123 bytes > 120
    { text: 'ok', command: 7 },
    { text: 'ok', command: 'x'.repeat(2049) },
    { text: 'ok', app: 1 },
    { text: 'ok', app: 'a'.repeat(65) },
    { text: 'ok', kind: 'win' },
  ]
  for (const bad of badCases) {
    postedToHost.length = 0
    await assert.rejects(() => iframeWindow.FDE2E_HOST.notify(bad), /CHAT_FAILED/, `invalid notice rejected: ${JSON.stringify(bad)?.slice(0, 60)}`)
    assert.equal(postedToHost.length, 0, 'invalid notice does not post')
  }
  postedToHost.length = 0
  await assert.rejects(() => iframeWindow.FDE2E_HOST.notify({ text: 'ok' }, { run: 'yes' }), /CHAT_FAILED/)
  assert.equal(postedToHost.length, 0)
  // 多字节 text 边界：2048 字节内通过，2049 拒绝
  postedToHost.length = 0
  const boundaryOk = iframeWindow.FDE2E_HOST.notify({ text: '汉'.repeat(682) + 'a' }) // 2046+1=2047 bytes
  assert.equal(postedToHost.length, 1)
  deliverToIframe({ type: 'fde2e:miniapp:notice-result', requestId: postedToHost[0].requestId, ok: true, result: {} })
  await boundaryOk
  postedToHost.length = 0
  await assert.rejects(() => iframeWindow.FDE2E_HOST.notify({ text: '汉'.repeat(683) }), /CHAT_FAILED/) // 2049 bytes
  assert.equal(postedToHost.length, 0)

  // 并发上限：4 in-flight 后第 5 个 RATE_LIMITED
  postedToHost.length = 0
  const inflight = []
  for (let i = 0; i < 4; i += 1) {
    inflight.push(iframeWindow.FDE2E_HOST.notify({ text: `并发 ${i}` }, { run: false }))
  }
  assert.equal(postedToHost.length, 4)
  await assert.rejects(() => iframeWindow.FDE2E_HOST.notify({ text: '第五个' }, { run: false }), /RATE_LIMITED/)
  for (const m of postedToHost.slice(-4)) {
    deliverToIframe({ type: 'fde2e:miniapp:notice-result', requestId: m.requestId, ok: true, result: { sessionId: 's', toolsCalled: 0 } })
  }
  await Promise.all(inflight)
  assert.equal(iframeWindow.__FDE2E_MINIAPP_NOTICE_PENDING__.inFlight, 0, 'inFlight reset after results')
  console.log('OK 1: runtime FDE2E_HOST.notify 校验/协议/notice-result/并发上限')
}

// ---------------------------------------------------------------------------
// 2. bridge：parseNoticeMessage / parseNoticeResult / buildNoticeResultMessage
// ---------------------------------------------------------------------------
{
  const valid = {
    type: 'fde2e:miniapp:notice',
    requestId: 'n1-abc',
    notice: { title: 'T', text: '正文', command: 'cmd', kind: 'move', app: 'a' },
    options: { run: false },
  }
  const parsed = bridge.parseNoticeMessage(valid)
  assert.deepEqual(parsed, {
    requestId: 'n1-abc',
    notice: { app: 'a', title: 'T', text: '正文', command: 'cmd', kind: 'move' },
    run: false,
  })
  // 缺省：kind=info、run=true、无 title/command/app
  const minimal = bridge.parseNoticeMessage({ type: 'fde2e:miniapp:notice', requestId: 'n2', notice: { text: 'hi' } })
  assert.deepEqual(minimal, { requestId: 'n2', notice: { title: '', text: 'hi', kind: 'info' }, run: true })
  // 非法形状
  const invalidBridge = [
    null,
    {},
    { type: 'fde2e:miniapp:notice', requestId: 'bad id!', notice: { text: 'x' } },
    { type: 'fde2e:miniapp:notice', requestId: 'x'.repeat(65), notice: { text: 'x' } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: 'x' },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: {} },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { text: '' } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { text: 'x'.repeat(2049) } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { text: 'x', title: 't'.repeat(121) } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { text: 'x', command: 'c'.repeat(2049) } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { text: 'x', app: 'a'.repeat(65) } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { text: 'x', kind: 'bogus' } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { text: 'x' }, options: { run: 'no' } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { text: 'x' }, options: [] },
  ]
  for (const bad of invalidBridge) {
    assert.equal(bridge.parseNoticeMessage(bad), null, `bridge rejects ${JSON.stringify(bad)?.slice(0, 80)}`)
  }
  // 整条消息 > 64KB 拒绝（text/command 各自 ≤2KB 但未知大字段撑爆）
  assert.equal(
    bridge.parseNoticeMessage({ type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { text: 'x' }, junk: 'z'.repeat(70 * 1024) }),
    null
  )
  // parseNoticeResult / build
  assert.deepEqual(bridge.parseNoticeResult({ type: 'fde2e:miniapp:notice-result', requestId: 'n1', ok: true, result: { sessionId: 's', toolsCalled: 3 } }), {
    requestId: 'n1',
    ok: true,
    result: { sessionId: 's', toolsCalled: 3 },
  })
  assert.deepEqual(bridge.parseNoticeResult({ type: 'fde2e:miniapp:notice-result', requestId: 'n1', ok: false, error: 'CHAT_BUSY' }), {
    requestId: 'n1',
    ok: false,
    error: 'CHAT_BUSY',
  })
  assert.equal(bridge.parseNoticeResult({ type: 'fde2e:miniapp:notice-result', requestId: 'bad id', ok: true, result: {} }), null)
  assert.deepEqual(bridge.buildNoticeResultMessage({ requestId: 'r1', ok: true, result: { sessionId: 's', toolsCalled: 1 } }), {
    requestId: 'r1',
    ok: true,
    result: { sessionId: 's', toolsCalled: 1 },
  })
  assert.deepEqual(bridge.buildNoticeResultMessage({ requestId: 'r1', ok: false, error: 'HOST_UNAVAILABLE' }), {
    requestId: 'r1',
    ok: false,
    error: 'HOST_UNAVAILABLE',
  })
  assert.equal(bridge.buildNoticeResultMessage({ requestId: '', ok: false }), null)
  console.log('OK 2: bridge parseNoticeMessage/parseNoticeResult/buildNoticeResultMessage')
}

// ---------------------------------------------------------------------------
// 3+. host：notice 写入会话 / 模型投影 / 卡片数据 / run=false / 工具路由 / 忙 / stop
// ---------------------------------------------------------------------------
const chat = chatStore.useChatStore
dbMock.__reset()
await chatStore.initChat()
assert.equal(chat.getState().ready, true)

const sseFrames = (replyText, toolCalls = []) => {
  const frames = [
    { data: { type: 'message_start', message: { id: 'm1', model: 'probe-model', usage: {} } } },
  ]
  let idx = 0
  for (const call of toolCalls) {
    frames.push({
      data: {
        type: 'content_block_start',
        index: idx,
        content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} },
      },
    })
    frames.push({
      data: {
        type: 'content_block_delta',
        index: idx,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input ?? {}) },
      },
    })
    frames.push({ data: { type: 'content_block_stop', index: idx } })
    idx += 1
  }
  if (replyText) {
    frames.push({ data: { type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } } })
    frames.push({ data: { type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: replyText } } })
    frames.push({ data: { type: 'content_block_stop', index: idx } })
  }
  frames.push({
    data: {
      type: 'message_delta',
      delta: { stop_reason: toolCalls.length > 0 ? 'tool_use' : 'end_turn', stop_sequence: null },
    },
  })
  frames.push({ data: { type: 'message_stop' } })
  return frames
}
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
const requests = []
let nextResponse = () => sseResponse(sseFrames('ok-reply'))
let holdController = null
globalThis.fetch = async (url, init) => {
  const u = String(url)
  if (u.includes('/v1/messages')) {
    requests.push({ url: u, body: init?.body ? JSON.parse(init.body) : undefined })
    if (nextResponse === 'hold') {
      return new Response(
        new ReadableStream({
          start(controller) {
            holdController = controller
            controller.enqueue(
              new TextEncoder().encode(
                `event: message\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm-hold', model: 'probe-model', usage: {} } })}\n\n`
              )
            )
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      )
    }
    return nextResponse()
  }
  return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

// 建两个会话（host.ts 的 message 监听需 window 事件源）
const rS1 = await chatStore.runHostChat('会话 S1 首条')
assert.equal(rS1.ok, true)
const S1 = rS1.sessionId
chatStore.newChat()
const rS2 = await chatStore.runHostChat('会话 S2 首条')
assert.equal(rS2.ok, true)
const S2 = rS2.sessionId
requests.length = 0

// 在 S2（后台）运行一个模拟象棋实例，同时让 S1 保持活跃会话
chatStore.selectSession(S1)
const actions = [
  { name: 'move', description: '走棋，参数 {from,to}' },
  { name: 'analyze', description: '演算当前局面' },
  { name: 'new_game', description: '新开一局' },
]
const record = {
  id: 'xiangqi-3d',
  name: '玄枰 · 3D 中国象棋',
  html: '',
  injectedHtml: '',
  originalHash: 'h',
  injectedHash: 'h',
  runtimeVersion: runtime.MINIAPP_RUNTIME_VERSION,
  originalBytes: 1,
  createdAt: 0,
  updatedAt: 0,
  actions,
}
const runS2 = await host.runMiniAppInSession('xiangqi-3d', S2, { record })
assert.equal(runS2.ok, true, JSON.stringify(runS2))
const instS2 = runS2.instanceId
const frameS2 = { posted: [], postMessage(msg) { frameS2.posted.push(msg) } }
host.attachMiniAppFrame(instS2, { contentWindow: frameS2 })
host.markMiniAppLoaded(instS2)
host.useMiniApp.setState((state) => ({
  instances: {
    ...state.instances,
    [S2]: state.instances[S2].map((item) =>
      item.instanceId === instS2 ? { ...item, status: 'ready', actions } : item
    ),
  },
}))
await new Promise((r) => setTimeout(r, 20))

const moveTool = miniappTools.htmlActionToolName('xiangqi-3d', 'move')
const analyzeTool = miniappTools.htmlActionToolName('xiangqi-3d', 'analyze')
assert.ok(moveTool && analyzeTool)

// ---------------------------------------------------------------------------
// 3. AI notice 回合（后台会话 S2，active=S1）：卡片消息 + 模型投影 + 工具定义 + tool_use 路由
// ---------------------------------------------------------------------------
{
  requests.length = 0
  // 第一次请求：模型调用 move 工具；第二次请求：文本完成
  let turn = 0
  nextResponse = () => {
    turn += 1
    if (turn === 1) {
      return sseResponse(
        sseFrames('', [{ id: 'toolu_1', name: moveTool, input: { from: [0, 0], to: [1, 0] } }])
      )
    }
    return sseResponse(sseFrames('已落子'))
  }
  const noticeText = '轮到智能体思考'
  const command = `调用 ${moveTool} 工具走棋`
  hostWindow.dispatchEvent({
    type: 'message',
    source: frameS2,
    data: {
      type: 'fde2e:miniapp:notice',
      requestId: 'n-ai-1',
      notice: { app: 'xiangqi-3d', title: '玄枰', text: noticeText, command, kind: 'move' },
    },
  })
  // 等待 notice 回合：工具调用被派发到 frameS2（app:move）
  for (let i = 0; i < 100 && frameS2.posted.length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 10))
  }
  const appReq = frameS2.posted.find((m) => m.type === 'fde2e:miniapp:tool' && m.name === 'app:move')
  assert.ok(appReq, `tool routed to S2 instance iframe: ${JSON.stringify(frameS2.posted.map((m) => m && m.name))}`)
  assert.equal(appReq.name, 'app:move')
  // 模拟页面 apply 回结果
  hostWindow.dispatchEvent({
    type: 'message',
    source: frameS2,
    data: { type: 'fde2e:miniapp:result', requestId: appReq.requestId, ok: true, result: { applied: true, state: { turn: 'red' } } },
  })
  for (let i = 0; i < 300 && !frameS2.posted.some((m) => m.type === 'fde2e:miniapp:notice-result' && m.requestId === 'n-ai-1'); i += 1) {
    await new Promise((r) => setTimeout(r, 10))
  }
  const noticeResult = frameS2.posted.find((m) => m.type === 'fde2e:miniapp:notice-result' && m.requestId === 'n-ai-1')
  assert.ok(noticeResult, 'notice-result posted')
  assert.equal(noticeResult.ok, true, JSON.stringify(noticeResult))
  assert.equal(noticeResult.result.sessionId, S2, 'notice turn runs in instance owner session S2')
  assert.equal(noticeResult.result.toolsCalled, 1, 'toolsCalled counts tool_use blocks')

  // 模型请求体（两轮）：system 含 S2 实例上下文；tools 含 move/analyze；user 投影含 FROM/指令
  assert.ok(requests.length >= 2, `two model requests, got ${requests.length}`)
  const body1 = requests[0].body
  const toolNames = body1.tools.map((t) => t.name)
  assert.ok(toolNames.includes(moveTool), `tools include move tool: ${toolNames.filter((n) => n.startsWith('app_'))}`)
  assert.ok(toolNames.includes(analyzeTool), 'tools include analyze tool')
  assert.ok(toolNames.includes('html_snapshot'), 'tools include html_* for session with instances')
  const appToolsInBody = toolNames.filter((n) => n.startsWith('app_')).sort()
  assert.deepEqual(appToolsInBody, [moveTool, analyzeTool, miniappTools.htmlActionToolName('xiangqi-3d', 'new_game')].sort(), 'only S2 session instance app_* tools exposed')
  const lastUser1 = body1.messages.filter((m) => m.role === 'user').at(-1)
  const userText1 = typeof lastUser1.content === 'string'
    ? lastUser1.content
    : lastUser1.content.filter((b) => b.type === 'text').map((b) => b.text).join('')
  assert.equal(userText1, `[FROM app:玄枰 · 3D 中国象棋] ${noticeText}\n[指令] ${command}`, 'model projection includes FROM and 指令')
  assert.ok(body1.system.includes('玄枰 · 3D 中国象棋'), 'system prompt includes S2 session instance context')
  // 第二轮请求含 assistant tool_use + user tool_result
  const body2 = requests[1].body
  assert.ok(body2.messages.some((m) => m.role === 'assistant' && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_use' && b.name === moveTool)))
  assert.ok(body2.messages.some((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result' && b.tool_use_id === 'toolu_1')))

  // 会话消息（S2 后台，active 仍 S1）：UserMessage.notice 结构化 + content/name 兼容 + 持久化
  assert.equal(chat.getState().activeId, S1, 'active session stays S1')
  const s2Session = chat.getState().sessionCache[S2]
  assert.ok(s2Session, 'S2 loaded')
  const noticeMsg = s2Session.messages.find((m) => m.role === 'user' && m.notice)
  assert.ok(noticeMsg, 'UserMessage.notice written')
  assert.equal(noticeMsg.name, 'app:玄枰 · 3D 中国象棋', 'name=app:<appName> compat')
  assert.equal(noticeMsg.content, `[FROM app:玄枰 · 3D 中国象棋] ${noticeText}\n[指令] ${command}`, 'content projection')
  assert.deepEqual(JSON.parse(JSON.stringify(noticeMsg.notice)), {
    app: 'xiangqi-3d',
    appName: '玄枰 · 3D 中国象棋',
    title: '玄枰',
    text: noticeText,
    command,
    kind: 'move',
  })
  assert.equal(noticeMsg.notice.text, noticeText)
  assert.ok(!noticeMsg.notice.text.includes(command), 'card text never contains command')
  // 卡片数据断言：notice 字段齐全 + 无 command 泄漏进入 text
  assert.ok(s2Session.messages.some((m) => m.role === 'assistant' && m.status === 'done'))
  // 持久化（db mock 落盘整条 Session JSON，含 notice）
  const savedS2 = await dbMock.loadSession(S2)
  const savedNotice = savedS2?.messages.find((m) => m.role === 'user' && m.notice)
  assert.ok(savedNotice, 'notice persisted in session JSON')
  assert.equal(savedNotice.notice.appName, '玄枰 · 3D 中国象棋')
  // S1 未被写入（不泄漏到其它会话）
  const s1Users = (chat.getState().sessionCache[S1]?.messages ?? []).filter((m) => m.role === 'user' && m.notice)
  assert.equal(s1Users.length, 0, 'notice not leaked to active session S1')
  console.log('OK 3: notice 写入/持久化/模型投影/工具定义与 tool_use 路由（后台会话）')
}

// ---------------------------------------------------------------------------
// 4. 无实例会话不暴露 html_ 与 app_ 工具；活跃会话实例语义工具保持可用
// ---------------------------------------------------------------------------
{
  // 新会话 S3 无实例：notice 回合不带 html_*/app_*
  chatStore.newChat()
  const rS3 = await chatStore.runHostChat('会话 S3 无实例')
  assert.equal(rS3.ok, true)
  const S3 = rS3.sessionId
  // 手动写入 notice（run=false）后直接调 runMiniAppNotice 走真实回合
  requests.length = 0
  nextResponse = () => sseResponse(sseFrames('无实例回复'))
  const res = await chatStore.runMiniAppNotice(
    { app: 'xiangqi-3d', appName: '玄枰 · 3D 中国象棋', text: '无实例通知', kind: 'info' },
    { sessionId: S3, run: true }
  )
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.toolsCalled, 0)
  const bodyS3 = requests[0].body
  const namesS3 = (bodyS3.tools ?? []).map((t) => t.name)
  assert.ok(!namesS3.some((n) => n.startsWith('html_') || n.startsWith('app_')), `no miniapp tools without instances: ${namesS3}`)
  assert.ok(!bodyS3.system.includes('## HTML 小程序'), 'no miniapp system context without instances')
  // 会话消息：UserMessage.notice + content（无 command 不追加 指令）
  const s3Msg = chat.getState().sessionCache[S3].messages.find((m) => m.role === 'user' && m.notice)
  assert.ok(s3Msg)
  assert.equal(s3Msg.content, '[FROM app:玄枰 · 3D 中国象棋] 无实例通知')
  assert.equal('command' in s3Msg.notice, false)

  // 既有行为：活跃会话 S2（有实例）普通提问时工具面仍含 app_* / html_*，且语义工具执行路由到 S2 实例
  chatStore.selectSession(S2)
  await new Promise((r) => setTimeout(r, 10))
  requests.length = 0
  frameS2.posted.length = 0
  nextResponse = () => sseResponse(sseFrames('普通回复'))
  const plain = await chatStore.runHostChat('普通提问')
  assert.equal(plain.ok, true, JSON.stringify(plain))
  const namesS2 = (requests[0].body.tools ?? []).map((t) => t.name)
  assert.ok(namesS2.includes(moveTool), 'active session S2 still exposes app_* semantic tools')
  assert.ok(namesS2.includes('html_snapshot'), 'active session S2 exposes html_*')
  const s2Instances = host.getSessionInstances(S2)
  assert.equal(s2Instances.length, 1)
  console.log('OK 4: 无实例会话不暴露 html_/app_ 工具；活跃会话实例工具保持')
}

// ---------------------------------------------------------------------------
// 5. run=false：仅写卡片 + 持久化，不触发模型；网关缺失 → 写卡片 + HOST_UNAVAILABLE
// ---------------------------------------------------------------------------
{
  chatStore.selectSession(S1)
  requests.length = 0
  frameS2.posted.length = 0
  nextResponse = () => sseResponse(sseFrames('不应被调用'))
  hostWindow.dispatchEvent({
    type: 'message',
    source: frameS2,
    data: {
      type: 'fde2e:miniapp:notice',
      requestId: 'n-card-only',
      notice: { text: '仅卡片通知', title: '卡片', kind: 'hint' },
      options: { run: false },
    },
  })
  for (let i = 0; i < 60 && !frameS2.posted.some((m) => m.type === 'fde2e:miniapp:notice-result' && m.requestId === 'n-card-only'); i += 1) {
    await new Promise((r) => setTimeout(r, 10))
  }
  const cardRes = frameS2.posted.find((m) => m.type === 'fde2e:miniapp:notice-result' && m.requestId === 'n-card-only')
  assert.ok(cardRes, 'run=false notice-result posted')
  assert.equal(cardRes.ok, true, JSON.stringify(cardRes))
  assert.equal(cardRes.result.sessionId, S2)
  assert.equal(cardRes.result.toolsCalled, 0)
  assert.equal(requests.length, 0, 'run=false does not trigger model request')
  const s2After = chat.getState().sessionCache[S2].messages.filter((m) => m.role === 'user' && m.notice?.text === '仅卡片通知')
  assert.equal(s2After.length, 1, 'card message appended once')
  assert.equal(s2After[0].notice.kind, 'hint')
  assert.equal(s2After[0].content, '[FROM app:玄枰 · 3D 中国象棋] 仅卡片通知')

  // 网关未配置：run=true 仍写卡片，回 HOST_UNAVAILABLE
  config.useRuntimeConfig.setState({ ready: true, config: null, loadError: null, modelInfos: [] })
  requests.length = 0
  frameS2.posted.length = 0
  hostWindow.dispatchEvent({
    type: 'message',
    source: frameS2,
    data: {
      type: 'fde2e:miniapp:notice',
      requestId: 'n-no-gateway',
      notice: { text: '网关缺失通知', kind: 'info' },
    },
  })
  for (let i = 0; i < 60 && !frameS2.posted.some((m) => m.type === 'fde2e:miniapp:notice-result' && m.requestId === 'n-no-gateway'); i += 1) {
    await new Promise((r) => setTimeout(r, 10))
  }
  const noGatewayRes = frameS2.posted.find((m) => m.type === 'fde2e:miniapp:notice-result' && m.requestId === 'n-no-gateway')
  assert.ok(noGatewayRes)
  assert.equal(noGatewayRes.ok, false)
  assert.equal(noGatewayRes.error, 'HOST_UNAVAILABLE')
  assert.equal(requests.length, 0)
  assert.ok(
    chat.getState().sessionCache[S2].messages.some((m) => m.role === 'user' && m.notice?.text === '网关缺失通知'),
    'card still written when gateway missing'
  )
  config.useRuntimeConfig.setState(gatewayConfig())
  console.log('OK 5: run=false 仅写卡片；网关缺失写卡片并回 HOST_UNAVAILABLE')
}

// ---------------------------------------------------------------------------
// 6. 非法 notice 消息：host 丢弃 + 回 CHAT_FAILED（不写入会话）
// ---------------------------------------------------------------------------
{
  chatStore.selectSession(S1)
  const beforeCount = (chat.getState().sessionCache[S2]?.messages ?? []).length
  frameS2.posted.length = 0
  hostWindow.dispatchEvent({
    type: 'message',
    source: frameS2,
    data: {
      type: 'fde2e:miniapp:notice',
      requestId: 'n-bad-kind',
      notice: { text: '正文', kind: 'nope' },
    },
  })
  await new Promise((r) => setTimeout(r, 40))
  const badRes = frameS2.posted.find((m) => m.type === 'fde2e:miniapp:notice-result' && m.requestId === 'n-bad-kind')
  assert.ok(badRes, 'invalid notice replied with failure')
  assert.equal(badRes.ok, false)
  assert.equal(badRes.error, 'CHAT_FAILED')
  assert.equal((chat.getState().sessionCache[S2]?.messages ?? []).length, beforeCount, 'invalid notice not written')
  // 完全无 requestId：忽略且不崩溃
  frameS2.posted.length = 0
  hostWindow.dispatchEvent({ type: 'message', source: frameS2, data: { type: 'fde2e:miniapp:notice', notice: 'x' } })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(frameS2.posted.length, 0)
  console.log('OK 6: 非法 notice 被拒（CHAT_FAILED）且不写入会话')
}

// ---------------------------------------------------------------------------
// 7. 会话忙 → CHAT_BUSY（不写入）；stop 实例 → pending 回 HTML_APP_STALE
// ---------------------------------------------------------------------------
{
  chatStore.selectSession(S2)
  nextResponse = 'hold'
  holdController = null
  const holdTurn = chatStore.runHostChat('占住 S2')
  for (let i = 0; i < 60 && !holdController; i += 1) {
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.ok(chat.getState().streaming[S2], 'S2 is streaming')
  frameS2.posted.length = 0
  const beforeCount = chat.getState().sessionCache[S2].messages.filter((m) => m.role === 'user').length
  hostWindow.dispatchEvent({
    type: 'message',
    source: frameS2,
    data: { type: 'fde2e:miniapp:notice', requestId: 'n-busy', notice: { text: '忙时通知' } },
  })
  for (let i = 0; i < 60 && !frameS2.posted.some((m) => m.type === 'fde2e:miniapp:notice-result' && m.requestId === 'n-busy'); i += 1) {
    await new Promise((r) => setTimeout(r, 10))
  }
  const busyRes = frameS2.posted.find((m) => m.type === 'fde2e:miniapp:notice-result' && m.requestId === 'n-busy')
  assert.ok(busyRes, 'busy notice-result posted')
  assert.equal(busyRes.ok, false)
  assert.equal(busyRes.error, 'CHAT_BUSY')
  assert.equal(
    chat.getState().sessionCache[S2].messages.filter((m) => m.role === 'user').length,
    beforeCount,
    'busy notice not written'
  )
  // 结束 hold
  holdController.enqueue(
    new TextEncoder().encode(
      `event: message\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n` +
        `event: message\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hold-done' } })}\n\n` +
        `event: message\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n` +
        `event: message\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } })}\n\n` +
        `event: message\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`
    )
  )
  holdController.close()
  holdController = null
  nextResponse = () => sseResponse(sseFrames('ok-reply'))
  const holdRes = await holdTurn
  assert.equal(holdRes.ok, true)

  // stop 实例时中止进行中的 notice 回合：回 HTML_APP_STALE
  frameS2.posted.length = 0
  nextResponse = 'hold'
  holdController = null
  hostWindow.dispatchEvent({
    type: 'message',
    source: frameS2,
    data: { type: 'fde2e:miniapp:notice', requestId: 'n-stop', notice: { text: '将被停止' } },
  })
  for (let i = 0; i < 80 && !holdController; i += 1) {
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.ok(holdController, 'model stream started for notice turn')
  host.stopMiniAppInstance(instS2)
  for (let i = 0; i < 80 && !frameS2.posted.some((m) => m.type === 'fde2e:miniapp:notice-result' && m.requestId === 'n-stop'); i += 1) {
    await new Promise((r) => setTimeout(r, 10))
  }
  const stopRes = frameS2.posted.find((m) => m.type === 'fde2e:miniapp:notice-result' && m.requestId === 'n-stop')
  assert.ok(stopRes, 'stopped notice-result posted')
  assert.equal(stopRes.ok, false)
  assert.match(stopRes.error, /^HTML_APP_STALE|^HOST_TIMEOUT/, `expected stale, got ${stopRes.error}`)
  if (holdController) {
    try { holdController.close() } catch {}
    holdController = null
  }
  await new Promise((r) => setTimeout(r, 60))
  nextResponse = () => sseResponse(sseFrames('ok-reply'))
  // 停止后残留 iframe 再发 notice → 立即 HTML_APP_STALE（不挂起）
  frameS2.posted.length = 0
  hostWindow.dispatchEvent({
    type: 'message',
    source: frameS2,
    data: { type: 'fde2e:miniapp:notice', requestId: 'n-stale', notice: { text: '停止后通知' } },
  })
  for (let i = 0; i < 40 && !frameS2.posted.some((m) => m.requestId === 'n-stale' && m.type === 'fde2e:miniapp:notice-result'); i += 1) {
    await new Promise((r) => setTimeout(r, 10))
  }
  const staleRes = frameS2.posted.find((m) => m.requestId === 'n-stale' && m.type === 'fde2e:miniapp:notice-result')
  assert.ok(staleRes, 'stale frame notice replied')
  assert.equal(staleRes.ok, false)
  assert.equal(staleRes.error, 'HTML_APP_STALE')
  console.log('OK 7: CHAT_BUSY 不写入；stop 实例回 HTML_APP_STALE')
}

// ---------------------------------------------------------------------------
// 8. 同一实例多个 notify 串行排队（先完成第一个回合再处理第二个）
// ---------------------------------------------------------------------------
{
  chatStore.selectSession(S1)
  const runS4 = await host.runMiniAppInSession('xiangqi-3d', S1, { record })
  assert.equal(runS4.ok, true, JSON.stringify(runS4))
  // S1 已运行 xiangqi-3d 于 S2；这里改在 S1 跑另一个 app 避免重复
  void runS4
  host.stopMiniAppInstance(runS4.instanceId)
  const rec2 = { ...record, id: 'gomoku-3d', name: '五子棋 · 3D' }
  const runG = await host.runMiniAppInSession('gomoku-3d', S1, { record: rec2 })
  assert.equal(runG.ok, true)
  const frameG = { posted: [], postMessage(msg) { frameG.posted.push(msg) } }
  host.attachMiniAppFrame(runG.instanceId, { contentWindow: frameG })
  host.markMiniAppLoaded(runG.instanceId)
  let turnStarts = 0
  nextResponse = () => {
    turnStarts += 1
    return sseResponse(sseFrames('串行回复'))
  }
  frameG.posted.length = 0
  hostWindow.dispatchEvent({ type: 'message', source: frameG, data: { type: 'fde2e:miniapp:notice', requestId: 'n-q1', notice: { text: '第一个' } } })
  hostWindow.dispatchEvent({ type: 'message', source: frameG, data: { type: 'fde2e:miniapp:notice', requestId: 'n-q2', notice: { text: '第二个' } } })
  for (let i = 0; i < 150; i += 1) {
    const both = ['n-q1', 'n-q2'].every((id) => frameG.posted.some((m) => m.type === 'fde2e:miniapp:notice-result' && m.requestId === id))
    if (both) {break}
    await new Promise((r) => setTimeout(r, 10))
  }
  const q1 = frameG.posted.find((m) => m.requestId === 'n-q1' && m.type === 'fde2e:miniapp:notice-result')
  const q2 = frameG.posted.find((m) => m.requestId === 'n-q2' && m.type === 'fde2e:miniapp:notice-result')
  assert.ok(q1 && q2, 'both queued notices replied')
  assert.equal(q1.ok, true, JSON.stringify(q1))
  assert.equal(q2.ok, true, JSON.stringify(q2))
  assert.equal(turnStarts, 2, 'two serialized turns (one after another)')
  host.stopMiniAppInstance(runG.instanceId)
  console.log('OK 8: 同一实例多个 notify 串行排队')
}

// ---------------------------------------------------------------------------
// 9. 卡片组件/UI 数据（静态源码断言 + i18n 同步）
// ---------------------------------------------------------------------------
{
  const cardSource = readFileSync(path.join(root, 'src/components/messages/MiniAppNoticeCard.tsx'), 'utf8')
  const userMsg = readFileSync(path.join(root, 'src/components/messages/UserMessage.tsx'), 'utf8')
  const zh = readFileSync(path.join(root, 'src/i18n/zh.ts'), 'utf8')
  const en = readFileSync(path.join(root, 'src/i18n/en.ts'), 'utf8')
  assert.ok(cardSource.includes('data-testid="miniapp-notice-card"'), 'card testid present')
  assert.ok(cardSource.includes('data-kind={kind}'), 'card data-kind')
  assert.ok(cardSource.includes('data-app={notice.app}'), 'card data-app')
  assert.ok(cardSource.includes('notice.text'), 'card renders notice.text')
  assert.ok(cardSource.includes('notice.title'), 'card header renders title')
  assert.ok(cardSource.includes('appName'), 'card header appName')
  assert.ok(!cardSource.includes('notice.command'), 'card never references notice.command')
  assert.ok(!/\{notice\.command/.test(cardSource), 'card never renders command')
  assert.ok(userMsg.includes('<MiniAppNoticeCard'), 'UserMessage renders MiniAppNoticeCard for notice')
  assert.ok(userMsg.includes('message.name && !notice'), 'event tag suppressed for notice messages (card header owns source)')
  const zhKeys = [...zh.matchAll(/^\s{2}([A-Za-z0-9_]+):/gm)].map((m) => m[1])
  const enKeys = [...en.matchAll(/^\s{2}([A-Za-z0-9_]+):/gm)].map((m) => m[1])
  assert.deepEqual(enKeys, zhKeys, 'zh/en i18n keys in sync')
  assert.ok(zh.includes('miniAppNoticeAriaLabel') && en.includes('miniAppNoticeAriaLabel'))
  console.log('OK 9: 卡片组件/UserMessage 分支/i18n 同步')
}

globalThis.fetch = async () => new Response(JSON.stringify({}), { status: 200 })
console.log('PROBE PASS: agent-games（notice 协议/校验/卡片投影/按会话工具路由/会话忙/停止中止/串行排队）全部通过')
process.exit(0)
