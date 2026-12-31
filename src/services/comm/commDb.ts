/**
 * comm 模块本地存储（IndexedDB `chat-demo`，v15（v14=channels/hostRoutes，v15=drafts））：`channels`（本地频道身份 / 监听状态）与 `hostRoutes`（本地子域路由）。
 *
 * - 与 trade/tradeDb.ts 同一 DB_NAME/DB_VERSION/ensureChatDemoSchema；
 * - **按账号隔离**：所有记录带 `accountId`，存储 key 前缀 `${accountId}|`；读写/列举仅针对当前登录账号，
 *   旧的无 accountId 记录（Alpha 零兼容）被忽略；
 * - 缓存 key 含 `__IDB_CLIENT__` 与当前账号；无 IndexedDB 环境（Node 探针）时按 client 共享内存库回退
 *   （同一 client 下切账号仍是同一库、靠 accountId 过滤，与浏览器同库切账号语义一致）。
 */
import { openDB } from 'idb'
import { getHiveToken, useHiveSession } from '../hive.js'
import {
  CHAT_DEMO_DB_NAME,
  CHAT_DEMO_DB_VERSION,
  ensureChatDemoSchema,
  type LocalChannelRecord,
  type LocalHostRouteRecord,
} from '../chat/schema.js'

type CommLocalDB = {
  get: (store: string, key: string) => Promise<unknown>
  getAll: (store: string) => Promise<unknown[]>
  put: (store: string, value: unknown) => Promise<unknown>
  delete: (store: string, key: string) => Promise<void>
}

const memDbs = new Map<string, Map<string, Map<string, unknown>>>()

const memDbFor = (key: string): CommLocalDB => {
  let existing = memDbs.get(key)
  if (!existing) {
    existing = new Map()
    memDbs.set(key, existing)
  }
  const stores = existing
  const store = (name: string) => {
    let map = stores.get(name)
    if (!map) {
      map = new Map()
      stores.set(name, map)
    }
    return map
  }
  return {
    get: async (name, id) => store(name).get(id),
    getAll: async (name) => [...store(name).values()],
    put: async (name, value) => {
      const record = value as Record<string, unknown>
      const k = record.key ?? record.id
      if (typeof k !== 'string' || !k) {
        throw new Error(`commDb: missing key for store ${name}`)
      }
      store(name).set(k, value)
      return k
    },
    delete: async (name, id) => {
      store(name).delete(id)
    },
  }
}

const dbCache = new Map<string, Promise<CommLocalDB>>()
const clientId = (): string => {
  const value = (globalThis as { __IDB_CLIENT__?: unknown }).__IDB_CLIENT__
  return typeof value === 'string' && value ? value : 'default'
}

/** 当前登录账号 id（未登录返回 null） */
export const commAccountId = (): string | null => {
  if (!getHiveToken()) {
    return null
  }
  const account = useHiveSession.getState().account
  return account?.id ? String(account.id) : null
}

const requireAccountId = (): string => {
  const accountId = commAccountId()
  if (!accountId) {
    throw new Error('UNAUTHENTICATED')
  }
  return accountId
}

export const getCommLocalDB = (accountId?: string): Promise<CommLocalDB> => {
  const owner = accountId ?? commAccountId() ?? '__anonymous__'
  const cacheKey = `${clientId()}|${owner}|${CHAT_DEMO_DB_NAME}`
  const cached = dbCache.get(cacheKey)
  if (cached) {
    return cached
  }
  if (typeof indexedDB === 'undefined') {
    // 同一 client 共享一个内存库（模拟真实浏览器同库切账号）
    const fallback = Promise.resolve(memDbFor(`${clientId()}|${CHAT_DEMO_DB_NAME}`))
    dbCache.set(cacheKey, fallback)
    return fallback
  }
  const promise = openDB(CHAT_DEMO_DB_NAME, CHAT_DEMO_DB_VERSION, {
    upgrade(db, _oldVersion, _newVersion, tx) {
      ensureChatDemoSchema(db as unknown as Parameters<typeof ensureChatDemoSchema>[0], tx)
    },
  })
    .then((db) => db as unknown as CommLocalDB)
    .catch((error: unknown) => {
      dbCache.delete(cacheKey)
      throw error
    })
  dbCache.set(cacheKey, promise)
  return promise
}

