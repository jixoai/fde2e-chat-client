/**
 * IndexedDB `fde2e-dm`（v1）：contacts / threads / messages / logs / inbox。
 *
 * - contacts：key accountId（联系人本地目录，服务端不存关系）
 * - threads：key accountId（每个联系人一条线程，未读/最近消息时间）
 * - messages：key id，索引 threadId、createdAt
 * - logs：key `messageId:seq`，索引 messageId（签名日志链记录 + delivered 投递标记）
 * - inbox：key id（锁定状态下收到的待处理 relay 帧，解锁后 processPendingInbox 处理）
 *
 * 正文明文仅存本地 IndexedDB（E2EE 针对传输与对端；删除/撤回时清空正文）。
 */
import { openDB, type IDBPDatabase } from 'idb'
import type { DmContact, DmInboxItem, DmMessage, DmThread, StoredDmLog } from './types.js'

export const DM_DB_NAME = 'fde2e-dm'
export const DM_DB_VERSION = 1

type UnTypedStore = { createIndex: (name: string, keyPath: string) => unknown }

type DmDB = {
  contacts: { key: string; value: DmContact }
  threads: { key: string; value: DmThread }
  messages: { key: string; value: DmMessage }
  logs: { key: string; value: StoredDmLog }
  inbox: { key: string; value: DmInboxItem }
}

// 按 client 维度缓存连接：浏览器始终单 client；探针用 __IDB_CLIENT__ 模拟多账号隔离
const dbCache = new Map<string, Promise<IDBPDatabase<DmDB>>>()
const cacheKey = (): string => {
  const value = (globalThis as { __IDB_CLIENT__?: unknown }).__IDB_CLIENT__
  return typeof value === 'string' && value ? value : 'default'
}

export const getDmDB = (): Promise<IDBPDatabase<DmDB>> => {
  const key = cacheKey()
  const cached = dbCache.get(key)
  if (cached) {
    return cached
  }
  const promise = openDB<DmDB>(DM_DB_NAME, DM_DB_VERSION, {
    upgrade(db) {
      if (!db.objectStoreNames.contains('contacts')) {
        db.createObjectStore('contacts', { keyPath: 'accountId' })
      }
      if (!db.objectStoreNames.contains('threads')) {
        db.createObjectStore('threads', { keyPath: 'accountId' })
      }
      if (!db.objectStoreNames.contains('messages')) {
        const store = db.createObjectStore('messages', { keyPath: 'id' })
        ;(store as UnTypedStore).createIndex('threadId', 'threadId')
        ;(store as UnTypedStore).createIndex('createdAt', 'createdAt')
      }
      if (!db.objectStoreNames.contains('logs')) {
        const store = db.createObjectStore('logs', { keyPath: 'key' })
        ;(store as UnTypedStore).createIndex('messageId', 'messageId')
      }
      if (!db.objectStoreNames.contains('inbox')) {
        db.createObjectStore('inbox', { keyPath: 'id' })
      }
    },
  }).catch((error: unknown) => {
    dbCache.delete(key)
    throw error
  })
  dbCache.set(key, promise)
  return promise
}

/** 测试/探针用：丢弃缓存的 DB 连接（mock 重置后重新 open） */
export const resetDmDbConnection = (): void => {
  dbCache.clear()
}

export const logKey = (messageId: string, seq: number): string => `${messageId}:${seq}`

// contacts ------------------------------------------------------------------

export const dbGetContact = async (accountId: string): Promise<DmContact | undefined> => {
  const db = await getDmDB()
  return db.get('contacts', accountId)
}

export const dbGetAllContacts = async (): Promise<DmContact[]> => {
  const db = await getDmDB()
  return db.getAll('contacts')
}

export const dbPutContact = async (contact: DmContact): Promise<void> => {
  const db = await getDmDB()
  await db.put('contacts', contact)
}

export const dbDeleteContact = async (accountId: string): Promise<void> => {
  const db = await getDmDB()
  await db.delete('contacts', accountId)
}

// threads -------------------------------------------------------------------

export const dbGetThread = async (accountId: string): Promise<DmThread | undefined> => {
  const db = await getDmDB()
  return db.get('threads', accountId)
}

export const dbGetAllThreads = async (): Promise<DmThread[]> => {
  const db = await getDmDB()
  return db.getAll('threads')
}

export const dbPutThread = async (thread: DmThread): Promise<void> => {
  const db = await getDmDB()
  await db.put('threads', thread)
}

export const dbDeleteThread = async (accountId: string): Promise<void> => {
  const db = await getDmDB()
  await db.delete('threads', accountId)
}

// messages ------------------------------------------------------------------

export const dbGetMessage = async (id: string): Promise<DmMessage | undefined> => {
  const db = await getDmDB()
  return db.get('messages', id)
}

export const dbGetAllMessages = async (): Promise<DmMessage[]> => {
  const db = await getDmDB()
  return db.getAll('messages')
}

export const dbPutMessage = async (message: DmMessage): Promise<void> => {
  const db = await getDmDB()
  await db.put('messages', message)
}

export const dbDeleteMessage = async (id: string): Promise<void> => {
  const db = await getDmDB()
  await db.delete('messages', id)
}

// logs ----------------------------------------------------------------------

export const dbPutLog = async (record: StoredDmLog): Promise<void> => {
  const db = await getDmDB()
  await db.put('logs', record)
}

export const dbGetLog = async (messageId: string, seq: number): Promise<StoredDmLog | undefined> => {
  const db = await getDmDB()
  return db.get('logs', logKey(messageId, seq))
}

export const dbGetAllLogs = async (): Promise<StoredDmLog[]> => {
  const db = await getDmDB()
  return db.getAll('logs')
}

export const dbDeleteLog = async (key: string): Promise<void> => {
  const db = await getDmDB()
  await db.delete('logs', key)
}

export const dbGetLogsByMessage = async (messageId: string): Promise<StoredDmLog[]> => {
  const db = await getDmDB()
  // 不使用 index 以兼容最小 IDB mock；logs 体量小，按 messageId 过滤并按 seq 排序
  const all = await db.getAll('logs')
  return all.filter((item) => item.messageId === messageId).sort((a, b) => a.seq - b.seq)
}

// inbox ---------------------------------------------------------------------

export const dbGetInbox = async (id: string): Promise<DmInboxItem | undefined> => {
  const db = await getDmDB()
  return db.get('inbox', id)
}

export const dbGetAllInbox = async (): Promise<DmInboxItem[]> => {
  const db = await getDmDB()
  return db.getAll('inbox')
}

export const dbPutInbox = async (item: DmInboxItem): Promise<void> => {
  const db = await getDmDB()
  await db.put('inbox', item)
}

export const dbDeleteInbox = async (id: string): Promise<void> => {
  const db = await getDmDB()
  await db.delete('inbox', id)
}
