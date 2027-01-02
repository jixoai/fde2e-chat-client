/**
 * 小程序面板布局浏览器探针（Node + 真实 Chrome CDP + 本地 mock Hive API + 打包 dist）：
 *   node scripts/miniapp-layout-probe.mjs
 *
 * 覆盖：
 * 0) 比例布局（Owner 2026-12-31 需求 9）：默认宽度 = round(容器高度 × 390/844)（1440×900 约 416）；
 *    窗口高度 900→1200→900 时宽度随高度等比（≈555→416），data-ratio 同步；
 * 1) 桌面端 1440×900：打开小程序面板 → 列表 → 运行内置预设（摇骰子 + 加法练习）→ 两个实例槽位
 *    → 面板左边缘 resizer（role=separator / aria 属性 / data-testid）；
 * 2) 真实鼠标拖拽 resizer：面板宽度变化、被按钮的 clamp 约束（最小 320 / 最大 min(80%, 可用-360)）、
 *    比例持久化到 localStorage（chat-demo:miniapp-panel-ratio）、iframe holder 跟随槽位 rect（frameHost
 *    ResizeObserver + syncFrameLayer）、iframe 内 FDE2E_HOST.env 宽度同步（postEnvHint → runtime env）；
 * 3) 键盘：ArrowLeft/ArrowRight/Shift+Arrow/Home/End 调整宽度并写回比例；双击重置默认比例并清存储；
 * 4) 非法持久化值（'garbage'）刷新后回退默认比例；合法比例刷新后恢复；窄窗口下被 clamp；
 * 5) 并排显示：≥2 实例显示 split toggle；点击后两个实例槽位同时可见、rect 不重叠；
 *    并排下点击格子切换激活（focus 高亮）；面板宽度 <560 时自动单列堆叠；刷新后 split 持久化；
 * 6) 移动端 390×844：面板全屏（width==innerWidth）、无 resizer、无 split toggle；
 * 7) 中屏抽屉（需求 10）：768×1024 与 1024×1366 竖屏 sider 默认不在布局流（内容宽=视口），
 *    点 tablet-sider-open 出浮层抽屉，点遮罩/选会话收起；1440×900 desktop 常驻 sider 不回归；
 * 8) 状态栏上下文信息（需求 11）：session-status-bar / context-usage-button / context-usage-ring /
 *    popover 打开关闭（Escape/点外）；四档视口 375×667 / 390×844 / 768×1024 / 1440×900 截图；
 * 9) 截图证据存 /private/tmp/miniapp-layout-shots/ 与 /private/tmp/chat-responsive-shots/。
 * 10) 底部 Dock 仅图标（无标题）、溢出方向/data-can-scroll 与真实溢出（4 实例 + 面板 320px）、
 *     长按拖动重排 + Dock 外松手兜底、桌面网格/搜索/菜单/IconDesigner 预览+非法 SVG 错误/保存更新/
 *     长按菜单不触发运行/加载错误态重试、768×1024 平板截图。
 *     端口可用 MINIAPP_LAYOUT_PROBE_PORT / MINIAPP_LAYOUT_CDP_PORT 覆盖。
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
const responsiveShotDir = '/private/tmp/chat-responsive-shots'
const stateShotDir = '/private/tmp/miniapp-states-shots'
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
rmSync(tmpRoot, { recursive: true, force: true })
mkdirSync(tmpRoot, { recursive: true })

if (!existsSync(chromePath)) {
  console.log('SKIP: Chrome 不存在，跳过小程序面板布局浏览器探针（静态/纯函数断言见 miniapp-shell-probe OK 8）')
  process.exit(0)
}

mkdirSync(shotDir, { recursive: true })
mkdirSync(responsiveShotDir, { recursive: true })
mkdirSync(stateShotDir, { recursive: true })
const PORT = Number(process.env.MINIAPP_LAYOUT_PROBE_PORT ?? 13692)
const CDP_PORT = Number(process.env.MINIAPP_LAYOUT_PROBE_CDP_PORT ?? process.env.MINIAPP_LAYOUT_CDP_PORT ?? 9342)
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

const heldStreamResponses = new Set()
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
        config: { enabled: true, baseUrl: `${ORIGIN}/v1`, model: 'mock-model', models: [{ id: 'mock-model', maxContextTokens: 128000 }] },
        key: { bound: true, groupKey: 'normal', groupName: '普通组', balanceCents: 1000, concurrency: 4 },
        account: A_ACCOUNT,
      })
    }
    if (pathname === '/api/chat/public-config') {
      return json(res, 200, { enabled: true, baseUrl: `${ORIGIN}/v1`, model: 'mock-model', models: [{ id: 'mock-model', maxContextTokens: 128000 }] })
    }
    if (pathname === '/api/chat/points/me') {
      return json(res, 200, {
        account: A_ACCOUNT,
        points: { balanceCents: 1000, groupKey: 'normal', groupName: '普通组', concurrency: 4 },
      })
    }
    if (pathname === '/api/chat/points/intents' || pathname === '/api/chat/points/ledger') {
      return json(res, 200, { items: [], total: 0 })
    }
    if (pathname === '/api/chat/users') {
      return json(res, 200, { items: [], total: 0 })
    }
    if (pathname.startsWith('/api/chat/')) {
      return json(res, 200, { ok: true })
    }
    return json(res, 404, { code: 'NOT_FOUND', message: 'mock: not found' })
  }
  if (pathname.startsWith('/v1/models')) {
    return json(res, 200, { data: [{ id: 'mock-model', display_name: 'Mock Model' }] })
  }
  if (pathname.endsWith('/v1/messages') && req.method === 'POST') {
    let bodyText = ''
    req.on('data', (chunk) => { bodyText += chunk })
    req.on('end', () => {
      let lastUserText = bodyText
      try {
        const parsed = JSON.parse(bodyText)
        const messages = Array.isArray(parsed.messages) ? parsed.messages : []
        const lastUser = [...messages].reverse().find((m) => m && m.role === 'user')
        if (lastUser) lastUserText = JSON.stringify(lastUser)
      } catch {}
      if (lastUserText.includes('流式中关闭探针')) {
        // SSE 流式回复：发送 message_start/首个文本增量后保持连接（不结束），供「流式中关闭运行中会话」断言
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
        res.write(`event: message\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm-hold', model: 'mock-model', usage: {} } })}\n\n`)
        res.write(`event: message\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`)
        res.write(`event: message\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'streaming' } })}\n\n`)
        heldStreamResponses.add(res)
        res.on('close', () => heldStreamResponses.delete(res))
        return
      }
      // 普通 SSE 回复（带 usage，供状态栏上下文浮层断言）
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      const frames = [
        { type: 'message_start', message: { id: 'm-probe', model: 'mock-model', usage: { input_tokens: 120, cache_creation_input_tokens: 30, cache_read_input_tokens: 40, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你好，我是测试回复。' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { input_tokens: 120, cache_creation_input_tokens: 30, cache_read_input_tokens: 40, output_tokens: 25 } },
        { type: 'message_stop' },
      ]
      for (const frame of frames) {
        res.write(`event: message\ndata: ${JSON.stringify(frame)}\n\n`)
      }
      res.end()
    })
    return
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
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${chromeUserDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    // 布局/壁纸探针跑 headless SwiftShader WebGL（--disable-gpu 下 WebGL2 不可用 → Paper mesh 壁纸与图标生成器只能走降级）
    '--enable-webgl',
    '--ignore-gpu-blocklist',
    '--use-gl=angle',
    '--enable-unsafe-swiftshader',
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
const screenshotResponsive = async (name) => {
  const result = await send('Page.captureScreenshot', { format: 'png' })
  const file = path.join(responsiveShotDir, `${name}.png`)
  writeFileSync(file, Buffer.from(result.data, 'base64'))
  return file
}
const screenshotState = async (name) => {
  const result = await send('Page.captureScreenshot', { format: 'png' })
  const file = path.join(stateShotDir, `${name}.png`)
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
      dataRatio: panel.getAttribute('data-ratio'),
      storedRatio: localStorage.getItem('chat-demo:miniapp-panel-ratio'),
      storedLegacy: localStorage.getItem('chat-demo:miniapp-panel-width'),
      height: Math.round(p.height),
      containerHeight: panel.parentElement ? Math.round(panel.parentElement.getBoundingClientRect().height) : 0,
      available: panel.parentElement ? Math.round(panel.parentElement.getBoundingClientRect().width) : 0,
      expectedMax: Math.max(320, Math.min(Math.floor((panel.parentElement ? panel.parentElement.getBoundingClientRect().width : 0) * 0.8), Math.floor((panel.parentElement ? panel.parentElement.getBoundingClientRect().width : 0) - 360))),
      defaultWidth: Math.max(320, Math.min(
        Math.max(320, Math.min(Math.floor((panel.parentElement ? panel.parentElement.getBoundingClientRect().width : 0) * 0.8), Math.floor((panel.parentElement ? panel.parentElement.getBoundingClientRect().width : 0) - 360))),
        Math.max(320, Math.round((panel.parentElement ? panel.parentElement.getBoundingClientRect().height : 0) * 390 / 844))
      )),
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
const pageDialogs = []
const shotFiles = []
let exitCode = 0

const cleanup = async () => {
  try {
    chrome.kill('SIGKILL')
  } catch {}
  for (const res of heldStreamResponses) {
    try { res.end() } catch {}
  }
  heldStreamResponses.clear()
  try { server.closeAllConnections?.() } catch {}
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
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()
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
    if (msg.method === 'Page.javascriptDialogOpening') {
      // beforeunload 原生离开确认（有流式/运行中小程序时出现）：记录并接受以继续导航
      pageDialogs.push(String(msg.params?.message ?? ''))
      send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {})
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
  await send('DOM.enable')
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
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel phase')
  await waitFor(`document.querySelector('[data-testid="miniapp-launcher"], button[aria-label="小程序"]')`, 20_000, 'app loaded')
  await waitFor(`document.querySelector('button[aria-label="小程序"]')`, 20_000, 'miniapp launcher')

  // -----------------------------------------------------------------------
  // 1) 打开面板 → 默认宽度 = round(容器高度 × 390/844)（1440×900 容器高约 900 → ≈416）
  //    → 窗口高度 1200 / 900 等比缩放 → 隐藏列表里运行两个预设
  // -----------------------------------------------------------------------
  await clickSelector('button[aria-label="小程序"]')
  await waitFor(`document.querySelector('[data-testid="miniapp-panel"][data-open="1"]')`, 8_000, 'panel open')
  await waitFor(`document.querySelector('[data-testid="miniapp-presets"]')`, 8_000, 'presets list')
  const initial = await panelMetrics()
  const expectedInitial = initial.defaultWidth
  assert.ok(
    Math.abs(expectedInitial - Math.round(initial.containerHeight * 390 / 844)) <= 1 ||
      expectedInitial === 320,
    `默认宽度应为 round(容器高 ${initial.containerHeight} × 390/844)=${Math.round(initial.containerHeight * 390 / 844)}（实际 ${expectedInitial}）`
  )
  assert.equal(initial.width, expectedInitial, `初始宽度应为 ${expectedInitial}（实际 ${initial.width}）`)
  assert.equal(initial.dataWidth, String(expectedInitial), `data-width=${expectedInitial}`)
  assert.ok(Math.abs(Number(initial.dataRatio) - 390 / 844) < 0.001, `data-ratio≈390/844（实际 ${initial.dataRatio}）`)
  assert.equal(initial.storedRatio, null, '默认比例下不写持久化键')
  assert.ok(initial.resizerX !== null && Math.abs(initial.resizerX - initial.panelLeft) <= 8, 'resizer 位于面板左边缘外侧')
  assert.ok(initial.resizerW >= 6 && initial.resizerW <= 12, `resizer 命中区 8px（实际 ${initial.resizerW}）`)
  // 9) 高度变化等比：1200 高 → 宽度随高度等比（≈555，未被上限钳制）；回到 900 → 恢复 ≈416
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1200, deviceScaleFactor: 1, mobile: false })
  await sleep(450)
  const taller = await panelMetrics()
  const expectedTaller = Math.min(
    taller.expectedMax,
    Math.max(320, Math.round(taller.containerHeight * 390 / 844))
  )
  assert.ok(taller.containerHeight > 1000, `1200 高下容器高应 >1000（实际 ${taller.containerHeight}）`)
  assert.equal(taller.width, expectedTaller, `1200 高宽度应等比 = ${expectedTaller}（实际 ${taller.width}）`)
  assert.ok(
    Math.abs(taller.width / taller.containerHeight - 390 / 844) < 0.002,
    `高 1200 宽高比保持手机竖屏（width=${taller.width}, h=${taller.containerHeight}）`
  )
  assert.equal(taller.storedRatio, null, '仅高度变化不改写持久化比例（仍为默认）')
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  await sleep(450)
  const back900 = await panelMetrics()
  assert.equal(back900.width, initial.width, `高度恢复 900 宽度恢复 ${initial.width}（实际 ${back900.width}）`)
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
  assert.equal(resizerAria.now, initial.width)
  assert.equal(resizerAria.tabIndex, 0, 'resizer 可聚焦')
  assert.equal(resizerAria.controls, 'miniapp-panel')
  assert.equal(resizerAria.cursor, 'col-resize')
  assert.ok(resizerAria.label.length > 0)
  shotFiles.push(await screenshot('01-desktop-default-ratio'))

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
  // 1b) 底部 Dock（仅图标无标题/溢出方向/长按拖动重排/持久化）+ 桌面网格 + 标题栏图标
  // -----------------------------------------------------------------------
  {
    // 底部 dock 存在，顶部无 tabs（role=tablist 在 dock 内）
    const dockState = await evaluate(`(() => {
      const dock = document.querySelector('[data-testid="miniapp-dock"]');
      const dockRect = dock ? dock.getBoundingClientRect() : null;
      const panel = document.querySelector('[data-testid="miniapp-panel"]');
      const panelRect = panel.getBoundingClientRect();
      const tabs = [...document.querySelectorAll('[data-testid="miniapp-instance-tab"]')];
      const tablistInDock = dock ? Boolean(dock.querySelector('[role="tablist"]')) : false;
      const icons = tabs.map((el) => {
        const img = el.querySelector('img, [data-testid="miniapp-app-icon"]');
        const r = img ? img.getBoundingClientRect() : null;
        return {
          testid: el.getAttribute('data-testid'),
          appId: el.getAttribute('data-app-id'),
          status: el.getAttribute('data-status'),
          icon: Boolean(img) && r && r.width > 0 && r.height > 0,
          iconW: r ? Math.round(r.width) : 0,
          // 无标题文字：按钮内不应出现名称文本（仅 aria-label/title）
          text: (el.querySelector('[role="tab"]')?.textContent || '').trim(),
        };
      });
      return {
        dock: Boolean(dock),
        dockAtBottom: dockRect ? Math.round(dockRect.bottom) : 0,
        panelBottom: Math.round(panelRect.bottom),
        tablistInDock,
        icons,
        roleTab: tabs.every((el) => el.querySelector('[role="tab"]')),
        scrollbars: dock ? getComputedStyle(dock.querySelector('[role="tablist"]') || dock).scrollbarWidth : '',
        canScrollLeft: dock ? dock.getAttribute('data-can-scroll-left') : null,
        canScrollRight: dock ? dock.getAttribute('data-can-scroll-right') : null,
        mask: (() => { const sc = dock ? dock.querySelector('[role="tablist"]') : null; return sc ? (sc.style.maskImage || sc.style.webkitMaskImage || '') : ''; })(),
      };
    })()`)
    assert.equal(dockState.dock, true, '底部 Dock 存在')
    assert.ok(Math.abs(dockState.dockAtBottom - dockState.panelBottom) <= 2, `Dock 贴面板底部（dock=${dockState.dockAtBottom} panel=${dockState.panelBottom}）`)
    assert.equal(dockState.tablistInDock, true, 'role=tablist 在 dock 内（顶部 tabs 已移除）')
    assert.equal(dockState.icons.length, 2, '两个 Dock 图标')
    for (const item of dockState.icons) {
      assert.equal(item.testid, 'miniapp-instance-tab')
      assert.ok(item.appId, 'dock 项带 data-app-id')
      assert.ok(item.status, 'dock 项带 data-status')
      assert.equal(item.icon, true, `Dock 图标可见（${item.appId}）`)
      assert.equal(item.text, '', `Dock 项无标题文字（${item.appId} -> "${item.text}"）`)
    }
    // 标题栏显示当前实例图标 + 名称
    const headerState = await evaluate(`(() => {
      const header = document.querySelector('[data-testid="miniapp-panel-header"]');
      const current = header ? header.querySelector('[data-testid="miniapp-header-current"]') : null;
      const icon = header ? header.querySelector('[data-testid="miniapp-app-icon"]') : null;
      const ir = icon ? icon.getBoundingClientRect() : null;
      const name = header ? header.querySelector('[data-testid="miniapp-header-name"]') : null;
      return { hasHeader: Boolean(header), hasCurrent: Boolean(current), iconVisible: Boolean(icon && ir && ir.width > 0), name: name ? name.textContent : '' };
    })()`)
    assert.equal(headerState.hasHeader, true, 'panel header 保留')
    assert.equal(headerState.hasCurrent, true, 'header 当前实例区域存在')
    assert.equal(headerState.iconVisible, true, 'header 显示实例图标')
    assert.ok(headerState.name && headerState.name.length > 0, 'header 显示实例名称')
    shotFiles.push(await screenshot('01b-dock-icons-header'))

    // 溢出测试：临时把实例数用同一会话最多 4 个上限不够 → 直接检测 scrollWidth/clientWidth 与方向属性；
    // 数据不足时用缩窄面板触发溢出（面板 min 320 已有 2 项 + ＋，可能不溢出；用 DOM 临时加宽 dock 项模拟）
    const overflowState = await evaluate(`(() => {
      const dock = document.querySelector('[data-testid="miniapp-dock"]');
      const scroller = dock ? dock.querySelector('[role="tablist"]') : null;
      if (!dock || !scroller) return { ok: false };
      // 强制宽度变小以产生溢出（不改 DOM 结构，仅临时样式）
      const prev = dock.style.width;
      dock.style.width = '120px';
      scroller.scrollLeft = 0;
      dock.dispatchEvent(new Event('scroll'));
      // 触发 ResizeObserver / 手动派发 resize
      window.dispatchEvent(new Event('resize'));
      return { ok: true, prev };
    })()`)
    assert.equal(overflowState.ok, true, 'overflow probe applied')
    await sleep(400)
    const overflowAfter = await evaluate(`(() => {
      const dock = document.querySelector('[data-testid="miniapp-dock"]');
      const scroller = dock.querySelector('[role="tablist"]');
      const before = { left: dock.getAttribute('data-can-scroll-left'), right: dock.getAttribute('data-can-scroll-right'), scrollWidth: scroller.scrollWidth, clientWidth: scroller.clientWidth };
      scroller.scrollLeft = scroller.scrollWidth;
      scroller.dispatchEvent(new Event('scroll'));
      return { before, scrollbarWidth: getComputedStyle(scroller).scrollbarWidth };
    })()`)
    assert.ok(overflowAfter.before.scrollWidth > overflowAfter.before.clientWidth, '缩窄后 dock 可横向溢出')
    assert.equal(overflowAfter.before.right, '1', '最左侧可右滚 → data-can-scroll-right=1')
    assert.equal(overflowAfter.before.left, '0', '最左侧不可左滚 → data-can-scroll-left=0')
    assert.equal(overflowAfter.scrollbarWidth, 'none', '滚动条隐藏')
    await sleep(300)
    const overflowScrolled = await evaluate(`(() => {
      const dock = document.querySelector('[data-testid="miniapp-dock"]');
      return { left: dock.getAttribute('data-can-scroll-left'), right: dock.getAttribute('data-can-scroll-right') };
    })()`)
    assert.equal(overflowScrolled.left, '1', '滚到最右后 data-can-scroll-left=1')
    assert.equal(overflowScrolled.right, '0', '滚到最右后 data-can-scroll-right=0')
    // 恢复宽度
    await evaluate(`(() => { const dock = document.querySelector('[data-testid="miniapp-dock"]'); dock.style.width = ''; window.dispatchEvent(new Event('resize')); })()`)
    await sleep(200)

    // 长按拖动重排：拿第一个 dock 项，按住 >500ms 后拖到第二项位置，松手 → 顺序交换并持久化
    const dragInfo = await evaluate(`(() => {
      const items = [...document.querySelectorAll('[data-testid="miniapp-instance-tab"]')];
      const rects = items.map((el) => { const r = el.getBoundingClientRect(); return { appId: el.getAttribute('data-app-id'), cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) }; });
      return { order: rects.map((r) => r.appId), rects };
    })()`)
    assert.equal(dragInfo.rects.length, 2, '拖动前 2 个 dock 项')
    const [a, b] = dragInfo.rects
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: a.cx, y: a.cy, button: 'left', clickCount: 1 })
    await sleep(650) // 长按 500ms 进入拖动
    const midDrag = await evaluate(`Boolean(document.querySelector('.dockItemDragging, [class*="dockItemDragging"]'))`)
    // 拖到第二项位置
    for (let step = 1; step <= 6; step += 1) {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: a.cx + Math.round(((b.cx - a.cx) * step) / 6), y: a.cy, button: 'left', buttons: 1 })
      await sleep(40)
    }
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.cx, y: b.cy, button: 'left', clickCount: 1 })
    await sleep(400)
    const afterDragOrder = await evaluate(`(() => {
      const dock = document.querySelector('[data-testid="miniapp-dock"]');
      const order = [...document.querySelectorAll('[data-testid="miniapp-instance-tab"]')].map((el) => el.getAttribute('data-app-id'));
      return { order, stored: localStorage.getItem('chat-demo:miniapp-dock-order'), dragging: Boolean(dock.querySelector('[class*="dockItemDragging"]')) };
    })()`)
    assert.notEqual(afterDragOrder.order[0], dragInfo.order[0], `长按拖动后顺序变化（${JSON.stringify(dragInfo.order)} → ${JSON.stringify(afterDragOrder.order)}，松手前 dragging=${midDrag}）`)
    assert.deepEqual(afterDragOrder.order, [dragInfo.order[1], dragInfo.order[0]], '第一项移到第二项位置（交换）')
    assert.ok(afterDragOrder.stored && afterDragOrder.stored.includes(dragInfo.order[1]), `顺序持久化到 localStorage（${afterDragOrder.stored}）`)
    assert.equal(afterDragOrder.dragging, false, '松手后清除拖动样式')
    shotFiles.push(await screenshot('01c-dock-after-drag-reorder'))

    // P2-5：拖到 Dock 外松手仍完成/复位（pointer capture + window 监听兜底）
    const dragInfo2 = await evaluate(`(() => {
      const items = [...document.querySelectorAll('[data-testid="miniapp-instance-tab"]')];
      const rects = items.map((el) => { const r = el.getBoundingClientRect(); return { appId: el.getAttribute('data-app-id'), cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) }; });
      const dockRect = document.querySelector('[data-testid="miniapp-dock"]').getBoundingClientRect();
      return { order: rects.map((r) => r.appId), rects, dockTop: Math.round(dockRect.top), dockLeft: Math.round(dockRect.left) };
    })()`)
    const [a2, b2] = dragInfo2.rects
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: a2.cx, y: a2.cy, button: 'left', clickCount: 1 })
    await sleep(650)
    // 拖到第二项（重排），再横向移出 Dock 左侧（仍在主文档的聊天列，非 iframe），在那里松手
    for (let step = 1; step <= 4; step += 1) {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: a2.cx + Math.round(((b2.cx - a2.cx) * step) / 4), y: a2.cy, button: 'left', buttons: 1 })
      await sleep(30)
    }
    const outsideX = Math.max(10, dragInfo2.dockLeft - 40)
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: outsideX, y: a2.cy, button: 'left', buttons: 1 })
    await sleep(60)
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: outsideX, y: a2.cy, button: 'left', clickCount: 1 })
    await sleep(400)
    const afterOutsideRelease = await evaluate(`(() => ({
      order: [...document.querySelectorAll('[data-testid="miniapp-instance-tab"]')].map((el) => el.getAttribute('data-app-id')),
      stored: localStorage.getItem('chat-demo:miniapp-dock-order'),
      dragging: Boolean(document.querySelector('[class*="dockItemDragging"]')),
      selected: document.querySelector('[data-testid="miniapp-panel"]').getAttribute('data-selected-id'),
    }))()`)
    assert.deepEqual(afterOutsideRelease.order, [dragInfo2.order[1], dragInfo2.order[0]], `Dock 外松手仍完成重排（${JSON.stringify(dragInfo2.order)} → ${JSON.stringify(afterOutsideRelease.order)}）`)
    assert.equal(afterOutsideRelease.dragging, false, 'Dock 外松手后拖动样式复位')
    assert.ok(afterOutsideRelease.stored && afterOutsideRelease.stored.includes(dragInfo2.order[1]), 'Dock 外松手也持久化顺序')
    // 复位拖后顺序供后续（保持原稳定）
    await evaluate(`localStorage.removeItem('chat-demo:miniapp-dock-order')`)
  }

  // -----------------------------------------------------------------------
  // -----------------------------------------------------------------------
  // 2) 真实鼠标拖拽 resizer：向左拖 220px → 宽度 = initial+220；iframe holder 跟随槽位；iframe env 同步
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
  const draggedWidth = beforeDrag.width + 220
  assert.equal(afterDrag.width, draggedWidth, `拖拽 220px 后宽度应为 ${draggedWidth}（实际 ${afterDrag.width}）`)
  assert.equal(afterDrag.dataWidth, String(draggedWidth), `data-width 同步 ${draggedWidth}`)
  const draggedRatio = Math.round((draggedWidth / beforeDrag.containerHeight) * 10000) / 10000
  assert.equal(afterDrag.storedRatio, String(draggedRatio), `拖拽结束持久化比例 ${draggedRatio}（实际 ${afterDrag.storedRatio}）`)
  assert.ok(Math.abs(Number(afterDrag.dataRatio) - draggedWidth / afterDrag.containerHeight) < 0.001, 'data-ratio = width/height')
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
  shotFiles.push(await screenshot('02-desktop-dragged-ratio'))

  // 拖到最小 320（向右拖 1000px 超过限制）→ clamp 到 320
  const drag2 = await panelMetrics()
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: drag2.resizerX, y: drag2.resizerY, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: drag2.resizerX + 900, y: drag2.resizerY, button: 'left', buttons: 1 })
  await sleep(60)
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: drag2.resizerX + 900, y: drag2.resizerY, button: 'left', clickCount: 1 })
  await sleep(300)
  const clampedMin = await panelMetrics()
  assert.equal(clampedMin.width, 320, `向右拖超过限制应 clamp 到最小 320（实际 ${clampedMin.width}）`)
  assert.equal(clampedMin.storedRatio, String(Math.round((320 / clampedMin.containerHeight) * 10000) / 10000), 'clamp 后仍持久化当前比例')
  // 向左拖回限制外 → clamp 到最大 1080
  const drag3 = await panelMetrics()
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: drag3.resizerX, y: drag3.resizerY, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: drag3.resizerX - 2000, y: drag3.resizerY, button: 'left', buttons: 1 })
  await sleep(60)
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: drag3.resizerX - 2000, y: drag3.resizerY, button: 'left', clickCount: 1 })
  await sleep(300)
  const clampedMax = await panelMetrics()
  assert.equal(clampedMax.width, clampedMax.expectedMax, `向左拖超过限制应 clamp 到 max=${clampedMax.expectedMax}（实际 ${clampedMax.width}）`)
  assert.equal(clampedMax.storedRatio, String(Math.round((clampedMax.expectedMax / clampedMax.containerHeight) * 10000) / 10000), 'clamp 后仍持久化 max 比例')
  // 可用宽足够（1440 场景 available=1179 ≥ 680）时主列保持 ≥ 360：主列宽度 = available - max
  // （可用宽不足 680 时最小面板 320 优先，主列可低于 360，见 panelLayout.ts 注释）
  const chatColumn = await evaluate(`(() => {
    const panel = document.querySelector('[data-testid="miniapp-panel"]');
    const siblings = [...(panel.parentElement ? panel.parentElement.children : [])].filter((el) => el !== panel);
    return siblings.map((el) => Math.round(el.getBoundingClientRect().width));
  })()`)
  assert.ok(chatColumn.every((w) => w >= 359), `聊天主列应保持 ≥ 360px（实际 siblings=${JSON.stringify(chatColumn)}）`)

  // -----------------------------------------------------------------------
  // 3) 键盘：ArrowRight 缩小 16；Shift+ArrowLeft 放大 64；End→max；Home→min；双击重置默认比例并清存储
  // -----------------------------------------------------------------------
  await evaluate(`document.querySelector('[data-testid="miniapp-panel-resizer"]').focus()`)
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 })
  await sleep(200)
  let afterKey = await panelMetrics()
  assert.equal(afterKey.width, afterKey.expectedMax - 16, `max 后 ArrowRight 应缩 16px（实际 ${afterKey.width}）`)
  assert.equal(
    afterKey.storedRatio,
    String(Math.round(((afterKey.expectedMax - 16) / afterKey.containerHeight) * 10000) / 10000),
    '键盘调整后持久化比例'
  )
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
  // 双击重置默认比例并清除持久化
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: afterKey.resizerX, y: afterKey.resizerY, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: afterKey.resizerX, y: afterKey.resizerY, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: afterKey.resizerX, y: afterKey.resizerY, button: 'left', clickCount: 2 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: afterKey.resizerX, y: afterKey.resizerY, button: 'left', clickCount: 2 })
  await sleep(300)
  const afterReset = await panelMetrics()
  assert.equal(afterReset.width, afterReset.defaultWidth, `双击重置默认比例宽度 ${afterReset.defaultWidth}（实际 ${afterReset.width}）`)
  assert.equal(afterReset.storedRatio, null, '双击重置清除 localStorage 比例持久化')
  assert.ok(Math.abs(Number(afterReset.dataRatio) - 390 / 844) < 0.001, '双击重置后 data-ratio 回到 390/844')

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
  assert.equal(splitState.columns, '1', '默认宽面板 (<560) 并排自动降为单列堆叠')
  assert.equal(splitState.cells.length, 2)
  // 单列时两格上下不重叠
  assert.ok(splitState.cells[1].top >= splitState.cells[0].top + splitState.cells[0].height - 2, '单列堆叠时两格垂直不重叠')
  // 加宽到 700（>560）→ 两列并排，左右不重叠（从当前宽度拖到 700）
  const dragSplit = await panelMetrics()
  const splitDragDelta = 700 - dragSplit.width
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: dragSplit.resizerX, y: dragSplit.resizerY, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dragSplit.resizerX - splitDragDelta, y: dragSplit.resizerY, button: 'left', buttons: 1 })
  await sleep(60)
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: dragSplit.resizerX - splitDragDelta, y: dragSplit.resizerY, button: 'left', clickCount: 1 })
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
  const dialogsBeforeReload = pageDialogs.length
  await send('Page.reload')
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel phase ' + 'reloaded')
  await waitFor(`document.querySelector('button[aria-label="小程序"]')`, 20_000, 'reloaded')
  assert.ok(pageDialogs.length > dialogsBeforeReload, '运行中小程序存在时刷新触发原生 beforeunload 离开确认对话框')
  await waitFor(`document.querySelector('[data-testid="miniapp-panel"]')`, 10_000, 'panel mounted after reload')
  if (await evaluate(`document.querySelector('[data-testid="miniapp-panel"]').getAttribute('data-open') === '0'`)) {
    await clickSelector('button[aria-label="小程序"]')
  }
  await waitFor(`document.querySelector('[data-testid="miniapp-panel"][data-open="1"]')`, 6_000, 'panel reopened after reload')
  await sleep(400)
  const afterReload = await panelMetrics()
  assert.equal(afterReload.width, 700, `刷新后恢复持久化比例（≈700 宽，实际 ${afterReload.width}）`)
  assert.equal(afterReload.dataWidth, '700')
  assert.ok(afterReload.storedRatio !== null, '刷新后 ratio 持久化存在')
  assert.ok(
    Math.abs(Number(afterReload.storedRatio) - 700 / afterReload.containerHeight) < 0.002,
    `刷新后 ratio ≈ 700/容器高（实际 ${afterReload.storedRatio}）`
  )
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
  assert.equal(restored.width, 700, `窗口恢复后恢复用户偏好比例（≈700 宽，实际 ${restored.width}）`)

  // -----------------------------------------------------------------------
  // 5b) 桌面（iOS/Android 主屏）：预设区 + 我的小程序网格 + 搜索 + hover 菜单（编辑图标/编辑元数据/删除）
  //     + IconDesigner 预览 canvas 非空 + 保存后桌面图标更新
  // -----------------------------------------------------------------------
  {
    // 切到桌面视图（toggle-list 或 dock 的 ＋）
    if (await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-desktop"]'))`) === false) {
      const toggle = await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-toggle-list"]'))`)
      if (toggle) {
        await clickTestId('miniapp-toggle-list')
      } else {
        // 实例视图空：桌面已显示
      }
    }
    await waitFor(`document.querySelector('[data-testid="miniapp-desktop"]')`, 8_000, 'desktop visible')
    const desktopState = await evaluate(`(() => {
      const desktop = document.querySelector('[data-testid="miniapp-desktop"]');
      const presets = desktop.querySelector('[data-testid="miniapp-presets"]');
      const presetItems = [...desktop.querySelectorAll('[data-testid^="miniapp-preset-"]')].map((el) => ({
        testid: el.getAttribute('data-testid'),
        icon: Boolean(el.querySelector('[data-testid="miniapp-app-icon"]')),
      }));
      const appItems = [...desktop.querySelectorAll('[data-testid="miniapp-app-item"]')].map((el) => ({
        appId: el.getAttribute('data-app-id'),
        icon: Boolean(el.querySelector('[data-testid="miniapp-app-icon"]')),
        iconImg: (() => { const img = el.querySelector('[data-testid="miniapp-app-icon"]'); if (!img) return false; const r = img.getBoundingClientRect(); return r.width > 0 && r.height > 0; })(),
      }));
      const grid = desktop.querySelector('ul') ? getComputedStyle(desktop.querySelector('ul')).gridTemplateColumns : '';
      return {
        hasDesktop: Boolean(desktop),
        hasPresets: Boolean(presets),
        presetCount: presetItems.length,
        presetsAllIcon: presetItems.every((p) => p.icon),
        appItems,
        grid,
        search: Boolean(desktop.querySelector('[data-testid="miniapp-search-input"]')),
        importBtn: Boolean(desktop.querySelector('[data-testid="miniapp-import"]')),
        notice: desktop.querySelector('[data-testid="miniapp-notice"]')?.textContent ?? null,
      };
    })()`)
    assert.equal(desktopState.hasDesktop, true, '桌面容器存在')
    assert.equal(desktopState.hasPresets, true, '桌面含内置预设区')
    assert.equal(desktopState.presetCount, 6, '预设 6 个')
    assert.equal(desktopState.presetsAllIcon, true, '预设项均显示图标')
    assert.equal(desktopState.search, true, '桌面含搜索框')
    assert.equal(desktopState.importBtn, true, '桌面含导入按钮')
    assert.deepEqual(desktopState.grid.split(' ').length >= 2, true, `网格多列（${desktopState.grid}）`)
    assert.ok(desktopState.appItems.length >= 2, `我的小程序含已运行/导入的 2 个应用（实际 ${desktopState.appItems.length}）`)
    assert.ok(desktopState.appItems.every((item) => item.iconImg), '我的小程序每项显示非空图标')
    shotFiles.push(await screenshot('06-desktop-grid'))
    // 壁纸：Paper Shaders mesh 动态渐变（mount 成功 → canvas 在、动画帧变化；进入 1× → 4s 后 0.1×）
    {
      const wp = await evaluate(`(() => {
        const host = document.querySelector('[data-testid="miniapp-desktop-wallpaper"]');
        if (!host) return { exists: false };
        const canvas = host.querySelector('canvas');
        const r = host.getBoundingClientRect();
        return { exists: true, canvas: Boolean(canvas), movie: host.getAttribute('data-paper-movie'), w: Math.round(r.width), h: Math.round(r.height), cw: canvas ? canvas.width : 0, ch: canvas ? canvas.height : 0, theme: host.getAttribute('data-theme') };
      })()`)
      assert.equal(wp.exists, true, '桌面存在壁纸容器 miniapp-desktop-wallpaper')
      assert.equal(wp.canvas, true, '壁纸为 Paper Shaders canvas（WebGL2 mount）')
      assert.ok(wp.w > 100 && wp.h > 100, `壁纸覆盖桌面区域（${wp.w}x${wp.h}）`)
      assert.ok(wp.cw > 0 && wp.ch > 0, `壁纸 canvas 有像素尺寸（${wp.cw}x${wp.ch}）`)
      assert.ok(['light', 'dark'].includes(wp.theme), `壁纸跟随主题（${wp.theme}）`)
      // 帧在动（1× 速度）：连拍 canvas 像素，2 次采样不等
      const frameSig = async () => evaluate(`(() => {
        const host = document.querySelector('[data-testid="miniapp-desktop-wallpaper"]');
        const c = host ? host.querySelector('canvas') : null;
        if (!c) return '';
        const off = document.createElement('canvas'); off.width = 48; off.height = 48;
        const ctx = off.getContext('2d'); ctx.drawImage(c, 0, 0, 48, 48);
        const d = ctx.getImageData(0, 0, 48, 48).data; let s = '';
        for (let i = 0; i < d.length; i += 4) s += d[i] + ',' + d[i+1] + ',' + d[i+2] + ';';
        return s;
      })()`)
      // 探针环境默认可能命中系统 reduced-motion：显式模拟「无偏好」验证 1× 动画，再模拟 reduce 验证静止一帧
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
      await sleep(600)
      assert.equal(await evaluate(`document.querySelector('[data-testid="miniapp-desktop-wallpaper"]')?.getAttribute('data-paper-movie')`), '0', '无偏好重挂载后回到 1×（movie=0）')
      const sig1 = await frameSig()
      await sleep(900)
      const sig2 = await frameSig()
      assert.notEqual(sig1, sig2, '壁纸 1× 进场在动（帧签名变化）')
      // 4s 后降到 0.1×（data-paper-movie=1）
      await sleep(4200)
      const movie = await evaluate(`document.querySelector('[data-testid="miniapp-desktop-wallpaper"]')?.getAttribute('data-paper-movie')`)
      assert.equal(movie, '1', '4s 后壁纸降速到 0.1×（data-paper-movie=1）')
      const sig3 = await frameSig()
      await sleep(1400)
      const sig4 = await frameSig()
      assert.notEqual(sig3, sig4, '0.1× 下仍在缓慢流动（帧签名仍变化）')
      // reduced-motion：只渲染静止一帧（无动画帧变化）
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
      await sleep(500)
      const sig5 = await frameSig()
      await sleep(700)
      const sig6 = await frameSig()
      assert.equal(sig5, sig6, 'reduced-motion 壁纸静止（帧签名不变）')
      assert.equal(await evaluate(`document.querySelector('[data-testid="miniapp-desktop-wallpaper"] canvas') !== null`), true, 'reduced-motion 仍保留静止一帧 canvas')
      // canvas 存在 ≠ 真的画了东西：读回像素，确认不是空/全透明（shader mount 首帧未触发会在这里红）
      const reducedPixels = await evaluate(`(() => {
        const c = document.querySelector('[data-testid="miniapp-desktop-wallpaper"] canvas');
        if (!c) return { ok: false, hits: 0 };
        const s = document.createElement('canvas');
        s.width = c.width; s.height = c.height;
        const x = s.getContext('2d');
        x.drawImage(c, 0, 0);
        const d = x.getImageData(0, 0, s.width, s.height).data;
        let hits = 0;
        for (let i = 3; i < d.length; i += 4 * 97) { if (d[i] > 8) hits += 1; }
        return { ok: true, hits };
      })()`)
      assert.ok(reducedPixels.ok && reducedPixels.hits > 10, `reduced-motion canvas 有真实像素（非全透明，命中 ${reducedPixels.hits}）`)
      // 恢复无偏好（供后续截图/用例）
      await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    }

    // 搜索过滤：query 输入 '对象不存在的词' → 空态；清空恢复
    await evaluate(`(() => {
      const input = document.querySelector('[data-testid="miniapp-search-input"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'zzz-no-match');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`)
    await sleep(300)
    const searchEmpty = await evaluate(`(() => ({
      apps: document.querySelectorAll('[data-testid="miniapp-app-item"]').length,
      presets: document.querySelectorAll('[data-testid^="miniapp-preset-"]').length,
    }))()`)
    assert.equal(searchEmpty.apps, 0, '搜索无匹配 → 我的小程序 0 项')
    assert.equal(searchEmpty.presets, 0, '搜索无匹配 → 预设 0 项')
    await evaluate(`(() => {
      const input = document.querySelector('[data-testid="miniapp-search-input"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, '');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`)
    await sleep(300)
    assert.ok(await evaluate(`document.querySelectorAll('[data-testid="miniapp-app-item"]').length >= 2`), '清空搜索后恢复应用列表')

    // hover 菜单：点菜单触发按钮 → 菜单出现（编辑图标/编辑元数据/删除）
    await clickTestId('miniapp-app-menu-trigger', 0)
    await waitFor(`document.querySelector('[data-testid="miniapp-app-menu"]')`, 4_000, 'app menu open')
    const menuIds = await evaluate(`(() => {
      const menu = document.querySelector('[data-testid="miniapp-app-menu"]');
      return [...menu.querySelectorAll('[role="menuitem"]')].map((el) => el.getAttribute('data-testid'));
    })()`)
    assert.ok(menuIds.includes('miniapp-edit-icon-button'), '菜单含编辑图标')
    assert.ok(menuIds.includes('miniapp-edit-button'), '菜单含编辑元数据')
    assert.ok(menuIds.includes('miniapp-delete-button'), '菜单含删除')
    shotFiles.push(await screenshot('07-desktop-app-menu'))

    // P2-4：长按（>500ms）我的小程序图标 → 弹出菜单且不触发运行
    {
      const beforeLongPress = await evaluate(`(() => {
        const item = document.querySelectorAll('[data-testid="miniapp-app-item"]')[0];
        const btn = item ? item.querySelector('[data-testid="miniapp-run-button"]') : null;
        const r = btn ? btn.getBoundingClientRect() : null;
        return { showList: document.querySelector('[data-testid="miniapp-panel"]').getAttribute('data-show-list'), cx: r ? Math.round(r.left + r.width / 2) : 0, cy: r ? Math.round(r.top + 40) : 0, menuBefore: Boolean(document.querySelector('[data-testid="miniapp-app-menu"]')) };
      })()`)
      assert.equal(beforeLongPress.showList, '1', '长按前在桌面')
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: beforeLongPress.cx, y: beforeLongPress.cy, button: 'left', clickCount: 1 })
      await sleep(700)
      const duringLongPress = await evaluate(`(() => ({
        menu: Boolean(document.querySelector('[data-testid="miniapp-app-menu"]')),
        showList: document.querySelector('[data-testid="miniapp-panel"]').getAttribute('data-show-list'),
      }))()`)
      assert.equal(duringLongPress.menu, true, '长按弹出菜单')
      assert.equal(duringLongPress.showList, '1', '长按不触发运行（仍在桌面）')
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: beforeLongPress.cx, y: beforeLongPress.cy, button: 'left', clickCount: 1 })
      await sleep(350)
      const afterRelease = await evaluate(`(() => ({
        menu: Boolean(document.querySelector('[data-testid="miniapp-app-menu"]')),
        showList: document.querySelector('[data-testid="miniapp-panel"]').getAttribute('data-show-list'),
      }))()`)
      assert.equal(afterRelease.showList, '1', '长按松手后的 click 被抑制，不运行 app')
      assert.equal(afterRelease.menu, true, '松手后菜单仍显示')
      // 点击外部关闭菜单
      await evaluate(`document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }))`)
      await sleep(200)
      shotFiles.push(await screenshot('07b-desktop-longpress-menu'))
    }

    // 重新打开菜单 → 点编辑图标
    await clickTestId('miniapp-app-menu-trigger', 0)
    await waitFor(`document.querySelector('[data-testid="miniapp-app-menu"]')`, 4_000, 'app menu reopen for designer')
    // 编辑图标 → IconDesigner 弹层：预览 canvas 非空（像素 alpha > 0）
    await clickTestId('miniapp-edit-icon-button')
    await waitFor(`document.querySelector('[data-testid="icon-designer-preview"]')`, 8_000, 'icon designer open')
    // 回归：打开已有（多层）图标时默认必须保留原层（历史 bug：默认切到 kubai-layers + 无分层数据 → 预览/保存只剩背景）
    const openedLayers = await evaluate(`Number(document.querySelector('[data-testid="icon-designer-preview"]').getAttribute('data-preview-layers') || '0')`)
    assert.ok(openedLayers >= 2, `设计器打开已有图标保留原有层（layers=${openedLayers}，应 ≥2 含背景）`)
    const defaultMode = await evaluate(`['kubai','kubai-layers','path','svg'].filter((m) => document.querySelector('[data-testid="icon-designer-mode-' + m + '"]')?.getAttribute('aria-selected') === 'true').join(',')`)
    assert.equal(defaultMode, 'path', `已有主体时默认模式为 path（实测 ${defaultMode}）`)
    // 只改配色（不碰主体控件）→ 层数必须原样保留
    const openedHash = await evaluate(`document.querySelector('[data-testid="icon-designer-preview"]').getAttribute('data-preview-hash') || ''`)
    await clickTestId('icon-designer-palette', 1)
    await sleep(400)
    const paletteOnlyLayers = await evaluate(`Number(document.querySelector('[data-testid="icon-designer-preview"]').getAttribute('data-preview-layers') || '0')`)
    const paletteOnlyHash = await evaluate(`document.querySelector('[data-testid="icon-designer-preview"]').getAttribute('data-preview-hash') || ''`)
    assert.equal(paletteOnlyLayers, openedLayers, `只改配色后层数不变（${openedLayers} → ${paletteOnlyLayers}，主体未丢）`)
    assert.notEqual(paletteOnlyHash, openedHash, '只改配色后预览更新')

    // 改 viewBox 必须生效（等同改主体：按当前 path 重建单 glyph，与 pathD 编辑语义一致）
    await evaluate(`(() => {
      const input = document.querySelector('[data-testid="icon-designer-path-viewbox"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, '0 0 32 32');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`)
    await sleep(500)
    const viewBoxState = await evaluate(`(() => ({
      hash: document.querySelector('[data-testid="icon-designer-preview"]').getAttribute('data-preview-hash') || '',
      layers: Number(document.querySelector('[data-testid="icon-designer-preview"]').getAttribute('data-preview-layers') || '0'),
    }))()`)
    assert.notEqual(viewBoxState.hash, paletteOnlyHash, '改 viewBox 后预览更新（不能静默忽略）')
    assert.equal(viewBoxState.layers, 2, `改 viewBox 后按新主体重建（背景 + 单 glyph = 2 层，实测 ${viewBoxState.layers}）`)

    // 等待预览渲染完成（data-preview-hash 非空 + canvas 像素非空）
    let previewPixels = null
    for (let i = 0; i < 60; i += 1) {
      await sleep(150)
      previewPixels = await evaluate(`(() => {
        const canvas = document.querySelector('[data-testid="icon-designer-preview"]');
        if (!canvas) return null;
        const hash = canvas.getAttribute('data-preview-hash') || '';
        let nonEmpty = 0;
        try {
          const ctx = canvas.getContext('2d');
          const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
          for (let p = 3; p < data.length; p += 4) { if (data[p] > 0) nonEmpty += 1; }
        } catch (e) { return { error: String(e), hash, nonEmpty: -1 }; }
        return { hash, nonEmpty, width: canvas.width, height: canvas.height };
      })()`)
      if (previewPixels && previewPixels.hash && previewPixels.nonEmpty > 1000) break
    }
    assert.ok(previewPixels && previewPixels.hash, `IconDesigner 预览已渲染（${JSON.stringify(previewPixels)}）`)
    assert.ok(previewPixels.nonEmpty > 1000, `IconDesigner 预览 canvas 非空像素（${previewPixels.nonEmpty}）`)
    shotFiles.push(await screenshot('07c-icon-designer-preview'))
    // P2-10：切到 SVG 模式粘贴非法（含 script）→ 显示可读错误且保存禁用；改回后恢复
    await clickTestId('icon-designer-mode-svg')
    await evaluate(`(() => {
      const ta = document.querySelector('[data-testid="icon-designer-svg-text"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, '<svg><script>alert(1)</script><path d="M0 0"/></svg>');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`)
    await sleep(350)
    const svgErr = await evaluate(`(() => ({
      error: document.querySelector('[data-testid="icon-designer-error"]')?.textContent ?? '',
      disabled: document.querySelector('[data-testid="icon-designer-save"]')?.disabled ?? false,
    }))()`)
    assert.ok(svgErr.error.length > 0, `SVG 解析失败给出可读错误（${svgErr.error}）`)
    assert.equal(svgErr.disabled, true, 'SVG 解析失败时保存按钮禁用')
    await evaluate(`(() => { const ta = document.querySelector('[data-testid="icon-designer-svg-text"]'); const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set; setter.call(ta, ''); ta.dispatchEvent(new Event('input', { bubbles: true })); })()`)
    await clickTestId('icon-designer-mode-kubai')
    await sleep(400)

    // 设计器 slip：切换配色 → 预览变化；保存 → 弹层关闭、桌面图标更新（img 出现且 src 变化）
    const beforeHash = previewPixels.hash
    await clickTestId('icon-designer-palette', 3)
    await sleep(600)
    const afterPalette = await evaluate(`document.querySelector('[data-testid="icon-designer-preview"]').getAttribute('data-preview-hash') || ''`)
    assert.notEqual(afterPalette, beforeHash, '切换配色后预览更新')
    // 记录当前桌面第一个 app 的图标 src
    const beforeIconSrc = await evaluate(`(() => {
      const item = document.querySelectorAll('[data-testid="miniapp-app-item"]')[0];
      const img = item ? item.querySelector('[data-testid="miniapp-app-icon"]') : null;
      return img ? (img.getAttribute('src') || '') : '';
    })()`)
    await clickTestId('icon-designer-save')
    try {
      await waitFor(`document.querySelector('[data-testid="icon-designer-preview"]') === null`, 10_000, 'icon designer closed after save')
    } catch (saveErr) {
      console.log('ICON PNG SIZE:', await evaluate(`globalThis.__iconPngSize || 0`), 'ERR:', await evaluate(`document.querySelector('[data-testid="icon-designer-error"]')?.textContent || ''`))
      throw saveErr
    }
    await sleep(800)
    const afterIconSrc = await evaluate(`(() => {
      const item = document.querySelectorAll('[data-testid="miniapp-app-item"]')[0];
      const img = item ? item.querySelector('[data-testid="miniapp-app-icon"]') : null;
      return { src: img ? (img.getAttribute('src') || '') : '', notice: document.querySelector('[data-testid="miniapp-notice"]')?.textContent ?? null, isImg: img ? img.tagName === 'IMG' : false };
    })()`)
    assert.equal(afterIconSrc.isImg, true, '保存后桌面图标为 PNG img')
    assert.ok(afterIconSrc.src.startsWith('data:image/png;base64,'), `保存后桌面图标 PNG（${afterIconSrc.src.slice(0, 40)}…）`)
    assert.notEqual(afterIconSrc.src, beforeIconSrc, '保存后桌面图标 src 更新（新生成 PNG）')
    shotFiles.push(await screenshot('08-desktop-after-icon-save'))

    // 编辑元数据：菜单 → 编辑元数据 → 表单改名称 → 保存 → 桌面名称更新
    await clickTestId('miniapp-app-menu-trigger', 0)
    await waitFor(`document.querySelector('[data-testid="miniapp-app-menu"]')`, 4_000, 'app menu open 2')
    await clickTestId('miniapp-edit-button')
    await waitFor(`document.querySelector('[data-testid="miniapp-edit-name"]')`, 4_000, 'edit form open')
    const editedName = '桌面改名小程序'
    await evaluate(`(() => {
      const input = document.querySelector('[data-testid="miniapp-edit-name"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, ${JSON.stringify(editedName)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`)
    await clickTestId('miniapp-edit-save')
    await waitFor(`document.querySelector('[data-testid="miniapp-edit-name"]') === null`, 6_000, 'edit form closed')
    await sleep(400)
    const renamed = await evaluate(`(() => {
      const item = document.querySelectorAll('[data-testid="miniapp-app-item"]')[0];
      return item ? item.textContent : '';
    })()`)
    assert.ok(renamed.includes(editedName), `编辑元数据保存后桌面名称更新（${renamed.slice(0, 80)}）`)
    shotFiles.push(await screenshot('09-desktop-after-rename'))

    // 删除：菜单 → 删除 → 应用数量 -1 并提示
    const beforeDeleteCount = await evaluate(`document.querySelectorAll('[data-testid="miniapp-app-item"]').length`)
    const firstAppId = await evaluate(`document.querySelectorAll('[data-testid="miniapp-app-item"]')[0]?.getAttribute('data-app-id') || ''`)
    await clickTestId('miniapp-app-menu-trigger', 0)
    await waitFor(`document.querySelector('[data-testid="miniapp-app-menu"]')`, 4_000, 'app menu open 3')
    await clickTestId('miniapp-delete-button')
    await sleep(600)
    const afterDelete = await evaluate(`(() => ({
      count: document.querySelectorAll('[data-testid="miniapp-app-item"]').length,
      notice: document.querySelector('[data-testid="miniapp-notice"]')?.textContent ?? null,
      hasOld: Boolean(document.querySelector('[data-testid="miniapp-app-item"][data-app-id="' + ${JSON.stringify(firstAppId)} + '"]')),
    }))()`)
    assert.equal(afterDelete.hasOld, false, '删除后该 app 不在桌面')
    assert.equal(afterDelete.count, beforeDeleteCount - 1, `删除后应用数量 -1（${beforeDeleteCount} → ${afterDelete.count}）`)
    assert.ok(afterDelete.notice && afterDelete.notice.length > 0, '删除后有可读提示')
    shotFiles.push(await screenshot('10-desktop-after-delete'))
    // 回到实例视图，继续后续移动端步骤
    if (await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-toggle-list"]'))`)) {
      await clickTestId('miniapp-toggle-list')
    }
    await sleep(300)
  }

  // 非法持久化比例：写入 garbage 后刷新 → 回退默认比例（≈416）
  await evaluate(`localStorage.setItem('chat-demo:miniapp-panel-ratio', 'garbage')`)
  await send('Page.reload')
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel phase ' + 'reloaded garbage')
  await waitFor(`document.querySelector('button[aria-label="小程序"]')`, 20_000, 'reloaded garbage')
  if (await evaluate(`document.querySelector('[data-testid="miniapp-panel"]')?.getAttribute('data-open') === '0'`)) {
    await clickSelector('button[aria-label="小程序"]')
  }
  await waitFor(`document.querySelector('[data-testid="miniapp-panel"][data-open="1"]')`, 6_000, 'reopened garbage')
  await sleep(400)
  const garbageFallback = await panelMetrics()
  assert.equal(garbageFallback.width, garbageFallback.defaultWidth, `非法持久化比例回退默认宽度 ${garbageFallback.defaultWidth}（实际 ${garbageFallback.width}）`)
  assert.equal(garbageFallback.storedRatio, 'garbage', '非法值不被应用覆盖读取')
  // 旧像素键一次性迁移：非 900 高度（1440×1200）下写旧键 600、清 ratio 后刷新
  // → 必须用真实容器高换算（600/容器高 ≈ 0.5）并删除旧键；再回到 900 高宽度等比≈450
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1200, deviceScaleFactor: 1, mobile: false })
  await sleep(300)
  await evaluate(`localStorage.removeItem('chat-demo:miniapp-panel-ratio'); localStorage.setItem('chat-demo:miniapp-panel-width', '600')`)
  await send('Page.reload')
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel phase ' + 'reloaded legacy')
  await waitFor(`document.querySelector('button[aria-label="小程序"]')`, 20_000, 'reloaded legacy')
  if (await evaluate(`document.querySelector('[data-testid="miniapp-panel"]')?.getAttribute('data-open') === '0'`)) {
    await clickSelector('button[aria-label="小程序"]')
  }
  await waitFor(`document.querySelector('[data-testid="miniapp-panel"][data-open="1"]')`, 6_000, 'reopened legacy')
  await sleep(500)
  const migrated = await panelMetrics()
  assert.ok(migrated.containerHeight > 1000, `迁移场景容器高应 >1000（实际 ${migrated.containerHeight}）`)
  assert.equal(migrated.storedLegacy, null, '旧像素键迁移后被删除')
  assert.ok(migrated.storedRatio !== null, '旧像素键换算为比例并写入新键')
  assert.ok(
    Math.abs(Number(migrated.storedRatio) - 600 / migrated.containerHeight) < 0.002,
    `迁移比例 = 600/真实容器高（实际 ${migrated.storedRatio}，期望 ${Math.round((600 / migrated.containerHeight) * 10000) / 10000}）`
  )
  assert.notEqual(migrated.storedRatio, '0.6667', '不得按默认 900 高误换算为 0.6667')
  assert.equal(migrated.width, 600, `1200 高下迁移后宽度 = 600（实际 ${migrated.width}）`)
  // 回到 900 高：按迁移比例等比 → 450
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  await sleep(450)
  const migrated900 = await panelMetrics()
  assert.ok(migrated900.containerHeight < 950, `900 高下容器高应 <950（实际 ${migrated900.containerHeight}）`)
  const expected900 = Math.min(
    migrated900.expectedMax,
    Math.max(320, Math.round(migrated900.containerHeight * Number(migrated.storedRatio)))
  )
  assert.equal(migrated900.width, expected900, `回到 900 高宽度按迁移比例等比 = ${expected900}（实际 ${migrated900.width}）`)
  // 清理并恢复默认
  await evaluate(`localStorage.removeItem('chat-demo:miniapp-panel-ratio'); localStorage.removeItem('chat-demo:miniapp-panel-width'); localStorage.removeItem('chat-demo:miniapp-panel-split')`)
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
  // 5c) 真实 Dock 溢出（4 实例 + 窄面板 320px）：自然溢出、滚动条隐藏、左右渐隐蒙层与按钮、可滚方向随滚动变化
  // -----------------------------------------------------------------------
  {
    // 当前已有 2 个实例（dice + math）；再加 2 个预设 → 4（会话上限 4）
    if (await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-desktop"]'))`) === false) {
      if (await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-toggle-list"]'))`)) {
        await clickTestId('miniapp-toggle-list')
      }
    }
    await waitFor(`document.querySelector('[data-testid="miniapp-desktop"]')`, 8_000, 'desktop for overflow')
    for (const id of ['gomoku-3d', 'doudizhu-3d']) {
      const cur = await evaluate(`document.querySelectorAll('[data-testid="miniapp-instance"]').length`)
      if (cur >= 4) break
      await clickSelector(`[data-testid="miniapp-preset-${id}"] button`)
      await waitFor(`document.querySelectorAll('[data-testid="miniapp-instance"]').length >= ${cur + 1}`, 15_000, `instance ${cur + 1}`)
      await sleep(400)
      if (await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-toggle-list"]'))`)) {
        await clickTestId('miniapp-toggle-list')
      }
      await waitFor(`document.querySelector('[data-testid="miniapp-desktop"]')`, 8_000, 'desktop after preset')
    }
    // 切到实例视图（dock 显示）
    if (await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-dock"]'))`) === false) {
      await clickTestId('miniapp-toggle-list')
    }
    await waitFor(`document.querySelector('[data-testid="miniapp-dock"]')`, 8_000, 'dock visible with 4')
    // 缩窄面板到 min 320（真实面板宽度；通过拖拽 resizer 实现，避免刷新丢实例）
    const dragStart = await panelMetrics()
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: dragStart.resizerX, y: dragStart.resizerY, button: 'left', clickCount: 1 })
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dragStart.resizerX + 600, y: dragStart.resizerY, button: 'left', buttons: 1 })
    await sleep(80)
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: dragStart.resizerX + 600, y: dragStart.resizerY, button: 'left', clickCount: 1 })
    await sleep(500)
    const overflowReal = await evaluate(`(() => {
      const dock = document.querySelector('[data-testid="miniapp-dock"]');
      const scroller = dock.querySelector('[role="tablist"]');
      const pane = document.querySelector('[data-testid="miniapp-panel"]');
      return {
        count: document.querySelectorAll('[data-testid="miniapp-instance-tab"]').length,
        scrollWidth: scroller.scrollWidth,
        clientWidth: scroller.clientWidth,
        left: dock.getAttribute('data-can-scroll-left'),
        right: dock.getAttribute('data-can-scroll-right'),
        scrollbarWidth: getComputedStyle(scroller).scrollbarWidth,
        mask: scroller.style.maskImage || scroller.style.webkitMaskImage || '',
        leftBtn: Boolean(document.querySelector('[data-testid="miniapp-dock-scroll-left"]')),
        rightBtn: Boolean(document.querySelector('[data-testid="miniapp-dock-scroll-right"]')),
        panelWidth: Math.round(pane.getBoundingClientRect().width),
      };
    })()`)
    assert.ok(overflowReal.count >= 4, `真实 4 实例 dock（实际 ${overflowReal.count}）`)
    assert.ok(overflowReal.panelWidth <= 320 + 2, `面板窄到 320（实际 ${overflowReal.panelWidth}）`)
    assert.ok(overflowReal.scrollWidth > overflowReal.clientWidth, `真实溢出（scrollWidth=${overflowReal.scrollWidth} > clientWidth=${overflowReal.clientWidth}）`)
    assert.equal(overflowReal.left, '0', '溢出初始最左：data-can-scroll-left=0')
    assert.equal(overflowReal.right, '1', '溢出初始：data-can-scroll-right=1')
    assert.equal(overflowReal.scrollbarWidth, 'none', '滚动条隐藏')
    assert.ok(overflowReal.mask.includes('linear-gradient'), '左右 mask 渐隐生效')
    assert.equal(overflowReal.leftBtn, false, '最左不显示左渐隐按钮')
    assert.equal(overflowReal.rightBtn, true, '可右滚显示右渐隐按钮')
    shotFiles.push(await screenshot('11-dock-real-overflow-left'))
    // 滚到最右 → 方向翻转
    await evaluate(`(() => { const scroller = document.querySelector('[data-testid="miniapp-dock"] [role="tablist"]'); scroller.scrollLeft = scroller.scrollWidth; scroller.dispatchEvent(new Event('scroll')); })()`)
    await sleep(400)
    const scrolled = await evaluate(`(() => {
      const dock = document.querySelector('[data-testid="miniapp-dock"]');
      return {
        left: dock.getAttribute('data-can-scroll-left'),
        right: dock.getAttribute('data-can-scroll-right'),
        leftBtn: Boolean(document.querySelector('[data-testid="miniapp-dock-scroll-left"]')),
        rightBtn: Boolean(document.querySelector('[data-testid="miniapp-dock-scroll-right"]')),
      };
    })()`)
    assert.equal(scrolled.left, '1', '滚到最右后 data-can-scroll-left=1')
    assert.equal(scrolled.right, '0', '滚到最右后 data-can-scroll-right=0')
    assert.equal(scrolled.leftBtn, true, '最右显示左渐隐按钮')
    assert.equal(scrolled.rightBtn, false, '最右不显示右渐隐按钮')
    shotFiles.push(await screenshot('12-dock-real-overflow-right'))
    // 点击左渐隐按钮回滚
    await clickTestId('miniapp-dock-scroll-left')
    await sleep(500)
    // 恢复默认宽度 480（双击 resizer 重置）并回滚顺序
    await evaluate(`localStorage.removeItem('chat-demo:miniapp-panel-width')`)
    const resetM = await panelMetrics()
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: resetM.resizerX, y: resetM.resizerY, button: 'left', clickCount: 1 })
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: resetM.resizerX, y: resetM.resizerY, button: 'left', clickCount: 1 })
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: resetM.resizerX, y: resetM.resizerY, button: 'left', clickCount: 2 })
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: resetM.resizerX, y: resetM.resizerY, button: 'left', clickCount: 2 })
    await sleep(400)
    await evaluate(`localStorage.removeItem('chat-demo:miniapp-dock-order')`)
  }

  // -----------------------------------------------------------------------
  // 5d) 768×1024 平板：网格/标题栏/Dock 截图（新证据）
  // -----------------------------------------------------------------------
  {
    await send('Emulation.setDeviceMetricsOverride', { width: 768, height: 1024, deviceScaleFactor: 1, mobile: false })
    await sleep(500)
    shotFiles.push(await screenshot('13-tablet-768-dock'))
    if (await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-toggle-list"]'))`)) {
      await clickTestId('miniapp-toggle-list')
      await waitFor(`document.querySelector('[data-testid="miniapp-desktop"]')`, 8_000, 'desktop at tablet')
      await sleep(300)
      shotFiles.push(await screenshot('14-tablet-768-desktop'))
    }
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    await sleep(400)
  }

  // 当前在桌面视图（平板步骤切换过）；进入实例视图（Dock 可见，有 header 当前实例名称）
  if (await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-dock"]'))`) === false) {
    if (await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-toggle-list"]'))`)) {
      await clickTestId('miniapp-toggle-list')
    }
  }
  await waitFor(`document.querySelector('[data-testid="miniapp-dock"]')`, 8_000, 'dock visible before mobile')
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
  // P2-11：移动端标题栏当前实例名不被挤成 1 字（截断宽度合理）
  const mobileHeader = await evaluate(`(() => {
    const name = document.querySelector('[data-testid="miniapp-header-name"]');
    const r = name ? name.getBoundingClientRect() : null;
    const txt = name ? name.textContent : '';
    const toggle = document.querySelector('[data-testid="miniapp-toggle-list"]');
    const tr = toggle ? toggle.getBoundingClientRect() : null;
    return { width: r ? Math.round(r.width) : 0, text: txt, toggleW: tr ? Math.round(tr.width) : 0, hasHeader: Boolean(document.querySelector('[data-testid="miniapp-panel-header"]')) };
  })()`)
  assert.equal(mobileHeader.hasHeader, true, '移动端 header 存在')
  assert.ok(mobileHeader.text.length > 0, `移动端 header 名称存在（${mobileHeader.text}）`)
  assert.ok(mobileHeader.width >= 50, `移动端 header 名称不被挤成 1 字（实际宽 ${mobileHeader.width}px，文案 ${mobileHeader.text}）`)
  assert.ok(mobileHeader.toggleW <= 120, `移动端 toggle 按钮不过宽（${mobileHeader.toggleW}px）`)
  shotFiles.push(await screenshot('05-mobile-fullscreen'))

  // -----------------------------------------------------------------------
  // 7) Owner 2026-12-31：小程序挂起/恢复（真实 Chrome）+ 关闭运行中会话双击确认 + beforeunload 守卫
  // -----------------------------------------------------------------------
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  await sleep(500)
  // 合并隔离：5c 留下 4 实例（dice/math/gomoku/doudizhu），lifecycle 段按 2 实例 2 holder 断言；
  // 先关闭后两个（doudizhu-3d、gomoku-3d）回落到 2 实例（dice/math，顺序无关）。
  {
    for (const appId of ['doudizhu-3d', 'gomoku-3d']) {
      const cur = await evaluate(`document.querySelectorAll('[data-testid="miniapp-instance"]').length`)
      if (cur <= 2) break
      const closed = await evaluate(`(() => {
        const tabs = [...document.querySelectorAll('[data-testid="miniapp-instance-tab"]')];
        const names = { 'doudizhu-3d': '斗地主', 'gomoku-3d': '五子棋' };
        const item = tabs.find((el) => ((el.querySelector('[role="tab"]')?.getAttribute('title') || el.getAttribute('title') || '')).includes(names[${JSON.stringify(appId)}]));
        const btn = item ? item.querySelector('[data-testid="miniapp-instance-close"]') : null;
        if (!btn) return { ok: false, tabs: tabs.map((el) => el.querySelector('[role="tab"]')?.getAttribute('title')), dock: Boolean(document.querySelector('[data-testid="miniapp-dock"]')) };
        btn.click();
        return { ok: true };
      })()`)
      assert.ok(closed.ok, `关闭 5c 遗留实例 ${appId}: ${JSON.stringify(closed)}`)
      await waitFor(`document.querySelectorAll('[data-testid="miniapp-instance"]').length === ${cur - 1}`, 10_000, `closed ${appId}`)
      await sleep(200)
    }
    const remainingNames = await evaluate(`[...document.querySelectorAll('[data-testid="miniapp-instance-tab"]')].map((el) => el.querySelector('[role="tab"]')?.getAttribute('title') || '')`)
    assert.ok(
      remainingNames.some((n) => n.includes('摇骰子')) && remainingNames.some((n) => n.includes('加法练习')),
      `挂起段保留 dice/math 两实例（实际 ${JSON.stringify(remainingNames)}）`
    )
  }
  await waitFor(`document.querySelectorAll('[data-testid="miniapp-instance"]').length === 2`, 15_000, 'two instances back on desktop')
  await waitFor(`document.querySelectorAll('[data-testid="miniapp-frame-holder"]').length === 2`, 15_000, 'two holders on desktop')
  await waitFor(
    `document.querySelectorAll('[data-testid="miniapp-instance-tab"][data-status="ready"]').length >= 1`,
    20_000,
    'at least one ready instance'
  )
  await clickTestId('miniapp-instance-tab', 0) // 选中第一个实例 tab（dice）
  await sleep(300)
  const suspendTarget = await evaluate(`(() => {
    const panel = document.querySelector('[data-testid="miniapp-panel"]');
    return {
      instanceId: panel.getAttribute('data-selected-id'),
      holders: document.querySelectorAll('[data-testid="miniapp-frame-holder"]').length,
      slots: document.querySelectorAll('[data-testid="miniapp-instance"]').length,
      statuses: panel.getAttribute('data-instance-statuses'),
    };
  })()`)
  assert.ok(suspendTarget.instanceId && suspendTarget.instanceId.length > 10, `可解析选中实例 id: ${JSON.stringify(suspendTarget)}`)
  assert.equal(suspendTarget.holders, 2, '挂起前 2 个 iframe holder')
  // 挂起前 beforeunload 应被拦截（有运行中小程序）
  const beforeUnloadRunning = await evaluate(`(() => {
    const ev = new Event('beforeunload', { cancelable: true });
    const dispatched = window.dispatchEvent(ev);
    return { prevented: ev.defaultPrevented, returnValue: ev.returnValue, dispatched };
  })()`)
  assert.equal(beforeUnloadRunning.prevented, true, '运行中小程序时 beforeunload 触发 preventDefault')
  assert.equal(beforeUnloadRunning.dispatched, false, 'beforeunload 被取消（dispatchEvent false）')

  // P1-1 复核：UI 挂起入口——header 挂起按钮（选中实例）+ 每个 tab 的挂起按钮存在
  const suspendButtons = await evaluate(`(() => {
    const header = document.querySelector('[data-testid="miniapp-suspend-button"]');
    const tabs = [...document.querySelectorAll('[data-testid="miniapp-tab-suspend"]')];
    return {
      header: Boolean(header),
      headerAria: header ? header.getAttribute('aria-label') : '',
      headerTitle: header ? header.getAttribute('title') : '',
      tabCount: tabs.length,
      tabAria: tabs[0] ? tabs[0].getAttribute('aria-label') : '',
      disabled: header ? header.disabled : null,
    };
  })()`)
  assert.equal(suspendButtons.header, true, '挂起按钮（header data-testid="miniapp-suspend-button"）存在')
  assert.ok(suspendButtons.headerAria.includes('挂起') || suspendButtons.headerAria.includes('Pause'), `挂起按钮 aria-label (${suspendButtons.headerAria})`)
  assert.ok(suspendButtons.headerTitle.length > 0, '挂起按钮 title 存在')
  assert.equal(suspendButtons.tabCount, 2, '每个实例 tab 均有挂起按钮')
  assert.ok(suspendButtons.tabAria.includes('挂起') || suspendButtons.tabAria.includes('Pause'), `tab 挂起按钮 aria-label (${suspendButtons.tabAria})`)
  assert.equal(suspendButtons.disabled, false, '就绪实例挂起按钮可点击')
  // Owner 2026-12-31：「挂起中」状态——点击挂起前用 MutationObserver 记录覆盖层/按钮 aria-busy 是否出现过
  // （挂起先等 SnapDOM 截屏异步 PNG 数秒，期间必须可见挂起中，不能只 disabled 无反馈）
  const suspendingObserverReady = await evaluate(`(() => {
    window.__suspendingSeen = { overlay: 0, overlayText: '', busyHeader: false, busyTab: false, busyDock: false, headerLabel: '', tabLabel: '', dockLabel: '', timestamps: [] };
    const sample = (node) => {
      if (!node || !node.querySelector) return;
      const ov = node.matches && node.matches('[data-testid="miniapp-suspending"]')
        ? node
        : (node.querySelector ? node.querySelector('[data-testid="miniapp-suspending"]') : null);
      if (ov) {
        const rec = window.__suspendingSeen;
        rec.overlay += 1;
        rec.overlayText = (ov.textContent || '').trim();
        rec.timestamps.push(Date.now());
        if (rec.overlay === 1) {
          const role = ov.getAttribute('role') || '';
          const live = ov.getAttribute('aria-live') || '';
          rec.overlayRole = role;
          rec.overlayLive = live;
          const r = ov.getBoundingClientRect();
          rec.overlayRect = { w: Math.round(r.width), h: Math.round(r.height) };
          rec.overlayHasSpinner = Boolean(ov.querySelector('svg'));
        }
      }
      const sus = node.matches && node.matches('[data-testid="miniapp-suspended"]')
        ? node
        : (node.querySelector ? node.querySelector('[data-testid="miniapp-suspended"]') : null);
      if (sus) {
        const rec = window.__suspendingSeen;
        if (!rec.suspendedAt) rec.suspendedAt = Date.now();
      }
      const btn = document.querySelector('[data-testid="miniapp-suspend-button"]');
      if (btn && btn.getAttribute('aria-busy') === 'true') {
        const rec = window.__suspendingSeen;
        rec.busyHeader = true;
        rec.headerLabel = btn.getAttribute('aria-label') || '';
        rec.headerTitle = btn.getAttribute('title') || '';
        rec.headerDisabled = btn.disabled;
        rec.headerHasSpinner = Boolean(btn.querySelector('svg'));
      }
      for (const el of document.querySelectorAll('[data-testid="miniapp-tab-suspend"][aria-busy="true"]')) {
        const rec = window.__suspendingSeen;
        rec.busyDock = true;
        rec.dockLabel = el.getAttribute('aria-label') || '';
        rec.dockTitle = el.getAttribute('title') || '';
        rec.dockDisabled = el.disabled;
        rec.dockVisible = getComputedStyle(el).opacity !== '0';
      }
      for (const el of document.querySelectorAll('[data-testid="miniapp-split-suspend"][aria-busy="true"]')) {
        const rec = window.__suspendingSeen;
        rec.busyTab = true;
        rec.tabLabel = el.getAttribute('aria-label') || '';
        rec.tabDisabled = el.disabled;
      }
    };
    window.__suspendingObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === 'childList') {
          for (const n of m.addedNodes) sample(n);
          for (const n of m.removedNodes) if (n.nodeType === 1) sample(n);
        } else if (m.type === 'attributes') {
          sample(m.target);
        }
      }
    });
    window.__suspendingObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-testid', 'aria-busy', 'aria-label', 'title', 'disabled', 'data-suspending'] });
    return true;
  })()`)
  assert.equal(suspendingObserverReady, true, '挂起中 MutationObserver 已安装')
  // 真实点击挂起按钮（非工具注入）触发挂起：先截屏（异步 PNG）→ 释放 iframe → suspended 占位
  // 挂起中窗口由 SnapDOM 异步截屏撑开但很短：捕获期间 CPU 降速（6x）确保覆盖层可见时完成截图
  await send('Emulation.setCPUThrottlingRate', { rate: 6 })
  await clickTestId('miniapp-suspend-button')
  // 挂起中状态应立即出现（覆盖层 + 挂起按钮 aria-busy + spinner；此时实例尚未 suspended）
  let suspendingShot = null
  for (let i = 0; i < 200; i += 1) {
    const visible = await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-suspending"]'))`)
    if (visible) {
      suspendingShot = await screenshotState('suspending-zh')
      writeFileSync(path.join(shotDir, '06a-desktop-miniapp-suspending.png'), readFileSync(suspendingShot))
      shotFiles.push(path.join(shotDir, '06a-desktop-miniapp-suspending.png'))
      break
    }
    if (await evaluate(`window.__suspendingSeen.overlay > 0 || Boolean(document.querySelector('[data-testid="miniapp-suspended"]'))`)) {
      break
    }
    await sleep(20)
  }
  await send('Emulation.setCPUThrottlingRate', { rate: 1 })
  await waitFor(
    `Boolean(document.querySelector('[data-testid="miniapp-suspending"]')) || window.__suspendingSeen.overlay > 0`,
    5_000,
    'suspending indicator visible while screenshot in flight'
  )
  const suspendingLive = await evaluate(`(() => {
    const ov = document.querySelector('[data-testid="miniapp-suspending"]');
    const header = document.querySelector('[data-testid="miniapp-suspend-button"]');
    const dock = document.querySelector('[data-testid="miniapp-tab-suspend"][aria-busy="true"]');
    const tabBusy = document.querySelector('[data-testid="miniapp-split-suspend"][aria-busy="true"]');
    return {
      overlayNow: Boolean(ov),
      overlayText: ov ? (ov.textContent || '').trim() : '',
      overlayRole: ov ? ov.getAttribute('role') : '',
      overlayLive: ov ? ov.getAttribute('aria-live') : '',
      overlayHasSpinner: ov ? Boolean(ov.querySelector('svg')) : false,
      overlayRect: ov ? (() => { const r = ov.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })() : null,
      headerBusy: header ? header.getAttribute('aria-busy') : null,
      headerLabel: header ? header.getAttribute('aria-label') : '',
      headerTitle: header ? header.getAttribute('title') : '',
      headerDisabled: header ? header.disabled : null,
      headerHasSpinner: header ? Boolean(header.querySelector('svg')) : false,
      dockBusy: Boolean(dock),
      dockLabel: dock ? dock.getAttribute('aria-label') : '',
      tabBusy: Boolean(tabBusy),
      tabLabel: tabBusy ? tabBusy.getAttribute('aria-label') : '',
      suspendedNow: Boolean(document.querySelector('[data-testid="miniapp-suspended"]')),
      runningNow: Boolean(document.querySelector('[data-testid="miniapp-frame-holder"]')),
    };
  })()`)
  const suspendingSeen = await evaluate(`(() => {
    window.__suspendingObserver.disconnect();
    window.__suspendingSeen.overlayNowSeen = Boolean(document.querySelector('[data-testid="miniapp-suspending"]'));
    return window.__suspendingSeen;
  })()`)
  assert.ok(suspendingSeen.overlay > 0, `MutationObserver 捕获「挂起中」覆盖层出现（次数 ${suspendingSeen.overlay}）`)
  assert.ok(suspendingSeen.overlayText.includes('挂起中') || suspendingSeen.overlayText.includes('Suspending'), `挂起中覆盖层文案（${suspendingSeen.overlayText}）`)
  assert.equal(suspendingSeen.overlayRole, 'status', '挂起中覆盖层 role=status')
  assert.equal(suspendingSeen.overlayLive, 'polite', '挂起中覆盖层 aria-live=polite')
  assert.equal(suspendingSeen.overlayHasSpinner, true, '挂起中覆盖层含 spinner svg')
  assert.ok(suspendingSeen.overlayRect && suspendingSeen.overlayRect.w > 100 && suspendingSeen.overlayRect.h > 100, `挂起中覆盖层有可见尺寸（${JSON.stringify(suspendingSeen.overlayRect)}）`)
  assert.equal(suspendingSeen.busyHeader, true, 'header 挂起按钮挂起中出现 aria-busy=true')
  assert.ok(suspendingSeen.headerLabel.includes('挂起中') || suspendingSeen.headerLabel.includes('Suspending'), `header 挂起按钮 aria-label=挂起中…（${suspendingSeen.headerLabel}）`)
  assert.ok(suspendingSeen.headerTitle.includes('挂起中') || suspendingSeen.headerTitle.includes('Suspending'), `header 挂起按钮 title=挂起中…（${suspendingSeen.headerTitle}）`)
  assert.equal(suspendingSeen.headerDisabled, true, 'header 挂起按钮挂起中禁用')
  assert.equal(suspendingSeen.headerHasSpinner, true, 'header 挂起按钮挂起中显示 spinner')
  assert.equal(suspendingSeen.busyDock, true, 'dock 挂起按钮挂起中出现 aria-busy=true')
  assert.ok(suspendingSeen.dockLabel.includes('挂起中') || suspendingSeen.dockLabel.includes('Suspending'), `dock 挂起按钮 aria-label=挂起中…（${suspendingSeen.dockLabel}）`)
  assert.equal(suspendingSeen.dockDisabled, true, 'dock 挂起按钮挂起中禁用')
  assert.equal(suspendingSeen.dockVisible, true, 'dock 挂起按钮挂起中仍可见（不被 disabled opacity:0 隐藏）')
  assert.ok(suspendingShot, `挂起中状态截图已捕获（${suspendingShot}）`)
  await waitFor(
    `Boolean(document.querySelector('[data-testid="miniapp-suspended"]'))`,
    30_000,
    'suspended placeholder rendered after clicking UI suspend button'
  )
  await waitFor(
    `Boolean(document.querySelector('[data-testid="miniapp-suspended"]'))`,
    10_000,
    'suspended placeholder rendered'
  )
  await sleep(400)
  const suspendedState = await evaluate(`(() => {
    const panel = document.querySelector('[data-testid="miniapp-panel"]');
    const box = document.querySelector('[data-testid="miniapp-suspended"]');
    const slot = box ? box.closest('[data-testid="miniapp-instance"]') : null;
    const img = box ? box.querySelector('img') : null;
    const btn = document.querySelector('[data-testid="miniapp-resume-button"]');
    const tab = document.querySelector('[data-testid="miniapp-instance-tab"][data-instance-id="${suspendTarget.instanceId}"]');
    const filter = img ? getComputedStyle(img).filter : '';
    return {
      box: Boolean(box),
      slotVisible: slot ? slot.getAttribute('data-visible') : null,
      slotId: slot ? slot.getAttribute('data-instance-id') : null,
      img: Boolean(img),
      imgSrcPrefix: img ? String(img.getAttribute('src') || '').slice(0, 22) : '',
      filter,
      button: Boolean(btn),
      buttonText: btn ? btn.textContent : '',
      tabStatus: tab ? tab.getAttribute('data-status') : null,
      holders: document.querySelectorAll('[data-testid="miniapp-frame-holder"]').length,
      iframes: document.querySelectorAll('[data-testid="miniapp-frame"]').length,
      statuses: panel.getAttribute('data-instance-statuses'),
    };
  })()`)
  assert.equal(suspendedState.box, true, '挂起占位容器 [data-testid=miniapp-suspended] 存在')
  assert.equal(suspendedState.slotId, suspendTarget.instanceId, '占位位于被挂起实例槽位')
  assert.equal(suspendedState.slotVisible, '1', '挂起槽位仍可见')
  assert.equal(suspendedState.img, true, '挂起占位渲染截屏图')
  assert.ok(suspendedState.imgSrcPrefix.startsWith('data:image/png;base64,'), `截屏图为 PNG dataURL (${suspendedState.imgSrcPrefix})`)
  assert.ok(suspendedState.filter.includes('grayscale(1)') && suspendedState.filter.includes('blur(6px)'), `截屏图灰色+模糊 (${suspendedState.filter})`)
  assert.equal(suspendedState.button, true, '挂起占位有「运行」按钮')
  assert.ok(suspendedState.buttonText.includes('运行') || suspendedState.buttonText.includes('Run'), `运行按钮文案 (${suspendedState.buttonText})`)
  assert.equal(suspendedState.tabStatus, 'suspended', 'tab data-status=suspended')
  assert.equal(suspendedState.holders, 1, `挂起后 iframe holder 减少为 1（实际 ${suspendedState.holders}）`)
  assert.equal(suspendedState.iframes, 1, '挂起后仅剩另一实例 iframe')
  assert.ok(suspendedState.statuses.includes(`${suspendTarget.instanceId}:suspended`), `面板状态含 suspended: ${suspendedState.statuses}`)
  // 挂起完成后「挂起中」覆盖层必须消失（不得残留）
  await waitFor(`!document.querySelector('[data-testid="miniapp-suspending"]')`, 5_000, 'suspending overlay gone after suspended')
  const afterSuspend = await evaluate(`(() => {
    const header = document.querySelector('[data-testid="miniapp-suspend-button"]');
    return {
      suspending: Boolean(document.querySelector('[data-testid="miniapp-suspending"]')),
      busyButtons: document.querySelectorAll('[data-testid="miniapp-suspend-button"][aria-busy="true"], [data-testid="miniapp-tab-suspend"][aria-busy="true"], [data-testid="miniapp-split-suspend"][aria-busy="true"]').length,
      headerHidden: header === null,
    };
  })()`)
  assert.equal(afterSuspend.suspending, false, '挂起完成覆盖层 [miniapp-suspending] 消失')
  assert.equal(afterSuspend.busyButtons, 0, '挂起完成后无 aria-busy 残留')
  assert.equal(afterSuspend.headerHidden, true, 'suspended 后 header 挂起按钮隐藏')
  shotFiles.push(await screenshot('06-desktop-miniapp-suspended'))

  // 仅挂起（另一实例仍 ready）时 beforeunload 仍拦截；若全挂起则不拦截（单独验证纯函数由 agent-runtime 覆盖）
  // 点击「运行」按钮恢复：立即出现「启动中」状态（开始前先断言恢复按钮图标是播放三角而非喇叭）
  const resumeIcon = await evaluate(`(() => {
    const btn = document.querySelector('[data-testid="miniapp-resume-button"]');
    if (!btn) return null;
    const svg = btn.querySelector('svg');
    return {
      hasSvg: Boolean(svg),
      dataIcon: svg ? svg.getAttribute('data-icon') : null,
      isSpeakerShape: svg ? svg.querySelectorAll('path').length >= 3 && (svg.innerHTML || '').includes('13.4306') : null,
      html: svg ? svg.innerHTML.slice(0, 120) : '',
      text: (btn.textContent || '').trim(),
      aria: btn.getAttribute('aria-label') || '',
      ariaBusyBefore: btn.getAttribute('aria-busy'),
    };
  })()`)
  assert.ok(resumeIcon && resumeIcon.hasSvg, '挂起占位「运行」按钮含 svg 图标')
  assert.equal(resumeIcon.dataIcon, 'play', '恢复按钮图标为播放三角 data-icon=play')
  assert.equal(resumeIcon.isSpeakerShape, false, '恢复按钮不是喇叭/声波图标（IconPlayMediaOutline16 特征路径）')
  assert.ok(resumeIcon.text.includes('运行') || resumeIcon.text.includes('Run'), `恢复按钮文案（${resumeIcon.text}）`)
  assert.equal(resumeIcon.ariaBusyBefore, null, '恢复前按钮无 aria-busy')

  // 安装 MutationObserver 捕获「启动中」状态（miniapp-starting / 按钮文案/aria-busy）
  await evaluate(`(() => {
    window.__startingSeen = { starting: 0, buttonBusy: 0, buttonText: '', buttonDisabled: false, startingText: '', startingHasSpinner: false, startingRole: '', startingLive: '' };
    const rec = () => window.__startingSeen;
    const sample = (node) => {
      if (!node || !node.querySelector) return;
      const st = node.matches && node.matches('[data-testid="miniapp-starting"]') ? node : (node.querySelector ? node.querySelector('[data-testid="miniapp-starting"]') : null);
      if (st) {
        const r = rec();
        r.starting += 1;
        if (!r.firstAt) r.firstAt = Date.now();
        r.startingText = (st.textContent || '').trim();
        r.startingHasSpinner = Boolean(st.querySelector('svg'));
        r.startingRole = st.getAttribute('role') || '';
        r.startingLive = st.getAttribute('aria-live') || '';
      }
      const btn = document.querySelector('[data-testid="miniapp-resume-button"]');
      if (btn && btn.getAttribute('aria-busy') === 'true') {
        const r = rec();
        r.buttonBusy += 1;
        r.buttonText = (btn.textContent || '').trim();
        r.buttonDisabled = btn.disabled;
        r.buttonLabel = btn.getAttribute('aria-label') || '';
        r.buttonHasSpinner = Boolean(btn.querySelector('svg'));
      }
    };
    window.__startingObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        if (m.type === 'childList') {
          for (const n of m.addedNodes) sample(n);
        } else if (m.type === 'attributes') {
          sample(m.target);
        }
      }
    });
    window.__startingObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-testid', 'aria-busy', 'aria-label', 'title', 'disabled', 'data-starting'] });
    return true;
  })()`)
  await clickTestId('miniapp-resume-button')
  let startingShot = null
  for (let i = 0; i < 200; i += 1) {
    const visible = await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-starting"]'))`)
    if (visible) {
      // 启动中窗口极短（已缓存预设 ~150ms 即 ready）：立即截图（不再用 Emulation.setScriptExecutionDisabled
      // 冻结——冻结会卡住新 iframe 的 data: 引导页脚本，恢复后文档永远不 ready、实例卡在 loading）
      startingShot = await screenshotState('starting-zh')
      writeFileSync(path.join(shotDir, '06b-desktop-miniapp-starting.png'), readFileSync(startingShot))
      shotFiles.push(path.join(shotDir, '06b-desktop-miniapp-starting.png'))
      break
    }
    if (await evaluate(`window.__startingSeen.starting > 0 || window.__startingSeen.buttonBusy > 0 || Boolean(document.querySelector('[data-testid="miniapp-suspended"]') === false && document.querySelector('[data-testid="miniapp-instance-tab"][data-status="ready"]'))`)) {
      if (await evaluate(`window.__startingSeen.starting > 0 || window.__startingSeen.buttonBusy > 0`)) {
        break
      }
    }
    await sleep(20)
  }
  await waitFor(
    `Boolean(document.querySelector('[data-testid="miniapp-starting"]')) || window.__startingSeen.starting > 0 || window.__startingSeen.buttonBusy > 0`,
    5_000,
    'starting indicator visible after clicking resume'
  )
  const startingLive = await evaluate(`(() => {
    const st = document.querySelector('[data-testid="miniapp-starting"]');
    const btn = document.querySelector('[data-testid="miniapp-resume-button"]');
    return {
      startingNow: Boolean(st),
      startingText: st ? (st.textContent || '').trim() : '',
      startingRole: st ? st.getAttribute('role') : '',
      startingLive: st ? st.getAttribute('aria-live') : '',
      startingHasSpinner: st ? Boolean(st.querySelector('svg')) : false,
      startingRect: st ? (() => { const r = st.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })() : null,
      buttonBusy: btn ? btn.getAttribute('aria-busy') : null,
      buttonText: btn ? (btn.textContent || '').trim() : '',
      buttonDisabled: btn ? btn.disabled : null,
      suspendedNow: Boolean(document.querySelector('[data-testid="miniapp-suspended"]')),
    };
  })()`)
  const startingSeen = await evaluate(`(() => {
    window.__startingObserver.disconnect();
    return window.__startingSeen;
  })()`)
  assert.ok(startingSeen.starting > 0 || startingSeen.buttonBusy > 0, `MutationObserver 捕获「启动中」状态（starting=${startingSeen.starting} buttonBusy=${startingSeen.buttonBusy}）`)
  assert.ok(
    (startingSeen.startingText || startingSeen.buttonText || '').includes('启动中') ||
      (startingSeen.startingText || startingSeen.buttonText || '').includes('Starting'),
    `启动中文案（startingText=${startingSeen.startingText} buttonText=${startingSeen.buttonText}）`
  )
  if (startingSeen.buttonBusy > 0) {
    assert.equal(startingSeen.buttonDisabled, true, '启动中「运行」按钮禁用')
    assert.ok(startingSeen.buttonText.includes('启动中') || startingSeen.buttonText.includes('Starting'), `启动中按钮文案=启动中…（${startingSeen.buttonText}）`)
    assert.equal(startingSeen.buttonHasSpinner, true, '启动中按钮含 spinner')
    assert.ok((startingSeen.buttonLabel || '').includes('启动中') || (startingSeen.buttonLabel || '').includes('Starting'), `启动中按钮 aria-label（${startingSeen.buttonLabel}）`)
  }
  if (startingSeen.starting > 0) {
    assert.equal(startingSeen.startingRole, 'status', '启动中覆盖层 role=status')
    assert.equal(startingSeen.startingLive, 'polite', '启动中覆盖层 aria-live=polite')
    assert.equal(startingSeen.startingHasSpinner, true, '启动中覆盖层含 spinner')
  }
  assert.ok(startingShot, `启动中状态截图已捕获（${startingShot}）`)
  await waitFor(`!document.querySelector('[data-testid="miniapp-suspended"]')`, 10_000, 'suspended placeholder gone after resume')
  await waitFor(`!document.querySelector('[data-testid="miniapp-starting"]')`, 10_000, 'starting overlay gone after ready')
  await waitFor(`document.querySelectorAll('[data-testid="miniapp-frame-holder"]').length === 2`, 15_000, 'holder restored after resume')
  await waitFor(
    `document.querySelector('[data-testid="miniapp-instance-tab"][data-instance-id="${suspendTarget.instanceId}"][data-status="ready"]')`,
    20_000,
    'resumed instance back to ready'
  )
  const resumedState = await evaluate(`(() => {
    const panel = document.querySelector('[data-testid="miniapp-panel"]');
    const slot = document.querySelector('[data-testid="miniapp-instance"][data-instance-id="${suspendTarget.instanceId}"]');
    const holder = document.querySelector('[data-testid="miniapp-frame-holder"][data-instance-id="${suspendTarget.instanceId}"]');
    return {
      suspended: Boolean(document.querySelector('[data-testid="miniapp-suspended"]')),
      holders: document.querySelectorAll('[data-testid="miniapp-frame-holder"]').length,
      slotVisible: slot ? slot.getAttribute('data-visible') : null,
      holderDisplay: holder ? holder.style.display : null,
      statuses: panel.getAttribute('data-instance-statuses'),
    };
  })()`)
  assert.equal(resumedState.suspended, false, '恢复后占位消失')
  assert.equal(resumedState.holders, 2, '恢复后 holder 恢复 2')
  assert.equal(resumedState.slotVisible, '1', '恢复后槽位可见')
  assert.equal(resumedState.holderDisplay, 'block', '恢复后 holder 可见')
  assert.ok(resumedState.statuses.includes(`${suspendTarget.instanceId}:ready`), `恢复后状态 ready: ${resumedState.statuses}`)
  shotFiles.push(await screenshot('07-desktop-miniapp-resumed'))

  // 保留工具面探针：对另一实例用 WebMCP miniapp_suspend/resume 往返（真实 Chrome）
  const otherInstanceId = await evaluate(`(() => {
    const panel = document.querySelector('[data-testid="miniapp-panel"]');
    const statuses = (panel.getAttribute('data-instance-statuses') || '').split(',');
    const match = statuses.map((item) => item.split(':')).find((parts) => parts[0] && parts[0] !== ${JSON.stringify(suspendTarget.instanceId)});
    return match ? match[0] : '';
  })()`)
  assert.ok(otherInstanceId, '可解析另一实例 id')
  const toolSuspend = await evaluate(
    `document.modelContext.executeTool('miniapp_suspend', { instanceId: ${JSON.stringify(otherInstanceId)} }).then((r) => r ?? null, (e) => ({ error: String(e) }))`
  )
  assert.ok(toolSuspend && toolSuspend.ok === true, `工具面 miniapp_suspend 成功: ${JSON.stringify(toolSuspend)}`)
  assert.equal(toolSuspend.instanceId, otherInstanceId)
  assert.equal(typeof toolSuspend.screenshot, 'boolean', '工具面 miniapp_suspend 返回 screenshot:boolean')
  await waitFor(
    `document.querySelector('[data-testid="miniapp-instance-tab"][data-instance-id="${otherInstanceId}"][data-status="suspended"]')`,
    15_000,
    'tool-suspended instance tab status'
  )
  const toolResume = await evaluate(
    `document.modelContext.executeTool('miniapp_resume', { instanceId: ${JSON.stringify(otherInstanceId)} }).then((r) => r ?? null, (e) => ({ error: String(e) }))`
  )
  assert.ok(toolResume && toolResume.ok === true, `工具面 miniapp_resume 成功: ${JSON.stringify(toolResume)}`)
  assert.equal(toolResume.status, 'loading', '工具面 resume 返回 loading（异步 ready）')
  await waitFor(
    `document.querySelector('[data-testid="miniapp-instance-tab"][data-instance-id="${otherInstanceId}"][data-status="ready"]')`,
    20_000,
    'tool-resumed instance back to ready'
  )
  await waitFor(`document.querySelectorAll('[data-testid="miniapp-frame-holder"]').length === 2`, 15_000, 'holders 2 after tool resume')

  // P2-6：让当前会话进入流式回复（mock /v1/messages hold SSE），验证二次关闭后回复落 stopped
  const sentText = await evaluate(`(() => {
    const textarea = document.querySelector('textarea');
    if (!textarea) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(textarea, '流式中关闭探针');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`)
  assert.equal(sentText, true, '输入框可写入探针文本')
  await sleep(150)
  await clickSelector('button[aria-label="发送"]')
  await waitFor(`Boolean(document.querySelector('button[aria-label="停止生成"]'))`, 10_000, 'streaming reply started (stop button visible)')

  // 关闭运行中会话双击确认：首次只进入确认态（data-confirming=1，仍运行），第二次才关闭（退出运行中区 + 停小程序 + 停回复）
  await waitFor(`document.querySelector('[data-testid="session-bg-item"] [data-testid="session-bg-close"]')`, 8_000, 'bg close button')
  const closeInfo = await evaluate(`(() => {
    const item = document.querySelector('[data-testid="session-bg-item"]');
    const btn = item ? item.querySelector('[data-testid="session-bg-close"]') : null;
    return {
      sessionId: item ? item.getAttribute('data-session-id') : '',
      confirming: btn ? btn.getAttribute('data-confirming') : null,
      aria: btn ? btn.getAttribute('aria-label') : '',
    };
  })()`)
  assert.ok(closeInfo.sessionId, '运行中分区含当前会话')
  assert.equal(closeInfo.confirming, '0', '初始 data-confirming=0')
  // 第一次点击：进入红色「确认」态，会话仍在运行中区、小程序仍运行
  await clickSelector(`[data-testid="session-bg-item"][data-session-id="${closeInfo.sessionId}"] [data-testid="session-bg-close"]`)
  await sleep(200)
  const firstClick = await evaluate(`(() => {
    const item = document.querySelector('[data-testid="session-bg-item"][data-session-id="${closeInfo.sessionId}"]');
    const btn = item ? item.querySelector('[data-testid="session-bg-close"]') : null;
    const bg = btn ? getComputedStyle(btn).backgroundColor : '';
    return {
      inBg: Boolean(item),
      confirming: btn ? btn.getAttribute('data-confirming') : null,
      text: btn ? btn.textContent : '',
      aria: btn ? btn.getAttribute('aria-label') : '',
      bg,
      holders: document.querySelectorAll('[data-testid="miniapp-frame-holder"]').length,
      instances: document.querySelectorAll('[data-testid="miniapp-instance"]').length,
    };
  })()`)
  assert.equal(firstClick.inBg, true, '第一次点击后会话仍在运行中区')
  assert.equal(firstClick.confirming, '1', '第一次点击 data-confirming=1')
  assert.ok(firstClick.text.includes('确认') || firstClick.text.includes('Confirm'), `第一次点击按钮显示「确认」 (${firstClick.text})`)
  assert.ok(firstClick.aria.includes('确认') || firstClick.aria.includes('Confirm'), `aria-label 切为确认关闭 (${firstClick.aria})`)
  assert.notEqual(firstClick.bg, 'rgba(0, 0, 0, 0)', `确认态按钮有红色背景 (${firstClick.bg})`)
  assert.equal(firstClick.instances, 2, '第一次点击未停止小程序')
  assert.equal(firstClick.holders, 2, '第一次点击未卸载 iframe')
  assert.equal(
    await evaluate(`Boolean(document.querySelector('button[aria-label="停止生成"]'))`),
    true,
    '第一次点击后流式回复仍在进行（停止按钮仍在）'
  )
  shotFiles.push(await screenshot('08-session-close-confirming'))
  // 失焦复位：blur 后回到 data-confirming=0
  await evaluate(`(() => {
    const item = document.querySelector('[data-testid="session-bg-item"][data-session-id="${closeInfo.sessionId}"]');
    const btn = item.querySelector('[data-testid="session-bg-close"]');
    btn.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    btn.blur();
    return true;
  })()`)
  await sleep(200)
  const afterBlur = await evaluate(`(() => {
    const item = document.querySelector('[data-testid="session-bg-item"][data-session-id="${closeInfo.sessionId}"]');
    const btn = item ? item.querySelector('[data-testid="session-bg-close"]') : null;
    return { inBg: Boolean(item), confirming: btn ? btn.getAttribute('data-confirming') : null };
  })()`)
  assert.equal(afterBlur.inBg, true, '失焦后会话仍在运行中区')
  assert.equal(afterBlur.confirming, '0', '失焦后确认态复位')
  // 再次双击：第一次进入确认态，第二次真正关闭
  await clickSelector(`[data-testid="session-bg-item"][data-session-id="${closeInfo.sessionId}"] [data-testid="session-bg-close"]`)
  await sleep(150)
  assert.equal(
    await evaluate(`document.querySelector('[data-testid="session-bg-item"][data-session-id="${closeInfo.sessionId}"] [data-testid="session-bg-close"]')?.getAttribute('data-confirming')`),
    '1',
    '再次点击进入确认态'
  )
  await clickSelector(`[data-testid="session-bg-item"][data-session-id="${closeInfo.sessionId}"] [data-testid="session-bg-close"]`)
  await waitFor(
    `!document.querySelector('[data-testid="session-bg-item"][data-session-id="${closeInfo.sessionId}"]')`,
    10_000,
    'session removed from running section after second click'
  )
  await waitFor(`document.querySelectorAll('[data-testid="miniapp-frame-holder"]').length === 0`, 10_000, 'all miniapp frames stopped after close')
  await waitFor(`document.querySelectorAll('[data-testid="miniapp-instance"]').length === 0`, 10_000, 'all miniapp instances removed after close')
  const afterClose = await evaluate(`(() => {
    const ev = new Event('beforeunload', { cancelable: true });
    const dispatched = window.dispatchEvent(ev);
    return {
      inBg: Boolean(document.querySelector('[data-testid="session-bg-item"][data-session-id="${closeInfo.sessionId}"]')),
      holders: document.querySelectorAll('[data-testid="miniapp-frame-holder"]').length,
      instances: document.querySelectorAll('[data-testid="miniapp-instance"]').length,
      beforeUnloadPrevented: ev.defaultPrevented,
      beforeUnloadDispatched: dispatched,
    };
  })()`)
  assert.equal(afterClose.inBg, false, '第二次点击后会话退出运行中区')
  assert.equal(afterClose.holders, 0, '关闭运行中会话后小程序 iframe 全部停止')
  assert.equal(afterClose.instances, 0, '关闭运行中会话后小程序实例全部移除')
  assert.equal(afterClose.beforeUnloadPrevented, false, '无运行内容时 beforeunload 不拦截')
  assert.equal(afterClose.beforeUnloadDispatched, true, '无运行内容时 beforeunload 正常放行')
  // P2-6：第二次点击关闭运行中会话后，该会话的流式回复落 stopped（停止按钮消失、继续生成按钮出现）
  await waitFor(`!document.querySelector('button[aria-label="停止生成"]')`, 10_000, 'streaming stopped after close')
  const stoppedReply = await evaluate(`(() => {
    const buttons = [...document.querySelectorAll('button')].map((el) => el.textContent || '');
    const continueBtn = buttons.find((text) => text.includes('继续生成') || text.includes('Continue'));
    const text = document.body.textContent || '';
    return {
      continueButton: Boolean(continueBtn),
      continueText: continueBtn || '',
      streamedText: text.includes('streaming'),
      hasStopButton: Boolean(document.querySelector('button[aria-label="停止生成"]')),
    };
  })()`)
  assert.equal(stoppedReply.hasStopButton, false, '关闭运行中会话后流式停止（停止按钮消失）')
  assert.equal(stoppedReply.continueButton, true, `关闭运行中会话后回复落 stopped（出现「继续生成」按钮：${stoppedReply.continueText}）`)
  assert.equal(stoppedReply.streamedText, true, '已收到的部分回复文本保留在界面')
  shotFiles.push(await screenshot('09-desktop-after-close'))

  // 7) 状态栏上下文信息 + 中屏抽屉（Owner 2026-12-31 需求 10–11）
  // -----------------------------------------------------------------------
  // 回到桌面 1440×900，关闭小程序面板 → 在欢迎页输入并发送一条消息建立会话（mock SSE 带 usage）
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  await sleep(400)
  await clickTestId('miniapp-panel-close')
  await waitFor(`document.querySelector('[data-testid="miniapp-panel"][data-open="0"]') || !document.querySelector('[data-testid="miniapp-panel"]')`, 4_000, 'panel closed before status bar')
  const sent = await evaluate(`(() => {
    const ta = document.querySelector('textarea');
    if (!ta) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, '测试状态栏');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`)
  assert.ok(sent, '欢迎页 textarea 存在')
  await sleep(100)
  const sendClicked = await evaluate(`(() => {
    const btn = document.querySelector('button[aria-label="发送"]');
    if (!btn) return false;
    btn.click();
    return true;
  })()`)
  assert.ok(sendClicked, '发送按钮存在')
  await waitFor(`document.querySelector('[data-testid="session-status-bar"]')`, 15_000, 'session status bar')
  await waitFor(`document.querySelector('[data-testid="session-status-bar"]') && document.querySelector('[data-testid="context-usage-button"]')`, 10_000, 'context usage button')
  const statusBar = await evaluate(`(() => {
    const bar = document.querySelector('[data-testid="session-status-bar"]');
    const btn = document.querySelector('[data-testid="context-usage-button"]');
    const ring = document.querySelector('[data-testid="context-usage-ring"]');
    const caveat = bar ? bar.textContent : '';
    const r = bar ? bar.getBoundingClientRect() : null;
    const input = document.querySelector('[data-testid="miniapp-panel"]') ? null : document.querySelector('.inputContainer');
    return {
      hasBar: Boolean(bar), hasButton: Boolean(btn), hasRing: Boolean(ring),
      ringCircles: ring ? ring.querySelectorAll('circle').length : 0,
      ringPercent: ring ? ring.getAttribute('data-percent') : null,
      text: caveat,
      barTop: r ? Math.round(r.top) : 0,
      barBottom: r ? Math.round(r.bottom) : 0,
      viewportH: window.innerHeight,
      buttonAria: btn ? btn.getAttribute('aria-label') : '',
      buttonText: btn ? btn.textContent : '',
    };
  })()`)
  assert.equal(statusBar.hasBar, true, 'session-status-bar 存在')
  assert.equal(statusBar.hasButton, true, 'context-usage-button 存在')
  assert.equal(statusBar.hasRing, true, 'context-usage-ring 存在')
  assert.ok(statusBar.ringCircles >= 2, `环形进度含轨道+进度弧（实际 ${statusBar.ringCircles}）`)
  assert.ok(statusBar.text.includes('内容由 AI 生成'), `左侧保留 caveat 文案（实际 ${statusBar.text}）`)
  assert.ok(statusBar.barBottom <= statusBar.viewportH + 1, '状态栏在视口内（不遮挡输入框/溢出）')
  assert.ok(statusBar.buttonAria.includes('上下文'), `按钮 aria-label（实际 ${statusBar.buttonAria}）`)
  assert.ok(statusBar.ringPercent !== null && statusBar.ringPercent !== '', `ring data-percent 有值（实际 ${statusBar.ringPercent}）`)
  assert.ok(/%/.test(statusBar.buttonText) || /K/.test(statusBar.buttonText), `状态栏显示百分比或 K（实际 ${statusBar.buttonText}）`)
  // 点击按钮打开浮层（role=dialog + 分项：已用/上限/消息估算/系统与工具开销/最后回复用量/模型）
  await clickTestId('context-usage-button')
  await waitFor(`document.querySelector('[data-testid="context-usage-popover"]')`, 4_000, 'context usage popover')
  const popoverState = await evaluate(`(() => {
    const el = document.querySelector('[data-testid="context-usage-popover"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      role: el.getAttribute('role'),
      ariaModal: el.getAttribute('aria-modal'),
      text: el.textContent,
      hasProgress: Boolean(el.querySelector('[data-testid="context-usage-progress"]')),
      hasLastUsage: Boolean(el.querySelector('[data-testid="context-usage-last-usage"]')),
      top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right),
      viewportW: window.innerWidth, viewportH: window.innerHeight,
      buttonExpanded: document.querySelector('[data-testid="context-usage-button"]')?.getAttribute('aria-expanded'),
    };
  })()`)
  assert.ok(popoverState, 'context-usage-popover 存在')
  assert.equal(popoverState.role, 'dialog', '浮层 role=dialog')
  assert.equal(popoverState.hasProgress, true, '浮层含进度条')
  assert.equal(popoverState.hasLastUsage, true, '浮层含最后回复 usage 分项')
  assert.ok(popoverState.text.includes('已用') && popoverState.text.includes('上限'), `浮层含已用/上限（实际 ${popoverState.text.slice(0, 200)}）`)
  assert.ok(popoverState.text.includes('消息估算') && popoverState.text.includes('系统与工具开销'), '浮层含消息估算与系统工具开销')
  assert.ok(popoverState.text.includes('输入') && popoverState.text.includes('输出') && popoverState.text.includes('缓存命中') && popoverState.text.includes('缓存写入'), '浮层含 usage 分项输入/输出/缓存命中/缓存写入')
  assert.ok(popoverState.text.includes('128K'), `浮层上限显示 128K（实际 ${popoverState.text.slice(0, 200)}）`)
  assert.equal(popoverState.buttonExpanded, 'true', 'aria-expanded=true')
  assert.ok(popoverState.top >= 0 && popoverState.bottom <= popoverState.viewportH + 1 && popoverState.left >= 0 && popoverState.right <= popoverState.viewportW + 1, `浮层在视口内（${JSON.stringify(popoverState)}）`)
  shotFiles.push(await screenshot('06-desktop-status-popover'))
  // Escape 关闭
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await waitFor(`!document.querySelector('[data-testid="context-usage-popover"]')`, 4_000, 'popover closed by Escape')
  // 再点打开 → 点浮层外关闭
  await clickTestId('context-usage-button')
  await waitFor(`document.querySelector('[data-testid="context-usage-popover"]')`, 4_000, 'popover reopened')
  await evaluate(`document.querySelector('[data-testid="context-usage-button"]').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`)
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 40, y: 80, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 40, y: 80, button: 'left', clickCount: 1 })
  await sleep(200)
  await waitFor(`!document.querySelector('[data-testid="context-usage-popover"]')`, 4_000, 'popover closed by outside click')
  console.log('OK 7a: 状态栏上下文环/浮层打开关闭（Escape/点外）+ 断点描述')

  // 中屏抽屉：768×1024 竖屏 pad
  const measureSider = () =>
    evaluate(`(() => {
      const main = document.querySelector('main');
      const sider = document.querySelector('[data-testid="tablet-sider"]');
      const drawer = sider ? sider.getBoundingClientRect() : null;
      const siderEl = sider ? sider.querySelector(':scope > div') : null;
      const sr = siderEl ? siderEl.getBoundingClientRect() : null;
      return {
        viewport: window.innerWidth,
        mainWidth: main ? Math.round(main.getBoundingClientRect().width) : 0,
        persistentSider: Boolean(document.querySelector('aside') === null ? null : document.querySelector('[data-testid="open-messages-panel"]') && !sider),
        tabletSider: Boolean(sider),
        tabletMask: Boolean(document.querySelector('[data-testid="tablet-sider-mask"]')),
        drawerLeft: drawer ? Math.round(drawer.left) : null,
        drawerTop: drawer ? Math.round(drawer.top) : null,
        drawerWidth: sr ? Math.round(sr.width) : drawer ? Math.round(drawer.width) : null,
        drawerHeight: sr ? Math.round(sr.height) : drawer ? Math.round(drawer.height) : null,
        openButton: Boolean(document.querySelector('[data-testid="tablet-sider-open"]')),
        mobileSider: Boolean(document.querySelector('[data-testid="mobile-sider"]')),
      };
    })()`)
  await send('Emulation.setDeviceMetricsOverride', { width: 768, height: 1024, deviceScaleFactor: 2, mobile: true })
  await sleep(500)
  const tabletClosed = await measureSider()
  assert.equal(tabletClosed.viewport, 768, '768 视口')
  assert.equal(tabletClosed.tabletSider, false, '768×1024 默认抽屉收起')
  assert.equal(tabletClosed.persistentSider, false, '768×1024 无常驻 sider（消息面板入口不在布局流）')
  assert.equal(tabletClosed.mainWidth, 768, `中屏内容占满宽（main=${tabletClosed.mainWidth}）`)
  assert.equal(tabletClosed.openButton, true, '中屏 SessionView 显示 tablet-sider-open')
  shotFiles.push(await screenshot('07-tablet-768-closed'))
  await clickTestId('tablet-sider-open')
  await waitFor(`document.querySelector('[data-testid="tablet-sider"]')`, 4_000, 'tablet drawer open')
  const tabletOpen = await measureSider()
  assert.equal(tabletOpen.tabletSider, true, '点击后出现浮层抽屉')
  assert.equal(tabletOpen.tabletMask, true, '抽屉带遮罩')
  assert.ok(tabletOpen.drawerLeft === 0 && tabletOpen.drawerTop === 0, `抽屉贴左 2（left=${tabletOpen.drawerLeft}, top=${tabletOpen.drawerTop}）`)
  assert.ok(tabletOpen.drawerWidth >= 240 && tabletOpen.drawerWidth <= 320, `抽屉宽约 300px（实际 ${tabletOpen.drawerWidth}）`)
  assert.ok(tabletOpen.drawerHeight >= 900, `抽屉高度覆盖视口（实际 ${tabletOpen.drawerHeight}）`)
  assert.equal(tabletOpen.mainWidth, 768, '抽屉浮层不占布局流（main 仍 768）')
  shotFiles.push(await screenshot('08-tablet-768-open'))
  // 点遮罩收起
  await clickTestId('tablet-sider-mask')
  await waitFor(`!document.querySelector('[data-testid="tablet-sider"]')`, 4_000, 'tablet drawer closed by mask')
  assert.equal((await measureSider()).tabletSider, false, '点遮罩收起')
  // 再次打开 → 切会话（session-item）收起
  await clickTestId('tablet-sider-open')
  await waitFor(`document.querySelector('[data-testid="tablet-sider"]')`, 4_000, 'tablet drawer reopened')
  const itemClicked = await evaluate(`(() => {
    const item = document.querySelector('[data-testid="session-item"], [data-testid="session-bg-item"]');
    if (!item) return false;
    item.click();
    return true;
  })()`)
  assert.ok(itemClicked, '抽屉内有会话项')
  await waitFor(`!document.querySelector('[data-testid="tablet-sider"]')`, 4_000, 'tablet drawer closed by session select')
  // 1024×1366 竖屏 tablet 同
  await send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 1366, deviceScaleFactor: 2, mobile: true })
  await sleep(500)
  const portraitClosed = await measureSider()
  assert.equal(portraitClosed.tabletSider, false, '1024×1366 默认抽屉收起')
  assert.equal(portraitClosed.mainWidth, 1024, `1024×1366 main 全宽（实际 ${portraitClosed.mainWidth}）`)
  await clickTestId('tablet-sider-open')
  await waitFor(`document.querySelector('[data-testid="tablet-sider"]')`, 4_000, '1024×1366 tablet drawer open')
  await clickTestId('tablet-sider-mask')
  await waitFor(`!document.querySelector('[data-testid="tablet-sider"]')`, 4_000, '1024×1366 tablet drawer closed')
  // 1440×900 desktop 常驻 sider 不回归
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  await sleep(500)
  const desktopSider = await measureSider()
  assert.equal(desktopSider.tabletSider, false, 'desktop 不使用 TabletSider')
  assert.equal(desktopSider.mainWidth, 1440 - 261, `desktop 常驻 sider 占 261px（main=${desktopSider.mainWidth}）`)
  console.log('OK 7b: 中屏抽屉 768×1024 / 1024×1366 默认收起、浮层打开、遮罩/切会话关闭；desktop 1440 常驻 sider 不回归')

  // 四档视口截图（状态栏环显示、不挤占输入框）
  const respViews = [
    { width: 375, height: 667, mobile: true, name: '375x667' },
    { width: 390, height: 844, mobile: true, name: '390x844' },
    { width: 768, height: 1024, mobile: true, name: '768x1024' },
    { width: 1440, height: 900, mobile: false, name: '1440x900' },
  ]
  for (const vp of respViews) {
    await send('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: vp.mobile })
    await sleep(450)
    await waitFor(`document.querySelector('[data-testid="session-status-bar"]')`, 4_000, `status bar ${vp.name}`)
    const state = await evaluate(`(() => {
      const bar = document.querySelector('[data-testid="session-status-bar"]');
      const btn = document.querySelector('[data-testid="context-usage-button"]');
      const ring = document.querySelector('[data-testid="context-usage-ring"]');
      const input = document.querySelector('textarea');
      const r = bar ? bar.getBoundingClientRect() : null;
      const ir = input ? input.getBoundingClientRect() : null;
      return {
        viewport: window.innerWidth,
        hasRing: Boolean(ring),
        ringDisplay: ring ? getComputedStyle(ring).display : '',
        barVisible: r ? r.bottom > 0 && r.top < window.innerHeight : false,
        inputVisible: ir ? ir.bottom > 0 && ir.top < window.innerHeight : false,
        barWidth: r ? Math.round(r.width) : 0,
        buttonText: btn ? btn.textContent : '',
        mobileSiderOpenButton: Boolean(document.querySelector('button[aria-label="打开边栏"]')),
      };
    })()`)
    assert.equal(state.hasRing, true, `${vp.name} ring 存在`)
    assert.notEqual(state.ringDisplay, 'none', `${vp.name} ring 可见`)
    assert.equal(state.barVisible, true, `${vp.name} 状态栏在视口内`)
    assert.equal(state.inputVisible, true, `${vp.name} 输入框可见（不被状态栏挤压/遮挡）`)
    shotFiles.push(await screenshotResponsive(`statusbar-${vp.name}`))
    // 375 窄屏：环 + 百分比紧凑（full 文本隐藏）
    if (vp.width <= 560) {
      const compact = await evaluate(`(() => {
        const btn = document.querySelector('[data-testid="context-usage-button"]');
        const spans = btn ? [...btn.querySelectorAll('span')].map((s) => ({ text: s.textContent, display: getComputedStyle(s).display })) : [];
        return spans;
      })()`)
      assert.ok(compact.some((s) => /%/.test(s.text) && s.display !== 'none'), `${vp.name} 窄屏显示百分比`)
    }
  }
  console.log('OK 7c: 四档视口状态栏环/输入框可见 + 截图 /private/tmp/chat-responsive-shots/')

  // -----------------------------------------------------------------------
  // 7d) P1-A 回归门禁：导入「无自定义图标」的小程序 → Dock 28 / 标题栏 24 / 桌面 64
  //     三处 data-fallback=default 像素非空（区 inner distinctColors>1 且中心 elementFromPoint 命中图标/IMG）
  // -----------------------------------------------------------------------
  {
    // 回到 1440×900 desktop，面板打开在桌面视图，用真实导入 input 写入无图标记录
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    await sleep(450)
    if (await evaluate(`document.querySelector('[data-testid="miniapp-panel"]')?.getAttribute('data-open') !== '1'`)) {
      await clickSelector('button[aria-label="小程序"]')
      await waitFor(`document.querySelector('[data-testid="miniapp-panel"][data-open="1"]')`, 8_000, 'panel open for fallback')
    }
    if (await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-desktop"]'))`) === false) {
      if (await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-toggle-list"]'))`)) {
        await clickTestId('miniapp-toggle-list')
      }
    }
    await waitFor(`document.querySelector('[data-testid="miniapp-desktop"]')`, 8_000, 'desktop for fallback')
    const noIconHtml = '<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>待办清单</title></head><body style="margin:0;font-family:sans-serif;background:#fff"><h1>待办清单</h1><ul><li>买牛奶</li><li>写周报</li></ul></body></html>'
    const noIconFile = path.join(tmpRoot, 'noicon-app.html')
    writeFileSync(noIconFile, noIconHtml)
    const doc = await send('DOM.getDocument', { depth: 1 })
    const inputNode = await send('DOM.querySelector', {
      nodeId: doc.root.nodeId,
      selector: '[data-testid="miniapp-import-input"]',
    })
    assert.ok(inputNode?.nodeId, '找到小程序导入 input')
    await send('DOM.setFileInputFiles', { files: [noIconFile], nodeId: inputNode.nodeId })
    // 导入成功后自动运行 → 实例视图（Dock + 标题栏）
    await waitFor(`document.querySelector('[data-testid="miniapp-dock"]')`, 15_000, 'dock visible after import noicon')
    await sleep(1200)
    const shotDock = await screenshot('17-dock-default-icon')
    shotFiles.push(shotDock)

    // 像素测量：截图裁到图标外扩 8px（4x 缩放）→ 图标区内 distinctColors 与中心/角落像素；
    // 同时记录中心 elementFromPoint 命中元素（须为图标本身或其内部/IMG，而非父级按钮/容器背景）
    const fallbackMeasure = async (selExpr, label) => {
      const rect = await evaluate(`(() => {
        const el = ${selExpr};
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height, x2: r.right, y2: r.bottom, fb: el.getAttribute('data-fallback'), tag: el.tagName };
      })()`)
      // 标签表达式带 IIFE，evaluate 拿不到元素对象 → 另取一次引用的 rect 供 elementFromPoint
      const center = await evaluate(`(() => {
        const el = ${selExpr};
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
      })()`)
      if (!rect || rect.w === 0 || rect.h === 0 || !center) {
        return { label, visible: false, rect, stats: null }
      }
      const pad = 8
      const cap = await send('Page.captureScreenshot', {
        format: 'png',
        clip: {
          x: Math.round(rect.x - pad),
          y: Math.round(rect.y - pad),
          width: Math.round(rect.w + pad * 2),
          height: Math.round(rect.h + pad * 2),
          scale: 4,
        },
      })
      const png = Buffer.from(cap.data, 'base64')
      writeFileSync(path.join(shotDir, `${label}.png`), png)
      const stats = await evaluate(`(async () => {
        const img = new Image();
        await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = 'data:image/png;base64,${cap.data}'; });
        const c = document.createElement('canvas');
        c.width = img.width; c.height = img.height;
        const ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0);
        const d = ctx.getImageData(0, 0, c.width, c.height).data;
        const inset = ${pad} * 4;
        const colors = new Set();
        for (let y = inset; y < c.height - inset; y += 1) for (let x = inset; x < c.width - inset; x += 1) {
          const i = (y * c.width + x) * 4;
          colors.add(d[i] + ',' + d[i + 1] + ',' + d[i + 2]);
        }
        const px = (fx, fy) => { const x = Math.floor(c.width * fx), y = Math.floor(c.height * fy); const i = (y * c.width + x) * 4; return [d[i], d[i + 1], d[i + 2]]; };
        const el = ${selExpr};
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        const iconAncestor = hit ? (hit.closest('[data-testid="miniapp-app-icon"]') || (hit.tagName === 'IMG' ? hit : null)) : null;
        return {
          innerDistinctColors: colors.size,
          center: px(0.5, 0.5),
          cornerTL: px(0.01, 0.01),
          hitTag: hit ? hit.tagName : null,
          hitIsIcon: Boolean(iconAncestor),
          hitDesc: hit ? hit.tagName + (hit.getAttribute('data-testid') ? '[' + hit.getAttribute('data-testid') + ']' : '') : null,
        };
      })()`)
      return { label, visible: true, rect, stats }
    }
    // Dock 上的无图标 app（取最后一个——新导入追加在末尾）
    const dockSel = `(() => {
      const items = [...document.querySelectorAll('[data-testid="miniapp-dock"] [data-testid="miniapp-instance-tab"]')];
      for (const item of items) {
        const icon = item.querySelector('[data-testid="miniapp-app-icon"]');
        if (icon && icon.getAttribute('data-fallback') === 'default') return icon;
      }
      return items[items.length - 1]?.querySelector('[data-testid="miniapp-app-icon"]') || null;
    })()`
    await evaluate(`(() => { const items = [...document.querySelectorAll('[data-testid="miniapp-dock"] [data-testid="miniapp-instance-tab"]')]; const el = items[items.length - 1]; if (el) el.click(); })()`)
    await sleep(500)
    const dockFallback = await fallbackMeasure(dockSel, 'dock-default-icon')
    assert.ok(dockFallback.visible, 'Dock 默认图标元素存在且有尺寸')
    assert.equal(Math.round(dockFallback.rect.w), 28, `Dock 默认图标 28px（实际 ${dockFallback.rect.w}）`)
    assert.equal(dockFallback.rect.fb, 'default', 'Dock 图标为 data-fallback=default（无自定义图标）')
    assert.ok(dockFallback.stats.innerDistinctColors > 1, `Dock 默认图标像素非空（distinctColors=${dockFallback.stats.innerDistinctColors}）`)
    assert.equal(dockFallback.stats.hitIsIcon, true, `Dock 默认图标中心可命中（hit=${dockFallback.stats.hitDesc}）`)

    // 标题栏（当前实例）
    const headerSel = `(() => {
      const header = document.querySelector('[data-testid="miniapp-panel-header"]');
      return header ? header.querySelector('[data-testid="miniapp-app-icon"]') : null;
    })()`
    const headerFallback = await fallbackMeasure(headerSel, 'header-default-icon')
    assert.ok(headerFallback.visible, '标题栏默认图标元素存在且有尺寸')
    assert.equal(Math.round(headerFallback.rect.w), 24, `标题栏默认图标 24px（实际 ${headerFallback.rect.w}）`)
    assert.equal(headerFallback.rect.fb, 'default', '标题栏图标为 data-fallback=default')
    assert.ok(headerFallback.stats.innerDistinctColors > 1, `标题栏默认图标像素非空（distinctColors=${headerFallback.stats.innerDistinctColors}）`)
    assert.equal(headerFallback.stats.hitIsIcon, true, `标题栏默认图标中心可命中（hit=${headerFallback.stats.hitDesc}）`)
    shotFiles.push(await screenshot('18-header-and-dock-default-icon'))

    // 桌面：回到桌面视图 → 找到无图标 app 的 64px 默认图标
    if (await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-desktop"]'))`) === false) {
      await clickTestId('miniapp-toggle-list')
    }
    await waitFor(`document.querySelector('[data-testid="miniapp-desktop"]')`, 8_000, 'desktop for fallback measure')
    await sleep(700)
    const desktopSel = `(() => {
      const items = [...document.querySelectorAll('[data-testid="miniapp-app-item"]')];
      for (const item of items) {
        const icon = item.querySelector('[data-testid="miniapp-app-icon"]');
        if (icon && icon.getAttribute('data-fallback') === 'default') return icon;
      }
      return null;
    })()`
    const desktopFallback = await fallbackMeasure(desktopSel, 'desktop-default-icon')
    assert.ok(desktopFallback.visible, '桌面无图标 app 的默认图标元素存在')
    assert.equal(Math.round(desktopFallback.rect.w), 64, `桌面默认图标 64px（实际 ${desktopFallback.rect.w}）`)
    assert.equal(desktopFallback.rect.fb, 'default', '桌面图标为 data-fallback=default')
    assert.ok(desktopFallback.stats.innerDistinctColors > 1, `桌面默认图标像素非空（distinctColors=${desktopFallback.stats.innerDistinctColors}）`)
    assert.equal(desktopFallback.stats.hitIsIcon, true, `桌面默认图标中心可命中（hit=${desktopFallback.stats.hitDesc}）`)
    shotFiles.push(await screenshot('19-desktop-default-icon'))
    console.log(`OK 7d: 无图标 app 三处默认图标像素非空（Dock 28px=${dockFallback.stats.innerDistinctColors}色 / 标题栏 24px=${headerFallback.stats.innerDistinctColors}色 / 桌面 64px=${desktopFallback.stats.innerDistinctColors}色）`)
  }
  // -----------------------------------------------------------------------
  // 7) P2-9：桌面加载错误态（IndexedDB 打开失败 → 可读错误 + 重试）
  // -----------------------------------------------------------------------
  {
    // 注入包装：首次打开 fde2e-miniapp 时抛错（一次），重试后恢复正常
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const origOpen = indexedDB.open.bind(indexedDB);
        window.__failIdb = true;
        indexedDB.open = function(name, version) {
          if (window.__failIdb !== false && name === 'fde2e-miniapp') {
            throw new DOMException('simulated IndexedDB failure', 'UnknownError');
          }
          return origOpen(name, version);
        };
      })()`,
    })
    await send('Page.reload')
    await waitFor(`document.querySelector('button[aria-label="小程序"]')`, 20_000, 'reloaded fail idb')
    if (await evaluate(`document.querySelector('[data-testid="miniapp-panel"]')?.getAttribute('data-open') === '0'`)) {
      await clickSelector('button[aria-label="小程序"]')
    }
    await waitFor(`document.querySelector('[data-testid="miniapp-panel"][data-open="1"]')`, 6_000, 'panel open fail idb')
    await waitFor(`document.querySelector('[data-testid="miniapp-desktop"]')`, 8_000, 'desktop visible fail idb')
    // 进入我的小程序区域的错误态
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    await sleep(500)
    const errState = await evaluate(`(() => {
      const err = document.querySelector('[data-testid="miniapp-desktop-error"]');
      const retry = document.querySelector('[data-testid="miniapp-desktop-retry"]');
      return { error: err ? err.textContent : null, hasRetry: Boolean(retry), empty: Boolean(document.querySelector('[data-testid="miniapp-desktop-empty"]')) };
    })()`)
    assert.ok(errState.error && errState.error.length > 0, `桌面加载错误态可读错误（${errState.error}）`)
    assert.equal(errState.hasRetry, true, '错误态含重试按钮')
    assert.equal(errState.empty, false, '错误态不显示空态')
    shotFiles.push(await screenshot('15-desktop-load-error'))
    // 关闭故障注入后再重试
    await evaluate(`window.__failIdb = false`)
    await clickTestId('miniapp-desktop-retry')
    await waitFor(`document.querySelector('[data-testid="miniapp-desktop-error"]') === null`, 8_000, 'desktop error cleared after retry')
    await waitFor(`document.querySelector('[data-testid="miniapp-presets"]')`, 8_000, 'desktop presets after retry')
    const recovered = await evaluate(`({ error: Boolean(document.querySelector('[data-testid="miniapp-desktop-error"]')), presets: document.querySelectorAll('[data-testid^="miniapp-preset-"]').length })`)
    assert.equal(recovered.error, false, '重试后错误态消失')
    assert.equal(recovered.presets, 6, '重试后预设区恢复（6）')
    shotFiles.push(await screenshot('16-desktop-load-recovered'))
  }

  // -----------------------------------------------------------------------
  // 7e) Owner 2026-12-31：桌面「启动中」状态——预设按钮与我的小程序「运行」按钮 aria-busy + 文案 启动中…
  //     MutationObserver 在点击前安装，捕获瞬时 busy 态；失败路径复位（disabled/aria-busy 消失）
  // -----------------------------------------------------------------------
  {
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    await sleep(400)
    if (await evaluate(`document.querySelector('[data-testid="miniapp-panel"]')?.getAttribute('data-open') !== '1'`)) {
      await clickSelector('button[aria-label="小程序"]')
      await waitFor(`document.querySelector('[data-testid="miniapp-panel"][data-open="1"]')`, 8_000, 'panel open for desktop starting')
    }
    if (await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-desktop"]'))`) === false) {
      if (await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-toggle-list"]'))`)) {
        await clickTestId('miniapp-toggle-list')
      }
    }
    await waitFor(`document.querySelector('[data-testid="miniapp-desktop"]')`, 8_000, 'desktop for starting state')
    await evaluate(`(() => {
      window.__desktopBusySeen = { presetBusy: 0, presetText: '', presetLabel: '', presetDisabled: false, runBusy: 0, runText: '', runLabel: '', runDisabled: false };
      const rec = () => window.__desktopBusySeen;
      const sample = () => {
        for (const btn of document.querySelectorAll('[data-testid^="miniapp-preset-"] button[aria-busy="true"]')) {
          const r = rec();
          r.presetBusy += 1;
          r.presetText = (btn.querySelector('[class*="iconName"]')?.textContent || btn.textContent || '').trim();
          r.presetLabel = btn.getAttribute('aria-label') || '';
          r.presetDisabled = btn.disabled;
        }
        for (const btn of document.querySelectorAll('[data-testid="miniapp-run-button"][aria-busy="true"]')) {
          const r = rec();
          r.runBusy += 1;
          r.runText = (btn.querySelector('[class*="iconName"]')?.textContent || btn.textContent || '').trim();
          r.runLabel = btn.getAttribute('aria-label') || '';
          r.runDisabled = btn.disabled;
        }
      };
      window.__desktopBusyObserver = new MutationObserver(sample);
      window.__desktopBusyObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-busy', 'disabled', 'class'] });
      return true;
    })()`)
    // 预设按钮：点击 dice-3d（已导入过则复用记录并幂等运行）→ 立即 aria-busy + 图标名处「启动中…」
    await clickSelector('[data-testid="miniapp-preset-dice-3d"] button')
    await waitFor(
      `Boolean(document.querySelector('[data-testid^="miniapp-preset-"] button[aria-busy="true"]')) || window.__desktopBusySeen.presetBusy > 0`,
      5_000,
      'desktop preset busy state observed'
    )
    await waitFor(`document.querySelector('[data-testid="miniapp-dock"]')`, 15_000, 'dock after preset starting')
    await sleep(400)
    const presetBusy = await evaluate(`(() => { const r = window.__desktopBusySeen; return { presetBusy: r.presetBusy, presetText: r.presetText, presetLabel: r.presetLabel, presetDisabled: r.presetDisabled }; })()`)
    assert.ok(presetBusy.presetBusy > 0, `MutationObserver 捕获预设按钮 aria-busy（次数 ${presetBusy.presetBusy}）`)
    assert.ok(presetBusy.presetText.includes('启动中') || presetBusy.presetText.includes('Starting'), `预设按钮 busy 文案=启动中…（${presetBusy.presetText}）`)
    assert.ok(presetBusy.presetLabel.length > 0, `预设按钮 busy 时 aria-label 可读（${presetBusy.presetLabel}）`)
    assert.equal(presetBusy.presetDisabled, true, '预设按钮 busy 时禁用')
    // 预设完成后无 aria-busy 残留
    await sleep(300)
    const presetAfter = await evaluate(`document.querySelectorAll('[data-testid^="miniapp-preset-"] button[aria-busy="true"]').length`)
    assert.equal(presetAfter, 0, '预设完成后 aria-busy 复位')

    // 我的小程序「运行」按钮：选一个未运行 app（data-running=0）点击 → aria-busy + 图标名处「启动中…」
    await clickTestId('miniapp-toggle-list')
    await waitFor(`document.querySelector('[data-testid="miniapp-desktop"]')`, 8_000, 'desktop again for run button')
    await sleep(300)
    const runTarget = await evaluate(`(() => {
      const items = [...document.querySelectorAll('[data-testid="miniapp-app-item"]')];
      const idle = items.find((el) => el.getAttribute('data-running') === '0') || items.find((el) => !el.querySelector('[data-testid="miniapp-run-button"]')?.disabled);
      if (!idle) return null;
      const btn = idle.querySelector('[data-testid="miniapp-run-button"]');
      const r = btn ? btn.getBoundingClientRect() : null;
      return { appId: idle.getAttribute('data-app-id'), x: r ? Math.round(r.left + r.width / 2) : 0, y: r ? Math.round(r.top + 40) : 0 };
    })()`)
    assert.ok(runTarget && runTarget.appId, `可找到未运行的我的小程序（${JSON.stringify(runTarget)}）`)
    const runClicked = await evaluate(`(() => {
      const targetId = ${JSON.stringify(runTarget.appId)};
      const item = [...document.querySelectorAll('[data-testid="miniapp-app-item"]')].find((el) => el.getAttribute('data-app-id') === targetId);
      const btn = item ? item.querySelector('[data-testid="miniapp-run-button"]') : null;
      if (!btn) return false;
      btn.click();
      return true;
    })()`)
    assert.equal(runClicked, true, '点击我的小程序「运行」按钮')
    await waitFor(
      `Boolean(document.querySelector('[data-testid="miniapp-run-button"][aria-busy="true"]')) || window.__desktopBusySeen.runBusy > 0`,
      5_000,
      'desktop run button busy state observed'
    )
    await waitFor(`document.querySelectorAll('[data-testid="miniapp-instance"]').length >= 2`, 15_000, 'second instance after run button')
    await sleep(400)
    const runBusy = await evaluate(`(() => { const r = window.__desktopBusySeen; return { runBusy: r.runBusy, runText: r.runText, runLabel: r.runLabel, runDisabled: r.runDisabled }; })()`)
    assert.ok(runBusy.runBusy > 0, `MutationObserver 捕获运行按钮 aria-busy（次数 ${runBusy.runBusy}）`)
    assert.ok(runBusy.runText.includes('启动中') || runBusy.runText.includes('Starting'), `运行按钮 busy 文案=启动中…（${runBusy.runText}）`)
    assert.ok(runBusy.runLabel.includes('启动中') || runBusy.runLabel.includes('Starting'), `运行按钮 busy aria-label=启动中…（${runBusy.runLabel}）`)
    assert.equal(runBusy.runDisabled, true, '运行按钮 busy 时禁用')
    // 运行完成后回到实例视图；再回桌面确认 aria-busy 复位
    if (await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-desktop"]'))`) === false) {
      await clickTestId('miniapp-toggle-list')
      await waitFor(`document.querySelector('[data-testid="miniapp-desktop"]')`, 8_000, 'desktop after run complete')
    }
    await sleep(300)
    const runAfter = await evaluate(`document.querySelectorAll('[data-testid="miniapp-run-button"][aria-busy="true"]').length`)
    assert.equal(runAfter, 0, '运行完成后 aria-busy 复位')
    await evaluate(`window.__desktopBusyObserver.disconnect()`)
  }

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
