/**
 * 生成 kubai 图标索引（一次性/发布前脚本，提交产物）：
 *   node scripts/gen-kubai-index.mjs
 *
 * 读取 `kubai-icons@0.38.0`（kubai-icons-react 的子依赖，MIT）的：
 *   1) line 图标目录与 2px 档 `<path d>`（单色线稿；AI 的参考素材之一）→
 *      `iconGen/kubaiCatalog.json` + `iconGen/kubaiPaths.json`
 *   2) duotone 分层图标（每个图标 2..4 个语义层，天生适合做液态玻璃分层改造）→
 *      `iconGen/kubaiLayers.json`（name → [{ d, mode: 'fill'|'stroke', strokeWidth? }] 按层序）
 *   3) duotone 目录 → `iconGen/kubaiDuotoneCatalog.json`（name/category/tags）
 *
 * 运行时 `kubai.ts` 直接动态 import 这些 JSON（按需 chunk），不依赖 node_modules 的
 * `.pnpm` 物理路径，也不为每个图标生成单独 async chunk。
 *
 * 重要：kubai（line 与 duotone）= AI 的**参考素材**，不是强制套用的模板；AI 应理解其
 * 分层结构/语义后自己写 path（或直接以分层数据为起点改造成多层玻璃材质）。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const resolveKubaiDist = () => {
  const candidates = [
    path.join(root, 'node_modules', 'kubai-icons', 'dist'),
    path.join(root, 'node_modules', '.pnpm', 'kubai-icons@0.38.0', 'node_modules', 'kubai-icons', 'dist'),
    path.join(root, 'node_modules', 'kubai-icons-react', 'node_modules', 'kubai-icons', 'dist'),
  ]
  for (const dir of candidates) {
    try {
      readFileSync(path.join(dir, 'line', 'icons.json'))
      return dir
    } catch {
      // try next
    }
  }
  throw new Error('kubai-icons dist 未找到；请先 pnpm install')
}

const dist = resolveKubaiDist()
const lineDir = path.join(dist, 'line', 'icons')
const catalogRaw = JSON.parse(readFileSync(path.join(dist, 'line', 'icons.json'), 'utf8'))

const catalog = []
const paths = {}
for (const item of catalogRaw) {
  if (!item || typeof item.name !== 'string') {
    continue
  }
  catalog.push({
    name: item.name,
    category: typeof item.category === 'string' ? item.category : '',
    tags: Array.isArray(item.tags) ? item.tags.filter((t) => typeof t === 'string') : [],
  })
  const file = path.join(lineDir, `${item.name}.js`)
  let src
  try {
    src = readFileSync(file, 'utf8')
  } catch {
    continue
  }
  const match = /i\("([^"]+)",(\{.*\})\);/.exec(src)
  if (!match) {
    continue
  }
  try {
    const data = JSON.parse(match[2])
    const parts = data?.w?.['2']?.o
    if (!Array.isArray(parts)) {
      continue
    }
    const d = parts
      .map((part) => (typeof part?.d === 'string' ? part.d.trim() : ''))
      .filter(Boolean)
      .join(' ')
    if (d) {
      paths[item.name] = d
    }
  } catch {
    // skip malformed
  }
}

// ---------------------------------------------------------------------------
// duotone 分层图标：markup 形如（JS 字符串转义已解）：
//   <g data-l="all"><g data-l="0"><path d="..." fill="#000" style="...var(--kd-b...)"/></g>
//   <g data-l="1"><path d="..." fill="currentColor"/></g> ...</g>
// layer 0 = 底色（kubai 里是 40% 淡色背景形状），layer 1+ = 前景细节。
// 对液态玻璃：layer 0 适合做「半透明玻璃板」，layer 1+ 做前景玻璃描边/点。
// ---------------------------------------------------------------------------
const duoDir = path.join(dist, 'duotone', 'icons')
const duoCatalogRaw = JSON.parse(readFileSync(path.join(dist, 'duotone', 'icons.json'), 'utf8'))
const duoCatalog = []
const layers = {}
for (const item of duoCatalogRaw) {
  if (!item || typeof item.name !== 'string') {
    continue
  }
  let src
  try {
    src = readFileSync(path.join(duoDir, `${item.name}.js`), 'utf8')
  } catch {
    continue
  }
  const startMarker = `i("${item.name}","`
  const start = src.indexOf(startMarker)
  if (start < 0) {
    continue
  }
  const rest = src.slice(start + startMarker.length)
  const end = rest.indexOf('",{')
  if (end < 0) {
    continue
  }
  const markup = rest.slice(0, end).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  // 只保留直接层（layer 0..N）；clipPath/mask 内的重复定义不影响（同一 data-l 会在前面被去重）
  // 注意：markup 里 <defs> 中的 <mask>/<clipPath> 可能有 data-l 的重复路径（裁剪用），需剔除 defs
  const withoutDefs = markup.replace(/<defs>[\s\S]*?<\/defs>/g, '')
  const segs = withoutDefs.split(/<g data-l="(\d+)">/)
  const layerMap = new Map()
  for (let i = 1; i < segs.length; i += 2) {
    const id = Number(segs[i])
    const body = segs[i + 1] ?? ''
    if (!Number.isFinite(id)) {
      continue
    }
    const pathsIn = []
    const pathRe = /<path([^>]*?)\/?>/g
    let pm
    while ((pm = pathRe.exec(body))) {
      const attrs = pm[1] ?? ''
      const dm = /\sd="([^"]+)"/.exec(attrs)
      const d = dm?.[1]?.trim()
      if (!d) {
        continue
      }
      const isStroke = /fill="none"/.test(attrs) || /stroke="currentColor"/.test(attrs)
      const swMatch = /stroke-width="([^"]+)"/.exec(attrs)
      const sw = swMatch ? Number(swMatch[1]) : undefined
      // kubai duotone 的 layer 0 用 var(--kd-b, 40% currentColor) 底形；其余层是实色前景
      const isBackTone = /var\(--kd-b/.test(attrs)
      pathsIn.push({
        d,
        mode: isStroke ? 'stroke' : 'fill',
        ...(isStroke && Number.isFinite(sw) ? { strokeWidth: sw } : {}),
        ...(isBackTone ? { tone: 'back' } : {}),
      })
    }
    if (pathsIn.length === 0) {
      continue
    }
    // 同层可能拆成多个 <g data-l="N">（如 mask 里、clip 里）——合并路径；去重
    const existing = layerMap.get(id) ?? []
    for (const p of pathsIn) {
      if (!existing.some((e) => e.d === p.d)) {
        existing.push(p)
      }
    }
    layerMap.set(id, existing)
  }
  if (layerMap.size === 0) {
    continue
  }
  const layerIds = [...layerMap.keys()].sort((a, b) => a - b)
  // 以第一个层（id 最小）作为底板语义，其余按层序保留
  const outLayers = layerIds.map((id) => {
    const pathsIn = layerMap.get(id) ?? []
    const mode = pathsIn.some((p) => p.mode === 'stroke') && pathsIn.every((p) => p.mode === 'stroke') ? 'stroke' : 'fill'
    const strokeWidths = pathsIn
      .filter((p) => p.mode === 'stroke' && p.strokeWidth !== undefined)
      .map((p) => p.strokeWidth)
    return {
      id: String(id),
      mode,
      ...(mode === 'stroke' ? { strokeWidth: strokeWidths[0] ?? 1.25 } : {}),
      back: pathsIn.some((p) => p.tone === 'back'),
      d: pathsIn.map((p) => p.d).join(' '),
    }
  })
  // 兜底：同一图标多层，如果合并 path 超长（>16KB）则丢弃该图标（保持与 validate 限制兼容）
  if (outLayers.some((l) => l.d.length > 16 * 1024) || outLayers.reduce((n, l) => n + l.d.length, 0) > 64 * 1024) {
    continue
  }
  duoCatalog.push({
    name: item.name,
    category: typeof item.category === 'string' ? item.category : '',
    tags: Array.isArray(item.tags) ? item.tags.filter((t) => typeof t === 'string') : [],
  })
  layers[item.name] = outLayers
}

const outDir = path.join(root, 'src', 'services', 'miniapp', 'iconGen')
mkdirSync(outDir, { recursive: true })
const sortedPaths = Object.fromEntries(Object.keys(paths).sort().map((key) => [key, paths[key]]))
const sortedLayers = Object.fromEntries(Object.keys(layers).sort().map((key) => [key, layers[key]]))
writeFileSync(path.join(outDir, 'kubaiCatalog.json'), JSON.stringify(catalog))
writeFileSync(path.join(outDir, 'kubaiPaths.json'), JSON.stringify(sortedPaths))
writeFileSync(path.join(outDir, 'kubaiDuotoneCatalog.json'), JSON.stringify(duoCatalog))
writeFileSync(path.join(outDir, 'kubaiLayers.json'), JSON.stringify(sortedLayers))
console.log(
  `kubai index: catalog ${catalog.length} (${readFileSync(path.join(outDir, 'kubaiCatalog.json')).length}B), ` +
    `paths ${Object.keys(sortedPaths).length} (${readFileSync(path.join(outDir, 'kubaiPaths.json')).length}B), ` +
    `duotone catalog ${duoCatalog.length} (${readFileSync(path.join(outDir, 'kubaiDuotoneCatalog.json')).length}B), ` +
    `layers ${Object.keys(sortedLayers).length} (${readFileSync(path.join(outDir, 'kubaiLayers.json')).length}B)`
)
void createRequire
