import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import {
  toSessionSummary,
  type ActiveCompactionRef,
  type CompactionJob,
  type CompactionRecord,
  type Message,
  type Session,
  type SessionSummary,
} from './types.js'
import { CHAT_DEMO_DB_NAME, CHAT_DEMO_DB_VERSION, ensureChatDemoSchema } from './schema.js'
import {
  CHUNK_SIZE,
  MAX_WINDOW_CHUNKS,
  chunkIndexForSeq,
  chunkKey,
  compactionKey,
  messageIndexKey,
  normalizeSessionRecord,
  sessionChunkMeta,
  visiblePathFromLeaf,
  withSeq,
  maxSeqOf,
} from './chunking.js'

/** IndexedDB 存储结构版本（与 trade 零存储本地交易共用 chat-demo schema；v13：分块消息/消息索引/压缩摘要）。 */
export const DB_VERSION = CHAT_DEMO_DB_VERSION

/** 文件原件按附件的本地 id 存储，所有引用同一 id 的消息共用一份；用于缩略图、打开查看，以及没有 serverId 时补传。 */
export type StoredFile = {
  id: string
  blob: Blob
}

/** 带追加序号的存储消息（seq 为会话内单调追加序号：表面锚点与游标全序）。 */
export type StoredMessage = Message & { seq: number }

/** 每块 CHUNK_SIZE 条消息；chunkIndex=(seq-1)/CHUNK_SIZE。 */
export type SessionChunk = {
  key: string
  sessionId: string
  index: number
  messages: StoredMessage[]
  firstCreatedAt: number
  lastCreatedAt: number
}

/** 按 messageId 定位所在块与偏移（ID 游标/单条读取）。 */
export type MessageIndexEntry = {
  key: string
  sessionId: string
  messageId: string
  seq: number
  chunkIndex: number
  offset: number
}

/** 压缩摘要历史（仅磁盘；活跃摘要由 summary.activeCompaction 引用后按需读取）。 */
export type StoredCompactionRecord = CompactionRecord & { key: string }

/** 会话列表元数据；fileIds 用于删除会话时判断原件是否仍被引用。 */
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

interface ChatDB extends DBSchema {
  /** 旧版整文档会话（v11 及以前）；惰性一次性迁移到分块存储后删除 */
  sessions: { key: string; value: Session }
  sessionSummaries: {
    key: string
    value: StoredSessionSummary
    indexes: { fileIds: string }
  }
  /** 当前使用的文件原件 */
  files: { key: string; value: StoredFile }
  /** 分块消息（v12） */
  sessionChunks: { key: string; value: SessionChunk }
  /** 消息 id → 块定位（v12） */
  messageIndex: { key: string; value: MessageIndexEntry }
  /** 隐藏压缩摘要 C_k（v12） */
  sessionCompactions: { key: string; value: StoredCompactionRecord }
  /**
   * 历史导入的暂存：导入过程中会话与原件只写入这两个存储，`sessions` / `files` 保持不变；
   * 全部校验通过后在一个事务中替换正式数据并清空暂存，失败时只清空暂存。
   */
  sessionsStaging: { key: string; value: Session }
  filesStaging: { key: string; value: StoredFile }
}

let dbPromise: Promise<IDBPDatabase<ChatDB>> | null = null

export const getChunkCountFor = (lastSeq: number) => Math.ceil(Math.max(0, lastSeq) / CHUNK_SIZE)

const fileIdsFromMessages = (messages: Message[]): string[] => [
  ...new Set(
    messages.flatMap((message) =>
      message.role === 'user' ? message.files.map((file) => file.id) : []
    )
  ),
]

const abortTransaction = (tx: { abort(): void }) => {
  try {
    tx.abort()
  } catch {
    // 事务已因请求失败中止。
  }
}

// 每个操作拿到连接后立即创建事务；IndexedDB 按创建顺序执行范围重叠的事务，读取总能看到之前发起的写入。
const getDB = () =>
  (dbPromise ??= openDB<ChatDB>(CHAT_DEMO_DB_NAME, DB_VERSION, {
    upgrade(db, _oldVersion, _newVersion, tx) {
      // 初始化当前格式需要的存储与索引（含本地交易 products/orders/deliveries/goodsKeys 与
      // 自动压缩分块 sessionChunks/messageIndex/sessionCompactions），统一由共享 schema 建表。
      ensureChatDemoSchema(db as unknown as Parameters<typeof ensureChatDemoSchema>[0], tx)
    },
  }).catch((error: unknown) => {
    // 打开失败后允许界面重试，避免一直复用已拒绝的 Promise。
    dbPromise = null
    throw error
  }))

/** 读取存盘摘要（含分块/压缩元数据）；不存在返回 undefined。 */
export const getStoredSummary = async (
  sessionId: string
): Promise<StoredSessionSummary | undefined> =>
  (await getDB()).get('sessionSummaries', sessionId)

/** 读取单个块（查询/搬移使用）。 */
export const getChunk = async (
  sessionId: string,
  chunkIndex: number
): Promise<SessionChunk | undefined> =>
  (await getDB()).get('sessionChunks', chunkKey(sessionId, chunkIndex))

/** 读取消息索引项（ID 游标）。 */
export const getMessageIndexEntry = async (
  sessionId: string,
  messageId: string
): Promise<MessageIndexEntry | undefined> =>
  (await getDB()).get('messageIndex', messageIndexKey(sessionId, messageId))

