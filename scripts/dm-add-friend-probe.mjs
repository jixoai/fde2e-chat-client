/**
 * 加好友弹窗真浏览器探针（Chrome 无头 + CDP + 本地 mock Hive API + 打包 dist）：
 *   node scripts/dm-add-friend-probe.mjs
 *
 * 覆盖两个生产缺陷：
 * 1) 缺陷 1（P0）：IndexedDB `fde2e-dm:<owner>` v1 旧库（仅 5 个 store，无 handshakes）→ 真浏览器打开升级 v2、
 *    旧数据保留、handshakes store 可写；加好友写握手不再报 `Failed to execute 'transaction'... object store was not found`；
 * 2) 缺陷 2（P1）：摄像头扫码不依赖 BarcodeDetector（探针显式移除 window.BarcodeDetector）：
 *    getUserMedia 返回 canvas.captureStream(5) 伪造摄像头（画 qrcode-generator 合法账号链接）→ 点 dm-add-scan →
 *    video 出现 → jsQR 动态 chunk 加载并解码 → dm-add-qr-input 填入 QR 文本、scanning 停止、无 scan error；
 *    额外覆盖：切 tab / 关弹窗停止 track 与定时器、权限拒绝可读错误、mediaDevices 缺失提示不支持、
 *    扫码前 jsQR chunk 不请求（不进首屏/主包首载）。
 * 3) 反向突变自证：`--mutate=no-jsqr-fallback`（回到只认 BarcodeDetector）→ 子探针必须失败 → 还原。
 *
 * 端口隔离：DM_ADD_FRIEND_PROBE_PORT（默认 13694）/ DM_ADD_FRIEND_CDP_PORT（默认 9344）。
 * 浏览器依赖本机 Google Chrome；无 Chrome 时 FAIL（手机扫码探针必须真浏览器验证）。
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const requireFromRoot = createRequire(import.meta.url)

// ---------------------------------------------------------------------------
// 反向突变自证：改源码 → 子探针必须失败 → 还原
// ---------------------------------------------------------------------------
const MUTATIONS = {
  // 缺陷 2 回归：去掉 jsQR fallback（回到只认 BarcodeDetector）→ 无 BarcodeDetector 的浏览器应报不支持
  'no-jsqr-fallback': {
    file: 'src/components/dm/AddContactDialog.tsx',
    from: `      const DetectorCtor = getBarcodeDetectorCtor()
      let decoder: QrFrameDecoder
      if (DetectorCtor) {`,
    to: `      const DetectorCtor = getBarcodeDetectorCtor()
      let decoder: QrFrameDecoder
      if (typeof DetectorCtor !== 'function') {
        setScanError(t('dmAddScanUnsupported'))
        stopScan()
        return
      }
      if (DetectorCtor) {`,
  },
}
const mutateArg = process.argv.find((arg) => arg.startsWith('--mutate='))
const mutateName = mutateArg?.slice('--mutate='.length)
if (mutateName) {
  const mutation = MUTATIONS[mutateName]
  assert.ok(mutation, `未知突变: ${mutateName}`)
  const filePath = path.join(root, mutation.file)
  const original = readFileSync(filePath, 'utf8')
  assert.ok(original.includes(mutation.from), `突变锚点不存在: ${mutation.file}`)
  writeFileSync(filePath, original.replace(mutation.from, mutation.to))
  let failed = false
  let output = ''
  try {
    execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--inner'], {
      cwd: root,
      stdio: 'pipe',
      encoding: 'utf8',
      timeout: 240_000,
    })
  } catch (error) {
    failed = true
    output = `${error.stdout ?? ''}${error.stderr ?? ''}`
  } finally {
    writeFileSync(filePath, original)
  }
  assert.ok(failed, `突变 ${mutateName} 未被探针检出（应失败却通过）`)
  console.log(`MUTATION OK: ${mutateName} → 子探针 exit 1（已还原 ${mutation.file}）`)
  console.log(output.split('\n').filter((l) => l.includes('AssertionError') || l.includes('waitFor timeout') || l.includes('Error')).slice(0, 3).join('\n'))
  process.exit(0)
}

const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
assert.ok(existsSync(chromePath), '需要本机 Google Chrome 执行真浏览器扫码探针')

const PORT = Number(process.env.DM_ADD_FRIEND_PROBE_PORT ?? 13694)
const CDP_PORT = Number(process.env.DM_ADD_FRIEND_CDP_PORT ?? 9344)
const ORIGIN = `http://127.0.0.1:${PORT}`
const tmpRoot = path.join(root, 'tmp', 'dm-add-friend-probe')
const distDir = path.join(tmpRoot, 'dist')
rmSync(tmpRoot, { recursive: true, force: true })
mkdirSync(tmpRoot, { recursive: true })

const A_ID = '0ec0a7dc-edde-4197-8cf9-49b29a4aa819'
const B_ID = '11111111-2222-3333-4444-555555555555'
const C_ID = '22222222-3333-4444-5555-666666666666'
const A_ACCOUNT = { id: A_ID, username: 'alice', displayName: 'Alice' }
const B_ACCOUNT = { id: B_ID, username: 'bob', displayName: 'Bob' }
const PASSWORD = 'trade-pass-123456'
const QR_TEXT = `${ORIGIN}/#/add?u=bob`
const LEGACY_DM_DB = `fde2e-dm:${A_ID}`
const LEGACY_DM_STORES = ['contacts', 'threads', 'messages', 'logs', 'inbox']
const DM_V2_STORES = [...LEGACY_DM_STORES, 'handshakes'].sort()

// ---------------------------------------------------------------------------
// 1. 静态/源码断言（修复形状，防回退）
// ---------------------------------------------------------------------------
const addDialogSrc = readFileSync(path.join(root, 'src/components/dm/AddContactDialog.tsx'), 'utf8')
assert.ok(addDialogSrc.includes("await import('jsqr')"), '扫码应动态 import jsqr（按需加载）')
assert.ok(!/^import\s+.*from\s+['"]jsqr['"]/m.test(addDialogSrc), 'jsqr 不应被静态 import（会进主包首载）')
assert.ok(addDialogSrc.includes('getBarcodeDetectorCtor') && addDialogSrc.includes('loadJsQr'), '应优先 BarcodeDetector、否则 jsQR')
assert.ok(addDialogSrc.includes("facingMode: { ideal: 'environment' }"), 'getUserMedia 应使用 facingMode ideal environment')
assert.ok(addDialogSrc.includes('scanGenerationRef') && addDialogSrc.includes('stopScan'), '扫码应有代际取消与停止清理')
assert.ok(addDialogSrc.includes("getUserMedia") && !/isBarcodeDetectorAvailable\(\) \|\|/.test(addDialogSrc), '扫码能力门只应要求 getUserMedia')
const dmDbSrc = readFileSync(path.join(root, 'src/services/dm/dmDb.ts'), 'utf8')
assert.ok(/export const DM_DB_VERSION = 2\b/.test(dmDbSrc), 'DM_DB_VERSION 应为 2')
console.log('OK 1: static assertions (dmDb v2 + scan getUserMedia gate + dynamic jsqr import)')

// ---------------------------------------------------------------------------
// 2. 构建 dist（独立 tmp 输出，不覆盖其它探针 dist/）+ 体积/分包断言
// ---------------------------------------------------------------------------
const cfgPath = path.join(tmpRoot, 'probe.rspack.config.ts')
const rspackConfigTs = path.join(root, 'rspack.config.ts').replace(/\\/g, '/')
writeFileSync(
  cfgPath,
  `import { createConfig } from ${JSON.stringify(rspackConfigTs)}
const ORIGIN = ${JSON.stringify(ORIGIN)}
const base = createConfig({
  apiOrigin: ORIGIN,
  chatConfigUrl: ORIGIN + '/api/chat/public-config',
  hiveApiOrigin: ORIGIN,
  commOrigin: ORIGIN,
  userHostTemplate: 'http://{username}.user.chat.fde2e.localhost:18804',
})
export default {
  ...base,
  context: ${JSON.stringify(root)},
  output: { ...(base.output as object), path: ${JSON.stringify(distDir)} },
}
`
)
try {
  execFileSync(path.join(root, 'node_modules', '.bin', 'rspack'), ['build', '-c', cfgPath], {
    cwd: root,
    stdio: 'pipe',
    env: { ...process.env, NODE_ENV: 'production' },
  })
} catch (error) {
  console.error(String(error.stdout ?? error.stderr ?? error))
  throw error
}

const jsDir = path.join(distDir, 'static/js')
const mainFiles = readdirSync(jsDir).filter((f) => /^main\./.test(f))
assert.equal(mainFiles.length, 1, '应有唯一 main chunk')
const mainText = readFileSync(path.join(jsDir, mainFiles[0]), 'utf8')
const asyncDir = path.join(jsDir, 'async')
const asyncFiles = readdirSync(asyncDir).filter((f) => f.endsWith('.js'))
const kernelFile = asyncFiles.find((f) => /^kernel\./.test(f))
assert.ok(kernelFile, '应有 kernel async chunk')
const kernelText = readFileSync(path.join(asyncDir, kernelFile), 'utf8')
const JSQR_MARKER = "Can't invert 0"
const jsqrChunks = asyncFiles.filter((f) => readFileSync(path.join(asyncDir, f), 'utf8').includes(JSQR_MARKER))
assert.equal(jsqrChunks.length, 1, `jsqr 应仅在独立按需 chunk（实际 ${jsqrChunks.length} 个）`)
const jsqrChunkFile = jsqrChunks[0]
assert.ok(!mainText.includes(JSQR_MARKER), 'jsqr 不应在 main 壳')
assert.ok(!kernelText.includes(JSQR_MARKER), 'jsqr 不应在 kernel 主 chunk（应仅扫码时动态加载）')
assert.ok(!mainText.includes('dm-add-scan'), 'main 壳不应含加好友弹窗（属于 kernel）')
console.log(
  `OK 2: bundle split (main ${readFileSync(path.join(jsDir, mainFiles[0])).length}B, kernel ${readFileSync(path.join(asyncDir, kernelFile)).length}B, jsqr on-demand ${jsqrChunkFile} ${readFileSync(path.join(asyncDir, jsqrChunkFile)).length}B)`
)

// ---------------------------------------------------------------------------
// 3. QR 矩阵（Node 侧用 qrcode-generator 生成，注入页面画到 canvas）
// ---------------------------------------------------------------------------
const qrcode = requireFromRoot('qrcode-generator')
const qr = qrcode(0, 'M')
qr.addData(QR_TEXT)
qr.make()
const qrModules = qr.getModuleCount()
const qrRows = Array.from({ length: qrModules }, (_, r) =>
  Array.from({ length: qrModules }, (_, c) => qr.isDark(r, c))
)

// ---------------------------------------------------------------------------
// 4. mock Hive API + 静态服务（本地 origin；无 WS 服务 → comm 视为离线）
// ---------------------------------------------------------------------------
const verifier = (() => {
  const salt = `fde2e-trade-verifier-v1:${A_ID}`
  const digest = crypto.pbkdf2Sync(Buffer.from(PASSWORD, 'utf8'), Buffer.from(salt, 'utf8'), 600_000, 32, 'sha256')
  const hash = digest.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return { v: 1, alg: 'PBKDF2-HMAC-SHA256', iterations: 600_000, salt, hash }
})()
const ME_POINTS = {
  account: A_ACCOUNT,
  points: { balanceCents: 1000, groupKey: 'normal', groupName: '普通组', concurrency: 4 },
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
}
const json = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}
const serverLog = []
const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', ORIGIN)
  const pathname = url.pathname
  const method = req.method ?? 'GET'
  serverLog.push({ path: pathname, method })
  if (pathname.startsWith('/api/')) {
    if (pathname === '/api/chat/key/ensure' && method === 'POST') {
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
    if (pathname === '/api/chat/config' && method === 'GET') {
      return json(res, 200, {
        config: { enabled: true, baseUrl: `${ORIGIN}/v1`, model: 'mock-model', models: [{ id: 'mock-model' }] },
        key: { bound: true, groupKey: 'normal', groupName: '普通组', balanceCents: 1000, concurrency: 4 },
        account: A_ACCOUNT,
      })
    }
    if (pathname === '/api/chat/public-config') {
      return json(res, 200, { enabled: true, baseUrl: `${ORIGIN}/v1`, model: 'mock-model', models: ['mock-model'] })
    }
    if (pathname === '/api/me/attributes/trade_password') {
      const auth = String(req.headers['authorization'] ?? '')
      const token = auth.replace(/^Bearer\s+/i, '')
      if (!token) {
        return json(res, 401, { code: 'E_UNAUTHENTICATED', message: '请先登录' })
      }
      if (method === 'GET') {
        return json(res, 200, { key: 'trade_password', value: verifier, updatedAt: new Date().toISOString() })
      }
      return json(res, 405, { code: 'E_METHOD_NOT_ALLOWED', message: 'method not allowed' })
    }
    if (pathname === '/api/chat/points/me') {
      return json(res, 200, ME_POINTS)
    }
    if (pathname === '/api/chat/points/intents' || pathname === '/api/chat/points/ledger') {
      return json(res, 200, { items: [], total: 0 })
    }
    if (pathname === '/api/chat/users') {
      const q = (url.searchParams.get('q') ?? '').toLowerCase()
      const items = [A_ACCOUNT, B_ACCOUNT]
        .filter((a) => a.username.toLowerCase().includes(q) || a.id.toLowerCase().includes(q))
        .map((a) => ({ accountId: a.id, username: a.username, displayName: a.displayName }))
      return json(res, 200, { items, total: items.length })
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
await new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(PORT, '127.0.0.1', resolve)
})

// ---------------------------------------------------------------------------
// 5. Chrome 无头 + CDP
// ---------------------------------------------------------------------------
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
    '--autoplay-policy=no-user-gesture-required',
    '--window-size=1440,900',
    'about:blank',
  ],
  { stdio: 'ignore' }
)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let ws = null
let cdpId = 0
const pending = new Map()
const pageErrors = []
const cleanup = async () => {
  try {
    ws?.close()
  } catch {}
  try {
    chrome.kill('SIGKILL')
  } catch {}
  await new Promise((resolve) => server.close(resolve))
  await sleep(200)
  rmSync(tmpRoot, { recursive: true, force: true })
}

let failed = false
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
      if (text) pageErrors.push(text)
      return
    }
    if (msg.method === 'Runtime.consoleAPICalled') {
      const text = (msg.params.args ?? []).map((arg) => arg.value ?? arg.description ?? '').join(' ')
    }
  }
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
  /** 打开添加联系人弹窗并确保停在二维码 tab（关闭弹窗不清 tab 状态） */
  const openAddContactOnQrTab = async (label) => {
    await clickTestId('dm-add-contact')
    await waitFor(`document.querySelector('[role="dialog"]')`, 6_000, `${label}: add dialog`)
    if (!(await evaluate(`Boolean(document.querySelector('[data-testid="dm-add-qr-input"]'))`))) {
      await clickTestId('dm-add-tab-qr')
    }
    await waitFor(`document.querySelector('[data-testid="dm-add-qr-input"]')`, 6_000, `${label}: qr input`)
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
  const setNativeValue = async (testid, value) => {
    const ok = await evaluate(`(() => {
      const el = document.querySelector('[data-testid="${testid}"]');
      if (!el) return false;
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`)
    assert.ok(ok, `set value ${testid} 失败`)
  }
  const inputValue = (testid) =>
    evaluate(`document.querySelector('[data-testid="${testid}"]')?.value ?? null`)
  const scanErrorText = () =>
    evaluate(`document.querySelector('[data-testid="dm-add-scan-error"]')?.textContent ?? null`)
  const addErrorText = () =>
    evaluate(`document.querySelector('[data-testid="dm-add-error"]')?.textContent ?? null`)
  const inspectDmDb = () =>
    evaluate(`(async () => {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(${JSON.stringify(LEGACY_DM_DB)});
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const stores = [...db.objectStoreNames];
      const get = (store, key) => new Promise((resolve) => {
        try {
          const r = db.transaction(store).objectStore(store).get(key);
          r.onsuccess = () => resolve(r.result ?? null);
          r.onerror = () => resolve(null);
        } catch { resolve(null) }
      });
      const getAll = (store) => new Promise((resolve) => {
        try {
          const r = db.transaction(store).objectStore(store).getAll();
          r.onsuccess = () => resolve(r.result ?? []);
          r.onerror = () => resolve([]);
        } catch { resolve([]) }
      });
      const legacyContact = await get('contacts', ${JSON.stringify(C_ID)});
      const legacyThread = await get('threads', ${JSON.stringify(C_ID)});
      const handshakes = await getAll('handshakes');
      const version = db.version;
      db.close();
      return { version, stores: stores.sort(), legacyContact, legacyThread, handshakes };
    })()`)
  const jsqrRequests = () =>
    serverLog.filter((entry) => entry.path.includes(jsqrChunkFile)).length

  await send('Page.enable')
  await send('Runtime.enable')
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })
  // 页面启动前注入：
  // - 登录态/中文/浅色主题；
  // - 移除 BarcodeDetector（模拟桌面 Chrome/Firefox；证扫码不依赖 Shape Detection API）；
  // - navigator.mediaDevices.getUserMedia 返回 canvas.captureStream(5)（canvas 画合法账号链接 QR）；
  // - 预置旧 v1 fde2e-dm:<A_ID> 库（仅 5 个旧 store + contact/thread），复现生产旧库升级；
  // - getImageData 计数（验证停止扫码后不再解码）。
  const injection = `(() => {
    try {
      localStorage.setItem('chat-demo:hive-token', 'mock-token');
      localStorage.setItem('chat-demo:hive-account', ${JSON.stringify(JSON.stringify(A_ACCOUNT))});
      localStorage.setItem('chat-demo:locale', 'zh-CN');
      localStorage.setItem('chat-demo:sider-collapsed', 'false');
      localStorage.setItem('chat-demo:theme-preference', 'light');
    } catch {}
    try {
      Object.defineProperty(window, 'BarcodeDetector', { configurable: true, get() { return undefined; } });
    } catch {}
    window.__probeGumCalls = 0;
    window.__probeGetImageDataCalls = 0;
    window.__probeLastStream = null;
    window.__probeDeny = false;
    window.__probeBlank = false;
    try {
      const orig = CanvasRenderingContext2D.prototype.getImageData;
      CanvasRenderingContext2D.prototype.getImageData = function () {
        window.__probeGetImageDataCalls += 1;
        return orig.apply(this, arguments);
      };
    } catch {}
    const QR = ${JSON.stringify({ size: qrModules, rows: qrRows })};
    const SCALE = 8;
    const MARGIN = 4;
    const canvas = document.createElement('canvas');
    const side = (QR.size + MARGIN * 2) * SCALE;
    canvas.width = side;
    canvas.height = side;
    const ctx = canvas.getContext('2d');
    const draw = () => {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, side, side);
      if (window.__probeBlank) return;
      ctx.fillStyle = '#000000';
      for (let r = 0; r < QR.size; r += 1) {
        for (let c = 0; c < QR.size; c += 1) {
          if (QR.rows[r][c]) ctx.fillRect((MARGIN + c) * SCALE, (MARGIN + r) * SCALE, SCALE, SCALE);
        }
      }
    };
    draw();
    setInterval(draw, 150);
    window.__probeCanvas = canvas;
    const mediaDevices = {
      getUserMedia: async (constraints) => {
        window.__probeGumCalls += 1;
        window.__probeGumConstraints = constraints;
        if (window.__probeDeny) {
          const err = new Error('Permission denied by probe');
          err.name = 'NotAllowedError';
          throw err;
        }
        const stream = canvas.captureStream(5);
        window.__probeLastStream = stream;
        return stream;
      },
    };
    window.__probeMediaDevices = mediaDevices;
    try {
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, get() { return mediaDevices; } });
    } catch {}
    window.__legacyDmSeeded = false;
    (() => {
      try {
        const req = indexedDB.open(${JSON.stringify(LEGACY_DM_DB)}, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          for (const [name, keyPath] of [['contacts','accountId'],['threads','accountId'],['messages','id'],['logs','key'],['inbox','id']]) {
            if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath });
          }
        };
        req.onerror = () => { window.__legacyDmSeeded = true; };
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(['contacts', 'threads'], 'readwrite');
          tx.objectStore('contacts').put({ accountId: ${JSON.stringify(C_ID)}, username: 'legacy', displayName: 'Legacy', kemPub: 'k', signPub: 's', keyFingerprint: 'f', ownKemPub: 'ok', ownSignPub: 'os', wrappedKemSecretKey: 'wk', wrappedSignSecretKey: 'ws', createdAt: 1000, updatedAt: 1000 });
          tx.objectStore('threads').put({ accountId: ${JSON.stringify(C_ID)}, lastMessageAt: 1000, lastPreview: 'legacy preview', unread: 0, updatedAt: 1000 });
          tx.oncomplete = () => { try { db.close(); } catch {} window.__legacyDmSeeded = true; };
          tx.onerror = () => { try { db.close(); } catch {} window.__legacyDmSeeded = true; };
        };
      } catch { window.__legacyDmSeeded = true; }
    })();
  })();`
  await send('Page.addScriptToEvaluateOnNewDocument', { source: injection })
  await send('Page.navigate', { url: `${ORIGIN}/` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel phase')
  await waitFor(`document.querySelector('[data-testid="open-messages-panel"]')`, 20_000, 'sider messages entry')
  await waitFor(`window.__legacyDmSeeded === true`, 8_000, 'legacy v1 DM db seeded')
  assert.equal(serverLog.filter((e) => e.path.includes(jsqrChunkFile)).length, 0, '首屏/内核阶段不应加载 jsqr 按需 chunk')

  // 3a) 打开消息面板（触发 DM 库 v1→v2 升级）并解锁交易密码
  await clickTestId('open-messages-panel')
  await waitFor(`document.querySelector('[data-testid="dm-panel"]')`, 8_000, 'dm-panel')
  await waitFor(`document.querySelector('[data-testid="dm-locked"]')`, 8_000, 'dm-locked')
  await clickTestId('dm-unlock')
  await waitFor(`document.querySelector('[data-testid="trade-password-dialog"]')`, 6_000, 'password dialog')
  await setNativeValue('trade-password-input', PASSWORD)
  await clickTestId('trade-password-submit')
  await waitFor(`!document.querySelector('[data-testid="trade-password-dialog"]')`, 15_000, 'password dialog closed')
  await waitFor(`!document.querySelector('[data-testid="dm-locked"]')`, 6_000, 'unlocked banner gone')
  // 旧 v1 库里的 contact/thread 升级后仍显示在列表
  await waitFor(
    `document.querySelector('[data-testid="dm-thread-item"][data-contact-id="${C_ID}"]')`,
    8_000,
    'legacy contact thread visible after v1→v2 upgrade'
  )
  const dbInfo = await inspectDmDb()
  assert.equal(dbInfo.version, 2, `真浏览器旧 v1 库打开后应升级为 v2（实际 ${dbInfo.version}）`)
  assert.deepEqual(dbInfo.stores, DM_V2_STORES, `v2 应含 6 个 store（实际 ${dbInfo.stores.join(',')}）`)
  assert.equal(dbInfo.legacyContact?.username, 'legacy', '旧 v1 contact 数据保留')
  assert.equal(dbInfo.legacyThread?.lastPreview, 'legacy preview', '旧 v1 thread 数据保留')
  console.log('OK 3: real browser fde2e-dm v1 legacy DB → v2 upgrade (handshakes store created, legacy data preserved)')

  // 3b) 添加联系人弹窗 → 摄像头扫码（无 BarcodeDetector；jsQR 动态加载）
  await clickTestId('dm-add-contact')
  await waitFor(`document.querySelector('[data-testid="dm-add-qr-input"]')`, 6_000, 'add qr input')
  assert.equal(await evaluate(`typeof window.BarcodeDetector`), 'undefined', '探针应已移除 BarcodeDetector')
  assert.equal(serverLog.filter((e) => e.path.includes(jsqrChunkFile)).length, 0, '打开弹窗时尚未加载 jsqr chunk')
  await clickTestId('dm-add-scan')
  await waitFor(`document.querySelector('[data-testid="dm-add-scan-video"]')`, 8_000, 'scan video element')
  assert.equal(await evaluate(`window.__probeGumCalls`), 1, 'getUserMedia 应被调用 1 次')
  const constraints = await evaluate(`window.__probeGumConstraints`)
  assert.deepEqual(
    constraints,
    { video: { facingMode: { ideal: 'environment' } } },
    `getUserMedia 约束应请求后置摄像头（实际 ${JSON.stringify(constraints)}）`
  )
  await waitFor(
    `document.querySelector('[data-testid="dm-add-qr-input"]')?.value === ${JSON.stringify(QR_TEXT)}`,
    12_000,
    'qr input filled by jsQR decode'
  )
  await waitFor(`!document.querySelector('[data-testid="dm-add-scan-video"]')`, 6_000, 'scanning stopped after decode')
  assert.equal(await scanErrorText(), null, '扫码成功不应显示 scan error')
  // jsQR 动态 chunk 在扫码时按需请求
  assert.ok(jsqrRequests() >= 1, `扫码时应按需加载 jsqr chunk（${jsqrChunkFile}），实际请求数 ${jsqrRequests()}`)
  assert.equal(await evaluate(`window.__probeGetImageDataCalls > 0`), true, '应通过离屏 canvas getImageData + jsQR 解码')
  // addByQr 随后触发 addContact(username=bob)：写 handshakes store（v2）→ 离线（无 WS）→ 可读错误「对方不在线」
  await waitFor(`document.querySelector('[data-testid="dm-add-error"]')`, 12_000, 'add error after scan add')
  const offlineErr = await addErrorText()
  assert.ok(
    offlineErr.includes('对方不在线') || offlineErr.includes('通道建立失败'),
    `扫码加好友应到握手阶段提示对方不在线（实际: ${offlineErr}）`
  )
  assert.ok(
    !/transaction|object store|NotFoundError|IDBDatabase|Failed to execute/i.test(offlineErr),
    `错误文案不应透出原始 IDB 英文错误（实际: ${offlineErr}）`
  )
  const dbAfterAdd = await inspectDmDb()
  assert.equal(dbAfterAdd.version, 2, '加好友后 DM 库仍为 v2')
  assert.deepEqual(dbAfterAdd.handshakes, [], '离线失败后握手记录应已清理（handshakes store 可读写）')
  assert.equal(dbAfterAdd.legacyContact?.username, 'legacy', '加好友后旧 contact 仍在')
  console.log('OK 4: camera scan with no BarcodeDetector → jsQR on-demand decode → qr filled + scanning stopped + handshake store write ok')

  // 3c) 切 tab 停止扫码：所有 track 停止、定时器不再解码
  await clickTestId('dm-add-cancel')
  await waitFor(`!document.querySelector('[data-testid="dm-add-qr-input"]')`, 4_000, 'add dialog closed')
  await evaluate(`window.__probeBlank = true`)
  await openAddContactOnQrTab('tab-switch test')
  const gumBeforeBlank = await evaluate(`window.__probeGumCalls`)
  await clickTestId('dm-add-scan')
  await waitFor(`document.querySelector('[data-testid="dm-add-scan-video"]')`, 8_000, 'blank scan video')
  await waitFor(`window.__probeGetImageDataCalls > 0`, 8_000, 'jsQR decode attempts running')
  await clickTestId('dm-add-tab-id')
  await waitFor(`!document.querySelector('[data-testid="dm-add-scan-video"]')`, 6_000, 'video gone after tab switch')
  const tracksEndedOnTab = await evaluate(
    `Boolean(window.__probeLastStream) && window.__probeLastStream.getTracks().every((t) => t.readyState === 'ended')`
  )
  assert.equal(tracksEndedOnTab, true, '切 tab 应停止所有摄像头 track')
  const callsAfterTab = await evaluate(`window.__probeGetImageDataCalls`)
  await sleep(900)
  assert.equal(
    (await evaluate(`window.__probeGetImageDataCalls`)),
    callsAfterTab,
    '切 tab 后定时器应停止（不再 getImageData 解码）'
  )
  assert.equal((await evaluate(`window.__probeGumCalls`)) > gumBeforeBlank, true, '切 tab 测试应实际启动过摄像头')
  await clickTestId('dm-add-cancel')
  await waitFor(`!document.querySelector('[data-testid="dm-add-qr-input"]')`, 4_000, 'add dialog closed after tab test')

  // 3d) 关闭弹窗停止扫码：track 停止 + 定时器停止
  await openAddContactOnQrTab('close cleanup test')
  await clickTestId('dm-add-scan')
  await waitFor(`document.querySelector('[data-testid="dm-add-scan-video"]')`, 8_000, 'blank scan video 2')
  await sleep(1200)
  await waitFor(`window.__probeGetImageDataCalls > ${callsAfterTab}`, 8_000, 'decode attempts running 2')
  await clickTestId('dm-add-cancel')
  await waitFor(`!document.querySelector('[data-testid="dm-add-qr-input"]')`, 4_000, 'dialog closed while scanning')
  const tracksEndedOnClose = await evaluate(
    `Boolean(window.__probeLastStream) && window.__probeLastStream.getTracks().every((t) => t.readyState === 'ended')`
  )
  assert.equal(tracksEndedOnClose, true, '关闭弹窗应停止所有摄像头 track')
  const callsAfterClose = await evaluate(`window.__probeGetImageDataCalls`)
  await sleep(900)
  assert.equal(
    (await evaluate(`window.__probeGetImageDataCalls`)),
    callsAfterClose,
    '关闭弹窗后定时器应停止（不再 getImageData 解码）'
  )
  console.log('OK 5: stopScan cleanup (tab switch + dialog close stop tracks and decode timer)')

  // 3e) 权限拒绝 → 可读错误（不泄露 NotAllowedError 英文）
  await evaluate(`window.__probeBlank = false; window.__probeDeny = true`)
  await openAddContactOnQrTab('permission denied test')
  await clickTestId('dm-add-scan')
  await waitFor(`document.querySelector('[data-testid="dm-add-scan-error"]')`, 8_000, 'permission denied scan error')
  const deniedErr = await scanErrorText()
  assert.ok(
    deniedErr.includes('无法打开摄像头') || /Unable to open the camera/i.test(deniedErr),
    `权限拒绝应显示可读错误（实际: ${deniedErr}）`
  )
  assert.ok(!/NotAllowedError|Permission denied by probe/i.test(deniedErr), '权限错误不应透出技术细节')
  await evaluate(`window.__probeDeny = false`)
  await clickTestId('dm-add-cancel')
  await waitFor(`!document.querySelector('[data-testid="dm-add-qr-input"]')`, 4_000, 'add dialog closed after deny')

  // 3f) 无 mediaDevices（非安全上下文等）→ 提示不支持
  await openAddContactOnQrTab('unsupported test')
  const gumBeforeUnsupported = await evaluate(`window.__probeGumCalls`)
  await evaluate(
    `Object.defineProperty(navigator, 'mediaDevices', { configurable: true, get() { return undefined; } })`
  )
  await clickTestId('dm-add-scan')
  await waitFor(`document.querySelector('[data-testid="dm-add-scan-error"]')`, 6_000, 'unsupported scan error')
  const unsupportedErr = await scanErrorText()
  assert.ok(
    unsupportedErr.includes('不支持摄像头扫码') || /not supported/i.test(unsupportedErr),
    `无 mediaDevices 应提示不支持（实际: ${unsupportedErr}）`
  )
  assert.equal(await evaluate(`window.__probeGumCalls`), gumBeforeUnsupported, '无 mediaDevices 时不应调用 getUserMedia')
  await evaluate(
    `Object.defineProperty(navigator, 'mediaDevices', { configurable: true, get() { return window.__probeMediaDevices; } })`
  )
  await clickTestId('dm-add-cancel')
  await waitFor(`!document.querySelector('[data-testid="dm-add-qr-input"]')`, 4_000, 'add dialog closed after unsupported')
  console.log('OK 6: permission denied + missing mediaDevices readable errors')

  // 3g) 页面无技术错误 / IDB 错误
  const fatal = pageErrors.filter(
    (text) => !/404|Failed to load resource|NetworkError|WebSocket|ECONNREFUSED|mock: not found|favicon/i.test(text)
  )
  assert.deepEqual(fatal, [], `页面不应出现未预期错误: ${fatal.join(' | ')}`)
  const idbErrors = pageErrors.filter((text) => /NotFoundError|object store|IDBDatabase|Failed to execute/i.test(text))
  assert.deepEqual(idbErrors, [], `页面不应出现 IDB 错误: ${idbErrors.join(' | ')}`)
  console.log(`PROBE PASS: dm add friend (legacy v1→v2 real-browser upgrade + jsQR camera scan with no BarcodeDetector + cleanup/deny/unsupported)`)
} catch (error) {
  failed = true
  console.error('FAIL:', error?.stack ?? error)
} finally {
  await cleanup()
}
if (failed) {
  process.exit(1)
}
