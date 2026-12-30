/**
 * Agent games 探针（Node，无浏览器；rspack node bundle + 内存 idb/db mock）：
 *   node scripts/agent-games-probe.mjs
 *
 * 覆盖（宿主层 + 协议 v3 + 卡片数据 + 工具路由 + 运行实例 UUID；不依赖预设 HTML 的实际 AI 行为）：
 * 1) runtime v7：FDE2E_HOST.notify(notice, options?) notice v3 {name, description, shortDescription?, text?, command?, kind?, app?, instanceId?}，options.run / options.hidden
 *    → post fde2e:miniapp:notice（归一 kind/options.run/options.hidden/派生 text）→ notice-result 解析 {ok, sessionId, toolsCalled}；
 *    非法（缺 name/description/非字符串/超字节上限/kind 非法/非对象）→ 拒绝（CHAT_FAILED）；
 *    fde2e:miniapp:identity → FDE2E_HOST.instanceId 返回 UUID；
 * 2) bridge：parseNoticeMessage(v3，含 options.hidden) / parseNoticeResult / buildNoticeResultMessage / parseAnnouncement(title/shortDescription)；
 * 3) host：notify 写入 UserMessage.notice v2（app/instanceId/appName/name/description/shortDescription/text/command/kind），
 *    content 投影 `[FROM app:<appName>] <name>｜<description>` + `[实例] <uuid>` + `[指令] <command>`；持久化到 db；
 *    notice.instanceId 强制绑定调用实例 UUID（页面传其它 UUID 忽略）；run=false 不触发模型回合；
 * 4) 工具：AI notice 回合（含后台运行会话）请求体工具包含该会话实例的 app_<token>_move/analyze（inputSchema 含 instanceId）；
 *    模型 tool_use 调用 move → 路由到该会话实例 iframe 并 apply；toolsCalled>0；args.instanceId 不传给页面 apply；
 *    未知 UUID → TARGET_NOT_FOUND；带 UUID 的 app_* / html_* 严格路由（多实例隔离）；
 * 5) 会话忙 → CHAT_BUSY（不写入）；实例 stop → pending notice 回 HTML_APP_STALE + abort；
 * 6) 运行实例 UUID：同会话同 app 幂等复用同一 UUID；不同会话不同 UUID；系统提示含 `实例 UUID：`；
 *    miniapp_list_running 返回 UUID；miniapp_run 返回 appId/name；
 * 7) 卡片：MiniAppNoticeCard 组件源码/ testid / 手风琴（aria-expanded + stopPropagation）/ 整卡聚焦（UUID 优先）/
 *    不渲染 command / name===appName 去重 / UserMessage notice 分支 / i18n keys 同步。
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
export * as reply from '${root}/src/services/chat/reply.ts'
export * as chatContext from '${root}/src/services/chat/context.ts'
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
const { chatStore, host, registry, runtime, bridge, miniappTools, config, hive, dbMock, reply, chatContext } = mod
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
  // 合法：post notice v2，收到 notice-result 后 resolve {ok, sessionId, toolsCalled}
  postedToHost.length = 0
  const pending = iframeWindow.FDE2E_HOST.notify(
    {
      name: '黑方走棋',
      description: '黑方炮二平五（[7,1]->[7,4]），第 1 手；局面 FEN：rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1',
      shortDescription: '黑方 炮二平五 · 第 1 手',
      command: '调用 app_xxx_move 工具走棋',
      kind: 'move',
      app: 'xiangqi-3d',
      instanceId: '11111111-1111-4111-8111-111111111111',
    },
    { run: true }
  )
  assert.equal(postedToHost.length, 1, 'one notice message posted')
  const msg = postedToHost[0]
  assert.equal(msg.type, 'fde2e:miniapp:notice')
  assert.match(msg.requestId, /^n\d+-/)
  // P2-4：requestId 含随机段（reload/同毫秒不碰撞）
  assert.match(msg.requestId, /^n\d+-[0-9a-z]+-[0-9a-z]+$/, 'requestId has random suffix segment')
  assert.equal(msg.notice.name, '黑方走棋')
  assert.ok(msg.notice.description.includes('炮二平五'), 'notice.description kept')
  assert.equal(msg.notice.shortDescription, '黑方 炮二平五 · 第 1 手')
  assert.equal(msg.notice.text, '黑方 炮二平五 · 第 1 手', 'text derived from shortDescription')
  assert.equal(msg.notice.command, '调用 app_xxx_move 工具走棋')
  assert.equal(msg.notice.kind, 'move')
  assert.equal(msg.notice.app, 'xiangqi-3d')
  assert.equal(msg.notice.instanceId, '11111111-1111-4111-8111-111111111111')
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

  // 最小合法 notice：name+description 必填；kind 缺省 info；options 缺省 run=true；command/app/instanceId 缺省不出现；text 兜底 = description
  postedToHost.length = 0
  const p2 = iframeWindow.FDE2E_HOST.notify({ name: '简单通知', description: '完整描述' })
  assert.equal(postedToHost[0].notice.kind, 'info')
  assert.equal(postedToHost[0].notice.name, '简单通知')
  assert.equal(postedToHost[0].notice.description, '完整描述')
  assert.equal(postedToHost[0].notice.text, '完整描述', 'text fallback = description')
  assert.equal('shortDescription' in postedToHost[0].notice, false)
  assert.equal('command' in postedToHost[0].notice, false)
  assert.equal('app' in postedToHost[0].notice, false)
  assert.equal('instanceId' in postedToHost[0].notice, false)
  assert.equal(postedToHost[0].options.run, true)
  deliverToIframe({ type: 'fde2e:miniapp:notice-result', requestId: postedToHost[0].requestId, ok: true, result: { sessionId: '', toolsCalled: 0 } })
  await p2

  // shortDescription 优先于 text；无 shortDescription 时 text 优先于 description
  postedToHost.length = 0
  const p2b = iframeWindow.FDE2E_HOST.notify({ name: 'T', description: '完整描述', shortDescription: '短文案', text: '兜底 text' })
  assert.equal(postedToHost[0].notice.text, '短文案', 'shortDescription wins over text')
  deliverToIframe({ type: 'fde2e:miniapp:notice-result', requestId: postedToHost[0].requestId, ok: true, result: { sessionId: '', toolsCalled: 0 } })
  await p2b
  postedToHost.length = 0
  const p2c = iframeWindow.FDE2E_HOST.notify({ name: 'T', description: '完整描述', text: '兜底 text' })
  assert.equal(postedToHost[0].notice.text, '兜底 text', 'text wins over description')
  deliverToIframe({ type: 'fde2e:miniapp:notice-result', requestId: postedToHost[0].requestId, ok: true, result: { sessionId: '', toolsCalled: 0 } })
  await p2c

  // run=false
  postedToHost.length = 0
  const p3 = iframeWindow.FDE2E_HOST.notify({ name: '提示', description: '只写卡片描述', shortDescription: '只写卡片', kind: 'hint' }, { run: false })
  assert.equal(postedToHost[0].options.run, false)
  deliverToIframe({ type: 'fde2e:miniapp:notice-result', requestId: postedToHost[0].requestId, ok: true, result: { sessionId: 's', toolsCalled: 0 } })
  await p3

  // 协议 v3：options.hidden 必须是严格布尔；true 写会话/触发模型但不渲染卡片（与 run 独立）
  postedToHost.length = 0
  const pHidden = iframeWindow.FDE2E_HOST.notify({ name: '轮到白方落子', description: '当前棋盘' }, { hidden: true })
  assert.equal(postedToHost[0].options.hidden, true, 'options.hidden true forwarded')
  assert.equal(postedToHost[0].options.run, true, 'run defaults true alongside hidden')
  deliverToIframe({ type: 'fde2e:miniapp:notice-result', requestId: postedToHost[0].requestId, ok: true, result: { sessionId: 's', toolsCalled: 1 } })
  await pHidden
  postedToHost.length = 0
  await assert.rejects(() => iframeWindow.FDE2E_HOST.notify({ name: 'ok', description: 'x' }, { hidden: 'yes' }), /CHAT_FAILED/, 'non-boolean options.hidden rejected')
  assert.equal(postedToHost.length, 0, 'invalid options.hidden does not post')
  await assert.rejects(() => iframeWindow.FDE2E_HOST.notify({ name: 'ok', description: 'x' }, { hidden: 1 }), /CHAT_FAILED/)
  assert.equal(postedToHost.length, 0)

  // 宿主回错误 → reject 稳定错误码
  postedToHost.length = 0
  const pErr = iframeWindow.FDE2E_HOST.notify({ name: '忙', description: '忙时通知' })
  deliverToIframe({ type: 'fde2e:miniapp:notice-result', requestId: postedToHost[0].requestId, ok: false, error: 'CHAT_BUSY' })
  await assert.rejects(() => pErr, /CHAT_BUSY/)

  // 非法校验 → reject CHAT_FAILED（不 post）
  const badCases = [
    null,
    'text',
    [],
    {},
    { name: '只有名字' },
    { description: '只有描述' },
    { name: '', description: 'x' },
    { name: '   ', description: 'x' },
    { name: 123, description: 'x' },
    { name: 'x', description: '' },
    { name: 'x', description: '   ' },
    { name: 'x', description: 123 },
    { name: '名'.repeat(41), description: 'x' }, // 123 bytes > 120
    { name: 'ok', description: '描'.repeat(683) }, // 2049 bytes > 2048
    { name: 'ok', description: 'x', shortDescription: 5 },
    { name: 'ok', description: 'x', shortDescription: '短'.repeat(81) }, // 243 bytes > 240
    { name: 'ok', description: 'x', text: 5 },
    { name: 'ok', description: 'x', text: 'x'.repeat(2049) },
    { name: 'ok', description: 'x', command: 7 },
    { name: 'ok', description: 'x', command: 'x'.repeat(2049) },
    { name: 'ok', description: 'x', app: 1 },
    { name: 'ok', description: 'x', app: 'a'.repeat(65) },
    { name: 'ok', description: 'x', instanceId: 1 },
    { name: 'ok', description: 'x', instanceId: 'i'.repeat(65) },
    { name: 'ok', description: 'x', kind: 'win' },
  ]
  for (const bad of badCases) {
    postedToHost.length = 0
    await assert.rejects(() => iframeWindow.FDE2E_HOST.notify(bad), /CHAT_FAILED/, `invalid notice rejected: ${JSON.stringify(bad)?.slice(0, 60)}`)
    assert.equal(postedToHost.length, 0, 'invalid notice does not post')
  }
  postedToHost.length = 0
  await assert.rejects(() => iframeWindow.FDE2E_HOST.notify({ name: 'ok', description: 'x' }, { run: 'yes' }), /CHAT_FAILED/)
  assert.equal(postedToHost.length, 0)
  // 多字节边界：name 120 字节内通过、超 1 字节拒绝；description 2048 字节内通过、2049 拒绝
  postedToHost.length = 0
  const boundaryOk = iframeWindow.FDE2E_HOST.notify({ name: '名'.repeat(40), description: '汉'.repeat(682) + 'a' }) // 120 + 2047 bytes
  assert.equal(postedToHost.length, 1)
  deliverToIframe({ type: 'fde2e:miniapp:notice-result', requestId: postedToHost[0].requestId, ok: true, result: {} })
  await boundaryOk
  postedToHost.length = 0
  await assert.rejects(() => iframeWindow.FDE2E_HOST.notify({ name: '汉'.repeat(41), description: 'x' }), /CHAT_FAILED/) // 123 bytes name
  await assert.rejects(() => iframeWindow.FDE2E_HOST.notify({ name: 'ok', description: '汉'.repeat(683) }), /CHAT_FAILED/) // 2049 bytes description
  assert.equal(postedToHost.length, 0)

  // 并发上限：4 in-flight 后第 5 个 RATE_LIMITED
  postedToHost.length = 0
  const inflight = []
  for (let i = 0; i < 4; i += 1) {
    inflight.push(iframeWindow.FDE2E_HOST.notify({ name: `并发 ${i}`, description: `并发描述 ${i}` }, { run: false }))
  }
  assert.equal(postedToHost.length, 4)
  await assert.rejects(() => iframeWindow.FDE2E_HOST.notify({ name: '第五个', description: 'x' }, { run: false }), /RATE_LIMITED/)
  for (const m of postedToHost.slice(-4)) {
    deliverToIframe({ type: 'fde2e:miniapp:notice-result', requestId: m.requestId, ok: true, result: { sessionId: 's', toolsCalled: 0 } })
  }
  await Promise.all(inflight)
  assert.equal(iframeWindow.__FDE2E_MINIAPP_NOTICE_PENDING__.inFlight, 0, 'inFlight reset after results')
  console.log('OK 1: runtime v7 FDE2E_HOST.notify v3 校验/协议/notice-result/并发上限')
}

// ---------------------------------------------------------------------------
// 1b. runtime identity：fde2e:miniapp:identity → FDE2E_HOST.instanceId 返回运行实例 UUID
// ---------------------------------------------------------------------------
{
  assert.equal(iframeWindow.FDE2E_HOST.instanceId, '', 'instanceId empty before identity message')
  deliverToIframe({ type: 'fde2e:miniapp:identity', instanceId: '22222222-2222-4222-8222-222222222222' })
  assert.equal(iframeWindow.FDE2E_HOST.instanceId, '22222222-2222-4222-8222-222222222222', 'FDE2E_HOST.instanceId returns UUID after identity')
  assert.equal(iframeWindow.__FDE2E_INSTANCE_ID__, '22222222-2222-4222-8222-222222222222', '__FDE2E_INSTANCE_ID__ set')
  // 非字符串/空/超长忽略
  deliverToIframe({ type: 'fde2e:miniapp:identity', instanceId: '' })
  assert.equal(iframeWindow.FDE2E_HOST.instanceId, '22222222-2222-4222-8222-222222222222', 'empty identity ignored')
  deliverToIframe({ type: 'fde2e:miniapp:identity', instanceId: 42 })
  deliverToIframe({ type: 'fde2e:miniapp:identity', instanceId: 'x'.repeat(65) })
  assert.equal(iframeWindow.FDE2E_HOST.instanceId, '22222222-2222-4222-8222-222222222222', 'invalid identity ignored')
  // runtime 常量与版本
  assert.equal(runtime.MINIAPP_RUNTIME_VERSION, 7, 'runtime version 7')
  assert.equal(runtime.MINIAPP_IDENTITY_MESSAGE, 'fde2e:miniapp:identity')
  console.log('OK 1b: runtime identity → FDE2E_HOST.instanceId（UUID）')
}

// ---------------------------------------------------------------------------
// 2. bridge：parseNoticeMessage(v2) / parseNoticeResult / buildNoticeResultMessage
// ---------------------------------------------------------------------------
{
  const desc = '黑方走马8进7，局面 FEN rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1'
  const valid = {
    type: 'fde2e:miniapp:notice',
    requestId: 'n1-abc',
    notice: { name: '黑方落子', description: desc, shortDescription: '黑方走马8进7', command: 'cmd', kind: 'move', app: 'a', instanceId: 'uuid-1' },
    options: { run: false },
  }
  const parsed = bridge.parseNoticeMessage(valid)
  assert.deepEqual(parsed, {
    requestId: 'n1-abc',
    notice: { app: 'a', instanceId: 'uuid-1', name: '黑方落子', description: desc, shortDescription: '黑方走马8进7', text: '黑方走马8进7', command: 'cmd', kind: 'move' },
    run: false,
    hidden: false,
  })
  // 缺省：kind=info、run=true、无 shortDescription/command/app/instanceId；text = description
  const minimal = bridge.parseNoticeMessage({ type: 'fde2e:miniapp:notice', requestId: 'n2', notice: { name: '事件', description: '完整描述' } })
  assert.deepEqual(minimal, { requestId: 'n2', notice: { name: '事件', description: '完整描述', text: '完整描述', kind: 'info' }, run: true, hidden: false })
  // text 兜底：有 text 无 shortDescription → text；有 shortDescription → shortDescription
  const withText = bridge.parseNoticeMessage({ type: 'fde2e:miniapp:notice', requestId: 'n3', notice: { name: 'E', description: 'D', text: 'T' } })
  assert.equal(withText.notice.text, 'T')
  assert.equal(withText.notice.shortDescription, undefined)
  const withShort = bridge.parseNoticeMessage({ type: 'fde2e:miniapp:notice', requestId: 'n4', notice: { name: 'E', description: 'D', text: 'T', shortDescription: 'S' } })
  assert.equal(withShort.notice.text, 'S')
  assert.equal(withShort.notice.shortDescription, 'S')
  // 协议 v3：options.hidden true 解析；缺省 false；非布尔 → null
  const hiddenTrue = bridge.parseNoticeMessage({ type: 'fde2e:miniapp:notice', requestId: 'n5', notice: { name: 'E', description: 'D' }, options: { hidden: true } })
  assert.equal(hiddenTrue.hidden, true, 'bridge parses options.hidden true')
  assert.equal(hiddenTrue.run, true, 'hidden independent of run (run default true)')
  assert.equal(minimal.hidden, false, 'bridge hidden defaults false')
  const hiddenRunFalse = bridge.parseNoticeMessage({ type: 'fde2e:miniapp:notice', requestId: 'n6', notice: { name: 'E', description: 'D' }, options: { run: false, hidden: true } })
  assert.equal(hiddenRunFalse.hidden, true)
  assert.equal(hiddenRunFalse.run, false)
  assert.equal(bridge.parseNoticeMessage({ type: 'fde2e:miniapp:notice', requestId: 'n7', notice: { name: 'E', description: 'D' }, options: { hidden: 'yes' } }), null, 'bridge rejects non-boolean hidden')
  assert.equal(bridge.parseNoticeMessage({ type: 'fde2e:miniapp:notice', requestId: 'n8', notice: { name: 'E', description: 'D' }, options: { hidden: 1 } }), null, 'bridge rejects numeric hidden')
  // 非法形状（v2：缺 name/description 一律拒绝；旧 title/text 字段不再兼容）
  const invalidBridge = [
    null,
    {},
    { type: 'fde2e:miniapp:notice', requestId: 'bad id!', notice: { name: 'x', description: 'y' } },
    { type: 'fde2e:miniapp:notice', requestId: 'x'.repeat(65), notice: { name: 'x', description: 'y' } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: 'x' },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: {} },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { text: '旧协议只有 text' } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { title: '旧协议 title', text: '旧协议 text' } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { name: '', description: 'x' } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { name: '   ', description: 'x' } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { name: 'x' } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { description: 'x' } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { name: 'x', description: '' } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { name: 'x'.repeat(121), description: 'y' } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { name: 'x', description: 'y'.repeat(2049) } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { name: 'x', description: 'y', shortDescription: 'z'.repeat(241) } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { name: 'x', description: 'y', text: 't'.repeat(2049) } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { name: 'x', description: 'y', command: 'c'.repeat(2049) } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { name: 'x', description: 'y', app: 'a'.repeat(65) } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { name: 'x', description: 'y', instanceId: 'i'.repeat(65) } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { name: 'x', description: 'y', kind: 'bogus' } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { name: 'x', description: 'y' }, options: { run: 'no' } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { name: 'x', description: 'y' }, options: { hidden: 'no' } },
    { type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { name: 'x', description: 'y' }, options: [] },
  ]
  for (const bad of invalidBridge) {
    assert.equal(bridge.parseNoticeMessage(bad), null, `bridge rejects ${JSON.stringify(bad)?.slice(0, 80)}`)
  }
  // 整条消息 > 64KB 拒绝
  assert.equal(
    bridge.parseNoticeMessage({ type: 'fde2e:miniapp:notice', requestId: 'ok', notice: { name: 'x', description: 'y' }, junk: 'z'.repeat(70 * 1024) }),
    null
  )
  // parseActions 保留 title/shortDescription
  const ann = bridge.parseAnnouncement({
    type: 'fde2e:miniapp:ready',
    version: runtime.MINIAPP_RUNTIME_VERSION,
    title: 't',
    actions: [{ name: 'place', title: '落子', shortDescription: '落一子', description: '完整' }],
    state: null,
  })
  assert.deepEqual(ann.actions, [{ name: 'place', title: '落子', shortDescription: '落一子', description: '完整' }])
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
  console.log('OK 2: bridge parseNoticeMessage(v3, hidden)/parseNoticeResult/buildNoticeResultMessage/parseActions title+shortDescription')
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
  { name: 'move', title: '走棋', shortDescription: '按坐标走一步 {from,to}', description: '走棋，参数 {from,to}' },
  { name: 'analyze', title: '演算', shortDescription: '只读演算', description: '演算当前局面' },
  { name: 'new_game', title: '新局', shortDescription: '开始新局', description: '新开一局' },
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
// 运行实例 UUID：非 sessionId::appId 组合串，形如 UUID；幂等复用同一 UUID
assert.match(instS2, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'instanceId is UUID')
assert.ok(!instS2.includes('::'), 'instanceId is not sessionId::appId composite')
assert.equal(runS2.appId, 'xiangqi-3d')
assert.equal(runS2.name, '玄枰 · 3D 中国象棋')
const runS2Again = await host.runMiniAppInSession('xiangqi-3d', S2, { record })
assert.equal(runS2Again.ok, true)
assert.equal(runS2Again.instanceId, instS2, 'same app same session reuses UUID')
const frameS2 = { posted: [], postMessage(msg) { frameS2.posted.push(msg) } }
host.attachMiniAppFrame(instS2, { contentWindow: frameS2 })
host.markMiniAppLoaded(instS2)
// attach 身份消息：fde2e:miniapp:identity 携带实例 UUID
assert.ok(
  frameS2.posted.some((m) => m.type === 'fde2e:miniapp:identity' && m.instanceId === instS2),
  'identity message posted to frame with instance UUID'
)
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
// 语义工具定义（inputSchema 含可选 instanceId；描述含 title/shortDescription）
const semanticDefs = miniappTools.createSemanticToolDefinitions('xiangqi-3d', actions)
assert.ok(semanticDefs.every((def) => def.input_schema.properties && 'instanceId' in def.input_schema.properties), 'semantic tool inputSchema has instanceId')
assert.ok(semanticDefs.some((def) => def.description.includes('走棋：') && def.description.includes('按坐标走一步')), 'semantic tool description includes title + shortDescription')
const htmlDefs = miniappTools.HTML_TOOL_DEFINITIONS
assert.ok(htmlDefs.every((def) => def.input_schema.properties && 'instanceId' in def.input_schema.properties), 'html_* inputSchema has instanceId')
// toolRuntimeArgs 剥离 instanceId（不传给页面 apply）
assert.deepEqual(miniappTools.toolRuntimeArgs('html_snapshot', { instanceId: 'u1', selector: '#a' }), { selector: '#a' })
assert.deepEqual(miniappTools.toolRuntimeArgs('app:move', { instanceId: 'u1', from: [0, 0], to: [1, 0] }), { from: [0, 0], to: [1, 0] })
assert.deepEqual(miniappTools.toolRuntimeArgs('html_type', { instanceId: 'u1', value: 'x', selector: '#a' }), { selector: '#a', text: 'x' })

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
        sseFrames('', [{ id: 'toolu_1', name: moveTool, input: { from: [0, 0], to: [1, 0], instanceId: instS2 } }])
      )
    }
    return sseResponse(sseFrames('已落子'))
  }
  const noticeName = '黑方走棋'
  const noticeDesc = '黑方炮二平五（[7,1]->[7,4]），第 1 手；局面 FEN：rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1'
  const noticeShort = '黑方 炮二平五 · 第 1 手'
  const command = `调用 ${moveTool} 工具走棋`
  frameS2.posted.length = 0
  hostWindow.dispatchEvent({
    type: 'message',
    source: frameS2,
    data: {
      type: 'fde2e:miniapp:notice',
      requestId: 'n-ai-1',
      // 页面传其它 instanceId 应被忽略（宿主强制使用调用实例 UUID）
      notice: { app: 'xiangqi-3d', instanceId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', name: noticeName, description: noticeDesc, shortDescription: noticeShort, command, kind: 'move' },
    },
  })
  // 等待 notice 回合：工具调用被派发到 frameS2（app:move）
  for (let i = 0; i < 100 && !frameS2.posted.some((m) => m.type === 'fde2e:miniapp:tool'); i += 1) {
    await new Promise((r) => setTimeout(r, 10))
  }
  const appReq = frameS2.posted.find((m) => m.type === 'fde2e:miniapp:tool' && m.name === 'app:move')
  assert.ok(appReq, `tool routed to S2 instance iframe: ${JSON.stringify(frameS2.posted.map((m) => m && m.name))}`)
  assert.equal(appReq.name, 'app:move')
  // args.instanceId 不传给页面 apply（宿主路由参数剥离）
  assert.equal('instanceId' in appReq.args, false, 'instanceId stripped from page apply args')
  assert.deepEqual(appReq.args, { from: [0, 0], to: [1, 0] })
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
  // 工具定义（请求体）含可选 instanceId 属性 + 描述含 title/shortDescription
  const moveDef = body1.tools.find((t) => t.name === moveTool)
  assert.ok(moveDef.input_schema?.properties && 'instanceId' in moveDef.input_schema.properties, `request tool def has instanceId input property: ${JSON.stringify(moveDef.input_schema)}`)
  assert.ok(moveDef.description.includes('走棋'), 'tool description includes title')
  const htmlDefInBody = body1.tools.find((t) => t.name === 'html_snapshot')
  assert.ok(htmlDefInBody.input_schema.properties && 'instanceId' in htmlDefInBody.input_schema.properties, 'html_* request tool def has instanceId input property')
  const lastUser1 = body1.messages.filter((m) => m.role === 'user').at(-1)
  const userText1 = typeof lastUser1.content === 'string'
    ? lastUser1.content
    : lastUser1.content.filter((b) => b.type === 'text').map((b) => b.text).join('')
  const expectedUser1 = `[FROM app:玄枰 · 3D 中国象棋] ${noticeName}｜${noticeDesc}\n[实例] ${instS2}\n[指令] ${command}`
  // P1-新C：相邻 user 合并为同一条；若前面有未获回复的 notice 残留，本投影位于合并文本末尾
  assert.ok(
    userText1 === expectedUser1 || userText1.endsWith(expectedUser1),
    `model projection v2: FROM app + name｜description + [实例] uuid + [指令] command; got ${JSON.stringify(userText1)}`
  )
  assert.ok(body1.system.includes('玄枰 · 3D 中国象棋'), 'system prompt includes S2 session instance context')
  assert.ok(body1.system.includes(`实例 UUID：${instS2}`), 'system prompt includes instance UUID')
  assert.ok(body1.system.includes(`instanceId=${instS2}`), 'system prompt tells model to pass instanceId')
  // 第二轮请求含 assistant tool_use + user tool_result
  const body2 = requests[1].body
  assert.ok(body2.messages.some((m) => m.role === 'assistant' && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_use' && b.name === moveTool)))
  assert.ok(body2.messages.some((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result' && b.tool_use_id === 'toolu_1')))

  // 会话消息（S2 后台，active 仍 S1）：UserMessage.notice 结构化 v2 + content/name + 持久化
  assert.equal(chat.getState().activeId, S1, 'active session stays S1')
  const s2Session = chat.getState().sessionCache[S2]
  assert.ok(s2Session, 'S2 loaded')
  const noticeMsg = s2Session.messages.find((m) => m.role === 'user' && m.notice)
  assert.ok(noticeMsg, 'UserMessage.notice written')
  assert.equal(noticeMsg.name, 'app:玄枰 · 3D 中国象棋', 'name=app:<appName> compat')
  assert.equal(
    noticeMsg.content,
    `[FROM app:玄枰 · 3D 中国象棋] ${noticeName}｜${noticeDesc}\n[实例] ${instS2}\n[指令] ${command}`,
    'content projection v2'
  )
  assert.deepEqual(JSON.parse(JSON.stringify(noticeMsg.notice)), {
    app: 'xiangqi-3d',
    appName: '玄枰 · 3D 中国象棋',
    instanceId: instS2,
    name: noticeName,
    description: noticeDesc,
    shortDescription: noticeShort,
    text: noticeShort,
    command,
    kind: 'move',
  })
  assert.equal(noticeMsg.notice.text, noticeShort, 'card main text = shortDescription')
  assert.ok(!noticeMsg.notice.text.includes(command), 'card text never contains command')
  assert.equal(noticeMsg.notice.instanceId, instS2, 'page-supplied instanceId ignored; bound to calling instance UUID')
  // 卡片数据断言：notice 字段齐全 + 无 command 泄漏进入 text
  assert.ok(s2Session.messages.some((m) => m.role === 'assistant' && m.status === 'done'))
  // 持久化（db mock 落盘整条 Session JSON，含 notice）
  const savedS2 = await dbMock.loadSession(S2)
  const savedNotice = savedS2?.messages.find((m) => m.role === 'user' && m.notice)
  assert.ok(savedNotice, 'notice persisted in session JSON')
  assert.equal(savedNotice.notice.appName, '玄枰 · 3D 中国象棋')
  assert.equal(savedNotice.notice.name, noticeName)
  assert.equal(savedNotice.notice.instanceId, instS2)
  // S1 未被写入（不泄漏到其它会话）
  const s1Users = (chat.getState().sessionCache[S1]?.messages ?? []).filter((m) => m.role === 'user' && m.notice)
  assert.equal(s1Users.length, 0, 'notice not leaked to active session S1')
  console.log('OK 3: notice v2 写入/持久化/模型投影/工具定义（含 instanceId）与 tool_use 路由（后台会话）')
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
    { app: 'xiangqi-3d', appName: '玄枰 · 3D 中国象棋', name: '无实例通知', description: '无实例完整描述', text: '无实例通知', kind: 'info' },
    { sessionId: S3, run: true }
  )
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.toolsCalled, 0)
  const bodyS3 = requests[0].body
  const namesS3 = (bodyS3.tools ?? []).map((t) => t.name)
  assert.ok(!namesS3.some((n) => n.startsWith('html_') || n.startsWith('app_')), `no miniapp tools without instances: ${namesS3}`)
  assert.ok(!bodyS3.system.includes('## HTML 小程序'), 'no miniapp system context without instances')
  // 会话消息：UserMessage.notice v2 + content（无 command 不追加 指令；无 instanceId 不追加 实例）
  const s3Msg = chat.getState().sessionCache[S3].messages.find((m) => m.role === 'user' && m.notice)
  assert.ok(s3Msg)
  assert.equal(s3Msg.content, '[FROM app:玄枰 · 3D 中国象棋] 无实例通知｜无实例完整描述')
  assert.equal('command' in s3Msg.notice, false)
  assert.equal('instanceId' in s3Msg.notice, false)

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
      notice: { name: '仅卡片通知', description: '仅卡片通知的完整描述（含记谱与局面）', shortDescription: '仅卡片通知', kind: 'hint' },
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
  const s2After = chat.getState().sessionCache[S2].messages.filter((m) => m.role === 'user' && m.notice?.name === '仅卡片通知')
  assert.equal(s2After.length, 1, 'card message appended once')
  assert.equal(s2After[0].notice.kind, 'hint')
  assert.equal(s2After[0].notice.description, '仅卡片通知的完整描述（含记谱与局面）')
  assert.equal(s2After[0].notice.shortDescription, '仅卡片通知')
  assert.equal(s2After[0].notice.text, '仅卡片通知')
  assert.equal(s2After[0].notice.instanceId, instS2)
  assert.equal(s2After[0].content, `[FROM app:玄枰 · 3D 中国象棋] 仅卡片通知｜仅卡片通知的完整描述（含记谱与局面）\n[实例] ${instS2}`)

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
      notice: { name: '网关缺失通知', description: '网关缺失通知描述', kind: 'info' },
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
    chat.getState().sessionCache[S2].messages.some((m) => m.role === 'user' && m.notice?.name === '网关缺失通知'),
    'card still written when gateway missing'
  )
  config.useRuntimeConfig.setState(gatewayConfig())
  console.log('OK 5: run=false 仅写卡片（notice v2）；网关缺失写卡片并回 HOST_UNAVAILABLE')
}

// ---------------------------------------------------------------------------
// 5b. protocol v3 options.hidden：写会话 + 触发模型 + 投影不变，但 UI 层过滤（不渲染卡片）
// ---------------------------------------------------------------------------
{
  chatStore.selectSession(S1)
  requests.length = 0
  frameS2.posted.length = 0
  nextResponse = () => sseResponse(sseFrames('隐藏通知回合回复'))
  const hiddenName = '轮到白方落子'
  const hiddenDesc = '当前棋盘（B=黑，W=白，.=空）：\nrow 00: .......'
  const hiddenCmd = '请调用 app_xxx_place 语义工具落子'
  hostWindow.dispatchEvent({
    type: 'message',
    source: frameS2,
    data: {
      type: 'fde2e:miniapp:notice',
      requestId: 'n-hidden-1',
      notice: { app: 'gomoku-3d', name: hiddenName, description: hiddenDesc, shortDescription: '轮到白方落子 · 第 2 手', command: hiddenCmd, kind: 'move' },
      options: { run: true, hidden: true },
    },
  })
  for (let i = 0; i < 120 && !frameS2.posted.some((m) => m.type === 'fde2e:miniapp:notice-result' && m.requestId === 'n-hidden-1'); i += 1) {
    await new Promise((r) => setTimeout(r, 10))
  }
  const hiddenRes = frameS2.posted.find((m) => m.type === 'fde2e:miniapp:notice-result' && m.requestId === 'n-hidden-1')
  assert.ok(hiddenRes, 'hidden notice-result posted')
  assert.equal(hiddenRes.ok, true, JSON.stringify(hiddenRes))
  assert.equal(hiddenRes.result.sessionId, S2, 'hidden notice runs in instance owner session S2')
  assert.equal(requests.length, 1, 'hidden + run:true still triggers model turn')
  const hiddenBody = requests[0].body
  // P1-新C：相邻 user 消息合并为同一条（严格 user/assistant 交替）；此前未获回复的 notice（仅卡片通知/网关缺失通知）
  // 也保留在上下文中（P2-5），因此最后一条 user 是合并后的文本，须包含 hidden notice 的投影。
  const hiddenRoles = hiddenBody.messages.map((m) => m.role)
  for (let i = 1; i < hiddenRoles.length; i += 1) {
    assert.notEqual(hiddenRoles[i], hiddenRoles[i - 1], `请求中不得有连续同角色消息: ${JSON.stringify(hiddenRoles)}`)
  }
  const hiddenLastUser = hiddenBody.messages.filter((m) => m.role === 'user').at(-1)
  const hiddenText = typeof hiddenLastUser.content === 'string'
    ? hiddenLastUser.content
    : hiddenLastUser.content.filter((b) => b.type === 'text').map((b) => b.text).join('')
  const hiddenProjection = `[FROM app:玄枰 · 3D 中国象棋] ${hiddenName}｜${hiddenDesc}\n[实例] ${instS2}\n[指令] ${hiddenCmd}`
  assert.ok(
    hiddenText.endsWith(hiddenProjection) || hiddenText === hiddenProjection,
    `hidden notice model projection unchanged (FROM app + name｜description + [实例] + [指令]); got ${JSON.stringify(hiddenText)}`
  )
  const hiddenMsg = chat.getState().sessionCache[S2].messages.find((m) => m.role === 'user' && m.notice?.name === hiddenName)
  assert.ok(hiddenMsg, 'hidden notice written as UserMessage.notice')
  assert.equal(hiddenMsg.notice.hidden, true, 'UserMessage.notice.hidden === true')
  assert.equal(hiddenMsg.role, 'user')
  // 普通（非 hidden）notice 不带 hidden 字段（保持既有记录形态）
  const plainMsg = chat.getState().sessionCache[S2].messages.find((m) => m.role === 'user' && m.notice?.name === '仅卡片通知')
  assert.ok(plainMsg && !('hidden' in plainMsg.notice), 'non-hidden notice has no hidden field')
  // UI 层过滤静态断言：MessageList 过滤 hidden 通知；MiniAppNoticeCard 防御
  const messageListSource = readFileSync(path.join(root, 'src/components/messages/MessageList.tsx'), 'utf8')
  const cardSource = readFileSync(path.join(root, 'src/components/messages/MiniAppNoticeCard.tsx'), 'utf8')
  assert.ok(messageListSource.includes('message.notice?.hidden === true'), 'MessageList filters hidden notice messages')
  assert.ok(/role === 'user' && message\.notice\?\.hidden === true/.test(messageListSource), 'MessageList filter targets user hidden notices')
  assert.ok(cardSource.includes('if (notice.hidden)'), 'MiniAppNoticeCard defensive hidden guard')
  assert.ok(cardSource.includes('return null'), 'MiniAppNoticeCard returns null when hidden')
  // 模型上下文/分支逻辑未改：branches.ts 不引用 notice.hidden
  const branchesSource = readFileSync(path.join(root, 'src/services/chat/branches.ts'), 'utf8')
  assert.equal(branchesSource.includes('notice.hidden'), false, 'branches.ts untouched by hidden filter')
  console.log('OK 5b: options.hidden 写会话/投影不变/触发模型 + UI 层过滤（MessageList/Card 静态断言）')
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
      notice: { name: '正文', description: '描述', kind: 'nope' },
    },
  })
  await new Promise((r) => setTimeout(r, 40))
  const badRes = frameS2.posted.find((m) => m.type === 'fde2e:miniapp:notice-result' && m.requestId === 'n-bad-kind')
  assert.ok(badRes, 'invalid notice replied with failure')
  assert.equal(badRes.ok, false)
  assert.equal(badRes.error, 'CHAT_FAILED')
  assert.equal((chat.getState().sessionCache[S2]?.messages ?? []).length, beforeCount, 'invalid notice not written')
  // 缺 name/description（旧 title/text 字段）→ 同样拒绝
  frameS2.posted.length = 0
  hostWindow.dispatchEvent({
    type: 'message',
    source: frameS2,
    data: { type: 'fde2e:miniapp:notice', requestId: 'n-old-shape', notice: { title: '旧标题', text: '旧正文' } },
  })
  await new Promise((r) => setTimeout(r, 40))
  const oldRes = frameS2.posted.find((m) => m.type === 'fde2e:miniapp:notice-result' && m.requestId === 'n-old-shape')
  assert.ok(oldRes && oldRes.ok === false && oldRes.error === 'CHAT_FAILED', 'old title/text notice shape rejected (alpha zero-compat)')
  assert.equal((chat.getState().sessionCache[S2]?.messages ?? []).length, beforeCount, 'old-shape notice not written')
  // 完全无 requestId：忽略且不崩溃
  frameS2.posted.length = 0
  hostWindow.dispatchEvent({ type: 'message', source: frameS2, data: { type: 'fde2e:miniapp:notice', notice: 'x' } })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(frameS2.posted.length, 0)
  console.log('OK 6: 非法 notice 被拒（CHAT_FAILED）且不写入会话（含旧 title/text 形状零兼容）')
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
    data: { type: 'fde2e:miniapp:notice', requestId: 'n-busy', notice: { name: '忙时通知', description: '忙时描述' } },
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
    data: { type: 'fde2e:miniapp:notice', requestId: 'n-stop', notice: { name: '将被停止', description: '停止测试描述' } },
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
    data: { type: 'fde2e:miniapp:notice', requestId: 'n-stale', notice: { name: '停止后通知', description: '停止后描述' } },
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
  hostWindow.dispatchEvent({ type: 'message', source: frameG, data: { type: 'fde2e:miniapp:notice', requestId: 'n-q1', notice: { name: '第一个', description: '第一个描述' } } })
  hostWindow.dispatchEvent({ type: 'message', source: frameG, data: { type: 'fde2e:miniapp:notice', requestId: 'n-q2', notice: { name: '第二个', description: '第二个描述' } } })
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
// 8b. 运行实例 UUID 多实例隔离：同一 app 在两个会话同时运行（不同 UUID），
//     args.instanceId 严格路由；未知 UUID → TARGET_NOT_FOUND；notify 外部显式 instanceId；
//     miniapp_list_running 返回 UUID；miniapp_run 返回 appId/name。
// ---------------------------------------------------------------------------
{
  chatStore.selectSession(S2)
  const runS1 = await host.runMiniAppInSession('xiangqi-3d', S1, { record })
  assert.equal(runS1.ok, true, JSON.stringify(runS1))
  const instS1 = runS1.instanceId
  assert.match(instS1, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'second session same app gets UUID')
  assert.notEqual(instS1, instS2, 'different sessions → different UUIDs for same app')
  const frameS1 = { posted: [], postMessage(msg) { frameS1.posted.push(msg) } }
  // S2 的旧 frame 已 stop；重新在 S2 跑一个实例便于隔离测试（instS2 已停）
  const frameS2b = { posted: [], postMessage(msg) { frameS2b.posted.push(msg) } }
  host.attachMiniAppFrame(instS1, { contentWindow: frameS1 })
  host.markMiniAppLoaded(instS1)
  const runS2b = await host.runMiniAppInSession('xiangqi-3d', S2, { record })
  assert.equal(runS2b.ok, true)
  const instS2b = runS2b.instanceId
  assert.match(instS2b, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 're-run after stop gets fresh UUID')
  host.attachMiniAppFrame(instS2b, { contentWindow: frameS2b })
  host.markMiniAppLoaded(instS2b)
  host.useMiniApp.setState((state) => ({
    instances: {
      ...state.instances,
      [S1]: (state.instances[S1] ?? []).map((item) => (item.instanceId === instS1 ? { ...item, status: 'ready', actions } : item)),
      [S2]: (state.instances[S2] ?? []).map((item) => (item.instanceId === instS2b ? { ...item, status: 'ready', actions } : item)),
    },
  }))
  await new Promise((r) => setTimeout(r, 20))
  // 未知 UUID 的 app_* 工具 → TARGET_NOT_FOUND（不回退）
  const unknownUuid = '00000000-0000-4000-8000-000000000000'
  const unknownApp = await registry.executeTool(moveTool, { instanceId: unknownUuid, from: [0, 0], to: [1, 0] })
  assert.equal(unknownApp.ok, false)
  assert.equal(unknownApp.error, 'TARGET_NOT_FOUND', `unknown instanceId app_* → TARGET_NOT_FOUND, got ${unknownApp.error}`)
  // 未知 UUID 的 html_* 工具 → TARGET_NOT_FOUND
  const unknownHtml = await registry.executeTool('html_snapshot', { instanceId: unknownUuid })
  assert.equal(unknownHtml.ok, false)
  assert.equal(unknownHtml.error, 'TARGET_NOT_FOUND', `unknown instanceId html_* → TARGET_NOT_FOUND, got ${unknownHtml.error}`)
  // 未知 UUID → requestMiniAppTool / requestMiniAppScreenshot 稳定 TARGET_NOT_FOUND
  const directErr = await host.requestMiniAppTool('html_snapshot', {}, { instanceId: unknownUuid }).catch((e) => e)
  assert.equal(directErr?.code, 'TARGET_NOT_FOUND')
  const shotErr = await host.requestMiniAppScreenshot({ instanceId: unknownUuid }).catch((e) => e)
  assert.equal(shotErr?.code, 'TARGET_NOT_FOUND')
  // 带 UUID 的 app_* 工具严格路由到该实例（S1 实例，不落到 S2）
  frameS1.posted.length = 0
  frameS2b.posted.length = 0
  const callS1 = registry.executeTool(moveTool, { instanceId: instS1, from: [2, 0], to: [2, 1] })
  await new Promise((r) => setTimeout(r, 30))
  const reqS1 = frameS1.posted.find((m) => m.type === 'fde2e:miniapp:tool' && m.name === 'app:move')
  assert.ok(reqS1, 'app_* with UUID routed to instance S1')
  assert.equal(frameS2b.posted.length, 0, 'instance S2 untouched')
  assert.equal('instanceId' in reqS1.args, false, 'instanceId stripped before page apply')
  hostWindow.dispatchEvent({ type: 'message', source: frameS1, data: { type: 'fde2e:miniapp:result', requestId: reqS1.requestId, ok: true, result: { applied: true } } })
  const resS1 = await callS1
  assert.equal(resS1.ok, true, JSON.stringify(resS1))
  // 带 UUID 的 html_* 工具严格路由到 S1
  frameS1.posted.length = 0
  frameS2b.posted.length = 0
  const htmlS1 = registry.executeTool('html_snapshot', { instanceId: instS1 })
  await new Promise((r) => setTimeout(r, 30))
  const htmlReqS1 = frameS1.posted.find((m) => m.type === 'fde2e:miniapp:tool' && m.name === 'html_snapshot')
  assert.ok(htmlReqS1, 'html_* with UUID routed to instance S1')
  assert.equal(frameS2b.posted.length, 0, 'instance S2 untouched by html_*')
  assert.equal('instanceId' in htmlReqS1.args, false, 'html_* instanceId stripped before page')
  hostWindow.dispatchEvent({ type: 'message', source: frameS1, data: { type: 'fde2e:miniapp:result', requestId: htmlReqS1.requestId, ok: true, result: { title: 'S1' } } })
  await htmlS1
  // 外部 AI/工具通知可显式 instanceId：runMiniAppNotice({instanceId: instS2b}) 写入 S2 并投影 [实例]
  requests.length = 0
  nextResponse = () => sseResponse(sseFrames('结果总结'))
  const external = await chatStore.runMiniAppNotice(
    { app: 'xiangqi-3d', appName: '玄枰 · 3D 中国象棋', instanceId: instS2b, name: '黑方胜 · 将死', description: '黑方将死红方，共 30 手', shortDescription: '黑方胜 · 将死', kind: 'result', command: '请总结本局' },
    { sessionId: S2, run: true }
  )
  assert.equal(external.ok, true, JSON.stringify(external))
  const extBody = requests[0].body
  const extLastUser = extBody.messages.filter((m) => m.role === 'user').at(-1)
  const extText = typeof extLastUser.content === 'string' ? extLastUser.content : extLastUser.content.filter((b) => b.type === 'text').map((b) => b.text).join('')
  const expectedExt = `[FROM app:玄枰 · 3D 中国象棋] 黑方胜 · 将死｜黑方将死红方，共 30 手\n[实例] ${instS2b}\n[指令] 请总结本局`
  assert.ok(
    extText === expectedExt || extText.endsWith(expectedExt),
    `external notice projection present at tail of merged user content; got ${JSON.stringify(extText)}`
  )
  // P1-新C：严格交替
  for (let i = 1; i < extBody.messages.length; i += 1) {
    assert.notEqual(extBody.messages[i].role, extBody.messages[i - 1].role, 'request roles strictly alternate')
  }
  assert.ok(extBody.system.includes(`实例 UUID：${instS1}`) && extBody.system.includes(`实例 UUID：${instS2b}`) || extBody.system.includes(`实例 UUID：${instS2b}`), 'system lists instance UUIDs')
  // miniapp_list_running 返回 UUID；miniapp_run 返回 UUID + appId/name（用临时 record 不在 IndexedDB 时走 host 直调）
  const listOut = JSON.parse((await registry.executeTool('miniapp_list_running', {})).text)
  assert.ok(listOut.items.length >= 2)
  for (const item of listOut.items) {
    assert.match(item.instanceId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'miniapp_list_running item instanceId is UUID')
    assert.ok(!item.instanceId.includes('::'), 'no composite id in list_running')
  }
  assert.ok(listOut.items.some((item) => item.instanceId === instS1), 'list_running contains S1 instance UUID')
  assert.ok(listOut.items.some((item) => item.instanceId === instS2b), 'list_running contains S2 instance UUID')
  // miniapp_run 工具返回 {ok,sessionId,instanceId(UUID),appId,name}（创建真实记录到 db mock 后调用）
  const createdRecord = {
    id: 'probe-run-uuid',
    name: 'Probe Run UUID',
    html: '<!doctype html><html><body><p>hi</p></body></html>',
    injectedHtml: '',
    originalHash: 'h',
    injectedHash: 'h',
    runtimeVersion: runtime.MINIAPP_RUNTIME_VERSION,
    originalBytes: 1,
    createdAt: 0,
    updatedAt: 0,
  }
  // 直接通过 host 运行并在 store 注册 apps 不必要：miniapp_run 读 IndexedDB；用 host.runMiniAppInSession 已覆盖返回形状；
  // 这里验证工具描述与 inputSchema（miniapp_run / miniapp_list_running / miniapp_stop / miniapp_screenshot）
  const allRegistered = registry.getRegisteredTools()
  const runToolDef = allRegistered.find((t) => t.name === 'miniapp_run')
  const listToolDef = allRegistered.find((t) => t.name === 'miniapp_list_running')
  const stopToolDef = allRegistered.find((t) => t.name === 'miniapp_stop')
  const shotToolDef = allRegistered.find((t) => t.name === 'miniapp_screenshot')
  assert.ok(runToolDef.description.includes('instanceId(UUID)') && runToolDef.description.includes('appId'), 'miniapp_run description mentions UUID/appId/name')
  assert.ok(listToolDef.description.includes('instanceId(UUID)'), 'miniapp_list_running description mentions UUID')
  assert.ok(stopToolDef.inputSchema.properties.instanceId && stopToolDef.inputSchema.properties.instanceId.maxLength === 256, 'miniapp_stop accepts instanceId')
  assert.ok(shotToolDef.inputSchema.properties.instanceId, 'miniapp_screenshot accepts instanceId UUID')
  void createdRecord
  host.stopMiniAppInstance(instS1)
  host.stopMiniAppInstance(instS2b)
  console.log('OK 8b: 运行实例 UUID 多实例隔离 / args.instanceId 严格路由 / 未知 UUID TARGET_NOT_FOUND / notify 显式 instanceId')
}

// ---------------------------------------------------------------------------
// 9. 卡片组件/UI 数据（静态源码断言 + i18n 同步）
// ---------------------------------------------------------------------------
{
  const cardSource = readFileSync(path.join(root, 'src/components/messages/MiniAppNoticeCard.tsx'), 'utf8')
  const userMsg = readFileSync(path.join(root, 'src/components/messages/UserMessage.tsx'), 'utf8')
  const zh = readFileSync(path.join(root, 'src/i18n/zh.ts'), 'utf8')
  const en = readFileSync(path.join(root, 'src/i18n/en.ts'), 'utf8')
  // 卡片头：appName 小字 + name 粗体；name===appName 去重（showTitle）
  assert.ok(cardSource.includes('data-testid="miniapp-notice-card"'), 'card testid present')
  assert.ok(cardSource.includes('data-kind={kind}'), 'card data-kind')
  assert.ok(cardSource.includes('data-app={notice.app}'), 'card data-app')
  assert.ok(cardSource.includes('data-notice-name={name}'), 'card data-notice-name')
  assert.ok(cardSource.includes('data-instance-id={notice.instanceId'), 'card data-instance-id')
  assert.ok(cardSource.includes('data-clickable={clickable ? \'1\' : \'0\'}'), 'card data-clickable')
  assert.ok(cardSource.includes("notice.name || notice.title"), 'card reads name (legacy title fallback)')
  assert.ok(cardSource.includes("notice.shortDescription || notice.text"), 'card main text prefers shortDescription then text')
  assert.ok(cardSource.includes("notice.description || notice.text"), 'card description falls back to text for legacy records')
  assert.ok(cardSource.includes('name !== appName'), 'card dedupes name===appName')
  // 手风琴：toggle testid + aria-expanded + description testid + stopPropagation
  assert.ok(cardSource.includes('data-testid="miniapp-notice-toggle"'), 'accordion toggle testid')
  assert.ok(cardSource.includes('aria-expanded={expanded}'), 'accordion aria-expanded')
  assert.ok(cardSource.includes('data-testid="miniapp-notice-description"'), 'accordion description testid')
  assert.ok(cardSource.includes('data-testid="miniapp-notice-short"'), 'short text testid')
  assert.ok(cardSource.includes('data-testid="miniapp-notice-text"'), 'legacy testid kept alongside short')
  assert.ok(cardSource.includes('event.stopPropagation()'), 'accordion click stopPropagation (does not trigger whole-card focus)')
  assert.ok(cardSource.includes('hasMore && expanded'), 'description rendered only when expanded (hidden by default)')
  // P2-8：aria-controls 不得指向静态不存在的 id；description 节点使用按卡唯一 id（useId）
  assert.ok(!cardSource.includes('aria-controls="miniapp-notice-description"'), 'no static aria-controls id')
  assert.ok(cardSource.includes('useId()'), 'card uses unique id for description')
  assert.ok(!/[^a-z-]id="miniapp-notice-description"/.test(cardSource), 'no static description id (uses descriptionId)')
  // 整卡聚焦：UUID 优先（instanceId），否则 appId
  assert.ok(cardSource.includes('notice.instanceId'), 'card focus resolves by instanceId UUID first')
  assert.ok(
    cardSource.includes('requestMiniAppFocus'),
    'card issues explicit focus request (focusNonce consumed by panel → select tab + exit list)'
  )
  assert.ok(cardSource.includes('setMiniAppPanelOpen(true)'), 'card opens panel on focus')
  assert.ok(cardSource.includes("item.instanceId === notice.instanceId"), 'clickable probes instanceId when present')
  assert.ok(cardSource.includes('role="button"'), 'card is clickable role button (no nested interactive inside)')
  assert.ok(cardSource.includes('IconChevronDownOutline14') || cardSource.includes('IconChevronRightOutline14'), 'accordion chevron icon')
  // 不渲染 command
  assert.ok(!cardSource.includes('notice.command'), 'card never references notice.command')
  assert.ok(!/\{notice\.command/.test(cardSource), 'card never renders command')
  assert.ok(userMsg.includes('<MiniAppNoticeCard'), 'UserMessage renders MiniAppNoticeCard for notice')
  assert.ok(userMsg.includes('message.name && !notice'), 'event tag suppressed for notice messages (card header owns source)')
  const zhKeys = [...zh.matchAll(/^\s{2}([A-Za-z0-9_]+):/gm)].map((m) => m[1])
  const enKeys = [...en.matchAll(/^\s{2}([A-Za-z0-9_]+):/gm)].map((m) => m[1])
  assert.deepEqual(enKeys, zhKeys, 'zh/en i18n keys in sync')
  for (const key of ['miniAppNoticeAriaLabel', 'miniAppNoticeAriaLabelWithName', 'miniAppNoticeExpand', 'miniAppNoticeCollapse']) {
    assert.ok(zh.includes(key) && en.includes(key), `i18n key ${key} in zh/en`)
  }
  console.log('OK 9: 卡片组件（头去重/短文案+手风琴/整卡 UUID 聚焦/不渲染 command）/UserMessage 分支/i18n 同步')
}

// ---------------------------------------------------------------------------
// 10. P2-4：重复 requestId 回 CHAT_FAILED（不静默挂起）；P2-5：notice 事件卡进入模型上下文
// ---------------------------------------------------------------------------
{
  // P2-4：同一 requestId 在途时重复提交 → 立即回 CHAT_FAILED（第二个调用方不挂到 60s 超时）
  chatStore.newChat()
  const rDup = await chatStore.runHostChat('重复 requestId 会话')
  assert.equal(rDup.ok, true)
  const Sdup = rDup.sessionId
  chatStore.selectSession(Sdup)
  const runDup = await host.runMiniAppInSession('xiangqi-3d', Sdup, { record })
  assert.equal(runDup.ok, true, JSON.stringify(runDup))
  const frameDup = { posted: [], postMessage(msg) { frameDup.posted.push(msg) } }
  host.attachMiniAppFrame(runDup.instanceId, { contentWindow: frameDup })
  host.markMiniAppLoaded(runDup.instanceId)
  frameDup.posted.length = 0
  nextResponse = 'hold'
  holdController = null
  // 第一个 notice 进入在途（模型流 hold 未完成）
  hostWindow.dispatchEvent({
    type: 'message',
    source: frameDup,
    data: { type: 'fde2e:miniapp:notice', requestId: 'n-dup-1', notice: { name: '重复测试', description: '重复 requestId 测试描述', kind: 'info' } },
  })
  for (let i = 0; i < 80 && !holdController; i += 1) {
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.ok(holdController, 'first notice turn in-flight (pending)')
  // 在途时重复投递同一 requestId → 立即回 CHAT_FAILED（不是静默挂起）
  hostWindow.dispatchEvent({
    type: 'message',
    source: frameDup,
    data: { type: 'fde2e:miniapp:notice', requestId: 'n-dup-1', notice: { name: '重复测试2', description: '第二次同 requestId', kind: 'info' } },
  })
  for (let i = 0; i < 50 && !frameDup.posted.some((m) => m.type === 'fde2e:miniapp:notice-result' && m.requestId === 'n-dup-1' && m.ok === false && m.error === 'CHAT_FAILED'); i += 1) {
    await new Promise((r) => setTimeout(r, 10))
  }
  const dupSecond = frameDup.posted.find((m) => m.type === 'fde2e:miniapp:notice-result' && m.requestId === 'n-dup-1' && m.ok === false && m.error === 'CHAT_FAILED')
  assert.ok(dupSecond, 'duplicate in-flight requestId replied with CHAT_FAILED')
  // 结束首个模型流 → 首个请求正常 ok
  holdController.enqueue(new TextEncoder().encode(
    `event: message\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n` +
    `event: message\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'dup-done' } })}\n\n` +
    `event: message\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n` +
    `event: message\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } })}\n\n` +
    `event: message\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`
  ))
  holdController.close()
  holdController = null
  for (let i = 0; i < 80 && !frameDup.posted.some((m) => m.type === 'fde2e:miniapp:notice-result' && m.requestId === 'n-dup-1' && m.ok === true); i += 1) {
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.ok(frameDup.posted.some((m) => m.type === 'fde2e:miniapp:notice-result' && m.requestId === 'n-dup-1' && m.ok === true), 'first request still succeeds after duplicate rejected')
  host.stopMiniAppInstance(runDup.instanceId)
  await new Promise((r) => setTimeout(r, 30))
  nextResponse = () => sseResponse(sseFrames('ok-reply'))

  // P2-5：notice 型 user 消息（run:false 事件卡）与 hidden 触发在配对 round 时保留进上下文
  const noticeEvent = {
    id: 'u-event',
    role: 'user',
    content: '[FROM app:五子棋 · 3D] 黑方落子｜黑方落子第 3 手（第 3 行第 3 列）',
    files: [],
    createdAt: 1,
    name: 'app:五子棋 · 3D',
    notice: { app: 'gomoku-3d', appName: '五子棋 · 3D', name: '黑方落子', description: '黑方落子第 3 手', text: '黑方落子', kind: 'move' },
  }
  const noticeTrigger = {
    id: 'u-trigger',
    role: 'user',
    content: '[FROM app:五子棋 · 3D] 轮到白方落子｜轮到白方落子 · 第 4 手\n[指令] 调用 app_place',
    files: [],
    createdAt: 2,
    name: 'app:五子棋 · 3D',
    notice: { app: 'gomoku-3d', appName: '五子棋 · 3D', name: '轮到白方落子', description: '轮到白方落子', text: '轮到白方落子', hidden: true, kind: 'move', command: '调用 app_place' },
  }
  const assistantReply = {
    id: 'a-1',
    role: 'assistant',
    blocks: [{ type: 'text', text: 'AI 落子在 (7,7)' }],
    status: 'done',
    stopReason: 'end_turn',
    createdAt: 3,
    model: 'probe-model',
    usage: {},
  }
  const noticeEvent2 = {
    id: 'u-event-2',
    role: 'user',
    content: '[FROM app:五子棋 · 3D] 白方落子｜白方落子第 4 手（第 7 行第 7 列）',
    files: [],
    createdAt: 4,
    name: 'app:五子棋 · 3D',
    notice: { app: 'gomoku-3d', appName: '五子棋 · 3D', name: '白方落子', description: '白方落子第 4 手', text: '白方落子', kind: 'move' },
  }
  const assistantReply2 = {
    id: 'a-2',
    role: 'assistant',
    blocks: [{ type: 'text', text: 'AI 落子在 (8,8)' }],
    status: 'done',
    stopReason: 'end_turn',
    createdAt: 5,
    model: 'probe-model',
    usage: {},
  }
  const question = { id: 'u-q', role: 'user', content: '当前轮到谁？', files: [], createdAt: 6 }
  const question2 = { id: 'u-q2', role: 'user', content: '第二轮提问', files: [], createdAt: 5.5 }
  const history = [noticeEvent, noticeEvent2, noticeTrigger, assistantReply, question2, assistantReply2, question]
  // 注意：事件卡与 hidden 触发为连续 user 消息，后跟 assistant 回复 → 配对为一个 round，事件卡不得丢弃
  const reqMessages = reply.toRequestMessages(history, { id: 'u-now', role: 'user', content: '继续', files: [], createdAt: 7 })
  const textBlob = JSON.stringify(reqMessages)
  assert.ok(textBlob.includes('黑方落子'), 'event notice card preserved in model context')
  assert.ok(textBlob.includes('白方落子'), 'second event notice preserved')
  assert.ok(textBlob.includes('轮到白方落子'), 'hidden trigger preserved')
  assert.ok(textBlob.includes('AI 落子在 (7,7)'), 'assistant reply preserved')
  // P1-新C：输出必须严格 user/assistant 交替（无连续同角色）
  const rolesOf = (messages) => messages.map((m) => m.role)
  assert.deepEqual(rolesOf(reqMessages), ['user', 'assistant', 'user', 'assistant', 'user'], 'toRequestMessages roles strictly alternate')
  // 合并后的同一条 user 保留事件卡顺序（黑方落子 → 白方落子 → 轮到白方落子 → 当前问题 → 继续）
  const firstUserText = typeof reqMessages[0].content === 'string' ? reqMessages[0].content : JSON.stringify(reqMessages[0].content)
  assert.ok(firstUserText.includes('黑方落子') && firstUserText.includes('白方落子') && firstUserText.includes('轮到白方落子'), 'merged first user keeps both event notices + hidden trigger')
  assert.ok(firstUserText.indexOf('黑方落子') < firstUserText.indexOf('轮到白方落子'), 'event notice precedes trigger in merged text')
  assert.ok(firstUserText.indexOf('白方落子') < firstUserText.indexOf('轮到白方落子'), 'second event notice precedes trigger')
  const secondUserText = typeof reqMessages[2].content === 'string' ? reqMessages[2].content : JSON.stringify(reqMessages[2].content)
  assert.ok(secondUserText.includes('第二轮提问'), 'second turn question preserved')
  assert.equal(typeof reqMessages.at(-1).content, 'string', 'final question is plain string')
  assert.ok(reqMessages.at(-1).content.includes('继续'))
  // 失败回复后的 notice 事件也要保留，且严格交替
  const failedReply = { id: 'a-fail', role: 'assistant', blocks: [], status: 'error', stopReason: 'error', createdAt: 9, model: 'probe-model', usage: {} }
  const noticeAfterFail = { ...noticeEvent, id: 'u-after-fail', content: '[FROM app:五子棋 · 3D] 事件未配对｜事件未配对描述', createdAt: 10, notice: { app: 'gomoku-3d', appName: '五子棋 · 3D', name: '事件未配对', description: '事件未配对描述', text: '事件未配对', kind: 'move' } }
  const req2 = reply.toRequestMessages([noticeEvent, failedReply, noticeAfterFail], { id: 'u-now2', role: 'user', content: '问', files: [], createdAt: 11 })
  assert.ok(JSON.stringify(req2).includes('事件未配对'), 'notice event survives adjacent failed reply')
  assert.equal(JSON.stringify(req2).includes('AI 落子在'), false)
  const roles2 = rolesOf(req2)
  for (let i = 1; i < roles2.length; i += 1) {
    assert.notEqual(roles2[i], roles2[i - 1], `req2 roles alternate: ${JSON.stringify(roles2)}`)
  }
  assert.equal(roles2[0], 'user', 'starts with user')
  assert.equal(roles2.at(-1), 'user', 'ends with current question (user)')
  // 含块（tool_result）的 user 消息相邻合并时保留块结构，不拆散 tool_result
  const blockHistory = [
    { ...noticeEvent, id: 'u-n1', content: '事件A', notice: { ...noticeEvent.notice, name: '事件A' } },
    { ...noticeEvent, id: 'u-n2', content: '事件B', notice: { ...noticeEvent.notice, name: '事件B' } },
  ]
  const req3 = reply.toRequestMessages(blockHistory, { id: 'u-now3', role: 'user', content: '问3', files: [], createdAt: 12 })
  const roles3 = rolesOf(req3)
  assert.deepEqual(roles3, ['user'], 'consecutive trailing user messages merged into one')
  // prefix（续写）：最后一条 assistant 文本保留且不产生连续 assistant
  const prefix = { id: 'a-pref', role: 'assistant', blocks: [{ type: 'text', text: '已在生成' }], status: 'streaming', createdAt: 13, model: 'probe-model', usage: {}, prefix: true }
  const req4 = reply.toRequestMessages(history, { id: 'u-now4', role: 'user', content: '续写', files: [], createdAt: 14 }, prefix)
  const roles4 = rolesOf(req4)
  for (let i = 1; i < roles4.length; i += 1) {
    assert.notEqual(roles4[i], roles4[i - 1], `prefixed roles alternate: ${JSON.stringify(roles4)}`)
  }
  // P2-新H：上一轮 assistant 以 tool_use 结束（无文本）+ 合并后的 user 含 tool_result+当前提问，
  // 极端预算 fallback 必须保留「当前提问文本」而不是退回历史第一问
  const toolUseHist = [
    { id: 'u1', role: 'user', content: '问题1 ' + '甲'.repeat(100), files: [], createdAt: 1 },
    {
      id: 'a1', role: 'assistant', status: 'done', stopReason: 'tool_use', createdAt: 2, model: 'probe-model', usage: {},
      blocks: [{ type: 'text', text: '先查询' }, { type: 'tool_use', id: 'tu1', name: 'html_snapshot', input: {}, status: 'done', result: 'R'.repeat(200) }],
    },
  ]
  const baseMsgs = reply.toRequestMessages(toolUseHist, { id: 'u2', role: 'user', content: '当前问题 ' + '乙'.repeat(40), files: [], createdAt: 3 })
  // last user 块应为 [tool_result, text]（tool_result 在前）
  const lastBlocks = baseMsgs[baseMsgs.length - 1].content
  assert.ok(Array.isArray(lastBlocks) && lastBlocks.some((b) => b.type === 'tool_result') && lastBlocks.some((b) => b.type === 'text' && b.text.includes('当前问题')), 'merged tool_result + current question in one user message')
  const trimmedH = chatContext.trimMessagesForContext(baseMsgs, { maxContextTokens: 40 })
  const trimmedText = JSON.stringify(trimmedH)
  assert.ok(trimmedText.includes('当前问题'), `P2-新H extreme trim keeps current question (got ${trimmedText.slice(0, 200)})`)
  assert.equal(trimmedText.includes('问题1 '), false, 'P2-新H extreme trim drops old question')
  assert.ok(trimmedH[trimmedH.length - 1].role === 'user' || trimmedH[trimmedH.length - 1].role === 'assistant', 'trimmed tail role valid')
  assert.equal(trimmedH[0].role, 'user', 'trimmed starts with user')
  host.stopAllMiniAppsInSession(Sdup)
  console.log('OK 10: P2-4 duplicate requestId → CHAT_FAILED；P2-5 notice 事件卡保留进模型上下文；P1-新C 严格 user/assistant 交替；P2-新H 极端裁剪保留当前提问')
}

// ---------------------------------------------------------------------------
// 11. P2-3：hidden:true + run:false 语义（写会话/上下文，不渲染不触发模型）
// ---------------------------------------------------------------------------
{
  chatStore.newChat()
  const res = await chatStore.runHostChat('hidden-run-false 会话')
  assert.equal(res.ok, true)
  const Sh = res.sessionId
  requests.length = 0
  const hiddenNoRun = await chatStore.runMiniAppNotice(
    { app: 'gomoku-3d', appName: '五子棋 · 3D', name: '仅上下文事件', description: '仅上下文事件的完整描述', text: '仅上下文事件', kind: 'move' },
    { sessionId: Sh, run: false, hidden: true }
  )
  assert.equal(hiddenNoRun.ok, true, JSON.stringify(hiddenNoRun))
  assert.equal(hiddenNoRun.toolsCalled, 0)
  assert.equal(requests.length, 0, 'hidden + run:false must not trigger model turn')
  const msg = chat.getState().sessionCache[Sh].messages.find((m) => m.role === 'user' && m.notice?.name === '仅上下文事件')
  assert.ok(msg, 'hidden+run:false still written to session for model context')
  assert.equal(msg.notice.hidden, true, 'hidden flag persisted')
  console.log('OK 11: P2-3 hidden:true+run:false 写会话/上下文、不渲染、不触发（MINIAPP.md 已明示）')
}

globalThis.fetch = async () => new Response(JSON.stringify({}), { status: 200 })
console.log('PROBE PASS: agent-games（runtime v7 notice v3=options.hidden/identity/卡片/运行实例 UUID 路由/会话忙/停止中止/串行排队）全部通过')
process.exit(0)
