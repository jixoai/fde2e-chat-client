/**
 * 输入框 `#` 会话补全探针（chat-session-refs-router S3）：
 *   node scripts/session-completion-probe.mjs
 *
 * 1) Node 段：tsc --ignoreConfig 编译 `src/services/chat/sessionRefInput.ts` 后断言触发矩阵
 *    （行首 `#`、` #`、`\n#`、`\t#`、`abc#`、`(#`、`a#b`、`#foo` 光标末尾/中间、`#foo bar`、
 *    fenced code / 行内 code、查询长度上限、中文/字母/id 过滤与 updatedAt 降序/最多 8 条、
 *    applySessionCompletion 替换/转义 `]`/换行折空格/空标题兜底/已紧跟空格不重复加/光标位置）；
 * 2) 静态断言：ChatInput.tsx / SessionCompletionList.tsx / ChatInput.module.css / i18n zh/en
 *    含 session-completion 相关 testid、IME composition 处理、单色图标与主题令牌、浮层 z-index；
 * 3) 可选真实浏览器段（本机 Chrome 存在时）：mock Hive API + 打包 dist + CDP，
 *    在欢迎页/会话页输入 `#`、` #ali` 触发浮层，键盘 Arrow/Enter 与点击应用，`abc#` 与光标移离
 *    不触发，`#foo bar` 不触发，Esc 关闭后保持关闭，Enter 发送回归（无补全时仍发送）。
 *    截图存 /private/tmp/session-completion-shots/；无 Chrome 时仅跳过浏览器段（静态/Node 断言仍 PASS）。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const readSrc = (file) => readFileSync(path.join(root, file), 'utf8')

// ---------------------------------------------------------------------------
// 1. Node 段：编译并测试 sessionRefInput 纯函数
// ---------------------------------------------------------------------------
const tmpRoot = path.join(root, 'tmp', 'session-completion-probe')
const buildDir = path.join(tmpRoot, 'build')
rmSync(tmpRoot, { recursive: true, force: true })
mkdirSync(buildDir, { recursive: true })

const entry = path.join(tmpRoot, '__session-completion-entry.ts')
writeFileSync(
  entry,
  `export * as sessionRefInput from '../../src/services/chat/sessionRefInput.js'\n`
)

execFileSync(
  path.join(root, 'node_modules', '.bin', 'tsc'),
  [
    '--ignoreConfig',
    entry,
    path.join(root, 'src/env.d.ts'),
    '--outDir',
    buildDir,
    '--rootDir',
    root,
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
const builtModule = pathToFileURL(
  path.join(buildDir, 'tmp', 'session-completion-probe', '__session-completion-entry.js')
).href
const { sessionRefInput } = await import(builtModule)
const {
  findSessionCompletionTrigger,
  filterSessionCandidates,
  applySessionCompletion,
  escapeSessionRefTitle,
  formatSessionRefToken,
} = sessionRefInput

// 触发矩阵：返回 null 的用例
const noTriggerCases = [
  ['空文本', '', 0],
  ['caret 越界', '#foo', 10],
  ['abc# 非空白前缀', 'abc#', 4],
  ['(# 括号前缀', '(#', 2],
  ['a#b 中间井号', 'a#b', 3],
  ['#foo bar 光标在 bar 末尾', '#foo bar', 8],
  ['#foo 光标在 # 前（caret=start）', '#foo', 0],
  ['#foo 光标在查询词中间', '#foo', 2],
  ['空白后 # 光标在 # 前', ' #abc', 1],
  ['fenced ``` block 内', '```\n#foo', 8],
  ['fenced ~~~ block 内', '~~~\n#foo', 8],
  ['行内反引号内', 'a `#foo', 8],
  // P2 复核：fenced 内容行首 ``` 不得误闭合 ~~~ 围栏
  ['~~~ 围栏内内容行首 ``` 不闭合', '~~~\n```\n#foo\n~~~', 12],
  ['``` 围栏内内容行首 ~~~ 不闭合', '```\n~~~\n#foo\n```', 12],
  ['```` 围栏内更短 ``` 不闭合', '````\n```\n#foo\n````', 13],
  // P2 复核：行内 code 多反引号（可跨行）不得误判
  ['跨行行内 code span 内不触发', '`a\n#foo ` x', 7],
  ['双反引号 span 内不触发', 'a ``code ` #x `` ', 14],
  ['# 后含制表符', '#foo\tbar', 5],
  ['# 后含换行', '#foo\n', 5],
  ['query 超长', `#${'a'.repeat(65)}`, 66],
]

for (const [label, text, caret] of noTriggerCases) {
  assert.equal(
    findSessionCompletionTrigger(text, caret),
    null,
    `不应触发: ${label} (${JSON.stringify(text)}@${caret})`
  )
}

// 触发矩阵：返回 trigger 的用例
const triggerCases = [
  ['行首 #', '#', 1, { start: 0, end: 1, query: '' }],
  ['行首 # 带查询', '#foo', 4, { start: 0, end: 4, query: 'foo' }],
  ['空格后 #', ' #', 2, { start: 1, end: 2, query: '' }],
  ['空格后 # 带查询', '请参考 #ali', 8, { start: 4, end: 8, query: 'ali' }],
  ['\\n 后 #', '\n#', 2, { start: 1, end: 2, query: '' }],
  ['\\n 后 # 带查询', '前面的\n#中文', 7, { start: 4, end: 7, query: '中文' }],
  ['\\t 后 #', '\t#', 2, { start: 1, end: 2, query: '' }],
  ['全角空格后 #', '\u3000#周报', 4, { start: 1, end: 4, query: '周报' }],
  ['行首 # 紧接 # 之后（空查询）', '#', 1, { start: 0, end: 1, query: '' }],
  ['# 后非空白但 caret 在词尾（后面是行尾）', 'x #foo', 6, { start: 2, end: 6, query: 'foo' }],
  ['# 后接标点（查询词含符号）', ' #foo-bar', 9, { start: 1, end: 9, query: 'foo-bar' }],
  ['#foo 后接空格，光标在词尾（查询词末尾）', '#foo bar', 4, { start: 0, end: 4, query: 'foo' }],
  ['跨行行内 code 关闭后 # 触发（原奇偶判定误判）', '`a\nb` #foo', 10, { start: 6, end: 10, query: 'foo' }],
  ['行内 code 关闭后 # 触发', 'a `x` #z', 8, { start: 6, end: 8, query: 'z' }],
]
for (const [label, text, caret, expected] of triggerCases) {
  assert.deepEqual(findSessionCompletionTrigger(text, caret), expected, `应触发: ${label}`)
}

// 候选过滤/排序/上限
const sessions = [
  { id: 's-1', title: '周报计划', updatedAt: 100 },
  { id: 's-2', title: 'Alpha 项目', updatedAt: 500 },
  { id: 's-3', title: 'alpha 讨论', updatedAt: 300 },
  { id: 's-4', title: '', updatedAt: 400 },
  { id: 'id-alpha-5', title: '无关标题', updatedAt: 200 },
  ...Array.from({ length: 8 }, (_, i) => ({
    id: `x-${i}`,
    title: `alpha ${i}`,
    updatedAt: 50 - i,
  })),
]
assert.deepEqual(
  filterSessionCandidates(sessions, '  ALPHA  ').map((item) => item.id),
  ['s-2', 's-3', 'id-alpha-5', 'x-0', 'x-1', 'x-2', 'x-3', 'x-4'],
  '大小写不敏感 + updatedAt 降序 + 最多 8 条'
)
assert.deepEqual(
  filterSessionCandidates(sessions, '周报').map((item) => item.id),
  ['s-1'],
  '中文标题过滤'
)
assert.deepEqual(
  filterSessionCandidates([{ id: 'a', title: '', updatedAt: 1 }], 'zzz'),
  [],
  '无匹配返回空数组'
)
assert.deepEqual(
  filterSessionCandidates(sessions, '').map((item) => item.id).length,
  8,
  '空查询最多 8 条'
)
assert.deepEqual(
  filterSessionCandidates([{ id: 'none', updatedAt: 1 }], '').map((item) => item.title),
  [''],
  '无标题候选 title 为 ""（调用方显示新对话）'
)

// 转义 / 格式化 / 应用
assert.equal(escapeSessionRefTitle('周报]计划\n第二行'), '周报&#93;计划 第二行', '标题实体转义 ] 与换行')
assert.equal(
  formatSessionRefToken({ id: 'abc', title: '周报' }, '新对话'),
  '[#周报](#abc)',
  '引用格式'
)
assert.equal(
  formatSessionRefToken({ id: 'abc', title: '' }, '新对话'),
  '[#新对话](#abc)',
  '空标题兜底'
)
assert.equal(
  formatSessionRefToken({ id: 'abc', title: null }, '新对话'),
  '[#新对话](#abc)',
  'null 标题兜底'
)

const applied = applySessionCompletion(
  '请参考 #ali',
  { start: 4, end: 8, query: 'ali' },
  { id: 's-2', title: 'Alpha 项目' },
  '新对话'
)
assert.equal(applied.text, '请参考 [#Alpha 项目](#s-2) ', '替换 `#查询词` 并补空格')
assert.equal(applied.caret, '请参考 [#Alpha 项目](#s-2) '.length, '光标在引用+空格之后')
assert.equal(
  applied.text.slice(0, applied.caret),
  '请参考 [#Alpha 项目](#s-2) ',
  '光标切片等于前缀+引用+空格'
)
const appliedWithSpace = applySessionCompletion(
  '请参考 #ali 后面',
  { start: 4, end: 8, query: 'ali' },
  { id: 's-2', title: 'Alpha' },
  '新对话'
)
assert.equal(appliedWithSpace.text, '请参考 [#Alpha](#s-2) 后面', '原文已有空格不重复加')
assert.equal(appliedWithSpace.caret, '请参考 [#Alpha](#s-2) '.length, '已有空格时光标仍在空格前')
const appliedLeading = applySessionCompletion(
  '前 #',
  { start: 2, end: 3, query: '' },
  { id: 's-9', title: '带]标题' },
  '新对话'
)
assert.equal(appliedLeading.text, '前 [#带&#93;标题](#s-9) ', '前导空格保留 + 标题 ] 实体转义')
const appliedAtEnd = applySessionCompletion(
  '#fe',
  { start: 0, end: 3, query: 'fe' },
  { id: 's-0', title: '' },
  '新对话'
)
assert.equal(appliedAtEnd.text, '[#新对话](#s-0) ', '行首空标题兜底')
console.log('OK 1: sessionRefInput 触发矩阵/过滤/应用断言通过')

// ---------------------------------------------------------------------------
// 2. 静态断言：组件/i18n/样式
// ---------------------------------------------------------------------------
const chatInputSrc = readSrc('src/components/chatInput/ChatInput.tsx')
const listSrc = readSrc('src/components/chatInput/SessionCompletionList.tsx')
const cssSrc = readSrc('src/components/chatInput/ChatInput.module.css')
const zhSrc = readSrc('src/i18n/zh.ts')
const enSrc = readSrc('src/i18n/en.ts')
const uiHaystack = `${chatInputSrc}\n${listSrc}`

for (const token of [
  'sessionCompletionEmpty',
  'sessionCompletionLabel',
  'data-testid="session-completion"',
  'data-testid="session-completion-item"',
  'data-testid="session-completion-empty"',
  'data-session-id',
  'role="option"',
  'aria-selected',
  'onCompositionStart',
  'onCompositionEnd',
  'composingRef',
  'ArrowDown',
  'ArrowUp',
  "'Tab'",
  "'Escape'",
  'applySessionCompletion',
  'filterSessionCandidates',
  'findSessionCompletionTrigger',
  'IconMessageOutline16',
  'setSelectionRange',
  'onKeyUp',
  'onSelect',
]) {
  assert.ok(uiHaystack.includes(token), `ChatInput/浮层缺少: ${token}`)
}
assert.ok(uiHaystack.includes('preventDefault()'), '应用候选时阻止默认行为')
assert.ok(uiHaystack.includes('aria-activedescendant'), 'textarea 关联高亮项')
assert.ok(!listSrc.includes('<textarea'), '浮层不使用 textarea（保持主 textarea 唯一）')
assert.ok(
  cssSrc.includes('.completion {') && cssSrc.includes('z-index: 90'),
  '浮层 z-index 90（高于输入框、低于模态 1000）'
)
assert.ok(cssSrc.includes('var(--dsw-specific-menu)'), '浮层背景使用主题令牌 --dsw-specific-menu')
assert.ok(cssSrc.includes('var(--dsw-alias-interactive-bg-hover-accent)'), '高亮项使用主题悬浮令牌')
assert.ok(
  cssSrc.includes('overflow-x: hidden') && cssSrc.includes('overflow-y: auto'),
  '浮层不横向溢出且纵向可滚'
)
assert.ok(zhSrc.includes("sessionCompletionEmpty: '没有匹配的会话'"), 'zh 空态文案')
assert.ok(zhSrc.includes("sessionCompletionLabel: '会话补全'"), 'zh 标签文案')
assert.ok(enSrc.includes('sessionCompletionEmpty:'), 'en 同步 sessionCompletionEmpty')
assert.ok(enSrc.includes('sessionCompletionLabel:'), 'en 同步 sessionCompletionLabel')
// 回归：Enter 发送/Shift+Enter 换行/IME 逻辑保留
assert.ok(
  chatInputSrc.includes(
    "event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing"
  ),
  '保留 Enter 发送 + IME 判断'
)
assert.ok(chatInputSrc.includes("aria-label={t('send')}"), '发送按钮回归保留')
console.log('OK 2: ChatInput/浮层/i18n/样式静态断言通过')

// ---------------------------------------------------------------------------
// 3. 可选 Chrome 交互段
// ---------------------------------------------------------------------------
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
if (!existsSync(chromePath)) {
  console.log('SKIP 3: Chrome 不存在，跳过浏览器交互段（Node/静态断言已通过）')
  rmSync(tmpRoot, { recursive: true, force: true })
  process.exit(0)
}

const PORT = Number(process.env.SESSION_COMPLETION_PROBE_PORT ?? 13695)
const CDP_PORT = Number(process.env.SESSION_COMPLETION_CDP_PORT ?? 9346)
const ORIGIN = `http://127.0.0.1:${PORT}`
const shotDir = '/private/tmp/session-completion-shots'
const distDir = path.join(root, 'dist-for-probe')
rmSync(distDir, { recursive: true, force: true })
rmSync(shotDir, { recursive: true, force: true })
mkdirSync(shotDir, { recursive: true })

execFileSync(
  path.join(root, 'node_modules', '.bin', 'rspack'),
  ['build', '-c', 'rspack.config.ts'],
  {
    cwd: root,
    stdio: 'pipe',
    env: {
      ...process.env,
      NODE_ENV: 'production',
      API_ORIGIN: ORIGIN,
      CHAT_CONFIG_URL: `${ORIGIN}/api/chat/public-config`,
      HIVE_API_ORIGIN: ORIGIN,
    },
  }
)
// rspack 输出固定为 dist；探针用独立目录避免覆盖/留下污染（构建后移动到 dist-for-probe）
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
        config: {
          enabled: true,
          baseUrl: `${ORIGIN}/v1`,
          model: 'mock-model',
          models: [{ id: 'mock-model', maxContextTokens: 128000 }],
        },
        key: {
          bound: true,
          groupKey: 'normal',
          groupName: '普通组',
          balanceCents: 1000,
          concurrency: 4,
        },
        account: A_ACCOUNT,
      })
    }
    if (pathname === '/api/chat/public-config') {
      return json(res, 200, {
        enabled: true,
        baseUrl: `${ORIGIN}/v1`,
        model: 'mock-model',
        models: [{ id: 'mock-model', maxContextTokens: 128000 }],
      })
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
    req.on('data', (chunk) => {
      bodyText += chunk
    })
    req.on('end', () => {
      let lastUserText = bodyText
      try {
        const parsed = JSON.parse(bodyText)
        const messages = Array.isArray(parsed.messages) ? parsed.messages : []
        const lastUser = [...messages].reverse().find((m) => m && m.role === 'user')
        if (lastUser) lastUserText = JSON.stringify(lastUser)
      } catch {}
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      const frames = [
        {
          type: 'message_start',
          message: {
            id: 'm-probe',
            model: 'mock-model',
            usage: { input_tokens: 120, output_tokens: 0 },
          },
        },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        {
          type: 'content_block_delta',
          index: 0,
          delta: {
            type: 'text_delta',
            text: lastUserText.includes('回归发送') ? '收到回归消息' : '收到引用',
          },
        },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { input_tokens: 120, output_tokens: 12 },
        },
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
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] ?? 'application/octet-stream',
    })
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
const screenshot = async (name) => {
  const result = await send('Page.captureScreenshot', { format: 'png' })
  const file = path.join(shotDir, `${name}.png`)
  writeFileSync(file, Buffer.from(result.data, 'base64'))
  return file
}
const key = async (keyName, code, windowsVirtualKeyCode, modifiers = 0) => {
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: keyName,
    code,
    windowsVirtualKeyCode,
    nativeVirtualKeyCode: windowsVirtualKeyCode,
    modifiers,
  })
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: keyName,
    code,
    windowsVirtualKeyCode,
    nativeVirtualKeyCode: windowsVirtualKeyCode,
    modifiers,
  })
}
const pressEnter = () => key('Enter', 'Enter', 13)
const pressEscape = () => key('Escape', 'Escape', 27)
const pressDown = () => key('ArrowDown', 'ArrowDown', 40)
const pressTab = () => key('Tab', 'Tab', 9)
const focusTextarea = async () =>
  evaluate(`(() => {
    const ta = document.querySelector('textarea');
    if (!ta) return false;
    ta.focus();
    return document.activeElement === ta;
  })()`)
const setTextareaValue = async (value, caret = value.length) =>
  evaluate(`(() => {
    const ta = document.querySelector('textarea');
    if (!ta) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, ${JSON.stringify(value)});
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.focus();
    ta.setSelectionRange(${caret}, ${caret});
    ta.dispatchEvent(new Event('select', { bubbles: true }));
    return true;
  })()`)
const typeIntoTextarea = async (text) => {
  await send('Input.insertText', { text })
}
const completionState = () =>
  evaluate(`(() => {
    const box = document.querySelector('[data-testid="session-completion"]');
    if (!box) return { open: false };
    const items = [...box.querySelectorAll('[data-testid="session-completion-item"]')];
    const boxRect = box.getBoundingClientRect();
    const active = items.find((el) => el.getAttribute('aria-selected') === 'true');
    const ta = document.querySelector('textarea');
    return {
      open: true,
      count: items.length,
      ids: items.map((el) => el.getAttribute('data-session-id')),
      titles: items.map((el) => el.textContent.trim()),
      activeId: active ? active.getAttribute('data-session-id') : null,
      activeIndex: active ? items.indexOf(active) : -1,
      empty: Boolean(box.querySelector('[data-testid="session-completion-empty"]')),
      boxRect: { left: boxRect.left, right: boxRect.right, top: boxRect.top, bottom: boxRect.bottom, width: boxRect.width, height: boxRect.height },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      textareaRect: ta ? (() => { const r = ta.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right } })() : null,
      value: ta ? ta.value : null,
      caret: ta ? ta.selectionStart : null,
      iconCount: items.reduce((sum, el) => sum + el.querySelectorAll('svg').length, 0),
    };
  })()`)

const pageErrors = []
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
    })()`,
  })
  await send('Page.navigate', { url: `${ORIGIN}/` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel phase')
  await waitFor(`document.querySelector('textarea')`, 20_000, 'chat textarea')

  // 预热两条会话（通过真实发送消息生成标题），再回到欢迎页做补全断言
  const sendAndWait = async (text, waitReply) => {
    await setTextareaValue(text, text.length)
    await sleep(80)
    await pressEnter()
    await waitFor(
      `document.querySelector('textarea')?.value === ''`,
      10_000,
      'draft cleared after send'
    )
    if (waitReply) {
      await waitFor(
        `document.body.textContent.includes(${JSON.stringify(waitReply)})`,
        15_000,
        `reply ${waitReply}`
      )
    }
  }
  await sendAndWait('Alpha 项目', '收到引用')
  await waitFor(
    `document.querySelector('[data-testid="session-item"], [data-testid="session-bg-item"]')`,
    8_000,
    'first session item'
  )
  // 新对话按钮没有 testid：按文本查找「开启新对话」
  await evaluate(`(() => {
    const btn = [...document.querySelectorAll('button')].find((el) => el.textContent.includes('开启新对话'));
    btn?.click();
  })()`)
  await sleep(300)
  await waitFor(`document.querySelector('textarea')?.value === ''`, 6_000, 'new chat empty')
  await sendAndWait('alpha 讨论', '收到引用')
  await sleep(200)
  await evaluate(`(() => {
    const btn = [...document.querySelectorAll('button')].find((el) => el.textContent.includes('开启新对话'));
    btn?.click();
  })()`)
  await sleep(400)
  await waitFor(`document.querySelector('textarea')?.value === ''`, 6_000, 'welcome textarea empty')
  const seeded = await evaluate(`(() => {
    return [...document.querySelectorAll('[data-testid="session-item"], [data-testid="session-bg-item"]')].map((el) => ({ id: el.getAttribute('data-session-id'), title: el.textContent }));
  })()`)
  console.log('seeded sessions:', JSON.stringify(seeded))
  assert.ok(
    seeded.length >= 2,
    `预热后至少有 2 条会话（实际 ${seeded.length}: ${JSON.stringify(seeded)}）`
  )

  // 1) 行首 `#` 触发
  assert.ok(await focusTextarea(), 'textarea 可聚焦')
  await setTextareaValue('', 0)
  await typeIntoTextarea('#')
  await waitFor(
    `document.querySelector('[data-testid="session-completion"]')`,
    6_000,
    'completion open at line start'
  )
  let state = await completionState()
  assert.equal(state.open, true, '行首 # 弹出补全')
  assert.ok(state.count >= 2, `候选数 ≥2（实际 ${state.count}: ${state.ids}）`)
  assert.ok(state.ids.length >= 2, `候选项来自 store sessions（实际 ${JSON.stringify(state.ids)}）`)
  // 安装态：草稿内容生成标题 `Alpha 项目` / `alpha 讨论`；无标题候选走「新对话」占位（静态断言已覆盖）。
  assert.equal(state.activeIndex, 0, '默认高亮首项')
  assert.ok(state.iconCount >= state.count, '每个候选带气泡图标 svg')
  assert.ok(state.boxRect.bottom <= state.textareaRect.top + 1, '浮层位于 textarea 上方')
  assert.ok(state.boxRect.left >= 0 && state.boxRect.right <= state.viewport.width, '浮层在视口内')
  await screenshot('01-desktop-hash-trigger')

  // 2) 输入查询词过滤 + ArrowDown 高亮
  await typeIntoTextarea('alpha')
  await waitFor(
    `document.querySelector('[data-testid="session-completion-item"]')`,
    4_000,
    'completion items after query'
  )
  state = await completionState()
  assert.equal(state.count, 2, `alpha 过滤 2 条（实际 ${state.count}: ${state.ids}）`)
  assert.ok(
    state.titles[0].includes('alpha 讨论'),
    `updatedAt 最新（alpha 讨论，后发送）在前（实际 ${JSON.stringify(state.titles)}）`
  )
  await pressDown()
  await sleep(80)
  state = await completionState()
  assert.ok(
    state.titles[state.activeIndex].includes('Alpha 项目'),
    `ArrowDown 移动高亮（实际 activeIndex=${state.activeIndex}, titles=${JSON.stringify(state.titles)}）`
  )
  await screenshot('02-desktop-filter-arrow')

  // 3) Enter 应用（阻止发送：消息数不变、草稿变引用+空格、光标在末尾）
  const beforeMessages = await evaluate(
    `document.querySelectorAll('[data-testid="user-message"], [data-testid="assistant-message"]').length`
  )
  await pressEnter()
  await waitFor(
    `!document.querySelector('[data-testid="session-completion"]')`,
    4_000,
    'completion closed after apply'
  )
  await sleep(120)
  state = await evaluate(`(() => {
    const ta = document.querySelector('textarea');
    return { value: ta.value, caret: ta.selectionStart };
  })()`)
  assert.ok(
    /^\[#Alpha 项目\]\(#[^)]+\) $/.test(state.value),
    `Enter 应用引用并补空格（实际 ${JSON.stringify(state.value)}）`
  )
  assert.equal(state.caret, state.value.length, '光标在引用+空格末尾')
  assert.equal(
    await evaluate(
      `document.querySelectorAll('[data-testid="user-message"], [data-testid="assistant-message"]').length`
    ),
    beforeMessages,
    '补全打开时 Enter 不发送消息'
  )
  await screenshot('03-desktop-applied')

  // 4) 空格后 # 触发且前导空格保留；Tab 应用；Esc 关闭保持
  await setTextareaValue('请参考 ', 4)
  await typeIntoTextarea('#')
  await waitFor(
    `document.querySelector('[data-testid="session-completion"]')`,
    6_000,
    'completion open after space'
  )
  state = await completionState()
  const altCount = state.count
  assert.ok(altCount >= 2, '空格后 # 触发')
  await pressEscape()
  await sleep(100)
  assert.equal((await completionState()).open, false, 'Esc 关闭浮层')
  await pressDown()
  await sleep(150)
  assert.equal((await completionState()).open, false, 'Esc 关闭后非编辑键不重开（触发签名未变）')
  // 触发签名变化（继续编辑查询词）后按 spec 允许重新打开；清空后重试 Tab 应用
  await setTextareaValue('前 #a', 4)
  await waitFor(
    `document.querySelector('[data-testid="session-completion"]')`,
    4_000,
    'completion reopened by trigger'
  )
  await pressTab()
  await waitFor(
    `!document.querySelector('[data-testid="session-completion"]')`,
    4_000,
    'completion closed after tab'
  )
  await sleep(100)
  const tabApplied = await evaluate(`document.querySelector('textarea').value`)
  assert.ok(
    tabApplied.startsWith('前 [#'),
    `Tab 应用保留前导空格（实际 ${JSON.stringify(tabApplied)}）`
  )
  assert.ok(tabApplied.endsWith(') '), 'Tab 应用补空格')

  // 5) 非边界不触发：abc#、光标移离 #
  await setTextareaValue('abc', 3)
  await typeIntoTextarea('#')
  await sleep(250)
  assert.equal((await completionState()).open, false, 'abc# 不触发')
  await setTextareaValue('#foo', 4)
  await sleep(150)
  assert.equal((await completionState()).open, true, '#foo 触发')
  // 光标移离 #（真实键盘方向键）：caret 4 → 2 处于查询词中间、→ 0 在 # 之前，均不触发
  // 先确保 caret 稳定在 4（React 重渲染后浏览器可能把选区拨回 0）：重设选区并等一拍
  await evaluate(`(() => { const ta = document.querySelector('textarea'); ta.focus(); ta.setSelectionRange(4, 4); return ta.selectionStart; })()`)
  await sleep(100)
  for (let i = 0; i < 2; i += 1) {
    await key('ArrowLeft', 'ArrowLeft', 37)
    await sleep(120)
  }
  assert.equal(
    await evaluate(`document.querySelector('textarea').selectionStart`),
    2,
    'ArrowLeft 两次后光标=2'
  )
  assert.equal((await completionState()).open, false, '光标在查询词中间不触发')
  for (let i = 0; i < 2; i += 1) {
    await key('ArrowLeft', 'ArrowLeft', 37)
    await sleep(120)
  }
  assert.equal(
    await evaluate(`document.querySelector('textarea').selectionStart`),
    0,
    'ArrowLeft 后光标=0'
  )
  assert.equal((await completionState()).open, false, '光标在 # 前（caret=0）不触发')
  await key('ArrowRight', 'ArrowRight', 39)
  await sleep(200)
  assert.equal(
    await evaluate(`document.querySelector('textarea').selectionStart`),
    1,
    'ArrowRight 后光标=1'
  )
  assert.equal((await completionState()).open, true, '光标紧接 # 之后（caret=1，空查询）触发')
  await setTextareaValue('#foo bar', 8)
  await sleep(200)
  assert.equal((await completionState()).open, false, '#foo bar 光标在 bar 末尾不触发')

  // 6) 空候选态：不阻塞输入
  await setTextareaValue('#', 1)
  await typeIntoTextarea('zzz-no-match')
  await waitFor(
    `document.querySelector('[data-testid="session-completion-empty"]')`,
    4_000,
    'empty state'
  )
  state = await completionState()
  assert.equal(state.open, true, '无匹配时仍显示浮层空态')
  assert.equal(state.empty, true, '显示空态文案')
  assert.equal(state.count, 0, '无候选项')
  await screenshot('04-desktop-empty')
  // 空候选不阻塞发送：Enter 直接发送当前文本（不换行、不拦截）
  await pressEnter()
  await waitFor(
    `document.querySelector('textarea')?.value === ''`,
    10_000,
    'empty-state enter sends'
  )
  await waitFor(`document.body.textContent.includes('#zzz-no-match')`, 6_000, 'sent text visible')
  await sleep(200)
  assert.equal((await completionState()).open, false, '发送后浮层自然消失')

  // 7) 点击候选应用 + mousedown preventDefault 保持焦点
  await setTextareaValue('引用 #', 3)
  await waitFor(
    `document.querySelector('[data-testid="session-completion-item"]')`,
    4_000,
    'items for click'
  )
  const clicked = await evaluate(`(() => {
    const item = document.querySelector('[data-testid="session-completion-item"]');
    const id = item.getAttribute('data-session-id');
    const r = item.getBoundingClientRect();
    item.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: r.left + 8, clientY: r.top + 8 }));
    item.click();
    return id;
  })()`)
  assert.ok(clicked, '候选项存在')
  await waitFor(
    `!document.querySelector('[data-testid="session-completion"]')`,
    4_000,
    'closed after click'
  )
  await sleep(100)
  const clickApplied = await evaluate(
    `(() => { const ta = document.querySelector('textarea'); return { value: ta.value, caret: ta.selectionStart, focused: document.activeElement === ta }; })()`
  )
  assert.ok(
    clickApplied.value.startsWith('引用 [#') && clickApplied.value.endsWith(') '),
    '点击应用引用'
  )
  assert.equal(clickApplied.focused, true, '点击后 textarea 保持焦点')
  await screenshot('05-desktop-click-applied')

  // 8) 回归：无补全时 Enter 仍发送；无匹配时闭合并发送
  await setTextareaValue('回归发送', 4)
  await sleep(150)
  assert.equal((await completionState()).open, false, '普通文本不弹浮层')
  await pressEnter()
  await waitFor(
    `document.querySelector('[data-testid="session-item"], [data-testid="session-bg-item"]') && document.body.textContent.includes('收到回归消息')`,
    15_000,
    'sent message regression'
  )
  const sentOk = await evaluate(
    `document.body.textContent.includes('收到回归消息') || [...document.querySelectorAll('textarea')].some((ta) => ta.value === '')`
  )
  assert.equal(sentOk, true, 'Enter 发送回归正常')
  await screenshot('06-desktop-regression-sent')

  // 9) 移动端 390：浮层在视口内不横向溢出
  await send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  })
  await sleep(400)
  await waitFor(`document.querySelector('textarea')`, 8_000, 'mobile textarea')
  await evaluate(`(() => { const ta = document.querySelector('textarea'); if (ta) ta.focus(); })()`)
  await setTextareaValue('#', 1)
  await waitFor(
    `document.querySelector('[data-testid="session-completion"]')`,
    6_000,
    'mobile completion'
  )
  state = await completionState()
  assert.ok(
    state.boxRect.left >= 0 && state.boxRect.right <= 390,
    `移动端浮层不横向溢出（${JSON.stringify(state.boxRect)}）`
  )
  assert.ok(state.boxRect.top >= 0 && state.boxRect.bottom <= 844, '移动端浮层在视口内')
  await screenshot('07-mobile-viewport')

  console.log('OK 3: Chrome 交互段全部通过')
  console.log(`截图: ${shotDir}`)
  console.log(`page errors: ${pageErrors.length}`)
} catch (error) {
  exitCode = 1
  console.error('FAIL:', error?.stack ?? error)
  console.error('pageErrors:', pageErrors)
} finally {
  await cleanup()
}
process.exit(exitCode)
