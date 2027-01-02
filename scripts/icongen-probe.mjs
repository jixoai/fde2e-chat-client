/**
 * 液态玻璃图标生成器探针（Node，无浏览器；rspack node bundle + 内存 idb mock）：
 *   node scripts/icongen-probe.mjs
 *
 * 覆盖：
 * 1) squircle 纯函数：中心内/角外/直边内/外、SDF 对称与半径边界、SVG path 形状；
 * 2) 图标校验：合法 icon、层数>16、path>16KB、非法颜色、非法 glass 值、非法 viewBox、SVG 文本提取（拒绝 script）；
 * 3) iconSpecHash 稳定性（png/thumb 不影响；不同规格不同 hash）；
 * 4) kubai path 加载（按需）：已知图标（dice）返回 path d/viewBox；非法名字/未知名字返回 null；目录搜索（dice → 含 dice）；
 * 5) storage v2：DB_VERSION===2；新鲜安装（严格模式 missing store 即抛错 → 必须 createObjectStore）；
 *    v1 库（apps + 旧记录）→ open v2 upgrade 旧记录保留；图标读写（updateMiniAppIcon/非法/不存在/写 png）；
 *    importMiniAppFromText options.icon（仅新建，已有自定义 icon 不被覆盖）；
 * 6) 默认图标（defaultIconForName）与预设图标（PRESET_ICONS 6 个）规格校验通过；
 * 7) 预设懒加载：元数据无 html、loadPresetHtml 与源一致/缓存命中/未知 id PRESET_NOT_FOUND、
 *    preloadPreset、preloadAllPresets（真实体积升序、分段、取消后可重试）；
 * 8) WebMCP 真执行 registry.executeTool：miniapp_set_icon / miniapp_generate_icon 校验（17 层/路径穿越/
 *    script SVG/未知 kubai 拒且不写库；未知字段拒绝）、合法写库、结果 <8KB 可解析且不含 png/thumb base64、
 *    P1-2 运行实例 record 同步、miniapp_create/update schema 含 icon。
 */
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'icongen-probe-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

const entry = path.join(outDir, 'entry.ts')
writeFileSync(
  entry,
  `export * as squircle from '${root}/src/services/miniapp/iconGen/squircle.ts'
export * as validate from '${root}/src/services/miniapp/iconGen/validate.ts'
export * as types from '${root}/src/services/miniapp/iconGen/types.ts'
export * as glrender from '${root}/src/services/miniapp/iconGen/glrender.ts'
export * as kubai from '${root}/src/services/miniapp/iconGen/kubai.ts'
export * as storage from '${root}/src/services/miniapp/storage.ts'
export * as presets from '${root}/src/services/miniapp/presets.ts'
export * as presetIcons from '${root}/src/services/miniapp/presetIcons.ts'
export * as idbMock from '${root}/scripts/__idb-mock.ts'
export * as bridge from '${root}/src/services/miniapp/bridge.ts'
export * as registry from '${root}/src/services/webmcp/registry.ts'
export * as manager from '${root}/src/services/miniapp/managerTools.ts'
export * as host from '${root}/src/services/miniapp/host.ts'
export * as chatStore from '${root}/src/services/chat/store.ts'
export * as dbMock from '${root}/scripts/__hostchat-db-mock.ts'
`
)

const rspackConfig = path.join(root, 'scripts', 'agent-runtime-probe.config.cjs')
execFileSync(path.join(root, 'node_modules', '.bin', 'rspack'), ['build', '-c', rspackConfig], {
  cwd: root,
  stdio: 'pipe',
  env: {
    ...process.env,
    AGENT_PROBE_ROOT: root,
    AGENT_PROBE_OUT: outDir,
    AGENT_PROBE_ENTRY: entry,
  },
})
rmSync(entry, { force: true })
const requireProbe = createRequire(import.meta.url)
process.on('exit', () => rmSync(outDir, { recursive: true, force: true }))

// 浏览器垫片（storage/glrender 模块加载需要）
if (typeof globalThis.document === 'undefined') {
  globalThis.document = {
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    body: {},
  }
}
if (typeof globalThis.requestAnimationFrame === 'undefined') {
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
}
if (typeof globalThis.window === 'undefined') {
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    location: { origin: 'https://chat.test', href: 'https://chat.test/' },
  }
}
globalThis.__HIVE_API_ORIGIN__ = 'https://hive.test'
globalThis.__API_ORIGIN__ = 'https://fde2e.test'
globalThis.__CHAT_CONFIG_URL__ = ''
const storageMap = new Map()
globalThis.localStorage = {
  getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
  setItem: (k, v) => storageMap.set(k, String(v)),
  removeItem: (k) => storageMap.delete(k),
  clear: () => storageMap.clear(),
}

const mod = requireProbe(path.join(outDir, 'probe.cjs'))
const { squircle, validate, glrender, kubai, storage, presets, presetIcons, idbMock } = mod
const mod2 = mod

// ===========================================================================
// 1. squircle 纯函数
// ===========================================================================
{
  assert.equal(squircle.SQUIRCLE_SIZE, 1024)
  assert.equal(squircle.SQUIRCLE_CORNER_RADIUS, 266.24)
  // 中心/直边中点内；角外
  assert.equal(squircle.isInsideSquircle(512, 512), true, '中心在内部')
  assert.equal(squircle.isInsideSquircle(512, 10), true, '上直边中点附近在内部')
  assert.equal(squircle.isInsideSquircle(512, 2), true, '直边内（2px）')
  assert.equal(squircle.isInsideSquircle(512, -20), false, '画布外')
  assert.equal(squircle.isInsideSquircle(20, 20), false, '四角（20,20）在连续圆角外')
  assert.equal(squircle.isInsideSquircle(30, 30), false, '（30,30）在连续圆角外')
  assert.equal(squircle.isInsideSquircle(60, 60), false, '（60,60）在连续圆角外（旧超椭圆 n=5 在内→被拒）')
  assert.equal(squircle.isInsideSquircle(100, 100), true, '（100,100）在连续圆角内')
  assert.equal(squircle.isInsideSquircle(266.24, 266.24), true, '圆角区内部（对角线上）')
  // SDF：中心为负（-half），外部为正；对称
  const centerD = squircle.squircleSignedDistance(512, 512)
  assert.ok(centerD < -500, `中心 SDF 约 -512（实际 ${centerD}）`)
  const dLeft = squircle.squircleSignedDistance(-5, 512)
  const dRight = squircle.squircleSignedDistance(1029, 512)
  assert.ok(Math.abs(dLeft - dRight) < 1e-6, 'SDF 左右对称')
  assert.ok(dLeft > 0, '直边外 SDF > 0')
  assert.ok(squircle.squircleSignedDistance(512, 5) < 0, '直边内 SDF < 0')
  // 圆角连续性：Apple 连续圆角对角首不透明像素 = 78px（(60,60) 外 / (100,100) 内）。
  // 行跨度参考值取自 Liquid Composer 官方 public/icon-1024.png 逐像素实测：
  //   y=2 [262,761] / y=10 [197,826] / y=40 [126,897] / y=200 [10,1013]
  assert.equal(squircle.isInsideSquircle(40, 40), false, '(40,40) 在连续圆角外（旧超椭圆 n=5 在此为内）')
  assert.equal(squircle.isInsideSquircle(300, 2), true, '顶边内缩处（y=2）在连续圆角内')
  assert.equal(squircle.isInsideSquircle(300, 300), true, '直边角区外沿以内')
  // 边界行跨度（与 Liquid Composer traceSquircle 实测同值）：y=2 → [257,767]、y=10 → [196,827]、
  // y=40 → [125,898]、y=200 → [9,1013]
  const probe = (x, y, expectInside, label) => {
    assert.equal(squircle.isInsideSquircle(x, y), expectInside, label)
  }
  probe(250, 2, false, 'y=2 x=250 外')
  probe(275, 2, true, 'y=2 x=275 内')
  probe(190, 10, false, 'y=10 x=190 外')
  probe(204, 10, true, 'y=10 x=204 内')
  probe(120, 40, false, 'y=40 x=120 外')
  probe(130, 40, true, 'y=40 x=130 内')
  probe(4, 200, false, 'y=200 x=4 外')
  probe(14, 200, true, 'y=200 x=14 内')
  probe(512, 512, true, '中心内')
  // path
  const d = squircle.squirclePathD(1024)
  assert.ok(d.startsWith('M '), 'squircle path 以 M 开始')
  assert.ok(d.endsWith(' Z'), 'squircle path 闭合')
  assert.equal(d, squircle.squirclePathD(1024), 'path 确定性')
  assert.equal(d.split(' C ').length - 1, 8, 'path 含 8 段三次贝塞尔（每角缓入+缓出各 1 段）')
  // 连续圆角 path：每角 2 段三次贝塞尔 + 1 段圆弧 A
  assert.equal(d.split(' A ').length - 1, 4, 'path 含 4 段圆弧 A（每角 1 段）')
  assert.ok(d.split(' L ').length - 1 >= 4, 'path 含直边 L 段')
  console.log('OK 1: squircle 纯函数（SDF/isInside/对称/半径 266.24/path 确定）')
}

