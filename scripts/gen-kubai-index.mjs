/**
 * 生成 kubai 图标索引（一次性/发布前脚本，提交产物）：
 *   node scripts/gen-kubai-index.mjs
 *
 * 读取 `kubai-icons@0.38.0`（kubai-icons-react 的子依赖，MIT）的 line 图标目录与每个
 * 图标模块的 2px 档 `<path d>`，写入：
 *   - src/services/miniapp/iconGen/kubaiCatalog.json  （元数据：name/category/tags，约 150KB）
 *   - src/services/miniapp/iconGen/kubaiPaths.json    （name → path d，约 700KB）
 *
 * 运行时 `kubai.ts` 直接动态 import 这两个 JSON（2 个按需 chunk），不再依赖 node_modules
 * 的 .pnpm 物理路径，也不再为每个图标生成单独 async chunk（避免 1663 个文件/12MB 的
 * CI 与上传成本）。
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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
  // 模块形如: import{line as i}from'../../line.js';export default i("name",{...});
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

const outDir = path.join(root, 'src', 'services', 'miniapp', 'iconGen')
mkdirSync(outDir, { recursive: true })
const sortedPaths = Object.fromEntries(Object.keys(paths).sort().map((key) => [key, paths[key]]))
writeFileSync(path.join(outDir, 'kubaiCatalog.json'), JSON.stringify(catalog))
writeFileSync(path.join(outDir, 'kubaiPaths.json'), JSON.stringify(sortedPaths))
console.log(
  `kubai index: catalog ${catalog.length} items (${readFileSync(path.join(outDir, 'kubaiCatalog.json')).length}B), paths ${Object.keys(sortedPaths).length} items (${readFileSync(path.join(outDir, 'kubaiPaths.json')).length}B)`
)
