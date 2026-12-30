/**
 * HTML Lint Runtime 浏览器实测探针（rspack 构建 → 真实 Chromium headless）：
 *   node scripts/lint-browser-probe.mjs
 *
 * 覆盖：
 * 1) 代表性用例：正常 HTML 0 诊断；未闭合/嵌套错误；JS 语法+规则；CSS 无效属性+语法错误；
 *    多 script/style；外部 src + JSON + importmap + JSON-LD 被排除；中文+Emoji；LF/CRLF；
 *    不完整 HTML；空 HTML；大 HTML；
 * 2) 每条诊断坐标可 html.slice(offset) 核对，severity/ruleId/suggestion/fix 合理；
 * 3) 连续 3 次调用生物钟：workerStarts=1、biomeInitializations=1、lintCount 递增，无串扰；
 * 4) 真实 Web Worker：诊断经 Worker 返回（engine 信息由 Worker 产出）；
 * 5) 新结果优先（supersede）与防抖；
 * 6) 性能基准：100KB / 500KB / 1MB 的首次初始化（新 Worker，含 WASM init）与后续复用耗时；
 * 7) 若 dist/ 已存在（pnpm build 产物），校验 wasm 资产与 worker 产物存在。
 *
 * 构建配置直接复用仓库 rspack.config.ts 的 createConfig()（覆盖 entry/output 到 tmp/），
 * 即验证真实的 rspack Worker + WASM asset 集成，而不是另一套自定义配置。
 * 本脚本用完关闭 Chromium 与本地静态 server，并清理 tmp 探针目录（不遗留常驻进程）。
 */
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'lint-probe-out')
const entryFile = path.join(root, 'tmp', 'lint-probe-entry.ts')

const PLAYWRIGHT_CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  '/Users/admin/Development/GitHub/jixoai/open-intelligent-nsh/node_modules/playwright-core/index.mjs',
  'playwright-core',
].filter(Boolean)
const CHROME_CANDIDATES = [
  process.env.CHROMIUM_EXECUTABLE,
  '/Users/admin/Library/Caches/ms-playwright/chromium-1259/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
].filter(Boolean)

const loadPlaywright = async () => {
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    try {
      if (candidate.startsWith('/')) {
        return await import(pathToFileURL(candidate).href)
      }
      return await import(candidate)
    } catch {
      // try next
    }
  }
  throw new Error('playwright-core not found; set PLAYWRIGHT_CORE')
}
const resolveChrome = () => {
  for (const candidate of CHROME_CANDIDATES) {
    if (existsSync(candidate)) {
      return candidate
    }
  }
  throw new Error('Chromium executable not found; set CHROMIUM_EXECUTABLE')
}

/** 与仓库实际构建一致的 rspack 配置（复用 rspack.config.ts 的 createConfig → 含 .wasm asset rule） */
const buildProbeBundle = async () => {
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  // 按壳层 lintBridge 的真实方式「动态 import('../../lint/index.js')」加载 lint runtime
  // （保证与合并后的生产路径一致：lint 代码进入异步 chunk，Worker 与 WASM 按需产出）。
  writeFileSync(
    entryFile,
    `const probeReady = (async () => {
  const mod = await import('../src/lint/index.js')
  const probe = {
    lintHTML: mod.lintHTML,
    lintHTMLDebounced: mod.lintHTMLDebounced,
    dispose: () => mod.disposeLintRuntime(),
    isStarted: () => mod.getLintClient().isStarted(),
    lastError: () => mod.getLintClient().getLastError(),
  }
  ;(globalThis as unknown as { __lintProbe: typeof probe }).__lintProbe = probe
})()

// 防止 rspack 把未使用的动态 import 当成死代码
;(globalThis as unknown as { __lintProbeReady: Promise<void> }).__lintProbeReady = probeReady
`
  )
  const { createConfig } = await import(pathToFileURL(path.join(root, 'rspack.config.ts')).href)
  const { rspack } = await import('@rspack/core')
  const base = createConfig()
  const config = {
    ...base,
    mode: 'production',
    entry: entryFile,
    devtool: false,
    output: {
      ...base.output,
      path: outDir,
      clean: true,
      // HtmlRspackPlugin 会注入本 probe entry（沿用仓库模板）
    },
    performance: { hints: false },
  }
  const stats = await new Promise((resolve, reject) => {
    const compiler = rspack(config)
    compiler.run((error, result) => {
      if (error) {
        reject(error)
        return
      }
      compiler.close(() => resolve(result))
    })
  })
  const info = stats.toJson({ all: false, errors: true, warnings: true, assets: true })
  if (info.errors && info.errors.length > 0) {
    throw new Error(`rspack build failed: ${info.errors.map((e) => e.message).join('\n')}`)
  }
  const assets = (info.assets ?? []).map((a) => a.name)
  return { assets, warnings: (info.warnings ?? []).map((w) => w.message ?? String(w)) }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
}