// ===========================================================================
// 2. 图标校验
// ===========================================================================
{
  const validIcon = {
    generator: 'vitro-web',
    version: 1,
    layers: [
      { id: 'bg', kind: 'background', fill: { from: '#6366F1', to: '#A855F7', angle: 135 } },
      { id: 'glyph', kind: 'path', d: 'M2 12h20', viewBox: '0 0 24 24', stroke: '#fff', strokeWidth: 2, glass: { specular: 0.8, shadow: 0.4, translucency: 0.2, blur: 0.3, refraction: 0.1 } },
    ],
  }
  const ok = validate.validateMiniAppIcon(validIcon)
  assert.equal(ok.ok, true, '合法图标通过')
  assert.deepEqual(ok.value, { generator: 'vitro-web', version: 1, appearance: 'default', layers: ok.value.layers })
  // 层数 > 16
  const tooMany = { ...validIcon, layers: Array.from({ length: 17 }, (_, i) => ({ id: `l${i}`, kind: 'background', fill: '#fff' })) }
  const r1 = validate.validateMiniAppIcon(tooMany)
  assert.equal(r1.ok, false)
  assert.equal(r1.code, 'E_VALIDATION')
  assert.match(r1.message, /最多 16 层/)
  // path > 16KB
  const longD = 'M0 0' + ' L1 1'.repeat(4000)
  const r2 = validate.validateMiniAppIcon({ ...validIcon, layers: [{ id: 'p', kind: 'path', d: longD, viewBox: '0 0 24 24' }] })
  assert.equal(r2.ok, false, 'path > 16KB 拒绝')
  assert.match(r2.message, /16384/)
  // 非法颜色
  const r3 = validate.validateMiniAppIcon({ ...validIcon, layers: [{ id: 'bg', kind: 'background', fill: 'javascript:alert(1)' }] })
  assert.equal(r3.ok, false, '非法颜色拒绝')
  // 非法 gradient
  const r4 = validate.validateMiniAppIcon({ ...validIcon, layers: [{ id: 'bg', kind: 'background', fill: { from: '#fff', to: 'nope' } }] })
  assert.equal(r4.ok, false, '非法渐变拒绝')
  // 非法 glass 值
  const r5 = validate.validateMiniAppIcon({ ...validIcon, layers: [{ id: 'g', kind: 'path', d: 'M0 0', viewBox: '0 0 24 24', glass: { specular: 3 } }] })
  assert.equal(r5.ok, false, 'glass 越界拒绝')
  // 非法 viewBox
  const r6 = validate.validateMiniAppIcon({ ...validIcon, layers: [{ id: 'g', kind: 'path', d: 'M0 0', viewBox: 'abc' }] })
  assert.equal(r6.ok, false, '非法 viewBox 拒绝')
  // 空 layers
  assert.equal(validate.validateMiniAppIcon({ ...validIcon, layers: [] }).ok, false)
  // 非法 generator/version
  assert.equal(validate.validateMiniAppIcon({ ...validIcon, generator: 'other' }).ok, false)
  assert.equal(validate.validateMiniAppIcon({ ...validIcon, version: 2 }).ok, false)
  // 合法颜色集
  for (const color of ['#fff', '#FFFFFF', '#ffffffff', 'rgb(1,2,3)', 'rgba(1, 2, 3, 0.5)', 'hsl(0 50% 50%)', 'white', 'transparent']) {
    assert.equal(validate.isValidColor(color), true, `color ${color} valid`)
  }
  for (const color of ['url(x)', 'expressions', '#12', '', 'notacolor']) {
    assert.equal(validate.isValidColor(color), false, `color ${color} invalid`)
  }
  // kubai 名字
  assert.equal(validate.isValidKubaiName('dice-5'), true)
  assert.equal(validate.isValidKubaiName('Dice'), false, '大写拒绝')
  assert.equal(validate.isValidKubaiName('../etc/passwd'), false, '路径穿越拒绝')
  assert.equal(validate.isValidKubaiName('a'.repeat(65)), false, '过长拒绝')
  // SVG 文本提取（无 DOM/无执行）
  const svg = '<svg viewBox="0 0 24 24"><path d="M1 1 L2 2"/><path d="M3 3 L4 4"/></svg>'
  const ext = validate.extractSvgPaths(svg)
  assert.equal(ext.ok, true)
  assert.equal(ext.value.d, 'M1 1 L2 2 M3 3 L4 4')
  assert.equal(ext.value.viewBox, '0 0 24 24')
  assert.equal(validate.extractSvgPaths('<svg><script>alert(1)</script><path d="M0 0"/></svg>').ok, false, 'script 拒绝')
  assert.equal(validate.extractSvgPaths('<svg><foreignObject><div/></foreignObject><path d="M0 0"/></svg>').ok, false, 'foreignObject 拒绝')
  assert.equal(validate.extractSvgPaths('<svg>no path</svg>').ok, false, '无 path 拒绝')
  assert.equal(validate.extractSvgPaths('<svg><path d="M0 0" onclick="alert(1)"/></svg>').ok, true, '仅提取 d，不保留事件属性')
  // palette
  assert.equal(validate.validatePalette(['#fff', '#000']).ok, true)
  assert.equal(validate.validatePalette([]).ok, false)
  assert.equal(validate.validatePalette(['#fff', 'bogus']).ok, false)
  console.log('OK 2: 图标校验（层数/path 长度/颜色/glass/viewBox/SVG 提取拒绝 script/kubai 名字）')
}

// ===========================================================================
// 3. iconSpecHash
// ===========================================================================
{
  const icon = {
    generator: 'vitro-web',
    version: 1,
    appearance: 'default',
    layers: [{ id: 'bg', kind: 'background', fill: { from: '#123456', to: '#654321', angle: 45 } }],
  }
  const h1 = glrender.iconSpecHash(icon)
  const h2 = glrender.iconSpecHash({ ...icon, png: 'data:image/png;base64,AAAA', thumb: 'data:image/png;base64,BBBB' })
  assert.equal(h1, h2, 'png/thumb 不影响 hash')
  assert.equal(h1, glrender.iconSpecHash(JSON.parse(JSON.stringify(icon))), '对象键序不影响 hash')
  const h3 = glrender.iconSpecHash({ ...icon, layers: [{ id: 'bg', kind: 'background', fill: { from: '#123457', to: '#654321', angle: 45 } }] })
  assert.notEqual(h1, h3, '不同规格 hash 不同')
  assert.match(h1, /^[0-9a-f]{16}$/)
  // 默认图标 + 6 预设图标校验通过
  for (const name of ['玄枰 · 3D 中国象棋', 'A', '   ', '数字']) {
    const def = glrender.defaultIconForName(name)
    assert.equal(validate.validateMiniAppIcon(def).ok, true, `默认图标合法（${name}）`)
  }
  assert.equal(presets.MINI_APP_PRESETS.length, 7)
  for (const preset of presets.MINI_APP_PRESETS) {
    assert.equal(validate.validateMiniAppIcon(preset.icon).ok, true, `${preset.id} 预设图标合法`)
    assert.equal(preset.icon.layers[0]?.kind, 'background', `${preset.id} 图标背景层`)
    const pathLayers = preset.icon.layers.filter((layer) => layer.kind === 'path')
    // 分层玻璃：kubai duotone 至少 2 个主体层（底层半透明玻璃板 + 前景玻璃）
    assert.ok(pathLayers.length >= 2, `${preset.id} 分层玻璃主体 ≥2 层（实际 ${pathLayers.length}）`)
    for (const layer of pathLayers) {
      assert.ok(layer.d && layer.glass, `${preset.id}/${layer.id} path + glass`)
      assert.ok(layer.glass.specular >= 0.9, `${preset.id}/${layer.id} glass.specular 拉满（${layer.glass.specular}）`)
      // 透明必须由 glass.density 承担：压 layer.opacity 会把边缘高光/投影一起压暗（白涂层观感）
      assert.ok(
        (layer.glass.density ?? 1) <= 0.55,
        `${preset.id}/${layer.id} glass.density 让本体透光（${layer.glass.density}）`
      )
      assert.ok((layer.opacity ?? 1) >= 0.95, `${preset.id}/${layer.id} layer.opacity 保持 1（${layer.opacity}）`)
    }
    // 底层（back，磨砂底板）必须低密度 + 高折射 + 磨砂（透出 mesh 背景），前景层 crisp。
    // 识别按 blur（磨砂底板 ≥0.25，前景 crisp ≤0.2）：density 两档太接近，不能当判据。
    const backLayer = pathLayers.find((layer) => (layer.glass.blur ?? 0) >= 0.25)
    assert.ok(backLayer, `${preset.id} 存在磨砂底板层（blur ≥ 0.25）`)
    assert.ok((backLayer.glass.translucency ?? 0) >= 0.3, `${preset.id} 底板层 glass.translucency 生效（${backLayer.glass.translucency}）`)
    assert.ok((backLayer.glass.refraction ?? 0) >= 0.5, `${preset.id} 底板层 glass.refraction 强折射（${backLayer.glass.refraction}）`)
    assert.ok((backLayer.glass.blur ?? 0) >= 0.25, `${preset.id} 底板层 glass.blur 磨砂（${backLayer.glass.blur}）`)
    // mesh 背景（Paper Shaders）必须存在（多色色场）
    const bgFill = preset.icon.layers[0]?.fill
    assert.ok(bgFill && typeof bgFill === 'object' && Array.isArray(bgFill.mesh) && bgFill.mesh.length >= 3, `${preset.id} Paper mesh 背景 ≥3 色`)
  }
  for (const id of Object.keys(presetIcons.PRESET_ICONS)) {
    assert.equal(validate.validateMiniAppIcon(presetIcons.PRESET_ICONS[id]).ok, true, `${id} PRESET_ICONS 合法`)
  }
  console.log('OK 3: iconSpecHash 确定性（png/thumb 无关）+ 默认/预设 6 图标规格校验通过')
}

