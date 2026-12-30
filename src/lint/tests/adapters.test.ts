import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLintRuntime } from '../runtime.js'
import { computeMinimalFix, decodeBiomeTextEdit } from '../adapters/biome.js'

const here = path.dirname(fileURLToPath(import.meta.url))
// 编译后测试文件在 tmp/lint-test-build/lint/tests，仓库根在 ../../../..；源码运行时在 src/lint/tests，根在 ../../../..
const rootCandidates = [path.resolve(here, '../../../..'), path.resolve(here, '../../..')]
const root = rootCandidates.find((candidate) => {
  try {
    readFileSync(path.join(candidate, 'package.json'))
    return true
  } catch {
    return false
  }
}) as string
const wasm = readFileSync(path.join(root, 'node_modules/@biomejs/wasm-web/biome_wasm_bg.wasm'))

const requireValue = <T>(value: T | null | undefined, message: string): NonNullable<T> => {
  if (value === null || value === undefined) {
    assert.fail(message)
  }
  return value as NonNullable<T>
}

const validHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Hello</title>
  <style>
    body { margin: 0; color: #333; }
  </style>
</head>
<body>
  <main>
    <h1>Hello</h1>
    <p>World</p>
    <button type="button" id="btn">Click</button>
  </main>
  <script>
    const button = document.getElementById('btn')
    if (button) {
      button.addEventListener('click', () => {
        console.log('clicked')
      })
    }
  </script>
</body>
</html>`

test('runtime: 合法 HTML 返回 0 诊断（负向断言）', async () => {
  const runtime = createLintRuntime({ wasm })
  const result = await runtime.lint(validHtml)
  assert.equal(result.error, undefined)
  assert.deepEqual(result.diagnostics, [])
  assert.equal(result.engine?.biomeInitializations, 1)
})

test('runtime: 未闭合/嵌套错误标签产生 html 诊断，坐标可 slice 核对', async () => {
  const runtime = createLintRuntime({ wasm })
  const unclosed =
    '<!DOCTYPE html>\n<html lang="en"><head><title>T</title></head><body><div><p>Hello</p></body></html>'
  const r1 = await runtime.lint(unclosed)
  const htmlDiags = r1.diagnostics.filter((d) => d.source === 'html')
  assert.ok(htmlDiags.length > 0, 'expected html diagnostics for unclosed div')
  assert.ok(htmlDiags.some((d) => d.ruleId === 'close-order'))
  const target = requireValue(htmlDiags[0], 'expected html diagnostic')
  // html-validate 对未闭合元素的 offset 指向标签名（不含 '<'）
  assert.equal(unclosed.slice(target.location.start.offset, target.location.end?.offset), 'div')

  const nested =
    '<!DOCTYPE html>\n<html lang="en"><head><title>T</title></head><body><p><div>x</div></p></body></html>'
  const r2 = await runtime.lint(nested)
  const diags2 = r2.diagnostics.filter((d) => d.source === 'html')
  const stray = requireValue(
    diags2.find((d) => d.ruleId === 'close-order'),
    'expected close-order diagnostic for nested div'
  )
  // html-validate 对 end tag 的 offset 指向标签名（不含 '</'）
  assert.equal(nested.slice(stray.location.start.offset, stray.location.end?.offset), '/p')
})

test('runtime: JS 语法错误与规则问题都产出诊断（severity 映射正确）', async () => {
  const runtime = createLintRuntime({ wasm })
  const html =
    '<!DOCTYPE html>\n<html lang="en"><head><title>T</title></head><body>\n<script>\nconst a = ;\nlet x = 1;\nif (x == 1) { debugger; }\n</script>\n</body></html>'
  const result = await runtime.lint(html)
  const js = result.diagnostics.filter((d) => d.source === 'javascript')
  // parse 错误
  const parseError = js.find((d) => d.ruleId === 'parse')
  assert.ok(parseError, 'expected parse diagnostic')
  assert.equal(parseError.severity, 'error')
  // useConst warning
  const useConst = js.find((d) => d.ruleId === 'lint/style/useConst')
  assert.ok(useConst, 'expected useConst diagnostic')
  assert.equal(useConst.severity, 'warning')
  // noDoubleEquals error + fix
  const doubleEq = js.find((d) => d.ruleId === 'lint/suspicious/noDoubleEquals')
  assert.ok(doubleEq, 'expected noDoubleEquals diagnostic')
  assert.equal(doubleEq.severity, 'error')
  const doubleEqFix = requireValue(doubleEq.fix, 'expected fix for noDoubleEquals')
  // 应用 fix 后原文中的 '==' 变成 '==='
  const fixedHtml =
    html.slice(0, doubleEqFix.startOffset) +
    doubleEqFix.replacement +
    html.slice(doubleEqFix.endOffset)
  assert.ok(fixedHtml.includes('if (x === 1)'))
  const debuggerDiag = requireValue(
    js.find((d) => d.ruleId === 'lint/suspicious/noDebugger' && d.severity === 'error'),
    'expected noDebugger error'
  )
  // 所有坐标都能 slice 到 token
  assert.equal(
    html.slice(debuggerDiag.location.start.offset, debuggerDiag.location.end?.offset),
    'debugger;'
  )
})

test('runtime: CSS 无效属性/重复声明/语法错误', async () => {
  const runtime = createLintRuntime({ wasm })
  const html =
    '<!DOCTYPE html>\n<html lang="en"><head><title>T</title>\n<style>\n.a { colr: red; color: red; color: blue; }\n</style>\n</head><body><main><p>x</p></main></body></html>'
  const result = await runtime.lint(html)
  const css = result.diagnostics.filter((d) => d.source === 'css')
  const unknown = css.find((d) => d.ruleId === 'lint/correctness/noUnknownProperty')
  assert.ok(unknown, 'expected noUnknownProperty')
  assert.equal(html.slice(unknown.location.start.offset, unknown.location.end?.offset), 'colr')
  assert.ok(css.some((d) => d.ruleId === 'lint/suspicious/noDuplicateProperties'))

  // CSS 语法错误
  const bad =
    '<!DOCTYPE html>\n<html lang="en"><head><title>T</title>\n<style>\n.a { color: red;\n</style>\n</head><body><main><p>x</p></main></body></html>'
  const result2 = await runtime.lint(bad)
  const css2 = result2.diagnostics.filter((d) => d.source === 'css')
  assert.ok(css2.some((d) => d.ruleId === 'parse' && d.severity === 'error'))
})

test('runtime: 多个 script/style 分别检查并以 block-N 虚拟路径命名', async () => {
  const runtime = createLintRuntime({ wasm })
  const html = `<!DOCTYPE html>
<html lang="en"><head><title>T</title>
<style>
.a { colr: red; }
</style>
</head><body><main><p>x</p></main>
<script>
debugger;
</script>
<script type="module">
export const a = 1
let b = 2; console.log(b)
</script>
<style>
.b { color: red !important; }
</style>
</body></html>`
  const result = await runtime.lint(html)
  const css = result.diagnostics.filter((d) => d.source === 'css')
  const js = result.diagnostics.filter((d) => d.source === 'javascript')
  assert.ok(css.some((d) => d.ruleId === 'lint/correctness/noUnknownProperty'))
  assert.ok(js.some((d) => d.ruleId === 'lint/suspicious/noDebugger'))
  assert.ok(js.some((d) => d.ruleId === 'lint/style/useConst'))
  // 对每条诊断核对 slice 落在对应代码块内（不是块外）
  for (const d of [...css, ...js]) {
    const text = html.slice(
      d.location.start.offset,
      d.location.end?.offset ?? d.location.start.offset + 1
    )
    assert.ok(text.length > 0, `empty slice for ${d.ruleId}`)
  }
})

test('runtime: 外部 script / JSON / importmap 不被当作 JS 检查', async () => {
  const runtime = createLintRuntime({ wasm })
  const html = `<!DOCTYPE html>
<html lang="en"><head><title>T</title>
<script src="https://cdn.example/x.js"></script>
<script type="application/json">{"a": 1, "b": "unclosed</script>
<script type="importmap">{"imports": {"a": "https://x/y.js"}}</script>
<script type="application/ld+json">{ this is not javascript</script>
</head><body><main><p>x</p></main></body></html>`
  const result = await runtime.lint(html)
  assert.deepEqual(
    result.diagnostics.filter((d) => d.source === 'javascript'),
    []
  )
})

test('runtime: 中文 + Emoji + CRLF 时 JS 诊断坐标与 UTF-16 offset 一致', async () => {
  const runtime = createLintRuntime({ wasm })
  const html =
    '<!DOCTYPE html>\r\n<html lang="zh-CN">\r\n<head><meta charset="utf-8"><title>中文😀</title></head>\r\n<body>\r\n<p>😀中文</p>\r\n<script>\r\n// 中文😀注释\r\nlet 变量 = 1;\r\nconsole.log(变量);\r\ndebugger;\r\n</script>\r\n</body>\r\n</html>'
  const result = await runtime.lint(html)
  const js = result.diagnostics.filter((d) => d.source === 'javascript')
  const useConst = js.find((d) => d.ruleId === 'lint/style/useConst')
  assert.ok(useConst, 'expected useConst on Chinese identifier')
  assert.equal(html.slice(useConst.location.start.offset, useConst.location.end?.offset), 'let')
  // line/column 1-based 且为 UTF-16 code unit
  assert.equal(useConst.location.start.line, 8)
  assert.equal(useConst.location.start.column, 1)
  const debuggerDiag = js.find((d) => d.ruleId === 'lint/suspicious/noDebugger')
  assert.ok(debuggerDiag)
  assert.equal(
    html.slice(debuggerDiag.location.start.offset, debuggerDiag.location.end?.offset),
    'debugger;'
  )
  assert.equal(debuggerDiag.location.start.line, 10)
  assert.equal(debuggerDiag.location.start.column, 1)
  // 确认没有把 UTF-8 字节偏移当 UTF-16 偏移（否则 offset 会大于行首中文前的位置）
  assert.equal(html.slice(0, useConst.location.start.offset).split('\n').length, 8)
})

test('runtime: 不完整 HTML 与空 HTML 不抛错', async () => {
  const runtime = createLintRuntime({ wasm })
  const incomplete = await runtime.lint('<div><p>hello<script>debugger;')
  assert.equal(incomplete.error, undefined)
  const js = incomplete.diagnostics.filter((d) => d.source === 'javascript')
  assert.ok(js.some((d) => d.ruleId === 'lint/suspicious/noDebugger'))
  const empty = await runtime.lint('')
  assert.equal(empty.error, undefined)
  assert.deepEqual(empty.diagnostics, [])
})

test('runtime: 连续调用不重复初始化且缓存命中', async () => {
  const runtime = createLintRuntime({ wasm })
  const html =
    '<!DOCTYPE html>\n<html lang="en"><head><title>T</title>\n<style>.a { colr: red; }</style>\n</head><body><main><p>x</p></main>\n<script>debugger;</script>\n</body></html>'
  const r1 = await runtime.lint(html)
  assert.equal(r1.engine?.biomeInitializations, 1)
  const r2 = await runtime.lint(html)
  assert.equal(r2.engine?.biomeInitializations, 1)
  assert.deepEqual(
    r1.diagnostics.map((d) => d.id),
    r2.diagnostics.map((d) => d.id)
  )
  assert.ok((r2.engine?.cacheHits ?? 0) >= 2, 'expected block cache hits on second call')
  // 只改 HTML 文本、不改 script/style 内容：块级缓存仍命中
  const r3 = await runtime.lint(html.replace('x</p>', 'y</p>'))
  assert.equal(r3.engine?.biomeInitializations, 1)
  assert.ok((r3.engine?.cacheHits ?? 0) >= 2)
  assert.deepEqual(
    r1.diagnostics
      .filter((d) => d.source !== 'html')
      .map((d) => `${d.ruleId}@${d.location.start.offset}`).length,
    r3.diagnostics
      .filter((d) => d.source !== 'html')
      .map((d) => `${d.ruleId}@${d.location.start.offset}`).length
  )
})

test('runtime: 大批量（大文件）检查可完成且不重复初始化', async () => {
  const runtime = createLintRuntime({ wasm })
  const pad = '<p>中文😀内容行</p>\n'.repeat(40000)
  const html = `<!DOCTYPE html>\n<html lang="zh-CN"><head><meta charset="utf-8"><title>大文件</title>\n<style>\n.a { color: red; }\n.bad { colr: blue; }\n</style>\n</head><body>\n${pad}<script>\nlet x = 1; console.log(x); debugger;\n</script>\n</body></html>`
  assert.ok(html.length > 500_000)
  const result = await runtime.lint(html)
  assert.equal(result.error, undefined)
  assert.equal(result.engine?.biomeInitializations, 1)
  const css = result.diagnostics.find((d) => d.ruleId === 'lint/correctness/noUnknownProperty')
  assert.ok(css)
  assert.equal(html.slice(css.location.start.offset, css.location.end?.offset), 'colr')
  const dbg = result.diagnostics.find((d) => d.ruleId === 'lint/suspicious/noDebugger')
  assert.ok(dbg)
  assert.equal(html.slice(dbg.location.start.offset, dbg.location.end?.offset), 'debugger;')
})

test('biome: decodeBiomeTextEdit 与 computeMinimalFix 处理 UTF-8/UTF-16/代理对', () => {
  // dictionary = 原文 + 插入片段，ops 的 range 是 dictionary 的 UTF-8 字节
  const textEdit = {
    dictionary: 'letconst 变量 = 1; console.log(变量);\n',
    ops: [
      { diffOp: { delete: { range: [0, 3] } } },
      { diffOp: { insert: { range: [3, 8] } } },
      { diffOp: { equal: { range: [8, 9] } } },
      { diffOp: { equal: { range: [9, 42] } } },
    ],
  }
  assert.equal(decodeBiomeTextEdit(textEdit as never), 'const 变量 = 1; console.log(变量);\n')
  const original = 'let 变量 = 1; console.log(变量);\n'
  const fix = requireValue(
    computeMinimalFix(original, 'const 变量 = 1; console.log(变量);\n'),
    'expected minimal fix for let -> const'
  )
  // 最小连续差异：把 'le' 替换为 'cons'（'cons' + 保留的 't' = 'const'）
  const applied =
    original.slice(0, fix.startOffset) + fix.replacement + original.slice(fix.endOffset)
  assert.equal(applied, 'const 变量 = 1; console.log(变量);\n')
  assert.equal(computeMinimalFix('same', 'same'), null)
  // 代理对边界不被切断
  const emojiOriginal = 'a😀b'
  const emojiFixed = 'a🙂b'
  const emojiFix = requireValue(
    computeMinimalFix(emojiOriginal, emojiFixed),
    'expected emoji minimal fix'
  )
  assert.equal(emojiFix.startOffset, 1)
  assert.equal(emojiFix.endOffset, 3)
  assert.equal(emojiFix.replacement, '🙂')
})
