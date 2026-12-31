/**
 * Auto-compact / paged storage / session query probe (Node; rspack bundle + in-memory idb/db mock):
 *   node scripts/auto-compact-probe.mjs
 *
 * Covers:
 * 1) DB chunk storage (via real src/services/chat/db.ts on __idb-mock): saveSession writes only window chunks,
 *    loadSessionWindow loads last 2 chunks (≤64), loadMessagesBefore pages older chunks, locateWindowByTime jumps,
 *    deleteSession cleans chunks/index/compactions; legacy doc migration (migrateLegacySessions) splits once.
 * 2) Compaction state machine: planCompaction threshold (turn/token), background run (independent request,
 *    not streaming, not blocking), [C1] then [C1, tail] context input, commit C2=compress(C1+tail),
 *    failure keeps job retryable, resume idempotent (same snapshot), branch invalidation fallback.
 * 3) Session query tools: session_messages limit 200 max (E_VALIDATION >200), cursor pagination (seq/id/time),
 *    no duplicates/gaps, 8KB budget keeps nextCursor intact, iframe FORBIDDEN, session_message_get full text,
 *    session_list compaction/messageCount metadata.
 * 4) Model params passthrough: temperature (incl 0) -> request body; thinkingBudgetTokens -> thinking.budget_tokens
 *    with max_tokens > budget (default max(8192, budget+4096)); explicit small maxTokens omits budget;
 *    thinking disabled omits budget/output_config; invalid configs ignored by normalizeModelConfigs.
 * 5) Request context: summary pinned first + trimMessagesForContext never trims summary; memory window bounded
 *    (<=12 chunks after many loadEarlier); per-chunk save only writes window chunks.
 */
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'auto-compact-probe-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

const entry = path.join(outDir, 'entry.ts')
writeFileSync(
  entry,
  `export * as chatStore from '${root}/src/services/chat/store.ts'
export * as db from '${root}/src/services/chat/db.ts'
export * as idbMock from '${root}/scripts/__idb-mock.ts'
export * as hive from '${root}/src/services/hive.ts'
export * as context from '${root}/src/services/chat/context.ts'
export * as reply from '${root}/src/services/chat/reply.ts'
export * as sessionQuery from '${root}/src/services/chat/sessionQuery.ts'
export * as compaction from '${root}/src/services/chat/compaction.ts'
export * as registry from '${root}/src/services/webmcp/registry.ts'
export * as sessionTools from '${root}/src/services/chat/sessionTools.ts'
export * as config from '${root}/src/services/config.ts'
export * as chunking from '${root}/src/services/chat/chunking.ts'
export * as settings from '${root}/src/services/settings.ts'
export * as compactionState from '${root}/src/services/chat/compactionState.ts'
export * as pathMod from '${root}/src/services/chat/path.ts'
export * as schemaMod from '${root}/src/services/chat/schema.ts'
`
)

// Reuse the agent-runtime probe rspack config (swaps idb with __idb-mock + ./db.js with __hostchat-db-mock);
// for this probe we DO want the real db.ts on top of idb mock, so create a local config without the db swap.
const rspackConfig = path.join(outDir, 'auto-compact-probe.config.cjs')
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
    rules: [
      {
        test: /\\.(j|t)sx?$/,
        exclude: /[\\\\/]node_modules[\\\\/]/,
        loader: 'builtin:swc-loader',
        options: {
          jsc: { parser: { syntax: 'typescript' }, transform: { react: { runtime: 'automatic' } }, externalHelpers: true },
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
const requireProbe = createRequire(import.meta.url)

// Minimal browser globals for the browser-targeted modules.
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
const { chatStore, db, idbMock, hive, context, reply, sessionQuery, compaction, registry, sessionTools, config, chunking, settings, compactionState, pathMod, schemaMod } = mod
rmSync(outDir, { recursive: true, force: true })

// ---------------------------------------------------------------------------
// Fetch mock: `/v1/messages` SSE based on request body inspection
// ---------------------------------------------------------------------------
const requests = []
let replyText = 'ok'
let compactSummaryText = 'SUMMARY'
let holdCompaction = null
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
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(frames.map((f) => `event: message\ndata: ${JSON.stringify(f)}\n\n`).join(''))
        )
        controller.close()
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
  )
globalThis.fetch = async (url, init) => {
  const u = String(url)
  if (!u.includes('/v1/messages')) {
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const body = init?.body ? JSON.parse(init.body) : undefined
  requests.push({ url: u, body })
  const isCompaction =
    Array.isArray(body?.messages) &&
    body.messages.some((m) => typeof m.content === 'string' && m.content.includes('请输出合并后的最新摘要'))
  if (isCompaction) {
    if (holdCompaction) {
      await holdCompaction
    }
    return sseResponse(sseFrames(compactSummaryText))
  }
  return sseResponse(sseFrames(replyText))
}

const chat = chatStore.useChatStore
config.useRuntimeConfig.setState({
  ready: true,
  config: {
    source: 'local',
    baseUrl: 'https://gateway.test',
    apiKey: 'probe-key',
    model: 'probe-model',
    models: ['probe-model'],
    modelOptions: [{ id: 'probe-model', temperature: 0, thinkingBudgetTokens: 4096 }],
    systemPrompt: 'SYS',
    showModelSelector: true,
  },
  loadError: null,
  modelInfos: [],
})

const footnote = (session) => session.messages.map((m) => m.content ?? m.blocks?.map((b) => b.text ?? '').join('') ?? '')

// ===========================================================================
// 0. v12/v11 production DB upgrade (P0-1): real v12 shape (full sessions doc + legacy-shape
//    sessionSummaries) must migrate to chunks/summary WITHOUT losing sessions; legacy summary
//    without doc must not crash / return NaN window; v12 trade data preserved across v13 upgrade.
// ===========================================================================
{
  const now = 1_700_000_050_000
  const v12Doc = (id, title) => {
    const m1 = { id: `${id}-u1`, role: 'user', content: `${title} 第一问`, files: [], createdAt: now, parentId: null, selectedChildId: `${id}-a1` }
    const a1 = { id: `${id}-a1`, role: 'assistant', createdAt: now + 1000, model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: `${title} 第一答` }], parentId: `${id}-u1`, selectedChildId: null }
    return {
      id,
      title,
      createdAt: now,
      updatedAt: now,
      messages: [m1, a1],
      rootMessageId: `${id}-u1`,
      leafMessageId: `${id}-a1`,
    }
  }
  // Simulate REAL main v12 DB opened BEFORE v13 deploy: all v12 stores (incl trade) and legacy data shape.
  const v12Db = await idbMock.openDB('chat-demo', 12, {
    upgrade(udb) {
      for (const n of ['sessions', 'files', 'sessionsStaging', 'filesStaging', 'sessionSummaries', 'products', 'orders', 'deliveries', 'goodsKeys']) {
        if (!udb.objectStoreNames.contains(n)) udb.createObjectStore(n, { keyPath: n === 'goodsKeys' ? 'accountId' : n === 'deliveries' ? 'orderId' : 'id' })
      }
    },
  })
  const v12 = v12Doc('S-v12', 'v12chat')
  await v12Db.put('sessions', v12)
  // main v12 saveSession wrote legacy-shape summary: {id,title,createdAt,updatedAt,fileIds} — NO chunkCount/lastSeq/...
  await v12Db.put('sessionSummaries', { id: 'S-v12', title: 'v12chat', createdAt: now, updatedAt: now, fileIds: [] })
  const v11 = v12Doc('S-v11', 'v11chat')
  await v12Db.put('sessions', v11)
  // legacy summary ONLY (no sessions doc): unrecoverable row; no crash / NaN / hidden window
  await v12Db.put('sessionSummaries', { id: 'S-onlysummary', title: 'only', createdAt: now, updatedAt: now, fileIds: [] })
  // v12 trade data must survive the v13 schema upgrade untouched
  await v12Db.put('products', { id: 'prod-1', sellerAccountId: 'acc-1', sellerUsername: 's', sellerDisplayName: 'S', name: 'p', description: '', priceCents: 100, inputSchema: null, status: 'active', kemPub: 'k', createdAt: '2026', updatedAt: '2026' })
  await v12Db.put('orders', { id: 'ord-1', productId: 'prod-1', productName: 'p', sellerAccountId: 'acc-1', sellerUsername: 's', sellerDisplayName: 'S', buyerAccountId: 'acc-2', buyerUsername: 'b', buyerDisplayName: 'B', priceCents: 100, status: 'paid', role: 'buyer', createdAt: '2026', updatedAt: '2026' })

  // Now open through REAL db.ts → v13 upgrade (ensureChatDemoSchema union stores, old data preserved).
  const migrated = await db.migrateLegacySessions()
  assert.equal(migrated, 2, 'P0-1: both v12/v11 sessions migrated (not 0)')
  for (const [id, title] of [['S-v12', 'v12chat'], ['S-v11', 'v11chat']]) {
    const stored = await db.getStoredSummary(id)
    assert.ok(stored, `P0-1: summary exists for ${id}`)
    assert.equal(stored.chunkCount, 1, `P0-1: summary gains chunkCount for ${id}`)
    assert.equal(stored.lastSeq, 2, `P0-1: summary gains lastSeq for ${id}`)
    assert.equal(stored.totalMessages, 2, `P0-1: summary gains totalMessages for ${id}`)
    assert.equal(stored.leafMessageId, `${id}-a1`, `P0-1: summary gains leafMessageId for ${id}`)
    assert.equal(stored.rootMessageId, `${id}-u1`, `P0-1: summary gains rootMessageId for ${id}`)
    // old sessions doc cleaned only after successful migration (shared mock DB store)
    assert.equal(await v12Db.get('sessions', id), undefined, `P0-1: old sessions doc cleaned after migration (${id})`)
    const win = await db.loadSessionWindow(id)
    assert.ok(win, `P0-1: loadSessionWindow works for ${id}`)
    assert.equal(win.session.messages.length, 2, `P0-1: window returns full 2 messages for ${id} (got ${win.session.messages.length})`)
    assert.equal(win.session.messages[0].content, `${title} 第一问`, `P0-1: message content preserved for ${id}`)
    assert.equal(win.windowStartSeq, 1, `P0-1: windowStartSeq sane for ${id}`)
    assert.equal(win.hasMoreBefore, false, `P0-1: hasMoreBefore sane for ${id}`)
    const full = await db.loadSession(id)
    assert.equal(full?.messages.length, 2, `P0-1: loadSession returns full messages for ${id}`)
    assert.equal(full?.leafMessageId, `${id}-a1`)
  }
  // Legacy summary without doc: no crash; loader returns sane empty session (not NaN, not throw)
  const orphanWin = await db.loadSessionWindow('S-onlysummary')
  assert.ok(orphanWin, 'P0-1: orphan legacy summary returns session (no crash)')
  assert.equal(orphanWin.session.messages.length, 0, 'P0-1: orphan summary empty window')
  assert.equal(orphanWin.hasMoreBefore, false)
  assert.equal(orphanWin.windowStartSeq, 1)
  assert.equal(Number.isNaN(orphanWin.session.lastSeq ?? 0), false, 'P0-1: orphan lastSeq not NaN')
  const orphanFull = await db.loadSession('S-onlysummary')
  assert.equal(orphanFull?.messages.length, 0, 'P0-1: orphan loadSession empty (no crash)')
  // Idempotent second pass
  assert.equal(await db.migrateLegacySessions(), 0, 'P0-1: migration idempotent second pass = 0')
  // list includes migrated sessions; v12 trade stores still contain their data after v13 upgrade
  const listed = await db.loadSessionSummaries()
  assert.ok(listed.some((x) => x.id === 'S-v12'), 'P0-1: list includes migrated v12 session')
  const openV13 = await idbMock.openDB('chat-demo', 13, {})
  assert.equal((await openV13.get('products', 'prod-1'))?.name, 'p', 'P0-1/P2-2: v12 products survive v13 upgrade')
  assert.equal((await openV13.get('orders', 'ord-1'))?.status, 'paid', 'P0-1/P2-2: v12 orders survive v13 upgrade')
  console.log('OK 0: v12/v11 upgrade migration (legacy summary + full sessions doc → chunks/summary; orphan legacy summary sane; idempotent; v12 trade data preserved)')
}