// ===========================================================================
// 4. kubai 按需加载
// ===========================================================================
{
  const loaded = await kubai.loadKubaiPath('dice')
  assert.ok(loaded && typeof loaded.d === 'string' && loaded.d.length > 50, 'loadKubaiPath(dice) 返回路径')
  assert.equal(loaded.viewBox, '0 0 24 24')
  const cached = await kubai.loadKubaiPath('dice')
  assert.equal(cached, loaded, '缓存命中返回同对象')
  assert.equal(await kubai.loadKubaiPath('not-a-real-icon-xyz'), null, '未知图标返回 null')
  assert.equal(await kubai.loadKubaiPath('../etc/passwd'), null, '非法名字返回 null')
  assert.equal(await kubai.loadKubaiPath(''), null)
  const results = await kubai.searchKubaiIcons('dice', 10)
  assert.ok(Array.isArray(results) && results.length > 0, 'searchKubaiIcons(dice) 有结果')
  assert.ok(results.some((item) => item.name === 'dice'), '结果含 dice')
  assert.ok(results.every((item) => /^[a-z0-9-]+$/.test(item.name)), '结果 name 合法')
  const empty = await kubai.searchKubaiIcons('', 5)
  assert.ok(empty.length <= 5, '空查询限制 limit')
  const crown = await kubai.loadKubaiPath('crown')
  assert.ok(crown && crown.d.length > 100, 'loadKubaiPath(crown)')
  // 首次加载失败不永久缓存 null（chunk 恢复后下次可重试）
  kubai.__resetKubaiCaches()
  let failFirst = true
  kubai.__setKubaiPathLoader(async () => {
    if (failFirst) {
      failFirst = false
      return null
    }
    return { dice: 'M1 1L2 2M3 3', crown: 'M0 0L1 1' }
  })
  assert.equal(await kubai.loadKubaiPath('dice'), null, 'chunk 首次加载失败 → null')
  const retried = await kubai.loadKubaiPath('dice')
  assert.ok(retried && retried.d.length > 0, '首次失败不缓存 null：下次调用可重试成功（chunk 恢复）')
  const retriedAgain = await kubai.loadKubaiPath('dice')
  assert.equal(retriedAgain, retried, '恢复后缓存命中返回同对象')
  kubai.__setKubaiPathLoader(null)
  kubai.__resetKubaiCaches()
  // duotone 分层素材：loadKubaiLayers(crown) 2 层（底层 back + 前景），搜索命中，未知返回 null
  const crownLayers = await kubai.loadKubaiLayers('crown')
  assert.ok(crownLayers && crownLayers.layers.length >= 2, 'loadKubaiLayers(crown) ≥2 层')
  assert.equal(crownLayers.viewBox, '0 0 16 16', 'duotone viewBox 16')
  assert.ok(crownLayers.layers[0].back === true && crownLayers.layers[0].mode === 'fill', 'duotone 底层 back 填充板')
  assert.equal(await kubai.loadKubaiLayers('not-a-real-icon-xyz'), null, '未知 duotone 返回 null')
  const duoResults = await kubai.searchKubaiDuotoneIcons('dice', 10)
  assert.ok(duoResults.some((item) => item.name === 'dice'), 'duotone 搜索 dice 命中')
  const gridLayers = await kubai.loadKubaiLayers('grid-3x3')
  assert.ok(gridLayers && gridLayers.layers.some((layer) => layer.mode === 'stroke'), 'grid-3x3 含 stroke 前景层')
  console.log('OK 4: kubai 按需加载（已知/未知/非法名/缓存/目录搜索 dice/crown/首次失败可重试）+ duotone 分层 loadKubaiLayers/searchKubaiDuotoneIcons')
}

