/**
 * host-call → 会话管线探针（Node，无浏览器，无 IndexedDB）：
 *   node scripts/host-chat-probe.mjs
 *
 * 用 rspack 把 chat store 打进 Node bundle，并将 `services/chat/db.ts` 替换为内存版 mock，
 * 模拟 `/v1/messages` SSE 响应，验证：
 * - 无活跃会话时 runHostChat 新建会话并设为 activeId，返回 assistant 纯文本，会话含 user+assistant；
 * - 再次调用复用已有活跃会话（追加消息，不新建会话）；
 * - 用户消息内容与 system prompt / max_tokens 传递到请求；
 * - 错误映射：401→API_KEY_FAILED、409→INSUFFICIENT_POINTS、429→RATE_LIMITED、network→CHAT_FAILED；
 * - 会话正在生成时返回 CHAT_BUSY（不打断当前生成）；
 * - host.ts 的 handleHostCall（经 message 事件触发）走同一管线并回 host-result。
 */
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'host-chat-probe-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

const entry = path.join(outDir, 'entry.ts')
writeFileSync(
  entry,
  `export * as chatStore from '${root}/src/services/chat/store.ts'
export * as host from '${root}/src/services/miniapp/host.ts'
export * as config from '${root}/src/services/config.ts'
export * as dbMock from '${root}/scripts/__hostchat-db-mock.ts'
export * as runtime from '${root}/src/services/miniapp/runtime.ts'
`
)

// rspack 配置单独放 scripts/host-chat-probe.config.cjs（避免模板转义），这里只传环境变量
const rspackConfig = path.join(root, 'scripts', 'host-chat-probe.config.cjs')
execFileSync(path.join(root, 'node_modules', '.bin', 'rspack'), ['build', '-c', rspackConfig], {
  cwd: root,
  stdio: 'pipe',
  env: {
    ...process.env,
    HOST_CHAT_PROBE_ROOT: root,
    HOST_CHAT_PROBE_OUT: outDir,
    HOST_CHAT_PROBE_ENTRY: entry,
  },
})
rmSync(entry, { force: true })
const requireProbe = createRequire(import.meta.url)
// Node globals needed by browser-targeted modules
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
  globalThis.__windowListeners = listeners
}
// Node 26 自带实验性 localStorage（无 --localstorage-file 时不可用），这里强制换成内存实现
{
  const storage = new Map()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
      clear: () => storage.clear(),
    },
  })
}

const mod = requireProbe(path.join(outDir, 'probe.cjs'))
const { chatStore, host, config, dbMock, runtime } = mod
rmSync(entry, { force: true })
process.on('exit', () => rmSync(outDir, { recursive: true, force: true }))

// 配置网关：让 streamReply 能拿到 config/apiKey/baseUrl
config.useRuntimeConfig.setState({
  ready: true,
  config: {
    source: 'local',
    baseUrl: 'https://gateway.test',
    apiKey: 'probe-key',
    model: 'probe-model',
    models: ['probe-model'],
    modelOptions: [{ id: 'probe-model' }],
    systemPrompt: 'SYS-PROMPT',
    showModelSelector: true,
  },
  loadError: null,
  modelInfos: [],
})

// 构造 SSE 响应
const sseResponse = (frames) => {
  const text = frames.map((f) => `event: ${f.event ?? 'message'}\ndata: ${JSON.stringify(f.data)}\n\n`).join('')
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text))
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

const okFrames = (replyText) => [
  { data: { type: 'message_start', message: { id: 'm1', model: 'probe-model', usage: {} } } },
  { data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
  { data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: replyText } } },
  { data: { type: 'content_block_stop', index: 0 } },
  { data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } } },
  { data: { type: 'message_stop' } },
]

const requests = []
let nextResponse = () => sseResponse(okFrames('你好'))
globalThis.fetch = async (url, init) => {
  requests.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : undefined, headers: init?.headers })
  return nextResponse()
}

// 1. 初始化 store（无会话）
dbMock.__reset()
const chat = chatStore.useChatStore
await chatStore.initChat()
assert.equal(chat.getState().ready, true)
assert.equal(chat.getState().activeId, null)