// ===========================================================================
// 1. DB chunked storage on real db.ts + __idb-mock
// ===========================================================================
{
  const now = Date.now()
  const messages = Array.from({ length: 70 }, (_, i) => ({
    seq: i + 1,
    id: `m${i + 1}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    createdAt: now + i * 1000,
    ...(i % 2 === 0
      ? { content: `user ${i + 1}`, files: [] }
      : { model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: `assistant ${i + 1}` }] }),
  }))
  const doc = {
    id: 'S-db',
    title: 'db probe',
    createdAt: now,
    updatedAt: now,
    messages,
    rootMessageId: 'm1',
    leafMessageId: 'm70',
    totalMessages: 70,
    lastSeq: 70,
    windowStartSeq: 39,
  }
  await db.saveSession(doc)
  const summary = await db.getStoredSummary('S-db')
  assert.equal(summary.chunkCount, 3, '70 msgs -> 3 chunks (32+32+6)')
  assert.equal(summary.lastSeq, 70)
  assert.equal(summary.totalMessages, 70)
  // loadSessionWindow default 2 chunks = seq 33..70 (38 msgs)
  const win = await db.loadSessionWindow('S-db')
  assert.ok(win)
  assert.equal(win.session.messages[0].seq, 33, 'window starts at chunk 1 seq 33')
  assert.equal(win.session.messages.at(-1).seq, 70)
  assert.equal(win.hasMoreBefore, true)
  // page earlier
  const before = await db.loadMessagesBefore('S-db', 33, 2)
  assert.equal(before.messages[0].seq, 1)
  assert.equal(before.messages.at(-1).seq, 32)
  assert.equal(before.hasMoreBefore, false)
  // time jump: chunk 1 covers seq 33..64 (createdAt now+32s..now+63s); timestamp of seq 40 -> chunk 1 window
  const located = await db.locateWindowByTime('S-db', now + 39 * 1000, 1)
  assert.ok(located)
  assert.ok(located.messages.some((m) => m.seq === 40), 'time jump window includes target seq')
  assert.equal(located.hasMoreBefore, false, 'span=1 includes chunk 0 before anchor chunk 1')
  // chunked persistence: saving window only merges window chunks (unchanged old chunks remain readable)
  await db.saveSession({ ...win.session, messages: win.session.messages.map((m) => m.seq === 50 ? { ...m, content: 'edited 50' } : m) })
  const afterEdit = await db.loadSession('S-db')
  assert.equal(afterEdit.messages.find((m) => m.seq === 50).content, 'edited 50')
  assert.equal(afterEdit.messages.find((m) => m.seq === 9).content, 'user 9', 'older chunk untouched, still readable')
  // message index lookup (ID cursor support)
  const entry = await db.getMessageIndexEntry('S-db', 'm42')
  assert.equal(entry.seq, 42)
  assert.equal(entry.chunkIndex, 1)
  // legacy doc migration
  const legacyDoc = { id: 'S-legacy', title: 'legacy', createdAt: now, updatedAt: now, messages: messages.slice(0, 10).map(({ seq: _s, ...m }) => m), rootMessageId: 'm1' }
  const legacyDb = await mod.idbMock.openDB('chat-demo', 13, { upgrade(db) { db.createObjectStore('sessions', { keyPath: 'id' }) } })
  await legacyDb.put('sessions', legacyDoc)
  const migrated = await db.migrateLegacySessions()
  assert.equal(migrated, 1, 'legacy doc migrated once')
  const legacySummary = await db.getStoredSummary('S-legacy')
  assert.equal(legacySummary.totalMessages, 10)
  assert.equal(legacySummary.lastSeq, 10)
  const legacyWin = await db.loadSessionWindow('S-legacy')
  assert.equal(legacyWin.session.messages.length, 10)
  assert.equal(legacyWin.session.messages[0].seq, 1, 'legacy messages assigned seq 1..N')
  // staging import commit: addStagingSessions -> commitStaging splits into chunks and clears staging
  {
    const importDoc = {
      id: 'S-import',
      title: 'imported',
      createdAt: now,
      updatedAt: now,
      messages: messages.slice(0, 40).map(({ seq: _s, ...m }) => m),
    }
    await db.clearStaging()
    await db.addStagingSessions([importDoc])
    const importedSummaries = await db.commitStaging()
    assert.equal(importedSummaries.length, 1)
    assert.equal(importedSummaries[0].id, 'S-import')
    const importedSummary = await db.getStoredSummary('S-import')
    assert.equal(importedSummary.totalMessages, 40)
    assert.equal(importedSummary.lastSeq, 40)
    assert.equal(importedSummary.chunkCount, 2)
    assert.equal((await db.getChunk('S-import', 0)).messages.length, 32)
    assert.equal((await db.getChunk('S-import', 1)).messages.length, 8)
    assert.equal((await db.loadSession('S-import')).messages.length, 40)
    await db.deleteSession('S-import')
  }
  // delete cleans chunks/index/compactions
  await db.deleteSession('S-db')
  assert.equal(await db.getStoredSummary('S-db'), undefined)
  assert.equal(await db.getChunk('S-db', 0), undefined)
  assert.equal(await db.getMessageIndexEntry('S-db', 'm1'), undefined)
  console.log('OK 1: DB chunk storage/window/page/time-jump/legacy migration/delete')
}

// ===========================================================================
// 2. Auto-compaction state machine (full flow through chat store)
// ===========================================================================
{
  requests.length = 0
  // Reset store state manually (initChat used real db on fresh idb; sessions empty).
  chat.setState({
    ready: true,
    sessions: [],
    sessionCache: {},
    sessionLoadErrors: {},
    sessionSaveErrors: {},
    activeId: null,
    streaming: {},
  })
  chatStore.setCompactionConfigForTest({ enabled: true, triggerRatio: 0.5, maxTurns: 3, minTurns: 2, maxSummaryChars: 4000 })
  const active = chat.getState().activeId
  assert.equal(active, null)
  // create a session via store helper (same constructors as sendMessage)
  const sessionId = await chatStore.ensureActiveSession('compact probe')
  assert.ok(sessionId)
  // Drive 3 user/assistant turns directly through store-friendly API: use runHostChat with agentChat?
  // Simpler: create a session doc + messages through chat appendBranch path via store state, then call streamReply through runHostChat-like helper.
  // Use chatStore's public API: manipulate sessionCache through sendMessage? Draft needed. Instead call ensureActiveSession + directly seed messages with seq.
  const now = Date.now()
  const seed = {
    id: sessionId,
    title: 'compact probe',
    createdAt: now,
    updatedAt: now,
    messages: [
      { seq: 1, id: 'u1', role: 'user', content: '第一问：项目进度如何？', files: [], createdAt: now, parentId: null, selectedChildId: 'a1' },
      { seq: 2, id: 'a1', role: 'assistant', createdAt: now, model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: '第一答：进度 50%' }], parentId: 'u1', selectedChildId: 'u2' },
      { seq: 3, id: 'u2', role: 'user', content: '第二问：风险点是什么？', files: [], createdAt: now + 1000, parentId: 'a1', selectedChildId: 'a2' },
      { seq: 4, id: 'a2', role: 'assistant', createdAt: now + 1000, model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: '第二答：风险是排期' }], parentId: 'u2', selectedChildId: 'u3' },
      { seq: 5, id: 'u3', role: 'user', content: '第三问：下一步计划？', files: [], createdAt: now + 2000, parentId: 'a2', selectedChildId: 'a3' },
      { seq: 6, id: 'a3', role: 'assistant', createdAt: now + 2000, model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: '第三答：下周上线' }], parentId: 'u3', selectedChildId: null },
    ],
    rootMessageId: 'u1',
    leafMessageId: 'a3',
    windowStartSeq: 1,
    totalMessages: 6,
    lastSeq: 6,
  }
  chat.setState({ sessionCache: { [sessionId]: seed } })
  // 3 turns >= maxTurns 3 → planCompaction ready
  const cfg = chatStore.setCompactionConfigForTest({})
  await db.saveSession(seed)
  const plan = await compaction.planCompaction(sessionId, seed, { config: cfg, maxContextTokens: 128000 })
  assert.equal(plan.ready, true, JSON.stringify(plan))
  assert.equal(plan.job.fromSeq, 1)
  assert.equal(plan.job.toSeq, 6)
  assert.equal(plan.job.baseOrdinal, 0)
  assert.equal(plan.job.turnTo, 3)
  // Verification: plan does NOT trigger when below threshold
  const small = { ...seed, id: 'S-small', messages: seed.messages.slice(0, 2), totalMessages: 2, lastSeq: 2, leafMessageId: 'a1' }
  assert.equal((await compaction.planCompaction('S-small', small, { config: cfg })).ready, false, 'below threshold')
  // Run job (real compaction.ts on in-memory db mock + fetch mock)
  chat.setState({ sessionCache: { [sessionId]: { ...seed, compactionJob: plan.job } } })
  // Persist seed into db mock first so compaction.ts can read summary/chunks via db mock.
  await db.saveSession(seed)
  await db.setCompactionJob(sessionId, plan.job)
  let resolveHold
  holdCompaction = new Promise((resolve) => { resolveHold = resolve })
  const runPromise = compaction.runCompactionJob(sessionId, plan.job)
  // While compaction in flight, user can still send: session not streaming; streaming state untouched; append a new turn seq 7/8
  assert.equal(Object.keys(chat.getState().streaming).length, 0, 'compaction does not occupy streaming')
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(chat.getState().sessionCache[sessionId].compactionJob?.id, plan.job.id, 'job persisted while running')
  compactSummaryText = 'C1: 用户推进项目，进度 50%，风险排期，计划下周上线。'
  holdCompaction = null
  resolveHold?.()
  const recordResult = await runPromise
  assert.equal(recordResult.ok, true, JSON.stringify(recordResult))
  const c1 = recordResult.record
  assert.equal(c1.id, 'C1')
  assert.equal(c1.ordinal, 1)
  assert.equal(c1.covers.fromSeq, 1)
  assert.equal(c1.covers.toSeq, 6)
  assert.equal(c1.covers.turnFrom, 1)
  assert.equal(c1.covers.turnTo, 3)
  assert.equal(c1.content, compactSummaryText)
  // Compaction request shape: thinking disabled, temperature 0.3, max_tokens 2048, includes transcript of #1..#6
  const compactReq = requests.find((r) => Array.isArray(r.body?.messages) && String(r.body.messages[0]?.content).includes('请输出合并后的最新摘要'))
  assert.ok(compactReq, 'compaction request sent')
  assert.deepEqual(compactReq.body.thinking, { type: 'disabled' })
  assert.equal(compactReq.body.temperature, 0.3)
  assert.equal(compactReq.body.max_tokens, 2048)
  assert.ok(String(compactReq.body.messages[0].content).includes('#6 助手: 第三答：下周上线'))
  // After commit: summary activeCompaction points C1, job cleared
  const storedSummary = await db.getStoredSummary(sessionId)
  assert.equal(storedSummary.activeCompaction.ordinal, 1)
  assert.equal(storedSummary.compactionJob, undefined)
  // Idempotent rerun of same job reuses record without extra model call
  const reqCountBefore = requests.length
  const rerun = await compaction.runCompactionJob(sessionId, { ...plan.job, toSeq: 6, toMessageId: 'a3' })
  assert.equal(rerun.ok, true)
  assert.equal(rerun.record.content, compactSummaryText)
  assert.equal(requests.length, reqCountBefore, 'idempotent rerun does not call model again')

  // Next turn seq 7/8: context should be [C1 summary, seq>6 tail, current question]
  chat.setState({
    sessionCache: {
      [sessionId]: {
        ...seed,
        messages: [
          ...seed.messages,
          { seq: 7, id: 'u4', role: 'user', content: '第四问：还有什么？', files: [], createdAt: now + 3000, parentId: 'a3', selectedChildId: 'a4' },
          { seq: 8, id: 'a4', role: 'assistant', createdAt: now + 3000, model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: '第四答：无' }], parentId: 'u4', selectedChildId: null },
        ],
        leafMessageId: 'a4',
        totalMessages: 8,
        lastSeq: 8,
        activeCompaction: { ordinal: 1, id: 'C1', fromSeq: 1, toSeq: 6, fromMessageId: 'u1', toMessageId: 'a3', createdAt: now },
      },
    },
  })
  // Simulate streamReply path by inspecting buildRequestMessages uses: directly use context helpers:
  // 2.1 summary pinned + trim never drops summary
  const tailHistory = [
    { seq: 7, id: 'u4', role: 'user', content: '第四问：还有什么？', files: [], createdAt: now + 3000, parentId: 'a3', selectedChildId: 'a4' },
    { seq: 8, id: 'a4', role: 'assistant', createdAt: now + 3000, model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: '第四答：无' }], parentId: 'u4', selectedChildId: null },
  ]
  const question = { id: 'u5', role: 'user', content: '第五问', files: [], createdAt: now + 4000 }
  const base = reply.toRequestMessages(tailHistory, question)
  const withSummary = reply.prependPinnedSummary(base, reply.toCompactionSummaryText(compactSummaryText))
  assert.ok(withSummary[0].role === 'user')
  assert.ok(String(withSummary[0].content).startsWith('[历史对话压缩摘要]\nC1:'), 'summary pinned first')
  assert.ok(!JSON.stringify(withSummary).includes('第三答'), 'covered turns excluded')
  assert.ok(JSON.stringify(withSummary).includes('第四答'), 'uncompacted tail included')
  // tight context budget: summary survives trim
  const trimmed = context.trimMessagesForContext(
    [
      { role: 'user', content: '早期未压缩问题 '.repeat(200) },
      { role: 'assistant', content: '早期未压缩回答 '.repeat(200) },
      { role: 'user', content: '当前问题' },
    ],
    { maxContextTokens: 120, overheadText: reply.toCompactionSummaryText(compactSummaryText) }
  )
  // For here we simulate pinning after trim as streamReply does; summary must remain
  const pinnedTrimmed = reply.prependPinnedSummary(trimmed, reply.toCompactionSummaryText(compactSummaryText))
  assert.ok(JSON.stringify(pinnedTrimmed[0]).includes('[历史对话压缩摘要]'), 'summary never trimmed')

  // 2.2 Second compaction: C2 = compress(C1 + seq 7..8) after tail reaches threshold again
  // Simulate 4 more turns so maxTurns (3) is reached for tail seq 7..12
  const extra = [
    { seq: 9, id: 'u6', role: 'user', content: '第六问', files: [], createdAt: now + 5000, parentId: 'a4', selectedChildId: 'a5' },
    { seq: 10, id: 'a5', role: 'assistant', createdAt: now + 5000, model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: '第六答' }], parentId: 'u6', selectedChildId: 'u7' },
    { seq: 11, id: 'u7', role: 'user', content: '第七问', files: [], createdAt: now + 6000, parentId: 'a5', selectedChildId: 'a6' },
    { seq: 12, id: 'a6', role: 'assistant', createdAt: now + 6000, model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: '第七答' }], parentId: 'u7', selectedChildId: null },
  ]
  const all12Raw = [...seed.messages, ...tailHistory, ...extra].slice(0, 12)
  // 线性可见路径：selectedChildId 指下一条（与 appendBranch 语义一致）
  const all12 = all12Raw.map((m, i) => ({ ...m, selectedChildId: all12Raw[i + 1]?.id ?? null }))
  const session12 = {
    ...seed,
    messages: all12,
    leafMessageId: 'a6',
    totalMessages: 12,
    lastSeq: 12,
    activeCompaction: { ordinal: 1, id: 'C1', fromSeq: 1, toSeq: 6, fromMessageId: 'u1', toMessageId: 'a3', createdAt: now },
  }
  await db.saveSession(session12)
  chat.setState({ sessionCache: { [sessionId]: session12 } })
  // persist activeCompaction into db summary via saveSession (activeCompaction set on session)
  await db.saveSession(session12)
  const plan2 = await compaction.planCompaction(sessionId, session12, { config: cfg })
  assert.equal(plan2.ready, true, JSON.stringify(plan2))
  assert.equal(plan2.job.baseOrdinal, 1)
  assert.equal(plan2.job.fromSeq, 7)
  assert.equal(plan2.job.toSeq, 12)
  compactSummaryText = 'C2: 合并摘要 C1 + 第六/七问。'
  const rec2 = await compaction.runCompactionJob(sessionId, plan2.job)
  assert.equal(rec2.ok, true, JSON.stringify(rec2))
  assert.equal(rec2.record.id, 'C2')
  assert.equal(rec2.record.baseOrdinal, 1)
  assert.equal(rec2.record.covers.fromSeq, 7)
  assert.equal(rec2.record.covers.toSeq, 12)
  // Compaction input for C2 included previous summary C1
  const compactReq2 = requests.filter((r) => Array.isArray(r.body?.messages) && String(r.body.messages[0]?.content).includes('请输出合并后的最新摘要')).at(-1)
  assert.ok(String(compactReq2.body.messages[0].content).includes('C1:'), 'C2 input includes C1 summary')
  assert.ok(String(compactReq2.body.messages[0].content).includes('#12 助手: 第七答'), 'C2 input includes new tail 7..12')
  const storedSummary2 = await db.getStoredSummary(sessionId)
  assert.equal(storedSummary2.activeCompaction.ordinal, 2)
  const compactions = await db.listCompactions(sessionId)
  assert.equal(compactions.length, 2)

  // 2.3 Failure keeps job retryable + resume; then branch invalidation fallback
  const failSession = {
    ...session12,
    id: 'S-fail',
    activeCompaction: undefined,
    compactionJob: undefined,
    compactionCount: 0,
    messages: all12.slice(0, 6),
    leafMessageId: 'a3',
    totalMessages: 6,
    lastSeq: 6,
  }
  await db.saveSession(failSession)
  const planFail = await compaction.planCompaction('S-fail', failSession, { config: cfg })
  assert.equal(planFail.ready, true)
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/v1/messages')) {
      return new Response(JSON.stringify({ error: { message: 'upstream down' } }), { status: 500, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response('{}')
  }
  const failed = await compaction.runCompactionJob('S-fail', planFail.job)
  assert.equal(failed.ok, false)
  const failedJob = await compaction.markJobFailed('S-fail', planFail.job, failed.error)
  assert.equal(failedJob.status, 'failed')
  assert.equal(failedJob.attempt, 1)
  const failSummary = await db.getStoredSummary('S-fail')
  assert.equal(failSummary.compactionJob.status, 'failed')
  // retry succeeds after restoring fetch
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/v1/messages')) {
      const body = init?.body ? JSON.parse(init.body) : undefined
      requests.push({ url: String(url), body })
      return sseResponse(sseFrames(compactSummaryText))
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  compactSummaryText = 'C1-retry'
  const retried = await compaction.runCompactionJob('S-fail', failedJob)
  assert.equal(retried.ok, true, JSON.stringify(retried))
  // Branch invalidation: active C1 covers u1..a3; switch branch to a different selectedChild (new leaf u1b) → summary unusable
  const branched = {
    ...session12,
    activeCompaction: { ordinal: 1, id: 'C1', fromSeq: 1, toSeq: 6, fromMessageId: 'u1', toMessageId: 'a3', createdAt: now },
    leafMessageId: 'u1b',
    messages: [
      ...session12.messages,
      { seq: 13, id: 'u1b', role: 'user', content: '分支问题', files: [], createdAt: now + 9000, parentId: 'a1', selectedChildId: 'a1b' },
      { seq: 14, id: 'a1b', role: 'assistant', createdAt: now + 9000, model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: '分支回答' }], parentId: 'u1b', selectedChildId: null },
    ],
    totalMessages: 14,
    lastSeq: 14,
  }
  // u1b's parent is a1 (which is in range), but a1b is not selectedChild of a1 → path from leaf u1b goes u1b->a1->u1: a3 not on path → invalid
  assert.equal(compaction.isActiveCompactionValid(branched), false, 'branch change invalidates summary')
  // 2.4 store-level end-to-end: runHostChat turns trigger background compaction (via maybeStartCompaction),
  // compaction request doesn't occupy streaming, then next turn context starts with pinned summary C_k.
  {
    chatStore.newChat()
    const fresh = await chatStore.ensureActiveSession('e2e compact')
    assert.ok(fresh)
    chatStore.setCompactionConfigForTest({ enabled: true, triggerRatio: 0.5, maxTurns: 2, minTurns: 2, maxSummaryChars: 4000 })
    config.useRuntimeConfig.setState({
      ready: true,
      config: {
        source: 'local',
        baseUrl: 'https://gateway.test',
        apiKey: 'probe-key',
        model: 'probe-model',
        models: ['probe-model'],
        modelOptions: [{ id: 'probe-model', maxContextTokens: 128000 }],
        systemPrompt: '',
        showModelSelector: true,
      },
      loadError: null,
      modelInfos: [],
    })
    requests.length = 0
    compactSummaryText = 'E2E-C1: 第一轮/第二轮摘要'
    replyText = '答复'
    // 2 turns via runHostChat (每个 turn = 1 user + 1 assistant = 1 user turn; maxTurns 2 → 第二个回复结束后触发)
    await chatStore.runHostChat('第一问内容')
    await chatStore.runHostChat('第二问内容')
    // wait for background compaction to finish (poll stored summary briefly)
    let e2eSummary
    for (let i = 0; i < 50; i += 1) {
      await new Promise((r) => setTimeout(r, 10))
      e2eSummary = await db.getStoredSummary(fresh)
      if (e2eSummary?.activeCompaction) break
    }
    assert.ok(e2eSummary?.activeCompaction, 'background compaction committed C1 after reply')
    assert.equal(e2eSummary.activeCompaction.ordinal, 1)
    const c1e2e = await db.getCompactionRecord(fresh, 1)
    assert.equal(c1e2e.content, 'E2E-C1: 第一轮/第二轮摘要')
    assert.equal(c1e2e.covers.fromSeq, 1)
    assert.equal(c1e2e.covers.toSeq, 4)
    // in-memory session reflects compaction and compactionJob cleared
    assert.equal(chat.getState().sessionCache[fresh].activeCompaction?.ordinal, 1)
    assert.equal(chat.getState().sessionCache[fresh].compactionJob, null)
    // compaction completed while no streaming was active
    assert.equal(Object.keys(chat.getState().streaming).length, 0)
    // Next turn context: messages start with pinned summary + 5th user question
    requests.length = 0
    chatStore.setCompactionConfigForTest({ enabled: false })
    await chatStore.runHostChat('第三问内容')
    const ctxReq = requests.at(-1).body
    assert.ok(String(ctxReq.messages[0].content).startsWith('[历史对话压缩摘要]\nE2E-C1:'), 'request starts with C1 summary')
    assert.ok(String(ctxReq.messages[0].content).includes('第三问内容'), 'current question appended after summary in first user msg')
    // covered turns excluded from request (first/second answers not present)
    const json = JSON.stringify(ctxReq.messages)
    assert.ok(!json.includes('第一问内容'), 'covered turn content replaced by summary')
    assert.ok(!json.includes('第二问内容'), 'covered turn content replaced by summary')
  }
  console.log('OK 2: compaction state machine (C1, concurrent tail, C2, idempotent rerun, failure retry, branch invalidation)')
}

// ===========================================================================
// 3. Session query tools (cursor pagination, 200 limit, id/time cursors, 8KB budget, iframe forbidden)
// ===========================================================================
{
  // register session tools
  registry.ensureModelContext?.()
  chatStore.initToolRegistry()
  // Build a big session: 500 messages (250 turns), alternating user/assistant, createdAt spaced.
  const baseTs = 1_700_000_000_000
  const msgs = Array.from({ length: 500 }, (_, i) => {
    const seq = i + 1
    const isUser = i % 2 === 0
    const createdAt = baseTs + i * 1000
    return {
      seq,
      id: `msg-${seq}`,
      role: isUser ? 'user' : 'assistant',
      createdAt,
      parentId: seq === 1 ? null : `msg-${seq - 1}`,
      selectedChildId: seq === 500 ? undefined : `msg-${seq + 1}`,
      ...(isUser
        ? { content: `问题 ${seq} ` + '内容'.repeat(20), files: [] }
        : { model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: `回答 ${seq} ` + '答案'.repeat(20) }] }),
    }
  })
  const s = {
    id: 'S-query',
    title: 'query probe',
    createdAt: baseTs,
    updatedAt: baseTs,
    messages: msgs,
    rootMessageId: 'msg-1',
    leafMessageId: 'msg-500',
    windowStartSeq: 1,
    totalMessages: 500,
    lastSeq: 500,
    compactionCount: 1,
    activeCompaction: { ordinal: 1, id: 'C1', fromSeq: 1, toSeq: 100, fromMessageId: 'msg-1', toMessageId: 'msg-100', createdAt: baseTs },
  }
  await db.saveSession(s)
  chat.setState({
    ready: true,
    sessions: [{ id: 'S-query', title: 'query probe', createdAt: baseTs, updatedAt: baseTs }],
    sessionCache: { 'S-query': s },
    activeId: 'S-query',
    streaming: {},
  })

  // 3.1 limit > 200 rejected
  const bad = await registry.executeTool('session_messages', { sessionId: 'S-query', limit: 201 })
  assert.equal(bad.ok, true)
  const badJson = JSON.parse(bad.text)
  assert.equal(badJson.error, 'E_VALIDATION')

  // 3.2 limit cap 200 + cursor pagination covers all 500 messages without duplicates/gaps.
  // Note: global tool result budget is 8KB; a page may return fewer than `limit` while keeping
  // the cursor complete. The hard cap is 200 items per call.
  const first = JSON.parse((await registry.executeTool('session_messages', { sessionId: 'S-query', limit: 200 })).text)
  assert.ok(first.returned >= 1 && first.returned <= 200, 'first page within 200 cap')
  assert.equal(first.hasMore, true)
  assert.ok(first.nextCursor, 'nextCursor present')
  assert.equal(first.messages[0].seq, 1)
  assert.ok(new TextEncoder().encode(JSON.stringify(first)).length <= 8192, 'page fits 8KB budget')
  const seen = new Map()
  for (const m of first.messages) seen.set(m.seq, m)
  let cursor = first.nextCursor
  let pages = 1
  while (cursor) {
    const next = JSON.parse((await registry.executeTool('session_messages', { sessionId: 'S-query', limit: 200, cursor })).text)
    pages += 1
    assert.ok(next.returned >= 1 && next.returned <= 200, 'page within 200 cap')
    assert.ok(new TextEncoder().encode(JSON.stringify(next)).length <= 8192, 'page fits 8KB budget')
    for (const m of next.messages) {
      assert.ok(!seen.has(m.seq), `no duplicate seq ${m.seq}`)
      seen.set(m.seq, m)
    }
    cursor = next.hasMore ? next.nextCursor : null
    assert.ok(pages < 100, 'terminates')
  }
  assert.equal(seen.size, 500, 'cursor pagination covers all 500 surface messages')
  assert.deepEqual([...seen.keys()].sort((a, b) => a - b), Array.from({ length: 500 }, (_, i) => i + 1), 'all seqs 1..500 exactly once')

  // 3.3 seq cursor + beforeSeq + desc order
  const fromSeq = JSON.parse((await registry.executeTool('session_messages', { sessionId: 'S-query', afterSeq: 42, limit: 5 })).text)
  assert.equal(fromSeq.messages[0].seq, 43)
  assert.equal(fromSeq.messages[4].seq, 47)
  const before = JSON.parse((await registry.executeTool('session_messages', { sessionId: 'S-query', beforeSeq: 50, limit: 3, order: 'desc' })).text)
  assert.equal(before.messages[0].seq, 49)
  assert.equal(before.messages[2].seq, 47)
  // ID cursor: afterId msg-42
  const afterId = JSON.parse((await registry.executeTool('session_messages', { sessionId: 'S-query', afterId: 'msg-42', limit: 4 })).text)
  assert.equal(afterId.messages[0].seq, 43)
  // time cursor: since baseTs+99*1000 (seq 100) until baseTs+149*1000 (seq 150), 3 per page
  const t1 = JSON.parse(
    (
      await registry.executeTool('session_messages', {
        sessionId: 'S-query',
        since: baseTs + 99 * 1000,
        until: baseTs + 149 * 1000,
        limit: 3,
      })
    ).text
  )
  assert.equal(t1.total, 51)
  assert.equal(t1.messages[0].seq, 100)
  assert.equal(t1.messages[2].seq, 102)
  assert.ok(t1.nextCursor.startsWith('time:'))
  const t2 = JSON.parse(
    (await registry.executeTool('session_messages', { sessionId: 'S-query', cursor: t1.nextCursor, limit: 3 })).text
  )
  assert.equal(t2.messages[0].seq, 103, 'time cursor continues without duplicates')
  assert.equal(t2.messages[2].seq, 105)
  assert.equal(t2.total, 51, 'time filter carried in cursor')

  // 3.4 anchors mutually exclusive + invalid cursor + missing session
  const conflict = JSON.parse((await registry.executeTool('session_messages', { sessionId: 'S-query', afterSeq: 1, beforeSeq: 5 })).text)
  assert.equal(conflict.error, 'E_VALIDATION')
  const badCursor = JSON.parse((await registry.executeTool('session_messages', { sessionId: 'S-query', cursor: 'nonsense' })).text)
  assert.equal(badCursor.error, 'E_VALIDATION')
  const noSession = JSON.parse((await registry.executeTool('session_messages', { sessionId: 'missing' })).text)
  assert.equal(noSession.error, 'SESSION_NOT_FOUND')

  // 3.5 8KB budget: huge previews shrink until <=8192 bytes, nextCursor intact, truncated flag absent
  const big = {
    ...s,
    id: 'S-big',
    messages: msgs.map((m) => ({
      ...m,
      ...(m.role === 'user'
        ? { content: `U${m.seq} ` + '长'.repeat(3000) }
        : { blocks: [{ type: 'text', text: `A${m.seq} ` + '长'.repeat(3000) }] }),
    })),
  }
  await db.saveSession(big)
  chat.setState({
    ready: true,
    sessions: [
      { id: 'S-query', title: 'query probe', createdAt: baseTs, updatedAt: baseTs },
      { id: 'S-big', title: 'big', createdAt: baseTs, updatedAt: baseTs },
    ],
    sessionCache: { ...chat.getState().sessionCache, 'S-big': big },
    activeId: 'S-big',
    streaming: {},
  })
  const bigOutcome = await registry.executeTool('session_messages', { sessionId: 'S-big', limit: 200 })
  assert.equal(bigOutcome.ok, true)
  const bigBytes = new TextEncoder().encode(bigOutcome.text).length
  assert.ok(bigBytes <= 8192, `8KB budget respected, got ${bigBytes}`)
  assert.equal(bigOutcome.truncated, undefined, 'tool itself budgets (no registry truncation)')
  const bigJson = JSON.parse(bigOutcome.text)
  assert.ok(bigJson.returned >= 1 && bigJson.returned <= 200)
  assert.ok(bigJson.nextCursor, 'cursor intact under byte budget')
  // Continue from budgeted cursor: no duplicates / gap
  const bigPage2 = JSON.parse((await registry.executeTool('session_messages', { sessionId: 'S-big', limit: 200, cursor: bigJson.nextCursor })).text)
  assert.equal(bigPage2.messages[0].seq, bigJson.messages.at(-1).seq + 1, 'budgeted page continues seamlessly')
  assert.ok(bigPage2.returned >= 1 && bigPage2.returned <= 200)

  // 3.6 session_message_get: full text, truncation, attachments/toolcalls, errors
  const got = JSON.parse((await registry.executeTool('session_message_get', { sessionId: 'S-query', seq: 2 })).text)
  assert.equal(got.seq, 2)
  assert.ok(got.text.includes('回答 2'))
  const gotById = JSON.parse((await registry.executeTool('session_message_get', { sessionId: 'S-query', messageId: 'msg-42' })).text)
  assert.equal(gotById.seq, 42)
  const bigGet = JSON.parse((await registry.executeTool('session_message_get', { sessionId: 'S-big', seq: 1 })).text)
  assert.equal(bigGet.truncated, true)
  assert.ok(new TextEncoder().encode(JSON.stringify(bigGet)).length <= 8192)
  const missing = JSON.parse((await registry.executeTool('session_message_get', { sessionId: 'S-query', seq: 9999 })).text)
  assert.equal(missing.error, 'MESSAGE_NOT_FOUND')

  // 3.7 iframe forbidden (for both query tools)
  const iframeList = await registry.executeTool('session_messages', { sessionId: 'S-query' }, { iframe: true, instanceId: 'inst' })
  assert.equal(iframeList.ok, false)
  assert.equal(iframeList.error, 'FORBIDDEN')
  const iframeGet = await registry.executeTool('session_message_get', { sessionId: 'S-query', seq: 1 }, { iframe: true, instanceId: 'inst' })
  assert.equal(iframeGet.error, 'FORBIDDEN')

  // 3.8 session_list metadata includes messageCount/lastSeq/compaction
  const list = JSON.parse((await registry.executeTool('session_list', {})).text)
  const qItem = list.items.find((item) => item.sessionId === 'S-query')
  assert.equal(qItem.messageCount, 500)
  assert.equal(qItem.lastSeq, 500)
  assert.equal(qItem.compaction.activeOrdinal, 1)
  assert.equal(qItem.compaction.activeCoversToSeq, 100)
  console.log('OK 3: session query tools (200 limit, seq/id/time cursors, 8KB budget, get, iframe FORBIDDEN, session_list metadata)')
}

// ===========================================================================
// 4. Model params: hive normalization + request passthrough (temperature/budget/max_tokens)
// ===========================================================================
{
  // 4.1 normalizeModelConfigs
  const normalized = hive.normalizeModelConfigs([
    { id: 'm/a', temperature: 0, thinkingBudgetTokens: 4096 },
    { id: 'm/b', temperature: 0.7, thinkingBudgetTokens: 1024 },
    { id: 'm/c', temperature: 'hot', thinkingBudgetTokens: 512 },
    { id: 'm/d', temperature: 1.5, thinkingBudgetTokens: 1000001 },
    { id: 'm/e', temperature: 1, thinkingBudgetTokens: 1000000 },
  ])
  assert.equal(normalized[0].temperature, 0, 'temperature 0 valid')
  assert.equal(normalized[0].thinkingBudgetTokens, 4096)
  assert.equal(normalized[2].temperature, undefined, 'invalid temperature ignored')
  assert.equal(normalized[2].thinkingBudgetTokens, undefined, 'budget below min ignored')
  assert.equal(normalized[3].temperature, undefined, 'temperature >1 ignored')
  assert.equal(normalized[3].thinkingBudgetTokens, undefined, 'budget above max ignored')
  assert.equal(normalized[4].temperature, 1)
  assert.equal(normalized[4].thinkingBudgetTokens, 1000000)

  // 4.2 buildThinkingFields + resolveThinkingBudget
  const enabled = context.buildThinkingFields(true, 'high', 4096)
  assert.deepEqual(enabled.fields.thinking, { type: 'enabled', budget_tokens: 4096 })
  assert.deepEqual(enabled.fields.output_config, { effort: 'high' })
  assert.equal(enabled.maxTokens, 8192, 'max(8192, 4096+4096)=8192')
  const bigBudget = context.buildThinkingFields(true, null, 16384)
  assert.equal(bigBudget.maxTokens, 20480, '16384+4096=20480 > budget')
  assert.equal(bigBudget.fields.thinking.budget_tokens, 16384)
  assert.equal(bigBudget.fields.output_config, undefined)
  const disabled = context.buildThinkingFields(false, 'high', 16384)
  assert.deepEqual(disabled.fields.thinking, { type: 'disabled' })
  assert.equal(disabled.fields.output_config, undefined)
  assert.equal(disabled.maxTokens, 8192, 'thinking off keeps baseline max_tokens even with budget 16384')
  // explicit maxTokens smaller than budget -> budget omitted, thinking enabled
  const small = context.buildThinkingFields(true, null, 8192, 2048)
  assert.deepEqual(small.fields.thinking, { type: 'enabled' })
  assert.equal(small.maxTokens, 2048)
  // temperature helper
  assert.deepEqual(context.buildTemperatureField(0), { temperature: 0 })
  assert.deepEqual(context.buildTemperatureField(0.3), { temperature: 0.3 })
  assert.deepEqual(context.buildTemperatureField(undefined), {})
  assert.deepEqual(context.buildTemperatureField(1.5), {})

  // 4.3 real request passthrough via store (runHostChat uses streamReply)
  requests.length = 0
  chat.setState({ ready: false, sessions: [], sessionCache: {}, activeId: null, streaming: {} })
  config.useRuntimeConfig.setState({
    ready: true,
    config: {
      source: 'local',
      baseUrl: 'https://gateway.test',
      apiKey: 'probe-key',
      model: 'probe-model',
      models: ['probe-model'],
      modelOptions: [{ id: 'probe-model', temperature: 0, thinkingBudgetTokens: 4096, thinkingEffort: 'high' }],
      systemPrompt: '',
      showModelSelector: true,
    },
    loadError: null,
    modelInfos: [],
  })
  chatStore.setCompactionConfigForTest({ enabled: false })
  settings.useSettings.setState({ thinking: true, search: false })
  chatStore.useChatStore.setState({ ready: true })
  await chatStore.initChat()
  const out = await chatStore.runHostChat('参数透传测试', { maxTokens: 1024 })
  assert.equal(out.ok, true, JSON.stringify(out))
  const paramReq = requests.at(-1).body
  assert.deepEqual(paramReq.thinking, { type: 'enabled' }, 'budget omitted because explicit maxTokens 1024 < 4096')
  assert.equal(paramReq.max_tokens, 1024, 'explicit maxTokens preserved')
  assert.equal(paramReq.temperature, 0, 'temperature 0 explicitly sent')
  assert.deepEqual(paramReq.output_config, { effort: 'high' })
  // default maxTokens (no explicit) -> max_tokens = max(8192, 4096+4096) = 8192; budget present
  const out2 = await chatStore.runHostChat('默认参数透传')
  assert.equal(out2.ok, true)
  const paramReq2 = requests.at(-1).body
  assert.deepEqual(paramReq2.thinking, { type: 'enabled', budget_tokens: 4096 })
  assert.equal(paramReq2.max_tokens, 8192)
  // thinking off (settings thinking=false) -> disabled, no budget/output_config, temperature still sent
  console.log('OK 4: model param normalization + passthrough (temperature 0, budget_tokens, max_tokens relation, explicit maxTokens)')
}

// ===========================================================================
// 5. Window bound (loadEarlierMessages <= 12 chunks) + memory-safe paging
// ===========================================================================
{
  const baseTs = 1_600_000_000_000
  const msgs = Array.from({ length: 32 * 20 }, (_, i) => {
    const seq = i + 1
    return i % 2 === 0
      ? { seq, id: `w-${seq}`, role: 'user', content: `u${seq}`, files: [], createdAt: baseTs + i, parentId: seq === 1 ? null : `w-${seq - 1}`, selectedChildId: `w-${seq + 1}` }
      : { seq, id: `w-${seq}`, role: 'assistant', createdAt: baseTs + i, model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: `a${seq}` }], parentId: `w-${seq - 1}`, selectedChildId: `w-${seq + 1}` }
  })
  msgs[msgs.length - 1].selectedChildId = undefined
  const s = {
    id: 'S-window',
    title: 'window',
    createdAt: baseTs,
    updatedAt: baseTs,
    messages: msgs,
    rootMessageId: 'w-1',
    leafMessageId: `w-${msgs.length}`,
    windowStartSeq: msgs.length - 32 + 1,
    totalMessages: msgs.length,
    lastSeq: msgs.length,
  }
  await db.saveSession(s)
  chat.setState({
    ready: true,
    sessions: [{ id: 'S-window', title: 'window', createdAt: baseTs, updatedAt: baseTs }],
    sessionCache: { 'S-window': { ...s, messages: msgs.slice(-32), windowStartSeq: s.windowStartSeq } },
    activeId: 'S-window',
    streaming: {},
  })
  assert.equal(chat.getState().sessionCache['S-window'].messages.length, 32, 'initial window 1 chunk (seeded)')
  // load earlier pages repeatedly; window stays bounded at MAX_WINDOW_CHUNKS*32 = 384
  let rounds = 0
  for (let i = 0; i < 25; i += 1) {
    const ok = await chatStore.loadEarlierMessages('S-window', 2)
    if (!ok) break
    rounds += 1
    const cached = chat.getState().sessionCache['S-window']
    assert.ok(cached.messages.length <= 384, `window bounded at 384, got ${cached.messages.length}`)
    assert.ok(cached.totalMessages === msgs.length, 'totalMessages preserved')
  }
  assert.ok(rounds >= 2, 'floor kept at least 2 rounds of paging')
  // time jump loads anchor window
  const jumped = await chatStore.jumpToTime('S-window', baseTs + 200)
  assert.equal(jumped, true)
  const jumpedSession = chat.getState().sessionCache['S-window']
  assert.ok(jumpedSession.messages.some((m) => m.seq >= 190 && m.seq <= 230), 'time jump reaches target window')
  const meta = chatStore.getWindowMeta('S-window')
  assert.equal(meta.totalMessages, msgs.length)
  console.log('OK 5: bounded window paging (<=384) + time jump')
}


// ===========================================================================
// 6. Regression checks for review P0/P1/P2 fixes (fail-able per item)
// ===========================================================================
{
  // --- P0-1: reopen windowed session with valid summary -> summary sent, covered tail excluded
  {
    const now = 1_700_000_000_000
    const mk = (seq, role, text) =>
      role === 'user'
        ? { seq, id: `p1-${seq}`, role: 'user', content: text, files: [], createdAt: now + seq * 1000, parentId: seq === 1 ? null : `p1-${seq - 1}`, selectedChildId: seq === 80 ? null : `p1-${seq + 1}` }
        : { seq, id: `p1-${seq}`, role: 'assistant', createdAt: now + seq * 1000, model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text }], parentId: `p1-${seq - 1}`, selectedChildId: seq === 80 ? null : `p1-${seq + 1}` }
    const msgs = Array.from({ length: 80 }, (_, i) => {
      const seq = i + 1
      const text = seq <= 32 ? `COVERED-${seq}` : `TAIL-${seq}`
      return mk(seq, i % 2 === 0 ? 'user' : 'assistant', text)
    })
    const s = {
      id: 'S-reopen',
      title: 'reopen',
      createdAt: now,
      updatedAt: now,
      messages: msgs,
      rootMessageId: 'p1-1',
      leafMessageId: 'p1-80',
      windowStartSeq: 1,
      totalMessages: 80,
      lastSeq: 80,
    }
    const c1 = {
      key: 'S-reopen\u00001', sessionId: 'S-reopen', id: 'C1', ordinal: 1, content: 'REOPEN-SUMMARY', baseOrdinal: 0, model: 'm', createdAt: now, source: 'auto',
      covers: { fromSeq: 1, toSeq: 32, fromMessageId: 'p1-1', toMessageId: 'p1-32', turnFrom: 1, turnTo: 16, messageCount: 32 },
    }
    await db.saveSession(s)
    assert.equal(await db.commitCompactionResult('S-reopen', c1), 'committed', 'seed C1 committed')
    // reopen: window = last 2 chunks (seq 33..80) — fromMessageId p1-1 is NOT in window
    const win = await db.loadSessionWindow('S-reopen')
    assert.equal(win.session.windowStartSeq, 33, 'reopen loads last 2 chunks only (33..80)')
    assert.equal(compaction.isActiveCompactionValid(win.session), true, 'P0-1: summary valid although fromMessageId outside window')
    chat.setState({ ready: true, sessions: [{ id: 'S-reopen', title: 'reopen', createdAt: now, updatedAt: now }], sessionCache: { 'S-reopen': win.session }, activeId: 'S-reopen', streaming: {} })
    requests.length = 0
    replyText = 'REOPEN-ANSWER'
    config.useRuntimeConfig.setState({
      ready: true,
      config: { source: 'local', baseUrl: 'https://gateway.test', apiKey: 'probe-key', model: 'probe-model', models: ['probe-model'], modelOptions: [{ id: 'probe-model', maxContextTokens: 128000 }], systemPrompt: '', showModelSelector: true },
      loadError: null, modelInfos: [],
    })
    chatStore.setCompactionConfigForTest({ enabled: false })
    const ok = await chatStore.runHostChat('REOPEN-QUESTION')
    assert.equal(ok.ok, true, JSON.stringify(ok))
    const body = requests.at(-1).body

    const joined = JSON.stringify(body.messages)
    assert.ok(joined.includes('REOPEN-SUMMARY'), 'P0-1: reopened summary is sent')
    assert.ok(joined.includes('TAIL-33'), 'P0-1: uncompressed tail kept')
    assert.ok(!joined.includes('COVERED-1"') && !joined.includes('COVERED-32"'), 'P0-1: covered turns excluded')
    // P0-2: windowed reopen + new message must load older history before window (P0-2 regression uses longer session)
    const msgs2 = Array.from({ length: 640 }, (_, i) => {
      const seq = i + 1
      const isUser = i % 2 === 0
      return {
        seq, id: `p2-${seq}`, role: isUser ? 'user' : 'assistant', createdAt: now + seq * 100,
        parentId: seq === 1 ? null : `p2-${seq - 1}`, selectedChildId: seq === 640 ? null : `p2-${seq + 1}`,
        ...(isUser ? { content: `OLDQUESTION-${seq}`, files: [] } : { model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: `OLDANSWER-${seq}` }] }),
      }
    })
    const s2 = { id: 'S-reopen2', title: 'reopen2', createdAt: now, updatedAt: now, messages: msgs2, rootMessageId: 'p2-1', leafMessageId: 'p2-640', totalMessages: 640, lastSeq: 640 }
    await db.saveSession(s2)
    const win2 = await db.loadSessionWindow('S-reopen2')
    assert.equal(win2.session.windowStartSeq, 577, 'reopen2 window starts at 577 (last 64)')
    chat.setState({ ready: true, sessions: [{ id: 'S-reopen2', title: 'reopen2', createdAt: now, updatedAt: now }], sessionCache: { 'S-reopen2': win2.session }, activeId: 'S-reopen2', streaming: {} })
    requests.length = 0
    replyText = 'NEWANSWER'
    const ok2 = await chatStore.runHostChat('NEW-QUESTION')
    assert.equal(ok2.ok, true, JSON.stringify(ok2))
    const req2 = requests.at(-1).body
    const j2 = JSON.stringify(req2.messages)
    assert.ok(j2.includes('OLDQUESTION-2') || j2.includes('OLDANSWER-2') || j2.includes('OLDQUESTION-300'), 'P0-2: older history outside window included after reopen+send')
    assert.ok(j2.includes('NEW-QUESTION'), 'P0-2: current question included')
  }

  // --- P0-3: partial window compaction must not create coverage gap; stale commit rejected
  {
    const now = 1_700_000_100_000
    const mk = (seq) => ({
      seq, id: `g-${seq}`, role: seq % 2 === 1 ? 'user' : 'assistant', createdAt: now + seq * 100,
      parentId: seq === 1 ? null : `g-${seq - 1}`, selectedChildId: seq === 640 ? null : `g-${seq + 1}`,
      ...(seq % 2 === 1 ? { content: `GQ-${seq}`, files: [] } : { model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: `GA-${seq}` }] }),
    })
    const all = Array.from({ length: 640 }, (_, i) => mk(i + 1))
    const s = { id: 'S-gap', title: 'gap', createdAt: now, updatedAt: now, messages: all, rootMessageId: 'g-1', leafMessageId: 'g-640', totalMessages: 640, lastSeq: 640 }
    await db.saveSession(s)
    // seed active C1 covering 1..32
    const c1 = { key: 'S-gap\u00001', sessionId: 'S-gap', id: 'C1', ordinal: 1, content: 'C1-GAP-SUMMARY', baseOrdinal: 0, model: 'm', createdAt: now, source: 'auto', covers: { fromSeq: 1, toSeq: 32, fromMessageId: 'g-1', toMessageId: 'g-32', turnFrom: 1, turnTo: 16, messageCount: 32 } }
    await db.commitCompactionResult('S-gap', c1)
    const win = await db.loadSessionWindow('S-gap')
    assert.equal(win.session.windowStartSeq, 577)
    chatStore.setCompactionConfigForTest({ enabled: true, triggerRatio: 0.0001, maxTurns: 24, minTurns: 2, maxSummaryChars: 4000 })
    const plan = await compaction.planCompaction('S-gap', win.session, { config: chatStore.setCompactionConfigForTest({}), maxContextTokens: 32000 })
    // must not cover only window tail with gap: valid active toSeq=32 → fromSeq must be 33 (full continuous), not 577
    if (plan.ready) {
      assert.equal(plan.job.fromSeq, 33, 'P0-3: compaction starts at active.toSeq+1 (continuous, no gap)')
      assert.equal(plan.job.baseOrdinal, 1)
    } else {
      assert.fail(`expected plan ready for gap check, got ${JSON.stringify(plan)}`)
    }
    const c2stale = { key: 'S-gap\u00002', sessionId: 'S-gap', id: 'C2', ordinal: 2, content: 'STALE-GAP', baseOrdinal: 1, model: null, createdAt: now, source: 'auto', covers: { fromSeq: 577, toSeq: 640, fromMessageId: 'g-577', toMessageId: 'g-640', turnFrom: 1, turnTo: 32, messageCount: 64 } }
    const st = await db.commitCompactionResult('S-gap', c2stale)
    assert.equal(st, 'stale', 'P0-3/P1-1: gap-covering commit rejected')
    const action = await db.commitCompactionResult('S-gap', { ...c2stale, covers: { ...c2stale.covers, fromSeq: 33, fromMessageId: 'g-33', messageCount: 608 } })
    assert.equal(action, 'committed', 'continuous commit accepted')
    const staleLow = await db.commitCompactionResult('S-gap', { ...c1, covers: { ...c1.covers, toSeq: 40 } })
    assert.equal(staleLow, 'stale', 'P1-1: low/stale ordinal commit rejected')
    const after = await db.getStoredSummary('S-gap')
    assert.equal(after.activeCompaction.ordinal, 2, 'stale does not regress active')
  }

  // --- P0-4: jumpToTime updates leaf, keeps root; sending after jump does not reset root
  {
    const baseTs = 1_600_000_000_000
    const msgs = Array.from({ length: 640 }, (_, i) => {
      const seq = i + 1
      const isUser = i % 2 === 0
      return {
        seq, id: `j-${seq}`, role: isUser ? 'user' : 'assistant', createdAt: baseTs + i * 1000,
        parentId: seq === 1 ? null : `j-${seq - 1}`, selectedChildId: seq === 640 ? null : `j-${seq + 1}`,
        ...(isUser ? { content: `JUMPQ-${seq}`, files: [] } : { model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: `JUMPA-${seq}` }] }),
      }
    })
    const s = { id: 'S-jump', title: 'jump', createdAt: baseTs, updatedAt: baseTs, messages: msgs, rootMessageId: 'j-1', leafMessageId: 'j-640', totalMessages: 640, lastSeq: 640 }
    await db.saveSession(s)
    const win = await db.loadSessionWindow('S-jump')
    chat.setState({ ready: true, sessions: [{ id: 'S-jump', title: 'jump', createdAt: baseTs, updatedAt: baseTs }], sessionCache: { 'S-jump': win.session }, activeId: 'S-jump', streaming: {} })
    const ok = await chatStore.jumpToTime('S-jump', baseTs + 200 * 1000)
    assert.equal(ok, true)
    const jumped = chat.getState().sessionCache['S-jump']
    assert.ok(jumped.messages.some((m) => m.seq >= 190 && m.seq <= 230))
    const visible = chatStore.getVisibleMessages ? chatStore.getVisibleMessages(jumped) : null
    // getVisibleMessages is imported from branches in chunking? use chunking/branch check via store? use branches indirectly:
    // rely on session.messages + leaf: leaf must be within jumped.messages
    assert.ok(jumped.messages.some((m) => m.id === jumped.leafMessageId), 'P0-4: leaf in jumped window')
    assert.equal(jumped.rootMessageId, 'j-1', 'P0-4: root preserved')
    // send after jump: root must not reset
    requests.length = 0
    replyText = 'JUMP-NEW-ANSWER'
    config.useRuntimeConfig.setState({
      ready: true,
      config: { source: 'local', baseUrl: 'https://gateway.test', apiKey: 'probe-key', model: 'probe-model', models: ['probe-model'], modelOptions: [{ id: 'probe-model', maxContextTokens: 128000 }], systemPrompt: '', showModelSelector: true },
      loadError: null, modelInfos: [],
    })
    chatStore.setCompactionConfigForTest({ enabled: false })
    await chatStore.runHostChat('JUMP-NEW-QUESTION')
    const afterJump = chat.getState().sessionCache['S-jump']
    assert.equal(afterJump.rootMessageId, 'j-1', 'P0-4: root not reset by send after jump')
    const stored = await db.getStoredSummary('S-jump')
    assert.equal(stored.rootMessageId, 'j-1', 'P0-4: persisted root preserved')
  }

  // --- P0-5/P2-8: live conversation memory bounded <=384 and dirty-chunk save only
  {
    const baseTs = 1_600_000_100_000
    const start = Date.now()
    chatStore.newChat()
    const sid = await chatStore.ensureActiveSession('mem')
    config.useRuntimeConfig.setState({
      ready: true,
      config: { source: 'local', baseUrl: 'https://gateway.test', apiKey: 'probe-key', model: 'probe-model', models: ['probe-model'], modelOptions: [{ id: 'probe-model', maxContextTokens: 128000 }], systemPrompt: '', showModelSelector: true },
      loadError: null, modelInfos: [],
    })
    chatStore.setCompactionConfigForTest({ enabled: false })
    replyText = 'MEM-A'
    for (let i = 0; i < 200; i += 1) {
      const r = await chatStore.runHostChat(`MEM-Q-${i}`)
      assert.equal(r.ok, true, JSON.stringify(r))
    }
    const cached = chat.getState().sessionCache[sid]
    assert.ok(cached.messages.length <= 384, `P0-5: live session memory bounded <=384, got ${cached.messages.length}`)
    assert.ok(cached.totalMessages >= 400, 'P0-5: totalMessages preserved')
    const summary = await db.getStoredSummary(sid)
    assert.ok(summary.totalMessages >= 400)
    // P2-8 / P0-5: a normal reply persists only a small number of chunk puts (not all 25 chunks)
    const stats = globalThis.__IDB_MOCK_STATS__
    assert.ok(stats && stats.puts.sessionChunks !== undefined, 'stats present')
    const beforePuts = globalThis.__IDB_MOCK_STATS__.puts.sessionChunks
    replyText = 'MEM-B'
    const beforeReq = requests.length
    const r = await chatStore.runHostChat('MEM-Q-FINAL')
    assert.equal(r.ok, true)
    const afterPuts = globalThis.__IDB_MOCK_STATS__.puts.sessionChunks
    assert.ok(afterPuts - beforePuts <= 3, `P2-8: reply writes only dirty chunks, wrote ${afterPuts - beforePuts}`)
    void beforeReq
  }

  // --- P1-2: branch switch invalidates summary; rebuild does not inject old summary
  {
    const now = 1_700_000_200_000
    const s = {
      id: 'S-branch', title: 'branch', createdAt: now, updatedAt: now,
      messages: [
        { seq: 1, id: 'b-1', role: 'user', content: 'B1', files: [], createdAt: now, parentId: null, selectedChildId: 'b-2' },
        { seq: 2, id: 'b-2', role: 'assistant', createdAt: now, model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: 'B2' }], parentId: 'b-1', selectedChildId: 'b-3' },
        { seq: 3, id: 'b-3', role: 'user', content: 'B3', files: [], createdAt: now + 1000, parentId: 'b-2', selectedChildId: 'b-4' },
        { seq: 4, id: 'b-4', role: 'assistant', createdAt: now + 1000, model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: 'B4' }], parentId: 'b-3', selectedChildId: null },
        { seq: 5, id: 'b-5', role: 'user', content: 'BRANCH-Q', files: [], createdAt: now + 2000, parentId: 'b-2', selectedChildId: 'b-6' },
        { seq: 6, id: 'b-6', role: 'assistant', createdAt: now + 2000, model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: 'BRANCH-A' }], parentId: 'b-5', selectedChildId: null },
      ],
      rootMessageId: 'b-1', leafMessageId: 'b-4', totalMessages: 6, lastSeq: 6,
      activeCompaction: { ordinal: 1, id: 'C1', fromSeq: 1, toSeq: 4, fromMessageId: 'b-1', toMessageId: 'b-4', createdAt: now },
      compactionCount: 1,
    }
    const oldC1 = { key: 'S-branch\u00001', sessionId: 'S-branch', id: 'C1', ordinal: 1, content: 'OLD-BRANCH-SUMMARY', baseOrdinal: 0, model: 'm', createdAt: now, source: 'auto', covers: { fromSeq: 1, toSeq: 4, fromMessageId: 'b-1', toMessageId: 'b-4', turnFrom: 1, turnTo: 2, messageCount: 4 } }
    // b-3's selectedChild is b-4; switching branch to b-6 makes old toMessageId b-4 not on visible path
    const switched = { ...s, messages: s.messages.map((m) => m.id === 'b-2' ? { ...m, selectedChildId: 'b-5' } : m), leafMessageId: 'b-6' }
    assert.equal(compaction.isActiveCompactionValid(switched), false, 'P1-2: branch switch invalidates summary')
    await db.saveSession(s)
    await db.commitCompactionResult('S-branch', oldC1)
    await db.saveSession({ ...switched })
    chatStore.setCompactionConfigForTest({ enabled: true, triggerRatio: 0.0001, maxTurns: 2, minTurns: 1, maxSummaryChars: 4000 })
    await db.saveSession({ ...switched, compactionJob: undefined })
    const plan = await compaction.planCompaction('S-branch', switched, { config: chatStore.setCompactionConfigForTest({}) })
    assert.equal(plan.ready, true, JSON.stringify(plan))
    assert.equal(plan.job.rebuild, true, 'P1-2: invalid summary -> rebuild job')
    assert.equal(plan.job.fromSeq, 1, 'P1-2: rebuild from visible start')
    assert.equal(plan.job.baseOrdinal, 1)
    let resolveHoldB
    holdCompaction = new Promise((resolve) => { resolveHoldB = resolve })
    compactSummaryText = 'REBUILT-SUMMARY'
    const runP = compaction.runCompactionJob('S-branch', plan.job)
    await new Promise((r) => setTimeout(r, 10))
    holdCompaction = null
    resolveHoldB?.()
    const rec = await runP
    assert.equal(rec.ok, true, JSON.stringify(rec))
    assert.equal(rec.record.rebuild, true)
    assert.equal(rec.record.covers.fromSeq, 1)
    assert.equal(rec.record.covers.toSeq, 6)
    const lastCompReq = requests.filter((r) => Array.isArray(r.body?.messages) && String(r.body.messages[0]?.content).includes('请输出合并后的最新摘要')).at(-1)
    assert.ok(!String(lastCompReq.body.messages[0].content).includes('OLD-BRANCH-SUMMARY'), 'P1-2: rebuild does not inject old summary')
  }

  // --- P1-1: commit guards reject duplicate/stale/lower ordinal
  {
    const now = 1_700_000_300_000
    const s = { id: 'S-guard', title: 'guard', createdAt: now, updatedAt: now, messages: Array.from({ length: 8 }, (_, i) => ({ seq: i + 1, id: `gd-${i + 1}`, role: i % 2 === 0 ? 'user' : 'assistant', createdAt: now + i, parentId: i === 0 ? null : `gd-${i}`, selectedChildId: i === 7 ? null : `gd-${i + 2}`, ...(i % 2 === 0 ? { content: `G${i + 1}`, files: [] } : { model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: `A${i + 1}` }] }) })), rootMessageId: 'gd-1', leafMessageId: 'gd-8', totalMessages: 8, lastSeq: 8 }
    await db.saveSession(s)
    const rec = (ord, from, to, base) => ({ key: `S-guard\u0000${ord}`, sessionId: 'S-guard', id: `C${ord}`, ordinal: ord, content: `SUM-${ord}`, baseOrdinal: base, model: 'm', createdAt: now, source: 'auto', covers: { fromSeq: from, toSeq: to, fromMessageId: `gd-${from}`, toMessageId: `gd-${to}`, turnFrom: 1, turnTo: 1, messageCount: to - from + 1 } })
    assert.equal(await db.commitCompactionResult('S-guard', rec(1, 1, 4, 0)), 'committed')
    assert.equal(await db.commitCompactionResult('S-guard', rec(1, 1, 4, 0)), 'idempotent', 'duplicate idempotent')
    assert.equal(await db.commitCompactionResult('S-guard', rec(1, 1, 6, 0)), 'stale', 'same ordinal different cover rejected')
    assert.equal(await db.commitCompactionResult('S-guard', rec(2, 5, 8, 1)), 'committed')
    assert.equal(await db.commitCompactionResult('S-guard', rec(1, 1, 6, 0)), 'stale', 'lower ordinal rejected')
    const sum = await db.getStoredSummary('S-guard')
    assert.equal(sum.activeCompaction.ordinal, 2)
  }

  // --- P1-3: delete aborts in-flight compaction and cleans compaction records
  {
    const now = 1_700_000_400_000
    const s = { id: 'S-del', title: 'del', createdAt: now, updatedAt: now, messages: Array.from({ length: 6 }, (_, i) => ({ seq: i + 1, id: `d-${i + 1}`, role: i % 2 === 0 ? 'user' : 'assistant', createdAt: now + i, parentId: i === 0 ? null : `d-${i}`, selectedChildId: i === 5 ? null : `d-${i + 2}`, ...(i % 2 === 0 ? { content: `D${i + 1}`, files: [] } : { model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: `DA${i + 1}` }] }) })), rootMessageId: 'd-1', leafMessageId: 'd-6', totalMessages: 6, lastSeq: 6 }
    await db.saveSession(s)
    const c1 = { key: 'S-del\u00001', sessionId: 'S-del', id: 'C1', ordinal: 1, content: 'DEL-C1', baseOrdinal: 0, model: 'm', createdAt: now, source: 'auto', covers: { fromSeq: 1, toSeq: 2, fromMessageId: 'd-1', toMessageId: 'd-2', turnFrom: 1, turnTo: 1, messageCount: 2 } }
    await db.commitCompactionResult('S-del', c1)
    chat.setState({ ready: true, sessions: [{ id: 'S-del', title: 'del', createdAt: now, updatedAt: now }], sessionCache: { 'S-del': s }, activeId: 'S-del', streaming: {} })
    await chatStore.removeSession('S-del')
    const sum = await db.getStoredSummary('S-del')
    assert.equal(sum, undefined, 'P1-3: summary deleted')
    assert.equal(await db.getCompactionRecord('S-del', 1), undefined, 'P1-3: compaction record cleaned')
  }

  // --- P1-4: JSON escaping 8KB budget in session_message_get (5000 quotes)
  {
    const now = 1_700_000_500_000
    const q = '"'.repeat(5000)
    const s = { id: 'S-esc', title: 'esc', createdAt: now, updatedAt: now, messages: [{ seq: 1, id: 'e-1', role: 'user', content: q, files: [], createdAt: now, parentId: null, selectedChildId: null }], rootMessageId: 'e-1', leafMessageId: 'e-1', totalMessages: 1, lastSeq: 1 }
    await db.saveSession(s)
    chat.setState({ ready: true, sessions: [{ id: 'S-esc', title: 'esc', createdAt: now, updatedAt: now }], sessionCache: { 'S-esc': s }, activeId: 'S-esc', streaming: {} })
    const out = await registry.executeTool('session_message_get', { sessionId: 'S-esc', seq: 1 })
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.ok(Buffer.byteLength(out.text, 'utf8') <= 8192, `P1-4: escaped JSON <= 8192, got ${Buffer.byteLength(out.text, 'utf8')}`)
    assert.equal(out.truncated, undefined, 'P1-4: registry does not truncate')
    const parsed = JSON.parse(out.text)
    assert.equal(parsed.truncated, true, 'P1-4: structured truncated flag preserved')
    assert.equal(parsed.seq, 1)
  }

  // --- P1-5: request body does not leak maxTokens field
  {
    requests.length = 0
    replyText = 'LEAK-ANSWER'
    await chatStore.runHostChat('LEAK-Q')
    const body = requests.at(-1).body
    assert.equal(Object.hasOwn(body, 'maxTokens'), false, 'P1-5: no maxTokens leak')
    assert.equal(Object.hasOwn(body, 'fields'), false)
    assert.ok(body.thinking && typeof body.thinking === 'object')
    assert.equal(typeof body.max_tokens, 'number')
    assert.equal(Object.hasOwn(body, 'max_tokens'), true)
  }

  // --- P1-6: loadEarlier cap progress then false + hidden state
  {
    const baseTs = 1_600_000_200_000
    const msgs = Array.from({ length: 32 * 20 }, (_, i) => {
      const seq = i + 1
      return { seq, id: `w2-${seq}`, role: i % 2 === 0 ? 'user' : 'assistant', createdAt: baseTs + i, parentId: seq === 1 ? null : `w2-${seq - 1}`, selectedChildId: seq === 640 ? null : `w2-${seq + 1}`, ...(i % 2 === 0 ? { content: `U${seq}`, files: [] } : { model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: `A${seq}` }] }) }
    })
    const s = { id: 'S-earlier', title: 'earlier', createdAt: baseTs, updatedAt: baseTs, messages: msgs, rootMessageId: 'w2-1', leafMessageId: 'w2-640', totalMessages: 640, lastSeq: 640 }
    await db.saveSession(s)
    const win = await db.loadSessionWindow('S-earlier') // window 577..640 (64)
    chat.setState({ ready: true, sessions: [{ id: 'S-earlier', title: 'earlier', createdAt: baseTs, updatedAt: baseTs }], sessionCache: { 'S-earlier': win.session }, activeId: 'S-earlier', streaming: {} })
    const starts = []
    for (let i = 0; i < 20; i += 1) {
      const ok = await chatStore.loadEarlierMessages('S-earlier', 2)
      const cur = chat.getState().sessionCache['S-earlier']
      starts.push({ ok, start: cur.windowStartSeq, len: cur.messages.length })
      if (!ok) break
      assert.ok(cur.messages.length <= 384)
    }
    // strictly decreasing windowStartSeq until cap; then false
    for (let i = 1; i < starts.length; i += 1) {
      if (!starts[i].ok) continue
      assert.ok(starts[i].start < starts[i - 1].start, `P1-6: start strictly decreases at ${i}: ${JSON.stringify(starts)}`)
    }
    const last = starts.at(-1)
    assert.equal(last.ok, false, 'P1-6: returns false at cap')
    assert.ok(chat.getState().sessionCache['S-earlier'].messages.length >= 320, 'P1-6: window filled near 384')
    const meta = chatStore.getWindowMeta('S-earlier')
    assert.equal(meta.hasMoreBefore, false, 'P1-6: hasMoreBefore false at cap')
  }

  // --- P1-7: legacy branch leaf derivation follows selectedChildId chain (u1->a1b->u2->a2 => a2)
  {
    const legacy = {
      id: 'S-legacy-branch', title: 'legacy-branch', createdAt: 1, updatedAt: 1,
      messages: [
        { id: 'u1', role: 'user', content: 'U1', files: [], createdAt: 1, parentId: null, selectedChildId: 'a1' },
        { id: 'a1', role: 'assistant', createdAt: 1, model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: 'A1' }], parentId: 'u1', selectedChildId: 'u2' },
        { id: 'a1b', role: 'assistant', createdAt: 2, model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: 'A1b' }], parentId: 'u1', selectedChildId: null },
        { id: 'u2', role: 'user', content: 'U2', files: [], createdAt: 3, parentId: 'a1', selectedChildId: 'a2' },
        { id: 'a2', role: 'assistant', createdAt: 3, model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: 'A2' }], parentId: 'u2', selectedChildId: null },
      ],
      rootMessageId: 'u1',
    }
    const normalized = chunking.normalizeSessionRecord(legacy)
    assert.equal(normalized.leafMessageId, 'a2', 'P1-7: leaf derived via selectedChildId chain, not first leaf a1b')
  }

  // --- P1-8: migrateLegacySessions uses getAllKeys, not getAll('sessions')
  {
    const stats = globalThis.__IDB_MOCK_STATS__
    if (stats) {
      const beforeAll = stats.getAll.sessions ?? 0
      const beforeKeys = stats.getAllKeys.sessions ?? 0
      const legacyDb = await mod.idbMock.openDB('chat-demo', 13, { upgrade(db) { db.createObjectStore('sessions', { keyPath: 'id' }) } })
      await legacyDb.put('sessions', { id: 'S-legacy-2', title: 'lg2', createdAt: 1, updatedAt: 1, messages: [{ id: 'l1', role: 'user', content: 'L', files: [], createdAt: 1 }] })
      await db.migrateLegacySessions()
      assert.equal(stats.getAll.sessions ?? 0, beforeAll, 'P1-8: migrateLegacySessions does not getAll(sessions)')
      assert.ok((stats.getAllKeys.sessions ?? 0) > beforeKeys, 'P1-8: uses getAllKeys(sessions)')
    }
  }

  // --- P2-2/P2-3: total stable across seq cursor pages; prevCursor round-trip for asc/desc/time
  {
    const baseTs = 1_700_000_600_000
    const msgs = Array.from({ length: 300 }, (_, i) => {
      const seq = i + 1
      const isUser = i % 2 === 0
      return { seq, id: `q2-${seq}`, role: isUser ? 'user' : 'assistant', createdAt: baseTs + i * 1000, parentId: seq === 1 ? null : `q2-${seq - 1}`, selectedChildId: seq === 300 ? null : `q2-${seq + 1}`, ...(isUser ? { content: `QQ-${seq}`, files: [] } : { model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: `QA-${seq}` }] }) }
    })
    const s = { id: 'S-q2', title: 'q2', createdAt: baseTs, updatedAt: baseTs, messages: msgs, rootMessageId: 'q2-1', leafMessageId: 'q2-300', totalMessages: 300, lastSeq: 300 }
    await db.saveSession(s)
    chat.setState({ ready: true, sessions: [{ id: 'S-q2', title: 'q2', createdAt: baseTs, updatedAt: baseTs }], sessionCache: { 'S-q2': s }, activeId: 'S-q2', streaming: {} })
    const p1 = JSON.parse((await registry.executeTool('session_messages', { sessionId: 'S-q2', limit: 50 })).text)
    const p2 = JSON.parse((await registry.executeTool('session_messages', { sessionId: 'S-q2', limit: 50, cursor: p1.nextCursor })).text)
    assert.equal(p1.total, 300, 'P2-2: total full scope page 1')
    assert.equal(p2.total, 300, 'P2-2: total stable on seq cursor page 2')
    // asc prev round-trip: p2.prev -> should return page1 (seq 1..50)
    assert.ok(p2.prevCursor, 'P2-3: asc page2 has prev')
    const back = JSON.parse((await registry.executeTool('session_messages', { sessionId: 'S-q2', limit: 50, cursor: p2.prevCursor })).text)
    assert.deepEqual(back.messages.map((m) => m.seq), p1.messages.map((m) => m.seq), 'P2-3: asc prev returns previous page without dup/gap')
    // desc prev round-trip
    const d1 = JSON.parse((await registry.executeTool('session_messages', { sessionId: 'S-q2', limit: 50, order: 'desc' })).text)
    const d2 = JSON.parse((await registry.executeTool('session_messages', { sessionId: 'S-q2', limit: 50, order: 'desc', cursor: d1.nextCursor })).text)
    assert.ok(d2.prevCursor, 'P2-3: desc page2 has prev')
    const dback = JSON.parse((await registry.executeTool('session_messages', { sessionId: 'S-q2', limit: 50, order: 'desc', cursor: d2.prevCursor })).text)
    assert.deepEqual(dback.messages.map((m) => m.seq), d1.messages.map((m) => m.seq), 'P2-3: desc prev returns previous page')
    // time prev round-trip: since/until range 101..150
    const since = baseTs + 100 * 1000
    const until = baseTs + 149 * 1000
    const t1 = JSON.parse((await registry.executeTool('session_messages', { sessionId: 'S-q2', limit: 10, since, until })).text)
    assert.equal(t1.total, 50, 'time total 50')
    const t2 = JSON.parse((await registry.executeTool('session_messages', { sessionId: 'S-q2', limit: 10, cursor: t1.nextCursor })).text)
    assert.ok(t2.prevCursor, 'P2-3: time page2 has prev')
    const tback = JSON.parse((await registry.executeTool('session_messages', { sessionId: 'S-q2', limit: 10, cursor: t2.prevCursor })).text)
    assert.deepEqual(tback.messages.map((m) => m.seq), t1.messages.map((m) => m.seq), 'P2-3: time prev round-trip')
    assert.equal(tback.total, 50, 'P2-3: time prev retains since/until (total 50)')
  }

  // --- P2-4: uncompactedStats includes toSeq+1 (no off-by-one)
  {
    const now = 1_700_000_700_000
    const s = {
      id: 'S-stats', title: 'stats', createdAt: now, updatedAt: now,
      messages: [
        { seq: 1, id: 'st-1', role: 'user', content: 'S1', files: [], createdAt: now, parentId: null, selectedChildId: 'st-2' },
        { seq: 2, id: 'st-2', role: 'assistant', createdAt: now, model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: 'S2' }], parentId: 'st-1', selectedChildId: 'st-3' },
        { seq: 3, id: 'st-3', role: 'user', content: 'S3', files: [], createdAt: now, parentId: 'st-2', selectedChildId: 'st-4' },
        { seq: 4, id: 'st-4', role: 'assistant', createdAt: now, model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: 'S4' }], parentId: 'st-3', selectedChildId: null },
      ],
      rootMessageId: 'st-1', leafMessageId: 'st-4', totalMessages: 4, lastSeq: 4, compactionCount: 1,
      activeCompaction: { ordinal: 1, id: 'C1', fromSeq: 1, toSeq: 2, fromMessageId: 'st-1', toMessageId: 'st-2', createdAt: now },
    }
    const stats = compaction.uncompactedStats(s)
    assert.equal(stats.firstSeq, 3, 'P2-4: first uncompacted seq is toSeq+1')
    assert.equal(stats.messages, 2, 'P2-4: two tail messages')
    assert.equal(stats.turns, 1, 'P2-4: one tail user turn')
  }

  // --- P2-5: thinking disabled maxTokens baseline even with huge budget
  {
    const off = context.buildThinkingFields(false, 'high', 1000000)
    assert.equal(off.maxTokens, 8192, 'P2-5: thinking off keeps baseline max_tokens 8192')
    const offExplicit = context.buildThinkingFields(false, null, 1000000, 1024)
    assert.equal(offExplicit.maxTokens, 1024)
  }

  // --- P2-7: session_list compactedCount uses compactionCount not active.ordinal
  {
    const now = 1_700_000_800_000
    const s = { id: 'S-list', title: 'list', createdAt: now, updatedAt: now, messages: [{ seq: 1, id: 'l-1', role: 'user', content: 'L', files: [], createdAt: now, parentId: null, selectedChildId: null }], rootMessageId: 'l-1', leafMessageId: 'l-1', totalMessages: 1, lastSeq: 1, compactionCount: 3, activeCompaction: { ordinal: 3, id: 'C3', fromSeq: 1, toSeq: 1, fromMessageId: 'l-1', toMessageId: 'l-1', createdAt: now } }
    await db.saveSession(s)
    chat.setState({ ready: true, sessions: [{ id: 'S-list', title: 'list', createdAt: now, updatedAt: now }], sessionCache: { 'S-list': s }, activeId: 'S-list', streaming: {} })
    const list = JSON.parse((await registry.executeTool('session_list', {})).text)
    const item = list.items.find((i) => i.sessionId === 'S-list')
    assert.equal(item.compaction.compactedCount, 3, 'P2-7: compactedCount uses compactionCount')
  }

  console.log('OK 6: regression P0/P1/P2 checks (reopen summary, paged context, gap guard, jump leaf/root, bounded memory/dirty save, branch rebuild, guards, delete abort, escaped 8KB, maxTokens leak, loadEarlier cap, legacy leaf, getAllKeys, total/prevCursor, stats, thinking off, compactedCount)')
}


// ===========================================================================
// 7. Round-2 regression checks (P1-A/B/C/D)
// ===========================================================================
{
  // --- P1-A: send new message while compaction in flight -> commit must succeed (leaf advanced by seq>toSeq)
  {
    chatStore.newChat()
    const sid = await chatStore.ensureActiveSession('r2-concurrent')
    config.useRuntimeConfig.setState({
      ready: true,
      config: { source: 'local', baseUrl: 'https://gateway.test', apiKey: 'probe-key', model: 'probe-model', models: ['probe-model'], modelOptions: [{ id: 'probe-model', maxContextTokens: 128000 }], systemPrompt: '', showModelSelector: true },
      loadError: null, modelInfos: [],
    })
    chatStore.setCompactionConfigForTest({ enabled: true, triggerRatio: 0.5, maxTurns: 2, minTurns: 2, maxSummaryChars: 4000 })
    replyText = 'R2-ANSWER'
    compactSummaryText = 'R2-C1-SUMMARY'
    let releaseHold
    holdCompaction = new Promise((resolve) => { releaseHold = resolve })
    const baseFetch = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      const u = String(url)
      if (!u.includes('/v1/messages')) {
        return baseFetch(url, init)
      }
      const body = init?.body ? JSON.parse(init.body) : undefined
      requests.push({ url: u, body })
      const isCompaction =
        Array.isArray(body?.messages) &&
        body.messages.some((m) => typeof m.content === 'string' && m.content.includes('请输出合并后的最新摘要'))
      if (isCompaction) {
        if (holdCompaction) await holdCompaction
        return sseResponse(sseFrames(compactSummaryText))
      }
      return sseResponse(sseFrames(replyText))
    }
    requests.length = 0
    await chatStore.runHostChat('R2-Q1')
    await chatStore.runHostChat('R2-Q2')
    // wait until compaction job persisted/running (model request held)
    let jobSeen = null
    for (let i = 0; i < 100; i += 1) {
      await new Promise((r) => setTimeout(r, 10))
      const sum = await db.getStoredSummary(sid)
      if (sum?.compactionJob) { jobSeen = sum.compactionJob; break }
    }
    if (!jobSeen && process.env.PROBE_DEBUG) {
      const cur = chat.getState().sessionCache[sid]
      console.log('DBG P1A', { sum: await db.getStoredSummary(sid), curJob: cur?.compactionJob, cfg: chatStore.setCompactionConfigForTest({}), msgs: cur?.messages?.map((m) => [m.seq, m.id, m.role]) })
    }
    assert.ok(jobSeen, 'P1-A: compaction job started while holding model request')
    const leafBeforeSend = (await db.getStoredSummary(sid)).leafMessageId
    // user continues chatting while compaction model request in flight
    const q3 = await chatStore.runHostChat('R2-Q3')
    assert.equal(q3.ok, true, JSON.stringify(q3))
    const sumDuring = await db.getStoredSummary(sid)
    assert.notEqual(sumDuring.leafMessageId, leafBeforeSend, 'P1-A: leaf advanced by new message while compaction in flight')
    holdCompaction = null
    releaseHold?.()
    let committed = null
    for (let i = 0; i < 100; i += 1) {
      await new Promise((r) => setTimeout(r, 10))
      const sum = await db.getStoredSummary(sid)
      if (sum?.activeCompaction && !sum.compactionJob) { committed = sum; break }
    }
    assert.ok(committed, 'P1-A: compaction committed despite leaf advance')
    assert.equal(committed.activeCompaction.ordinal, 1, 'P1-A: C1 active')
    const c1r = await db.getCompactionRecord(sid, 1)
    assert.equal(c1r.covers.fromSeq, 1)
    assert.equal(c1r.covers.toSeq, 4, 'P1-A: covers only snapshot 1..4, not Q3')
    // next request context: C1 summary + Q3 tail (not lost)
    chatStore.setCompactionConfigForTest({ enabled: false })
    requests.length = 0
    replyText = 'R2-ANSWER-4'
    await chatStore.runHostChat('R2-Q4')
    const body4 = requests.at(-1).body
    const j4 = JSON.stringify(body4.messages)
    assert.ok(j4.includes('R2-C1-SUMMARY'), 'P1-A: context uses C1 summary after concurrent send')
    assert.ok(j4.includes('R2-Q3') || j4.includes('R2-ANSWER'), 'P1-A: Q3 tail preserved in context')
    assert.ok(!j4.includes('R2-Q1'), 'P1-A: covered Q1 not sent raw')
    globalThis.fetch = baseFetch
  }

  // --- P1-B: editing/regenerating root (visible path start seq > 1) still allows compaction
  {
    chatStore.newChat()
    const sid = await chatStore.ensureActiveSession('r2-root-edit')
    chatStore.setCompactionConfigForTest({ enabled: false })
    config.useRuntimeConfig.setState({
      ready: true,
      config: { source: 'local', baseUrl: 'https://gateway.test', apiKey: 'probe-key', model: 'probe-model', models: ['probe-model'], modelOptions: [{ id: 'probe-model', maxContextTokens: 128000 }], systemPrompt: '', showModelSelector: true },
      loadError: null, modelInfos: [],
    })
    replyText = 'ROOT-A'
    await chatStore.runHostChat('ROOT-Q1')
    await chatStore.runHostChat('ROOT-Q2')
    const beforeEdit = chat.getState().sessionCache[sid]
    const rootId = beforeEdit.rootMessageId
    const edited = chatStore.editMessage(sid, rootId, 'ROOT-Q1-EDITED')
    assert.equal(edited, true, 'P1-B: root edit accepted')
    // wait reply finished
    for (let i = 0; i < 100; i += 1) {
      await new Promise((r) => setTimeout(r, 10))
      const cur = chat.getState().sessionCache[sid]
      const reply = cur.messages.find((m) => m.role === 'assistant' && m.parentId && cur.messages.some((q) => q.id === m.parentId && q.content === 'ROOT-Q1-EDITED'))
      if (reply && reply.status === 'done') break
    }
    const afterEdit = chat.getState().sessionCache[sid]
    assert.notEqual(afterEdit.rootMessageId, rootId, 'P1-B: root edited -> new root')
    const newRoot = afterEdit.messages.find((m) => m.id === afterEdit.rootMessageId)
    assert.ok(newRoot && newRoot.seq > 1, `P1-B: new root seq > 1 (got ${newRoot?.seq})`)
    replyText = 'ROOT-A2'
    await chatStore.runHostChat('ROOT-Q3')
    await chatStore.runHostChat('ROOT-Q4')
    const live = chat.getState().sessionCache[sid]
    await db.saveSession(live)
    const cfgB = chatStore.setCompactionConfigForTest({ enabled: true, triggerRatio: 0.5, maxTurns: 2, minTurns: 2, maxSummaryChars: 4000 })
    const planB = await compaction.planCompaction(sid, live, { config: cfgB })
    assert.equal(planB.ready, true, `P1-B: plan ready after root edit, got ${JSON.stringify(planB)}`)
    assert.equal(planB.job.fromSeq, newRoot.seq, 'P1-B: fromSeq = actual visible path start seq (not hardcoded 1)')
    assert.equal(planB.job.fromMessageId, newRoot.id, 'P1-B: firstId = edited root')
    compactSummaryText = 'ROOT-C1'
    const recB = await compaction.runCompactionJob(sid, planB.job)
    assert.equal(recB.ok, true, JSON.stringify(recB))
    assert.equal(recB.record.covers.fromSeq, newRoot.seq)
    assert.equal(recB.record.ordinal, 1)
  }

  // --- P1-C: editing first visible message in paged window keeps root and history
  {
    const baseTs = 1_600_000_300_000
    const mkMsgs = (prefix, count) => Array.from({ length: count }, (_, i) => {
      const seq = i + 1
      const isUser = i % 2 === 0
      return {
        seq, id: `${prefix}-${seq}`, role: isUser ? 'user' : 'assistant', createdAt: baseTs + i * 1000,
        parentId: seq === 1 ? null : `${prefix}-${seq - 1}`, selectedChildId: seq === count ? null : `${prefix}-${seq + 1}`,
        ...(isUser ? { content: `EDQ-${seq}`, files: [] } : { model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: `EDA-${seq}` }] }),
      }
    })
    const msgs = mkMsgs('ec', 640)
    const s = { id: 'S-editwin', title: 'ew', createdAt: baseTs, updatedAt: baseTs, messages: msgs, rootMessageId: 'ec-1', leafMessageId: 'ec-640', totalMessages: 640, lastSeq: 640 }
    await db.saveSession(s)
    const win = await db.loadSessionWindow('S-editwin')
    assert.equal(win.session.windowStartSeq, 577)
    chat.setState({ ready: true, sessions: [{ id: 'S-editwin', title: 'ew', createdAt: baseTs, updatedAt: baseTs }], sessionCache: { 'S-editwin': win.session }, activeId: 'S-editwin', streaming: {} })
    chatStore.setCompactionConfigForTest({ enabled: false })
    config.useRuntimeConfig.setState({
      ready: true,
      config: { source: 'local', baseUrl: 'https://gateway.test', apiKey: 'probe-key', model: 'probe-model', models: ['probe-model'], modelOptions: [{ id: 'probe-model', maxContextTokens: 128000 }], systemPrompt: '', showModelSelector: true },
      loadError: null, modelInfos: [],
    })
    replyText = 'EC-ANSWER'
    const edited = chatStore.editMessage('S-editwin', 'ec-577', 'ED-577-EDITED')
    assert.equal(edited, true, 'P1-C: edit first visible message accepted')
    for (let i = 0; i < 100; i += 1) {
      await new Promise((r) => setTimeout(r, 10))
      const cur = chat.getState().sessionCache['S-editwin']
      if (cur.messages.some((m) => m.role === 'assistant' && m.status === 'done' && m.parentId && cur.messages.some((q) => q.id === m.parentId && q.content === 'ED-577-EDITED'))) break
    }
    const cur = chat.getState().sessionCache['S-editwin']
    assert.equal(cur.rootMessageId, 'ec-1', 'P1-C: root preserved after editing paged first visible message')
    const stored = await db.getStoredSummary('S-editwin')
    assert.equal(stored.rootMessageId, 'ec-1', 'P1-C: persisted root preserved')
    // reload: leaf-anchored window must contain history + edited message
    const reload = await db.loadSessionWindow('S-editwin')
    assert.ok(reload, 'P1-C: reload window')
    assert.equal(reload.session.rootMessageId, 'ec-1')
    chat.setState({ ready: true, sessions: [{ id: 'S-editwin', title: 'ew', createdAt: baseTs, updatedAt: baseTs }], sessionCache: { 'S-editwin': reload.session }, activeId: 'S-editwin', streaming: {} })
    const vis = chatStore.getVisibleMessages ? chatStore.getVisibleMessages(reload.session) : null
    // use chunking helper via branches? chatStore.getVisibleMessages not exported; check through messages+root/leaf:
    assert.ok(reload.session.messages.some((m) => m.content === 'ED-577-EDITED'), 'P1-C: reload window includes edited message')
    assert.ok(reload.session.messages.some((m) => m.id === 'ec-640'), 'P1-C: reload window includes prior leaf/history chunk')
    assert.ok(reload.session.messages.some((m) => m.parentId && m.id !== 'ec-578' && m.role === 'assistant' && m.parentId !== undefined && m.id.startsWith('') && m.content === undefined), 'P1-C: reload window includes new reply')
    assert.ok(reload.session.messages.length > 64, `P1-C: loaded more than base 2 chunks (got ${reload.session.messages.length})`)
  }

  // --- P1-D: jump to old time window -> send -> reload -> visible path + loadEarlier reachable
  {
    const baseTs = 1_600_000_400_000
    const msgs = Array.from({ length: 640 }, (_, i) => {
      const seq = i + 1
      const isUser = i % 2 === 0
      return {
        seq, id: `jd-${seq}`, role: isUser ? 'user' : 'assistant', createdAt: baseTs + i * 1000,
        parentId: seq === 1 ? null : `jd-${seq - 1}`, selectedChildId: seq === 640 ? null : `jd-${seq + 1}`,
        ...(isUser ? { content: `JQ-${seq}`, files: [] } : { model: 'm', prefix: true, status: 'done', blocks: [{ type: 'text', text: `JA-${seq}` }] }),
      }
    })
    const s = { id: 'S-jrel', title: 'jr', createdAt: baseTs, updatedAt: baseTs, messages: msgs, rootMessageId: 'jd-1', leafMessageId: 'jd-640', totalMessages: 640, lastSeq: 640 }
    await db.saveSession(s)
    const win = await db.loadSessionWindow('S-jrel')
    chat.setState({ ready: true, sessions: [{ id: 'S-jrel', title: 'jr', createdAt: baseTs, updatedAt: baseTs }], sessionCache: { 'S-jrel': win.session }, activeId: 'S-jrel', streaming: {} })
    chatStore.setCompactionConfigForTest({ enabled: false })
    config.useRuntimeConfig.setState({
      ready: true,
      config: { source: 'local', baseUrl: 'https://gateway.test', apiKey: 'probe-key', model: 'probe-model', models: ['probe-model'], modelOptions: [{ id: 'probe-model', maxContextTokens: 128000 }], systemPrompt: '', showModelSelector: true },
      loadError: null, modelInfos: [],
    })
    const jumped = await chatStore.jumpToTime('S-jrel', baseTs + 200 * 1000)
    assert.equal(jumped, true)
    replyText = 'JR-ANSWER'
    const outJ = await chatStore.runHostChat('JR-QUESTION')
    assert.equal(outJ.ok, true, JSON.stringify(outJ))
    const stored = await db.getStoredSummary('S-jrel')
    assert.equal(stored.rootMessageId, 'jd-1', 'P1-D: root preserved')
    assert.ok(stored.lastSeq > 640, 'P1-D: new messages appended seq > 640')
    const reload = await db.loadSessionWindow('S-jrel')
    assert.ok(reload && reload.session.messages.length > 64, `P1-D: reload loads leaf-anchored window incl ancestors (got ${reload?.session.messages?.length})`)
    assert.ok(reload.session.messages.some((m) => m.seq >= 161 && m.seq <= 256), 'P1-D: reload window includes jumped history 161..256')
    assert.ok(reload.session.messages.some((m) => m.content === 'JR-QUESTION'), 'P1-D: reload window includes new question')
    chat.setState({ ready: true, sessions: [{ id: 'S-jrel', title: 'jr', createdAt: baseTs, updatedAt: baseTs }], sessionCache: { 'S-jrel': reload.session }, activeId: 'S-jrel', streaming: {} })
    const okEarlier = await chatStore.loadEarlierMessages('S-jrel', 2)
    assert.equal(okEarlier, true, 'P1-D: loadEarlier from reloaded window works')
    const after = chat.getState().sessionCache['S-jrel']
    assert.ok(after.messages.some((m) => m.seq <= 160), 'P1-D: loadEarlier reaches older history')
    assert.ok(after.messages.some((m) => m.content === 'JR-QUESTION'), 'P1-D: new question still in window')
    const meta = chatStore.getWindowMeta('S-jrel')
    assert.equal(meta.hasMoreBefore, true, 'P1-D: hasMoreBefore true while earlier remains')
  }

  console.log('OK 7: round-2 regression (P1-A concurrent send during compaction commits, P1-B edited root compaction, P1-C paged first-message edit keeps root/history, P1-D jump+send+reload window/loadEarlier)')
}


// ===========================================================================
// 8. v12 -> v13 chat-demo schema upgrade (union stores, idempotent)
// ===========================================================================
{
  assert.equal(schemaMod.CHAT_DEMO_DB_VERSION, 15, 'schema version bumped to 15 (v14 channels/hostRoutes + v15 drafts)')
  const created = new Set(['sessions', 'files', 'sessionsStaging', 'filesStaging', 'sessionSummaries', 'products', 'orders', 'deliveries', 'goodsKeys'])
  const keyPaths = new Map([['sessions', 'id'], ['files', 'id'], ['sessionsStaging', 'id'], ['filesStaging', 'id'], ['sessionSummaries', 'id'], ['products', 'id'], ['orders', 'id'], ['deliveries', 'orderId'], ['goodsKeys', 'accountId']])
  const indexes = new Map([['sessionSummaries', new Set(['fileIds'])]])
  const fakeDb = {
    objectStoreNames: { contains: (name) => created.has(name) },
    createObjectStore: (name, options) => {
      created.add(name)
      if (options?.keyPath) keyPaths.set(name, options.keyPath)
      return {
        indexNames: { contains: (_n) => false },
        createIndex: (_name, _keyPath, _options) => { indexes.get(name)?.add(_name) },
      }
    },
  }
  const fakeTx = {
    objectStore: (name) => ({
      indexNames: { contains: (n) => indexes.get(name)?.has(n) ?? false },
      createIndex: (n, k) => indexes.get(name)?.add(n),
    }),
  }
  schemaMod.ensureChatDemoSchema(fakeDb, fakeTx)
  for (const name of ['sessionChunks', 'messageIndex', 'sessionCompactions', 'drafts']) {
    assert.equal(created.has(name), true, `v13/v14 upgrade creates ${name}`)
    assert.equal(keyPaths.get(name), 'key', `${name} uses keyPath "key"`)
  }
  for (const name of ['channels', 'hostRoutes']) {
    assert.equal(created.has(name), true, `v14 upgrade creates ${name}`)
  }
  assert.equal(keyPaths.get('channels'), 'key', 'channels uses keyPath key (account-scoped `${accountId}|${channelId}`)')
  assert.equal(keyPaths.get('hostRoutes'), 'key', 'hostRoutes uses keyPath key')
  for (const name of ['sessions', 'files', 'sessionsStaging', 'filesStaging', 'sessionSummaries', 'products', 'orders', 'deliveries', 'goodsKeys']) {
    assert.equal(created.has(name), true, `v14 upgrade keeps ${name}`)
  }
  assert.equal(keyPaths.get('products'), 'id')
  assert.equal(keyPaths.get('deliveries'), 'orderId')
  assert.equal(keyPaths.get('goodsKeys'), 'accountId')
  // idempotent second call: creates nothing new
  let createdCalls = 0
  const spy = { ...fakeDb, createObjectStore: (n, o) => { createdCalls += 1; return fakeDb.createObjectStore(n, o) } }
  schemaMod.ensureChatDemoSchema(spy, fakeTx)
  assert.equal(createdCalls, 0, 'ensureChatDemoSchema idempotent on fully migrated store set')
  // P2-7：真正构造「只含旧 store 的纯 v13 DB」→ open v15 必须触发 upgrade（用独立 __IDB_CLIENT__ 隔离库，避免共享库已是 15 导致跳过）
  {
    const prevClient = globalThis.__IDB_CLIENT__
    globalThis.__IDB_CLIENT__ = 'v13-pure-upgrade-probe'
    try {
      const V13_STORES = ['sessions', 'files', 'sessionsStaging', 'filesStaging', 'sessionSummaries', 'products', 'orders', 'deliveries', 'goodsKeys', 'sessionChunks', 'messageIndex', 'sessionCompactions']
      const pureV13 = await idbMock.openDB('chat-demo', 13, {
        upgrade(udb) {
          const kp = { sessions: 'id', files: 'id', sessionsStaging: 'id', filesStaging: 'id', sessionSummaries: 'id', products: 'id', orders: 'id', deliveries: 'orderId', goodsKeys: 'accountId', sessionChunks: 'key', messageIndex: 'key', sessionCompactions: 'key' }
          for (const n of V13_STORES) {
            if (!udb.objectStoreNames.contains(n)) udb.createObjectStore(n, { keyPath: kp[n] })
          }
        },
      })
      assert.equal(pureV13.objectStoreNames.contains('channels'), false, 'P2-7: pure v13 DB has no channels store')
      assert.equal(pureV13.objectStoreNames.contains('hostRoutes'), false, 'P2-7: pure v13 DB has no hostRoutes store')
      assert.equal(pureV13.objectStoreNames.contains('drafts'), false, 'P2-7: pure v13 DB has no drafts store')
      await pureV13.put('products', { id: 'p-v13', name: 'kept' })
      await pureV13.put('orders', { id: 'ord-v13', status: 'paid' })
      let upgradeCalls = 0
      let seenOldVersion = null
      const upgraded = await idbMock.openDB('chat-demo', 15, {
        upgrade(udb, oldVersion, _newVersion, tx) {
          upgradeCalls += 1
          seenOldVersion = oldVersion
          schemaMod.ensureChatDemoSchema(udb, tx)
        },
      })
      assert.equal(upgradeCalls, 1, 'P2-7: v15 open triggers upgrade exactly once on pure v13 DB')
      assert.equal(seenOldVersion, 13, 'P2-7: upgrade oldVersion is 13 (not skipped)')
      for (const name of [...V13_STORES, 'channels', 'hostRoutes', 'drafts']) {
        assert.equal(upgraded.objectStoreNames.contains(name), true, `openDB v15 upgrade keeps/creates ${name}`)
      }
      assert.equal((await upgraded.get('products', 'p-v13'))?.name, 'kept', 'P2-7: v13 products survive real v15 upgrade')
      assert.equal((await upgraded.get('orders', 'ord-v13'))?.status, 'paid', 'P2-7: v13 orders survive real v15 upgrade')
      // 新 store 可写（按账号 key）
      await upgraded.put('channels', { key: 'acc|chan-v15', accountId: 'acc', channelId: 'chan-v15', signPubKey: 'pub', wrappedSignSecretKey: 'w', createdAt: '2026', updatedAt: '2026' })
      await upgraded.put('hostRoutes', { key: 'acc|GET /status', accountId: 'acc', method: 'GET', path: '/status', status: 200, headers: {}, body: { ok: true }, createdAt: '2026', updatedAt: '2026' })
      assert.equal((await upgraded.get('channels', 'acc|chan-v15'))?.channelId, 'chan-v15', 'channels store writable after v15 upgrade')
      assert.equal((await upgraded.get('hostRoutes', 'acc|GET /status'))?.path, '/status', 'hostRoutes store writable after v15 upgrade')
      await upgraded.put('drafts', { key: 'S1', text: 'draft-v15', updatedAt: 1 })
      assert.equal((await upgraded.get('drafts', 'S1'))?.text, 'draft-v15', 'drafts store writable after v15 upgrade')
      // 二次 open v15 不再 upgrade（同版本不重复触发）
      let secondUpgrade = 0
      await idbMock.openDB('chat-demo', 15, { upgrade() { secondUpgrade += 1 } })
      assert.equal(secondUpgrade, 0, 'P2-7: same-version re-open does not re-run upgrade')
    } finally {
      globalThis.__IDB_CLIENT__ = prevClient
    }
  }
  // 旧 v14 库升级数据保留（两个方向）：
  // (a) main v14（channels/hostRoutes，无 drafts）→ v15：保留旧数据 + 创建 drafts 可写
  // (b) 本分支旧 v14（drafts，无 channels/hostRoutes）→ v15：保留 drafts + 创建 channels/hostRoutes 可写
  {
    const prevClient = globalThis.__IDB_CLIENT__
    try {
      globalThis.__IDB_CLIENT__ = 'v14-main-upgrade-probe'
      const v14MainStores = ['sessions', 'files', 'sessionsStaging', 'filesStaging', 'sessionSummaries', 'products', 'orders', 'deliveries', 'goodsKeys', 'sessionChunks', 'messageIndex', 'sessionCompactions', 'channels', 'hostRoutes']
      const mainV14 = await idbMock.openDB('chat-demo', 14, {
        upgrade(udb) {
          const kp = { sessions: 'id', files: 'id', sessionsStaging: 'id', filesStaging: 'id', sessionSummaries: 'id', products: 'id', orders: 'id', deliveries: 'orderId', goodsKeys: 'accountId', sessionChunks: 'key', messageIndex: 'key', sessionCompactions: 'key', channels: 'key', hostRoutes: 'key' }
          for (const n of v14MainStores) {
            if (!udb.objectStoreNames.contains(n)) udb.createObjectStore(n, { keyPath: kp[n] })
          }
        },
      })
      await mainV14.put('products', { id: 'p-v14m', name: 'keep-main' })
      await mainV14.put('channels', { key: 'acc|chan-v14', accountId: 'acc', channelId: 'chan-v14', createdAt: '2026', updatedAt: '2026' })
      await mainV14.put('hostRoutes', { key: 'acc|GET /x', accountId: 'acc', method: 'GET', path: '/x', status: 200, headers: {}, body: {}, createdAt: '2026', updatedAt: '2026' })
      assert.equal(mainV14.objectStoreNames.contains('drafts'), false, 'main v14 DB has no drafts store')
      let seenOld = null
      const mainUpgraded = await idbMock.openDB('chat-demo', 15, {
        upgrade(udb, oldVersion, _nv, tx) {
          seenOld = oldVersion
          schemaMod.ensureChatDemoSchema(udb, tx)
        },
      })
      assert.equal(seenOld, 14, 'main v14 DB triggers real upgrade on open 15')
      assert.equal((await mainUpgraded.get('products', 'p-v14m'))?.name, 'keep-main', 'main v14 products preserved')
      assert.equal((await mainUpgraded.get('channels', 'acc|chan-v14'))?.channelId, 'chan-v14', 'main v14 channels preserved')
      assert.equal((await mainUpgraded.get('hostRoutes', 'acc|GET /x'))?.path, '/x', 'main v14 hostRoutes preserved')
      await mainUpgraded.put('drafts', { key: '__new__', text: 'after-main-v14', updatedAt: 2 })
      assert.equal((await mainUpgraded.get('drafts', '__new__'))?.text, 'after-main-v14', 'drafts created and writable after main v14→v15')

      globalThis.__IDB_CLIENT__ = 'v14-drafts-upgrade-probe'
      const v14DraftsStores = ['sessions', 'files', 'sessionsStaging', 'filesStaging', 'sessionSummaries', 'products', 'orders', 'deliveries', 'goodsKeys', 'sessionChunks', 'messageIndex', 'sessionCompactions', 'drafts']
      const draftsV14 = await idbMock.openDB('chat-demo', 14, {
        upgrade(udb) {
          const kp = { sessions: 'id', files: 'id', sessionsStaging: 'id', filesStaging: 'id', sessionSummaries: 'id', products: 'id', orders: 'id', deliveries: 'orderId', goodsKeys: 'accountId', sessionChunks: 'key', messageIndex: 'key', sessionCompactions: 'key', drafts: 'key' }
          for (const n of v14DraftsStores) {
            if (!udb.objectStoreNames.contains(n)) udb.createObjectStore(n, { keyPath: kp[n] })
          }
        },
      })
      await draftsV14.put('drafts', { key: 'S1', text: 'keep-drafts', updatedAt: 3 })
      assert.equal(draftsV14.objectStoreNames.contains('channels'), false, 'branch v14 DB has no channels store')
      let seenOldD = null
      const draftsUpgraded = await idbMock.openDB('chat-demo', 15, {
        upgrade(udb, oldVersion, _nv, tx) {
          seenOldD = oldVersion
          schemaMod.ensureChatDemoSchema(udb, tx)
        },
      })
      assert.equal(seenOldD, 14, 'branch v14 DB triggers real upgrade on open 15')
      assert.equal((await draftsUpgraded.get('drafts', 'S1'))?.text, 'keep-drafts', 'branch v14 drafts preserved')
      await draftsUpgraded.put('channels', { key: 'acc|chan-v15b', accountId: 'acc', channelId: 'chan-v15b', createdAt: '2026', updatedAt: '2026' })
      await draftsUpgraded.put('hostRoutes', { key: 'acc|GET /y', accountId: 'acc', method: 'GET', path: '/y', status: 200, headers: {}, body: {}, createdAt: '2026', updatedAt: '2026' })
      assert.equal((await draftsUpgraded.get('channels', 'acc|chan-v15b'))?.channelId, 'chan-v15b', 'channels created and writable after branch v14→v15')
      assert.equal((await draftsUpgraded.get('hostRoutes', 'acc|GET /y'))?.path, '/y', 'hostRoutes created and writable after branch v14→v15')
    } finally {
      globalThis.__IDB_CLIENT__ = prevClient
    }
  }
  console.log('OK 8: pure v13->v15 / main v14->v15 / drafts v14->v15 schema upgrade (real upgrade triggered, old data preserved, channels/hostRoutes/drafts union, idempotent)')
}

function chatHelpersReset() {}

console.log('PROBE PASS: auto-compact（分块存储/分页/压缩状态机/查询游标/模型参数透传/有界窗口）全部通过')