// ===========================================================================
// 5. storage v2 图标注读写 + 导入 options.icon + 旧记录兜底
// ===========================================================================
{
  idbMock.__resetIdb()
  // P2-12：DB 版本必须是 2，且真实模拟 v1 库（只有 apps + 旧记录）→ open v2 upgrade → 旧记录保留
  assert.equal(storage.DB_VERSION, 2, 'DB_VERSION === 2')
  {
    // 新鲜安装（无 v1 库）：严格模式下 upgrade(0→2) 必须真正 createObjectStore('apps')，否则 listMiniApps 会抛错
    storage.__resetMiniAppDbConnection()
    idbMock.__resetIdb()
    globalThis.__IDB_MOCK_STRICT__ = true
    const freshList = await storage.listMiniApps()
    globalThis.__IDB_MOCK_STRICT__ = false
    assert.deepEqual(freshList, [], '新鲜安装 listMiniApps 空数组（apps store 由 upgrade 创建）')
    const freshInfo = idbMock.__databaseInfo('fde2e-miniapp')
    assert.equal(freshInfo.version, 2, '新鲜安装 DB 版本 2')
    assert.ok(freshInfo.stores.includes('apps'), '新鲜安装 apps store 由 createObjectStore 创建')
    idbMock.__resetIdb()
    storage.__resetMiniAppDbConnection()
  }
  {
    storage.__resetMiniAppDbConnection()
    const idb = await idbMock.openDB('fde2e-miniapp', 1, {
      upgrade(db) {
        db.createObjectStore('apps', { keyPath: 'id' })
      },
    })
    const legacy = {
      id: 'html-legacy-0001',
      name: '旧记录无图标',
      html: '<!doctype html><html><body>old</body></html>',
      injectedHtml: '<!doctype html><html><body>old</body></html>',
      originalHash: 'legacyhash',
      injectedHash: 'legacyhash',
      runtimeVersion: 6,
      originalBytes: 42,
      createdAt: 1000,
      updatedAt: 2000,
    }
    await idb.put('apps', legacy)
    const infoBefore = idbMock.__databaseInfo('fde2e-miniapp')
    assert.equal(infoBefore.version, 1, 'mock v1 库已建')
    assert.deepEqual(infoBefore.stores, ['apps'], 'v1 只有 apps store')
    assert.equal(infoBefore.counts.apps, 1, 'v1 有 1 条旧记录')
    // 严格模式：未通过 upgrade/createObjectStore 创建的 store 访问即抛错（防假绿）
    globalThis.__IDB_MOCK_STRICT__ = true
    // 触发真实 storage v2 open：upgrade 必须幂等创建/保留 apps store，旧记录原样保留
    const listed = await storage.listMiniApps()
    globalThis.__IDB_MOCK_STRICT__ = false
    const legacyMeta = listed.find((item) => item.id === 'html-legacy-0001')
    assert.ok(legacyMeta, 'v2 open 后旧记录仍在（升级不丢旧记录）')
    assert.equal(legacyMeta.name, '旧记录无图标')
    assert.equal(legacyMeta.icon, undefined, '旧记录无 icon 不崩溃')
    assert.equal(legacyMeta.createdAt, 1000)
    const infoAfter = idbMock.__databaseInfo('fde2e-miniapp')
    assert.equal(infoAfter.version, 2, '升级后版本为 2')
    assert.ok(infoAfter.stores.includes('apps'), 'apps store 保留')
    // 幂等：再次 list 不重复升级/不丢记录
    await storage.listMiniApps()
    assert.equal(idbMock.__databaseInfo('fde2e-miniapp').counts.apps >= 1, true, '再次读取旧记录仍在')
  }
  idbMock.__resetIdb()
  const html = '<!doctype html><html><body><h1>Icon Probe</h1></body></html>'
  const iconA = {
    generator: 'vitro-web',
    version: 1,
    appearance: 'default',
    layers: [
      { id: 'bg', kind: 'background', fill: { from: '#064E3B', to: '#34D399', angle: 135 } },
      { id: 'glyph', kind: 'path', d: 'M2 12h20', viewBox: '0 0 24 24', stroke: '#fff', strokeWidth: 2, glass: { specular: 0.88, shadow: 0.46 } },
    ],
  }
  const created = await storage.importMiniAppFromText('icon-app', html, { icon: iconA })
  assert.equal(created.ok, true)
  assert.equal(created.record.icon?.layers.length, 2, 'import options.icon 写入记录')
  const id = created.record.id
  // listMeta 带 icon
  const metas = await storage.listMiniApps()
  const meta = metas.find((item) => item.id === id)
  assert.ok(meta?.icon && meta.icon.layers.length === 2, 'listMeta 带 icon')
  // updateMiniAppIcon 写 png
  const png = 'data:image/png;base64,' + 'A'.repeat(200)
  const updated = await storage.updateMiniAppIcon(id, iconA, png)
  assert.equal(updated.ok, true)
  assert.equal(updated.record.icon?.png, png, 'updateMiniAppIcon 写 png 缓存')
  // 重新读取
  const readBack = await storage.getMiniApp(id)
  assert.equal(readBack?.icon?.png, png)
  // 非法 icon 拒绝
  const badIcon = await storage.updateMiniAppIcon(id, { generator: 'vitro-web', version: 1, appearance: 'default', layers: [] })
  assert.equal(badIcon.ok, false)
  assert.equal(badIcon.code, 'E_VALIDATION')
  // 不存在记录
  const missing = await storage.updateMiniAppIcon('html-nope', iconA, png)
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'MINIAPP_NOT_FOUND')
  // 非法 png
  const badPng = await storage.updateMiniAppIcon(id, iconA, 'data:text/html;base64,AAAA')
  assert.equal(badPng.ok, false)
  // 旧记录无 icon：直接写 raw 记录（模拟 v1 数据），读取不崩溃
  const idb = requireProbe(path.join(outDir, 'probe.cjs'))
  void idb
  // 通过 importMiniAppFromText 导入另一个 app 不带 icon
  const plain = await storage.importMiniAppFromText('no-icon-app', html.replace('Icon Probe', 'No Icon'))
  assert.equal(plain.ok, true)
  assert.equal(plain.record.icon, undefined, '无 icon 导入记录无 icon 字段')
  const listPlain = await storage.listMiniApps()
  const plainMeta = listPlain.find((item) => item.id === plain.record.id)
  assert.ok(plainMeta && plainMeta.icon === undefined, 'meta 无 icon 不报错')
  // 重导入不带 icon 保留已有 icon
  const reimport = await storage.importMiniAppFromText('icon-app-renamed', html)
  assert.equal(reimport.ok, true)
  assert.equal(reimport.record.icon?.png, png, '重导入保留已有图标')
  console.log('OK 5: storage v2（options.icon / listMeta icon / updateMiniAppIcon png / 非法拒绝 / 旧记录无 icon 兜底 / 重导入保留）')
}

// ===========================================================================
// 6. 预设懒加载
// ===========================================================================
{
  for (const preset of presets.MINI_APP_PRESETS) {
    assert.ok(!('html' in preset), `${preset.id} 元数据无 html 字段`)
    assert.ok(preset.icon, `${preset.id} 元数据带 icon`)
  }
  assert.equal(presets.MINI_APP_PRESETS.length, 7)
  const ids = presets.MINI_APP_PRESETS.map((item) => item.id).sort()
  assert.deepEqual(ids, ['dice-3d', 'doudizhu-3d', 'gomoku-3d', 'guandan-3d', 'math-3d', 'mbti', 'xiangqi-3d'])
  // 加载
  presets.__resetPresetCache()
  const diceHtml = await presets.loadPresetHtml('dice-3d')
  assert.ok(typeof diceHtml === 'string' && diceHtml.length > 1000, 'loadPresetHtml(dice-3d) 返回 HTML')
  assert.ok(diceHtml.includes('<!doctype html') || diceHtml.includes('<!DOCTYPE html'), 'HTML 内容含 doctype')
  assert.equal(presets.peekPresetHtml('dice-3d'), diceHtml, 'peek 命中缓存')
  assert.equal(await presets.loadPresetHtml('dice-3d'), diceHtml, '二次加载同内容（缓存）')
  // 与源文件一致
  const fs = await import('node:fs')
  const source = fs.readFileSync(path.join(root, 'src/assets/miniapps/dice-3d.html'), 'utf8')
  assert.equal(diceHtml, source, 'loadPresetHtml 结果与源文件一致')
  // 未知 id
  await assert.rejects(() => presets.loadPresetHtml('unknown-preset'), (error) => error?.code === 'PRESET_NOT_FOUND')
  // 预加载顺序（实际字节升序：math 74931 < dice 75289 < gomoku 133834 < mbti 162267 < doudizhu 229570 < guandan 255610 < xiangqi 1366183）
  assert.deepEqual([...presets.PRESET_PRELOAD_ORDER], ['math-3d', 'dice-3d', 'gomoku-3d', 'mbti', 'doudizhu-3d', 'guandan-3d', 'xiangqi-3d'])
  assert.equal(await presets.preloadPreset('dice-3d'), true)
  assert.equal(await presets.preloadPreset('unknown'), false)
  // preloadAllPresets（无 requestIdleCallback → setTimeout 分片；每片 1 个）
  presets.__resetPresetCache()
  const cancel1 = presets.preloadAllPresets()
  // 去重：再次调用返回同一 run 的 cancel 且不重新排队
  assert.equal(typeof cancel1, 'function', 'preloadAllPresets 返回 cancel 函数')
  const cancel2 = presets.preloadAllPresets()
  assert.equal(typeof cancel2, 'function', '重复调用仍返回 cancel')
  // 共享 run：先释放一个消费者的引用（cancel1），仍持有引用的 cancel2 应让 run 完整加载 6/6（不被任一 unmount 取消）
  cancel1()
  await presets.waitForPreloadIdle()
  for (const id of presets.PRESET_PRELOAD_ORDER) {
    const html = presets.peekPresetHtml(id)
    assert.ok(html && html.length > 1000, `preloadAllPresets 共享 run 完整缓存 ${id}（cancel1 释放后不中断）`)
  }
  // 引用计数释放：两个消费者都释放后不再影响后续
  cancel2()
  // 取消后不继续加载：只用「返回的 cancel」验证（不使用全局 cancelPreloadAllPresets 兜底，
  // 否则实现把返回值置空/no-op 也能被全局取消掩盖 → 假绿）
  presets.__resetPresetCache()
  const cancel3 = presets.preloadAllPresets()
  cancel3()
  await presets.waitForPreloadIdle()
  const afterCancel = presets.PRESET_PRELOAD_ORDER.filter((id) => presets.peekPresetHtml(id) !== undefined)
  assert.ok(afterCancel.length < presets.PRESET_PRELOAD_ORDER.length, `返回的 cancel 必须真正取消（已加载 ${afterCancel.length}/6）`)
  // 引用计数：一个消费者 unmount 而另一个仍活跃 → 不被取消，完整加载 6/6（T4）
  presets.__resetPresetCache()
  const cancelA = presets.preloadAllPresets()
  const cancelB = presets.preloadAllPresets()
  cancelA()
  await presets.waitForPreloadIdle()
  for (const id of presets.PRESET_PRELOAD_ORDER) {
    assert.ok(presets.peekPresetHtml(id) !== undefined, `T4 共享预加载不被单个消费者 unmount 取消：${id}`)
  }
  cancelB()
  // 全部消费者释放 → 取消生效（再次测试：两个 cancel 都调用后停止）
  presets.__resetPresetCache()
  const cancelC = presets.preloadAllPresets()
  const cancelD = presets.preloadAllPresets()
  cancelC()
  cancelD()
  await presets.waitForPreloadIdle()
  const afterAllCancel = presets.PRESET_PRELOAD_ORDER.filter((id) => presets.peekPresetHtml(id) !== undefined)
  assert.ok(afterAllCancel.length < presets.PRESET_PRELOAD_ORDER.length, `全部消费者释放后取消生效（已加载 ${afterAllCancel.length}/6）`)
  // 全局 cancelPreloadAllPresets 仍可立即取消（独立于返回的 cancel）
  presets.__resetPresetCache()
  const cancelE = presets.preloadAllPresets()
  presets.cancelPreloadAllPresets()
  await presets.waitForPreloadIdle()
  const afterGlobalCancel = presets.PRESET_PRELOAD_ORDER.filter((id) => presets.peekPresetHtml(id) !== undefined)
  assert.ok(afterGlobalCancel.length < presets.PRESET_PRELOAD_ORDER.length, `cancelPreloadAllPresets 立即取消（已加载 ${afterGlobalCancel.length}/6）`)
  cancelE()
  // 取消后可再次启动（失败/取消可重试）并补全剩余
  presets.preloadAllPresets()
  await presets.waitForPreloadIdle()
  for (const id of presets.PRESET_PRELOAD_ORDER) {
    assert.ok(presets.peekPresetHtml(id) !== undefined, `取消后重新 preload 补全 ${id}`)
  }
  console.log('OK 6: 预设懒加载（元数据无 html/load 与源一致/缓存/未知 id 拒绝/真实体积序/refcount 共享取消+重试/preloadAll 缓存）')
}

