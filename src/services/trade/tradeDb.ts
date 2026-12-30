/**
 * 零存储本地交易存储（IndexedDB `chat-demo`）：products / orders / deliveries / goodsKeys。
 *
 * - 商品：`{id,sellerAccountId,sellerUsername,sellerDisplayName,name,description,priceCents,inputSchema,status,createdAt,updatedAt,kemPub}`；
 * - 商品加密公钥（商户口令）：随机生成 ML-KEM-768，私钥交易密码 KEK 包裹存在 goodsKeys；
 * - 订单：本地记录（买家侧 pending_payment→paid→completed/delivered；卖家侧收到订单→发货）；
 * - 交付：买家收到的解密交付数据（deliveries store，key=orderId）；
 * - 所有写操作按账号隔离（记录带 sellerAccountId/buyerAccountId，读取时按当前账号过滤）。
 */
import { openDB } from 'idb'
import { generateKeyPair, randomNonce } from '../e2ee/index.js'
import type {
  LocalDeliveryRecord,
  LocalGoodsKeyRecord,
  LocalOrderRecord,
  LocalProductRecord,
} from '../chat/schema.js'
import { CHAT_DEMO_DB_NAME, CHAT_DEMO_DB_VERSION, ensureChatDemoSchema } from '../chat/schema.js'

export type TradeLocalDB = {
  products: { key: string; value: LocalProductRecord }
  orders: { key: string; value: LocalOrderRecord }
  deliveries: { key: string; value: LocalDeliveryRecord }
  goodsKeys: { key: string; value: LocalGoodsKeyRecord }
}

type LocalDBLike = {
  get: (store: string, key: string) => Promise<unknown>
  getAll: (store: string) => Promise<unknown[]>
  put: (store: string, value: unknown) => Promise<unknown>
  delete: (store: string, key: string) => Promise<void>
}

const memDbs = new Map<string, Map<string, Map<string, unknown>>>()
const memDbFor = (key: string): LocalDBLike => {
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
    name === 'goodsKeys' ? 'accountId' : name === 'deliveries' ? 'orderId' : 'id'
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

const dbCache = new Map<string, Promise<LocalDBLike>>()
const clientId = (): string => {
  const value = (globalThis as { __IDB_CLIENT__?: unknown }).__IDB_CLIENT__
  return typeof value === 'string' && value ? value : 'default'
}

export const getTradeLocalDB = (): Promise<LocalDBLike> => {
  const key = `${clientId()}|${CHAT_DEMO_DB_NAME}`
  const cached = dbCache.get(key)
  if (cached) {
    return cached
  }
  // 无 IndexedDB 环境（Node 探针）：按 client 维度内存回退（与 idb mock 语义一致）
  if (typeof indexedDB === 'undefined') {
    const fallback = Promise.resolve(memDbFor(key))
    dbCache.set(key, fallback)
    return fallback
  }
  const promise = openDB<TradeLocalDB>(CHAT_DEMO_DB_NAME, CHAT_DEMO_DB_VERSION, {
    upgrade(db, _oldVersion, _newVersion, tx) {
      ensureChatDemoSchema(db as unknown as Parameters<typeof ensureChatDemoSchema>[0], tx)
    },
  }).then((db) => db as unknown as LocalDBLike).catch((error: unknown) => {
    dbCache.delete(key)
    throw error
  })
  dbCache.set(key, promise)
  return promise
}

/** 测试/探针用：丢弃缓存连接 */
export const resetTradeLocalDbConnection = (): void => {
  dbCache.clear()
  memDbs.clear()
}

const randomId = (prefix: string): string => {
  const cryptoObj = globalThis.crypto
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return `${prefix}-${cryptoObj.randomUUID()}`
  }
  return `${prefix}-${Date.now().toString(36)}-${randomNonce(8).replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}`
}

// ---------------------------------------------------------------------------
// 商品
// ---------------------------------------------------------------------------

export const localListProducts = async (): Promise<LocalProductRecord[]> => {
  const db = await getTradeLocalDB()
  const all = (await db.getAll('products')) as LocalProductRecord[]
  return all.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
}

export const localGetProduct = async (id: string): Promise<LocalProductRecord | undefined> => {
  const db = await getTradeLocalDB()
  return (await db.get('products', id)) as LocalProductRecord | undefined
}

export const localPutProduct = async (product: LocalProductRecord): Promise<void> => {
  const db = await getTradeLocalDB()
  await db.put('products', product)
}

export const localDeleteProduct = async (id: string): Promise<void> => {
  const db = await getTradeLocalDB()
  await db.delete('products', id)
}

// ---------------------------------------------------------------------------
// 商户口令密钥（goodsKeys）
// ---------------------------------------------------------------------------

export const localGetGoodsKey = async (accountId: string): Promise<LocalGoodsKeyRecord | undefined> => {
  const db = await getTradeLocalDB()
  return (await db.get('goodsKeys', accountId)) as LocalGoodsKeyRecord | undefined
}

export const localPutGoodsKey = async (record: LocalGoodsKeyRecord): Promise<void> => {
  const db = await getTradeLocalDB()
  await db.put('goodsKeys', record)
}

export const newGoodsKeyPair = (): ReturnType<typeof generateKeyPair> => generateKeyPair()

export const newId = randomId

// ---------------------------------------------------------------------------
// 订单
// ---------------------------------------------------------------------------

export const localListOrders = async (): Promise<LocalOrderRecord[]> => {
  const db = await getTradeLocalDB()
  const all = (await db.getAll('orders')) as LocalOrderRecord[]
  return all.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
}

export const localGetOrder = async (id: string): Promise<LocalOrderRecord | undefined> => {
  const db = await getTradeLocalDB()
  return (await db.get('orders', id)) as LocalOrderRecord | undefined
}

export const localPutOrder = async (order: LocalOrderRecord): Promise<void> => {
  const db = await getTradeLocalDB()
  await db.put('orders', order)
}

export const localDeleteOrder = async (id: string): Promise<void> => {
  const db = await getTradeLocalDB()
  await db.delete('orders', id)
}

// ---------------------------------------------------------------------------
// 交付（买家接收/解密后的交付数据）
// ---------------------------------------------------------------------------

export const localGetDelivery = async (orderId: string): Promise<LocalDeliveryRecord | undefined> => {
  const db = await getTradeLocalDB()
  return (await db.get('deliveries', orderId)) as LocalDeliveryRecord | undefined
}

export const localPutDelivery = async (record: LocalDeliveryRecord): Promise<void> => {
  const db = await getTradeLocalDB()
  await db.put('deliveries', record)
}
