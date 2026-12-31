/**
 * Probe-only in-memory replacement for src/services/chat/db.ts.
 * Implements the分块存储/压缩/游标查询 API surface in memory (same semantics as IndexedDB version)
 * so chat store persistence, compaction and session query tools work in Node probes.
 */
import type {
  ActiveCompactionRef,
  CompactionJob,
  CompactionRecord,
  Message,
  Session,
  SessionSummary,
  SequencedMessage,
} from '../src/services/chat/types.js'
import { toSessionSummary } from '../src/services/chat/types.js'
import { CHUNK_SIZE, MAX_WINDOW_CHUNKS, chunkIndexForSeq, normalizeSessionRecord } from '../src/services/chat/chunking.js'

export type StoredFile = { id: string; blob: Blob }
export type StoredMessage = Message & { seq: number }
export type SessionChunk = {
  key: string
  sessionId: string
  index: number
  messages: StoredMessage[]
  firstCreatedAt: number
  lastCreatedAt: number
}
export type MessageIndexEntry = {
  key: string
  sessionId: string
  messageId: string
  seq: number
  chunkIndex: number
  offset: number
}
export type StoredCompactionRecord = CompactionRecord & { key: string }
export type StoredSessionSummary = SessionSummary & {
  fileIds: string[]
  rootMessageId: string | null
  leafMessageId: string | null
  lastSeq: number
  totalMessages: number
  chunkCount: number
  activeCompaction?: ActiveCompactionRef
  compactionJob?: CompactionJob
  compactionCount: number
}

const sessions = new Map<string, Session>()
const summaries = new Map<string, StoredSessionSummary>()
const files = new Map<string, StoredFile>()
const chunks = new Map<string, SessionChunk>()
const index = new Map<string, MessageIndexEntry>()
const compactions = new Map<string, StoredCompactionRecord>()

const ck = (sessionId: string, i: number) => `${sessionId}\u0000${i}`
const mk = (sessionId: string, messageId: string) => `${sessionId}\u0000${messageId}`
const compKey = (sessionId: string, ordinal: number) => `${sessionId}\u0000${ordinal}`

const fileIdsOf = (messages: Message[]): string[] => [
  ...new Set(
    messages.flatMap((m) => (m.role === 'user' ? m.files.map((f) => f.id) : []))
  ),
]

const writeDoc = (doc: Session, chunkStore: Map<string, SessionChunk>, indexStore: Map<string, MessageIndexEntry>): StoredSessionSummary => {
  const normalized = normalizeSessionRecord(doc)
  const messages = normalized.messages as StoredMessage[]
  const groups = new Map<number, StoredMessage[]>()
  for (const message of messages) {
    const ci = chunkIndexForSeq(message.seq)
    const list = groups.get(ci) ?? []
    list.push(message)
    groups.set(ci, list)
  }
  for (const [ci, list] of groups) {
    list.sort((a, b) => a.seq - b.seq)
    const times = list.map((m) => m.createdAt)
    chunkStore.set(ck(normalized.id, ci), {
      key: ck(normalized.id, ci),
      sessionId: normalized.id,
      index: ci,
      messages: list,
      firstCreatedAt: Math.min(...times),
      lastCreatedAt: Math.max(...times),
    })
    list.forEach((message, offset) => {
      indexStore.set(mk(normalized.id, message.id), {
        key: mk(normalized.id, message.id),
        sessionId: normalized.id,
        messageId: message.id,
        seq: message.seq,
        chunkIndex: ci,
        offset,
      })
    })
  }
  const lastSeq = normalized.lastSeq ?? messages.at(-1)?.seq ?? 0
  return {
    ...toSessionSummary(normalized),
    fileIds: fileIdsOf(messages),
    rootMessageId: normalized.rootMessageId ?? null,
    leafMessageId: normalized.leafMessageId ?? null,
    lastSeq,
    totalMessages: normalized.totalMessages ?? messages.length,
    chunkCount: Math.ceil(lastSeq / CHUNK_SIZE),
    ...(normalized.activeCompaction ? { activeCompaction: normalized.activeCompaction } : {}),
    ...(normalized.compactionJob ? { compactionJob: normalized.compactionJob } : {}),
    compactionCount: normalized.compactionCount ?? 0,
  }
}

export const getStoredSummary = async (sessionId: string): Promise<StoredSessionSummary | undefined> =>
  summaries.get(sessionId)
export const getChunk = async (sessionId: string, chunkIndex: number): Promise<SessionChunk | undefined> =>
  chunks.get(ck(sessionId, chunkIndex))