const emptySummary = (session: Session): StoredSessionSummary => {
  const meta = toSessionSummary(session)
  return {
    ...meta,
    fileIds: [],
    rootMessageId: session.rootMessageId ?? null,
    leafMessageId: session.leafMessageId ?? null,
    lastSeq: 0,
    totalMessages: 0,
    chunkCount: 0,
    compactionCount: 0,
  }
}

/**
 * 把一条完整会话文档写成分块存储（单事务内）：块、消息索引、摘要。
 * 用于 legacy 迁移与导入提交；不写 sessions 旧文档。
 */
type WritableTx = {
  objectStore: (name: string) => {
    put: (value: unknown) => Promise<unknown>
    delete: (key: unknown) => Promise<unknown>
  }
}

const writeFullSession = async (
  tx: WritableTx,
  doc: Session,
  files?: StoredFile[]
): Promise<StoredSessionSummary> => {
  const t = tx
  const normalized = normalizeSessionRecord(doc)
  const sequenced = normalized.messages as StoredMessage[]
  const chunkGroups = new Map<number, StoredMessage[]>()
  for (const message of sequenced) {
    const seq = message.seq
    const index = chunkIndexForSeq(seq)
    const group = chunkGroups.get(index)
    if (group) {
      group.push(message)
    } else {
      chunkGroups.set(index, [message])
    }
  }
  for (const [index, messages] of chunkGroups) {
    messages.sort((a, b) => a.seq - b.seq)
    const chunk: SessionChunk = {
      key: chunkKey(normalized.id, index),
      sessionId: normalized.id,
      index,
      messages,
      ...sessionChunkMeta(messages),
    }
    await t.objectStore('sessionChunks').put(chunk)
    for (let offset = 0; offset < messages.length; offset += 1) {
      const message = messages[offset] as StoredMessage
      const entry: MessageIndexEntry = {
        key: messageIndexKey(normalized.id, message.id),
        sessionId: normalized.id,
        messageId: message.id,
        seq: message.seq,
        chunkIndex: index,
        offset,
      }
      await t.objectStore('messageIndex').put(entry)
    }
  }
  for (const file of files ?? []) {
    await t.objectStore('files').put(file)
  }
  const summary: StoredSessionSummary = {
    ...toSessionSummary(normalized),
    fileIds: fileIdsFromMessages(sequenced),
    rootMessageId: normalized.rootMessageId ?? null,
    leafMessageId: normalized.leafMessageId ?? null,
    lastSeq: normalized.lastSeq ?? maxSeqOf(normalized.messages),
    totalMessages: normalized.totalMessages ?? normalized.messages.length,
    chunkCount: getChunkCountFor(normalized.lastSeq ?? maxSeqOf(normalized.messages)),
    ...(normalized.activeCompaction ? { activeCompaction: normalized.activeCompaction } : {}),
    ...(normalized.compactionJob ? { compactionJob: normalized.compactionJob } : {}),
    compactionCount: normalized.compactionCount ?? 0,
  }
  await t.objectStore('sessionSummaries').put(summary)
  return summary
}

