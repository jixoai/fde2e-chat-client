/**
 * 充值直达二维码 UI 探针（真实 Chrome CDP + 本地 mock Hive API + rspack 打包 dist）：
 *   node scripts/recharge-ui-probe.mjs
 *
 * 覆盖（Owner 2027-01-01 反馈：点「去支付」应直接给二维码，而不是先输入金额；去掉裸露 chat-points 标签）：
 * 1) 静态断言：HiveAccountDialog 不再含手动金额面板/状态/函数/i18n key；走 createRechargeOrderAutoAmount；
 *    单分类隐藏标签行、多分类 chat-points 友好名称；i18n zh/en key 同步；
 * 2) mock Hive API：单分类 chat-points、商品 qrPoolCount=0；创建订单第一次 409「该金额正在被占用或冷却中」，
 *    第二次带新 amountCents 200 返回 checkoutUrl（本机 loopback QR SVG）；
 * 3) 打开账号弹窗 → 充值视图：无 account-topup-manual / 无金额输入框 / 无 chat-points 原始标签；
 * 4) 点 account-topup-buy-<id> 直达订单面板 account-topup-order + 二维码 img（checkoutQrUrl.qr.svg 可加载）；
 *    两次 POST：amountCents 1000（409 被占）→ 999（成功、新幂等键）；应付 ¥9.99；无手动面板；
 * 5) 截图：/private/tmp/recharge-ui-shots/（桌面 1440×900 充值视图/订单二维码、移动 390×844 订单二维码）；
 * 6) 反向突变自证（--mutate=manual-panel|category-tab|no-retry）：临时改源码 → 子探针必须失败 → 还原。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmpRoot = path.join(root, 'tmp', 'recharge-ui-probe')
const shotDir = '/private/tmp/recharge-ui-shots'

// 反向突变自证（可选，--mutate=<name>）：临时改源码 → 本轮探针必须失败 → 还原源码 → 退出 0 报告 MUTATION OK。
const mutateArg = process.argv.find((arg) => arg.startsWith('--mutate='))
const mutateName = mutateArg?.slice('--mutate='.length)
const MUTATIONS = {
  // 恢复旧行为：池为空时不创建订单（旧代码在这里打开手动金额面板）→ 探针等不到订单面板/二维码。
  'manual-panel': {
    file: 'src/components/auth/HiveAccountDialog.tsx',
    from: `      // 池可用走池分配；池为空也直接自动选金额下单（不再要求用户输入金额）。
      setWatchInfo({ productId: product.id, product })
      await createOrderFlow(product, {}, seq)`,
    to: `      if (product.qrPoolCount === 0) {
        return
      }
      setWatchInfo({ productId: product.id, product })
      await createOrderFlow(product, {}, seq)`,
  },
  // 恢复单分类也渲染标签行 → 探针看到 account-topup-category-chat-points / chat-points。
  'category-tab': {
    file: 'src/services/rechargeCategories.ts',
    from: 'export const shouldShowRechargeCategoryTabs = (categoryCount: number): boolean => categoryCount > 1',
    to: 'export const shouldShowRechargeCategoryTabs = (categoryCount: number): boolean => categoryCount > 0',
  },
  // 去掉 409 金额占用重试：第一次被占用即失败 → 探针等不到订单面板。
  'no-retry': {
    file: 'src/services/rechargeAmounts.ts',
    from: `      if (isAmountBusyError(err)) {
        return null
      }`,
    to: `      if (isAmountBusyError(err)) {
        return { status: 'failed', reason: 'error', error: err }
      }`,
  },
}

if (mutateName) {
  const m = MUTATIONS[mutateName]
  if (!m) {
    console.error(`未知突变: ${mutateName}`)
    process.exit(1)
  }
  const filePath = path.join(root, m.file)
  const original = readFileSync(filePath, 'utf8')
  if (!original.includes(m.from)) {
    console.error(`突变锚点不存在: ${m.file}`)
    process.exit(1)
  }
  writeFileSync(filePath, original.replace(m.from, m.to))
  let failed = false
  try {
    execFileSync(process.execPath, [fileURLToPath(import.meta.url)], {
      cwd: root,
      stdio: 'pipe',
      encoding: 'utf8',
    })
  } catch {
    failed = true
  } finally {
    writeFileSync(filePath, original)
  }
  if (!failed) {
    console.error(`突变 ${mutateName} 未被探针检出（应失败却通过）`)
    process.exit(1)
  }
  console.log(`MUTATION OK: ${mutateName} → 探针 exit 1（已还原 ${m.file}）`)
  process.exit(0)
}

// ---------------------------------------------------------------------------
// 1. 静态断言（源码层）
// ---------------------------------------------------------------------------
const accountSrc = readFileSync(path.join(root, 'src/components/auth/HiveAccountDialog.tsx'), 'utf8')
const amountsSrc = readFileSync(path.join(root, 'src/services/rechargeAmounts.ts'), 'utf8')
const categoriesSrc = readFileSync(path.join(root, 'src/services/rechargeCategories.ts'), 'utf8')
const zhSrc = readFileSync(path.join(root, 'src/i18n/zh.ts'), 'utf8')
const enSrc = readFileSync(path.join(root, 'src/i18n/en.ts'), 'utf8')
assert.ok(!accountSrc.includes('account-topup-manual'), 'HiveAccountDialog 不得残留 account-topup-manual 手动金额面板')
assert.ok(!accountSrc.includes('ManualState') && !accountSrc.includes('openManual') && !accountSrc.includes('submitManual'), 'HiveAccountDialog 不得残留手动金额状态/函数')
assert.ok(!accountSrc.includes('extractManualRange') && !accountSrc.includes('renderManualPanel'), 'HiveAccountDialog 不得残留手动金额范围/渲染函数')
assert.ok(!accountSrc.includes('hiveRechargeManualAmount') && !accountSrc.includes('hiveRechargeAmountLabel'), '不得残留手动金额 i18n key')
assert.ok(accountSrc.includes('createRechargeOrderAutoAmount'), '去支付应走自动选金额编排')
assert.ok(accountSrc.includes('hiveRechargeAmountBusy'), '金额全占用应有可读错误')
assert.ok(accountSrc.includes('shouldShowRechargeCategoryTabs(categories.length)'), '单分类必须隐藏标签行')
assert.ok(accountSrc.includes('rechargeCategoryLabel(cat.category)'), '分类标签必须显示友好名称')
assert.ok(!/^\s*\{cat\.category\}\s*$/m.test(accountSrc), '分类标签不得渲染原始 category id')
assert.ok(amountsSrc.includes('export const rechargeAmountCandidates'), 'rechargeAmounts 应导出候选金额纯函数')
assert.ok(amountsSrc.includes('export const isAmountBusyError'), 'rechargeAmounts 应导出金额占用判定')
assert.ok(categoriesSrc.includes('shouldShowRechargeCategoryTabs') && categoriesSrc.includes('rechargeCategoryLabel'), 'rechargeCategories 纯函数')
assert.ok(zhSrc.includes("hiveRechargeCategoryChatPoints: '积分充值'"), 'zh chat-points 友好名')
assert.ok(enSrc.includes("hiveRechargeCategoryChatPoints: 'Points'"), 'en chat-points 友好名')
const zhKeys = [...zhSrc.matchAll(/^\s{2}([A-Za-z0-9_]+):/gm)].map((m) => m[1])
const enKeys = [...enSrc.matchAll(/^\s{2}([A-Za-z0-9_]+):/gm)].map((m) => m[1])
assert.deepEqual(enKeys, zhKeys, 'zh/en i18n key 必须同步')
console.log('OK 1: 静态断言（无手动面板/自动选金额/单分类隐藏/友好名 zh+en 同步）')

const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
if (!existsSync(chromePath)) {
  console.log('SKIP 2: Chrome 不存在，跳过真实浏览器冒烟')
  process.exit(0)
}

rmSync(tmpRoot, { recursive: true, force: true })
mkdirSync(tmpRoot, { recursive: true })
mkdirSync(shotDir, { recursive: true })

const PORT = Number(process.env.RECHARGE_UI_PROBE_PORT ?? 13692)
const CDP_PORT = Number(process.env.RECHARGE_UI_CDP_PORT ?? 9342)
const ORIGIN = `http://127.0.0.1:${PORT}`
const distDir = path.join(root, 'dist')

// 用 mock API 地址重新打包 dist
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
  },
})

const A_ACCOUNT = { id: 'acc-alice', username: 'alice', displayName: 'Alice' }
const PRODUCT_ID = 'p100'
const CHECKOUT_URL = `${ORIGIN}/checkout/tok_probe`
const QR_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="180" viewBox="0 0 180 180"><rect width="180" height="180" fill="#fff"/><rect x="10" y="10" width="50" height="50" fill="#000"/><rect x="120" y="10" width="50" height="50" fill="#000"/><rect x="10" y="120" width="50" height="50" fill="#000"/><rect x="70" y="70" width="40" height="40" fill="#000"/><rect x="120" y="120" width="30" height="30" fill="#000"/></svg>`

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
const readJsonBody = (req) =>
  new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {})
      } catch {
        resolve({})
      }
    })
  })
const json = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

const createdOrderPosts = []
const pointsRefreshCalls = []
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', ORIGIN)
  const pathname = url.pathname
  const method = req.method ?? 'GET'
  if (pathname === '/api/public/v1/checkouts/tok_probe/qr.svg') {
    res.writeHead(200, { 'Content-Type': 'image/svg+xml' })
    res.end(QR_SVG)
    return
  }
  if (pathname.startsWith('/api/')) {
    if (pathname === '/api/chat/key/ensure' && method === 'POST') {
      return json(res, 200, {
        bound: true,
        apiKey: 'mock-gateway-key',
        baseUrl: `${ORIGIN}/v1`,
        groupKey: 'normal',
        groupName: '普通组',
        balanceCents: 967,
        usedCents: 33,
        usageSyncedAt: '2027-01-01T00:00:00Z',
        concurrency: 4,
      })
    }
    if (pathname === '/api/chat/config' && method === 'GET') {
      return json(res, 200, {
        config: {
          enabled: true,
          baseUrl: `${ORIGIN}/v1`,
          model: 'mock-model',
          models: [{ id: 'mock-model' }],
          recharge: { enabled: true },
        },
        key: { bound: true, groupKey: 'normal', groupName: '普通组', balanceCents: 967, usedCents: 33, usageSyncedAt: '2027-01-01T00:00:00Z', concurrency: 4 },
        account: A_ACCOUNT,
      })
    }
    if (pathname === '/api/chat/points/refresh' && method === 'POST') {
      pointsRefreshCalls.push({ auth: String(req.headers['authorization'] ?? '') })
      return json(res, 200, {
        balanceCents: 967,
        usedCents: 40,
        usageSyncedAt: '2027-01-01T00:05:00Z',
        groupKey: 'normal',
        groupName: '普通组',
        concurrency: 4,
      })
    }
    if (pathname === '/api/chat/public-config') {
      return json(res, 200, { enabled: true, baseUrl: `${ORIGIN}/v1`, model: 'mock-model', models: ['mock-model'] })
    }
    if (pathname === '/api/chat/products/categories' && method === 'GET') {
      return json(res, 200, { categories: [{ category: 'chat-points', count: 1 }] })
    }
    if (pathname === '/api/chat/products' && method === 'GET') {
      return json(res, 200, {
        items: [
          {
            id: PRODUCT_ID,
            category: 'chat-points',
            name: '100 积分',
            description: '',
            priceCents: 1000,
            creditsCents: 100,
            minPayableCents: 990,
            maxPayableCents: 1010,
            qrPoolCount: 0,
            qrPoolAvailable: 0,
            sortOrder: 1,
          },
        ],
        total: 1,
        limit: 20,
        offset: 0,
      })
    }
    if (pathname === '/api/chat/recharge/orders/current' && method === 'GET') {
      return json(res, 200, {})
    }
    if (pathname === '/api/chat/recharge/orders' && method === 'GET') {
      return json(res, 200, { items: [] })
    }
    if (pathname === '/api/chat/recharge/orders' && method === 'POST') {
      const body = await readJsonBody(req)
      createdOrderPosts.push(body)
      // 首次原价 1000 被占用（409 冷却），客户端自动换下一个候选（999）成功。
      if (body.amountCents === 1000) {
        return json(res, 409, {
          code: 'E_CONFLICT',
          message: '该金额正在被占用或冷却中，请稍后重试或换一个金额',
        })
      }
      assert.equal(body.amountCents, 999, `第二次下单应为 price-1（实际 ${body.amountCents}）`)
      assert.notEqual(body.idempotencyKey, createdOrderPosts[0]?.idempotencyKey, '换金额后幂等键必须更新')
      return json(res, 201, {
        order: {
          id: 'ord-probe-1',
          productId: PRODUCT_ID,
          productName: '100 积分',
          productCategory: 'chat-points',
          creditsCents: 100,
          priceCents: 1000,
          requestedCents: 1000,
          payableCents: body.amountCents,
          tailCents: body.amountCents - 1000,
          payOrderId: 'pay-1',
          merchantOrderNo: 'chr_probe',
          checkoutUrl: CHECKOUT_URL,
          status: 'pending',
          activatedAt: new Date(Date.now() - 1000).toISOString(),
          recycleAt: new Date(Date.now() + 119_000).toISOString(),
          expiresAt: new Date(Date.now() + 299_000).toISOString(),
          createdAt: new Date().toISOString(),
        },
      })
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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const cleanup = async () => {
  try {
    chrome.kill('SIGKILL')
  } catch {}
  await new Promise((resolve) => server.close(resolve))
  await sleep(150)
  rmSync(tmpRoot, { recursive: true, force: true })
  rmSync(chromeUserDir, { recursive: true, force: true })
}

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
      const value = await evaluate(`Boolean(${expression})`)
      if (value) {
        return
      }
    } catch {}
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timeout: ${label}`)
    }
    await sleep(120)
  }
}
const clickTestId = async (testid, index = 0) => {
  const ok = await evaluate(`(() => {
    const els = document.querySelectorAll('[data-testid="${testid}"]');
    const el = els[${index}];
    if (!el) return false;
    el.click();
    return true;
  })()`)
  assert.ok(ok, `click ${testid}[${index}] 失败（元素不存在）`)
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
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })
  // 预置 Hive 登录态（token/account）、中文界面、浅色主题
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      try {
        localStorage.setItem('chat-demo:hive-token', 'mock-token');
        localStorage.setItem('chat-demo:hive-account', JSON.stringify(${JSON.stringify(A_ACCOUNT)}));
        localStorage.setItem('chat-demo:locale', 'zh-CN');
        localStorage.setItem('chat-demo:sider-collapsed', 'false');
        localStorage.setItem('chat-demo:theme-preference', 'light');
      } catch {}
    })()`,
  })
  await send('Page.navigate', { url: `${ORIGIN}/` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel phase')

  // 打开侧栏账户弹窗（按钮文本含 Alice）
  const accountClicked = await evaluate(`(() => {
    const buttons = [...document.querySelectorAll('aside button, div button')];
    const target = buttons.find((el) => el.textContent && el.textContent.includes('Alice'));
    if (!target) return false;
    target.click();
    return true;
  })()`)
  assert.ok(accountClicked, '应能点击侧栏账户按钮')
  await waitFor(`document.querySelector('[data-testid="account-points"]')?.textContent?.includes('967 积分') && document.querySelector('[data-testid="account-points-used"]')?.textContent?.includes('40 积分')`, 8_000, 'account-points shows balance 967 and refreshed used 40')
  // 0) 积分显示余额（967），弹窗同时展示已使用（40），不暴露上限概念，并调用过 refresh 接口
  {
    const pointsState = await evaluate(`(() => {
      const pick = (id) => document.querySelector('[data-testid="' + id + '"]')?.textContent ?? '';
      const accountBtn = [...document.querySelectorAll('aside button, div button')].find((el) => el.textContent && el.textContent.includes('Alice'));
      return {
        remaining: pick('account-points'),
        used: pick('account-points-used'),
        sidebar: accountBtn?.textContent ?? '',
        dialogText: ([...document.querySelectorAll('[role="dialog"]')].at(-1)?.innerText) ?? '',
      };
    })()`)
    assert.ok(pointsState.remaining.includes('967 积分'), `账号弹窗积分余额应为 967（实际：${pointsState.remaining}）`)
    assert.ok(pointsState.used.includes('40 积分'), `账号弹窗已使用应为 40（实际：${pointsState.used}）`)
    assert.ok(pointsState.sidebar.includes('· 967 积分'), `侧栏账号行应显示积分余额 967（实际：${pointsState.sidebar}）`)
    assert.ok(pointsState.dialogText.includes('积分余额'), '账号弹窗应有「积分余额」标签')
    assert.ok(pointsState.dialogText.includes('已使用'), '账号弹窗应有「已使用」明细')
    assert.ok(!pointsState.dialogText.includes('积分上限') && !pointsState.dialogText.includes('cost 上限'), '账号弹窗不得出现积分上限/cost 上限文案')
    assert.ok(!pointsState.dialogText.includes('Magpie'), '账号弹窗不得出现 Magpie 文案（分组名「Magpie 分组」也不该出现）')
    assert.ok(!pointsState.dialogText.includes('remainingCents') && !pointsState.dialogText.includes('usedCents'), '界面不得暴露字段实现术语')
    assert.ok(pointsRefreshCalls.length >= 1, '打开账号弹窗应至少触发一次 POST /api/chat/points/refresh')
    assert.equal(pointsRefreshCalls[0].auth, 'Bearer mock-token', '刷新接口必须带 Bearer')
    console.log('OK 0: 账号弹窗显示积分余额/已使用且打开时刷新（967 / 40），无上限文案')
  }
  await waitFor(`document.querySelector('[data-testid="account-topup-open"]')`, 8_000, 'account-topup-open')
  await clickTestId('account-topup-open')
  await waitFor(`document.querySelector('[data-testid="account-topup-buy-${PRODUCT_ID}"]')`, 12_000, 'recharge product buy button')

  // 1) 充值视图：无手动金额面板/无金额输入框/无 chat-points 原始标签
  const viewState = await evaluate(`(() => {
    const dialog = [...document.querySelectorAll('[role="dialog"]')].at(-1);
    return {
      hasManual: Boolean(document.querySelector('[data-testid="account-topup-manual"]')),
      hasManualInput: Boolean(document.querySelector('[data-testid="account-topup-manual-input"]')),
      inputCount: dialog ? dialog.querySelectorAll('input, textarea').length : -1,
      hasCategoryTab: Boolean(document.querySelector('[data-testid^="account-topup-category-"]')),
      hasTablist: Boolean(document.querySelector('[role="dialog"] [role="tablist"]')),
      dialogText: dialog ? dialog.innerText : '',
    };
  })()`)
  assert.equal(viewState.hasManual, false, '充值视图不应出现 account-topup-manual 手动金额面板')
  assert.equal(viewState.hasManualInput, false, '充值视图不应出现 account-topup-manual-input 金额输入框')
  assert.equal(viewState.inputCount, 0, `充值视图不应有金额输入框（实际 input/textarea=${viewState.inputCount}）`)
  assert.equal(viewState.hasCategoryTab, false, '单分类 chat-points 不应渲染分类标签')
  assert.equal(viewState.hasTablist, false, '单分类 chat-points 不应渲染 tablist')
  assert.ok(!viewState.dialogText.includes('chat-points'), `界面不应出现原始分类 id chat-points（实际文本：${viewState.dialogText.slice(0, 200)}）`)
  assert.ok(!viewState.dialogText.includes('支付金额'), '界面不应出现「支付金额」手动输入提示')
  shotFiles.push(await screenshot('01-recharge-view-desktop-1440x900'))
  console.log('OK 2: 充值视图无手动金额面板/输入框/chat-points 标签')

  // 2) 点「去支付」：409 金额占用 → 自动换 999 → 直达订单面板 + 二维码
  await clickTestId(`account-topup-buy-${PRODUCT_ID}`)
  await waitFor(`document.querySelector('[data-testid="account-topup-order"]')`, 12_000, 'account-topup-order panel')
  await waitFor(`document.querySelector('[data-testid="account-topup-order-qr"]')`, 8_000, 'account-topup-order-qr img')
  await waitFor(
    `(() => { const img = document.querySelector('[data-testid="account-topup-order-qr"]'); return img && img.complete && img.naturalWidth > 0; })()`,
    8_000,
    'order QR image loaded'
  )
  const orderState = await evaluate(`(() => {
    const dialog = [...document.querySelectorAll('[role="dialog"]')].at(-1);
    const img = document.querySelector('[data-testid="account-topup-order-qr"]');
    return {
      manual: Boolean(document.querySelector('[data-testid="account-topup-manual"]')),
      inputCount: dialog ? dialog.querySelectorAll('input, textarea').length : -1,
      amount: document.querySelector('[data-testid="account-topup-order-amount"]')?.textContent ?? '',
      countdown: document.querySelector('[data-testid="account-topup-order-countdown"]')?.textContent ?? '',
      qrSrc: img ? img.getAttribute('src') : null,
      dialogText: dialog ? dialog.innerText : '',
    };
  })()`)
  assert.equal(orderState.manual, false, '订单面板出现后不应有手动金额面板')
  assert.equal(orderState.inputCount, 0, '订单面板不应有金额输入框')
  assert.ok(orderState.amount.includes('9.99'), `订单应付金额应为自动换金额后的 ¥9.99，实际：${orderState.amount}`)
  assert.ok(orderState.countdown.includes('请'), `应显示支付倒计时，实际：${orderState.countdown}`)
  assert.equal(
    orderState.qrSrc,
    `${ORIGIN}/api/public/v1/checkouts/tok_probe/qr.svg`,
    '二维码应来自 checkoutQrUrl（checkoutUrl 推导 qr.svg）'
  )
  assert.ok(!orderState.dialogText.includes('chat-points'), '订单面板界面不应出现 chat-points 原始标签')
  // 服务端收到的两次 POST：首次原价 1000 被占，第二次 999 成功且换幂等键
  assert.equal(createdOrderPosts.length, 2, `应发出 2 次下单尝试（首次 409 → 换金额），实际 ${createdOrderPosts.length}`)
  assert.equal(createdOrderPosts[0].amountCents, 1000, '首次尝试金额应为原价 1000')
  assert.equal(createdOrderPosts[1].amountCents, 999, '第二次尝试金额应为 price-1 = 999')
  assert.ok(createdOrderPosts[0].idempotencyKey && createdOrderPosts[1].idempotencyKey, '每次下单都应带幂等键')
  assert.notEqual(createdOrderPosts[0].idempotencyKey, createdOrderPosts[1].idempotencyKey, '换金额后幂等键必须不同')
  assert.ok(!('replace' in createdOrderPosts[0]), '普通去支付不应带 replace')
  shotFiles.push(await screenshot('02-order-panel-qr-desktop-1440x900'))
  console.log('OK 3: 去支付直达订单面板 + 二维码（409 金额占用自动换 999 成功）')

  // 3) 移动端 390×844 订单面板二维码截图 + 无横向溢出
  await send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  })
  await sleep(350)
  const mobileState = await evaluate(`(() => {
    const dialog = [...document.querySelectorAll('[role="dialog"]')].at(-1);
    const r = dialog ? dialog.getBoundingClientRect() : null;
    const img = document.querySelector('[data-testid="account-topup-order-qr"]');
    return {
      dialogInViewport: Boolean(r && r.left >= -1 && r.right <= window.innerWidth + 1),
      qrLoaded: Boolean(img && img.complete && img.naturalWidth > 0),
      manual: Boolean(document.querySelector('[data-testid="account-topup-manual"]')),
      categoryTab: Boolean(document.querySelector('[data-testid^="account-topup-category-"]')),
    };
  })()`)
  assert.ok(mobileState.dialogInViewport, '移动端 390×844 充值弹窗应在视口内（无横向溢出）')
  assert.ok(mobileState.qrLoaded, '移动端二维码图片应加载成功')
  assert.equal(mobileState.manual, false, '移动端不应有手动金额面板')
  assert.equal(mobileState.categoryTab, false, '移动端不应有分类标签行')
  shotFiles.push(await screenshot('03-order-panel-qr-mobile-390x844'))
  console.log('OK 4: 移动端 390×844 订单二维码截图')

  // 4) 无未预期页面错误（WS 连接失败/网络类忽略）
  const fatal = pageErrors.filter(
    (text) => !/WebSocket|ECONNREFUSED|Failed to load resource|NetworkError|404|mock: not found|ws:\/\/|wss:\/\//i.test(text)
  )
  assert.deepEqual(fatal, [], `页面不应出现未预期错误: ${fatal.join(' | ')}`)
  console.log(`RECHARGE UI PROBE PASS: 直达订单二维码 + 自动换金额重试 + 无手动面板/无 chat-points 标签（${shotFiles.length} shots: ${shotFiles.join(', ')}）`)
} catch (error) {
  console.error('PROBE FAIL:', error)
  exitCode = 1
} finally {
  await cleanup()
}

process.exit(exitCode)
