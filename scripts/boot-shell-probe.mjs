/**
 * 启动壳 / 草稿 / 排队发送 Node 探针（rspack node bundle + 内存 idb mock）：
 *   node scripts/boot-shell-probe.mjs
 *
 * 覆盖：
 * 1) draftDb：drafts store 读写删（sessionId 与 `__new__` 映射）、空文本删行、schema v14 upgrade 幂等（保留旧数据）；
 * 2) drafts：setDraftText 防抖落盘、清空删行、flushDrafts 兜底、hydrateDrafts 不覆盖 dirty key / 回填非 dirty；
 * 3) bootState：activeId localStorage 读写清、queueShellSend FIFO/trim/清草稿、takePendingSends、失败回填；
 * 4) store：sendMessage 与 sendQueuedMessage 共用 submitPreparedMessage；sendQueuedMessage 成功（已有会话/新对话）、
 *    流式占用失败回填草稿+toast、会话不存在失败回填、importingHistory 失败回填；
 * 5) 反向突变自证（`--mutate=hydrate-dirty|restore-on-fail|queue-fifo`）：临时改源码 → 子探针失败 → 还原。
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'boot-shell-probe-build')
const inner = process.argv.includes('--inner')
const mutateArg = process.argv.find((arg) => arg.startsWith('--mutate='))
const mutateName = mutateArg?.slice('--mutate='.length)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// 反向突变自证：改源码 → 子探针必须失败 → 还原
// ---------------------------------------------------------------------------
const MUTATIONS = {
  'hydrate-dirty': {
    file: 'src/services/chat/drafts.ts',
    from: 'dirtyKeys.add(key)',
    to: 'void key',
  },
  'restore-on-fail': {
    file: 'src/services/chat/store.ts',
    from: 'setDraftText(restoreTarget, existing ? `${existing}\\n${text}` : text)',
    to: 'void restoreTarget; void existing; void text',
  },
  'queue-fifo': {
    file: 'src/boot/bootState.ts',
    from: 'pendingSends: [...state.pendingSends, send]',
    to: 'pendingSends: [send, ...state.pendingSends]',
  },
}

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
  console.log(output.split('\n').filter((l) => l.includes('AssertionError') || l.includes('FAIL')).slice(0, 2).join('\n'))
  process.exit(0)
}

rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

const entry = path.join(outDir, 'entry.ts')
writeFileSync(
  entry,
  `export * as draftDb from '${root}/src/boot/draftDb.ts'
export * as drafts from '${root}/src/services/chat/drafts.ts'
export * as bootState from '${root}/src/boot/bootState.ts'
export * as activeSession from '${root}/src/services/chat/activeSession.ts'
export * as chatStore from '${root}/src/services/chat/store.ts'
export * as db from '${root}/src/services/chat/db.ts'
export * as config from '${root}/src/services/config.ts'
export * as settings from '${root}/src/services/settings.ts'
export * as schema from '${root}/src/services/chat/schema.ts'
export * as idbMock from '${root}/scripts/__idb-mock.ts'
export * as toast from '${root}/src/components/base/toastState.ts'
`
)

const rspackConfig = path.join(outDir, 'boot-shell-probe.config.cjs')
writeFileSync(
  rspackConfig,
  `const path = require('node:path')
const { createRequire } = require('node:module')
const root = ${JSON.stringify(root)}
const mockIdb = path.join(root, 'scripts', '__idb-mock.ts').replace(/\\\\/g, '/')
const { NormalModuleReplacementPlugin } = createRequire(path.join(root, 'package.json'))('@rspack/core')
module.exports = {
  mode: 'development',
  target: 'node',
  context: root,
  entry: ${JSON.stringify(entry)},
  output: { path: ${JSON.stringify(outDir)}, filename: 'probe.cjs', library: { type: 'commonjs2' }, clean: false },
  resolve: { extensions: ['.tsx', '.ts', '.js'], extensionAlias: { '.js': ['.ts', '.tsx', '.js'] } },
  module: {
    parser: { 'css/module': { namedExports: false } },
    generator: { 'css/module': { localIdentName: '[local]-[hash:6]' } },
    rules: [
      {
        test: /\\.module\\.css$/,
        type: 'css/module',
        use: [{ loader: 'builtin:lightningcss-loader', options: { targets: ['chrome >= 105'] } }],
      },
      {
        test: /\\.(j|t)sx?$/,
        exclude: /[\\\\/]node_modules[\\\\/]/,
        loader: 'builtin:swc-loader',
        options: {
          jsc: { parser: { syntax: 'typescript', tsx: true }, transform: { react: { runtime: 'automatic' } }, externalHelpers: true },
          env: { targets: ['node >= 18'] },
        },
        type: 'javascript/auto',
      },
      { test: /\\.html$/, type: 'asset/source' },
      { test: /\\.wasm$/, type: 'asset/resource' },
    ],
  },
  plugins: [
    new NormalModuleReplacementPlugin(/^idb$/, (resource) => {
      resource.request = mockIdb
    }),
  ],
}
`
)
execFileSync(path.join(root, 'node_modules', '.bin', 'rspack'), ['build', '-c', rspackConfig], {
  cwd: root,
  stdio: 'pipe',
})

// Minimal browser globals for browser-targeted modules.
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
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    location: { origin: 'https://chat.test', href: 'https://chat.test/' },
  }
  globalThis.__windowListeners = listeners
}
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

const requireProbe = createRequire(import.meta.url)
const mod = requireProbe(path.join(outDir, 'probe.cjs'))
const {
  draftDb,
  drafts,
  bootState,
  activeSession,
  chatStore,
  config,
  settings,
  schema,
  idbMock,
  toast,
} = mod
rmSync(outDir, { recursive: true, force: true })

// SSE mock for /v1/messages
let sseHold = null
const sseFrames = (text) => [
  { type: 'message_start', message: { id: 'm1', model: 'probe-model', usage: {} } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } },
  { type: 'message_stop' },
]
const sseResponse = (frames) =>
  new Response(
    new ReadableStream({
      async start(controller) {
        if (sseHold) {
          controller.enqueue(
            new TextEncoder().encode(
              `event: message\ndata: ${JSON.stringify(sseFrames('x')[0])}\n\n`
            )
          )
          await sseHold
          controller.enqueue(
            new TextEncoder().encode(
              frames
                .slice(1)
                .map((f) => `event: message\ndata: ${JSON.stringify(f)}\n\n`)
                .join('')
            )
          )
          controller.close()
          return
        }
        controller.enqueue(
          new TextEncoder().encode(frames.map((f) => `event: message\ndata: ${JSON.stringify(f)}\n\n`).join(''))
        )
        controller.close()
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
  )
const requests = []
globalThis.fetch = async (url, init) => {
  const u = String(url)
  if (!u.includes('/v1/messages')) {
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const body = init?.body ? JSON.parse(init.body) : undefined
  requests.push({ url: u, body })
  return sseResponse(sseFrames('probe-reply'))
}

config.useRuntimeConfig.setState({
  ready: true,
  config: {
    source: 'local',
    baseUrl: 'https://gateway.test',
    apiKey: 'probe-key',
    model: 'probe-model',
    models: ['probe-model'],
    modelOptions: [{ id: 'probe-model' }],
    systemPrompt: 'SYS',
    showModelSelector: true,
  },
  loadError: null,
  modelInfos: [],
})
settings.useSettings.setState({ locale: 'zh-CN' })
chatStore.setCompactionConfigForTest({ enabled: false })

const ok = (msg) => console.log(`OK ${msg}`)

// ===========================================================================
// 1. schema v14 + draftDb CRUD（含 v13 → v14 upgrade 保留旧数据）
// ===========================================================================
{
  assert.equal(schema.CHAT_DEMO_DB_VERSION, 14, 'schema version bumped to 14')
  // 预置 v13 库（旧 stores + 数据），再通过 draftDb/真实 db 打开 → upgrade 必须新增 drafts 且保留旧数据
  const v13 = await idbMock.openDB('chat-demo', 13, {
    upgrade(udb) {
      for (const n of ['sessions', 'files', 'sessionsStaging', 'filesStaging', 'sessionSummaries', 'products', 'orders', 'deliveries', 'goodsKeys', 'sessionChunks', 'messageIndex', 'sessionCompactions']) {
        if (!udb.objectStoreNames.contains(n)) {
          udb.createObjectStore(n, { keyPath: n === 'goodsKeys' ? 'accountId' : n === 'deliveries' ? 'orderId' : n === 'sessionChunks' || n === 'messageIndex' || n === 'sessionCompactions' ? 'key' : 'id' })
        }
      }
    },
  })
  await v13.put('products', { id: 'p1', name: 'keep' })
  assert.deepEqual(await draftDb.loadAllDrafts(), [], 'v13 → v14 upgrade creates drafts store (empty)')
  const openV14 = await idbMock.openDB('chat-demo', 14, {})
  assert.equal((await openV14.get('products', 'p1'))?.name, 'keep', 'v13 data preserved after v14 upgrade')

  assert.equal(draftDb.draftKeyFor(null), '__new__', 'null maps to __new__')
  assert.equal(draftDb.draftKeyFor('s1'), 's1')
  assert.equal(draftDb.sessionIdForDraftKey('__new__'), null, '__new__ maps back to null')
  assert.equal(draftDb.sessionIdForDraftKey('s1'), 's1')
  assert.equal(draftDb.sessionIdForDraftKey(''), undefined, 'empty key rejected')

  await draftDb.putDraft('__new__', 'new draft text', 123)
  await draftDb.putDraft('s1', 'session draft', 456)
  let rows = await draftDb.loadAllDrafts()
  assert.equal(rows.length, 2, 'two drafts stored')
  assert.equal(rows.find((r) => r.key === '__new__')?.text, 'new draft text')
  assert.equal(rows.find((r) => r.key === 's1')?.text, 'session draft')
  assert.equal(rows.find((r) => r.key === 's1')?.updatedAt, 456)

  await draftDb.putDraft('s1', '   ', 457)
  rows = await draftDb.loadAllDrafts()
  assert.equal(rows.some((r) => r.key === 's1'), false, 'blank text deletes row')
  await draftDb.deleteDraft('__new__')
  assert.deepEqual(await draftDb.loadAllDrafts(), [], 'deleteDraft removes row')
  ok('1: schema v14 upgrade + draftDb CRUD（__new__ 映射/空文本删行/旧数据保留）')
}

// ===========================================================================
// 2. drafts：防抖落盘 / 清空删行 / flushDrafts / hydrateDrafts dirty 保护
// ===========================================================================
{
  drafts.clearAllDrafts()
  await drafts.flushDrafts()
  drafts.setDraftText(null, 'draft new')
  await sleep(drafts.DRAFT_PERSIST_DEBOUNCE_MS + 150)
  let rows = await draftDb.loadAllDrafts()
  assert.equal(rows.find((r) => r.key === '__new__')?.text, 'draft new', 'debounced persist writes __new__ row')

  drafts.setDraftText('s1', 'fast flush')
  await drafts.flushDrafts()
  rows = await draftDb.loadAllDrafts()
  assert.equal(rows.find((r) => r.key === 's1')?.text, 'fast flush', 'flushDrafts persists without waiting debounce')

  drafts.setDraftText('s1', '')
  await drafts.flushDrafts()
  rows = await draftDb.loadAllDrafts()
  assert.equal(rows.some((r) => r.key === 's1'), false, 'empty text removes persisted row')

  // dirty 保护：用户已编辑过 s2 后（哪怕已清空），IDB 回填不得覆盖；非 dirty 的 s3 / __new__ 正常回填
  drafts.clearAllDrafts()
  await drafts.flushDrafts()
  drafts.setDraftText('s2', 'user typed')
  drafts.setDraftText('s2', '') // 用户删空后仍应视为已编辑（dirty）
  drafts.setDraftText('s4', 'kept typed')
  drafts.hydrateDrafts([
    { key: 's2', text: 'stale idb', updatedAt: 1 },
    { key: 's4', text: 'stale idb 4', updatedAt: 1 },
    { key: 's3', text: 'from idb', updatedAt: 2 },
    { key: '__new__', text: 'idb new', updatedAt: 3 },
    { key: '', text: 'bad', updatedAt: 4 },
  ])
  assert.equal(drafts.getDraft('s2').text, '', 'hydrateDrafts must not refill dirty key emptied by user')
  assert.equal(drafts.getDraft('s4').text, 'kept typed', 'hydrateDrafts must not overwrite dirty key text')
  assert.equal(drafts.getDraft('s3').text, 'from idb', 'hydrateDrafts fills clean session key')
  assert.equal(drafts.getDraft(null).text, 'idb new', 'hydrateDrafts fills __new__ key')
  // dirty 的 s4 后续落盘仍写用户输入
  await drafts.flushDrafts()
  rows = await draftDb.loadAllDrafts()
  assert.equal(rows.find((r) => r.key === 's4')?.text, 'kept typed', 'dirty key flush writes user text')
  assert.equal(rows.some((r) => r.key === 's3'), false, 'hydrated non-dirty key is not rewritten until edited')
  ok('2: drafts 防抖/清空删行/flushDrafts/hydrateDrafts dirty 保护与 __new__ 回填')
}

// ===========================================================================
// 3. activeId + queueShellSend FIFO
// ===========================================================================
{
  activeSession.writeActiveSessionId('S-1')
  assert.equal(activeSession.readActiveSessionId(), 'S-1', 'activeId persisted')
  assert.equal(globalThis.localStorage.getItem(activeSession.ACTIVE_SESSION_KEY), 'S-1')
  activeSession.writeActiveSessionId(null)
  assert.equal(activeSession.readActiveSessionId(), null, 'null clears activeId')
  assert.equal(globalThis.localStorage.getItem(activeSession.ACTIVE_SESSION_KEY), null)

  drafts.clearAllDrafts()
  drafts.hydrateDrafts([{ key: 's1', text: 'existing draft' }])
  // 空/空白忽略
  assert.equal(bootState.queueShellSend({ targetSessionId: 's1', text: '   ' }), null, 'blank shell send ignored')
  assert.equal(usePending().length, 0, 'no pending after blank')
  // 1) 活跃会话 s1 排队：trim 快照、清输入、立即删 IDB 草稿行
  const first = bootState.queueShellSend({ targetSessionId: 's1', text: '  first message  ' })
  assert.equal(first.text, 'first message', 'snapshot trimmed')
  assert.equal(first.targetSessionId, 's1')
  assert.deepEqual(first.files, [], 'file list empty')
  assert.equal(drafts.getDraft('s1').text, '', 'shell send clears input draft')
  await drafts.flushDrafts()
  assert.equal((await draftDb.loadAllDrafts()).some((r) => r.key === 's1'), false, 'queued send deletes persisted draft row')
  // 2) 新对话排队（null 目标）
  const second = bootState.queueShellSend({ targetSessionId: null, text: 'new chat queued' })
  assert.equal(second.targetSessionId, null)
  // 3) 同一会话连续排队 + 再输入
  const third = bootState.queueShellSend({ targetSessionId: 's1', text: 'third message' })
  assert.equal(usePending().length, 3, 'three pending sends')
  drafts.setDraftText('s1', 'typing next...')
  assert.equal(drafts.getDraft('s1').text, 'typing next...', 'input remains usable after queueing')
  assert.deepEqual(
    bootState.takePendingSends().map((p) => p.text),
    ['first message', 'new chat queued', 'third message'],
    'takePendingSends preserves FIFO order'
  )
  assert.equal(usePending().length, 0, 'takePendingSends empties queue')
  // 失败回填：全部排队快照按 FIFO 追加到草稿
  bootState.restorePendingSendsToDrafts()
  assert.equal(drafts.getDraft('s1').text, 'typing next...', 'restore keeps existing input text')
  bootState.queueShellSend({ targetSessionId: 's1', text: 'restore A' })
  assert.equal(drafts.getDraft('s1').text, '', 'queueing clears input')
  bootState.queueShellSend({ targetSessionId: 's1', text: 'restore B' })
  bootState.restorePendingSendsToDrafts()
  assert.equal(drafts.getDraft('s1').text, 'restore A\nrestore B', 'restore appends pending in FIFO order')
  assert.equal(usePending().length, 0)
  ok('3: activeId localStorage + queueShellSend FIFO/trim/清草稿/失败回填')
}

function usePending() {
  return bootState.useBootState.getState().pendingSends
}

// ===========================================================================
// 4. sendQueuedMessage 成功/失败回填（真实 store + db.ts on idb mock）
// ===========================================================================
{
  // 干净 DB：预置两个会话（sessionSummaries + chunks）后 initChat
  idbMock.__resetIdb()
  chatStore.useChatStore.setState({
    ready: false,
    initError: false,
    importingHistory: false,
    sessions: [],
    sessionCache: {},
    sessionLoadErrors: {},
    sessionSaveErrors: {},
    activeId: null,
    streaming: {},
    unreadSessions: {},
    sessionErrors: {},
    waitingInputSessions: {},
  })
  drafts.clearAllDrafts()
  const db = mod.db
  const now = Date.now()
  const mkSession = (id, title, content) => ({
    id,
    title,
    createdAt: now - 1000,
    updatedAt: now,
    messages: [
      { seq: 1, id: `${id}-u1`, role: 'user', content, files: [], createdAt: now - 1000, parentId: null },
      {
        seq: 2,
        id: `${id}-a1`,
        role: 'assistant',
        createdAt: now - 500,
        model: 'probe-model',
        prefix: true,
        status: 'done',
        blocks: [{ type: 'text', text: 'old reply' }],
        parentId: `${id}-u1`,
      },
    ],
    rootMessageId: `${id}-u1`,
    leafMessageId: `${id}-a1`,
  })
  await db.saveSession(mkSession('S-1', '会话一', 'old question'))
  await db.saveSession(mkSession('S-2', '会话二', 'another question'))
  await chatStore.initChat()
  assert.equal(chatStore.useChatStore.getState().ready, true)
  chatStore.selectSession('S-1')
  assert.equal(globalThis.localStorage.getItem(activeSession.ACTIVE_SESSION_KEY), 'S-1', 'selectSession persists activeId')
  for (let i = 0; i < 50; i += 1) {
    if (chatStore.useChatStore.getState().sessionCache['S-1']) break
    await sleep(10)
  }
  assert.ok(chatStore.useChatStore.getState().sessionCache['S-1'], 'S-1 loaded')

  requests.length = 0
  // 4a. 已加载会话成功：user 消息追加 1 次、streamReply 发起请求、草稿清空（无残留）
  drafts.setDraftText('S-1', 'typing meanwhile')
  const sentA = await chatStore.sendQueuedMessage('S-1', { text: 'queued to S-1' })
  assert.equal(sentA, true, 'sendQueuedMessage succeeds on loaded session')
  await waitIdle('S-1')
  const s1 = chatStore.useChatStore.getState().sessionCache['S-1']
  const userMessages = s1.messages.filter((m) => m.role === 'user' && m.content === 'queued to S-1')
  assert.equal(userMessages.length, 1, 'exactly one user message appended (no duplicate)')
  assert.equal(s1.messages.some((m) => m.content === 'typing meanwhile'), false, 'uses snapshot text, not current draft')
  assert.equal(s1.messages.filter((m) => m.role === 'user').length, 2, 'one new user message + original')
  const reply = s1.messages.filter((m) => m.role === 'assistant').at(-1)
  assert.ok(reply && reply.role === 'assistant' && reply.status === 'done', 'reply streamed and settled')
  assert.ok(requests.length >= 1, 'gateway request issued')
  assert.equal(drafts.getDraft('S-1').text, 'typing meanwhile', 'queued send does not clear user new input')
  assert.equal(chatStore.useChatStore.getState().activeId, 'S-1', 'activeId unchanged for existing session')

  // 4b. 未加载会话成功：先确保加载再提交
  const sentB = await chatStore.sendQueuedMessage('S-2', { text: 'queued to S-2' })
  assert.equal(sentB, true, 'sendQueuedMessage loads then submits S-2')
  await waitIdle('S-2')
  const s2 = chatStore.useChatStore.getState().sessionCache['S-2']
  assert.equal(
    s2.messages.filter((m) => m.role === 'user' && m.content === 'queued to S-2').length,
    1,
    'unloaded session got queued message once'
  )

  // 4c. 新对话（null）：新建会话并发送，activeId 持久化为新会话 id
  const beforeCount = chatStore.useChatStore.getState().sessions.length
  const sentNew = await chatStore.sendQueuedMessage(null, { text: 'brand new chat' })
  assert.equal(sentNew, true, 'sendQueuedMessage(null) creates session and sends')
  const newActive = chatStore.useChatStore.getState().activeId
  assert.notEqual(newActive, null)
  assert.equal(chatStore.useChatStore.getState().sessions.length, beforeCount + 1, 'one new session created')
  assert.equal(chatStore.useChatStore.getState().sessions[0].title, 'brand new chat', 'new session titled from snapshot')
  assert.equal(globalThis.localStorage.getItem(activeSession.ACTIVE_SESSION_KEY), newActive, 'new session activeId persisted')
  await waitIdle(newActive)

  // 4d. 流式占用失败回填 + toast（不静默丢）
  toast.useToast.setState({ id: 0, message: null })
  let releaseHold
  sseHold = new Promise((resolve) => {
    releaseHold = resolve
  })
  drafts.setDraftText('S-1', '')
  const streamingTask = chatStore.sendQueuedMessage('S-1', { text: 'long streaming message' })
  // sendQueuedMessage 内 submit 同步返回、stream 挂起前即返回 true；等 streaming 登记
  await sleep(40)
  assert.equal(await streamingTask, true, 'streaming send accepted')
  assert.ok(chatStore.useChatStore.getState().streaming['S-1'], 'S-1 streaming')
  const busyRes = await chatStore.sendQueuedMessage('S-1', { text: 'blocked while streaming' })
  assert.equal(busyRes, false, 'streaming session rejects queued message')
  assert.equal(drafts.getDraft('S-1').text, 'blocked while streaming', 'failed snapshot restored to draft')
  assert.ok(
    String(toast.useToast.getState().message ?? '').includes('排队消息'),
    'restore toast shown'
  )
  const busyMsg = chatStore.useChatStore.getState().sessionCache['S-1'].messages.filter((m) => m.content === 'blocked while streaming')
  assert.equal(busyMsg.length, 0, 'failed snapshot not appended')
  releaseHold()
  sseHold = null
  await waitIdle('S-1')

  // 4e. 会话不存在/已删除失败回填
  drafts.setDraftText('S-missing', '')
  toast.useToast.setState({ id: 0, message: null })
  const missingRes = await chatStore.sendQueuedMessage('S-missing', { text: 'orphan snapshot' })
  assert.equal(missingRes, false, 'missing target fails')
  assert.equal(drafts.getDraft('S-missing').text, 'orphan snapshot', 'missing target snapshot restored to draft')
  assert.ok(String(toast.useToast.getState().message ?? '').includes('排队消息'), 'toast on missing target')

  // 4f. importingHistory 失败回填（不发送）
  chatStore.useChatStore.setState({ importingHistory: true })
  const histRes = await chatStore.sendQueuedMessage('S-2', { text: 'during import' })
  assert.equal(histRes, false, 'importingHistory rejects queued send')
  assert.equal(drafts.getDraft('S-2').text, 'during import', 'importing snapshot restored to draft')
  chatStore.useChatStore.setState({ importingHistory: false })

  // 4g. sendMessage 仍走 submitPreparedMessage：草稿发送成功并清草稿
  drafts.setDraftText('S-2', 'via sendMessage')
  const direct = chatStore.sendMessage('S-2')
  assert.equal(direct, true, 'sendMessage works through shared core path')
  assert.equal(drafts.getDraft('S-2').text, '', 'sendMessage clears sent draft')
  await waitIdle('S-2')
  assert.equal(
    chatStore.useChatStore.getState().sessionCache['S-2'].messages.filter((m) => m.content === 'via sendMessage').length,
    1,
    'sendMessage appends once'
  )
  ok('4: sendQueuedMessage 成功（已加载/未加载/新对话）+ 流式/不存在/importing 失败回填草稿+toast + sendMessage 共用核心路径')
}

async function waitIdle(sessionId) {
  for (let i = 0; i < 200; i += 1) {
    const state = chatStore.useChatStore.getState()
    if (!Object.hasOwn(state.streaming, sessionId)) {
      return
    }
    await sleep(10)
  }
  throw new Error(`streaming did not settle for ${sessionId}`)
}

console.log(inner ? 'PROBE PASS: boot-shell（inner）' : 'PROBE PASS: boot-shell（draftDb/drafts/queue/sendQueuedMessage）全部通过')
process.exit(0)
