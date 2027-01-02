/**
 * 上架交接（listing handoff）探针：Node 解码矩阵 + 真实构建 Chrome CDP。
 *   node scripts/listing-handoff-probe.mjs
 *
 * Node 段：
 * - decodeListing：合法 listing（UTF-8 中文/emoji、description 可选、无 tiers）、price 回退
 *   （priceCents 无效 → tiers[0].priceCents）、seller 校验（一致/不一致/未登录）；
 * - 非法矩阵：缺失/空、超长、base64 非法、UTF-8 非法、JSON 非法、非对象、v≠1、名称缺失/空/过长、
 *   描述类型/过长、卖家类型/过长、tiers 非数组/过多/缺 label/价格非法、价格全部非法 → 均可读错误且不抛异常。
 * Chrome 段（dist 真实构建 + mock Hive API）：
 * - 合法深链 `#/trade?panel=trade&tab=products&listing=<valid>`：打开卖家商品页并预填
 *   名称/描述/价格，URL 清理掉 listing 参数；截图；
 * - 非法深链：显示可读错误 trade-listing-error，表单不预填、不白屏、页面无异常；
 * - 卖家不一致深链：提示「该上架包属于 @bob，你当前是 @alice」且仍预填；
 * - 上架成功（设置交易密码 → 提交）：成功提示旁显示 productId + 复制按钮（navigator.clipboard mock），
 *   截图。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmpRoot = path.join(root, 'tmp', 'listing-handoff-probe')
const shotDir = '/private/tmp/listing-handoff-shots'
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
rmSync(tmpRoot, { recursive: true, force: true })
mkdirSync(tmpRoot, { recursive: true })
mkdirSync(shotDir, { recursive: true })

// ---------------------------------------------------------------------------
// 1. Node 段：编译 listingHandoff.ts 并导入
// ---------------------------------------------------------------------------
const nodeOut = path.join(tmpRoot, 'node-build')
mkdirSync(nodeOut, { recursive: true })
execFileSync(
  path.join(root, 'node_modules', '.bin', 'tsc'),
  [
    '--ignoreConfig',
    path.join(root, 'src/app/router.ts'),
    path.join(root, 'src/components/trade/listingHandoff.ts'),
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
  { cwd: root, stdio: 'pipe' }
)
const { decodeListing, listingSellerMismatch } = await import(
  pathToFileURL(path.join(nodeOut, 'components/trade/listingHandoff.js')).href
)
const { parseRoute } = await import(pathToFileURL(path.join(nodeOut, 'app/router.js')).href)

const encodeListing = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url')
const rawEncode = (bytes) => Buffer.from(bytes).toString('base64url')
const expectOk = (raw, label) => {
  const result = decodeListing(raw)
  assert.equal(result.ok, true, `${label}: 应合法，实际 ${JSON.stringify(result)}`)
  return result.listing
}
const expectErr = (raw, label) => {
  const result = decodeListing(raw)
  assert.equal(result.ok, false, `${label}: 应非法，实际 ${JSON.stringify(result)}`)
  assert.ok(typeof result.error === 'string' && result.error.length > 0, `${label}: 应有可读错误`)
  return result.error
}

let passed = 0
const pass = (name) => {
  passed += 1
  console.log(`PASS node: ${name}`)
}

{
  // 路由解析：listing 参数保留原始串，角色强制 seller
  const deep = parseRoute('#/trade?panel=trade&tab=products&listing=ABC_-123')
  assert.equal(deep.kind, 'home')
  assert.equal(deep.trade?.role, 'seller')
  assert.equal(deep.trade?.tab, 'products')
  assert.equal(deep.trade?.listing, 'ABC_-123')
  assert.equal(parseRoute('#/s/s1?panel=trade&tab=products&listing=xyz').trade?.listing, 'xyz')
  assert.equal(parseRoute('#/s/s1?panel=trade&tab=products').trade?.listing, undefined)
  pass('parseRoute 支持 listing 参数并保留原始串')
}

{
  // 合法：完整契约样例（UTF-8 中文）
  const raw = encodeListing({
    v: 1,
    productName: '体彩预测服务',
    description: '可选',
    seller: 'alice',
    priceCents: 100,
    tiers: [{ label: '单注许愿', priceCents: 100 }],
  })
  assert.equal(raw.includes('='), false, 'base64url 无 padding')
  const listing = expectOk(raw, '完整样例')
  assert.equal(listing.productName, '体彩预测服务')
  assert.equal(listing.description, '可选')
  assert.equal(listing.seller, 'alice')
  assert.equal(listing.priceCents, 100)
  assert.equal(listing.tiers?.[0]?.label, '单注许愿')
  pass('合法完整样例 + UTF-8 中文 + base64url 无 padding')
}

{
  // 合法：无 tiers、无 description（seller 必填）；emoji UTF-8
  const listing = expectOk(
    encodeListing({ v: 1, productName: '占卜🔮服务', seller: 'alice', priceCents: 1 }),
    '无 tiers 最少字段'
  )
  assert.equal(listing.productName, '占卜🔮服务')
  assert.equal(listing.description, undefined)
  assert.equal(listing.seller, 'alice')
  assert.equal(listing.tiers, undefined)
  assert.equal(listing.priceCents, 1)
  const missingSeller = decodeListing(encodeListing({ v: 1, productName: '占卜🔮服务', priceCents: 1 }))
  assert.equal(missingSeller.ok, false, '缺 seller 必须判非法（与 CONTRACTS §8 / Go 端一致）')
  pass('无 tiers/description + seller 必填 + emoji UTF-8 + price 下限')
}

{
  // 合法：priceCents 有效优先于 tiers[0]
  const listing = expectOk(
    encodeListing({
      v: 1,
      productName: '优先直价',
      seller: 'alice',
      priceCents: 250,
      tiers: [{ label: '档位', priceCents: 999 }],
    }),
    'priceCents 优先'
  )
  assert.equal(listing.priceCents, 250)
  pass('priceCents 有效时优先于 tiers[0].priceCents')
}

{
  // 价格回退：priceCents 缺失/无效 → tiers[0].priceCents
  for (const bad of [undefined, null, 0, -5, 1.5, '100', 100000001]) {
    const listing = expectOk(
      encodeListing({
        v: 1,
        productName: '回退价格',
        seller: 'alice',
        ...(bad !== undefined ? { priceCents: bad } : {}),
        tiers: [{ label: '第一档', priceCents: 321 }],
      }),
      `price 回退 ${String(bad)}`
    )
    assert.equal(listing.priceCents, 321, `price 回退 ${String(bad)}`)
  }
  pass('priceCents 无效时回退 tiers[0].priceCents（缺失/null/0/负/小数/字符串/超上限）')
}

{
  // seller 校验提示
  assert.equal(listingSellerMismatch({ seller: 'alice' }, 'alice'), null)
  assert.equal(listingSellerMismatch({ seller: '@Alice' }, 'alice'), null)
  assert.equal(listingSellerMismatch({ seller: 'alice' }, null), null)
  const msg = listingSellerMismatch({ seller: 'alice' }, 'bob')
  assert.equal(msg, '该上架包属于 @alice，你当前是 @bob')
  pass('seller 校验：一致/@前缀大小写/未登录不提示，不一致给可读提示')
}

{
  // 非法矩阵
  const cases = [
    ['缺失/null', null],
    ['undefined', undefined],
    ['空串', ''],
    ['base64 非法字符', '!!!not-base64!!!'],
    ['base64 含 padding', Buffer.from('{"v":1}').toString('base64')],
    ['base64 长度非法(len%4=1)', 'A'],
    ['UTF-8 非法字节', rawEncode([0xff, 0xfe, 0xfd])],
    ['JSON 非法', Buffer.from('{not json', 'utf8').toString('base64url')],
    ['JSON 非对象（数组）', encodeListing([1, 2])],
    ['JSON 非对象（字符串）', encodeListing('hello')],
    ['v 缺失', encodeListing({ productName: 'x', priceCents: 1 })],
    ['v≠1', encodeListing({ v: 2, productName: 'x', priceCents: 1 })],
    ['名称缺失', encodeListing({ v: 1, seller: 'alice', priceCents: 1 })],
    ['名称为空', encodeListing({ v: 1, seller: 'alice', productName: '   ', priceCents: 1 })],
    ['名称非字符串', encodeListing({ v: 1, seller: 'alice', productName: 123, priceCents: 1 })],
    ['名称过长', encodeListing({ v: 1, seller: 'alice', productName: 'a'.repeat(81), priceCents: 1 })],
    ['描述非字符串', encodeListing({ v: 1, seller: 'alice', productName: 'x', priceCents: 1, description: 1 })],
    ['描述过长', encodeListing({ v: 1, seller: 'alice', productName: 'x', priceCents: 1, description: 'd'.repeat(501) })],
    ['卖家缺失', encodeListing({ v: 1, productName: 'x', priceCents: 1 })],
    ['卖家为空', encodeListing({ v: 1, productName: 'x', priceCents: 1, seller: '   ' })],
    ['卖家非字符串', encodeListing({ v: 1, productName: 'x', priceCents: 1, seller: 1 })],
    ['卖家过长', encodeListing({ v: 1, productName: 'x', priceCents: 1, seller: 's'.repeat(65) })],
    ['tiers 非数组', encodeListing({ v: 1, seller: 'alice', productName: 'x', priceCents: 1, tiers: '[]' })],
    ['tiers 过多', encodeListing({ v: 1, seller: 'alice', productName: 'x', priceCents: 1, tiers: Array.from({ length: 21 }, (_, i) => ({ label: `t${i}`, priceCents: 1 })) })],
    ['tiers 缺 label', encodeListing({ v: 1, seller: 'alice', productName: 'x', priceCents: 1, tiers: [{ priceCents: 1 }] })],
    ['tiers label 为空', encodeListing({ v: 1, seller: 'alice', productName: 'x', priceCents: 1, tiers: [{ label: ' ', priceCents: 1 }] })],
    ['tiers 价格非法', encodeListing({ v: 1, seller: 'alice', productName: 'x', priceCents: 1, tiers: [{ label: 't', priceCents: 0 }] })],
    ['价格全部缺失', encodeListing({ v: 1, seller: 'alice', productName: 'x' })],
    ['价格全部非法（price+tiers）', encodeListing({ v: 1, seller: 'alice', productName: 'x', priceCents: -1, tiers: [{ label: 't', priceCents: 0 }] })],
    ['价格超上限', encodeListing({ v: 1, seller: 'alice', productName: 'x', priceCents: 100000001 })],
    ['原始串超长', 'A'.repeat(8193)],
  ]
  for (const [label, raw] of cases) {
    const error = expectErr(raw, label)
    assert.ok(error.length > 0, label)
  }
  pass(`非法矩阵 ${cases.length} 项全部返回可读错误且不抛异常`)
}

if (!existsSync(chromePath)) {
  console.log(`SKIP chrome: Chrome 不存在；Node 段已通过 ${passed} 项`)
  rmSync(tmpRoot, { recursive: true, force: true })
  process.exit(0)
}

// ---------------------------------------------------------------------------
// 2. Chrome 段：真实构建 + mock Hive API
// ---------------------------------------------------------------------------
const PORT = Number(process.env.LISTING_HANDOFF_PROBE_PORT ?? 13711)
const CDP_PORT = Number(process.env.LISTING_HANDOFF_PROBE_CDP_PORT ?? 9371)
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

const ALICE = { id: 'acc-alice', username: 'alice', displayName: 'Alice' }
let tradePasswordRegistered = false
const readJsonBody = (req) =>
  new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}) } catch { resolve({}) }
    })
  })
const json = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' })
  res.end(JSON.stringify(body))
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
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', ORIGIN)
  const pathname = url.pathname
  const method = req.method ?? 'GET'
  if (pathname.startsWith('/api/')) {
    if (pathname === '/api/chat/key/ensure' && method === 'POST') {
      return json(res, 200, { bound: true, apiKey: 'mock-key', baseUrl: `${ORIGIN}/v1`, groupKey: 'normal', groupName: '普通组', balanceCents: 3000, concurrency: 4 })
    }
    if (pathname === '/api/chat/config') {
      return json(res, 200, {
        config: { enabled: true, baseUrl: `${ORIGIN}/v1`, model: 'mock-model', models: [{ id: 'mock-model' }] },
        key: { bound: true, groupKey: 'normal', groupName: '普通组', balanceCents: 3000, concurrency: 4 },
        account: ALICE,
      })
    }
    if (pathname === '/api/chat/public-config') {
      return json(res, 200, { enabled: true, baseUrl: `${ORIGIN}/v1`, model: 'mock-model', models: ['mock-model'] })
    }
    if (pathname === '/api/me/attributes/trade_password') {
      const auth = String(req.headers['authorization'] ?? '')
      if (!auth.replace(/^Bearer\s+/i, '')) return json(res, 401, { code: 'E_UNAUTHENTICATED', message: '请先登录' })
      if (method === 'GET') {
        if (!tradePasswordRegistered) return json(res, 404, { code: 'E_NOT_FOUND', message: '未设置交易密码' })
        return json(res, 200, { key: 'trade_password', value: { v: 1, alg: 'PBKDF2-HMAC-SHA256', iterations: 600000, salt: `fde2e-trade-verifier-v1:${ALICE.id}`, hash: 'mock-hash' }, updatedAt: new Date().toISOString() })
      }
      if (method === 'PUT') {
        const body = await readJsonBody(req)
        if (!body?.value || body.value.v !== 1) return json(res, 400, { code: 'E_VALIDATION', message: 'verifier 形状不合法' })
        tradePasswordRegistered = true
        return json(res, 200, { key: 'trade_password', value: body.value, updatedAt: new Date().toISOString() })
      }
    }
    if (pathname === '/api/chat/points/me') {
      return json(res, 200, { account: ALICE, points: { balanceCents: 3000, groupKey: 'normal', groupName: '普通组', concurrency: 4 } })
    }
    if (pathname === '/api/chat/points/intents') return json(res, 200, { items: [] })
    if (pathname === '/api/chat/points/ledger') return json(res, 200, { items: [], total: 0 })
    if (pathname.startsWith('/api/chat/points/')) return json(res, 200, { items: [], total: 0 })
    return json(res, 404, { code: 'NOT_FOUND', message: 'mock: not found' })
  }
  if (pathname.startsWith('/u/') && pathname.endsWith('/goods/')) return json(res, 200, { items: [], total: 0 })
  if (pathname.startsWith('/v1/models')) return json(res, 200, { data: [{ id: 'mock-model', display_name: 'Mock Model' }] })
  if (pathname.startsWith('/v1/')) return json(res, 200, {})
  let filePath = path.join(distDir, pathname === '/' ? 'index.html' : pathname)
  if (!existsSync(filePath) || !filePath.startsWith(distDir)) filePath = path.join(distDir, 'index.html')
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
    throw new Error(`evaluate failed: ${JSON.stringify(result.exceptionDetails.exception?.description ?? result.exceptionDetails)}`)
  }
  return result.result?.value
}
const waitFor = async (expression, timeoutMs = 15_000, label = expression) => {
  const start = Date.now()
  for (;;) {
    try {
      if (await evaluate(`Boolean(${expression})`)) return
    } catch {}
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timeout: ${label}`)
    await sleep(120)
  }
}
const clickTestId = async (testid) => {
  const ok = await evaluate(`(() => {
    const el = document.querySelector('[data-testid="${testid}"]');
    if (!el || el.disabled) return false;
    el.click();
    return true;
  })()`)
  assert.ok(ok, `click ${testid} 失败`)
}
const setNativeValue = async (selector, value) => {
  const ok = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`)
  assert.ok(ok, `set value ${selector} 失败`)
}
const screenshot = async (name) => {
  const result = await send('Page.captureScreenshot', { format: 'png' })
  const file = path.join(shotDir, `${name}.png`)
  writeFileSync(file, Buffer.from(result.data, 'base64'))
  return file
}
const readForm = () =>
  evaluate(`(() => ({
    name: document.querySelector('[data-testid="trade-product-name"]')?.value ?? null,
    price: document.querySelector('[data-testid="trade-product-price"]')?.value ?? null,
    desc: document.querySelector('[data-testid="trade-product-desc"]')?.value ?? null,
    hash: location.hash,
    error: document.querySelector('[data-testid="trade-listing-error"]')?.textContent ?? '',
    mismatch: document.querySelector('[data-testid="trade-listing-seller-mismatch"]')?.textContent ?? '',
    prefilled: document.querySelector('[data-testid="trade-listing-prefilled"]')?.textContent ?? '',
    panel: Boolean(document.querySelector('[data-testid="trade-panel"]')),
    role: document.querySelector('[data-testid="trade-panel"]')?.getAttribute('data-role') ?? '',
    maxNameLen: document.querySelector('[data-testid="trade-product-name"]')?.getAttribute('maxlength') ?? '',
  }))()`)

const pageErrors = []
const shotFiles = []
const cleanup = async () => {
  try { chrome.kill('SIGKILL') } catch {}
  try { server.closeAllConnections?.() } catch {}
  await new Promise((resolve) => server.close(resolve))
  await sleep(200)
  rmSync(tmpRoot, { recursive: true, force: true })
  rmSync(chromeUserDir, { recursive: true, force: true })
  rmSync(distDir, { recursive: true, force: true })
}

const validListing = encodeListing({
  v: 1,
  productName: '体彩预测服务·验证版',
  description: '来自许愿器上架交接',
  seller: 'alice',
  priceCents: 100,
  tiers: [{ label: '单注许愿', priceCents: 100 }],
})
const mismatchListing = encodeListing({
  v: 1,
  productName: '别人的许愿',
  description: '卖家不一致提示测试',
  seller: 'bob',
  priceCents: 77,
})
const invalidListing = Buffer.from('{"v":2,"productName":"坏包","priceCents":10}', 'utf8').toString('base64url')
const validUrl = `${ORIGIN}/#/trade?panel=trade&tab=products&listing=${validListing}`
const mismatchUrl = `${ORIGIN}/#/trade?panel=trade&tab=products&listing=${mismatchListing}`
const invalidUrl = `${ORIGIN}/#/trade?panel=trade&tab=products&listing=${invalidListing}`

try {
  let wsUrl = null
  for (let i = 0; i < 80; i += 1) {
    await sleep(150)
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()
      const page = list.find((item) => item.type === 'page')
      if (page?.webSocketDebuggerUrl) { wsUrl = page.webSocketDebuggerUrl; break }
    } catch {}
  }
  assert.ok(wsUrl, 'Chrome CDP 不可用')
  ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
  ws.onmessage = (event) => {
    let msg
    try { msg = JSON.parse(event.data) } catch { return }
    if (msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)))
      else entry.resolve(msg.result)
      return
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      pageErrors.push(String(msg.params?.exceptionDetails?.exception?.description ?? msg.params?.exceptionDetails?.text))
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      const text = (msg.params.args ?? []).map((arg) => arg.value ?? arg.description ?? '').join(' ')
      if (text) pageErrors.push(text)
    }
  }
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      try {
        localStorage.setItem('chat-demo:hive-token', 'mock-token');
        localStorage.setItem('chat-demo:hive-account', JSON.stringify(${JSON.stringify(ALICE)}));
        localStorage.setItem('chat-demo:locale', 'zh-CN');
        localStorage.setItem('chat-demo:sider-collapsed', 'false');
        localStorage.setItem('chat-demo:theme-preference', 'light');
      } catch {}
      // 稳定 mock 剪贴板，便于断言复制成功路径
      try {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async (text) => { window.__copiedText = text } },
        });
      } catch {}
    })()`,
  })

  // ---- 2.1 合法深链：预填表单 + URL 清理 ----
  await send('Page.navigate', { url: validUrl })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel phase')
  await waitFor(`document.querySelector('[data-testid="trade-panel"]')`, 20_000, 'trade panel via deep link')
  await waitFor(`document.querySelector('[data-testid="trade-product-name"]')`, 10_000, 'create form')
  await waitFor(
    `document.querySelector('[data-testid="trade-product-name"]')?.value === ${JSON.stringify('体彩预测服务·验证版')}`,
    6_000,
    'prefilled name'
  )
  await sleep(400)
  const prefill = await readForm()
  assert.equal(prefill.name, '体彩预测服务·验证版', '名称预填')
  assert.equal(prefill.desc, '来自许愿器上架交接', '描述预填')
  assert.equal(prefill.price, '100', '价格预填（分=积分整数）')
  assert.equal(prefill.role, 'seller', 'listing 深链进入卖家视图')
  assert.equal(prefill.panel, true, '交易面板可见')
  assert.equal(prefill.error, '', '合法 listing 无错误提示')
  assert.equal(prefill.mismatch, '', '同卖家无提示')
  assert.ok(prefill.prefilled.includes('@alice'), `同卖家显示预填来源提示：${prefill.prefilled}`)
  assert.equal(prefill.hash.includes('listing='), false, `URL 应清理 listing 参数：${prefill.hash}`)
  assert.ok(prefill.hash.includes('panel=trade'), '仍保留交易面板参数')
  assert.ok(prefill.hash.includes('tab=products'), '仍保留 tab=products')
  shotFiles.push(await screenshot('01-listing-prefill'))
  console.log(`PASS chrome: 合法深链预填表单（名称/描述/价格）且 URL 清理 listing 参数（hash=${prefill.hash}）`)

  // ---- 2.2 刷新后不再二次弹（listing 已清理，表单回到默认示例值，无错误） ----
  await send('Page.reload', { ignoreCache: true })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel phase after reload')
  await waitFor(`document.querySelector('[data-testid="trade-product-name"]')`, 20_000, 'create form after reload')
  await sleep(300)
  const reloaded = await readForm()
  assert.equal(reloaded.name, '加法器', '刷新后无 listing 参数：不二次预填（默认示例值）')
  assert.equal(reloaded.error, '', '刷新后无错误提示')
  assert.equal(reloaded.mismatch, '', '刷新后无卖家提示')
  assert.equal(reloaded.prefilled, '', '刷新后无预填来源提示')
  console.log('PASS chrome: 刷新后不二次预填/不重复提示（URL 清理生效）')

  // ---- 2.3 非法深链：可读错误 + 表单不预填 + 不白屏 ----
  await send('Page.navigate', { url: invalidUrl })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel phase invalid')
  await waitFor(`document.querySelector('[data-testid="trade-panel"]')`, 20_000, 'trade panel invalid')
  await waitFor(`document.querySelector('[data-testid="trade-listing-error"]')`, 10_000, 'listing error visible')
  await sleep(300)
  const invalid = await readForm()
  assert.ok(invalid.error.includes('上架交接链接无效'), `非法提示文案: ${invalid.error}`)
  assert.equal(invalid.name, '', '非法 listing 不预填名称')
  assert.equal(invalid.desc, '', '非法 listing 不预填描述')
  assert.equal(invalid.price, '', '非法 listing 不预填价格')
  assert.equal(invalid.panel, true, '非法 listing 不白屏（面板仍在）')
  assert.equal(invalid.hash.includes('listing='), false, '非法 listing 也被清理')
  assert.equal(pageErrors.length, 0, `页面不应有异常/console.error: ${pageErrors.join(' | ')}`)
  console.log('PASS chrome: 非法深链显示可读错误、表单不预填、面板不白屏且无页面异常')

  // ---- 2.4 卖家不一致：提示不阻断且仍预填 ----
  await send('Page.navigate', { url: mismatchUrl })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel phase mismatch')
  await waitFor(`document.querySelector('[data-testid="trade-listing-seller-mismatch"]')`, 20_000, 'mismatch notice')
  await sleep(300)
  const mismatch = await readForm()
  assert.ok(
    mismatch.mismatch.includes('该上架包属于 @bob') && mismatch.mismatch.includes('你当前是 @alice'),
    `卖家不一致提示文案: ${mismatch.mismatch}`
  )
  assert.equal(mismatch.name, '别人的许愿', '不一致仍预填（不阻断）')
  assert.equal(mismatch.price, '77', '不一致仍预填价格')
  shotFiles.push(await screenshot('02-listing-seller-mismatch'))
  console.log('PASS chrome: 登录用户名 ≠ listing.seller 显示提示且仍预填（不阻断）')

  // ---- 2.5 合法深链 → 设置交易密码 → 上架成功显示 productId + 复制 ----
  await send('Page.navigate', { url: validUrl })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel phase success')
  await waitFor(`document.querySelector('[data-testid="trade-product-name"]')?.value === ${JSON.stringify('体彩预测服务·验证版')}`, 20_000, 'prefill again')
  // 清理上架表单里默认的 schema（列表有 2 个字段不影响提交）；设置交易密码
  // 紧凑外壳（change chat-trade-panel-compact-shell）：密码次级操作收进状态条弹层，
  // 先展开「交易密码」chip 再点设置入口（断言强度不变：仍需打开弹层并出现设置按钮）。
  await clickTestId('trade-key-chip')
  await waitFor(`document.querySelector('[data-testid="trade-key-popover"] [data-testid="trade-set-password"]')`, 5_000, 'key popover set entry')
  await clickTestId('trade-set-password')
  await waitFor(`document.querySelector('[data-testid="trade-password-dialog"]')`, 8_000, 'password dialog')
  await setNativeValue('[data-testid="trade-password-input"]', 'trade-pass-123456')
  await setNativeValue('[data-testid="trade-password-confirm-input"]', 'trade-pass-123456')
  await clickTestId('trade-password-submit')
  await waitFor(`!document.querySelector('[data-testid="trade-password-dialog"]')`, 25_000, 'password dialog closed')
  await waitFor(`document.querySelector('[data-testid="trade-product-create-submit"]') && !document.querySelector('[data-testid="trade-product-create-submit"]').disabled`, 8_000, 'submit enabled')
  await clickTestId('trade-product-create-submit')
  await waitFor(`document.querySelector('[data-testid="trade-product-create-success"]')`, 20_000, 'create success')
  await waitFor(`document.querySelector('[data-testid="trade-product-id"]')`, 6_000, 'product id shown')
  const created = await evaluate(`(() => ({
    success: document.querySelector('[data-testid="trade-product-create-success"]').textContent,
    id: document.querySelector('[data-testid="trade-product-id"]')?.textContent?.trim() ?? '',
    idRow: Boolean(document.querySelector('[data-testid="trade-product-id-row"]')),
    stalePrefill: Boolean(document.querySelector('[data-testid="trade-listing-prefilled"]')),
    mineId: document.querySelector('[data-testid="trade-product-mine"]')?.getAttribute('data-product-id') ?? '',
    copyBtn: Boolean(document.querySelector('[data-testid="trade-product-id-copy"]')),
  }))()`)
  assert.ok(created.success.includes('已上架商品'), `成功文案: ${created.success}`)
  assert.ok(created.success.includes('体彩预测服务·验证版'), '成功文案含商品名')
  assert.ok(created.id.length > 0, '成功提示旁显示 productId')
  assert.equal(created.idRow, true, '显示 productId 行')
  assert.equal(created.stalePrefill, false, '上架成功后清除上架包预填提示')
  assert.equal(created.id, created.mineId, 'productId 与我的商品列表一致')
  assert.equal(created.copyBtn, true, '显示复制按钮')
  await clickTestId('trade-product-id-copy')
  await waitFor(`document.querySelector('[data-testid="trade-product-id-copy"]')?.textContent === '已复制'`, 4_000, 'copy state')
  const copied = await evaluate(`window.__copiedText`)
  assert.equal(copied, created.id, '复制内容为 productId')
  await evaluate(`(() => {
    const el = document.querySelector('[data-testid="trade-product-create-success"]');
    if (el) el.scrollIntoView({ block: 'center' });
    return true;
  })()`)
  await sleep(250)
  shotFiles.push(await screenshot('03-listing-success-productid'))
  console.log(`PASS chrome: 上架成功显示 productId（${created.id}）并可一键复制`)

  assert.equal(pageErrors.length, 0, `页面不应有异常/console.error: ${pageErrors.join(' | ')}`)
  console.log(`PROBE PASS: listing-handoff-probe 全部通过（Node ${passed} 项 + Chrome 5 项）；截图 ${shotFiles.length} 张保存于 ${shotDir}`)
} finally {
  await cleanup()
}
process.exit(0)
