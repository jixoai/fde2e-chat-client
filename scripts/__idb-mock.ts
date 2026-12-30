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
type Database = { stores: Map<string, Store>; keyPaths: Map<string, KeyPath>; versions: Map<string, number> }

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
    db = { stores: new Map(), keyPaths: new Map(), versions: new Map() }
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

type CursorRecord = { value: unknown; key: unknown; primaryKey: unknown; continue: () => Promise<CursorRecord | null> }

const storeHandle = (db: Database, storeName: string) => {
  const s = () => storeFor(db, storeName)
  return {
    getAll: async () => [...s().values()].map((v) => structuredClone(v)),
    getAllKeys: async () => [...s().keys()],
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
    add: async (value: unknown) => {
      const k = keyOf(db, storeName, value)
      if (s().has(k)) {
        throw new DOMException('ConstraintError', 'ConstraintError')
      }
      s().set(k, structuredClone(value))
      return k
    },
    delete: async (key: unknown) => {
      s().delete(key)
    },
    clear: async () => {
      s().clear()
    },
    count: async () => s().size,
    index: (indexName: string) => ({
      getAll: async (query?: unknown) => {
        const values = [...s().values()] as Array<Record<string, unknown>>
        if (query === undefined) {
          return values.map((v) => structuredClone(v))
        }
        return values
          .filter((v) => {
            const field = (v as { [k: string]: unknown })[indexName]
            if (Array.isArray(field)) {
              return field.includes(query)
            }
            return field === query
          })
          .map((v) => structuredClone(v))
      },
      getAllKeys: async (query?: unknown) => {
        const values = [...s().values()] as Array<Record<string, unknown>>
        return values
          .filter((v) => query === undefined || (v as { [k: string]: unknown })[indexName] === query)
          .map((v) => keyOf(db, storeName, v))
      },
      count: async (query?: unknown) => {
        const values = [...s().values()] as Array<Record<string, unknown>>
        return values.filter((v) => query === undefined || (v as { [k: string]: unknown })[indexName] === query).length
      },
      openCursor: async (range?: unknown) => {
        const all = [...s().entries()] as Array<[unknown, unknown]>
        let list = all
        if (range !== undefined) {
          // 兼容 IDBKeyRange.only / bound 的 downlevel 对象：{ lower, upper, only }
          const r = range as { only?: unknown; lower?: unknown; upper?: unknown }
          if (r && 'only' in r && r.only !== undefined) {
            list = all.filter(([, v]) => (v as { [k: string]: unknown })[indexName] === r.only)
          } else if (r && ('lower' in r || 'upper' in r)) {
            list = all.filter(([, v]) => {
              const val = (v as { [k: string]: unknown })[indexName] as string | number
              if (r.lower !== undefined && val < (r.lower as string | number)) return false
              if (r.upper !== undefined && val > (r.upper as string | number)) return false
              return true
            })
          }
        }
        let idx = 0
        const makeCursor = (): CursorRecord | null => {
          if (idx >= list.length) {
            return null
          }
          const [key, value] = list[idx] as [unknown, unknown]
          idx += 1
          return {
            value: structuredClone(value),
            key,
            primaryKey: key,
            continue: async () => makeCursor(),
          }
        }
        return makeCursor()
      },
    }),
  }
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

const openDB = async (
  name: string,
  version: number,
  options?: { upgrade?: (db: unknown, oldVersion: number, newVersion: number, tx: unknown) => void }
) => {
  const db = getDatabase(name, version)
  const upgradeDb = createUpgradeDb(db)
  // 记录首次打开的版本；重置/迁移场景可由 __resetVersion 模拟（探针用）
  const previousVersion = db.versions.get('opened') ?? 0
  // Always run upgrade (idempotent: createObjectStore only sets if missing)
  options?.upgrade?.(upgradeDb, previousVersion, version, {
    objectStore: (storeName: string) => storeHandle(db, storeName),
  })
  db.versions.set('opened', version)
  const handle = (storeName: string) => storeHandle(db, storeName)
  return {
    getAll: async (storeName: string) => handle(storeName).getAll(),
    get: async (storeName: string, key: unknown) => handle(storeName).get(key),
    put: async (storeName: string, value: unknown) => handle(storeName).put(value),
    add: async (storeName: string, value: unknown) => handle(storeName).add(value),
    delete: async (storeName: string, key: unknown) => handle(storeName).delete(key),
    clear: async (storeName: string) => handle(storeName).clear(),
    count: async (storeName: string) => handle(storeName).count(),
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
          clear: async () => sh.clear(),
        },
        objectStore: (storeName: string) => handle(storeName),
        done: Promise.resolve(),
      }
    },
  }
}

export { openDB }
