/**
 * 小程序 Shell / 代码编辑工具 / Lint / 截图 / env 探针（Node，无浏览器；rspack node bundle + 内存 idb/db mock）：
 *   node scripts/miniapp-shell-probe.mjs
 *
 * 覆盖：
 * 1) runtime（vm 运行注入源码）：FDE2E_HOST.env 返回 {width,height,orientation,device}；resize 派发
 *    fde2e:miniapp:env 事件 + fde2e:miniapp:env 上报消息；宿主 env hint 更新 device/容器尺寸提示；
 *    截图协议 fde2e:miniapp:screenshot：无效选择器 → INVALID_SELECTOR、找不到 → TARGET_NOT_FOUND、
 *    无 snapdom 源码 → SNAPDOM_UNAVAILABLE、成功路径用桩 snapdom 返回 PNG dataURL（含尺寸/bytes）。
 * 2) 编辑工具（统一 WebMCP）：miniapp_read_metadata / miniapp_read_lines（1-based clamp/越界错误/
 *    行范围 lint 过滤）/ miniapp_replace（old→new 首次 + 全部 + NOT_FOUND；按行范围 startLine..endLine /
 *    range）/ miniapp_insert（before/after/lineCount+1 等价 append）/ miniapp_append（</body> 前 / 末尾）；
 *    每次写入 id 不变、重新校验、错误码稳定、失败不改原记录；写入后自动返回 lint 形状。
 * 3) lint 适配器：通过 setLintRunner 注入 mock；无诊断形状 {available:true,count:0,bySeverity:{0,0,0},diagnostics:[]}；
 *    >20 条截断为 truncated:true 且 count 仍为总数；read_lines 只含落在 [start,end] 行范围的诊断；
 *    模块不可用时 {available:false,...} 不编造；create/update 自动返回 lint。
 * 4) miniapp_screenshot 工具：无实例 → HTML_APP_UNAVAILABLE；未知 instanceId → HTML_APP_UNAVAILABLE；
 *    带 images 的结果（withToolImages）→ executeTool outcome.images 含 mediaType/dataBase64 且 text 不含 base64。
 * 5) iframe 白名单：新增 miniapp_* 工具对 iframe 不可见、iframe 调用返回 FORBIDDEN（listTools 仍 html_*+自身 app_*）。
 * 6) 源码/静态检查：MiniAppPanel 移动端 shell testid（miniapp-back-to-chat / miniapp-panel-session-switch /
 *    miniapp-session-picker / miniapp-session-picker-item）、slot 保活 testid、i18n zh/en 键同步、工具名清单；
 * 8) 截屏临时显示；10) Owner 2026-12-31：小程序挂起（截屏→释放 iframe→保留条目）/恢复（重新装载→loading→ready，
 *    截图失败仍挂起 fallback）与 miniapp_suspend/miniapp_resume 工具面（suspended 占槽位、list_running、stop 移除）。
 */
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'miniapp-shell-probe-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

const entry = path.join(outDir, 'entry.ts')
writeFileSync(
  entry,
  `export * as chatStore from '${root}/src/services/chat/store.ts'
export * as host from '${root}/src/services/miniapp/host.ts'
export * as registry from '${root}/src/services/webmcp/registry.ts'
export * as runtime from '${root}/src/services/miniapp/runtime.ts'
export * as bridge from '${root}/src/services/miniapp/bridge.ts'
export * as miniappTools from '${root}/src/services/miniapp/tools.ts'
export * as manager from '${root}/src/services/miniapp/managerTools.ts'
export * as lintBridge from '${root}/src/services/miniapp/lintBridge.ts'
export * as storage from '${root}/src/services/miniapp/storage.ts'
export * as config from '${root}/src/services/config.ts'
export * as hive from '${root}/src/services/hive.ts'
export * as dbMock from '${root}/scripts/__hostchat-db-mock.ts'
export * as idbMock from '${root}/scripts/__idb-mock.ts'
export * as frameHost from '${root}/src/services/miniapp/frameHost.ts'
export * as panelLayout from '${root}/src/components/miniapp/panelLayout.ts'
export * as viewport from '${root}/src/app/viewport.ts'
export * as contextUsage from '${root}/src/services/chat/contextUsage.ts'
export * as dockOrder from '${root}/src/components/miniapp/dockOrder.ts'
export * as iconValidate from '${root}/src/services/miniapp/iconGen/validate.ts'
`
)

const rspackConfig = path.join(root, 'scripts', 'agent-runtime-probe.config.cjs')
execFileSync(path.join(root, 'node_modules', '.bin', 'rspack'), ['build', '-c', rspackConfig], {
  cwd: root,
  stdio: 'pipe',
  env: {
    ...process.env,
    AGENT_PROBE_ROOT: root,
    AGENT_PROBE_OUT: outDir,
    AGENT_PROBE_ENTRY: entry,
  },
})
rmSync(entry, { force: true })
const requireProbe = createRequire(import.meta.url)

// 浏览器环境垫片
if (typeof globalThis.document === 'undefined') {
  globalThis.document = {
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    body: {},
  }
}
if (typeof globalThis.requestAnimationFrame === 'undefined') {
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
}
const hostListeners = new Map()
const hostWindow = {
  addEventListener(type, fn) {
    const list = hostListeners.get(type) ?? []
    list.push(fn)
    hostListeners.set(type, list)
  },
  removeEventListener(type, fn) {
    const list = hostListeners.get(type) ?? []
    hostListeners.set(type, list.filter((item) => item !== fn))
  },
  dispatchEvent(event) {
    for (const fn of hostListeners.get(event.type) ?? []) {
      fn(event)
    }
    return true
  },
  location: { origin: 'https://chat.test', href: 'https://chat.test/' },
}
globalThis.window = hostWindow
{
  const storageMap = new Map()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k),
      clear: () => storageMap.clear(),
    },
  })
}
globalThis.__HIVE_API_ORIGIN__ = 'https://hive.test'
globalThis.__API_ORIGIN__ = 'https://fde2e.test'
globalThis.__CHAT_CONFIG_URL__ = ''

const mod = requireProbe(path.join(outDir, 'probe.cjs'))
const { chatStore, host, registry, runtime, bridge, miniappTools, manager, lintBridge, storage, config, hive, idbMock, frameHost, panelLayout, viewport, contextUsage, dockOrder, iconValidate } = mod
void iconValidate
void bridge
void miniappTools
void storage
void config
void hive
process.on('exit', () => rmSync(outDir, { recursive: true, force: true }))

// 初始化 chat store（建会话供 runMiniAppInSession 显式 sessionId 校验）
const chat = chatStore.useChatStore
chatStore.initChat().then?.(() => {})
await chatStore.initChat()
assert.equal(chat.getState().ready, true)

// ===========================================================================
// 1. runtime（vm）：FDE2E_HOST.env / resize / env hint / screenshot 协议
// ===========================================================================
{
  const makeIframeEnv = (innerWidth = 390, innerHeight = 691) => {
    const listeners = new Map()
    const dispatched = []
    const win = {
      innerWidth,
      innerHeight,
      parent: null,
      addEventListener(type, fn) {
        const list = listeners.get(type) ?? []
        list.push(fn)
        listeners.set(type, list)
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type) ?? []
        listeners.set(type, list.filter((item) => item !== fn))
      },
      dispatchEvent(event) {
        dispatched.push(event)
        for (const fn of listeners.get(event.type) ?? []) {
          fn(event)
        }
        return true
      },
      matchMedia: () => ({ addEventListener() {}, removeEventListener() {} }),
      requestAnimationFrame: (fn) => {
        fn()
        return 1
      },
      CustomEvent: class CustomEvent {
        constructor(type, init) {
          this.type = type
          this.detail = init?.detail
        }
      },
      MessageEvent,
      Error,
      setTimeout,
      clearTimeout,
      setInterval: () => 0,
      clearInterval() {},
      Date,
      Math,
      JSON,
      Object,
      Array,
      String,
      Number,
      isFinite,
      parseInt,
      encodeURIComponent,
      decodeURIComponent,
      btoa: (text) => Buffer.from(text, 'binary').toString('base64'),
    }
    const doc = {
      title: 'probe',
      readyState: 'complete',
      documentElement: { scrollHeight: innerHeight, scrollWidth: innerWidth },
      body: { innerText: 'probe body', textContent: 'probe body', scrollHeight: innerHeight, scrollWidth: innerWidth },
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {},
      createEvent() {
        return { initCustomEvent() {} }
      },
      activeElement: null,
    }
    win.document = doc
    win.parent = {
      postMessage(message) {
        win.posted.push(message)
      },
      __isParent: true,
    }
    win.posted = []
    const sandbox = {
      window: win,
      self: win,
      parent: win.parent,
      document: doc,
      setTimeout,
      clearTimeout,
      setInterval: () => 0,
      clearInterval() {},
      TextEncoder,
      TextDecoder,
      MessageEvent,
      CustomEvent: win.CustomEvent,
      Error,
      Promise,
      JSON,
      Date,
      Math,
      Object,
      Array,
      String,
      Number,
      isFinite,
      parseInt,
      encodeURIComponent,
      decodeURIComponent,
      console,
      Event: class Event {},
      KeyboardEvent: class KeyboardEvent {},
      MouseEvent: class MouseEvent {},
      PointerEvent: class PointerEvent {},
      InputEvent: class InputEvent {},
      btoa: win.btoa,
      Function,
      Uint8Array,
      TextDecoderStream: undefined,
    }
    vm.runInNewContext(runtime.MINIAPP_RUNTIME_SOURCE, sandbox, { filename: 'miniapp-runtime.js' })
    return { win, dispatched }
  }

  // 1a. FDE2E_HOST.env 初值（竖屏）
  const { win, dispatched } = makeIframeEnv(390, 691)
  const env0 = win.FDE2E_HOST.env
  assert.equal(env0.width, 390)
  assert.equal(env0.height, 691)
  assert.equal(env0.orientation, 'portrait')
  assert.equal(env0.device, 'mobile', 'width<768 → mobile')
  assert.equal(typeof win.FDE2E_HOST.notify, 'function', 'notify not regressed')
  assert.equal(typeof win.FDE2E_HOST.call, 'function', 'call not regressed')

  // 1b. resize → 更新 env + 派发 fde2e:miniapp:env 事件 + 上报消息；横向 → landscape
  await new Promise((r) => setTimeout(r, 260))
  win.innerWidth = 900
  win.innerHeight = 500
  win.dispatchEvent({ type: 'resize' })
  await new Promise((r) => setTimeout(r, 80))
  const env1 = win.FDE2E_HOST.env
  assert.equal(env1.orientation, 'landscape')
  assert.equal(env1.device, 'desktop', 'width>=768 → desktop')
  const envEvents = dispatched.filter((e) => e.type === 'fde2e:miniapp:env')
  assert.ok(envEvents.length >= 1, 'resize dispatches fde2e:miniapp:env event')
  assert.equal(envEvents.at(-1).detail.width, 900)
  const envPosts = win.posted.filter((m) => m.type === 'fde2e:miniapp:env')
  assert.ok(envPosts.length >= 1, 'runtime posts fde2e:miniapp:env to host')
  assert.equal(envPosts.at(-1).env.width, 900, 'env post carries fresh size')

  // 1c. 宿主 env hint：device 覆盖 + 容器提示不篡改自身 innerWidth 读数
  const beforeCount = win.posted.filter((m) => m.type === 'fde2e:miniapp:env').length
  win.dispatchEvent({ type: 'message', source: win.parent, data: { type: 'fde2e:miniapp:env', env: { width: 480, height: 900, device: 'desktop' } } })
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(win.FDE2E_HOST.env.device, 'desktop', 'host env hint can set device')
  assert.equal(win.FDE2E_HOST.env.width, 900, 'own innerWidth remains authoritative')
  assert.ok(win.posted.filter((m) => m.type === 'fde2e:miniapp:env').length > beforeCount, 'device change re-posts env')

  // 1d. screenshot 协议：非法 selector / 找不到目标 / 无 snapdom 源码 / 成功（桩 snapdom）
  const shotEnv = makeIframeEnv(200, 100)
  const runShot = async (data, source) => {
    shotEnv.win.posted.length = 0
    shotEnv.win.dispatchEvent({
      type: 'message',
      source: shotEnv.win.parent,
      data: { type: 'fde2e:miniapp:screenshot', requestId: 's1', ...data, source },
    })
    for (let i = 0; i < 100 && !shotEnv.win.posted.some((m) => m.type === 'fde2e:miniapp:screenshot-result'); i += 1) {
      await new Promise((r) => setTimeout(r, 10))
    }
    return shotEnv.win.posted.find((m) => m.type === 'fde2e:miniapp:screenshot-result')
  }
  // 非法选择器（querySelector 抛错）
  shotEnv.win.document.querySelector = () => {
    throw new Error('bad selector')
  }
  const badSel = await runShot({ selector: '[[[' }, 'x')
  assert.equal(badSel?.ok, false)
  assert.equal(badSel?.error, 'INVALID_SELECTOR')
  // 找不到
  shotEnv.win.document.querySelector = () => null
  const notFound = await runShot({ selector: '#nope' }, 'x')
  assert.equal(notFound?.ok, false)
  assert.equal(notFound?.error, 'TARGET_NOT_FOUND')
  // 无 snapdom 源码
  const noSource = await runShot({}, '')
  assert.equal(noSource?.ok, false)
  assert.equal(noSource?.error, 'SNAPDOM_UNAVAILABLE')
  // 成功：桩 snapdom（在 vm sandbox 内 new Function 创建；返回 1x1 PNG 字节）
  const pngBytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]
  const fakeSource = `var snap = function () {}; snap.toBlob = function () { return Promise.resolve({ arrayBuffer: function () { return Promise.resolve(new Uint8Array(${JSON.stringify(pngBytes)}).buffer) } }) }; return { snapdom: snap }`
  shotEnv.win.document.documentElement.getBoundingClientRect = () => ({ width: 200, height: 100 })
  const okShot = await runShot({}, fakeSource)
  if (okShot?.ok !== true) {
    try {
      const probe = new Function('"use strict";' + fakeSource)()
      console.log('DEBUG fake api', typeof probe, typeof probe?.snapdom, typeof probe?.snapdom?.toBlob)
      console.log('DEBUG window cached', typeof shotEnv.win.__FDE2E_SNAPDOM_API__)
    } catch (error) { console.log('DEBUG newFunction error', error.message) }
  }
  assert.equal(okShot?.ok, true, JSON.stringify(okShot))
  assert.ok(typeof okShot.dataUrl === 'string' && okShot.dataUrl.startsWith('data:image/png;base64,'))
  assert.equal(okShot.width, 200)
  assert.equal(okShot.height, 100)
  assert.ok(okShot.bytes > 0)
  console.log('OK 1: runtime env / resize 事件 / env hint / screenshot 协议（错误码 + 桩成功）')
}

