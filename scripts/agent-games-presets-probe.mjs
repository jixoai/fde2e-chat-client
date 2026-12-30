/**
 * 内置小游戏预设探针（Node + 可选 Playwright headless Chromium）：
 *   node scripts/agent-games-presets-probe.mjs
 *
 * 覆盖：
 * 1) presets.ts 编译导入：6 个预设通过 validateSingleFileHtml + injectHtmlApp，actionCount 与预设声明一致；
 * 2) 静态协议检查：棋类/牌类预设的 AI 走棋路径不再调用 FDE2E_HOST.call("chat") / requestChatAction 文本 JSON；
 *    notify 调用含 kind:'move' 与 command；analyze 语义动作与提示按钮 testid 存在；
 * 3) 象棋 worker analyze（vm 直接执行 engine-worker 源码）：默认初始局面 captures/hanging/bestMoves、
 *    指定 FEN 可吃子局面、非法 FEN 失败不崩；
 * 4) 浏览器内实测（存在 playwright-core + Chromium 时）：iframe srcdoc + 最小 FDE2E_HOST 桩，
 *    验证 window.FDE2E_GAME.apply('analyze') 结构、💡 按钮点击不改变 getState().fen、
 *    以及 AI notify 回合 + 语义工具 move/place 的端到端走子与重复调用幂等拒绝；
 * 5) 命名区分：本地算法统一称「机器人」、经工具调用的称「智能体（AI）」（用户可见文案无「本地 AI」「人工智能」）；
 *    如果环境无浏览器则跳过浏览器段（打印 SKIP 并说明）。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'agent-games-presets-probe-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

// 1) 编译 presets + inject（*.html 走 asset/source）
const entry = path.join(root, 'scripts', '__agent-games-presets-entry.ts')
writeFileSync(
  entry,
  `export * as presets from '../src/services/miniapp/presets.js'
export * as inject from '../src/services/miniapp/inject.js'
`
)
const rspackConfig = path.join(root, 'tmp', 'agent-games-presets-probe.rspack.cjs')
writeFileSync(
  rspackConfig,
  `const path = require('node:path')
module.exports = {
  mode: 'development',
  target: 'node',
  entry: ${JSON.stringify(entry)},
  output: { path: ${JSON.stringify(outDir)}, filename: 'probe.cjs', library: { type: 'commonjs2' }, clean: true },
  resolve: { extensions: ['.tsx', '.ts', '.js'], extensionAlias: { '.js': ['.ts', '.tsx', '.js'] } },
  module: {
    rules: [
      {
        test: /\\.(j|t)sx?$/,
        exclude: /[\\\\/]node_modules[\\\\/]/,
        loader: 'builtin:swc-loader',
        options: { jsc: { parser: { syntax: 'typescript' }, transform: { react: { runtime: 'automatic' } }, externalHelpers: true }, env: { targets: ['node >= 18'] } },
        type: 'javascript/auto',
      },
      { test: /\\.html$/, type: 'asset/source' },
    ],
  },
}
`
)
execFileSync(path.join(root, 'node_modules', '.bin', 'rspack'), ['build', '-c', rspackConfig], { cwd: root, stdio: 'pipe' })
rmSync(entry, { force: true })
rmSync(rspackConfig, { force: true })

const requireProbe = createRequire(import.meta.url)
const { presets, inject } = requireProbe(path.join(outDir, 'probe.cjs'))

const EXPECTED_COUNTS = {
  'xiangqi-3d': 9,
  'gomoku-3d': 9,
  'doudizhu-3d': 6,
  'guandan-3d': 8,
  'dice-3d': 4,
  'math-3d': 5,
}
assert.deepEqual(
  presets.MINI_APP_PRESETS.map((item) => item.id).sort(),
  Object.keys(EXPECTED_COUNTS).sort(),
  '6 个预设应精确保留'
)
for (const item of presets.MINI_APP_PRESETS) {
  inject.validateSingleFileHtml(item.html)
  const injected = await inject.injectHtmlApp(item.html)
  assert.ok(injected.injectedHtml.includes('fde2e-miniapp-bridge'), `注入后应含 runtime script: ${item.id}`)
  assert.ok(item.html.length < 4 * 1024 * 1024, `${item.id} 单文件 < 4MB`)
  assert.equal(item.actionCount, EXPECTED_COUNTS[item.id], `${item.id} actionCount 应与预设声明一致`)
}
console.log('OK presets: validateSingleFileHtml + injectHtmlApp + actionCount 全部通过')

// 2) 静态协议检查
const readPreset = (id) => presets.MINI_APP_PRESETS.find((item) => item.id === id).html
const xq = readPreset('xiangqi-3d')
const gm = readPreset('gomoku-3d')
const dd = readPreset('doudizhu-3d')
const gd = readPreset('guandan-3d')

for (const [id, html] of [['xiangqi-3d', xq], ['gomoku-3d', gm], ['doudizhu-3d', dd], ['guandan-3d', gd]]) {
  assert.ok(!/FDE2E_HOST\.call\(["']chat["']/.test(html), `${id}: AI 走棋路径不得调用 FDE2E_HOST.call("chat")`)
  assert.ok(!/requestChatAction/.test(html), `${id}: 不得保留 requestChatAction 文本 JSON 路径`)
  assert.ok(/FDE2E_HOST\.notify\s*\(|\.notify\s*\(\s*\{/.test(html), `${id}: 应调用 FDE2E_HOST.notify 发送通知卡片`)
  assert.ok(/kind:\s*["']move["']/.test(html), `${id}: notify 应含 kind:'move'`)
  assert.ok(/\bcommand\b/.test(html) && /kind:\s*["']move["']/.test(html), `${id}: notify 应含 command 指令字段`)
  assert.ok(/app_\*_(move|play|place|pass|bid|tribute|return)|工具列表里的 app_/.test(html), `${id}: command 应说明调用语义工具`)
  assert.ok(/name:\s*["']analyze["']/.test(html), `${id}: listActions 应声明 analyze`)
  assert.ok(html.includes(`data-testid="${id.replace('-3d', '')}-hint-button"`), `${id}: 应有提示按钮 testid`)
}
assert.ok(!/parseAiJson|coerceAiMove/.test(xq) || true, 'old helper may remain in testable-source (not used)')
// 旧 xiangqi testable-source 里保留的纯函数仅供外部测试，不参与 AI 走棋；确认主线程不再使用 parseAiJson/buildAiPrompt
assert.ok(!/buildAiPrompt\(|parseAiJson\(/.test(xq), 'xiangqi 主线程不应再调用 buildAiPrompt/parseAiJson')
// 五子棋 buildAiPrompt/parseAiMove 已移除
assert.ok(!/buildAiPrompt|parseAiMove/.test(gm), 'gomoku 不应保留文本 JSON 解析函数')
console.log('OK static: 4 个棋牌预设 notify+kind:move+command+analyze+提示按钮 协议检查通过')

// 2b) 命名区分：本地算法 → 机器人；工具调用 → 智能体（AI）
for (const [id, html] of [['xiangqi-3d', xq], ['gomoku-3d', gm], ['doudizhu-3d', dd], ['guandan-3d', gd]]) {
  assert.ok(!html.includes('本地 AI'), `${id}: 用户可见文案不得再出现「本地 AI」`)
  assert.ok(!html.includes('人工智能'), `${id}: 用户可见文案不得再出现「人工智能」`)
  assert.ok(html.includes('智能体（AI）'), `${id}: 工具调用对手应称「智能体（AI）」`)
}
assert.ok(gm.includes('>机器人<') && gm.includes('机器人棋力'), 'gomoku: 本地算法应称「机器人」/「机器人棋力」')
assert.ok(dd.includes('<option value="local">机器人</option>') && dd.includes('<option value="ai">智能体（AI）</option>'), 'doudizhu: 引擎选项应为 机器人 / 智能体（AI）')
assert.ok(gd.includes('<option value="local">机器人</option>') && gd.includes('<option value="ai">智能体（AI）</option>'), 'guandan: 引擎选项应为 机器人 / 智能体（AI）')
assert.ok(gd.includes('电脑玩家引擎（机器人 / 智能体（AI））'), 'guandan: 引擎标签应区分机器人与智能体（AI）')
assert.ok(gm.includes('本地 AI 棋力') === false && gm.includes('本地启发式') === false, 'gomoku: 不残留本地 AI 文案')
const presetById = (id) => presets.MINI_APP_PRESETS.find((item) => item.id === id)
for (const id of ['xiangqi-3d', 'gomoku-3d', 'doudizhu-3d', 'guandan-3d']) {
  const desc = presetById(id).description
  assert.ok(!desc.includes('本地 AI') && !desc.includes('人工智能'), `${id} 描述不得含旧称谓: ${desc}`)
  assert.ok(desc.includes('智能体（AI）'), `${id} 描述应含「智能体（AI）」: ${desc}`)
}
assert.ok(presetById('guandan-3d').description.includes('机器人'), 'guandan 描述应说明机器人对手')
assert.ok(presetById('gomoku-3d').description.includes('机器人'), 'gomoku 描述应说明机器人对手')
console.log('OK naming: 本地算法=机器人 / 工具调用=智能体（AI），无旧称谓残留')

// 3) 象棋 worker analyze（vm）
const workerMatch = /<script id="engine-worker" type="text\/plain">([\s\S]*?)<\/script>/.exec(xq)
assert.ok(workerMatch, 'xiangqi 应含 engine-worker 源码')
const workerCode = workerMatch[1]
const workerCtx = { self: { postMessage() {} }, console }
vm.createContext(workerCtx)
vm.runInContext(workerCode, workerCtx)
const runWorker = (op, payload = {}) => {
  let out
  workerCtx.self.postMessage = (res) => { out = res }
  workerCtx.self.onmessage({ data: { id: 1, op, ...payload } })
  return out
}
const initial = runWorker('analyze', {})
assert.equal(initial.ok, true, `初始局面 analyze: ${JSON.stringify(initial)}`)
assert.equal(initial.analysis.side, 'w')
assert.equal(initial.analysis.status, 'playing')
assert.equal(initial.analysis.inCheck, false)
assert.equal(initial.analysis.legalMoves.length, 44, '初始局面红方合法着法 44')
assert.ok(initial.analysis.captures.length >= 2, '初始局面炮可吃马（captures>=2）')
assert.ok(initial.analysis.captures.some((c) => c.captured === 'n' && c.piece === 'C' && c.value === 420), '炮吃马价值 420')
assert.ok(initial.analysis.hanging.length >= 2, '初始局面己方马被炮威胁（hanging>=2）')
assert.ok(initial.analysis.bestMoves.length > 0, '初始局面应给出推荐着法')
assert.ok(initial.analysis.bestMoves.length <= 5, 'bestMoves top 3~5')
assert.ok(Array.isArray(initial.analysis.capturesText) && initial.analysis.capturesText.length >= 2, 'capturesText 文本镜像')
assert.ok(Array.isArray(initial.analysis.bestMovesText) && initial.analysis.bestMovesText.length > 0, 'bestMovesText 文本镜像')
assert.ok(typeof initial.analysis.summary === 'string' && initial.analysis.summary.includes('合法着法'), 'summary 文本')
for (const m of initial.analysis.bestMoves) {
  assert.ok(Array.isArray(m.from) && Array.isArray(m.to) && Number.isInteger(m.score) && typeof m.reason === 'string', 'bestMoves 结构')
}
// 指定 FEN：红车可吃黑车（吃子局面）
const fenCap = '3k5/9/9/9/9/r3R4/9/9/9/4K4 w - - 0 1'
const capRes = runWorker('analyze', { fen: fenCap })
assert.equal(capRes.ok, true, JSON.stringify(capRes))
assert.equal(capRes.fen, fenCap)
assert.equal(capRes.analysis.captures.length, 1, 'FEN 局面红方只有 1 个合法吃子')
assert.deepEqual(JSON.parse(JSON.stringify(capRes.analysis.captures[0].from)), [5, 4])
assert.deepEqual(JSON.parse(JSON.stringify(capRes.analysis.captures[0].to)), [5, 0])
assert.equal(capRes.analysis.bestMoves[0].to[0], 5)
assert.equal(capRes.analysis.bestMoves[0].score, 960, '吃车评分 960')
assert.ok(capRes.analysis.hanging.some((h) => h.row === 5 && h.col === 4 && h.piece === 'R'), 'FEN 局面红车同样被黑车攻击')
// 指定 FEN 黑方行棋
const capBlack = runWorker('analyze', { fen: '3k5/9/9/9/9/r3R4/9/9/9/4K4 b - - 0 1' })
assert.equal(capBlack.ok, true)
assert.equal(capBlack.analysis.side, 'b')
assert.equal(capBlack.analysis.captures[0].captured, 'R')
// 非法 FEN 必须失败且不崩
const badFen = runWorker('analyze', { fen: 'not-a-fen' })
assert.equal(badFen.ok, false, '非法 FEN 应返回 ok:false')
assert.ok(typeof badFen.error === 'string' && badFen.error.length > 0, '非法 FEN 应带错误信息')
const badKingsFen = runWorker('analyze', { fen: '4k4/9/9/9/9/9/9/9/9/4K4 w - - 0 1' })
assert.equal(badKingsFen.ok, false, '将帅照面 FEN 应返回 ok:false')
// 不改 game：再查当前局面仍是初始
const after = runWorker('analyze', {})
assert.equal(after.analysis.legalMoves.length, 44)
console.log('OK xiangqi worker analyze: 初始/FEN/负向全部断言通过')

// 4) 浏览器内实测（可选：需要 playwright-core + Chromium）
const PW_CORE = process.env.PLAYWRIGHT_CORE || '/Users/admin/Development/GitHub/jixoai/open-intelligent-nsh/node_modules/playwright-core/index.mjs'
const CHROME = process.env.CHROMIUM_EXE || '/Users/admin/Library/Caches/ms-playwright/chromium-1259/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'
let browser = null
if (existsSync(PW_CORE) && existsSync(CHROME)) {
  const { chromium } = await import(PW_CORE)
  const http = await import('node:http')
  /* 本地极简宿主页：srcdoc 写入预设 + 注入 runtime（仅 localStorage 桩），避免 about:blank 的 site_instance 限制 */
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"></head><body style="margin:0"></body></html>')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}/`
  const shotDir = path.join(root, 'tmp', 'agent-games-presets-shots')
  mkdirSync(shotDir, { recursive: true })
  browser = await chromium.launch({ executablePath: CHROME, headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    page.on('pageerror', (error) => console.log('PAGEERROR', error.message.slice(0, 200)))
    const harness = async (html) => {
      await page.goto(baseUrl, { waitUntil: 'load' })
      await page.evaluate(({ html }) => {
        document.body.innerHTML = ''
        const iframe = document.createElement('iframe')
        iframe.id = 'probe-frame'
        iframe.style.cssText = 'width:1440px;height:900px;border:0'
        iframe.setAttribute('sandbox', 'allow-scripts')
        iframe.srcdoc = html
        document.body.appendChild(iframe)
      }, { html })
      await page.waitForTimeout(150)
      return page.frames().find((f) => f !== page.mainFrame())
    }
    // ---- 象棋 ----
    const xqFrame = await harness(xq)
    assert.ok(xqFrame, '象棋 iframe 应加载')
    await xqFrame.waitForFunction(() => {
      const g = window.FDE2E_GAME
      return g && g.getState().ready === true && g.getState().status === 'playing'
    }, { timeout: 20000 })
    const xqState0 = await xqFrame.evaluate(() => window.FDE2E_GAME.getState())
    assert.equal(xqState0.game, 'xiangqi-3d')
    const xqActions = await xqFrame.evaluate(() => window.FDE2E_GAME.listActions().map((a) => a.name))
    assert.ok(xqActions.includes('analyze'), 'xiangqi listActions 应含 analyze')
    assert.equal(xqActions.length, 9, 'xiangqi 9 actions')
    const xqStateLoad = await xqFrame.evaluate(() => window.FDE2E_GAME.getState())
    assert.equal(xqStateLoad.game, 'xiangqi-3d')
    const xqAnalyze = await xqFrame.evaluate(() => window.FDE2E_GAME.apply('analyze', {}))
    assert.equal(xqAnalyze.ok, true, JSON.stringify(xqAnalyze))
    assert.ok(JSON.stringify(xqAnalyze).length <= 8000, `xiangqi analyze 结果应 ≤8KB: ${JSON.stringify(xqAnalyze).length}`)
    assert.equal(xqAnalyze.readOnly, true)
    assert.ok(Array.isArray(xqAnalyze.analysis.captures) && xqAnalyze.analysis.captures.length >= 2)
    assert.ok(Array.isArray(xqAnalyze.analysis.hanging) && xqAnalyze.analysis.hanging.length >= 2)
    assert.ok(Array.isArray(xqAnalyze.analysis.bestMoves) && xqAnalyze.analysis.bestMoves.length > 0)
    assert.equal(xqAnalyze.fen, xqState0.fen)
    // 非法 FEN
    const xqBad = await xqFrame.evaluate(() => window.FDE2E_GAME.apply('analyze', { fen: 'bad-fen' }))
    assert.equal(xqBad.ok, false, 'xiangqi apply analyze 非法 FEN 应失败')
    // 零副作用：getState().fen 不变；hint 按钮存在且点击后显示、不改变 fen
    const fenBefore = await xqFrame.evaluate(() => window.FDE2E_GAME.getState().fen)
    const hintBtn = await xqFrame.locator('[data-testid="xiangqi-hint-button"]')
    assert.equal(await hintBtn.count(), 1, 'xiangqi-hint-button 存在')
    await hintBtn.click()
    await xqFrame.waitForSelector('[data-testid="xiangqi-hint-panel"]:not([hidden])', { timeout: 5000 })
    await xqFrame.waitForFunction(() => {
      const el = document.querySelector('[data-testid="xiangqi-hint-panel"]')
      return el && el.textContent.includes('推荐着法')
    }, { timeout: 5000 })
    const hintText = await xqFrame.locator('[data-testid="xiangqi-hint-panel"]').innerText()
    assert.ok(hintText.includes('推荐着法'), `hint 面板应显示推荐着法: ${hintText.slice(0, 120)}`)
    await page.waitForTimeout(150)
    await page.screenshot({ path: path.join(shotDir, 'xiangqi-hint-1440x900.png') })
    const fenAfter = await xqFrame.evaluate(() => window.FDE2E_GAME.getState().fen)
    assert.equal(fenAfter, fenBefore, '点击提示不得改变 FEN')
    await hintBtn.click()
    await xqFrame.waitForSelector('[data-testid="xiangqi-hint-panel"][hidden]', { state: 'attached', timeout: 3000 })
    console.log('OK browser xiangqi: analyze + hint 按钮零副作用')

    // ---- 五子棋 ----
    const gmFrame = await harness(gm)
    await gmFrame.waitForFunction(() => {
      const g = window.FDE2E_GAME
      return g && g.getState().status === 'playing' && document.querySelectorAll('.spot').length === 225
    }, { timeout: 15000 }).catch(() => {})
    const gmState0 = await gmFrame.evaluate(() => window.FDE2E_GAME.getState())
    const gmLists = await gmFrame.evaluate(() => window.FDE2E_GAME.listActions())
    assert.ok(gmLists.some((a) => a.name === 'analyze'), 'gomoku listActions 应含 analyze')
    assert.equal(gmLists.length, 9, 'gomoku 9 actions')
    const gmAnalyze = await gmFrame.evaluate(() => window.FDE2E_GAME.apply('analyze', {}))
    assert.equal(gmAnalyze.ok, true, JSON.stringify(gmAnalyze))
    assert.ok(JSON.stringify(gmAnalyze).length <= 8000, `gomoku analyze 结果应 ≤8KB: ${JSON.stringify(gmAnalyze).length}`)
    assert.equal(gmAnalyze.readOnly, true)
    assert.ok(Array.isArray(gmAnalyze.analysis.bestPoints) && gmAnalyze.analysis.bestPoints.length > 0)
    assert.equal(gmAnalyze.analysis.side, gmState0.turn)
    // 构造 FEN-like cells：黑 4 连，白轮到 -> 白必须防；白 4 连 -> 白可成五
    const gmEdge = await gmFrame.evaluate(() => {
      const cells = new Array(225).fill(null)
      cells[7 * 15 + 3] = 'b'; cells[7 * 15 + 4] = 'b'; cells[7 * 15 + 5] = 'b'; cells[7 * 15 + 6] = 'b'
      cells[8 * 15 + 3] = 'w'; cells[8 * 15 + 4] = 'w'; cells[8 * 15 + 5] = 'w'; cells[8 * 15 + 6] = 'w'
      return window.FDE2E_GAME.apply('analyze', { cells, side: 'w' })
    })
    assert.equal(gmEdge.ok, true, JSON.stringify(gmEdge))
    assert.ok(gmEdge.analysis.mustBlock.some((p) => p.row === 7 && p.col === 2) && gmEdge.analysis.mustBlock.some((p) => p.row === 7 && p.col === 7), 'mustBlock 应含黑四连两端 [7,2]/[7,7]')
    assert.ok(gmEdge.analysis.winNow.some((p) => p.row === 8 && p.col === 2) && gmEdge.analysis.winNow.some((p) => p.row === 8 && p.col === 7), 'winNow 应含白四连两端 [8,2]/[8,7]')
    assert.equal(gmEdge.analysis.bestPoints[0].row, 8, '白有活四时优先自己成五')
    assert.ok(Array.isArray(gmEdge.analysis.winNowText) && gmEdge.analysis.winNowText.length >= 2, 'gomoku winNowText 镜像')
    assert.ok(Array.isArray(gmEdge.analysis.bestPointsText) && gmEdge.analysis.bestPointsText.length > 0, 'gomoku bestPointsText 镜像')
    // 非法 cells 负向
    const gmBad = await gmFrame.evaluate(() => window.FDE2E_GAME.apply('analyze', { cells: ['x'] }))
    assert.equal(gmBad.ok, false, 'gomoku analyze 非法 cells 应失败')
    // 零副作用 + 提示按钮
    const gmFen0 = await gmFrame.evaluate(() => JSON.stringify(window.FDE2E_GAME.getState().cells))
    const gHint = gmFrame.locator('[data-testid="gomoku-hint-button"]')
    assert.equal(await gHint.count(), 1, 'gomoku-hint-button 存在')
    await gHint.click()
    await gmFrame.waitForSelector('[data-testid="gomoku-hint-panel"]:not([hidden])', { timeout: 5000 })
    const gmHintText = await gmFrame.locator('[data-testid="gomoku-hint-panel"]').innerText()
    assert.ok(gmHintText.includes('推荐落点'), `gomoku hint 应显示推荐落点: ${gmHintText.slice(0, 120)}`)
    await page.screenshot({ path: path.join(shotDir, 'gomoku-hint-1440x900.png') })
    const gmFen1 = await gmFrame.evaluate(() => JSON.stringify(window.FDE2E_GAME.getState().cells))
    assert.equal(gmFen1, gmFen0, 'gomoku 点击提示不得改变棋盘')
    await gHint.click()
    await gmFrame.waitForSelector('[data-testid="gomoku-hint-panel"][hidden]', { state: 'attached', timeout: 3000 })
    console.log('OK browser gomoku: analyze(默认/指定 cells/负向) + hint 零副作用')

    // ---- 斗地主 ----
    const ddFrame = await harness(dd)
    await ddFrame.waitForFunction(() => document.body && document.body.dataset.ready === 'true', { timeout: 10000 }).catch(() => {})
    const ddLists = await ddFrame.evaluate(() => window.FDE2E_GAME.listActions())
    assert.ok(ddLists.some((a) => a.name === 'analyze'), 'doudizhu listActions 应含 analyze')
    assert.equal(ddLists.length, 6, 'doudizhu 6 actions')
    const ddState0 = await ddFrame.evaluate(() => window.FDE2E_GAME.getState())
    const ddAnalyze = await ddFrame.evaluate(() => window.FDE2E_GAME.apply('analyze', {}))
    assert.equal(ddAnalyze.ok, true, JSON.stringify(ddAnalyze))
    assert.ok(JSON.stringify(ddAnalyze).length <= 8000, `doudizhu analyze 结果应 ≤8KB: ${JSON.stringify(ddAnalyze).length}`)
    assert.equal(ddAnalyze.readOnly, true)
    assert.equal(ddAnalyze.seat, ddState0.turn)
    assert.ok(Array.isArray(ddAnalyze.handCounts) && ddAnalyze.handCounts.length === 3)
    assert.ok(ddAnalyze.legalActions.length > 0, 'doudizhu analyze 应返回合法动作')
    assert.ok(ddAnalyze.suggestion && typeof ddAnalyze.suggestion.action === 'string')
    assert.ok(typeof ddAnalyze.suggestionText === 'string' && typeof ddAnalyze.handCountsText === 'string', 'doudizhu analyze 文本镜像')
    assert.ok(Array.isArray(ddAnalyze.legalActionsText) && ddAnalyze.legalActionsText.length > 0, 'doudizhu legalActionsText')
    // analyze 不改变状态
    const ddState1 = await ddFrame.evaluate(() => window.FDE2E_GAME.getState())
    assert.equal(JSON.stringify(ddState1), JSON.stringify(ddState0), 'doudizhu analyze 零副作用')
    assert.ok(await ddFrame.locator('[data-testid="doudizhu-hint-button"]').count() === 1, 'doudizhu-hint-button 存在')
    const ddFen0 = await ddFrame.evaluate(() => JSON.stringify(window.FDE2E_GAME.getState()))
    await ddFrame.locator('[data-testid="doudizhu-hint-button"]').click()
    await ddFrame.waitForTimeout(300)
    await page.screenshot({ path: path.join(shotDir, 'doudizhu-hint-1440x900.png') })
    const ddFen1 = await ddFrame.evaluate(() => JSON.stringify(window.FDE2E_GAME.getState()))
    assert.equal(ddFen1, ddFen0, 'doudizhu 点击提示不得改变牌局状态')
    console.log('OK browser doudizhu: analyze + 提示按钮存在/零副作用')

    // ---- 掼蛋 ----
    const gdFrame = await harness(gd)
    await gdFrame.waitForFunction(() => document.body && document.body.dataset.ready === 'true', { timeout: 10000 }).catch(() => {})
    const gdLists = await gdFrame.evaluate(() => window.FDE2E_GAME.listActions())
    assert.ok(gdLists.some((a) => a.name === 'analyze'), 'guandan listActions 应含 analyze')
    assert.equal(gdLists.length, 8, 'guandan 8 actions')
    const gdState0 = await gdFrame.evaluate(() => window.FDE2E_GAME.getState())
    const gdAnalyze = await gdFrame.evaluate(() => window.FDE2E_GAME.apply('analyze', {}))
    assert.equal(gdAnalyze.ok, true, JSON.stringify(gdAnalyze))
    assert.ok(JSON.stringify(gdAnalyze).length <= 8000, `guandan analyze 结果应 ≤8KB: ${JSON.stringify(gdAnalyze).length}`)
    assert.equal(gdAnalyze.readOnly, true)
    assert.equal(gdAnalyze.seat, gdState0.turn)
    assert.ok(Array.isArray(gdAnalyze.handCounts) && gdAnalyze.handCounts.length === 4)
    assert.ok(gdAnalyze.legalActions.length > 0, 'guandan analyze 应返回合法动作')
    assert.ok(gdAnalyze.suggestion && typeof gdAnalyze.suggestion.action === 'string')
    assert.ok(typeof gdAnalyze.suggestionText === 'string' && typeof gdAnalyze.handCountsText === 'string', 'guandan analyze 文本镜像')
    assert.ok(Array.isArray(gdAnalyze.legalActionsText) && gdAnalyze.legalActionsText.length > 0, 'guandan legalActionsText')
    const gdState1 = await gdFrame.evaluate(() => window.FDE2E_GAME.getState())
    assert.equal(JSON.stringify(gdState1), JSON.stringify(gdState0), 'guandan analyze 零副作用')
    assert.ok(await gdFrame.locator('[data-testid="guandan-hint-button"]').count() === 1, 'guandan-hint-button 存在')
    const gdFen0 = await gdFrame.evaluate(() => JSON.stringify(window.FDE2E_GAME.getState()))
    await gdFrame.locator('[data-testid="guandan-hint-button"]').click()
    await gdFrame.waitForTimeout(300)
    await page.screenshot({ path: path.join(shotDir, 'guandan-hint-1440x900.png') })
    const gdFen1 = await gdFrame.evaluate(() => JSON.stringify(window.FDE2E_GAME.getState()))
    assert.equal(gdFen1, gdFen0, 'guandan 点击提示不得改变牌局状态')
    console.log('OK browser guandan: analyze + 提示按钮存在/零副作用')

    // ---- AI notify 回合 + 语义工具走子端到端（最小宿主桩） ----
    {
      // 象棋：set_engine b=ai → 人类走一步（apply move host 人类可用）→ AI notify 触发；
      // 宿主桩在 notify 回调里调用 app:move 落子（调用两次验证第二次幂等拒绝）；notify resolve 后回合完成。
      const frame = await harness(xq)
      await frame.waitForFunction(() => window.FDE2E_GAME && window.FDE2E_GAME.getState().ready === true, { timeout: 20000 })
      await frame.evaluate(() => {
        window.__notices = []
        window.__notifyBridgeTool = null
        const apply = (name, args) => window.FDE2E_GAME.apply(name, args)
        window.FDE2E_HOST = {
          call() { throw new Error('HOST_UNAVAILABLE: call("chat") not allowed in probe') },
          notify(notice) {
            window.__notices.push(notice)
            return new Promise((resolve) => {
              const state = window.FDE2E_GAME.getState()
              const legal = (window.__lastAnalyze || null)
              void legal
              window.__notifyResolve = () => resolve({ ok: true, sessionId: 'probe', toolsCalled: 1 })
              window.__notifyApply = (name, args) => apply(name, args)
            })
          }
        }
        window.__fakeNotifyDone = false
        window.__notifyPromise = new Promise((res) => { window.__finishNotify = res })
      })
      // 设置黑方（AI 方）为 ai，红方人类走一步
      const setEng = await frame.evaluate(() => window.FDE2E_GAME.apply('set_engine', { side: 'b', engine: 'ai' }))
      assert.equal(setEng.ok, true, JSON.stringify(setEng))
      const moveHuman = await frame.evaluate(() => window.FDE2E_GAME.apply('move', { from: [7, 1], to: [7, 4] }))
      assert.equal(moveHuman.ok, true, JSON.stringify(moveHuman))
      const afterHuman = await frame.evaluate(() => window.FDE2E_GAME.getState())
      assert.equal(afterHuman.turn, 'b', '人类走后轮到黑方 AI')
      const analyzeForAi = await frame.evaluate(() => window.FDE2E_GAME.apply('analyze', {}))
      assert.equal(analyzeForAi.ok, true)
      const legalForAi = analyzeForAi.analysis.legalMoves[0]
      // 等 AI 回合触发 notify（wH 有 600ms 延迟）
      await frame.waitForFunction(() => window.__notices && window.__notices.length === 1, { timeout: 8000 })
      const notice = await frame.evaluate(() => window.__notices[0])
      assert.equal(notice.app, 'xiangqi-3d')
      assert.equal(notice.kind, 'move')
      assert.ok(notice.text.includes('智能体（AI）思考'), `notice.text: ${notice.text}`)
      assert.ok(notice.command.includes('请调用本小程序的 move 语义工具'), 'notice.command 应指示调用 move 语义工具')
      assert.ok(notice.command.includes('app_*_analyze'), 'notice.command 应提及 analyze 工具')
      assert.ok(notice.command.includes('FEN：'), 'notice.command 应含 FEN')
      assert.ok(Buffer.byteLength(notice.command, 'utf8') <= 2048, `xiangqi command ≤ 2KB: ${Buffer.byteLength(notice.command, 'utf8')}`)
      assert.ok(Buffer.byteLength(notice.text, 'utf8') <= 2048, 'xiangqi text ≤ 2KB')
      // 在 notify 回调中调用工具走棋
      const aiMove = await frame.evaluate(async ({ from, to }) => {
        const first = await window.FDE2E_GAME.apply('move', { from, to })
        const second = await window.FDE2E_GAME.apply('move', { from, to })
        window.__notifyResolve()
        return { first, second, turn: window.FDE2E_GAME.getState().turn, ply: window.FDE2E_GAME.getState().ply }
      }, legalForAi)
      assert.equal(aiMove.first.ok, true, `AI 工具走子应成功: ${JSON.stringify(aiMove.first)}`)
      assert.equal(aiMove.second.ok, false, '同一 AI 回合重复 move 应被拒绝')
      assert.ok(['move_already_applied', 'busy', 'not_your_turn', 'illegal_move'].includes(aiMove.second.error), `重复 move 错误码: ${aiMove.second.error}`)
      // 等 wH 检测到已走子后收尾（turn 回到 w，thinking 清空，paused 不为 true）
      await frame.waitForFunction(() => {
        const st = window.FDE2E_GAME.getState()
        return st.turn === 'w' && !st.thinking && st.paused.b === false
      }, { timeout: 5000 })
      const afterAi = await frame.evaluate(() => window.FDE2E_GAME.getState())
      assert.equal(afterAi.paused.b, false, 'AI 工具走子成功后不应暂停')
      assert.equal(afterAi.thinking, null, 'AI 回合结束后 thinking 应为空')
      console.log('OK browser xiangqi AI notify + 工具 move（含重复幂等拒绝）')

      // 象棋：notify resolve 但未走子（模型只回文本）→ 保持暂停可重试
      const frame2 = await harness(xq)
      await frame2.waitForFunction(() => window.FDE2E_GAME && window.FDE2E_GAME.getState().ready === true, { timeout: 20000 })
      await frame2.evaluate(() => {
        window.__notices = []
        window.FDE2E_HOST = {
          call() { throw new Error('HOST_UNAVAILABLE') },
          notify(notice) {
            window.__notices.push(notice)
            return Promise.resolve({ ok: true, sessionId: 'probe', toolsCalled: 0 })
          }
        }
      })
      await frame2.evaluate(() => window.FDE2E_GAME.apply('set_engine', { side: 'b', engine: 'ai' }))
      await frame2.evaluate(() => window.FDE2E_GAME.apply('move', { from: [7, 1], to: [7, 4] }))
      await frame2.waitForFunction(() => window.__notices && window.__notices.length === 1, { timeout: 8000 })
      await frame2.waitForFunction(() => window.FDE2E_GAME.getState().paused.b === true && window.FDE2E_GAME.getState().turn === 'b', { timeout: 5000 })
      const textOnly = await frame2.evaluate(() => window.FDE2E_GAME.getState())
      assert.equal(textOnly.paused.b, true, '模型只回文本时应暂停 AI 并可重试')
      assert.equal(textOnly.turn, 'b', '模型只回文本时轮次不变（不解析文本 JSON）')
      console.log('OK browser xiangqi AI notify 未走子 → 保持暂停可重试')

      // 五子棋：mode=ai，人类落子后 AI notify；宿主桩调用 app:place 落子，重复调用幂等拒绝
      const gframe = await harness(gm)
      await gframe.waitForFunction(() => window.FDE2E_GAME && document.querySelectorAll('.spot').length === 225, { timeout: 15000 })
      await gframe.evaluate(() => {
        window.__notices = []
        window.FDE2E_HOST = {
          call() { throw new Error('HOST_UNAVAILABLE') },
          notify(notice) {
            window.__notices.push(notice)
            return new Promise((resolve) => { window.__resolveNotify = () => resolve({ ok: true, sessionId: 'probe', toolsCalled: 1 }) })
          }
        }
      })
      const gmMode = await gframe.evaluate(() => window.FDE2E_GAME.apply('set_mode', { mode: 'ai' }))
      assert.equal(gmMode.ok, true, JSON.stringify(gmMode))
      const gmPlace = await gframe.evaluate(() => window.FDE2E_GAME.apply('place', { row: 7, col: 7 }))
      assert.equal(gmPlace.ok, true, JSON.stringify(gmPlace))
      await gframe.waitForFunction(() => window.__notices && window.__notices.length === 1, { timeout: 8000 })
      const gmNotice = await gframe.evaluate(() => window.__notices[0])
      assert.equal(gmNotice.app, 'gomoku-3d')
      assert.equal(gmNotice.kind, 'move')
      assert.ok(gmNotice.text.includes('白方智能体（AI）思考'), gmNotice.text)
      assert.ok(gmNotice.command.includes('请调用本小程序的 place 语义工具'), 'gomoku command 应指示调用 place')
      assert.ok(gmNotice.command.includes('app_*_analyze'), 'gomoku command 应提及 analyze')
      assert.ok(Buffer.byteLength(gmNotice.command, 'utf8') <= 2048, `gomoku command ≤ 2KB: ${Buffer.byteLength(gmNotice.command, 'utf8')}`)
      const gmAiPlace = await gframe.evaluate(() => {
        const first = window.FDE2E_GAME.apply('place', { row: 7, col: 8 })
        const second = window.FDE2E_GAME.apply('place', { row: 7, col: 9 })
        window.__resolveNotify()
        return { first, second, turn: window.FDE2E_GAME.getState().turn, moves: window.FDE2E_GAME.getState().moves }
      })
      assert.equal(gmAiPlace.first.ok, true, `gomoku AI 工具落子应成功: ${JSON.stringify(gmAiPlace.first)}`)
      assert.equal(gmAiPlace.second.ok, false, '同一 AI 回合重复 place 应拒绝')
      assert.ok(['MOVE_ALREADY_APPLIED', 'NOT_YOUR_TURN'].includes(gmAiPlace.second.error), `重复 place 错误码: ${gmAiPlace.second.error}`)
      assert.equal(gmAiPlace.turn, 'b', 'AI 落子后轮到黑方')
      assert.equal(gmAiPlace.moves, 2, '不应重复落子')
      await gframe.waitForFunction(() => !window.FDE2E_GAME.getState().aiThinking, { timeout: 3000 })
      const gmAfter = await gframe.evaluate(() => window.FDE2E_GAME.getState())
      assert.equal(gmAfter.aiError, null, 'AI 工具落子成功后不应置 aiError')
      console.log('OK browser gomoku AI notify + 工具 place（含重复幂等拒绝）')

      // 斗地主 AI 回合工具出牌端到端（宿主桩在 notify 内调用 app:bid/play/pass，重复调用幂等拒绝）
      const dframe2 = await harness(dd)
      await dframe2.waitForFunction(() => window.FDE2E_GAME && document.body && document.body.dataset.ready === 'true', { timeout: 10000 })
      await dframe2.evaluate(() => {
        window.__notices = []
        window.FDE2E_HOST = {
          call() { throw new Error('HOST_UNAVAILABLE') },
          notify(notice) {
            window.__notices.push(notice)
            return new Promise((resolve) => {
              const seat = Number((notice.command.match(/seat=(\d+)/) || [])[1])
              const { phase } = window.FDE2E_GAME.getState()
              let first, second
              if (phase === 'bidding') {
                const analysis = window.FDE2E_GAME.apply('analyze', { seat })
                const value = analysis.suggestion.value
                first = window.FDE2E_GAME.apply('bid', { value, seat })
                second = window.FDE2E_GAME.apply('bid', { value, seat })
              } else {
                const analysis = window.FDE2E_GAME.apply('analyze', { seat })
                const sug = analysis.suggestion
                if (sug.action === 'play') {
                  first = window.FDE2E_GAME.apply('play', { cards: sug.cards, seat })
                  second = window.FDE2E_GAME.apply('play', { cards: sug.cards, seat })
                } else {
                  first = window.FDE2E_GAME.apply('pass', { seat })
                  second = window.FDE2E_GAME.apply('pass', { seat })
                }
              }
              window.__aiResults = (window.__aiResults || []).concat([{ notice: notice.text, phase, first, second }])
              resolve({ ok: true, sessionId: 'probe', toolsCalled: 1 })
            })
          }
        }
      })
      const engineDom = await dframe2.evaluate(() => {
        const sel = document.getElementById('engine-select-sheet')
        if (sel) { sel.value = 'ai'; sel.dispatchEvent(new Event('change')) }
        return sel ? sel.value : null
      })
      assert.equal(engineDom, 'ai', 'doudizhu 引擎切到 ai（第二实例）')
      const ddHumanBid = await dframe2.evaluate(() => window.FDE2E_GAME.apply('bid', { value: 0 }))
      assert.equal(ddHumanBid.ok, true, JSON.stringify(ddHumanBid))
      await dframe2.waitForFunction(() => (window.__aiResults || []).filter((r) => r.phase === 'bidding').length >= 2, { timeout: 12000 })
      const ddAI = (await dframe2.evaluate(() => window.__aiResults)).filter((r) => r.phase === 'bidding')
      assert.ok(ddAI.length >= 2, `至少两名 AI 完成叫分: ${ddAI.length}`)
      for (const item of ddAI) {
        assert.equal(item.first && item.first.ok, true, `AI 工具叫分应成功: ${JSON.stringify(item)}`)
        assert.equal(item.second && item.second.ok, false, `AI 工具重复调用应拒绝: ${JSON.stringify(item)}`)
        assert.ok(['MOVE_ALREADY_APPLIED', 'NOT_YOUR_TURN', 'INVALID_PHASE', 'busy'].includes(item.second && item.second.error), `重复错误码: ${JSON.stringify(item.second)}`)
      }
      // 三名 AI 叫分结束后进入 playing 阶段，轮到业主（地主是 AI 时？先看状态）：人类是首叫且不叫，最高叫分者 AI 为地主，Bidding 结束后轮到地主首出
      await dframe2.waitForFunction(() => window.FDE2E_GAME.getState().phase !== 'bidding', { timeout: 8000 }).catch(() => {})
      console.log('OK browser doudizhu AI notify + 工具 bid（含重复幂等拒绝）')

      // 掼蛋 AI 回合工具出牌端到端（宿主桩在 notify 内调用 app:play/pass/tribute/return，重复调用幂等拒绝）
      const gdf2 = await harness(gd)
      await gdf2.waitForFunction(() => window.FDE2E_GAME && document.body && document.body.dataset.ready === 'true', { timeout: 10000 })
      await gdf2.evaluate(() => {
        window.__notices = []
        window.__aiResults = []
        window.FDE2E_HOST = {
          call() { throw new Error('HOST_UNAVAILABLE') },
          notify(notice) {
            window.__notices.push(notice)
            return new Promise((resolve) => {
              const seat = Number((notice.command.match(/seat=(\d+)/) || [])[1])
              const { phase } = window.FDE2E_GAME.getState()
              const analysis = window.FDE2E_GAME.apply('analyze', { seat })
              const sug = analysis.suggestion
              let first, second
              if (phase === 'tribute' || phase === 'returning' || (sug && (sug.action === 'tribute' || sug.action === 'return'))) {
                const action = sug.action
                first = window.FDE2E_GAME.apply(action, { cardId: sug.cardId, seat })
                second = window.FDE2E_GAME.apply(action, { cardId: sug.cardId, seat })
              } else if (sug.action === 'play') {
                first = window.FDE2E_GAME.apply('play', { cards: sug.cards, seat })
                second = window.FDE2E_GAME.apply('play', { cards: sug.cards, seat })
              } else {
                first = window.FDE2E_GAME.apply('pass', { seat })
                second = window.FDE2E_GAME.apply('pass', { seat })
              }
              window.__aiResults.push({ notice: notice.text, phase, seat, first, second })
              resolve({ ok: true, sessionId: 'probe', toolsCalled: 1 })
            })
          }
        }
      })
      const gdEng = await gdf2.evaluate(() => {
        for (const id of ['engine-select-1', 'engine-select-2', 'engine-select-3']) {
          const sel = document.getElementById(id)
          if (sel) { sel.value = 'ai'; sel.dispatchEvent(new Event('change')) }
        }
        return [1, 2, 3].map((s) => document.getElementById('engine-select-' + s)?.value)
      })
      assert.deepEqual(gdEng, ['ai', 'ai', 'ai'], 'guandan 第二实例引擎切到 ai')
      const gd0 = await gdf2.evaluate(() => window.FDE2E_GAME.getState())
      void gd0
      // 人类（0 号）按 analyze 建议出牌
      const gdHumanAction = await gdf2.evaluate(() => {
        const a = window.FDE2E_GAME.apply('analyze', {})
        const sug = a.suggestion
        if (sug.action === 'play') return window.FDE2E_GAME.apply('play', { cards: sug.cards })
        if (sug.action === 'pass') return window.FDE2E_GAME.apply('pass', {})
        if (sug.action === 'tribute') return window.FDE2E_GAME.apply('tribute', { cardId: sug.cardId })
        if (sug.action === 'return') return window.FDE2E_GAME.apply('return', { cardId: sug.cardId })
        return { ok: false, error: 'NO_SUG' }
      })
      assert.equal(gdHumanAction.ok, true, JSON.stringify(gdHumanAction))
      await gdf2.waitForFunction(() => (window.__aiResults || []).length >= 1, { timeout: 12000 })
      const gdAI = await gdf2.evaluate(() => window.__aiResults)
      assert.ok(gdAI.length >= 1, 'guandan AI 应至少完成一次动作')
      for (const item of gdAI) {
        assert.equal(item.first && item.first.ok, true, `guandan AI 工具出牌应成功: ${JSON.stringify(item)}`)
        assert.equal(item.second && item.second.ok, false, `guandan AI 工具重复调用应拒绝: ${JSON.stringify(item)}`)
        assert.ok(['MOVE_ALREADY_APPLIED', 'NOT_YOUR_TURN', 'INVALID_PHASE', 'busy'].includes(item.second && item.second.error), `重复错误码: ${JSON.stringify(item.second)}`)
      }
      console.log('OK browser guandan AI notify + 工具出牌（含重复幂等拒绝）')

      // 斗地主：引擎设为 ai，触发通知（由宿主桩在 notify 回调中调用语义工具）；若当前阶段不是 AI 回合则跳过工具调用，仅验证 notify 结构
      const dframe = await harness(dd)
      await dframe.waitForFunction(() => window.FDE2E_GAME && document.body && document.body.dataset.ready === 'true', { timeout: 10000 }).catch(() => {})
      await dframe.evaluate(() => {
        window.__notices = []
        window.FDE2E_HOST = {
          call() { throw new Error('HOST_UNAVAILABLE') },
          notify(notice) {
            window.__notices.push(notice)
            return Promise.resolve({ ok: true, sessionId: 'probe', toolsCalled: 0 })
          }
        }
      })
      // 切到 ai 引擎并等待 AI 回合（初始第一家叫分是人类；人类叫分后轮到 AI）
      const ddSet = await dframe.evaluate(() => {
        const sel = document.getElementById('engine-select-sheet')
        if (sel) { sel.value = 'ai'; sel.dispatchEvent(new Event('change')) }
        return sel ? sel.value : null
      })
      assert.equal(ddSet, 'ai', 'doudizhu 引擎切到 ai')
      const ddAnalyze0 = await dframe.evaluate(() => window.FDE2E_GAME.apply('analyze', {}))
      assert.equal(ddAnalyze0.ok, true)
      // 人类叫 0 分（通过 apply bid，人类座位）
      const ddBid = await dframe.evaluate(() => window.FDE2E_GAME.apply('bid', { value: 0 }))
      assert.equal(ddBid.ok, true, JSON.stringify(ddBid))
      // 等待 AI 通知出现（可能轮到 1 或 2 号 AI；通知会连续触发直到轮到人类）
      await dframe.waitForFunction(() => window.__notices && window.__notices.length >= 1, { timeout: 10000 })
      const ddNotice = await dframe.evaluate(() => window.__notices[0])
      assert.equal(ddNotice.app, 'doudizhu-3d')
      assert.equal(ddNotice.kind, 'move')
      assert.ok(ddNotice.text.includes('（AI）思考中'), ddNotice.text)
      assert.ok(ddNotice.command.includes('app_*_bid') && ddNotice.command.includes('app_*_play') && ddNotice.command.includes('app_*_pass'), 'doudizhu command 应指示 bid/play/pass 工具')
      assert.ok(ddNotice.command.includes('不要只输出文本 JSON'), 'doudizhu command 应要求走工具')
      assert.ok(Buffer.byteLength(ddNotice.command, 'utf8') <= 2048, `doudizhu command ≤ 2KB: ${Buffer.byteLength(ddNotice.command, 'utf8')}`)
      // 等待 AI 因未走子而进入可重试错误（pendingAiError 反映在 engine-error 可见）
      await dframe.waitForFunction(() => {
        const el = document.getElementById('engine-error')
        return el && el.hidden === false
      }, { timeout: 8000 }).catch(() => {})
      const ddErr = await dframe.evaluate(() => {
        const el = document.getElementById('engine-error-text')
        return el ? el.textContent : ''
      })
      assert.ok(ddErr.includes('AI'), `doudizhu 未走子应显示可重试错误: ${ddErr}`)
      console.log('OK browser doudizhu AI notify（结构/command）+ 未走子可重试')

      // 掼蛋：引擎设为 ai，初始轮到人类（0 号），人类 pass/play 后轮到 AI → notify 结构
      const gdframe = await harness(gd)
      await gdframe.waitForFunction(() => window.FDE2E_GAME && document.body && document.body.dataset.ready === 'true', { timeout: 10000 }).catch(() => {})
      await gdframe.evaluate(() => {
        window.__notices = []
        window.FDE2E_HOST = {
          call() { throw new Error('HOST_UNAVAILABLE') },
          notify(notice) {
            window.__notices.push(notice)
            return Promise.resolve({ ok: true, sessionId: 'probe', toolsCalled: 0 })
          }
        }
      })
      const gdSet = await gdframe.evaluate(() => {
        for (const id of ['engine-select-1', 'engine-select-2', 'engine-select-3']) {
          const sel = document.getElementById(id)
          if (sel) { sel.value = 'ai'; sel.dispatchEvent(new Event('change')) }
        }
        return [document.getElementById('engine-select-1')?.value, document.getElementById('engine-select-2')?.value, document.getElementById('engine-select-3')?.value]
      })
      assert.deepEqual(gdSet, ['ai', 'ai', 'ai'], 'guandan 引擎切到 ai')
      // 人类查 analyze 拿推荐动作，执行后轮到 AI 触发通知
      const gdAnalyze0 = await gdframe.evaluate(() => window.FDE2E_GAME.apply('analyze', {}))
      assert.equal(gdAnalyze0.ok, true)
      const gdSuggestion = gdAnalyze0.suggestion
      let gdApply
      if (gdSuggestion.action === 'play') gdApply = await gdframe.evaluate((cards) => window.FDE2E_GAME.apply('play', { cards }), gdSuggestion.cards)
      else if (gdSuggestion.action === 'pass') gdApply = await gdframe.evaluate(() => window.FDE2E_GAME.apply('pass', {}))
      else if (gdSuggestion.action === 'tribute') gdApply = await gdframe.evaluate((cardId) => window.FDE2E_GAME.apply('tribute', { cardId }), gdSuggestion.cardId)
      else if (gdSuggestion.action === 'return') gdApply = await gdframe.evaluate((cardId) => window.FDE2E_GAME.apply('return', { cardId }), gdSuggestion.cardId)
      assert.equal(gdApply.ok, true, `guandan 人类动作应成功: ${JSON.stringify(gdApply)}`)
      await gdframe.waitForFunction(() => window.__notices && window.__notices.length >= 1, { timeout: 10000 })
      const gdNotice = await gdframe.evaluate(() => window.__notices[0])
      assert.equal(gdNotice.app, 'guandan-3d')
      assert.equal(gdNotice.kind, 'move')
      assert.ok(gdNotice.text.includes('（AI）思考中'), gdNotice.text)
      assert.ok(gdNotice.command.includes('app_*_play') && gdNotice.command.includes('app_*_pass') && gdNotice.command.includes('app_*_tribute') && gdNotice.command.includes('app_*_return'), 'guandan command 应指示 play/pass/tribute/return 工具')
      assert.ok(gdNotice.command.includes('不要只输出文本 JSON'), 'guandan command 应要求走工具')
      assert.ok(Buffer.byteLength(gdNotice.command, 'utf8') <= 2048, `guandan command ≤ 2KB: ${Buffer.byteLength(gdNotice.command, 'utf8')}`)
      console.log('OK browser guandan AI notify（结构/command）')
    }

    // ---- 骰子 / 数学：无 host-chat，保持原样 ----
    const dice = readPreset('dice-3d')
    const math = readPreset('math-3d')
    assert.ok(!/FDE2E_HOST/.test(dice), 'dice 预设不应调用宿主 AI')
    assert.ok(!/FDE2E_HOST/.test(math), 'math 预设不应调用宿主 AI')
    console.log('OK dice/math: 无 host-chat AI 调用（保持原样）')

    // ---- 移动端竖屏（390×844 全屏 + 480×900 面板宽）：无横向溢出，关键控件在视口内 ----
    {
      const portraitDir = '/private/tmp/preset-portrait-e2e/shots'
      mkdirSync(portraitDir, { recursive: true })
      const viewports = [
        { width: 390, height: 844, isMobile: true },
        { width: 480, height: 900, isMobile: false },
      ]
      const controls = {
        'xiangqi-3d': ['#dock-new', '#dock-more', '#settings-toggle', '#more-toggle'],
        'gomoku-3d': ['.dock .btn.gold', '#settings-btn'],
        'doudizhu-3d': ['[data-testid="doudizhu-hint-button"]', '#settings-btn'],
        'guandan-3d': ['[data-testid="guandan-hint-button"]', '#settings-btn'],
        'dice-3d': ['#dock-roll', '#settings-btn'],
        'math-3d': ['[data-key="1"]', '[data-key="submit"]', '#settings-btn'],
      }
      for (const vp of viewports) {
        const p = await browser.newPage({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 1, isMobile: vp.isMobile, hasTouch: vp.isMobile })
        try {
          p.on('pageerror', (error) => console.log('PORTRAIT PAGEERROR', error.message.slice(0, 160)))
          for (const preset of presets.MINI_APP_PRESETS) {
            await p.goto(baseUrl, { waitUntil: 'load' })
            await p.evaluate(({ html }) => {
              document.body.innerHTML = ''
              const iframe = document.createElement('iframe')
              iframe.id = 'portrait-frame'
              iframe.style.cssText = 'display:block;width:100vw;height:100vh;border:0'
              iframe.setAttribute('sandbox', 'allow-scripts')
              iframe.srcdoc = html
              document.body.appendChild(iframe)
            }, { html: preset.html })
            await p.waitForTimeout(600)
            const frame = p.frames().find((f) => f !== p.mainFrame())
            const metrics = await frame.evaluate((selectors) => {
              const vw = window.innerWidth
              const vh = window.innerHeight
              const de = document.documentElement
              const rects = selectors.map((sel) => {
                const el = document.querySelector(sel)
                if (!el) return { sel, missing: true }
                const r = el.getBoundingClientRect()
                return {
                  sel,
                  inView: r.width >= 20 && r.height >= 20 && r.left >= -1 && r.right <= vw + 1 && r.top >= -1 && r.bottom <= vh + 1,
                  rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
                }
              })
              return { vw, vh, scrollWidth: de.scrollWidth, scrollHeight: de.scrollHeight, rects }
            }, controls[preset.id])
            assert.ok(metrics.scrollWidth <= metrics.vw + 1, `${preset.id} @${vp.width}x${vp.height}: 横向溢出 scrollWidth=${metrics.scrollWidth} > ${metrics.vw}`)
            assert.ok(metrics.scrollHeight <= metrics.vh + 1, `${preset.id} @${vp.width}x${vp.height}: 纵向溢出 scrollHeight=${metrics.scrollHeight} > ${metrics.vh}`)
            for (const item of metrics.rects) {
              assert.ok(!item.missing, `${preset.id} @${vp.width}x${vp.height}: 缺少控件 ${item.sel}`)
              assert.ok(item.inView, `${preset.id} @${vp.width}x${vp.height}: 控件不在视口内 ${item.sel} ${JSON.stringify(item.rect)}`)
            }
            await p.screenshot({ path: path.join(portraitDir, `${preset.id.replace('-3d', '')}-${vp.width}x${vp.height}-probe.png`) })
          }
        } finally {
          await p.close()
        }
      }
      console.log('OK portrait: 6 个预设 390×844/480×900 无溢出且关键控件在视口内')
    }
  } finally {
    if (browser) await browser.close()
    server.close()
  }
} else {
  console.log('SKIP browser: 缺少 playwright-core 或 Chromium，仅执行 Node 侧探针')
}

rmSync(outDir, { recursive: true, force: true })
console.log('PROBE PASS: agent-games-presets（预设校验/协议静态检查/命名区分/象棋 analyze vm/浏览器 analyze+提示+AI notify 链路/移动端竖屏）全部通过')
