/**
 * Probe-only in-memory `idb` replacement.
 *
 * Supports multiple object stores per database and keyPath capture from the
 * upgrade callback (openDB(name, version, { upgrade(db, oldVersion, newVersion, tx) { db.createObjectStore(...) } })
 * → db.getAll(store)/get(store,key)/put(store,value)/delete(store,key)/transaction).
 * Also supports client-scoped databases for simulating two browser profiles in one
 * Node process: when `globalThis.__IDB_CLIENT__` is set, each client gets an isolated
 * copy of every database (same probe convention as `fetch`/`localStorage` mocks).
 *
 * Also counts store puts/getAll/getAllKeys on `globalThis.__IDB_MOCK_STATS__` (auto-compact probe).
 * Back-compat: single-store usage (miniapp storage) keeps working; `__resetIdb()` clears all.
 */
type KeyPath = string
type Store = Map<unknown, unknown>
type Database = { stores: Map<string, Store>; keyPaths: Map<string, KeyPath>; versions: Map<string, number> }

const databases = new Map<string, Database>()

type IdbStats = {
  puts: Record<string, number>
  getAll: Record<string, number>
  getAllKeys: Record<string, number>
}
const stats = (): IdbStats => {
  const g = globalThis as { __IDB_MOCK_STATS__?: IdbStats }
  if (!g.__IDB_MOCK_STATS__) {
    g.__IDB_MOCK_STATS__ = { puts: {}, getAll: {}, getAllKeys: {} }
  }
  return g.__IDB_MOCK_STATS__
}
const bump = (kind: keyof IdbStats, storeName: string) => {
  const s = stats()
  s[kind][storeName] = (s[kind][storeName] ?? 0) + 1
}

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
  const indexStub = {
    count: async (_key: unknown) => 0,
    getAll: async () => [],
    get: async () => undefined,
    getKey: async () => undefined,
    getAllKeys: async () => [],
    openCursor: async () => null,
  }
  return {
    indexNames: { contains: (_name: string) => false },
    getAll: async () => {
      bump('getAll', storeName)
      return [...s().values()].map((v) => structuredClone(v))
    },
    getAllKeys: async () => {
      bump('getAllKeys', storeName)
      return [...s().keys()]
    },
    get: async (key: unknown) => {
      if (!s().has(key)) {
        return undefined
      }
      return structuredClone(s().get(key))
    },
    put: async (value: unknown) => {
      bump('puts', storeName)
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
    index: (_indexName: string) => indexStub,
    openCursor: async (_range?: unknown, direction?: string) => {
      // Only default (ascending) and 'prev' cursor directions are needed.
      const entries = [...s().entries()].sort((a, b) => {
        if (a[0] === b[0]) return 0
        return String(a[0]) < String(b[0]) ? -1 : 1
      })
      if (direction === 'prev') {
        entries.reverse()
      }
      let position = 0
      const makeCursor = (): CursorRecord | null => {
        if (position >= entries.length) {
          return null
        }
        const [key, value] = entries[position] as [unknown, unknown]
        return {
          key,
          primaryKey: key,
          value: structuredClone(value),
          continue: async () => {
            position += 1
            return makeCursor()
          },
        }
      }
      return makeCursor()
    },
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
      indexNames: { contains: (_name: string) => false },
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
    getAllKeys: async (storeName: string) => handle(storeName).getAllKeys(),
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
          add: async (value: unknown) => sh.add(value),
          get: async (key: unknown) => sh.get(key),
          getAll: async () => sh.getAll(),
          clear: async () => sh.clear(),
          count: async () => sh.count(),
          index: (name: string) => sh.index(name),
          openCursor: async (range?: unknown, direction?: string) =>
            sh.openCursor(range, direction),
        },
        objectStore: (storeName: string) => handle(storeName),
        abort: () => {
          // Best-effort abort: snapshot stores are not rolled back in the mock.
        },
        done: Promise.resolve(),
      }
    },
  }
}

export { openDB }