export const getMessageIndexEntry = async (
  sessionId: string,
  messageId: string
): Promise<MessageIndexEntry | undefined> => index.get(mk(sessionId, messageId))

export const migrateLegacySessions = async (): Promise<number> => 0

export const loadSessionSummaries = async (): Promise<SessionSummary[]> =>
  [...summaries.values()].map(toSessionSummary)

export const loadSession = async (id: string): Promise<Session | undefined> => {
  const summary = summaries.get(id)
  if (!summary) {
    return sessions.get(id)
  }
  const messages: StoredMessage[] = []
  for (let i = 0; i < summary.chunkCount; i += 1) {
    const chunk = chunks.get(ck(id, i))
    if (chunk) {
      messages.push(...chunk.messages)
    }
  }
  messages.sort((a, b) => a.seq - b.seq)
  return {
    id: summary.id,
    title: summary.title,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    messages,
    rootMessageId: summary.rootMessageId,
    leafMessageId: summary.leafMessageId,
    windowStartSeq: messages[0]?.seq ?? 1,
    totalMessages: summary.totalMessages,
    lastSeq: summary.lastSeq,
    ...(summary.activeCompaction ? { activeCompaction: summary.activeCompaction } : {}),
    ...(summary.compactionJob ? { compactionJob: summary.compactionJob } : {}),
    compactionCount: summary.compactionCount,
  }
}

export type SessionWindow = {
  session: Session
  windowStartSeq: number
  hasMoreBefore: boolean
}

const rangeMessages = (sessionId: string, startChunk: number, endChunk: number): StoredMessage[] => {
  const out: StoredMessage[] = []
  for (let ci = startChunk; ci <= endChunk; ci += 1) {
    const chunk = chunks.get(ck(sessionId, ci))
    if (chunk) {
      out.push(...chunk.messages)
    }
  }
  return out.sort((a, b) => a.seq - b.seq)
}

const windowSession = (summary: StoredSessionSummary, messages: StoredMessage[], hasMoreBefore: boolean): SessionWindow => ({
  session: {
    id: summary.id,
    title: summary.title,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    messages,
    rootMessageId: summary.rootMessageId,
    leafMessageId: summary.leafMessageId,
    windowStartSeq: messages[0]?.seq ?? 1,
    totalMessages: summary.totalMessages,
    lastSeq: summary.lastSeq,
    ...(summary.activeCompaction ? { activeCompaction: summary.activeCompaction } : {}),
    ...(summary.compactionJob ? { compactionJob: summary.compactionJob } : {}),
    compactionCount: summary.compactionCount,
  },
  windowStartSeq: messages[0]?.seq ?? 1,
  hasMoreBefore,
})

export const loadSessionWindow = async (
  id: string,
  options: { chunkLimit?: number } = {}
): Promise<SessionWindow | undefined> => {
  let summary = summaries.get(id)
  if (!summary) {
    const legacy = sessions.get(id)
    if (!legacy) {
      return undefined
    }
    summary = writeDoc(legacy, chunks, index)
    summaries.set(id, summary)
    sessions.delete(id)
  }
  const limit = Math.max(1, Math.floor(options.chunkLimit ?? 2))
  const chunkCount = summary.chunkCount
  if (chunkCount === 0) {
    return windowSession(summary, [], false)
  }
  let anchorChunk = chunkCount - 1
  if (summary.leafMessageId) {
    const entry = index.get(mk(id, summary.leafMessageId))
    if (entry && entry.chunkIndex >= 0 && entry.chunkIndex < chunkCount) {
      anchorChunk = entry.chunkIndex
    }
  }
  const baseStart = Math.max(0, anchorChunk - limit + 1)
  const chunkIndexes = new Set<number>()
  for (let ci = baseStart; ci <= anchorChunk; ci += 1) chunkIndexes.add(ci)
  const loaded = new Map<string, { message: StoredMessage; chunkIndex: number }>()
  const loadChunkInto = (ci: number) => {
    const chunk = chunks.get(ck(id, ci))
    if (!chunk) return
    for (const message of chunk.messages) loaded.set(message.id, { message, chunkIndex: ci })
  }
  for (const ci of [...chunkIndexes].sort((a, b) => a - b)) loadChunkInto(ci)
  if (summary.leafMessageId) {
    const visitedChunks = new Set<number>()
    let extraChunks = 0
    const maxExtra = limit + 1
    let cursor: string | null | undefined = summary.leafMessageId
    const seen = new Set<string>()
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor)
      const record = loaded.get(cursor)
      let message: StoredMessage | undefined = record?.message
      if (record) {
        visitedChunks.add(record.chunkIndex)
      } else {
        const entry = index.get(mk(id, cursor))
        if (!entry) break
        const chunk = chunks.get(ck(id, entry.chunkIndex))
        message = chunk?.messages.find((item) => item.id === cursor)
        if (!message) break
        visitedChunks.add(entry.chunkIndex)
      }
      if (!message) break
      const parentId = message.parentId ?? null
      if (!parentId) break
      if (loaded.has(parentId)) {
        cursor = parentId
        continue
      }
      const parentEntry = index.get(mk(id, parentId))
      if (!parentEntry) break
      const parentChunk = parentEntry.chunkIndex
      if (chunkIndexes.has(parentChunk)) break
      if (parentChunk === baseStart - 1 && visitedChunks.has(baseStart)) break
      const canAddExtra =
        (parentChunk < baseStart || parentChunk > anchorChunk) &&
        extraChunks < maxExtra &&
        chunkIndexes.size < MAX_WINDOW_CHUNKS
      if (!canAddExtra) break
      if (!chunks.get(ck(id, parentChunk))) break
      chunkIndexes.add(parentChunk)
      extraChunks += 1
      loadChunkInto(parentChunk)
      cursor = parentId
    }
  }
  const sortedChunks = [...chunkIndexes]
    .filter((ci) => ci >= 0 && ci < chunkCount)
    .sort((a, b) => a - b)
  const messages: StoredMessage[] = []
  for (const ci of sortedChunks) {
    const chunk = chunks.get(ck(id, ci))
    if (chunk) messages.push(...chunk.messages)
  }
  messages.sort((a, b) => a.seq - b.seq)
  const startChunk = sortedChunks[0] ?? 0
  return windowSession(summary, messages, startChunk > 0)
}

