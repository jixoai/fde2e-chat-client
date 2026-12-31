/**
 * 启动壳的 IndexedDB 访问层（主 bundle 可静态引入；只依赖 `idb` 与共享 schema）。
 *
 * - 与 chat/db.ts、trade/tradeDb.ts 共用 `chat-demo` DB 名称/版本与幂等 upgrade（ensureChatDemoSchema）；
 * - 只读写 `drafts` 与 `sessionSummaries`（仅 id/title/createdAt/updatedAt），不引入会话 store/分块模块。
 */
import { openDB, type IDBPDatabase } from 'idb'
import {
  CHAT_DEMO_DB_NAME,
  CHAT_DEMO_DB_VERSION,
  ensureChatDemoSchema,
  type LocalDraftRecord,
} from '../services/chat/schema.js'
import type { SessionSummary } from '../services/chat/types.js'

/** 新对话草稿的固定键（sessionId 为 null 时使用） */
export const NEW_DRAFT_KEY = '__new__'

/** sessionId → drafts 存储键（null 映射 `__new__`） */
export const draftKeyFor = (sessionId: string | null): string => sessionId ?? NEW_DRAFT_KEY

/** drafts 存储键 → sessionId（`__new__` 映射 null）；非法键返回 undefined */
export const sessionIdForDraftKey = (key: unknown): string | null | undefined => {
  if (typeof key !== 'string') {
    return undefined
  }
  if (key === NEW_DRAFT_KEY) {
    return null
  }
  if (!key || key.length > 256) {
    return undefined
  }
  return key
}

interface DraftDB {
  drafts: { key: string; value: LocalDraftRecord }
  sessionSummaries: { key: string; value: unknown }
}

let dbPromise: Promise<IDBPDatabase<DraftDB>> | null = null

const getDB = (): Promise<IDBPDatabase<DraftDB>> =>
  (dbPromise ??= openDB<DraftDB>(CHAT_DEMO_DB_NAME, CHAT_DEMO_DB_VERSION, {
    upgrade(db, _oldVersion, _newVersion, tx) {
      ensureChatDemoSchema(db as unknown as Parameters<typeof ensureChatDemoSchema>[0], tx)
    },
  }).catch((error: unknown) => {
    // 打开失败后允许重试，不复用已拒绝的 Promise。
    dbPromise = null
    throw error
  }))

/** 读取全部草稿行（壳启动一次性加载）。 */
export const loadAllDrafts = async (): Promise<LocalDraftRecord[]> => {
  const rows = await (await getDB()).getAll('drafts')
  return rows.flatMap((row): LocalDraftRecord[] => {
    if (!row || typeof row !== 'object') {
      return []
    }
    const record = row as Partial<LocalDraftRecord>
    if (typeof record.key !== 'string' || typeof record.text !== 'string') {
      return []
    }
    return [
      {
        key: record.key,
        text: record.text,
        updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : 0,
      },
    ]
  })
}

/** 写入一条草稿；空文本删除对应的行。 */
export const putDraft = async (key: string, text: string, updatedAt = Date.now()): Promise<void> => {
  if (!key) {
    return
  }
  const db = await getDB()
  if (!text || text.trim() === '') {
    await db.delete('drafts', key)
    return
  }
  await db.put('drafts', { key, text, updatedAt })
}

/** 删除一条草稿行。 */
export const deleteDraft = async (key: string): Promise<void> => {
  if (!key) {
    return
  }
  await (await getDB()).delete('drafts', key)
}

/** 清空全部草稿行（替换历史时）。 */
export const deleteAllDrafts = async (): Promise<void> => {
  await (await getDB()).clear('drafts')
}

/** 壳会话列表：只取 id/title/createdAt/updatedAt，按 updatedAt 降序。 */
export const loadShellSummaries = async (): Promise<SessionSummary[]> => {
  const rows = await (await getDB()).getAll('sessionSummaries')
  const summaries: SessionSummary[] = []
  for (const row of rows) {
    if (!row || typeof row !== 'object') {
      continue
    }
    const record = row as Record<string, unknown>
    if (typeof record.id !== 'string' || !record.id) {
      continue
    }
    const createdAt =
      typeof record.createdAt === 'number' && Number.isFinite(record.createdAt)
        ? record.createdAt
        : 0
    const updatedAt =
      typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
        ? record.updatedAt
        : createdAt
    summaries.push({
      id: record.id,
      title: typeof record.title === 'string' ? record.title : '',
      createdAt,
      updatedAt,
    })
  }
  return summaries.sort((a, b) => b.updatedAt - a.updatedAt)
}
