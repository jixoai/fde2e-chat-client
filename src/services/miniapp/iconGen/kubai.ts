/**
 * kubai 图标基地（按需加载）。
 *
 * - `searchKubaiIcons(query)`：读取 kubai line 图标目录（name/category/tags 过滤）；
 * - `loadKubaiPath(name)`：按名字取 line 图标的 2px 档 `<path d>`，带缓存；
 * - `searchKubaiDuotoneIcons(query)` / `loadKubaiLayers(name)`：duotone 分层素材（2..7 个语义层，`back` 是 kubai 的淡色 tone 标记、不保证是第 0 层，
 *   每层 { d, mode, strokeWidth?, back? }；AI 可据此理解分层再自己写 path 或直接做多层玻璃）；
 * - 数据来自仓库内的索引 JSON（`kubaiCatalog.json` / `kubaiPaths.json`，由
 *   `scripts/gen-kubai-index.mjs` 从 `kubai-icons@0.38.0`（MIT）生成并提交），
 *   运行时动态 import 为 2 个独立 async chunk —— 不依赖 node_modules 的 `.pnpm` 物理路径，
 *   也不产生 1663 个单图标 chunk（避免 CI/上传/CDN 文件数成本）。
 * - 索引缺失/加载失败：`loadKubaiPath` 安全返回 null；`searchKubaiIcons` 返回 []。
 *   更新 kubai 版本时重跑 `node scripts/gen-kubai-index.mjs` 即可。
 */
import { isValidKubaiName } from './validate.js'

export type KubaiIconMeta = {
  name: string
  category: string
  tags: string[]
}

const KUBI_VIEWBOX = '0 0 24 24'

type PathMap = Record<string, string>
type CatalogList = KubaiIconMeta[]

const loadPaths = async (): Promise<PathMap | null> => {
  try {
    const mod = (await import('./kubaiPaths.json')) as { default?: unknown }
    const value = mod.default
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as PathMap
    }
    return null
  } catch {
    return null
  }
}

const loadCatalogList = async (): Promise<CatalogList | null> => {
  try {
    const mod = (await import('./kubaiCatalog.json')) as { default?: unknown }
    const value = mod.default
    if (!Array.isArray(value)) {
      return null
    }
    const out: CatalogList = []
    for (const item of value) {
      if (!item || typeof item !== 'object') {
        continue
      }
      const rec = item as Record<string, unknown>
      if (typeof rec.name !== 'string' || !isValidKubaiName(rec.name)) {
        continue
      }
      out.push({
        name: rec.name,
        category: typeof rec.category === 'string' ? rec.category : '',
        tags: Array.isArray(rec.tags)
          ? rec.tags.filter((tag): tag is string => typeof tag === 'string')
          : [],
      })
    }
    return out
  } catch {
    return null
  }
}

export type KubaiLayerSpec = { id: string; mode: 'fill' | 'stroke'; strokeWidth?: number; back?: boolean; d: string }

const pathCache = new Map<string, { d: string; viewBox: string } | null>()
const layersCache = new Map<string, { layers: KubaiLayerSpec[]; viewBox: string } | null>()
let pathsPromise: Promise<PathMap | null> | null = null
let catalogPromise: Promise<CatalogList | null> | null = null
let layersPromise: Promise<Record<string, KubaiLayerSpec[]> | null> | null = null
let duotoneCatalogPromise: Promise<CatalogList | null> | null = null
/** 探针可替换 path 索引加载器（模拟 chunk 加载失败/恢复；默认 loadPaths） */
let pathLoader: () => Promise<PathMap | null> = loadPaths

/** 加载 path 索引（JSON 动态 import 一次后缓存；失败返回 null 且不缓存，允许下次重试） */
const getPathMap = (): Promise<PathMap | null> => {
  if (!pathsPromise) {
    pathsPromise = pathLoader().then((map) => {
      if (!map || Object.keys(map).length === 0) {
        pathsPromise = null
        return null
      }
      return map
    })
  }
  return pathsPromise
}

