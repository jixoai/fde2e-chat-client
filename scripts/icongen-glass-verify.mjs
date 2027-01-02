/**
 * 液态玻璃管线量化验证（Chrome CDP + 真实 WebGL2）：
 *   node scripts/icongen-glass-verify.mjs
 *
 * 目的：回答「折射到底有没有把原图扭曲」和「边缘高光到底有没有出现」——不靠肉眼。
 *
 * 1) 同心圆环原图（每 20px 一圈）作背景，玻璃层取「底部近全透明」配方（translucency=1），
 *    沿下半扇区数环：透镜压缩会把环挤向边缘 → 玻璃内环数应显著多于对照图；
 *    负向对照（refraction=0）环数必须与对照图一致（±6），否则说明测量本身不可信。
 * 2) 中灰填充 + specular=1：VCM 高光在中灰上可见 → 顶边内侧亮度峰值应显著高于内部；
 *    specular=0 的负向对照必须没有这个峰。
 * 3) 断言 WebGL2 在跑、HDR 浮点渲染目标可用（SDF_FIELD 精确距离场路径）、0 次静默降级。
 *
 * 产物：/private/tmp/icon-gen-glass-verify/{control,refrOn,refrOff,specMid,specOff}.png + summary.json
 * 无 Chrome 时打印 SKIP 并以 0 退出。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'icongen-glass-verify-build')
const previewDir = '/private/tmp/icon-gen-glass-verify'
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

if (!existsSync(chromePath)) {
  console.log('SKIP: Chrome 不存在，跳过液态玻璃量化验证')
  process.exit(0)
}

mkdirSync(previewDir, { recursive: true })
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

const entry = path.join(outDir, 'entry.ts')
writeFileSync(
  entry,
  `import { renderLiquidIcon, __getLiquidRenderStats } from '${root}/src/services/miniapp/iconGen/lc/render.ts'

const SIZE = 1024
// 同心圆环：每 20px 一圈、2px 白线。径向透镜压缩会让环挤向边缘（环数变多），可直接计数。
const makeRingBg = () => {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = SIZE
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#101010'
  ctx.fillRect(0, 0, SIZE, SIZE)
  ctx.strokeStyle = '#ffffff'
  ctx.lineWidth = 2
  for (let r = 12; r < 520; r += 20) {
    ctx.beginPath()
    ctx.arc(512, 512, r, 0, Math.PI * 2)
    ctx.stroke()
  }
  return canvas
}

// 半径 380 的圆（viewBox 1024），放在中心
const CIRCLE = 'M512 132 A380 380 0 1 1 511.9 132 Z'
// 实际落在画布上的 glyph 半径：viewBox 1024 的图形会被放进 74% 安全区
const GLYPH_R = Math.round(380 * 0.74)
const glassLayer = (glass: unknown, fill = '#FFFFFF') => [
  { id: 'g', kind: 'path', d: CIRCLE, viewBox: '0 0 1024 1024', fill, opacity: 1, glass },
]

;(window as unknown as { __glass: unknown }).__glass = {
  SIZE,
  renderLiquidIcon,
  __getLiquidRenderStats,
  makeRingBg,
  GLYPH_R,
  cases: {
    // 底部近全透明：只有被折射的背景可见
    refrOn: glassLayer({ specular: 0, shadow: 0, translucency: 1, blur: 0, refraction: 1 }),
    refrOff: glassLayer({ specular: 0, shadow: 0, translucency: 1, blur: 0, refraction: 0 }),
    // 中灰不透明本体：VCM 高光在中灰上可见（白/黑都会顶到 VCM 端点）
    specMid: glassLayer({ specular: 1, shadow: 0, translucency: 0, blur: 0, refraction: 0 }, '#808080'),
    specOff: glassLayer({ specular: 0, shadow: 0, translucency: 0, blur: 0, refraction: 0 }, '#808080'),
    // 投影：shadow 0..1 必须产生可见、且方向朝下的偏移投影（参考实现 offsetY=32、multiply 合成）
    shadowOn: glassLayer({ specular: 0, shadow: 1, translucency: 0, blur: 0, refraction: 0 }, '#808080'),
    shadowOff: glassLayer({ specular: 0, shadow: 0, translucency: 0, blur: 0, refraction: 0 }, '#808080'),
    // 本体透明度：density 必须让背景混进本体（蒙版/倒角不受影响）
    densityFull: glassLayer({ specular: 0, shadow: 0, translucency: 0, blur: 0, refraction: 0, density: 1 }, '#FFFFFF'),
    densityHalf: glassLayer({ specular: 0, shadow: 0, translucency: 0, blur: 0, refraction: 0, density: 0.5 }, '#FFFFFF'),
  },
}
`
)
const cfgPath = path.join(outDir, 'rspack.cjs')
writeFileSync(
  cfgPath,
  `const path = require('node:path')
module.exports = {
  mode: 'production',
  context: ${JSON.stringify(root)},
  entry: ${JSON.stringify(entry.replace(/\\/g, '/'))},
  output: { path: ${JSON.stringify(outDir.replace(/\\/g, '/'))}, filename: 'glass.js', publicPath: 'auto', clean: false },
  resolve: { extensions: ['.tsx', '.ts', '.js'], extensionAlias: { '.js': ['.ts', '.tsx', '.js'] } },
  module: {
    rules: [
      {
        test: /\\.(j|t)sx?$/,
        exclude: [/node_modules/],
        loader: 'builtin:swc-loader',
        options: {
          jsc: { parser: { syntax: 'typescript', tsx: true }, transform: { react: { runtime: 'automatic' } }, externalHelpers: true },
          env: { targets: ['chrome >= 105'] },
        },
        type: 'javascript/auto',
      },
    ],
  },
  performance: { hints: false },
}
`
)
writeFileSync(
  path.join(outDir, 'index.html'),
  '<!doctype html><html><head><meta charset="utf-8"><title>glass verify</title></head><body><script src="/glass.js"></script></body></html>'
)

const rspack = path.join(root, 'node_modules', '.bin', 'rspack')
const { execFileSync } = await import('node:child_process')
execFileSync(rspack, ['build', '-c', cfgPath], { cwd: root, stdio: 'pipe' })

const PORT = 13694
const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`)
  const file = path.join(outDir, url.pathname === '/' ? 'index.html' : url.pathname.slice(1))
  if (!existsSync(file) || !file.startsWith(outDir)) {
    res.writeHead(404)
    res.end('not found')
    return
  }
  const ext = path.extname(file)
  res.writeHead(200, {
    'Content-Type': ext === '.html' ? 'text/html; charset=utf-8' : ext === '.js' ? 'application/javascript' : 'application/octet-stream',
  })
  res.end(readFileSync(file))
})
await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve))

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const chromeUserDir = path.join(outDir, 'chrome-profile')
const debugPort = 9351
const chrome = spawn(
  chromePath,
  [
    '--headless=new',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${chromeUserDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-dev-shm-usage',
    '--enable-webgl',
    '--ignore-gpu-blocklist',
    '--window-size=1280,720',
    'about:blank',
  ],
  { stdio: 'ignore' }
)

let ws
let cdpId = 0
const pending = new Map()
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++cdpId
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
const evaluate = async (expression) => {
  const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (result.exceptionDetails) {
    throw new Error(`evaluate failed: ${JSON.stringify(result.exceptionDetails.exception?.description ?? result.exceptionDetails)}`)
  }
  return result.result?.value
}

let exitCode = 0
const cleanup = async () => {
  try {
    ws?.close()
  } catch {}
  try {
    chrome.kill('SIGKILL')
  } catch {}
  await new Promise((resolve) => server.close(resolve))
  await sleep(150)
  rmSync(chromeUserDir, { recursive: true, force: true })
  rmSync(outDir, { recursive: true, force: true })
}

try {
  let wsUrl = null
  for (let i = 0; i < 80; i += 1) {
    await sleep(150)
    try {
      const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()
      const page = list.find((item) => item.type === 'page')
      if (page?.webSocketDebuggerUrl) {
        wsUrl = page.webSocketDebuggerUrl
        break
      }
    } catch {}
  }
  assert.ok(wsUrl, 'Chrome CDP 不可用')
  ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = reject
  })
  ws.onmessage = (event) => {
    let msg
    try {
      msg = JSON.parse(event.data)
    } catch {
      return
    }
    if (msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) {
        entry.reject(new Error(JSON.stringify(msg.error)))
      } else {
        entry.resolve(msg.result)
      }
    }
  }
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
  for (let i = 0; i < 80; i += 1) {
    await sleep(150)
    try {
      if (await evaluate('Boolean(window.__glass)')) {
        break
      }
    } catch {}
  }
  assert.ok(await evaluate('Boolean(window.__glass)'), 'glass verify 入口已加载')

  const result = await evaluate(`(() => {
    const G = window.__glass
    const SIZE = G.SIZE
    const R = G.GLYPH_R
    const rings = G.makeRingBg()
    const copy = (src) => { const c = document.createElement('canvas'); c.width = c.height = SIZE; c.getContext('2d').drawImage(src, 0, 0); return c }
    const control = copy(rings)
    const rendered = {}
    for (const [key, layers] of Object.entries(G.cases)) rendered[key] = copy(G.renderLiquidIcon(rings, layers, SIZE))
    const grab = (canvas) => canvas.getContext('2d').getImageData(0, 0, SIZE, SIZE).data
    const gray = (data, x, y) => data[(Math.round(y) * SIZE + Math.round(x)) * 4]
    // 沿射线数环峰（亮度局部极大 + 亮度阈值）
    const peaksAlong = (data, deg, r0, r1) => {
      const rad = (deg * Math.PI) / 180
      const values = []
      for (let r = r0; r <= r1; r += 0.5) values.push({ r, v: gray(data, 512 + Math.cos(rad) * r, 512 + Math.sin(rad) * r) })
      const peaks = []
      for (let i = 2; i < values.length - 2; i += 1) {
        const cur = values[i]
        const prev = values[i - 1]
        const next = values[i + 1]
        if (cur.v > 120 && cur.v >= prev.v && cur.v >= next.v && (cur.v > prev.v + 6 || cur.v > next.v + 6)) peaks.push(cur.r)
      }
      // 2px 线宽 + 抗锯齿会形成平台，合并 4px 内的相邻峰，避免把一条线数成多个
      const merged = []
      for (const p of peaks) {
        if (!merged.length || p - merged[merged.length - 1] > 4) merged.push(p)
      }
      return merged
    }
    // 下半扇区（translucency=1 时底边接近全透明）：量环间距（压缩 → 间距变小；比数环数稳健，避免环被挤糊后漏计）
    const angles = [60, 75, 90, 105, 120]
    const medianSpacing = (data) => {
      const spacings = []
      for (const deg of angles) {
        const peaks = peaksAlong(data, deg, R * 0.5, R - 10)
        for (let i = 1; i < peaks.length; i += 1) spacings.push(peaks[i] - peaks[i - 1])
      }
      spacings.sort((a, b) => a - b)
      return spacings.length ? Math.round(spacings[Math.floor(spacings.length / 2)] * 10) / 10 : 0
    }
    const dControl = grab(control)
    const spacing = { control: medianSpacing(dControl) }
    for (const key of ['refrOn', 'refrOff']) spacing[key] = medianSpacing(grab(rendered[key]))
    // specular：只在圆内部量（圆顶内侧高光带）；必须做内点判定，否则会量到圆外的白环
    const inside = (x, y, margin) => (x - 512) ** 2 + (y - 512) ** 2 < (R - margin) ** 2
    // 顶边内侧 40px 内取峰值（高光带高度 4/16px + 倒角内环 ~14px）；内部取圆中心区域
    const spec = (data) => {
      let peak = 0
      let peakAt = [0, 0]
      const top = 512 - R
      for (let x = 452; x < 572; x += 1) for (let y = top + 2; y < top + 42; y += 1) {
        if (!inside(x, y, 2)) continue
        const v = gray(data, x, y)
        if (v > peak) { peak = v; peakAt = [x, y] }
      }
      let inner = 0
      let n = 0
      for (let x = 452; x < 572; x += 1) for (let y = 452; y < 572; y += 1) { inner += gray(data, x, y); n += 1 }
      return { edgePeak: peak, peakAt, interiorMean: Math.round(inner / n) }
    }
    const specMid = spec(grab(rendered.specMid))
    const specOff = spec(grab(rendered.specOff))
    // 投影区域：形状下方 / 上方的平均亮度（环形背景两图完全一致，均值差只可能来自投影）
    const bandMean = (data, fromY, toY) => {
      let sum = 0
      let n = 0
      for (let x = 412; x < 612; x += 1) for (let y = fromY; y < toY; y += 1) { sum += gray(data, x, y); n += 1 }
      return sum / n
    }
    // 投影单独用纯白底渲染：multiply 在白底上最灵敏（环形底会把差值平均掉）
    const white = document.createElement('canvas')
    white.width = white.height = SIZE
    const whiteCtx = white.getContext('2d')
    whiteCtx.fillStyle = '#ffffff'
    whiteCtx.fillRect(0, 0, SIZE, SIZE)
    const shadowOnData = grab(copy(G.renderLiquidIcon(white, G.cases.shadowOn, SIZE)))
    const shadowOffData = grab(copy(G.renderLiquidIcon(white, G.cases.shadowOff, SIZE)))
    // 密度：纯橙背景（#FF8000）+ 白本体，density=1 应为纯白、density=0.5 应为 50% 白 + 50% 橙
    const orange = document.createElement('canvas')
    orange.width = orange.height = SIZE
    const orangeCtx = orange.getContext('2d')
    orangeCtx.fillStyle = '#FF8000'
    orangeCtx.fillRect(0, 0, SIZE, SIZE)
    const rgbAt = (data, x, y) => {
      const i = (y * SIZE + x) * 4
      return [data[i], data[i + 1], data[i + 2]]
    }
    const density = {
      full: rgbAt(grab(copy(G.renderLiquidIcon(orange, G.cases.densityFull, SIZE))), 512, 512),
      half: rgbAt(grab(copy(G.renderLiquidIcon(orange, G.cases.densityHalf, SIZE))), 512, 512),
    }
    // 投影是「贴边接触影」：采样紧贴形状外缘（圆底 y≈793、圆顶 y≈231），带内才看得到 multiply 压暗
    const shadow = {
      belowOn: Math.round(bandMean(shadowOnData, 795, 824)),
      belowOff: Math.round(bandMean(shadowOffData, 795, 824)),
      aboveOn: Math.round(bandMean(shadowOnData, 202, 229)),
      aboveOff: Math.round(bandMean(shadowOffData, 202, 229)),
    }
    const images = { control: control.toDataURL('image/png') }
    for (const [key, canvas] of Object.entries(rendered)) images[key] = canvas.toDataURL('image/png')
    return { spacing, specMid, specOff, shadow, density, stats: G.__getLiquidRenderStats(), images }
  })()`)

  for (const [key, png] of Object.entries(result.images)) {
    writeFileSync(path.join(previewDir, `${key}.png`), Buffer.from(png.split(',')[1], 'base64'))
  }
  delete result.images
  writeFileSync(path.join(previewDir, 'summary.json'), JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result, null, 2))

  assert.equal(result.stats.webglAvailable, true, 'WebGL2 液态玻璃渲染器可用')
  assert.equal(result.stats.hdrTargets, true, 'HDR 浮点渲染目标可用（SDF_FIELD 精确距离场路径）')
  assert.equal(result.stats.glassFallbacks, 0, `渲染过程 0 次静默降级（实际 ${result.stats.glassFallbacks}）`)
  assert.ok(result.stats.glassRenders >= 4, `至少 4 层经过 LiquidGlassRenderer.render（实际 ${result.stats.glassRenders}）`)

  const ctlSpacing = result.spacing.control
  const onSpacing = result.spacing.refrOn
  const offSpacing = result.spacing.refrOff
  assert.ok(
    onSpacing <= ctlSpacing * 0.85,
    `折射开启时环间距被压缩（对照 ${ctlSpacing}px → 折射 ${onSpacing}px，应 ≤85%；说明半径方向真的被扭曲）`
  )
  assert.ok(
    Math.abs(offSpacing - ctlSpacing) <= ctlSpacing * 0.06,
    `折射关闭时环间距必须与对照一致（对照 ${ctlSpacing}px vs 关闭 ${offSpacing}px，±6%）——否则测量本身不可信`
  )

  const litGap = result.specMid.edgePeak - result.specMid.interiorMean
  const offGap = result.specOff.edgePeak - result.specOff.interiorMean
  assert.ok(
    litGap >= 25,
    `specular=1 时中灰本体顶边出现高光带（边缘峰值 - 内部均值 = ${litGap}，应 ≥25）`
  )
  assert.ok(
    offGap <= 8,
    `specular=0 时顶边不得出现高光带（边缘峰值 - 内部均值 = ${offGap}，应 ≤8）`
  )

  const [dFullR, dFullG, dFullB] = result.density.full
  const [dHalfR, dHalfG, dHalfB] = result.density.half
  assert.ok(
    Math.min(dFullR, dFullG, dFullB) >= 245,
    `density=1 本体是纯白（实测 rgb(${result.density.full.join(',')})）`
  )
  assert.ok(
    dHalfR >= 245 && dHalfG >= 160 && dHalfG <= 220 && dHalfB >= 95 && dHalfB <= 160,
    `density=0.5 本体混入 50% 背景色（橙底期望 ≈ rgb(255,191,127)，实测 rgb(${result.density.half.join(',')})）`
  )

  const belowDelta = result.shadow.belowOff - result.shadow.belowOn
  const aboveDelta = result.shadow.aboveOff - result.shadow.aboveOn
  assert.ok(
    belowDelta >= 12,
    `shadow=1 时形状下方出现可见投影（下方亮度 ${result.shadow.belowOff} → ${result.shadow.belowOn}，差 ${belowDelta}，应 ≥12）`
  )
  assert.ok(
    aboveDelta < belowDelta / 2,
    `投影方向朝下（上方差 ${aboveDelta} 应远小于下方差 ${belowDelta}）——shadow 值单位或合成方式错了会在这里红`
  )

  console.log(`OK: 环间距 ${ctlSpacing}px → 折射 ${onSpacing}px（负向对照 ${offSpacing}px）、specular 边缘 +${litGap}（负向 ${offGap}）、投影下方 -${belowDelta}/上方 -${aboveDelta}、密度 ${dFullR}/${dHalfG}、0 降级`)
  console.log(`screenshots: ${previewDir}/{control,refrOn,refrOff,specMid,specOff}.png + summary.json`)
} catch (error) {
  console.error('GLASS VERIFY FAIL:', error)
  exitCode = 1
} finally {
  await cleanup()
}

process.exit(exitCode)