// ===========================================================================
// 2. 编辑工具 + lint：read_metadata / read_lines / replace / insert / append
// ===========================================================================
// 注册管理工具（chat store 模块加载已注册 html_* / session_* 等；manager 由 store 的 initToolRegistry 注册）
const execute = async (name, args) => {
  const outcome = await registry.executeTool(name, args)
  return { outcome, json: JSON.parse(outcome.text) }
}
const HTML_EDIT = `<!doctype html>
<html>
<head><title>Edit Probe</title></head>
<body>
<h1>Hello</h1>
<div id="x">alpha</div>
</body>
</html>`
{
  // 注入 mock lint runner：命中 "alpha" 行 → javascript error，命中第 1 行 → html warning，外加 25 条同文件诊断（用于截断）
  const diagnostics = []
  for (let i = 0; i < 22; i += 1) {
    diagnostics.push({
      id: `d${i}`,
      source: i % 2 === 0 ? 'javascript' : 'css',
      ruleId: i === 0 ? 'no-syntax' : null,
      severity: i < 2 ? 'error' : i < 5 ? 'warning' : 'info',
      message: `diag ${i}`,
      location: { start: { line: 5, column: 1, offset: 60 } },
    })
  }
  diagnostics.push({
    id: 'html-1',
    source: 'html',
    ruleId: 'void-style',
    severity: 'warning',
    message: 'line1 issue',
    location: { start: { line: 1, column: 1, offset: 0 } },
  })
  lintBridge.setLintRunner(async () => ({ diagnostics, durationMs: 1 }))

  // 创建
  const created = await execute('miniapp_create', { html: HTML_EDIT, name: 'edit-probe', description: '编辑测试' })
  assert.equal(created.outcome.ok, true, created.outcome.text)
  assert.equal(created.json.ok, true)
  assert.ok(created.json.lint, 'create returns lint')
  assert.equal(created.json.lint.available, true)
  assert.equal(created.json.lint.count, 23)
  assert.equal(created.json.lint.bySeverity.error, 2)
  assert.equal(created.json.lint.bySeverity.warning, 4)
  assert.equal(created.json.lint.bySeverity.info, 17)
  assert.equal(created.json.lint.diagnostics.length, 20, 'lint diagnostics truncated to 20')
  assert.equal(created.json.lint.truncated, true, 'lint truncated flag')
  const id = created.json.id

  // 2a. read_metadata
  const meta = await execute('miniapp_read_metadata', { id })
  assert.equal(meta.outcome.ok, true)
  assert.equal(meta.json.id, id)
  assert.equal(meta.json.name, 'edit-probe')
  assert.equal(meta.json.description, '编辑测试')
  assert.equal(meta.json.lineCount, 8)
  assert.ok(meta.json.htmlBytes > 0)
  assert.ok(meta.json.originalHash && meta.json.injectedHash)
  assert.ok(!('html' in meta.json), 'read_metadata never returns html body')
  assert.equal(meta.json.lint.available, true)
  assert.equal(meta.json.lint.count, 23)
  assert.equal(meta.json.lint.truncated, true)
  assert.equal(meta.json.lint.diagnostics.length, 20)

  // 2b. read_lines：1-based 闭区间；行范围内 lint 过滤（line5 的 22 条 + line1 的 1 条）
  const lines = await execute('miniapp_read_lines', { id, start: 5, end: 7 })
  assert.equal(lines.outcome.ok, true, lines.outcome.text)
  assert.equal(lines.json.totalLines, 8)
  assert.equal(lines.json.start, 5)
  assert.equal(lines.json.end, 7)
  assert.equal(lines.json.lines.length, 3)
  assert.equal(lines.json.lines[0].line, 5)
  assert.ok(lines.json.lines[0].text.includes('<h1>Hello</h1>'))
  assert.equal(lines.json.lint.count, 22, 'only diagnostics within [5,7] lines')
  assert.equal(lines.json.lint.diagnostics.length, 20)
  assert.equal(lines.json.lint.truncated, true)
  // 只读第 1 行：line1 那条
  const line1 = await execute('miniapp_read_lines', { id, start: 1, end: 1 })
  assert.equal(line1.json.lint.count, 1)
  assert.equal(line1.json.lint.diagnostics[0].source, 'html')
  // 只读第 8 行：无诊断 → count 0 形状稳定
  const line8 = await execute('miniapp_read_lines', { id, start: 8, end: 8 })
  assert.equal(line8.json.lint.count, 0)
  assert.equal(line8.json.lint.available, true)
  assert.deepEqual(line8.json.lint.bySeverity, { error: 0, warning: 0, info: 0 })
  assert.equal(line8.json.lint.diagnostics.length, 0)

  // 越界/非法
  const beyond = await execute('miniapp_read_lines', { id, start: 9, end: 12 })
  assert.equal(beyond.json.error, 'E_VALIDATION', 'start>totalLines → E_VALIDATION')
  const badRange = await execute('miniapp_read_lines', { id, start: 5, end: 3 })
  assert.equal(badRange.json.error, 'E_VALIDATION')
  const zeroStart = await execute('miniapp_read_lines', { id, start: 0 })
  assert.equal(zeroStart.json.error, 'E_VALIDATION')
  const missingId = await execute('miniapp_read_lines', { id: 'no-such-app', start: 1 })
  assert.equal(missingId.json.error, 'MINIAPP_NOT_FOUND')
  // clamp：end 超出 → clamp 到总行数 + clamped
  const clamped = await execute('miniapp_read_lines', { id, start: 7, end: 100 })
  assert.equal(clamped.json.end, 8)
  assert.equal(clamped.json.clamped, true)

  // 2c. replace（精确 old→new：首次；替换后校验+注入+lint 全量）
  const rep1 = await execute('miniapp_replace', { id, old: 'alpha', new: 'beta' })
  assert.equal(rep1.outcome.ok, true, rep1.outcome.text)
  assert.equal(rep1.json.ok, true)
  assert.equal(rep1.json.id, id, 'id preserved')
  assert.equal(rep1.json.replaced, 1)
  assert.equal(rep1.json.totalLines, 8)
  assert.equal(rep1.json.lint.count, 23, 'write returns full-file lint')
  let getHtml = JSON.parse((await registry.executeTool('miniapp_get', { id, includeHtml: true })).text).html
  assert.ok(getHtml.includes('>beta<'), 'alpha replaced by beta')
  assert.ok(!getHtml.includes('>alpha<'))

  // old 未找到 → NOT_FOUND（提示 read_lines），不破坏原记录
  const repMiss = await execute('miniapp_replace', { id, old: 'not-present-token', new: 'x' })
  assert.equal(repMiss.json.error, 'NOT_FOUND')
  assert.match(repMiss.json.message, /miniapp_read_lines/)
  getHtml = JSON.parse((await registry.executeTool('miniapp_get', { id, includeHtml: true })).text).html
  assert.ok(getHtml.includes('>beta<'), 'failed replace keeps record intact')

  // 参数冲突/缺失
  const conflict = await execute('miniapp_replace', { id, old: 'beta', new: 'x', startLine: 1, endLine: 1 })
  assert.equal(conflict.json.error, 'E_VALIDATION')
  const noOldNoRange = await execute('miniapp_replace', { id, new: 'x' })
  assert.equal(noOldNoRange.json.error, 'E_VALIDATION')

  // 写入后重新校验失败（非法 html，例如嵌套 iframe）→ 校验错误码且原记录不变
  const badWrite = await execute('miniapp_replace', { id, old: 'beta', new: '<iframe src="https://x.test"></iframe>' })
  assert.equal(badWrite.json.error, 'UNSAFE_RESOURCE')
  getHtml = JSON.parse((await registry.executeTool('miniapp_get', { id, includeHtml: true })).text).html
  assert.ok(getHtml.includes('>beta<'), 'validation failure does not modify record')

  // 2d. insert（after 默认 / before / lineCount+1 等价 append / 越界）
  const ins = await execute('miniapp_insert', { id, startLine: 5, content: '<p>inserted</p>' })
  assert.equal(ins.outcome.ok, true, ins.outcome.text)
  assert.equal(ins.json.ok, true)
  assert.equal(ins.json.insertedAt, 5)
  assert.equal(ins.json.position, 'after')
  assert.equal(ins.json.totalLines, 9)
  getHtml = JSON.parse((await registry.executeTool('miniapp_get', { id, includeHtml: true })).text).html
  const linesArr = getHtml.split('\n')
  assert.ok(linesArr[4].includes('<h1>Hello</h1>'), 'line5 still heading')
  assert.ok(linesArr[5].includes('<p>inserted</p>'), 'inserted after line 5')
  const insBefore = await execute('miniapp_insert', { id, startLine: 4, content: '<!--b-->', position: 'before' })
  assert.equal(insBefore.json.ok, true)
  getHtml = JSON.parse((await registry.executeTool('miniapp_get', { id, includeHtml: true })).text).html
  {
    const arrB = getHtml.split('\n')
    assert.ok(arrB[3].includes('<!--b-->'), 'before line 4 inserts immediately before original line 4')
    assert.ok(arrB[4].includes('<body>'), 'original line 4 shifted down by one')
  }
  const insOut = await execute('miniapp_insert', { id, startLine: 999, content: 'x' })
  assert.equal(insOut.json.error, 'E_VALIDATION', 'out of range line → E_VALIDATION (non-throwing tool error payload)')
  // 边界：lineCount+1 等价 append
  const totalNow = (await execute('miniapp_read_metadata', { id })).json.lineCount
  const insEnd = await execute('miniapp_insert', { id, startLine: totalNow + 1, content: '<!--tail-->' })
  assert.equal(insEnd.json.ok, true, insEnd.outcome.text)
  assert.equal(insEnd.json.insertedAt, totalNow + 1)
  const afterTail = JSON.parse((await registry.executeTool('miniapp_get', { id, includeHtml: true })).text).html
  assert.ok(afterTail.trimEnd().endsWith('<!--tail-->') || afterTail.includes('<!--tail-->'), 'lineCount+1 appends at end')

  // 2e. append：插在 </body> 前
  const app = await execute('miniapp_append', { id, content: '<script>window.__appended=1</script>' })
  assert.equal(app.outcome.ok, true, app.outcome.text)
  assert.equal(app.json.ok, true)
  assert.equal(app.json.appendedTo, 'body-end')
  getHtml = JSON.parse((await registry.executeTool('miniapp_get', { id, includeHtml: true })).text).html
  const bodyIdx = getHtml.lastIndexOf('</body>')
  const scriptIdx = getHtml.indexOf('window.__appended=1')
  assert.ok(scriptIdx > 0 && scriptIdx < bodyIdx, 'appended content placed before </body>')
  const recAfterAppend = await storage.getMiniApp(id)
  assert.equal((recAfterAppend.injectedHtml.match(/<script id="fde2e-miniapp-bridge"/g) ?? []).length, 1, 'runtime script injected once after append')
  assert.ok(recAfterAppend.injectedHtml.indexOf('window.__appended=1') < recAfterAppend.injectedHtml.indexOf('</body>'), 'appended before body end in injected html')
  // 再次 append 仍只有一份 runtime script（幂等注入）
  const app2 = await execute('miniapp_append', { id, content: '<!--again-->' })
  assert.equal(app2.json.ok, true)
  getHtml = JSON.parse((await registry.executeTool('miniapp_get', { id, includeHtml: true })).text).html
  const recAfterAppend2 = await storage.getMiniApp(id)
  assert.equal((recAfterAppend2.injectedHtml.match(/<script id="fde2e-miniapp-bridge"/g) ?? []).length, 1, 'runtime script injected once (idempotent)')

  // 2f. replace 按行范围
  const rangeRep = await execute('miniapp_replace', { id, startLine: 5, endLine: 6, new: '<h1>Replaced</h1>\n<p>two</p>' })
  assert.equal(rangeRep.outcome.ok, true, rangeRep.outcome.text)
  assert.equal(rangeRep.json.replaced, 2)
  getHtml = JSON.parse((await registry.executeTool('miniapp_get', { id, includeHtml: true })).text).html
  const arr2 = getHtml.split('\n')
  assert.ok(arr2[4].includes('<h1>Replaced</h1>'))
  assert.ok(arr2[5].includes('<p>two</p>'))
  // range 对象形式
  const rangeObj = await execute('miniapp_replace', { id, range: { start: 2, end: 2 }, new: '<head><title>R2</title></head>' })
  assert.equal(rangeObj.outcome.ok, true, rangeObj.outcome.text)
  // 越界行号 → E_VALIDATION
  const rangeBad = await execute('miniapp_replace', { id, startLine: 1, endLine: 9999, new: 'x' })
  assert.equal(rangeBad.json.error, 'E_VALIDATION', 'out of range endLine → E_VALIDATION before validation')

  // 2g. replace all
  const twice = await execute('miniapp_create', { html: HTML_EDIT.replace('alpha', 'dup').replace('</div>', ' dup</div>'), name: 'dup-app' })
  const dupId = twice.json.id
  const allRep = await execute('miniapp_replace', { id: dupId, old: 'dup', new: 'ONE', all: true })
  assert.equal(allRep.json.replaced, 2)
  const dupHtml = JSON.parse((await registry.executeTool('miniapp_get', { id: dupId, includeHtml: true })).text).html
  assert.ok(!dupHtml.includes('dup'))
  assert.equal((dupHtml.match(/ONE/g) ?? []).length, 2)

  // ---------------------------------------------------------------
  // P1-5：行范围替换不得被 readLineRange 的读上限（400 行/64KB）静默截断
  // ---------------------------------------------------------------
  {
    const lines = ['<!doctype html>', '<html>', '<body>']
    for (let i = 4; i <= 702; i += 1) {
      lines.push(`<p>line-${i}</p>`)
    }
    lines.push('</body>', '</html>')
    const bigHtml = lines.join('\n')
    const bigCreated = await execute('miniapp_create', { html: bigHtml, name: 'big-range-app' })
    assert.equal(bigCreated.outcome.ok, true, bigCreated.outcome.text)
    const bigId = bigCreated.json.id
    const bigTotal = (await execute('miniapp_read_metadata', { id: bigId })).json.lineCount
    assert.ok(bigTotal >= 702, `big file line count (got ${bigTotal})`)
    const rangeRep = await execute('miniapp_replace', { id: bigId, startLine: 1, endLine: 500, new: '<p>replacement-block</p>' })
    assert.equal(rangeRep.outcome.ok, true, rangeRep.outcome.text)
    assert.equal(rangeRep.json.ok, true, '500-line range replace succeeds')
    assert.equal(rangeRep.json.replaced, 500, 'replaced must be 500 (not truncated to 400)')
    const bigAfter = JSON.parse((await registry.executeTool('miniapp_get', { id: bigId, includeHtml: true })).text).html
    assert.ok(bigAfter.includes('replacement-block'), 'new content present')
    assert.ok(!bigAfter.includes('line-401'), 'old line 401 replaced (would survive if truncated at 400)')
    assert.ok(!bigAfter.includes('line-500'), 'old line 500 replaced')
    assert.ok(bigAfter.includes('line-501'), 'old line 501 survives')
    assert.ok(bigAfter.includes('line-702'), 'old line 702 survives')
    // 超过 MAX_REPLACE_LINES（2000）→ 明确 E_VALIDATION，不静默截断
    const lines2 = ['<!doctype html>', '<html>', '<body>']
    for (let i = 4; i <= 2100; i += 1) lines2.push(`<p>row-${i}</p>`)
    lines2.push('</body>', '</html>')
    const hugeCreated = await execute('miniapp_create', { html: lines2.join('\n'), name: 'huge-range-app' })
    const hugeId = hugeCreated.json.id
    const overRange = await execute('miniapp_replace', { id: hugeId, startLine: 1, endLine: 2001, new: 'x' })
    assert.equal(overRange.json.error, 'E_VALIDATION', 'range > MAX_REPLACE_LINES → explicit E_VALIDATION')
    assert.match(overRange.json.message, /最多替换/)
  }

  // ---------------------------------------------------------------
  // P2-1：范围中 new:'' 删除该范围行（不留空行）
  // ---------------------------------------------------------------
  {
    const delApp = await execute('miniapp_create', {
      html: '<!doctype html>\n<html>\n<body>\n<p>a</p>\n<p>b</p>\n<p>c</p>\n</body>\n</html>',
      name: 'delete-range-app',
    })
    const delId = delApp.json.id
    const beforeCount = (await execute('miniapp_read_metadata', { id: delId })).json.lineCount
    const delRes = await execute('miniapp_replace', { id: delId, startLine: 4, endLine: 4, new: '' })
    assert.equal(delRes.outcome.ok, true, delRes.outcome.text)
    assert.equal(delRes.json.replaced, 1)
    assert.equal(delRes.json.totalLines, beforeCount - 1, 'new:"" middle range removes the line (line count - 1)')
    const delHtml = JSON.parse((await registry.executeTool('miniapp_get', { id: delId, includeHtml: true })).text).html
    const delLines = delHtml.split('\n')
    assert.equal(delLines[3], '<p>b</p>', 'line after deleted range shifts into its slot (no blank line left)')
    assert.ok(!delHtml.includes('<p>a</p>'), 'deleted line gone')
  }

  console.log('OK 2: read_metadata / read_lines / replace（old+范围+all）/ insert / append（含错误码与原子性）')
}

// ===========================================================================
// 3. lint 适配器：无诊断 / 不可用 / create+update 自动返回
// ===========================================================================
{
  lintBridge.setLintRunner(async () => ({ diagnostics: [] }))
  const created = await execute('miniapp_create', { html: HTML_EDIT.replace('Hello', 'Lint OK'), name: 'lint-zero' })
  assert.deepEqual(created.json.lint, {
    available: true,
    count: 0,
    bySeverity: { error: 0, warning: 0, info: 0 },
    diagnostics: [],
  })
  const upd = await execute('miniapp_update', { id: created.json.id, name: 'lint-zero2' })
  assert.equal(upd.json.ok, true)
  assert.deepEqual(upd.json.lint, {
    available: true,
    count: 0,
    bySeverity: { error: 0, warning: 0, info: 0 },
    diagnostics: [],
  })
  // 元数据编辑后 read_metadata 也返回 lint
  const meta = await execute('miniapp_read_metadata', { id: created.json.id })
  assert.equal(meta.json.lint.count, 0)
  assert.equal(meta.json.lint.available, true)
  // 模块不可用（runner 返回 available=false）
  const unavailable = await lintBridge.summarizeLint({ diagnostics: [] }, { available: false })
  assert.deepEqual(unavailable, { available: false, count: 0, bySeverity: { error: 0, warning: 0, info: 0 }, diagnostics: [] })
  // 诊断 > 20：截断但 count 为总数
  const many = []
  for (let i = 0; i < 30; i += 1) {
    many.push({ id: `m${i}`, source: 'html', ruleId: null, severity: 'error', message: `m${i}`, location: { start: { line: 1, column: 1, offset: 0 } } })
  }
  const summary = lintBridge.summarizeLint({ diagnostics: many }, { available: true })
  assert.equal(summary.count, 30)
  assert.equal(summary.diagnostics.length, 20)
  assert.equal(summary.truncated, true)
  // 范围过滤（line 边界）
  assert.equal(lintBridge.diagnosticInLineRange(many[0], 1, 1), true)
  assert.equal(lintBridge.diagnosticInLineRange(many[0], 2, 5), false)
  // P1-3：runner 抛错 → available:false（绝不伪装成 available:true, diagnostics:[] 干净结果）
  lintBridge.setLintRunner(async () => {
    throw new Error('simulated engine failure')
  })
  const threw = await lintBridge.lintForHtml(HTML_EDIT)
  assert.equal(threw.available, false, 'throwing runner → available:false')
  assert.equal(threw.count, 0)
  assert.equal(threw.diagnostics.length, 0)
  assert.ok(
    typeof threw.error === 'string' && threw.error.includes('simulated engine failure'),
    `throwing runner error preserved (got ${JSON.stringify(threw.error)})`
  )
  // 工具层：writeResult / read_metadata 同样反映 available:false + error
  const metaThrew = await execute('miniapp_read_metadata', { id: created.json.id })
  assert.equal(metaThrew.json.lint.available, false, 'read_metadata lint available:false on throw')
  assert.ok(metaThrew.json.lint.error?.includes('simulated engine failure'))
  // runner 返回 {diagnostics, error}（部分来源失败）→ available:false 且 error 保留
  lintBridge.setLintRunner(async () => ({ diagnostics: [], error: 'biome wasm init failed' }))
  const partial = await lintBridge.lintForHtml(HTML_EDIT)
  assert.equal(partial.available, false, 'runner error → available:false')
  assert.equal(partial.error, 'biome wasm init failed', 'LintResult.error preserved in summary')
  // P2-新A：runner 返回被取代结果 {diagnostics:[], superseded:true} → 不得伪装成干净结果
  lintBridge.setLintRunner(async () => ({ diagnostics: [], superseded: true }))
  const superseded = await lintBridge.lintForHtml(HTML_EDIT)
  assert.equal(superseded.available, false, 'superseded lint → available:false')
  assert.equal(superseded.error, 'LINT_SUPERSEDED', 'superseded error preserved')
  // 恢复
  lintBridge.setLintRunner(async () => ({ diagnostics: [] }))
  console.log('OK 3: lint 自动返回形状（0 诊断/不可用/截断/范围过滤/runner throw→available:false/superseded→available:false）')
}