// ===========================================================================
// 7. WebMCP miniapp_set_icon / miniapp_generate_icon 真执行（经 registry.executeTool，非源码字符串）
// ===========================================================================
{
  // 初始化 chat store + 注册管理工具（与 shell probe 同构）
  const { registry, manager, host, chatStore, idbMock: idb2 } = mod2
  await chatStore.initChat()
  manager.registerMiniAppManagerTools()
  idb2.__resetIdb()

  // 准备一个可运行/可写图标的记录
  const created = await registry.executeTool('miniapp_create', {
    html: '<!doctype html><html><body><h1>Tool Icon Probe</h1></body></html>',
    name: 'tool-icon-app',
  })
  assert.equal(created.ok, true, created.text)
  const appId = JSON.parse(created.text).id
  assert.ok(appId, 'created app id')
  const before = await storage.getMiniApp(appId)
  const pngBefore = before?.icon?.png
  const execute = async (name, args) => registry.executeTool(name, args)

  // 合法路径：自定义 path icon → set_icon 成功写库、结果 <8KB 可解析、不含 png/thumb
  const goodIcon = {
    generator: 'vitro-web',
    version: 1,
    layers: [
      { id: 'bg', kind: 'background', fill: { from: '#123456', to: '#654321', angle: 90 } },
      { id: 'g', kind: 'path', d: 'M2 12L22 12', viewBox: '0 0 24 24', stroke: '#fff', glass: { specular: 0.5 } },
    ],
  }
  const setOk = await execute('miniapp_set_icon', { id: appId, icon: goodIcon })
  assert.equal(setOk.ok, true, setOk.text)
  assert.equal(setOk.truncated, undefined, 'set_icon 结果不截断')
  const setJson = JSON.parse(setOk.text)
  if (!setJson.ok) { console.log('SET_ICON_DEBUG:', setOk.text.slice(0, 400)) }
  assert.equal(setJson.ok, true)
  assert.equal(setJson.icon.layers.length, 2)
  assert.equal(setJson.icon.hasPng, false)
  assert.ok(!setOk.text.includes('data:image/png;base64,'), 'set_icon 结果不含 base64 png/thumb')
  assert.equal(typeof setJson.pngBytes, 'number', '返回字段 pngBytes（对齐文档）')
  assert.equal(setOk.text.length < 8192, true, `set_icon 结果 <8KB（${setOk.text.length}）`)
  const afterSet = await storage.getMiniApp(appId)
  assert.equal(afterSet.icon.layers[1].d, 'M2 12L22 12', 'set_icon 写库')

  // 17 层拒绝且不写库
  const seventeen = { ...goodIcon, layers: Array.from({ length: 17 }, (_, i) => ({ id: `l${i}`, kind: 'background', fill: '#fff' })) }
  const tooMany = await execute('miniapp_set_icon', { id: appId, icon: seventeen })
  assert.equal(JSON.parse(tooMany.text).error, 'E_VALIDATION', `17 层被拒（${tooMany.text.slice(0, 120)}）`)
  assert.equal((await storage.getMiniApp(appId)).icon.layers[1].d, 'M2 12L22 12', '17 层拒绝不写库')

  // 未知字段拒绝（P2-2）
  const unknownField = await execute('miniapp_set_icon', {
    id: appId,
    icon: { ...goodIcon, extraField: 'x' },
  })
  assert.equal(JSON.parse(unknownField.text).error, 'E_VALIDATION', `未知 icon 字段被拒（${unknownField.text.slice(0, 120)}）`)
  assert.match(JSON.parse(unknownField.text).message, /未知字段.*extraField/)
  const unknownLayerField = await execute('miniapp_set_icon', {
    id: appId,
    icon: { ...goodIcon, layers: [{ ...goodIcon.layers[0], bogus: 1 }] },
  })
  assert.equal(JSON.parse(unknownLayerField.text).error, 'E_VALIDATION', '未知 layer 字段被拒')
  assert.match(JSON.parse(unknownLayerField.text).message, /未知字段/)

  // generate_icon：未知 kubai 拒绝且不写库
  const unknownKubai = await execute('miniapp_generate_icon', {
    id: appId,
    base: { kind: 'kubai', name: 'definitely-not-an-icon' },
  })
  assert.equal(JSON.parse(unknownKubai.text).error, 'E_VALIDATION', `未知 kubai 被拒（${unknownKubai.text.slice(0, 120)}）`)
  assert.equal((await storage.getMiniApp(appId)).icon.layers[1].d, 'M2 12L22 12', '未知 kubai 拒绝不写库')

  // generate_icon：kubai 名字路径穿越拒绝
  const traversal = await execute('miniapp_generate_icon', {
    id: appId,
    base: { kind: 'kubai', name: '../../etc/passwd' },
  })
  assert.equal(JSON.parse(traversal.text).error, 'E_VALIDATION', 'kubai 路径穿越被拒')

  // generate_icon：含 <script> 的 SVG 拒绝
  const scriptSvg = await execute('miniapp_generate_icon', {
    id: appId,
    base: { kind: 'svg', text: '<svg viewBox="0 0 24 24"><script>alert(1)</script><path d="M0 0"/></svg>' },
  })
  assert.equal(JSON.parse(scriptSvg.text).error, 'E_VALIDATION', 'SVG script 被拒')

  // generate_icon：合法 kubai 成功写库（含 P1-2 sync + P1-1 结果轻量）
  const genOk = await execute('miniapp_generate_icon', {
    id: appId,
    base: { kind: 'kubai', name: 'dice' },
    palette: ['#075985', '#38BDF8', '#FFFFFF'],
  })
  assert.equal(genOk.ok, true, genOk.text)
  assert.equal(genOk.truncated, undefined, 'generate_icon 结果不截断')
  const genJson = JSON.parse(genOk.text)
  assert.equal(genJson.ok, true)
  assert.ok(genOk.text.length < 8192, `generate_icon 结果 <8KB（${genOk.text.length}）`)
  assert.ok(!genOk.text.includes('data:image/png;base64,'), 'generate_icon 结果不含 base64')
  assert.equal(typeof genJson.pngBytes, 'number')
  const afterGen = await storage.getMiniApp(appId)
  assert.equal(afterGen.icon.layers[1].d, (await kubai.loadKubaiPath('dice')).d, 'generate_icon 写入 kubai path')
  // generate_icon：kubai-layers（duotone 分层玻璃）→ 写入 ≥3 层（bg + 底层玻璃板 + 前景）且底/前景 glass 不同
  const genLayers = await execute('miniapp_generate_icon', {
    id: appId,
    base: { kind: 'kubai-layers', name: 'crown' },
    palette: ['#7F1D1D', '#F59E0B', '#FFFFFF'],
  })
  assert.equal(genLayers.ok, true, genLayers.text)
  const genLayersJson = JSON.parse(genLayers.text)
  assert.equal(genLayersJson.ok, true)
  assert.ok(genLayersJson.icon.layers.length >= 3, `kubai-layers 写入 ≥3 层（${genLayersJson.icon.layers.length}）`)
  const afterLayers = await storage.getMiniApp(appId)
  assert.ok(afterLayers.icon.layers.length >= 3, 'duotone 分层入库')
  const backL = afterLayers.icon.layers.find((l) => l.glass && (l.glass.blur ?? 0) >= 0.25)
  assert.ok(
    backL && (backL.glass.density ?? 1) <= 0.5 && (backL.opacity ?? 1) >= 0.95,
    '底层为磨砂玻璃板（blur ≥ 0.25、density ≤ 0.5、opacity 保持 1）'
  )
  assert.equal(genLayersJson.icon.layers.length, afterLayers.icon.layers.length, '摘要层数一致')

  // generate_icon：合法 path + palette 成功
  const genPath = await execute('miniapp_generate_icon', {
    id: appId,
    base: { kind: 'path', d: 'M4 4L20 20', viewBox: '0 0 24 24' },
    palette: ['#111111', '#222222'],
    glass: { specular: 0.4 },
  })
  assert.equal(genPath.ok, true, genPath.text)
  assert.equal(JSON.parse(genPath.text).ok, true)

  // P1-1：miniapp_get / miniapp_list 在写 thumb/大 png 后仍 <8KB 可解析、不含 base64
  const bigPng = 'data:image/png;base64,' + 'A'.repeat(1_000_000)
  const bigThumb = 'data:image/png;base64,' + 'B'.repeat(30_000)
  const withCaches = await storage.updateMiniAppIcon(appId, { ...afterGen.icon, thumb: bigThumb }, bigPng)
  assert.equal(withCaches.ok, true, '写入 30KB thumb + 1MB png 成功')
  await host.loadMiniApps()
  const getOut = await execute('miniapp_get', { id: appId })
  assert.equal(getOut.ok, true)
  assert.equal(getOut.truncated, undefined, 'miniapp_get 不被截断')
  assert.ok(getOut.text.length < 8192, `miniapp_get <8KB（${getOut.text.length}）`)
  const getJson = JSON.parse(getOut.text)
  assert.equal(getJson.id, appId)
  assert.ok(getJson.icon, 'miniapp_get 返回 icon 摘要')
  assert.ok(!getOut.text.includes('data:image/png;base64,'), 'miniapp_get 不含 png/thumb base64')
  assert.ok(!getOut.text.includes('AAAA'), 'miniapp_get 不含大 png 内容')
  assert.ok(!getOut.text.includes('BBBB'), 'miniapp_get 不含 thumb 内容')
  const listOut = await execute('miniapp_list', {})
  assert.equal(listOut.truncated, undefined, 'miniapp_list 不被截断')
  assert.ok(listOut.text.length < 8192, `miniapp_list <8KB（${listOut.text.length}）`)
  const listJson = JSON.parse(listOut.text)
  const item = listJson.items.find((x) => x.id === appId)
  assert.ok(item && item.icon, 'miniapp_list 返回轻量 icon 摘要')
  assert.equal(item.icon.layers, undefined, 'miniapp_list 条目不内嵌 layers（详情走 miniapp_get）')
  assert.equal(typeof item.icon.iconHash, 'string', 'list 条目含 iconHash')
  assert.equal(item.icon.hasIcon, true, 'list 条目 hasIcon=true')
  // P1-B：list 的 hasPng/hasThumb 必须反映记录真实存在性（不是恒 false）
  assert.equal(item.icon.hasPng, true, 'list 条目 hasPng 真实（记录有 png）')
  assert.equal(item.icon.hasThumb, true, 'list 条目 hasThumb 真实（记录有 thumb）')
  assert.ok(!listOut.text.includes('data:image/png;base64,'), 'miniapp_list 不含 base64')
  // storage metaIcon 也剥离 thumb/png，但保留 hasPng/hasThumb 真实性
  const metaList = await storage.listMiniApps()
  const metaItem = metaList.find((x) => x.id === appId)
  assert.ok(metaItem.icon && metaItem.icon.thumb === undefined && metaItem.icon.png === undefined, 'storage metaIcon 剥离 png/thumb')
  assert.equal(metaItem.hasPng, true, 'storage meta hasPng 真实')
  assert.equal(metaItem.hasThumb, true, 'storage meta hasThumb 真实')

  // P2-1：create/update schema 声明 icon，且 update 传 icon 能写库
  const mgrTools = registry.getRegisteredTools().find((t) => t.name === 'miniapp_update')
  assert.ok(mgrTools.inputSchema.properties.icon, 'miniapp_update schema 含 icon')
  const mgrCreate = registry.getRegisteredTools().find((t) => t.name === 'miniapp_create')
  assert.ok(mgrCreate.inputSchema.properties.icon, 'miniapp_create schema 含 icon')
  assert.ok(mgrTools.description.includes('icon'), 'miniapp_update 描述提及 icon')
  const updIcon = await execute('miniapp_update', {
    id: appId,
    icon: { generator: 'vitro-web', version: 1, layers: [{ id: 'bg', kind: 'background', fill: '#abcdef' }, { id: 'g', kind: 'path', d: 'M1 1L2 2', viewBox: '0 0 24 24', stroke: '#fff' }] },
  })
  assert.equal(updIcon.ok, true, updIcon.text)
  assert.equal(JSON.parse(updIcon.text).ok, true)
  const afterUpd = await storage.getMiniApp(appId)
  assert.equal(afterUpd.icon.layers[1].d, 'M1 1L2 2', 'miniapp_update icon 写库')

  // P2-3：预设重导入不覆盖已有自定义 icon
  const customIcon = { generator: 'vitro-web', version: 1, layers: [{ id: 'bg', kind: 'background', fill: '#ff00aa' }, { id: 'g', kind: 'path', d: 'M9 9L12 12', viewBox: '0 0 24 24', stroke: '#fff' }] }
  const presetImported = await storage.importMiniAppFromText('preset-custom', '<!doctype html><html><body><p>p1</p></body></html>', { icon: customIcon })
  assert.equal(presetImported.ok, true)
  const cid = presetImported.record.id
  const newIcon = await storage.updateMiniAppIcon(cid, customIcon, 'data:image/png;base64,AAAA')
  assert.equal(newIcon.ok, true)
  // 再次导入同内容（预设重新打开）带不同 options.icon → 不覆盖
  const again = await storage.importMiniAppFromText('preset-custom', '<!doctype html><html><body><p>p1</p></body></html>', {
    icon: { generator: 'vitro-web', version: 1, layers: [{ id: 'bg', kind: 'background', fill: '#00ff00' }] },
  })
  assert.equal(again.ok, true)
  assert.equal(again.record.id, cid, '同内容复用同 id')
  assert.equal(again.record.icon.layers[1].d, 'M9 9L12 12', '再次导入不覆盖已自定义图标')
  assert.equal(again.record.icon.png, 'data:image/png;base64,AAAA', '已有 png 缓存保留')

  // P2-1：单图标最坏合法输入（16 层 × 64 CJK id × 全字段 × 长 path）→ set_icon/get/update/create 结果 <8KB 可解析（UTF-8 字节）
  {
    const cjk64 = '图'.repeat(64)
    const bigD = (() => { let s = 'M1 1'; for (let i = 0; i < 700; i += 1) s += `L${(i % 20) + 1} ${(i % 17) + 1}`; return s })()
    const worstLayer = {
      id: cjk64,
      kind: 'path',
      d: bigD,
      viewBox: '-1000000 -1000000 2000000 2000000',
      fill: { from: 'rgba(255, 255, 255, 0.50)', to: 'hsl(360, 100%, 50%)', angle: 135.5 },
      stroke: 'rgba(255, 255, 255, 0.50)',
      strokeWidth: 2.5,
      opacity: 0.55,
      glass: { specular: 0.123, shadow: 0.456, translucency: 0.789, blur: 0.321, refraction: 0.654, tint: 'rgba(255, 255, 255, 0.50)' },
    }
    const worst = { generator: 'vitro-web', version: 1, appearance: 'default', layers: Array.from({ length: 16 }, () => ({ ...worstLayer })) }
    const bytesOf = (s) => Buffer.byteLength(s, 'utf8')
    const checkParseable = (label, out) => {
      assert.equal(out.truncated, undefined, `${label} 不被 registry 截断`)
      assert.ok(bytesOf(out.text) < 8192, `${label} UTF-8 <8KB（${bytesOf(out.text)}）`)
      const parsed = JSON.parse(out.text)
      assert.notEqual(parsed.truncated, true, `${label} 不是 wrapped partial`)
      assert.ok(parsed.icon && Array.isArray(parsed.icon.layers), `${label} icon.layers 保留`)
      assert.equal(parsed.icon.layers.length, 16, `${label} 16 层齐全`)
      return parsed
    }
    const worstSet = await execute('miniapp_set_icon', { id: appId, icon: worst })
    assert.equal(worstSet.ok, true, worstSet.text.slice(0, 200))
    const worstSetJson = checkParseable('worst set_icon', worstSet)
    assert.equal(worstSetJson.icon.compressed, true, '最坏 icon 触发压缩标记 compressed:true')
    const worstGet = await execute('miniapp_get', { id: appId })
    checkParseable('worst miniapp_get', worstGet)
    const worstUpdate = await execute('miniapp_update', { id: appId, icon: worst })
    assert.equal(worstUpdate.ok, true, worstUpdate.text.slice(0, 200))
    checkParseable('worst miniapp_update', worstUpdate)
    const worstCreate = await execute('miniapp_create', {
      html: '<!doctype html><html><body><h1>worst-icon-app</h1></body></html>',
      name: 'worst-icon-app',
      icon: worst,
    })
    assert.equal(worstCreate.ok, true, worstCreate.text.slice(0, 200))
    checkParseable('worst miniapp_create', worstCreate)
  }

  // P2-8：落库 PNG 缓存降为 256（没有 >72px 消费者，1024 只写不读）；Node 无 canvas 不能真渲染，
  // 这里校验常量 + 落库路径使用 ICON_CACHE_PNG_SIZE/ICON_THUMB_SIZE（非 1024/128 字面量）+ 存储可写 256 PNG
  {
    const gl = mod.glrender
    assert.equal(gl.ICON_RENDER_SIZE, 1024, '按需大图仍可 renderIconToPng(icon, 1024)（常量保留）')
    assert.equal(gl.ICON_CACHE_PNG_SIZE, 256, '落库 PNG 缓存常量为 256（不再 1024）')
    assert.equal(gl.ICON_THUMB_SIZE, 128, '缩略缓存常量为 128')
    const mgrSrc = (await import('node:fs')).readFileSync(path.join(root, 'src/services/miniapp/managerTools.ts'), 'utf8')
    const designerSrc = (await import('node:fs')).readFileSync(path.join(root, 'src/components/miniapp/IconDesigner.tsx'), 'utf8')
    assert.ok(!/renderIconToPng\([^)]*,\s*1024\)/.test(mgrSrc), 'managerTools 落库不再调用 1024 渲染')
    assert.ok(!/renderIconToPng\(draftValid\.value,\s*1024\)/.test(designerSrc), 'IconDesigner 保存不再调用 1024 渲染')
    assert.ok(mgrSrc.includes('ICON_CACHE_PNG_SIZE') && designerSrc.includes('ICON_CACHE_PNG_SIZE'), '落库 PNG 使用 ICON_CACHE_PNG_SIZE')
    assert.ok(mgrSrc.includes('ICON_THUMB_SIZE') && designerSrc.includes('ICON_THUMB_SIZE'), 'thumb 使用 ICON_THUMB_SIZE')
    // 存储层接受 256 PNG（真实 1x1 PNG 头改 IHDR 尺寸即可验证 write/read 不依赖 1024 尺寸）
    const png256Header = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAQAAAAEACAIAAADTED8xAAAAFElEQVR4nGP8z8DAwMDAwMDAAAAGAAMBAQAGAAIA',
      'base64'
    )
    assert.equal(png256Header.readUInt32BE(16), 256, '构造的 PNG IHDR 宽=256')
    const st = await storage.updateMiniAppIcon(appId, { ...afterGen.icon, thumb: 'data:image/png;base64,' + png256Header.toString('base64') }, 'data:image/png;base64,' + png256Header.toString('base64'))
    assert.equal(st.ok, true, 'storage 接受 256 PNG + 128 thumb 缓存')
    await host.loadMiniApps()
    const list256 = JSON.parse((await execute('miniapp_list', {})).text)
    const it256 = list256.items.find((x) => x.id === appId)
    assert.equal(it256.icon.hasPng, true, 'list hasPng 真实（写缓存后）')
    assert.equal(it256.icon.hasThumb, true, 'list hasThumb 真实（写缓存后）')
  }

  // P1-2：运行中实例 set_icon 后 getInstanceRecord(instanceId).icon 即时更新
  const runSession = 'tool-icon-session'
  const cs = chatStore.useChatStore
  const now = Date.now()
  cs.setState({
    ready: true,
    sessions: [
      ...cs.getState().sessions.filter((item) => item.id !== runSession),
      { id: runSession, title: 'tool-icon', createdAt: now, updatedAt: now },
    ],
    activeId: runSession,
    sessionCache: {
      ...cs.getState().sessionCache,
      [runSession]: { id: runSession, title: 'tool-icon', createdAt: now, updatedAt: now, messages: [], rootMessageId: null },
    },
  })
  host.setActiveMiniAppSession(runSession)
  const run = await host.runMiniAppInSession(appId, runSession)
  assert.equal(run.ok, true, JSON.stringify(run))
  const beforeInstIcon = host.getInstanceRecord(run.instanceId).icon
  const setForInstance = await execute('miniapp_set_icon', {
    id: appId,
    icon: { generator: 'vitro-web', version: 1, layers: [{ id: 'bg', kind: 'background', fill: '#000000' }, { id: 'g', kind: 'path', d: 'M5 5L15 15', viewBox: '0 0 24 24', stroke: '#fff' }] },
  })
  assert.equal(setForInstance.ok, true, setForInstance.text)
  const afterInstRecord = host.getInstanceRecord(run.instanceId)
  assert.equal(afterInstRecord.icon.layers[1].d, 'M5 5L15 15', 'P1-2：set_icon 后运行实例 record.icon 即时更新')
  assert.notEqual(afterInstRecord.icon, beforeInstIcon, 'P1-2：实例 record 引用已更新')
  // generate_icon 同样同步
  const genForInstance = await execute('miniapp_generate_icon', {
    id: appId,
    base: { kind: 'path', d: 'M6 6L14 14' },
  })
  assert.equal(genForInstance.ok, true, genForInstance.text)
  assert.equal(host.getInstanceRecord(run.instanceId).icon.layers[1].d, 'M6 6L14 14', 'P1-2：generate_icon 后实例 record.icon 即时更新')
  host.stopMiniAppInstance(run.instanceId)

  console.log('OK 7: miniapp_set_icon/miniapp_generate_icon 真执行（17 层/路径穿越/script SVG/未知 kubai 拒且不写库；合法写库；8KB 可解析不含 base64；P1-2 实例同步；P2-1 schema；P2-3 预设不覆盖）')
}


