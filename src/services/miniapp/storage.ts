import { openDB, type IDBPDatabase } from 'idb'
import { injectHtmlApp, hashHtml, type HtmlInjection } from './inject.js'
import type { RuntimeAction } from './bridge.js'
import {
  validateMiniAppIcon,
  type ValidationResult,
} from './iconGen/validate.js'
import {
  MAX_ICON_PNG_CHARS,
  MAX_ICON_THUMB_CHARS,
  type MiniAppIcon,
} from './iconGen/types.js'

/** 单条小程序记录（本机 IndexedDB，不上传） */
export type MiniAppRecord = {
  id: string
  name: string
  /** 可选描述（智能体编辑元数据 / 用户备注） */
  description?: string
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
  /** 应用图标（液态玻璃图标生成器规格 + PNG 缓存，本地存储不落服务端） */
  icon?: MiniAppIcon
  createdAt: number
  updatedAt: number
}

export type MiniAppMeta = Pick<
  MiniAppRecord,
  'id' | 'name' | 'description' | 'title' | 'actions' | 'icon' | 'createdAt' | 'updatedAt' | 'originalBytes'
> & {
  /** 记录是否真实存有 PNG/thumb 缓存（meta.icon 已剥离大串，用布尔告知真实存在性） */
  hasPng?: boolean
  hasThumb?: boolean
}

export type ImportMiniAppOptions = {
  /** 可选描述（缺省保持旧记录描述或空） */
  description?: string
  /** 可选图标（仅新建记录时采用；已有记录保留既有 icon；非法图标忽略） */
  icon?: MiniAppIcon
}

type MiniAppDB = {
  apps: { key: string; value: MiniAppRecord }
}

const DB_NAME = 'fde2e-miniapp'
export const DB_VERSION = 2
const MAX_RECORDS = 50
const MAX_NAME_LENGTH = 64
const MAX_DESCRIPTION_LENGTH = 500

let dbPromise: Promise<IDBPDatabase<MiniAppDB>> | null = null

/** 探针/测试用：关闭当前数据库连接缓存（配合 idb mock reset 后重新触发 upgrade） */
export const __resetMiniAppDbConnection = (): void => {
  dbPromise = null
}

const getDB = () =>
  (dbPromise ??= openDB<MiniAppDB>(DB_NAME, DB_VERSION, {
    // v1 → v2：幂等升级（仅确保 apps store 存在；旧记录原样保留，缺 icon 的旧记录由 UI 默认图标兜底）
    upgrade(db) {
      if (!db.objectStoreNames.contains('apps')) {
        db.createObjectStore('apps', { keyPath: 'id' })
      }
    },
  }).catch((error: unknown) => {
    dbPromise = null
    throw error
  }))

/**
 * 列表 meta 用图标摘要：去掉 1024 PNG 大串与 128 thumb（UI 仍可通过 meta 的 layers 规格按需渲染）；
 * 完整 png/thumb 只保留在 MiniAppRecord（getMiniApp），不进入 meta/工具结果。
 */
const metaIcon = (icon: MiniAppIcon): MiniAppIcon => {
  const { png: _png, thumb: _thumb, ...rest } = icon
  void _png
  void _thumb
  return rest
}

const toMeta = (record: MiniAppRecord): MiniAppMeta => ({
  id: record.id,
  name: record.name,
  ...(record.description ? { description: record.description } : {}),
  title: record.title,
  actions: record.actions ?? [],
  ...(record.icon ? { icon: metaIcon(record.icon) } : {}),
  ...(record.icon ? { hasPng: Boolean(record.icon.png), hasThumb: Boolean(record.icon.thumb) } : {}),
  createdAt: record.createdAt,
  updatedAt: record.updatedAt,
  originalBytes: record.originalBytes,
})

export const appIdForHash = (originalHash: string): string => {
  const hex = originalHash.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 12).padEnd(12, '0')
  return `html-${hex}`
}

const cleanName = (name: string): string =>
  name.replace(/\.html?$/i, '').trim().slice(0, MAX_NAME_LENGTH) || 'HTML 小程序'

const cleanDescription = (description: string): string =>
  description.trim().slice(0, MAX_DESCRIPTION_LENGTH)