// ===========================================================================
// 4. miniapp_screenshot 工具错误码 + withToolImages
// ===========================================================================
{
  host.setActiveMiniAppSession(null)
  const noInstance = await execute('miniapp_screenshot', {})
  assert.equal(noInstance.outcome.ok, false, 'screenshot without instance is error')
  assert.equal(noInstance.json.error, 'HTML_APP_UNAVAILABLE')
  const unknownInstance = await execute('miniapp_screenshot', { instanceId: 'nope::app' })
  assert.equal(unknownInstance.outcome.ok, false)
  assert.equal(unknownInstance.json.error, 'TARGET_NOT_FOUND', 'unknown instanceId → TARGET_NOT_FOUND')
  // UUID 形状且未知 → 同样 TARGET_NOT_FOUND
  const unknownUuid = await execute('miniapp_screenshot', { instanceId: '00000000-0000-4000-8000-000000000000' })
  assert.equal(unknownUuid.outcome.ok, false)
  assert.equal(unknownUuid.json.error, 'TARGET_NOT_FOUND', 'unknown UUID → TARGET_NOT_FOUND')

  // withToolImages → executeTool outcome.images
  const { withToolImages } = registry
  registry.registerTool({
    name: 'probe_image_tool',
    description: 'probe image tool',
    inputSchema: { type: 'object', properties: {} },
    source: 'custom',
    execute: () => withToolImages({ ok: true, width: 10, height: 20, bytes: 3 }, [{ mediaType: 'image/png', dataBase64: 'QUJD' }]),
  })
  const out = await registry.executeTool('probe_image_tool', {})
  assert.equal(out.ok, true)
  assert.equal(out.images?.length, 1)
  assert.equal(out.images[0].mediaType, 'image/png')
  assert.equal(out.images[0].dataBase64, 'QUJD')
  assert.ok(!out.text.includes('QUJD'), 'base64 not in model text')
  assert.ok(out.text.includes('"width":10'))
  registry.unregisterTool('probe_image_tool')
  console.log('OK 4: miniapp_screenshot 无实例错误码 + images 附加（text 不含 base64）')
}

// ===========================================================================
// 5. iframe 白名单：新增 miniapp_* 对 iframe 不可见 / FORBIDDEN
// ===========================================================================
{
  const names = registry.getRegisteredTools().map((t) => t.name)
  for (const expected of [
    'miniapp_read_metadata',
    'miniapp_read_lines',
    'miniapp_replace',
    'miniapp_insert',
    'miniapp_append',
    'miniapp_screenshot',
    'miniapp_suspend',
    'miniapp_resume',
  ]) {
    assert.ok(names.includes(expected), `missing tool ${expected}`)
  }
  const summaries = registry.getToolSummaries({ forIframe: true, appId: 'html-any' })
  assert.ok(summaries.every((t) => t.source === 'html' || t.source === 'app'), 'iframe only sees html/app tools')
  for (const tool of ['miniapp_read_metadata', 'miniapp_read_lines', 'miniapp_replace', 'miniapp_insert', 'miniapp_append', 'miniapp_screenshot', 'miniapp_set_icon', 'miniapp_generate_icon', 'miniapp_suspend', 'miniapp_resume']) {
    assert.ok(!summaries.some((t) => t.name === tool), `${tool} hidden from iframe listTools`)
    const outcome = await registry.executeTool(tool, { id: 'x', instanceId: 'x' }, { iframe: true, instanceId: 'i' })
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error, 'FORBIDDEN', `${tool} rejected for iframe`)
  }
  // AI 路径不受白名单限制（miniapp_read_metadata 不至于 FORBIDDEN）
  const ai = await registry.executeTool('miniapp_read_metadata', { id: 'missing-app-id' })
  assert.notEqual(ai.error, 'FORBIDDEN')
  console.log('OK 5: 新增 miniapp_* 工具 iframe 不可见/不可调（FORBIDDEN），AI 可调')
}

// ===========================================================================
// 6. 静态/UI/i18n 检查（移动端 shell testid、保活 layer、i18n 同步、工具清单）
// ===========================================================================
{
  const panel = readFileSync(path.join(root, 'src/components/miniapp/MiniAppPanel.tsx'), 'utf8')
  const frameHostSrc = readFileSync(path.join(root, 'src/services/miniapp/frameHost.ts'), 'utf8')
  const store = readFileSync(path.join(root, 'src/services/chat/store.ts'), 'utf8')
  const managerTools = readFileSync(path.join(root, 'src/services/miniapp/managerTools.ts'), 'utf8')
  for (const id of [
    'miniapp-back-to-chat',
    'miniapp-panel-session-switch',
    'miniapp-session-picker',
    'miniapp-session-picker-item',
    'miniapp-session-picker-all',
    'miniapp-instance-tab',
    'miniapp-open-list',
    'miniapp-dock-desktop',
    'miniapp-open-desktop',
    'miniapp-instance',
  ]) {
    assert.ok(panel.includes(`"${id}"`), `MiniAppPanel missing data-testid ${id}`)
  }
  assert.ok(panel.includes('createPortal'), 'session picker/overlay use portal (outside overflow-hidden panel)')
  assert.ok(panel.includes('state.focusedInstanceId'), 'panel subscribes to reactive focusedInstanceId (miniapp_run activation selects tab)')
  assert.ok(panel.includes('setSelectedInstanceId(focusedInstanceId)'), 'panel selects the externally focused tab')
  const registrySrcStatic = readFileSync(path.join(root, 'src/services/webmcp/registry.ts'), 'utf8')
  assert.ok(!registrySrcStatic.includes('defaultIframeCallable') && !registrySrcStatic.includes('inferIframeCallable'), 'registry iframe callable single source')
  const hostSrcStatic = readFileSync(path.join(root, 'src/services/miniapp/host.ts'), 'utf8')
  assert.ok(hostSrcStatic.includes('activateMiniAppSessionPanel') && hostSrcStatic.includes('setMiniAppPanelOpen(true)') && hostSrcStatic.includes('selectSession('), 'activation API opens panel + selects target session')
  assert.ok(managerTools.includes('activateMiniAppSessionPanel(result.instanceId, result.sessionId)'), 'miniapp_run calls activation after successful run')
  assert.ok(frameHostSrc.includes("data-testid', 'miniapp-frame-layer'"), 'module-level frame layer testid')
  assert.ok(frameHostSrc.includes('display = \'none\'') || frameHostSrc.includes("display = 'none'"), 'stash hides via display:none (no unload)')
  assert.ok(frameHostSrc.includes('compW') && frameHostSrc.includes('scale('), 'DPR compensation present')
  // data: 引导页装载（规避 Chromium 159/160 OOPIF 设备模拟 DPR 回归 crbug 590532657）+ srcdoc 兜底
  assert.ok(frameHostSrc.includes('frame-host:boot') && frameHostSrc.includes('frame-host:mount'), 'data: bootstrap protocol present')
  assert.ok(frameHostSrc.includes('allow-scripts allow-same-origin') && frameHostSrc.includes("USER_SANDBOX = 'allow-scripts'"), 'bootstrap sandbox downgrade constants present')
  assert.ok(frameHostSrc.includes('fallbackToSrcdoc'), 'srcdoc CSP fallback present')
  // 补偿算式纯函数：正常（env==槽位）comp=1；回退 OOPIF（env=槽位/dpr）comp=dpr
  const { frameCompFor } = frameHost
  assert.deepEqual(frameCompFor(390, 747, 390, 747), { compW: 1, compH: 1 }, 'normal data: path needs no compensation')
  assert.deepEqual(frameCompFor(390, 747, 260, 498), { compW: 1.5, compH: 1.5 }, 'srcdoc fallback OOPIF DPR1.5 compensation = 1.5')
  assert.deepEqual(frameCompFor(479, 751, 239.5, 375.5), { compW: 2, compH: 2 }, 'srcdoc fallback desktop DPR2 compensation = 2')
  assert.deepEqual(frameCompFor(0, 0, 390, 747), { compW: 1, compH: 1 }, 'invalid rect → no compensation')
  // 引导页 HTML：含 boot/mount 协议与 token 校验，不含用户 HTML/srcdoc 内联
  const bootHtml = frameHost.buildFrameBootstrapHtml('tok-probe-1')
  assert.ok(bootHtml.includes('fde2e:frame-host:boot') && bootHtml.includes('fde2e:frame-host:mount'), 'bootstrap html speaks boot/mount protocol')
  assert.ok(bootHtml.includes('tok-probe-1') && bootHtml.includes('document.write'), 'bootstrap html validates token and writes mounted html')
  assert.ok(!bootHtml.includes('<iframe'), 'bootstrap html has no nested iframe')
  assert.ok(frameHost.frameBootstrapDataUrl('tok-probe-1').startsWith('data:text/html;charset=utf-8,'), 'bootstrap data url prefix')
  // 系统提示词含类手机窗口/竖屏/env 说明
  assert.ok(store.includes('miniapp_suspend') && store.includes('miniapp_resume'), 'miniAppSystemContext mentions suspend/resume tools')
  assert.ok(store.includes('该实例已挂起（suspended）'), 'miniAppSystemContext marks suspended instances as non-operable (P2-1)')
  assert.ok(store.includes("instance.status === 'suspended'") || store.includes("suspendedCount"), 'miniAppSystemContext handles suspended status explicitly')
  assert.ok(store.includes('类手机窗口'), 'miniAppSystemContext mentions phone-like viewport')
  assert.ok(store.includes('FDE2E_HOST.env'), 'miniAppSystemContext mentions FDE2E_HOST.env')
  assert.ok(store.includes('竖屏'), 'miniAppSystemContext mentions portrait adaptation')
  // 工具描述含 env/竖屏说明
  const createDesc = managerTools.slice(managerTools.indexOf("miniapp_create"), managerTools.indexOf("miniapp_update"))
  assert.ok(managerTools.includes('类手机窗口') && managerTools.includes('竖屏') && managerTools.includes('FDE2E_HOST.env'), 'miniapp tool descriptions state viewport env')
  assert.ok(managerTools.includes('ENV_NOTE'), 'shared ENV_NOTE present')
  assert.ok(createDesc.length > 0, 'createDesc slice non-empty')
  // i18n zh/en keys 同步 + 新键存在
  const zh = readFileSync(path.join(root, 'src/i18n/zh.ts'), 'utf8')
  const en = readFileSync(path.join(root, 'src/i18n/en.ts'), 'utf8')
  const zhKeys = [...zh.matchAll(/^\s{2}([A-Za-z0-9_]+):/gm)].map((m) => m[1])
  const enKeys = [...en.matchAll(/^\s{2}([A-Za-z0-9_]+):/gm)].map((m) => m[1])
  assert.deepEqual(enKeys, zhKeys, 'zh/en i18n keys in sync')
  for (const key of ['miniAppBackToChat', 'miniAppSessionSwitch', 'miniAppSessionListTitle', 'toolStepScreenshotAlt']) {
    assert.ok(zh.includes(key) && en.includes(key), `i18n key ${key} present in zh+en`)
  }
  // 工具名清单含新增工具
  for (const name of ['miniapp_read_metadata', 'miniapp_read_lines', 'miniapp_replace', 'miniapp_insert', 'miniapp_append', 'miniapp_screenshot', 'miniapp_set_icon', 'miniapp_generate_icon', 'miniapp_suspend', 'miniapp_resume']) {
    assert.ok(manager.MINIAPP_MANAGER_TOOL_NAMES.includes(name), `MINIAPP_MANAGER_TOOL_NAMES missing ${name}`)
  }
  assert.equal(manager.MINIAPP_MANAGER_TOOL_NAMES.length, 18, 'MINIAPP_MANAGER_TOOL_NAMES = 18 (14 + suspend/resume + set_icon/generate_icon)')
  // 挂起槽位 testid / CSS 静态断言
  for (const id of ['miniapp-suspended', 'miniapp-resume-button', 'miniapp-tab-suspended-dot', 'miniapp-suspend-button', 'miniapp-tab-suspend', 'miniapp-split-suspend']) {
    assert.ok(panel.includes(`"${id}"`), `MiniAppPanel missing suspended testid ${id}`)
  }
  assert.ok(panel.includes('resumeMiniAppInstance('), 'resume button calls resumeMiniAppInstance')
  assert.ok(panel.includes('suspendMiniAppInstance('), 'suspend button calls suspendMiniAppInstance (Owner UI 挂起入口)')
  assert.ok(panel.includes("t('miniAppSuspend')"), 'suspend button uses i18n miniAppSuspend')
  assert.ok(panel.includes('IconPauseOutline16'), 'suspend button uses pause icon')
  const panelCssStatic = readFileSync(path.join(root, 'src/components/miniapp/MiniAppPanel.module.css'), 'utf8')
  assert.ok(panelCssStatic.includes('filter: grayscale(1) blur(6px)'), 'suspended shot CSS greyscale + blur')
  assert.ok(panel.includes("t('miniAppResume')"), 'resume button uses i18n miniAppResume')
  for (const key of ['miniAppResume', 'miniAppSuspend', 'miniAppSuspendHint', 'sessionBackgroundCloseConfirm', 'sessionBackgroundCloseConfirmHint', 'miniAppDebugToolSuspended']) {
    assert.ok(zh.includes(`${key}:`) && en.includes(`${key}:`), `i18n key ${key} present in zh+en`)
  }
  // Owner 2026-12-31 三条状态修复：挂起中/启动中文案 + 恢复用播放三角（非喇叭）
  const iconsSrc = readFileSync(path.join(root, 'src/components/base/icons.tsx'), 'utf8')
  assert.ok(iconsSrc.includes('export const IconPlayOutline16'), 'icons.tsx exports IconPlayOutline16 (play triangle)')
  const iconsPlayBlock = iconsSrc.slice(
    iconsSrc.indexOf('export const IconPlayOutline16'),
    iconsSrc.indexOf('export const IconPlayMediaOutline16')
  )
  assert.ok(iconsPlayBlock.includes('data-icon="play"') && iconsPlayBlock.includes('currentColor'), 'IconPlayOutline16 is monochrome 16px play triangle with data-icon=play')
  assert.ok(!panel.includes('IconPlayMediaOutline16'), 'MiniAppPanel no longer uses speaker IconPlayMediaOutline16')
  assert.ok(panel.includes('IconPlayOutline16'), 'MiniAppPanel uses IconPlayOutline16')
  const resumeBlock = panel.slice(
    panel.indexOf('data-testid="miniapp-resume-button"'),
    panel.indexOf('</button>', panel.indexOf('data-testid="miniapp-resume-button"'))
  )
  assert.ok(resumeBlock.includes('IconPlayOutline16') && !resumeBlock.includes('IconPlayMediaOutline16'), 'resume button renders IconPlayOutline16 (not speaker)')
  for (const id of ['miniapp-suspending', 'miniapp-starting']) {
    assert.ok(panel.includes(`"${id}"`), `MiniAppPanel missing state testid ${id}`)
  }
  assert.ok(panel.includes("t('miniAppSuspending')"), 'panel renders i18n miniAppSuspending')
  assert.ok(panel.includes("t('miniAppStarting')"), 'panel renders i18n miniAppStarting')
  assert.ok(panel.includes('aria-busy'), 'panel busy buttons expose aria-busy')
  const desktopSrc = readFileSync(path.join(root, 'src/components/miniapp/MiniAppDesktop.tsx'), 'utf8')
  assert.ok(desktopSrc.includes("t('miniAppStarting')"), 'desktop preset/run busy shows miniAppStarting')
  assert.ok(desktopSrc.includes('aria-busy={runningId === app.id'), 'desktop run button sets aria-busy')
  assert.ok(desktopSrc.includes('aria-busy={busy'), 'desktop preset button sets aria-busy')
  for (const key of ['miniAppSuspending', 'miniAppStarting']) {
    assert.ok(zh.includes(`${key}:`) && en.includes(`${key}:`), `i18n state key ${key} present in zh+en`)
  }
  assert.ok(zh.includes("miniAppSuspending: '挂起中…'") && en.includes("miniAppSuspending: 'Suspending…'"), 'miniAppSuspending zh/en copy')
  assert.ok(zh.includes("miniAppStarting: '启动中…'") && en.includes("miniAppStarting: 'Starting…'"), 'miniAppStarting zh/en copy')
  // tool_result 多模态：reply.ts 输出 image block；store 写入 resultImages
  const reply = readFileSync(path.join(root, 'src/services/chat/reply.ts'), 'utf8')
  assert.ok(reply.includes('toolResultContent') && reply.includes("type: 'image'"), 'reply.ts supports image block tool_result')
  const contextSrc = readFileSync(path.join(root, 'src/services/chat/context.ts'), 'utf8')
  assert.ok(contextSrc.includes('IMAGE_FIXED_TOKENS'), 'context trims images with fixed token cost')
  const viewSrc = readFileSync(path.join(root, 'src/services/chat/view.ts'), 'utf8')
  assert.ok(viewSrc.includes('resultImages'), 'view.ts exposes resultImages on ToolStep')
  const replyArea = readFileSync(path.join(root, 'src/components/messages/ReplyArea.tsx'), 'utf8')
  assert.ok(replyArea.includes('tool-step-image') && replyArea.includes('data:${image.mediaType}'), 'ReplyArea renders screenshot thumbnails')
  assert.ok(replyArea.includes('tool-step-images'), 'ReplyArea thumbnails testid')
  console.log('OK 6: 移动端 shell testid / 保活 layer / 系统提示词与工具描述 / i18n / tool_result image 静态检查')
}