export const loadMessagesBefore = async (sessionId: string, beforeSeq: number, maxChunks = 2) => {
  const summary = summaries.get(sessionId)
  if (!summary) {
    return { messages: [], hasMoreBefore: false, windowStartSeq: beforeSeq }
  }
  const startWindowChunk = chunkIndexForSeq(Math.max(1, beforeSeq))
  const endChunk = startWindowChunk - 1
  if (endChunk < 0) {
    return { messages: [], hasMoreBefore: false, windowStartSeq: beforeSeq }
  }
  const startChunk = Math.max(0, endChunk - Math.max(1, maxChunks) + 1)
  const messages = rangeMessages(sessionId, startChunk, endChunk)
  return { messages, hasMoreBefore: startChunk > 0, windowStartSeq: messages[0]?.seq ?? beforeSeq }
}

export const loadSessionRange = async (sessionId: string, fromSeq: number, toSeq: number) => {
  if (toSeq < fromSeq || toSeq < 1) {
    return []
  }
  const summary = summaries.get(sessionId)
  if (!summary || summary.chunkCount === 0) {
    return []
  }
  const startChunk = Math.max(0, chunkIndexForSeq(fromSeq))
  const endChunk = Math.min(summary.chunkCount - 1, chunkIndexForSeq(toSeq))
  return rangeMessages(sessionId, startChunk, endChunk).filter(
    (m) => m.seq >= fromSeq && m.seq <= toSeq
  )
}

export const locateWindowByTime = async (sessionId: string, timestamp: number, span = 1) => {
  const summary = summaries.get(sessionId)
  if (!summary || summary.chunkCount === 0) {
    return undefined
  }
  let anchor = summary.chunkCount - 1
  for (let ci = summary.chunkCount - 1; ci >= 0; ci -= 1) {
    const chunk = chunks.get(ck(sessionId, ci))
    if (!chunk) continue
    anchor = ci
    if (chunk.firstCreatedAt <= timestamp) {
      break
    }
  }
  const startChunk = Math.max(0, anchor - Math.max(0, span))
  const endChunk = Math.min(summary.chunkCount - 1, anchor + Math.max(0, span))
  const messages = rangeMessages(sessionId, startChunk, endChunk)
  return {
    messages,
    windowStartSeq: messages[0]?.seq ?? 1,
    hasMoreBefore: startChunk > 0,
    anchorChunk: anchor,
  }
}

