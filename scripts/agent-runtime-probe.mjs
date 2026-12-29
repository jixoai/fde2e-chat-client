/**
 * Agent runtime 探针（Node，无浏览器；rspack node bundle + 内存 idb/db mock）：
 *   node scripts/agent-runtime-probe.mjs
 *
 * 覆盖：
 * 1) backgroundSessions 状态机：pin/unpin/close/dismissed/noteActivity/noteMiniApp/reset
 * 2) runMiniAppInSession：每会话上限 4、幂等、stop、MINIAPP_LIMIT_REACHED
 * 3) 注册表含 miniapp_* / session_* 且 listTools/getToolSummaries 可见
 * 4) miniapp_create/update/delete/list/get/run/stop/list_running 走通（内存 idb mock）
 * 5) session_send_message 注入目标会话（user name=session:..., 内容 [FROM session:...]），忙返回 SESSION_BUSY
 * 6) 全局订阅 session:inbox 只创建一次 & SSE 帧路由（messageId 去重、目标不存在/忙错误码）
 * 7) session_list 含 background/streaming/runningApps
 */
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'agent-runtime-probe-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

const entry = path.join(outDir, 'entry.ts')
writeFileSync(
  entry,
  `export * as chatStore from '${root}/src/services/chat/store.ts'
export * as background from '${root}/src/services/chat/backgroundSessions.ts'
export * as sessionTools from '${root}/src/services/chat/sessionTools.ts'
export * as host from '${root}/src/services/miniapp/host.ts'
export * as storage from '${root}/src/services/miniapp/storage.ts'
export * as manager from '${root}/src/services/miniapp/managerTools.ts'
export * as registry from '${root}/src/services/webmcp/registry.ts'
export * as someevents from '${root}/src/services/events/someevents.ts'
export * as config from '${root}/src/services/config.ts'
export * as hive from '${root}/src/services/hive.ts'
export * as dbMock from '${root}/scripts/__hostchat-db-mock.ts'
export * as idbMock from '${root}/scripts/__idb-mock.ts'
export * as runtime from '${root}/src/services/miniapp/runtime.ts'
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

// 浏览器环境垫片（与 host-chat-probe 一致）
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
if (typeof globalThis.window === 'undefined') {
  const listeners = new Map()
  globalThis.window = {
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
}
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
const {
  chatStore,
  background,
  host,
  storage,
  manager,
  registry,
  someevents,
  config,
  hive,
  dbMock,
  idbMock,
  sessionTools,
} = mod
void manager
process.on('exit', () => rmSync(outDir, { recursive: true, force: true }))

// 登录态与网关配置（someevents SSE 连接与 chat 回复都需要）
hive.useHiveSession.setState({ token: 'probe-token', account: { id: 'acct-a', username: 'alice', displayName: 'Alice' } })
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

// ---------------------------------------------------------------------------
// 1. backgroundSessions 状态机
// ---------------------------------------------------------------------------
{
  const bg = background
  bg.resetBackgroundSessions()
  assert.deepEqual(bg.listBackgroundSessions(), [])
  assert.equal(bg.isBackgroundSession('a'), false)
  bg.pinBackgroundSession('a')
  assert.deepEqual(bg.listBackgroundSessions(), ['a'])
  assert.equal(bg.isBackgroundSession('a'), true)
  bg.pinBackgroundSession('b')
  assert.deepEqual(bg.listBackgroundSessions(), ['a', 'b'])
  bg.unpinBackgroundSession('a')
  assert.deepEqual(bg.listBackgroundSessions(), ['b'])
  assert.equal(bg.useBackgroundSessions.getState().dismissed.has('a'), false, 'unpin does not dismiss')
  bg.noteSessionActivity('c')
  assert.deepEqual(bg.listBackgroundSessions(), ['b', 'c'])
  bg.closeBackgroundSession('b')
  assert.deepEqual(bg.listBackgroundSessions(), ['c'])
  assert.equal(bg.useBackgroundSessions.getState().dismissed.has('b'), true)
  // 手动关闭后对话活动不再自动加入
  bg.noteSessionActivity('b')
  assert.deepEqual(bg.listBackgroundSessions(), ['c'])
  // 手动 pin 清除 dismissed 并重新加入
  bg.pinBackgroundSession('b')
  assert.deepEqual(bg.listBackgroundSessions(), ['c', 'b'])
  assert.equal(bg.useBackgroundSessions.getState().dismissed.has('b'), false)
  // 运行小程序：自动加入并清除 dismissed
  bg.closeBackgroundSession('b')
  assert.equal(bg.useBackgroundSessions.getState().dismissed.has('b'), true)
  bg.noteSessionMiniApp('b')
  assert.deepEqual(bg.listBackgroundSessions(), ['c', 'b'])
  assert.equal(bg.useBackgroundSessions.getState().dismissed.has('b'), false)
  bg.resetBackgroundSessions()
  assert.deepEqual(bg.listBackgroundSessions(), [])
  assert.equal(bg.useBackgroundSessions.getState().dismissed.size, 0)
  console.log('OK 1: backgroundSessions 状态机')
}

// ---------------------------------------------------------------------------
// 2. 注册表含 miniapp_* / session_* 且 listTools 可见
// ---------------------------------------------------------------------------
{
  const summaries = registry.getToolSummaries()
  const names = summaries.map((t) => t.name)
  for (const name of manager.MINIAPP_MANAGER_TOOL_NAMES) {
    assert.ok(names.includes(name), `missing ${name}`)
  }
  for (const name of sessionTools.SESSION_TOOL_NAMES ?? ['session_list', 'session_send_message', 'session_stop', 'session_set_background']) {
    assert.ok(names.includes(name), `missing ${name}`)
  }
  // 工具数：24 trade + 5 someevents + 8 miniapp + 4 session + 7 html（chat store 注册）= 48
  assert.equal(registry.getRegisteredTools().length, 48, 'tool count 48')
  assert.ok(summaries.some((t) => t.name === 'miniapp_list' && t.source === 'custom'))
  console.log('OK 2: 注册表工具清单与 listTools 可见')
}

// ---------------------------------------------------------------------------
// 3. miniapp_create / list / get / update / run / list_running / stop / delete
// ---------------------------------------------------------------------------
const HTML_A = '<!doctype html><html><body><h1>Agent Probe</h1><div id="x">hello</div></body></html>'
const HTML_B = '<!doctype html><html><body><h1>Agent Probe Updated</h1><p>v2</p></body></html>'
let createdA = null
let createdB = null
{
  const outcome = await registry.executeTool('miniapp_create', {
    html: HTML_A,
    name: 'probe-app',
    description: '探针小程序',
  })
  assert.equal(outcome.ok, true, JSON.stringify(outcome))
  const out = JSON.parse(outcome.text)
  assert.equal(out.ok, true)
  assert.ok(out.id)
  createdA = out.id
  assert.equal(out.name, 'probe-app')

  // 校验失败（空/非法 HTML）返回稳定错误码
  const bad = await registry.executeTool('miniapp_create', { html: 'no html tags here' })
  assert.equal(bad.ok, true)
  const badOut = JSON.parse(bad.text)
  assert.ok(badOut.error, 'invalid html returns error code')
  assert.ok(badOut.message)

  // miniapp_list
  const listOut = JSON.parse((await registry.executeTool('miniapp_list', {})).text)
  assert.ok(listOut.items.some((item) => item.id === createdA && item.name === 'probe-app' && item.description === '探针小程序' && item.bytes > 0))
  // miniapp_get
  const getOut = JSON.parse((await registry.executeTool('miniapp_get', { id: createdA, includeHtml: true })).text)
  assert.equal(getOut.id, createdA)
  assert.equal(getOut.name, 'probe-app')
  assert.equal(getOut.description, '探针小程序')
  assert.ok(getOut.html.includes('<h1>Agent Probe</h1>'))
  assert.ok(getOut.bytes > 0)
  const getNoHtml = JSON.parse((await registry.executeTool('miniapp_get', { id: createdA })).text)
  assert.equal('html' in getNoHtml, false)
  const notFound = JSON.parse((await registry.executeTool('miniapp_get', { id: 'html-nope' })).text)
  assert.equal(notFound.error, 'MINIAPP_NOT_FOUND')

  // miniapp_update：改 name/description
  const upd = JSON.parse((await registry.executeTool('miniapp_update', { id: createdA, name: 'probe-app-renamed', description: '新描述' })).text)
  assert.equal(upd.ok, true, JSON.stringify(upd))
  assert.equal(upd.name, 'probe-app-renamed')
  const get2 = JSON.parse((await registry.executeTool('miniapp_get', { id: createdA })).text)
  assert.equal(get2.name, 'probe-app-renamed')
  assert.equal(get2.description, '新描述')

  // miniapp_update：改 html（保持 id 不变）
  const upd2 = JSON.parse((await registry.executeTool('miniapp_update', { id: createdA, html: HTML_B })).text)
  assert.equal(upd2.ok, true, JSON.stringify(upd2))
  assert.equal(upd2.id, createdA, 'html update keeps id')
  const get3 = JSON.parse((await registry.executeTool('miniapp_get', { id: createdA, includeHtml: true })).text)
  assert.ok(get3.html.includes('Agent Probe Updated'))
  // 非法 html 更新失败且保留旧内容
  const updBad = JSON.parse((await registry.executeTool('miniapp_update', { id: createdA, html: '<iframe src="https://x.test"></iframe>' })).text)
  assert.ok(updBad.error, 'unsafe html rejected')
  const get4 = JSON.parse((await registry.executeTool('miniapp_get', { id: createdA, includeHtml: true })).text)
  assert.ok(get4.html.includes('Agent Probe Updated'), 'failed update does not change html')

  // 第二个用于上限测试的 app
  const second = JSON.parse((await registry.executeTool('miniapp_create', { html: HTML_A.replace('Agent Probe', 'Second'), name: 'second-app' })).text)
  createdB = second.id
  assert.ok(createdB && createdB !== createdA)
  console.log('OK 3: miniapp_create/list/get/update 走通')
}
void storage
void idbMock

// ---------------------------------------------------------------------------
// 4. 初始化 chat store（会话 S1/S2），测试 run/上限/幂等/list_running/stop + 后台运行
// ---------------------------------------------------------------------------
const chat = chatStore.useChatStore
await chatStore.initChat()
assert.equal(chat.getState().ready, true)
assert.equal(chat.getState().activeId, null)

const makeSession = (id, title) => ({
  id,
  title,
  createdAt: Date.now(),
  updatedAt: Date.now(),
  messages: [],
  rootMessageId: null,
})
// 通过发消息/runHostChat 建会话会触发 SSE……这里直接落 db mock 再 init 不可行，使用 chat store 的
// selectSession 需要 sessions 列表存在：用 runHostChat 建两个会话（需 mock SSE）。
let sseFrames = (replyText) => [
  { data: { type: 'message_start', message: { id: 'm1', model: 'probe-model', usage: {} } } },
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
let fetchMode = 'ok'
let streamHold = null
const baseFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  const u = String(url)
  if (u.includes('/api/chat/events/subscriptions')) {
    if (init?.method === 'POST') {
      const body = init.body ? JSON.parse(init.body) : {}
      return new Response(JSON.stringify({ subscription: { ...body, createdAt: new Date().toISOString() } }), { status: 201, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  if (u.includes('/api/chat/events/publish')) {
    const body = init?.body ? JSON.parse(init.body) : {}
    return new Response(JSON.stringify({ event: { seq: 1, topic: body.topic, data: body.data, createdAt: new Date().toISOString() } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  if (u.includes('/v1/messages')) {
    if (fetchMode === 'hold') {
      return new ReadableStreamResponse()
    }
    return sseResponse(sseFrames('ok-reply'))
  }
  return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } })
}
// 用于 session_send_message 忙场景：返回一个不结束的 SSE 流
class ReadableStreamResponse extends Response {
  constructor() {
    const encoder = new TextEncoder()
    super(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm-hold', model: 'probe-model', usage: {} } })}\n\n`))
          streamHold = controller
        },
      }),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
    )
  }
}

