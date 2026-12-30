/**
 * Probe-only in-memory `idb` replacement.
 *
 * Supports multiple object stores per database and keyPath capture from the
 * upgrade callback (openDB(name, version, { upgrade(db) { db.createObjectStore(...) } })
 * → db.getAll(store)/get(store,key)/put(store,value)/delete(store,key)/transaction).
 * Also supports client-scoped databases for simulating two browser profiles in one
 * Node process: when `globalThis.__IDB_CLIENT__` is set, each client gets an isolated
 * copy of every database (same probe convention as `fetch`/`localStorage` mocks).
 *
 * Back-compat: single-store usage (miniapp storage) keeps working; `__resetIdb()` clears all.
 */
type KeyPath = string
type Store = Map<unknown, unknown>
type Database = { stores: Map<string, Store>; keyPaths: Map<string, KeyPath> }

const databases = new Map<string, Database>()

export const __resetIdb = (): void => {
  databases.clear()
}

const currentClient = (): string => {
  const value = (globalThis as { __IDB_CLIENT__?: unknown }).__IDB_CLIENT__
  return typeof value === 'string' && value ? value : 'default'
}

const dbKey = (name: string, version: number): string => `${currentClient()}|${name}:${version}`

const getDatabase = (name: string, version: number): Database => {
  const key = dbKey(name, version)
  let db = databases.get(key)
  if (!db) {
    db = { stores: new Map(), keyPaths: new Map() }
    databases.set(key, db)
  }
  return db
}

const storeFor = (db: Database, storeName: string): Store => {
  let store = db.stores.get(storeName)
  if (!store) {
    store = new Map()
    db.stores.set(storeName, store)
  }
  return store
}

const keyOf = (db: Database, storeName: string, value: unknown): unknown => {
  const keyPath = db.keyPaths.get(storeName) ?? 'id'
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    if (record[keyPath] !== undefined) {
      return record[keyPath]
    }
    if (record.id !== undefined) {
      return record.id
    }
  }
  throw new Error(`idb-mock: missing key ${keyPath} for store ${storeName}`)
}

const createUpgradeDb = (db: Database) => ({
  objectStoreNames: { contains: (name: string) => db.stores.has(name) },
  createObjectStore: (name: string, options?: { keyPath?: string }) => {
    db.stores.set(name, db.stores.get(name) ?? new Map())
    if (options?.keyPath) {
      db.keyPaths.set(name, options.keyPath)
    }
    return {
      createIndex: (_indexName: string, _keyPath: string) => undefined,
    }
  },
})

const storeHandle = (db: Database, storeName: string) => {
  const s = () => storeFor(db, storeName)
  return {
    getAll: async () => [...s().values()].map((v) => structuredClone(v)),
    get: async (key: unknown) => {
      if (!s().has(key)) {
        return undefined
      }
      return structuredClone(s().get(key))
    },
    put: async (value: unknown) => {
      s().set(keyOf(db, storeName, value), structuredClone(value))
      return keyOf(db, storeName, value)
    },
    delete: async (key: unknown) => {
      s().delete(key)
    },
  }
}

const openDB = async (name: string, version: number, options?: { upgrade?: (db: unknown) => void }) => {
  const db = getDatabase(name, version)
  const upgradeDb = createUpgradeDb(db)
  // Always run upgrade (idempotent: createObjectStore only sets if missing)
  options?.upgrade?.(upgradeDb)
  const handle = (storeName: string) => storeHandle(db, storeName)
  return {
    getAll: async (storeName: string) => handle(storeName).getAll(),
    get: async (storeName: string, key: unknown) => handle(storeName).get(key),
    put: async (storeName: string, value: unknown) => handle(storeName).put(value),
    delete: async (storeName: string, key: unknown) => handle(storeName).delete(key),
    objectStoreNames: { contains: (n: string) => db.stores.has(n) },
    transaction: (storeNames: string | string[], _mode?: string) => {
      const primary = Array.isArray(storeNames) ? storeNames[0] ?? '' : storeNames
      const sh = handle(primary)
      return {
        // legacy surface used by miniapp storage: tx.store.delete(id)
        store: {
          delete: async (key: unknown) => sh.delete(key),
          put: async (value: unknown) => sh.put(value),
          get: async (key: unknown) => sh.get(key),
          getAll: async () => sh.getAll(),
        },
        objectStore: (storeName: string) => handle(storeName),
        done: Promise.resolve(),
      }
    },
  }
}

export { openDB }