const startServer = async (dir) => {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    let pathname = decodeURIComponent(url.pathname)
    if (pathname === '/') {
      pathname = '/index.html'
    }
    const file = path.join(dir, pathname)
    // 防目录穿越：解析后必须仍在 dir 内
    if (!file.startsWith(dir + path.sep) && file !== dir) {
      res.writeHead(403)
      res.end('forbidden')
      return
    }
    try {
      const data = readFileSync(file)
      res.writeHead(200, {
        'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
        'cache-control': 'no-store',
      })
      res.end(data)
    } catch {
      res.writeHead(404)
      res.end('not found')
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return { server, url: `http://127.0.0.1:${address.port}/` }
}

/** 生成目标字节数左右的合法 HTML（含 style/script 各 1 条错误，便于性能测量与断言） */
const buildHtml = (targetChars, variant = 0) => {
  const head = `<!DOCTYPE html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n<title>Lint 基准 ${variant}</title>\n<style>\n.a { colr: red; }\n</style>\n</head>\n<body>\n<main>\n`
  const lines = []
  let size = head.length
  let i = 0
  while (size < targetChars - 400) {
    const line = `<p>内容行 ${i} 😀 variant ${variant}</p>\n`
    lines.push(line)
    size += line.length
    i += 1
  }
  const tail = `</main>\n<script>\ndebugger;\nconsole.log('bench ${variant}')\n</script>\n</body>\n</html>`
  return head + lines.join('') + tail
}

const CORRECT_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>中文😀</title>
</head>
<body>
  <main>
    <p>😀 中文内容</p>
  </main>
  <script>
    let x = 1;
    if (x == 1) { debugger; }
  </script>
  <style>
    .a { colr: red; color: red; color: blue; }
  </style>
  <img src="x.png">
</body>
</html>`

const runBrowserChecks = async (page, htmlBytes) => {
  // 所有断言都在页面内完成，返回可序列化报告（避免大字符串往返）
  return await page.evaluate(
    async ([correctionHtml, htmlBytes]) => {
      const probe = globalThis.__lintProbe
      const out = { cases: {}, bench: {}, engine: {}, errors: [] }
      const sliceOf = (html, d) =>
        html.slice(d.location.start.offset, d.location.end?.offset ?? d.location.start.offset + 1)

      const validHtml111 = `<!DOCTYPE html>\n<html lang="en">\n<head>\n  <meta charset="utf-8">\n  <title>Hello</title>\n  <style>\n    body { margin: 0; color: #333; }\n  </style>\n</head>\n<body>\n  <main>\n    <h1>Hello</h1>\n    <p>World</p>\n    <button type="button" id="btn">Click</button>\n  </main>\n  <script>\n    const button = document.getElementById('btn')\n    if (button) {\n      button.addEventListener('click', () => {\n        console.log('clicked')\n      })\n    }\n  </script>\n</body>\n</html>`

      // 1) 正常 HTML 必须 0 诊断（负向断言）
      const validResult = await probe.lintHTML(validHtml111)
      out.cases.valid = { count: validResult.diagnostics.length, engine: validResult.engine }
      out.engine.first = validResult.engine

      // 2) 综合用例：html + javascript + css 三类，含中文 Emoji 和 CRLF
      const combined = [
        '<!DOCTYPE html>\r\n<html lang="zh-CN">\r\n<head>\r\n<meta charset="utf-8">\r\n<title>中文😀</title>\r\n<style>\r\n.a { colr: red; }\r\n</style>\r\n</head>\r\n<body>\r\n<main>\r\n<p><div>😀中文</div></p>\r\n</main>\r\n<script>\r\nconst a = ;\r\nlet 变量 = 1;\r\nconsole.log(变量);\r\ndebugger;\r\n</script>\r\n<img src="x.png">\r\n</body>\r\n</html>',
      ].join('')
      const combinedResult = await probe.lintHTML(combined)
      const sources = new Set(combinedResult.diagnostics.map((d) => d.source))
      out.cases.combined = {
        count: combinedResult.diagnostics.length,
        sources: [...sources].sort(),
        diagnostics: combinedResult.diagnostics.map((d) => {
          const before = combined.slice(0, d.location.start.offset)
          return {
            source: d.source,
            ruleId: d.ruleId,
            severity: d.severity,
            line: d.location.start.line,
            column: d.location.start.column,
            expectedLine: before.split('\n').length,
            expectedColumn: d.location.start.offset - before.lastIndexOf('\n'),
            offset: d.location.start.offset,
            token: sliceOf(combined, d),
            hasFix: Boolean(d.fix),
            suggestion: d.suggestion ?? null,
          }
        }),
        engine: combinedResult.engine,
      }

      // 3) 未闭合 / 嵌套错误
      const unclosed =
        '<!DOCTYPE html>\n<html lang="en"><head><title>T</title></head><body><div><p>Hello</p></body></html>'
      const unclosedResult = await probe.lintHTML(unclosed)
      const nested =
        '<!DOCTYPE html>\n<html lang="en"><head><title>T</title></head><body><p><div>x</div></p></body></html>'
      const nestedResult = await probe.lintHTML(nested)
      out.cases.htmlStructure = {
        unclosed: unclosedResult.diagnostics
          .filter((d) => d.source === 'html')
          .map((d) => ({ ruleId: d.ruleId, token: sliceOf(unclosed, d) })),
        nested: nestedResult.diagnostics
          .filter((d) => d.source === 'html')
          .map((d) => ({ ruleId: d.ruleId, token: sliceOf(nested, d) })),
      }

      // 4) JS 语法错误 + 规则问题
      const jsHtml =
        '<!DOCTYPE html>\n<html lang="en"><head><title>T</title></head><body>\n<script>\nconst a = ;\nlet x = 1;\nif (x == 1) { debugger; }\n</script>\n</body></html>'
      const jsResult = await probe.lintHTML(jsHtml)
      out.cases.js = jsResult.diagnostics
        .filter((d) => d.source === 'javascript')
        .map((d) => ({
          ruleId: d.ruleId,
          severity: d.severity,
          line: d.location.start.line,
          token: sliceOf(jsHtml, d),
          fix: d.fix
            ? {
                replaced: jsHtml.slice(d.fix.startOffset, d.fix.endOffset),
                replacement: d.fix.replacement,
                fixedHtml:
                  jsHtml.slice(0, d.fix.startOffset) +
                  d.fix.replacement +
                  jsHtml.slice(d.fix.endOffset),
              }
            : null,
        }))

      // 5) CSS 无效属性 / 重复声明 / 语法错误
      const cssHtml =
        '<!DOCTYPE html>\n<html lang="en"><head><title>T</title>\n<style>\n.a { colr: red; color: red; color: blue; }\n</style>\n</head><body><main><p>x</p></main></body></html>'
      const cssResult = await probe.lintHTML(cssHtml)
      const cssBad =
        '<!DOCTYPE html>\n<html lang="en"><head><title>T</title>\n<style>\n.a { color: red;\n</style>\n</head><body><main><p>x</p></main></body></html>'
      const cssBadResult = await probe.lintHTML(cssBad)
      out.cases.css = {
        ok: cssResult.diagnostics
          .filter((d) => d.source === 'css')
          .map((d) => ({ ruleId: d.ruleId, token: sliceOf(cssHtml, d) })),
        syntax: cssBadResult.diagnostics
          .filter((d) => d.source === 'css')
          .map((d) => ({
            ruleId: d.ruleId,
            severity: d.severity,
            offset: d.location.start.offset,
          })),
      }

      // 6) 多 script/style + 外部 src/JSON/importmap/JSON-LD 排除
      const multi = `<!DOCTYPE html>\n<html lang="en"><head><title>T</title>\n<style>\n.a { colr: red; }\n</style>\n</head><body><main><p>x</p></main>\n<script src="https://cdn.example/x.js"></script>\n<script type="application/json">{"a": 1}</script>\n<script type="importmap">{"imports": {}}</script>\n<script type="application/ld+json">{ "bad json </script>\n<script>\ndebugger;\n</script>\n<script type="module">\nexport const a = 1\nlet b = 2; console.log(b)\n</script>\n<style>\n.b { color: red !important; }\n</style>\n</body></html>`
      const multiResult = await probe.lintHTML(multi)
      out.cases.multi = {
        sources: multiResult.diagnostics.map((d) => d.source),
        ruleIds: multiResult.diagnostics.map((d) => d.ruleId),
        tokens: multiResult.diagnostics.map((d) => sliceOf(multi, d)),
      }

      // 7) 不完整 HTML 与空 HTML
      const incomplete = '<div><p>hello<script>debugger;'
      const incompleteResult = await probe.lintHTML(incomplete)
      const emptyResult = await probe.lintHTML('')
      out.cases.incomplete = {
        count: incompleteResult.diagnostics.length,
        js: incompleteResult.diagnostics
          .filter((d) => d.source === 'javascript')
          .map((d) => d.ruleId),
        token: incompleteResult.diagnostics
          .filter((d) => d.source === 'javascript')
          .map((d) => sliceOf(incomplete, d)),
      }
      out.cases.empty = { count: emptyResult.diagnostics.length, engine: emptyResult.engine }

      // 8) 连续调用不重复初始化（引擎计数由 Worker 产出）
      const before = await probe.lintHTML(correctionHtml)
      const e1 = before.engine
      const mid = await probe.lintHTML('<p>changed content</p>')
      const e2 = mid.engine
      const after = await probe.lintHTML(correctionHtml)
      const e3 = after.engine
      out.engine.consecutive = { e1, e2, e3 }
      out.cases.correction = {
        count: before.diagnostics.length,
        sources: [...new Set(before.diagnostics.map((d) => d.source))].sort(),
        tokens: before.diagnostics.map((d) => sliceOf(correctionHtml, d)),
        countAfterRepeat: after.diagnostics.length,
      }

      // 9) 新版本结果优先：先发慢的大文档，再发小文档 → 大文档 superseded，小文档有诊断
      const slowBig = htmlBytes.oneMB
      const fastSmall = jsHtml
      const pBig = probe.lintHTML(slowBig)
      const pSmall = probe.lintHTML(fastSmall)
      const [bigRes, smallRes] = await Promise.all([pBig, pSmall])
      out.cases.supersede = {
        bigSuperseded: Boolean(bigRes.superseded),
        bigCount: bigRes.diagnostics.length,
        smallCount: smallRes.diagnostics.length,
        smallRuleIds: smallRes.diagnostics.map((d) => d.ruleId),
        engine: smallRes.engine,
      }

      // 10) 防抖：窗口内连续 2 次调用只采纳最后一次
      const d1 = probe.lintHTMLDebounced(validHtml111, 150)
      const d2 = probe.lintHTMLDebounced(jsHtml, 150)
      const [r1, r2] = await Promise.all([d1, d2])
      out.cases.debounce = {
        firstSuperseded: Boolean(r1.superseded),
        firstCount: r1.diagnostics.length,
        secondCount: r2.diagnostics.length,
        engine: r2.engine,
      }

      // 11) 性能基准：每个尺寸用新 Worker（首次包含初始化）测一次，再复用同一 Worker 测第二次
      const sizes = [
        ['100KB', htmlBytes.hundredKB],
        ['500KB', htmlBytes.fiveHundredKB],
        ['1MB', htmlBytes.oneMB],
      ]
      for (const [label, html] of sizes) {
        probe.dispose()
        const t0 = performance.now()
        const first = await probe.lintHTML(html)
        const firstMs = performance.now() - t0
        const t1 = performance.now()
        const second = await probe.lintHTML(html)
        const secondMs = performance.now() - t1
        // 内容未变但 HTML 文本变化（前置行改动）：代码块缓存仍命中
        const changed = html.replace('<title>', '<title>X')
        const t2 = performance.now()
        const third = await probe.lintHTML(changed)
        const thirdMs = performance.now() - t2
        out.bench[label] = {
          chars: html.length,
          firstMs,
          secondMs,
          thirdMs,
          firstDiagCount: first.diagnostics.length,
          secondDiagCount: second.diagnostics.length,
          thirdDiagCount: third.diagnostics.length,
          firstEngine: first.engine,
          secondEngine: second.engine,
          thirdEngine: third.engine,
        }
        assertOk(
          first.diagnostics.length === 2,
          `${label}: expected 2 diagnostics, got ${first.diagnostics.length}`
        )
        assertOk(second.diagnostics.length === 2, `${label}: repeat count changed`)
        assertOk(third.diagnostics.length === 2, `${label}: changed-text count changed`)
      }
      probe.dispose()
      return out

      function assertOk(cond, msg) {
        if (!cond) {
          out.errors.push(msg)
        }
      }
    },
    [CORRECT_HTML, htmlBytes]
  )
}