// 2. 无活跃会话：新建会话承载 host-call
let result = await chatStore.runHostChat('用四个字回答：你好吗？', { system: 'SYS-EXTRA', maxTokens: 64 })
assert.equal(result.ok, true, JSON.stringify(result))
assert.equal(result.text, '你好')
assert.ok(result.sessionId)
const stateAfter1 = chat.getState()
assert.equal(stateAfter1.activeId, result.sessionId, 'new session becomes activeId')
assert.equal(stateAfter1.sessions.length, 1)
assert.equal(stateAfter1.sessions[0].id, result.sessionId)
assert.equal(stateAfter1.sessions[0].title, '用四个字回答：你好吗？', 'title from first prompt line')
const session1 = stateAfter1.sessionCache[result.sessionId]
assert.ok(session1)
const userMsg = session1.messages.find((m) => m.role === 'user')
const assistantMsg = session1.messages.find((m) => m.role === 'assistant')
assert.equal(userMsg?.content, '用四个字回答：你好吗？')
assert.equal(assistantMsg?.status, 'done')
assert.equal(
  assistantMsg.blocks.filter((b) => b.type === 'text').map((b) => b.text).join(''),
  '你好'
)
// 请求体：system 含扩展 system prompt、max_tokens=64、消息含用户内容
assert.equal(requests.length, 1)
const req1 = requests[0].body
assert.ok(req1.system.includes('SYS-EXTRA'), 'system extended')
assert.ok(req1.system.includes('SYS-PROMPT'), 'config systemPrompt kept')
assert.equal(req1.max_tokens, 64)
assert.equal(req1.messages.at(-1).content, '用四个字回答：你好吗？')
// 持久化：dbMock 里有保存的会话
const saved1 = await dbMock.loadSession(result.sessionId)
assert.ok(saved1, 'session persisted via db.saveSession')
assert.ok(saved1.messages.some((m) => m.role === 'assistant' && m.status === 'done'))

// 3. 再次调用复用同一活跃会话，不新建
nextResponse = () => sseResponse(okFrames('第二次回答'))
const sessionId1 = result.sessionId
result = await chatStore.runHostChat('第二个问题', { maxTokens: 32 })
assert.equal(result.ok, true)
assert.equal(result.text, '第二次回答')
assert.equal(result.sessionId, sessionId1, 'reuses active session')
const stateAfter2 = chat.getState()
assert.equal(stateAfter2.sessions.length, 1, 'no new session created')
const session2 = stateAfter2.sessionCache[sessionId1]
assert.equal(session2.messages.filter((m) => m.role === 'user').length, 2)
assert.equal(session2.messages.filter((m) => m.role === 'assistant').length, 2)
assert.equal(requests[1].body.max_tokens, 32)
assert.ok(!requests[1].body.system.includes('SYS-EXTRA'), 'previous per-call system not sticky')

// 4. 错误映射
const errorCase = async (status, expectCode) => {
  nextResponse = () =>
    new Response(JSON.stringify({ error: { message: 'err', type: 'x' } }), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })
  const out = await chatStore.runHostChat('触发错误')
  assert.equal(out.ok, false, `status ${status} should fail`)
  assert.equal(out.error, expectCode, `status ${status} -> ${expectCode}, got ${out.error}`)
  assert.ok(out.sessionId, 'failed turn still reports sessionId')
}
await errorCase(401, 'API_KEY_FAILED')
await errorCase(409, 'INSUFFICIENT_POINTS')
await errorCase(429, 'RATE_LIMITED')
await errorCase(500, 'CHAT_FAILED')
// network error
nextResponse = () => {
  throw new TypeError('fetch failed')
}
{
  const out = await chatStore.runHostChat('网络失败')
  assert.equal(out.ok, false)
  assert.equal(out.error, 'CHAT_FAILED')
}
// 正常恢复
nextResponse = () => sseResponse(okFrames('恢复了'))

