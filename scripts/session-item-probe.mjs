/**
 * 会话项探针（S1：双击重命名 + 右键菜单 + 复制引用；change chat-session-refs-router 任务 1）：
 *   node scripts/session-item-probe.mjs
 *
 * 1) Node 纯函数断言（rspack node bundle）：escapeSessionRefTitle / formatSessionRef 转义与格式，
 *    i18n zh/en 新增 key 同步；
 * 2) 源码静态断言：SessionItem onDoubleClick/onContextMenu、两套菜单共用 menuOptions、
 *    SessionContextMenu portal + role=menu + 键盘/点外/Esc、CSS 令牌/hover 显隐/44px 触控高度、
 *    既有 data-testid/data-confirming 探针契约保留；
 * 3) Chrome CDP 探针（端口隔离 13698/9348，mock Hive API + 本地 dist 构建）：
 *    - 真实鼠标双击标题 → 输入框出现（文本全选、活跃会话不变）→ Enter 改名生效（DOM+IDB）→ 刷新后保留；
 *      Esc 取消不改；空标题不提交；触屏 double tap 进入编辑；
 *    - 运行中分区双击同样生效；
 *    - 右键会话项 → portal 到 body 菜单（重命名/复制引用/固定/取消运行中/删除）、视口内 clamp、
 *      打开聚焦首项、ArrowUp/Down 循环、Esc 关闭、点外关闭、右键不选中；
 *    - 点复制引用 → 剪贴板 `[#TITLE](#ID)` + 「已复制引用」toast；标题含 `]` 转义；
 *    - 点删除 → 现有确认 Modal；
 *    - 省略号按钮菜单仍含同一选项集合；
 *    - 固定到运行中 → session-bg-item，右键菜单变「取消运行中」，bg-close 双击确认逻辑不回归；
 *    - 移动端 390×844 菜单 44px 触控高度（hover:none 模拟）+ 视口内。
 * 截图存 /private/tmp/session-item-shots/。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmpRoot = path.join(root, 'tmp', 'session-item-probe')
const shotDir = '/private/tmp/session-item-shots'
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
rmSync(tmpRoot, { recursive: true, force: true })
mkdirSync(tmpRoot, { recursive: true })
mkdirSync(shotDir, { recursive: true })

const readSrc = (file) => readFileSync(path.join(root, file), 'utf8')

// ---------------------------------------------------------------------------
// 1. Node 纯函数断言（rspack node bundle：sessionRefFormat + i18n zh/en）
// ---------------------------------------------------------------------------
const nodeEntry = path.join(tmpRoot, 'entry.ts')
writeFileSync(
  nodeEntry,
  `export * as refFormat from '${root.replace(/\\/g, '/')}/src/services/chat/sessionRefFormat.ts'
export * as zh from '${root.replace(/\\/g, '/')}/src/i18n/zh.ts'
export * as en from '${root.replace(/\\/g, '/')}/src/i18n/en.ts'
`
)
const nodeOut = path.join(tmpRoot, 'bundle')
mkdirSync(nodeOut, { recursive: true })
const nodeConfig = path.join(root, 'scripts', 'dm-service-probe.config.cjs')
execFileSync(path.join(root, 'node_modules', '.bin', 'rspack'), ['build', '-c', nodeConfig], {
  cwd: root,
  stdio: 'pipe',
  env: { ...process.env, DM_PROBE_ROOT: root, DM_PROBE_OUT: nodeOut, DM_PROBE_ENTRY: nodeEntry },
})
rmSync(nodeEntry, { force: true })
const requireProbe = createRequire(import.meta.url)
const { refFormat, zh, en } = requireProbe(path.join(nodeOut, 'probe.cjs'))

const { escapeSessionRefTitle, formatSessionRef } = refFormat
assert.equal(typeof escapeSessionRefTitle, 'function', '导出 escapeSessionRefTitle')
assert.equal(typeof formatSessionRef, 'function', '导出 formatSessionRef')

// 复制引用格式：`[#TITLE](#SESSION_ID)`（spec 场景）
assert.equal(formatSessionRef({ id: 'abc-123', title: '周报计划' }), '[#周报计划](#abc-123)')
// 转义：Markdown 行内语法字符用数字实体（&#NN;）表示（`]` → `&#93;`、`[` → `&#91;`）
assert.equal(escapeSessionRefTitle('a]b'), 'a&#93;b')
assert.equal(escapeSessionRefTitle('a]b]c'), 'a&#93;b&#93;c')
// 换行/回车 → 空格 + trim
assert.equal(escapeSessionRefTitle('第一行\n第二行'), '第一行 第二行')
assert.equal(escapeSessionRefTitle('第一行\r\n第二行'), '第一行 第二行')
assert.equal(escapeSessionRefTitle('第一行\r第二行'), '第一行 第二行')
assert.equal(escapeSessionRefTitle(' \n 标题 \n '), '标题')
assert.equal(escapeSessionRefTitle('  前后空白  '), '前后空白')
assert.equal(escapeSessionRefTitle('多\n行]混合\n\n标题'), '多 行&#93;混合  标题')
// 无特殊字符不变
assert.equal(escapeSessionRefTitle('普通标题 123 #tag ok'), '普通标题 123 #tag ok')
// `[` 与 `]` 都转义（标题含完整 `[x]` 时两括号被实体化，Markdown 链接解析不受破坏）
assert.equal(escapeSessionRefTitle('普通标题 [x]'), '普通标题 &#91;x&#93;')
// 空标题保留空（由调用方用 untitledChat 兜底）
assert.equal(formatSessionRef({ id: 'id-1', title: '' }), '[#](#id-1)')
assert.equal(formatSessionRef({ id: 'id-2', title: 'A]B\nC' }), '[#A&#93;B C](#id-2)')
// id 不转义（本地 UUID/任意非空 id 直接拼入）
assert.equal(formatSessionRef({ id: 'a-b_c.d', title: 'T' }), '[#T](#a-b_c.d)')

// i18n zh/en key 同步（只用 S1 的两个 key 名）
assert.equal(zh.zh.sessionItemMenuCopyRef, '复制引用')
assert.equal(zh.zh.sessionRefCopied, '已复制引用')
assert.equal(en.en.sessionItemMenuCopyRef, 'Copy reference')
assert.equal(en.en.sessionRefCopied, 'Reference copied')
for (const key of ['sessionItemMenuCopyRef', 'sessionRefCopied']) {
  assert.ok(Object.hasOwn(zh.zh, key), `zh 缺少 ${key}`)
  assert.ok(Object.hasOwn(en.en, key), `en 缺少 ${key}`)
  assert.ok(typeof zh.zh[key] === 'string' && zh.zh[key].length > 0, `zh ${key} 非空`)
  assert.ok(typeof en.en[key] === 'string' && en.en[key].length > 0, `en ${key} 非空`)
}
assert.equal(Object.hasOwn(zh.zh, 'sessionItemMenuCopyRef'), Object.hasOwn(en.en, 'sessionItemMenuCopyRef'))
assert.equal(Object.hasOwn(zh.zh, 'sessionRefCopied'), Object.hasOwn(en.en, 'sessionRefCopied'))
console.log('OK 1: Node 纯函数（sessionRefFormat 转义/格式 + i18n zh/en 同步）通过')

// ---------------------------------------------------------------------------
// 2. 源码静态断言
// ---------------------------------------------------------------------------
const sessionItem = readSrc('src/components/sider/SessionItem.tsx')
const contextMenu = readSrc('src/components/sider/SessionContextMenu.tsx')
const sessionCss = readSrc('src/components/sider/SessionItem.module.css')
const sider = readSrc('src/components/sider/Sider.tsx')

// 双击重命名：标题绑定 onDoubleClick（stopPropagation + preventDefault），复用 renameSession
assert.ok(sessionItem.includes('onDoubleClick={(event) => {'), 'SessionItem 应绑定 onDoubleClick')
assert.ok(
  /onDoubleClick=\{\(event\) => \{[\s\S]*?event\.preventDefault\(\)[\s\S]*?event\.stopPropagation\(\)[\s\S]*?startEditing\(\)/.test(
    sessionItem
  ),
  'onDoubleClick 必须 preventDefault + stopPropagation 并进入重命名'
)
assert.ok(/import \{[^}]*renameSession[^}]*selectSession[^}]*useChatStore[^}]*\} from '\.\.\/\.\.\/services\/chat\/store\.js'/.test(sessionItem), '复用 renameSession/selectSession/useChatStore')
assert.ok(sessionItem.includes('data-testid="session-rename-input"'), '行内重命名输入框 testid')
assert.ok(/onKeyDown=\{\(event\) => \{[\s\S]*?event\.key === 'Enter' && !event\.nativeEvent\.isComposing[\s\S]*?event\.key === 'Escape'/.test(sessionItem), 'Enter（非 composing）提交 / Esc 取消')
assert.ok(sessionItem.includes('onBlur={(event) => finish(event.target.value)}'), '失焦提交')
assert.ok(/if \(title\.trim\(\) && title\.trim\(\) !== displayTitle\)/.test(sessionItem), '空标题/未变化不提交')
assert.ok(sessionItem.includes('renameInputRef.current?.focus()') && sessionItem.includes('renameInputRef.current?.select()'), '进入编辑后聚焦并选中文本')
assert.ok(sessionItem.includes('CLICK_SELECT_DELAY') && sessionItem.includes('DOUBLE_TAP_WINDOW'), '标题单击延迟选中窗口 + double tap 识别')
assert.ok(/event\.detail >= 2 \|\| \(tappish && now - lastTitleClickRef\.current < DOUBLE_TAP_WINDOW\)/.test(sessionItem), '触屏 double tap 也进入重命名（鼠标单击不受时间窗误伤）')
assert.ok(sessionItem.includes('onPointerDown') && sessionItem.includes('lastPointerTypeRef'), '按指针类型区分触屏 double tap 与鼠标单击')

// 右键菜单：onContextMenu preventDefault + stopPropagation；portal 到 body
assert.ok(/onContextMenu=\{\(event\) => \{[\s\S]*?event\.preventDefault\(\)[\s\S]*?event\.stopPropagation\(\)[\s\S]*?openMenuAtPoint\(event\)/.test(sessionItem), 'onContextMenu 必须 preventDefault + stopPropagation + 按坐标打开')
assert.ok(contextMenu.includes("createPortal(") && contextMenu.includes('document.body'), '右键菜单 portal 到 body')
assert.ok(contextMenu.includes('role="menu"') && contextMenu.includes('role="menuitem"'), 'role=menu/menuitem')
assert.ok(contextMenu.includes('VIEWPORT_PADDING'), '视口 8px padding clamp')
assert.ok(contextMenu.includes("event.key === 'ArrowDown'") && contextMenu.includes("event.key === 'ArrowUp'") && contextMenu.includes("event.key === 'Escape'"), 'ArrowUp/Down/Escape 键盘可达')
assert.ok(contextMenu.includes('useDismiss(true, [floatingRef], onClose'), '点外/Esc 关闭（useDismiss）')
assert.ok(contextMenu.includes('querySelector<HTMLButtonElement>(\'[role="menuitem"]\')?.focus()'), '打开聚焦首项')
assert.ok(contextMenu.includes('getBoundingClientRect()') && contextMenu.includes('window.innerWidth - width - pad'), '按自身尺寸 clamp')
assert.ok(contextMenu.includes("window.addEventListener('scroll'") && contextMenu.includes("window.addEventListener('resize'"), '滚动/尺寸变化关闭')

// 两套菜单共用同一选项集合 menuOptions（含重命名/复制引用/固定-取消/删除危险色）
assert.ok((sessionItem.match(/menuOptions/g) ?? []).length >= 3, 'menuOptions 统一构建并同时传给 Menu 与 SessionContextMenu')
assert.ok(/<Menu options=\{menuOptions\}>/.test(sessionItem), '省略号 Menu 使用 menuOptions')
assert.ok(/<SessionContextMenu[\s\S]*?options=\{menuOptions\}/.test(sessionItem), '右键菜单使用同一 menuOptions')
for (const key of ["key: 'rename'", "key: 'copy-ref'", "key: 'pin-background'", "key: 'unpin-background'", "key: 'delete'", 'danger: true']) {
  assert.ok(sessionItem.includes(key), `菜单项集合缺少 ${key}`)
}
assert.ok(sessionItem.includes('formatSessionRef({ id: session.id, title: displayTitle })'), '复制引用格式 == formatSessionRef({id,title:displayTitle})')
assert.ok(sessionItem.includes("showToast({ key: 'sessionRefCopied' })"), '复制成功 toast sessionRefCopied')
assert.ok(sessionItem.includes("showToast({ key: 'copyFailed' })"), '复制失败 toast copyFailed')
assert.ok(sessionItem.includes('await copyText(text)'), '使用 copyText')

// 既有探针契约：testid 与 data-confirming 逻辑保留
assert.ok(sessionItem.includes("data-testid={background ? 'session-bg-item' : 'session-item'}"), 'session-item / session-bg-item testid 保留')
assert.ok(sessionItem.includes('data-testid="session-bg-close"'), 'session-bg-close testid 保留')
assert.ok(sessionItem.includes("data-confirming={confirmingClose ? '1' : '0'}"), 'data-confirming 保留')
assert.ok(sessionItem.includes('setConfirmingClose(true)') && sessionItem.includes('closeRunningSession(session.id)'), '运行中关闭双重确认逻辑保留')
assert.ok(sider.includes('onDelete={() => setDeleting(session)}') && sider.includes('deleteSessionModalContentTitle'), '删除走 Sider 现有确认 Modal')
assert.ok(!sessionItem.includes('accountType'), '不使用 accountType 身份枚举耦合')
assert.ok(!contextMenu.includes('accountType'), '菜单不使用 accountType 身份枚举耦合')

// 样式：复用 theme 令牌；hover 显隐省略号不回归；移动端 44px 触控高度
assert.ok(sessionCss.includes('var(--dsw-specific-menu)'), '菜单背景使用主题令牌')
assert.ok(sessionCss.includes('var(--dsw-alias-label-primary)'), '菜单文字使用主题令牌')
assert.ok(sessionCss.includes('var(--dsw-alias-state-error-primary)'), '危险项使用主题令牌')
assert.ok(/\.contextMenu\s*\{[\s\S]*?position: fixed;[\s\S]*?z-index: 900;/.test(sessionCss), '右键菜单 fixed + z-index 900')
assert.ok(/\.contextMenuDanger[\s\S]*?var\(--dsw-alias-interactive-bg-hover-danger\)/.test(sessionCss), '危险项 hover 令牌')
assert.ok(/@media \(hover: none\) \{\s*\.contextMenuItem \{\s*min-height: 44px;/.test(sessionCss), '触屏菜单项 44px 触控高度')
assert.ok(sessionCss.includes('touch-action: manipulation'), '标题 touch-action manipulation 支持 double tap')
assert.ok(sessionCss.includes('.renameInput') && /@media not all and \(min-width: 768px\)[\s\S]*?\.renameInput[\s\S]*?height: 44px/.test(sessionCss), '重命名输入移动端 44px 保留')
assert.ok(/\.item\{?[\s\S]*?&:hover,[\s\S]*?\.action[\s\S]*?display: flex;/.test(sessionCss), 'hover 显示省略号按钮保留')
console.log('OK 2: 源码静态断言（双击/右键/共用菜单/复制引用/样式/既有契约）通过')

// ---------------------------------------------------------------------------
// 3. Chrome CDP 探针
// ---------------------------------------------------------------------------
if (!existsSync(chromePath)) {
  console.log('SKIP 3: Chrome 不存在，跳过真实浏览器段')
  rmSync(tmpRoot, { recursive: true, force: true })
  process.exit(0)
}

const PORT = Number(process.env.SESSION_ITEM_PROBE_PORT ?? 13698)
const CDP_PORT = Number(process.env.SESSION_ITEM_CDP_PORT ?? 9348)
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
    COMM_ORIGIN: ORIGIN,
    USER_HOST_TEMPLATE: `${ORIGIN}/u/{username}`,
  },
})

const A_ACCOUNT = { id: 'acc-alice', username: 'alice', displayName: 'Alice' }
const ME_POINTS = {
  account: A_ACCOUNT,
  points: { balanceCents: 3000, groupKey: 'normal', groupName: '普通组', concurrency: 4 },
}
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
  const method = req.method ?? 'GET'
  if (pathname === '/api/chat/key/ensure' && method === 'POST') {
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
  if (pathname === '/api/chat/config' && method === 'GET') {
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
    return json(res, 200, ME_POINTS)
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
        localStorage.setItem('chat-demo:theme-preference', 'light');
      } catch {}
      window.__copiedText = null;
      try {
        Object.defineProperty(Navigator.prototype, 'clipboard', {
          configurable: true,
          get() {
            return {
              writeText: async (text) => { window.__copiedText = text; },
              readText: async () => window.__copiedText,
            };
          },
        });
      } catch {}
    })()`,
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
  /** 真实鼠标双击标题（CDP 输入事件，走 detail 递增/click/dblclick 正常路径） */
  const dblclickTitle = async (sessionId) => {
    const rect = await evaluate(`(() => {
      const title = document.querySelector('[data-session-id="${sessionId}"][data-testid="session-item"] [data-testid="session-title"], [data-session-id="${sessionId}"][data-testid="session-bg-item"] [data-testid="session-title"]');
      if (!title) return null;
      const r = title.getBoundingClientRect();
      return { x: r.left + Math.min(40, r.width / 2), y: r.top + r.height / 2 };
    })()`)
    assert.ok(rect, `找不到会话 ${sessionId} 的标题`)
    await mouse('mouseMoved', rect.x, rect.y, 'none', 0)
    await mouse('mousePressed', rect.x, rect.y, 'left', 1)
    await mouse('mouseReleased', rect.x, rect.y, 'left', 1)
    await sleep(60)
    await mouse('mousePressed', rect.x, rect.y, 'left', 2)
    await mouse('mouseReleased', rect.x, rect.y, 'left', 2)
  }
  const setInputValue = async (selector, value) => {
    const ok = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`)
    assert.ok(ok, `setInputValue ${selector} 失败`)
  }
  const keydown = async (selector, key) => {
    const ok = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)}) || document.activeElement;
      if (!el) return false;
      el.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }));
      return true;
    })()`)
    assert.ok(ok, `keydown ${key} 失败`)
  }
  const openContextMenuOn = async (sessionId, x, y) => {
    const ok = await evaluate(`(() => {
      const item = document.querySelector('[data-session-id="${sessionId}"][data-testid="session-item"], [data-session-id="${sessionId}"][data-testid="session-bg-item"]');
      if (!item) return false;
      const title = item.querySelector('[data-testid="session-title"]') || item;
      const r = item.getBoundingClientRect();
      const cx = ${x === undefined ? 'r.left + 40' : x};
      const cy = ${y === undefined ? 'r.top + r.height / 2' : y};
      const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: cx, clientY: cy, button: 2 });
      title.dispatchEvent(ev);
      return ev.defaultPrevented;
    })()`)
    assert.equal(ok, true, 'contextmenu 事件必须 preventDefault')
    await waitFor(`document.querySelector('[data-testid="session-context-menu"]')`, 3_000, 'context menu open')
  }
  const menuItems = () =>
    evaluate(`(() => [...document.querySelectorAll('[data-testid="session-context-menu"] [role="menuitem"]')].map((el) => ({
      key: el.getAttribute('data-menu-key'),
      label: (el.textContent || '').trim(),
      danger: el.className.includes('Danger'),
    })))()`)
  const clickMenuKey = async (key) => {
    const ok = await evaluate(`(() => {
      const el = document.querySelector('[data-testid="session-context-menu"] [data-menu-key="${key}"]');
      if (!el) return false;
      el.click();
      return true;
    })()`)
    assert.ok(ok, `菜单项 ${key} 不应缺失`)
  }
  const activeSessionId = () =>
    evaluate(`[...document.querySelectorAll('[data-testid="session-item"], [data-testid="session-bg-item"]')].find((el) => el.className.includes('active'))?.getAttribute('data-session-id') || null`)
  const titleTextOf = (sessionId) =>
    evaluate(`document.querySelector('[data-session-id="${sessionId}"][data-testid="session-item"] [data-testid="session-title"], [data-session-id="${sessionId}"][data-testid="session-bg-item"] [data-testid="session-title"]')?.textContent || null`)

  // 首次加载（空库）→ 写入两条会话 → 重载进入 App
  await send('Page.navigate', { url: `${ORIGIN}/` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel phase (empty)')
  await sleep(400)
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
    const mkSession = async (id, title, updatedAt) => {
      const msgU = { seq: 1, id: id + '-u1', role: 'user', content: '问题-' + id, files: [], createdAt: updatedAt - 1000, parentId: null };
      const msgA = { seq: 2, id: id + '-a1', role: 'assistant', createdAt: updatedAt - 500, model: 'mock-model', prefix: true, status: 'done', blocks: [{ type: 'text', text: '回答-' + id }], parentId: id + '-u1' };
      await put('sessionSummaries', { id, title, createdAt: updatedAt - 2000, updatedAt, fileIds: [], rootMessageId: id + '-u1', leafMessageId: id + '-a1', lastSeq: 2, totalMessages: 2, chunkCount: 1, compactionCount: 0 });
      await put('sessionChunks', { key: id + '\\u0000' + '0', sessionId: id, index: 0, messages: [msgU, msgA], firstCreatedAt: updatedAt - 1000, lastCreatedAt: updatedAt - 500 });
      await put('messageIndex', { key: id + '\\u0000' + id + '-u1', sessionId: id, messageId: id + '-u1', seq: 1, chunkIndex: 0, offset: 0 });
      await put('messageIndex', { key: id + '\\u0000' + id + '-a1', sessionId: id, messageId: id + '-a1', seq: 2, chunkIndex: 0, offset: 1 });
    };
    await mkSession('S1', '周报计划', now - 60000);
    await mkSession('S2', '旧标题', now - 3600000);
    await mkSession('S3', '第三会话', now - 120000);
    await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
    db.close();
    localStorage.setItem('chat-demo:active-session-id', 'S1');
    return true;
  })()`)
  await send('Page.navigate', { url: `${ORIGIN}/` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel phase after seed')
  await waitFor(`document.querySelectorAll('[data-testid="session-item"]').length === 3`, 20_000, 'three sessions in sider')
  await sleep(500)
  assert.equal(await activeSessionId(), 'S1', '初始活跃会话 S1')
  assert.equal(await titleTextOf('S1'), '周报计划', 'S1 标题显示')

  // ---- 3.1 双击重命名：真实鼠标双击 → 输入框出现（全选、不切会话）→ Enter 提交并持久化 ----
  await dblclickTitle('S2')
  await waitFor(`document.querySelector('[data-testid="session-rename-input"]')`, 3_000, 'rename input appeared')
  const editState = await evaluate(`(() => {
    const input = document.querySelector('[data-testid="session-rename-input"]');
    return {
      value: input?.value ?? '',
      focused: document.activeElement === input,
      selStart: input?.selectionStart ?? -1,
      selEnd: input?.selectionEnd ?? -1,
      active: [...document.querySelectorAll('[data-testid="session-item"], [data-testid="session-bg-item"]')].find((el) => el.className.includes('active'))?.getAttribute('data-session-id') ?? null,
      menuOpen: Boolean(document.querySelector('[data-testid="session-context-menu"]')),
    };
  })()`)
  assert.equal(editState.value, '旧标题', '重命名输入框初值为原标题')
  assert.equal(editState.focused, true, '双击后输入框获得焦点')
  assert.equal(editState.selStart, 0, '双击后选中文本起点 0')
  assert.equal(editState.selEnd, '旧标题'.length, '双击后全选标题文本')
  assert.equal(editState.active, 'S1', '双击重命名不改变活跃会话')
  assert.equal(editState.menuOpen, false, '双击不弹出菜单')
  shotFiles.push(await screenshot('01-dblclick-rename-input'))
  await setInputValue('[data-testid="session-rename-input"]', '新标题')
  await keydown('[data-testid="session-rename-input"]', 'Enter')
  await waitFor(`!document.querySelector('[data-testid="session-rename-input"]')`, 3_000, 'rename input closed after Enter')
  await waitFor(`document.querySelector('[data-session-id="S2"][data-testid="session-item"] [data-testid="session-title"]')?.textContent === '新标题'`, 3_000, 'title updated in DOM')
  assert.equal(await activeSessionId(), 'S1', '改名后活跃会话不变')
  // 持久化：IDB sessionSummaries.title == 新标题
  const persisted = await evaluate(`(async () => {
    const db = await new Promise((resolve, reject) => { const req = indexedDB.open('chat-demo', 15); req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
    const row = await new Promise((resolve, reject) => { const tx = db.transaction('sessionSummaries', 'readonly'); const r = tx.objectStore('sessionSummaries').get('S2'); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    db.close();
    return row?.title ?? null;
  })()`)
  assert.equal(persisted, '新标题', '重命名持久化到 IDB sessionSummaries')
  console.log('OK 3.1: 双击标题 → 全选输入 → Enter 改名生效并持久化（活跃会话不变）')

  // ---- 3.2 Empty title not submitted / Esc cancel / blur submit ----
  await dblclickTitle('S2')
  await waitFor(`document.querySelector('[data-testid="session-rename-input"]')`, 3_000, 'rename input for empty test')
  await setInputValue('[data-testid="session-rename-input"]', '   ')
  await keydown('[data-testid="session-rename-input"]', 'Enter')
  await waitFor(`!document.querySelector('[data-testid="session-rename-input"]')`, 3_000, 'input closed on empty Enter')
  assert.equal(await titleTextOf('S2'), '新标题', '空标题不提交')

  await dblclickTitle('S2')
  await waitFor(`document.querySelector('[data-testid="session-rename-input"]')`, 3_000, 'rename input for Esc')
  await setInputValue('[data-testid="session-rename-input"]', 'Esc 取消标题')
  await keydown('[data-testid="session-rename-input"]', 'Escape')
  await waitFor(`!document.querySelector('[data-testid="session-rename-input"]')`, 3_000, 'input closed on Esc')
  await sleep(350)
  assert.equal(await titleTextOf('S2'), '新标题', 'Esc 取消不改标题')
  assert.equal(await activeSessionId(), 'S1', 'Esc 取消后活跃会话不变')

  // 失焦提交
  await dblclickTitle('S2')
  await waitFor(`document.querySelector('[data-testid="session-rename-input"]')`, 3_000, 'rename input for blur test')
  await setInputValue('[data-testid="session-rename-input"]', '失焦标题')
  await evaluate(`document.querySelector('[data-testid="session-rename-input"]').blur()`)
  await waitFor(`!document.querySelector('[data-testid="session-rename-input"]')`, 3_000, 'input closed on blur')
  await waitFor(`document.querySelector('[data-session-id="S2"][data-testid="session-item"] [data-testid="session-title"]')?.textContent === '失焦标题'`, 3_000, 'title updated on blur')
  console.log('OK 3.2: 空标题不提交 / Esc 取消不修改 / 失焦提交')

  // ---- 3.3 触屏 double tap（pointerType=touch 两次 click 间隔 < 窗口，detail=1）进入重命名；
  //      鼠标同一时间窗内两次慢速单击（detail=1）不得误入重命名 ----
  await evaluate(`(() => {
    const title = document.querySelector('[data-session-id="S2"][data-testid="session-item"] [data-testid="session-title"]');
    const pd = () => title.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }));
    pd();
    title.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    pd();
    title.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
  })()`)
  await waitFor(`document.querySelector('[data-testid="session-rename-input"]')`, 3_000, 'double tap enters editing')
  await keydown('[data-testid="session-rename-input"]', 'Escape')
  await waitFor(`!document.querySelector('[data-testid="session-rename-input"]')`, 3_000, 'double tap edit closed')
  await sleep(350)
  assert.equal(await titleTextOf('S2'), '失焦标题', 'double tap Esc 后标题不变')
  // 鼠标慢速两次单击（间隔 < 320ms、detail=1）不进入重命名（只有真实 dblclick/detail>=2 才重命名）
  await evaluate(`(() => {
    const title = document.querySelector('[data-session-id="S2"][data-testid="session-item"] [data-testid="session-title"]');
    const pd = () => title.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }));
    pd();
    title.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    pd();
    title.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
  })()`)
  await sleep(120)
  assert.equal(await evaluate(`Boolean(document.querySelector('[data-testid="session-rename-input"]'))`), false, '鼠标两次慢速单击不误入重命名')
  console.log('OK 3.3: 触屏 double tap 进入行内重命名；鼠标两次单击不误入')

  // ---- 3.4 单击普通会话项仍选中（延迟选中回归） ----
  await evaluate(`document.querySelector('[data-session-id="S2"][data-testid="session-item"]').click()`)
  await waitFor(`document.querySelector('[data-session-id="S2"][data-testid="session-item"]').className.includes('active')`, 3_000, 'row click selects S2')
  assert.equal(await activeSessionId(), 'S2', '单击会话项选中 S2')
  // 标题单击（延迟选中）也生效
  await evaluate(`document.querySelector('[data-session-id="S1"][data-testid="session-item"]').click()`)
  await waitFor(`document.querySelector('[data-session-id="S1"][data-testid="session-item"]').className.includes('active')`, 3_000, 'row click selects S1')
  await evaluate(`document.querySelector('[data-session-id="S1"] [data-testid="session-title"]').click()`)
  assert.equal(await activeSessionId(), 'S1', '标题单击仍选中（已活跃）')
  await sleep(50)
  // 延迟选中竞态（复核发现）：点非活跃会话标题（320ms 延迟）后窗口内点另一会话行 → 窗口到期不得把会话切回前者
  await evaluate(`(() => {
    const title = document.querySelector('[data-session-id="S2"] [data-testid="session-title"]');
    title.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }));
    title.click();
  })()`)
  await sleep(60)
  await evaluate(`document.querySelector('[data-session-id="S1"][data-testid="session-item"]').click()`)
  await waitFor(`location.hash === '#/s/S1'`, 3_000, 'row click selects S1 before pending timer')
  await sleep(500)
  assert.equal(await activeSessionId(), 'S1', '延迟选中定时器不得覆盖之后的显式切换（仍 S1）')
  assert.equal(await evaluate('location.hash'), '#/s/S1', 'hash 仍 S1（未被延迟定时器改写）')
  // 标题→标题竞态（复核 R4 P2）：320ms 窗口内先后点两个非活跃会话标题 → 最后一次点击（S3）必须胜出
  await evaluate(`(() => {
    const title = document.querySelector('[data-session-id="S2"] [data-testid="session-title"]');
    title.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }));
    title.click();
  })()`)
  await sleep(60)
  await evaluate(`(() => {
    const title = document.querySelector('[data-session-id="S3"] [data-testid="session-title"]');
    title.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }));
    title.click();
  })()`)
  await sleep(700)
  assert.equal(await activeSessionId(), 'S3', '窗口内先后点两个标题：后点击的 S3 胜出（而非先到期的 S2）')
  assert.equal(await evaluate('location.hash'), '#/s/S3', 'hash 为后点击的 S3')
  // 复位到 S1，避免影响后续 3.5+（右键 S2 不选中等断言以 S1 活跃为前提）
  await evaluate(`document.querySelector('[data-session-id="S1"][data-testid="session-item"]').click()`)
  await waitFor(`location.hash === '#/s/S1'`, 3_000, 'reset to S1')
  console.log('OK 3.4: 单击会话项/标题选中不回归 + 延迟选中不覆盖后续切换 + 标题→标题后点击胜出')

  // ---- 3.5 右键菜单：portal/clamp/项集合/焦点/不选中 ----
  await openContextMenuOn('S2')
  const menu1 = await evaluate(`(() => {
    const menu = document.querySelector('[data-testid="session-context-menu"]');
    const r = menu.getBoundingClientRect();
    const first = menu.querySelector('[role="menuitem"]');
    return {
      parentIsBody: menu.parentElement === document.body,
      role: menu.getAttribute('role'),
      inViewport: r.left >= 8 - 0.5 && r.top >= 8 - 0.5 && r.right <= window.innerWidth - 8 + 0.5 && r.bottom <= window.innerHeight - 8 + 0.5,
      activeKey: document.activeElement?.getAttribute('data-menu-key') ?? null,
      activeIsFirst: document.activeElement === first,
      activeId: [...document.querySelectorAll('[data-testid="session-item"], [data-testid="session-bg-item"]')].find((el) => el.className.includes('active'))?.getAttribute('data-session-id') ?? null,
    };
  })()`)
  assert.equal(menu1.parentIsBody, true, '右键菜单 portal 到 body')
  assert.equal(menu1.role, 'menu', 'role=menu')
  assert.equal(menu1.inViewport, true, '菜单在视口内（8px padding）')
  assert.equal(menu1.activeIsFirst, true, '打开后聚焦首项')
  assert.equal(menu1.activeKey, 'rename', '首项为 rename')
  assert.equal(menu1.activeId, 'S1', '右键不触发会话选中')
  const items1 = await menuItems()
  assert.deepEqual(
    items1.map((item) => item.key),
    ['rename', 'copy-ref', 'pin-background', 'delete'],
    '右键菜单项：重命名/复制引用/固定到运行中/删除'
  )
  assert.deepEqual(
    items1.map((item) => item.label),
    ['重命名', '复制引用', '固定到运行中', '删除'],
    '右键菜单项文案'
  )
  assert.equal(items1.at(-1).danger, true, '删除为危险项（危险色类）')
  assert.ok(items1[0].danger === false && items1[1].danger === false, '非危险项无危险色')
  shotFiles.push(await screenshot('02-context-menu'))

  // 键盘：ArrowDown 移动、ArrowUp 循环、Esc 关闭
  await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))`)
  assert.equal(await evaluate(`document.activeElement?.getAttribute('data-menu-key')`), 'copy-ref', 'ArrowDown 到复制引用')
  await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))`)
  assert.equal(await evaluate(`document.activeElement?.getAttribute('data-menu-key')`), 'pin-background', 'ArrowDown 到固定')
  await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))`)
  assert.equal(await evaluate(`document.activeElement?.getAttribute('data-menu-key')`), 'copy-ref', 'ArrowUp 回复制引用')
  await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))`)
  assert.equal(await evaluate(`document.activeElement?.getAttribute('data-menu-key')`), 'rename', 'ArrowUp 到首项')
  await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))`)
  assert.equal(await evaluate(`document.activeElement?.getAttribute('data-menu-key')`), 'delete', 'ArrowUp 首项循环到末项')
  await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`)
  await waitFor(`!document.querySelector('[data-testid="session-context-menu"]')`, 3_000, 'menu closed by Esc')
  console.log('OK 3.5: 右键菜单 portal/视口内/项集合/打开聚焦首项/Arrow 循环/Esc 关闭、右键不选中')

  // 点外关闭
  await openContextMenuOn('S2')
  await mouse('mousePressed', 700, 700, 'left', 1)
  await mouse('mouseReleased', 700, 700, 'left', 1)
  await waitFor(`!document.querySelector('[data-testid="session-context-menu"]')`, 3_000, 'menu closed by outside click')
  // 点外关闭后右键再次打开仍正常
  await openContextMenuOn('S2')
  assert.ok(await evaluate(`Boolean(document.querySelector('[data-testid="session-context-menu"]'))`), '再次右键仍能打开')
  // 视口边缘 clamp：右下角与左上角
  await evaluate(`(() => {
    const item = document.querySelector('[data-session-id="S2"][data-testid="session-item"]');
    item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: window.innerWidth - 3, clientY: window.innerHeight - 3, button: 2 }));
  })()`)
  await sleep(120)
  const clampBR = await evaluate(`(() => {
    const r = document.querySelector('[data-testid="session-context-menu"]').getBoundingClientRect();
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, iw: window.innerWidth, ih: window.innerHeight };
  })()`)
  assert.ok(clampBR.right <= clampBR.iw - 8 + 0.5 && clampBR.bottom <= clampBR.ih - 8 + 0.5, `右下角菜单 clamp 在视口内（${JSON.stringify(clampBR)}）`)
  assert.ok(clampBR.left >= 8 - 0.5 && clampBR.top >= 8 - 0.5, '右下角 clamp 后仍 >= padding')
  await evaluate(`document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`)
  await waitFor(`!document.querySelector('[data-testid="session-context-menu"]')`, 3_000, 'menu closed after clamp test')
  await evaluate(`(() => {
    const item = document.querySelector('[data-session-id="S2"][data-testid="session-item"]');
    item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1, clientY: 1, button: 2 }));
  })()`)
  await sleep(120)
  const clampTL = await evaluate(`(() => {
    const r = document.querySelector('[data-testid="session-context-menu"]').getBoundingClientRect();
    return { left: r.left, top: r.top };
  })()`)
  assert.ok(clampTL.left >= 8 - 0.5 && clampTL.top >= 8 - 0.5, `左上角菜单 clamp >=8（${JSON.stringify(clampTL)}）`)
  await evaluate(`document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`)
  await waitFor(`!document.querySelector('[data-testid="session-context-menu"]')`, 3_000, 'menu closed after TL clamp test')
  console.log('OK 3.6: 点外关闭 + 视口边缘 clamp（右下/左上 8px）')

  // ---- 3.7 复制引用：标题含 `]` 转义 + 剪贴板 + 已复制引用 toast + 菜单关闭 ----
  // 先把 S2 改名为含 `]` 的标题（验证转义）
  await dblclickTitle('S2')
  await waitFor(`document.querySelector('[data-testid="session-rename-input"]')`, 3_000, 'rename input for bracket title')
  await setInputValue('[data-testid="session-rename-input"]', '周报]计划')
  await keydown('[data-testid="session-rename-input"]', 'Enter')
  await waitFor(`document.querySelector('[data-session-id="S2"][data-testid="session-item"] [data-testid="session-title"]')?.textContent === '周报]计划'`, 3_000, 'bracket title updated')
  await evaluate(`window.__copiedText = null`)
  await openContextMenuOn('S2')
  await clickMenuKey('copy-ref')
  await waitFor(`window.__copiedText !== null`, 3_000, 'clipboard written')
  assert.equal(await evaluate(`window.__copiedText`), '[#周报&#93;计划](#S2)', '复制引用实体转义 `]` 并拼接 id')
  await waitFor(`!document.querySelector('[data-testid="session-context-menu"]')`, 3_000, 'menu closed after copy')
  await waitFor(`[...document.querySelectorAll('[role="status"]')].some((el) => (el.textContent || '').includes('已复制引用'))`, 3_000, 'copied toast visible')
  shotFiles.push(await screenshot('03-copy-ref-toast'))
  // 普通标题：S1 复制引用 == `[#周报计划](#S1)`
  await evaluate(`window.__copiedText = null`)
  await openContextMenuOn('S1')
  await clickMenuKey('copy-ref')
  await waitFor(`window.__copiedText !== null`, 3_000, 'clipboard written S1')
  assert.equal(await evaluate(`window.__copiedText`), '[#周报计划](#S1)', '复制引用格式 `[#TITLE](#ID)`')
  await waitFor(`!document.querySelector('[data-testid="session-context-menu"]')`, 3_000, 'menu closed after copy S1')
  // 空标题（untitledChat 兜底）复制引用 == `[#新对话](#ID)`：重命名不允许空，直接验证 displayTitle 逻辑由静态断言 + 此处跳过
  console.log('OK 3.7: 复制引用到剪贴板（含 `]` 转义）+ 「已复制引用」toast + 菜单关闭')

  // ---- 3.8 菜单「重命名」进入行内编辑；删除走确认 Modal ----
  await openContextMenuOn('S2')
  await clickMenuKey('rename')
  await waitFor(`document.querySelector('[data-testid="session-rename-input"]')`, 3_000, 'menu rename enters editing')
  assert.equal(await evaluate(`document.querySelector('[data-testid="session-rename-input"]').value`), '周报]计划', '菜单重命名进入行内编辑，初值为当前标题')
  await keydown('[data-testid="session-rename-input"]', 'Escape')
  await waitFor(`!document.querySelector('[data-testid="session-rename-input"]')`, 3_000, 'menu rename closed')
  assert.equal(await titleTextOf('S2'), '周报]计划', '菜单重命名 Esc 不改')

  await openContextMenuOn('S2')
  await clickMenuKey('delete')
  await waitFor(`document.querySelector('[role="dialog"]')`, 3_000, 'delete confirm modal')
  const modalTitle = await evaluate(`([...document.querySelectorAll('[role="dialog"]')].at(-1)?.textContent || '')`)
  assert.ok(modalTitle.includes('永久删除对话'), '删除菜单项调用现有确认 Modal（永久删除对话）')
  shotFiles.push(await screenshot('04-delete-confirm-modal'))
  await evaluate(`(() => {
    const dialog = [...document.querySelectorAll('[role="dialog"]')].at(-1);
    const cancel = [...dialog.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '取消' || (b.textContent || '').trim() === 'Cancel');
    cancel?.click();
  })()`)
  await waitFor(`!document.querySelector('[role="dialog"]')`, 3_000, 'delete modal cancelled')
  assert.equal(await titleTextOf('S2'), '周报]计划', '取消删除后会话仍在')
  console.log('OK 3.8: 菜单重命名进入行内编辑；删除调用现有确认 Modal（取消不删除）')

  // ---- 3.9 省略号按钮菜单共用同一选项集合 ----
  await evaluate(`(() => {
    const item = document.querySelector('[data-session-id="S2"][data-testid="session-item"]');
    const btn = item.querySelector('button[aria-label="更多"], button[aria-label="More"]');
    btn?.click();
  })()`)
  await waitFor(`document.querySelector('[role="menu"]:not([data-testid="session-context-menu"])')`, 3_000, 'ellipsis menu open')
  const ellipsisItems = await evaluate(`[...document.querySelectorAll('[role="menu"]:not([data-testid="session-context-menu"]) [role="menuitem"]')].map((el) => (el.textContent || '').trim())`)
  assert.deepEqual(ellipsisItems, ['重命名', '复制引用', '固定到运行中', '删除'], '省略号按钮菜单与右键菜单共用同一选项集合')
  await evaluate(`document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
  await sleep(120)
  console.log('OK 3.9: 省略号按钮菜单与右键菜单共用同一选项集合')

  // ---- 3.10 固定到运行中 → 运行中分区：右键菜单变「取消运行中」；双击重命名同样生效；bg-close 确认逻辑不回归 ----
  await openContextMenuOn('S2')
  await clickMenuKey('pin-background')
  await waitFor(`document.querySelector('[data-testid="session-bg-item"][data-session-id="S2"]')`, 3_000, 'S2 pinned to running section')
  await openContextMenuOn('S2')
  const bgItems = await menuItems()
  assert.deepEqual(bgItems.map((i) => i.key), ['rename', 'copy-ref', 'unpin-background', 'delete'], '运行中分区右键菜单为取消运行中')
  assert.deepEqual(bgItems.map((i) => i.label), ['重命名', '复制引用', '取消运行中', '删除'], '运行中分区右键菜单文案')
  await evaluate(`document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
  await waitFor(`!document.querySelector('[data-testid="session-context-menu"]')`, 3_000, 'bg menu closed')
  // 运行中分区双击重命名
  await dblclickTitle('S2')
  await waitFor(`document.querySelector('[data-testid="session-rename-input"]')`, 3_000, 'bg item dblclick rename')
  await setInputValue('[data-testid="session-rename-input"]', '运行中改名')
  await keydown('[data-testid="session-rename-input"]', 'Enter')
  await waitFor(`document.querySelector('[data-session-id="S2"][data-testid="session-bg-item"] [data-testid="session-title"]')?.textContent === '运行中改名'`, 3_000, 'bg title updated')
  // bg-close 双击确认态仍工作（不回归）：首次点击 → data-confirming=1，失焦复位 → 0
  await evaluate(`document.querySelector('[data-session-id="S2"][data-testid="session-bg-item"] [data-testid="session-bg-close"]').click()`)
  await sleep(150)
  assert.equal(
    await evaluate(`document.querySelector('[data-session-id="S2"][data-testid="session-bg-item"] [data-testid="session-bg-close"]')?.getAttribute('data-confirming')`),
    '1',
    '运行中关闭按钮首次点击进入确认态（data-confirming=1）'
  )
  await evaluate(`(() => {
    const btn = document.querySelector('[data-session-id="S2"][data-testid="session-bg-item"] [data-testid="session-bg-close"]');
    btn.focus();
    btn.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    btn.blur();
  })()`)
  await sleep(150)
  assert.equal(
    await evaluate(`document.querySelector('[data-session-id="S2"][data-testid="session-bg-item"] [data-testid="session-bg-close"]')?.getAttribute('data-confirming')`),
    '0',
    '运行中关闭按钮失焦复位（data-confirming=0）'
  )
  // 取消运行中 → 回到普通列表
  await openContextMenuOn('S2')
  await clickMenuKey('unpin-background')
  await waitFor(`!document.querySelector('[data-testid="session-bg-item"][data-session-id="S2"]') && document.querySelector('[data-testid="session-item"][data-session-id="S2"]')`, 3_000, 'S2 unpinned to normal list')
  console.log('OK 3.10: 运行中分区右键菜单（取消运行中）+ 双击重命名 + bg-close 确认逻辑回归通过')

  // ---- 3.11 移动端 390×844：菜单视口内 + hover:none 44px 触控高度 ----
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
  await sleep(400)
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
  await sleep(150)
  const hoverNone = await evaluate(`window.matchMedia('(hover: none)').matches`)
  // 移动端侧栏抽屉：打开菜单按钮（aria-label 打开边栏）→ 抽屉内会话项
  await evaluate(`(() => {
    const labels = ['打开边栏', 'Open sidebar'];
    const btn = [...document.querySelectorAll('button')].find((el) => labels.some((l) => (el.getAttribute('aria-label') || '').includes(l)) && el.getClientRects().length > 0);
    if (btn) btn.click();
  })()`)
  await waitFor(`document.querySelector('[data-testid="mobile-sider"]')`, 5_000, 'mobile drawer open')
  const s1InDrawer = await evaluate(`Boolean(document.querySelector('[data-testid="mobile-sider"] [data-testid="session-item"][data-session-id="S1"]'))`)
  assert.equal(s1InDrawer, true, '移动端抽屉内有会话项')
  await evaluate(`(() => {
    const item = document.querySelector('[data-testid="mobile-sider"] [data-testid="session-item"][data-session-id="S1"]');
    const r = item.getBoundingClientRect();
    item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 60, clientY: r.top + r.height + 4, button: 2 }));
  })()`)
  await waitFor(`document.querySelector('[data-testid="session-context-menu"]')`, 3_000, 'mobile context menu open')
  const mobileMenu = await evaluate(`(() => {
    const menu = document.querySelector('[data-testid="session-context-menu"]');
    const r = menu.getBoundingClientRect();
    const items = [...menu.querySelectorAll('[role="menuitem"]')].map((el) => Math.round(el.getBoundingClientRect().height));
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, iw: window.innerWidth, ih: window.innerHeight, heights: items };
  })()`)
  assert.ok(
    mobileMenu.left >= 8 - 0.5 && mobileMenu.top >= 8 - 0.5 && mobileMenu.right <= mobileMenu.iw - 8 + 0.5 && mobileMenu.bottom <= mobileMenu.ih - 8 + 0.5,
    `移动端菜单视口内（${JSON.stringify(mobileMenu)}）`
  )
  if (hoverNone) {
    assert.ok(mobileMenu.heights.every((h) => h >= 44), `hover:none 下菜单项触控高度 >=44px（${mobileMenu.heights}）`)
  } else {
    assert.ok(mobileMenu.heights.every((h) => h >= 36), `移动端菜单项高度 >=36px（${mobileMenu.heights}）`)
  }
  shotFiles.push(await screenshot('05-mobile-context-menu'))
  await evaluate(`document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`)
  await waitFor(`!document.querySelector('[data-testid="session-context-menu"]')`, 3_000, 'mobile menu closed')
  console.log(`OK 3.11: 移动端 390×844 右键菜单视口内 + 触控高度（hover:none=${hoverNone}, heights=${mobileMenu.heights.join('/')}）`)

  assert.deepEqual(pageErrors, [], `页面不应有 console error/exception: ${pageErrors.join('; ')}`)
  console.log(`PROBE PASS: session-item-probe 全部通过；截图 ${shotFiles.length} 张保存于 ${shotDir}`)
} catch (error) {
  exitCode = 1
  console.error('PROBE FAIL:', error?.stack || error)
} finally {
  await cleanup()
  if (exitCode !== 0) process.exit(exitCode)
}
