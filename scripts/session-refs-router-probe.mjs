/**
 * chat-session-refs-router 统一探针（Node 纯函数 + 真实 Chrome CDP 全矩阵）：
 *   node scripts/session-refs-router-probe.mjs
 *
 * Node 段（tsc 编译 router.ts/viewTransition.ts 后导入；无浏览器）：
 *  A) parseRoute/buildRoute 往返：`#/`、`#/s/<id>`、`?panel=trade&role&tab=`、
 *     `#/add?u=` 原样保留、未知 hash 归一、role/tab 非法回退、编码 id；
 *  B) withViewTransition：stub document.startViewTransition 断言调用/flushSync/flush 语义、
 *     prefers-reduced-motion 跳过、无特性降级、App 未挂载不触发、单在途过渡忽略并发；
 *  C) 源码静态断言：router/navigation/viewTransition 接线（App.tsx installAppRouting、kernel initializeRoute、
 *     store selectSession/newChat 包过渡、tradeUiState/mobileSiderState 过渡、TradePanel trade-open-sider、
 *     Sider 抽屉 portal body、CSS 过渡与 reduced-motion、view-transition-name 容器、iframe 层排除）。
 *
 * Chrome 段（构建 dist + mock API + 真实 CDP 输入）：
 *  1) 双击重命名（真实鼠标）→ Enter 持久化；右键菜单 → 复制引用 → 粘贴渲染芯片 → 点击跳转；
 *  2) 路由：`#/` 会话 A→B 点击 hash 变化 + 后退回到 A；`#/s/S2` 深链刷新还原；`#/add?u=alice` 原样保留；
 *     未知 hash 归一 `#/`；不存在会话回退 + toast；
 *  3) 交易面板导航修复：1000×900 与 390×844 打开交易 → 面板内「打开边栏」(trade-open-sider) → 抽屉
 *     (z-index 高于面板, elementFromPoint 命中会话项) → 点另一条会话 → 交易关闭 + 切会话 + hash 更新；
 *     同一会话再点也关闭；桌面 1440 侧栏可点保持；
 *  4) View Transitions：包一层 document.startViewTransition 计数，切会话/开交易计数 >0；
 *     Emulation.setEmulatedMedia prefers-reduced-motion: reduce → 计数 0 且视图正确切换；
 *     运行中小程序 iframe 跨过渡同一节点（ready/tick 不断）。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const readSrc = (file) => readFileSync(path.join(root, file), 'utf8')
const tmpRoot = path.join(root, 'tmp', 'session-refs-router-probe')
rmSync(tmpRoot, { recursive: true, force: true })
mkdirSync(tmpRoot, { recursive: true })

// ---------------------------------------------------------------------------
// 0. Node 段：编译 router.ts / viewTransition.ts 并以 ESM 导入
// ---------------------------------------------------------------------------
const nodeOut = path.join(tmpRoot, 'node-build')
mkdirSync(nodeOut, { recursive: true })
execFileSync(
  path.join(root, 'node_modules', '.bin', 'tsc'),
  [
    '--ignoreConfig',
    path.join(root, 'src/env.d.ts'),
    path.join(root, 'src/app/router.ts'),
    path.join(root, 'src/app/viewTransition.ts'),
    '--outDir',
    nodeOut,
    '--rootDir',
    path.join(root, 'src'),
    '--module',
    'NodeNext',
    '--moduleResolution',
    'NodeNext',
    '--target',
    'ESNext',
    '--skipLibCheck',
    '--lib',
    'DOM,DOM.Iterable,ESNext',
  ],
  { cwd: root, stdio: 'inherit' }
)
const router = await import(pathToFileURL(path.join(nodeOut, 'app', 'router.js')).href)
const vt = await import(pathToFileURL(path.join(nodeOut, 'app', 'viewTransition.js')).href)
const { parseRoute, buildRoute, canonicalHash, navigate, normalizeHash, installRouteListener } = router
const {
  withViewTransition,
  supportsViewTransition,
  runWithoutViewTransition,
  __resetViewTransitionForTests,
} = vt

let passed = 0
const checkQueue = []
const check = (name, fn) => {
  checkQueue.push({ name, fn })
}
const runChecks = async () => {
  for (const { name, fn } of checkQueue) {
    const result = fn()
    if (result && typeof result.then === 'function') {
      await result
    }
    passed += 1
    console.log(`PASS ${name}`)
  }
}

// ---- A) 路由解析/构建 ----
check('parseRoute: 默认与 home', () => {
  assert.deepEqual(parseRoute(''), { kind: 'home', trade: null })
  assert.deepEqual(parseRoute('#'), { kind: 'home', trade: null })
  assert.deepEqual(parseRoute('#/'), { kind: 'home', trade: null })
  assert.equal(parseRoute('#/').unknown, undefined)
})

check('parseRoute: 会话 route', () => {
  assert.deepEqual(parseRoute('#/s/abc-123'), {
    kind: 'session',
    sessionId: 'abc-123',
    trade: null,
  })
  // UUID 与编码
  const uuid = '11111111-2222-4333-8444-555555555555'
  assert.equal(parseRoute(`#/s/${uuid}`).sessionId, uuid)
  assert.equal(parseRoute('#/s/a%20b').sessionId, 'a b')
  // 空 id 或子路径 → 未知归一 home
  assert.equal(parseRoute('#/s/').kind, 'home')
  assert.equal(parseRoute('#/s/').unknown, true)
  assert.equal(parseRoute('#/s/x/y').kind, 'home')
  assert.equal(parseRoute('#/s/x/y').unknown, true)
})

check('parseRoute: 交易面板查询（panel/role/tab）', () => {
  assert.deepEqual(parseRoute('#/?panel=trade&role=buyer&tab=orders'), {
    kind: 'home',
    trade: { role: 'buyer', tab: 'orders', hasTab: true },
  })
  assert.deepEqual(parseRoute('#/s/s1?panel=trade&role=seller&tab=subscriptions'), {
    kind: 'session',
    sessionId: 's1',
    trade: { role: 'seller', tab: 'subscriptions', hasTab: true },
  })
  // 仅 panel=trade → 默认 buyer / 无 tab
  assert.deepEqual(parseRoute('#/s/s1?panel=trade'), {
    kind: 'session',
    sessionId: 's1',
    trade: { role: 'buyer', tab: '', hasTab: false },
  })
  // role 非法 → buyer；tab 非法原样交 UI 回退默认；非 panel=trade 忽略
  assert.deepEqual(parseRoute('#/s/s1?panel=trade&role=admin&tab=zzz'), {
    kind: 'session',
    sessionId: 's1',
    trade: { role: 'buyer', tab: 'zzz', hasTab: true },
  })
  assert.equal(parseRoute('#/s/s1?panel=settings').trade, null)
  assert.equal(parseRoute('#/s/s1?role=seller').trade, null)
})

check('parseRoute: #/add 账号链接原样保留', () => {
  const add = parseRoute('#/add?u=alice')
  assert.equal(add.kind, 'add')
  assert.equal(add.username, 'alice')
  assert.equal(add.raw, '#/add?u=alice')
  assert.equal(buildRoute(add), '#/add?u=alice', 'buildRoute 往返不改写')
  assert.equal(parseRoute('#/add').kind, 'add')
  assert.equal(parseRoute('#/add').username, null)
  assert.equal(buildRoute(parseRoute('#/add?u=a%40b')), '#/add?u=a%40b')
})

check('parseRoute: 未知 hash 归一 home + unknown', () => {
  for (const raw of ['#/nope', '#/sfoo', '#/add/x', '#/session/1']) {
    const r = parseRoute(raw)
    assert.equal(r.kind, 'home', raw)
    assert.equal(r.unknown, true, raw)
    assert.equal(buildRoute(r), '#/', raw)
  }
})

check('buildRoute/parseRoute 往返', () => {
  const cases = [
    { kind: 'session', sessionId: 'abc-123', trade: null },
    { kind: 'session', sessionId: 'abc-123', trade: { role: 'buyer', tab: 'products', hasTab: true } },
    {
      kind: 'session',
      sessionId: 'abc-123',
      trade: { role: 'seller', tab: 'orders', hasTab: true },
    },
    { kind: 'home', trade: null },
    { kind: 'home', trade: { role: 'buyer', tab: '', hasTab: false } },
    { kind: 'home', trade: { role: 'seller', tab: 'ledger', hasTab: true } },
  ]
  for (const route of cases) {
    const hash = buildRoute(route)
    assert.ok(hash.startsWith('#/'), hash)
    assert.deepEqual(parseRoute(hash), route, `round-trip ${hash}`)
    assert.equal(canonicalHash(route), hash)
  }
  // 编码 id 往返（含斜杠/空格必须被编码，不破坏结构）
  const encoded = buildRoute({ kind: 'session', sessionId: 'a/b c', trade: null })
  assert.equal(parseRoute(encoded).sessionId, 'a/b c')
})

check('navigate/normalizeHash 只改 hash 并保持 search/path', () => {
  // 用最小 window/history stub
  const prevWindow = globalThis.window
  const calls = []
  globalThis.window = {
    location: { pathname: '/', search: '?code=x&state=y', hash: '#/add?u=alice' },
    history: {
      state: null,
      pushState(_s, _t, url) {
        calls.push(['push', url])
        const i = url.indexOf('#')
        globalThis.window.location.hash = url.slice(i)
      },
      replaceState(_s, _t, url) {
        calls.push(['replace', url])
        const i = url.indexOf('#')
        globalThis.window.location.hash = url.slice(i)
      },
    },
  }
  try {
    navigate({ kind: 'session', sessionId: 's1', trade: null })
    assert.deepEqual(calls.at(-1), ['push', '/?code=x&state=y#/s/s1'], 'push 保留 search')
    navigate({ kind: 'home', trade: null }, { replace: true })
    assert.deepEqual(calls.at(-1), ['replace', '/?code=x&state=y#/'], 'replace 保留 search')
    normalizeHash({ kind: 'session', sessionId: 's2', trade: null })
    assert.deepEqual(calls.at(-1), ['replace', '/?code=x&state=y#/s/s2'])
  } finally {
    globalThis.window = prevWindow
  }
})

// ---- B) View Transitions ----
const makeFakeDoc = (opts = {}) => {
  const transitions = []
  const flushCalls = []
  const doc = {
    querySelector(sel) {
      if (sel === '[data-boot-app="1"]') {
        return opts.mounted === false ? null : {}
      }
      return null
    },
    startViewTransition(cb) {
      const rec = { skipped: false, cb, flushed: false }
      transitions.push(rec)
      let resolveFinished
      const finished = new Promise((r) => (resolveFinished = r))
      rec.resolve = resolveFinished
      // 浏览器会在下一帧调用 update callback；这里同步调用便于断言
      cb()
      rec.flushed = true
      return {
        finished,
        ready: Promise.resolve(),
        updateCallbackDone: Promise.resolve(),
        skipTransition() {
          rec.skipped = true
        },
      }
    },
  }
  return { doc, transitions, flushCalls }
}

check('withViewTransition: 无 document 时直接 update（Node 安全）', () => {
  let ran = 0
  withViewTransition(() => {
    ran += 1
  })
  assert.equal(ran, 1)
})

check('withViewTransition: 特性可用 → startViewTransition 调用 + flushSync 更新 + finished 后释放', async () => {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const { doc, transitions } = makeFakeDoc()
  globalThis.document = doc
  globalThis.window = { matchMedia: () => ({ matches: false }) }
  __resetViewTransitionForTests()
  try {
    assert.equal(supportsViewTransition(), true, '挂载+fake startViewTransition+非 reduced-motion 应支持')
    let count = 0
    const p = withViewTransition(() => {
      count += 1
    })
    assert.equal(transitions.length, 1, '发起一次过渡')
    assert.equal(count, 1, '回调同步 flushSync 内执行')
    assert.equal(transitions[0].flushed, true)
    // 在途期间再次调用 → 不发起新过渡，直接 update
    withViewTransition(() => {
      count += 1
    })
    assert.equal(transitions.length, 1, '单在途过渡：并发调用不发起第二个')
    assert.equal(count, 2)
    transitions[0].resolve()
    await p
    // 释放后可再次发起
    const p2 = withViewTransition(() => {
      count += 1
    })
    assert.equal(transitions.length, 2, 'finished 后可再次发起')
    assert.equal(count, 3)
    transitions[1].resolve()
    await p2
  } finally {
    globalThis.document = prevDoc
    globalThis.window = prevWin
    __resetViewTransitionForTests()
  }
})

check('withViewTransition: prefers-reduced-motion 跳过 + 无特性降级 + 未挂载跳过 + skip 选项', async () => {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  try {
    __resetViewTransitionForTests()
    // reduced-motion
    let doc = makeFakeDoc()
    globalThis.document = doc.doc
    globalThis.window = { matchMedia: (q) => ({ matches: q.includes('prefers-reduced-motion') }) }
    assert.equal(supportsViewTransition(), false)
    let n = 0
    await withViewTransition(() => {
      n += 1
    })
    assert.equal(doc.transitions.length, 0, 'reduced-motion 不发起过渡')
    assert.equal(n, 1, '仍执行更新')

    // 未挂载（无 data-boot-app）
    doc = makeFakeDoc({ mounted: false })
    globalThis.document = doc.doc
    globalThis.window = { matchMedia: () => ({ matches: false }) }
    __resetViewTransitionForTests()
    assert.equal(supportsViewTransition(), false)
    await withViewTransition(() => {
      n += 1
    })
    assert.equal(doc.transitions.length, 0, '未挂载不发起过渡')
    assert.equal(n, 2)

    // 无特性（老浏览器）
    const prevDoc2 = globalThis.document
    globalThis.document = { querySelector: () => ({}) }
    __resetViewTransitionForTests()
    assert.equal(supportsViewTransition(), false)
    await withViewTransition(() => {
      n += 1
    })
    assert.equal(n, 3, '无特性直接 update')
    globalThis.document = prevDoc2

    // skip 选项
    doc = makeFakeDoc()
    globalThis.document = doc.doc
    __resetViewTransitionForTests()
    await withViewTransition(() => {
      n += 1
    }, { skip: true })
    assert.equal(doc.transitions.length, 0, 'skip:true 不发起过渡')
    assert.equal(n, 4)

    // runWithoutViewTransition 悬置
    __resetViewTransitionForTests()
    runWithoutViewTransition(() => {
      withViewTransition(() => {
        n += 1
      })
    })
    assert.equal(doc.transitions.length, 0, '悬置期间不发起过渡')

    // 过渡回调内嵌套调用不发起第二个
    __resetViewTransitionForTests()
    const pNested = withViewTransition(() => {
      n += 1
      withViewTransition(() => {
        n += 1
      })
    })
    assert.equal(doc.transitions.length, 1, '过渡回调内嵌套调用直接 update')
    assert.equal(n, 7)
    doc.transitions[0].resolve()
    await pNested
  } finally {
    globalThis.document = prevDoc
    globalThis.window = prevWin
    __resetViewTransitionForTests()
  }
})

// ---- C) 源码静态断言 ----
check('静态：路由/过渡接线', () => {
  const app = readSrc('src/app/App.tsx')
  const kernel = readSrc('src/kernel.tsx')
  const store = readSrc('src/services/chat/store.ts')
  const tradeUi = readSrc('src/components/trade/tradeUiState.ts')
  const siderState = readSrc('src/components/sider/mobileSiderState.ts')
  const tradePanel = readSrc('src/components/trade/TradePanel.tsx')
  const sider = readSrc('src/components/sider/Sider.tsx')
  const globalCss = readSrc('src/app/global.css')
  const nav = readSrc('src/app/navigation.ts')
  assert.ok(app.includes('installAppRouting'), 'App 挂载 installAppRouting')
  assert.ok(kernel.includes('initializeRoute'), 'kernel 启动 initializeRoute')
  assert.ok(kernel.includes('parseRoute') && kernel.includes('#/s/'), 'kernel 路由优先恢复会话')
  assert.ok(store.includes('withViewTransition'), 'store selectSession/newChat 包过渡')
  assert.ok(tradeUi.includes('withViewTransition'), 'tradeUiState 包过渡')
  assert.ok(siderState.includes('withViewTransition'), 'mobileSiderState 包过渡')
  assert.ok(tradePanel.includes('data-testid="trade-open-sider"'), 'TradePanel 打开边栏入口')
  assert.ok(tradePanel.includes('openMobileSider'), 'TradePanel 调用 openMobileSider')
  assert.ok(sider.includes('createPortal') && sider.includes('document.body'), '抽屉 portal body')
  assert.ok(tradePanel.includes('onClickCapture') && tradePanel.includes('session-item'), '交易打开时点会话关闭')
  assert.ok(globalCss.includes('::view-transition-old(session-view)'), '悬停过渡 CSS')
  assert.ok(globalCss.includes('prefers-reduced-motion: reduce'), 'reduced-motion CSS')
  assert.ok(globalCss.includes('#fde2e-miniapp-frame-layer') && globalCss.includes('view-transition-name: none'), 'iframe 层不参与')
  assert.ok(nav.includes("route.kind === 'add'"), 'navigation 保留 add 路由')
  assert.ok(nav.includes('sessionRouteMissing'), '不存在会话 toast')
  for (const f of ['SessionView.module.css', 'Welcome.module.css']) {
    const css = readSrc(`src/components/session/${f}`)
    assert.ok(css.includes('view-transition-name:'), `${f} view-transition-name`)
  }
  assert.ok(readSrc('src/components/trade/Trade.module.css').includes('view-transition-name: trade-panel'))
  assert.ok(readSrc('src/components/sider/Sider.module.css').includes('view-transition-name: mobile-drawer'))
})

await runChecks()
console.log(`OK Node 段：${passed} 组断言通过`)

// ---------------------------------------------------------------------------
// 1. Chrome CDP 段
// ---------------------------------------------------------------------------
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
if (!existsSync(chromePath)) {
  console.log('SKIP Chrome 段：Chrome 不存在')
  rmSync(tmpRoot, { recursive: true, force: true })
  process.exit(0)
}

const PORT = Number(process.env.SESSION_REFS_ROUTER_PROBE_PORT ?? 13699)
const CDP_PORT = Number(process.env.SESSION_REFS_ROUTER_PROBE_CDP_PORT ?? 9349)
const ORIGIN = `http://127.0.0.1:${PORT}`
const shotDir = '/private/tmp/session-refs-router-shots'
const distDir = path.join(root, 'dist-for-router-probe')
rmSync(distDir, { recursive: true, force: true })
rmSync(shotDir, { recursive: true, force: true })
mkdirSync(shotDir, { recursive: true })

execFileSync(path.join(root, 'node_modules', '.bin', 'rspack'), ['build', '-c', 'rspack.config.ts'], {
  cwd: root,
  stdio: 'pipe',
  env: {
    ...process.env,
    NODE_ENV: 'production',
    API_ORIGIN: ORIGIN,
    CHAT_CONFIG_URL: `${ORIGIN}/api/chat/public-config`,
    HIVE_API_ORIGIN: ORIGIN,
    COMM_ORIGIN: ORIGIN,
    USER_HOST_TEMPLATE: `${ORIGIN}/u/{username}`,
  },
})
rmSync(distDir, { recursive: true, force: true })
execFileSync('mv', [path.join(root, 'dist'), distDir])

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
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' })
  res.end(JSON.stringify(body))
}
const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', ORIGIN)
  const pathname = url.pathname
  if (pathname === '/api/chat/key/ensure' && req.method === 'POST') {
    return json(res, 200, {
      bound: true,
      apiKey: 'mock-key',
      baseUrl: `${ORIGIN}/v1`,
      groupKey: 'normal',
      groupName: '普通组',
      balanceCents: 3000,
      concurrency: 4,
    })
  }
  if (pathname === '/api/chat/config') {
    return json(res, 200, {
      config: { enabled: true, baseUrl: `${ORIGIN}/v1`, model: 'mock-model', models: [{ id: 'mock-model' }] },
      key: { bound: true, groupKey: 'normal', groupName: '普通组', balanceCents: 3000, concurrency: 4 },
      account: A_ACCOUNT,
    })
  }
  if (pathname === '/api/chat/public-config') {
    return json(res, 200, { enabled: true, baseUrl: `${ORIGIN}/v1`, model: 'mock-model', models: ['mock-model'] })
  }
  if (pathname === '/api/me/attributes/trade_password') {
    return json(res, 404, { code: 'E_NOT_FOUND', message: '未设置交易密码' })
  }
  if (pathname === '/api/chat/points/me') {
    return json(res, 200, {
      account: A_ACCOUNT,
      points: { balanceCents: 3000, groupKey: 'normal', groupName: '普通组', concurrency: 4 },
    })
  }
  if (pathname === '/api/chat/points/intents' || pathname === '/api/chat/points/ledger') {
    return json(res, 200, { items: [], total: 0 })
  }
  if (pathname === '/api/chat/users') {
    return json(res, 200, { items: [], total: 0 })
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
// 清理可能残留的同探针 Chrome（旧实例会占 CDP 端口并带着旧 profile 旧 localStorage）
try {
  execFileSync('pkill', ['-f', `session-refs-router-probe/chrome-profile`], { stdio: 'ignore' })
} catch {}
await sleep(300)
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
  { stdio: 'ignore', detached: true }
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
    } catch {}
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timeout: ${label}`)
    }
    await sleep(120)
  }
}
const shotFiles = []
const screenshot = async (name) => {
  const result = await send('Page.captureScreenshot', { format: 'png' })
  const file = path.join(shotDir, `${name}.png`)
  writeFileSync(file, Buffer.from(result.data, 'base64'))
  shotFiles.push(file)
  return file
}
const mouse = async (type, x, y, button = 'left', clickCount = 1) => {
  await send('Input.dispatchMouseEvent', {
    type,
    x,
    y,
    button,
    buttons: type === 'mousePressed' ? (button === 'right' ? 2 : 1) : 0,
    clickCount,
  })
}
const clickPoint = async (x, y) => {
  await mouse('mouseMoved', x, y, 'none', 0)
  await mouse('mousePressed', x, y, 'left', 1)
  await mouse('mouseReleased', x, y, 'left', 1)
}
const keydownReal = async (key, code, vk, modifiers = 0) => {
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key,
    code,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
    modifiers,
  })
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key,
    code,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
    modifiers,
  })
}
const setViewport = async (width, height, mobile = false, dpr = 1) => {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile })
  await sleep(200)
}
const activeSessionId = () =>
  evaluate(`[...document.querySelectorAll('[data-testid="session-item"], [data-testid="session-bg-item"]')].find((el) => el.className.includes('active'))?.getAttribute('data-session-id') || null`)
const currentHash = () => evaluate('location.hash')

const pageErrors = []
let exitCode = 0
const cleanup = async () => {
  try {
    process.kill(-chrome.pid, 'SIGKILL')
  } catch {}
  try {
    chrome.kill('SIGKILL')
  } catch {}
  try {
    server.closeAllConnections?.()
  } catch {}
  await new Promise((resolve) => server.close(resolve))
  await sleep(200)
  rmSync(tmpRoot, { recursive: true, force: true })
  rmSync(distDir, { recursive: true, force: true })
}

const seedSessions = async () => {
  await evaluate(`(async () => {
    const DB = 'chat-demo';
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(DB, 15);
      req.onupgradeneeded = () => {
        const d = req.result;
        const mk = (name, keyPath) => {
          if (!d.objectStoreNames.contains(name)) {
            const s = d.createObjectStore(name, { keyPath });
            if (name === 'sessionSummaries') s.createIndex('fileIds', 'fileIds', { multiEntry: true });
          }
        };
        for (const [n, k] of [['sessions','id'],['files','id'],['sessionsStaging','id'],['filesStaging','id'],['sessionSummaries','id'],['products','id'],['orders','id'],['deliveries','orderId'],['goodsKeys','accountId'],['sessionChunks','key'],['messageIndex','key'],['sessionCompactions','key'],['channels','key'],['hostRoutes','key'],['drafts','key']]) mk(n, k);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction(['sessionSummaries', 'sessionChunks', 'messageIndex'], 'readwrite');
    const put = (store, val) => new Promise((res, rej) => { const r = tx.objectStore(store).put(val); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const now = Date.now();
    const mkSession = async (id, title, updatedAt, assistantText) => {
      const msgU = { seq: 1, id: id + '-u1', role: 'user', content: '问题-' + id, files: [], createdAt: updatedAt - 1000, parentId: null };
      const msgA = { seq: 2, id: id + '-a1', role: 'assistant', createdAt: updatedAt - 500, model: 'mock-model', prefix: true, status: 'done', blocks: [{ type: 'text', text: assistantText || ('回答-' + id) }], parentId: id + '-u1' };
      await put('sessionSummaries', { id, title, createdAt: updatedAt - 2000, updatedAt, fileIds: [], rootMessageId: id + '-u1', leafMessageId: id + '-a1', lastSeq: 2, totalMessages: 2, chunkCount: 1, compactionCount: 0 });
      await put('sessionChunks', { key: id + '\\u0000' + '0', sessionId: id, index: 0, messages: [msgU, msgA], firstCreatedAt: updatedAt - 1000, lastCreatedAt: updatedAt - 500 });
      await put('messageIndex', { key: id + '\\u0000' + id + '-u1', sessionId: id, messageId: id + '-u1', seq: 1, chunkIndex: 0, offset: 0 });
      await put('messageIndex', { key: id + '\\u0000' + id + '-a1', sessionId: id, messageId: id + '-a1', seq: 2, chunkIndex: 0, offset: 1 });
    };
    await mkSession('S1', '会话一', now - 60000, '助手链接 [#会话二](#S2) 和 [#已删除](#ghost-9)');
    await mkSession('S2', '会话二', now - 3600000, '第二会话回复');
    await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
    db.close();
    return true;
  })()`)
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
      const text =
        msg.params?.exceptionDetails?.exception?.description ?? msg.params?.exceptionDetails?.text
      pageErrors.push(String(text))
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      const text = (msg.params?.args ?? [])
        .map((arg) => arg.value ?? arg.description ?? '')
        .join(' ')
      if (text) pageErrors.push(text)
    }
    if (msg.method === 'Page.javascriptDialogOpening') {
      // R11 运行中小程序触发的 beforeunload 确认：自动接受，避免 Page.navigate 挂起
      void send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {})
    }
  }
  await send('Page.enable')
  await send('Runtime.enable')
  await send('DOM.enable')
  await setViewport(1440, 900)
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      try {
        localStorage.setItem('chat-demo:hive-token', 'mock-token');
        localStorage.setItem('chat-demo:hive-account', JSON.stringify(${JSON.stringify(A_ACCOUNT)}));
        localStorage.setItem('chat-demo:locale', 'zh-CN');
        localStorage.setItem('chat-demo:sider-collapsed', 'false');
      } catch {}
      // 包一层 startViewTransition 计数（保留原生行为）
      window.__vtCalls = 0;
      const native = document.startViewTransition ? document.startViewTransition.bind(document) : null;
      if (native) {
        document.startViewTransition = (cb) => {
          window.__vtCalls += 1;
          return native(cb);
        };
      }
    })()`,
  })

  // 首次进入 → 写两条会话 → 以 #/ 重载
  await send('Page.navigate', { url: `${ORIGIN}/` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel phase (empty)')
  await sleep(300)
  await seedSessions()
  if (process.env.ROUTER_PROBE_DEBUG) {
    console.log('DBG after-seed', JSON.stringify(await evaluate(`({ hash: location.hash, ls: localStorage.getItem('chat-demo:active-session-id') })`)))
  }
  await send('Page.navigate', { url: `${ORIGIN}/` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel phase after seed')
  await waitFor(`document.querySelectorAll('[data-testid="session-item"]').length === 2`, 20_000, 'two sessions')
  await waitFor(`document.querySelector('[data-testid="session-ref-chip"]') || document.querySelector('textarea')`, 10_000, 'app rendered')

  // ---- 1) 路由：初始 hash、切会话 push、后退 ----
  await waitFor(`location.hash.startsWith('#/')`, 3_000, 'initial hash normalized')
  const initialHash = await currentHash()
  if (process.env.ROUTER_PROBE_DEBUG) {
    console.log('DBG initial', JSON.stringify(await evaluate(`({ hash: location.hash, ls: localStorage.getItem('chat-demo:active-session-id'), items: [...document.querySelectorAll('[data-testid="session-item"]')].map(e=>e.getAttribute('data-session-id')+':'+e.className) })`)))
  }
  assert.equal(initialHash, '#/', '空 hash 启动后归一为 #/（无 localStorage 活跃会话时）')

  // 点击 S1 → hash #/s/S1
  await evaluate(`document.querySelector('[data-testid="session-item"][data-session-id="S1"]').click()`)
  await waitFor(`location.hash === '#/s/S1'`, 4_000, 'click S1 → hash #/s/S1')
  assert.equal(await activeSessionId(), 'S1', 'S1 active')
  await shotFiles.push(await screenshot('01-route-session-s1'))

  // 点击 S2 → hash #/s/S2，回退 → #/s/S1
  await evaluate(`document.querySelector('[data-testid="session-item"][data-session-id="S2"]').click()`)
  await waitFor(`location.hash === '#/s/S2'`, 4_000, 'click S2 → hash #/s/S2')
  assert.equal(await activeSessionId(), 'S2', 'S2 active')
  await evaluate('history.back()')
  await waitFor(`location.hash === '#/s/S1'`, 4_000, 'back → #/s/S1')
  await waitFor(`document.querySelector('[data-testid="session-item"][data-session-id="S1"]').className.includes('active')`, 4_000, 'active S1 after back')
  await evaluate('history.forward()')
  await waitFor(`location.hash === '#/s/S2' && document.querySelector('[data-testid="session-item"][data-session-id="S2"]').className.includes('active')`, 4_000, 'forward → S2')
  console.log('OK R1: 路由 点击→hash→后退/前进（S1/S2 切换与恢复）')

  // ---- 2) 深链 + 刷新还原：直接打开 #/s/S1?panel=trade&role=buyer ----
  await send('Page.navigate', { url: `${ORIGIN}/#/s/S1` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel deep link')
  await waitFor(`document.querySelector('[data-testid="session-item"][data-session-id="S1"]')?.className.includes('active')`, 8_000, 'deep link selects S1')
  assert.equal(await currentHash(), '#/s/S1', '深链 hash 保持 #/s/S1')
  // 刷新后仍 S1（URL 优先于 localStorage activeId）
  await evaluate(`localStorage.setItem('chat-demo:active-session-id', 'S2')`)
  await send('Page.navigate', { url: `${ORIGIN}/#/s/S1` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel after refresh')
  await waitFor(`document.querySelector('[data-testid="session-item"][data-session-id="S1"]')?.className.includes('active')`, 8_000, 'URL deep link beats localStorage')
  console.log('OK R2: 深链 #/s/<id> 优先于 localStorage + 刷新还原')

  // ---- 3) #/add?u= 原样保留 ----
  await send('Page.navigate', { url: `${ORIGIN}/#/add?u=alice` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel add link')
  await sleep(600)
  assert.equal(await currentHash(), '#/add?u=alice', '#/add?u= 启动与启动归一都不改写')
  console.log('OK R3: #/add?u= 账号链接原样保留')

  // ---- 4) 未知 hash 归一 + 不存在会话回退 + toast ----
  await send('Page.navigate', { url: `${ORIGIN}/#/unknown-route` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel unknown route')
  await waitFor(`location.hash === '#/'`, 5_000, 'unknown hash normalized to #/')
  await send('Page.navigate', { url: `${ORIGIN}/#/s/ghost-missing` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel missing session')
  await waitFor(`location.hash === '#/'`, 5_000, 'missing session falls back to #/')
  await waitFor(
    `[...document.querySelectorAll('*')].some((el) => (el.textContent || '').includes('该会话不存在或已删除'))`,
    5_000,
    'missing session toast'
  )
  console.log('OK R4: 未知 hash 归一 #/ + 不存在会话回退 + 可读 toast')

  // ---- 5) 会话引用芯片点击跳转（S1 助手消息含 [#会话二](#S2)） ----
  await send('Page.navigate', { url: `${ORIGIN}/#/s/S1` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel ref chip')
  await waitFor(`document.querySelector('[data-testid="session-ref-chip"][data-session-id="S2"]')`, 10_000, 'session ref chip rendered')
  assert.equal(
    await evaluate(`Boolean(document.querySelector('[data-testid="session-ref-chip"][data-session-id="ghost-9"]'))`),
    false,
    '未知会话不渲染芯片'
  )
  assert.ok(
    await evaluate(`[...document.querySelectorAll('button, span, p, li')].some((el) => (el.textContent || '').includes('已删除')) || document.body.textContent.includes('已删除')`),
    '未知会话回退为纯文本标题'
  )
  await evaluate(`document.querySelector('[data-testid="session-ref-chip"][data-session-id="S2"]').click()`)
  await waitFor(`location.hash === '#/s/S2'`, 4_000, 'chip click → #/s/S2')
  await waitFor(`document.querySelector('[data-testid="session-item"][data-session-id="S2"]').className.includes('active')`, 4_000, 'chip click activates S2')
  await shotFiles.push(await screenshot('02-route-chip-click'))
  console.log('OK R5: 引用芯片点击→切会话→路由 hash 同步')

  // ---- 6) 交易面板导航修复（1000×900 tablet / 390×844 mobile / 1440 desktop） ----
  const openTradeViaSider = async (label) => {
    if (await evaluate(`Boolean(document.querySelector('[data-testid="trade-panel"]'))`)) return
    const direct = await evaluate(`(() => {
      const el = document.querySelector('[data-testid="open-trade-panel"]');
      if (el && el.getClientRects().length > 0) { el.click(); return true; }
      return false;
    })()`)
    if (!direct) {
      const opened = await evaluate(`(() => {
        const btn = document.querySelector('[data-testid="tablet-sider-open"]');
        if (btn) { btn.click(); return true; }
        const labels = ['打开边栏', 'Open sidebar'];
        const by = [...document.querySelectorAll('button')].find((el) => {
          const l = el.getAttribute('aria-label') || '';
          return labels.some((t) => l.includes(t));
        });
        if (by) { by.click(); return true; }
        return false;
      })()`)
      assert.ok(opened, `${label}: 打开侧栏按钮`)
      await waitFor(`document.querySelector('[data-testid="open-trade-panel"]')`, 4_000, `${label}: sider trade entry`)
      await evaluate(`document.querySelector('[data-testid="open-trade-panel"]').click()`)
    }
    await waitFor(`document.querySelector('[data-testid="trade-panel"]')`, 6_000, `${label}: trade panel open`)
  }
  const closeTradeIfOpen = async () => {
    if (await evaluate(`Boolean(document.querySelector('[data-testid="trade-panel"]'))`)) {
      await evaluate(`document.querySelector('[data-testid="trade-panel-close"]').click()`)
      await waitFor(`!document.querySelector('[data-testid="trade-panel"]')`, 4_000, 'close trade panel')
    }
  }

  for (const vp of [
    { name: 'tablet-1000x900', width: 1000, height: 900, mobile: false },
    { name: 'mobile-390x844', width: 390, height: 844, mobile: true },
    { name: 'desktop-1440x900', width: 1440, height: 900, mobile: false },
  ]) {
    await closeTradeIfOpen()
    await setViewport(vp.width, vp.height, vp.mobile)
    await sleep(400)
    // 确保在 S2（关闭抽屉后）
    await send('Page.navigate', { url: `${ORIGIN}/#/s/S2` })
    await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, `${vp.name}: kernel`)
    await waitFor(`document.body.textContent.includes('第二会话回复')`, 12_000, `${vp.name}: S2 content rendered`)
    await openTradeViaSider(`${vp.name}: open trade`)
    assert.ok(
      await evaluate(`Boolean(document.querySelector('[data-testid="trade-panel"]'))`),
      `${vp.name}: trade panel open`
    )
    assert.equal(await currentHash(), '#/s/S2?panel=trade&role=buyer&tab=products', `${vp.name}: hash 含 panel 查询`)
    await shotFiles.push(await screenshot(`03-${vp.name}-trade-open`))

    if (vp.name === 'desktop-1440x900') {
      // 桌面：侧栏仍可直接点会话（打开交易时侧栏可见）
      const clicked = await evaluate(`(() => {
        const items = [...document.querySelectorAll('[data-testid="session-item"]')].filter((el) => el.getClientRects().length > 0);
        const target = items.find((el) => el.getAttribute('data-session-id') === 'S1');
        if (!target) return false;
        target.click();
        return true;
      })()`)
      assert.ok(clicked, 'desktop: 侧栏 S1 可点（打开交易时）')
    } else {
      // 中屏/移动：面板内「打开边栏」入口可见且可点 → 抽屉出现且 z 在面板之上 → 会话项 elementFromPoint 命中
      const openSiderBtn = await evaluate(`(() => {
        const btn = document.querySelector('[data-testid="trade-open-sider"]');
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { rect: { x: r.left, y: r.top, w: r.width, h: r.height }, hitIsBtn: hit === btn || btn.contains(hit), visible: btn.getClientRects().length > 0 };
      })()`)
      assert.ok(openSiderBtn && openSiderBtn.visible, `${vp.name}: trade-open-sider 可见`)
      assert.equal(openSiderBtn.hitIsBtn, true, `${vp.name}: trade-open-sider 未被遮挡（elementFromPoint 命中）`)
      await evaluate(`document.querySelector('[data-testid="trade-open-sider"]').click()`)
      const drawerSel = vp.mobile ? '[data-testid="mobile-sider"]' : '[data-testid="tablet-sider"]'
      await waitFor(`document.querySelector('${drawerSel}')`, 4_000, `${vp.name}: drawer open`)
      const hitInfo = await evaluate(`(() => {
        const item = document.querySelector('${drawerSel} [data-testid="session-item"][data-session-id="S1"]');
        if (!item) return { found: false };
        const r = item.getBoundingClientRect();
        const x = r.left + Math.min(40, r.width / 2), y = r.top + r.height / 2;
        const hit = document.elementFromPoint(x, y);
        const panel = document.querySelector('[data-testid="trade-panel"]');
        const drawer = document.querySelector('${drawerSel}');
        return {
          found: true,
          hitIsItem: hit === item || item.contains(hit) || (hit && item.contains(hit)),
          hitDesc: hit ? hit.tagName + '.' + String(hit.className || '').slice(0, 40) : null,
          panelZ: panel ? getComputedStyle(panel).zIndex : null,
          drawerZ: drawer ? getComputedStyle(drawer).zIndex : null,
        };
      })()`)
      assert.equal(hitInfo.found, true, `${vp.name}: 抽屉内 S1 存在`)
      assert.equal(hitInfo.hitIsItem, true, `${vp.name}: 抽屉会话项 elementFromPoint 命中（不被交易面板盖住） ${JSON.stringify(hitInfo)}`)
      assert.ok(Number(hitInfo.drawerZ) > Number(hitInfo.panelZ), `${vp.name}: 抽屉 z(${hitInfo.drawerZ}) > 面板 z(${hitInfo.panelZ})`)
      await shotFiles.push(await screenshot(`04-${vp.name}-drawer-over-trade`))
      // 点击抽屉内的 S1（真实鼠标，坐标命中）
      const pt = await evaluate(`(() => {
        const item = document.querySelector('${drawerSel} [data-testid="session-item"][data-session-id="S1"]');
        const r = item.getBoundingClientRect();
        return { x: r.left + Math.min(40, r.width / 2), y: r.top + r.height / 2 };
      })()`)
      await clickPoint(pt.x, pt.y)
    }
    await waitFor(`!document.querySelector('[data-testid="trade-panel"]')`, 5_000, `${vp.name}: 切会话关闭交易`)
    await waitFor(`location.hash === '#/s/S1'`, 5_000, `${vp.name}: hash 变 #/s/S1`)
    // 中屏/移动切换后抽屉自动收起，侧栏会话项不在 DOM；用会话正文断言 S1 已切换
    await waitFor(`document.body.textContent.includes('助手链接')`, 8_000, `${vp.name}: S1 content rendered`)
    await waitFor(`!document.querySelector('[data-testid="mobile-sider"], [data-testid="tablet-sider"]')`, 4_000, `${vp.name}: drawer closed after switch`)
    await shotFiles.push(await screenshot(`05-${vp.name}-after-session-switch`))
    console.log(`OK R6-${vp.name}: 交易打开→侧栏/入口→切会话→关闭交易+hash 更新`)
  }

  // ---- 7) 交易打开时点击当前同一会话也关闭 ----
  await closeTradeIfOpen()
  await setViewport(1440, 900)
  await sleep(200)
  await send('Page.navigate', { url: `${ORIGIN}/#/s/S1` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel same-session test')
  await waitFor(`document.querySelector('[data-testid="session-item"][data-session-id="S1"]')?.className.includes('active')`, 8_000, 'S1 active same-session test')
  await openTradeViaSider('same-session: open trade')
  await waitFor(`document.querySelector('[data-testid="trade-panel"]')`, 6_000, 'same-session: panel open')
  await evaluate(`document.querySelector('[data-testid="session-item"][data-session-id="S1"]').click()`)
  await waitFor(`!document.querySelector('[data-testid="trade-panel"]')`, 5_000, 'same-session click closes trade')
  console.log('OK R7: 交易打开时点击同一活跃会话也关闭交易面板')

  // ---- 8) 交易面板角色/标签切换同步 hash ----
  await closeTradeIfOpen()
  await openTradeViaSider('hash-role: open trade')
  await waitFor(`document.querySelector('[data-testid="trade-panel"]')`, 6_000, 'hash-role: panel open')
  await waitFor(`location.hash === '#/s/S1?panel=trade&role=buyer&tab=products'`, 4_000, 'hash buyer products')
  await evaluate(`document.querySelector('[data-testid="trade-seller-entry"]').click()`)
  await waitFor(`location.hash === '#/s/S1?panel=trade&role=seller&tab=products'`, 4_000, 'hash seller products')
  await evaluate(`document.querySelector('[data-testid="trade-tab-orders"]').click()`)
  await waitFor(`location.hash === '#/s/S1?panel=trade&role=seller&tab=orders'`, 4_000, 'hash seller orders')
  await evaluate(`document.querySelector('[data-testid="trade-tab-ledger"]').click()`)
  await waitFor(`location.hash === '#/s/S1?panel=trade&role=seller&tab=ledger'`, 4_000, 'hash seller ledger')
  // 深链直达 role/tab：刷新后仍是 seller/orders
  await send('Page.navigate', { url: `${ORIGIN}/#/s/S1?panel=trade&role=seller&tab=orders` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel deep link trade')
  await waitFor(`document.querySelector('[data-testid="trade-panel"]')?.getAttribute('data-role') === 'seller'`, 8_000, 'deep link seller role')
  await waitFor(`document.querySelector('[data-testid="trade-panel"]')?.getAttribute('data-tab') === 'orders'`, 8_000, 'deep link seller orders tab')
  await shotFiles.push(await screenshot('06-deep-link-trade-seller-orders'))
  console.log('OK R8: 交易角色/标签切换同步 hash + 深链 `?panel=trade&role=seller&tab=orders` 直达')

  // ---- 9) View Transitions：切会话/交易开关计数 >0；reduced-motion 计数 0 且功能正常 ----
  await closeTradeIfOpen()
  // headless Chrome 默认 prefers-reduced-motion: reduce（探针环境非用户偏好）：显式恢复 no-preference
  await send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
  })
  await sleep(200)
  // 重新包计数（页面已重载，addScriptToEvaluateOnNewDocument 会包但计数重置）
  if (process.env.ROUTER_PROBE_DEBUG) {
    console.log('DBG vt', JSON.stringify(await evaluate(`({ typeofSVT: typeof document.startViewTransition, calls: window.__vtCalls, wrapped: String(document.startViewTransition).slice(0, 120), hash: location.hash, mounted: Boolean(document.querySelector('[data-boot-app="1"]')), reduced: matchMedia('(prefers-reduced-motion: reduce)').matches, active: [...document.querySelectorAll('[data-testid="session-item"]')].find(e=>e.className.includes('active'))?.getAttribute('data-session-id') })`)))
  }
  const vtBefore = await evaluate('window.__vtCalls ?? 0')
  await evaluate(`document.querySelector('[data-testid="session-item"][data-session-id="S2"]')?.click()`)
  await sleep(400)
  const vtAfterSwitch = await evaluate('window.__vtCalls ?? 0')
  if (process.env.ROUTER_PROBE_DEBUG) {
    console.log('DBG vt after', JSON.stringify(await evaluate(`({ calls: window.__vtCalls, hash: location.hash, active: [...document.querySelectorAll('[data-testid="session-item"]')].find(e=>e.className.includes('active'))?.getAttribute('data-session-id') })`)))
  }
  assert.ok(vtAfterSwitch > vtBefore, `切会话触发 startViewTransition（${vtBefore} → ${vtAfterSwitch}）`)
  await sleep(400)
  const vtBeforeTrade = await evaluate('window.__vtCalls ?? 0')
  await evaluate(`document.querySelector('[data-testid="open-trade-panel"]').click()`)
  await waitFor(`document.querySelector('[data-testid="trade-panel"]')`, 6_000, 'vt: trade open')
  const vtAfterOpen = await evaluate('window.__vtCalls ?? 0')
  assert.ok(vtAfterOpen > vtBeforeTrade, `打开交易触发 startViewTransition（${vtBeforeTrade} → ${vtAfterOpen}）`)
  await closeTradeIfOpen()
  console.log(`OK R9: View Transitions 触发（切会话 ${vtBefore}→${vtAfterSwitch}，开交易 ${vtBeforeTrade}→${vtAfterOpen}）`)

  // reduced-motion：计数不再增加且切换仍生效
  await send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  })
  await sleep(200)
  const vtBeforeRm = await evaluate('window.__vtCalls ?? 0')
  const curActive = await activeSessionId()
  const otherId = curActive === 'S1' ? 'S2' : 'S1'
  await evaluate(`document.querySelector('[data-testid="session-item"][data-session-id="${otherId}"]')?.click()`)
  await waitFor(`location.hash === '#/s/${otherId}'`, 4_000, 'reduced-motion: still switches')
  await waitFor(`document.querySelector('[data-testid="session-item"][data-session-id="${otherId}"]')?.className.includes('active')`, 4_000, 'reduced-motion: active updated')
  await sleep(300)
  const vtAfterRm = await evaluate('window.__vtCalls ?? 0')
  assert.equal(vtAfterRm, vtBeforeRm, `reduced-motion 下不发起过渡（${vtBeforeRm} → ${vtAfterRm}）`)
  await send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
  })
  console.log('OK R10: prefers-reduced-motion 跳过过渡且视图正确切换')

  // ---- 10) 跨过渡 iframe 同一节点（运行中小程序） ----
  await closeTradeIfOpen()
  await setViewport(1440, 900)
  await sleep(200)
  await send('Page.navigate', { url: `${ORIGIN}/#/s/S1` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel miniapp across vt')
  await waitFor(`document.querySelector('[data-testid="session-item"][data-session-id="S1"]')?.className.includes('active')`, 8_000, 'S1 active miniapp test')
  // 打开小程序面板并运行自建计时小程序
  await evaluate(`document.querySelector('[data-testid="miniapp-launcher"]')?.click()`)
  await waitFor(`document.querySelector('[data-testid="miniapp-panel"]')?.getAttribute('data-open') === '1'`, 6_000, 'miniapp panel open')
  await waitFor(`document.querySelector('[data-testid="miniapp-import-input"]')`, 10_000, 'miniapp import input')
  const timerHtml =
    '<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>计时器探针</title></head><body style="margin:0;font-family:sans-serif;padding:16px"><h1 id="tick">TICK 0</h1><script>let n=0;setInterval(function(){n+=1;document.getElementById("tick").textContent="TICK "+n},100)</script></body></html>'
  const timerFile = path.join(tmpRoot, 'timer-probe.html')
  writeFileSync(timerFile, timerHtml)
  const docTree = await send('DOM.getDocument', { depth: 1 })
  const importNode = await send('DOM.querySelector', {
    nodeId: docTree.root.nodeId,
    selector: '[data-testid="miniapp-import-input"]',
  })
  assert.ok(importNode?.nodeId, 'miniapp import input node')
  await send('DOM.setFileInputFiles', { files: [timerFile], nodeId: importNode.nodeId })
  await waitFor(`document.querySelectorAll('[data-testid="miniapp-frame-holder"] iframe').length >= 1`, 20_000, 'miniapp iframe')
  await sleep(1200)
  await evaluate(`(() => {
    const frame = document.querySelector('[data-testid="miniapp-frame-holder"] iframe');
    if (frame) frame.setAttribute('data-probe-same', 'v1');
    return Boolean(frame);
  })()`)
  const statusBefore = await evaluate(`document.querySelector('[data-testid="miniapp-panel"]')?.getAttribute('data-instance-statuses') || ''`)
  assert.ok(/:running:|:ready:/.test(statusBefore), `切换前小程序实例运行中（${statusBefore}）`)
  // 切会话（触发 View Transition）→ iframe 同一节点保留（实例未被卸载/重建）
  const vtBeforeMini = await evaluate('window.__vtCalls ?? 0')
  await evaluate(`document.querySelector('[data-testid="session-item"][data-session-id="S2"]').click()`)
  await waitFor(`location.hash === '#/s/S2'`, 5_000, 'switch during miniapp')
  await sleep(800)
  const frameState = await evaluate(`(() => {
    const frames = [...document.querySelectorAll('[data-testid="miniapp-frame-holder"] iframe')];
    const marked = frames.filter((f) => f.getAttribute('data-probe-same') === 'v1');
    return { count: frames.length, marked: marked.length, vtCalls: window.__vtCalls ?? 0 };
  })()`)
  assert.equal(frameState.marked, 1, `跨过渡 iframe 同一节点保留（${JSON.stringify(frameState)}）`)
  assert.ok(frameState.vtCalls > vtBeforeMini, `切会话经过 View Transition（${vtBeforeMini} → ${frameState.vtCalls}）`)
  // 切回 S1：实例仍在运行（未被销毁）
  if (process.env.ROUTER_PROBE_DEBUG) {
    console.log('DBG mini', JSON.stringify(await evaluate(`({ hash: location.hash, items: [...document.querySelectorAll('[data-testid="session-item"], [data-testid="session-bg-item"]')].map(e=>e.getAttribute('data-session-id')+':'+e.getAttribute('data-testid')), w: innerWidth, h: innerHeight, drawer: Boolean(document.querySelector('[data-testid="mobile-sider"], [data-testid="tablet-sider"]')), texts: document.body.textContent.includes('会话一') })`)))
  }
  const backSel = `[data-testid="session-item"][data-session-id="S1"], [data-testid="session-bg-item"][data-session-id="S1"]`
  const backFound = await evaluate(`Boolean(document.querySelector(${JSON.stringify('[data-testid="session-item"][data-session-id="S1"], [data-testid="session-bg-item"][data-session-id="S1"]')}))`)
  if (!backFound) {
    // 运行中小程序可能把侧栏移到后台分区：打开「运行中」分区或抽屉
    await evaluate(`(() => { const btn = document.querySelector('[data-testid="tablet-sider-open"]'); if (btn) btn.click(); })()`)
    await sleep(300)
  }
  await evaluate(`(document.querySelector('[data-testid="session-item"][data-session-id="S1"], [data-testid="session-bg-item"][data-session-id="S1"]') || { click(){} }).click()`)
  await waitFor(`location.hash === '#/s/S1'`, 5_000, 'switch back to S1')
  await waitFor(`/:running:|:ready:/.test(document.querySelector('[data-testid="miniapp-panel"]')?.getAttribute('data-instance-statuses') || '')`, 5_000, 'miniapp still running after round-trip')
  console.log('OK R11: 跨 View Transition 运行中小程序 iframe 同一节点且运行不断')

  // ---- 12) View Transitions 开启时跨会话 popstate / 深链回放交易面板（复核 P1 回归）----
  await closeTradeIfOpen()
  await send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
  })
  await setViewport(1440, 900)
  await sleep(200)
  await send('Page.navigate', { url: `${ORIGIN}/#/s/S2` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel R12 start')
  await waitFor(`document.querySelector('[data-testid="session-item"][data-session-id="S2"]')?.className.includes('active')`, 8_000, 'R12: S2 active')
  // S2 → 点 S1（push）→ 开交易 → 切回 S2（push）→ history.back() 应还原「S1 + 交易面板」
  await evaluate(`(() => {
    const sel = '[data-testid="session-item"][data-session-id="S1"], [data-testid="session-bg-item"][data-session-id="S1"]';
    const el = document.querySelector(sel);
    if (el) { el.click(); return true; }
    const btn = document.querySelector('[data-testid="tablet-sider-open"], [data-testid="mobile-sider-open"]');
    if (btn) btn.click();
    return false;
  })()`)
  await sleep(250)
  await evaluate(`(() => {
    const el = document.querySelector('[data-testid="session-item"][data-session-id="S1"], [data-testid="session-bg-item"][data-session-id="S1"]');
    if (el) el.click();
  })()`)
  await waitFor(`location.hash === '#/s/S1'`, 4_000, 'R12: S1 selected')
  await openTradeViaSider('R12: open trade on S1')
  await waitFor(`location.hash === '#/s/S1?panel=trade&role=buyer&tab=products'`, 4_000, 'R12: trade hash on S1')
  await evaluate(`(() => {
    const el = document.querySelector('[data-testid="session-item"][data-session-id="S2"], [data-testid="session-bg-item"][data-session-id="S2"]');
    if (el) el.click();
  })()`)
  await waitFor(`location.hash === '#/s/S2'`, 4_000, 'R12: switched to S2')
  await waitFor(`!document.querySelector('[data-testid="trade-panel"]')`, 4_000, 'R12: trade closed on switch')
  await evaluate('history.back()')
  await waitFor(`location.hash === '#/s/S1?panel=trade&role=buyer&tab=products'`, 5_000, 'R12: back restores trade hash')
  await waitFor(`document.querySelector('[data-testid="trade-panel"]')`, 6_000, 'R12: back restores trade panel')
  await waitFor(`document.querySelector('[data-testid="session-item"][data-session-id="S1"], [data-testid="session-bg-item"][data-session-id="S1"]')?.className.includes('active')`, 4_000, 'R12: back restores S1 active')
  const r12Back = await evaluate(`({ hash: location.hash, role: document.querySelector('[data-testid="trade-panel"]')?.getAttribute('data-role'), tab: document.querySelector('[data-testid="trade-panel"]')?.getAttribute('data-tab'), active: [...document.querySelectorAll('[data-testid="session-item"], [data-testid="session-bg-item"]')].find((el) => el.className.includes('active'))?.getAttribute('data-session-id') })`)
  assert.equal(r12Back.hash, '#/s/S1?panel=trade&role=buyer&tab=products', `R12: back 后 hash 完整保留交易查询: ${JSON.stringify(r12Back)}`)
  assert.equal(r12Back.role, 'buyer')
  assert.equal(r12Back.tab, 'products')
  await shotFiles.push(await screenshot('07-r12-back-restores-trade'))
  await evaluate('history.forward()')
  await waitFor(`location.hash === '#/s/S2'`, 4_000, 'R12: forward to S2')
  await waitFor(`!document.querySelector('[data-testid="trade-panel"]')`, 4_000, 'R12: forward closes trade')
  // 跨会话直接改 hash 到交易深链（4 轮交替）：面板按深链打开且 hash 不被洗掉
  for (let i = 0; i < 4; i += 1) {
    const target = i % 2 === 0 ? 'S1' : 'S2'
    await evaluate(`location.hash = '#/s/${target}?panel=trade&role=seller&tab=orders'`)
    await waitFor(`document.querySelector('[data-testid="trade-panel"]')?.getAttribute('data-role') === 'seller'`, 6_000, `R12: hash deep link round ${i} seller`)
    await waitFor(`document.querySelector('[data-testid="trade-panel"]')?.getAttribute('data-tab') === 'orders'`, 6_000, `R12: hash deep link round ${i} orders`)
    await waitFor(`document.querySelector('[data-testid="session-item"][data-session-id="${target}"], [data-testid="session-bg-item"][data-session-id="${target}"]')?.className.includes('active')`, 5_000, `R12: hash deep link round ${i} active ${target}`)
    await sleep(250)
    const roundState = await evaluate(`({ hash: location.hash, panel: Boolean(document.querySelector('[data-testid="trade-panel"]')), active: [...document.querySelectorAll('[data-testid="session-item"], [data-testid="session-bg-item"]')].find((el) => el.className.includes('active'))?.getAttribute('data-session-id') })`)
    assert.equal(roundState.hash, `#/s/${target}?panel=trade&role=seller&tab=orders`, `R12: 跨会话深链 hash 保留（round ${i}）: ${JSON.stringify(roundState)}`)
    assert.equal(roundState.panel, true, `R12: 跨会话深链面板保持打开（round ${i}）`)
    assert.equal(roundState.active, target, `R12: 跨会话深链会话正确（round ${i}）`)
    // 下一轮从当前会话切走（保证是「跨会话」）
    await evaluate(`location.hash = '#/s/${target === 'S1' ? 'S2' : 'S1'}'`)
    await waitFor(`!document.querySelector('[data-testid="trade-panel"]')`, 5_000, `R12: leave trade route round ${i}`)
  }
  console.log('OK R12: VT 开启时跨会话 back/forward/深链回放交易面板（hash 不被洗掉）')

  // ---- 13) navigate 只改 hash，保留 pathname/search（Chrome 真实 location.search）----
  await closeTradeIfOpen()
  await send('Page.navigate', { url: `${ORIGIN}/?utm_probe=1#/s/S1` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel R13 search')
  await waitFor(`document.querySelector('[data-testid="session-item"][data-session-id="S1"], [data-testid="session-bg-item"][data-session-id="S1"]')?.className.includes('active')`, 8_000, 'R13: S1 active')
  await evaluate(`document.querySelector('[data-testid="session-item"][data-session-id="S2"]').click()`)
  await waitFor(`location.hash === '#/s/S2'`, 4_000, 'R13: click S2 updates hash')
  const r13 = await evaluate(`({ search: location.search, path: location.pathname, hash: location.hash })`)
  assert.equal(r13.search, '?utm_probe=1', `R13: pushState 导航保持 location.search: ${JSON.stringify(r13)}`)
  assert.equal(r13.path, '/', 'R13: pathname 保持 /')
  await openTradeViaSider('R13: open trade')
  await waitFor(`location.hash.startsWith('#/s/S2?panel=trade')`, 4_000, 'R13: trade hash')
  assert.equal(await evaluate('location.search'), '?utm_probe=1', 'R13: 开交易后 search 仍保持')
  console.log('OK R13: navigate 只改 hash 保留 pathname/search（真实浏览器验证）')

  assert.deepEqual(pageErrors, [], `页面不应有 console error/exception: ${pageErrors.join('; ')}`)

  console.log(`PROBE PASS: session-refs-router 全部通过；截图 ${shotFiles.length} 张保存于 ${shotDir}`)
} catch (error) {
  exitCode = 1
  console.error('PROBE FAIL:', error)
  process.exitCode = 1
} finally {
  await cleanup()
}
if (exitCode !== 0) {
  process.exit(1)
}