// 5. CHAT_BUSY：会话正在生成时返回 CHAT_BUSY（不打断当前生成）
{
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const encoder = new TextEncoder()
  let pushed = false
  nextResponse = () =>
    new Response(
      new ReadableStream({
        async start(controller) {
          const prefix = `event: message\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm-busy', model: 'probe-model', usage: {} } })}\n\n`
          controller.enqueue(encoder.encode(prefix))
          await gate
          const rest =
            `event: message\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n` +
            `event: message\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '正在生成' } })}\n\n` +
            `event: message\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n` +
            `event: message\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } })}\n\n` +
            `event: message\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`
          controller.enqueue(encoder.encode(rest))
          controller.close()
          pushed = true
        },
      }),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
    )
  const active = chat.getState().activeId
  const first = chatStore.runHostChat('长回复')
  await new Promise((r) => setTimeout(r, 50))
  assert.ok(chat.getState().streaming[active], 'session is streaming')
  const busy = await chatStore.runHostChat('并发请求')
  assert.equal(busy.ok, false)
  assert.equal(busy.error, 'CHAT_BUSY')
  release()
  const firstResult = await first
  assert.equal(firstResult.ok, true)
  assert.equal(firstResult.text, '正在生成')
  assert.ok(pushed)
  const activeSession = chat.getState().sessionCache[active]
  assert.ok(activeSession.messages.some((m) => m.role === 'user' && m.content === '并发请求') === false, 'busy request not appended')
}

// 6. 清除 activeId 后再次调用会新建会话
chatStore.newChat()
assert.equal(chat.getState().activeId, null)
const beforeNew = chat.getState().sessions.length
result = await chatStore.runHostChat('新会话承载')
assert.equal(result.ok, true)
assert.equal(chat.getState().sessions.length, beforeNew + 1)
assert.equal(chat.getState().activeId, result.sessionId)

// 7. host.ts handleHostCall 走同一管线并回 host-result
{
  const mainWindow = globalThis.window
  // 把 host 的 window message 监听收到的事件源当作 frameWindow
  let hostResult = null
  const frameWindow = {
    postMessage(message) {
      // host → iframe
      if (message.type === runtime.MINIAPP_HOST_RESULT_MESSAGE) {
        hostResult = message
      }
    },
  }
  // 多实例：在当前活跃会话中运行探针实例并挂载 iframe（instanceId = `${sessionId}::${appId}`）
  host.setActiveMiniAppSession(chat.getState().activeId)
  const runRes = await host.runMiniAppInSession('html-host', chat.getState().activeId, {
    record: { id: 'html-host', name: 'host-probe', html: '', injectedHtml: '', originalHash: 'h', injectedHash: 'h', runtimeVersion: 2, originalBytes: 1, createdAt: 0, updatedAt: 0 },
  })
  assert.equal(runRes.ok, true, JSON.stringify(runRes))
  host.attachMiniAppFrame(runRes.instanceId, { contentWindow: frameWindow })
  nextResponse = () => sseResponse(okFrames('宿主调用文本'))
  const fakeEvent = { type: 'message', source: frameWindow, data: { type: runtime.MINIAPP_HOST_CALL_MESSAGE, requestId: 'hc1', name: 'chat', args: { prompt: '宿主调用', maxTokens: 48 } } }
  mainWindow.dispatchEvent(fakeEvent)
  await new Promise((r) => setTimeout(r, 150))
  assert.ok(hostResult, 'host-result posted')
  assert.equal(hostResult.requestId, 'hc1')
  assert.equal(hostResult.ok, true, JSON.stringify(hostResult))
  assert.equal(hostResult.result.text, '宿主调用文本')
  const active = chat.getState().activeId
  const sess = chat.getState().sessionCache[active]
  assert.ok(sess.messages.some((m) => m.role === 'user' && m.content === '宿主调用'))
  assert.ok(sess.messages.some((m) => m.role === 'assistant' && m.status === 'done'))
  // 错误码格式保持 "CODE: detail"
  nextResponse = () => new Response(JSON.stringify({ error: { message: 'err' } }), { status: 401, headers: { 'Content-Type': 'application/json' } })
  hostResult = null
  mainWindow.dispatchEvent({ type: 'message', source: frameWindow, data: { type: runtime.MINIAPP_HOST_CALL_MESSAGE, requestId: 'hc2', name: 'chat', args: { prompt: '错误调用' } } })
  await new Promise((r) => setTimeout(r, 150))
  assert.ok(hostResult)
  assert.equal(hostResult.ok, false)
  assert.match(hostResult.error, /^API_KEY_FAILED:/)
}

console.log('PROBE PASS: runHostChat 会话管线（新建/复用/错误映射/CHAT_BUSY/host-call 桥）全部通过')