const main = async () => {
  const built = await buildProbeBundle()
  console.log('[build] assets:', built.assets.filter((n) => /wasm|main|async/.test(n)).join(', '))
  if (built.warnings.length > 0) {
    console.log('[build] warnings:', built.warnings.map((w) => w.split('\n')[0]).join(' | '))
  }
  assert.ok(
    built.assets.some((name) => /biome_wasm_bg\.[0-9a-f]+\.wasm$/.test(name)),
    'wasm asset must be emitted with hashed name under static/media'
  )
  assert.ok(
    built.assets.some((name) => /^static\/js\/async\/[0-9]+\.[0-9a-f]+\.js$/.test(name)),
    'worker chunk must be emitted under static/js/async'
  )

  const htmlBytes = {
    hundredKB: buildHtml(100 * 1024, 0),
    fiveHundredKB: buildHtml(500 * 1024, 1),
    oneMB: buildHtml(1024 * 1024, 2),
  }
  console.log(
    '[bench] html chars:',
    Object.entries(htmlBytes)
      .map(([k, v]) => `${k}=${v.length}`)
      .join(' ')
  )

  const { server, url } = await startServer(outDir)
  const { chromium } = await loadPlaywright()
  const browser = await chromium.launch({
    executablePath: resolveChrome(),
    headless: true,
  })
  const consoleErrors = []
  try {
    const page = await browser.newPage()
    page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${error.message}`))
    page.on('console', (message) => {
      if (message.type() === 'error') {
        consoleErrors.push(`console: ${message.text()}`)
      }
    })
    await page.goto(url, { waitUntil: 'load' })
    await page.waitForFunction(() => Boolean(globalThis.__lintProbe), null, { timeout: 15000 })
    const report = await runBrowserChecks(page, htmlBytes)

    // ==== 断言 ====
    assert.deepEqual(report.errors, [], `probe internal errors: ${report.errors.join('; ')}`)

    // 1) 正常 HTML 0 诊断
    assert.equal(report.cases.valid.count, 0, 'valid HTML must yield 0 diagnostics')

    // 2) 综合用例：三类 source + 坐标 token；所有诊断 line/column 必须与 offset 互相一致
    assert.deepEqual(report.cases.combined.sources, ['css', 'html', 'javascript'])
    for (const d of report.cases.combined.diagnostics) {
      assert.ok(d.token.length > 0, `empty token for ${d.source}/${d.ruleId}`)
      assert.equal(d.line, d.expectedLine, `line mismatch for ${d.source}/${d.ruleId}`)
      assert.equal(d.column, d.expectedColumn, `column mismatch for ${d.source}/${d.ruleId}`)
    }
    const combinedByRule = Object.fromEntries(
      report.cases.combined.diagnostics.map((d) => [`${d.source}:${d.ruleId}`, d])
    )
    const jsParse = combinedByRule['javascript:parse']
    assert.ok(jsParse, 'expected javascript parse diagnostic')
    assert.equal(jsParse.severity, 'error')
    assert.equal(jsParse.line, 15)
    assert.equal(jsParse.column, 11)
    assert.equal(jsParse.token, ';')

    const useConst = combinedByRule['javascript:lint/style/useConst']
    assert.ok(useConst)
    assert.equal(useConst.severity, 'warning')
    assert.equal(useConst.line, 16)
    assert.equal(useConst.column, 1)
    assert.equal(useConst.token, 'let')
    assert.equal(useConst.suggestion, 'Use const instead.')
    assert.ok(useConst.hasFix)

    const debuggerDiag = combinedByRule['javascript:lint/suspicious/noDebugger']
    assert.ok(debuggerDiag)
    assert.equal(debuggerDiag.token, 'debugger;')
    assert.equal(debuggerDiag.line, 18)

    const cssUnknown = combinedByRule['css:lint/correctness/noUnknownProperty']
    assert.ok(cssUnknown)
    assert.equal(cssUnknown.token, 'colr')
    assert.equal(cssUnknown.line, 7)
    assert.equal(cssUnknown.column, 6)
    // CRLF 下 line/column 仍为 1-based 且按 UTF-16 计列
    const htmlImg = combinedByRule['html:wcag/h37']
    assert.ok(htmlImg)
    assert.equal(htmlImg.token, 'img')

    // 未闭合 / 嵌套错误
    assert.ok(report.cases.htmlStructure.unclosed.some((d) => d.ruleId === 'close-order'))
    assert.ok(report.cases.htmlStructure.unclosed.some((d) => d.token === 'div'))
    assert.ok(
      report.cases.htmlStructure.nested.some((d) => d.ruleId === 'close-order' && d.token === '/p')
    )

    // JS 语法 + 规则
    const jsRules = report.cases.js.map((d) => `${d.ruleId}:${d.severity}`)
    assert.ok(jsRules.includes('parse:error'), `missing parse error: ${jsRules}`)
    assert.ok(jsRules.includes('lint/style/useConst:warning'))
    assert.ok(jsRules.includes('lint/suspicious/noDoubleEquals:error'))
    assert.ok(jsRules.includes('lint/suspicious/noDebugger:error'))
    const doubleEq = report.cases.js.find((d) => d.ruleId === 'lint/suspicious/noDoubleEquals')
    assert.ok(doubleEq.fix, 'noDoubleEquals should carry a fix')
    assert.ok(doubleEq.fix.fixedHtml.includes('if (x === 1)'), 'fix should turn == into ===')

    // CSS
    assert.ok(
      report.cases.css.ok.some(
        (d) => d.ruleId === 'lint/correctness/noUnknownProperty' && d.token === 'colr'
      )
    )
    assert.ok(
      report.cases.css.ok.some(
        (d) => d.ruleId === 'lint/suspicious/noDuplicateProperties' && d.token === 'color'
      )
    )
    assert.ok(report.cases.css.syntax.some((d) => d.ruleId === 'parse' && d.severity === 'error'))

    // 多块 + 排除外部/JSON/importmap/JSON-LD
    assert.ok(report.cases.multi.ruleIds.includes('lint/correctness/noUnknownProperty'))
    assert.ok(report.cases.multi.ruleIds.includes('lint/suspicious/noDebugger'))
    assert.ok(report.cases.multi.ruleIds.includes('lint/style/useConst'))
    // JSON-LD / importmap / JSON / 外部 src 不应产生 parse 诊断
    assert.ok(
      !report.cases.multi.ruleIds.includes('parse'),
      `unexpected parse diagnostics: ${report.cases.multi.ruleIds}`
    )
    assert.equal(
      report.cases.multi.tokens.filter((t) => t === 'colr').length,
      1,
      'only inline style with invalid property should be linted'
    )

    // 不完整 / 空
    assert.ok(report.cases.incomplete.js.includes('lint/suspicious/noDebugger'))
    assert.equal(
      report.cases.incomplete.token.find((t) => t === 'debugger;'),
      'debugger;'
    )
    assert.equal(report.cases.empty.count, 0)

    // 连续调用：Worker/引擎只初始化一次，lintCount 递增
    const { e1, e2, e3 } = report.engine.consecutive
    assert.equal(e1.workerStarts, 1)
    assert.equal(e1.biomeInitializations, 1)
    assert.equal(e2.biomeInitializations, 1)
    assert.equal(e3.biomeInitializations, 1)
    assert.equal(e3.workerStarts, 1)
    assert.ok(e3.lintCount > e1.lintCount, 'lintCount should grow')
    assert.ok(e1.initMs > 0, 'Worker should report WASM init duration')
    assert.ok(report.cases.correction.count > 0)
    assert.equal(report.cases.correction.countAfterRepeat, report.cases.correction.count)

    // 新结果优先
    assert.equal(
      report.cases.supersede.bigSuperseded,
      true,
      'earlier slow request must be superseded'
    )
    assert.equal(report.cases.supersede.bigCount, 0, 'superseded result must not leak diagnostics')
    assert.ok(report.cases.supersede.smallCount > 0)
    // 防抖
    assert.equal(
      report.cases.debounce.firstSuperseded,
      true,
      'debounced earlier call must be superseded'
    )
    assert.equal(report.cases.debounce.firstCount, 0)
    assert.ok(report.cases.debounce.secondCount > 0)

    // 性能结果
    for (const label of ['100KB', '500KB', '1MB']) {
      const b = report.bench[label]
      assert.equal(b.firstEngine.biomeInitializations, 1)
      assert.equal(b.firstEngine.workerStarts, 1)
      assert.equal(b.secondEngine.biomeInitializations, 1)
      assert.equal(b.secondEngine.workerStarts, 1)
    }
    assert.equal(consoleErrors.length, 0, `console errors: ${consoleErrors.join(' | ')}`)

    // 7) 若 dist/ 存在（pnpm build 产物），校验 wasm 资产与 worker 产物
    const distDir = path.join(root, 'dist')
    let distCheck = null
    if (existsSync(distDir)) {
      const mediaDir = path.join(distDir, 'static', 'media')
      const jsAsyncDir = path.join(distDir, 'static', 'js', 'async')
      const wasmFiles = existsSync(mediaDir)
        ? readdirSync(mediaDir).filter((name) => /^biome_wasm_bg\.[0-9a-f]+\.wasm$/.test(name))
        : []
      const workerChunks = existsSync(jsAsyncDir)
        ? readdirSync(jsAsyncDir).filter((name) => /\.js$/.test(name))
        : []
      const mainJs = readdirSync(path.join(distDir, 'static', 'js')).find((name) =>
        /^main\.[0-9a-f]+\.js$/.test(name)
      )
      const mainText = mainJs
        ? readFileSync(path.join(distDir, 'static', 'js', mainJs), 'utf8')
        : ''
      distCheck = {
        // 说明：当前生产入口 src/main.tsx 尚未 import src/lint（由壳层分支的 lintBridge 动态 import
        // 后自动进入主包）；因此 dist 里是否有 wasm 取决于是否已有模块引用 src/lint。
        // 本探针的 rspack 构建复用同一 createConfig()（含 .wasm asset 规则）并已断言 wasm+worker 产出。
        wasmLintWired: wasmFiles.length > 0,
        wasmFile: wasmFiles[0] ?? null,
        wasmBytes: wasmFiles[0] ? statSync(path.join(mediaDir, wasmFiles[0])).size : 0,
        workerChunkCount: workerChunks.length,
        mainHasWorkerRef: mainText.includes('new Worker('),
      }
      const lintWired = wasmFiles.length > 0
      if (lintWired) {
        assert.ok(
          distCheck.mainHasWorkerRef,
          'dist main must reference new Worker once lint is wired'
        )
      }
    }

    console.log('\n=== 浏览器探针结果（真实 Chromium headless + rspack 产物 + Web Worker） ===')
    console.log('engine.first:', JSON.stringify(report.engine.first))
    console.log(
      'consecutive calls:',
      JSON.stringify({
        e1: report.engine.consecutive.e1,
        e2: report.engine.consecutive.e2,
        e3: report.engine.consecutive.e3,
      })
    )
    console.log('valid HTML diagnostics:', report.cases.valid.count)
    console.log('combined diagnostics:', JSON.stringify(report.cases.combined.diagnostics, null, 1))
    console.log('htmlStructure:', JSON.stringify(report.cases.htmlStructure))
    console.log('js:', JSON.stringify(report.cases.js))
    console.log('css:', JSON.stringify(report.cases.css))
    console.log('multi:', JSON.stringify(report.cases.multi))
    console.log(
      'incomplete:',
      JSON.stringify(report.cases.incomplete),
      'empty:',
      JSON.stringify(report.cases.empty)
    )
    console.log('supersede:', JSON.stringify(report.cases.supersede))
    console.log('debounce:', JSON.stringify(report.cases.debounce))
    console.log('bench:')
    for (const [label, b] of Object.entries(report.bench)) {
      console.log(
        `  ${label} (${b.chars} chars): first=${b.firstMs.toFixed(1)}ms (incl. worker+wasm init; worker initMs=${b.firstEngine.initMs.toFixed(1)}ms) second=${b.secondMs.toFixed(1)}ms third(html changed)=${b.thirdMs.toFixed(1)}ms diags=${b.firstDiagCount}/${b.secondDiagCount}/${b.thirdDiagCount}`
      )
    }
    console.log('dist check:', JSON.stringify(distCheck))
    console.log('console errors:', consoleErrors.length)
    console.log('ALL BROWSER PROBE ASSERTIONS PASSED')
  } finally {
    await browser.close().catch(() => undefined)
    await new Promise((resolve) => server.close(() => resolve(undefined)))
    rmSync(outDir, { recursive: true, force: true })
    rmSync(entryFile, { force: true })
  }
}

main().catch((error) => {
  console.error('LINT BROWSER PROBE FAILED:', error)
  process.exit(1)
})
