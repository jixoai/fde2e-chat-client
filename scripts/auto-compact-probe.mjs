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
const { chatStore, db, idbMock, hive, context, reply, sessionQuery, compaction, registry, sessionTools, config, chunking, settings } = mod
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
  const plan = compaction.planCompaction(seed, { config: cfg, maxContextTokens: 128000 })
  assert.equal(plan.ready, true, JSON.stringify(plan))
  assert.equal(plan.job.fromSeq, 1)
  assert.equal(plan.job.toSeq, 6)
  assert.equal(plan.job.baseOrdinal, 0)
  assert.equal(plan.job.turnTo, 3)
  // Verification: plan does NOT trigger when below threshold
  const small = { ...seed, messages: seed.messages.slice(0, 2), totalMessages: 2, lastSeq: 2, leafMessageId: 'a1' }
  assert.equal(compaction.planCompaction(small, { config: cfg }).ready, false, 'below threshold')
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
  const all12 = [...seed.messages, ...tailHistory, ...extra].slice(0, 12)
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
  const plan2 = compaction.planCompaction(session12, { config: cfg })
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
  const planFail = compaction.planCompaction(failSession, { config: cfg })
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
  assert.deepEqual(enabled.thinking, { type: 'enabled', budget_tokens: 4096 })
  assert.deepEqual(enabled.output_config, { effort: 'high' })
  assert.equal(enabled.maxTokens, 8192, 'max(8192, 4096+4096)=8192')
  const bigBudget = context.buildThinkingFields(true, null, 16384)
  assert.equal(bigBudget.maxTokens, 20480, '16384+4096=20480 > budget')
  assert.equal(bigBudget.thinking.budget_tokens, 16384)
  assert.equal(bigBudget.output_config, undefined)
  const disabled = context.buildThinkingFields(false, 'high', 4096)
  assert.deepEqual(disabled.thinking, { type: 'disabled' })
  assert.equal(disabled.output_config, undefined)
  assert.equal(disabled.maxTokens, 8192)
  // explicit maxTokens smaller than budget -> budget omitted, thinking enabled
  const small = context.buildThinkingFields(true, null, 8192, 2048)
  assert.deepEqual(small.thinking, { type: 'enabled' })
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

function chatHelpersReset() {}

console.log('PROBE PASS: auto-compact（分块存储/分页/压缩状态机/查询游标/模型参数透传/有界窗口）全部通过')
