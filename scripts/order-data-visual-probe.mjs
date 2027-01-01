/**
 * 订单数据可视化探针（change chat-order-data-visual）：
 *   node scripts/order-data-visual-probe.mjs            # Node 纯函数 + 真实 Chrome CDP 全量
 *   node scripts/order-data-visual-probe.mjs --mutate=<name>   # 反向突变自证（子进程，文件逐次还原）
 *
 * Node 段：orderDataModel 纯函数（parseOrderDataView / describeDeliverValue / parseDeliverFields /
 *   deliverFieldsToPayload / validateDeliverFields / 编辑器状态机 / defaultDeliverPayload /
 *   resolveDeliverSubmit 非法 JSON·重复键·空键·非法数字阻止）。
 * Chrome 段（端口 13699 / CDP 9349，真实构建 + mock Hive API + 真实 IDB 写入）：
 *   - 卖家订单（paid，买家用真实 ML-KEM 密钥加密输入 {a:2,b:3} 到商户口令公钥）：
 *     点「解密买家输入」→ 密码对话框 → 真实解锁 → 买家输入结构化展示（有 trade-order-sum `2 + 3 = 5`，
 *     默认无 JSON pre）；发货编辑器默认可视化（无 trade-order-deliver-payload textarea，行 result=5、a=2、b=3）；
 *     可视化改值 + 加字段 + 加数字/布尔字段 → 发货 → 从 IDB 读 deliveryCipher 用买家私钥解密，断言 payload 等价；
 *     高级 JSON 往返：写嵌套数组/对象 → 切回可视化显示 extras 摘要（describeDeliverValue）→ 再切 JSON 往返保留；
 *   - 卖家订单 2（paid）：非法 JSON 阻止发货（状态保持 paid、错误可见、文本保留）；重复键/非法数字阻止；
 *   - 买家订单（paid，deliveryCipher 用买家临时公钥加密 {wish, play, picks[], summary}）：
 *     点「查看发货结果」→ 结构化键值行 + 数组芯片列表 + 默认无 JSON；点「查看 JSON」才出现 pre；
 *     复制按钮存在；再次点击收起；
 *   - 四档视口（375×667 / 390×844 / 768×1024 / 1440×900）无横向溢出/按钮单行/移动端触控热区 ≥44px + 截图；
 *     深色主题截图。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmpRoot = path.join(root, 'tmp', 'order-data-visual-probe')
const shotDir = '/private/tmp/order-data-visual-shots'
const mutateArg = process.argv.find((arg) => arg.startsWith('--mutate='))
const mutateMode = mutateArg ? mutateArg.slice('--mutate='.length) : null
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

const MUTATIONS = {
  'allow-invalid-json-submit': {
    file: 'src/components/trade/orderDataModel.ts',
    apply: (text) =>
      text.replace(
        "  if (state.mode === 'json') {\n    const parsed = parseDeliverJson(state.jsonText)\n    if (!parsed.ok) {\n      return { ok: false, error: parsed.error }\n    }",
        "  if (state.mode === 'json') {\n    const parsed = parseDeliverJson(state.jsonText)\n    if (!parsed.ok) {\n      return { ok: true, payload: {} }\n    }"
      ),
  },
  'default-json-mode': {
    file: 'src/components/trade/orderDataModel.ts',
    apply: (text) =>
      text.replace(
        "  return {\n    mode: 'visual',\n    fields: model.fields,\n    extras: model.extras,\n    order: model.order,\n    jsonText: '',\n    error: null,\n    typeHints: {},\n  }",
        "  return {\n    mode: 'json',\n    fields: model.fields,\n    extras: model.extras,\n    order: model.order,\n    jsonText: JSON.stringify(payload ?? {}),\n    error: null,\n    typeHints: {},\n  }"
      ),
  },
  'toggle-counts-as-edit': {
    file: 'src/components/trade/OrdersTab.tsx',
    apply: (text) =>
      text.replace(
        '  const toggleDeliverMode = () => {\n    setDeliverState((state) =>',
        '  const toggleDeliverMode = () => {\n    deliverTouchedRef.current = true\n    setDeliverState((state) =>'
      ),
  },
  'drop-extras': {
    file: 'src/components/trade/orderDataModel.ts',
    apply: (text) =>
      text.replace(
        '  for (const key of model.order) {\n    if (extrasKeys.has(key)) {\n      setOwn(out, key, model.extras[key])\n      emitted.add(key)',
        '  for (const key of model.order) {\n    if (extrasKeys.has(key)) {\n      emitted.add(key)'
      ),
  },
  'view-raw-json-default': {
    file: 'src/components/trade/OrderDataView.tsx',
    apply: (text) => text.replace('const [jsonOpen, setJsonOpen] = useState(false)', 'const [jsonOpen, setJsonOpen] = useState(true)'),
  },
}

if (mutateMode) {
  const mutation = MUTATIONS[mutateMode]
  assert.ok(mutation, `未知突变: ${mutateMode}`)
  const filePath = path.join(root, mutation.file)
  const original = readFileSync(filePath, 'utf8')
  const patched = mutation.apply(original)
  assert.notEqual(patched, original, `突变 ${mutateMode} 未生效（替换目标不存在）`)
  writeFileSync(filePath, patched)
  let result = null
  try {
    result = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, ORDER_DATA_VISUAL_NO_MUTATION: '1' },
      timeout: 600_000,
    })
  } finally {
    writeFileSync(filePath, original)
  }
  if (!result || result.status === 0) {
    console.error(`MUTATION SURVIVED: ${mutateMode}`)
    process.exit(1)
  }
  console.log(`MUTATION KILLED: ${mutateMode} (exit=${result.status})`)
  console.log((result.stderr || result.stdout || '').split('\n').slice(-6).join('\n'))
  process.exit(0)
}

rmSync(tmpRoot, { recursive: true, force: true })
mkdirSync(tmpRoot, { recursive: true })
mkdirSync(shotDir, { recursive: true })

// ---------------------------------------------------------------------------
// 1. Node 纯函数断言（rspack node bundle：orderDataModel + tradeFormat + e2ee）
// ---------------------------------------------------------------------------
const nodeOut = path.join(tmpRoot, 'bundle')
mkdirSync(nodeOut, { recursive: true })
const nodeEntry = path.join(tmpRoot, 'entry.ts')
writeFileSync(
  nodeEntry,
  `export * as model from '${root.replace(/\\/g, '/')}/src/components/trade/orderDataModel.ts'
export * as fmt from '${root.replace(/\\/g, '/')}/src/components/trade/tradeFormat.ts'
export * as e2ee from '${root.replace(/\\/g, '/')}/src/services/e2ee/index.ts'
export * as tradeCrypto from '${root.replace(/\\/g, '/')}/src/services/trade/crypto.ts'
`
)
execFileSync(path.join(root, 'node_modules', '.bin', 'rspack'), ['build', '-c', path.join(root, 'scripts', 'dm-service-probe.config.cjs')], {
  cwd: root,
  stdio: 'pipe',
  env: {
    ...process.env,
    DM_PROBE_ROOT: root,
    DM_PROBE_OUT: nodeOut,
    DM_PROBE_ENTRY: nodeEntry,
  },
})
rmSync(nodeEntry, { force: true })
const requireProbe = createRequire(import.meta.url)
const { model, fmt, e2ee, tradeCrypto } = requireProbe(path.join(nodeOut, 'probe.cjs'))

{
  // ---- 1a. parseOrderDataView：对象/数组/嵌套/标量/null + schema 标签 ----
  const schemaFields = [{ name: 'wish', label: '愿望内容', type: 'string', required: true }]
  const view = model.parseOrderDataView(
    { wish: '中奖', picks: ['06', '08'], nested: { ok: true, n: 3 }, nothing: null, count: 2 },
    schemaFields
  )
  assert.equal(view.kind, 'object')
  assert.equal(view.count, 5)
  const [wishNode, picksNode, nestedNode, nullNode, countNode] = view.children
  assert.equal(wishNode.kind, 'scalar')
  assert.equal(wishNode.label, '愿望内容', 'schema 标签优先')
  assert.equal(wishNode.value, '中奖')
  assert.equal(wishNode.valueType, 'string')
  assert.equal(picksNode.kind, 'list')
  assert.equal(picksNode.label, '选号', '已知键标签')
  assert.equal(picksNode.count, 2)
  assert.equal(picksNode.items[0].value, '06')
  assert.equal(nestedNode.kind, 'object')
  assert.equal(nestedNode.children[0].valueType, 'boolean')
  assert.equal(nestedNode.children[0].value, '是')
  assert.equal(nestedNode.children[1].valueType, 'number')
  assert.equal(nestedNode.children[1].value, '3')
  assert.equal(nullNode.kind, 'scalar')
  assert.equal(nullNode.value, '—', 'null 显示占位而非 null 字面量')
  assert.equal(nullNode.valueType, 'null')
  assert.equal(countNode.value, '2')
  // 顶层数组/标量
  const arrView = model.parseOrderDataView([1, 'x'])
  assert.equal(arrView.kind, 'list')
  assert.equal(arrView.count, 2)
  const scalarView = model.parseOrderDataView('hi')
  assert.equal(scalarView.kind, 'scalar')
  assert.equal(scalarView.label, '')
  // 未知数据安全
  assert.equal(model.parseOrderDataView(undefined).value, '—')
  console.log('OK 1a: parseOrderDataView 对象/数组/嵌套/null/schema 标签断言通过')

  // ---- 1b. describeDeliverValue 摘要（非 JSON 字面量） ----
  assert.equal(model.describeDeliverValue(['06', '08', '13']), '共 3 项：06、08、13')
  assert.ok(model.describeDeliverValue(new Array(10).fill('x')).startsWith('共 10 项：'), '长列表含计数与省略')
  assert.equal(model.describeDeliverValue({ wish: 'x', play: 'dlt' }), '含 2 个字段：wish、play')
  assert.equal(model.describeDeliverValue(null), '空值')
  assert.equal(model.describeDeliverValue([]), '空列表')
  assert.equal(model.describeDeliverValue({}), '空对象')
  assert.ok(!model.describeDeliverValue({ a: { b: 1 } }).includes('{'), '摘要不得是 JSON 字面量')
  console.log('OK 1b: describeDeliverValue 摘要断言通过')

  // ---- 1c. parseDeliverFields / deliverFieldsToPayload 往返（标量行 + extras 有序保留） ----
  const payload = {
    result: 5,
    a: 2,
    b: 3,
    picks: ['06', '08'],
    meta: { ok: true },
    empty: null,
    flag: false,
    note: 'hello',
  }
  const parsed = model.parseDeliverFields(payload)
  assert.deepEqual(parsed.order, ['result', 'a', 'b', 'picks', 'meta', 'empty', 'flag', 'note'])
  assert.deepEqual(
    parsed.fields.map((f) => f.key),
    ['result', 'a', 'b', 'flag', 'note']
  )
  assert.equal(parsed.fields[0].type, 'number')
  assert.equal(parsed.fields[0].value, '5')
  assert.equal(parsed.fields[3].type, 'boolean')
  assert.equal(parsed.fields[3].value, 'false')
  assert.deepEqual(Object.keys(parsed.extras), ['picks', 'meta', 'empty'])
  const roundtrip = model.deliverFieldsToPayload(parsed)
  assert.deepEqual(Object.keys(roundtrip), ['result', 'a', 'b', 'picks', 'meta', 'empty', 'flag', 'note'], '键序与 extras 往返保留')
  assert.deepEqual(roundtrip, payload, '往返后 payload 一致')
  // 非对象输入 → 单行 result
  const fromScalar = model.parseDeliverFields('ok')
  assert.equal(fromScalar.fields[0].key, 'result')
  assert.equal(fromScalar.fields[0].value, 'ok')
  const fromNull = model.parseDeliverFields(null)
  assert.equal(fromNull.fields[0].value, '已交付')
  // 新增字段按行序追加在 extras 之后
  const added = model.deliverFieldsToPayload({
    fields: [...parsed.fields, { key: 'extra2', type: 'string', value: 'v' }],
    extras: parsed.extras,
    order: parsed.order,
  })
  assert.deepEqual(Object.keys(added).slice(-1), ['extra2'])
  console.log('OK 1c: parseDeliverFields / deliverFieldsToPayload 往返断言通过')

  // ---- 1d. 行级校验 ----
  const bad = model.validateDeliverFields(
    [
      { key: '', type: 'string', value: 'x' },
      { key: 'dup', type: 'string', value: '1' },
      { key: 'dup', type: 'number', value: 'abc' },
      { key: 'picks', type: 'boolean', value: 'maybe' },
      { key: 'ok', type: 'number', value: '3.5' },
    ],
    { picks: ['x'] }
  )
  assert.equal(bad.ok, false)
  assert.ok(bad.errors.some((e) => e.index === 0 && e.key === 'key' && e.message.includes('请填写')), '空键报错')
  assert.ok(bad.errors.some((e) => e.index === 2 && e.key === 'key' && e.message.includes('重复')), '重复键报错')
  assert.ok(bad.errors.some((e) => e.index === 2 && e.key === 'value' && e.message.includes('数字')), '非法数字报错')
  assert.ok(bad.errors.some((e) => e.index === 3 && e.key === 'key' && e.message.includes('结构化内容')), '与 extras 冲突报错')
  assert.ok(bad.errors.some((e) => e.index === 3 && e.key === 'value' && e.message.includes('true/false')), '布尔非法报错')
  assert.ok(!bad.errors.some((e) => e.index === 4), '合法数字行无错')
  const errMap = model.deliverFieldErrors(
    [
      { key: 'a', type: 'number', value: 'x' },
      { key: 'a', type: 'string', value: '' },
    ],
    {}
  )
  assert.ok(errMap.get(0)?.value && errMap.get(1)?.key, 'deliverFieldErrors 按行聚合')
  console.log('OK 1d: validateDeliverFields 校验断言通过')

  // ---- 1e. 默认发货 payload 三分支 ----
  const schemaFmt = fmt.parseInputSchema({
    fields: [
      { name: 'a', label: 'A', type: 'number' },
      { name: 'b', label: 'B', type: 'number' },
      { name: 'wish', label: 'W', type: 'string' },
    ],
  })
  assert.ok(model.schemaLabelMap(schemaFmt).get('wish') === 'W')
  assert.deepEqual(model.defaultDeliverPayload({ a: 2, b: 3 }), { result: 5, a: 2, b: 3 })
  assert.deepEqual(model.defaultDeliverPayload({ wish: 'x' }), { result: { wish: 'x' } })
  assert.equal(model.defaultDeliverPayload(null).result, '已交付')
  console.log('OK 1e: defaultDeliverPayload 三分支语义保持')

  // ---- 1f. 编辑器状态机：可视化 ↔ JSON 双向、extras 保留、非法 JSON 阻止 ----
  const state = model.createDeliverEditorState({ result: 5, a: 2, b: 3, picks: ['06', '08'] })
  assert.equal(state.mode, 'visual', '默认 visual')
  assert.equal(state.jsonText, '', '默认无 JSON 文本')
  assert.equal(state.fields.length, 3)
  assert.deepEqual(Object.keys(state.extras), ['picks'])
  // 改值/加字段
  let next = model.patchDeliverField(state, 0, { value: '8' })
  next = model.addDeliverField(next)
  next = model.patchDeliverField(next, 3, { key: 'note', value: 'hello' })
  const resolvedVisual = model.resolveDeliverSubmit(next)
  assert.equal(resolvedVisual.ok, true)
  assert.deepEqual(resolvedVisual.payload, { result: 8, a: 2, b: 3, picks: ['06', '08'], note: 'hello' })
  // 切 JSON
  const jsonState = model.switchDeliverToJson(next)
  assert.equal(jsonState.mode, 'json')
  assert.ok(jsonState.jsonText.includes('"picks"'), '切 JSON 含 extras')
  assert.ok(jsonState.jsonText.includes('"note": "hello"'))
  // 改 JSON：加嵌套 + 改值
  const editedJson = JSON.stringify(
    { result: 'done', nested: { ok: true, list: [1, 2, 3] }, picks: ['01', '02'] },
    null,
    2
  )
  let jsonEdited = model.setDeliverJsonText(jsonState, editedJson)
  assert.equal(jsonEdited.error, null, '合法 JSON 无错')
  const backVisual = model.switchDeliverToVisual(jsonEdited)
  assert.equal(backVisual.mode, 'visual')
  assert.equal(backVisual.fields.length, 1)
  assert.equal(backVisual.fields[0].key, 'result')
  assert.equal(backVisual.fields[0].type, 'string')
  assert.deepEqual(Object.keys(backVisual.extras), ['nested', 'picks'])
  const jsonAgain = model.switchDeliverToJson(backVisual)
  assert.deepEqual(JSON.parse(jsonAgain.jsonText), JSON.parse(editedJson), '可视化↔JSON 往返保留全部键与嵌套')
  // 非法 JSON：留在 JSON 模式、错误可读、文本保留、提交阻止
  let badJson = model.setDeliverJsonText(jsonState, '{bad')
  assert.ok(badJson.error && badJson.error.includes('JSON'), '非法 JSON 即时错误可读')
  const stayed = model.switchDeliverToVisual(badJson)
  assert.equal(stayed.mode, 'json', '非法 JSON 留在 JSON 模式')
  assert.equal(stayed.jsonText, '{bad', '文本保留')
  const badResolve = model.resolveDeliverSubmit(badJson)
  assert.equal(badResolve.ok, false, '非法 JSON 阻止提交')
  assert.ok(model.validateDeliverEditorState(badJson))
  // 非对象 JSON 拒绝
  const arrJson = model.setDeliverJsonText(jsonState, '[1,2]')
  assert.equal(model.resolveDeliverSubmit(arrJson).ok, false, '顶层数组拒绝，要求对象')
  assert.ok(model.validateDeliverEditorState(arrJson))
  // JSON 模式字段校验不绕过：单键对象提交通过
  const singleJson = model.setDeliverJsonText(jsonState, '{"result": "x"}')
  assert.equal(model.resolveDeliverSubmit(singleJson).ok, true, '合法单键 JSON 可提交')
  // 已知限制（与旧 JSON.parse 一致）：JSON 重复键后者覆盖，不阻止；仅在注释与设计中记录
  const dupKeysJson = model.setDeliverJsonText(jsonState, '{"a": 1, "a": 2}')
  const dupKeysResolved = model.resolveDeliverSubmit(dupKeysJson)
  assert.equal(dupKeysResolved.ok, true, '重复键 JSON 按 JSON.parse 语义后者覆盖')
  assert.deepEqual(dupKeysResolved.payload, { a: 2 }, '重复键后者覆盖（旧行为一致）')
  // 空文本 → 非法（与改造前 JSON.parse('') 抛错阻止发货的行为一致）
  const emptyJson = model.setDeliverJsonText(jsonState, '   ')
  const emptyResolved = model.resolveDeliverSubmit(emptyJson)
  assert.equal(emptyResolved.ok, false, '空 JSON 文本阻止发货')
  assert.ok(emptyJson.error && emptyJson.error.includes('JSON'), '空文本错误可读')
  // __proto__ 等特殊键：作为自有用键保留，不污染原型
  const protoPayload = model.deliverFieldsToPayload({
    fields: [{ key: '__proto__', type: 'string', value: 'x' }],
    extras: {},
    order: [],
  })
  assert.equal(Object.prototype.hasOwnProperty.call(protoPayload, '__proto__'), true, '__proto__ 作为自有键保留')
  assert.equal(JSON.stringify(protoPayload).includes('"__proto__"'), true, '序列化保留 __proto__ 键')
  assert.equal(({}).x, undefined, '原型未污染')
  const protoView = model.parseOrderDataView(JSON.parse('{"__proto__": "p", "ok": 1}'))
  assert.ok(protoView.children.some((c) => c.key === '__proto__' && c.value === 'p'), '视图保留 __proto__ 键')
  // 原型键不得作为标签（防 React 渲染对象/函数崩溃）
  for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
    const l = model.labelForKey(key)
    assert.equal(typeof l, 'string', `labelForKey(${key}) 必须是字符串`)
  }
  assert.equal(model.labelForKey('picks'), '选号', '已知键标签仍生效')
  // 深层/循环数据不得无限递归
  const deepData = JSON.parse('{"result":' + '['.repeat(200) + ']'.repeat(200) + '}')
  const deepView = model.parseOrderDataView(deepData)
  assert.equal(deepView.kind, 'object')
  assert.ok(JSON.stringify(deepView).length < 200000, '深层视图受深度保护')
  const circular = { a: null }
  circular.a = circular
  const circView = model.parseOrderDataView(circular)
  assert.ok(circView.children[0].value.includes('循环引用'), '循环引用有可读占位')
  assert.equal(model.describeDeliverValue(deepData).length < 200, true, 'describeDeliverValue 深层受深度保护')
  // 深层 JSON 模式提交仍可解析（不爆栈）
  const deepJsonState = model.setDeliverJsonText(jsonState, JSON.stringify({ result: deepData.result }))
  assert.equal(model.resolveDeliverSubmit(deepJsonState).ok, true, '深层 JSON 可提交')
  // 可视化校验失败阻止
  const invalidFields = model.patchDeliverField(state, 0, { key: '' })
  assert.equal(model.resolveDeliverSubmit(invalidFields).ok, false)
  const badNumber = model.patchDeliverField(state, 0, { type: 'number', value: 'oops' })
  assert.equal(model.resolveDeliverSubmit(badNumber).ok, false, '可视化非法数字阻止')
  // 键首尾空白：校验阻止（避免 JSON→可视化 trim 后键被改写而往返不恒等）
  const paddedKey = model.patchDeliverField(state, 0, { key: ' result ' })
  assert.equal(model.resolveDeliverSubmit(paddedKey).ok, false, '键首尾空白阻止提交')
  assert.ok(
    model.validateDeliverFields([{ key: ' a ', type: 'string', value: 'x' }]).errors.some((e) => e.message.includes('空白')),
    '首尾空白键有可读错误'
  )
  // result 主结果优先成卡片行（其余键保持原键序）
  const orderedView = model.parseOrderDataView({ wish: 'hi', result: 5, play: 'dlt' })
  assert.deepEqual(
    orderedView.children.map((c) => c.key),
    ['result', 'wish', 'play'],
    'result 主结果优先'
  )
  // 非法数字 → 切 JSON → 切回：类型按 typeHints 还原，提交仍被阻止（不静默降级为文本）
  const badNumState = model.patchDeliverField(state, 0, { type: 'number', value: 'abc' })
  const badNumJson = model.switchDeliverToJson(badNumState)
  assert.ok(badNumJson.jsonText.includes('"result": "abc"'), '切 JSON 保留字符串供编辑')
  assert.equal(badNumJson.typeHints.result, 'number', '记录非法数字行类型提示')
  const badNumBack = model.switchDeliverToVisual(badNumJson)
  assert.equal(badNumBack.fields[0].type, 'number', '切回可视化还原为数字类型')
  assert.equal(model.resolveDeliverSubmit(badNumBack).ok, false, '切回后仍阻止非法数字提交')
  // toggle
  assert.equal(model.toggleDeliverEditorMode(state).mode, 'json')
  assert.equal(model.toggleDeliverEditorMode(model.switchDeliverToJson(state)).mode, 'visual')
  // remove
  const removed = model.removeDeliverField(state, 0)
  assert.equal(removed.fields.length, 2)
  console.log('OK 1f: 编辑器状态机/往返/非法阻止断言通过')
}

// 保留 e2ee 引用（Chrome 段用真实密钥加解密）
assert.ok(typeof e2ee.generateKeyPair === 'function')
assert.ok(typeof tradeCrypto.encryptEnvelope === 'function')

// ---------------------------------------------------------------------------
// 2. Chrome CDP 探针
// ---------------------------------------------------------------------------
if (!existsSync(chromePath)) {
  console.log('SKIP 2: Chrome 不存在，跳过真实浏览器段')
  rmSync(tmpRoot, { recursive: true, force: true })
  process.exit(0)
}

const PORT = Number(process.env.ORDER_DATA_VISUAL_PROBE_PORT ?? 13699)
const CDP_PORT = Number(process.env.ORDER_DATA_VISUAL_CDP_PORT ?? 9349)
const ORIGIN = `http://127.0.0.1:${PORT}`
const distDir = path.join(root, 'dist')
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
    USER_HOST_TEMPLATE: `${ORIGIN}/u/{username}`,
  },
})

const A_ACCOUNT = { id: 'acc-alice', username: 'alice', displayName: 'Alice' }
const B_ACCOUNT = { id: 'acc-bob', username: 'bob', displayName: 'Bob' }
const PASSWORD = 'trade-pass-123456'
const ME_POINTS = {
  account: A_ACCOUNT,
  points: { balanceCents: 3000, groupKey: 'normal', groupName: '普通组', concurrency: 4 },
}

// 真实密钥材料（Node 侧 e2ee）：商户口令密钥对 + 买家临时密钥对
const goodsPair = e2ee.generateKeyPair()
const buyerPair = e2ee.generateKeyPair()
const sellerKek = await e2ee.deriveLocalVaultKek(A_ACCOUNT.id, PASSWORD)
const buyerKek = await e2ee.deriveLocalVaultKek(A_ACCOUNT.id, PASSWORD)
const goodsWrapped = await e2ee.wrapSecret(sellerKek, goodsPair.kemSecretKey)
const buyerKemWrapped = await e2ee.wrapSecret(buyerKek, buyerPair.kemSecretKey)
const verifier = await e2ee.createTradeVerifier(A_ACCOUNT.id, PASSWORD)

const SELLER_ORDER = {
  id: 'order-visual-seller',
  productId: 'prod-wish',
  productName: '许愿预测服务',
  sellerAccountId: A_ACCOUNT.id,
  sellerUsername: A_ACCOUNT.username,
  sellerDisplayName: A_ACCOUNT.displayName,
  buyerAccountId: B_ACCOUNT.id,
  buyerUsername: B_ACCOUNT.username,
  buyerDisplayName: B_ACCOUNT.displayName,
  priceCents: 100,
  status: 'paid',
  role: 'seller',
  buyerKemPub: buyerPair.publicKeyEnc,
  buyerInputCipher: await tradeCrypto.encryptEnvelope(goodsPair.publicKeyEnc, { a: 2, b: 3 }),
  createdAt: '2027-01-01T10:00:00.000Z',
  paidAt: '2027-01-01T10:01:00.000Z',
  deliveredAt: null,
  updatedAt: '2027-01-01T10:01:00.000Z',
}
const SELLER_ORDER_INVALID = {
  ...SELLER_ORDER,
  id: 'order-visual-seller-2',
  buyerInputCipher: await tradeCrypto.encryptEnvelope(goodsPair.publicKeyEnc, { wish: '再来一单' }),
  createdAt: '2027-01-01T10:02:00.000Z',
  paidAt: '2027-01-01T10:03:00.000Z',
  updatedAt: '2027-01-01T10:03:00.000Z',
}
const SELLER_ORDER_TOGGLE = {
  ...SELLER_ORDER,
  id: 'order-visual-seller-3',
  buyerInputCipher: await tradeCrypto.encryptEnvelope(goodsPair.publicKeyEnc, { a: 4, b: 6 }),
  createdAt: '2027-01-01T10:04:00.000Z',
  paidAt: '2027-01-01T10:05:00.000Z',
  updatedAt: '2027-01-01T10:05:00.000Z',
}
const WISH_DELIVERY = {
  wish: '希望大乐透中一次，祝我好运',
  play: 'dlt',
  model: 'ensemble',
  picks: ['06', '08', '13', '21', '32', '03', '10'],
  display: '前区 06 08 13 21 32 · 后区 03 10',
  summary: '综合加权：冷热均衡 + 遗漏回补 + 贝叶斯平滑',
  generatedAt: '2027-01-01T11:30:00.000Z',
}
const BUYER_ORDER = {
  id: 'order-visual-buyer',
  productId: 'prod-wish',
  productName: '许愿预测服务',
  sellerAccountId: B_ACCOUNT.id,
  sellerUsername: B_ACCOUNT.username,
  sellerDisplayName: B_ACCOUNT.displayName,
  buyerAccountId: A_ACCOUNT.id,
  buyerUsername: A_ACCOUNT.username,
  buyerDisplayName: A_ACCOUNT.displayName,
  priceCents: 100,
  status: 'delivered',
  role: 'buyer',
  buyerKemPub: buyerPair.publicKeyEnc,
  wrappedBuyerKemSecretKey: buyerKemWrapped,
  deliveryCipher: await tradeCrypto.encryptEnvelope(buyerPair.publicKeyEnc, WISH_DELIVERY),
  createdAt: '2027-01-01T09:00:00.000Z',
  paidAt: '2027-01-01T09:01:00.000Z',
  deliveredAt: '2027-01-01T09:02:00.000Z',
  updatedAt: '2027-01-01T09:02:00.000Z',
}
const PRODUCT_WISH = {
  id: 'prod-wish',
  sellerAccountId: A_ACCOUNT.id,
  sellerUsername: A_ACCOUNT.username,
  sellerDisplayName: A_ACCOUNT.displayName,
  name: '许愿预测服务',
  description: '测温/预测',
  priceCents: 100,
  inputSchema: {
    fields: [
      { name: 'wish', label: '愿望内容', type: 'string' },
      { name: 'a', label: '数字 A', type: 'number' },
      { name: 'b', label: '数字 B', type: 'number' },
    ],
  },
  status: 'active',
  kemPub: goodsPair.publicKeyEnc,
  createdAt: '2027-01-01T08:00:00.000Z',
  updatedAt: '2027-01-01T08:00:00.000Z',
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
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' })
  res.end(JSON.stringify(body))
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
  '.wasm': 'application/wasm',
}
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', ORIGIN)
  const pathname = url.pathname
  const method = req.method ?? 'GET'
  if (pathname.startsWith('/api/')) {
    if (pathname === '/api/chat/key/ensure' && method === 'POST') {
      return json(res, 200, { bound: true, apiKey: 'mock-key', baseUrl: `${ORIGIN}/v1`, groupKey: 'normal', groupName: '普通组', balanceCents: 3000, concurrency: 4 })
    }
    if (pathname === '/api/chat/config' && method === 'GET') {
      return json(res, 200, {
        config: { enabled: true, baseUrl: `${ORIGIN}/v1`, model: 'mock-model', models: [{ id: 'mock-model' }] },
        key: { bound: true, groupKey: 'normal', groupName: '普通组', balanceCents: 3000, concurrency: 4 },
        account: A_ACCOUNT,
      })
    }
    if (pathname === '/api/chat/public-config') {
      return json(res, 200, { enabled: true, baseUrl: `${ORIGIN}/v1`, model: 'mock-model', models: ['mock-model'] })
    }
    if (pathname === '/api/me/attributes/trade_password') {
      if (method === 'GET') {
        return json(res, 200, { key: 'trade_password', value: verifier, updatedAt: '2027-01-01T08:00:00.000Z' })
      }
      return json(res, 200, { key: 'trade_password', value: verifier, updatedAt: '2027-01-01T08:00:00.000Z' })
    }
    if (pathname === '/api/chat/points/me') {
      return json(res, 200, ME_POINTS)
    }
    if (pathname === '/api/chat/points/intents') {
      return json(res, 200, { items: [], total: 0 })
    }
    if (pathname === '/api/chat/points/ledger') {
      return json(res, 200, { items: [], total: 0 })
    }
    if (pathname === '/api/chat/users') {
      return json(res, 200, { items: [A_ACCOUNT, B_ACCOUNT], total: 2 })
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
      if (await evaluate(`Boolean(${expression})`)) return
    } catch {}
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timeout: ${label}`)
    }
    await sleep(120)
  }
}
const clickTestId = async (testid, index = 0) => {
  const ok = await evaluate(`(() => {
    const el = document.querySelectorAll('[data-testid="${testid}"]')[${index}];
    if (!el) return false;
    if (el.disabled) return false;
    el.click();
    return true;
  })()`)
  assert.ok(ok, `click ${testid}[${index}] 失败（元素不存在或禁用）`)
}
const scrollCardIntoView = async (selector) =>
  evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el) el.scrollIntoView({ block: 'center' }); return Boolean(el); })()`)
const setNativeValue = async (selector, value) => {
  const ok = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`)
  assert.ok(ok, `set value ${selector} 失败`)
}
const screenshot = async (name) => {
  const result = await send('Page.captureScreenshot', { format: 'png' })
  const file = path.join(shotDir, `${name}.png`)
  writeFileSync(file, Buffer.from(result.data, 'base64'))
  return file
}
const setViewport = async (width, height, mobile = false, dpr = 1) => {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile })
  await sleep(150)
}

const pageErrors = []
const shotFiles = []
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
      if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)))
      else entry.resolve(msg.result)
      return
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const text = msg.params?.exceptionDetails?.exception?.description ?? msg.params?.exceptionDetails?.text
      pageErrors.push(String(text))
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      const text = (msg.params.args ?? []).map((arg) => arg.value ?? arg.description ?? '').join(' ')
      if (text) pageErrors.push(text)
    }
  }
  await send('Page.enable')
  await send('Runtime.enable')
  await send('DOM.enable')
  await setViewport(1440, 900, false, 1)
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
  // 首屏 kernel 阶段偶发慢（<35s）：失败重载一次再等，避免单次冷启动抖动误判
  try {
    await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 35_000, 'kernel phase')
  } catch {
    await send('Page.navigate', { url: `${ORIGIN}/` })
    await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 35_000, 'kernel phase (retry)')
  }
  await waitFor(`document.querySelector('[data-testid="open-trade-panel"]')`, 20_000, 'sider trade entry')
  await sleep(400)

  // 写入真实本地数据（产品 + 商户口令密钥 + 卖家/买家订单），随后打开交易面板（refreshTrade 会读取本地库）
  const seed = {
    goodsKey: {
      accountId: A_ACCOUNT.id,
      kemPub: goodsPair.publicKeyEnc,
      wrappedKemSecretKey: goodsWrapped,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    product: PRODUCT_WISH,
    orders: [SELLER_ORDER, SELLER_ORDER_INVALID, SELLER_ORDER_TOGGLE, BUYER_ORDER],
  }
  // seller-4 由 2.5c 动态写入（避免初始种子过多卡片影响 2.1 的订单列表读数）
  const seeded = await evaluate(`(async () => {
    const seed = ${JSON.stringify(seed)};
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('chat-demo', 15);
      req.onupgradeneeded = () => {
        const d = req.result;
        const mk = (name, keyPath) => { if (!d.objectStoreNames.contains(name)) d.createObjectStore(name, { keyPath }); };
        for (const [n, k] of [['sessions','id'],['files','id'],['sessionsStaging','id'],['filesStaging','id'],['sessionSummaries','id'],['products','id'],['orders','id'],['deliveries','orderId'],['goodsKeys','accountId'],['sessionChunks','key'],['messageIndex','key'],['sessionCompactions','key'],['channels','key'],['hostRoutes','key'],['drafts','key']]) mk(n, k);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction(['products', 'orders', 'goodsKeys'], 'readwrite');
    await new Promise((resolve, reject) => {
      tx.objectStore('products').put(seed.product);
      for (const o of seed.orders) tx.objectStore('orders').put(o);
      tx.objectStore('goodsKeys').put(seed.goodsKey);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    return true;
  })()`)
  assert.equal(seeded, true, 'IDB 种子写入成功')

  // 打开交易视图 → 卖家订单区
  await clickTestId('open-trade-panel')
  await waitFor(`document.querySelector('[data-testid="trade-panel"]')`, 8_000, 'trade panel open')
  await waitFor(`document.querySelector('[data-testid="trade-seller-entry"]')`, 5_000, 'seller entry')
  await clickTestId('trade-seller-entry')
  await waitFor(`document.querySelector('[data-testid="trade-panel"]').getAttribute('data-role') === 'seller'`, 4_000, 'seller role')
  await clickTestId('trade-tab-orders')
  await waitFor(`document.querySelectorAll('[data-testid="trade-order-item"]').length >= 2`, 8_000, 'seller orders loaded')
  await sleep(300)
  shotFiles.push(await screenshot('01-seller-orders-initial'))

  // ---- 2.1 默认状态：订单卡片无裸 JSON textarea；发货编辑器默认可视化 ----
  const initial = await evaluate(`(() => {
    const card = document.querySelector('[data-testid="trade-order-item"][data-order-id="order-visual-seller"]');
    const editor = card.querySelector('[data-testid="trade-order-deliver-editor"]');
    const fields = [...editor.querySelectorAll('[data-testid^="trade-order-deliver-field-"][data-field-key]')].map((el) => ({
      key: el.getAttribute('data-field-key'),
      type: el.getAttribute('data-field-type'),
    }));
    const key0 = editor.querySelector('[data-testid="trade-order-deliver-key-0"]')?.value ?? '';
    const value0 = editor.querySelector('[data-testid="trade-order-deliver-value-0"]')?.value ?? '';
    return {
      cardFound: Boolean(card),
      editorFound: Boolean(editor),
      mode: editor?.getAttribute('data-mode') ?? '',
      hasBareJson: Boolean(editor?.querySelector('[data-testid="trade-order-deliver-payload"]')),
      fields,
      key0,
      value0,
      resultViewPresent: Boolean(card.querySelector('[data-testid="trade-order-input-result"]')),
      cardHasJsonToggle: Boolean(card.querySelector('[data-testid="trade-order-deliver-json-toggle"]')),
    };
  })()`)
  assert.equal(initial.editorFound, true, '卖家订单卡片有发货编辑器')
  assert.equal(initial.mode, 'visual', '发货编辑器默认可视化')
  assert.equal(initial.hasBareJson, false, '默认界面不得出现裸 JSON textarea')
  assert.equal(initial.resultViewPresent, false, '未解密时无买家输入视图')
  assert.deepEqual(
    initial.fields.map((f) => f.key),
    ['result'],
    '未解密默认只有 result 字段'
  )
  assert.equal(initial.value0, '已交付', '默认 payload {result: 已交付}')
  assert.equal(initial.key0, 'result')
  assert.equal(initial.cardHasJsonToggle, true, '应有高级 JSON 开关')
  console.log('OK 2.1: 订单初始态默认可视化/无裸 JSON 断言通过')

  // ---- 2.2 解密买家输入：密码对话框 → 真实解锁 + 续跑解密 → 结构化展示 + 发货默认值更新 ----
  await evaluate(`(() => { document.querySelector('[data-testid="trade-order-item"][data-order-id="order-visual-seller"] [data-testid="trade-order-decrypt"]').click(); })()`)
  await waitFor(`document.querySelector('[data-testid="trade-password-dialog"]')`, 6_000, 'password dialog opened')
  await setNativeValue('[data-testid="trade-password-input"]', PASSWORD)
  await clickTestId('trade-password-submit')
  await waitFor(`!document.querySelector('[data-testid="trade-password-dialog"]')`, 25_000, 'password dialog closed')
  await waitFor(`document.querySelector('[data-testid="trade-order-item"][data-order-id="order-visual-seller"] [data-testid="trade-order-input-result"]')`, 15_000, 'decrypted input view')

  const afterDecrypt = await evaluate(`(() => {
    const card = document.querySelector('[data-testid="trade-order-item"][data-order-id="order-visual-seller"]');
    const view = card.querySelector('[data-testid="trade-order-input-result"]');
    const sum = view.querySelector('[data-testid="trade-order-sum"]')?.textContent ?? '';
    const rows = [...view.querySelectorAll('[data-testid="trade-order-data-row"]')].map((el) => ({
      key: el.getAttribute('data-data-key'),
      label: el.querySelector('[data-testid="trade-order-data-key"]')?.textContent ?? el.children[0]?.textContent ?? '',
      value: el.querySelector('[data-testid="trade-order-data-value"]')?.textContent ?? '',
    }));
    const hasPre = Boolean(view.querySelector('[data-testid="trade-order-data-json"]'));
    const editor = card.querySelector('[data-testid="trade-order-deliver-editor"]');
    const fields = [...editor.querySelectorAll('[data-testid^="trade-order-deliver-field-"][data-field-key]')].map((el) => {
      const idx = el.getAttribute('data-testid').split('-').pop();
      const valEl = el.querySelector('[data-testid="trade-order-deliver-value-' + idx + '"]');
      return {
        key: el.getAttribute('data-field-key'),
        type: el.getAttribute('data-field-type'),
        value: valEl?.value ?? valEl?.textContent ?? '',
      };
    });
    return { viewMode: view.getAttribute('data-view-mode'), sum, rows, hasPre, fields, editorMode: editor.getAttribute('data-mode') };
  })()`)
  assert.equal(afterDecrypt.viewMode, 'structured', '买家输入视图 data-view-mode=structured')
  assert.equal(afterDecrypt.hasPre, false, '默认不展示 JSON pre')
  assert.ok(afterDecrypt.sum.includes('2 + 3 = 5'), `买家输入含数值对摘要: ${afterDecrypt.sum}`)
  const rowByKey = Object.fromEntries(afterDecrypt.rows.map((r) => [r.key, r]))
  assert.equal(rowByKey.a?.value, '2')
  assert.equal(rowByKey.b?.value, '3')
  assert.equal(rowByKey.a?.label, '数字 A', 'schema 标签用于买家输入行')
  assert.equal(afterDecrypt.editorMode, 'visual', '解密后编辑器仍可视化')
  assert.deepEqual(
    afterDecrypt.fields.map((f) => f.key),
    ['result', 'a', 'b'],
    '解密后默认发货字段为 result/a/b'
  )
  assert.equal(afterDecrypt.fields[0].type, 'number')
  assert.equal(afterDecrypt.fields[0].value, '5', '默认发货 result=5')
  assert.equal(afterDecrypt.fields[1].value, '2')
  assert.equal(afterDecrypt.fields[2].value, '3')
  await scrollCardIntoView('[data-testid="trade-order-item"][data-order-id="order-visual-seller"] [data-testid="trade-order-deliver-editor"]')
  await sleep(200)
  shotFiles.push(await screenshot('02-seller-decrypted-structured'))
  console.log('OK 2.2: 解密买家输入结构化展示 + 默认发货 payload 断言通过')

  // ---- 2.3 可视化编辑 → 发货 → 真实解密校验 payload 等价 ----
  const sCard = '[data-testid="trade-order-item"][data-order-id="order-visual-seller"]'
  const clickInCard = (sel, testid) =>
    evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel + ' [data-testid="' + testid + '"]')}); if (!el || el.disabled) return false; el.click(); return true; })()`)
  const setInCard = (sel, testid, value) => setNativeValue(`${sel} [data-testid="${testid}"]`, value)
  await setInCard(sCard, 'trade-order-deliver-value-0', '8')
  // 添加字段：note(文本) hello
  assert.equal(await clickInCard(sCard, 'trade-order-deliver-add-field'), true, 'add field click')
  await waitFor(`document.querySelector('${sCard} [data-testid="trade-order-deliver-field-3"]')`, 3_000, 'field 3 added')
  await setInCard(sCard, 'trade-order-deliver-key-3', 'note')
  await setInCard(sCard, 'trade-order-deliver-value-3', 'hello')
  // 添加字段：count(数字, 7)
  assert.equal(await clickInCard(sCard, 'trade-order-deliver-add-field'), true, 'add field 2 click')
  await waitFor(`document.querySelector('${sCard} [data-testid="trade-order-deliver-field-4"]')`, 3_000, 'field 4 added')
  await setInCard(sCard, 'trade-order-deliver-key-4', 'count')
  assert.equal(await clickInCard(sCard, 'trade-order-deliver-type-4'), true, 'type trigger click')
  await waitFor(`document.querySelector('[data-testid="trade-order-deliver-type-4-option-number"]')`, 3_000, 'type option number')
  await clickTestId('trade-order-deliver-type-4-option-number')
  await setInCard(sCard, 'trade-order-deliver-value-4', '7')
  await scrollCardIntoView('[data-testid="trade-order-item"][data-order-id="order-visual-seller"] [data-testid="trade-order-deliver-editor"]')
  await sleep(200)
  shotFiles.push(await screenshot('03-seller-deliver-visual-edited'))

  // 可视化非法数字阻止（先验证）：count 改 abc → 发货 → 卡片错误可读且不改变订单
  await setInCard(sCard, 'trade-order-deliver-value-4', 'abc')
  assert.equal(await clickInCard(sCard, 'trade-order-deliver'), true, 'deliver click (invalid)')
  await waitFor(`Boolean(document.querySelector('${sCard} [data-testid="trade-order-deliver-field-error-4"]'))`, 4_000, 'inline number error')
  const rowErrorRole = await evaluate(`document.querySelector('${sCard} [data-testid="trade-order-deliver-field-error-4"]')?.getAttribute('role') ?? ''`)
  assert.equal(rowErrorRole, 'alert', '行级错误 role=alert')
  const cardError = await evaluate(`document.querySelector('${sCard} [data-testid="trade-order-error"]')?.textContent ?? ''`)
  assert.ok(cardError.includes('数字'), `可视化非法数字阻止发货并显示可读错误: ${cardError}`)
  assert.equal(
    await evaluate(`document.querySelector('${sCard}').getAttribute('data-order-status')`),
    'paid',
    '非法数字时订单仍为 paid（未发货）'
  )
  await setInCard(sCard, 'trade-order-deliver-value-4', '7')
  await sleep(150)
  // 改回合法后卡片级陈旧错误应被清除（编辑即清错）
  const staleError = await evaluate(`document.querySelector('${sCard} [data-testid="trade-order-error"]')?.textContent ?? ''`)
  assert.equal(staleError, '', `字段编辑后卡片级陈旧错误清除: ${staleError}`)

  // 发货
  assert.equal(await clickInCard(sCard, 'trade-order-deliver'), true, 'deliver click')
  await waitFor(`document.querySelector('${sCard}')?.getAttribute('data-order-status') === 'delivered'`, 12_000, 'order delivered')
  await sleep(400)
  const savedCipher = await evaluate(`(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('chat-demo', 15);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction(['orders'], 'readonly');
    const order = await new Promise((resolve, reject) => {
      const r = tx.objectStore('orders').get('order-visual-seller');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    db.close();
    return order?.deliveryCipher ?? null;
  })()`)
  assert.ok(savedCipher, 'IDB 订单已写入 deliveryCipher')
  const decryptedPayload = await tradeCrypto.decryptEnvelope(buyerPair.kemSecretKey, savedCipher)
  assert.deepEqual(
    decryptedPayload,
    { result: 8, a: 2, b: 3, note: 'hello', count: 7 },
    `发货 payload 与可视化输入等价: ${JSON.stringify(decryptedPayload)}`
  )
  await scrollCardIntoView('[data-testid="trade-order-item"][data-order-id="order-visual-seller"]')
  await sleep(200)
  shotFiles.push(await screenshot('04-seller-delivered'))
  console.log('OK 2.3: 可视化编辑发货 + 真实解密 payload 等价（含非法数字阻止）断言通过')

  // ---- 2.3b 布尔字段 Select 渲染与编辑（增加 flag 布尔字段 → 值显示 是/否 → 切类型规范化） ----
  await clickInCard(sCard, 'trade-order-deliver-add-field')
  await waitFor(`document.querySelector('${sCard} [data-testid="trade-order-deliver-field-5"]')`, 3_000, 'field 5 added')
  await setInCard(sCard, 'trade-order-deliver-key-5', 'flag')
  await clickInCard(sCard, 'trade-order-deliver-type-5')
  await waitFor(`document.querySelector('[data-testid="trade-order-deliver-type-5-option-boolean"]')`, 3_000, 'type option boolean')
  await clickTestId('trade-order-deliver-type-5-option-boolean')
  await waitFor(`document.querySelector('${sCard} [data-testid="trade-order-deliver-value-5"]')`, 3_000, 'boolean Select rendered')
  const boolRow = await evaluate(`(() => {
    const el = document.querySelector('${sCard} [data-testid="trade-order-deliver-field-5"]');
    const val = el.querySelector('[data-testid="trade-order-deliver-value-5"]');
    return { tag: val?.tagName ?? '', text: val?.textContent?.trim() ?? '', type: el.getAttribute('data-field-type') };
  })()`)
  assert.equal(boolRow.type, 'boolean', '类型切为布尔')
  assert.equal(boolRow.tag, 'BUTTON', '布尔值用官方 Select 渲染（button 触发）')
  assert.equal(boolRow.text, '否', '布尔默认规范化为 否（false）')
  // 切换为 是（true）
  await evaluate(`(() => { document.querySelector('${sCard} [data-testid="trade-order-deliver-value-5"]').click(); })()`)
  await waitFor(`document.querySelector('[data-testid="trade-order-deliver-value-5-option-true"]')`, 3_000, 'boolean option true')
  await clickTestId('trade-order-deliver-value-5-option-true')
  const boolAfter = await evaluate(`document.querySelector('${sCard} [data-testid="trade-order-deliver-value-5"]')?.textContent?.trim() ?? ''`)
  assert.equal(boolAfter, '是', '布尔值可切换为 是')
  // 切回文本再删掉，不污染后续（保持 5 个字段）
  await clickInCard(sCard, 'trade-order-deliver-remove-5')
  await waitFor(`!document.querySelector('${sCard} [data-testid="trade-order-deliver-field-5"]')`, 3_000, 'field 5 removed')
  console.log('OK 2.3b: 布尔字段 Select 渲染/规范化断言通过')

  // ---- 2.3c 重复键阻止（note 与已有 note 重名） ----
  await setInCard(sCard, 'trade-order-deliver-key-3', 'result')
  await clickInCard(sCard, 'trade-order-deliver')
  await waitFor(`Boolean(document.querySelector('${sCard} [data-testid="trade-order-deliver-field-error-3"]'))`, 4_000, 'duplicate key inline error')
  const dupErr = await evaluate(`document.querySelector('${sCard} [data-testid="trade-order-deliver-field-error-3"]')?.textContent ?? ''`)
  assert.ok(dupErr.includes('重复'), `重复键行级错误可读: ${dupErr}`)
  await setInCard(sCard, 'trade-order-deliver-key-3', 'note')
  await sleep(150)
  const dupErrCleared = await evaluate(`Boolean(document.querySelector('${sCard} [data-testid="trade-order-deliver-field-error-3"]')) || Boolean(document.querySelector('${sCard} [data-testid="trade-order-error"]'))`)
  assert.equal(dupErrCleared, false, '键改回合法后行级/卡片错误均清除')
  console.log('OK 2.3c: 重复键阻止断言通过')

  // ---- 2.4 高级 JSON 双向：嵌套数组/对象 → extras 摘要 → 切回 JSON 往返保留 ----
  const cardSel = '[data-testid="trade-order-item"][data-order-id="order-visual-seller"]'
  await evaluate(`(() => { const c = document.querySelector('${cardSel}'); c.querySelector('[data-testid="trade-order-deliver-json-toggle"]').click(); })()`)
  await waitFor(`document.querySelector('${cardSel} [data-testid="trade-order-deliver-payload"]')`, 4_000, 'json mode textarea')
  const jsonBefore = await evaluate(`document.querySelector('${cardSel} [data-testid="trade-order-deliver-payload"]').value`)
  assert.ok(jsonBefore.includes('"count": 7'), 'JSON 模式含可视化新增字段')
  const nestedEdited = JSON.stringify(
    {
      result: '已交付',
      wish: ['06', '08', '13'],
      meta: { ok: true, note: 'done' },
      count: 7,
    },
    null,
    2
  )
  await setNativeValue(`${cardSel} [data-testid="trade-order-deliver-payload"]`, nestedEdited)
  // 切回可视化（再点开关）
  await evaluate(`(() => { document.querySelector('${cardSel} [data-testid="trade-order-deliver-json-toggle"]').click(); })()`)
  await waitFor(`document.querySelector('${cardSel} [data-testid="trade-order-deliver-editor"]').getAttribute('data-mode') === 'visual'`, 4_000, 'back to visual')
  const afterNested = await evaluate(`(() => {
    const ed = document.querySelector('${cardSel} [data-testid="trade-order-deliver-editor"]');
    const extras = [...ed.querySelectorAll('[data-testid^="trade-order-deliver-extra-"][data-extra-key]')].map((el) => ({
      key: el.getAttribute('data-extra-key'),
      text: el.textContent ?? '',
    }));
    const rows = [...ed.querySelectorAll('[data-testid^="trade-order-deliver-field-"][data-field-key]')].map((el) => {
      const idx = el.getAttribute('data-testid').split('-').pop();
      const valEl = el.querySelector('[data-testid="trade-order-deliver-value-' + idx + '"]');
      return {
        key: el.getAttribute('data-field-key'),
        value: valEl?.value ?? valEl?.textContent ?? '',
      };
    });
    return { extras, rows };
  })()`)
  assert.deepEqual(
    afterNested.extras.map((e) => e.key),
    ['wish', 'meta'],
    '切回可视化：嵌套数组/对象进入 extras 只读摘要'
  )
  assert.ok(afterNested.extras[0].text.includes('共 3 项：06、08、13'), `数组摘要非 JSON: ${afterNested.extras[0].text}`)
  assert.ok(afterNested.extras[1].text.includes('含 2 个字段：ok、note'), `对象摘要非 JSON: ${afterNested.extras[1].text}`)
  const rowMap = Object.fromEntries(afterNested.rows.map((r) => [r.key, r.value]))
  assert.equal(rowMap.result, '已交付')
  assert.equal(rowMap.count, '7')
  await scrollCardIntoView('[data-testid="trade-order-item"][data-order-id="order-visual-seller"] [data-testid="trade-order-deliver-editor"]')
  await sleep(200)
  shotFiles.push(await screenshot('05-seller-deliver-extras-visual'))
  // 再切 JSON 断言往返保留
  await evaluate(`(() => { const c = document.querySelector('${cardSel}'); c.querySelector('[data-testid="trade-order-deliver-json-toggle"]').click(); })()`)
  await waitFor(`document.querySelector('${cardSel} [data-testid="trade-order-deliver-payload"]')`, 4_000, 'json again')
  const jsonRoundtrip = await evaluate(`document.querySelector('${cardSel} [data-testid="trade-order-deliver-payload"]').value`)
  assert.deepEqual(JSON.parse(jsonRoundtrip), JSON.parse(nestedEdited), '可视化↔JSON 往返保留嵌套/键序')
  // 回到可视化以便后续视口截图
  await evaluate(`(() => { document.querySelector('${cardSel} [data-testid="trade-order-deliver-json-toggle"]').click(); })()`)
  await waitFor(`document.querySelector('${cardSel} [data-testid="trade-order-deliver-editor"]').getAttribute('data-mode') === 'visual'`, 4_000, 'visual for viewports')
  console.log('OK 2.4: 高级 JSON 双向与 extras 嵌套摘要/往返断言通过')

  // ---- 2.5 非法 JSON 阻止发货（订单 2，paid） ----
  const card2 = '[data-testid="trade-order-item"][data-order-id="order-visual-seller-2"]'
  await waitFor(`document.querySelector('${card2}')`, 4_000, 'second seller order')
  // 解密该单（已解锁，无需密码）
  await evaluate(`(() => { document.querySelector('${card2} [data-testid="trade-order-decrypt"]').click(); })()`)
  await waitFor(`document.querySelector('${card2} [data-testid="trade-order-input-result"]')`, 8_000, 'order2 decrypted')
  await evaluate(`(() => { document.querySelector('${card2} [data-testid="trade-order-deliver-json-toggle"]').click(); })()`)
  await waitFor(`document.querySelector('${card2} [data-testid="trade-order-deliver-payload"]')`, 4_000, 'order2 json mode')
  await setNativeValue(`${card2} [data-testid="trade-order-deliver-payload"]`, '{"result": "x", bad')
  await evaluate(`(() => { const c = document.querySelector('${card2}'); c.querySelector('[data-testid="trade-order-deliver-json-toggle"]').click(); })()`)
  await sleep(300)
  const invalidState = await evaluate(`(() => {
    const card = document.querySelector('${card2}');
    const ed = card.querySelector('[data-testid="trade-order-deliver-editor"]');
    const err = card.querySelector('[data-testid="trade-order-deliver-error"]');
    const ta = card.querySelector('[data-testid="trade-order-deliver-payload"]');
    return { mode: ed.getAttribute('data-mode'), error: err?.textContent ?? '', text: ta?.value ?? '' };
  })()`)
  assert.equal(invalidState.mode, 'json', '非法 JSON 切回可视化应留在 JSON 模式')
  assert.ok(invalidState.error.length > 0, '非法 JSON 错误可读可见')
  assert.equal(invalidState.text, '{"result": "x", bad', '非法 JSON 文本保留')
  await evaluate(`(() => { document.querySelector('${card2} [data-testid="trade-order-deliver"]').click(); })()`)
  await sleep(500)
  const invalidAfterSubmit = await evaluate(`(() => {
    const card = document.querySelector('${card2}');
    return {
      status: card.getAttribute('data-order-status'),
      error: card.querySelector('[data-testid="trade-order-deliver-error"]')?.textContent ?? '',
      text: card.querySelector('[data-testid="trade-order-deliver-payload"]')?.value ?? '',
    };
  })()`)
  assert.equal(invalidAfterSubmit.status, 'paid', '非法 JSON 阻止发货（状态仍 paid）')
  assert.ok(invalidAfterSubmit.error.length > 0, '阻止发货后错误仍可见')
  assert.equal(invalidAfterSubmit.text, '{"result": "x", bad', '阻止发货后文本保留')
  await scrollCardIntoView('[data-testid="trade-order-item"][data-order-id="order-visual-seller-2"] [data-testid="trade-order-deliver-editor"]')
  await sleep(200)
  shotFiles.push(await screenshot('06-seller-invalid-json-blocked'))
  console.log('OK 2.5: 非法 JSON 阻止发货/文本保留断言通过')

  // ---- 2.5b 解密前切过「高级：JSON」开关（开/关各一次）→ 解密后仍按默认 payload 重建（{result:10,a:4,b:6}） ----
  const card3 = '[data-testid="trade-order-item"][data-order-id="order-visual-seller-3"]'
  await waitFor(`document.querySelector('${card3}')`, 4_000, 'third seller order')
  // 仅切换视图（开 → 关），不编辑内容
  await evaluate(`(() => { const c = document.querySelector('${card3}'); c.querySelector('[data-testid="trade-order-deliver-json-toggle"]').click(); })()`)
  await waitFor(`document.querySelector('${card3} [data-testid="trade-order-deliver-payload"]')`, 4_000, 'order3 json mode (toggle only)')
  await evaluate(`(() => { const c = document.querySelector('${card3}'); c.querySelector('[data-testid="trade-order-deliver-json-toggle"]').click(); })()`)
  await waitFor(`document.querySelector('${card3} [data-testid="trade-order-deliver-editor"]').getAttribute('data-mode') === 'visual'`, 4_000, 'order3 back visual')
  // 解密（已解锁，无需密码）
  await evaluate(`(() => { document.querySelector('${card3} [data-testid="trade-order-decrypt"]').click(); })()`)
  await waitFor(`document.querySelector('${card3} [data-testid="trade-order-input-result"]')`, 8_000, 'order3 decrypted')
  await sleep(250)
  const afterToggleDecrypt = await evaluate(`(() => {
    const card = document.querySelector('${card3}');
    const editor = card.querySelector('[data-testid="trade-order-deliver-editor"]');
    const fields = [...editor.querySelectorAll('[data-testid^="trade-order-deliver-field-"][data-field-key]')].map((el) => {
      const idx = el.getAttribute('data-testid').split('-').pop();
      const valEl = el.querySelector('[data-testid="trade-order-deliver-value-' + idx + '"]');
      return { key: el.getAttribute('data-field-key'), type: el.getAttribute('data-field-type'), value: valEl?.value ?? valEl?.textContent ?? '' };
    });
    return { editorMode: editor.getAttribute('data-mode'), fields };
  })()`)
  assert.equal(afterToggleDecrypt.editorMode, 'visual', '只切视图后解密：仍为可视化模式')
  assert.deepEqual(
    afterToggleDecrypt.fields.map((f) => `${f.key}=${f.value}`),
    ['result=10', 'a=4', 'b=6'],
    `解密前切过 JSON 开关仍按默认 payload 重建: ${JSON.stringify(afterToggleDecrypt.fields)}`
  )
  assert.equal(afterToggleDecrypt.fields[0].type, 'number', '默认 result 类型为数字')
  // 发货并解密校验真实 payload 为 {result:10,a:4,b:6}
  await evaluate(`(() => { document.querySelector('${card3} [data-testid="trade-order-deliver"]').click(); })()`)
  await waitFor(`document.querySelector('${card3}')?.getAttribute('data-order-status') === 'delivered'`, 12_000, 'order3 delivered')
  await sleep(400)
  const savedCipher3 = await evaluate(`(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('chat-demo', 15);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction(['orders'], 'readonly');
    const order = await new Promise((resolve, reject) => {
      const r = tx.objectStore('orders').get('order-visual-seller-3');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    db.close();
    return order?.deliveryCipher ?? null;
  })()`)
  assert.ok(savedCipher3, 'toggle 订单已写入 deliveryCipher')
  const decryptedPayload3 = await tradeCrypto.decryptEnvelope(buyerPair.kemSecretKey, savedCipher3)
  assert.deepEqual(decryptedPayload3, { result: 10, a: 4, b: 6 }, `toggle 后解密发货 payload 为默认数值对: ${JSON.stringify(decryptedPayload3)}`)
  console.log('OK 2.5b: 解密前切过 JSON 开关不丢默认发货 payload（result=10,a=4,b=6 真实解密校验）')

  // ---- 2.5c 解密前停留在 JSON 模式 → 解密后仍 JSON 模式且文本为默认 payload（result=5,a=2,b=3） ----
  const SELLER_ORDER_JSON = {
    ...SELLER_ORDER_TOGGLE,
    id: 'order-visual-seller-4',
    buyerInputCipher: SELLER_ORDER.buyerInputCipher,
  }
  await evaluate(`(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('chat-demo', 15);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction(['orders'], 'readwrite');
    tx.objectStore('orders').put(${JSON.stringify(SELLER_ORDER_JSON)});
    await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
    db.close();
    return true;
  })()`)
  await evaluate(`document.querySelector('[data-testid="trade-orders-refresh"]').click()`)
  const card4 = '[data-testid="trade-order-item"][data-order-id="order-visual-seller-4"]'
  await waitFor(`document.querySelector('${card4}')`, 8_000, 'fourth seller order')
  // 解密前切到 JSON 并停留（不切回）
  await evaluate(`(() => { const c = document.querySelector('${card4}'); c.querySelector('[data-testid="trade-order-deliver-json-toggle"]').click(); })()`)
  await waitFor(`document.querySelector('${card4} [data-testid="trade-order-deliver-payload"]')`, 4_000, 'order4 json mode before decrypt')
  // 解密（已解锁，无需密码）
  await evaluate(`(() => { document.querySelector('${card4} [data-testid="trade-order-decrypt"]').click(); })()`)
  await waitFor(`document.querySelector('${card4} [data-testid="trade-order-input-result"]')`, 8_000, 'order4 decrypted')
  await sleep(300)
  const afterJsonDecrypt = await evaluate(`(() => {
    const card = document.querySelector('${card4}');
    const editor = card.querySelector('[data-testid="trade-order-deliver-editor"]');
    const ta = card.querySelector('[data-testid="trade-order-deliver-payload"]');
    return { mode: editor?.getAttribute('data-mode') ?? '', text: ta?.value ?? '' };
  })()`)
  assert.equal(afterJsonDecrypt.mode, 'json', '停留在 JSON 模式跨解密：仍为 JSON 模式')
  let parsedAfterJson = null
  try { parsedAfterJson = JSON.parse(afterJsonDecrypt.text) } catch {}
  assert.deepEqual(parsedAfterJson, { result: 5, a: 2, b: 3 }, `JSON 模式跨解密文本为默认 payload: ${afterJsonDecrypt.text.slice(0, 120)}`)
  console.log('OK 2.5c: 停留在 JSON 模式跨解密仍按默认 payload 重建（result=5,a=2,b=3）')

  // ---- 2.6 买家订单：读取发货结果 → 结构化视图 + 查看 JSON 折叠 ----
  await clickTestId('trade-buyer-entry')
  await waitFor(`document.querySelector('[data-testid="trade-panel"]').getAttribute('data-role') === 'buyer'`, 4_000, 'buyer role back')
  await clickTestId('trade-tab-orders')
  await waitFor(`document.querySelector('[data-testid="trade-order-item"][data-order-id="order-visual-buyer"]')`, 8_000, 'buyer order card')
  await sleep(300)
  shotFiles.push(await screenshot('07-buyer-orders-before'))
  await evaluate(`(() => { document.querySelector('[data-testid="trade-order-item"][data-order-id="order-visual-buyer"] [data-testid="trade-order-read-delivery"]').click(); })()`)
  await waitFor(`document.querySelector('[data-testid="trade-order-delivery-result"]')`, 10_000, 'delivery result view')
  await sleep(300)
  const buyerView = await evaluate(`(() => {
    const card = document.querySelector('[data-testid="trade-order-item"][data-order-id="order-visual-buyer"]');
    const view = card.querySelector('[data-testid="trade-order-delivery-result"]');
    const rows = [...view.querySelectorAll('[data-testid="trade-order-data-row"]')].map((el) => ({
      key: el.getAttribute('data-data-key'),
      kind: el.getAttribute('data-value-kind'),
      label: el.children[0]?.textContent ?? '',
      text: el.textContent ?? '',
    }));
    const chips = [...view.querySelectorAll('[data-testid="trade-order-data-list"] [data-testid="trade-order-data-item"]')].map((el) => el.textContent);
    const hasPre = Boolean(view.querySelector('[data-testid="trade-order-data-json"]'));
    const hasToggle = Boolean(view.querySelector('[data-testid="trade-order-data-json-toggle"]'));
    const hasCopy = Boolean(view.querySelector('[data-testid="trade-order-data-copy"]'));
    return { mode: view.getAttribute('data-view-mode'), rows, chips, hasPre, hasToggle, hasCopy, fullText: view.textContent };
  })()`)
  assert.equal(buyerView.mode, 'structured', '发货结果视图 data-view-mode=structured')
  assert.equal(buyerView.hasPre, false, '默认不渲染 JSON pre')
  assert.equal(buyerView.hasToggle, true, '有查看 JSON 折叠开关')
  assert.equal(buyerView.hasCopy, true, '有复制数据按钮')
  const buyerRows = Object.fromEntries(buyerView.rows.map((r) => [r.key, r]))
  assert.equal(buyerRows.wish?.label, '愿望内容', 'schema 标签映射 wish')
  assert.ok(buyerRows.wish?.text.includes('希望大乐透中一次'), '愿望留言可读')
  assert.equal(buyerRows.picks?.kind, 'list', 'picks 渲染为列表')
  assert.deepEqual(
    buyerView.chips.slice(0, 3),
    ['06', '08', '13'],
    '数组项渲染为芯片列表'
  )
  assert.equal(buyerView.chips.length, 7, '7 个选号全部展示')
  assert.ok(buyerRows.display?.text.includes('前区 06 08 13 21 32'), 'display 文本展示')
  assert.ok(!buyerView.fullText.includes('"picks"'), '默认视图不含 JSON 键字面量')
  await scrollCardIntoView('[data-testid="trade-order-item"][data-order-id="order-visual-buyer"] [data-testid="trade-order-delivery-result"]')
  await sleep(200)
  shotFiles.push(await screenshot('08-buyer-delivery-structured'))

  // 查看 JSON 折叠
  await evaluate(`(() => { document.querySelector('[data-testid="trade-order-item"][data-order-id="order-visual-buyer"] [data-testid="trade-order-data-json-toggle"]').click(); })()`)
  await waitFor(`document.querySelector('[data-testid="trade-order-item"][data-order-id="order-visual-buyer"] [data-testid="trade-order-data-json"]')`, 4_000, 'json pre appears after toggle')
  const jsonShown = await evaluate(`(document.querySelector('[data-testid="trade-order-item"][data-order-id="order-visual-buyer"] [data-testid="trade-order-data-json"]') || {}).textContent ?? ''`)
  assert.ok(jsonShown.includes('"wish"') && jsonShown.includes('"picks"'), '查看 JSON 展示完整数据')
  await scrollCardIntoView('[data-testid="trade-order-item"][data-order-id="order-visual-buyer"] [data-testid="trade-order-delivery-result"]')
  await sleep(200)
  shotFiles.push(await screenshot('09-buyer-delivery-json-open'))
  await evaluate(`(() => { document.querySelector('[data-testid="trade-order-item"][data-order-id="order-visual-buyer"] [data-testid="trade-order-data-json-toggle"]').click(); })()`)
  await waitFor(`!document.querySelector('[data-testid="trade-order-item"][data-order-id="order-visual-buyer"] [data-testid="trade-order-data-json"]')`, 4_000, 'json pre collapsible')
  console.log('OK 2.6: 买家发货结果结构化/查看 JSON 折叠/复制按钮断言通过')

  // ---- 2.7 四档视口布局 + 截图（含卖家订单区与买家订单区） ----
  const layoutMetrics = () =>
    evaluate(`(() => {
      const panel = document.querySelector('[data-testid="trade-panel"]');
      if (!panel) return null;
      const overflows = [];
      const doc = document.documentElement;
      if (doc.scrollWidth > doc.clientWidth + 1) overflows.push('document:' + doc.scrollWidth + '>' + doc.clientWidth);
      for (const el of [panel, ...panel.querySelectorAll('*')]) {
        if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1 && !['auto', 'scroll'].includes(getComputedStyle(el).overflowX)) {
          overflows.push((el.getAttribute('data-testid') || el.className || el.tagName) + ':' + el.scrollWidth + '>' + el.clientWidth);
        }
      }
      const multiLine = [];
      for (const el of panel.querySelectorAll('button, [role="tab"]')) {
        if (!el.textContent || !el.textContent.trim()) continue;
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        const tops = new Set();
        let node;
        while ((node = walker.nextNode())) {
          if (!node.nodeValue || !node.nodeValue.trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          for (const r of range.getClientRects()) {
            if (r.width > 0 && r.height > 0) tops.add(Math.round(r.top));
          }
        }
        if (tops.size > 1) multiLine.push((el.getAttribute('data-testid') || el.textContent.trim().slice(0, 12)) + ' tops=' + tops.size);
      }
      return { overflows, multiLine, innerWidth: window.innerWidth };
    })()`)
  const touchMetrics = () =>
    evaluate(`(() => {
      const panel = document.querySelector('[data-testid="trade-panel"]');
      const small = [];
      for (const el of panel.querySelectorAll('button:not([disabled]), input:not([type="checkbox"]), select, textarea')) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (r.width < 43.5 || r.height < 43.5) {
          small.push((el.getAttribute('data-testid') || el.tagName) + ':' + Math.round(r.width) + 'x' + Math.round(r.height));
        }
      }
      return small;
    })()`)

  const viewports = [
    { name: '375x667', width: 375, height: 667, mobile: true },
    { name: '390x844', width: 390, height: 844, mobile: true },
    { name: '768x1024', width: 768, height: 1024, mobile: false },
    { name: '1440x900', width: 1440, height: 900, mobile: false },
  ]
  for (const vp of viewports) {
    await setViewport(vp.width, vp.height, vp.mobile, 1)
    await sleep(250)
    // 保持交易面板打开（视口切换不改 store）；如被关则重开
    if (!(await evaluate(`Boolean(document.querySelector('[data-testid="trade-panel"]'))`))) {
      await clickTestId('open-trade-panel').catch(() => {})
      await waitFor(`document.querySelector('[data-testid="trade-panel"]')`, 5_000, `reopen ${vp.name}`)
    }
    // 买家订单区（含结构化发货结果）
    let role = await evaluate(`document.querySelector('[data-testid="trade-panel"]').getAttribute('data-role')`)
    if (role !== 'buyer') {
      await clickTestId('trade-buyer-entry')
      await sleep(200)
    }
    await clickTestId('trade-tab-orders')
    await sleep(300)
    await waitFor(`document.querySelector('[data-testid="trade-order-delivery-result"]')`, 6_000, `buyer delivery view ${vp.name}`)
    const m1 = await layoutMetrics()
    assert.deepEqual(m1.overflows, [], `${vp.name} 买家订单(结构化结果)无横向溢出: ${JSON.stringify(m1.overflows)}`)
    assert.deepEqual(m1.multiLine, [], `${vp.name} 买家订单按钮单行: ${JSON.stringify(m1.multiLine)}`)
    if (vp.mobile) {
      const touch = await touchMetrics()
      assert.deepEqual(touch, [], `${vp.name} 移动端触控热区应 ≥44px: ${JSON.stringify(touch)}`)
    }
    await scrollCardIntoView('[data-testid="trade-order-item"][data-order-id="order-visual-buyer"] [data-testid="trade-order-delivery-result"]')
    await sleep(200)
    shotFiles.push(await screenshot(`${vp.name}-buyer-orders-structured`))

    // 卖家订单区（发货编辑器 + 买家输入结构化）
    await clickTestId('trade-seller-entry')
    await sleep(250)
    await clickTestId('trade-tab-orders')
    await sleep(300)
    await waitFor(`document.querySelector('[data-testid="trade-order-item"][data-order-id="order-visual-seller"]')`, 6_000, `seller order ${vp.name}`)
    await waitFor(`document.querySelector('[data-testid="trade-order-item"][data-order-id="order-visual-seller"] [data-testid="trade-order-deliver-editor"]').getAttribute('data-mode') === 'visual'`, 6_000, `seller visual editor ${vp.name}`)
    // 最近一次解密结果属于 order-visual-seller-4（2.5c 解密，UI 状态只保留最近一条）→ 结构化输入视图在该卡片上
    await waitFor(`document.querySelector('[data-testid="trade-order-item"][data-order-id="order-visual-seller-4"] [data-testid="trade-order-input-result"]')`, 6_000, `seller input view ${vp.name}`)
    const m2 = await layoutMetrics()
    assert.deepEqual(m2.overflows, [], `${vp.name} 卖家订单(结构化/可视化)无横向溢出: ${JSON.stringify(m2.overflows)}`)
    assert.deepEqual(m2.multiLine, [], `${vp.name} 卖家订单按钮单行: ${JSON.stringify(m2.multiLine)}`)
    if (vp.mobile) {
      const touch = await touchMetrics()
      assert.deepEqual(touch, [], `${vp.name} 卖家订单移动端触控热区 ≥44px: ${JSON.stringify(touch)}`)
      // 首屏可见区：移动端 tabBody 滚动容器高度需 ≥120px（摘要卡不把订单内容挤到只剩细缝）
      const visible = await evaluate(`(() => {
        const scroller = document.querySelector('[class*="tabBody"]');
        if (!scroller) return null;
        const r = scroller.getBoundingClientRect();
        return { h: Math.round(r.height), top: Math.round(r.top), vh: window.innerHeight };
      })()`)
      assert.ok(visible && visible.h >= 120, `${vp.name} 移动端 tabBody 首屏可见区高度 ≥120px: ${JSON.stringify(visible)}`)
    }
    await scrollCardIntoView('[data-testid="trade-order-item"][data-order-id="order-visual-seller-4"] [data-testid="trade-order-input-result"]')
    await sleep(200)
    shotFiles.push(await screenshot(`${vp.name}-seller-orders-visual`))
    await clickTestId('trade-buyer-entry')
    await sleep(150)
  }
  console.log('OK 2.7: 四档视口无溢出/单行/触控断言通过；截图', shotFiles.length, '张 →', shotDir)

  // ---- 2.8 深色主题截图（1440） ----
  await setViewport(1440, 900, false, 1)
  await evaluate(`(() => { document.body.setAttribute('data-ds-dark-theme', 'dark'); })()`)
  await sleep(400)
  const darkBg = await evaluate(`(() => {
    const panel = document.querySelector('[data-testid="trade-panel"]');
    const view = document.querySelector('[data-testid="trade-order-delivery-result"]');
    return { panel: getComputedStyle(panel).backgroundColor, view: view ? getComputedStyle(view).backgroundColor : '', rect: view ? view.getBoundingClientRect().top : 0 };
  })()`)
  assert.ok(darkBg && darkBg.panel, '深色主题面板背景可读')
  await clickTestId('trade-tab-orders')
  await sleep(300)
  await scrollCardIntoView('[data-testid="trade-order-item"][data-order-id="order-visual-buyer"] [data-testid="trade-order-delivery-result"]')
  await sleep(200)
  shotFiles.push(await screenshot('dark-1440x900-buyer-orders'))
  await clickTestId('trade-seller-entry')
  await clickTestId('trade-tab-orders')
  await sleep(300)
  await scrollCardIntoView('[data-testid="trade-order-item"][data-order-id="order-visual-seller"] [data-testid="trade-order-deliver-editor"]')
  await sleep(200)
  shotFiles.push(await screenshot('dark-1440x900-seller-orders'))
  await evaluate(`(() => { document.body.removeAttribute('data-ds-dark-theme'); })()`)
  console.log('OK 2.8: 深色主题截图完成', JSON.stringify(darkBg))

  assert.deepEqual(pageErrors, [], `页面不应有 console error/exception: ${pageErrors.join('; ')}`)
  console.log(`PROBE PASS: order-data-visual-probe 全部通过；截图 ${shotFiles.length} 张保存于 ${shotDir}`)
} catch (error) {
  exitCode = 1
  console.error('PROBE FAIL:', error?.stack || error)
} finally {
  await cleanup()
  if (exitCode !== 0) process.exit(exitCode)
}

// ---------------------------------------------------------------------------
// 3. 反向突变自证
// ---------------------------------------------------------------------------
if (!process.env.ORDER_DATA_VISUAL_NO_MUTATION) {
  const names = Object.keys(MUTATIONS)
  const results = []
  for (const name of names) {
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), `--mutate=${name}`], {
      cwd: root,
      encoding: 'utf8',
      timeout: 600_000,
    })
    const killed = r.status === 0 && (r.stdout || '').includes('MUTATION KILLED')
    assert.ok(killed, `突变 ${name} 未被探针杀死: stdout=${(r.stdout || '').slice(-300)} stderr=${(r.stderr || '').slice(-300)}`)
    results.push(name)
  }
  console.log(`MUTATION SELF-PROOF PASS: ${results.length}/${names.length} → ${results.join(', ')}`)
}
