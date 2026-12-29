/**
 * Probe-only minimal in-memory `idb` replacement (only the surface used by
 * src/services/miniapp/storage.ts): openDB(name, version, { upgrade }) → db with
 * getAll/get/put/delete/transaction('apps','readwrite').store.delete + done.
 */
type StoreMap = Map<string, unknown>

const databases = new Map<string, StoreMap>()

export const __resetIdb = () => databases.clear()

const openDB = async (_name: string, _version: number, _options?: unknown) => {
  const key = `${_name}:${_version}`
  let store = databases.get(key)
  if (!store) {
    store = new Map<string, unknown>()
    databases.set(key, store)
  }
  const map: StoreMap = store
  return {
    getAll: async (_storeName: string) => [...map.values()].map((v) => structuredClone(v)),
    get: async (_storeName: string, id: string) =>
      map.has(id) ? structuredClone(map.get(id)) : undefined,
    put: async (_storeName: string, value: { id: string }) => {
      map.set(value.id, structuredClone(value))
    },
    delete: async (_storeName: string, id: string) => {
      map.delete(id)
    },
    transaction: (_storeNames: string | string[], _mode?: string) => ({
      store: {
        delete: async (id: string) => {
          map.delete(id)
        },
      },
      done: Promise.resolve(),
    }),
  }
}

export { openDB }