// 建两个会话（runHostChat 会复用当前活跃会话，建 S2 前先 newChat）
const r1 = await chatStore.runHostChat('会话 S1 首条')
assert.equal(r1.ok, true)
const S1 = r1.sessionId
chatStore.newChat()
const r2 = await chatStore.runHostChat('会话 S2 首条')
assert.equal(r2.ok, true)
const S2 = r2.sessionId
assert.notEqual(S1, S2)
// runHostChat 使会话自动进入后台运行
assert.ok(background.isBackgroundSession(S1))
assert.ok(background.isBackgroundSession(S2))
// 清空后台与 dismissed 以便精确测试 run 自动加入
background.resetBackgroundSessions()
background.closeBackgroundSession(S1)

// 需要 S1 存在且加载：切到 S1（新的 runMiniApp 用 sessionId 显式）
{
  // 同一 app 在同会话幂等
  const a1 = await registry.executeTool('miniapp_run', { id: createdA, sessionId: S1 })
  assert.equal(a1.ok, true, JSON.stringify(a1))
  const p1 = JSON.parse(a1.text)
  assert.equal(p1.ok, true)
  assert.equal(p1.sessionId, S1)
  assert.ok(background.isBackgroundSession(S1), 'running miniapp auto-adds session to background')
  assert.equal(background.useBackgroundSessions.getState().dismissed.has(S1), false, 'clears dismissed')
  const a2 = JSON.parse((await registry.executeTool('miniapp_run', { id: createdA, sessionId: S1 })).text)
  assert.equal(a2.instanceId, p1.instanceId, 'same app in same session idempotent')
  assert.equal(host.getSessionRunningCount(S1), 1)

  // 补齐到 4 个并验证上限
  const extraIds = []
  for (let i = 1; i <= 3; i += 1) {
    const created = JSON.parse((await registry.executeTool('miniapp_create', { html: HTML_A.replace('Agent Probe', `Extra ${i}`), name: `extra-${i}` })).text)
    extraIds.push(created.id)
    const r = JSON.parse((await registry.executeTool('miniapp_run', { id: created.id, sessionId: S1 })).text)
    assert.equal(r.ok, true, JSON.stringify(r))
  }
  assert.equal(host.getSessionRunningCount(S1), 4)
  // 第 5 个拒绝
  const fifthCreated = JSON.parse((await registry.executeTool('miniapp_create', { html: HTML_A.replace('Agent Probe', 'Fifth'), name: 'fifth' })).text)
  const fifth = JSON.parse((await registry.executeTool('miniapp_run', { id: fifthCreated.id, sessionId: S1 })).text)
  assert.equal(fifth.error, 'MINIAPP_LIMIT_REACHED')
  assert.match(fifth.message, /4/)

  // miniapp_list_running
  const running = JSON.parse((await registry.executeTool('miniapp_list_running', { sessionId: S1 })).text)
  assert.equal(running.items.length, 4)
  assert.ok(running.items.every((item) => item.sessionId === S1 && item.appId && item.status === 'loading'))
  assert.equal(running.sessions[S1], 4)

  // miniapp_stop（按 appId + sessionId 停一个）
  const stopOne = JSON.parse((await registry.executeTool('miniapp_stop', { appId: extraIds[0], sessionId: S1 })).text)
  assert.equal(stopOne.ok, true)
  assert.equal(stopOne.stopped, 1)
  assert.equal(host.getSessionRunningCount(S1), 3)
  // 释放后可再运行第五个
  const fifthAgain = JSON.parse((await registry.executeTool('miniapp_run', { id: fifthCreated.id, sessionId: S1 })).text)
  assert.equal(fifthAgain.ok, true, JSON.stringify(fifthAgain))
  assert.equal(host.getSessionRunningCount(S1), 4)
  // 按 sessionId 停全部
  const stopAll = JSON.parse((await registry.executeTool('miniapp_stop', { sessionId: S1 })).text)
  assert.equal(stopAll.stopped, 4)
  assert.equal(host.getSessionRunningCount(S1), 0)

  // miniapp_run 无活跃会话 → 自动新建会话承载并设为 activeId（Owner：体验统一）
  chatStore.newChat()
  assert.equal(chat.getState().activeId, null)
  const sessionsBeforeAuto = chat.getState().sessions.length
  const autoRun = JSON.parse((await registry.executeTool('miniapp_run', { id: createdA })).text)
  assert.equal(autoRun.ok, true, JSON.stringify(autoRun))
  assert.ok(autoRun.sessionId, 'auto-created sessionId returned')
  assert.equal(chat.getState().activeId, autoRun.sessionId, 'auto-created session becomes activeId')
  assert.equal(chat.getState().sessions.length, sessionsBeforeAuto + 1, 'new session created')
  const autoTitle = chat.getState().sessions.find((item) => item.id === autoRun.sessionId)?.title
  assert.equal(autoTitle, 'probe-app-renamed', 'auto session title from app name')
  assert.ok(chat.getState().sessionCache[autoRun.sessionId], 'auto session cached (messages/rootMessageId)')
  assert.equal(host.getSessionRunningCount(autoRun.sessionId), 1, 'instance runs in auto-created session')
  assert.ok(background.isBackgroundSession(autoRun.sessionId), 'auto session enters background')
  // 直接调用 runMiniAppInSession(appId, null) 也自动建会话
  chatStore.newChat()
  assert.equal(chat.getState().activeId, null)
  const directNull = await host.runMiniAppInSession(createdA, null, { record: { id: createdA, name: 'direct-null', html: '', injectedHtml: '', originalHash: 'h', injectedHash: 'h', runtimeVersion: 2, originalBytes: 1, createdAt: 0, updatedAt: 0 } })
  assert.equal(directNull.ok, true, JSON.stringify(directNull))
  assert.equal(chat.getState().activeId, directNull.sessionId, 'runMiniAppInSession(null) creates + activates session')
  assert.equal(host.getSessionRunningCount(directNull.sessionId), 1)
  host.stopMiniAppInSession(createdA, directNull.sessionId)
  // 恢复 S2 为活跃（selectSession 仅选择 activeId 不切换数据）
  chatStore.selectSession(S2)
  assert.equal(chat.getState().activeId, S2)
  // 清理自动会话的实例，避免干扰后续计数
  host.stopAllMiniAppsInSession(autoRun.sessionId)
  background.dropBackgroundSession(autoRun.sessionId)
  background.dropBackgroundSession(directNull.sessionId)

  // 删除：先运行后删除，实例被停且记录移除
  const runBeforeDel = JSON.parse((await registry.executeTool('miniapp_run', { id: createdB, sessionId: S2 })).text)
  assert.equal(runBeforeDel.ok, true)
  assert.equal(host.getSessionRunningCount(S2), 1)
  const del = JSON.parse((await registry.executeTool('miniapp_delete', { id: createdB })).text)
  assert.equal(del.ok, true)
  assert.equal(host.getSessionRunningCount(S2), 0, 'delete stops running instances')
  const listAfterDel = JSON.parse((await registry.executeTool('miniapp_list', {})).text)
  assert.ok(!listAfterDel.items.some((item) => item.id === createdB), 'deleted app gone from list')
  const delAgain = JSON.parse((await registry.executeTool('miniapp_delete', { id: createdB })).text)
  assert.equal(delAgain.error, 'MINIAPP_NOT_FOUND')
  console.log('OK 4: run/上限 4/幂等/list_running/stop/delete 与后台自动加入')
}

