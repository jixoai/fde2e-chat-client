/**
 * HTML Lint Runtime 独立自测（Node 内置 test runner）：
 *   node scripts/lint-runtime.test.mjs
 *
 * 把 src/lint 用 tsc 编译到 tmp/lint-test-build（.gitignore 忽略）再跑
 * tmp/lint-test-build/lint/tests/*.test.js（node --test）。不引入额外测试框架。
 * 覆盖：坐标映射/提取/统一诊断/缓存/客户端并发防抖/真实 Biome WASM + html-validate 适配器。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'lint-test-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

const collect = (dir) => {
  const results = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...collect(full))
    } else if (
      entry.name.endsWith('.ts') &&
      entry.name !== 'worker.ts' &&
      entry.name !== 'assets.d.ts'
    ) {
      results.push(path.relative(root, full))
    }
  }
  return results
}

const sources = [...collect(path.join(root, 'src/lint')), 'src/lint/assets.d.ts']
const tsc = path.join(root, 'node_modules', '.bin', 'tsc')
execFileSync(
  tsc,
  [
    '--ignoreConfig',
    ...sources,
    '--outDir',
    outDir,
    '--rootDir',
    path.join(root, 'src'),
    '--module',
    'NodeNext',
    '--moduleResolution',
    'NodeNext',
    '--target',
    'ESNext',
    '--strict',
    '--skipLibCheck',
    '--lib',
    'DOM,DOM.Iterable,ESNext',
    '--types',
    'node',
  ],
  { cwd: root, stdio: 'inherit' }
)

const testsDir = path.join(outDir, 'lint', 'tests')
const testFiles = readdirSync(testsDir)
  .filter((name) => name.endsWith('.test.js'))
  .sort()
  .map((name) => path.join(testsDir, name))
if (testFiles.length === 0) {
  console.error('no test files compiled')
  process.exit(1)
}

let status = 0
try {
  // P2-10：不能继承 NODE_TEST_CONTEXT（否则内层 `node --test` 被当成递归调用而 skip，外层恒 PASS 假绿）
  const childEnv = { ...process.env }
  delete childEnv.NODE_TEST_CONTEXT
  execFileSync(process.execPath, ['--test', ...testFiles], {
    cwd: root,
    stdio: 'inherit',
    env: childEnv,
  })
} catch (error) {
  status = typeof error.status === 'number' && error.status !== 0 ? error.status : 1
} finally {
  rmSync(outDir, { recursive: true, force: true })
}
if (existsSync(outDir)) {
  rmSync(outDir, { recursive: true, force: true })
}
if (status !== 0) {
  // 在 `node --test scripts/lint-runtime.test.mjs` 外层也必须是失败（不能 exit 0 吞掉）
  if (process.env.NODE_TEST_CONTEXT) {
    throw new Error(`lint-runtime tests failed (exit ${status})`)
  }
  process.exit(status)
}
process.exitCode = 0
