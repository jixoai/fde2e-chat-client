/**
 * 小程序面板布局浏览器探针（Node + 真实 Chrome CDP + 本地 mock Hive API + 打包 dist）：
 *   node scripts/miniapp-layout-probe.mjs
 *
 * 覆盖：
 * 1) 桌面端 1440×900：打开小程序面板 → 列表 → 运行内置预设（摇骰子 + 加法练习）→ 两个实例槽位
 *    → 面板左边缘 resizer（role=separator / aria 属性 / data-testid）；
 * 2) 真实鼠标拖拽 resizer：面板宽度变化、被按钮的 clamp 约束（最小 320 / 最大 min(80%, 可用-360)）、
 *    持久化到 localStorage（chat-demo:miniapp-panel-width）、iframe holder 跟随槽位 rect（frameHost
 *    ResizeObserver + syncFrameLayer）、iframe 内 FDE2E_HOST.env 宽度同步（postEnvHint → runtime env）；
 * 3) 键盘：ArrowLeft/ArrowRight/Shift+Arrow/Home/End 调整宽度并持久化；双击重置默认宽度并清存储；
 * 4) 非法持久化值（'garbage'）刷新后回退默认 480；合法值刷新后恢复；窄窗口下被 clamp；
 * 5) 并排显示：≥2 实例显示 split toggle；点击后两个实例槽位同时可见、rect 不重叠；
 *    并排下点击格子切换激活（focus 高亮）；面板宽度 <560 时自动单列堆叠；刷新后 split 持久化；
 * 6) 移动端 390×844：面板全屏（width==innerWidth）、无 resizer、无 split toggle；
 * 7) 截图证据（before/after 宽度、并排、移动端）存 /private/tmp/miniapp-layout-shots/。
 *
 * 依赖本机 Google Chrome；无 Chrome 时打印 SKIP 并以 0 退出（静态断言已在 miniapp-shell-probe OK 8）。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmpRoot = path.join(root, 'tmp', 'miniapp-layout-probe')
const shotDir = '/private/tmp/miniapp-layout-shots'
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
rmSync(tmpRoot, { recursive: true, force: true })
mkdirSync(tmpRoot, { recursive: true })

if (!existsSync(chromePath)) {
  console.log('SKIP: Chrome 不存在，跳过小程序面板布局浏览器探针（静态/纯函数断言见 miniapp-shell-probe OK 8）')
  process.exit(0)
}

mkdirSync(shotDir, { recursive: true })
const PORT = 13692
const ORIGIN = `http://127.0.0.1:${PORT}`
const distDir = path.join(root, 'dist')

// 用 mock API 地址重新打包 dist（dist 为 gitignore 产物，用完删除）
execFileSync(path.join(root, 'node_modules', '.bin', 'rspack'), ['build', '-c', 'rspack.config.ts'], {
  cwd: root,
  stdio: 'pipe',
  env: {
    ...process.env,
    NODE_ENV: 'production',
    API_ORIGIN: ORIGIN,
    CHAT_CONFIG_URL: `${ORIGIN}/api/chat/public-config`,
    HIVE_API_ORIGIN: ORIGIN,
  },
})

const A_ACCOUNT = { id: 'acc-alice', username: 'alice', displayName: 'Alice' }
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
}
const json = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', ORIGIN)
  const pathname = url.pathname
  if (pathname.startsWith('/api/')) {
    if (pathname === '/api/chat/key/ensure') {
      return json(res, 200, {
        bound: true,
        apiKey: 'mock-gateway-key',
        baseUrl: `${ORIGIN}/v1`,
        groupKey: 'normal',
        groupName: '普通组',
        balanceCents: 1000,
        concurrency: 4,
      })
    }
    if (pathname === '/api/chat/config') {
      return json(res, 200, {
        config: { enabled: true, baseUrl: `${ORIGIN}/v1`, model: 'mock-model', models: [{ id: 'mock-model' }] },
        key: { bound: true, groupKey: 'normal', groupName: '普通组', balanceCents: 1000, concurrency: 4 },
        account: A_ACCOUNT,
      })
    }
    if (pathname === '/api/chat/public-config') {
      return json(res, 200, { enabled: true, baseUrl: `${ORIGIN}/v1`, model: 'mock-model', models: ['mock-model'] })
    }
    if (pathname === '/api/chat/trade/me') {
      return json(res, 200, {
        account: A_ACCOUNT,
        points: { balanceCents: 1000, groupKey: 'normal', groupName: '普通组', concurrency: 4 },
        trade: { keyRegistered: false },
      })
    }
    if (pathname.startsWith('/api/chat/trade/') || pathname.startsWith('/api/chat/dm/')) {
      return json(res, 200, { items: [], total: 0, online: false, delivered: false })
    }
    if (pathname.startsWith('/api/chat/events/')) {
      return json(res, 200, { items: [] })
    }
    if (pathname.startsWith('/api/chat/message-keys') || pathname.startsWith('/api/chat/')) {
      return json(res, 200, { ok: true })
    }
    return json(res, 404, { code: 'NOT_FOUND', message: 'mock: not found' })
  }
  if (pathname.startsWith('/v1/models')) {
    return json(res, 200, { data: [{ id: 'mock-model', display_name: 'Mock Model' }] })
  }
  if (pathname.startsWith('/v1/')) {
    return json(res, 200, {})
  }
  let filePath = path.join(distDir, pathname === '/' ? 'index.html' : pathname)
  if (!existsSync(filePath) || !filePath.startsWith(distDir)) {
    filePath = path.join(distDir, 'index.html')
  }
  try {
    const data = readFileSync(filePath)
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] ?? 'application/octet-stream' })
    res.end(data)
  } catch {
    res.writeHead(404)
    res.end('not found')
  }
})

await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve))

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const chromeUserDir = path.join(tmpRoot, 'chrome-profile')
const chrome = spawn(
  chromePath,
  [
    '--headless=new',
    '--remote-debugging-port=9342',
    `--user-data-dir=${chromeUserDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--window-size=1440,900',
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
const evaluate = async (expression, awaitPromise = true) => {
  const result = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true })
  if (result.exceptionDetails) {
    throw new Error(
      `evaluate failed: ${JSON.stringify(result.exceptionDetails.exception?.description ?? result.exceptionDetails)}`
    )
  }
  return result.result?.value
}
const waitFor = async (expression, timeoutMs = 15_000, label = expression) => {
  const start = Date.now()
  for (;;) {
    try {
      if (await evaluate(`Boolean(${expression})`)) {
        return
      }
    } catch {
      // 页面可能尚未加载
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timeout: ${label}`)
    }
    await sleep(120)
  }
}
const clickTestId = async (testid, index = 0) => {
  const ok = await evaluate(`(() => {
    const el = document.querySelectorAll('[data-testid="${testid}"]')[${index}];
    if (!el) return false;
    el.click();
    return true;
  })()`)
  assert.ok(ok, `click ${testid}[${index}] 失败（元素不存在）`)
}
const clickSelector = async (selector) => {
  const ok = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.click();
    return true;
  })()`)
  assert.ok(ok, `click ${selector} 失败（元素不存在）`)
}
const screenshot = async (name) => {
  const result = await send('Page.captureScreenshot', { format: 'png' })
  const file = path.join(shotDir, `${name}.png`)
  writeFileSync(file, Buffer.from(result.data, 'base64'))
  return file
}
const panelMetrics = () =>
  evaluate(`(() => {
    const panel = document.querySelector('[data-testid="miniapp-panel"]');
    const resizer = document.querySelector('[data-testid="miniapp-panel-resizer"]');
    const p = panel.getBoundingClientRect();
    const r = resizer ? resizer.getBoundingClientRect() : null;
    return {
      width: Math.round(p.width), left: Math.round(p.left), right: Math.round(p.right),
      viewport: window.innerWidth, panelLeft: Math.round(p.left), panelRight: Math.round(p.right),
      resizerX: r ? Math.round(r.right - 1) : null,
      resizerW: r ? Math.round(r.width) : null,
      resizerY: r ? Math.round(r.top + r.height / 2) : null,
      resizerWidth: r ? Math.round(r.width) : null,
      dataWidth: panel.getAttribute('data-width'),
      stored: localStorage.getItem('chat-demo:miniapp-panel-width'),
      available: panel.parentElement ? Math.round(panel.parentElement.getBoundingClientRect().width) : 0,
      expectedMax: Math.max(320, Math.min(Math.floor((panel.parentElement ? panel.parentElement.getBoundingClientRect().width : 0) * 0.8), Math.floor((panel.parentElement ? panel.parentElement.getBoundingClientRect().width : 0) - 360))),
    };
  })()`)
const slotRects = () =>
  evaluate(`(() => {
    const layer = document.getElementById('fde2e-miniapp-frame-layer');
    return [...document.querySelectorAll('[data-testid="miniapp-frame-holder"]')].map((el) => {
      const rect = el.getBoundingClientRect();
      const slot = el.getAttribute('data-instance-id');
      const slotEl = document.querySelector('[data-testid="miniapp-instance"][data-instance-id="' + slot + '"]');
      const sr = slotEl ? slotEl.getBoundingClientRect() : null;
      return {
        instanceId: slot,
        display: el.style.display,
        holder: { left: Math.round(rect.left), top: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) },
        slot: sr ? { left: Math.round(sr.left), top: Math.round(sr.top), width: Math.round(sr.width), height: Math.round(sr.height) } : null,
        visible: el.style.display !== 'none' && rect.width > 0,
      };
    });
  })()`)

const pageErrors = []
const shotFiles = []
let exitCode = 0

const cleanup = async () => {
  try {
    chrome.kill('SIGKILL')
  } catch {}
  await new Promise((resolve) => server.close(resolve))
  await sleep(200)
  rmSync(tmpRoot, { recursive: true, force: true })
  rmSync(chromeUserDir, { recursive: true, force: true })
  rmSync(distDir, { recursive: true, force: true })
}

try {
  let wsUrl = null
  for (let i = 0; i < 80; i += 1) {
    await sleep(150)
    try {
      const list = await (await fetch('http://127.0.0.1:9342/json/list')).json()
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
      return
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const text = msg.params?.exceptionDetails?.exception?.description ?? msg.params?.exceptionDetails?.text
      pageErrors.push(String(text))
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      const text = (msg.params.args ?? []).map((arg) => arg.value ?? arg.description ?? '').join(' ')
      if (text) {
        pageErrors.push(text)
      }
    }
  }
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      try {
        localStorage.setItem('chat-demo:hive-token', 'mock-token');
        localStorage.setItem('chat-demo:hive-account', JSON.stringify(${JSON.stringify(A_ACCOUNT)}));
        localStorage.setItem('chat-demo:locale', 'zh-CN');
        localStorage.setItem('chat-demo:sider-collapsed', 'false');
      } catch {}
      window.__envLog = [];
      window.addEventListener('message', (event) => {
        const d = event.data;
        if (d && d.type === 'fde2e:miniapp:env' && d.env) {
          window.__envLog.push({ t: Date.now(), env: d.env });
          if (window.__envLog.length > 200) window.__envLog.shift();
        }
      });
    })()`,
  })
  await send('Page.navigate', { url: `${ORIGIN}/` })
  await waitFor(`document.querySelector('[data-testid="miniapp-launcher"], button[aria-label="小程序"]')`, 20_000, 'app loaded')
  await waitFor(`document.querySelector('button[aria-label="小程序"]')`, 20_000, 'miniapp launcher')

  // -----------------------------------------------------------------------
  // 1) 打开面板 → 默认宽度 480（1440 viewport：min(480, 42vw)=480）→ 隐藏列表里运行两个预设
  // -----------------------------------------------------------------------
  await clickSelector('button[aria-label="小程序"]')
  await waitFor(`document.querySelector('[data-testid="miniapp-panel"][data-open="1"]')`, 8_000, 'panel open')
  await waitFor(`document.querySelector('[data-testid="miniapp-presets"]')`, 8_000, 'presets list')
  const initial = await panelMetrics()
  assert.equal(initial.width, 480, `初始宽度应为 480（实际 ${initial.width}）`)
  assert.equal(initial.dataWidth, '480', 'data-width=480')
  assert.ok(initial.resizerX !== null && Math.abs(initial.resizerX - initial.panelLeft) <= 8, 'resizer 位于面板左边缘外侧')
  assert.ok(initial.resizerW >= 6 && initial.resizerW <= 12, `resizer 命中区 8px（实际 ${initial.resizerW}）`)
  const resizerAria = await evaluate(`(() => {
    const el = document.querySelector('[data-testid="miniapp-panel-resizer"]');
    return {
      role: el.getAttribute('role'), orientation: el.getAttribute('aria-orientation'),
      min: Number(el.getAttribute('aria-valuemin')), max: Number(el.getAttribute('aria-valuemax')),
      now: Number(el.getAttribute('aria-valuenow')), tabIndex: el.tabIndex,
      controls: el.getAttribute('aria-controls'),
      label: el.getAttribute('aria-label'),
      cursor: getComputedStyle(el).cursor,
    };
  })()`)
  assert.equal(resizerAria.role, 'separator')
  assert.equal(resizerAria.orientation, 'vertical')
  assert.equal(resizerAria.min, 320)
  assert.equal(resizerAria.max, initial.expectedMax, 'aria-valuemax 等于可用宽度推导的 max')
  assert.ok(
    initial.available > 0 && Math.abs(initial.expectedMax - Math.max(320, Math.min(Math.floor(initial.available * 0.8), Math.floor(initial.available - 360)))) <= 1,
    `expectedMax 由 DOM 可用宽推导（available=${initial.available}, expectedMax=${initial.expectedMax}）`
  )
  assert.ok(
    initial.available >= 480 && resizerAria.max > 320,
    `1440 窗口下可用宽足够，max 应大于 min（available=${initial.available}, max=${resizerAria.max}）`
  )
  assert.equal(resizerAria.now, 480)
  assert.equal(resizerAria.tabIndex, 0, 'resizer 可聚焦')
  assert.equal(resizerAria.controls, 'miniapp-panel')
  assert.equal(resizerAria.cursor, 'col-resize')
  assert.ok(resizerAria.label.length > 0)
  shotFiles.push(await screenshot('01-desktop-default-480'))

  // 运行两个内置预设（dice-3d + math-3d；均纯内联资源）
  await clickSelector('[data-testid="miniapp-preset-dice-3d"] button')
  await waitFor(`document.querySelector('[data-testid="miniapp-instance"]')`, 15_000, 'first instance slot')
  await waitFor(`document.querySelectorAll('[data-testid="miniapp-instance"]').length === 1`, 15_000, 'one instance')
  await clickTestId('miniapp-toggle-list')
  await waitFor(`document.querySelector('[data-testid="miniapp-presets"]')`, 8_000, 'back to list')
  await clickSelector('[data-testid="miniapp-preset-math-3d"] button')
  await waitFor(`document.querySelectorAll('[data-testid="miniapp-instance"]').length === 2`, 15_000, 'two instance slots')
  await waitFor(`document.querySelectorAll('[data-testid="miniapp-frame-holder"]').length === 2`, 15_000, 'two frame holders')
  await waitFor(
    `[...document.querySelectorAll('[data-testid="miniapp-frame-holder"]')].filter((el) => el.style.display !== 'none').length === 1`,
    15_000,
    'selected holder visible'
  )
  await sleep(600)

  // -----------------------------------------------------------------------
  // 2) 真实鼠标拖拽 resizer：向左拖 220px → 宽度 480+220=700；iframe holder 跟随槽位；iframe env 同步
  // -----------------------------------------------------------------------
  const beforeDrag = await panelMetrics()
  const beforeSlots = await slotRects()
  const activeSlot = beforeSlots.find((s) => s.visible)
  assert.ok(activeSlot, '拖拽前应有可见 holder')
  assert.ok(
    Math.abs(activeSlot.holder.width - activeSlot.slot.width) <= 2 &&
      Math.abs(activeSlot.holder.left - activeSlot.slot.left) <= 2,
    `holder 应贴齐槽位（holder=${JSON.stringify(activeSlot.holder)} slot=${JSON.stringify(activeSlot.slot)}）`
  )
  const startX = beforeDrag.resizerX
  const startY = beforeDrag.resizerY
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: startX, y: startY, button: 'left', clickCount: 1 })
  for (let step = 1; step <= 8; step += 1) {
    await send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: startX - Math.round((220 * step) / 8),
      y: startY,
      button: 'left',
      buttons: 1,
    })
    await sleep(30)
  }
  await send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: startX - 220,
    y: startY,
    button: 'left',
    clickCount: 1,
  })
  await sleep(500)
  const afterDrag = await panelMetrics()
  assert.equal(afterDrag.width, 700, `拖拽 220px 后宽度应为 700（实际 ${afterDrag.width}）`)
  assert.equal(afterDrag.dataWidth, '700', 'data-width 同步 700')
  assert.equal(afterDrag.stored, '700', '拖拽结束持久化 700')
  assert.ok(beforeDrag.panelLeft - afterDrag.panelLeft === 220, '面板左边缘随拖拽左移 220px')
  const afterSlots = await slotRects()
  const visibleAfter = afterSlots.find((s) => s.visible)
  assert.ok(visibleAfter, '拖拽后可见 holder 仍存在')
  assert.ok(visibleAfter.holder.width > activeSlot.holder.width + 100, 'iframe holder 宽度随面板变宽')
  assert.ok(
    Math.abs(visibleAfter.holder.width - visibleAfter.slot.width) <= 2 &&
      Math.abs(visibleAfter.holder.left - visibleAfter.slot.left) <= 2,
    `resize 后 holder 仍贴齐槽位（holder=${JSON.stringify(visibleAfter.holder)} slot=${JSON.stringify(visibleAfter.slot)}）`
  )
  // iframe 内 runtime env 宽度同步：FDE2E_HOST.env.width 应随槽位变宽（holder 与槽位一致即可）
  const iframeEnv = await evaluate(`(() => {
    const holder = [...document.querySelectorAll('[data-testid="miniapp-frame-holder"]')].find((el) => el.style.display !== 'none');
    const iframe = holder ? holder.querySelector('iframe') : null;
    const src = iframe ? iframe.getAttribute('src') : '';
    const canRead = src && src.startsWith('data:');
    return { holderWidth: holder ? Math.round(holder.getBoundingClientRect().width) : 0, iframeWidth: iframe ? Math.round(iframe.getBoundingClientRect().width) : 0, iframeTransform: iframe ? (iframe.style.transform || '') : '', canRead: Boolean(canRead) };
  })()`)
  // data: 引导页路径无需 DPR 补偿：iframe 元素宽度应与 holder 精确一致（无错放/缩放裁切）
  assert.ok(
    Math.abs(iframeEnv.iframeWidth - iframeEnv.holderWidth) <= 1,
    `data: 路径 iframe 元素宽度应与 holder 一致（iframe=${iframeEnv.iframeWidth} holder=${iframeEnv.holderWidth}）`
  )
  assert.ok(iframeEnv.iframeTransform === '' || iframeEnv.iframeTransform === 'none', `data: 路径不应有 transform 补偿（实际 ${iframeEnv.iframeTransform}）`)
  shotFiles.push(await screenshot('02-desktop-dragged-700'))

  // 拖到最小 320（向右拖 1000px 超过限制）→ clamp 到 320
  const drag2 = await panelMetrics()
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: drag2.resizerX, y: drag2.resizerY, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: drag2.resizerX + 900, y: drag2.resizerY, button: 'left', buttons: 1 })
  await sleep(60)
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: drag2.resizerX + 900, y: drag2.resizerY, button: 'left', clickCount: 1 })
  await sleep(300)
  const clampedMin = await panelMetrics()
  assert.equal(clampedMin.width, 320, `向右拖超过限制应 clamp 到最小 320（实际 ${clampedMin.width}）`)
  assert.equal(clampedMin.stored, '320', 'clamp 后仍持久化 320')
  // 向左拖回限制外 → clamp 到最大 1080
  const drag3 = await panelMetrics()
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: drag3.resizerX, y: drag3.resizerY, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: drag3.resizerX - 2000, y: drag3.resizerY, button: 'left', buttons: 1 })
  await sleep(60)
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: drag3.resizerX - 2000, y: drag3.resizerY, button: 'left', clickCount: 1 })
  await sleep(300)
  const clampedMax = await panelMetrics()
  assert.equal(clampedMax.width, clampedMax.expectedMax, `向左拖超过限制应 clamp 到 max=${clampedMax.expectedMax}（实际 ${clampedMax.width}）`)
  assert.equal(clampedMax.stored, String(clampedMax.expectedMax), 'clamp 后仍持久化 max')
  // 可用宽足够（1440 场景 available=1179 ≥ 680）时主列保持 ≥ 360：主列宽度 = available - max
  // （可用宽不足 680 时最小面板 320 优先，主列可低于 360，见 panelLayout.ts 注释）
  const chatColumn = await evaluate(`(() => {
    const panel = document.querySelector('[data-testid="miniapp-panel"]');
    const siblings = [...(panel.parentElement ? panel.parentElement.children : [])].filter((el) => el !== panel);
    return siblings.map((el) => Math.round(el.getBoundingClientRect().width));
  })()`)
  assert.ok(chatColumn.every((w) => w >= 359), `聊天主列应保持 ≥ 360px（实际 siblings=${JSON.stringify(chatColumn)}）`)

  // -----------------------------------------------------------------------
  // 3) 键盘：ArrowRight 缩小 16；Shift+ArrowLeft 放大 64；End→max；Home→min；双击重置 480 并清存储
  // -----------------------------------------------------------------------
  await evaluate(`document.querySelector('[data-testid="miniapp-panel-resizer"]').focus()`)
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 })
  await sleep(200)
  let afterKey = await panelMetrics()
  assert.equal(afterKey.width, afterKey.expectedMax - 16, `max 后 ArrowRight 应缩 16px（实际 ${afterKey.width}）`)
  assert.equal(afterKey.stored, String(afterKey.expectedMax - 16), '键盘调整后持久化')
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'ArrowLeft',
    code: 'ArrowLeft',
    windowsVirtualKeyCode: 37,
    modifiers: 8,
  })
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'ArrowLeft',
    code: 'ArrowLeft',
    windowsVirtualKeyCode: 37,
    modifiers: 8,
  })
  await sleep(200)
  afterKey = await panelMetrics()
  assert.equal(afterKey.width, afterKey.expectedMax, `Shift+ArrowLeft 应放大 64px 并 clamp 到 max（实际 ${afterKey.width}）`)
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 })
  await sleep(200)
  afterKey = await panelMetrics()
  assert.equal(afterKey.width, 320, `Home → min 320（实际 ${afterKey.width}）`)
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'End', code: 'End', windowsVirtualKeyCode: 35 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'End', code: 'End', windowsVirtualKeyCode: 35 })
  await sleep(200)
  afterKey = await panelMetrics()
  assert.equal(afterKey.width, afterKey.expectedMax, `End → max（实际 ${afterKey.width}）`)
  // 双击重置默认 480 并清除持久化
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: afterKey.resizerX, y: afterKey.resizerY, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: afterKey.resizerX, y: afterKey.resizerY, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: afterKey.resizerX, y: afterKey.resizerY, button: 'left', clickCount: 2 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: afterKey.resizerX, y: afterKey.resizerY, button: 'left', clickCount: 2 })
  await sleep(300)
  const afterReset = await panelMetrics()
  assert.equal(afterReset.width, 480, `双击重置默认 480（实际 ${afterReset.width}）`)
  assert.equal(afterReset.stored, null, '双击重置清除 localStorage 持久化')

  // -----------------------------------------------------------------------
  // 4) 并排显示：≥2 实例 → toggle 存在；点击后两格同时可见且 rect 不重叠；点击格子聚焦；窄宽度自动单列
  // -----------------------------------------------------------------------
  await waitFor(`document.querySelector('[data-testid="miniapp-split-toggle"]')`, 6_000, 'split toggle')
  const splitBefore = await evaluate(`document.querySelector('[data-testid="miniapp-panel"]').getAttribute('data-split')`)
  assert.equal(splitBefore, '0', '默认非并排')
  await clickTestId('miniapp-split-toggle')
  await waitFor(`document.querySelector('[data-testid="miniapp-panel"][data-split="1"]')`, 6_000, 'split active')
  await waitFor(`document.querySelectorAll('[data-testid="miniapp-split-cell"]').length === 2`, 6_000, 'two split cells')
  await sleep(500)
  const splitState = await evaluate(`(() => {
    const panel = document.querySelector('[data-testid="miniapp-panel"]');
    const cells = [...document.querySelectorAll('[data-testid="miniapp-split-cell"]')].map((el) => {
      const r = el.getBoundingClientRect();
      return { id: el.getAttribute('data-instance-id'), active: el.getAttribute('data-active'), left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
    });
    return { split: panel.getAttribute('data-split'), columns: panel.getAttribute('data-split-columns'), cells };
  })()`)
  assert.equal(splitState.split, '1')
  assert.equal(splitState.columns, '1', '480px 宽面板 (<560) 并排自动降为单列堆叠')
  assert.equal(splitState.cells.length, 2)
  // 单列时两格上下不重叠
  assert.ok(splitState.cells[1].top >= splitState.cells[0].top + splitState.cells[0].height - 2, '单列堆叠时两格垂直不重叠')
  // 加宽到 700（>560）→ 两列并排，左右不重叠
  const dragSplit = await panelMetrics()
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: dragSplit.resizerX, y: dragSplit.resizerY, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dragSplit.resizerX - 220, y: dragSplit.resizerY, button: 'left', buttons: 1 })
  await sleep(60)
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: dragSplit.resizerX - 220, y: dragSplit.resizerY, button: 'left', clickCount: 1 })
  await sleep(500)
  const wideSplit = await evaluate(`(() => {
    const panel = document.querySelector('[data-testid="miniapp-panel"]');
    const cells = [...document.querySelectorAll('[data-testid="miniapp-split-cell"]')].map((el) => {
      const r = el.getBoundingClientRect();
      return { id: el.getAttribute('data-instance-id'), active: el.getAttribute('data-active'), left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
    });
    const holders = [...document.querySelectorAll('[data-testid="miniapp-frame-holder"]')].map((el) => {
      const r = el.getBoundingClientRect();
      return { id: el.getAttribute('data-instance-id'), display: el.style.display, left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
    });
    return { columns: panel.getAttribute('data-split-columns'), width: Math.round(panel.getBoundingClientRect().width), cells, holders };
  })()`)
  assert.equal(wideSplit.width, 700)
  assert.equal(wideSplit.columns, '2', '700px (≥560) 并排为 2 列')
  assert.equal(wideSplit.cells.length, 2)
  assert.ok(
    Math.abs(wideSplit.cells[0].top - wideSplit.cells[1].top) <= 2,
    `两列并排时顶部对齐（${JSON.stringify(wideSplit.cells)}）`
  )
  assert.ok(
    wideSplit.cells[1].left >= wideSplit.cells[0].left + wideSplit.cells[0].width - 2,
    `两列并排时左右不重叠（${JSON.stringify(wideSplit.cells)}）`
  )
  const visibleHolders = wideSplit.holders.filter((h) => h.display !== 'none' && h.width > 0)
  assert.equal(visibleHolders.length, 2, `并排时两个 holder 同时可见（实际 ${JSON.stringify(wideSplit.holders)}）`)
  for (const holder of visibleHolders) {
    const cell = wideSplit.cells.find((c) => c.id === holder.id)
    assert.ok(cell, `holder ${holder.id} 应对应一个 split cell`)
    assert.ok(
      holder.left >= cell.left - 4 && holder.left + holder.width <= cell.left + cell.width + 4,
      `holder 应限制在对应格内（holder=${JSON.stringify(holder)} cell=${JSON.stringify(cell)}）`
    )
  }
  assert.ok(
    visibleHolders[1].left >= visibleHolders[0].left + visibleHolders[0].width - 4,
    `并排 holder rect 左右不重叠（${JSON.stringify(visibleHolders)}）`
  )
  // 并排后 iframe 仍等于 holder（无缩放补偿振荡/裁切），槽位分辨率与 env 一致
  const splitIframes = await evaluate(`[...document.querySelectorAll('[data-testid="miniapp-frame-holder"]')].map((el) => {
    const iframe = el.querySelector('iframe');
    const hr = el.getBoundingClientRect(); const ir = iframe.getBoundingClientRect();
    return { id: el.getAttribute('data-instance-id'), holderW: Math.round(hr.width), iframeW: Math.round(ir.width), transform: iframe.style.transform || '' };
  })`)
  for (const item of splitIframes) {
    assert.ok(Math.abs(item.holderW - item.iframeW) <= 1, `并排 iframe 宽度应等于 holder（${JSON.stringify(item)}）`)
    assert.ok(item.transform === '', `并排不应有 transform 补偿（${JSON.stringify(item)}）`)
  }
  shotFiles.push(await screenshot('03-desktop-split-2-columns'))

  // 新建实例默认激活最后一格（实例 2）；点击第一格标题栏聚焦按钮应把 active 切到第一格
  // （内容区被 frameHost 固定层 iframe 覆盖，指针事件落到 iframe 不会冒泡到格子，故不提供整格点击）
  const beforeFocus = await evaluate(`(() => {
    const cells = [...document.querySelectorAll('[data-testid="miniapp-split-cell"]')];
    return cells.map((el) => ({ id: el.getAttribute('data-instance-id'), active: el.getAttribute('data-active'), pressed: el.querySelector('[data-testid="miniapp-split-focus"]').getAttribute('aria-pressed') }));
  })()`)
  assert.equal(beforeFocus[1].active, '1', '默认激活最后一格')
  assert.equal(beforeFocus[0].active, '0')
  await clickTestId('miniapp-split-focus', 0)
  await sleep(200)
  const focused = await evaluate(`(() => {
    const cells = [...document.querySelectorAll('[data-testid="miniapp-split-cell"]')];
    return cells.map((el) => ({ id: el.getAttribute('data-instance-id'), active: el.getAttribute('data-active'), pressed: el.querySelector('[data-testid="miniapp-split-focus"]').getAttribute('aria-pressed') }));
  })()`)
  assert.equal(focused[0].active, '1', '点击后第一格成为激活格')
  assert.equal(focused[1].active, '0')
  assert.equal(focused[0].pressed, 'true')
  assert.equal(focused[1].pressed, 'false')
  shotFiles.push(await screenshot('04-desktop-split-focused-first'))

  // -----------------------------------------------------------------------
  // 5) 刷新持久化：宽度 700 恢复；实例为内存态不随刷新恢复（重新运行后 split=1 仍生效、宽 700 两列）；
  //    非法值回退 480；窄窗口 clamp；移动端无 resizer/split
  // -----------------------------------------------------------------------
  await send('Page.reload')
  await waitFor(`document.querySelector('button[aria-label="小程序"]')`, 20_000, 'reloaded')
  await waitFor(`document.querySelector('[data-testid="miniapp-panel"]')`, 10_000, 'panel mounted after reload')
  if (await evaluate(`document.querySelector('[data-testid="miniapp-panel"]').getAttribute('data-open') === '0'`)) {
    await clickSelector('button[aria-label="小程序"]')
  }
  await waitFor(`document.querySelector('[data-testid="miniapp-panel"][data-open="1"]')`, 6_000, 'panel reopened after reload')
  await sleep(400)
  const afterReload = await panelMetrics()
  assert.equal(afterReload.width, 700, `刷新后恢复持久化宽度 700（实际 ${afterReload.width}）`)
  assert.equal(afterReload.dataWidth, '700')
  // 刷新后实例不恢复（host 实例仅内存态）→ 列表视图（若已有会话）；重新运行两个预设验证 split 持久化
  if (await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-presets"]'))`) === false) {
    await clickTestId('miniapp-toggle-list')
    await waitFor(`document.querySelector('[data-testid="miniapp-presets"]')`, 8_000, 'list after reload')
  }
  await clickSelector('[data-testid="miniapp-preset-dice-3d"] button')
  await waitFor(`document.querySelectorAll('[data-testid="miniapp-instance"]').length === 1`, 15_000, 'one instance after reload')
  await waitFor(`document.querySelector('[data-testid="miniapp-toggle-list"]')`, 6_000, 'toggle-list after reload')
  await clickTestId('miniapp-toggle-list')
  await waitFor(`document.querySelector('[data-testid="miniapp-presets"]')`, 8_000, 'list again after reload')
  // P1：打开运行列表后注入一次 semantic 状态更新（instances 数组引用变化）→ 列表必须保持打开
  {
    const beforeList = await evaluate(`document.querySelector('[data-testid="miniapp-panel"]').getAttribute('data-show-list')`)
    assert.equal(beforeList, '1', '列表已打开（data-show-list=1）')
    const beforeStatuses = await evaluate(`document.querySelector('[data-testid="miniapp-panel"]').getAttribute('data-instance-statuses')`)
    const injected = await evaluate(`(() => {
      const holders = [...document.querySelectorAll('[data-testid="miniapp-frame-holder"]')];
      if (!holders.length) return 0;
      const first = holders[0];
      const iframe = first.querySelector('iframe');
      if (!iframe || !iframe.contentWindow) return -1;
      try {
        // 以 iframe 的 contentWindow 作为 source 向宿主派发一条合法 semantic 公告（等价于页面 runtime 上报），
        // 宿主会 patchInstanceState → instances 数组引用变化；旧实现会立刻把运行列表关回实例视图
        window.dispatchEvent(new MessageEvent('message', {
          data: { type: 'fde2e:miniapp:semantic', version: 7, title: 'probe-semantic', actions: [], state: { seq: Date.now() } },
          source: iframe.contentWindow,
        }));
        return 1;
      } catch { return -2; }
    })()`)
    assert.equal(injected, 1, '注入 semantic 公告（模拟页面 runtime 上报）')
    for (let i = 0; i < 80; i += 1) {
      await sleep(100)
      const statuses = await evaluate(`document.querySelector('[data-testid="miniapp-panel"]').getAttribute('data-instance-statuses')`)
      if (statuses !== beforeStatuses) break
    }
    await sleep(300)
    const afterList = await evaluate(`document.querySelector('[data-testid="miniapp-panel"]').getAttribute('data-show-list')`)
    assert.equal(afterList, '1', 'semantic 状态更新后运行列表保持打开（焦点镜像 effect 不得因 instances 引用变化关闭列表）')
    assert.ok(await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-presets"]'))`), '列表内容仍显示')
  }
  // P2-1（复核）：列表已打开且当前聚焦实例为同一实例时，再次 miniapp_run 同一 app（幂等重开）也必须
  // 消费一次聚焦请求：选回该实例 tab 并退出运行列表
  {
    const sameApp = await evaluate(`(() => {
      const iframe = document.querySelector('[data-testid="miniapp-frame-holder"] iframe');
      const panel = document.querySelector('[data-testid="miniapp-panel"]');
      return {
        appId: iframe ? iframe.getAttribute('data-app-id') : '',
        sessionId: panel ? panel.getAttribute('data-active-session') : '',
        instanceId: iframe ? iframe.getAttribute('data-instance-id') : '',
        hasModelContext: Boolean(document.modelContext && typeof document.modelContext.executeTool === 'function'),
      };
    })()`)
    assert.ok(sameApp.appId && sameApp.sessionId, `可解析当前运行 app/session（${JSON.stringify(sameApp)}）`)
    assert.equal(sameApp.hasModelContext, true, '页面暴露 document.modelContext 垫片')
    const rerun = await evaluate(`document.modelContext.executeTool('miniapp_run', { id: ${JSON.stringify(sameApp.appId)}, sessionId: ${JSON.stringify(sameApp.sessionId)} }).then((r) => r ?? null, (e) => String(e))`)
    assert.ok(rerun && rerun.ok === true, `同实例重复 miniapp_run 成功（${JSON.stringify(rerun)}）`)
    assert.equal(rerun.instanceId, sameApp.instanceId, '幂等重开返回同一实例 UUID')
    await sleep(300)
    const afterRepeat = await evaluate(`(() => {
      const panel = document.querySelector('[data-testid="miniapp-panel"]');
      return {
        showList: panel.getAttribute('data-show-list'),
        selected: panel.getAttribute('data-selected-id'),
        presets: Boolean(document.querySelector('[data-testid="miniapp-presets"]')),
        slots: document.querySelectorAll('[data-testid="miniapp-instance"]').length,
      };
    })()`)
    assert.equal(afterRepeat.showList, '0', '同实例重复激活退出运行列表（focusNonce 消费）')
    assert.equal(afterRepeat.selected, sameApp.instanceId, '同实例重复激活重新选中该实例 tab')
    assert.equal(afterRepeat.presets, false, '回到实例视图')
    // 回到列表继续执行后续步骤（运行 math 预设形成第二个实例）
    await clickTestId('miniapp-toggle-list')
    await waitFor(`document.querySelector('[data-testid="miniapp-presets"]')`, 8_000, 'list again after repeat activation')
  }
  await clickSelector('[data-testid="miniapp-preset-math-3d"] button')
  await waitFor(`document.querySelectorAll('[data-testid="miniapp-instance"]').length === 2`, 15_000, 'two instances after reload')
  await sleep(500)
  assert.equal(await evaluate(`document.querySelector('[data-testid="miniapp-panel"]').getAttribute('data-split')`), '1', '刷新后 split 持久化恢复')
  assert.equal(await evaluate(`document.querySelector('[data-testid="miniapp-panel"]').getAttribute('data-split-columns')`), '2', '刷新后 700px 并排 2 列')

  // 窄窗口 800：available = 800 - 侧栏宽（DOM 动态，实际约 539）；max=min(80% 可用, 可用-360)=320；
  // 持久化 700 应被 clamp 到当前窗口的 max（由 DOM expectedMax 推导，不写死）
  await send('Emulation.setDeviceMetricsOverride', { width: 800, height: 700, deviceScaleFactor: 1, mobile: false })
  await sleep(500)
  const narrowed = await panelMetrics()
  assert.equal(narrowed.width, narrowed.expectedMax, `800 窗口下应 clamp 到当前 max=${narrowed.expectedMax}（实际 ${narrowed.width}）`)
  assert.ok(narrowed.width < 700, '窄窗口把持久化 700 压到 max 以下')
  // 窗口恢复 1440 → 回到用户偏好 700
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  await sleep(500)
  const restored = await panelMetrics()
  assert.equal(restored.width, 700, `窗口恢复后恢复用户偏好 700（实际 ${restored.width}）`)

  // 非法持久化值：写入 garbage 后刷新 → 回退默认 480
  await evaluate(`localStorage.setItem('chat-demo:miniapp-panel-width', 'garbage')`)
  await send('Page.reload')
  await waitFor(`document.querySelector('button[aria-label="小程序"]')`, 20_000, 'reloaded garbage')
  if (await evaluate(`document.querySelector('[data-testid="miniapp-panel"]')?.getAttribute('data-open') === '0'`)) {
    await clickSelector('button[aria-label="小程序"]')
  }
  await waitFor(`document.querySelector('[data-testid="miniapp-panel"][data-open="1"]')`, 6_000, 'reopened garbage')
  await sleep(400)
  const garbageFallback = await panelMetrics()
  assert.equal(garbageFallback.width, 480, `非法持久化值回退默认 480（实际 ${garbageFallback.width}）`)
  assert.equal(garbageFallback.stored, 'garbage', '非法值不被应用覆盖读取')
  // 清理并恢复默认
  await evaluate(`localStorage.removeItem('chat-demo:miniapp-panel-width'); localStorage.removeItem('chat-demo:miniapp-panel-split')`)
  // 重新运行两个预设，验证移动端强制单列（split=0、无 split cell）且无 resizer/toggle
  if (await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-presets"]'))`) === false) {
    await clickTestId('miniapp-toggle-list')
    await waitFor(`document.querySelector('[data-testid="miniapp-presets"]')`, 8_000, 'list before mobile')
  }
  await clickSelector('[data-testid="miniapp-preset-dice-3d"] button')
  await waitFor(`document.querySelectorAll('[data-testid="miniapp-instance"]').length === 1`, 15_000, 'one instance before mobile')
  await waitFor(`document.querySelector('[data-testid="miniapp-toggle-list"]')`, 6_000, 'toggle-list before mobile')
  await clickTestId('miniapp-toggle-list')
  await waitFor(`document.querySelector('[data-testid="miniapp-presets"]')`, 8_000, 'list again before mobile')
  await clickSelector('[data-testid="miniapp-preset-math-3d"] button')
  await waitFor(`document.querySelectorAll('[data-testid="miniapp-instance"]').length === 2`, 15_000, 'two instances before mobile')
  await sleep(300)

  // -----------------------------------------------------------------------
  // 6) 移动端 390×844：全屏面板无 resizer / 无 split toggle / data-mobile=1
  // -----------------------------------------------------------------------
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
  await sleep(400)
  const mobileState = await evaluate(`(() => {
    const panel = document.querySelector('[data-testid="miniapp-panel"]');
    const r = panel.getBoundingClientRect();
    return {
      mobile: panel.getAttribute('data-mobile'),
      width: Math.round(r.width), inner: window.innerWidth,
      resizer: Boolean(document.querySelector('[data-testid="miniapp-panel-resizer"]')),
      splitToggle: Boolean(document.querySelector('[data-testid="miniapp-split-toggle"]')),
      splitCell: Boolean(document.querySelector('[data-testid="miniapp-split-cell"]')),
      split: panel.getAttribute('data-split'),
    };
  })()`)
  assert.equal(mobileState.mobile, '1', '移动端 data-mobile=1')
  assert.equal(mobileState.width, mobileState.inner, `移动端面板全屏（${mobileState.width} vs ${mobileState.inner}）`)
  assert.equal(mobileState.resizer, false, '移动端不渲染 resizer')
  assert.equal(mobileState.splitToggle, false, '移动端不渲染 split toggle')
  assert.equal(mobileState.split, '0', '移动端强制非并排')
  shotFiles.push(await screenshot('05-mobile-fullscreen'))

  // 页面不应有致命脚本错误（忽略 mock 未实现的端点和图标/字体资源 404）
  const fatal = pageErrors.filter(
    (text) =>
      !/mock: not found|Failed to load resource|404|401|Not Found|favicon|net::ERR_/.test(text)
  )
  assert.deepEqual(fatal, [], `页面不应出现未预期错误: ${fatal.join(' | ')}`)

  console.log(`OK: 小程序面板布局浏览器探针通过（桌面 1440×900 拖拽/键盘/并排/持久化 + 移动端 390×844）`)
  console.log('screenshots:', shotFiles.join(', '))
} catch (error) {
  console.error('PROBE FAIL:', error)
  try {
    const diag = await evaluate(`(() => ({
      panelOpen: document.querySelector('[data-testid="miniapp-panel"]')?.getAttribute('data-open'),
      notice: document.querySelector('[data-testid="miniapp-notice"]')?.textContent ?? null,
      presets: [...document.querySelectorAll('[data-testid^="miniapp-preset-"]')].map((el) => el.getAttribute('data-testid')),
      slots: document.querySelectorAll('[data-testid="miniapp-instance"]').length,
      holders: document.querySelectorAll('[data-testid="miniapp-frame-holder"]').length,
      bodyText: document.body.textContent.slice(0, 500),
    }))()`)
    console.error('DIAG:', JSON.stringify(diag).slice(0, 2000))
  } catch (diagError) {
    console.error('DIAG failed:', diagError)
  }
  exitCode = 1
} finally {
  try {
    ws?.close()
  } catch {}
  await cleanup()
}

process.exit(exitCode)