// ===========================================================================
// 8. P1-B 50 条带图标记录 miniapp_list 可解析（独立 IDB client，放在最后避免影响既有断言）
// ===========================================================================
{
  const { registry, manager, host, chatStore, idbMock: idb3 } = mod2
  await chatStore.initChat()
  manager.registerMiniAppManagerTools()
  idb3.__resetIdb()
  const execute = async (name, args) => registry.executeTool(name, args)
  // P1-B（核心回归）：50 条带图标记录 → miniapp_list 经真 registry.executeTool 仍可解析（分页/轻量条目）
  {
    // 全新 IDB（本段独立，放在最后）；50 条带图标记录 + 6 种真实预设图标 + 长 glyph（覆盖 reviewer 的 3 种构成）
    storage.__resetMiniAppDbConnection()
    await host.loadMiniApps()
    const manyIcons = [
      presetIcons.PRESET_ICONS['dice-3d'],
      presetIcons.PRESET_ICONS['math-3d'],
      presetIcons.PRESET_ICONS['gomoku-3d'],
      presetIcons.PRESET_ICONS['doudizhu-3d'],
      presetIcons.PRESET_ICONS['guandan-3d'],
      presetIcons.PRESET_ICONS['xiangqi-3d'],
    ]
    const bigGlyph = {
      generator: 'vitro-web',
      version: 1,
      appearance: 'default',
      layers: [
        { id: 'bg', kind: 'background', fill: { from: '#075985', to: '#38BDF8', angle: 135 } },
        { id: 'glyph', kind: 'path', d: 'M' + '1 1 L'.repeat(1300).trim(), viewBox: '0 0 24 24', stroke: '#FFFFFF', strokeWidth: 2, glass: { specular: 0.5, shadow: 0.3, translucency: 0.2, blur: 0.4, refraction: 0.18 } },
      ],
    }
    for (let i = 0; i < 50; i += 1) {
      const icon = manyIcons[i % manyIcons.length] ?? bigGlyph
      const r = await storage.importMiniAppFromText(`icon-many-${i}`, `<!doctype html><html><body><p>many ${i}</p></body></html>`, { icon: i % 2 === 0 ? icon : bigGlyph })
      assert.equal(r.ok, true, `导入第 ${i} 条带图标记录`)
    }
    await host.loadMiniApps()
    const bytesOf = (s) => Buffer.byteLength(s, 'utf8')
    const listAll = await execute('miniapp_list', {})
    assert.equal(listAll.truncated, undefined, '50 条带图标记录 miniapp_list 不被 registry 截断')
    assert.ok(bytesOf(listAll.text) < 8192, `50 条 list UTF-8 <8KB（${bytesOf(listAll.text)}）`)
    const parsed = JSON.parse(listAll.text)
    assert.notEqual(parsed.truncated, true, '50 条 list 不是 wrapped partial')
    assert.equal(parsed.total, 50, 'total=50')
    assert.ok(parsed.items.length >= 1 && parsed.items.length <= 50, `items 数量合理（${parsed.items.length}）`)
    assert.ok(parsed.items.every((it) => it.icon === undefined || it.icon.layers === undefined), 'list 条目不内嵌 layers')
    // 分页遍历：limit 10 → 5 页拿全 50 条（每页可解析 <8KB）
    const seen = new Set()
    let offset = 0
    for (let page = 0; page < 10; page += 1) {
      const out = await execute('miniapp_list', { limit: 10, offset })
      assert.equal(out.truncated, undefined, `分页 page${page} 不被 registry 截断`)
      assert.ok(bytesOf(out.text) < 8192, `分页 page${page} <8KB（${bytesOf(out.text)}）`)
      const pageJson = JSON.parse(out.text)
      assert.notEqual(pageJson.truncated, true, `分页 page${page} 不是 wrapped partial`)
      for (const it of pageJson.items) seen.add(it.id)
      if (!pageJson.nextOffset) break
      offset = pageJson.nextOffset
    }
    assert.equal(seen.size, 50, `limit 10 分页遍历可拿全 50 条（实际 ${seen.size}）`)
  }
  console.log('OK 8: miniapp_list 50 条带图标记录经真 registry.executeTool 仍 <8KB 可解析（轻量条目不内嵌 layers；limit/offset 分页可拿全 50 条）')
}