// ===========================================================================
// 7. 编辑重载窗口：文档生命周期状态机（纯函数）+ 编辑工具等待就绪 + 无 DOM 不阻塞
// ===========================================================================
{
  // 7a. 纯状态机：initial → load → ready；reload 进入 reloading；load 前 ready 记 earlyReady；
  //     load 后解锁；load 后 settle 兜底；旧文档迟到 ready 不会解锁新文档
  let st = frameHost.initialFrameLifecycle()
  assert.equal(st.generation, 1)
  assert.equal(st.ready, false, 'initial not ready before load')
  st = frameHost.applyFrameReadyMessage(st)
  assert.equal(st.ready, false, 'ready before load is not accepted')
  assert.equal(st.earlyReady, true, 'early ready noted')
  st = frameHost.applyFrameLoad(st)
  assert.equal(st.ready, true, 'load + earlyReady unlocks')
  assert.equal(st.loadedGeneration, 1)
  // reload：ready 重置；旧文档迟到 ready（load 前）只记 earlyReady 不立即解锁
  st = frameHost.beginFrameReload(st)
  assert.equal(st.generation, 2)
  assert.equal(st.ready, false, 'reloading → not ready')
  assert.equal(st.earlyReady, false)
  const staleReady = frameHost.applyFrameReadyMessage(st)
  assert.equal(staleReady.ready, false, 'ready before new load must not unlock')
  assert.equal(staleReady.earlyReady, true)
  const afterLoad = frameHost.applyFrameLoad(staleReady)
  assert.equal(afterLoad.ready, true, 'new doc load + ready unlocks')
  // 无 ready 的新文档：load 后 settle 兜底
  const reload2 = frameHost.settleFrameReady(frameHost.applyFrameLoad(frameHost.beginFrameReload(afterLoad)))
  assert.equal(reload2.generation, 3)
  assert.equal(reload2.ready, true, 'settle after load unlocks')
  // settle 在 load 前无效
  const beforeLoad = frameHost.settleFrameReady(frameHost.beginFrameReload(reload2))
  assert.equal(beforeLoad.ready, false, 'settle before load does nothing')
  // 重复 load 幂等
  const sameLoad = frameHost.applyFrameLoad(afterLoad)
  assert.equal(sameLoad, afterLoad, 'duplicate load is a no-op')

  // 7b. 运行时 announcement 携带 docId（每次文档唯一）
  assert.ok(runtime.MINIAPP_RUNTIME_SOURCE.includes('DOC_ID'), 'runtime has per-document DOC_ID')
  const ann = bridge.parseAnnouncement({ type: 'fde2e:miniapp:ready', version: runtime.MINIAPP_RUNTIME_VERSION, title: 't', actions: [], state: null, docId: 'doc-abc' })
  assert.equal(ann?.docId, 'doc-abc', 'parseAnnouncement keeps docId')
  const annNoDoc = bridge.parseAnnouncement({ type: 'fde2e:miniapp:ready', version: runtime.MINIAPP_RUNTIME_VERSION, title: 't', actions: [], state: null })
  assert.equal(annNoDoc?.docId, undefined, 'docId optional (older pages/runtime)')
  const annBadDoc = bridge.parseAnnouncement({ type: 'fde2e:miniapp:ready', version: runtime.MINIAPP_RUNTIME_VERSION, title: 't', actions: [], state: null, docId: 'x'.repeat(200) })
  assert.equal(annBadDoc?.docId, undefined, 'overlong docId dropped')

  // 7c. waitForInstanceReady 无 DOM/无 frameHost 记录（Node 探针）：立即 resolve 不阻塞
  //     先创建一个运行实例并 attach 假 frame（无 frameHost 记录 → 视为 ready）
  const chat = chatStore.useChatStore
  await chatStore.initChat()
  chatStore.useChatStore.setState({
    ready: true,
    sessions: [{ id: 'reload-session', title: 'reload', createdAt: Date.now(), updatedAt: Date.now() }],
  })
  host.setActiveMiniAppSession('reload-session')
  const probeRecord = {
    id: 'reload-probe',
    name: 'reload-probe',
    html: '<html><body><p>hi</p></body></html>',
    injectedHtml: '<html><body><p>hi</p></body></html>',
    originalHash: 'h',
    injectedHash: 'h',
    runtimeVersion: runtime.MINIAPP_RUNTIME_VERSION,
    originalBytes: 1,
    createdAt: 0,
    updatedAt: 0,
  }
  const runReload = await host.runMiniAppInSession('reload-probe', 'reload-session', { record: probeRecord })
  assert.equal(runReload.ok, true, JSON.stringify(runReload))
  const fakeFrame = { posted: [], postMessage(msg) { fakeFrame.posted.push(msg) } }
  host.attachMiniAppFrame(runReload.instanceId, { contentWindow: fakeFrame })
  host.markMiniAppLoaded(runReload.instanceId)
  assert.equal(host.isInstanceReady(runReload.instanceId), true, 'no frameHost entry → ready (Node probe)')
  const tReady = Date.now()
  await host.waitForInstanceReady(runReload.instanceId, 1000)
  assert.ok(Date.now() - tReady < 100, 'waitForInstanceReady resolves immediately without DOM frame host')
  // 请求工具仍走同步路径（立即 postMessage，既有探针时序不变）
  // attach 时会先 post fde2e:miniapp:identity 身份消息；这里只看工具请求
  const toolP = host.requestMiniAppTool('html_snapshot', {}, { instanceId: runReload.instanceId })
  const toolMsgs = fakeFrame.posted.filter((m) => m.type === 'fde2e:miniapp:tool')
  assert.equal(toolMsgs.length, 1, 'ready instance posts tool synchronously')
  assert.ok(fakeFrame.posted.some((m) => m.type === 'fde2e:miniapp:identity' && m.instanceId === runReload.instanceId), 'identity message posted on attach')
  const req = toolMsgs[0]
  chatStore.useChatStore.setState({})
  // 回结果收尾（避免 6s 超时挂起）
  hostWindow.dispatchEvent({ type: 'message', source: fakeFrame, data: { type: 'fde2e:miniapp:result', requestId: req.requestId, ok: true, result: { title: 'x' } } })
  await toolP
  // 错误路径：未知实例 → HTML_APP_UNAVAILABLE；已停止实例 → HTML_APP_UNAVAILABLE（校验 BridgeError.code）
  const unknownErr = await host.waitForInstanceReady('no-such-instance', 100).then(
    () => null,
    (error) => error
  )
  assert.equal(unknownErr?.code, 'HTML_APP_UNAVAILABLE', `unknown instance rejects HTML_APP_UNAVAILABLE: ${unknownErr?.code}`)
  host.stopMiniAppInstance(runReload.instanceId)
  const stoppedErr = await host.waitForInstanceReady(runReload.instanceId, 100).then(
    () => null,
    (error) => error
  )
  assert.equal(stoppedErr?.code, 'HTML_APP_UNAVAILABLE', 'stopped instance rejects HTML_APP_UNAVAILABLE')

  // 7d. 编辑工具：写入后立即调用 html_* 不超时（Node 探针无 DOM → waitForAppInstancesReady 立即返回，工具照常成功）
  lintBridge.setLintRunner(async () => ({ diagnostics: [] }))
  const editCreated = await execute('miniapp_create', { html: HTML_EDIT.replace('Hello', 'Reload'), name: 'reload-app' })
  assert.equal(editCreated.json.ok, true, editCreated.outcome.text)
  const editId = editCreated.json.id
  const editIns = await execute('miniapp_insert', { id: editId, startLine: 2, content: '<!-- r -->' })
  assert.equal(editIns.json.ok, true, editIns.outcome.text)
  // 写入返回内已等待 ready（Node 下为 no-op）；随后 requestMiniAppTool 等路径可用
  assert.equal(typeof host.waitForAppInstancesReady, 'function', 'host exports waitForAppInstancesReady')
  const readyCount = await host.waitForAppInstancesReady(editId, 50)
  assert.equal(readyCount, 0, 'no running instance for app → 0 (no block)')
  // 停止所有探针实例（清理）
  host.stopAllMiniApps()
  host.setActiveMiniAppSession(null)
  console.log('OK 7: 编辑重载等待（frameHost 生命周期状态机 + docId + waitForInstanceReady + 编辑工具写入后等待）')
}

// ===========================================================================
// 8. Owner 2026-12-31：截屏时临时显示被隐藏的实例（frameHost 临时展示状态机 + 截图流程）
// ====================================================================
{
  // 8a. 纯函数：截屏临时展示矩形（上次槽位 > 运行 env > 默认 390×844；放在视口 (0,0)）
  const { resolveScreenshotTempRect, SCREENSHOT_DEFAULT_VIEWPORT } = frameHost
  assert.deepEqual(
    resolveScreenshotTempRect(null, null),
    { left: 0, top: 0, width: 390, height: 844 },
    'no history → default phone portrait viewport'
  )
  assert.equal(SCREENSHOT_DEFAULT_VIEWPORT.width, 390)
  assert.equal(SCREENSHOT_DEFAULT_VIEWPORT.height, 844)
  assert.deepEqual(
    resolveScreenshotTempRect({ width: 480, height: 900 }, { width: 300, height: 600 }),
    { left: 0, top: 0, width: 480, height: 900 },
    'last shown slot rect takes precedence over env'
  )
  assert.deepEqual(
    resolveScreenshotTempRect(null, { width: 300, height: 600 }),
    { left: 0, top: 0, width: 300, height: 600 },
    'env used when no last shown rect'
  )
  assert.deepEqual(
    resolveScreenshotTempRect({ width: 0, height: 0 }, { width: 1, height: 1 }),
    { left: 0, top: 0, width: 390, height: 844 },
    'invalid sizes fall back to default'
  )

  // 8b. 最小 fake DOM：真实走 frameHost.ensureInstanceFrame / syncFrameLayer / attachMiniAppSlot /
  //     beginInstanceTempShow / requestMiniAppScreenshot（隐藏→临时显示→恢复）
  const prevDocument = globalThis.document
  const prevWindow = globalThis.window
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancelRaf = globalThis.cancelAnimationFrame
  class FakeEl {
    constructor(tag, doc) {
      this.tagName = String(tag).toUpperCase()
      this.ownerDocument = doc
      this.children = []
      this.parentElement = null
      this.attrs = {}
      this.style = { cssText: '', display: '', left: '', top: '', width: '', height: '', opacity: '', pointerEvents: '', transform: '' }
      this.listeners = new Map()
      this.isConnected = false
      this._rect = null
      this.contentWindow = null
    }
    setAttribute(name, value) {
      this.attrs[name] = String(value)
      if (name === 'style') this.style.cssText = String(value)
    }
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null }
    removeAttribute(name) { delete this.attrs[name] }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? []
      list.push(fn)
      this.listeners.set(type, list)
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type) ?? []
      this.listeners.set(type, list.filter((x) => x !== fn))
    }
    dispatch(type, event = {}) {
      for (const fn of this.listeners.get(type) ?? []) fn(event)
    }
    appendChild(child) {
      if (child.parentElement) child.parentElement.removeChild(child)
      child.parentElement = this
      this.children.push(child)
      const connect = (node, value) => {
        node.isConnected = value
        for (const c of node.children) connect(c, value)
      }
      connect(child, this.isConnected)
      return child
    }
    removeChild(child) {
      this.children = this.children.filter((c) => c !== child)
      child.parentElement = null
      const disconnect = (node) => {
        node.isConnected = false
        for (const c of node.children) disconnect(c)
      }
      disconnect(child)
    }
    remove() {
      if (this.parentElement) this.parentElement.removeChild(this)
      else this.isConnected = false
    }
    querySelector(sel) {
      const want = String(sel).toUpperCase()
      for (const child of this.children) {
        if (child.tagName === want) return child
        const nested = child.querySelector(sel)
        if (nested) return nested
      }
      return null
    }
    setRect(rect) {
      this._rect = rect
      return this
    }
    getBoundingClientRect() {
      if (!this._rect || !this.isConnected) return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }
      const r = this._rect
      return { ...r, right: r.left + r.width, bottom: r.top + r.height }
    }
  }
  const doc = {
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    body: null,
    createElement(tag) {
      const el = new FakeEl(tag, doc)
      if (String(tag).toLowerCase() === 'iframe') {
        const posted = []
        el.posted = posted
        el.contentWindow = { posted, postMessage(msg) { posted.push(msg) } }
      }
      return el
    },
    getElementById(id) {
      const find = (node) => {
        if (node.attrs && node.attrs.id === id) return node
        for (const c of node.children ?? []) {
          const found = find(c)
          if (found) return found
        }
        return null
      }
      return doc.body ? find(doc.body) : null
    },
  }
  doc.body = new FakeEl('body', doc)
  doc.body.isConnected = true
  const winListeners = new Map()
  const fakeWindow = {
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener(type, fn) {
      const list = winListeners.get(type) ?? []
      list.push(fn)
      winListeners.set(type, list)
    },
    removeEventListener(type, fn) {
      winListeners.set(type, (winListeners.get(type) ?? []).filter((x) => x !== fn))
    },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    visualViewport: { addEventListener() {}, removeEventListener() {} },
  }
  globalThis.document = doc
  globalThis.window = fakeWindow
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0)
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
  try {
    const shootSession = 'shot-session'
    chatStore.useChatStore.setState({
      ready: true,
      sessions: [
        ...chat.getState().sessions.filter((item) => item.id !== shootSession),
        { id: shootSession, title: 'shot', createdAt: Date.now(), updatedAt: Date.now() },
      ],
      activeId: shootSession,
      sessionCache: { ...chat.getState().sessionCache, [shootSession]: { id: shootSession, title: 'shot', createdAt: Date.now(), updatedAt: Date.now(), messages: [], rootMessageId: null } },
    })
    chatStore.useChatStore.setState({})
    host.setActiveMiniAppSession(shootSession)
    const shotRecord = {
      id: 'shot-probe',
      name: 'shot-probe',
      html: '<!doctype html><html><body><p>shot</p></body></html>',
      injectedHtml: '<!doctype html><html><body><p>shot</p></body></html>',
      originalHash: 'h',
      injectedHash: 'h',
      runtimeVersion: runtime.MINIAPP_RUNTIME_VERSION,
      originalBytes: 1,
      createdAt: 0,
      updatedAt: 0,
    }
    const shotRun = await host.runMiniAppInSession('shot-probe', shootSession, { record: shotRecord })
    assert.equal(shotRun.ok, true, JSON.stringify(shotRun))
    const instanceId = shotRun.instanceId
    // 模拟 bootstrap 引导：boot → mount → load → ready，使 frameHost 实例进入已就绪
    const iframe = frameHost.getInstanceFrame(instanceId)
    assert.ok(iframe, 'frameHost created iframe in fake DOM')
    const decodeSrc = decodeURIComponent(String(iframe.getAttribute('src') || ''))
    const tokenMatch = decodeSrc.match(/"b-[^"]+"/)
    assert.ok(tokenMatch, 'bootstrap data URL contains boot token')
    const bootToken = JSON.parse(tokenMatch[0])
    const frameListenerForMessage = () => {
      // frameHost 的 window message 监听在 bindGlobalListeners 时挂到当时 fakeWindow
      for (const fn of winListeners.get('message') ?? []) {
        fn({ source: iframe.contentWindow, data: { type: 'fde2e:frame-host:boot', token: bootToken } })
      }
    }
    frameListenerForMessage()
    assert.equal(iframe.getAttribute('sandbox'), 'allow-scripts', 'bootstrap downgrades sandbox to allow-scripts')
    iframe.dispatch('load', {})
    frameHost.markInstanceFrameReadyMessage(instanceId, 'doc-shot-1')
    host.attachMiniAppFrame(instanceId, iframe)
    host.markMiniAppLoaded(instanceId)
    assert.equal(host.isInstanceReady(instanceId), true, 'fake DOM instance ready')

    const snapEntry = () => host.getFrameHostSnapshot().entries.find((e) => e.instanceId === instanceId)
    const holder = () => iframe.parentElement
    const sendShotResult = async (requestId, ok = true) => {
      hostWindow.dispatchEvent({
        type: 'message',
        source: iframe.contentWindow,
        data: ok
          ? { type: 'fde2e:miniapp:screenshot-result', requestId, ok: true, dataUrl: 'data:image/png;base64,AAAA', width: 400, height: 700, bytes: 3 }
          : { type: 'fde2e:miniapp:screenshot-result', requestId, ok: false, error: 'SCREENSHOT_FAILED' },
      })
    }
    const nextScreenshotRequest = async () => {
      for (let i = 0; i < 100; i += 1) {
        const req = iframe.posted.find((m) => m.type === 'fde2e:miniapp:screenshot')
        if (req) return req
        await new Promise((r) => setTimeout(r, 25))
      }
      return null
    }

    // (1) 无槽位（面板关闭 / 切会话 / 返回会话）：实例 stashed 隐藏；截图期间临时显示，完成后恢复
    assert.equal(snapEntry().stashed, true, 'stashed without slot')
    assert.equal(snapEntry().visible, false)
    assert.equal(holder().style.display, 'none')
    iframe.posted.length = 0
    let pendingShot = host.requestMiniAppScreenshot({ instanceId })
    let req = await nextScreenshotRequest()
    assert.ok(req, 'screenshot request posted while hidden')
    assert.equal(snapEntry().tempVisible, true, 'hidden instance temporarily shown during screenshot')
    assert.equal(snapEntry().visible, true, 'holder rendered during temp show')
    assert.equal(holder().style.display, 'block', 'temp show makes holder displayed')
    assert.equal(holder().getAttribute('data-temp-show'), '1', 'temp show marker set')
    assert.equal(snapEntry().stashed, true, 'slot binding remains stashed (not re-bound)')
    assert.equal(holder().style.opacity, '0.01', 'temp show suppressed flicker via opacity')
    assert.equal(holder().style.pointerEvents, 'none', 'temp show does not intercept pointer')
    assert.equal(holder().style.width, '390px', 'default temp width 390 (no history)')
    assert.equal(holder().style.height, '844px', 'default temp height 844 (no history)')
    assert.equal(host.getFrameHostSnapshot().layerVisible, true, 'frame layer visible during temp show')
    await sendShotResult(req.requestId)
    const shotOk = await pendingShot
    assert.equal(shotOk.instanceId, instanceId, 'screenshot resolves with instance result')
    assert.ok(shotOk.dataUrl.startsWith('data:image/png;base64,'), 'screenshot returns PNG dataURL')
    assert.equal(snapEntry().tempVisible, false, 'temp show restored after screenshot')
    assert.equal(snapEntry().stashed, true, 'instance back to stashed after screenshot')
    assert.equal(holder().getAttribute('data-temp-show'), null, 'temp show marker cleared')
    assert.equal(holder().style.display, 'none', 'holder hidden again after screenshot')
    assert.equal(holder().style.opacity, '', 'opacity restored')
    assert.equal(holder().style.pointerEvents, '', 'pointer-events restored')
    assert.equal(host.getFrameHostSnapshot().layerVisible, false, 'layer hidden again when nothing visible')

    // (2) 槽位曾可见（记录 lastShownRect）后隐藏：截图临时展示复用上次槽位尺寸
    const slot = doc.createElement('div')
    slot.isConnected = true
    slot.setRect({ left: 120, top: 40, width: 400, height: 700 })
    frameHost.attachMiniAppSlot(instanceId, slot)
    assert.equal(snapEntry().visible, true, 'slot visible')
    frameHost.syncFrameLayer()
    assert.equal(holder().style.width, '400px')
    frameHost.attachMiniAppSlot(instanceId, null)
    assert.equal(snapEntry().stashed, true, 'slot detached → stashed')
    iframe.posted.length = 0
    pendingShot = host.requestMiniAppScreenshot({ instanceId })
    req = await nextScreenshotRequest()
    assert.ok(req, 'screenshot request posted for previously-shown instance')
    assert.equal(snapEntry().tempVisible, true)
    assert.equal(holder().style.width, '400px', 'temp show reuses last shown slot width')
    assert.equal(holder().style.height, '700px', 'temp show reuses last shown slot height')
    assert.equal(holder().style.left, '0px', 'temp show positioned in viewport (0,0)')
    await sendShotResult(req.requestId, false)
    const shotFail = await pendingShot.then(() => null, (error) => error)
    assert.equal(shotFail?.code, 'HTML_APP_ERROR', 'failed screenshot rejects')
    assert.equal(snapEntry().tempVisible, false, 'failure still restores hidden state')
    assert.equal(holder().style.display, 'none', 'holder hidden again after failed screenshot')

    // (3) 本来可见的实例：截图不改可见状态、不打临时展示标记
    frameHost.attachMiniAppSlot(instanceId, slot)
    frameHost.syncFrameLayer()
    const beforeVisible = holder().style.cssText
    assert.equal(snapEntry().visible, true)
    assert.equal(snapEntry().stashed, false)
    iframe.posted.length = 0
    pendingShot = host.requestMiniAppScreenshot({ instanceId })
    req = await nextScreenshotRequest()
    assert.ok(req, 'screenshot request posted for visible instance')
    assert.equal(snapEntry().tempVisible, false, 'visible instance not temp-shown')
    assert.equal(holder().getAttribute('data-temp-show'), null)
    assert.equal(holder().style.cssText, beforeVisible, 'visible instance holder style untouched')
    await sendShotResult(req.requestId)
    assert.equal((await pendingShot).instanceId, instanceId, 'visible instance screenshot resolves')
    assert.equal(snapEntry().visible, true, 'visible instance stays visible after screenshot')
    assert.equal(holder().style.cssText, beforeVisible, 'holder style still untouched after screenshot')
    frameHost.attachMiniAppSlot(instanceId, null)

    // (4) ref-count：并发两次临时展示，第一次 restore 仍保持可见，最后一次才恢复隐藏
    const t1 = frameHost.beginInstanceTempShow(instanceId)
    const t2 = frameHost.beginInstanceTempShow(instanceId)
    assert.equal(t1.active, true)
    assert.equal(t2.active, true)
    assert.equal(snapEntry().tempVisible, true)
    assert.equal(snapEntry().tempShowCount, 2, 'ref-counted temp show')
    t1.restore()
    assert.equal(snapEntry().tempVisible, true, 'one restore keeps temp show while other active')
    assert.equal(holder().style.display, 'block')
    t2.restore()
    assert.equal(snapEntry().tempVisible, false, 'last restore ends temp show')
    assert.equal(holder().style.display, 'none')
    // 重复 restore 幂等
    t1.restore()
    assert.equal(snapEntry().tempVisible, false)
    // 无 frameHost 记录/未知 id → active:false 不抛错
    const unknownTemp = frameHost.beginInstanceTempShow('no-such-instance')
    assert.equal(unknownTemp.active, false)
    unknownTemp.restore()

    // (5) 可见实例 beginInstanceTempShow 返回 active:false（不动样式）
    frameHost.attachMiniAppSlot(instanceId, slot)
    frameHost.syncFrameLayer()
    const visibleTemp = frameHost.beginInstanceTempShow(instanceId)
    assert.equal(visibleTemp.active, false, 'visible instance needs no temp show')
    visibleTemp.restore()
    assert.equal(snapEntry().tempVisible, false)
    assert.equal(snapEntry().visible, true)
    frameHost.attachMiniAppSlot(instanceId, null)

    // (6) Owner 2026-12-31：挂起（先截屏再释放 iframe 保留条目）→ 恢复（重新装载）流转
    //     槽位可见时挂起：先请求截图 → 回 PNG → 卸载 iframe holder 并置 suspended 存截图
    frameHost.attachMiniAppSlot(instanceId, slot)
    frameHost.syncFrameLayer()
    iframe.posted.length = 0
    const suspendP = host.suspendMiniAppInstance(instanceId)
    req = await nextScreenshotRequest()
    assert.ok(req, 'suspend requests screenshot before release')
    assert.equal(snapEntry().visible, true, 'instance still mounted during screenshot capture')
    await sendShotResult(req.requestId)
    const suspendRes = await suspendP
    assert.equal(suspendRes.ok, true, JSON.stringify(suspendRes))
    assert.equal(suspendRes.screenshot, true, 'screenshot captured on suspend')
    const suspendedInst = host.getInstance(instanceId)
    assert.equal(suspendedInst?.status, 'suspended', 'status suspended after suspend')
    assert.ok(typeof suspendedInst?.suspendedAt === 'number', 'suspendedAt recorded')
    assert.equal(suspendedInst?.screenshot?.dataUrl, 'data:image/png;base64,AAAA', 'screenshot saved in memory')
    assert.equal(suspendedInst?.screenshot?.width, 400)
    assert.equal(suspendedInst?.screenshot?.height, 700)
    assert.equal(suspendedInst?.error, null)
    assert.deepEqual(suspendedInst?.actions, [])
    assert.equal(host.getSessionRunningCount(shootSession), 1, 'suspended instance still occupies slot')
    assert.ok(frameHost.getInstanceFrame(instanceId) === null, 'iframe released (removed from frameHost)')
    assert.equal(holder().isConnected, false, 'iframe holder detached from DOM')
    assert.ok(host.getInstanceRecord(instanceId), 'suspended instance record retained for resume')

    // 挂起实例不可再被工具操作（instanceInternals 已释放：显式 instanceId → TARGET_NOT_FOUND）
    const sToolErr = await host.requestMiniAppTool('html_snapshot', {}, { instanceId }).then(() => null, (e) => e)
    assert.equal(sToolErr?.code, 'TARGET_NOT_FOUND', 'suspended instance tool request rejected (runtime released)')

    // 恢复：重新装载记录并创建新 iframe，状态 loading 清截图/suspendedAt → ready
    const resumeRes = await host.resumeMiniAppInstance(instanceId)
    assert.equal(resumeRes.ok, true, JSON.stringify(resumeRes))
    assert.equal(resumeRes.instanceId, instanceId, 'resume keeps same instance UUID')
    const resumedInst = host.getInstance(instanceId)
    assert.equal(resumedInst?.status, 'loading', 'resume sets loading')
    assert.equal('screenshot' in (resumedInst ?? {}), false, 'resume clears screenshot')
    assert.equal('suspendedAt' in (resumedInst ?? {}), false, 'resume clears suspendedAt')
    const newIframe = frameHost.getInstanceFrame(instanceId)
    assert.ok(newIframe && newIframe !== iframe, 'resume creates a fresh iframe (restart, not old memory)')
    assert.ok(host.getInstanceRecord(instanceId)?.injectedHtml, 'resume re-mounts recorded injectedHtml')
    host.attachMiniAppFrame(instanceId, newIframe)
    // 模拟新 iframe bootstrap 引导（boot → mount → load → ready）
    const newSrc = decodeURIComponent(String(newIframe.getAttribute('src') || ''))
    const newTokenMatch = newSrc.match(/"b-[^"]+"/)
    assert.ok(newTokenMatch, 'resumed bootstrap data URL contains boot token')
    const newBootToken = JSON.parse(newTokenMatch[0])
    for (const fn of winListeners.get('message') ?? []) {
      fn({ source: newIframe.contentWindow, data: { type: 'fde2e:frame-host:boot', token: newBootToken } })
    }
    newIframe.dispatch('load', {})
    frameHost.markInstanceFrameReadyMessage(instanceId, 'doc-shot-2')
    host.markMiniAppLoaded(instanceId)
    assert.equal(host.getInstance(instanceId)?.status, 'ready', 'resume → ready after load')

    // 再次挂起但截图失败（回失败结果）→ 仍挂起且无截图（无图占位 fallback）
    const newHolder = newIframe.parentElement
    newIframe.posted.length = 0
    const suspendFailP = host.suspendMiniAppInstance(instanceId)
    let req2 = null
    for (let i = 0; i < 80 && !req2; i += 1) {
      req2 = newIframe.posted.find((m) => m.type === 'fde2e:miniapp:screenshot') ?? null
      if (!req2) await new Promise((r) => setTimeout(r, 25))
    }
    assert.ok(req2, 'second suspend still requests screenshot')
    hostWindow.dispatchEvent({
      type: 'message',
      source: newIframe.contentWindow,
      data: { type: 'fde2e:miniapp:screenshot-result', requestId: req2.requestId, ok: false, error: 'SCREENSHOT_FAILED' },
    })
    const suspendFail = await suspendFailP
    assert.equal(suspendFail.ok, true, 'screenshot failure still suspends')
    assert.equal(suspendFail.screenshot, false, 'screenshot failure reported as false')
    const suspendedNoShot = host.getInstance(instanceId)
    assert.equal(suspendedNoShot?.status, 'suspended')
    assert.equal(suspendedNoShot?.screenshot, undefined, 'no screenshot stored on failure')
    assert.equal(newHolder.isConnected, false, 'failed-screenshot suspend still releases iframe')
    // failed-screenshot suspend 也可恢复
    const resumeAgain = await host.resumeMiniAppInstance(instanceId)
    assert.equal(resumeAgain.ok, true)
    assert.equal(host.getInstance(instanceId)?.status, 'loading')

    host.stopMiniAppInstance(instanceId)
    assert.equal(host.getInstance(instanceId), undefined, 'stop removes instance (resumed)')
    // 清理残留 frame/interval/计时器，还原全局 DOM 垫片
    frameHost.disposeAllInstanceFrames()
  } finally {
    globalThis.document = prevDocument
    globalThis.window = prevWindow
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCancelRaf
    host.stopAllMiniApps()
    host.setActiveMiniAppSession(null)
  }

  // 静态：截图流程 finally 恢复 + 静态断言 frameHost 有临时展示实现
  const hostSrc = readFileSync(path.join(root, 'src/services/miniapp/host.ts'), 'utf8')
  const frameHostSrc = readFileSync(path.join(root, 'src/services/miniapp/frameHost.ts'), 'utf8')
  const shotStart = hostSrc.indexOf('export const requestMiniAppScreenshot')
  const shotSlice = hostSrc.slice(shotStart, hostSrc.indexOf('const abortInstanceScreenshots'))
  assert.ok(shotSlice.includes('beginInstanceTempShow') && shotSlice.includes('waitForTempShowPaint'), 'screenshot uses temp show + paint wait')
  assert.ok(shotSlice.includes('finally') && shotSlice.includes('temp.restore()'), 'screenshot restores temp show in finally')
  assert.ok(frameHostSrc.includes("holder.style.opacity = '0.01'") && frameHostSrc.includes("holder.style.pointerEvents = 'none'"), 'temp show suppresses flicker and pointer interception')
  console.log('OK 8: 截屏临时显示被隐藏的实例（默认/上次槽位尺寸、恢复隐藏、可见实例不动、ref-count 并发、失败恢复）')
}