// ---------------------------------------------------------------------------
// 4b. 删除会话清理：removeSession 停止该会话实例并从后台运行 ids 移除（dropBackgroundSession）
// ---------------------------------------------------------------------------
{
  // dropBackgroundSession 语义：从 ids 与 dismissed 都移除，不触发其它副作用
  background.resetBackgroundSessions()
  background.pinBackgroundSession(S1)
  background.closeBackgroundSession(S1)
  assert.equal(background.useBackgroundSessions.getState().dismissed.has(S1), true)
  assert.equal(background.isBackgroundSession(S1), false)
  background.dropBackgroundSession(S1)
  assert.equal(background.useBackgroundSessions.getState().dismissed.has(S1), false, 'drop clears dismissed')
  assert.equal(background.isBackgroundSession(S1), false)
  assert.ok(typeof background.dropBackgroundSession === 'function')
  // 创建临时会话 V，在 V 中运行小程序并 pin，再 removeSession(V)：
  chatStore.newChat()
  const vRes = await chatStore.runHostChat('待删除会话 V')
  assert.equal(vRes.ok, true)
  const V = vRes.sessionId
  const runV = JSON.parse((await registry.executeTool('miniapp_run', { id: createdA, sessionId: V })).text)
  assert.equal(runV.ok, true, JSON.stringify(runV))
  assert.equal(host.getSessionRunningCount(V), 1)
  assert.ok(background.isBackgroundSession(V))
  const removed = await chatStore.removeSession(V)
  assert.equal(removed, true, 'removeSession succeeds')
  assert.equal(host.getSessionRunningCount(V), 0, 'removed session stops its miniapp instances')
  assert.ok(!host.getRunningInstances().some((item) => item.sessionId === V), 'no ghost instances listed')
  assert.ok(!background.listBackgroundSessions().includes(V), 'background ids cleaned')
  assert.equal(background.useBackgroundSessions.getState().dismissed.has(V), false, 'dismissed cleaned')
  assert.ok(!chat.getState().sessions.some((item) => item.id === V), 'session removed from list')
  const runningAfterRemove = JSON.parse((await registry.executeTool('miniapp_list_running', {})).text)
  assert.ok(!runningAfterRemove.items.some((item) => item.sessionId === V), 'miniapp_list_running has no removed session')
  console.log('OK 4b: removeSession 停实例 + dropBackgroundSession 清理')
}