export const saveSession = async (session: Session, incomingFiles: StoredFile[] = []): Promise<void> => {
  for (const file of incomingFiles) {
    files.set(file.id, file)
  }
  const base = summaries.get(session.id)
  const groups = new Map<number, StoredMessage[]>()
  for (const message of session.messages as StoredMessage[]) {
    if (typeof message.seq !== 'number') continue
    const ci = chunkIndexForSeq(message.seq)
    const list = groups.get(ci) ?? []
    list.push(message)
    groups.set(ci, list)
  }
  for (const [ci, incoming] of groups) {
    const existing = chunks.get(ck(session.id, ci))
    const merged = new Map<number, StoredMessage>()
    for (const message of existing?.messages ?? []) merged.set(message.seq, message)
    for (const message of incoming) merged.set(message.seq, message)
    const messages = [...merged.values()].sort((a, b) => a.seq - b.seq)
    const times = messages.map((m) => m.createdAt)
    chunks.set(ck(session.id, ci), {
      key: ck(session.id, ci),
      sessionId: session.id,
      index: ci,
      messages,
      firstCreatedAt: Math.min(...times),
      lastCreatedAt: Math.max(...times),
    })
    messages.forEach((message, offset) => {
      index.set(mk(session.id, message.id), {
        key: mk(session.id, message.id),
        sessionId: session.id,
        messageId: message.id,
        seq: message.seq,
        chunkIndex: ci,
        offset,
      })
    })
  }
  const lastSeq = Math.max(
    base?.lastSeq ?? 0,
    session.lastSeq ?? 0,
    ...(session.messages as StoredMessage[]).map((m) => m.seq ?? 0)
  )
  const summary: StoredSessionSummary = {
    ...(base ?? {
      id: session.id,
      title: session.title,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      fileIds: [],
      rootMessageId: null,
      leafMessageId: null,
      lastSeq: 0,
      totalMessages: 0,
      chunkCount: 0,
      compactionCount: 0,
    }),
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    fileIds: [...new Set([...(base?.fileIds ?? []), ...fileIdsOf(session.messages)])],
    rootMessageId: session.rootMessageId ?? base?.rootMessageId ?? null,
    leafMessageId: session.leafMessageId !== undefined ? session.leafMessageId : base?.leafMessageId ?? null,
    lastSeq,
    totalMessages: Math.max(base?.totalMessages ?? 0, session.totalMessages ?? session.messages.length),
    chunkCount: Math.ceil(lastSeq / CHUNK_SIZE),
    compactionCount: Math.max(base?.compactionCount ?? 0, session.compactionCount ?? 0),
  }
  const active = session.activeCompaction !== undefined ? session.activeCompaction : base?.activeCompaction
  if (active) summary.activeCompaction = active
  const job = session.compactionJob !== undefined ? session.compactionJob : base?.compactionJob
  if (job) summary.compactionJob = job
  summaries.set(session.id, summary)
  sessions.set(session.id, {
    ...session,
    leafMessageId: summary.leafMessageId,
    lastSeq,
    totalMessages: summary.totalMessages,
  })
}

export const renameSession = async (id: string, title: string): Promise<void> => {
  const summary = summaries.get(id)
  if (summary) {
    summary.title = title
  }
  const legacy = sessions.get(id)
  if (legacy) {
    legacy.title = title
  }
}

export const deleteSession = async (sessionId: string): Promise<void> => {
  const summary = summaries.get(sessionId)
  for (let ci = 0; ci < (summary?.chunkCount ?? 0); ci += 1) {
    chunks.delete(ck(sessionId, ci))
  }
  for (const [key, entry] of [...index]) {
    if (entry.sessionId === sessionId) index.delete(key)
  }
  for (let ordinal = 1; ordinal <= (summary?.compactionCount ?? 0); ordinal += 1) {
    compactions.delete(compKey(sessionId, ordinal))
  }
  summaries.delete(sessionId)
  sessions.delete(sessionId)
}

export const saveFiles = async (list: StoredFile[]): Promise<void> => {
  for (const file of list) files.set(file.id, file)
}
export const loadFile = async (id: string): Promise<Blob | undefined> => files.get(id)?.blob
export const clearStaging = async (): Promise<void> => {}
export const addStagingSessions = async (_sessions: Session[]): Promise<void> => {}
export const saveStagingFiles = async (_files: StoredFile[]): Promise<void> => {}
export const updateStagingFileTypes = async (
  _types: ReadonlyMap<string, string>,
  _sessionIds: ReadonlySet<string>
): Promise<void> => {}
export const commitStaging = async (): Promise<SessionSummary[]> => []