// 9. 右侧面板布局：比例驱动（ratio = 宽/高，默认手机竖屏 390/844）、持久化/迁移/拖拽键盘纯函数 + 源码静态断言
// ===========================================================================
{
  const { defaultPanelRatio, panelWidthForHeight, ratioFromWidth, clampPanelRatio, parseStoredPanelRatio, readStoredPanelRatio, writeStoredPanelRatio, clearStoredPanelRatio, PHONE_ASPECT, MINIAPP_PANEL_RATIO_KEY, MINIAPP_PANEL_WIDTH_KEY } = panelLayout
  assert.ok(Math.abs(PHONE_ASPECT - 390 / 844) < 1e-12, 'PHONE_ASPECT = 390/844')
  assert.ok(Math.abs(defaultPanelRatio() - 390 / 844) < 1e-12, 'defaultPanelRatio = 390/844')
  // 9a. 默认宽度 = round(height × 390/844)，随高度等比（1440×900 内容高约 900）
  assert.equal(panelLayout.defaultPanelWidth(1440, 1440, 900), 416, '900 高 → round(900*390/844)=416')
  assert.equal(panelLayout.defaultPanelWidth(1440, 1440, 1200), 555, '1200 高 → round(1200*390/844)=555')
  assert.equal(panelLayout.defaultPanelWidth(1440, 1440, 1800), 832, '1800 高 → round(1800*390/844)=832')
  assert.equal(panelLayout.defaultPanelWidth(1440, 1440, 700), 323, '700 高 → round(700*390/844)=323 (≥320)')
  assert.equal(panelLayout.defaultPanelWidth(1440, 1440, 600), 320, '600 高 → 277 被 min 320 钳制')
  assert.equal(panelLayout.defaultPanelWidth(1440, 1440), 416, '缺省高度 900 → 416')
  // 2 倍高度 → 2 倍宽度（比例恒定，取整误差 ≤1px）
  const w900 = panelLayout.defaultPanelWidth(1440, 1440, 900)
  const w1800 = panelLayout.defaultPanelWidth(1440, 1440, 1800)
  assert.ok(Math.abs(w1800 - w900 * 2) <= 1, '2 倍高度 → 2 倍宽度（比例恒定）')
  assert.equal(panelLayout.panelWidthForHeight(900, defaultPanelRatio()), 416)
  assert.equal(panelLayout.defaultPanelWidth(1000, 700, 1000), 340, 'available 700 → 462 被 max=min(560,340)=340 钳制')
  // bounds：min 固定 320；max = min(80% 可用, 可用-360)（口径不变）
  assert.deepEqual(panelLayout.resolvePanelBounds(1440), { min: 320, max: 1080 })
  assert.deepEqual(panelLayout.resolvePanelBounds(900), { min: 320, max: 540 })
  assert.deepEqual(panelLayout.resolvePanelBounds(700), { min: 320, max: 340 })
  assert.deepEqual(panelLayout.resolvePanelBounds(500), { min: 320, max: 320 }, 'narrow → max==min')
  assert.deepEqual(panelLayout.resolvePanelBounds(NaN), { min: 320, max: 320 }, 'invalid → fallback available 680 (min+main)')
  assert.deepEqual(panelLayout.resolvePanelBounds(680), { min: 320, max: 320 }, 'available 680 boundary → max=320, main=360')
  assert.deepEqual(panelLayout.resolvePanelBounds(960), { min: 320, max: 600 }, 'available 960 → max=min(768,600)=600, main=360')
  assert.deepEqual(panelLayout.resolvePanelBounds(539), { min: 320, max: 320 }, 'available 539 (<680) → 320 min priority, main ~219 (<360)')
  // 9b. clamp：低于最小 → 320；高于最大 → max；非有限 → 默认（416 @ 900 高）；±Infinity → min/max
  assert.equal(panelLayout.clampPanelWidth(100, 1440, 1440, 900), 320, 'below min clamps to 320')
  assert.equal(panelLayout.clampPanelWidth(2000, 1440, 1440, 900), 1080, 'above max clamps to bounds max 1080')
  assert.equal(panelLayout.clampPanelWidth(2000, 1440, 1440, 1200), 1080, 'clamp max independent of height (bounds only)')
  assert.equal(panelLayout.clampPanelWidth(640.4, 1440, 1440, 900), 640, 'rounds to integer')
  assert.equal(panelLayout.clampPanelWidth(NaN, 1440, 1440, 900), 416, 'NaN → default 416 @900')
  assert.equal(panelLayout.clampPanelWidth(Number.POSITIVE_INFINITY, 1440, 1440, 900), 1080, '+Inf → bounds max 1080')
  assert.equal(panelLayout.clampPanelWidth(Number.NEGATIVE_INFINITY, 1440, 1440, 900), 320, '-Inf → min')
  // 9c. ratio 换算与 clamp
  assert.ok(Math.abs(ratioFromWidth(416, 900) - 416 / 900) < 1e-12, 'ratioFromWidth = width/height')
  assert.equal(ratioFromWidth(NaN, 900), defaultPanelRatio(), 'invalid width → default ratio')
  assert.equal(ratioFromWidth(600, 0), defaultPanelRatio(), 'invalid height → default ratio')
  assert.ok(Math.abs(clampPanelRatio(1.2, 1440, 900) - 1080 / 900) < 1e-12, 'ratio above bounds max clamps by available bounds (1080/900)')
  assert.ok(Math.abs(clampPanelRatio(2.0, 900, 900) - 540 / 900) < 1e-12, 'ratio clamped by available width (max 540 @900)')
  assert.ok(Math.abs(clampPanelRatio(0.1, 1440, 900) - 320 / 900) < 1e-12, 'tiny ratio clamps to min width 320')
  assert.equal(clampPanelRatio(NaN, 1440, 900), defaultPanelRatio(), 'garbage ratio → default')
  assert.ok(Math.abs(clampPanelRatio(0.7, 1440, 900) - 0.7) < 1e-12, 'in-range ratio keeps value')
  // 9d. parseStoredPanelRatio：合法值保留（上限 0.8）；空/非法回退默认
  assert.equal(parseStoredPanelRatio('0.6'), 0.6)
  assert.equal(parseStoredPanelRatio(' 0.5 '), 0.5, 'whitespace trimmed')
  assert.equal(parseStoredPanelRatio('0.9'), 0.9, 'user ratio > 0.8 kept as-is (clamped only at display)')
  assert.equal(parseStoredPanelRatio('abc'), null, 'garbage → null (invalid)')
  assert.equal(parseStoredPanelRatio(''), null, 'empty → null (missing)')
  assert.equal(parseStoredPanelRatio(null), null, 'missing → null')
  assert.equal(parseStoredPanelRatio(undefined), null, 'undefined → null')
  assert.equal(parseStoredPanelRatio('NaN'), null, 'NaN string → null')
  assert.equal(parseStoredPanelRatio('Infinity'), null, 'Infinity string → null')
  assert.equal(parseStoredPanelRatio('-0.5'), null, 'negative → null')
  assert.equal(parseStoredPanelRatio('0'), null, 'zero → null')
  // 9e. 读写 localStorage（比例键）
  localStorage.clear()
  assert.equal(readStoredPanelRatio(900), null, 'unset → null (caller uses default)')
  writeStoredPanelRatio(416 / 900)
  assert.equal(localStorage.getItem(MINIAPP_PANEL_RATIO_KEY), '0.4622', 'write persists ratio rounded to 4 decimals')
  assert.ok(Math.abs(readStoredPanelRatio(900) - 0.4622) < 1e-12, 'read returns persisted ratio')
  writeStoredPanelRatio(0.77777)
  assert.equal(localStorage.getItem(MINIAPP_PANEL_RATIO_KEY), '0.7778', 'ratio persisted 4 decimals')
  writeStoredPanelRatio(0.9)
  assert.equal(localStorage.getItem(MINIAPP_PANEL_RATIO_KEY), '0.9', 'user ratio > 0.8 persisted unclamped')
  writeStoredPanelRatio(5)
  assert.equal(localStorage.getItem(MINIAPP_PANEL_RATIO_KEY), '5', 'user ratio kept (display clamps by current bounds)')
  writeStoredPanelRatio(NaN)
  assert.equal(localStorage.getItem(MINIAPP_PANEL_RATIO_KEY), '5', 'invalid write ignored')
  clearStoredPanelRatio()
  assert.equal(localStorage.getItem(MINIAPP_PANEL_RATIO_KEY), null, 'clear removes ratio key')
  // 9f. 旧像素键一次性迁移：仅提供真实高度时换算 ratio(width/height) 写入并删除旧键
  localStorage.clear()
  localStorage.setItem(MINIAPP_PANEL_WIDTH_KEY, '600')
  assert.equal(readStoredPanelRatio(), null, 'no height → no migration, returns null (legacy key untouched)')
  assert.equal(localStorage.getItem(MINIAPP_PANEL_WIDTH_KEY), '600', 'legacy key kept without real height')
  assert.equal(localStorage.getItem(MINIAPP_PANEL_RATIO_KEY), null, 'no ratio written without real height')
  assert.equal(readStoredPanelRatio(1200), 0.5, 'legacy width 600 @ real h=1200 → ratio 0.5')
  assert.equal(localStorage.getItem(MINIAPP_PANEL_RATIO_KEY), '0.5', 'migrated ratio persisted with real height')
  assert.equal(localStorage.getItem(MINIAPP_PANEL_WIDTH_KEY), null, 'legacy key removed after migration')
  assert.equal(readStoredPanelRatio(900), 0.5, 'subsequent read uses ratio key (not legacy, not recomputed)')
  // 900 高时旧键 600 → 0.6667
  localStorage.clear()
  localStorage.setItem(MINIAPP_PANEL_WIDTH_KEY, '600')
  assert.equal(readStoredPanelRatio(900), 0.6667, 'legacy width 600 @900h → ratio 0.6667')
  // 旧键非法 → 丢弃并清理（仅在提供真实高度时）
  localStorage.clear()
  localStorage.setItem(MINIAPP_PANEL_WIDTH_KEY, 'garbage')
  assert.equal(readStoredPanelRatio(), null, 'no height → no read/clean')
  assert.equal(localStorage.getItem(MINIAPP_PANEL_WIDTH_KEY), 'garbage', 'garbage legacy kept without height')
  assert.equal(readStoredPanelRatio(900), null, 'garbage legacy width → null')
  assert.equal(localStorage.getItem(MINIAPP_PANEL_WIDTH_KEY), null, 'garbage legacy key cleaned')
  // ratio 键优先（不读旧键）
  localStorage.clear()
  localStorage.setItem(MINIAPP_PANEL_RATIO_KEY, '0.5')
  localStorage.setItem(MINIAPP_PANEL_WIDTH_KEY, '600')
  assert.equal(readStoredPanelRatio(900), 0.5, 'ratio key takes precedence')
  localStorage.clear()
  // 9g. 拖拽/键盘（按当前高度 clamp）
  assert.equal(panelLayout.panelWidthForPointer(416, 1000, 900, 1440, 900), 516, 'drag left 100 → +100')
  assert.equal(panelLayout.panelWidthForPointer(416, 1000, 1100, 1440, 900), 320, 'drag right 100 → 316 clamps to 320')
  assert.equal(panelLayout.panelWidthForPointer(416, 1000, 5000, 1440, 900), 320, 'drag far right clamps to 320')
  assert.equal(panelLayout.panelWidthForPointer(416, 1000, -5000, 1440, 900), 1080, 'drag far left clamps to bounds max 1080')
  assert.equal(panelLayout.adjustPanelWidthByKey(416, 'ArrowLeft', { availableWidth: 1440, height: 900 }), 432)
  assert.equal(panelLayout.adjustPanelWidthByKey(416, 'ArrowRight', { availableWidth: 1440, height: 900 }), 400)
  assert.equal(panelLayout.adjustPanelWidthByKey(416, 'ArrowLeft', { availableWidth: 1440, shift: true, height: 900 }), 480)
  assert.equal(panelLayout.adjustPanelWidthByKey(320, 'ArrowRight', { availableWidth: 1440, height: 900 }), 320, 'keyboard clamps min')
  assert.equal(panelLayout.adjustPanelWidthByKey(1080, 'ArrowLeft', { availableWidth: 1440, height: 900 }), 1080, 'keyboard clamps max')
  assert.equal(panelLayout.adjustPanelWidthByKey(416, 'Home', { availableWidth: 1440, height: 900 }), 320)
  assert.equal(panelLayout.adjustPanelWidthByKey(416, 'End', { availableWidth: 1440, height: 900 }), 1080)
  assert.equal(panelLayout.adjustPanelWidthByKey(416, 'Enter', { availableWidth: 1440, height: 900 }), null, 'unhandled key → null')
  // 9h. 并排列数：移动端/单实例/窄面板 → 1；桌面 ≥2 且 ≥560 → 2
  assert.equal(panelLayout.splitColumnCount(2, 720, false), 2)
  assert.equal(panelLayout.splitColumnCount(4, 720, false), 2)
  assert.equal(panelLayout.splitColumnCount(2, 559, false), 1, 'below split threshold → single column')
  assert.equal(panelLayout.splitColumnCount(1, 720, false), 1, 'one instance → single column')
  assert.equal(panelLayout.splitColumnCount(2, 720, true), 1, 'mobile → single column')
  // split 持久化
  localStorage.clear()
  assert.equal(panelLayout.readStoredSplit(), false, 'split default off')
  panelLayout.writeStoredSplit(true)
  assert.equal(localStorage.getItem(panelLayout.MINIAPP_PANEL_SPLIT_KEY), '1')
  assert.equal(panelLayout.readStoredSplit(), true)
  panelLayout.writeStoredSplit(false)
  assert.equal(localStorage.getItem(panelLayout.MINIAPP_PANEL_SPLIT_KEY), null, 'split off removes key')
  assert.equal(panelLayout.readStoredSplit(), false)

  // 9i. 源码静态断言：ratio 驱动 / resizer / 并排 / 移动端不渲染 / 槽位跟随
  const panel = readFileSync(path.join(root, 'src/components/miniapp/MiniAppPanel.tsx'), 'utf8')
  const panelCss = readFileSync(path.join(root, 'src/components/miniapp/MiniAppPanel.module.css'), 'utf8')
  for (const id of [
    'miniapp-panel-resizer',
    'miniapp-split-toggle',
    'miniapp-split-frames',
    'miniapp-split-cell',
    'miniapp-split-focus',
    'miniapp-split-close',
  ]) {
    assert.ok(panel.includes(`"${id}"`), `MiniAppPanel missing data-testid ${id}`)
  }
  assert.ok(panel.includes('role="separator"') && panel.includes('aria-orientation="vertical"'), 'resizer is a vertical separator')
  for (const attr of ['aria-valuemin', 'aria-valuemax', 'aria-valuenow', 'aria-valuetext', 'aria-controls']) {
    assert.ok(panel.includes(attr), `resizer missing ${attr}`)
  }
  assert.ok(panel.includes('!isMobile && panelOpen ? (') && panel.includes('data-testid="miniapp-panel-resizer"'), 'resizer only rendered on desktop when open')
  assert.ok(panel.includes('onPointerDown') && panel.includes('setPointerCapture') && panel.includes('requestAnimationFrame'), 'pointer drag with capture + rAF throttle')
  assert.ok(panel.includes('onDoubleClick={resetPanelWidth}') && panel.includes('clearStoredPanelRatio'), 'double click resets ratio + clears storage')
  assert.ok(panel.includes('onKeyDown={onResizerKeyDown}') && panel.includes('adjustPanelWidthByKey'), 'keyboard accessible resize')
  assert.ok(panel.includes("style={\n        isMobile"), 'desktop width applied as inline style only when not mobile')
  assert.ok(panel.includes('data-width=') && panel.includes('data-ratio=') && panel.includes('data-split=') && panel.includes('data-split-columns='), 'panel exposes width/ratio/split data attributes for probes')
  assert.ok(panel.includes('scheduleFrameLayerSync()'), 'panel width change triggers frame layer sync fallback')
  assert.ok(panel.includes('readStoredPanelRatio') && panel.includes('writeStoredPanelRatio'), 'ratio persistence wired into panel')
  assert.ok(panel.includes('ratioFromWidth(') && panel.includes('panelWidthForHeight('), 'panel width derived from ratio × height')
  assert.ok(panel.includes('height: number') && panel.includes('readPanelLayoutMetrics'), 'readPanelLayoutMetrics includes height')
  assert.ok(panel.includes('writeStoredSplit') && panel.includes('readStoredSplit'), 'split persistence wired into panel')
  assert.ok(panel.includes('splitColumnCount(') && panel.includes('MINIAPP_PANEL_SPLIT_MIN_WIDE') === false, 'split columns derived via pure helper')
  assert.ok(panel.includes('isMobile && styles.mobile'), 'mobile full-screen class kept')
  assert.ok(panelCss.includes('cursor: col-resize'), 'resizer shows col-resize cursor')
  assert.ok(panelCss.includes('.panelResizing') && panelCss.includes('user-select: none'), 'dragging disables text selection')
  assert.ok(panelCss.includes('.framesSplit') && panelCss.includes('--miniapp-split-columns'), 'split grid CSS present')
  assert.ok(panelCss.includes("@media not all and (min-width: 768px)"), 'mobile media query kept')
  // frameHost：data: 引导页路径不参与 DPR 补偿观测（避免 resize 后滞后 env 触发缩放振荡/裁切）
  const frameHostSrc2 = readFileSync(path.join(root, 'src/services/miniapp/frameHost.ts'), 'utf8')
  assert.ok(
    /const observeScale[\s\S]*?if \(entry\.dataMode\) \{\s*return\s*\}/.test(frameHostSrc2),
    'observeScale skips compensation on data: bootstrap path'
  )
  // i18n keys present in both locales
  const zh = readFileSync(path.join(root, 'src/i18n/zh.ts'), 'utf8')
  const en = readFileSync(path.join(root, 'src/i18n/en.ts'), 'utf8')
  for (const key of ['miniAppResizePanel', 'miniAppPanelWidthValue', 'miniAppSplitView', 'miniAppSingleView', 'miniAppFocus']) {
    assert.ok(zh.includes(`${key}:`) && en.includes(`${key}:`), `i18n key ${key} in zh+en`)
  }
  console.log('OK 9: 面板比例布局（默认 390/844 × 高度等比、bounds/clamp、ratio 持久化与旧键迁移、拖拽/键盘纯函数 + 源码静态断言）')
}

