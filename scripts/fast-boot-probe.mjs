/**
 * 首屏启动壳 + 延迟内核浏览器探针（真实 Chrome CDP + 本地 mock API + rspack 打包 dist）：
 *   node scripts/fast-boot-probe.mjs
 *
 * 覆盖（Owner 2027-01-01 首帧加速需求）：
 * 1) 静态构建断言：main（壳）不含内核 marker（katex/trade_unlock/miniapp_create/dm_send_message/useChatStore/sessionCache），
 *    内核 async chunk 独立存在且包含内核 marker；dist/index.html 仅 1 个入口 script；
 * 2) CDP Fetch 拦截内核 chunk 请求并挂起；预置 IndexedDB（sessionSummaries 2 条 + S1 会话草稿 + __new__ 草稿）与
 *    localStorage activeId=S1；
 * 3) 壳阶段（data-boot-phase="shell"）：boot-chat-input 可见可输入、会话列表 2 条、活跃会话草稿回填；
 *    输入文字回车 → 输入清空 + 排队预览 + 排队状态；挂起期间输入框仍可输入；
 *    切换另一会话看其草稿、新对话看 __new__ 草稿、localStorage activeId 同步；
 *    内核 chunk 请求挂起期间仅 1 次；
 * 4) 放行内核 → data-boot-phase="kernel"：完整 App 渲染、会话列表/活跃会话（S2）与草稿保持；
 *    排队消息进入 S1 并收到 mock SSE 回复、无重复用户消息；
 * 5) 草稿持久化：清空草稿刷新不恢复、未发送草稿刷新恢复（壳阶段即恢复）；
 * 6) 内核 500 注入 → 壳错误态（boot-kernel-error，固定友好文案不直出 chunk URL）+ 重试按钮 + 排队文本回填草稿；
 *    重试成功接管；
 * 7) 桌面壳折叠态（sider-collapsed=true：boot-collapsed-open/new、展开/收起写回 localStorage）、
 *    平板壳 768×1024（抽屉 + 收起按钮关闭抽屉且不污染 siderCollapsed）；
 * 8) P0-1 配置未就绪 gate：未登录 Hive（config=null）与 bootstrap 失败（/api/chat/config 404）路径下，
 *    排队快照必须回填对应草稿 + 显示 toast，不静默丢失、不发送；
 * 9) 指标：首帧（boot-chat-input 出现）耗时与壳阶段传输字节打印；
 * 8) 截图：/private/tmp/fast-boot-shots/（shell 桌面 1440×900、shell 移动 390×844、排队、错误态）。
 */
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmpRoot = path.join(root, 'tmp', 'fast-boot-probe')
const shotDir = process.env.FAST_BOOT_SHOT_DIR ?? '/private/tmp/fast-boot-shots'

// 反向突变自证（可选，--mutate=<name>）：临时改源码 → 本轮探针必须失败 → 还原源码 → 退出 0 报告 MUTATION OK。
const mutateArg = process.argv.find((arg) => arg.startsWith('--mutate='))
const mutateName = mutateArg?.slice('--mutate='.length)
const FAST_BOOT_MUTATIONS = {
  // P1-1 回归：移动端抽屉内收起按钮恢复写 desktop siderCollapsed（不关闭抽屉）
  'mobile-collapse': {
    file: 'src/boot/BootShell.tsx',
    from: `            if (mobile) {
              onClose?.()
              return
            }
            setSiderCollapsed(true)`,
    to: `            void mobile
            void onClose
            setSiderCollapsed(true)`,
  },
}
if (mutateName) {
  const m = FAST_BOOT_MUTATIONS[mutateName]
  if (!m) {
    console.error(`未知突变: ${mutateName}`)
    process.exit(1)
  }
  const fs = await import('node:fs')
  const filePath = path.join(root, m.file)
  const original = fs.readFileSync(filePath, 'utf8')
  if (!original.includes(m.from)) {
    console.error(`突变锚点不存在: ${m.file}`)
    process.exit(1)
  }
  fs.writeFileSync(filePath, original.replace(m.from, m.to))
  let failed = false
  try {
    execFileSync(process.execPath, [fileURLToPath(import.meta.url)], {
      cwd: root,
      stdio: 'pipe',
      encoding: 'utf8',
      env: { ...process.env, FAST_BOOT_SHOT_DIR: shotDir },
    })
  } catch {
    failed = true
  } finally {
    fs.writeFileSync(filePath, original)
  }
  if (!failed) {
    console.error(`突变 ${mutateName} 未被探针检出（应失败却通过）`)
    process.exit(1)
  }
  console.log(`MUTATION OK: ${mutateName} → 浏览器探针 exit 1（已还原 ${m.file}）`)
  process.exit(0)
}
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const distDir = path.join(root, 'dist')
rmSync(tmpRoot, { recursive: true, force: true })
mkdirSync(tmpRoot, { recursive: true })

if (!existsSync(chromePath)) {
  console.log('SKIP: Chrome 不存在，跳过硬启动壳浏览器探针')
  process.exit(0)
}
mkdirSync(shotDir, { recursive: true })

const PORT = Number(process.env.FAST_BOOT_PROBE_PORT ?? 13677)
const CDP_PORT = Number(process.env.FAST_BOOT_CDP_PORT ?? 9377)
const ORIGIN = `http://127.0.0.1:${PORT}`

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

// ---------------------------------------------------------------------------
// 1) 静态构建断言：main 不含内核 marker；内核 chunk 独立存在且含内核 marker；index.html 仅 1 个入口 script
// ---------------------------------------------------------------------------
{
  const mainFiles = readdirSync(path.join(distDir, 'static/js')).filter((f) => /^main\./.test(f))
  assert.equal(mainFiles.length, 1, '应只有 1 个 main chunk')
  const mainText = readFileSync(path.join(distDir, 'static/js', mainFiles[0]), 'utf8')
  for (const marker of [
    'katex',
    'trade_unlock',
    'miniapp_create',
    'dm_send_message',
    'useChatStore',
    'sessionCache',
    'submitPreparedMessage',
    'streamReply',
    'buildTools',
    'ensureKatex',
  ]) {
    assert.ok(!mainText.includes(marker), `main（壳）不应包含内核 marker: ${marker}`)
  }
  assert.ok(mainText.includes('chat-demo:active-session-id'), 'main 应包含壳 activeId 持久化键')
  assert.ok(mainText.includes('boot-chat-input'), 'main 应包含壳输入框 testid')
  assert.ok(mainText.includes('boot-collapsed-open') && mainText.includes('boot-sider-collapse'), 'main 应包含壳折叠态/抽屉收起 testid')
  const kernelFiles = readdirSync(path.join(distDir, 'static/js/async')).filter((f) => /^kernel\./.test(f))
  assert.equal(kernelFiles.length, 1, '内核应有独立的 kernel async chunk')
  const kernelText = readFileSync(path.join(distDir, 'static/js/async', kernelFiles[0]), 'utf8')
  for (const marker of ['katex', 'trade_unlock', 'miniapp_create', 'dm_send_message', 'useChatStore']) {
    assert.ok(kernelText.includes(marker), `kernel chunk 应包含内核 marker: ${marker}`)
  }
  const indexHtml = readFileSync(path.join(distDir, 'index.html'), 'utf8')
  const scripts = [...indexHtml.matchAll(/<script[^>]*src="([^"]+)"/g)].map((m) => m[1])
  assert.equal(scripts.length, 1, `dist/index.html 应只有 1 个入口 script（实际 ${scripts.length}）`)
  assert.ok(/static\/js\/main\./.test(scripts[0]), `入口脚本应为 main（实际 ${scripts[0]}）`)
  assert.ok(!/<script[^>]*src="[^"]*kernel/.test(indexHtml), 'index.html 不应直接引用内核 chunk')
  console.log('OK 1: 静态构建断言（main 无内核 marker / kernel 独立 chunk / index.html 单入口 script）')
}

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