/** 规范化图标（失败返回 undefined，不抛错）：保留已缓存的 png/thumb（若合法） */
const cleanIcon = (input: unknown): MiniAppIcon | undefined => {
  const checked = validateMiniAppIcon(input)
  if (!checked.ok) {
    return undefined
  }
  const icon = checked.value
  const raw = input as { png?: unknown; thumb?: unknown }
  if (
    typeof raw?.png === 'string' &&
    raw.png.startsWith('data:image/png;base64,') &&
    raw.png.length <= MAX_ICON_PNG_CHARS
  ) {
    icon.png = raw.png
  }
  if (
    typeof raw?.thumb === 'string' &&
    raw.thumb.startsWith('data:image/png;base64,') &&
    raw.thumb.length <= MAX_ICON_THUMB_CHARS
  ) {
    icon.thumb = raw.thumb
  }
  return icon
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

/** 校验 + 注入，返回注入结果或可读错误（供 import/updateHtml 复用） */
const validateAndInject = async (
  html: string
): Promise<
  | { ok: true; injection: HtmlInjection }
  | { ok: false; code: string; message: string }
> => {
  try {
    return { ok: true, injection: await injectHtmlApp(html) }
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : 'IMPORT_FAILED'
    const { htmlValidationMessage, HtmlValidationError } = await import('./inject.js')
    if (error instanceof HtmlValidationError) {
      return { ok: false, code, message: htmlValidationMessage(error.code) }
    }
    return { ok: false, code, message: 'HTML 导入失败，请检查文件' }
  }
}

/** 校验单文件 HTML（validate + inject）；供 miniapp_update 先校验后写入保证原子性 */
export const validateMiniAppHtml = validateAndInject

/** 按原始内容哈希查找已存在记录（同内容可能因历史编辑/重命名换了 id，取 originalHash 命中者） */
const findRecordByOriginalHash = async (
  db: IDBPDatabase<MiniAppDB>,
  originalHash: string
): Promise<MiniAppRecord | undefined> => {
  const all = await db.getAll('apps')
  return all.find((record) => record.originalHash === originalHash)
}

/**
 * 从文本导入：校验 → 注入 → 写 IndexedDB。
 * 同原始哈希得到同一 id，重导入更新记录；已有记录的 name/description 保留（不被空/默认值覆盖），
 * 新记录使用传入值。
 */
export const importMiniAppFromText = async (
  name: string,
  html: string,
  options: ImportMiniAppOptions = {}
): Promise<{ ok: true; record: MiniAppRecord } | { ok: false; code: string; message: string }> => {
  const checked = await validateAndInject(html)
  if (!checked.ok) {
    return checked
  }
  const { injection } = checked
  const db = await getDB()
  // P2-6：按 originalHash 查找可能存在的旧记录（含编辑换过 hash 后回退到原内容的情况）
  const existing = (await db.get('apps', appIdForHash(injection.originalHash))) ??
    (await findRecordByOriginalHash(db, injection.originalHash))
  const id = existing?.id ?? appIdForHash(injection.originalHash)
  const now = Date.now()
  const nameValue = cleanName(name)
  const description =
    options.description !== undefined && cleanDescription(options.description)
      ? cleanDescription(options.description)
      : existing?.description
  // P2-3：已有记录保留既有 icon（用户自定义 icon/png/thumb 不被预设重导入覆盖）；仅新记录采用 options.icon
  const icon = existing?.icon ?? (options.icon !== undefined ? cleanIcon(options.icon) : undefined)
  const record: MiniAppRecord = {
    id,
    // 已有记录优先保留既有 name（重导入同一内容不改名）；新记录用传入 name
    name: existing?.name ?? nameValue,
    ...(description ? { description } : {}),
    ...(icon ? { icon } : {}),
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
  update: { title?: string; actions?: RuntimeAction[]; name?: string; description?: string }
): Promise<void> => {
  const db = await getDB()
  const existing = await db.get('apps', id)
  if (!existing) {return}
  const title = update.title?.trim() || existing.title
  const actions = update.actions ?? existing.actions ?? []
  const name = update.name !== undefined ? cleanName(update.name) : existing.name
  const description =
    update.description !== undefined
      ? cleanDescription(update.description)
      : existing.description
  const sameTitle = title === existing.title
  const sameActions = JSON.stringify(actions) === JSON.stringify(existing.actions ?? [])
  const sameName = name === existing.name
  const sameDescription = (description ?? '') === (existing.description ?? '')
  if (sameTitle && sameActions && sameName && sameDescription) {return}
  await db.put('apps', {
    ...existing,
    name,
    ...(description ? { description } : {}),
    ...(description ? {} : { description: undefined }),
    title,
    actions,
    updatedAt: existing.updatedAt,
  })
}

/**
 * 编辑元数据（name / description）：不重新校验 HTML、不改 id 与 updatedAt 以外的内容。
 * 找不到记录返回 null。
 */
export const updateMiniAppMetadata = async (
  id: string,
  update: { name?: string; description?: string }
): Promise<{ ok: true; record: MiniAppRecord } | { ok: false; code: string; message: string }> => {
  const db = await getDB()
  const existing = await db.get('apps', id)
  if (!existing) {
    return { ok: false, code: 'MINIAPP_NOT_FOUND', message: '小程序不存在或已被删除' }
  }
  const name = update.name !== undefined ? cleanName(update.name) : existing.name
  const description =
    update.description !== undefined ? cleanDescription(update.description) : existing.description
  const record: MiniAppRecord = {
    ...existing,
    name,
    ...(description ? { description } : {}),
  }
  if (!description) {
    delete record.description
  }
  record.updatedAt = Date.now()
  await db.put('apps', record)
  return { ok: true, record }
}

/**
 * 编辑源码：重新校验 + 注入；保持 id 不变（不因内容变化换 id），更新
 * originalHash/injectedHash/injectedHtml/runtimeVersion/originalBytes 与 updatedAt。
 * 找不到记录返回 MINIAPP_NOT_FOUND；HTML 校验失败返回校验错误码与可读消息。
 */
export const updateMiniAppHtml = async (
  id: string,
  html: string
): Promise<
  | { ok: true; record: MiniAppRecord }
  | { ok: false; code: string; message: string }
> => {
  const db = await getDB()
  const existing = await db.get('apps', id)
  if (!existing) {
    return { ok: false, code: 'MINIAPP_NOT_FOUND', message: '小程序不存在或已被删除' }
  }
  const checked = await validateAndInject(html)
  if (!checked.ok) {
    return checked
  }
  const { injection } = checked
  const record: MiniAppRecord = {
    ...existing,
    html,
    injectedHtml: injection.injectedHtml,
    originalHash: injection.originalHash,
    injectedHash: injection.injectedHash,
    runtimeVersion: injection.runtimeVersion,
    originalBytes: injection.originalBytes,
    updatedAt: Date.now(),
  }
  await db.put('apps', record)
  return { ok: true, record }
}

/**
 * 原子编辑源码（代码编辑工具用）：先在内存中校验+注入（失败不写任何字段），通过后按 id 覆盖 html，
 * 保持 id/name/description/title/actions/createdAt 不变；返回新 record（用于 syncInstanceRecord 与 lint）。
 * 与 updateMiniAppHtml 的差别：返回带注入结果的新记录，失败不落库；记录不存在时 MINIAPP_NOT_FOUND。
 */
export const replaceMiniAppHtml = async (
  id: string,
  nextHtml: string,
  options: { touch?: boolean } = {}
): Promise<
  | { ok: true; record: MiniAppRecord; injection: HtmlInjection }
  | { ok: false; code: string; message: string }
> => {
  const db = await getDB()
  const existing = await db.get('apps', id)
  if (!existing) {
    return { ok: false, code: 'MINIAPP_NOT_FOUND', message: '小程序不存在或已被删除' }
  }
  const checked = await validateAndInject(nextHtml)
  if (!checked.ok) {
    return checked
  }
  const { injection } = checked
  const record: MiniAppRecord = {
    ...existing,
    html: nextHtml,
    injectedHtml: injection.injectedHtml,
    originalHash: injection.originalHash,
    injectedHash: injection.injectedHash,
    runtimeVersion: injection.runtimeVersion,
    originalBytes: injection.originalBytes,
    updatedAt: options.touch === false ? existing.updatedAt : Date.now(),
  }
  await db.put('apps', record)
  return { ok: true, record, injection }
}

/**
 * 写入小程序图标（含可选 1024 PNG / 128 缩略缓存）：校验 icon 规格，非法返回 E_VALIDATION 且不写库；
 * 记录不存在返回 MINIAPP_NOT_FOUND。不改 updatedAt 以外的其他字段。
 */
export const updateMiniAppIcon = async (
  id: string,
  icon: MiniAppIcon,
  png?: string
): Promise<
  | { ok: true; record: MiniAppRecord }
  | { ok: false; code: string; message: string }
> => {
  const checked: ValidationResult<MiniAppIcon> = validateMiniAppIcon(icon)
  if (!checked.ok) {
    return { ok: false, code: checked.code, message: checked.message }
  }
  const next = checked.value
  if (png !== undefined) {
    if (
      typeof png !== 'string' ||
      !png.startsWith('data:image/png;base64,') ||
      png.length > MAX_ICON_PNG_CHARS
    ) {
      return { ok: false, code: 'E_VALIDATION', message: 'png 必须是 ≤4MB 的 PNG dataURL' }
    }
    next.png = png
  } else if (icon.png !== undefined) {
    next.png = icon.png
  }
  if (icon.thumb !== undefined) {
    next.thumb = icon.thumb
  }
  const db = await getDB()
  const existing = await db.get('apps', id)
  if (!existing) {
    return { ok: false, code: 'MINIAPP_NOT_FOUND', message: '小程序不存在或已被删除' }
  }
  const record: MiniAppRecord = {
    ...existing,
    icon: next,
    updatedAt: Date.now(),
  }
  await db.put('apps', record)
  return { ok: true, record }
}

export const deleteMiniApp = async (id: string): Promise<void> => {
  const db = await getDB()
  await db.delete('apps', id)
}

export { hashHtml }