// ---------------------------------------------------------------------------
// 5. session_list / session_set_background
// ---------------------------------------------------------------------------
{
  // 新建一个不在后台运行的会话 S4：backgroundOnly 不应包含它（先清空 activeId 避免复用）
  chatStore.newChat()
  const r4 = await chatStore.runHostChat('会话 S4 非后台')
  assert.equal(r4.ok, true)
  const S4 = r4.sessionId
  // runHostChat 在 streamReply 结束时会 noteSessionActivity(S4)，需在完成后再 close 手动关闭
  background.closeBackgroundSession(S4)
  assert.equal(background.isBackgroundSession(S4), false)
  background.resetBackgroundSessions()
  background.pinBackgroundSession(S1)
  const listAll = JSON.parse((await registry.executeTool('session_list', {})).text)
  assert.ok(listAll.items.some((item) => item.sessionId === S1))
  const itemS1 = listAll.items.find((item) => item.sessionId === S1)
  assert.equal(itemS1.background, true)
  assert.equal(typeof itemS1.streaming, 'boolean')
  assert.ok(Array.isArray(itemS1.runningApps))
  assert.ok(listAll.backgroundIds.includes(S1))
  const bgOnly = JSON.parse((await registry.executeTool('session_list', { backgroundOnly: true })).text)
  assert.ok(bgOnly.items.every((item) => item.background === true))
  assert.ok(bgOnly.items.some((item) => item.sessionId === S1))
  assert.ok(!bgOnly.items.some((item) => item.sessionId === S4))
  assert.ok(!bgOnly.items.some((item) => item.sessionId === S2))

  // session_set_background 手动 pin/unpin
  background.resetBackgroundSessions()
  const pin = JSON.parse((await registry.executeTool('session_set_background', { sessionId: S1, background: true })).text)
  assert.equal(pin.ok, true)
  assert.equal(pin.background, true)
  assert.ok(background.isBackgroundSession(S1))
  const unpin = JSON.parse((await registry.executeTool('session_set_background', { sessionId: S1, background: false })).text)
  assert.equal(unpin.ok, true)
  assert.equal(unpin.background, false)
  assert.equal(background.isBackgroundSession(S1), false)
  console.log('OK 5: session_list / session_set_background')
}