/** 加载目录（同路径索引缓存策略；失败返回 null 不缓存，允许重试） */
const getCatalog = (): Promise<CatalogList | null> => {
  if (!catalogPromise) {
    catalogPromise = loadCatalogList().then((list) => {
      if (!list || list.length === 0) {
        catalogPromise = null
        return null
      }
      return list
    })
  }
  return catalogPromise
}

/** 按需加载 kubai line 图标 path（缓存；非法名字/未知图标/索引加载失败安全返回 null） */
export const loadKubaiPath = async (
  name: string
): Promise<{ d: string; viewBox: string } | null> => {
  if (!isValidKubaiName(name)) {
    return null
  }
  if (pathCache.has(name)) {
    return pathCache.get(name) ?? null
  }
  const map = await getPathMap()
  // 索引加载失败（chunk 未就绪/网络错误）：不写缓存，下次调用可重试（不会永久缓存 null）
  if (!map) {
    return null
  }
  const d = typeof map[name] === 'string' ? map[name].trim() : ''
  const result = d ? { d, viewBox: KUBI_VIEWBOX } : null
  pathCache.set(name, result)
  return result
}

const loadLayersMap = async (): Promise<Record<string, KubaiLayerSpec[]> | null> => {
  try {
    const mod = (await import('./kubaiLayers.json')) as { default?: unknown }
    const value = mod.default
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, KubaiLayerSpec[]>
    }
    return null
  } catch {
    return null
  }
}

const loadDuotoneCatalogList = async (): Promise<CatalogList | null> => {
  try {
    const mod = (await import('./kubaiDuotoneCatalog.json')) as { default?: unknown }
    const value = mod.default
    if (!Array.isArray(value)) {
      return null
    }
    const out: CatalogList = []
    for (const item of value) {
      if (!item || typeof item !== 'object') {
        continue
      }
      const rec = item as Record<string, unknown>
      if (typeof rec.name !== 'string' || !isValidKubaiName(rec.name)) {
        continue
      }
      out.push({
        name: rec.name,
        category: typeof rec.category === 'string' ? rec.category : '',
        tags: Array.isArray(rec.tags)
          ? rec.tags.filter((tag): tag is string => typeof tag === 'string')
          : [],
      })
    }
    return out
  } catch {
    return null
  }
}

const getLayersMap = (): Promise<Record<string, KubaiLayerSpec[]> | null> => {
  if (!layersPromise) {
    layersPromise = loadLayersMap().then((map) => {
      if (!map || Object.keys(map).length === 0) {
        layersPromise = null
        return null
      }
      return map
    })
  }
  return layersPromise
}

const getDuotoneCatalog = (): Promise<CatalogList | null> => {
  if (!duotoneCatalogPromise) {
    duotoneCatalogPromise = loadDuotoneCatalogList().then((list) => {
      if (!list || list.length === 0) {
        duotoneCatalogPromise = null
        return null
      }
      return list
    })
  }
  return duotoneCatalogPromise
}

/**
 * 按需加载 kubai duotone 分层素材（name → 2..7 个语义层，back 为淡色 tone 标记）。
 * 这是 AI 的参考素材：淡色 tone 层（back=true，不保证是第 0 层）适合做半透明玻璃板，
 * 其余层是前景细节（玻璃描边/点）。未知图标名会缓存 null（避免反复查目录）；
 * 索引 chunk 加载失败不缓存，下次调用可重试。
 */