const serverLog = []
const messageRequests = []
/** API mock 模式：ok=正常；anon（配合清空登录态）→ config=null；configFail=bootstrap 取配置失败 → config=null */
let serverMode = 'ok'

const seedHtml = () => `<!doctype html>
<html><head><meta charset="utf-8" /><title>seed</title></head>
<body><div id="seed-status">seeding…</div>
<script>
(async () => {
  const DB = 'chat-demo'
  const VERSION = 15
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, VERSION)
    req.onupgradeneeded = () => {
      const d = req.result
      const mk = (name, keyPath) => {
        if (!d.objectStoreNames.contains(name)) {
          return d.createObjectStore(name, { keyPath })
        }
        return null
      }
      mk('sessions', 'id')
      mk('files', 'id')
      mk('sessionsStaging', 'id')
      mk('filesStaging', 'id')
      const summaries = mk('sessionSummaries', 'id')
      if (summaries) summaries.createIndex('fileIds', 'fileIds', { multiEntry: true })
      mk('products', 'id')
      mk('orders', 'id')
      mk('deliveries', 'orderId')
      mk('goodsKeys', 'accountId')
      mk('sessionChunks', 'key')
      mk('messageIndex', 'key')
      mk('sessionCompactions', 'key')
      mk('channels', 'key')
      mk('hostRoutes', 'key')
      mk('drafts', 'key')
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  const now = Date.now()
  const tx = db.transaction(['sessionSummaries', 'sessionChunks', 'messageIndex', 'drafts'], 'readwrite')
  const put = (store, value) =>
    new Promise((resolve, reject) => {
      const r = tx.objectStore(store).put(value)
      r.onsuccess = resolve
      r.onerror = () => reject(r.error)
    })
  const mkSession = async (id, title, updatedAt, q, a) => {
    const chunkKey = id + '\\u0000' + '0'
    const msgU = { seq: 1, id: id + '-u1', role: 'user', content: q, files: [], createdAt: updatedAt - 1000, parentId: null }
    const msgA = { seq: 2, id: id + '-a1', role: 'assistant', createdAt: updatedAt - 500, model: 'mock-model', prefix: true, status: 'done', blocks: [{ type: 'text', text: a }], parentId: id + '-u1' }
    await put('sessionSummaries', { id, title, createdAt: updatedAt - 2000, updatedAt, fileIds: [], rootMessageId: id + '-u1', leafMessageId: id + '-a1', lastSeq: 2, totalMessages: 2, chunkCount: 1, compactionCount: 0 })
    await put('sessionChunks', { key: chunkKey, sessionId: id, index: 0, messages: [msgU, msgA], firstCreatedAt: updatedAt - 1000, lastCreatedAt: updatedAt - 500 })
    await put('messageIndex', { key: id + '\\u0000' + id + '-u1', sessionId: id, messageId: id + '-u1', seq: 1, chunkIndex: 0, offset: 0 })
    await put('messageIndex', { key: id + '\\u0000' + id + '-a1', sessionId: id, messageId: id + '-a1', seq: 2, chunkIndex: 0, offset: 0 })
  }
  await mkSession('S1', '会话一', now - 60000, '历史问题一', '历史回答一')
  await mkSession('S2', '会话二', now - 3600000, '历史问题二', '历史回答二')
  await put('drafts', { key: 'S1', text: '草稿-S1', updatedAt: now })
  await put('drafts', { key: 'S2', text: '草稿-S2', updatedAt: now })
  await put('drafts', { key: '__new__', text: '草稿-新对话', updatedAt: now })
  await new Promise((resolve, reject) => {
    tx.oncomplete = resolve
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error || new Error('abort'))
  })
  db.close()
  window.__seedDbVersion = VERSION
  localStorage.setItem('chat-demo:active-session-id', 'S1')
  location.replace('/')
})().catch((error) => {
  const el = document.getElementById('seed-status')
  if (el) el.textContent = 'SEED FAIL ' + (error && error.message ? error.message : error)
})
</script></body></html>`

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', ORIGIN)
  const pathname = url.pathname
  if (pathname === '/seed.html') {
    const html = seedHtml()
    serverLog.push({ path: pathname, size: Buffer.byteLength(html), t: Date.now() })
    res.writeHead(200, { 'Content-Type': MIME['.html'] })
    res.end(html)
    return
  }
  if (pathname.startsWith('/api/')) {
    if (
      serverMode === 'configFail' &&
      (pathname === '/api/chat/key/ensure' || pathname === '/api/chat/config' || pathname === '/api/chat/public-config')
    ) {
      return json(res, 404, { code: 'NOT_FOUND', message: 'mock: config unavailable' })
    }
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
      return json(res, 200, { ok: true, items: [], total: 0 })
    }
    return json(res, 404, { code: 'NOT_FOUND', message: 'mock: not found' })
  }
  if (pathname.startsWith('/v1/models')) {
    return json(res, 200, { data: [{ id: 'mock-model', display_name: 'Mock Model' }] })
  }
  if (pathname.endsWith('/v1/messages') && req.method === 'POST') {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      let body = null
      try {
        body = JSON.parse(raw)
      } catch {
        body = null
      }
      const lastUser = Array.isArray(body?.messages)
        ? [...body.messages].reverse().find((m) => m?.role === 'user')
        : null
      const content = typeof lastUser?.content === 'string'
        ? lastUser.content
        : Array.isArray(lastUser?.content)
          ? lastUser.content.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('')
          : ''
      messageRequests.push({ content, body })
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      const frames = [
        { type: 'message_start', message: { id: `m-${Date.now()}`, model: 'mock-model', usage: { input_tokens: 120, cache_creation_input_tokens: 30, cache_read_input_tokens: 40, output_tokens: 0 } } },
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
    serverLog.push({ path: pathname, size: data.length, t: Date.now() })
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
    await sleep(100)
  }
}
const waitUntil = async (fn, timeoutMs = 15_000, label = 'condition') => {
  const start = Date.now()
  for (;;) {
    if (fn()) {
      return
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitUntil timeout: ${label}`)
    }
    await sleep(80)
  }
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
const setInputValue = async (selector, value) => {
  const res = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { ok: false, reason: 'missing' };
    if (el.disabled) return { ok: false, reason: 'disabled' };
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return { ok: true, value: el.value };
  })()`)
  assert.ok(res?.ok, `setInputValue ${selector} 失败: ${JSON.stringify(res)}`)
  return res.value
}
const inputValue = (selector) =>
  evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.value : null; })()`)
const pressEnter = async () => {
  await evaluate(`(() => { const el = document.querySelector('[data-testid="boot-chat-input"]'); if (el) el.focus(); })()`)
  await send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  })
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  })
}
const screenshot = async (name) => {
  const result = await send('Page.captureScreenshot', { format: 'png' })
  const file = path.join(shotDir, `${name}.png`)
  writeFileSync(file, Buffer.from(result.data, 'base64'))
  return file
}
const readDrafts = () =>
  evaluate(`new Promise((resolve) => {
    const req = indexedDB.open('chat-demo', 15);
    let done = false;
    const finish = (rows) => { if (done) return; done = true; try { req.result && req.result.close(); } catch {} resolve(rows); };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('drafts', 'readonly');
      const all = tx.objectStore('drafts').getAll();
      all.onsuccess = () => finish(all.result.map((r) => ({ key: r.key, text: r.text })));
      all.onerror = () => finish([]);
    };
    req.onerror = () => finish([]);
    setTimeout(() => finish([]), 2000);
  })`)
const readDbInfo = () =>
  evaluate(`new Promise((resolve) => {
    const req = indexedDB.open('chat-demo');
    req.onsuccess = () => {
      const db = req.result;
      resolve({ version: db.version, stores: [...db.objectStoreNames].sort(), draftCount: 0 });
      db.close();
    };
    req.onerror = () => resolve(null);
  })`)
const kernelHttpLog = () => serverLog.filter((entry) => /\/static\/js\/async\/kernel\./.test(entry.path))

// ---------------------------------------------------------------------------
// CDP Fetch 拦截：内核 chunk 请求挂起（hold）/ 放行（continue）
// ---------------------------------------------------------------------------
let fetchMode = 'off' // 'off' | 'hold' | 'pass'
let pausedRequests = []

const onRequestPaused = (params) => {
  const isKernel = /\/static\/js\/async\/kernel\./.test(params.request.url)
  if (!isKernel) {
    void send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {})
    return
  }
  if (fetchMode === 'hold') {
    pausedRequests.push(params)
  } else {
    void send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {})
  }
}
const waitForPausedKernel = async (timeoutMs = 12_000) => {
  const start = Date.now()
  for (;;) {
    const found = pausedRequests.find((p) => !p.consumed)
    if (found) {
      found.consumed = true
      return found
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error('等待内核 chunk 请求挂起超时（Fetch 未拦截到请求）')
    }
    await sleep(40)
  }
}
const enableFetchHold = async () => {
  fetchMode = 'hold'
  pausedRequests = []
  await send('Fetch.enable', { patterns: [{ urlPattern: '*static/js/async/kernel.*' }] })
}
const continuePaused = async (params) => {
  await send('Fetch.continueRequest', { requestId: params.requestId })
}
const disableFetch = async () => {
  fetchMode = 'off'
  await send('Fetch.disable')
}
const reloadWithKernelHold = async () => {
  await enableFetchHold()
  await send('Page.reload')
  await waitFor(
    `document.documentElement.dataset.bootPhase === 'shell' && Boolean(document.querySelector('[data-testid="boot-chat-input"]'))`,
    15_000,
    'shell after reload'
  )
  const paused = await waitForPausedKernel()
  return paused
}

const pageErrors = []
const shotFiles = []
let exitCode = 0

const cleanup = async () => {
  try {
    ws?.close()
  } catch {}
  try {
    chrome.kill('SIGKILL')
  } catch {}
  await new Promise((resolve) => server.close(resolve))
  await sleep(250)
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
    if (msg.method === 'Fetch.requestPaused') {
      onRequestPaused(msg.params)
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
  await send('Network.enable')
  await send('Network.setCacheDisabled', { cacheDisabled: true })
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })
  // 预置 Hive 登录态 + 度量探针（首帧/内核耗时、壳阶段传输字节）
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      try {
        if (localStorage.getItem('probe:hive-login') === '0') {
          localStorage.removeItem('chat-demo:hive-token');
          localStorage.removeItem('chat-demo:hive-account');
        } else {
          localStorage.setItem('chat-demo:hive-token', 'mock-token');
          localStorage.setItem('chat-demo:hive-account', JSON.stringify(${JSON.stringify(A_ACCOUNT)}));
        }
        localStorage.setItem('chat-demo:locale', 'zh-CN');
        if (localStorage.getItem('chat-demo:sider-collapsed') === null) {
          localStorage.setItem('chat-demo:sider-collapsed', 'false');
        }
        localStorage.setItem('chat-demo:theme-preference', 'light');
      } catch {}
      const probe = { shellAt: null, kernelAt: null, shellBytes: null, shellResources: null, longTasks: [] };
      window.__bootProbe = probe;
      try {
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) probe.longTasks.push({ start: Math.round(e.startTime), dur: Math.round(e.duration) });
        }).observe({ type: 'longtask', buffered: true });
      } catch {}
      const check = () => {
        const phase = document.documentElement ? document.documentElement.dataset.bootPhase : undefined;
        if (phase === 'kernel' && probe.kernelAt === null) {
          probe.kernelAt = Math.round(performance.now());
        }
        if (probe.shellAt === null) {
          const input = document.querySelector('[data-testid="boot-chat-input"]');
          if (input) {
            probe.shellAt = Math.round(performance.now());
            const nav = performance.getEntriesByType('navigation')[0];
            const resources = performance.getEntriesByType('resource');
            probe.shellBytes = (nav ? nav.transferSize || 0 : 0) + resources.reduce((sum, r) => sum + (r.transferSize || 0), 0);
            probe.shellResources = resources.map((r) => ({ name: String(r.name).split('/').pop(), size: r.transferSize || 0 }));
          }
        }
      };
      const timer = setInterval(check, 5);
      setTimeout(() => clearInterval(timer), 30000);
    })()`,
  })

  // -----------------------------------------------------------------------
  // 2) 预置 IndexedDB（2 条摘要 + S1 草稿 + __new__ 草稿）与 localStorage activeId；
  //    拦截内核 chunk 并挂起
  // -----------------------------------------------------------------------
  serverLog.length = 0
  messageRequests.length = 0
  pausedRequests = []
  await enableFetchHold()
  await send('Page.navigate', { url: `${ORIGIN}/seed.html` })
  await waitFor(
    `document.documentElement.dataset.bootPhase === 'shell' && Boolean(document.querySelector('[data-testid="boot-chat-input"]'))`,
    20_000,
    'shell first frame'
  )
  const pausedKernel = await waitForPausedKernel()
  assert.ok(/\/static\/js\/async\/kernel\./.test(pausedKernel.request.url), '挂起的应是内核 chunk 请求')

  // 3) 壳阶段断言
  await waitFor(`document.querySelectorAll('[data-testid="boot-session-item"]').length === 2`, 8_000, 'shell 2 sessions')
  const shellState = await evaluate(`(() => {
    const input = document.querySelector('[data-testid="boot-chat-input"]');
    const r = input.getBoundingClientRect();
    return {
      phase: document.documentElement.dataset.bootPhase,
      value: input.value,
      visible: r.width > 0 && r.height > 0 && r.bottom <= window.innerHeight && r.top >= 0,
      disabled: input.disabled,
      sessionIds: [...document.querySelectorAll('[data-testid="boot-session-item"]')].map((el) => el.getAttribute('data-session-id')),
      activeClass: [...document.querySelectorAll('[data-testid="boot-session-item"]')].map((el) => ({ id: el.getAttribute('data-session-id'), cls: el.className })),
      loading: Boolean(document.querySelector('[data-testid="boot-kernel-loading"]')),
      titleText: document.body.textContent || '',
      storedActive: localStorage.getItem('chat-demo:active-session-id'),
    };
  })()`)
  assert.equal(shellState.phase, 'shell', '壳阶段 data-boot-phase=shell')
  assert.equal(shellState.disabled, false, '壳输入框可输入')
  assert.equal(shellState.visible, true, '壳输入框在视口内可见')
  assert.equal(shellState.value, '草稿-S1', '活跃会话 S1 草稿已回填')
  assert.deepEqual(shellState.sessionIds.sort(), ['S1', 'S2'], '壳会话列表 2 条')
  assert.ok(shellState.activeClass.find((s) => s.id === 'S1')?.cls.includes('active'), 'S1 为壳活跃会话')
  assert.ok(shellState.loading, '活跃会话显示内核加载占位 boot-kernel-loading')
  assert.ok(shellState.titleText.includes('会话一'), '壳标题栏显示活跃会话标题')
  assert.equal(shellState.storedActive, 'S1', 'localStorage activeId=S1')
  assert.equal(pausedRequests.length, 1, '内核 chunk 请求在挂起期间只发 1 次')
  assert.equal(pausedRequests.filter((p) => !p.consumed || p === pausedKernel).length, 1)
  // 挂起期间 shell 仍可输入
  const typedWhileHeld = await setInputValue('[data-testid="boot-chat-input"]', '挂起时仍可输入')
  assert.equal(typedWhileHeld, '挂起时仍可输入', '内核挂起期间壳输入框可继续输入')
  await setInputValue('[data-testid="boot-chat-input"]', '草稿-S1')
  shotFiles.push(await screenshot('01-shell-desktop-1440x900'))
  const shellMetrics = await evaluate(`window.__bootProbe`)
  console.log(
    'METRICS shell: input visible at',
    shellMetrics?.shellAt,
    'ms; shell transferred bytes',
    shellMetrics?.shellBytes,
    '; resources',
    JSON.stringify(shellMetrics?.shellResources ?? [])
  )

  // 输入文字回车 → 清空 + 排队预览 + 排队状态（挂起期间）
  await setInputValue('[data-testid="boot-chat-input"]', '排队消息一')
  await pressEnter()
  await waitFor(`document.querySelector('[data-testid="boot-queued-message"]')`, 4_000, 'queued preview')
  const queuedState = await evaluate(`(() => ({
    inputValue: document.querySelector('[data-testid="boot-chat-input"]')?.value ?? null,
    previews: [...document.querySelectorAll('[data-testid="boot-queued-message"]')].map((el) => el.textContent),
    status: document.querySelector('[data-testid="boot-queued-status"]')?.textContent ?? null,
    storedActive: localStorage.getItem('chat-demo:active-session-id'),
    pausedCount: 0,
  }))()`)
  assert.equal(queuedState.inputValue, '', '回车后壳输入立即清空')
  assert.deepEqual(queuedState.previews, ['排队消息一'], '排队预览显示快照文本')
  assert.ok(queuedState.status && queuedState.status.includes('1'), '显示排队状态计数')
  shotFiles.push(await screenshot('02-shell-queued'))
  assert.equal(pausedRequests.length, 1, '排队操作不会重复请求内核 chunk')

  // 切换会话：点 S2 看其草稿；新对话看 __new__ 草稿；再切回 S2 保持 active
  await clickSelector('[data-testid="boot-session-item"][data-session-id="S2"]')
  await waitFor(`document.querySelector('[data-testid="boot-chat-input"]')?.value === '草稿-S2'`, 4_000, 'S2 draft hydrated')
  assert.equal(await evaluate(`localStorage.getItem('chat-demo:active-session-id')`), 'S2', '壳点击会话写入 localStorage activeId')
  assert.ok(
    (await evaluate(`document.body.textContent`)).includes('会话二'),
    '壳切到 S2 后标题显示会话二'
  )
  await clickSelector('[data-testid="boot-new-chat"]')
  await waitFor(`document.querySelector('[data-testid="boot-chat-input"]')?.value === '草稿-新对话'`, 4_000, '__new__ draft')
  assert.equal(await evaluate(`localStorage.getItem('chat-demo:active-session-id')`), null, '新对话清 localStorage activeId')
  await clickSelector('[data-testid="boot-session-item"][data-session-id="S2"]')
  await waitFor(`document.querySelector('[data-testid="boot-chat-input"]')?.value === '草稿-S2'`, 4_000, 'back to S2 draft')
  assert.equal(await evaluate(`localStorage.getItem('chat-demo:active-session-id')`), 'S2', '切回 S2 写入 activeId')

  // 移动端 390×844 壳截图（抽屉默认收起 + 打开按钮；再打开/遮罩关闭）
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
  await sleep(350)
  const mobileShell = await evaluate(`(() => {
    const openBtn = document.querySelector('[data-testid="boot-sider-open"]');
    const r = openBtn ? openBtn.getBoundingClientRect() : null;
    const input = document.querySelector('[data-testid="boot-chat-input"]');
    const ir = input ? input.getBoundingClientRect() : null;
    return {
      drawerOpen: Boolean(document.querySelector('[data-testid="boot-sider-drawer"]')),
      hasOpen: Boolean(openBtn),
      openVisible: r ? r.width > 0 && r.height > 0 : false,
      inputVisible: ir ? ir.width > 0 && ir.height > 0 && ir.bottom <= window.innerHeight : false,
    };
  })()`)
  assert.equal(mobileShell.drawerOpen, false, '移动端壳抽屉默认收起')
  assert.equal(mobileShell.hasOpen, true, '移动端壳显示打开按钮 boot-sider-open')
  assert.equal(mobileShell.openVisible, true, '移动端打开按钮可见')
  assert.equal(mobileShell.inputVisible, true, '移动端壳输入框可见')
  shotFiles.push(await screenshot('03-shell-mobile-390x844'))
  await clickSelector('[data-testid="boot-sider-open"]')
  await waitFor(`document.querySelector('[data-testid="boot-sider-drawer"]')`, 4_000, 'mobile shell drawer open')
  await clickSelector('[data-testid="boot-sider-mask"]')
  await waitFor(`!document.querySelector('[data-testid="boot-sider-drawer"]')`, 4_000, 'mobile shell drawer closed')
  // P1-1：抽屉内「收起侧栏」按钮在 mobile/tablet 必须关闭抽屉（不是写 desktop siderCollapsed）
  await clickSelector('[data-testid="boot-sider-open"]')
  await waitFor(`document.querySelector('[data-testid="boot-sider-drawer"]')`, 4_000, 'mobile shell drawer reopened')
  assert.equal(await evaluate(`localStorage.getItem('chat-demo:sider-collapsed')`), 'false', 'precondition: mobile sider-collapsed false')
  await clickSelector('[data-testid="boot-sider-collapse"]')
  await waitFor(`!document.querySelector('[data-testid="boot-sider-drawer"]')`, 4_000, 'mobile collapse button closes drawer')
  const mobileAfterCollapse = await evaluate(`(() => ({
    drawer: Boolean(document.querySelector('[data-testid="boot-sider-drawer"]')),
    mask: Boolean(document.querySelector('[data-testid="boot-sider-mask"]')),
    storedCollapsed: localStorage.getItem('chat-demo:sider-collapsed'),
    inputValue: document.querySelector('[data-testid="boot-chat-input"]')?.value ?? null,
  }))()`)
  assert.equal(mobileAfterCollapse.drawer, false, '移动端抽屉内收起按钮关闭抽屉')
  assert.equal(mobileAfterCollapse.mask, false, '移动端收起后遮罩移除')
  assert.equal(mobileAfterCollapse.storedCollapsed, 'false', '移动端收起按钮不污染 localStorage sider-collapsed')
  assert.equal(mobileAfterCollapse.inputValue, '草稿-S2', '移动端收起抽屉后当前输入草稿保持')
  shotFiles.push(await screenshot('03b-shell-mobile-collapse-button'))

  // 平板壳 768×1024：抽屉默认收起 + 菜单按钮打开 + 抽屉内收起按钮关闭（同样不污染 siderCollapsed）
  await send('Emulation.setDeviceMetricsOverride', { width: 768, height: 1024, deviceScaleFactor: 2, mobile: true })
  await sleep(400)
  const tabletShell = await evaluate(`(() => {
    const openBtn = document.querySelector('[data-testid="boot-sider-open"]');
    const r = openBtn ? openBtn.getBoundingClientRect() : null;
    const input = document.querySelector('[data-testid="boot-chat-input"]');
    const ir = input ? input.getBoundingClientRect() : null;
    return {
      drawerOpen: Boolean(document.querySelector('[data-testid="boot-sider-drawer"]')),
      hasOpen: Boolean(openBtn),
      openVisible: r ? r.width > 0 && r.height > 0 : false,
      inputVisible: ir ? ir.width > 0 && ir.height > 0 && ir.bottom <= window.innerHeight : false,
    };
  })()`)
  assert.equal(tabletShell.drawerOpen, false, '平板壳抽屉默认收起')
  assert.equal(tabletShell.hasOpen, true, '平板壳显示菜单按钮 boot-sider-open')
  assert.equal(tabletShell.openVisible, true, '平板壳菜单按钮可见')
  assert.equal(tabletShell.inputVisible, true, '平板壳输入框可见')
  await clickSelector('[data-testid="boot-sider-open"]')
  await waitFor(`document.querySelector('[data-testid="boot-sider-drawer"]')`, 4_000, 'tablet shell drawer open')
  await waitFor(`document.querySelectorAll('[data-testid="boot-session-item"]').length === 2`, 4_000, 'tablet shell sessions in drawer')
  shotFiles.push(await screenshot('03c-shell-tablet-768x1024-drawer'))
  await clickSelector('[data-testid="boot-sider-collapse"]')
  await waitFor(`!document.querySelector('[data-testid="boot-sider-drawer"]')`, 4_000, 'tablet collapse button closes drawer')
  assert.equal(await evaluate(`localStorage.getItem('chat-demo:sider-collapsed')`), 'false', '平板收起按钮不污染 sider-collapsed')
  assert.equal(pausedRequests.length, 1, '移动端/平板壳操作不重复请求内核 chunk')

  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  await sleep(350)
  await waitFor(
    `document.documentElement.dataset.bootPhase === 'shell' && [...document.querySelectorAll('[data-testid="boot-session-item"]')].length === 2`,
    6_000,
    'desktop shell back'
  )
  assert.equal(pausedRequests.length, 1, '壳阶段全程内核 chunk 请求仅 1 次')

  // -----------------------------------------------------------------------
  // 4) 放行内核 → 接管：App 渲染、会话列表/活跃会话 S2 与草稿保持、排队消息进入 S1 并收到 SSE 回复
  // -----------------------------------------------------------------------
  await continuePaused(pausedKernel)
  await disableFetch()
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 20_000, 'kernel phase')
  await waitFor(`Boolean(document.querySelector('[data-testid="miniapp-launcher"], button[aria-label="小程序"]'))`, 15_000, 'App rendered')
  await waitFor(`!document.querySelector('[data-testid="boot-chat-input"]')`, 6_000, 'shell input gone after takeover')
  await waitFor(`document.querySelectorAll('[data-testid="session-item"], [data-testid="session-bg-item"]').length === 2`, 8_000, 'App session list 2')
  const appState = await evaluate(`(() => {
    const active = document.querySelector('[data-testid="session-item"][data-session-id="S2"]');
    const input = document.querySelector('textarea');
    return {
      appMarker: Boolean(document.querySelector('[data-boot-app="1"]')),
      activeS2: Boolean(active && [...active.classList].some((c) => c.startsWith('active'))),
      inputValue: input ? input.value : null,
      storedActive: localStorage.getItem('chat-demo:active-session-id'),
      bootPhase: document.documentElement.dataset.bootPhase,
    };
  })()`)
  assert.equal(appState.appMarker, true, '完整 App 接管（data-boot-app 标记）')
  assert.equal(appState.activeS2, true, '内核接管后活跃会话保持 S2')
  assert.equal(appState.storedActive, 'S2', '接管后 localStorage activeId 保持 S2')
  assert.equal(appState.inputValue, '草稿-S2', '接管后 S2 草稿保持')
  assert.equal(kernelHttpLog().length, 1, '接管后内核 chunk HTTP 请求仍仅 1 次')

  // WebMCP 垫片回归（2027-01-01）：无原生 document.modelContext 时垫片不得被当作原生递归注册（曾致主线程卡死数秒）
  const bootPerf = await evaluate(`(() => {
    const probe = window.__bootProbe || {};
    const lt = Array.isArray(probe.longTasks) ? probe.longTasks : [];
    const maxLong = lt.reduce((m, e) => Math.max(m, e.dur || 0), 0);
    const shim = Boolean(document.modelContext && document.modelContext.__fde2eModelContextShim === true);
    let regMs = null;
    let regOk = false;
    try {
      const t0 = performance.now();
      const cleanup = document.modelContext.registerTool({ name: 'probe_boot_reg', description: 'probe', inputSchema: { type: 'object' }, execute: () => ({ ok: true }) });
      regMs = Math.round((performance.now() - t0) * 10) / 10;
      regOk = typeof cleanup === 'function';
      if (regOk) cleanup();
    } catch (e) {
      regOk = 'err:' + String(e);
    }
    return { maxLong, longTasks: lt, shim, regMs, regOk };
  })()`)
  assert.equal(bootPerf.shim, true, '无原生 modelContext 时安装兼容垫片（带 __fde2eModelContextShim 标记）')
  assert.equal(bootPerf.regOk, true, 'document.modelContext.registerTool 返回清理函数')
  assert.ok(
    typeof bootPerf.regMs === 'number' && bootPerf.regMs < 200,
    `垫片注册工具必须快速返回（实测 ${bootPerf.regMs}ms；旧递归 bug 会卡死数秒）`
  )
  assert.ok(
    bootPerf.maxLong < 800,
    `内核启动期间最长主线程长任务必须 <800ms（实测 ${bootPerf.maxLong}ms；旧垫片递归 bug 实测 >1600ms）`
  )
  console.log('METRICS boot: maxLongTask', bootPerf.maxLong, 'ms; longTasks', JSON.stringify(bootPerf.longTasks), '; shim registerTool', bootPerf.regMs, 'ms')

  // 排队消息补发到 S1（S2 活跃期间）：收到 mock SSE 回复，无重复
  await waitUntil(() => messageRequests.some((r) => r.content.includes('排队消息一')), 15_000, 'queued message flush request')
  await sleep(600)
  const queuedRequests = messageRequests.filter((r) => r.content.includes('排队消息一'))
  assert.equal(queuedRequests.length, 1, '排队消息只发送 1 次（不重复）')
  // 切到 S1 查看消息
  await clickSelector('[data-session-id="S1"]')
  await waitFor(`document.body.innerText.includes('排队消息一')`, 10_000, 'queued user message rendered in S1')
  await waitFor(`document.body.innerText.includes('你好，我是测试回复。')`, 15_000, 'mock SSE reply rendered in S1')
  const s1Dom = await evaluate(`(() => {
    const leafTexts = (text) => [...document.querySelectorAll('div')].filter((el) => el.children.length === 0 && el.textContent === text).length;
    return {
      queuedLeafCount: leafTexts('排队消息一'),
      historyText: document.body.innerText.includes('历史问题一'),
      replyText: document.body.innerText.includes('你好，我是测试回复。'),
    };
  })()`)
  assert.equal(s1Dom.queuedLeafCount, 1, 'S1 中排队用户消息仅 1 条（无重复用户消息）')
  assert.equal(s1Dom.historyText, true, 'S1 历史消息保留')
  assert.equal(s1Dom.replyText, true, 'S1 收到并渲染 mock SSE 回复')
  shotFiles.push(await screenshot('04-kernel-takeover-S1'))
  console.log('METRICS kernel: ready at', (await evaluate(`window.__bootProbe`))?.kernelAt, 'ms')

  // 切回 S2 做草稿持久化验证
  await clickSelector('[data-testid="session-item"][data-session-id="S2"]')
  await waitFor(`document.querySelector('textarea')?.value === '草稿-S2'`, 6_000, 'S2 active after switch')
  assert.equal(await evaluate(`localStorage.getItem('chat-demo:active-session-id')`), 'S2', 'App 切换会话同步 activeId')

  // -----------------------------------------------------------------------
  // 5) 草稿持久化：清空草稿刷新不恢复；未发送草稿刷新恢复（壳阶段即恢复）
  // -----------------------------------------------------------------------
  // 5a) 清空 S2 草稿
  await setInputValue('textarea', '')
  await sleep(450)
  let draftRows = await readDrafts()
  assert.equal(draftRows.some((r) => r.key === 'S2'), false, '清空草稿后 IndexedDB drafts 删除 S2 行')
  const pausedClearReload = await reloadWithKernelHold()
  await waitFor(`document.querySelector('[data-testid="boot-chat-input"]')?.value === ''`, 5_000, 'shell empty draft after reload')
  await waitFor(`document.querySelectorAll('[data-testid="boot-session-item"]').length === 2`, 6_000, 'shell sessions after reload')
  assert.equal(await inputValue('[data-testid="boot-chat-input"]'), '', '清空草稿刷新后壳不恢复')
  await continuePaused(pausedClearReload)
  await disableFetch()
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 15_000, 'kernel after cleared reload')
  await waitFor(`document.querySelector('textarea')?.value === ''`, 6_000, 'App empty draft after reload')
  assert.equal(await evaluate(`document.querySelector('textarea')?.value`), '', '清空草稿刷新后 App 也不恢复')

  // 5b) 未发送草稿刷新恢复（壳阶段即恢复）
  await setInputValue('textarea', '未发送草稿X')
  await sleep(450)
  draftRows = await readDrafts()
  assert.equal(draftRows.find((r) => r.key === 'S2')?.text, '未发送草稿X', '未发送草稿已持久化到 IndexedDB')
  const pausedDraftReload = await reloadWithKernelHold()
  await waitFor(`document.querySelector('[data-testid="boot-chat-input"]')?.value === '未发送草稿X'`, 6_000, 'shell restored draft after reload')
  assert.equal(await inputValue('[data-testid="boot-chat-input"]'), '未发送草稿X', '未发送草稿刷新后壳阶段恢复')
  await continuePaused(pausedDraftReload)
  await disableFetch()
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 15_000, 'kernel after draft reload')
  await waitFor(`document.querySelector('textarea')?.value === '未发送草稿X'`, 6_000, 'App restored draft after reload')
  assert.equal(await evaluate(`document.querySelector('textarea')?.value`), '未发送草稿X', '未发送草稿内核接管后保持')

  // -----------------------------------------------------------------------
  // 6) 内核 500 注入 → 错误态 + 重试 + 排队文本回填草稿
  // -----------------------------------------------------------------------
  await setInputValue('textarea', '')
  await sleep(450)
  const pausedErrorReload = await reloadWithKernelHold()
  await waitFor(`document.querySelector('[data-testid="boot-chat-input"]')`, 4_000, 'shell input before error inject')
  assert.equal(await inputValue('[data-testid="boot-chat-input"]'), '', '错误注入前草稿为空')
  await setInputValue('[data-testid="boot-chat-input"]', '错误时排队消息')
  await pressEnter()
  await waitFor(`document.querySelector('[data-testid="boot-queued-message"]')`, 4_000, 'queued before error')
  assert.equal(await inputValue('[data-testid="boot-chat-input"]'), '', '错误注入前排队清空输入')
  // 返回 500
  await send('Fetch.fulfillRequest', {
    requestId: pausedErrorReload.requestId,
    responseCode: 500,
    responseHeaders: [{ name: 'Content-Type', value: 'application/javascript' }],
    body: Buffer.from('/* injected kernel failure */').toString('base64'),
  })
  await waitFor(`document.querySelector('[data-testid="boot-kernel-error"]')`, 12_000, 'kernel error state')
  const errorState = await evaluate(`(() => ({
    phase: document.documentElement.dataset.bootPhase,
    errorText: document.querySelector('[data-testid="boot-kernel-error"]')?.textContent ?? '',
    retry: Boolean(document.querySelector('[data-testid="boot-kernel-retry"]')),
    inputValue: document.querySelector('[data-testid="boot-chat-input"]')?.value ?? null,
    queued: document.querySelectorAll('[data-testid="boot-queued-message"]').length,
    sessionCount: document.querySelectorAll('[data-testid="boot-session-item"]').length,
    toastText: document.body.innerText.includes('排队消息未发送') ? 'restored-toast' : '',
  }))()`)
  assert.equal(errorState.phase, 'shell', '内核失败保持 shell 阶段')
  assert.ok(errorState.errorText.includes('对话内核加载失败'), `错误态显示可读错误（实际：${errorState.errorText}）`)
  assert.ok(!/http:\/\/|https:\/\/|Loading chunk|\.js\b|injected kernel failure/.test(errorState.errorText), `错误文案不直出 chunk URL/HTTP origin（实际：${errorState.errorText}）`)
  assert.equal(errorState.retry, true, '错误态显示重试按钮')
  assert.equal(errorState.inputValue, '错误时排队消息', '内核失败后排队文本回填草稿')
  assert.equal(errorState.queued, 0, '错误后不再显示排队预览')
  assert.equal(errorState.sessionCount, 2, '错误态壳会话列表仍可见')
  assert.equal(errorState.toastText, 'restored-toast', '内核加载失败后壳阶段显示排队消息已回填草稿 toast')
  shotFiles.push(await screenshot('05-kernel-error'))

  // 重试：后续内核 chunk 请求直接放行
  fetchMode = 'pass'
  await clickSelector('[data-testid="boot-kernel-retry"]')
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 20_000, 'kernel after retry')
  await waitFor(`Boolean(document.querySelector('[data-testid="miniapp-launcher"], button[aria-label="小程序"]'))`, 15_000, 'App after retry')
  await waitFor(`!document.querySelector('[data-testid="boot-kernel-error"]')`, 6_000, 'error banner gone')
  await waitFor(`document.querySelectorAll('[data-testid="session-item"], [data-testid="session-bg-item"]').length === 2`, 8_000, 'App sessions after retry')
  const retryState = await evaluate(`(() => ({
    inputValue: document.querySelector('textarea')?.value ?? null,
    activeS2: Boolean(document.querySelector('[data-testid="session-item"][data-session-id="S2"]')),
    errorBanner: Boolean(document.querySelector('[data-testid="boot-kernel-error"]')),
    bootPhase: document.documentElement.dataset.bootPhase,
  }))()`)
  assert.equal(retryState.bootPhase, 'kernel', '重试成功接管 kernel 阶段')
  assert.equal(retryState.activeS2, true, '重试后 S2 仍在会话列表')
  assert.equal(retryState.inputValue, '错误时排队消息', '重试后回填的排队文本不丢')
  assert.equal(retryState.errorBanner, false, '重试后错误横幅消失')
  await sleep(800)
  assert.equal(
    messageRequests.some((r) => r.content.includes('错误时排队消息')),
    false,
    '错误回填的消息不会被发送（无重复/无误发）'
  )
  // 重试成功的内核请求：HTTP 日志里多 1 次（首次 500 被 Fetch 拦截未到服务器）
  await disableFetch()

  // -----------------------------------------------------------------------
  // 7) 桌面壳折叠态（sider-collapsed=true）：壳折叠占位 boot-collapsed-open/new，
  //    点展开写回 localStorage=false 并出现侧栏；再点收起按钮写回 true
  // -----------------------------------------------------------------------
  await evaluate(`localStorage.setItem('chat-demo:sider-collapsed', 'true')`)
  const pausedCollapsedReload = await reloadWithKernelHold()
  await waitFor(`document.querySelectorAll('[data-testid="boot-session-item"]').length === 0`, 4_000, 'desktop collapsed shell hides session list')
  const collapsedState = await evaluate(`(() => ({
    open: Boolean(document.querySelector('[data-testid="boot-collapsed-open"]')),
    newChat: Boolean(document.querySelector('[data-testid="boot-collapsed-new"]')),
    siderList: Boolean(document.querySelector('[data-testid="boot-session-list"]')),
    inputVisible: (() => { const el = document.querySelector('[data-testid="boot-chat-input"]'); if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })(),
    stored: localStorage.getItem('chat-demo:sider-collapsed'),
  }))()`)
  assert.equal(collapsedState.open, true, '桌面折叠壳显示 boot-collapsed-open')
  assert.equal(collapsedState.newChat, true, '桌面折叠壳显示 boot-collapsed-new')
  assert.equal(collapsedState.siderList, false, '桌面折叠壳不渲染侧栏会话列表')
  assert.equal(collapsedState.inputVisible, true, '桌面折叠壳输入框可见')
  assert.equal(collapsedState.stored, 'true', '桌面折叠壳读取 sider-collapsed=true')
  shotFiles.push(await screenshot('06-shell-desktop-collapsed'))
  await clickSelector('[data-testid="boot-collapsed-open"]')
  await waitFor(`Boolean(document.querySelector('[data-testid="boot-session-list"]'))`, 4_000, 'collapsed shell expand shows sider')
  assert.equal(await evaluate(`localStorage.getItem('chat-demo:sider-collapsed')`), 'false', '点展开写回 sider-collapsed=false')
  assert.equal(await evaluate(`Boolean(document.querySelector('[data-testid="boot-collapsed-open"]'))`), false, '展开后折叠占位消失')
  await clickSelector('[data-testid="boot-sider-collapse"]')
  await waitFor(`Boolean(document.querySelector('[data-testid="boot-collapsed-open"]'))`, 4_000, 'collapse button collapses sider again')
  assert.equal(await evaluate(`localStorage.getItem('chat-demo:sider-collapsed')`), 'true', '桌面收起按钮写 sider-collapsed=true')
  await continuePaused(pausedCollapsedReload)
  await disableFetch()
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 20_000, 'kernel after collapsed reload')
  await waitFor(`Boolean(document.querySelector('[data-testid="miniapp-launcher"], button[aria-label="小程序"]'))`, 15_000, 'App after collapsed reload')
  assert.equal(pausedRequests.length >= 1, true, 'collapsed reload kernel paused once')
  await evaluate(`localStorage.setItem('chat-demo:sider-collapsed', 'false')`)

  // -----------------------------------------------------------------------
  // 8) P0-1 配置未就绪 gate：排队快照必须回填草稿 + toast，不静默丢、不发送
  //    8a 未登录 Hive（HIVE_ENABLED 且 config=null，App 显示登录引导）
  //    8b bootstrap 配置失败（/api/chat/* 404 → config=null）
  // -----------------------------------------------------------------------
  const readDraftFor = (key) =>
    evaluate(`new Promise((resolve) => {
      const req = indexedDB.open('chat-demo', 15);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('drafts', 'readonly');
        const get = tx.objectStore('drafts').get(${JSON.stringify(key)});
        get.onsuccess = () => { const row = get.result || null; db.close(); resolve(row ? row.text : null); };
        get.onerror = () => { db.close(); resolve(null); };
      };
      req.onerror = () => resolve(null);
    })`)

  // 8a. Hive 未登录 gate：清登录态 + 新文档不写 mock 登录态 → 内核加载前排队 → 放行内核 → 配置就绪但 config=null
  serverMode = 'ok'
  await evaluate(`(() => {
    localStorage.setItem('probe:hive-login', '0');
    localStorage.removeItem('chat-demo:hive-token');
    localStorage.removeItem('chat-demo:hive-account');
    localStorage.removeItem('chat-demo:api-key');
    localStorage.setItem('chat-demo:active-session-id', 'S1');
  })()`)
  messageRequests.length = 0
  pageErrors.length = 0
  const pausedGateReload = await reloadWithKernelHold()
  await waitFor(`document.querySelectorAll('[data-testid="boot-session-item"]').length === 2`, 6_000, 'gate shell sessions')
  await setInputValue('[data-testid="boot-chat-input"]', '未登录时排队消息')
  await pressEnter()
  await waitFor(`document.querySelector('[data-testid="boot-queued-message"]')`, 4_000, 'gate queued preview')
  assert.equal(await inputValue('[data-testid="boot-chat-input"]'), '', 'gate 排队清空输入')
  assert.equal(await readDraftFor('S1'), null, 'gate 排队后草稿行已清空（快照仅在队列）')
  await continuePaused(pausedGateReload)
  await disableFetch()
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 20_000, 'kernel phase after gate reload')
  // kernel flush 等配置（bootstrap → config=null）→ 回填草稿 + toast；App 渲染登录引导
  await waitFor(`Boolean(document.querySelector('[data-testid="miniapp-launcher"], button[aria-label="小程序"]')) || document.body.innerText.includes('登录 FDE2E 账号')`, 15_000, 'App/hive gate rendered')
  await waitFor(`document.body.innerText.includes('排队消息未发送')`, 8_000, 'gate restore toast visible')
  assert.equal(await readDraftFor('S1'), '未登录时排队消息', 'P0-1 gate: 未登录时排队快照回填到 S1 草稿（IDB）')
  const gateToast = await evaluate(`document.body.innerText.includes('排队消息未发送')`)
  assert.equal(gateToast, true, 'P0-1 gate: 显示排队消息已恢复 toast')
  await sleep(600)
  assert.equal(
    messageRequests.some((r) => r.content.includes('未登录时排队消息')),
    false,
    'P0-1 gate: 未登录时排队消息不得被发送'
  )
  // 会话标题/列表仍在（App Hive gate 欢迎页），草稿不静默丢失
  shotFiles.push(await screenshot('07-kernel-config-gate-restored'))

  // 8b. bootstrap 配置失败（/api/chat/* 404）+ 已登录 mock token → config=null → 回填草稿 + toast
  serverMode = 'configFail'
  await evaluate(`(() => {
    localStorage.setItem('probe:hive-login', '1');
    localStorage.setItem('chat-demo:hive-token', 'mock-token');
    localStorage.setItem('chat-demo:hive-account', JSON.stringify(${JSON.stringify(A_ACCOUNT)}));
    localStorage.removeItem('chat-demo:api-key');
    localStorage.setItem('chat-demo:active-session-id', 'S2');
  })()`)
  messageRequests.length = 0
  const pausedFailReload = await reloadWithKernelHold()
  await waitFor(`document.querySelectorAll('[data-testid="boot-session-item"]').length === 2`, 6_000, 'bootstrap-fail shell sessions')
  await setInputValue('[data-testid="boot-chat-input"]', '配置失败时排队消息')
  await pressEnter()
  await waitFor(`document.querySelector('[data-testid="boot-queued-message"]')`, 4_000, 'bootstrap-fail queued preview')
  await continuePaused(pausedFailReload)
  await disableFetch()
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 20_000, 'kernel phase after bootstrap-fail reload')
  await waitFor(`document.body.innerText.includes('排队消息未发送')`, 10_000, 'bootstrap-fail restore toast visible')
  assert.equal(await readDraftFor('S2'), '配置失败时排队消息', 'P0-1 bootstrap fail: 排队快照回填到 S2 草稿（IDB）')
  await sleep(600)
  assert.equal(
    messageRequests.some((r) => r.content.includes('配置失败时排队消息')),
    false,
    'P0-1 bootstrap fail: 配置未就绪时排队消息不得被发送'
  )
  assert.equal(pausedRequests.length >= 1, true, 'bootstrap-fail reload kernel chunk requested')
  shotFiles.push(await screenshot('08-kernel-bootstrap-fail-restored'))

  // 恢复登录态与 server mode 供后续断言
  serverMode = 'ok'
  await evaluate(`localStorage.setItem('probe:hive-login', '1')`)
  const fatal = pageErrors.filter(
    (text) =>
      !/mock: not found|Failed to load resource|404|401|Not Found|favicon|net::ERR_|Loading chunk|injected kernel failure|500/.test(text)
  )
  assert.deepEqual(fatal, [], `页面不应出现未预期错误: ${fatal.join(' | ')}`)
  console.log(`OK: 启动壳探针通过；截图：${shotFiles.join(', ')}`)
} catch (error) {
  console.error('PROBE FAIL:', error)
  try {
    const diag = await evaluate(`(() => ({
      phase: document.documentElement.dataset.bootPhase,
      shellInput: document.querySelector('[data-testid="boot-chat-input"]')?.value ?? null,
      shellInputs: document.querySelectorAll('[data-testid="boot-chat-input"]').length,
      bootSessions: document.querySelectorAll('[data-testid="boot-session-item"]').length,
      appSessions: document.querySelectorAll('[data-testid="session-item"]').length,
      queued: document.querySelectorAll('[data-testid="boot-queued-message"]').length,
      error: document.querySelector('[data-testid="boot-kernel-error"]')?.textContent ?? null,
      textarea: document.querySelector('textarea')?.value ?? null,
      storedActive: localStorage.getItem('chat-demo:active-session-id'),
      paused: ${JSON.stringify(pausedRequests.map((p) => p.request.url))},
      bodyText: (document.body.innerText || '').slice(0, 600),
    }))()`)
    console.error('DIAG:', JSON.stringify(diag).slice(0, 2500))
  } catch (diagError) {
    console.error('DIAG failed:', diagError)
  }
  exitCode = 1
} finally {
  await cleanup()
}

process.exit(exitCode)
