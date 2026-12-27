import { openDB, type IDBPDatabase } from 'idb'
import { injectHtmlApp, hashHtml, type HtmlInjection } from './inject.js'
import type { RuntimeAction } from './bridge.js'

/** 单条小程序记录（本机 IndexedDB，不上传） */
export type MiniAppRecord = {
  id: string
  name: string
  /** 用户导入的原始 HTML */
  html: string
  /** 注入 bridge runtime 后的 HTML（iframe srcdoc 用） */
  injectedHtml: string
  originalHash: string
  injectedHash: string
  runtimeVersion: number
  originalBytes: number
  /** 最近一次上报的页面标题与语义动作（列表展示用） */
  title?: string
  actions?: RuntimeAction[]
  createdAt: number
  updatedAt: number
}

export type MiniAppMeta = Pick<
  MiniAppRecord,
  'id' | 'name' | 'title' | 'actions' | 'createdAt' | 'updatedAt'
>

type MiniAppDB = {
  apps: { key: string; value: MiniAppRecord }
}

const DB_NAME = 'fde2e-miniapp'
const DB_VERSION = 1
const MAX_RECORDS = 50

let dbPromise: Promise<IDBPDatabase<MiniAppDB>> | null = null

const getDB = () =>
  (dbPromise ??= openDB<MiniAppDB>(DB_NAME, DB_VERSION, {
    upgrade(db) {
      if (!db.objectStoreNames.contains('apps')) {
        db.createObjectStore('apps', { keyPath: 'id' })
      }
    },
  }).catch((error: unknown) => {
    dbPromise = null
    throw error
  }))

const toMeta = (record: MiniAppRecord): MiniAppMeta => ({
  id: record.id,
  name: record.name,
  title: record.title,
  actions: record.actions ?? [],
  createdAt: record.createdAt,
  updatedAt: record.updatedAt,
})

export const appIdForHash = (originalHash: string): string => {
  const hex = originalHash.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 12).padEnd(12, '0')
  return `html-${hex}`
}

export const listMiniApps = async (): Promise<MiniAppMeta[]> => {
  const db = await getDB()
  const all = await db.getAll('apps')
  return all.map(toMeta).sort((a, b) => b.updatedAt - a.updatedAt)
}

export const getMiniApp = async (id: string): Promise<MiniAppRecord | undefined> => {
  const db = await getDB()
  return db.get('apps', id)
}

/** 从文本导入：校验 → 注入 → 写 IndexedDB。同原始哈希得到同一 id，重导入更新记录。 */
export const importMiniAppFromText = async (
  name: string,
  html: string
): Promise<{ ok: true; record: MiniAppRecord } | { ok: false; code: string; message: string }> => {
  let injection: HtmlInjection
  try {
    injection = await injectHtmlApp(html)
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'IMPORT_FAILED'
    const { htmlValidationMessage, HtmlValidationError } = await import('./inject.js')
    if (error instanceof HtmlValidationError) {
      return { ok: false, code, message: htmlValidationMessage(error.code) }
    }
    return { ok: false, code, message: 'HTML 导入失败，请检查文件' }
  }
  const id = appIdForHash(injection.originalHash)
  const db = await getDB()
  const existing = await db.get('apps', id)
  const now = Date.now()
  const record: MiniAppRecord = {
    id,
    name: name.replace(/\.html?$/i, '').slice(0, 64) || 'HTML 小程序',
    html,
    injectedHtml: injection.injectedHtml,
    originalHash: injection.originalHash,
    injectedHash: injection.injectedHash,
    runtimeVersion: injection.runtimeVersion,
    originalBytes: injection.originalBytes,
    title: existing?.title,
    actions: existing?.actions ?? [],
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
  await db.put('apps', record)
  // 控制记录上限：超出时删最久未更新的
  const metas = await listMiniApps()
  if (metas.length > MAX_RECORDS) {
    const stale = metas.slice(MAX_RECORDS)
    const tx = db.transaction('apps', 'readwrite')
    await Promise.all([...stale.map((item) => tx.store.delete(item.id)), tx.done])
  }
  return { ok: true, record }
}

/** 记录页面上报的标题与语义动作（节流：仅内容变化时写） */
export const updateMiniAppMeta = async (
  id: string,
  update: { title?: string; actions?: RuntimeAction[] }
): Promise<void> => {
  const db = await getDB()
  const existing = await db.get('apps', id)
  if (!existing) {return}
  const title = update.title?.trim() || existing.title
  const actions = update.actions ?? existing.actions ?? []
  const sameTitle = title === existing.title
  const sameActions = JSON.stringify(actions) === JSON.stringify(existing.actions ?? [])
  if (sameTitle && sameActions) {return}
  await db.put('apps', { ...existing, title, actions, updatedAt: existing.updatedAt })
}

export const deleteMiniApp = async (id: string): Promise<void> => {
  const db = await getDB()
  await db.delete('apps', id)
}

export { hashHtml }
