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
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
export * as sessionStatus from '${root}/src/services/chat/sessionStatus.ts'
export * as runningGuard from '${root}/src/services/chat/runningGuard.ts'
export * as sessionLifecycle from '${root}/src/services/chat/sessionLifecycle.ts'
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
export * as context from '${root}/src/services/webmcp/context.ts'
export * as miniappTools from '${root}/src/services/miniapp/tools.ts'
export * as React from 'react'
export * as ReactDOMServer from 'react-dom/server'
export * as sessionItemMod from '${root}/src/components/sider/SessionItem.tsx'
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
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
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
  sessionStatus,
  runningGuard,
  sessionLifecycle,
  context,
  miniappTools,
  React,
  ReactDOMServer,
  sessionItemMod,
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
  // P1-8：新消息（noteSessionMessage）清除 dismissed 并回归；noteSessionActivity 仍跳过 dismissed
  bg.closeBackgroundSession('b')
  bg.noteSessionActivity('b')
  assert.equal(bg.isBackgroundSession('b'), false, 'activity keeps dismissed skipped')
  bg.noteSessionMessage('b')
  assert.equal(bg.isBackgroundSession('b'), true, 'new message re-adds dismissed session')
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
  for (const name of sessionTools.SESSION_TOOL_NAMES) {
    assert.ok(names.includes(name), `missing ${name}`)
  }
  // 工具数：21 trade（零存储本地交易）+ 5 someevents + 18 miniapp（含 suspend/resume 与
  //       set_icon/generate_icon）+ 9 session（含 session_interrupt/session_resume）
  //       + 7 html（chat store 注册）+ 8 contacts（含 pending/accept/reject）+ 10 dm
  //       + 12 comm（channel_* 7 + host_* 5）= 90
  assert.equal(registry.getRegisteredTools().length, 90, 'tool count 90 (21 trade + 5 events + 18 miniapp + 9 session + 7 html + 8 contacts + 10 dm + 12 comm)')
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
const eventsApiHits = []
const baseFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  const u = String(url)
  // 零存储 v1：events 为纯本地总线（仍断言不会请求 /api/chat/events/*）
  if (u.includes('/api/chat/events/')) {
    eventsApiHits.push(u)
    return new Response(JSON.stringify({ code: 'E_UNEXPECTED', message: 'events API removed' }), { status: 500, headers: { 'Content-Type': 'application/json' } })
  }
  if (u.includes('/api/chat/users')) {
    return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  if (u.includes('/api/chat/points/me')) {
    return new Response(JSON.stringify({ account: { id: 'acc-a', username: 'alice', displayName: 'Alice' }, points: { balanceCents: 100, groupKey: 'normal', groupName: '普通组', concurrency: 4 } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  if (u.includes('/api/chat/points/intents') || u.includes('/api/chat/points/ledger')) {
    return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  if (u.includes('/v1/messages')) {
    if (fetchMode === 'hold') {
      return new ReadableStreamResponse()
    }
    if (fetchMode === 'error') {
      return new Response(
        JSON.stringify({ error: { message: 'probe api failure' } }),
        { status: 500, headers: { 'Content-Type': 'application/json' } }
      )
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

// ---------------------------------------------------------------------------
// 7. P1-4：显式 sessionId 不存在 → SESSION_NOT_FOUND（不建 ghost 实例）
// ---------------------------------------------------------------------------
{
  const before = host.getRunningInstances().length
  const bad = JSON.parse((await registry.executeTool('miniapp_run', { id: createdA, sessionId: 'no-such-session-xyz' })).text)
  assert.equal(bad.error, 'SESSION_NOT_FOUND', JSON.stringify(bad))
  assert.equal(host.getRunningInstances().length, before, 'no ghost instance created')
  assert.ok(!background.listBackgroundSessions().includes('no-such-session-xyz'), 'no background pollution for invalid session')
  // 直接 API 同样
  const directBad = await host.runMiniAppInSession(createdA, 'no-such-session-xyz', { record: { id: createdA, name: 'x', html: '', injectedHtml: '', originalHash: 'h', injectedHash: 'h', runtimeVersion: 2, originalBytes: 1, createdAt: 0, updatedAt: 0 } })
  assert.equal(directBad.ok, false)
  assert.equal(directBad.code, 'SESSION_NOT_FOUND')
  console.log('OK 7: 无效 sessionId => SESSION_NOT_FOUND')
}

// ---------------------------------------------------------------------------
// 8. P1-3：同会话幂等重跑（业务重开）清除 dismissed 并重新加入后台
// ---------------------------------------------------------------------------
{
  // 确保 S1 存在（S1 在 4b 之前被 remove？不，S1 保留）
  chatStore.selectSession(S1)
  assert.equal(chat.getState().activeId, S1)
  const r = JSON.parse((await registry.executeTool('miniapp_run', { id: createdA, sessionId: S1 })).text)
  assert.equal(r.ok, true, JSON.stringify(r))
  background.closeBackgroundSession(S1)
  assert.equal(background.isBackgroundSession(S1), false)
  assert.equal(background.useBackgroundSessions.getState().dismissed.has(S1), true)
  // 幂等重跑同一 app：早退分支也须 noteSessionMiniApp（清 dismissed 并回归后台）
  const r2 = JSON.parse((await registry.executeTool('miniapp_run', { id: createdA, sessionId: S1 })).text)
  assert.equal(r2.ok, true)
  assert.equal(r2.instanceId, r.instanceId, 'idempotent instance')
  assert.equal(background.isBackgroundSession(S1), true, 'idempotent re-run re-adds background')
  assert.equal(background.useBackgroundSessions.getState().dismissed.has(S1), false, 'idempotent re-run clears dismissed')
  host.stopAllMiniAppsInSession(S1)
  console.log('OK 8: 幂等重开清 dismissed 并回归后台')
}

// ---------------------------------------------------------------------------
// 9. P1-1：活跃会话多实例时，非最后创建实例的 app_* 语义工具仍可执行
// ---------------------------------------------------------------------------
{
  chatStore.selectSession(S1)
  host.stopAllMiniAppsInSession(S1)
  const mkRecord = (id, actionName) => ({ id, name: id, html: '', injectedHtml: '', originalHash: id, injectedHash: id, runtimeVersion: 2, originalBytes: 1, createdAt: 0, updatedAt: 0 })
  const ra = await host.runMiniAppInSession('multi-a', S1, { record: mkRecord('multi-a', 'act') })
  const rb = await host.runMiniAppInSession('multi-b', S1, { record: mkRecord('multi-b', 'act') })
  assert.equal(ra.ok, true)
  assert.equal(rb.ok, true)
  // 模拟 announcement：两个实例都上报 actions（不同 appId token）
  host.useMiniApp.setState((state) => ({
    instances: {
      ...state.instances,
      [S1]: state.instances[S1].map((item) => ({ ...item, status: 'ready', actions: [{ name: 'act', description: 'do act' }] })),
    },
  }))
  // 触发 syncAppTools（chat store 的 useMiniApp 订阅在 state 变化时自动执行）
  await new Promise((r) => setTimeout(r, 10))
  const reg = mod.registry
  const toolNames = reg.getRegisteredTools().map((t) => t.name)
  const toolAExpected = [miniappTools.htmlActionToolName('multi-a', 'act'), miniappTools.htmlActionToolName('multi-b', 'act')]
  assert.ok(toolAExpected.every((name) => typeof name === 'string' && toolNames.includes(name)), `semantic tools registered: ${JSON.stringify(toolAExpected)}`)
  const toolA = toolAExpected
  // 挂载两个 iframe，验证两个工具分别发往正确实例（而非仅最后实例）
  const frameA = { posted: [], postMessage(msg) { frameA.posted.push(msg) } }
  const frameB = { posted: [], postMessage(msg) { frameB.posted.push(msg) } }
  host.attachMiniAppFrame(ra.instanceId, { contentWindow: frameA })
  host.attachMiniAppFrame(rb.instanceId, { contentWindow: frameB })
  // 逐个执行语义工具（异步发送，立即检查各自 frame 收到）；结果 resolve 由模拟 result 返回
  // （attach 时会先 post fde2e:miniapp:identity 身份消息，断言只看 fde2e:miniapp:tool）
  frameA.posted.length = 0
  frameB.posted.length = 0
  const pA = registry.executeTool(toolA[0], {})
  const pB = registry.executeTool(toolA[1], {})
  await new Promise((r) => setTimeout(r, 20))
  const toolPostsA = frameA.posted.filter((m) => m.type === 'fde2e:miniapp:tool')
  const toolPostsB = frameB.posted.filter((m) => m.type === 'fde2e:miniapp:tool')
  assert.equal(toolPostsA.length + toolPostsB.length, 2, 'both semantic tools dispatched')
  // 各自应到达正确实例：两个 frame 各收到 1 个（非都发往最后实例）
  assert.equal(toolPostsA.length, 1, 'tool A routed to its own instance')
  assert.equal(toolPostsB.length, 1, 'tool B routed to its own instance')
  // 模拟结果（按 requestId 匹配所属实例）
  for (const [frame, posted] of [[frameA, toolPostsA[0]], [frameB, toolPostsB[0]]]) {
    hostWindow.dispatchEvent({
      type: 'message',
      source: frame,
      data: { type: 'fde2e:miniapp:result', requestId: posted.requestId, ok: true, result: { applied: true } },
    })
  }
  const [outA, outB] = await Promise.all([pA, pB])
  assert.equal(outA.ok, true, JSON.stringify(outA))
  assert.equal(outB.ok, true, JSON.stringify(outB))
  // P2-6：同名 app_* 工具 actions 描述变化 → syncAppTools 重新注册（description 更新）
  const beforeDesc = reg.getTool(toolA[0])?.description ?? ''
  assert.ok(beforeDesc.includes('do act'), `initial description present: ${beforeDesc}`)
  host.useMiniApp.setState((state) => ({
    instances: {
      ...state.instances,
      [S1]: state.instances[S1].map((item) => ({
        ...item,
        actions: [{ name: 'act', title: '新标题', description: 'NEW ACTION DESCRIPTION', shortDescription: 'new short' }],
      })),
    },
  }))
  await new Promise((r) => setTimeout(r, 20))
  const afterDesc = reg.getTool(toolA[0])?.description ?? ''
  assert.ok(afterDesc.includes('NEW ACTION DESCRIPTION'), `P2-6 description updated on actions change: ${afterDesc}`)
  assert.ok(afterDesc.includes('新标题'), 'P2-6 title updated')
  host.stopAllMiniAppsInSession(S1)
  console.log('OK 9: 非镜像实例 app_* 语义工具按实例路由可执行 + P2-6 描述/schema 变化重新注册')
}

// ---------------------------------------------------------------------------
// 10. P1-6：实例的 host-call 归属实例所属会话（不走全局活跃会话）
// ---------------------------------------------------------------------------
{
  // 活跃会话设为 S2；在 S1 运行实例；S1 上 host-call 消息应进 S1 而不进 S2
  chatStore.selectSession(S2)
  assert.equal(chat.getState().activeId, S2)
  const r = await host.runMiniAppInSession('host-owner', S1, { record: { id: 'host-owner', name: 'ho', html: '', injectedHtml: '', originalHash: 'ho', injectedHash: 'ho', runtimeVersion: 2, originalBytes: 1, createdAt: 0, updatedAt: 0 } })
  assert.equal(r.ok, true)
  const frame = { posted: [], postMessage(msg) { frame.posted.push(msg) } }
  host.attachMiniAppFrame(r.instanceId, { contentWindow: frame })
  fetchMode = 'ok'
  const s1Before = chat.getState().sessions.find((s) => s.id === S1)?.updatedAt
  const s2Before = chat.getState().sessions.find((s) => s.id === S2)?.updatedAt
  hostWindow.dispatchEvent({
    type: 'message',
    source: frame,
    data: { type: 'fde2e:miniapp:host-call', requestId: 'hc-owner', name: 'chat', args: { prompt: '宿主归属测试', maxTokens: 32 } },
  })
  await new Promise((r2) => setTimeout(r2, 250))
  const hostResult = frame.posted.find((m) => m.type === 'fde2e:miniapp:host-result')
  assert.ok(hostResult, 'host-result posted')
  assert.equal(hostResult.ok, true, JSON.stringify(hostResult))
  // S1 缓存中存在消息（若 S1 未加载需先加载）
  if (!chat.getState().sessionCache[S1]) {
    await chatStore.selectSession(S1)
    await new Promise((r2) => setTimeout(r2, 30))
  }
  const s1Session = chat.getState().sessionCache[S1]
  assert.ok(s1Session, 'S1 loaded')
  assert.ok(s1Session.messages.some((m) => m.role === 'user' && m.content === '宿主归属测试'), 'host-call injected into instance owner session S1')
  assert.equal(chat.getState().activeId, S2, 'activeId stays S2 (not switched by instance host-call)')
  const s2Messages = chat.getState().sessionCache[S2]?.messages ?? []
  assert.ok(!s2Messages.some((m) => m.role === 'user' && m.content === '宿主归属测试'), 'active session S2 untouched')
  // 直接 runHostChat({sessionId}) 对不存在会话返回 SESSION_NOT_FOUND；不改变 activeId
  const badHost = await chatStore.runHostChat('x', { sessionId: 'nope-session' })
  assert.equal(badHost.ok, false)
  assert.equal(badHost.error, 'SESSION_NOT_FOUND')
  assert.equal(chat.getState().activeId, S2)
  host.stopMiniAppInstance(r.instanceId)
  console.log('OK 10: host-call 归属实例所属会话（不改 activeId）')
}

// ---------------------------------------------------------------------------
// 11. P2-11：stop 实例中止其 in-flight host-call（HTML_APP_STALE，不挂起）
// ---------------------------------------------------------------------------
{
  chatStore.selectSession(S2)
  const r = await host.runMiniAppInSession('host-abort', S2, { record: { id: 'host-abort', name: 'ha', html: '', injectedHtml: '', originalHash: 'ha', injectedHash: 'ha', runtimeVersion: 2, originalBytes: 1, createdAt: 0, updatedAt: 0 } })
  assert.equal(r.ok, true)
  const frame = { posted: [], postMessage(msg) { frame.posted.push(msg) } }
  host.attachMiniAppFrame(r.instanceId, { contentWindow: frame })
  fetchMode = 'hold'
  hostWindow.dispatchEvent({
    type: 'message',
    source: frame,
    data: { type: 'fde2e:miniapp:host-call', requestId: 'hc-abort', name: 'chat', args: { prompt: '长时间生成', maxTokens: 32 } },
  })
  await new Promise((r2) => setTimeout(r2, 80))
  // 停止实例 → 中止 host-call，回 HTML_APP_STALE
  host.stopMiniAppInstance(r.instanceId)
  await new Promise((r2) => setTimeout(r2, 80))
  const res = frame.posted.find((m) => m.type === 'fde2e:miniapp:host-result' && m.requestId === 'hc-abort')
  assert.ok(res, 'host-result for aborted host-call')
  assert.equal(res.ok, false)
  assert.match(res.error, /^HTML_APP_STALE|^HOST_TIMEOUT/, `expected stale/timeout, got ${res.error}`)
  // 清理 hold 流
  if (streamHold) {
    try { streamHold.close() } catch {}
    streamHold = null
  }
  await new Promise((r2) => setTimeout(r2, 80))
  fetchMode = 'ok'
  console.log('OK 11: stop 实例中止 in-flight host-call')
}

// ---------------------------------------------------------------------------
// 12. P1-7：session_send_message 缺省 fromSessionId 来自工具循环会话（A 回合向 B 发消息 => from A）
// ---------------------------------------------------------------------------
{
  // 构造：活跃会话 S2（B），后台会话 S1（A）。在 S1 的工具循环中执行 session_send_message({sessionId:S2})。
  chatStore.selectSession(S2)
  assert.equal(chat.getState().activeId, S2)
  const s2CountBefore = chat.getState().sessionCache[S2]?.messages.filter((m) => m.role === 'user').length ?? 0
  const res = await registry.executeTool(
    'session_send_message',
    { sessionId: S2, text: '来自后台 A 的消息' },
    { sessionId: S1 }
  )
  assert.equal(res.ok, true, JSON.stringify(res))
  const parsed = JSON.parse(res.text)
  assert.equal(parsed.ok, true, JSON.stringify(parsed))
  await new Promise((r2) => setTimeout(r2, 120))
  const s2Msgs = chat.getState().sessionCache[S2]?.messages ?? []
  const injected = s2Msgs.find((m) => m.role === 'user' && m.content === `[FROM session:${S1}]\n来自后台 A 的消息`)
  assert.ok(injected, 'fromSessionId defaults to tool-loop session S1 (not active S2)')
  assert.equal(injected.name, `session:${S1}`)
  assert.ok(s2Msgs.some((m) => m.role === 'user' && m.name === `session:${S1}`))
  // A2-P1-2：并发工具循环互不污染：显式 ctx.sessionId 同时 S1/S2 各自独立
  {
    // S1 工具循环向 S2 发消息（from S1），S2 工具循环向 S1 发消息（from S2）并发交错
    const p1 = registry.executeTool(
      'session_send_message',
      { sessionId: S2, text: '并发一' },
      { sessionId: S1 }
    )
    const p2 = registry.executeTool(
      'session_send_message',
      { sessionId: S1, text: '并发二' },
      { sessionId: S2 }
    )
    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1.ok, true, JSON.stringify(r1))
    assert.equal(r2.ok, true, JSON.stringify(r2))
    await new Promise((r2t) => setTimeout(r2t, 150))
    const s2Msgs = chat.getState().sessionCache[S2]?.messages ?? []
    const s1Msgs = chat.getState().sessionCache[S1]?.messages ?? []
    assert.ok(
      s2Msgs.some((m) => m.role === 'user' && m.content === `[FROM session:${S1}]\n并发一`),
      'concurrent loop S1 keeps source S1'
    )
    assert.ok(
      s1Msgs.some((m) => m.role === 'user' && m.content === `[FROM session:${S2}]\n并发二`),
      'concurrent loop S2 keeps source S2'
    )
  }
  // 显式 fromSessionId === sessionId 被拒
  const selfSend = JSON.parse((await registry.executeTool('session_send_message', { sessionId: S2, text: 'x', fromSessionId: S2 })).text)
  assert.equal(selfSend.error, 'E_VALIDATION')
  void s2CountBefore
  console.log('OK 12: fromSessionId 默认来自工具循环会话')
}

// ---------------------------------------------------------------------------
// 13. P2-3/P2-4：session:inbox 订阅不可取消；from 精确匹配；并发同 messageId 去重
// ---------------------------------------------------------------------------
{
  // unsub session-inbox 被拒（工具与 API 两层）
  const unsubTool = await registry.executeTool('someevents_unsub', { subid: 'session-inbox' })
  assert.equal(unsubTool.ok, false)
  assert.equal(unsubTool.error, 'FORBIDDEN')
  const unsubApi = await someevents.someevents.unSub({ subid: 'session-inbox' }).then(() => ({ ok: true }), (error) => ({ ok: false, code: error.code }))
  assert.equal(unsubApi.ok, false)
  assert.equal(unsubApi.code, 'FORBIDDEN')

  // P2-4：from=session:inbox:* 不再误路由（不注入到任何会话）
  chatStore.newChat()
  const S6Res = await chatStore.runHostChat('会话 S6')
  assert.equal(S6Res.ok, true)
  const S6 = S6Res.sessionId
  const countBefore = chat.getState().sessionCache[S6].messages.length
  await someevents.__handleLiveFrameForTest({
    seq: 9500,
    topic: 'session:inbox',
    subid: 'session-inbox',
    from: 'session:inbox:other',
    data: { type: 'session.message', toSessionId: S6, fromSessionId: S1, text: '不应注入', messageId: 'm-prefix-1' },
  })
  await new Promise((r2) => setTimeout(r2, 80))
  const countAfter = chat.getState().sessionCache[S6].messages.length
  assert.equal(countAfter, countBefore, 'session:inbox:* prefix not routed')

  // P2-1：并发同 messageId 只注入一次
  const S5Res = await chatStore.runHostChat('并发目标会话 S5')
  assert.equal(S5Res.ok, true)
  const S5 = S5Res.sessionId
  const before5 = chat.getState().sessionCache[S5]?.messages.filter((m) => m.role === 'user').length ?? 0
  const payload = { type: 'session.message', toSessionId: S5, fromSessionId: S1, text: '并发同 id', messageId: 'm-concurrent-1' }
  const [r1, r2] = await Promise.all([
    someevents.routeCrossSessionMessage(payload),
    someevents.routeCrossSessionMessage(payload),
  ])
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)
  await new Promise((r2await) => setTimeout(r2await, 120))
  const after5 = chat.getState().sessionCache[S5]?.messages.filter((m) => m.role === 'user').length ?? 0
  assert.equal(after5 - before5, 1, 'concurrent same messageId injected once')
  console.log('OK 13: session-inbox 不可取消 / from 精确匹配 / 并发 messageId 去重')
}

// ---------------------------------------------------------------------------
// 14. P1-5：replaceHistory 清理实例与后台（clearHistory 语义）
// ---------------------------------------------------------------------------
{
  chatStore.selectSession(S1)
  const rr = await host.runMiniAppInSession(createdA, S1, { record: { id: createdA, name: 'x', html: '', injectedHtml: '', originalHash: 'h', injectedHash: 'h', runtimeVersion: 2, originalBytes: 1, createdAt: 0, updatedAt: 0 } })
  assert.equal(rr.ok, true)
  background.pinBackgroundSession(S1)
  assert.ok(host.getRunningInstances().length > 0)
  assert.ok(background.listBackgroundSessions().length > 0)
  await chatStore.replaceHistory(async () => {})
  assert.equal(host.getRunningInstances().length, 0, 'replaceHistory stops all miniapp instances')
  assert.equal(background.listBackgroundSessions().length, 0, 'replaceHistory resets background ids')
  assert.equal(background.useBackgroundSessions.getState().dismissed.size, 0, 'replaceHistory resets dismissed')
  const running = JSON.parse((await registry.executeTool('miniapp_list_running', {})).text)
  assert.equal(running.items.length, 0, 'miniapp_list_running empty after replaceHistory')
  console.log('OK 14: replaceHistory 清理实例与后台')
}

// ---------------------------------------------------------------------------
// 15. P1-1 + P1-2：html_* 默认目标 = 当前聚焦实例；announcement 不覆盖有效聚焦
// ---------------------------------------------------------------------------
{
  chatStore.newChat()
  const sRes = await chatStore.runHostChat('聚焦测试会话 F')
  assert.equal(sRes.ok, true)
  const F = sRes.sessionId
  chatStore.selectSession(F)
  // host 的 activeSessionId 由 chat store 订阅同步
  const mk = (id) => ({ id, name: id, html: '', injectedHtml: '', originalHash: id, injectedHash: id, runtimeVersion: 2, originalBytes: 1, createdAt: 0, updatedAt: 0 })
  const rA = await host.runMiniAppInSession('focus-a', F, { record: mk('focus-a') })
  const rB = await host.runMiniAppInSession('focus-b', F, { record: mk('focus-b') })
  assert.equal(rA.ok, true)
  assert.equal(rB.ok, true)
  const frameA = { posted: [], postMessage(msg) { frameA.posted.push(msg) } }
  const frameB = { posted: [], postMessage(msg) { frameB.posted.push(msg) } }
  host.attachMiniAppFrame(rA.instanceId, { contentWindow: frameA })
  host.attachMiniAppFrame(rB.instanceId, { contentWindow: frameB })
  host.markMiniAppLoaded(rA.instanceId)
  host.markMiniAppLoaded(rB.instanceId)

  // 聚焦 A → html_snapshot 应发到 A（而非最后创建的 B）
  host.focusMiniAppInstance(rA.instanceId)
  assert.equal(host.getOpenMiniApp()?.instanceId, rA.instanceId)
  frameA.posted.length = 0
  frameB.posted.length = 0
  const snapP = registry.executeTool('html_snapshot', {})
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(frameA.posted.length, 1, 'html_snapshot routed to focused instance A')
  assert.equal(frameB.posted.length, 0, 'html_snapshot not sent to last-created B')
  const snapReq = frameA.posted[0]
  assert.equal(snapReq.type, 'fde2e:miniapp:tool')
  assert.equal(snapReq.name, 'html_snapshot')
  hostWindow.dispatchEvent({ type: 'message', source: frameA, data: { type: 'fde2e:miniapp:result', requestId: snapReq.requestId, ok: true, result: { title: 'A' } } })
  const snapOut = await snapP
  assert.equal(snapOut.ok, true)

  // P1-2：聚焦 A 后 B 发 ready/semantic 公告 → 焦点仍为 A，html_* 仍发到 A
  const announceFromB = async (kind, state) => {
    frameB.posted.length = 0
    hostWindow.dispatchEvent({
      type: 'message',
      source: frameB,
      data: { type: kind === 'ready' ? 'fde2e:miniapp:ready' : 'fde2e:miniapp:semantic', version: 2, title: 'B-title', actions: [], state },
    })
    await new Promise((r) => setTimeout(r, 20))
  }
  await announceFromB('ready', { b: 1 })
  assert.equal(host.getOpenMiniApp()?.instanceId, rA.instanceId, 'ready from B does not override focus A')
  await announceFromB('semantic', { b: 2 })
  assert.equal(host.getOpenMiniApp()?.instanceId, rA.instanceId, 'semantic from B does not override focus A')
  frameA.posted.length = 0
  frameB.posted.length = 0
  const snapP2 = registry.executeTool('html_snapshot', {})
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(frameA.posted.length, 1, 'html_snapshot still goes to focused A after B announcements')
  assert.equal(frameB.posted.length, 0)
  hostWindow.dispatchEvent({ type: 'message', source: frameA, data: { type: 'fde2e:miniapp:result', requestId: frameA.posted[0].requestId, ok: true, result: { title: 'A2' } } })
  await snapP2
  // 聚焦 B 后 html_* 切到 B
  host.focusMiniAppInstance(rB.instanceId)
  frameA.posted.length = 0
  frameB.posted.length = 0
  const snapP3 = registry.executeTool('html_scroll', { to: 'top' })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(frameB.posted.length, 1, 'html_scroll routed to focused B after focus switch')
  assert.equal(frameA.posted.length, 0)
  hostWindow.dispatchEvent({ type: 'message', source: frameB, data: { type: 'fde2e:miniapp:result', requestId: frameB.posted[0].requestId, ok: true, result: { y: 0 } } })
  await snapP3
  // 所有实例停后聚焦清空
  host.stopAllMiniAppsInSession(F)
  assert.equal(host.getOpenMiniApp(), null)
  console.log('OK 15: html_* 默认目标=聚焦实例；announcement 不覆盖聚焦')
}

// ---------------------------------------------------------------------------
// 16. P2-2：元数据/源码编辑同步运行实例（syncInstanceRecord）
// ---------------------------------------------------------------------------
{
  chatStore.newChat()
  const sRes = await chatStore.runHostChat('同步记录会话 G')
  assert.equal(sRes.ok, true)
  const G = sRes.sessionId
  chatStore.selectSession(G)
  const created = JSON.parse((await registry.executeTool('miniapp_create', { html: HTML_A.replace('Agent Probe', 'Sync 原始'), name: 'sync-app' })).text)
  assert.equal(created.ok, true, JSON.stringify(created))
  const syncId = created.id
  const runRes = await host.runMiniAppInSession(syncId, G)
  assert.equal(runRes.ok, true, JSON.stringify(runRes))
  const instId = runRes.instanceId
  const before = host.getInstanceRecord(instId)
  assert.equal(before?.name, 'sync-app')
  assert.ok(before?.injectedHtml.includes('fde2e-miniapp-bridge'))
  // 改 name/description + 改 html
  const upd = JSON.parse((await registry.executeTool('miniapp_update', { id: syncId, name: 'sync-renamed', description: '新描述', html: HTML_B.replace('Agent Probe Updated', 'Sync 更新') })).text)
  assert.equal(upd.ok, true, JSON.stringify(upd))
  assert.equal(upd.name, 'sync-renamed')
  const after = host.getInstanceRecord(instId)
  assert.equal(after?.name, 'sync-renamed', 'running instance record name synced')
  assert.equal(after?.description, '新描述', 'running instance record description synced')
  assert.ok(after?.html.includes('Sync 更新'), 'running instance record html synced')
  assert.ok(after?.injectedHtml.includes('fde2e-miniapp-bridge'), 'injectedHtml re-injected')
  const listRunning = JSON.parse((await registry.executeTool('miniapp_list_running', { sessionId: G })).text)
  const item = listRunning.items.find((x) => x.instanceId === instId)
  assert.ok(item, 'instance listed')
  assert.equal(item.name, 'sync-renamed', 'miniapp_list_running shows new name')
  // 无运行实例时 sync 返回 0
  host.stopMiniAppInstance(instId)
  const zero = host.syncInstanceRecord(syncId, after)
  assert.equal(zero, 0, 'syncInstanceRecord returns 0 when no instances')
  console.log('OK 16: miniapp_update 同步运行实例记录（name/desc/html/injectedHtml）')
}

// ---------------------------------------------------------------------------
// 17. P2-3：unSub 按 from=session:inbox 也拒；工具路径同拒
// ---------------------------------------------------------------------------
{
  const unsubByFromTool = await registry.executeTool('someevents_unsub', { subid: 'other-sub', from: 'session:inbox' })
  assert.equal(unsubByFromTool.ok, false)
  assert.equal(unsubByFromTool.error, 'FORBIDDEN')
  const unsubByFromApi = await someevents.someevents.unSub({ subid: 'other-sub', from: 'session:inbox' }).then(
    () => ({ ok: true }),
    (error) => ({ ok: false, code: error.code })
  )
  assert.equal(unsubByFromApi.ok, false)
  assert.equal(unsubByFromApi.code, 'FORBIDDEN')
  console.log('OK 17: unSub 按 from=session:inbox 同样拒绝')
}

// ---------------------------------------------------------------------------
// 18. A2 P2：markUntrusted 强制；miniapp_update 原子性；focus 无活跃会话镜像保持空；
//     noteSessionMiniApp 上限拒绝不触发；pushChat 显式目标会话未加载时自动加载
// ---------------------------------------------------------------------------
{
  // P2-4：registry markUntrusted 强制 untrusted:true（即使工具结果自带 untrusted:false）
  registry.registerTool({
    name: 'probe_p2_untrusted',
    description: 'p2 untrusted override',
    inputSchema: { type: 'object', properties: {} },
    markUntrusted: true,
    execute: () => ({ untrusted: false, value: 'x' }),
  })
  const untrustedOut = JSON.parse((await registry.executeTool('probe_p2_untrusted', {})).text)
  assert.equal(untrustedOut.untrusted, true, 'P2-4 markUntrusted spread order')
  assert.equal(untrustedOut.value, 'x')
  registry.unregisterTool('probe_p2_untrusted')
  const hostWrapped = JSON.parse(host.wrapToolResultForModel({ untrusted: false, a: 1 }).text)
  assert.equal(hostWrapped.untrusted, true, 'P2-4 host wrap forced untrusted')

  // P2-7：miniapp_update 原子性——html 非法 + 元数据同时提交时不改任何字段
  const atomicCreated = JSON.parse((await registry.executeTool('miniapp_create', { html: HTML_A.replace('Agent Probe', 'Atomic'), name: 'atomic-app', description: 'before' })).text)
  assert.equal(atomicCreated.ok, true, JSON.stringify(atomicCreated))
  const atomicBad = JSON.parse((await registry.executeTool('miniapp_update', { id: atomicCreated.id, name: 'should-not-write', description: 'nope', html: '<iframe src="https://x.test"></iframe>' })).text)
  assert.ok(atomicBad.error, 'invalid html rejected')
  const atomicGet = JSON.parse((await registry.executeTool('miniapp_get', { id: atomicCreated.id, includeHtml: true })).text)
  assert.equal(atomicGet.name, 'atomic-app', 'name unchanged after failed atomic update')
  assert.equal(atomicGet.description, 'before', 'description unchanged after failed atomic update')
  assert.ok(!atomicGet.html.includes('<iframe'), 'html unchanged after failed atomic update')

  // 新建一个会话用于 P2-9/P2-1/P2-2（replaceHistory 已清空旧会话）
  chatStore.newChat()
  const freshRes = await chatStore.runHostChat('P2 会话')
  assert.equal(freshRes.ok, true)
  const P2S = freshRes.sessionId
  chatStore.selectSession(P2S)
  await new Promise((r) => setTimeout(r, 10))

  // P2-9：无活跃会话时 focusMiniAppInstance 不 syncLegacyFromInstance（旧镜像保持空）
  const focusRun = await host.runMiniAppInSession('focus-null', P2S, { record: { id: 'focus-null', name: 'fn', html: '', injectedHtml: '', originalHash: 'hfn', injectedHash: 'hfn', runtimeVersion: 2, originalBytes: 1, createdAt: 0, updatedAt: 0 } })
  assert.equal(focusRun.ok, true, JSON.stringify(focusRun))
  chatStore.newChat()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(host.getActiveMiniAppSessionId(), null, 'host active session null after newChat')
  const focusOk = host.focusMiniAppInstance(focusRun.instanceId)
  assert.equal(focusOk, true, 'focus records instance even without active session')
  assert.equal(host.useMiniApp.getState().activeId, null, 'legacy mirror stays empty without active session')
  assert.equal(host.getOpenMiniApp(), null, 'no open app without active session')

  // P2-1：noteSessionMiniApp 上限拒绝不加入后台
  chatStore.selectSession(P2S)
  await new Promise((r) => setTimeout(r, 10))
  host.stopAllMiniAppsInSession(P2S)
  for (let i = 0; i < 4; i += 1) {
    const rec = await host.runMiniAppInSession(`limit-p2-${i}`, P2S, { record: { id: `limit-p2-${i}`, name: `l${i}`, html: '', injectedHtml: '', originalHash: `h${i}`, injectedHash: `h${i}`, runtimeVersion: 2, originalBytes: 1, createdAt: 0, updatedAt: 0 } })
    assert.equal(rec.ok, true, JSON.stringify(rec))
  }
  background.resetBackgroundSessions()
  background.closeBackgroundSession(P2S)
  assert.equal(background.isBackgroundSession(P2S), false)
  const rejected = await host.runMiniAppInSession('limit-p2-over', P2S, { record: { id: 'limit-p2-over', name: 'over', html: '', injectedHtml: '', originalHash: 'hover', injectedHash: 'hover', runtimeVersion: 2, originalBytes: 1, createdAt: 0, updatedAt: 0 } })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'MINIAPP_LIMIT_REACHED')
  assert.equal(background.isBackgroundSession(P2S), false, 'P2-1 limit rejection does not noteSessionMiniApp')
  host.stopAllMiniAppsInSession(P2S)

  // P2-2：活跃会话存在时 runMiniAppInSession 走 active fallback 成功
  const activeRun = await host.runMiniAppInSession('active-p2', P2S, { record: { id: 'active-p2', name: 'active', html: '', injectedHtml: '', originalHash: 'ha', injectedHash: 'ha', runtimeVersion: 2, originalBytes: 1, createdAt: 0, updatedAt: 0 } })
  assert.equal(activeRun.ok, true, JSON.stringify(activeRun))
  host.stopAllMiniAppsInSession(P2S)

  console.log('OK 18: P2 markUntrusted/原子更新/focus 无活跃镜像/上限拒绝不记后台')
}

// ---------------------------------------------------------------------------
// 19. P2-3：pushChatFromMiniApp 显式目标会话 summary 存在但 sessionCache 未加载时自动加载
// ---------------------------------------------------------------------------
{
  chatStore.newChat()
  const pcRes = await chatStore.runHostChat('pushchat load target')
  assert.equal(pcRes.ok, true)
  const pcSession = pcRes.sessionId
  chatStore.useChatStore.setState((state) => {
    const nextCache = { ...state.sessionCache }
    delete nextCache[pcSession]
    return { sessionCache: nextCache }
  })
  assert.ok(chat.getState().sessions.some((x) => x.id === pcSession), 'summary exists')
  assert.equal(chat.getState().sessionCache[pcSession], undefined, 'cache unloaded')
  const pushed = await chatStore.pushChatFromMiniApp('pushchat 自动加载', undefined, pcSession)
  assert.equal(pushed, true, 'P2-3 pushChat loads explicit target session from db')
  await new Promise((r) => setTimeout(r, 150))
  assert.ok(
    chat.getState().sessionCache[pcSession]?.messages.some((m) => m.role === 'user' && m.content === 'pushchat 自动加载'),
    'pushChat message appended after load'
  )
  console.log('OK 19: pushChat 显式目标会话未加载时自动加载')
}

// ---------------------------------------------------------------------------
// 20. 会话状态点（Owner 2026-12-30）：优先级归约 + unread/error/waiting-input 来源与清除
//     + session_request_user_input 工具 + 文案/静态 CSS 断言
// ---------------------------------------------------------------------------
{
  // 优先级固定：error > waiting-input > streaming > unread > default（全组合按 resolveSessionStatus 校验）
  const resolve = sessionStatus.resolveSessionStatus
  assert.equal(resolve({}), 'default')
  assert.equal(resolve({ unread: true }), 'unread')
  assert.equal(resolve({ streaming: true }), 'streaming')
  assert.equal(resolve({ waitingInput: true }), 'waiting-input')
  assert.equal(resolve({ error: true }), 'error')
  assert.equal(resolve({ streaming: true, unread: true }), 'streaming', 'streaming > unread')
  assert.equal(resolve({ waitingInput: true, streaming: true }), 'waiting-input', 'waiting-input > streaming')
  assert.equal(resolve({ waitingInput: true, unread: true }), 'waiting-input', 'waiting-input > unread')
  assert.equal(resolve({ error: true, waitingInput: true }), 'error', 'error > waiting-input')
  assert.equal(resolve({ error: true, streaming: true, unread: true, waitingInput: true }), 'error', 'error highest')
  assert.deepEqual(sessionStatus.SESSION_STATUS_PRIORITY, ['error', 'waiting-input', 'streaming', 'unread', 'default'])
  assert.equal(sessionStatus.sessionStatusLabelKey('default'), 'sessionStatusDefault')
  assert.equal(sessionStatus.sessionStatusLabelKey('streaming'), 'sessionStatusStreaming')
  assert.equal(sessionStatus.sessionStatusLabelKey('unread'), 'sessionStatusUnread')
  assert.equal(sessionStatus.sessionStatusLabelKey('error'), 'sessionStatusError')
  assert.equal(sessionStatus.sessionStatusLabelKey('waiting-input'), 'sessionStatusWaitingInput')

  // 新建会话：先在 active 时完成一次回复 → 不标 unread、无 error
  chatStore.newChat()
  const sRes = await chatStore.runHostChat('状态点会话 H')
  assert.equal(sRes.ok, true)
  const H = sRes.sessionId
  assert.equal(chat.getState().activeId, H)
  assert.equal(chat.getState().unreadSessions[H], undefined, 'active session reply does not become unread')
  assert.equal(chat.getState().sessionErrors[H], undefined)

  // 另建一个活跃会话 K，使 H 处于后台（非激活）；H 完成回复 → unread；选中 H → 清除
  chatStore.newChat()
  const kRes = await chatStore.runHostChat('状态点活跃会话 K')
  assert.equal(kRes.ok, true)
  const K = kRes.sessionId
  assert.equal(chat.getState().activeId, K)
  assert.notEqual(chat.getState().activeId, H)
  assert.equal(chat.getState().unreadSessions[H], undefined)
  const bgRes = await chatStore.runHostChat('后台完成回复', { sessionId: H })
  assert.equal(bgRes.ok, true, JSON.stringify(bgRes))
  assert.equal(chat.getState().activeId, K, 'explicit sessionId does not switch activeId')
  assert.equal(chat.getState().unreadSessions[H], true, 'background finished reply marks unread')
  chatStore.selectSession(H)
  assert.equal(chat.getState().activeId, H)
  assert.equal(chat.getState().unreadSessions[H], undefined, 'selectSession clears unread')

  // 后台会话回复失败（AI-API 500）→ error；下次新回复开始/成功清除；用户主动停止不算 error
  chatStore.selectSession(K)
  fetchMode = 'error'
  const errRes = await chatStore.runHostChat('后台失败回复', { sessionId: H })
  fetchMode = 'ok'
  assert.equal(errRes.ok, false)
  assert.equal(chat.getState().sessionErrors[H], true, 'status===error marks session error')
  assert.equal(chat.getState().unreadSessions[H], undefined, 'failed reply does not mark unread')
  // 新回复开始即清除 error（held 流在 finally 前已清除）
  fetchMode = 'hold'
  const recoverRun = chatStore.runHostChat('恢复回复', { sessionId: H })
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(chat.getState().sessionErrors[H], undefined, 'new stream start clears session error')
  if (streamHold) {
    streamHold.enqueue(new TextEncoder().encode(
      `event: message\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm-rec', model: 'probe-model', usage: {} } })}\n\n` +
      `event: message\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n` +
      `event: message\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'recovered' } })}\n\n` +
      `event: message\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n` +
      `event: message\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } })}\n\n` +
      `event: message\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`
    ))
    streamHold.close()
    streamHold = null
  }
  fetchMode = 'ok'
  const recoverRes = await recoverRun
  assert.equal(recoverRes.ok, true, JSON.stringify(recoverRes))
  assert.equal(chat.getState().sessionErrors[H], undefined, 'successful reply keeps error cleared')
  // 后台成功完成会标 unread（H 非激活）；先选中 H 清除，再测 stopped 不产生 unread/error
  assert.equal(chat.getState().unreadSessions[H], true, 'recovered background reply marks unread')
  chatStore.selectSession(H)
  assert.equal(chat.getState().unreadSessions[H], undefined)
  // 用户主动停止（stopped）不算 error、也不算 unread
  chatStore.selectSession(K)
  fetchMode = 'hold'
  const stopRun = chatStore.runHostChat('用户停止', { sessionId: H })
  await new Promise((r) => setTimeout(r, 40))
  chatStore.stopReply(H)
  if (streamHold) {
    try { streamHold.close() } catch {}
    streamHold = null
  }
  await stopRun.catch(() => {})
  fetchMode = 'ok'
  assert.equal(chat.getState().sessionErrors[H], undefined, 'stopped reply is not an error')
  assert.equal(chat.getState().unreadSessions[H], undefined, 'stopped reply is not unread')

  // waiting-input：action + 工具设置/清除；新回复开始自动清除
  chatStore.selectSession(H)
  chatStore.setSessionWaitingInput(H, true, '请确认是否继续')
  assert.deepEqual(chat.getState().waitingInputSessions[H], { prompt: '请确认是否继续' })
  chatStore.setSessionWaitingInput(H, false)
  assert.equal(chat.getState().waitingInputSessions[H], undefined)
  const reqOut = JSON.parse((await registry.executeTool('session_request_user_input', { sessionId: H, prompt: '请选择方案 A/B' })).text)
  assert.equal(reqOut.ok, true, JSON.stringify(reqOut))
  assert.equal(reqOut.waitingInput, true)
  assert.equal(reqOut.prompt, '请选择方案 A/B')
  assert.deepEqual(chat.getState().waitingInputSessions[H], { prompt: '请选择方案 A/B' })
  // 工具清除
  const reqClear = JSON.parse((await registry.executeTool('session_request_user_input', { sessionId: H, waiting: false })).text)
  assert.equal(reqClear.ok, true)
  assert.equal(reqClear.waitingInput, false)
  assert.equal(chat.getState().waitingInputSessions[H], undefined)
  // 不存在会话 / 非法 waiting
  const reqMissing = JSON.parse((await registry.executeTool('session_request_user_input', { sessionId: 'no-such-session', prompt: 'x' })).text)
  assert.equal(reqMissing.error, 'SESSION_NOT_FOUND')
  const reqBad = await registry.executeTool('session_request_user_input', { sessionId: H, waiting: 'yes' })
  assert.equal(reqBad.ok, false)
  assert.equal(reqBad.error, 'E_VALIDATION')
  const reqBadPrompt = await registry.executeTool('session_request_user_input', { sessionId: H, prompt: 123 })
  assert.equal(reqBadPrompt.ok, false, 'non-string prompt rejected')
  assert.equal(reqBadPrompt.error, 'E_VALIDATION')
  assert.equal(chat.getState().waitingInputSessions[H], undefined, 'non-string prompt does not set waiting state')
  // 新回复开始自动清除 waiting-input
  const reqAgain = JSON.parse((await registry.executeTool('session_request_user_input', { sessionId: H, prompt: '等待中' })).text)
  assert.equal(reqAgain.ok, true)
  assert.ok(chat.getState().waitingInputSessions[H])
  chatStore.selectSession(K)
  fetchMode = 'hold'
  const waitingRun = chatStore.runHostChat('触发新回复', { sessionId: H })
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(chat.getState().waitingInputSessions[H], undefined, 'new stream start clears waiting-input')
  if (streamHold) {
    streamHold.enqueue(new TextEncoder().encode(
      `event: message\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm-w', model: 'probe-model', usage: {} } })}\n\n` +
      `event: message\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n` +
      `event: message\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'w' } })}\n\n` +
      `event: message\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n` +
      `event: message\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } })}\n\n` +
      `event: message\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`
    ))
    streamHold.close()
    streamHold = null
  }
  fetchMode = 'ok'
  await waitingRun.catch(() => {})

  // 事件注入/后台 push-chat 产生回复也算 unread：先清干净 unread（选中 H），再选中 K 后 push 到 H
  chatStore.selectSession(H)
  assert.equal(chat.getState().unreadSessions[H], undefined, 'unread reset by selecting H before pushChat path')
  chatStore.selectSession(K)
  assert.notEqual(chat.getState().activeId, H)
  const pushed = await chatStore.pushChatFromMiniApp('pushchat 后台回复', undefined, H)
  assert.equal(pushed, true)
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(chat.getState().unreadSessions[H], true, 'pushChat background reply marks unread (independent of earlier paths)')
  // unread 清除路径：selectSession 清除
  chatStore.selectSession(H)
  assert.equal(chat.getState().unreadSessions[H], undefined, 'selectSession clears unread (second independent check)')

  // 删除会话清理未读/异常/等待输入状态：先让 H 三项都处于置位状态，再 removeSession，断言非恒真
  chatStore.selectSession(K)
  chatStore.selectSession(H)
  chatStore.setSessionWaitingInput(H, true, '删除前')
  chatStore.setSessionWaitingInput(H, true, '删除前2')
  chatStore.useChatStore.setState((state) => ({
    unreadSessions: { ...state.unreadSessions, [H]: true },
    sessionErrors: { ...state.sessionErrors, [H]: true },
  }))
  assert.equal(chat.getState().unreadSessions[H], true, 'precondition: unread set before removeSession')
  assert.equal(chat.getState().sessionErrors[H], true, 'precondition: sessionErrors set before removeSession')
  assert.ok(chat.getState().waitingInputSessions[H], 'precondition: waitingInput set before removeSession')
  const removed = await chatStore.removeSession(H)
  assert.equal(removed, true)
  assert.equal(chat.getState().unreadSessions[H], undefined, 'removeSession clears unread')
  assert.equal(chat.getState().sessionErrors[H], undefined, 'removeSession clears sessionErrors')
  assert.equal(chat.getState().waitingInputSessions[H], undefined, 'removeSession clears waitingInputSessions')

  // 渲染层断言（SSR + 编译后 CSS）：showStatusDot / || true / sessionLoadErrors / 令牌绑定 data-status
  const sessionItemMod = mod.sessionItemMod
  const React = mod.React
  const ReactDOMServer = mod.ReactDOMServer
  const renderSessionItem = (props, state = {}) => {
    const prev = chat.getState()
    chatStore.useChatStore.setState({
      unreadSessions: {},
      sessionErrors: {},
      sessionLoadErrors: {},
      waitingInputSessions: {},
      streaming: {},
      ...state,
    })
    try {
      return ReactDOMServer.renderToStaticMarkup(
        React.createElement(sessionItemMod.SessionItem, {
          session: { id: 'ssr-session', title: 'SSR', createdAt: 1, updatedAt: 1 },
          active: false,
          onDelete: () => {},
          ...props,
        })
      )
    } finally {
      chatStore.useChatStore.setState({
        unreadSessions: prev.unreadSessions,
        sessionErrors: prev.sessionErrors,
        sessionLoadErrors: prev.sessionLoadErrors,
        waitingInputSessions: prev.waitingInputSessions,
        streaming: prev.streaming,
      })
    }
  }
  const statusOf = (html) => (html.match(/data-status="([^"]+)"/) ?? [])[1]
  const hasDot = (html) => html.includes('data-testid="session-status-dot"')

  // P2-1①：普通列表非 default 状态必须显示点（突变 showStatusDot = background 会红）
  background.useBackgroundSessions.setState((state) => ({ ids: state.ids.filter((id) => id !== 'ssr-session') }))
  assert.equal(hasDot(renderSessionItem({}, { unreadSessions: { 'ssr-session': true } })), true, 'ordinary list unread shows status dot')
  assert.equal(statusOf(renderSessionItem({}, { unreadSessions: { 'ssr-session': true } })), 'unread')
  assert.equal(statusOf(renderSessionItem({ streaming: true }, {})), 'streaming', 'ordinary list streaming shows dot')
  assert.equal(statusOf(renderSessionItem({}, { sessionErrors: { 'ssr-session': true } })), 'error', 'ordinary list error shows dot')
  assert.equal(statusOf(renderSessionItem({}, { waitingInputSessions: { 'ssr-session': { prompt: 'P' } } })), 'waiting-input', 'ordinary list waiting-input shows dot')
  // P2-1②：普通列表 default 不铺蓝点（突变 showStatusDot = background || true 会红）
  assert.equal(hasDot(renderSessionItem({}, {})), false, 'ordinary list default renders no status dot')
  // 运行中分区：default 也显示蓝点（background prop）
  assert.equal(hasDot(renderSessionItem({ background: true }, {})), true, 'background section default shows status dot')
  assert.equal(statusOf(renderSessionItem({ background: true }, {})), 'default')
  assert.equal(renderSessionItem({ background: true }, {}).includes('data-testid="session-bg-item"'), true, 'background item testid')
  // P2-1④：sessionLoadErrors 也标红（突变去掉会红）
  assert.equal(statusOf(renderSessionItem({}, { sessionLoadErrors: { 'ssr-session': true } })), 'error', 'sessionLoadErrors renders error dot')
  // 优先级在渲染层：error 压 waiting-input/streaming/unread
  assert.equal(
    statusOf(renderSessionItem({ streaming: true }, {
      sessionErrors: { 'ssr-session': true },
      waitingInputSessions: { 'ssr-session': { prompt: 'P' } },
      unreadSessions: { 'ssr-session': true },
    })),
    'error',
    'render priority error highest'
  )
  // waiting-input 压 streaming/unread，prompt 进 tooltip（>120 截断）
  const waitingHtml = renderSessionItem({ streaming: true }, {
    waitingInputSessions: { 'ssr-session': { prompt: '长'.repeat(200) } },
  })
  assert.equal(statusOf(waitingHtml), 'waiting-input', 'render priority waiting > streaming')
  assert.ok(waitingHtml.includes(`title="${'长'.repeat(120)}…"`), 'waiting prompt tooltip truncated at 120 chars')
  // P2-1⑦：编译后 CSS 必须把令牌绑定到 data-status 选择器（交换 success/warning 会红），见下方 rspack CSS 产物断言

  // P2-1 编译后 CSS 断言：用 rspack 生成真实生产 CSS（css/module + lightningcss），解析 data-status 规则
  {
    const cssTmp = path.join(outDir, 'css-probe')
    mkdirSync(path.join(cssTmp, 'out'), { recursive: true })
    const cssEntry = path.join(cssTmp, 'entry.ts')
    // 必须消费默认导出，否则 production 下 CSS module 被 tree-shake 只剩 keyframes
    writeFileSync(cssEntry, `import styles from '${root}/src/components/sider/SessionItem.module.css'\nconsole.log(styles)\n`)
    const cssConfig = path.join(cssTmp, 'config.cjs')
    writeFileSync(cssConfig, `const path = require('node:path')
module.exports = {
  mode: 'production',
  target: 'web',
  context: ${JSON.stringify(root)},
  entry: ${JSON.stringify(cssEntry)},
  output: { path: ${JSON.stringify(path.join(cssTmp, 'out'))}, filename: 'bundle.js', cssFilename: 'bundle.css', publicPath: 'auto' },
  resolve: { extensions: ['.tsx','.ts','.js'], extensionAlias: { '.js': ['.ts','.tsx','.js'] } },
  module: {
    parser: { 'css/module': { namedExports: false } },
    generator: { 'css/module': { localIdentName: '[local]-[hash:6]' } },
    rules: [
      { test: /\\.module\\.css$/, type: 'css/module', use: [{ loader: 'builtin:lightningcss-loader', options: { targets: ['chrome >= 105'] } }] },
    ],
  },
}
`)
    execFileSync(path.join(root, 'node_modules', '.bin', 'rspack'), ['build', '-c', cssConfig], { cwd: root, stdio: 'pipe' })
    const bundleCss = readFileSync(path.join(cssTmp, 'out', 'bundle.css'), 'utf8')
    const cls = (bundleCss.match(/\.(statusDot-[a-z0-9]+)/) ?? [])[1]
    assert.ok(cls, `compiled bundle has statusDot class: ${bundleCss.slice(0, 600)}`)
    // 每条 data-status 规则必须把对应令牌绑定到正确选择器
    const ruleFor = (status) => {
      const re = new RegExp(`\\.${cls}\\[data-status=["']?${status}["']?\\]\\s*\\{([^}]*)\\}`)
      const m = bundleCss.match(re)
      return m ? m[1] : ''
    }
    assert.ok(ruleFor('streaming').includes('--dsw-alias-brand-primary'), 'compiled: streaming uses brand token')
    assert.ok(ruleFor('streaming').includes('breathing'), 'compiled: streaming runs breathing animation')
    assert.ok(ruleFor('unread').includes('--dsw-alias-state-success-primary'), 'compiled: unread uses success token (not warning)')
    assert.ok(!ruleFor('unread').includes('--dsw-alias-state-warning-primary'), 'compiled: unread not warning token')
    assert.ok(ruleFor('error').includes('--dsw-alias-state-error-primary'), 'compiled: error uses error token')
    assert.ok(ruleFor('waiting-input').includes('--dsw-alias-state-warning-primary'), 'compiled: waiting-input uses warning token (not success)')
    assert.ok(!ruleFor('waiting-input').includes('--dsw-alias-state-success-primary'), 'compiled: waiting-input not success token')
    // 花括号配对提取块（生产 CSS 为压缩单行，不能依赖换行）
    const blockAfter = (css, regex) => {
      const m = regex.exec(css)
      if (!m) return ''
      const open = css.indexOf('{', m.index)
      if (open < 0) return ''
      let depth = 0
      for (let i = open; i < css.length; i += 1) {
        if (css[i] === '{') depth += 1
        else if (css[i] === '}') {
          depth -= 1
          if (depth === 0) return css.slice(open + 1, i)
        }
      }
      return ''
    }
    // P1-1：reduce 媒体块内必须存在与 streaming 同特异性的 animation:none 规则（&[data-status='streaming']）
    const reduceBlock = blockAfter(bundleCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{/)
    assert.ok(
      reduceBlock.includes(`.${cls}[data-status="streaming"]`) ||
        reduceBlock.includes(`.${cls}[data-status='streaming']`) ||
        reduceBlock.includes(`.${cls}[data-status=streaming]`),
      `compiled: reduced-motion rule targets .statusDot[data-status=streaming] (same specificity): ${reduceBlock}`
    )
    assert.ok(/animation:\s*none/.test(reduceBlock), 'compiled: reduced-motion sets animation none')
    // P1-2：breathing keyframes 最低 opacity >= 0.85（对比度门禁）
    const keyframes = blockAfter(bundleCss, /@keyframes\s+breathing-[a-z0-9]+\s*\{/)
    assert.ok(keyframes.length > 0, 'compiled: breathing keyframes present')
    const opacities = [...keyframes.matchAll(/opacity:\s*([0-9.]+)/g)].map((m) => Number(m[1]))
    assert.ok(opacities.length > 0 && Math.min(...opacities) >= 0.85, `breathing min opacity >= 0.85, got ${opacities.join(',')}`)
    rmSync(cssTmp, { recursive: true, force: true })
  }

  // P2-2：prompt 超 2000 显式 E_VALIDATION（不静默截断）；存储层 setSessionWaitingInput 有上限
  chatStore.newChat()
  const limitRes = await chatStore.runHostChat('prompt 上限会话')
  assert.equal(limitRes.ok, true)
  const LIMIT = limitRes.sessionId
  const tooLong = await registry.executeTool('session_request_user_input', { sessionId: LIMIT, prompt: 'x'.repeat(2001) })
  assert.equal(tooLong.ok, false, 'prompt > 2000 rejected')
  assert.equal(tooLong.error, 'E_VALIDATION')
  assert.equal(chat.getState().waitingInputSessions[LIMIT], undefined, 'rejected prompt does not set waiting state')
  const okLen = await registry.executeTool('session_request_user_input', { sessionId: LIMIT, prompt: 'x'.repeat(2000) })
  assert.equal(okLen.ok, true, 'prompt == 2000 accepted')
  chatStore.setSessionWaitingInput(LIMIT, true, 'y'.repeat(5000))
  assert.equal(chat.getState().waitingInputSessions[LIMIT].prompt.length, 2000, 'store clamps prompt to 2000')
  chatStore.setSessionWaitingInput(LIMIT, false)

  // P2-1③：replaceHistory 清理三张状态 map（先置位再断言，突变去掉会红）
  chatStore.newChat()
  const rhRes = await chatStore.runHostChat('replaceHistory 状态会话')
  assert.equal(rhRes.ok, true)
  const RH = rhRes.sessionId
  chatStore.setSessionWaitingInput(RH, true, 'rh')
  chatStore.useChatStore.setState((state) => ({
    unreadSessions: { ...state.unreadSessions, [RH]: true },
    sessionErrors: { ...state.sessionErrors, [RH]: true },
  }))
  assert.equal(chat.getState().unreadSessions[RH], true)
  assert.equal(chat.getState().sessionErrors[RH], true)
  assert.ok(chat.getState().waitingInputSessions[RH])
  await chatStore.replaceHistory(async () => {})
  assert.deepEqual(chat.getState().unreadSessions, {}, 'replaceHistory clears unreadSessions')
  assert.deepEqual(chat.getState().sessionErrors, {}, 'replaceHistory clears sessionErrors')
  assert.deepEqual(chat.getState().waitingInputSessions, {}, 'replaceHistory clears waitingInputSessions')

  // 静态断言：SessionItem 单状态点 data-status 五态 + CSS 令牌/prefers-reduced-motion；zh/en 文案无旧「后台运行」分区残留
  const sessionItemSrc = readFileSync(path.join(root, 'src/components/sider/SessionItem.tsx'), 'utf8')
  const sessionItemCss = readFileSync(path.join(root, 'src/components/sider/SessionItem.module.css'), 'utf8')
  const zhSrc = readFileSync(path.join(root, 'src/i18n/zh.ts'), 'utf8')
  const enSrc = readFileSync(path.join(root, 'src/i18n/en.ts'), 'utf8')
  assert.ok(sessionItemSrc.includes('data-testid="session-status-dot"'), 'single status dot testid')
  assert.ok(sessionItemSrc.includes('data-status={status}'), 'status dot carries data-status')
  assert.ok(!sessionItemSrc.includes('session-bg-badge'), 'old bg badge removed')
  assert.ok(!sessionItemSrc.includes('styles.streamDot'), 'old streamDot removed')
  assert.ok(!sessionItemSrc.includes('styles.bgBadge'), 'old bgBadge removed')
  assert.ok(!sessionItemCss.includes('.streamDot'), 'old streamDot CSS removed')
  assert.ok(!sessionItemCss.includes('.bgBadge'), 'old bgBadge CSS removed')
  assert.ok(sessionItemSrc.includes('resolveSessionStatus'), 'SessionItem resolves status via priority helper')
  assert.ok(!zhSrc.includes('sessionBackgroundBadge'), 'dead sessionBackgroundBadge key removed (zh)')
  assert.ok(!enSrc.includes('sessionBackgroundBadge'), 'dead sessionBackgroundBadge key removed (en)')
  assert.ok(sessionItemCss.includes('prefers-reduced-motion: reduce'), 'reduced motion media block present')
  assert.ok(sessionItemCss.includes('animation: breathing'), 'streaming breathes')
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(sessionItemCss.replace(/\/\*[\s\S]*?\*\//g, '')), 'no hardcoded hex in SessionItem CSS')
  // 文案改名：zh/en 同步、无旧「后台运行」/Background running 分区与徽标残留
  assert.ok(zhSrc.includes("backgroundSectionTitle: '运行中'"), 'zh section renamed to 运行中')
  assert.ok(enSrc.includes("backgroundSectionTitle: 'Running'"), 'en section renamed to Running')
  for (const oldText of ["'后台运行'", "'固定到后台运行'", "'取消后台运行'", "'关闭后台运行'", "'关闭后台运行（会话保留在普通列表）'"]) {
    assert.ok(!zhSrc.includes(oldText), `zh no old wording ${oldText}`)
  }
  for (const oldText of ["'Background running'", "'Pin to background'", "'Unpin from background'", "'Close background run'", "'Close background run (chat stays in the normal list)'"]) {
    assert.ok(!enSrc.includes(oldText), `en no old wording ${oldText}`)
  }
  console.log('OK 20: 状态点优先级/未读/异常/等待输入/工具/文案/渲染层与编译 CSS 断言')
}

// ---------------------------------------------------------------------------
// 21. Owner 2026-12-31：miniapp_run 激活对应会话右侧面板（panelOpen + 切 activeId + 聚焦实例）
// ---------------------------------------------------------------------------
{
  chatStore.newChat()
  const actA = await chatStore.runHostChat('激活面板会话 A')
  assert.equal(actA.ok, true)
  const SA = actA.sessionId
  chatStore.newChat()
  const actB = await chatStore.runHostChat('激活面板会话 B')
  assert.equal(actB.ok, true)
  const SB = actB.sessionId
  assert.notEqual(SA, SB)
  host.stopAllMiniApps()
  // 当前活跃 = SB、面板关闭；在非活跃会话 SA 运行小程序
  chatStore.selectSession(SB)
  host.setMiniAppPanelOpen(false)
  assert.equal(chat.getState().activeId, SB)
  const createdAct = JSON.parse((await registry.executeTool('miniapp_create', { html: HTML_A.replace('Agent Probe', 'Activate Panel'), name: 'activate-panel' })).text)
  assert.equal(createdAct.ok, true, JSON.stringify(createdAct))
  const runAct = JSON.parse((await registry.executeTool('miniapp_run', { id: createdAct.id, sessionId: SA })).text)
  assert.equal(runAct.ok, true, JSON.stringify(runAct))
  assert.equal(runAct.sessionId, SA)
  assert.equal(host.useMiniApp.getState().panelOpen, true, 'miniapp_run opens right-side panel (panelOpen=true)')
  assert.equal(chat.getState().activeId, SA, 'miniapp_run switches activeId to target session')
  assert.equal(host.getActiveMiniAppSessionId(), SA, 'host active session synced to target session')
  assert.equal(host.getFocusedMiniAppInstanceId(), runAct.instanceId, 'new instance focused')
  assert.equal(host.useMiniApp.getState().focusedInstanceId, runAct.instanceId, 'reactive focusedInstanceId points to instance')
  assert.equal(host.useMiniApp.getState().instances[SA]?.some((i) => i.instanceId === runAct.instanceId), true)
  // 幂等重开（已存在实例）同样激活面板 + 切换会话 + 聚焦
  chatStore.selectSession(SB)
  host.setMiniAppPanelOpen(false)
  host.focusMiniAppInstance(null)
  const rerun = JSON.parse((await registry.executeTool('miniapp_run', { id: createdAct.id, sessionId: SA })).text)
  assert.equal(rerun.ok, true, JSON.stringify(rerun))
  assert.equal(rerun.instanceId, runAct.instanceId, 'idempotent rerun same instance')
  assert.equal(host.useMiniApp.getState().panelOpen, true, 'idempotent miniapp_run opens panel')
  assert.equal(chat.getState().activeId, SA, 'idempotent miniapp_run switches activeId')
  assert.equal(host.getFocusedMiniAppInstanceId(), runAct.instanceId, 'idempotent miniapp_run focuses instance')
  // 同一会话多个实例：运行第二个实例后聚焦切到新实例（面板 tab 跟随）
  const createdAct2 = JSON.parse((await registry.executeTool('miniapp_create', { html: HTML_A.replace('Agent Probe', 'Activate Panel 2'), name: 'activate-panel-2' })).text)
  const runAct2 = JSON.parse((await registry.executeTool('miniapp_run', { id: createdAct2.id, sessionId: SA })).text)
  assert.equal(runAct2.ok, true, JSON.stringify(runAct2))
  assert.equal(host.getFocusedMiniAppInstanceId(), runAct2.instanceId, 'second run focuses its instance')
  assert.equal(host.useMiniApp.getState().focusedInstanceId, runAct2.instanceId)
  // 失败路径（不存在的会话）不切换 activeId、不打开面板
  chatStore.selectSession(SB)
  host.setMiniAppPanelOpen(false)
  const badAct = JSON.parse((await registry.executeTool('miniapp_run', { id: createdAct.id, sessionId: 'no-such-activation' })).text)
  assert.equal(badAct.error, 'SESSION_NOT_FOUND')
  assert.equal(chat.getState().activeId, SB, 'failed run does not switch activeId')
  assert.equal(host.useMiniApp.getState().panelOpen, false, 'failed run does not open panel')
  // 其它路径（runMiniAppInSession 直调，非 miniapp_run）不自行切 activeId/面板（由调用方决定）
  chatStore.selectSession(SB)
  host.setMiniAppPanelOpen(false)
  const directRun = await host.runMiniAppInSession(createdAct.id, SA, { record: { id: createdAct.id, name: 'activate-panel', html: '', injectedHtml: '', originalHash: 'h', injectedHash: 'h', runtimeVersion: 2, originalBytes: 1, createdAt: 0, updatedAt: 0 } })
  assert.equal(directRun.ok, true, JSON.stringify(directRun))
  assert.equal(chat.getState().activeId, SB, 'direct runMiniAppInSession does not switch activeId')
  assert.equal(host.useMiniApp.getState().panelOpen, false, 'direct runMiniAppInSession does not open panel')
  host.stopAllMiniApps()
  host.setMiniAppPanelOpen(false)
  // P2-1（复核）：同一实例重复激活也自增 focusNonce（面板据此重新选 tab/退出列表），
  // focusedInstanceId 同值时 nonce 仍变化；普通 focusMiniAppInstance 不增 nonce
  {
    const rec = { id: 'focus-nonce', name: 'fn', html: '', injectedHtml: '', originalHash: 'h', injectedHash: 'h', runtimeVersion: 2, originalBytes: 1, createdAt: 0, updatedAt: 0 }
    chatStore.selectSession(SA)
    const r = await host.runMiniAppInSession('focus-nonce', SA, { record: rec })
    assert.equal(r.ok, true)
    const nonce0 = host.useMiniApp.getState().focusNonce
    assert.equal(host.focusMiniAppInstance(r.instanceId), true)
    assert.equal(host.useMiniApp.getState().focusNonce, nonce0, 'plain focusMiniAppInstance does not bump focusNonce')
    assert.equal(host.requestMiniAppFocus(r.instanceId), true)
    assert.equal(host.useMiniApp.getState().focusNonce, nonce0 + 1, 'requestMiniAppFocus bumps focusNonce')
    assert.equal(host.useMiniApp.getState().focusedInstanceId, r.instanceId)
    assert.equal(host.requestMiniAppFocus(r.instanceId), true)
    assert.equal(host.useMiniApp.getState().focusNonce, nonce0 + 2, 'same-instance repeat activation bumps focusNonce again')
    assert.equal(host.requestMiniAppFocus('no-such-id'), false)
    assert.equal(host.useMiniApp.getState().focusNonce, nonce0 + 2, 'failed focus does not bump nonce')
    host.stopAllMiniApps()
  }
  console.log('OK 21: miniapp_run 激活对应会话面板（panelOpen + 切 activeId + 聚焦实例/focusNonce；幂等/失败路径）')
}

// ---------------------------------------------------------------------------
// 22. Owner 2026-12-31：session_interrupt / session_resume 工具面 + 错误码
// ---------------------------------------------------------------------------
{
  chatStore.newChat()
  const srRes = await chatStore.runHostChat('中断恢复会话 IR')
  assert.equal(srRes.ok, true)
  const IR = srRes.sessionId
  host.stopAllMiniApps()
  host.setMiniAppPanelOpen(false)

  // 非流式：interrupt 返回 interrupted:false + resumable/messageId，不报错
  const idle = JSON.parse((await registry.executeTool('session_interrupt', { sessionId: IR })).text)
  assert.equal(idle.ok, true, JSON.stringify(idle))
  assert.equal(idle.interrupted, false, 'idle interrupt returns interrupted:false')
  assert.equal(typeof idle.resumable, 'boolean')
  assert.ok(idle.messageId, 'idle interrupt reports last assistant messageId')

  // 未知会话
  const nf = JSON.parse((await registry.executeTool('session_interrupt', { sessionId: 'no-such-session' })).text)
  assert.equal(nf.error, 'SESSION_NOT_FOUND')
  const rnf = JSON.parse((await registry.executeTool('session_resume', { sessionId: 'no-such-session' })).text)
  assert.equal(rnf.error, 'SESSION_NOT_FOUND')

  // 错误 messageId → SESSION_NOT_RESUMABLE（带 messageId）
  const badMsg = JSON.parse((await registry.executeTool('session_resume', { sessionId: IR, messageId: 'msg-nope' })).text)
  assert.equal(badMsg.error, 'SESSION_NOT_RESUMABLE', JSON.stringify(badMsg))
  assert.equal(badMsg.messageId, 'msg-nope')

  // 流式中 interrupt → stopped，messageId 报告；settle 后 session_resume 续写成功
  chatStore.selectSession(IR)
  fetchMode = 'hold'
  const holdRes = chatStore.runHostChat('中断目标请求', { sessionId: IR })
  await new Promise((r) => setTimeout(r, 60))
  assert.ok(chat.getState().streaming[IR], 'IR is streaming before interrupt')
  const intr = JSON.parse((await registry.executeTool('session_interrupt', { sessionId: IR })).text)
  assert.equal(intr.ok, true, JSON.stringify(intr))
  assert.equal(intr.interrupted, true, 'streaming interrupt returns interrupted:true')
  assert.ok(intr.messageId, 'interrupt returns messageId')
  if (streamHold) {
    try { streamHold.close() } catch {}
    streamHold = null
  }
  await holdRes.catch(() => {})
  fetchMode = 'ok'
  await new Promise((r) => setTimeout(r, 80))
  const irSession = chat.getState().sessionCache[IR]
  const interruptedMsg = irSession.messages.find((m) => m.id === intr.messageId)
  assert.ok(interruptedMsg, 'interrupted message exists')
  assert.equal(interruptedMsg.status, 'stopped', 'interrupted reply settles as stopped')

  // 忙时 resume → SESSION_BUSY
  fetchMode = 'hold'
  const busyHold = chatStore.runHostChat('忙时新建回复', { sessionId: IR })
  await new Promise((r) => setTimeout(r, 40))
  const busyRes = JSON.parse((await registry.executeTool('session_resume', { sessionId: IR })).text)
  assert.equal(busyRes.error, 'SESSION_BUSY', JSON.stringify(busyRes))
  chatStore.stopReply(IR)
  if (streamHold) {
    try { streamHold.close() } catch {}
    streamHold = null
  }
  await busyHold.catch(() => {})
  fetchMode = 'ok'
  await new Promise((r) => setTimeout(r, 80))

  // 恢复 stopped 回复：缺省 messageId 取可见路径末条助手消息
  const resumed = JSON.parse((await registry.executeTool('session_resume', { sessionId: IR })).text)
  assert.equal(resumed.ok, true, JSON.stringify(resumed))
  assert.equal(resumed.resumed, true)
  assert.equal(resumed.sessionId, IR)
  await new Promise((r) => setTimeout(r, 150))
  const afterResume = chat.getState().sessionCache[IR].messages.find((m) => m.id === resumed.messageId)
  assert.ok(afterResume, 'resumed message present')
  assert.notEqual(afterResume.status, 'stopped', 'resumed reply is no longer stopped (streamed again)')
  assert.equal(afterResume.status, 'done', 'resumed reply finishes done (no tool calls, end_turn)')
  assert.ok(Object.keys(chat.getState().streaming).length === 0, 'resume stream finished')

  // 完成后再次 resume → SESSION_NOT_RESUMABLE（done 且 stopReason 非 max_tokens）
  const again = JSON.parse((await registry.executeTool('session_resume', { sessionId: IR })).text)
  assert.equal(again.error, 'SESSION_NOT_RESUMABLE', JSON.stringify(again))

  // P2-4（复核）：messageId 仅在可见路径末条为 assistant 时给出，与 resumable 口径一致
  {
    const userOnlySession = 'user-only-session'
    chatStore.useChatStore.setState((state) => ({
      sessions: [
        ...state.sessions.filter((item) => item.id !== userOnlySession),
        { id: userOnlySession, title: 'user-only', createdAt: Date.now(), updatedAt: Date.now() },
      ],
      sessionCache: {
        ...state.sessionCache,
        [userOnlySession]: {
          id: userOnlySession,
          title: 'user-only',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          messages: [
            { id: 'u-only-1', role: 'user', content: 'only user', files: [], createdAt: Date.now() },
          ],
          rootMessageId: undefined,
        },
      },
    }))
    const userOnly = JSON.parse((await registry.executeTool('session_interrupt', { sessionId: userOnlySession })).text)
    assert.equal(userOnly.ok, true, JSON.stringify(userOnly))
    assert.equal(userOnly.interrupted, false)
    assert.equal(userOnly.resumable, false, 'P2-4: last is user → resumable false')
    assert.equal('messageId' in userOnly, false, 'P2-4: messageId omitted when last visible message is not assistant')
    const userOnlyResume = JSON.parse((await registry.executeTool('session_resume', { sessionId: userOnlySession })).text)
    assert.equal(userOnlyResume.error, 'SESSION_NOT_RESUMABLE', 'P2-4: resume on user-only path not resumable')
    chatStore.useChatStore.setState((state) => ({
      sessions: state.sessions.filter((item) => item.id !== userOnlySession),
    }))
  }

  // 工具面 iframe 一律 FORBIDDEN
  for (const name of ['session_interrupt', 'session_resume']) {
    const outcome = await registry.executeTool(name, { sessionId: IR }, { iframe: true, instanceId: 'i' })
    assert.equal(outcome.ok, false, `${name} rejected for iframe`)
    assert.equal(outcome.error, 'FORBIDDEN', `${name} FORBIDDEN for iframe`)
  }
  console.log('OK 22: session_interrupt / session_resume（中断落 stopped、续写完成、错误码与 iframe FORBIDDEN）')
}

// ---------------------------------------------------------------------------
// 23. Owner 2026-12-31：beforeunload 守卫纯函数 + closeRunningSession choke point
// ---------------------------------------------------------------------------
{
  // 23a. 纯函数 shouldWarnBeforeUnload：无运行内容不拦截；流式或非 suspended 实例时拦截；仅 suspended 不拦截
  assert.equal(runningGuard.shouldWarnBeforeUnload({ streamingIds: [], instances: [] }), false, 'idle → no warn')
  assert.equal(runningGuard.shouldWarnBeforeUnload({ streamingIds: ['s1'], instances: [] }), true, 'streaming → warn')
  assert.equal(
    runningGuard.shouldWarnBeforeUnload({ streamingIds: [], instances: [{ status: 'loading' }] }),
    true,
    'running miniapp → warn'
  )
  assert.equal(
    runningGuard.shouldWarnBeforeUnload({ streamingIds: [], instances: [{ status: 'ready' }] }),
    true,
    'ready miniapp → warn'
  )
  assert.equal(
    runningGuard.shouldWarnBeforeUnload({ streamingIds: [], instances: [{ status: 'suspended' }] }),
    false,
    'suspended-only → no warn'
  )
  assert.equal(
    runningGuard.shouldWarnBeforeUnload({ streamingIds: [], instances: [{ status: 'suspended' }, { status: 'ready' }] }),
    true,
    'suspended + running → warn'
  )
  // handler 语义：设置 preventDefault + returnValue=''；无运行内容不设置
  const makeEvent = () => ({
    defaultPrevented: false,
    returnValue: undefined,
    preventDefault() { this.defaultPrevented = true },
  })
  chatStore.newChat()
  const rgRes = await chatStore.runHostChat('守卫会话 RG')
  assert.equal(rgRes.ok, true)
  const RG = rgRes.sessionId
  host.stopAllMiniApps()
  let event = makeEvent()
  const idleRet = runningGuard.createBeforeUnloadHandler()(event)
  assert.equal(idleRet, undefined, 'idle handler returns undefined')
  assert.equal(event.defaultPrevented, false, 'idle handler does not preventDefault')
  assert.equal(event.returnValue, undefined, 'idle handler leaves returnValue untouched')

  fetchMode = 'hold'
  const holdRg = chatStore.runHostChat('流式会话 RG', { sessionId: RG })
  await new Promise((r) => setTimeout(r, 40))
  assert.ok(chat.getState().streaming[RG], 'RG streaming')
  event = makeEvent()
  const warnRet = runningGuard.createBeforeUnloadHandler()(event)
  assert.equal(warnRet, '', 'running handler returns ""')
  assert.equal(event.defaultPrevented, true, 'running handler preventDefault')
  assert.equal(event.returnValue, '', 'running handler sets returnValue = ""')
  // 运行中小程序也触发（即使无流式）
  chatStore.stopReply(RG)
  if (streamHold) {
    try { streamHold.close() } catch {}
    streamHold = null
  }
  await holdRg.catch(() => {})
  fetchMode = 'ok'
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(Object.keys(chat.getState().streaming).length, 0, 'no streaming after stop')
  event = makeEvent()
  assert.equal(runningGuard.createBeforeUnloadHandler()(event), undefined, 'idle again → no warn')
  const runRg = await host.runMiniAppInSession('guard-app', RG, { record: { id: 'guard-app', name: 'g', html: '', injectedHtml: '', originalHash: 'h', injectedHash: 'h', runtimeVersion: 2, originalBytes: 1, createdAt: 0, updatedAt: 0 } })
  assert.equal(runRg.ok, true)
  event = makeEvent()
  assert.equal(runningGuard.createBeforeUnloadHandler()(event), '', 'running miniapp → warn')
  assert.equal(event.defaultPrevented, true)
  // 仅挂起 → 不拦截（suspended 不占运行资源）
  await host.suspendMiniAppInstance(runRg.instanceId)
  assert.equal(host.getInstance(runRg.instanceId)?.status, 'suspended', 'instance suspended')
  event = makeEvent()
  assert.equal(runningGuard.createBeforeUnloadHandler()(event), undefined, 'suspended-only → no warn')
  host.stopMiniAppInstance(runRg.instanceId)

  // 23b. closeRunningSession：停回复 + 停小程序 + dismissed；返回 {stoppedReply, stoppedApps}
  chatStore.newChat()
  const crRes = await chatStore.runHostChat('关闭运行中会话 CR')
  assert.equal(crRes.ok, true)
  const CR = crRes.sessionId
  host.stopAllMiniApps()
  background.pinBackgroundSession(CR)
  const ra = await host.runMiniAppInSession('close-a', CR, { record: { id: 'close-a', name: 'a', html: '', injectedHtml: '', originalHash: 'ha', injectedHash: 'ha', runtimeVersion: 2, originalBytes: 1, createdAt: 0, updatedAt: 0 } })
  const rb = await host.runMiniAppInSession('close-b', CR, { record: { id: 'close-b', name: 'b', html: '', injectedHtml: '', originalHash: 'hb', injectedHash: 'hb', runtimeVersion: 2, originalBytes: 1, createdAt: 0, updatedAt: 0 } })
  assert.equal(ra.ok, true)
  assert.equal(rb.ok, true)
  assert.equal(host.getSessionRunningCount(CR), 2)
  fetchMode = 'hold'
  const closeHold = chatStore.runHostChat('关闭目标流式', { sessionId: CR })
  await new Promise((r) => setTimeout(r, 60))
  assert.ok(chat.getState().streaming[CR], 'CR streaming before closeRunningSession')
  const result = sessionLifecycle.closeRunningSession(CR)
  assert.equal(result.stoppedReply, true, 'closeRunningSession reports stoppedReply=true')
  assert.equal(result.stoppedApps, 2, 'closeRunningSession stops 2 miniapps')
  assert.equal(host.getSessionRunningCount(CR), 0, 'all miniapps stopped')
  assert.equal(background.isBackgroundSession(CR), false, 'removed from running section')
  assert.equal(background.useBackgroundSessions.getState().dismissed.has(CR), true, 'marked dismissed')
  if (streamHold) {
    try { streamHold.close() } catch {}
    streamHold = null
  }
  await closeHold.catch(() => {})
  fetchMode = 'ok'
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(Object.keys(chat.getState().streaming).length, 0, 'streaming cleared')
  const closeMsg = chat.getState().sessionCache[CR].messages.at(-1)
  assert.equal(closeMsg?.role, 'assistant')
  assert.equal(closeMsg?.status, 'stopped', 'reply settled as stopped')
  // 不存在的会话：幂等空操作
  const empty = sessionLifecycle.closeRunningSession('no-such-session-close')
  assert.deepEqual(empty, { stoppedReply: false, stoppedApps: 0 })
  console.log('OK 23: beforeunload 守卫纯函数/handler + closeRunningSession 停回复/停小程序/dismissed')
}

// ---------------------------------------------------------------------------
// 24. 每轮对话结束（done/stopped/error）后刷新余额与已使用（POST /api/chat/points/refresh，2s 节流，失败静默）
// ---------------------------------------------------------------------------
{
  // 预置已绑定 key（含 apiKey）与积分刷新 mock 计数
  const keyBefore = {
    bound: true, balanceCents: 967, usedCents: 33, usageSyncedAt: '2027-01-01T00:00:00Z',
    apiKey: 'probe-gateway-key', groupKey: 'normal', groupName: '普通组', concurrency: 4,
  }
  hive.useHiveSession.setState({ token: 'probe-token', key: { ...keyBefore } })
  const prevFetch = globalThis.fetch
  const refreshCalls = []
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes('/api/chat/points/refresh')) {
      refreshCalls.push({ method: init?.method ?? 'GET', auth: new Headers(init?.headers).get('authorization') })
      return new Response(JSON.stringify({
        balanceCents: 967, usedCents: 40, usageSyncedAt: '2027-01-01T00:05:00Z',
        groupKey: 'normal', groupName: '普通组', concurrency: 4,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return prevFetch(url, init)
  }
  // 24a. 正常 done：finally 后触发一次刷新，key 剩余下降且保留 apiKey
  hive.resetHivePointsRefreshThrottle()
  chatStore.newChat()
  fetchMode = 'ok'
  const doneRes = await chatStore.runHostChat('积分刷新 done')
  assert.equal(doneRes.ok, true)
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(refreshCalls.length, 1, `done 回合应刷新 1 次（实际 ${refreshCalls.length}）`)
  assert.equal(refreshCalls[0].method, 'POST', '刷新应为 POST')
  assert.equal(refreshCalls[0].auth, 'Bearer probe-token', '刷新应带 Bearer')
  const keyAfterDone = hive.useHiveSession.getState().key
  assert.equal(keyAfterDone.balanceCents, 967, 'done 后 key 余额按 refresh 返回回写（mock 为 967）')
  assert.equal(keyAfterDone.usedCents, 40, 'done 后 key 已用更新为 40')
  assert.equal(keyAfterDone.apiKey, 'probe-gateway-key', '刷新保留内存 apiKey')
  assert.equal(hive.availablePoints(keyAfterDone), 967, 'availablePoints 返回积分余额 967')

  // 24b. 2s 节流：紧接着再完成一轮不再发请求（仍保留现值）
  const doneAgain = await chatStore.runHostChat('积分刷新节流')
  assert.equal(doneAgain.ok, true)
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(refreshCalls.length, 1, '2s 节流内第二轮不得重复发请求')

  // 24c. stopped（用户停止）：同样走 finally 刷新
  hive.useHiveSession.setState({ key: { ...keyBefore } })
  hive.resetHivePointsRefreshThrottle()
  fetchMode = 'hold'
  const stoppedRun = chatStore.runHostChat('积分刷新 stopped', { sessionId: doneAgain.sessionId })
  await new Promise((r) => setTimeout(r, 50))
  assert.ok(chat.getState().streaming[doneAgain.sessionId], '会话处于流式')
  try { streamHold?.close() } catch {}
  streamHold = null
  chatStore.stopReply(doneAgain.sessionId)
  await stoppedRun.catch(() => {})
  fetchMode = 'ok'
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(refreshCalls.length, 2, `stopped 回合也应刷新（实际 ${refreshCalls.length - 1} 次新增）`)
  assert.equal(hive.useHiveSession.getState().key.usedCents, 40, 'stopped 后 key 已用更新')

  // 24d. error（模型请求失败）：同样走 finally 刷新，且失败刷新不改变会话状态
  hive.useHiveSession.setState({ key: { ...keyBefore } })
  hive.resetHivePointsRefreshThrottle()
  fetchMode = 'error'
  const errRun = await chatStore.runHostChat('积分刷新 error', { sessionId: doneAgain.sessionId })
  assert.equal(errRun.ok, false, 'error 回合失败')
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(refreshCalls.length, 3, 'error 回合也应刷新 1 次')
  fetchMode = 'ok'
  assert.equal(hive.useHiveSession.getState().key.usedCents, 40, 'error 后 key 仍按刷新更新')

  // 24e. 刷新本身失败（刷新端点 502）：不抛错、保留现值、不改会话状态
  hive.useHiveSession.setState({ key: { ...keyBefore } })
  hive.resetHivePointsRefreshThrottle()
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes('/api/chat/points/refresh')) {
      refreshCalls.push({ method: init?.method ?? 'GET', auth: new Headers(init?.headers).get('authorization') })
      return new Response(JSON.stringify({ code: 'E_UPSTREAM', message: 'magpie down' }), {
        status: 502, headers: { 'Content-Type': 'application/json' },
      })
    }
    return prevFetch(url, init)
  }
  const failRefreshRun = await chatStore.runHostChat('刷新失败仍正常回复', { sessionId: doneAgain.sessionId })
  assert.equal(failRefreshRun.ok, true, '刷新失败不影响对话完成')
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(refreshCalls.length, 4, '刷新失败也尝试了 1 次刷新')
  assert.equal(hive.useHiveSession.getState().key.balanceCents, 967, '刷新失败保留余额 967')
  assert.equal(hive.useHiveSession.getState().key.usedCents, 33, '刷新失败保留原已用 33')
  assert.equal(hive.getHiveToken(), 'probe-token', '刷新失败不改会话令牌')
  assert.equal(chat.getState().streaming[doneAgain.sessionId], undefined, '刷新失败不残留 streaming 状态')
  globalThis.fetch = prevFetch
  console.log('OK 24: 每轮对话结束（done/stopped/error）触发节流刷新余额/已使用 + 失败静默保留现值')
}

globalThis.fetch = baseFetch
assert.equal(eventsApiHits.length, 0, 'events API never called: ' + eventsApiHits.join(','))
console.log('PROBE PASS: agent-runtime（后台会话/多小程序/管理工具/跨会话消息与全局订阅）全部通过')
// 清理：停止事件流/重连定时器（避免 SSE 指数退避定时器和 hold 流让进程不退出）
try {
  someevents.someevents.disconnect()
  someevents.resetEventsState()
} catch {
  // ignore
}
process.exit(0)