// ===========================================================================
// 10. 断点纯函数 / 中屏抽屉源码 / 上下文占用纯函数（Owner 2026-12-31 需求 10–11）
// ===========================================================================
{
  // 10a. classifyViewport：mobile <768；tablet 768..1023 / 竖屏 pad (w<1200 && h>w)；desktop 其余
  const { classifyViewport } = viewport
  assert.equal(classifyViewport(375, 667), 'mobile')
  assert.equal(classifyViewport(390, 844), 'mobile')
  assert.equal(classifyViewport(767, 1024), 'mobile', '767 → mobile')
  assert.equal(classifyViewport(768, 1024), 'tablet', '768×1024 竖屏 pad → tablet')
  assert.equal(classifyViewport(820, 1180), 'tablet', '820×1180 竖屏 pad → tablet')
  assert.equal(classifyViewport(1024, 1366), 'tablet', '1024×1366 竖屏 pad → tablet')
  assert.equal(classifyViewport(1024, 768), 'desktop', '1024×768 横屏 → desktop')
  assert.equal(classifyViewport(1440, 900), 'desktop')
  assert.equal(classifyViewport(768, 500), 'tablet', '768 宽横屏/矮仍 tablet（宽度档位优先，设计文档口径）')
  assert.equal(classifyViewport(1199, 900), 'desktop', 'w<1200 但横屏 → desktop')
  assert.equal(classifyViewport(1100, 1300), 'tablet', 'w<1200 竖屏 → tablet')
  assert.equal(classifyViewport(1200, 1600), 'desktop', 'w≥1200 → desktop')
  assert.equal(classifyViewport(NaN, NaN), 'desktop', 'invalid dims fallback desktop')
  // 10b. 中屏抽屉源码断言：App 仅 desktop 常驻 Sider；tablet 走 TabletSider 抽屉；菜单按钮与遮罩
  const appSrc = readFileSync(path.join(root, 'src/app/App.tsx'), 'utf8')
  const siderSrc = readFileSync(path.join(root, 'src/components/sider/Sider.tsx'), 'utf8')
  const sessionViewSrc = readFileSync(path.join(root, 'src/components/session/SessionView.tsx'), 'utf8')
  const viewportSrc = readFileSync(path.join(root, 'src/app/viewport.ts'), 'utf8')
  assert.ok(viewportSrc.includes('useLayoutBreakpoint') && viewportSrc.includes('classifyViewport'), 'viewport exposes useLayoutBreakpoint + classifyViewport')
  assert.ok(appSrc.includes("from './viewport.js'") && appSrc.includes('useLayoutBreakpoint'), 'App uses layout breakpoint')
  assert.ok(appSrc.includes('isTablet ? (') && appSrc.includes('<TabletSider />') && appSrc.includes('<MobileSider />'), 'App renders TabletSider/MobileSider drawers')
  assert.ok(/isTablet \?[\s\S]*?TabletSider[\s\S]*?siderCollapsed \? null : \([\s\S]*?<Sider \/>/.test(appSrc), 'tablet does not render persistent Sider/CollapsedSider')
  assert.ok(appSrc.includes("breakpoint === 'desktop'"), 'siderCollapsed only effective on desktop')
  assert.ok(appSrc.includes('useMobileViewport(isMobile)') && appSrc.includes('usePreventPageScroll(isMobile)'), 'mobile viewport/prevent scroll only mobile')
  assert.ok(siderSrc.includes('export const TabletSider') && siderSrc.includes('data-testid="tablet-sider"') && siderSrc.includes('data-testid="tablet-sider-mask"'), 'TabletSider drawer + mask testids')
  assert.ok(siderSrc.includes('data-testid="mobile-sider"') && siderSrc.includes('data-testid="mobile-sider-mask"'), 'MobileSider testids kept')
  assert.ok(sessionViewSrc.includes('data-testid="tablet-sider-open"') && sessionViewSrc.includes('openMobileSider'), 'SessionView tablet menu button opens drawer')
  assert.ok(sessionViewSrc.includes('<ContextStatusBar session={session} />'), 'SessionView mounts ContextStatusBar')
  assert.ok(sessionViewSrc.includes("breakpoint === 'desktop'"), 'withCollapsedSider only desktop')
  assert.ok(sessionViewSrc.includes('isMobile ? (') && sessionViewSrc.includes('<MobileHeader title={title} />'), 'MobileHeader only in mobile branch')
  // 10c. computeContextUsage 纯函数
  const cu = contextUsage.computeContextUsage
  const emptySession = { id: 'empty', title: '', createdAt: 0, updatedAt: 0, messages: [], rootMessageId: null }
  const emptyNone = cu(emptySession)
  assert.equal(emptyNone.usedTokens, 0)
  assert.equal(emptyNone.messagesTokens, 0)
  assert.equal(emptyNone.overheadTokens, 0)
  assert.equal(emptyNone.maxTokens, null)
  assert.equal(emptyNone.percent, null)
  assert.equal(emptyNone.messageCount, 0)
  assert.equal(emptyNone.lastUsage, undefined)
  const emptyWithMax = cu(emptySession, { maxContextTokens: 128000, overheadTokens: 50 })
  assert.equal(emptyWithMax.usedTokens, 50, 'overhead only')
  assert.equal(emptyWithMax.maxTokens, 128000)
  assert.equal(emptyWithMax.percent, 0, 'round(50/128000*100)=0')
  assert.equal(emptyWithMax.messageCount, 0)
  // 简单用户消息：4 字符 → 2 tokens（2 chars/token）
  const simpleSession = { ...emptySession, messages: [{ id: 'u1', role: 'user', content: 'abcd', files: [], createdAt: 1 }] }
  const simple = cu(simpleSession, { overheadTokens: 100, maxContextTokens: 1000 })
  assert.equal(simple.messagesTokens, 2, 'user "abcd" → ceil(4/2)=2')
  assert.equal(simple.usedTokens, 102, 'used = messages + overhead')
  assert.equal(simple.percent, 10, 'round(102/1000*100)=10')
  assert.equal(simple.messageCount, 1)
  // 空会话 / 无 maxTokens：percent null（UI 降级显示估算）
  const noMax = cu(simpleSession, { overheadTokens: 100 })
  assert.equal(noMax.maxTokens, null)
  assert.equal(noMax.percent, null)
  assert.equal(noMax.usedTokens, 102)
  // 有 usage：最后一条 assistant usage 透出；percent 上限 100
  const usageVal = { input_tokens: 120, cache_creation_input_tokens: 30, cache_read_input_tokens: 40, output_tokens: 25 }
  const richSession = {
    ...emptySession,
    // 线性消息列表（未分支）：getVisibleMessages 直接返回 messages
    rootMessageId: undefined,
    messages: [
      { id: 'u1', role: 'user', content: 'hello', files: [], createdAt: 1 },
      {
        id: 'a1',
        role: 'assistant',
        createdAt: 2,
        model: 'mock-model',
        prefix: false,
        status: 'done',
        stopReason: 'end_turn',
        usage: usageVal,
        blocks: [
          { type: 'thinking', thinking: 'thinking hidden in request but not sent' },
          { type: 'text', text: 'hi!' },
          {
            type: 'tool_use',
            id: 't1',
            name: 'html_snapshot',
            input: { selector: '#x' },
            result: 'ok',
            status: 'done',
          },
        ],
      },
      { id: 'u2', role: 'user', content: 'next', files: [{ id: 'f1', name: 'a.png', size: 3, isImage: true, mimeType: 'image/png' }], createdAt: 3 },
    ],
  }
  const rich = cu(richSession, { maxContextTokens: 200, overheadTokens: 10 })
  assert.deepEqual(rich.lastUsage, usageVal, 'lastUsage = last assistant usage')
  assert.equal(rich.messageCount, 3)
  assert.equal(rich.usedTokens, rich.messagesTokens + 10)
  assert.ok(rich.messagesTokens > 1600, 'image attachment counted at fixed tokens')
  assert.equal(rich.percent, 100, 'percent capped at 100')
  assert.equal(cu(richSession, { maxContextTokens: null }).percent, null)
  assert.equal(cu(richSession, { maxContextTokens: 0 }).maxTokens, null, '0 maxContextTokens → null')
  assert.ok(cu(richSession, { maxContextTokens: 100000 }).percent < 100)
  // 10d. 静态：ContextStatusBar testids / 环 / 浮层 / 关闭行为 / i18n keys
  const statusSrc = readFileSync(path.join(root, 'src/components/session/ContextStatusBar.tsx'), 'utf8')
  const statusCss = readFileSync(path.join(root, 'src/components/session/ContextStatusBar.module.css'), 'utf8')
  for (const id of ['session-status-bar', 'context-usage-button', 'context-usage-ring', 'context-usage-popover']) {
    assert.ok(statusSrc.includes(`"${id}"`), `ContextStatusBar missing data-testid ${id}`)
  }
  assert.ok(statusSrc.includes("role=\"dialog\"") || statusSrc.includes('role="dialog"'), 'popover role=dialog')
  assert.ok(statusSrc.includes('createPortal') && statusSrc.includes('aria-haspopup="dialog"'), 'popover via portal with aria-haspopup')
  const anchoredSrc = readFileSync(path.join(root, 'src/components/base/anchored.ts'), 'utf8')
  assert.ok(statusSrc.includes('useDismiss') && anchoredSrc.includes("event.key !== 'Escape'"), 'Escape/outside dismiss handled via useDismiss')
  assert.ok(statusSrc.includes("t('contentCaveat')"), 'caveat text preserved')
  assert.ok(statusSrc.includes('strokeDasharray'), 'ring progress arc via stroke-dasharray')
  // 参考 ai-elements Context（Progress 结构）：进度条 + 已用/上限/分项；无 max 时降级显示「未知」
  assert.ok(statusSrc.includes("data-testid=\"context-usage-progress\"") || statusSrc.includes('data-testid="context-usage-progress"'), 'popover includes progress bar')
  assert.ok(statusSrc.includes("t('contextUsageMax')") && statusSrc.includes("t('contextUsageUnknown')"), 'popover shows max or unknown when unconfigured')
  assert.ok(statusSrc.includes('toFixed(2)') && statusSrc.includes('RING_CIRCUMFERENCE'), 'ring arc computed from circumference')
  assert.ok(statusSrc.includes("t('contextUsageCacheRead')") && statusSrc.includes("t('contextUsageInput')") && statusSrc.includes("t('contextUsageUnknown')"), 'popover rows use i18n keys')
  assert.ok(statusCss.includes('--dsw-alias-'), 'status bar CSS uses theme tokens')
  assert.ok(statusCss.includes('@media (max-width: 560px)'), 'narrow viewport hides full text')
  const zhSrc = readFileSync(path.join(root, 'src/i18n/zh.ts'), 'utf8')
  const enSrc = readFileSync(path.join(root, 'src/i18n/en.ts'), 'utf8')
  for (const key of ['contextUsageTitle', 'contextUsageUsed', 'contextUsageMax', 'contextUsageUnknown', 'contextUsageMessages', 'contextUsageOverhead', 'contextUsageInput', 'contextUsageOutput', 'contextUsageCacheRead', 'contextUsageCacheWrite', 'contextUsageModel', 'contextUsageEstimateNote']) {
    assert.ok(zhSrc.includes(`${key}:`) && enSrc.includes(`${key}:`), `i18n key ${key} in zh+en`)
  }
  console.log('OK 10: 断点 classifyViewport / 中屏抽屉源码 / 上下文占用 computeContextUsage（空会话/有 usage/无 max/图片固定 token/percent 上限）+ 状态栏静态断言')
}

// ===========================================================================
// 11. Dock 排序纯函数 + 图标模型存取 + 预设懒加载元数据
// ===========================================================================
{
  // 10a. moveDockItem：插入语义；越界/非法返回原顺序副本
  assert.deepEqual(dockOrder.moveDockItem(['A', 'B', 'C'], 0, 2), ['B', 'C', 'A'], 'A 移到末尾 → B,C,A')
  assert.deepEqual(dockOrder.moveDockItem(['A', 'B', 'C'], 2, 0), ['C', 'A', 'B'], 'C 移到开头')
  assert.deepEqual(dockOrder.moveDockItem(['A', 'B', 'C'], 1, 1), ['A', 'B', 'C'], '原位不动')
  assert.deepEqual(dockOrder.moveDockItem(['A', 'B'], 0, 5), ['A', 'B'], '越界返回原顺序')
  assert.deepEqual(dockOrder.moveDockItem(['A', 'B'], -1, 0), ['A', 'B'], '负数越界')
  assert.deepEqual(dockOrder.moveDockItem([], 0, 0), [], '空数组')
  // 10b. sortDockInstances：持久化顺序优先，新实例追加尾，稳定
  const inst = (appId) => ({ appId, instanceId: `i-${appId}` })
  const list = [inst('A'), inst('B'), inst('C')]
  assert.deepEqual(dockOrder.sortDockInstances(list, []).map((x) => x.appId), ['A', 'B', 'C'], '无持久化 → 加入顺序')
  assert.deepEqual(dockOrder.sortDockInstances(list, ['C', 'A', 'B']).map((x) => x.appId), ['C', 'A', 'B'], '按持久化排序')
  assert.deepEqual(dockOrder.sortDockInstances([...list, inst('D')], ['C', 'A', 'B']).map((x) => x.appId), ['C', 'A', 'B', 'D'], '新实例追加末尾')
  assert.deepEqual(dockOrder.sortDockInstances(list, ['X', 'C']).map((x) => x.appId), ['C', 'A', 'B'], '未知持久化项忽略')
  // 10c. parseDockOrder / read / write localStorage
  assert.deepEqual(dockOrder.parseDockOrder('["B","A","B","","x",3]'), ['B', 'A', 'x'], '非法/重复项过滤')
  assert.deepEqual(dockOrder.parseDockOrder('not json'), [])
  assert.deepEqual(dockOrder.parseDockOrder(null), [])
  localStorage.removeItem(dockOrder.MINIAPP_DOCK_ORDER_KEY)
  assert.deepEqual(dockOrder.readDockOrder(), [], 'unset → []')
  dockOrder.writeDockOrder(['C', 'A', 'B'])
  assert.equal(localStorage.getItem(dockOrder.MINIAPP_DOCK_ORDER_KEY), '["C","A","B"]')
  assert.deepEqual(dockOrder.readDockOrder(), ['C', 'A', 'B'])
  dockOrder.writeDockOrder([])
  assert.deepEqual(dockOrder.readDockOrder(), [])
  // 10d. scrollDirections（可滚动方向）
  assert.deepEqual(dockOrder.scrollDirections({ scrollLeft: 0, scrollWidth: 300, clientWidth: 300 }), { canScrollLeft: false, canScrollRight: false }, '无溢出')
  assert.deepEqual(dockOrder.scrollDirections({ scrollLeft: 0, scrollWidth: 600, clientWidth: 300 }), { canScrollLeft: false, canScrollRight: true }, '最左 → 可右滚')
  assert.deepEqual(dockOrder.scrollDirections({ scrollLeft: 150, scrollWidth: 600, clientWidth: 300 }), { canScrollLeft: true, canScrollRight: true }, '中间 → 两侧')
  assert.deepEqual(dockOrder.scrollDirections({ scrollLeft: 300, scrollWidth: 600, clientWidth: 300 }), { canScrollLeft: true, canScrollRight: false }, '最右 → 可左滚')
  // 10e. 图标模型存取（storage v2）：updateMiniAppIcon + 旧记录无 icon
  const created = await storage.importMiniAppFromText('dock-icon-app', '<!doctype html><html><body><p>dock icon probe</p></body></html>', {
    icon: {
      generator: 'vitro-web',
      version: 1,
      layers: [
        { id: 'bg', kind: 'background', fill: { from: '#111111', to: '#333333', angle: 90 } },
        { id: 'g', kind: 'path', d: 'M0 0 L10 10', viewBox: '0 0 24 24', stroke: '#fff', glass: { specular: 0.5 } },
      ],
    },
  })
  assert.equal(created.ok, true, 'import with options.icon')
  const iconId = created.record.id
  assert.equal(created.record.icon?.layers.length, 2)
  const png = 'data:image/png;base64,' + 'B'.repeat(100)
  const updated = await storage.updateMiniAppIcon(iconId, created.record.icon, png)
  assert.equal(updated.ok, true)
  assert.equal((await storage.getMiniApp(iconId))?.icon?.png, png)
  assert.equal((await storage.updateMiniAppIcon(iconId, { generator: 'vitro-web', version: 1, layers: [] })).code, 'E_VALIDATION')
  assert.equal((await storage.updateMiniAppIcon('html-missing', created.record.icon, png)).code, 'MINIAPP_NOT_FOUND')
  // 旧记录无 icon：导入无 icon 记录，读取 meta 无 icon 不崩溃
  const old = await storage.importMiniAppFromText('legacy-no-icon', '<!doctype html><html><body><p>legacy</p></body></html>')
  assert.equal(old.ok, true)
  assert.equal(old.record.icon, undefined)
  const metas = await storage.listMiniApps()
  assert.ok(metas.some((item) => item.id === old.record.id && item.icon === undefined))
  // 10f. 静态断言：MiniAppPanel 底部 dock（无顶部 tabs / 仅图标 / dock testid / 排序/溢出/data-can-scroll）
  const panelSrc = readFileSync(path.join(root, 'src/components/miniapp/MiniAppPanel.tsx'), 'utf8')
  const panelCss = readFileSync(path.join(root, 'src/components/miniapp/MiniAppPanel.module.css'), 'utf8')
  assert.ok(panelSrc.includes('data-testid="miniapp-dock"'), 'bottom dock testid')
  assert.ok(!/className=\{styles\.tabs\}/.test(panelSrc), 'no top tabs')
  assert.ok(panelSrc.includes('role="tablist"') && panelSrc.includes('styles.dockScroller'), 'role=tablist moved to dock scroller')
  assert.ok(panelSrc.includes('dockCanScrollLeft') && panelSrc.includes('dockCanScrollRight') && panelSrc.includes('data-can-scroll-left'), 'scroll direction attributes')
  assert.ok(panelSrc.includes('maskImage') && panelSrc.includes('linear-gradient(to right'), 'MagicUI style edge mask')
  assert.ok(panelSrc.includes('readDockOrder') && panelSrc.includes('writeDockOrder') && panelSrc.includes('sortDockInstances'), 'dock order persistence wired')
  assert.ok(panelSrc.includes('setTimeout(') && panelSrc.includes('500'), 'long-press 500ms drag')
  assert.ok(panelSrc.includes('onPointerMove') && panelSrc.includes('onPointerUp'), 'pointer drag reorder')
  assert.ok(panelSrc.includes("event.altKey") && panelSrc.includes('ArrowLeft'), 'keyboard Alt+Arrow reorder')
  assert.ok(panelCss.includes('scrollbar-width: none') && panelCss.includes('::-webkit-scrollbar'), 'hidden scrollbar')
  assert.ok(panelCss.includes('@media (hover: none)'), 'mobile hover close affordance')
  const desktopSrc = readFileSync(path.join(root, 'src/components/miniapp/MiniAppDesktop.tsx'), 'utf8')
  assert.ok(desktopSrc.includes('data-testid="miniapp-desktop"'), 'desktop testid')
  assert.ok(desktopSrc.includes('grid-template-columns') === false && readFileSync(path.join(root, 'src/components/miniapp/MiniAppDesktop.module.css'), 'utf8').includes('repeat(auto-fill, minmax(76px, 1fr))'), 'desktop grid CSS')
  assert.ok(desktopSrc.includes('preloadAllPresets'), 'desktop schedules preloadAllPresets')
  assert.ok(desktopSrc.includes('cancelPreload') && desktopSrc.includes('loadPresetHtml'), 'desktop cancels preload on unmount + loadPresetHtml')
  assert.ok(panelSrc.includes('cancelPreload') || panelSrc.includes('preloadAllPresets'), 'panel cancels preload on effect cleanup')
  assert.ok(desktopSrc.includes('loadError') && desktopSrc.includes('miniapp-desktop-error') && desktopSrc.includes('miniapp-desktop-retry'), 'desktop load error state + retry')
  assert.ok(desktopSrc.includes('longPressedRef') && desktopSrc.includes('onRunClick'), 'desktop long-press suppresses click run')
  // 桌面应用菜单必须 portal 到 body + fixed 定位（挂在滚动容器内会被裁剪）
  assert.ok(desktopSrc.includes("import { createPortal } from 'react-dom'") && desktopSrc.includes('useAnchoredPosition') && desktopSrc.includes('useDismiss'), 'desktop menu uses portal + anchored hooks')
  assert.ok(desktopSrc.includes('document.body') && desktopSrc.includes("role=\"menu\"") && desktopSrc.includes('data-testid="miniapp-app-menu"'), 'desktop menu portal body + role=menu')
  assert.ok(!/data-miniapp-menu-root/.test(desktopSrc) && !/position:\s*absolute/.test(readFileSync(path.join(root, 'src/components/miniapp/MiniAppDesktop.module.css'), 'utf8').match(/\.menu\s*\{[^}]*\}/)?.[0] ?? ''), 'menu no longer absolute-positioned inside scroll container')
  // 面板打开默认桌面 + 实例视图常驻桌面入口
  assert.ok(panelSrc.includes('data-testid="miniapp-open-desktop"') && panelSrc.includes('data-testid="miniapp-dock-desktop"'), 'desktop entries present (header + dock)')
  assert.ok(panelSrc.includes("setShowList(true)") && panelSrc.includes('panelOpen'), 'panel open defaults to desktop')
  assert.ok(panelSrc.includes("t('miniAppDesktopTitle')") && panelSrc.includes("t('miniAppBackToRunning')"), 'desktop title and back-to-running labels wired')
  assert.ok(panelSrc.includes("window.addEventListener('pointerup'"), 'dock drag window pointerup fallback')
  assert.ok(panelSrc.includes('const targetEl = event.currentTarget'), 'dock capture target saved before timeout')
  // 图标外形：渲染 PNG 自带 squircle alpha 轮廓；CSS 不得叠圆形 border-radius 裁剪（会毁掉超椭圆），
  // 占位/默认由内联 SVG（viewBox 1024，随元素缩放）画 squircle；阴影用 drop-shadow 跟随 alpha 轮廓。
  const appIconCssRaw = readFileSync(path.join(root, 'src/components/miniapp/AppIcon.module.css'), 'utf8')
  const appIconCss = appIconCssRaw.replace(/\/\*[\s\S]*?\*\//g, '')
  const fallbackRule = appIconCss.match(/\.fallback\s*\{[^}]*\}/)?.[0] ?? ''
  assert.ok(/border-radius/.test(appIconCss) === false, 'AppIcon 不得对 squircle PNG 叠 CSS border-radius 圆形裁剪')
  assert.ok(fallbackRule.includes('overflow: hidden') === false, '.fallback 不得 overflow:hidden 裁圆角')
  assert.ok(appIconCss.includes('drop-shadow('), 'AppIcon 阴影用 drop-shadow 跟随 alpha 轮廓')
  assert.ok(appIconCss.includes('box-shadow') === false, 'AppIcon 不得用 box-shadow（矩形盒方角阴影）')
  assert.ok(appIconCss.includes('clip-path: path(') === false, 'AppIcon 不得用 1024 本地坐标 clip-path: path( 裁剪小图标')
  assert.ok(appIconCss.includes('--squircle-clip') === false, 'AppIcon 不得保留无效的 --squircle-clip 变量')
  const appIconTsx = readFileSync(path.join(root, 'src/components/miniapp/AppIcon.tsx'), 'utf8')
  assert.ok(appIconTsx.includes('squirclePathD(1024)') && appIconTsx.includes('viewBox="0 0 1024 1024"'), '兜底 squircle 轮廓由内联 SVG（viewBox 缩放）负责')
  assert.ok(appIconTsx.includes('linearGradient') && appIconTsx.includes('squircle-bg-'), '占位/默认内联 SVG 渐变填充 squircle')
  assert.ok(appIconTsx.includes("data-fallback={isDefault ? 'default' : 'rendering'}"), '占位 AppIcon data-fallback 标记（default/rendering）')
  assert.ok(appIconTsx.includes("data-fallback={isDefault ? 'default' : undefined}"), '渲染完成 img 保留 data-fallback=default 标记（无自定义图标）')
  assert.ok(readFileSync(path.join(root, 'src/components/miniapp/IconDesigner.tsx'), 'utf8').includes('validatePathData'), 'IconDesigner path validation')
  assert.ok(desktopSrc.includes('<AppIcon'), 'desktop uses AppIcon')
  // AppIcon + IconDesigner 静态断言
  const appIconSrc = readFileSync(path.join(root, 'src/components/miniapp/AppIcon.tsx'), 'utf8')
  assert.ok(appIconSrc.includes('renderIconToPng') && appIconSrc.includes('defaultIconForName'), 'AppIcon renders on demand + default')
  const designerSrc = readFileSync(path.join(root, 'src/components/miniapp/IconDesigner.tsx'), 'utf8')
  assert.ok(designerSrc.includes('updateMiniAppIcon') && designerSrc.includes('loadKubaiPath') && designerSrc.includes('searchKubaiIcons'), 'IconDesigner kubai search + save')
  assert.ok(designerSrc.includes('data-testid="icon-designer-preview"'), 'IconDesigner preview canvas testid')
  // MINIAPP.md 工具计数/图标说明
  const miniappMd = readFileSync(path.join(root, 'MINIAPP.md'), 'utf8')
  assert.ok(miniappMd.includes('miniapp_set_icon') && miniappMd.includes('miniapp_generate_icon'), 'MINIAPP.md documents new icon tools')
  console.log('OK 11: Dock 排序纯函数（move/sort/persist/scroll）+ 图标存取 + 面板/桌面/设计器静态断言')
}