// ===========================================================================
// 9. P2-1/P2-2 残余回归门禁：整结果 8KB 预算（miniapp_get 其余字段 + actions 字节预算）
//    合法富记录：500 CJK 描述 + 16 层常规图标（d≈200B）+ 24 条最大 actions；
//    以及预设风格 8 条长 actions + 16 层图标，均必须 <8KB 可解析（非 wrapped partial）。
// ===========================================================================
{
  const { registry, manager, host, chatStore, idbMock: idb4 } = mod2
  await chatStore.initChat()
  manager.registerMiniAppManagerTools()
  idb4.__resetIdb()
  const execute = async (name, args) => registry.executeTool(name, args)
  storage.__resetMiniAppDbConnection()
  await host.loadMiniApps()
  const bytesOf = (s) => Buffer.byteLength(s, 'utf8')
  const longD = (() => { let s = 'M1 1'; for (let i = 0; i < 40; i += 1) s += `L${(i % 20) + 1} ${(i % 17) + 1}`; return s })()
  const layers16 = [
    { id: 'bg', kind: 'background', fill: { from: '#075985', to: '#38BDF8', angle: 135 } },
    ...Array.from({ length: 15 }, (_, i) => ({
      id: `g${i}`,
      kind: 'path',
      d: longD,
      viewBox: '0 0 24 24',
      stroke: '#FFFFFF',
      strokeWidth: 2,
      glass: { specular: 0.5, shadow: 0.3, translucency: 0.2 },
    })),
  ]
  const icon16 = { generator: 'vitro-web', version: 1, appearance: 'default', layers: layers16 }
  const maxActions = Array.from({ length: 24 }, (_, i) => ({
    name: `action_${i}`,
    description: '描'.repeat(200),
    title: `标题${'题'.repeat(30)}`,
    shortDescription: '短'.repeat(120),
  }))
  // 与真实预设（guandan 8 条经 runtime 截断后 2696 B）同量级：每条 description ~90 CJK
  const realishActions = Array.from({ length: 8 }, (_, i) => ({
    name: ['deal', 'play', 'pass', 'hint', 'analyze', 'undo', 'restart', 'settle'][i],
    description: `完整动作说明 ${i} ` + '说'.repeat(60),
    title: `动作${i}`,
    shortDescription: '短'.repeat(30),
  }))
  const mk = async (name, actions) => {
    const desc = '描'.repeat(500)
    const r = await storage.importMiniAppFromText(name, `<!doctype html><html><body><p>${name}</p></body></html>`, { icon: icon16 })
    assert.equal(r.ok, true, `导入 ${name}`)
    await storage.updateMiniAppMeta(r.record.id, { title: '标题'.repeat(10), actions })
    await host.loadMiniApps()
    return r.record.id
  }
  const checkGet = (label, out, expectedActions) => {
    assert.equal(out.truncated, undefined, `${label} miniapp_get 不被 registry 截断`)
    assert.ok(bytesOf(out.text) < 8192, `${label} miniapp_get UTF-8 <8KB（${bytesOf(out.text)}）`)
    const json = JSON.parse(out.text)
    assert.notEqual(json.truncated, true, `${label} miniapp_get 不是 wrapped partial`)
    assert.ok(json.icon && Array.isArray(json.icon.layers), `${label} miniapp_get 保留 icon 摘要`)
    assert.equal(json.actionCount, expectedActions, `${label} actionCount 保留全量`)
    if (json.actions.length < expectedActions) {
      assert.equal(json.actionsOmitted, true, `${label} actions 裁剪时标明 actionsOmitted`)
    }
    return json
  }
  const checkList = (label, out, id, expectedActions) => {
    assert.equal(out.truncated, undefined, `${label} miniapp_list 不被 registry 截断`)
    assert.ok(bytesOf(out.text) < 8192, `${label} miniapp_list UTF-8 <8KB（${bytesOf(out.text)}）`)
    const json = JSON.parse(out.text)
    assert.notEqual(json.truncated, true, `${label} miniapp_list 不是 wrapped partial`)
    const item = json.items.find((x) => x.id === id)
    assert.ok(item, `${label} list 含目标条目`)
    assert.equal(item.actionCount, expectedActions, `${label} list 条目 actionCount 全量`)
    assert.equal(item.icon.layers, undefined, `${label} list 条目仍不内嵌 layers`)
    if (item.actions.length < expectedActions) {
      assert.equal(item.actionsOmitted, true, `${label} list 条目 actions 裁剪时标明 actionsOmitted`)
    }
    return item
  }
  // 场景 A：24 条最大 actions + 16 层图标 + 500 CJK 描述（单条 actions JSON ~10KB）
  const idA = await mk('p2-rich-max-actions', maxActions)
  const getA = checkGet('max-actions', await execute('miniapp_get', { id: idA }), 24)
  assert.ok(getA.actions.length >= 1 && getA.actions.length <= 24, 'max-actions 保留部分 actions 正文')
  const itemA = checkList('max-actions', await execute('miniapp_list', {}), idA, 24)
  assert.ok(itemA.actions.length <= 24, 'max-actions list 条目 actions 不超 24')
  // 场景 B：预设风格 8 条长 actions + 16 层图标 + 500 desc（reviewer 复现的 16 层 8894B / 12 层 8732B 路径）
  const idB = await mk('p2-rich-preset-actions', realishActions)
  const getB = checkGet('preset-actions', await execute('miniapp_get', { id: idB }), 8)
  assert.equal(getB.actionsOmitted, undefined, 'preset-actions 8 条 actions 在 3600B 预算内全部保留')
  const itemB = checkList('preset-actions', await execute('miniapp_list', {}), idB, 8)
  assert.equal(itemB.actionsOmitted, undefined, 'preset-actions list 条目 8 条 actions 全部保留')
  // 现有 real-preset actions 行为：无图标 + 8 条预设动作 → miniapp_get 完整 8 条且 <8KB
  const idC = await mk('p2-rich-plain', realishActions)
  const getC = checkGet('plain-actions', await execute('miniapp_get', { id: idC }), 8)
  assert.equal(getC.actions.length, 8, 'plain-actions miniapp_get 保留全部 8 条 preset actions')
  console.log('OK 9: P2-1/P2-2 整结果 8KB 预算（miniapp_get 其余字段 + actions 字节预算/actionCount/actionsOmitted）回归门禁通过')
}

console.log('PROBE PASS: icongen（squircle + 校验 + iconSpecHash + kubai + storage v2 + 预设懒加载）全部通过')
process.exit(0)