/** 把一个 legacy 整文档会话迁移到分块存储（单事务；成功后删除旧文档）。 */
const migrateLegacyDoc = async (doc: Session): Promise<StoredSessionSummary> => {
  const db = await getDB()
  const tx = db.transaction(
    ['sessions', 'sessionChunks', 'messageIndex', 'sessionSummaries'],
    'readwrite'
  )
  let summary: StoredSessionSummary | undefined
  await Promise.all([
    (async () => {
      try {
        summary = await writeFullSession(tx as unknown as WritableTx, doc)
        await tx.objectStore('sessions').delete(doc.id)
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
  return summary as StoredSessionSummary
}

/** 加载会话列表（只读摘要，不加载消息正文）。 */
export const loadSessionSummaries = async (): Promise<SessionSummary[]> =>
  (await (await getDB()).getAll('sessionSummaries')).map(toSessionSummary)

/**
 * 把 v11 及以前残留的整文档 `sessions` 一次性迁移为分块存储（惰性：逐会话独立事务）。
 * 返回迁移的会话数；无残留时为 0。初始化时调用一次即可。
 */
export const migrateLegacySessions = async (): Promise<number> => {
  const db = await getDB()
  // P1-8：逐 key 惰性迁移（不 getAll 全量读入内存）——先取 keys（小），再逐条 get + 单事务迁移。
  const keys = await db.getAllKeys('sessions')
  let migrated = 0
  for (const key of keys) {
    if (typeof key !== 'string') {
      continue
    }
    const existing = await db.get('sessionSummaries', key)
    // P0-1：真实 v11/v12 库同时有完整 `sessions` 文档与 legacy 形状摘要（无 chunkCount）。
    // 只有新形状摘要（含 chunkCount，说明已拆块）才可直接删旧文档；legacy 摘要必须带正文迁移。
    if (existing && (existing as { chunkCount?: number }).chunkCount !== undefined) {
      await db.delete('sessions', key)
      continue
    }
    const doc = await db.get('sessions', key)
    if (!doc || typeof doc.id !== 'string') {
      // 仅有 legacy 摘要、无整文档正文：无正文可恢复，保留摘要不崩溃（loader 做空会话防御）。
      continue
    }
    await migrateLegacyDoc(doc)
    migrated += 1
  }
  return migrated
}

const normalizeLegacySummary = (summary: StoredSessionSummary): StoredSessionSummary => ({
  ...summary,
  fileIds: Array.isArray(summary.fileIds) ? summary.fileIds : [],
  rootMessageId: summary.rootMessageId ?? null,
  leafMessageId: summary.leafMessageId ?? null,
  lastSeq: summary.lastSeq ?? 0,
  totalMessages: summary.totalMessages ?? 0,
  chunkCount: summary.chunkCount ?? 0,
  compactionCount: summary.compactionCount ?? 0,
})

/**
 * 读取可用于分块存储的摘要（P0-1 防御）：
 * - 新形状摘要（chunkCount !== undefined）直接返回；
 * - legacy 形状摘要（v11/v12：仅 {id,title,createdAt,updatedAt,fileIds}）且有 `sessions` 整文档 →
 *   就地迁移为分块存储并返回新摘要；
 * - legacy 摘要但无整文档正文（不可恢复）→ 返回规范化空摘要（chunkCount=0，不产生 NaN）；
 * - 无摘要但仍有 legacy `sessions` 文档（loadSession 等直接读取）→ 迁移后返回。
 */
const loadChunkedSummary = async (sessionId: string): Promise<StoredSessionSummary | undefined> => {
  const db = await getDB()
  const summary = await db.get('sessionSummaries', sessionId)
  if (summary && (summary as { chunkCount?: number }).chunkCount !== undefined) {
    return summary
  }
  const legacy = await db.get('sessions', sessionId)
  if (legacy && typeof legacy.id === 'string') {
    return migrateLegacyDoc(legacy)
  }
  if (!summary) {
    return undefined
  }
  return normalizeLegacySummary(summary)
}

/** 组装完整会话（导出/备份/兼容探针）；正常界面读取用 loadSessionWindow。 */
export const loadSession = async (id: string): Promise<Session | undefined> => {
  const db = await getDB()
  // P0-1：legacy 摘要（无 chunkCount）有正文时先迁移；无正文时得到规范化空摘要（不 NaN）。
  const summary = await loadChunkedSummary(id)
  if (!summary) {
    return undefined
  }
  const messages: StoredMessage[] = []
  for (let index = 0; index < summary.chunkCount; index += 1) {
    const chunk = await db.get('sessionChunks', chunkKey(id, index))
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
  /** 窗口首条消息 seq；>1 表示磁盘上还有更早消息可按页加载 */
  windowStartSeq: number
  hasMoreBefore: boolean
}

const chunkRangeMessages = async (
  db: IDBPDatabase<ChatDB>,
  sessionId: string,
  startChunk: number,
  endChunk: number
): Promise<StoredMessage[]> => {
  const messages: StoredMessage[] = []
  for (let index = startChunk; index <= endChunk; index += 1) {
    const chunk = await db.get('sessionChunks', chunkKey(sessionId, index))
    if (chunk) {
      messages.push(...chunk.messages)
    }
  }
  messages.sort((a, b) => a.seq - b.seq)
  return messages
}

const buildWindowSession = (
  summary: StoredSessionSummary,
  messages: StoredMessage[],
  hasMoreBefore: boolean
): SessionWindow => ({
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

/**
 * 打开会话只加载最近 chunkLimit 块（默认 2 块 = ≤64 条）；legacy 文档首次打开时顺带迁移。
 */
export const loadSessionWindow = async (
  id: string,
  options: { chunkLimit?: number } = {}
): Promise<SessionWindow | undefined> => {
  const db = await getDB()
  // P0-1：legacy 摘要（无 chunkCount）有正文时先迁移；无正文时得到规范化空摘要（不 NaN / 不作为零）。
  const summary = await loadChunkedSummary(id)
  if (!summary) {
    return undefined
  }
  const chunkLimit = Math.max(1, Math.floor(options.chunkLimit ?? 2))
  const chunkCount = summary.chunkCount
  if (chunkCount <= 0) {
    return buildWindowSession(summary, [], false)
  }
  // P1-D：窗口以当前 leaf 所在块为锚（时间跳转后发送的新分支 leaf 不在尾部块），
  // 锚定块 + 往前 chunkLimit-1 块为基础窗口；若 leaf 的祖先链跳过基础窗口（分支跳转/编辑窗口首条），
  // 沿 parent 链补载被跳过的祖先块（有界：最多额外 chunkLimit+1 块且总块数 ≤ MAX_WINDOW_CHUNKS）。
  let anchorChunk = chunkCount - 1
  if (summary.leafMessageId) {
    const entry = await db.get('messageIndex', messageIndexKey(id, summary.leafMessageId))
    if (entry && entry.chunkIndex >= 0 && entry.chunkIndex < chunkCount) {
      anchorChunk = entry.chunkIndex
    }
  }
  const baseStart = Math.max(0, anchorChunk - chunkLimit + 1)
  const chunkIndexes = new Set<number>()
  for (let index = baseStart; index <= anchorChunk; index += 1) {
    chunkIndexes.add(index)
  }
  const loaded = new Map<string, { message: StoredMessage; chunkIndex: number }>()
  const loadChunkInto = async (chunkIndex: number): Promise<void> => {
    const chunk = await db.get('sessionChunks', chunkKey(id, chunkIndex))
    if (!chunk) {
      return
    }
    for (const message of chunk.messages) {
      loaded.set(message.id, { message, chunkIndex })
    }
  }
  for (const index of [...chunkIndexes].sort((a, b) => a - b)) {
    await loadChunkInto(index)
  }
  if (summary.leafMessageId) {
    const visitedChunks = new Set<number>()
    let extraChunks = 0
    const maxExtra = chunkLimit + 1
    let cursor: string | null | undefined = summary.leafMessageId
    const seen = new Set<string>()
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor)
      const record = loaded.get(cursor)
      let message: StoredMessage | undefined = record?.message
      if (record) {
        visitedChunks.add(record.chunkIndex)
      } else {
        const entry = await db.get('messageIndex', messageIndexKey(id, cursor))
        if (!entry) {
          break
        }
        const chunk = await db.get('sessionChunks', chunkKey(id, entry.chunkIndex))
        message = chunk?.messages.find((item) => item.id === cursor)
        if (!message) {
          break
        }
        visitedChunks.add(entry.chunkIndex)
      }
      if (!message) {
        break
      }
      const parentId = message.parentId ?? null
      if (!parentId) {
        break
      }
      if (loaded.has(parentId)) {
        cursor = parentId
        continue
      }
      const parentEntry = await db.get('messageIndex', messageIndexKey(id, parentId))
      if (!parentEntry) {
        break
      }
      const parentChunk = parentEntry.chunkIndex
      if (chunkIndexes.has(parentChunk)) {
        break
      }
      // 正常窗口边界（紧邻基础窗口前一块且 leaf 路径已走过基础窗口最早块）：交给 loadEarlierMessages。
      if (parentChunk === baseStart - 1 && visitedChunks.has(baseStart)) {
        break
      }
      const canAddExtra =
        (parentChunk < baseStart || parentChunk > anchorChunk) &&
        extraChunks < maxExtra &&
        chunkIndexes.size < MAX_WINDOW_CHUNKS
      if (!canAddExtra) {
        break
      }
      const pChunk = await db.get('sessionChunks', chunkKey(id, parentChunk))
      if (!pChunk) {
        break
      }
      chunkIndexes.add(parentChunk)
      extraChunks += 1
      for (const item of pChunk.messages) {
        loaded.set(item.id, { message: item, chunkIndex: parentChunk })
      }
      cursor = parentId
    }
  }
  const sortedChunks = [...chunkIndexes]
    .filter((index) => index >= 0 && index < chunkCount)
    .sort((a, b) => a - b)
  const messages: StoredMessage[] = []
  for (const chunk of sortedChunks) {
    const stored = await db.get('sessionChunks', chunkKey(id, chunk))
    if (stored) {
      messages.push(...stored.messages)
    }
  }
  messages.sort((a, b) => a.seq - b.seq)
  const startChunk = sortedChunks[0] ?? 0
  return buildWindowSession(summary, messages, startChunk > 0)
}

/** 从 beforeSeq 之前向上加载 maxChunks 块（分页加载更早消息）。 */
export const loadMessagesBefore = async (
  sessionId: string,
  beforeSeq: number,
  maxChunks = 2
): Promise<{
  messages: StoredMessage[]
  hasMoreBefore: boolean
  windowStartSeq: number
}> => {
  const db = await getDB()
  const summary = await loadChunkedSummary(sessionId)
  if (!summary || summary.chunkCount <= 0) {
    return { messages: [], hasMoreBefore: false, windowStartSeq: beforeSeq }
  }
  const startWindowChunk = chunkIndexForSeq(Math.max(1, beforeSeq))
  const endChunk = startWindowChunk - 1
  if (endChunk < 0) {
    return { messages: [], hasMoreBefore: false, windowStartSeq: beforeSeq }
  }
  const startChunk = Math.max(0, endChunk - Math.max(1, maxChunks) + 1)
  const messages = await chunkRangeMessages(db, sessionId, startChunk, endChunk)
  return {
    messages,
    hasMoreBefore: startChunk > 0,
    windowStartSeq: messages[0]?.seq ?? beforeSeq,
  }
}

/** 读取 [fromSeq, toSeq] 的消息（按 seq 升序；上下文回溯/压缩输入使用，有界于调用方范围）。 */
export const loadSessionRange = async (
  sessionId: string,
  fromSeq: number,
  toSeq: number
): Promise<StoredMessage[]> => {
  if (toSeq < fromSeq || toSeq < 1) {
    return []
  }
  const db = await getDB()
  const summary = await loadChunkedSummary(sessionId)
  if (!summary || summary.chunkCount <= 0) {
    return []
  }
  const startChunk = Math.max(0, chunkIndexForSeq(fromSeq))
  const endChunk = Math.min(summary.chunkCount - 1, chunkIndexForSeq(toSeq))
  const messages = await chunkRangeMessages(db, sessionId, startChunk, endChunk)
  return messages.filter((message) => message.seq >= fromSeq && message.seq <= toSeq)
}

export type TimeAnchorWindow = {
  messages: StoredMessage[]
  windowStartSeq: number
  hasMoreBefore: boolean
  anchorChunk: number
}

/**
 * 时间跳转：从尾部向前扫描块元数据，定位包含（或最近早于）timestamp 的块，
 * 并加载以该块为中心前后各 span 块的窗口（用于翻页/跳页）。
 */
export const locateWindowByTime = async (
  sessionId: string,
  timestamp: number,
  span = 1
): Promise<TimeAnchorWindow | undefined> => {
  const db = await getDB()
  const summary = await loadChunkedSummary(sessionId)
  if (!summary || summary.chunkCount <= 0) {
    return undefined
  }
  let anchor = summary.chunkCount - 1
  for (let index = summary.chunkCount - 1; index >= 0; index -= 1) {
    const chunk = await db.get('sessionChunks', chunkKey(sessionId, index))
    if (!chunk) {
      continue
    }
    if (chunk.firstCreatedAt <= timestamp) {
      anchor = index
      break
    }
    anchor = index
  }
  const startChunk = Math.max(0, anchor - Math.max(0, span))
  const endChunk = Math.min(summary.chunkCount - 1, anchor + Math.max(0, span))
  const messages = await chunkRangeMessages(db, sessionId, startChunk, endChunk)
  return {
    messages,
    windowStartSeq: messages[0]?.seq ?? 1,
    hasMoreBefore: startChunk > 0,
    anchorChunk: anchor,
  }
}

/**
 * 保存会话当前内存窗口：只合并写窗口内的块（按 seq 合并进已有块）、消息索引与摘要。
 * 不再整会话重写；窗口外的块保持不变。
 */
export const saveSession = async (session: Session, files: StoredFile[] = []): Promise<void> => {
  const db = await getDB()
  const tx = db.transaction(
    ['sessionChunks', 'messageIndex', 'sessionSummaries', 'files', 'sessions'],
    'readwrite'
  )
  await Promise.all([
    (async () => {
      try {
        const chunkStore = tx.objectStore('sessionChunks')
        const indexStore = tx.objectStore('messageIndex')
        const summaryStore = tx.objectStore('sessionSummaries')
        const existing = await summaryStore.get(session.id)
        const existingChunks = new Map<number, SessionChunk>()
        const groups = new Map<number, StoredMessage[]>()
        for (const message of session.messages as StoredMessage[]) {
          if (typeof message.seq !== 'number') {
            continue
          }
          const chunkIndex = chunkIndexForSeq(message.seq)
          const group = groups.get(chunkIndex)
          if (group) {
            group.push(message)
          } else {
            groups.set(chunkIndex, [message])
          }
        }
        for (const [chunkIndex, incoming] of groups) {
          const key = chunkKey(session.id, chunkIndex)
          let base = existingChunks.get(chunkIndex)
          if (base === undefined) {
            base = await chunkStore.get(key)
            if (base) {
              existingChunks.set(chunkIndex, base)
            }
          }
          const baseBySeq = new Map<number, StoredMessage>()
          for (const message of base?.messages ?? []) {
            baseBySeq.set(message.seq, message)
          }
          let chunkChanged = !base
          for (const message of incoming) {
            const previous = baseBySeq.get(message.seq)
            if (!previous || JSON.stringify(previous) !== JSON.stringify(message)) {
              chunkChanged = true
              break
            }
          }
          if (!chunkChanged) {
            // 未变化的块不重写（也无需重建索引）。
            continue
          }
          const merged = new Map<number, StoredMessage>()
          for (const message of base?.messages ?? []) {
            merged.set(message.seq, message)
          }
          for (const message of incoming) {
            merged.set(message.seq, message)
          }
          const messages = [...merged.values()].sort((a, b) => a.seq - b.seq)
          const chunk: SessionChunk = {
            key,
            sessionId: session.id,
            index: chunkIndex,
            messages,
            ...sessionChunkMeta(messages),
          }
          await chunkStore.put(chunk)
          for (let offset = 0; offset < messages.length; offset += 1) {
            const message = messages[offset] as StoredMessage
            const entry: MessageIndexEntry = {
              key: messageIndexKey(session.id, message.id),
              sessionId: session.id,
              messageId: message.id,
              seq: message.seq,
              chunkIndex,
              offset,
            }
            const previous = await indexStore.get(entry.key)
            if (
              previous &&
              previous.seq === entry.seq &&
              previous.chunkIndex === entry.chunkIndex &&
              previous.offset === entry.offset
            ) {
              continue
            }
            await indexStore.put(entry)
          }
        }
        for (const file of files) {
          await tx.objectStore('files').put(file)
        }
        // P0-1：existing 可能是 legacy 形状摘要（无 chunkCount/lastSeq）——规范化为空摘要基座，避免 undefined 参与 Math.max/展开。
        const base =
          existing && (existing as { chunkCount?: number }).chunkCount !== undefined
            ? existing
            : emptySummary(session)
        const windowFileIds = fileIdsFromMessages(session.messages)
        const lastSeq = Math.max(
          base.lastSeq,
          session.lastSeq ?? 0,
          maxSeqOf(session.messages)
        )
        const summary: StoredSessionSummary = {
          ...base,
          id: session.id,
          title: session.title,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          fileIds: [...new Set([...base.fileIds, ...windowFileIds])],
          rootMessageId: session.rootMessageId ?? base.rootMessageId ?? null,
          leafMessageId:
            session.leafMessageId !== undefined ? session.leafMessageId : base.leafMessageId,
          lastSeq,
          totalMessages: Math.max(
            base.totalMessages,
            session.totalMessages ?? session.messages.length
          ),
          chunkCount: getChunkCountFor(lastSeq),
          ...(session.activeCompaction !== undefined
            ? session.activeCompaction
              ? { activeCompaction: session.activeCompaction }
              : {}
            : base.activeCompaction
              ? { activeCompaction: base.activeCompaction }
              : {}),
          ...(session.compactionJob !== undefined
            ? session.compactionJob
              ? { compactionJob: session.compactionJob }
              : {}
            : base.compactionJob
              ? { compactionJob: base.compactionJob }
              : {}),
          compactionCount: Math.max(
            base.compactionCount,
            session.compactionCount ?? 0
          ),
        }
        if (!summary.activeCompaction) {
          delete (summary as Partial<StoredSessionSummary>).activeCompaction
        }
        if (!summary.compactionJob) {
          delete (summary as Partial<StoredSessionSummary>).compactionJob
        }
        await summaryStore.put(summary)
        // 若还存在未迁移的 legacy 文档，顺带删除（新写入已完整覆盖其内容）。
        await tx.objectStore('sessions').delete(session.id)
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/** 未打开的会话也可重命名：只更新摘要标题（消息正文在块中，无需重写）。 */
export const renameSession = async (id: string, title: string): Promise<void> => {
  const db = await getDB()
  const tx = db.transaction(['sessionSummaries', 'sessions'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const summary = await tx.objectStore('sessionSummaries').get(id)
        if (summary) {
          summary.title = title
          await tx.objectStore('sessionSummaries').put(summary)
        }
        const legacy = await tx.objectStore('sessions').get(id)
        if (legacy) {
          legacy.title = title
          await tx.objectStore('sessions').put(legacy)
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/** 删除会话：清块、消息索引、压缩记录、摘要与 legacy 文档；仅清理已无会话引用的文件原件。 */
export const deleteSession = async (sessionId: string): Promise<void> => {
  const db = await getDB()
  const tx = db.transaction(
    [
      'sessionChunks',
      'messageIndex',
      'sessionCompactions',
      'sessionSummaries',
      'files',
      'sessions',
    ],
    'readwrite'
  )
  await Promise.all([
    (async () => {
      try {
        const summaries = tx.objectStore('sessionSummaries')
        const summary = await summaries.get(sessionId)
        const chunks = tx.objectStore('sessionChunks')
        const index = tx.objectStore('messageIndex')
        const chunkCount =
          summary?.chunkCount ??
          (summary ? getChunkCountFor(summary.lastSeq) : 0)
        for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
          const key = chunkKey(sessionId, chunkIndex)
          const chunk = await chunks.get(key)
          if (chunk) {
            for (const message of chunk.messages) {
              await index.delete(messageIndexKey(sessionId, message.id))
            }
            await chunks.delete(key)
          }
        }
        const compactionCount = summary?.compactionCount ?? 0
        for (let ordinal = 1; ordinal <= compactionCount; ordinal += 1) {
          await tx.objectStore('sessionCompactions').delete(compactionKey(sessionId, ordinal))
        }
        await summaries.delete(sessionId)
        await tx.objectStore('sessions').delete(sessionId)
        for (const id of summary?.fileIds ?? []) {
          if ((await summaries.index('fileIds').count(id)) === 0) {
            await tx.objectStore('files').delete(id)
          }
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

// ---------------------------------------------------------------------------
// 压缩作业 / 摘要记录
// ---------------------------------------------------------------------------

/** 读取一条压缩摘要记录（按序号）；不存在返回 undefined。 */
export const getCompactionRecord = async (
  sessionId: string,
  ordinal: number
): Promise<CompactionRecord | undefined> => {
  const record = await (await getDB()).get(
    'sessionCompactions',
    compactionKey(sessionId, ordinal)
  )
  if (!record) {
    return undefined
  }
  const { key: _key, ...rest } = record
  void _key
  return rest
}

/** 读取当前生效压缩摘要的正文记录（summary.activeCompaction.id 指向）。 */
export const loadActiveCompaction = async (
  sessionId: string
): Promise<CompactionRecord | undefined> => {
  const summary = await getStoredSummary(sessionId)
  if (!summary?.activeCompaction) {
    return undefined
  }
  return getCompactionRecord(sessionId, summary.activeCompaction.ordinal)
}

/** 列出会话的全部压缩摘要记录（按 ordinal 升序）。 */
export const listCompactions = async (sessionId: string): Promise<CompactionRecord[]> => {
  const summary = await getStoredSummary(sessionId)
  if (!summary) {
    return []
  }
  const out: CompactionRecord[] = []
  for (let ordinal = 1; ordinal <= summary.compactionCount; ordinal += 1) {
    const record = await getCompactionRecord(sessionId, ordinal)
    if (record) {
      out.push(record)
    }
  }
  return out
}

/** 写入/清除持久化压缩作业（单事务更新摘要）。 */
export const setCompactionJob = async (
  sessionId: string,
  job: CompactionJob | null
): Promise<void> => {
  const db = await getDB()
  const tx = db.transaction('sessionSummaries', 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const store = tx.store
        const summary = await store.get(sessionId)
        if (!summary) {
          return
        }
        if (job) {
          summary.compactionJob = job
        } else {
          delete summary.compactionJob
        }
        await store.put(summary)
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

export type CompactionCommitStatus = 'committed' | 'idempotent' | 'stale' | 'missing'

export type CompactionCommitOptions = {
  clearJob?: boolean
  /**
   * 快照叶子（compaction 运行期间的 leaf）。P1-A：leaf 仅因 seq>toSeq 追加新消息而变化时提交仍合法；
   * 守卫改为校验「快照覆盖末尾 toMessageId 仍是当前 leaf 的祖先（parentId 链可达）」，仅分支切换/编辑
   * 改变路径才 stale。
   */
  expectedLeafMessageId?: string | null
}

/**
 * 原子提交压缩结果（单事务，带守卫，P1-1/P1-A/P1-B）：
 * - 会话/摘要不存在 → missing；
 * - 快照路径守卫：toMessageId 必须是当前 summary.leafMessageId 的祖先（parentId 链可达）；leaf 仅追加
 *   seq>toSeq 的新消息不影响提交，分支切换/编辑使 toMessageId 不在路径 → stale；
 * - 已是同一 active 记录（同 ordinal/toSeq/toMessageId）→ idempotent（补齐 clearJob 后返回）；
 * - ordinal 必须 === baseOrdinal+1 且 baseOrdinal === 当前 activeOrdinal（拒绝陈旧/低序/重复提交）；
 * - summary.lastSeq >= record.covers.toSeq；
 * - 连续覆盖：非重建时 covers.fromSeq > active.toSeq（有 active 还要求 fromMessageId.parentId ===
 *   active.toMessageId；无 active 要求 fromMessageId 为路径首条 parentId===null），rebuild 时 fromMessageId
 *   为路径首条（parentId===null）且 toSeq > active.toSeq；fromMessageId 必须是 toMessageId 的祖先且 seq 匹配；
 * - 不满足则 stale（不写任何数据）。
 */
export const commitCompactionResult = async (
  sessionId: string,
  record: CompactionRecord,
  options: CompactionCommitOptions = {}
): Promise<CompactionCommitStatus> => {
  const db = await getDB()
  const tx = db.transaction(
    ['sessionCompactions', 'sessionSummaries', 'sessionChunks', 'messageIndex'],
    'readwrite'
  )
  let status: CompactionCommitStatus = 'stale'
  await Promise.all([
    (async () => {
      try {
        const summaries = tx.objectStore('sessionSummaries')
        const chunks = tx.objectStore('sessionChunks')
        const indexes = tx.objectStore('messageIndex')
        const summary = await summaries.get(sessionId)
        if (!summary) {
          status = 'missing'
          return
        }
        const getMessageInTx = async (messageId: string): Promise<StoredMessage | undefined> => {
          const entry = await indexes.get(messageIndexKey(sessionId, messageId))
          if (!entry) {
            return undefined
          }
          const chunk = await chunks.get(chunkKey(sessionId, entry.chunkIndex))
          return chunk?.messages.find((item) => item.id === messageId)
        }
        const isAncestorOf = async (
          ancestorId: string,
          descendantId: string
        ): Promise<boolean> => {
          if (ancestorId === descendantId) {
            return true
          }
          let cursor: string | null | undefined = descendantId
          const seen = new Set<string>()
          while (cursor && !seen.has(cursor)) {
            seen.add(cursor)
            const message = await getMessageInTx(cursor)
            if (!message) {
              return false
            }
            cursor = message.parentId ?? null
            if (cursor === ancestorId) {
              return true
            }
          }
          return false
        }
        const active = summary.activeCompaction
        // 幂等：已是同一记录。
        if (
          active &&
          active.ordinal === record.ordinal &&
          active.toSeq === record.covers.toSeq &&
          active.toMessageId === record.covers.toMessageId
        ) {
          if (options.clearJob !== false && summary.compactionJob) {
            delete summary.compactionJob
            await summaries.put(summary)
          }
          status = 'idempotent'
          return
        }
        const currentLeaf = summary.leafMessageId ?? null
        if (options.expectedLeafMessageId !== undefined && currentLeaf !== options.expectedLeafMessageId) {
          if (!currentLeaf || !(await isAncestorOf(record.covers.toMessageId, currentLeaf))) {
            status = 'stale'
            return
          }
        }
        if (!currentLeaf || !(await isAncestorOf(record.covers.toMessageId, currentLeaf))) {
          status = 'stale'
          return
        }
        const activeOrdinal = active?.ordinal ?? 0
        if (record.ordinal !== record.baseOrdinal + 1 || record.baseOrdinal !== activeOrdinal) {
          status = 'stale'
          return
        }
        if (record.ordinal !== activeOrdinal + 1) {
          status = 'stale'
          return
        }
        if (summary.lastSeq < record.covers.toSeq) {
          status = 'stale'
          return
        }
        const fromMessage = await getMessageInTx(record.covers.fromMessageId)
        const toMessage = await getMessageInTx(record.covers.toMessageId)
        if (
          !fromMessage ||
          !toMessage ||
          fromMessage.seq !== record.covers.fromSeq ||
          toMessage.seq !== record.covers.toSeq
        ) {
          status = 'stale'
          return
        }
        if (!(await isAncestorOf(record.covers.fromMessageId, record.covers.toMessageId))) {
          status = 'stale'
          return
        }
        const fromParentId = fromMessage.parentId ?? null
        if (record.rebuild) {
          if (fromParentId !== null) {
            status = 'stale'
            return
          }
          if (active && record.covers.toSeq <= active.toSeq) {
            status = 'stale'
            return
          }
        } else if (active) {
          // 连续覆盖：起点必须在 active 覆盖之后，且首条父节点正是 active 的覆盖末尾
          // （允许分支稀疏导致的 fromSeq > active.toSeq+1，但拒绝窗口缺口覆盖 577.. 这类提交）。
          if (record.covers.fromSeq <= active.toSeq) {
            status = 'stale'
            return
          }
          if (fromParentId !== active.toMessageId) {
            status = 'stale'
            return
          }
        } else {
          // 无前序摘要：起点必须是当前可见路径首条（根，parentId===null）。
          if (fromParentId !== null || record.covers.fromSeq < 1) {
            status = 'stale'
            return
          }
        }
        const stored: StoredCompactionRecord = {
          ...record,
          key: compactionKey(sessionId, record.ordinal),
        }
        await tx.objectStore('sessionCompactions').put(stored)
        const nextActive: ActiveCompactionRef = {
          ordinal: record.ordinal,
          id: record.id,
          fromSeq: record.covers.fromSeq,
          toSeq: record.covers.toSeq,
          fromMessageId: record.covers.fromMessageId,
          toMessageId: record.covers.toMessageId,
          createdAt: record.createdAt,
        }
        summary.activeCompaction = nextActive
        summary.compactionCount = Math.max(summary.compactionCount, record.ordinal)
        if (options.clearJob !== false) {
          delete summary.compactionJob
        }
        await summaries.put(summary)
        status = 'committed'
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
  return status
}

// ---------------------------------------------------------------------------
// 历史导入暂存 / 提交（保持既有契约；提交时拆块写入正式存储）
// ---------------------------------------------------------------------------

const putFiles = async (store: 'files' | 'filesStaging', files: StoredFile[]) => {
  if (!files.length) {
    return
  }
  const tx = (await getDB()).transaction(store, 'readwrite')
  await Promise.all([...files.map((file) => tx.store.put(file)), tx.done])
}

export const saveFiles = (files: StoredFile[]): Promise<void> => putFiles('files', files)

export const loadFile = async (id: string): Promise<Blob | undefined> =>
  (await (await getDB()).get('files', id))?.blob

/** 清空导入暂存：开始导入前清除上次中断（如关闭页面）遗留的数据，导入失败后清除本次写入。 */
export const clearStaging = async (): Promise<void> => {
  const tx = (await getDB()).transaction(['sessionsStaging', 'filesStaging'], 'readwrite')
  await Promise.all([
    tx.objectStore('sessionsStaging').clear(),
    tx.objectStore('filesStaging').clear(),
    tx.done,
  ])
}

export const addStagingSessions = async (sessions: Session[]): Promise<void> => {
  if (!sessions.length) {
    return
  }
  const tx = (await getDB()).transaction('sessionsStaging', 'readwrite')
  await Promise.all([...sessions.map((session) => tx.store.add(session)), tx.done])
}

export const saveStagingFiles = (files: StoredFile[]): Promise<void> =>
  putFiles('filesStaging', files)

/** 回填 MIME，保留归档中的 isImage 标识。 */
export const updateStagingFileTypes = async (
  types: ReadonlyMap<string, string>,
  sessionIds: ReadonlySet<string>
): Promise<void> => {
  if (sessionIds.size === 0) {
    return
  }
  const tx = (await getDB()).transaction('sessionsStaging', 'readwrite')
  await Promise.all([
    (async () => {
      try {
        for (const id of sessionIds) {
          const session = await tx.store.get(id)
          if (!session) {
            continue
          }
          let changed = false
          for (const message of session.messages) {
            if (message.role !== 'user') {
              continue
            }
            for (const file of message.files) {
              const type = types.get(file.id) ?? ''
              if (file.mimeType !== type) {
                file.mimeType = type
                changed = true
              }
            }
          }
          if (changed) {
            await tx.store.put(session)
          }
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/**
 * 导入完成后用暂存替换正式数据：同一事务中替换分块会话、摘要、压缩记录、原件，并清空暂存。
 * 逐条游标读取暂存会话并拆块写入；事务失败时整体回滚，正式数据不变。
 */
export const commitStaging = async (): Promise<SessionSummary[]> => {
  const summaries: SessionSummary[] = []
  const db = await getDB()
  const tx = db.transaction(
    [
      'sessions',
      'sessionSummaries',
      'sessionChunks',
      'messageIndex',
      'sessionCompactions',
      'files',
      'sessionsStaging',
      'filesStaging',
    ],
    'readwrite'
  )
  try {
    // 只清空正式存储；暂存（sessionsStaging/filesStaging）保留供下面逐条迁移，结束再清空。
    for (const name of [
      'sessions',
      'sessionSummaries',
      'sessionChunks',
      'messageIndex',
      'sessionCompactions',
      'files',
    ] as const) {
      await tx.objectStore(name).clear()
    }
    for (
      let cursor = await tx.objectStore('sessionsStaging').openCursor();
      cursor;
      cursor = await cursor.continue()
    ) {
      const summary = await writeFullSession(tx as unknown as WritableTx, cursor.value as Session)
      summaries.push(toSessionSummary(summary))
    }
    for (
      let cursor = await tx.objectStore('filesStaging').openCursor();
      cursor;
      cursor = await cursor.continue()
    ) {
      await tx.objectStore('files').put(cursor.value as StoredFile)
    }
    await tx.objectStore('sessionsStaging').clear()
    await tx.objectStore('filesStaging').clear()
    await tx.done
  } catch (error) {
    abortTransaction(tx)
    throw error
  }
  return summaries
}

/** 本地存储失败不打断对话，只在控制台留痕 */
export const reportStorageError = (action: string) => (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error(`[storage] ${action} failed`, error)
}

export { withSeq, visiblePathFromLeaf }