// 12. Owner 2026-12-31：miniapp_suspend / miniapp_resume WebMCP 工具（无 DOM/无截图 fallback）
// ===========================================================================
{
  // 建一个纯 Node 环境（无 DOM）会话用于工具面挂起/恢复测试
  const suspendSession = 'suspend-session'
  chatStore.useChatStore.setState({
    ready: true,
    sessions: [
      ...chat.getState().sessions.filter((item) => item.id !== suspendSession),
      { id: suspendSession, title: 'suspend', createdAt: Date.now(), updatedAt: Date.now() },
    ],
    activeId: suspendSession,
    sessionCache: {
      ...chat.getState().sessionCache,
      [suspendSession]: { id: suspendSession, title: 'suspend', createdAt: Date.now(), updatedAt: Date.now(), messages: [], rootMessageId: null },
    },
  })
  host.setActiveMiniAppSession(suspendSession)
  host.stopAllMiniApps()
  const record = {
    id: 'suspend-probe',
    name: 'suspend-probe',
    html: '<!doctype html><html><body><p>suspend</p></body></html>',
    injectedHtml: '<!doctype html><html><body><p>suspend</p></body></html>',
    originalHash: 'h',
    injectedHash: 'h',
    runtimeVersion: runtime.MINIAPP_RUNTIME_VERSION,
    originalBytes: 1,
    createdAt: 0,
    updatedAt: 0,
  }
  const runRes = await host.runMiniAppInSession('suspend-probe', suspendSession, { record })
  assert.equal(runRes.ok, true, JSON.stringify(runRes))
  const sid = runRes.instanceId
  // 无 DOM 环境 ensureInstanceFrameMount 返回 null（无 frame）→ 无可截图；挂起仍成功且 screenshot:false
  const suspTool = await execute('miniapp_suspend', { instanceId: sid })
  assert.equal(suspTool.outcome.ok, true, suspTool.outcome.text)
  assert.equal(suspTool.json.ok, true, JSON.stringify(suspTool.json))
  assert.equal(suspTool.json.instanceId, sid)
  assert.equal(suspTool.json.screenshot, false, 'no frame (Node) → screenshot false, still suspended')
  const afterSuspend = host.getInstance(sid)
  assert.equal(afterSuspend?.status, 'suspended', 'tool suspend sets status suspended')
  assert.ok(typeof afterSuspend?.suspendedAt === 'number', 'tool suspend records suspendedAt')
  assert.equal(host.getSessionRunningCount(suspendSession), 1, 'suspended instance remains in session count (slot limit)')
  // 幂等：再次 suspend 返回 screenshot 布尔且不改状态
  const suspAgain = await execute('miniapp_suspend', { instanceId: sid })
  assert.equal(suspAgain.json.ok, true)
  assert.equal(suspAgain.json.screenshot, false)
  // list_running 含 suspended 状态
  const listOut = await execute('miniapp_list_running', { sessionId: suspendSession })
  const listed = listOut.json.items.find((x) => x.instanceId === sid)
  assert.ok(listed, 'suspended instance listed by miniapp_list_running')
  assert.equal(listed.status, 'suspended', 'list_running reports status suspended')
  // resume 工具：重新装载 record → loading
  const resTool = await execute('miniapp_resume', { instanceId: sid })
  assert.equal(resTool.outcome.ok, true, resTool.outcome.text)
  assert.equal(resTool.json.ok, true, JSON.stringify(resTool.json))
  assert.equal(resTool.json.instanceId, sid)
  assert.equal(resTool.json.status, 'loading', 'miniapp_resume returns loading status')
  const afterResume = host.getInstance(sid)
  assert.equal(afterResume?.status, 'loading')
  assert.equal('screenshot' in (afterResume ?? {}), false)
  assert.equal('suspendedAt' in (afterResume ?? {}), false)
  // resume 后再挂起 + 幂等 runMiniAppInSession 命中 suspended 等价恢复
  await execute('miniapp_suspend', { instanceId: sid })
  assert.equal(host.getInstance(sid)?.status, 'suspended')
  const rerun = await host.runMiniAppInSession('suspend-probe', suspendSession, { record })
  assert.equal(rerun.ok, true, JSON.stringify(rerun))
  assert.equal(rerun.instanceId, sid, 'idempotent run keeps UUID')
  assert.equal(host.getInstance(sid)?.status, 'loading', 'runMiniAppInSession on suspended resumes (loading)')
  // run 工具命中 suspended 也等价恢复（走 miniapp_run 路径；必须使用真实 Imported app 以便按 id 取记录）
  host.stopMiniAppInstance(sid)
  const realCreated = await execute('miniapp_create', { html: HTML_EDIT.replace('Hello', 'Suspend'), name: 'suspend-real' })
  assert.equal(realCreated.json.ok, true, realCreated.outcome.text)
  const realId = realCreated.json.id
  const realRun = await execute('miniapp_run', { id: realId, sessionId: suspendSession })
  assert.equal(realRun.json.ok, true, JSON.stringify(realRun.json))
  const realInstance = realRun.json.instanceId
  await execute('miniapp_suspend', { instanceId: realInstance })
  assert.equal(host.getInstance(realInstance)?.status, 'suspended')
  const runTool = await execute('miniapp_run', { id: realId, sessionId: suspendSession })
  assert.equal(runTool.json.ok, true, JSON.stringify(runTool.json))
  assert.equal(runTool.json.instanceId, realInstance, 'miniapp_run on suspended keeps UUID')
  assert.equal(host.getInstance(realInstance)?.status, 'loading', 'miniapp_run on suspended resumes')
  // 用真实实例继续：stop 对 suspended 仍能移除
  await execute('miniapp_suspend', { instanceId: realInstance })
  assert.equal(host.getInstance(realInstance)?.status, 'suspended')
  const stopSuspended = await execute('miniapp_stop', { instanceId: realInstance })
  assert.equal(stopSuspended.json.ok, true)
  assert.equal(stopSuspended.json.stopped, 1, 'miniapp_stop removes suspended instance')
  assert.equal(host.getInstance(realInstance), undefined, 'suspended instance removed after stop')
  assert.equal(host.getSessionRunningCount(suspendSession), 0)
  // 未知 instanceId 错误
  const unknownSuspend = await execute('miniapp_suspend', { instanceId: 'no-such-instance' })
  assert.equal(unknownSuspend.outcome.ok, true)
  assert.equal(unknownSuspend.json.error, 'MINIAPP_INSTANCE_NOT_FOUND')
  const unknownResume = await execute('miniapp_resume', { instanceId: 'no-such-instance' })
  assert.equal(unknownResume.outcome.ok, true)
  assert.equal(unknownResume.json.error, 'MINIAPP_INSTANCE_NOT_FOUND')
  // 挂起占满每会话 4 槽位：4 个 suspended 后第 5 个 run 被拒 MINIAPP_LIMIT_REACHED
  host.stopAllMiniApps()
  for (let i = 0; i < 4; i += 1) {
    const r = await host.runMiniAppInSession(`susp-limit-${i}`, suspendSession, {
      record: { ...record, id: `susp-limit-${i}`, name: `susp-limit-${i}` },
    })
    assert.equal(r.ok, true, JSON.stringify(r))
    await execute('miniapp_suspend', { instanceId: r.instanceId })
  }
  const fifth = await host.runMiniAppInSession('susp-limit-over', suspendSession, {
    record: { ...record, id: 'susp-limit-over', name: 'over' },
  })
  assert.equal(fifth.ok, false)
  assert.equal(fifth.code, 'MINIAPP_LIMIT_REACHED', 'suspended instances occupy the 4 slots')
  host.stopAllMiniApps()
  // P1-2（复核）：run 命中 suspended 且恢复失败（record 已丢失 → MINIAPP_NOT_FOUND）必须返回 ok:false，
  // 不得假成功；且移除该悬挂条目（不残留 suspended 幽灵）
  const ghostId = 'ghost-suspended-1'
  host.useMiniApp.setState((state) => ({
    instances: {
      ...state.instances,
      [suspendSession]: [
        ...(state.instances[suspendSession] ?? []),
        {
          instanceId: ghostId,
          appId: 'ghost-app',
          sessionId: suspendSession,
          status: 'suspended',
          title: '',
          actions: [],
          state: null,
          error: null,
          suspendedAt: Date.now(),
        },
      ],
    },
  }))
  assert.equal(host.getSessionRunningCount(suspendSession), 1, 'precondition: ghost suspended instance present')
  const ghostRun = await host.runMiniAppInSession('ghost-app', suspendSession, {
    record: { ...record, id: 'ghost-app', name: 'ghost-app' },
  })
  assert.equal(ghostRun.ok, false, 'P1-2: run on suspended with missing record returns ok:false (no false success)')
  assert.equal(ghostRun.code, 'MINIAPP_NOT_FOUND', 'P1-2: failure code propagated from resumeMiniAppInstance')
  assert.ok(typeof ghostRun.message === 'string' && ghostRun.message.length > 0, 'P1-2: failure message present')
  assert.equal('instanceId' in ghostRun, false, 'P1-2: failed result does not claim instanceId success shape')
  assert.equal(host.getInstance(ghostId), undefined, 'P1-2: failed suspended entry removed (no ghost left)')
  assert.equal(host.getSessionRunningCount(suspendSession), 0, 'P1-2: session instance count back to 0')
  // P2-1/P2-3：聚焦回退排除 suspended——仅剩 suspended 实例时 currentMirror/getOpenMiniApp 为 null
  const onlySusp = await host.runMiniAppInSession('only-susp', suspendSession, {
    record: { ...record, id: 'only-susp', name: 'only-susp' },
  })
  assert.equal(onlySusp.ok, true)
  await host.suspendMiniAppInstance(onlySusp.instanceId)
  assert.equal(host.getInstance(onlySusp.instanceId)?.status, 'suspended')
  assert.equal(host.getOpenMiniApp(), null, 'P2-1: only suspended instances → getOpenMiniApp null (no dead target)')
  assert.equal(host.getFocusedMiniAppInstanceId(), null, 'P2-3: focus fallback excludes suspended → null')
  // 切会话后聚焦回退也排除 suspended：在两个会话间切换，仅 suspended 的会话不回退挂起实例
  host.setActiveMiniAppSession(null)
  host.setActiveMiniAppSession(suspendSession)
  assert.equal(host.getFocusedMiniAppInstanceId(), null, 'P2-3: setActiveMiniAppSession fallback excludes suspended')
  assert.equal(host.getOpenMiniApp(), null, 'P2-3: no mirror for suspended-only session')
  host.stopAllMiniApps()
  host.setActiveMiniAppSession(null)
  console.log('OK 12: miniapp_suspend/miniapp_resume 工具面（suspended 状态、list_running、幂等恢复、stop 移除、未知实例错误、挂起占槽位）')
}

