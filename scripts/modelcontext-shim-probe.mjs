/**
 * WebMCP 兼容垫片回归探针（Node，无浏览器）：
 *   node scripts/modelcontext-shim-probe.mjs
 *
 * 回归 bug（2027-01-01 生产实测）：无原生 document.modelContext 的浏览器里，ensureModelContext()
 * 安装的兼容垫片挂在 document.modelContext 上；若 hasNativeModelContext()/registerNative() 不排除垫片，
 * registerTool → 垫片.registerTool → registerTool 无限递归（每次注册都栈溢出一次，主线程卡死数秒）。
 * 本探针在 Node 里模拟「document 存在但无原生 modelContext」：
 * 1) ensureModelContext 安装垫片并带标记 __fde2eModelContextShim；
 * 2) registry 的 native 状态必须为 false（垫片不是原生）；
 * 3) 通过 document.modelContext.registerTool 注册工具必须快速完成（不递归/不栈溢出），返回清理函数；
 * 4) 通过 document.modelContext.executeTool 能执行该工具；cleanup 后注销；
 * 5) 原生 modelContext 存在时仍会被调用一次（模拟原生对象：无垫片标记）——用独立模块实例验证。
 */
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'modelcontext-shim-probe-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

const entry = path.join(root, 'scripts', '__modelcontext-probe-entry.ts')
writeFileSync(
  entry,
  `export * as registry from '../src/services/webmcp/registry.js'\n`
)
execFileSync(
  path.join(root, 'node_modules', '.bin', 'tsc'),
  [
    '--ignoreConfig',
    entry,
    path.join(root, 'src/env.d.ts'),
    '--outDir',
    outDir,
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

// 构造最小浏览器环境：只有 document（无原生 modelContext），无 window/localStorage 需求
const hadDocument = typeof globalThis.document !== 'undefined'
const prevDocument = globalThis.document
globalThis.document = {}
try {
  const mod = await import(pathToFileURL(path.join(outDir, 'scripts', '__modelcontext-probe-entry.js')).href)
  const { registry } = mod

  // 1) 安装垫片
  const shim = registry.ensureModelContext()
  assert.ok(shim && typeof shim.registerTool === 'function', 'ensureModelContext 返回垫片')
  assert.equal(globalThis.document.modelContext, shim, '垫片挂到 document.modelContext')
  assert.equal(globalThis.document.modelContext.__fde2eModelContextShim, true, '垫片带 __fde2eModelContextShim 标记')

  // 2) 垫片不是原生：native 状态必须 false（旧代码这里会是 true，随后递归）
  assert.equal(
    registry.useWebMcpRegistry.getState().native,
    false,
    '垫片不得被判定为原生 modelContext（native=false）'
  )

  // 3) 通过 document.modelContext.registerTool 注册工具必须快速完成且不递归
  const t0 = performance.now()
  const cleanup = globalThis.document.modelContext.registerTool({
    name: 'probe_shim_tool',
    description: 'probe shim tool',
    inputSchema: { type: 'object', properties: { x: { type: 'number' } } },
    execute: (args) => ({ ok: true, x: args?.x ?? 0 }),
  })
  const elapsed = performance.now() - t0
  assert.equal(typeof cleanup, 'function', 'registerTool 返回清理函数')
  assert.ok(elapsed < 100, `registerTool 必须快速返回（实测 ${elapsed.toFixed(1)}ms，旧代码会递归栈溢出）`)
  assert.ok(
    registry.getRegisteredTools().some((t) => t.name === 'probe_shim_tool'),
    '工具进入注册表'
  )

  // 4) executeTool 可执行；cleanup 注销
  const outcome = await globalThis.document.modelContext.executeTool('probe_shim_tool', { x: 7 })
  assert.deepEqual(outcome, { ok: true, x: 7 }, 'shim.executeTool 返回工具结果')
  cleanup()
  assert.equal(
    registry.getRegisteredTools().some((t) => t.name === 'probe_shim_tool'),
    false,
    'cleanup 后工具注销'
  )

  // 5) 原生 modelContext：不应带垫片标记，且注册时会调用原生 registerTool 一次并透传 AbortSignal
  const nativeCalls = []
  globalThis.document.modelContext = {
    registerTool: (tool, options) => {
      nativeCalls.push({ name: tool.name, hasSignal: Boolean(options?.signal) })
      return Promise.resolve()
    },
  }
  const cleanupNative = registry.registerTool({
    name: 'probe_native_tool',
    description: 'probe native tool',
    inputSchema: { type: 'object' },
    execute: () => ({ ok: true }),
  })
  assert.equal(registry.useWebMcpRegistry.getState().native, true, '原生存在时 native=true')
  assert.equal(nativeCalls.length, 1, '原生 registerTool 被调用一次（不递归）')
  assert.equal(nativeCalls[0].name, 'probe_native_tool', '透传工具名')
  assert.equal(nativeCalls[0].hasSignal, true, '透传 AbortSignal')
  cleanupNative()
  console.log('OK: modelcontext shim probe PASS (no recursion; native passthrough once)')
} finally {
  if (hadDocument) {
    globalThis.document = prevDocument
  } else {
    delete globalThis.document
  }
  rmSync(outDir, { recursive: true, force: true })
  rmSync(entry, { force: true })
}