export const getCompactionRecord = async (
  sessionId: string,
  ordinal: number
): Promise<CompactionRecord | undefined> => {
  const record = compactions.get(compKey(sessionId, ordinal))
  if (!record) return undefined
  const { key: _key, ...rest } = record
  void _key
  return rest
}
export const loadActiveCompaction = async (sessionId: string): Promise<CompactionRecord | undefined> => {
  const summary = summaries.get(sessionId)
  if (!summary?.activeCompaction) return undefined
  return getCompactionRecord(sessionId, summary.activeCompaction.ordinal)
}
export const listCompactions = async (sessionId: string): Promise<CompactionRecord[]> => {
  const summary = summaries.get(sessionId)
  const out: CompactionRecord[] = []
  for (let ordinal = 1; ordinal <= (summary?.compactionCount ?? 0); ordinal += 1) {
    const record = await getCompactionRecord(sessionId, ordinal)
    if (record) out.push(record)
  }
  return out
}
export const setCompactionJob = async (sessionId: string, job: CompactionJob | null): Promise<void> => {
  const summary = summaries.get(sessionId)
  if (!summary) return
  if (job) summary.compactionJob = job
  else delete summary.compactionJob
}
export const commitCompactionResult = async (
  sessionId: string,
  record: CompactionRecord,
  options: { clearJob?: boolean; expectedLeafMessageId?: string } = {}
): Promise<'committed' | 'idempotent' | 'stale' | 'missing'> => {
  const summary = summaries.get(sessionId)
  if (!summary) return 'missing'
  const getMessage = (messageId: string): StoredMessage | undefined => {
    const entry = index.get(mk(sessionId, messageId))
    if (!entry) return undefined
    return chunks.get(ck(sessionId, entry.chunkIndex))?.messages.find((m) => m.id === messageId)
  }
  const isAncestorOf = (ancestorId: string, descendantId: string): boolean => {
    if (ancestorId === descendantId) return true
    let cursor: string | null | undefined = descendantId
    const seen = new Set<string>()
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor)
      const message = getMessage(cursor)
      if (!message) return false
      cursor = message.parentId ?? null
      if (cursor === ancestorId) return true
    }
    return false
  }
  const active = summary.activeCompaction
  if (
    active &&
    active.ordinal === record.ordinal &&
    active.toSeq === record.covers.toSeq &&
    active.toMessageId === record.covers.toMessageId
  ) {
    if (options.clearJob !== false && summary.compactionJob) delete summary.compactionJob
    return 'idempotent'
  }
  const currentLeaf = summary.leafMessageId ?? null
  if (options.expectedLeafMessageId !== undefined && currentLeaf !== options.expectedLeafMessageId) {
    if (!currentLeaf || !isAncestorOf(record.covers.toMessageId, currentLeaf)) return 'stale'
  }
  if (!currentLeaf || !isAncestorOf(record.covers.toMessageId, currentLeaf)) return 'stale'
  const activeOrdinal = active?.ordinal ?? 0
  if (record.ordinal !== record.baseOrdinal + 1 || record.baseOrdinal !== activeOrdinal) return 'stale'
  if (record.ordinal !== activeOrdinal + 1) return 'stale'
  if (summary.lastSeq < record.covers.toSeq) return 'stale'
  const fromMessage = getMessage(record.covers.fromMessageId)
  const toMessage = getMessage(record.covers.toMessageId)
  if (
    !fromMessage ||
    !toMessage ||
    fromMessage.seq !== record.covers.fromSeq ||
    toMessage.seq !== record.covers.toSeq
  ) {
    return 'stale'
  }
  if (!isAncestorOf(record.covers.fromMessageId, record.covers.toMessageId)) return 'stale'
  const fromParentId = fromMessage.parentId ?? null
  if (record.rebuild) {
    if (fromParentId !== null) return 'stale'
    if (active && record.covers.toSeq <= active.toSeq) return 'stale'
  } else if (active) {
    if (record.covers.fromSeq <= active.toSeq) return 'stale'
    if (fromParentId !== active.toMessageId) return 'stale'
  } else {
    if (fromParentId !== null || record.covers.fromSeq < 1) return 'stale'
  }
  compactions.set(compKey(sessionId, record.ordinal), { ...record, key: compKey(sessionId, record.ordinal) })
  summary.activeCompaction = {
    ordinal: record.ordinal,
    id: record.id,
    fromSeq: record.covers.fromSeq,
    toSeq: record.covers.toSeq,
    fromMessageId: record.covers.fromMessageId,
    toMessageId: record.covers.toMessageId,
    createdAt: record.createdAt,
  }
  summary.compactionCount = Math.max(summary.compactionCount, record.ordinal)
  if (options.clearJob !== false) delete summary.compactionJob
  return 'committed'
}

export const reportStorageError = (_action: string) => (error: unknown) => {
  throw error
}

/** test helper: reset in-memory store between scenarios */
export const __reset = () => {
  sessions.clear()
  summaries.clear()
  files.clear()
  chunks.clear()
  index.clear()
  compactions.clear()
}