// ---------------------------------------------------------------------------
// 6. session_send_message：注入目标会话、忙返回 SESSION_BUSY、全局 session:inbox 订阅与路由
// ---------------------------------------------------------------------------
{
  // 订阅只创建一次：确保 SSE 已连接
  someevents.useSomeEvents.setState({ connected: false })
  await someevents.ensureSessionInboxSubscription()
  someevents.useSomeEvents.setState({ connected: true })
  const beforeSubs = someevents.someevents.list().length
  await someevents.ensureSessionInboxSubscription()
  await someevents.ensureSessionInboxSubscription()
  assert.equal(someevents.someevents.list().length, beforeSubs, 'session:inbox subscription created once')
  assert.ok(someevents.someevents.list().some((s) => s.subid === 'session-inbox' && s.from === 'session:inbox' && s.topic === 'session:inbox'))

  // SSE 帧通过全局订阅路由：from=session:inbox → data {type:'session.message',...}
  chatStore.newChat()
  const S3Res = await chatStore.runHostChat('目标会话 S3')
  assert.equal(S3Res.ok, true)
  const S3 = S3Res.sessionId
  const beforeS3 = chat.getState().sessionCache[S3].messages.length
  const msgId = 'm-sse-1'
  await someevents.__handleLiveFrameForTest({
    seq: 9400,
    topic: 'session:inbox',
    subid: 'session-inbox',
    from: 'session:inbox',
    data: { type: 'session.message', toSessionId: S3, fromSessionId: S2, text: '来自 SSE 的消息', messageId: msgId },
  })
  await new Promise((r) => setTimeout(r, 100))
  let s3State = chat.getState().sessionCache[S3]
  const injected = s3State.messages.find(
    (m) => m.role === 'user' && m.content === `[FROM session:${S2}]\n来自 SSE 的消息`
  )
  assert.ok(injected, 'injected user message with [FROM session:<fromSessionId>] content')
  assert.equal(injected.name, `session:${S2}`)
  assert.ok(s3State.messages.length > beforeS3)
  assert.ok(s3State.messages.some((m) => m.role === 'assistant'))

  // 同 messageId 重复帧不重复注入
  const afterCount = chat.getState().sessionCache[S3].messages.length
  await someevents.__handleLiveFrameForTest({
    seq: 9401,
    topic: 'session:inbox',
    subid: 'session-inbox',
    from: 'session:inbox',
    data: { type: 'session.message', toSessionId: S3, fromSessionId: S2, text: '来自 SSE 的消息', messageId: msgId },
  })
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(chat.getState().sessionCache[S3].messages.length, afterCount, 'duplicate messageId not reinjected')

  // from===to 被拒
  const selfRoute = await someevents.routeCrossSessionMessage({ type: 'session.message', toSessionId: S3, fromSessionId: S3, text: 'x', messageId: 'm-self' })
  assert.equal(selfRoute.ok, false)

  // session_send_message：正常注入（本地兜底）
  const sendOut = JSON.parse((await registry.executeTool('session_send_message', { sessionId: S1, text: '来自 S3 的跨会话消息', fromSessionId: S3 })).text)
  assert.equal(sendOut.ok, true, JSON.stringify(sendOut))
  assert.equal(sendOut.sessionId, S1)
  await new Promise((r) => setTimeout(r, 100))
  const s1State = chat.getState().sessionCache[S1]
  const s1User = s1State.messages.find((m) => m.role === 'user' && m.content === `[FROM session:${S3}]\n来自 S3 的跨会话消息`)
  assert.ok(s1User, 'session_send_message injected into target session')
  assert.equal(s1User.name, `session:${S3}`)

  // 不存在会话
  const notFound = JSON.parse((await registry.executeTool('session_send_message', { sessionId: 'no-such-session', text: 'hi' })).text)
  assert.equal(notFound.error, 'SESSION_NOT_FOUND')

  // 忙：在 S2 上开始生成（hold），向 S2 发消息 → SESSION_BUSY
  chatStore.selectSession(S2)
  fetchMode = 'hold'
  const busyRun = chatStore.runHostChat('hold turn')
  await new Promise((r) => setTimeout(r, 50))
  assert.ok(chat.getState().streaming[S2], 'S2 is streaming')
  const busy = JSON.parse((await registry.executeTool('session_send_message', { sessionId: S2, text: '忙时消息', fromSessionId: S3 })).text)
  assert.equal(busy.error, 'SESSION_BUSY', JSON.stringify(busy))
  // 结束 hold
  if (streamHold) {
    streamHold.enqueue(new TextEncoder().encode(
      `event: message\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n` +
      `event: message\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hold-done' } })}\n\n` +
      `event: message\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n` +
      `event: message\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } })}\n\n` +
      `event: message\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`
    ))
    streamHold.close()
    streamHold = null
  }
  fetchMode = 'ok'
  const busyRunResult = await busyRun
  assert.equal(busyRunResult.ok, true)

  // session_stop：停止正在生成的回复
  fetchMode = 'hold'
  const holdAgain = chatStore.runHostChat('hold2')
  await new Promise((r) => setTimeout(r, 50))
  const stopRes = JSON.parse((await registry.executeTool('session_stop', { sessionId: S2 })).text)
  assert.equal(stopRes.ok, true)
  if (streamHold) {
    try { streamHold.close() } catch {}
    streamHold = null
  }
  await holdAgain.catch(() => {})
  fetchMode = 'ok'
  // 不存在
  const stopNotFound = JSON.parse((await registry.executeTool('session_stop', { sessionId: 'nope' })).text)
  assert.equal(stopNotFound.error, 'SESSION_NOT_FOUND')

  console.log('OK 6: session_send_message / SESSION_BUSY / 全局 session:inbox 订阅与去重 / session_stop')
}

globalThis.fetch = baseFetch
console.log('PROBE PASS: agent-runtime（后台会话/多小程序/管理工具/跨会话消息与全局订阅）全部通过')
// 清理：停止事件流/重连定时器（避免 SSE 指数退避定时器和 hold 流让进程不退出）
try {
  someevents.someevents.disconnect()
  someevents.resetEventsState()
} catch {
  // ignore
}
process.exit(0)
