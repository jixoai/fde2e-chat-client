/**
 * 启动壳 / 草稿 / 排队发送 Node 探针（rspack node bundle + 内存 idb mock）：
 *   node scripts/boot-shell-probe.mjs
 *
 * 覆盖：
 * 1) draftDb：drafts store 读写删（sessionId 与 `__new__` 映射）、空文本删行、schema v15 升级幂等
 *    （含 v13 → v15 / main v14 channels+hostRoutes → v15 / 本分支旧 v14 drafts → v15 并集、旧数据保留）；
 * 2) drafts：setDraftText 防抖落盘、清空删行、flushDrafts 兜底、hydrateDrafts 不覆盖 dirty key / 回填非 dirty；
 * 3) bootState：activeId localStorage 读写清、queueShellSend FIFO/trim/清草稿、takePendingSends、失败回填与长度上限；
 * 4) store：sendMessage 与 sendQueuedMessage 共用 submitPreparedMessage；sendQueuedMessage 成功（已有会话/新对话）、
 *    流式占用失败回填草稿+toast、会话不存在失败回填、importingHistory 失败回填；
 * 5) kernelLoader：20s 超时（可注入 timeoutMs/loadModule 桩）→ 错误态固定友好文案（原始 chunk URL 仅内部字段）+ 重试成功接管 +
 *    失败/超时回填排队快照 + toast；
 * 6) kernel flush（boot/queuedFlush.ts）：配置就绪 FIFO 发送；同目标（含连续新对话）等上一条流结束再提交；
 *    P0-1：config=null（Hive 未登录 gate / 本地无 Key）/ bootstrap 失败 / bootstrap 挂起超时——等配置期间不 take 队列，
 *    快照完整回填对应草稿 + toast，不静默丢失；
 * 7) 反向突变自证（`--mutate=hydrate-dirty|restore-on-fail|queue-fifo|config-take-first`）：
 *    临时改源码 → 子探针失败 → 还原。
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
    from: 'setDraftText(restoreTarget, appendRestoredDraftText(existing, text))',
    to: 'void restoreTarget; void existing; void text',
  },
  'queue-fifo': {
    file: 'src/boot/bootState.ts',
    from: 'pendingSends: [...state.pendingSends, send]',
    to: 'pendingSends: [send, ...state.pendingSends]',
  },
  // P0-1 回归突变：配置未就绪分支先 takePendingSends 清空队列再 restore（旧顺序）→ 快照回填拿到空队列、静默丢失。
  'config-take-first': {
    file: 'src/services/chat/queuedFlush.ts',
    from: `  if (!runtimeReady || !config) {
    // 未登录 Hive gate / 无 Key / bootstrap 失败或超时：队列完整保留到此处才回填草稿 + toast。
    const count = useBootState.getState().pendingSends.length
    restorePendingSendsToDrafts()`,
    to: `  if (!runtimeReady || !config) {
    const taken = takePendingSends()
    const count = taken.length
    restorePendingSendsToDrafts()`,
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
export * as queuedFlush from '${root}/src/services/chat/queuedFlush.ts'
export * as restoreText from '${root}/src/services/chat/restoreText.ts'
export * as activeSession from '${root}/src/services/chat/activeSession.ts'
export * as chatStore from '${root}/src/services/chat/store.ts'
export * as db from '${root}/src/services/chat/db.ts'
export * as config from '${root}/src/services/config.ts'
export * as settings from '${root}/src/services/settings.ts'
export * as schema from '${root}/src/services/chat/schema.ts'
export * as kernelLoader from '${root}/src/boot/kernelLoader.ts'
export * as i18n from '${root}/src/i18n/index.js'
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
const mockKernel = path.join(root, 'scripts', '__kernel-mock.ts').replace(/\\\\/g, '/')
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
    new NormalModuleReplacementPlugin(/kernel\.js$/, (resource) => {
      resource.request = mockKernel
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
    documentElement: { dataset: {} },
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
  queuedFlush,
  restoreText,
  activeSession,
  chatStore,
  config,
  settings,
  schema,
  kernelLoader,
  i18n,
  idbMock,
  toast,
} = mod
rmSync(outDir, { recursive: true, force: true })

// ---------------------------------------------------------------------------
// fetch mock：/v1/messages SSE（可挂起 sseHold 模拟流式占用）+ 其它 API 空 JSON
// ---------------------------------------------------------------------------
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

const PROBE_CONFIG = {
  source: 'local',
  baseUrl: 'https://gateway.test',
  apiKey: 'probe-key',
  model: 'probe-model',
  models: ['probe-model'],
  modelOptions: [{ id: 'probe-model' }],
  systemPrompt: 'SYS',
  showModelSelector: true,
}
const setReadyConfig = (value) => {
  config.useRuntimeConfig.setState({
    ready: value !== null,
    config: value,
    loadError: null,
    modelInfos: [],
  })
}
setReadyConfig(PROBE_CONFIG)
settings.useSettings.setState({ locale: 'zh-CN' })
chatStore.setCompactionConfigForTest({ enabled: false })

const ok = (msg) => console.log(`OK ${msg}`)
const usePending = () => bootState.useBootState.getState().pendingSends
const bodyText = (r) => JSON.stringify(r.body ?? '')

// ===========================================================================
// 1. schema v15 + draftDb CRUD（v13 / main v14 / 本分支旧 v14 → v15 升级保留旧数据）
// ===========================================================================
{
  assert.equal(schema.CHAT_DEMO_DB_VERSION, 15, 'schema version bumped to 15')
  // (a) 预置 v13 库（旧 stores + 数据）→ 通过 draftDb 打开 → v15 upgrade 必须新增 drafts/channels/hostRoutes 且保留旧数据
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
  assert.deepEqual(await draftDb.loadAllDrafts(), [], 'v13 → v15 upgrade creates drafts store (empty)')
  const openV15 = await idbMock.openDB('chat-demo', 15, {})
  assert.equal((await openV15.get('products', 'p1'))?.name, 'keep', 'v13 data preserved after v15 upgrade')
  assert.equal(openV15.objectStoreNames.contains('channels'), true, 'v13 → v15 creates channels')
  assert.equal(openV15.objectStoreNames.contains('hostRoutes'), true, 'v13 → v15 creates hostRoutes')
  assert.equal(openV15.objectStoreNames.contains('drafts'), true, 'v13 → v15 creates drafts')

  // (b) main v14 库（channels/hostRoutes 无 drafts）→ 打开 v15：旧数据保留 + drafts 可写（真实 schema upgrade，隔离 client）
  {
    const prevClient = globalThis.__IDB_CLIENT__
    globalThis.__IDB_CLIENT__ = 'boot-shell-main-v14'
    try {
      const mainV14 = await idbMock.openDB('chat-demo', 14, {
        upgrade(udb) {
          for (const n of ['sessions', 'files', 'sessionsStaging', 'filesStaging', 'sessionSummaries', 'products', 'orders', 'deliveries', 'goodsKeys', 'sessionChunks', 'messageIndex', 'sessionCompactions', 'channels', 'hostRoutes']) {
            if (!udb.objectStoreNames.contains(n)) {
              udb.createObjectStore(n, { keyPath: n === 'goodsKeys' ? 'accountId' : n === 'deliveries' ? 'orderId' : ['sessionChunks', 'messageIndex', 'sessionCompactions', 'channels', 'hostRoutes'].includes(n) ? 'key' : 'id' })
            }
          }
        },
      })
      await mainV14.put('channels', { key: 'acc|chan1', accountId: 'acc', channelId: 'chan1', createdAt: 't', updatedAt: 't' })
      await mainV14.put('hostRoutes', { key: 'acc|GET /x', accountId: 'acc', method: 'GET', path: '/x', status: 200, headers: {}, body: {}, createdAt: 't', updatedAt: 't' })
      assert.equal(mainV14.objectStoreNames.contains('drafts'), false, 'main v14 DB has no drafts store')
      const up = await idbMock.openDB('chat-demo', 15, {
        upgrade(udb, oldVersion, _nv, tx) {
          assert.equal(oldVersion, 14, 'main v14 DB triggers real upgrade on open 15')
          schema.ensureChatDemoSchema(udb, tx)
        },
      })
      assert.equal((await up.get('channels', 'acc|chan1'))?.channelId, 'chan1', 'main v14 channels preserved after v15 upgrade')
      assert.equal((await up.get('hostRoutes', 'acc|GET /x'))?.path, '/x', 'main v14 hostRoutes preserved after v15 upgrade')
      assert.equal(up.objectStoreNames.contains('drafts'), true, 'main v14 → v15 creates drafts')
      await up.put('drafts', { key: 'S-main', text: 'draft-after-main-v14', updatedAt: 100 })
      assert.equal((await up.get('drafts', 'S-main'))?.text, 'draft-after-main-v14', 'drafts writable after main v14 → v15')
    } finally {
      globalThis.__IDB_CLIENT__ = prevClient
    }
  }

  // (c) 本分支旧 v14 库（drafts 无 channels/hostRoutes）→ 打开 v15：drafts 保留 + channels/hostRoutes 可写
  {
    const prevClient = globalThis.__IDB_CLIENT__
    globalThis.__IDB_CLIENT__ = 'boot-shell-drafts-v14'
    try {
      const draftsV14 = await idbMock.openDB('chat-demo', 14, {
        upgrade(udb) {
          for (const n of ['sessions', 'files', 'sessionsStaging', 'filesStaging', 'sessionSummaries', 'products', 'orders', 'deliveries', 'goodsKeys', 'sessionChunks', 'messageIndex', 'sessionCompactions', 'drafts']) {
            if (!udb.objectStoreNames.contains(n)) {
              udb.createObjectStore(n, { keyPath: n === 'goodsKeys' ? 'accountId' : n === 'deliveries' ? 'orderId' : ['sessionChunks', 'messageIndex', 'sessionCompactions', 'drafts'].includes(n) ? 'key' : 'id' })
            }
          }
        },
      })
      await draftsV14.put('drafts', { key: 'S-old', text: 'old-branch-draft', updatedAt: 42 })
      assert.equal(draftsV14.objectStoreNames.contains('channels'), false, 'branch v14 DB has no channels store')
      const up = await idbMock.openDB('chat-demo', 15, {
        upgrade(udb, oldVersion, _nv, tx) {
          assert.equal(oldVersion, 14, 'branch v14 DB triggers real upgrade on open 15')
          schema.ensureChatDemoSchema(udb, tx)
        },
      })
      assert.equal((await up.get('drafts', 'S-old'))?.text, 'old-branch-draft', 'branch v14 drafts preserved after v15 upgrade')
      assert.equal(up.objectStoreNames.contains('channels'), true, 'branch v14 → v15 creates channels')
      assert.equal(up.objectStoreNames.contains('hostRoutes'), true, 'branch v14 → v15 creates hostRoutes')
      await up.put('channels', { key: 'acc|chan2', accountId: 'acc', channelId: 'chan2', createdAt: 't', updatedAt: 't' })
      await up.put('hostRoutes', { key: 'acc|GET /y', accountId: 'acc', method: 'GET', path: '/y', status: 200, headers: {}, body: {}, createdAt: 't', updatedAt: 't' })
      assert.equal((await up.get('channels', 'acc|chan2'))?.channelId, 'chan2', 'channels writable after branch v14 → v15')
      assert.equal((await up.get('hostRoutes', 'acc|GET /y'))?.path, '/y', 'hostRoutes writable after branch v14 → v15')
    } finally {
      globalThis.__IDB_CLIENT__ = prevClient
    }
  }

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
  ok('1: schema v15（v13/main v14/本分支 v14 → v15 并集保留）+ draftDb CRUD（__new__ 映射/空文本删行）')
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
// 3. activeId + queueShellSend FIFO + 失败回填/长度上限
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
  // 失败回填：全部排队快照按 FIFO 追加到草稿，返回数量
  assert.equal(bootState.restorePendingSendsToDrafts(), 0, 'restore on empty returns 0')
  assert.equal(drafts.getDraft('s1').text, 'typing next...', 'restore keeps existing input text')
  const qa = bootState.queueShellSend({ targetSessionId: 's1', text: 'restore A' })
  assert.ok(qa)
  assert.equal(drafts.getDraft('s1').text, '', 'queueing clears input')
  bootState.queueShellSend({ targetSessionId: 's1', text: 'restore B' })
  const restoredN = bootState.restorePendingSendsToDrafts()
  assert.equal(restoredN, 2, 'restorePendingSendsToDrafts returns restored count')
  assert.equal(drafts.getDraft('s1').text, 'restore A\nrestore B', 'restore appends pending in FIFO order')
  assert.equal(usePending().length, 0)
  // P2-6：回填文本长度上限（保留最新尾部，避免反复失败无限堆积）
  const longExisting = 'B'.repeat(restoreText.MAX_RESTORED_DRAFT_LENGTH - 5)
  bootState.queueShellSend({ targetSessionId: 's9', text: 'tail-message' })
  // 排队后用户又继续输入（模拟回填时草稿已有新输入）→ 回填追加并受长度上限约束
  drafts.setDraftText('s9', longExisting)
  bootState.restorePendingSendsToDrafts()
  const capped = drafts.getDraft('s9').text
  assert.equal(capped.length, restoreText.MAX_RESTORED_DRAFT_LENGTH, 'restored draft capped at MAX_RESTORED_DRAFT_LENGTH')
  assert.ok(capped.endsWith('\ntail-message'), 'capped restore keeps newest tail text')
  assert.ok(capped.startsWith('B'.repeat(100)), 'capped restore keeps leading existing text tail')
  // 每个排队快照只回填一次；回填前用户重新输入的相同文本按到达顺序保留
  bootState.queueShellSend({ targetSessionId: 's10', text: 'same text' })
  drafts.setDraftText('s10', 'same text')
  bootState.restorePendingSendsToDrafts()
  assert.equal(drafts.getDraft('s10').text, 'same text\nsame text', 'each queued snapshot restored exactly once')
  ok('3: activeId localStorage + queueShellSend FIFO/trim/清草稿/失败回填/长度上限')
}

// ===========================================================================
// 4. sendQueuedMessage 成功/失败回填（真实 store + db.ts on idb mock）
// ===========================================================================
const resetChat = async (sessions) => {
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
  await drafts.flushDrafts()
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
  for (const [id, title, content] of sessions) {
    await db.saveSession(mkSession(id, title, content))
  }
  await chatStore.initChat()
  assert.equal(chatStore.useChatStore.getState().ready, true, 'chat ready after initChat')
}

const waitIdle = async (sessionId, timeoutMs = 4000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const state = chatStore.useChatStore.getState()
    if (!Object.hasOwn(state.streaming, sessionId)) {
      return
    }
    if (Date.now() > deadline) {
      throw new Error(`streaming did not settle for ${sessionId}`)
    }
    await sleep(10)
  }
}

async function block4() {
  await resetChat([
    ['S-1', '会话一', 'old question'],
    ['S-2', '会话二', 'another question'],
  ])
  chatStore.selectSession('S-1')
  assert.equal(globalThis.localStorage.getItem(activeSession.ACTIVE_SESSION_KEY), 'S-1', 'selectSession persists activeId')
  for (let i = 0; i < 50; i += 1) {
    if (chatStore.useChatStore.getState().sessionCache['S-1']) break
    await sleep(10)
  }
  assert.ok(chatStore.useChatStore.getState().sessionCache['S-1'], 'S-1 loaded')

  requests.length = 0
  // 4a. 已加载会话成功：user 消息追加 1 次、streamReply 发起请求、草稿不被清空（保留用户新输入）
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

// ===========================================================================
// 5. kernel flush（queuedFlush）：
//    5a 正常配置就绪 → FIFO 发送；
//    5b 同一目标 2 条 + 连续 2 条新对话 → 等上一条流式结束再提交，全部成功不并发不失败回填；
//    5c P0-1 config=null（Hive 未登录 gate / 本地无 Key）→ 排队快照完整回填草稿 + toast，不静默丢失；
//    5d P0-1 bootstrap 失败（bootstrapRuntime reject）→ 回填草稿 + toast；
//    5e P0-1 bootstrap 挂起 + 配置永不就绪（超时）→ 有界等待后回填草稿 + toast；
//    5f 回填后队列清空、草稿持久化到 IDB。
// ===========================================================================
async function block5() {
  // 5a. 配置就绪：2 条（不同目标）按 FIFO 提交，各自收到回复请求
  await resetChat([
    ['S-1', '会话一', 'q1'],
    ['S-2', '会话二', 'q2'],
  ])
  requests.length = 0
  drafts.clearAllDrafts()
  await drafts.flushDrafts()
  bootState.queueShellSend({ targetSessionId: 'S-1', text: 'flush-A' })
  bootState.queueShellSend({ targetSessionId: 'S-2', text: 'flush-B' })
  const resA = await queuedFlush.flushQueuedSendsCore(async () => ({ handled: false }), { configWaitTimeoutMs: 500, streamIdleTimeoutMs: 2000 })
  assert.deepEqual(resA, { restored: 0, sent: 2, failed: 0 }, 'two queued sends across targets flushed in FIFO')
  await waitIdle('S-1')
  await waitIdle('S-2')
  assert.equal(requests.filter((r) => bodyText(r).includes('flush-A')).length, 1, 'flush-A sent once')
  assert.equal(requests.filter((r) => bodyText(r).includes('flush-B')).length, 1, 'flush-B sent once')
  assert.equal(usePending().length, 0, 'queue empty after flush')
  assert.equal(drafts.getDraft('S-1').text, '', 'S-1 draft empty after sent')
  assert.equal(drafts.getDraft('S-2').text, '', 'S-2 draft empty after sent')

  // 5b. 同一目标 2 条 + 连续 2 条新对话：等上一条回复流结束再提交 → 全部成功、不并发、不失败回填
  await resetChat([
    ['S-1', '会话一', 'q1'],
    ['S-2', '会话二', 'q2'],
  ])
  requests.length = 0
  drafts.clearAllDrafts()
  await drafts.flushDrafts()
  let releaseHold
  sseHold = new Promise((resolve) => {
    releaseHold = resolve
  })
  // 预置 S-1 处于流式占用（模拟第一条排队消息已经发出并仍在生成）→ 第二条必须等待流结束而非失败回填
  await chatStore.sendQueuedMessage('S-1', { text: 'pre-stream' })
  await sleep(30)
  assert.ok(chatStore.useChatStore.getState().streaming['S-1'], 'precondition: S-1 streaming')
  bootState.queueShellSend({ targetSessionId: 'S-1', text: 'same-target-second' })
  bootState.queueShellSend({ targetSessionId: null, text: 'new-chat-one' })
  bootState.queueShellSend({ targetSessionId: null, text: 'new-chat-two' })
  const flushPromise = queuedFlush.flushQueuedSendsCore(async () => ({ handled: false }), { configWaitTimeoutMs: 500, streamIdleTimeoutMs: 5000 })
  await sleep(80)
  assert.equal(usePending().length, 0, 'queue taken after config ready (in-flight flush waits, not fails)')
  assert.equal(drafts.getDraft('S-1').text, '', 'second same-target message not failed back while first streams')
  releaseHold()
  sseHold = null
  const resB = await flushPromise
  assert.deepEqual(resB, { restored: 0, sent: 3, failed: 0 }, 'same-target + consecutive new chats all sent (no streaming-conflict failure)')
  await waitIdle('S-1')
  const createdSessions = chatStore.useChatStore.getState().sessions.filter((s) => ['new-chat-one', 'new-chat-two'].includes(s.title))
  assert.equal(createdSessions.length, 1, 'two consecutive new-chat snapshots land in one new session (FIFO)')
  const newSession = chatStore.useChatStore.getState().sessionCache[createdSessions[0].id]
  assert.equal(newSession.messages.filter((m) => m.role === 'user' && m.content === 'new-chat-one').length, 1, 'new-chat-one appended once')
  assert.equal(newSession.messages.filter((m) => m.role === 'user' && m.content === 'new-chat-two').length, 1, 'new-chat-two appended once (same new session, sequential)')
  assert.equal(
    chatStore.useChatStore.getState().sessionCache['S-1'].messages.filter((m) => m.content === 'same-target-second').length,
    1,
    'same-target-second sent after first stream settled'
  )
  await waitIdle(createdSessions[0].id)

  // 5c. P0-1：config=null（本地无 Key / Hive 未登录 gate）→ 队列不被 take 提前清空，快照回填草稿 + toast
  await resetChat([])
  setReadyConfig(null)
  drafts.clearAllDrafts()
  await drafts.flushDrafts()
  toast.useToast.setState({ id: 0, message: null })
  requests.length = 0
  bootState.queueShellSend({ targetSessionId: 'S-1', text: 'queued-before-config-gate-1' })
  bootState.queueShellSend({ targetSessionId: null, text: 'queued-before-config-gate-2' })
  assert.equal(drafts.getDraft('S-1').text, '', 'queued snapshots cleared from draft before flush')
  const resC = await queuedFlush.flushQueuedSendsCore(async () => ({ handled: true }), { configWaitTimeoutMs: 300 })
  assert.deepEqual(resC, { restored: 2, sent: 0, failed: 0 }, 'P0-1: config=null restores both pending snapshots')
  assert.equal(usePending().length, 0, 'P0-1: queue cleared only by restore')
  assert.equal(drafts.getDraft('S-1').text, 'queued-before-config-gate-1', 'P0-1: session snapshot restored to its draft')
  assert.equal(drafts.getDraft(null).text, 'queued-before-config-gate-2', 'P0-1: __new__ snapshot restored to its draft')
  assert.ok(String(toast.useToast.getState().message ?? '').includes('排队消息'), 'P0-1: restore toast shown (not silent)')
  await drafts.flushDrafts()
  const persisted = await draftDb.loadAllDrafts()
  assert.equal(persisted.find((r) => r.key === 'S-1')?.text, 'queued-before-config-gate-1', 'P0-1: restored draft persisted to IDB')
  assert.equal(persisted.find((r) => r.key === '__new__')?.text, 'queued-before-config-gate-2', 'P0-1: restored __new__ draft persisted to IDB')
  assert.equal(requests.length, 0, 'P0-1: no message sent when config missing')

  // 5d. P0-1：bootstrapRuntime 失败（网络错误）且配置永不就绪 → 同样回填草稿 + toast（不丢）
  setReadyConfig(null)
  drafts.clearAllDrafts()
  await drafts.flushDrafts()
  toast.useToast.setState({ id: 0, message: null })
  bootState.queueShellSend({ targetSessionId: 'S-2', text: 'queued-before-bootstrap-fail' })
  const resD = await queuedFlush.flushQueuedSendsCore(
    async () => {
      throw new Error('bootstrap network failed')
    },
    { configWaitTimeoutMs: 250 }
  )
  assert.deepEqual(resD, { restored: 1, sent: 0, failed: 0 }, 'P0-1: bootstrap failure restores pending snapshot')
  assert.equal(drafts.getDraft('S-2').text, 'queued-before-bootstrap-fail', 'P0-1: snapshot restored after bootstrap failure')
  assert.ok(String(toast.useToast.getState().message ?? '').includes('排队消息'), 'P0-1: toast shown after bootstrap failure')
  assert.equal(requests.length, 0, 'P0-1: no message sent after bootstrap failure')

  // 5e. P0-1：bootstrap 挂起（不 resolve）且配置不就绪 → 超时后回填，不无限等待、不丢
  setReadyConfig(null)
  drafts.clearAllDrafts()
  await drafts.flushDrafts()
  toast.useToast.setState({ id: 0, message: null })
  bootState.queueShellSend({ targetSessionId: 'S-3', text: 'queued-before-config-timeout' })
  const startedAt = Date.now()
  const resE = await queuedFlush.flushQueuedSendsCore(() => new Promise(() => {}), { configWaitTimeoutMs: 200 })
  assert.ok(Date.now() - startedAt < 1500, 'P0-1: config wait bounded by timeout')
  assert.deepEqual(resE, { restored: 1, sent: 0, failed: 0 }, 'P0-1: config timeout restores pending snapshot')
  assert.equal(drafts.getDraft('S-3').text, 'queued-before-config-timeout', 'P0-1: snapshot restored after config timeout')
  assert.equal(usePending().length, 0, 'P0-1: queue empty after timeout restore')
  setReadyConfig(PROBE_CONFIG)
  ok('5: kernel flush（配置就绪 FIFO 发送；同目标/连续新对话等流式后提交；config=null/bootstrap 失败/超时均回填草稿+toast 不静默丢）')
}

// ===========================================================================
// 6. kernelLoader：超时（可注入短超时）/ 友好文案 / 重试恢复 / 失败回填排队
// ===========================================================================
async function block6() {
  assert.equal(kernelLoader.KERNEL_LOAD_TIMEOUT_MS, 20_000, 'default kernel load timeout is 20s')
  // 中文文案固定友好，不含 {message} 占位（不直出 chunk URL/HTTP origin 等内部细节）
  assert.ok(!i18n.translate('bootKernelLoadFailed').includes('{'), 'bootKernelLoadFailed has no raw message placeholder')
  assert.ok(i18n.translate('bootKernelLoadFailed').includes('对话内核加载失败'), 'friendly load failure copy')
  const timeoutCopy = i18n.translate('bootKernelLoadTimeout')
  assert.ok(timeoutCopy.includes('超时'), 'timeout copy explains timeout')
  assert.ok(!/http:\/\/|https:\/\/|Loading chunk|\.js/.test(timeoutCopy), 'timeout copy hides technical details')

  const root = { render() {} }
  // 6a. 挂起不返回 → 注入短超时触发超时路径：error+timeout kind，内部保留原始 timeout 文案，回填排队快照+toast
  drafts.clearAllDrafts()
  await drafts.flushDrafts()
  toast.useToast.setState({ id: 0, message: null })
  bootState.queueShellSend({ targetSessionId: 'S-timeout', text: 'queued-timeout-restore' })
  assert.equal(drafts.getDraft('S-timeout').text, '', 'queued before kernel load timeout')
  const started = Date.now()
  const timedOut = await kernelLoader.loadKernel({ root, timeoutMs: 80, loadModule: () => new Promise(() => {}) })
  assert.equal(timedOut, false, 'hung kernel load returns false on timeout')
  assert.ok(Date.now() - started < 1500, 'injected timeout fires promptly')
  let boot = bootState.useBootState.getState()
  assert.equal(boot.kernelStatus, 'error', 'timeout sets kernelStatus error')
  assert.equal(boot.kernelErrorKind, 'timeout', 'timeout kernelErrorKind=timeout')
  assert.equal(boot.kernelRetrying, false, 'timeout not retrying')
  assert.equal(boot.kernelError, 'timeout', 'raw error retained in internal kernelError field')
  assert.equal(drafts.getDraft('S-timeout').text, 'queued-timeout-restore', 'timeout restores pending snapshot to draft')
  assert.ok(String(toast.useToast.getState().message ?? '').includes('排队消息'), 'timeout shows restore toast')
  assert.equal(typeof document !== 'undefined' ? document.documentElement.dataset.bootPhase : 'shell', 'shell', 'timeout keeps bootPhase=shell')

  // 6b. 普通加载失败（含 chunk URL 的原始错误）：仅内部字段保留，UI 文案为固定 friendly copy
  bootState.queueShellSend({ targetSessionId: 'S-loaderr', text: 'queued-load-error-restore' })
  toast.useToast.setState({ id: 0, message: null })
  const rawError = 'Loading chunk 7361 failed. (error: http://127.0.0.1:13678/static/js/async/kernel.a6ca1d68.js)'
  const failed = await kernelLoader.loadKernel({
    root,
    timeoutMs: 200,
    loadModule: () => Promise.reject(new Error(rawError)),
  })
  assert.equal(failed, false, 'load error returns false')
  boot = bootState.useBootState.getState()
  assert.equal(boot.kernelStatus, 'error', 'load error sets error status')
  assert.equal(boot.kernelErrorKind, 'load', 'load error kind=load')
  assert.equal(boot.kernelError, rawError, 'raw chunk error retained only in internal field')
  const shown = boot.kernelErrorKind === 'timeout' ? timeoutCopy : i18n.translate('bootKernelLoadFailed')
  assert.ok(!shown.includes('http://') && !shown.includes('Loading chunk') && !shown.includes('.js'), 'user-facing error text hides chunk URL/origin')
  assert.equal(drafts.getDraft('S-loaderr').text, 'queued-load-error-restore', 'load error restores pending snapshot to draft')
  assert.ok(String(toast.useToast.getState().message ?? '').includes('排队消息'), 'load error shows restore toast')

  // 6c. 重试：重试中保留错误横幅状态（loading+kernelRetrying），成功后 ready + bootPhase=kernel，不影响草稿
  let resolveModule
  const modulePromise = new Promise((resolve) => {
    resolveModule = resolve
  })
  const retryPromise = kernelLoader.retryKernelLoad({
    root,
    timeoutMs: 500,
    loadModule: () => modulePromise,
  })
  await sleep(20)
  boot = bootState.useBootState.getState()
  assert.equal(boot.kernelStatus, 'loading', 'retry enters loading')
  assert.equal(boot.kernelRetrying, true, 'retry keeps banner state while loading')
  assert.equal(boot.kernelErrorKind, 'load', 'retry keeps previous error kind for banner')
  resolveModule({ startKernel: async () => {} })
  assert.equal(await retryPromise, true, 'retry succeeds after load resolves')
  boot = bootState.useBootState.getState()
  assert.equal(boot.kernelStatus, 'ready', 'retry sets kernelStatus ready')
  assert.equal(boot.kernelRetrying, false, 'retry clears kernelRetrying')
  assert.equal(boot.kernelErrorKind, undefined, 'retry clears kernelErrorKind')
  assert.equal(document.documentElement.dataset.bootPhase, 'kernel', 'retry success sets bootPhase=kernel')
  assert.equal(drafts.getDraft('S-loaderr').text, 'queued-load-error-restore', 'restored draft untouched by retry (not re-sent)')
  assert.equal(drafts.getDraft('S-timeout').text, 'queued-timeout-restore', 'earlier restored draft untouched by retry')
  ok('6: kernelLoader 20s 超时可注入验证/超时与失败文案友好（原始 error 仅内部字段）/重试恢复/失败回填排队+toast')
}

await block4()
await block5()
await block6()

console.log(inner ? 'PROBE PASS: boot-shell（inner）' : 'PROBE PASS: boot-shell（schema v15/draftDb/drafts/queue/queuedFlush/sendQueuedMessage）全部通过')
process.exit(0)