/** 测试/探针用：丢弃缓存连接与内存回退数据 */
export const resetCommLocalDbConnection = (): void => {
  dbCache.clear()
  memDbs.clear()
}

export const channelRecordKey = (accountId: string, channelId: string): string => `${accountId}|${channelId}`

export const hostRouteRecordKey = (accountId: string, key: string): string => `${accountId}|${key}`

/** 当前账号的频道记录（本地身份 + 非本地频道监听状态混合；旧无 accountId 记录忽略） */
export const localListAllChannelRecords = async (accountId?: string): Promise<LocalChannelRecord[]> => {
  const owner = accountId ?? requireAccountId()
  const db = await getCommLocalDB(owner)
  const all = (await db.getAll('channels')) as LocalChannelRecord[]
  return all
    .filter((record) => record && record.accountId === owner && typeof record.channelId === 'string')
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
}

/** 当前账号的本地频道身份记录（含 signPubKey + wrappedSignSecretKey） */
export const localListChannels = async (accountId?: string): Promise<LocalChannelRecord[]> => {
  const all = await localListAllChannelRecords(accountId)
  return all.filter((record) => typeof record.signPubKey === 'string' && typeof record.wrappedSignSecretKey === 'string')
}

export const localGetChannel = async (channelId: string, accountId?: string): Promise<LocalChannelRecord | undefined> => {
  const owner = accountId ?? requireAccountId()
  const db = await getCommLocalDB(owner)
  const record = (await db.get('channels', channelRecordKey(owner, channelId))) as LocalChannelRecord | undefined
  return record && record.accountId === owner ? record : undefined
}

export const localPutChannel = async (record: LocalChannelRecord): Promise<void> => {
  const db = await getCommLocalDB(record.accountId)
  const storageKey = channelRecordKey(record.accountId, record.channelId)
  await db.put('channels', { ...record, key: storageKey })
}

/** 当前账号的自定义子域路由（旧无 accountId 记录忽略） */
export const localListHostRoutes = async (accountId?: string): Promise<LocalHostRouteRecord[]> => {
  const owner = accountId ?? requireAccountId()
  const db = await getCommLocalDB(owner)
  const all = (await db.getAll('hostRoutes')) as LocalHostRouteRecord[]
  return all
    .filter((record) => record && record.accountId === owner && typeof record.key === 'string')
    .sort((a, b) => `${a.method} ${a.path}`.localeCompare(`${b.method} ${b.path}`))
}

export const localGetHostRoute = async (
  key: string,
  accountId?: string
): Promise<LocalHostRouteRecord | undefined> => {
  const owner = accountId ?? requireAccountId()
  const db = await getCommLocalDB(owner)
  const record = (await db.get('hostRoutes', hostRouteRecordKey(owner, key))) as LocalHostRouteRecord | undefined
  return record && record.accountId === owner ? record : undefined
}

export const localPutHostRoute = async (record: LocalHostRouteRecord): Promise<void> => {
  const db = await getCommLocalDB(record.accountId)
  const prefix = `${record.accountId}|`
  const logical = record.key.startsWith(prefix) ? record.key.slice(prefix.length) : record.key
  const storageKey = hostRouteRecordKey(record.accountId, logical)
  await db.put('hostRoutes', { ...record, key: storageKey })
}

export const localDeleteHostRoute = async (key: string, accountId?: string): Promise<boolean> => {
  const owner = accountId ?? requireAccountId()
  const db = await getCommLocalDB(owner)
  const storageKey = hostRouteRecordKey(owner, key)
  const existing = await db.get('hostRoutes', storageKey)
  if (!existing) {
    return false
  }
  await db.delete('hostRoutes', storageKey)
  return true
}
