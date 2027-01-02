/**
 * 7 个内置预设图标的视觉预览脚本（Chrome CDP + 真实 WebGL2/Canvas2D 渲染）：
 *   node scripts/icongen-preview.mjs
 *
 * 步骤：
 * 1) 用 rspack 打包一个预览入口（引用 PRESET_ICONS + renderIconToPng + AppIcon）；
 * 2) 启动本机 Chrome headless（CDP，随机调试端口），打开临时静态页面；
 * 3) 在页面内逐个调用 renderIconToPng(icon, 1024)，校验：
 *    - 返回 data:image/png;base64；
 *    - 同 icon 二次渲染输出一致（确定性缓存）；
 *    - 四角像素 alpha=0（squircle 圆角裁切）、中心像素 alpha>0（不透明）、边缘内缩可见；
 * 4) 把 7 个 PNG 写入 /private/tmp/icon-gen-preview/<id>.png，并生成预览页截图
 *    /private/tmp/icon-gen-preview/preview.png（6 图标 64/128/256 排布）；
 * 5) 释放 Chrome 与全部进程（finally 清理）。
 *
 * 无 Chrome 时打印 SKIP 并以 0 退出。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'icongen-preview-build')
const previewDir = '/private/tmp/icon-gen-preview'
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

if (!existsSync(chromePath)) {
  console.log('SKIP: Chrome 不存在，跳过 7 个预置图标预览（逻辑断言见 icongen-probe）')
  process.exit(0)
}

mkdirSync(previewDir, { recursive: true })
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

// 1) 打包预览入口（web target，真实浏览器渲染）
const entry = path.join(outDir, 'entry.ts')
writeFileSync(
  entry,
  `import { PRESET_ICONS } from '${root}/src/services/miniapp/presetIcons.ts'
import { MINI_APP_PRESETS } from '${root}/src/services/miniapp/presets.ts'
import { renderIconToPng, iconSpecHash, isWebGl2Available } from '${root}/src/services/miniapp/iconGen/glrender.ts'
import { validateMiniAppIcon } from '${root}/src/services/miniapp/iconGen/validate.ts'
;(window as unknown as { __preview: unknown }).__preview = {
  presets: MINI_APP_PRESETS.map((preset) => ({
    id: preset.id,
    name: preset.name,
    icon: (PRESET_ICONS as Record<string, unknown>)[preset.id],
  })),
  renderIconToPng,
  iconSpecHash,
  isWebGl2Available,
  validateMiniAppIcon,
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
  output: {
    path: ${JSON.stringify(outDir.replace(/\\/g, '/'))},
    filename: 'preview.js',
    publicPath: 'auto',
    clean: false,
  },
  resolve: { extensions: ['.tsx', '.ts', '.js'], extensionAlias: { '.js': ['.ts', '.tsx', '.js'] } },
  module: {
    rules: [
      {
        test: /\\.(j|t)sx?$/,
        exclude: [/node_modules/],
        loader: 'builtin:swc-loader',
        options: { jsc: { parser: { syntax: 'typescript', tsx: true }, transform: { react: { runtime: 'automatic' } }, externalHelpers: true }, env: { targets: ['chrome >= 105'] } },
        type: 'javascript/auto',
      },
      { test: /\\.html$/, type: 'asset/source' },
    ],
  },
  performance: { hints: false },
}
`
)
execFileSync(path.join(root, 'node_modules', '.bin', 'rspack'), ['build', '-c', cfgPath], { cwd: root, stdio: 'pipe' })
rmSync(entry, { force: true })
rmSync(cfgPath, { force: true })

// 2) 静态服务器（index.html + preview.js）
const distDir = outDir
writeFileSync(
  path.join(distDir, 'index.html'),
  `<!doctype html><html><head><meta charset="utf-8"><title>icon preview</title>
<style>body{background:#111;color:#eee;font-family:system-ui;margin:24px}
.grid{display:flex;gap:24px;flex-wrap:wrap;align-items:flex-start}
.card{display:flex;flex-direction:column;align-items:center;gap:8px;padding:12px;border-radius:16px;background:rgba(255,255,255,0.06)}
.card img{display:block;border-radius:0}
.row{display:flex;gap:10px;align-items:flex-end}
.label{font-size:12px;opacity:.7}
</style></head><body><div id="root"></div><script src="/preview.js"></script></body></html>`
)
const PORT = 13693
const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`)
  const file = path.join(distDir, url.pathname === '/' ? 'index.html' : url.pathname.slice(1))
  if (!existsSync(file) || !file.startsWith(distDir)) {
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
const debugPort = 9350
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
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false })
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` })
  for (let i = 0; i < 80; i += 1) {
    await sleep(150)
    try {
      if (await evaluate(`Boolean(window.__preview)`)) {
        break
      }
    } catch {}
  }
  assert.ok(await evaluate(`Boolean(window.__preview)`), 'preview 入口已加载')

  // 3) 7 个预设图标渲染 1024 PNG + 像素断言
  const results = await evaluate(`(async () => {
    const P = window.__preview
    const out = []
    for (const preset of P.presets) {
      const icon = preset.icon
      const valid = P.validateMiniAppIcon(icon)
      const t0 = performance.now()
      const png = await P.renderIconToPng(icon, 1024)
      const t1 = performance.now()
      const png2 = await P.renderIconToPng(icon, 1024)
      const img = new Image()
      await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = png })
      const canvas = document.createElement('canvas')
      canvas.width = 1024
      canvas.height = 1024
      const ctx = canvas.getContext('2d')
      ctx.drawImage(img, 0, 0)
      const corner = ctx.getImageData(2, 2, 1, 1).data
      const corner2 = ctx.getImageData(1020, 1020, 1, 1).data
      const center = ctx.getImageData(512, 512, 1, 1).data
      const midEdge = ctx.getImageData(512, 20, 1, 1).data
      // 连续圆角（Apple/Icon Composer 0.26×size）对角线首不透明像素 = 78px。
      // 行跨度基准取自 Liquid Composer 自身渲染的 public/icon-1024.png 逐像素实测：
      //   diag=78, y0=[320,703], y10=[197,826], y40=[126,897], y200=[10,1013]
      // （y=0 只有半像素覆盖，故容差略宽；y≥10 收紧到 ±8px）。旧自研蒙版在 y0 会外扩到 306，属假基准。
      let diagFirst = 0
      for (let t = 0; t < 512; t += 1) {
        const px = ctx.getImageData(t, t, 1, 1).data
        if (px[3] >= 128) { diagFirst = t; break }
      }
      const rowSpanAt = (y) => {
        let a = -1, b = -1
        for (let x = 0; x < 1024; x += 1) {
          if (ctx.getImageData(x, y, 1, 1).data[3] >= 128) { if (a < 0) a = x; b = x }
        }
        return [a, b]
      }
      const spans = { y0: rowSpanAt(0), y10: rowSpanAt(10), y40: rowSpanAt(40), y200: rowSpanAt(200) }
      const arcProbeAlpha = ctx.getImageData(60, 60, 1, 1).data[3]
      // 背景 mesh 色场采样（排除中央主体区域：取四角附近背景点）：应有多色变化（不是单一纯色），
      // 且渲染确定性（同 icon 二次渲染字节一致已由 deterministic 断言覆盖）
      const bgSamples = [[96, 96], [928, 96], [96, 928], [928, 928], [512, 40], [40, 512]].map(([x, y]) => {
        const d = ctx.getImageData(x, y, 1, 1).data
        return [d[0], d[1], d[2]]
      })
      const bgSpread = Math.max(...bgSamples.map(c => Math.max(...c))) - Math.min(...bgSamples.map(c => Math.min(...c)))
      out.push({
        id: preset.id,
        name: preset.name,
        valid: valid.ok,
        png,
        deterministic: png === png2,
        ms: Math.round(t1 - t0),
        bytes: Math.round(png.length * 0.75),
        size: [img.naturalWidth, img.naturalHeight],
        cornerAlpha: corner[3],
        corner2Alpha: corner2[3],
        centerAlpha: center[3],
        centerRgb: [center[0], center[1], center[2]],
        edgeAlpha: midEdge[3],
        diagFirst,
        spans,
        arcProbeAlpha,
        bgSamples,
        bgSpread,
      })
    }
    return { webgl: P.isWebGl2Available(), items: out }
  })()`)

  assert.equal(results.items.length, 7, '7 个预设图标')
  console.log(`WebGL2 available: ${results.webgl}`)
  writeFileSync(path.join(previewDir, 'summary.json'), JSON.stringify(results, null, 2))
  for (const item of results.items) {
    assert.ok(item.valid, `${item.id} icon 规格有效`)
    assert.ok(item.png.startsWith('data:image/png;base64,'), `${item.id} 输出 PNG dataURL`)
    assert.equal(item.deterministic, true, `${item.id} 确定性（同 icon 同输出）`)
    assert.deepEqual(item.size, [1024, 1024], `${item.id} PNG 1024×1024`)
    assert.equal(item.cornerAlpha, 0, `${item.id} 左上角透明（squircle 圆角裁切）`)
    assert.equal(item.corner2Alpha, 0, `${item.id} 右下角透明`)
    assert.ok(item.centerAlpha > 200, `${item.id} 中心不透明（alpha=${item.centerAlpha}）`)
    assert.ok(item.edgeAlpha > 100, `${item.id} 顶边内缩处不透明（alpha=${item.edgeAlpha}）`)
    assert.ok(item.diagFirst >= 72 && item.diagFirst <= 84, `${item.id} 连续圆角对角线首不透明像素≈78px（实测 ${item.diagFirst}px；超椭圆 n=5 仅≈36 → 被拒）`)
    assert.ok(item.spans.y0[0] >= 310 && item.spans.y0[0] <= 330, `${item.id} 顶行左缘≈318（LC 参考 320；连续圆角，实测 ${item.spans.y0[0]}）`)
    assert.ok(item.spans.y0[1] >= 694 && item.spans.y0[1] <= 714, `${item.id} 顶行右缘≈704（LC 参考 703，实测 ${item.spans.y0[1]}）`)
    assert.ok(item.spans.y40[0] >= 118 && item.spans.y40[0] <= 134, `${item.id} y=40 左缘≈126（LC 参考 126，实测 ${item.spans.y40[0]}）`)
    assert.ok(item.spans.y200[0] >= 6 && item.spans.y200[0] <= 16, `${item.id} y=200 左缘≈10（LC 参考 10，实测 ${item.spans.y200[0]}）`)
    assert.ok(item.spans.y10[0] >= 190 && item.spans.y10[0] <= 206, `${item.id} y=10 左缘≈198（LC 参考 197，实测 ${item.spans.y10[0]}）`)
    assert.equal(item.arcProbeAlpha, 0, `${item.id} (60,60) 在连续圆角外（alpha=${item.arcProbeAlpha}；旧超椭圆 n=5 此处在内）`)
    assert.ok(item.bgSpread > 60, `${item.id} Paper mesh 背景色场有真实空间变化（背景采样 RGB 极差=${item.bgSpread}；单色/错位色场会被拒）`)
    const base64 = item.png.slice('data:image/png;base64,'.length)
    writeFileSync(path.join(previewDir, `${item.id}.png`), Buffer.from(base64, 'base64'))
    console.log(
      `OK ${item.id}: ${item.bytes} bytes, ${item.ms}ms, center=rgb(${item.centerRgb.join(',')}), cornerAlpha=${item.cornerAlpha}`
    )
  }

  // 3b) 多尺寸连续圆角一致性：默认半径必须按 size 等比缩放（历史 bug：非 1024 用了 1024 的绝对半径）
  const multiSize = await evaluate(`(async () => {
    const P = window.__preview
    const icon = P.presets[0].icon
    const sizes = [1024, 512, 256, 128, 64]
    const out = []
    for (const size of sizes) {
      const png = await P.renderIconToPng(icon, size)
      const img = new Image()
      await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = png })
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = size
      const ctx = canvas.getContext('2d')
      ctx.drawImage(img, 0, 0)
      const data = ctx.getImageData(0, 0, size, size).data
      const alphaAt = (x, y) => data[(y * size + x) * 4 + 3]
      let diag = -1
      for (let t = 0; t < size; t += 1) { if (alphaAt(t, t) >= 128) { diag = t; break } }
      const row = Math.round((10 * size) / 1024)
      let left = -1
      for (let x = 0; x < size; x += 1) { if (alphaAt(x, row) >= 128) { left = x; break } }
      out.push({ size, diag, left, center: alphaAt(size >> 1, size >> 1) })
    }
    return out
  })()`)
  for (const item of multiSize) {
    const scale = item.size / 1024
    const expectedDiag = 78 * scale
    const expectedLeft = 197 * scale
    assert.ok(
      Math.abs(item.diag - expectedDiag) <= 2,
      `${item.size}px 连续圆角对角线首不透明 ≈ ${expectedDiag.toFixed(1)}（实测 ${item.diag}）——半径未按尺寸等比缩放会在这里红`
    )
    assert.ok(
      Math.abs(item.left - expectedLeft) <= 4,
      `${item.size}px y=${Math.round(10 * scale)} 左缘 ≈ ${expectedLeft.toFixed(1)}（实测 ${item.left}）`
    )
    assert.ok(item.center > 200, `${item.size}px 中心不透明（alpha=${item.center}）`)
  }
  console.log('OK 多尺寸轮廓:', multiSize.map((item) => `${item.size}px diag=${item.diag}`).join(' / '))

  // 4) 预览页（64/128/256 三尺寸排布）截图
  await evaluate(`(() => {
    const P = window.__preview
    const root = document.getElementById('root')
    root.className = 'grid'
    for (const preset of P.presets) {
      const icon = preset.icon
      const card = document.createElement('div')
      card.className = 'card'
      const row = document.createElement('div')
      row.className = 'row'
      card.appendChild(row)
      for (const size of [64, 128, 256]) {
        const img = document.createElement('img')
        img.width = size
        img.height = size
        img.dataset.size = String(size)
        row.appendChild(img)
        P.renderIconToPng(icon, size).then((png) => { img.src = png })
      }
      const label = document.createElement('div')
      label.className = 'label'
      label.textContent = preset.name
      card.appendChild(label)
      root.appendChild(card)
    }
  })()`)
  await sleep(1500)
  const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true })
  writeFileSync(path.join(previewDir, 'preview.png'), Buffer.from(shot.data, 'base64'))
  console.log(`screenshots: ${previewDir}/preview.png + ${previewDir}/<id>.png ×7`)
  console.log('OK: 7 个预置图标渲染 + 预览截图完成')
} catch (error) {
  console.error('PREVIEW FAIL:', error)
  exitCode = 1
} finally {
  await cleanup()
}
process.exit(exitCode)
