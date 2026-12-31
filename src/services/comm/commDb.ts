/**
 * comm 模块本地存储（IndexedDB `chat-demo`，v14）：`channels`（本地频道身份）与 `hostRoutes`（本地子域路由）。
 *
 * - 与 trade/tradeDb.ts 同一 DB_NAME/DB_VERSION/ensureChatDemoSchema；按 `__IDB_CLIENT__` 隔离（探针双账号）。
 * - 无 IndexedDB 环境（Node 探针）时按 client 维度内存回退（与 tradeDb 语义一致）。
 */
import { openDB } from 'idb'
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
  const keyPathFor = (name: string): string =>
    name === 'channels' ? 'channelId' : name === 'hostRoutes' ? 'key' : 'id'
  return {
    get: async (name, id) => store(name).get(id),
    getAll: async (name) => [...store(name).values()],
    put: async (name, value) => {
      const record = value as Record<string, unknown>
      const k = record[keyPathFor(name)] ?? record.id
      store(name).set(k as string, value)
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

export const getCommLocalDB = (): Promise<CommLocalDB> => {
  const key = `${clientId()}|${CHAT_DEMO_DB_NAME}`
  const cached = dbCache.get(key)
  if (cached) {
    return cached
  }
  if (typeof indexedDB === 'undefined') {
    const fallback = Promise.resolve(memDbFor(key))
    dbCache.set(key, fallback)
    return fallback
  }
  const promise = openDB(CHAT_DEMO_DB_NAME, CHAT_DEMO_DB_VERSION, {
    upgrade(db, _oldVersion, _newVersion, tx) {
      ensureChatDemoSchema(db as unknown as Parameters<typeof ensureChatDemoSchema>[0], tx)
    },
  })
    .then((db) => db as unknown as CommLocalDB)
    .catch((error: unknown) => {
      dbCache.delete(key)
      throw error
    })
  dbCache.set(key, promise)
  return promise
}

/** 测试/探针用：丢弃缓存连接与内存回退数据 */
export const resetCommLocalDbConnection = (): void => {
  dbCache.clear()
  memDbs.clear()
}

export const localListChannels = async (): Promise<LocalChannelRecord[]> => {
  const db = await getCommLocalDB()
  const all = (await db.getAll('channels')) as LocalChannelRecord[]
  return all.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
}

export const localGetChannel = async (channelId: string): Promise<LocalChannelRecord | undefined> => {
  const db = await getCommLocalDB()
  return (await db.get('channels', channelId)) as LocalChannelRecord | undefined
}

export const localPutChannel = async (record: LocalChannelRecord): Promise<void> => {
  const db = await getCommLocalDB()
  await db.put('channels', record)
}

export const localListHostRoutes = async (): Promise<LocalHostRouteRecord[]> => {
  const db = await getCommLocalDB()
  const all = (await db.getAll('hostRoutes')) as LocalHostRouteRecord[]
  return all.sort((a, b) => a.key.localeCompare(b.key))
}

export const localGetHostRoute = async (key: string): Promise<LocalHostRouteRecord | undefined> => {
  const db = await getCommLocalDB()
  return (await db.get('hostRoutes', key)) as LocalHostRouteRecord | undefined
}

export const localPutHostRoute = async (record: LocalHostRouteRecord): Promise<void> => {
  const db = await getCommLocalDB()
  await db.put('hostRoutes', record)
}

export const localDeleteHostRoute = async (key: string): Promise<boolean> => {
  const db = await getCommLocalDB()
  const existing = await db.get('hostRoutes', key)
  if (!existing) {
    return false
  }
  await db.delete('hostRoutes', key)
  return true
}