export const loadKubaiLayers = async (
  name: string
): Promise<{ layers: KubaiLayerSpec[]; viewBox: string } | null> => {
  if (!isValidKubaiName(name)) {
    return null
  }
  if (layersCache.has(name)) {
    return layersCache.get(name) ?? null
  }
  const map = await getLayersMap()
  if (!map) {
    return null
  }
  const raw = map[name]
  if (!Array.isArray(raw) || raw.length === 0) {
    layersCache.set(name, null)
    return null
  }
  const layers: KubaiLayerSpec[] = raw
    .filter((item) => item && typeof item.d === 'string' && item.d.trim().length > 0)
    .map((item) => ({
      id: String(item.id ?? '0'),
      mode: item.mode === 'stroke' ? 'stroke' : 'fill',
      ...(item.strokeWidth !== undefined ? { strokeWidth: item.strokeWidth } : {}),
      ...(item.back === true ? { back: true } : {}),
      d: item.d.trim(),
    }))
  const result = layers.length > 0 ? { layers, viewBox: '0 0 16 16' } : null
  layersCache.set(name, result)
  return result
}

/** 搜索 kubai duotone 分层图标（目录：name/category/tags） */
export const searchKubaiDuotoneIcons = async (
  query: string,
  limit = 16
): Promise<KubaiIconMeta[]> => {
  const catalog = (await getDuotoneCatalog()) ?? []
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 16
  const needle = (query ?? '').trim().toLowerCase()
  if (!needle) {
    return catalog.slice(0, max)
  }
  const terms = needle.split(/\s+/).filter(Boolean)
  const scored: { meta: KubaiIconMeta; score: number }[] = []
  for (const meta of catalog) {
    const haystack = `${meta.name} ${meta.category} ${meta.tags.join(' ')}`.toLowerCase()
    if (!terms.every((term) => haystack.includes(term))) {
      continue
    }
    let score = 0
    if (meta.name === needle) {
      score += 100
    } else if (meta.name.startsWith(needle)) {
      score += 40
    } else if (meta.name.includes(needle)) {
      score += 20
    }
    scored.push({ meta, score })
  }
  scored.sort((a, b) => b.score - a.score || a.meta.name.localeCompare(b.meta.name))
  return scored.slice(0, max).map((item) => item.meta)
}

/** 搜索 kubai 图标：query 按 name / tags / category 子串匹配（不区分大小写；空查询返回前 limit 个） */
export const searchKubaiIcons = async (
  query: string,
  limit = 24
): Promise<KubaiIconMeta[]> => {
  const catalog = (await getCatalog()) ?? []
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 24
  const needle = (query ?? '').trim().toLowerCase()
  if (!needle) {
    return catalog.slice(0, max)
  }
  const terms = needle.split(/\s+/).filter(Boolean)
  const scored: { meta: KubaiIconMeta; score: number }[] = []
  for (const meta of catalog) {
    const haystack = `${meta.name} ${meta.category} ${meta.tags.join(' ')}`.toLowerCase()
    if (!terms.every((term) => haystack.includes(term))) {
      continue
    }
    let score = 0
    if (meta.name === needle) {
      score += 100
    } else if (meta.name.startsWith(needle)) {
      score += 40
    } else if (meta.name.includes(needle)) {
      score += 20
    }
    for (const tag of meta.tags) {
      const lower = tag.toLowerCase()
      if (lower === needle) {
        score += 30
      } else if (lower.includes(needle)) {
        score += 10
      }
    }
    scored.push({ meta, score })
  }
  scored.sort((a, b) => b.score - a.score || a.meta.name.localeCompare(b.meta.name))
  return scored.slice(0, max).map((item) => item.meta)
}

export const __resetKubaiCaches = (): void => {
  pathCache.clear()
  layersCache.clear()
  pathsPromise = null
  catalogPromise = null
  layersPromise = null
  duotoneCatalogPromise = null
}

/** 探针专用：注入 path 索引加载器（undefined 传 null 恢复真实 loadPaths） */
export const __setKubaiPathLoader = (
  loader: (() => Promise<PathMap | null>) | null
): void => {
  pathCache.clear()
  pathsPromise = null
  pathLoader = loader ?? loadPaths
}
