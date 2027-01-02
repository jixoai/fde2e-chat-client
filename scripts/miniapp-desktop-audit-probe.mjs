/**
 * 小程序桌面审计探针（Node + 真实 Chrome CDP + 本地 mock Hive API + 打包 dist）：
 *   node scripts/miniapp-desktop-audit-probe.mjs
 *
 * 覆盖 Owner 反馈「小程序桌面没做 / 看不到 / 菜单被裁剪」的真实缺口：
 * A) 入口与默认视图：1440×900 点右上角小程序入口（miniapp-launcher）→ 打开面板默认落在桌面
 *    （data-show-list=1，标题「小程序桌面」，6 预设图标 + 搜索 + 导入），而不是运行实例视图；
 * B) 桌面入口随时可达且不中断实例：运行 preset → 实例视图（Dock）；Dock 常驻 miniapp-dock-desktop、
 *    标题栏 miniapp-open-desktop；点任一入口回桌面（data-show-list=1）且运行中实例仍 ready、
 *    iframe 同一节点未重建/未重载（surfaceCount 不增）、holder 仅隐藏；桌面 header toggle 可回运行视图，
 *    实例与 iframe 仍同一节点；关闭面板再打开（有运行实例）仍先落在桌面；
 * C) 应用菜单不被裁剪（owner 截图问题）：320px 窄面板 + 8 个应用，左列/右列/底部行应用逐一打开菜单，
 *    菜单 getBoundingClientRect 完全在视口内、parent 为 BODY（不在 scrollArea 内）、未被滚动容器裁剪；
 *    键盘 ArrowDown 移动焦点、Esc 关闭并把焦点还给触发按钮、点外部关闭；截图留证；
 * D) 移动端 390×844 / 平板 768×1024：入口可见可点（命中测试），面板全屏，桌面默认可见且 6 预设图标
 *    非空，桌面上应用菜单完整落在视口内，实例视图 Dock 含 miniapp-dock-desktop / header 含桌面开关；
 * E) IconDesigner 可达：窄面板桌面菜单「编辑图标」→ icon-designer 弹层在视口内、预览 canvas 非空、
 *    保存按钮存在、取消关闭；
 * F) 截图存 /private/tmp/miniapp-desktop-audit-shots/。
 *
 * 依赖本机 Google Chrome；无 Chrome 打印 SKIP 退出 0。
 * 端口：MINIAPP_DESKTOP_AUDIT_PORT（默认 13794）/ MINIAPP_DESKTOP_AUDIT_CDP_PORT（默认 9394）。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmpRoot = path.join(root, 'tmp', 'miniapp-desktop-audit-probe')
const shotDir = '/private/tmp/miniapp-desktop-audit-shots'
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
rmSync(tmpRoot, { recursive: true, force: true })
mkdirSync(tmpRoot, { recursive: true })
mkdirSync(shotDir, { recursive: true })

if (!existsSync(chromePath)) {
  console.log('SKIP: Chrome 不存在，跳过小程序桌面审计浏览器探针')
  process.exit(0)
}

const PORT = Number(process.env.MINIAPP_DESKTOP_AUDIT_PORT ?? 13794)
const CDP_PORT = Number(process.env.MINIAPP_DESKTOP_AUDIT_CDP_PORT ?? 9394)
const ORIGIN = `http://127.0.0.1:${PORT}`
const distDir = path.join(root, 'dist')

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
    if (pathname.startsWith('/api/chat/')) {
      return json(res, 200, { ok: true })
    }
    return json(res, 404, { code: 'NOT_FOUND', message: 'mock: not found' })
  }
  if (pathname.startsWith('/v1/')) {
    return json(res, 200, { data: [{ id: 'mock-model' }] })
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

const pageErrors = []
const shotFiles = []
let exitCode = 0

const cleanup = async () => {
  try {
    chrome.kill('SIGKILL')
  } catch {}
  try {
    server.closeAllConnections?.()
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
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      try {
        localStorage.setItem('chat-demo:hive-token', 'mock-token');
        localStorage.setItem('chat-demo:hive-account', JSON.stringify(${JSON.stringify(A_ACCOUNT)}));
        localStorage.setItem('chat-demo:locale', 'zh-CN');
        localStorage.setItem('chat-demo:sider-collapsed', 'false');
      } catch {}
    })()`,
  })
  await send('Page.navigate', { url: `${ORIGIN}/` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel phase')
  await waitFor(`document.querySelector('[data-testid="miniapp-launcher"]')`, 20_000, 'miniapp launcher')

  // -----------------------------------------------------------------------
  // A) 入口与默认视图：点右上角小程序入口 → 面板打开即桌面（不是运行实例视图）
  // -----------------------------------------------------------------------
  const launcherBox = await evaluate(`(() => {
    const el = document.querySelector('[data-testid="miniapp-launcher"]');
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { w: Math.round(r.width), h: Math.round(r.height), left: Math.round(r.left), top: Math.round(r.top), hit: Boolean(hit && hit.closest('[data-testid="miniapp-launcher"]')) };
  })()`)
  assert.ok(launcherBox.w >= 34 && launcherBox.h >= 34, `桌面入口按钮可见且够大（${JSON.stringify(launcherBox)}）`)
  assert.equal(launcherBox.hit, true, '桌面入口中心可点击命中')
  await clickTestId('miniapp-launcher')
  await waitFor(`document.querySelector('[data-testid="miniapp-panel"][data-open="1"]')`, 8_000, 'panel open')
  await waitFor(`document.querySelector('[data-testid="miniapp-desktop"]')`, 8_000, 'desktop visible on open')
  const afterOpen = await evaluate(`(() => {
    const panel = document.querySelector('[data-testid="miniapp-panel"]');
    const headerTitle = document.querySelector('[data-testid="miniapp-panel-header"]')?.textContent ?? '';
    const presets = [...document.querySelectorAll('[data-testid^="miniapp-preset-"]')];
    const icons = [...document.querySelectorAll('[data-testid="miniapp-desktop"] [data-testid="miniapp-app-icon"]')];
    return {
      showList: panel.getAttribute('data-show-list'),
      headerTitle,
      desktop: Boolean(document.querySelector('[data-testid="miniapp-desktop"]')),
      presets: presets.length,
      presetsIconVisible: icons.every((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 }),
      search: Boolean(document.querySelector('[data-testid="miniapp-search-input"]')),
      importBtn: Boolean(document.querySelector('[data-testid="miniapp-import"]')),
      dock: Boolean(document.querySelector('[data-testid="miniapp-dock"]')),
    };
  })()`)
  assert.equal(afterOpen.showList, '1', '打开面板默认 showList=1（桌面视图）')
  assert.equal(afterOpen.desktop, true, '打开面板默认显示桌面')
  assert.equal(afterOpen.dock, false, '默认不在运行实例视图（无 Dock）')
  assert.ok(afterOpen.headerTitle.includes('桌面') || afterOpen.headerTitle.includes('desktop'), `桌面标题可读（${afterOpen.headerTitle}）`)
  assert.equal(afterOpen.presets, 7, '桌面展示 7 个内置预设')
  assert.equal(afterOpen.presetsIconVisible, true, '桌面图标非空可见')
  assert.equal(afterOpen.search, true, '桌面含搜索')
  assert.equal(afterOpen.importBtn, true, '桌面含导入入口')
  shotFiles.push(await screenshot('a1-desktop-default-open'))
  console.log('OK A: 入口可见可点 + 面板打开默认落在桌面（标题/6 预设图标/搜索/导入）')

  // -----------------------------------------------------------------------
  // B) 运行 preset → 实例视图 + Dock；任何实例状态下桌面入口一键回桌面且实例仍在运行/未重载
  // -----------------------------------------------------------------------
  await clickSelector('[data-testid="miniapp-preset-dice-3d"] button')
  await waitFor(`document.querySelector('[data-testid="miniapp-instance"]')`, 15_000, 'dice instance')
  await waitFor(`document.querySelector('[data-testid="miniapp-instance-tab"][data-status="ready"]')`, 20_000, 'dice ready')
  await waitFor(`document.querySelector('[data-testid="miniapp-dock"]')`, 8_000, 'dock visible')
  const runningState = await evaluate(`(() => {
    const panel = document.querySelector('[data-testid="miniapp-panel"]');
    const iframe = document.querySelector('[data-testid="miniapp-frame-holder"] iframe');
    if (!iframe) return null;
    window.__auditIframe = iframe;
    window.__auditFrames = window.__auditFrames || new Set();
    window.__auditFrames.add(iframe);
    const dockDesktop = document.querySelector('[data-testid="miniapp-dock-desktop"]');
    const headerDesktop = document.querySelector('[data-testid="miniapp-open-desktop"]');
    const dockRect = dockDesktop ? dockDesktop.getBoundingClientRect() : null;
    const headerRect = headerDesktop ? headerDesktop.getBoundingClientRect() : null;
    return {
      showList: panel.getAttribute('data-show-list'),
      statuses: panel.getAttribute('data-instance-statuses'),
      iframeId: iframe.getAttribute('data-instance-id'),
      dockDesktopVisible: Boolean(dockRect && dockRect.width > 0 && dockRect.height > 0),
      headerDesktopVisible: Boolean(headerRect && headerRect.width > 0 && headerRect.height > 0),
      toggleText: document.querySelector('[data-testid="miniapp-toggle-list"]')?.textContent ?? '',
      holders: document.querySelectorAll('[data-testid="miniapp-frame-holder"]').length,
    };
  })()`)
  assert.ok(runningState, '运行中实例存在 iframe')
  assert.equal(runningState.showList, '0', '运行后进入实例视图')
  assert.ok(runningState.statuses.includes(':ready:'), `实例 ready（${runningState.statuses}）`)
  assert.equal(runningState.dockDesktopVisible, true, 'Dock 常驻桌面入口可见（miniapp-dock-desktop）')
  assert.equal(runningState.headerDesktopVisible, true, '标题栏桌面入口可见（miniapp-open-desktop）')
  assert.ok(runningState.toggleText.includes('桌面') || runningState.toggleText.includes('Home'), `标题栏 toggle 文案含桌面（${runningState.toggleText}）`)
  shotFiles.push(await screenshot('b1-instance-view-with-desktop-entries'))

  // 点击 Dock 桌面入口 → 回桌面；实例保持 ready、iframe 同一节点、holder 仍存在（隐藏）
  await clickTestId('miniapp-dock-desktop')
  await waitFor(`document.querySelector('[data-testid="miniapp-desktop"]')`, 8_000, 'desktop from dock home')
  await sleep(600)
  const afterDockHome = await evaluate(`(() => {
    const panel = document.querySelector('[data-testid="miniapp-panel"]');
    const holder = document.querySelector('[data-testid="miniapp-frame-holder"]');
    const iframe = document.querySelector('[data-testid="miniapp-frame-holder"] iframe');
    return {
      showList: panel.getAttribute('data-show-list'),
      desktop: Boolean(document.querySelector('[data-testid="miniapp-desktop"]')),
      dock: Boolean(document.querySelector('[data-testid="miniapp-dock"]')),
      statuses: panel.getAttribute('data-instance-statuses'),
      holders: document.querySelectorAll('[data-testid="miniapp-frame-holder"]').length,
      holderDisplay: holder ? holder.style.display : null,
      sameIframe: Boolean(iframe && iframe === window.__auditIframe),
      framesSeen: window.__auditFrames ? window.__auditFrames.size : 0,
      selectedApp: document.querySelector('[data-testid="miniapp-app-item"][data-running="1"]')?.getAttribute('data-app-id') ?? '',
    };
  })()`)
  assert.equal(afterDockHome.showList, '1', '点 Dock 桌面入口回桌面（data-show-list=1）')
  assert.equal(afterDockHome.desktop, true, '桌面渲染')
  assert.equal(afterDockHome.dock, false, '桌面视图不渲染 Dock')
  assert.ok(afterDockHome.statuses.includes(':ready:'), `回桌面后实例仍 ready（未停止/未卸载：${afterDockHome.statuses}）`)
  assert.equal(afterDockHome.holders, 1, 'iframe holder 仍保留（仅隐藏）')
  assert.equal(afterDockHome.holderDisplay, 'none', '桌面视图下 holder 仅 display:none')
  assert.equal(afterDockHome.sameIframe, true, 'iframe 是同一 DOM 节点（未重建/未重载）')
  assert.equal(afterDockHome.framesSeen, 1, '整个过程中只创建过 1 个 iframe')
  assert.ok(afterDockHome.selectedApp, '桌面上运行中的应用带 data-running=1 标记')
  shotFiles.push(await screenshot('b2-desktop-from-dock-home'))

  // 桌面标题栏 toggle → 回运行视图，实例与 iframe 仍是同一节点
  await clickTestId('miniapp-toggle-list')
  await waitFor(`document.querySelector('[data-testid="miniapp-dock"]')`, 8_000, 'back to running view')
  await sleep(400)
  const backRunning = await evaluate(`(() => {
    const holder = document.querySelector('[data-testid="miniapp-frame-holder"]');
    const iframe = document.querySelector('[data-testid="miniapp-frame-holder"] iframe');
    return {
      showList: document.querySelector('[data-testid="miniapp-panel"]').getAttribute('data-show-list'),
      statuses: document.querySelector('[data-testid="miniapp-panel"]').getAttribute('data-instance-statuses'),
      sameIframe: Boolean(iframe && iframe === window.__auditIframe),
      framesSeen: window.__auditFrames ? window.__auditFrames.size : 0,
      holderDisplay: holder ? holder.style.display : null,
      toggleText: document.querySelector('[data-testid="miniapp-toggle-list"]')?.textContent ?? '',
    };
  })()`)
  assert.equal(backRunning.showList, '0', '返回运行视图 data-show-list=0')
  assert.ok(backRunning.statuses.includes(':ready:'), `返回后实例仍 ready（${backRunning.statuses}）`)
  assert.equal(backRunning.sameIframe, true, '切回运行视图 iframe 仍同一节点')
  assert.equal(backRunning.framesSeen, 1, '切回后仍只创建过 1 个 iframe（未重载）')
  assert.equal(backRunning.holderDisplay, 'block', 'holder 恢复展示')
  assert.ok(backRunning.toggleText.includes('桌面') || backRunning.toggleText.includes('Home') || backRunning.toggleText.includes('desktop'), `运行视图 toggle 文案指向桌面（${backRunning.toggleText}）`)

  // 标题栏 home 入口同样回桌面
  await clickTestId('miniapp-open-desktop')
  await waitFor(`document.querySelector('[data-testid="miniapp-desktop"]')`, 8_000, 'desktop from header home')
  assert.equal(await evaluate(`document.querySelector('[data-testid="miniapp-panel"]').getAttribute('data-show-list')`), '1', '标题栏桌面入口回桌面')
  assert.equal(await evaluate(`document.querySelector('[data-testid="miniapp-panel"]').getAttribute('data-instance-statuses').includes(':ready:')`), true, '标题栏桌面入口不停止实例')

  // 关闭面板再打开（有运行实例）：仍默认落桌面，实例仍运行/iframe 同一节点
  await clickTestId('miniapp-panel-close')
  await waitFor(`document.querySelector('[data-testid="miniapp-panel"][data-open="0"]')`, 4_000, 'panel closed')
  await waitFor(`document.querySelector('[data-testid="miniapp-launcher"]')`, 4_000, 'launcher visible after close')
  await clickTestId('miniapp-launcher')
  await waitFor(`document.querySelector('[data-testid="miniapp-panel"][data-open="1"]')`, 6_000, 'panel reopened')
  await waitFor(`document.querySelector('[data-testid="miniapp-desktop"]')`, 8_000, 'desktop default after reopen with running instance')
  const reopenState = await evaluate(`(() => {
    const panel = document.querySelector('[data-testid="miniapp-panel"]');
    const iframe = document.querySelector('[data-testid="miniapp-frame-holder"] iframe');
    return {
      showList: panel.getAttribute('data-show-list'),
      statuses: panel.getAttribute('data-instance-statuses'),
      sameIframe: Boolean(iframe && iframe === window.__auditIframe),
      framesSeen: window.__auditFrames ? window.__auditFrames.size : 0,
    };
  })()`)
  assert.equal(reopenState.showList, '1', '关闭再打开（有运行实例）仍默认桌面')
  assert.ok(reopenState.statuses.includes(':ready:'), `关闭重开后实例仍运行（${reopenState.statuses}）`)
  assert.equal(reopenState.sameIframe, true, '关闭重开 iframe 仍同一节点（保活）')
  assert.equal(reopenState.framesSeen, 1, '关闭重开不重建 iframe')
  shotFiles.push(await screenshot('b3-reopen-defaults-desktop'))
  console.log('OK B: Dock/标题栏桌面入口随时可达、默认落桌面、实例保持运行、iframe 同一节点未重载')

  // -----------------------------------------------------------------------
  // C) 应用菜单不被裁剪（窄面板 320 + 8 个应用；左列/右列/底部行）
  //     先通过真实 IndexedDB 写入 8 个应用记录并刷新（等价导入后的桌面）
  // -----------------------------------------------------------------------
  // 先清掉运行中实例（刷新会 reset 内存实例但保留 IDB 记录；避免 beforeunload 弹窗用 close 面板后 reload）
  await evaluate(`(async () => {
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('fde2e-miniapp', 2);
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains('apps')) req.result.createObjectStore('apps', { keyPath: 'id' }); };
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result; const tx = db.transaction('apps', 'readwrite'); const st = tx.objectStore('apps');
        const now = Date.now();
        for (let i = 0; i < 8; i += 1) {
          const html = '<!doctype html><html><body><h1>Audit App ' + i + '</h1></body></html>';
          st.put({ id: 'html-auditapp' + i, name: 'Audit App ' + i, html, injectedHtml: html, originalHash: 'audit-h' + i, injectedHash: 'audit-ih' + i, runtimeVersion: 7, originalBytes: html.length, createdAt: now + i, updatedAt: now + i });
        }
        tx.oncomplete = () => { db.close(); resolve(true); };
        tx.onerror = () => reject(tx.error);
      };
    });
    return true;
  })()`)
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => { window.addEventListener('beforeunload', (e) => { e.stopImmediatePropagation(); }, true); })()`,
  })
  await send('Page.reload')
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel after seed reload')
  await waitFor(`document.querySelector('[data-testid="miniapp-launcher"]')`, 20_000, 'launcher after seed reload')
  await clickTestId('miniapp-launcher')
  await waitFor(`document.querySelector('[data-testid="miniapp-panel"][data-open="1"]')`, 8_000, 'panel open after seed')
  await waitFor(`document.querySelectorAll('[data-testid="miniapp-app-item"]').length >= 8`, 10_000, '8 seeded apps on desktop')
  await sleep(400)

  // 缩窄面板到最小 320（拖拽 resizer 向右）
  const resizer = await evaluate(`(() => { const el = document.querySelector('[data-testid="miniapp-panel-resizer"]'); const r = el.getBoundingClientRect(); return { x: Math.round(r.right - 1), y: Math.round(r.top + r.height / 2) }; })()`)
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: resizer.x, y: resizer.y, button: 'left', clickCount: 1 })
  for (let step = 1; step <= 6; step += 1) {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: resizer.x + Math.round((600 * step) / 6), y: resizer.y, button: 'left', buttons: 1 })
    await sleep(25)
  }
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: resizer.x + 600, y: resizer.y, button: 'left', clickCount: 1 })
  await sleep(500)
  const narrowWidth = await evaluate(`Math.round(document.querySelector('[data-testid="miniapp-panel"]').getBoundingClientRect().width)`)
  assert.ok(narrowWidth <= 322, `面板缩窄到 320（实际 ${narrowWidth}）`)

  const menuProbe = async (appIndex, label) => {
    await evaluate(`(() => { const t = document.querySelectorAll('[data-testid="miniapp-app-menu-trigger"]')[${appIndex}]; if (!t) return false; t.click(); return true; })()`)
    await waitFor(`document.querySelector('[data-testid="miniapp-app-menu"]')`, 4_000, `menu open ${label}`)
    await sleep(250)
    const m = await evaluate(`(() => {
      const menu = document.querySelector('[data-testid="miniapp-app-menu"]');
      if (!menu) return null;
      const r = menu.getBoundingClientRect();
      const style = getComputedStyle(menu);
      return {
        left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom),
        vw: window.innerWidth, vh: window.innerHeight,
        parentTag: menu.parentElement ? menu.parentElement.tagName : '',
        inDesktop: Boolean(menu.closest('[data-testid="miniapp-desktop"]')),
        inScrollArea: (() => { let p = menu.parentElement; while (p && p !== document.body) { const cs = getComputedStyle(p); if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible') return true; p = p.parentElement; } return false; })(),
        position: style.position,
        items: [...menu.querySelectorAll('[role="menuitem"]')].map((el) => el.getAttribute('data-testid')),
        within: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight,
      };
    })()`)
    assert.ok(m, `菜单存在 ${label}`)
    assert.equal(m.parentTag, 'BODY', `菜单 portal 到 body（${m.parentTag}）`)
    assert.equal(m.inDesktop, false, `菜单不在桌面滚动容器内（避免裁剪）`)
    assert.equal(m.inScrollArea, false, `菜单无 overflow 祖先裁剪（${label}）`)
    assert.equal(m.position, 'fixed', `菜单 position: fixed（${m.position}）`)
    assert.equal(m.within, true, `菜单 ${label} 完全在视口内（rect=${JSON.stringify(m)}）`)
    assert.ok(m.items.includes('miniapp-edit-icon-button') && m.items.includes('miniapp-edit-button') && m.items.includes('miniapp-delete-button'), `菜单项齐全（${m.items}）`)
    return m
  }
  const itemCount = await evaluate(`document.querySelectorAll('[data-testid="miniapp-app-item"]').length`)
  // 左列第一个（i=0）、右列（每行最后一个，根据实际列数取）、最后一行（底部行）
  const gridInfo = await evaluate(`(() => {
    const items = [...document.querySelectorAll('[data-testid="miniapp-app-item"]')];
    const rects = items.map((el) => { const r = el.getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) }; });
    const cols = rects.filter((r) => Math.abs(r.top - rects[0].top) <= 2).length;
    return { count: rects.length, cols, rects };
  })()`)
  assert.ok(gridInfo.count >= 8 && gridInfo.cols >= 2, `至少 8 个应用网格（count=${gridInfo.count}, cols=${gridInfo.cols}）`)
  const leftCol = 0
  const rightCol = gridInfo.cols - 1
  const bottomRow = gridInfo.cols * (Math.ceil(gridInfo.count / gridInfo.cols) - 1)
  const targets = [
    { index: leftCol, label: '左列' },
    { index: rightCol, label: '右列' },
    { index: bottomRow, label: '底部行最左' },
    { index: Math.min(gridInfo.count - 1, bottomRow + rightCol), label: '底部行最右' },
  ]
  for (const t of targets) {
    const m = await menuProbe(t.index, t.label)
    shotFiles.push(await screenshot(`c-menu-${t.label}-app${t.index}`))
    // 点击外部关闭
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 60, y: 500, button: 'left', clickCount: 1 })
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 60, y: 500, button: 'left', clickCount: 1 })
    await sleep(200)
    assert.equal(await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-app-menu"]'))`), false, `点外部关闭菜单（${t.label}）`)
    console.log(`OK C-menu ${t.label}: rect=(${m.left},${m.top},${m.right},${m.bottom}) viewport=${m.vw}x${m.vh}`)
  }

  // 键盘：打开菜单聚焦第一项，ArrowDown 移到第二项，Esc 关闭并把焦点还给触发按钮
  await evaluate(`document.querySelectorAll('[data-testid="miniapp-app-menu-trigger"]')[${leftCol}].focus()`)
  await clickTestId('miniapp-app-menu-trigger', leftCol)
  await waitFor(`document.querySelector('[data-testid="miniapp-app-menu"]')`, 4_000, 'menu open keyboard')
  await sleep(250)
  const focusedFirst = await evaluate(`document.activeElement?.getAttribute('data-testid') || ''`)
  assert.equal(focusedFirst, 'miniapp-edit-icon-button', `打开菜单自动聚焦第一项（${focusedFirst}）`)
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 })
  await sleep(120)
  const focusedSecond = await evaluate(`document.activeElement?.getAttribute('data-testid') || ''`)
  assert.equal(focusedSecond, 'miniapp-edit-button', `ArrowDown 聚焦第二项（${focusedSecond}）`)
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await waitFor(`!document.querySelector('[data-testid="miniapp-app-menu"]')`, 4_000, 'menu closed by Escape')
  await sleep(150)
  const focusedAfterEsc = await evaluate(`document.activeElement?.getAttribute('data-testid') || ''`)
  assert.equal(focusedAfterEsc, 'miniapp-app-menu-trigger', `Esc 关闭后焦点回到触发按钮（${focusedAfterEsc}）`)
  console.log('OK C-menu 键盘：首项聚焦 / ArrowDown / Esc 关闭并还焦点')

  // -----------------------------------------------------------------------
  // D) IconDesigner 可达：窄面板菜单「编辑图标」→ 弹层在视口内、预览非空、取消关闭
  // -----------------------------------------------------------------------
  await clickTestId('miniapp-app-menu-trigger', leftCol)
  await waitFor(`document.querySelector('[data-testid="miniapp-app-menu"]')`, 4_000, 'menu open for designer')
  await clickTestId('miniapp-edit-icon-button')
  await waitFor(`document.querySelector('[data-testid="icon-designer-preview"]')`, 8_000, 'icon designer open')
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
      return { hash, nonEmpty };
    })()`)
    if (previewPixels && previewPixels.hash && previewPixels.nonEmpty > 1000) break
  }
  assert.ok(previewPixels && previewPixels.hash, `IconDesigner 预览已渲染（${JSON.stringify(previewPixels)}）`)
  assert.ok(previewPixels.nonEmpty > 1000, `IconDesigner 预览 canvas 非空（${previewPixels.nonEmpty}）`)
  const designerState = await evaluate(`(() => {
    const dialog = document.querySelector('[role="dialog"][aria-modal="true"]');
    const dr = dialog ? dialog.getBoundingClientRect() : null;
    return {
      hasDialog: Boolean(dialog),
      withinViewport: Boolean(dr && dr.left >= 0 && dr.top >= 0 && dr.right <= window.innerWidth && dr.bottom <= window.innerHeight),
      save: Boolean(document.querySelector('[data-testid="icon-designer-save"]')),
      cancel: Boolean(document.querySelector('[data-testid="icon-designer-cancel"]')),
      dialogRect: dr ? { left: Math.round(dr.left), top: Math.round(dr.top), right: Math.round(dr.right), bottom: Math.round(dr.bottom) } : null,
      vh: window.innerHeight,
    };
  })()`)
  assert.equal(designerState.hasDialog, true, 'IconDesigner 弹层存在')
  assert.equal(designerState.withinViewport, true, `IconDesigner 弹层在视口内（${JSON.stringify(designerState)}）`)
  assert.equal(designerState.save, true, '保存按钮存在')
  assert.equal(designerState.cancel, true, '取消按钮存在')
  shotFiles.push(await screenshot('d-icon-designer-narrow'))
  await clickTestId('icon-designer-cancel')
  await waitFor(`!document.querySelector('[data-testid="icon-designer-preview"]')`, 4_000, 'designer closed')
  console.log('OK D: 窄面板 IconDesigner 可达、弹层在视口内、预览非空')

  // -----------------------------------------------------------------------
  // E) 移动端 390×844 / 平板 768×1024：入口可见可点、面板全屏、桌面默认、菜单完整在视口内、Dock 桌面入口
  // -----------------------------------------------------------------------
  for (const vp of [
    { width: 390, height: 844, name: '390x844-mobile', mobile: true },
    { width: 768, height: 1024, name: '768x1024-tablet', mobile: false },
  ]) {
    await send('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: vp.mobile ? 2 : 1, mobile: vp.mobile })
    await sleep(500)
    // 面板关闭以检查入口（移动端无 panel-close，用「返回会话」）
    if (await evaluate(`document.querySelector('[data-testid="miniapp-panel"]')?.getAttribute('data-open') === '1'`)) {
      const closedBy = await evaluate(`(() => {
        const btn = document.querySelector('[data-testid="miniapp-panel-close"]') || document.querySelector('[data-testid="miniapp-back-to-chat"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`)
      assert.ok(closedBy, `${vp.name} 可关闭面板回到聊天`)
      await waitFor(`document.querySelector('[data-testid="miniapp-panel"][data-open="0"]')`, 4_000, `panel closed ${vp.name}`)
      await sleep(300)
    }
    await waitFor(`document.querySelector('[data-testid="miniapp-launcher"]')`, 6_000, `launcher ${vp.name}`)
    const launcher = await evaluate(`(() => {
      const el = document.querySelector('[data-testid="miniapp-launcher"]');
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        w: Math.round(r.width), h: Math.round(r.height),
        inView: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight,
        hit: Boolean(hit && hit.closest('[data-testid="miniapp-launcher"]')),
      };
    })()`)
    assert.ok(launcher.w >= 34 && launcher.h >= 34, `${vp.name} 入口按钮尺寸可见（${JSON.stringify(launcher)}）`)
    assert.equal(launcher.inView, true, `${vp.name} 入口在视口内`)
    assert.equal(launcher.hit, true, `${vp.name} 入口中心可点击命中`)
    await clickTestId('miniapp-launcher')
    await waitFor(`document.querySelector('[data-testid="miniapp-panel"][data-open="1"]')`, 8_000, `panel ${vp.name}`)
    await waitFor(`document.querySelector('[data-testid="miniapp-desktop"]')`, 8_000, `desktop default ${vp.name}`)
    await sleep(500)
    const state = await evaluate(`(() => {
      const panel = document.querySelector('[data-testid="miniapp-panel"]');
      const pr = panel.getBoundingClientRect();
      const desktop = document.querySelector('[data-testid="miniapp-desktop"]');
      const dr = desktop ? desktop.getBoundingClientRect() : null;
      const presets = [...document.querySelectorAll('[data-testid^="miniapp-preset-"]')];
      return {
        mobile: panel.getAttribute('data-mobile'),
        panelRect: { left: Math.round(pr.left), top: Math.round(pr.top), width: Math.round(pr.width), height: Math.round(pr.height) },
        innerW: window.innerWidth,
        desktopVisible: Boolean(dr && dr.width > 0 && dr.height > 0),
        desktopHeight: dr ? Math.round(dr.height) : 0,
        presets: presets.length,
        iconsVisible: [...document.querySelectorAll('[data-testid="miniapp-desktop"] [data-testid="miniapp-app-icon"]')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).length,
      };
    })()`)
    assert.equal(state.desktopVisible, true, `${vp.name} 桌面可见`)
    assert.equal(state.presets, 7, `${vp.name} 7 预设`)
    assert.ok(state.iconsVisible >= 7, `${vp.name} 桌面图标可见（${state.iconsVisible}）`)
    if (vp.mobile) {
      assert.equal(state.mobile, '1', `${vp.name} data-mobile=1`)
      assert.equal(state.panelRect.width, state.innerW, `${vp.name} 移动端面板全宽（${state.panelRect.width} vs ${state.innerW}）`)
      assert.ok(state.panelRect.height >= vp.height - 2, `${vp.name} 移动端面板全屏高（${state.panelRect.height} vs ${vp.height}）`)
      assert.ok(state.desktopHeight > vp.height * 0.5, `${vp.name} 全屏桌面占主体高度（${state.desktopHeight}）`)
    } else {
      // 平板 768×1024 属中屏断点：右侧面板（非移动端全屏 Shell），须完整在视口内且桌面可用
      assert.equal(state.mobile, '0', `${vp.name} 平板非移动全屏（data-mobile=0）`)
      assert.ok(state.panelRect.width >= 320 && state.panelRect.width <= Math.round(state.innerW * 0.8) + 1, `${vp.name} 平板面板宽在 [320, 80%] 内（${state.panelRect.width}）`)
      assert.ok(state.panelRect.left >= 0 && state.panelRect.left + state.panelRect.width <= state.innerW + 1, `${vp.name} 平板面板完整在视口内（left=${state.panelRect.left}, width=${state.panelRect.width}, vw=${state.innerW}）`)
      assert.ok(state.panelRect.height >= vp.height - 2, `${vp.name} 平板面板全高（${state.panelRect.height} vs ${vp.height}）`)
      assert.ok(state.desktopHeight > vp.height * 0.4, `${vp.name} 平板桌面占主体高度（${state.desktopHeight}）`)
    }
    shotFiles.push(await screenshot(`e-${vp.name}-desktop`))

    // 移动/平板桌面应用菜单：打开菜单完整落在视口内（若 8 应用已加载）
    if (await evaluate(`document.querySelectorAll('[data-testid="miniapp-app-menu-trigger"]').length >= 2`)) {
      // 滚到底部行，点最后一个应用的菜单
      await evaluate(`(() => { const trigs = document.querySelectorAll('[data-testid="miniapp-app-menu-trigger"]'); trigs[trigs.length - 1].scrollIntoView({ block: 'center' }); })()`)
      await sleep(300)
      const idx = await evaluate(`document.querySelectorAll('[data-testid="miniapp-app-menu-trigger"]').length - 1`)
      await clickTestId('miniapp-app-menu-trigger', idx)
      await waitFor(`document.querySelector('[data-testid="miniapp-app-menu"]')`, 4_000, `app menu ${vp.name}`)
      await sleep(250)
      const mobileMenu = await evaluate(`(() => {
        const menu = document.querySelector('[data-testid="miniapp-app-menu"]');
        const r = menu.getBoundingClientRect();
        return { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), vw: window.innerWidth, vh: window.innerHeight, parent: menu.parentElement?.tagName, within: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight, inDesktop: Boolean(menu.closest('[data-testid="miniapp-desktop"]')) };
      })()`)
      assert.equal(mobileMenu.parent, 'BODY', `${vp.name} 菜单 portal 到 body`)
      assert.equal(mobileMenu.inDesktop, false, `${vp.name} 菜单不在滚动容器内`)
      assert.equal(mobileMenu.within, true, `${vp.name} 菜单完整落在视口内（${JSON.stringify(mobileMenu)}）`)
      shotFiles.push(await screenshot(`e-${vp.name}-app-menu`))
      // 外部关闭
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 5, y: 5, button: 'left', clickCount: 1 })
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 5, y: 5, button: 'left', clickCount: 1 })
      await sleep(200)
      assert.equal(await evaluate(`Boolean(document.querySelector('[data-testid="miniapp-app-menu"]'))`), false, `${vp.name} 点外部关闭菜单`)
    }

    // 运行一个预设进入实例视图，验证 Dock 桌面入口在移动端可见且能回桌面
    await clickSelector('[data-testid="miniapp-preset-dice-3d"] button')
    await waitFor(`document.querySelector('[data-testid="miniapp-dock"]')`, 12_000, `dock ${vp.name}`)
    await sleep(400)
    const dockState = await evaluate(`(() => {
      const home = document.querySelector('[data-testid="miniapp-dock-desktop"]');
      const hr = home ? home.getBoundingClientRect() : null;
      const toggle = document.querySelector('[data-testid="miniapp-toggle-list"]');
      return {
        dockHomeVisible: Boolean(hr && hr.width > 0 && hr.height > 0),
        dockHomeInView: Boolean(hr && hr.left >= 0 && hr.top >= 0 && hr.right <= window.innerWidth && hr.bottom <= window.innerHeight),
        toggleText: toggle ? toggle.textContent : '',
        toggleVisible: Boolean(toggle && toggle.getBoundingClientRect().width > 0),
      };
    })()`)
    assert.equal(dockState.dockHomeVisible, true, `${vp.name} Dock 桌面入口可见`)
    assert.equal(dockState.dockHomeInView, true, `${vp.name} Dock 桌面入口在视口内`)
    assert.equal(dockState.toggleVisible, true, `${vp.name} 标题栏切换按钮可见`)
    assert.ok(dockState.toggleText.includes('桌面') || dockState.toggleText.includes('Home') || dockState.toggleText.includes('desktop'), `${vp.name} 实例视图切换文案指向桌面（${dockState.toggleText}）`)
    shotFiles.push(await screenshot(`e-${vp.name}-instance-dock`))
    await clickTestId('miniapp-dock-desktop')
    await waitFor(`document.querySelector('[data-testid="miniapp-desktop"]')`, 8_000, `desktop from dock home ${vp.name}`)
    assert.equal(await evaluate(`document.querySelector('[data-testid="miniapp-panel"]').getAttribute('data-show-list')`), '1', `${vp.name} Dock 桌面入口回桌面`)
    console.log(`OK E ${vp.name}: 入口可见可点 + 全屏桌面默认 + 菜单在视口内 + Dock 桌面入口回桌面`)
    // 关面板，避免影响下一档入口检查
    if (vp.mobile) {
      await clickTestId('miniapp-back-to-chat')
    } else {
      await clickTestId('miniapp-panel-close')
    }
    await sleep(300)
  }

  const fatal = pageErrors.filter(
    (text) => !/mock: not found|Failed to load resource|404|401|Not Found|favicon|net::ERR_/.test(text)
  )
  assert.deepEqual(fatal, [], `页面不应出现未预期错误: ${fatal.join(' | ')}`)
  console.log('OK: 小程序桌面审计探针通过（默认桌面/入口可达/菜单不裁剪/键盘可达/移动端与平板/IconDesigner）')
  console.log('screenshots:', shotFiles.join(', '))
} catch (error) {
  console.error('PROBE FAIL:', error)
  try {
    const diag = await evaluate(`(() => ({
      panelOpen: document.querySelector('[data-testid="miniapp-panel"]')?.getAttribute('data-open'),
      showList: document.querySelector('[data-testid="miniapp-panel"]')?.getAttribute('data-show-list'),
      desktop: Boolean(document.querySelector('[data-testid="miniapp-desktop"]')),
      menu: (() => { const m = document.querySelector('[data-testid="miniapp-app-menu"]'); if (!m) return null; const r = m.getBoundingClientRect(); return { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), vw: innerWidth, vh: innerHeight, parent: m.parentElement?.tagName }; })(),
      bodyText: document.body.textContent.slice(0, 300),
    }))()`)
    console.error('DIAG:', JSON.stringify(diag))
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
