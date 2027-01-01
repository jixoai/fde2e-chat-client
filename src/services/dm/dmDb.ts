/**
 * IndexedDB `fde2e-dm:<ownerAccountId>`（按登录账号分库）：
 * - v1：contacts / threads / messages / logs / inbox
 * - v2：增加 handshakes（历史 v1 已发布的浏览器库只含前 5 个 store，因此加 store 必须升版本）
 *
 * 注意：以后新增 object store 必须同步提升 DM_DB_VERSION —— 同版本 open 不会触发 upgrade，
 * 访问旧库中不存在的 store 会抛 `NotFoundError: ... object store was not found`。
 *
 * - contacts：key accountId（联系人本地目录 + 本次配对公钥 + 交易密码 KEK 包裹私钥；服务端不存关系）
 * - threads：key accountId（每个联系人一条线程，未读/最近消息时间）
 * - messages：key id，索引 threadId、createdAt
 * - logs：key `messageId:seq`，索引 messageId（签名日志链记录 + delivered 投递标记）
 * - inbox：key id（锁定状态下收到的待处理 relay 帧，解锁后 processPendingInbox 处理）
 * - handshakes：key accountId（进行中的握手：[A 侧] 待收 contact.accept 的临时密钥对与记录；[B 侧] 待确认/已同意记录）
 *
 * 正文明文仅存本地 IndexedDB（E2EE 针对传输与对端；删除/撤回时清空正文）。
 */
import { openDB, type IDBPDatabase } from 'idb'
import { getHiveToken, useHiveSession } from '../hive.js'
import type {
  DmContact,
  DmHandshakeRecord,
  DmInboxItem,
  DmMessage,
  DmThread,
  StoredDmLog,
} from './types.js'

/**
 * P1-4：按登录账号分库 `fde2e-dm:<ownerAccountId>`，同一浏览器切换账号互不可见。
 * 未登录时使用 `fde2e-dm:__anonymous__` 隔离库（服务层正常流程要求登录）。
 */
export const DM_DB_NAME = 'fde2e-dm'
export const DM_DB_VERSION = 2

/** 当前登录账号 id（owner 维度）；未登录返回 null */
export const dmOwnerAccountId = (): string | null => {
  if (!getHiveToken()) {
    return null
  }
  const account = useHiveSession.getState().account
  return account?.id ? String(account.id) : null
}

const ownerDbName = (): string => `${DM_DB_NAME}:${dmOwnerAccountId() ?? '__anonymous__'}`

type UnTypedStore = { createIndex: (name: string, keyPath: string) => unknown }

type DmDB = {
  contacts: { key: string; value: DmContact }
  threads: { key: string; value: DmThread }
  messages: { key: string; value: DmMessage }
  logs: { key: string; value: StoredDmLog }
  inbox: { key: string; value: DmInboxItem }
  handshakes: { key: string; value: DmHandshakeRecord }
}

// 按 client + 登录账号维度缓存连接：
// - 浏览器始终单 client，但账号切换时 DB 名随 owner 变化 → 天然隔离（同浏览器换账号零泄漏）；
// - 探针用 __IDB_CLIENT__ 模拟独立浏览器 profile（同账号不同 client 也是不同库）。
const dbCache = new Map<string, Promise<IDBPDatabase<DmDB>>>()
const clientId = (): string => {
  const value = (globalThis as { __IDB_CLIENT__?: unknown }).__IDB_CLIENT__
  return typeof value === 'string' && value ? value : 'default'
}

export const getDmDB = (): Promise<IDBPDatabase<DmDB>> => {
  const name = ownerDbName()
  const key = `${clientId()}|${name}`
  const cached = dbCache.get(key)
  if (cached) {
    return cached
  }
  const promise = openDB<DmDB>(name, DM_DB_VERSION, {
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
      if (!db.objectStoreNames.contains('handshakes')) {
        db.createObjectStore('handshakes', { keyPath: 'accountId' })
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

// handshakes ----------------------------------------------------------------

export const dbGetHandshake = async (accountId: string): Promise<DmHandshakeRecord | undefined> => {
  const db = await getDmDB()
  return db.get('handshakes', accountId)
}

export const dbGetAllHandshakes = async (): Promise<DmHandshakeRecord[]> => {
  const db = await getDmDB()
  return db.getAll('handshakes')
}

export const dbPutHandshake = async (record: DmHandshakeRecord): Promise<void> => {
  const db = await getDmDB()
  await db.put('handshakes', record)
}

export const dbDeleteHandshake = async (accountId: string): Promise<void> => {
  const db = await getDmDB()
  await db.delete('handshakes', accountId)
}