// ---------------------------------------------------------------------------
// 13. 启动壳静态断言（合并后）：main.tsx / boot/* 不静态 import 内核模块；kernel.tsx 为动态 import 目标
// ---------------------------------------------------------------------------
{
  const readSrc11 = (rel) => readFileSync(path.join(root, rel), 'utf8')
  const mainSrc = readSrc11('src/main.tsx')
  assert.ok(mainSrc.includes("from './boot/BootShell.js'"), 'main.tsx renders BootShell')
  assert.ok(mainSrc.includes('scheduleKernelLoad'), 'main.tsx schedules deferred kernel load')
  assert.ok(!/from ['"][^'"]*\/App\.js['"]/.test(mainSrc), 'main.tsx must not statically import App.js')
  assert.ok(!mainSrc.includes('ensureKatex'), 'main.tsx must not eager-call ensureKatex')
  assert.ok(!/from ['"][^'"]*services\/chat\/store/.test(mainSrc), 'main.tsx must not import chat store')
  const bootDir = path.join(root, 'src/boot')
  const bootFiles = readdirSync(bootDir).filter((f) => /\.(tsx?|css)$/.test(f))
  assert.ok(bootFiles.length >= 5, `boot/ should contain BootShell/bootState/kernelLoader/draftDb/shellData/CSS (got ${bootFiles.join(',')})`)
  for (const file of bootFiles) {
    const src = readFileSync(path.join(bootDir, file), 'utf8')
    for (const pattern of [
      /from ['"][^'"]*\/app\/App\.js['"]/,
      /from ['"][^'"]*services\/chat\/store\.js['"]/,
      /from ['"][^'"]*services\/chat\/db\.js['"]/,
      /from ['"][^'"]*services\/chat\/branches\.js['"]/,
      /from ['"][^'"]*services\/chat\/reply\.js['"]/,
      /from ['"][^'"]*services\/miniapp\//,
      /from ['"][^'"]*services\/trade\//,
      /from ['"][^'"]*services\/dm\//,
      /from ['"][^'"]*services\/comm\//,
      /from ['"][^'"]*services\/markdown\//,
      /from ['"][^'"]*components\/messages\//,
      /from ['"][^'"]*components\/sider\/Sider\.js['"]/,
      /from ['"][^'"]*components\/chatInput\/ChatInput\.js['"]/,
      /from ['"][^'"]*components\/session\/SessionView\.js['"]/,
      /from ['"]['"]katex/,
      /from ['"]['"]mermaid/,
      /from ['"]['"]kubai-icons-react/,
      /from ['"][^'"]*\/lint\//,
      /from ['"][^'"]*services\/hive\.js['"]/,
      /from ['"][^'"]*services\/config\.js['"]/,
    ]) {
      assert.ok(!pattern.test(src), `src/boot/${file} must not statically import kernel module ${pattern}`)
    }
  }
  // kernel 入口静态 import App + store，动态入口用 webpackChunkName kernel
  const kernelSrc = readSrc11('src/kernel.tsx')
  assert.ok(kernelSrc.includes("from './app/App.js'"), 'kernel.tsx imports App')
  assert.ok(kernelSrc.includes("from './services/chat/store.js'"), 'kernel.tsx imports chat store')
  const loaderSrc = readSrc11('src/boot/kernelLoader.ts')
  const kernelImportSrc = readSrc11('src/boot/kernelImport.ts')
  assert.ok(
    kernelImportSrc.includes("import(/* webpackChunkName: \"kernel\" */ '../kernel.js')"),
    'kernelImport dynamically imports kernel chunk (webpackChunkName kernel)'
  )
  assert.ok(loaderSrc.includes('importKernelModule'), 'kernelLoader loads kernel via kernelImport (injectable for probes)')
  assert.ok(mainSrc.includes("setBootPhase('shell')"), 'main sets bootPhase=shell at startup')
  assert.ok(loaderSrc.includes("setBootPhase('kernel')"), 'kernelLoader sets bootPhase=kernel after takeover')
  // 移动端壳与完整 App 同款视口处理（iOS 键盘不遮输入框）+ 抽屉收起按钮 mobile 分支关闭抽屉（不写 desktop siderCollapsed）
  const shellViewportSrc = readSrc11('src/boot/BootShell.tsx')
  assert.ok(shellViewportSrc.includes('useMobileViewport(isMobile)') && shellViewportSrc.includes('usePreventPageScroll(isMobile)'), 'shell hooks mobile viewport/prevent page scroll like App')
  assert.ok(shellViewportSrc.includes('if (mobile) {') && shellViewportSrc.includes('onClose?.()'), 'shell drawer collapse closes drawer on mobile/tablet')
  assert.ok(shellViewportSrc.includes('mobile onClose={onClose}'), 'ShellSiderDrawer passes mobile+onClose into ShellSessionList')
  assert.ok(shellViewportSrc.includes("t('bootKernelLoadFailed')") && !shellViewportSrc.includes("bootKernelLoadFailed', { message"), 'shell error copy is fixed friendly text (no raw message interpolation)')
  // queuedFlush 先等配置再 take 队列（P0-1）：配置未就绪分支不回填前不清空 pendingSends
  const flushSrc = readSrc11('src/services/chat/queuedFlush.ts')
  const waitIdx = flushSrc.indexOf('const runtimeReady = await waitForRuntimeReady(')
  const takeIdx = flushSrc.indexOf('const pending = takePendingSends()')
  const restoreIdx = flushSrc.indexOf('restorePendingSendsToDrafts()')
  assert.ok(waitIdx > 0 && restoreIdx > waitIdx, 'queuedFlush waits for runtime config before gate restore (P0-1 order)')
  assert.ok(takeIdx > waitIdx && takeIdx > restoreIdx, 'queuedFlush takes pending only after config ready (P0-1 order)')
  assert.ok(flushSrc.includes('restorePendingSendsToDrafts()') && flushSrc.includes("translate('bootQueuedSendRestored')"), 'queuedFlush restores pending snapshots + toast when config not ready')
  // schema v15 = v14 channels/hostRoutes + v15 drafts；activeId localStorage key 存在共享层
  const schemaSrc = readSrc11('src/services/chat/schema.ts')
  assert.ok(schemaSrc.includes('CHAT_DEMO_DB_VERSION = 15'), 'schema v15 bumped')
  assert.ok(schemaSrc.includes("db.createObjectStore('drafts', { keyPath: 'key' })") || schemaSrc.includes("createObjectStore('drafts', { keyPath: 'key' })"), 'schema creates drafts store')
  assert.ok(schemaSrc.includes("createObjectStore('channels', { keyPath: 'key' })") && schemaSrc.includes("createObjectStore('hostRoutes', { keyPath: 'key' })"), 'schema keeps v14 channels/hostRoutes stores')
  assert.ok(schemaSrc.includes('LocalChannelRecord') && schemaSrc.includes('LocalHostRouteRecord'), 'schema keeps channel/hostRoute record types')
  const activeSrc = readSrc11('src/services/chat/activeSession.ts')
  assert.ok(activeSrc.includes('chat-demo:active-session-id'), 'activeSession localStorage key')
  // i18n 新键 zh/en 同步
  const zh11 = readSrc11('src/i18n/zh.ts')
  const en11 = readSrc11('src/i18n/en.ts')
  for (const key of ['bootShellRestoring', 'bootKernelLoading', 'bootKernelLoadFailed', 'bootKernelLoadTimeout', 'bootKernelRetrying', 'bootQueuedStatus', 'bootQueuedSendRestored']) {
    assert.ok(zh11.includes(`${key}:`) && en11.includes(`${key}:`), `boot i18n key ${key} in zh+en`)
  }
  // BootShell 关键 testid
  const shellSrc = readSrc11('src/boot/BootShell.tsx')
  for (const id of ['boot-chat-input', 'boot-session-list', 'boot-session-item', 'boot-kernel-loading', 'boot-queued-message', 'boot-queued-status', 'boot-kernel-error', 'boot-kernel-retry', 'boot-sider-open', 'boot-sider-collapse', 'boot-collapsed-open', 'boot-collapsed-new']) {
    assert.ok(shellSrc.includes(`"${id}"`), `BootShell missing data-testid ${id}`)
  }
  assert.ok(shellSrc.includes("welcomeMessageChat250808"), 'shell welcome shows welcomeMessageChat250808')
  assert.ok(shellSrc.includes('groupSessions'), 'shell session list reuses groupSessions')
  console.log('OK 13: 启动壳静态断言（main/boot 不静态 import 内核；kernel 动态 chunk；schema v15 union/activeId/i18n/testid）')
}

console.log('PROBE PASS: miniapp-shell（env/screenshot 协议 + 编辑工具 + lint 自动返回 + iframe 白名单 + 移动端 shell 静态 + 截屏临时显示 + 面板 resize/并排 + Dock/桌面/设计器/图标 + 挂起/恢复 + 启动壳静态）全部通过')
process.exit(0)
