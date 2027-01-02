/**
 * 设置遗留项适配探针（change chat-settings-arch-adapt）：
 *   node scripts/settings-arch-probe.mjs
 *
 * 1) Node 段（rspack node bundle；chat/db.ts 换内存 mock，模拟 SSE）：
 *    - 导出文件名 `fde2e_chat_YYYY-MM-DD.zip`（无 `deepseek_data-` 前缀）；导出 ZIP 含 manifest/index；
 *    - 旧文件名 `deepseek_data-2026-12-31.zip` 仍可导入（导入不看文件名）；非 ZIP 仍以 BackupError 拒绝；
 *    - 默认系统提示词为 `该助手为 FDE2E Chat。`（真实 runHostChat 请求体 system 首段），不含 DeepSeek/深度求索；
 *    - i18n zh/en key 同步、DeepSeek 文案清零、DeepSeek 时代死键已删除、新增账号入口 key 存在；
 *    - 源码静态断言：SettingsDialog Hive 模式渲染 AccountEntry 否则 ApiKeyField、移动端 ApiKeyConfirm 仅本地回退、
 *      ensureApiKey Hive 模式 openHiveLogin；backup.ts fde2e_chat_；store.ts 提示词；package.json/README 标题；
 *      `.importProgress` 用 label-secondary（AA）；非 Hive 保留本地 Key 表单。
 *    - N2 回归（P1-B1）：Hive 构建即使 localStorage 残留 `chat-demo:api-key` 也不进 /v1/models、
 *      Hive 401 后不回退本地 Key（config.ts HIVE_ENABLED 门），遗留 key 不被隐式删除。
 * 2) Chrome 段（真实构建 + 本地 mock Hive API + CDP）：
 *    - Hive 模式（HIVE_API_ORIGIN=ORIGIN）：设置→数据管理无 password 输入框/无「输入 API Key」文案，
 *      有 settings-account-entry（已登录=显示名+积分/我的账号），点击打开账号弹窗；导出下载文件名 fde2e_chat_*.zip
 *      且字节以 PK 开头并含 manifest.json；以旧名 `deepseek_data-2026-12-31.zip` 经导入确认成功（已导入 1 个对话）；
 *      非 ZIP 导入失败文案不含 DeepSeek；移动端 390×844 截图与视口内断言；
 *    - 未登录 Hive（含残留旧本地 Key）：仍走 Hive 登录门，数据管理入口显示「前往 FDE2E 登录」，点击打开 Hive 登录弹窗；
 *    - 375×667 / 768×1024 / 1440 暗色：设置数据管理可用，`.description` 与 label-secondary 令牌对比度 ≥4.5:1；
 *    - 非 Hive 构建（HIVE_API_ORIGIN=''）：数据管理保留本地 API Key 表单（输入并校验保存成功、localStorage 写入），
 *      无账号入口行；不渲染 Hive 登录门，对话框外聊天输入框可见且可输入；`ensureApiKey` 非 Hive 时自动打开设置数据管理。
 * 3) 反向突变自证（默认跑；SETTINGS_ARCH_PROBE_NO_MUTATION=1 跳过）：name / prompt / apikey / contrast 四个突变都必须使探针失败。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const readSrc = (file) => readFileSync(path.join(root, file), 'utf8')
const tmpRoot = path.join(root, 'tmp', 'settings-arch-probe')
const shotDir = process.env.SETTINGS_ARCH_SHOT_DIR ?? '/private/tmp/settings-arch-shots'

const mutateArg = process.argv.find((arg) => arg.startsWith('--mutate='))
const mutateName = mutateArg?.slice('--mutate='.length)
const MUTATIONS = {
  // P0：导出名改回 deepseek_data-
  name: {
    file: 'src/services/chat/backup.ts',
    from: 'const backupFileName = (date: Date) => `fde2e_chat_${formatDate(date)}.zip`',
    to: 'const backupFileName = (date: Date) => `deepseek_data-${formatDate(date)}.zip`',
  },
  // P1：Hive 模式也渲染本地 API Key 表单
  apikey: {
    file: 'src/components/settings/SettingsDialog.tsx',
    from: `              {HIVE_ENABLED ? (
                <AccountEntry />
              ) : (
                <ApiKeyField editor={apiKeyEditor} />
              )}`,
    to: `              <AccountEntry />
              <ApiKeyField editor={apiKeyEditor} />`,
  },
  // P1：默认提示词改回 DeepSeek
  prompt: {
    file: 'src/services/chat/store.ts',
    from: "export const DEFAULT_SYSTEM_PROMPT = '该助手为 FDE2E Chat。'",
    to: "export const DEFAULT_SYSTEM_PROMPT = '该助手为 DeepSeek，由深度求索公司创造。'",
  },
  // P2：导入进度文字回到低对比度 label-tertiary
  contrast: {
    file: 'src/components/settings/Settings.module.css',
    from: '  color: var(--dsw-alias-label-secondary);\n  font-size: 11px;',
    to: '  color: var(--dsw-alias-label-tertiary);\n  font-size: 11px;',
  },
}
if (mutateName) {
  const mutation = MUTATIONS[mutateName]
  if (!mutation) {
    console.error(`未知突变: ${mutateName}`)
    process.exit(1)
  }
  const filePath = path.join(root, mutation.file)
  const original = readFileSync(filePath, 'utf8')
  if (!original.includes(mutation.from)) {
    console.error(`突变锚点不存在: ${mutation.file}`)
    process.exit(1)
  }
  let result
  try {
    writeFileSync(filePath, original.replace(mutation.from, mutation.to))
    result = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, SETTINGS_ARCH_PROBE_NO_MUTATION: '1' },
      timeout: 600_000,
    })
  } finally {
    writeFileSync(filePath, original)
  }
  if (!result || result.status === 0) {
    console.error(`突变 ${mutateName} 未被探针检出（应失败却通过）`)
    process.exit(1)
  }
  console.log(`MUTATION KILLED: ${mutateName} (exit=${result.status})`)
  console.log((result.stderr || result.stdout || '').split('\n').slice(-6).join('\n'))
  process.exit(0)
}

rmSync(tmpRoot, { recursive: true, force: true })
mkdirSync(tmpRoot, { recursive: true })
mkdirSync(shotDir, { recursive: true })

// ---------------------------------------------------------------------------
// 1. Node 段
// ---------------------------------------------------------------------------
const staticZ = readSrc('src/i18n/zh.ts')
const staticE = readSrc('src/i18n/en.ts')
{
  const zhKeys = [...staticZ.matchAll(/^\s{2}([A-Za-z0-9_]+):/gm)].map((m) => m[1])
  const enKeys = [...staticE.matchAll(/^\s{2}([A-Za-z0-9_]+):/gm)].map((m) => m[1])
  assert.deepEqual(enKeys, zhKeys, 'i18n zh/en key 必须同步')
  for (const key of ['settingsAccountTitle', 'settingsAccountLead', 'settingsAccountEntryLogin']) {
    assert.ok(zhKeys.includes(key), `zh 缺少新 key: ${key}`)
    assert.ok(enKeys.includes(key), `en 缺少新 key: ${key}`)
  }
  const dead = [
    'settingsTtsVoice', 'settingsTtsVoiceStella', 'settingsTtsVoiceTide', 'settingsLocation',
    'settingsLocationProvince', 'settingsLocationCity', 'settingsLocationRegion', 'voiceInput',
    'voiceInputTimer', 'voiceInputStop', 'voiceInputCancel', 'voiceInputPermissionDenied',
    'voiceInputNoDevice', 'voiceInputTooLong', 'voiceInputFailed', 'voiceInputEmpty',
    'voiceInputLimitReached', 'voiceInputRequiresHttps', 'apiKeyInvalidRetry', 'ttsPlay', 'ttsStop',
    'ttsUnavailable', 'ttsFailed', 'runtimeLocalKeyHint', 'runtimeRemoteHint', 'runtimeMissingHint',
  ]
  for (const key of dead) {
    assert.ok(!zhKeys.includes(key), `zh 仍残留死 key: ${key}`)
    assert.ok(!enKeys.includes(key), `en 仍残留死 key: ${key}`)
  }
  assert.ok(!/DeepSeek|深度求索|deepseek_data/.test(staticZ), 'zh i18n 不应再有 DeepSeek 遗留')
  assert.ok(!/DeepSeek|深度求索|deepseek_data/.test(staticE), 'en i18n 不应再有 DeepSeek 遗留')
}

const staticDialog = readSrc('src/components/settings/SettingsDialog.tsx')
const staticState = readSrc('src/components/settings/settingsDialogState.ts')
const staticBackup = readSrc('src/services/chat/backup.ts')
const staticStore = readSrc('src/services/chat/store.ts')
{
  assert.ok(staticBackup.includes('fde2e_chat_${formatDate(date)}.zip'), 'backupFileName 使用 fde2e_chat_ 前缀')
  assert.ok(!staticBackup.includes('deepseek_data'), 'backup.ts 不再含 deepseek_data')
  assert.ok(staticDialog.includes('data-testid="settings-account-entry"'), '数据管理账号入口 testid')
  assert.ok(staticDialog.includes('HIVE_ENABLED ? (') && staticDialog.includes('<AccountEntry />'), 'Hive 模式渲染 AccountEntry')
  assert.ok(staticDialog.includes('!HIVE_ENABLED && isMobile ? <ApiKeyConfirm'), '移动端 ApiKeyConfirm 仅本地回退')
  assert.ok(
    staticDialog.includes(`{HIVE_ENABLED ? (
                <AccountEntry />
              ) : (
                <ApiKeyField editor={apiKeyEditor} />
              )}`),
    '本地回退（!HIVE_ENABLED）才渲染 ApiKeyField'
  )
  assert.ok(staticDialog.includes('openHiveAccount()') && staticDialog.includes('openHiveLogin()'), '账号入口打开账号/登录弹窗')
  assert.ok(staticState.includes('if (HIVE_ENABLED) {') && staticState.includes('openHiveLogin()'), 'ensureApiKey Hive 模式打开登录弹窗')
  assert.ok(staticStore.includes("export const DEFAULT_SYSTEM_PROMPT = '该助手为 FDE2E Chat。'"), '默认提示词为 FDE2E Chat')
  assert.ok(!/DeepSeek|深度求索/.test(staticStore), 'store.ts 不含 DeepSeek/深度求索 文案')
  const staticSettingsCss = readSrc('src/components/settings/Settings.module.css')
  const importProgressRule = staticSettingsCss.match(/\.importProgress\s*\{[^}]*\}/s)?.[0] ?? ''
  assert.ok(
    importProgressRule.includes('var(--dsw-alias-label-secondary)'),
    '导入进度文字用 label-secondary（AA ≥4.5:1）'
  )
  assert.ok(!importProgressRule.includes('label-tertiary'), '导入进度文字不再用 label-tertiary')
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'fde2e-chat-client', 'package.json name')
  assert.ok(!/DeepSeek/.test(pkg.description), 'package.json description 不含 DeepSeek')
  const readmeZh = readSrc('README.zh-CN.md')
  assert.ok(readmeZh.startsWith('# fde2e-chat-client'), 'README.zh-CN 标题对齐')
  assert.ok(!readmeZh.includes('deepseek_data'), 'README.zh-CN 不提旧导出名')
  const historyReadme = readSrc('src/services/chat/history/README.md')
  assert.ok(historyReadme.includes('fde2e_chat_日期.zip') && !historyReadme.includes('导出文件名为 `deepseek_data'), 'history README 导出名已更新')
}

const nodeOut = path.join(tmpRoot, 'node-build')
mkdirSync(nodeOut, { recursive: true })
const nodeEntry = path.join(root, 'scripts', '__settings-arch-probe-entry.ts')
writeFileSync(
  nodeEntry,
  `export * as chatStore from '${root}/src/services/chat/store.ts'
export * as backup from '${root}/src/services/chat/backup.ts'
export * as dbMock from '${root}/scripts/__hostchat-db-mock.ts'
export * as config from '${root}/src/services/config.ts'
export * as hive from '${root}/src/services/hive.ts'
export * as settingsDialogState from '${root}/src/components/settings/settingsDialogState.ts'
export * as hiveAuthState from '${root}/src/components/auth/hiveAuthState.ts'
export * as zh from '${root}/src/i18n/zh.ts'
export * as en from '${root}/src/i18n/en.ts'
`
)
try {
  execFileSync(path.join(root, 'node_modules', '.bin', 'rspack'), ['build', '-c', path.join('scripts', 'settings-arch-probe.config.cjs')], {
    cwd: root,
    stdio: 'pipe',
    env: {
      ...process.env,
      SETTINGS_ARCH_PROBE_ROOT: root,
      SETTINGS_ARCH_PROBE_OUT: nodeOut,
      SETTINGS_ARCH_PROBE_ENTRY: nodeEntry,
    },
  })
} finally {
  rmSync(nodeEntry, { force: true })
}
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
{
  const listeners = new Map()
  globalThis.window = {
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) ?? []
      listeners.set(type, list.filter((x) => x !== fn))
    },
    dispatchEvent(event) {
      for (const fn of listeners.get(event.type) ?? []) {
        fn(event)
      }
      return true
    },
    location: { origin: 'https://chat.test', href: 'https://chat.test/' },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  }
  const storage = new Map()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
      clear: () => storage.clear(),
    },
  })
}
globalThis.__HIVE_API_ORIGIN__ = 'https://hive.test'
globalThis.__COMM_ORIGIN__ = 'https://hive.test'
globalThis.__API_ORIGIN__ = 'https://gateway.test'
globalThis.__CHAT_CONFIG_URL__ = ''

const requireProbe = createRequire(import.meta.url)
const mod = requireProbe(path.join(nodeOut, 'probe.cjs'))
const { chatStore, backup, dbMock, config, hive, settingsDialogState, hiveAuthState, zh, en } = mod

{
  const zhObj = zh.zh
  const enObj = en.en
  assert.equal(Object.keys(zhObj).length, Object.keys(enObj).length, 'i18n zh/en key 数量一致')
  assert.deepEqual(Object.keys(enObj), Object.keys(zhObj), 'i18n zh/en key 顺序一致')
  for (const key of ['settingsAccountTitle', 'settingsAccountLead', 'settingsAccountEntryLogin']) {
    assert.ok(typeof zhObj[key] === 'string' && zhObj[key].length > 0, `zh ${key} 非空`)
    assert.ok(typeof enObj[key] === 'string' && enObj[key].length > 0, `en ${key} 非空`)
  }
  assert.ok(!/DeepSeek|深度求索/.test(zhObj.backupUnrecognized), 'zh backupUnrecognized 无 DeepSeek')
  assert.ok(zhObj.backupUnrecognized.includes('FDE2E Chat'), 'zh backupUnrecognized 指向 FDE2E Chat')
  assert.ok(!/DeepSeek|深度求索/.test(zhObj.historyImportDescription + zhObj.historyImportFailed + zhObj.historyExportDescription), 'zh 导入/导出描述无 DeepSeek')
  assert.ok(!/DeepSeek/.test(enObj.backupUnrecognized + enObj.historyImportDescription + enObj.historyImportFailed + enObj.historyExportDescription), 'en 导入/导出描述无 DeepSeek')
  assert.equal(zhObj.backupUnrecognized, '无法识别该文件，请选择 FDE2E Chat 导出的历史对话 ZIP 文件')
}

// P1 回归（Hive 构建 + localStorage 遗留 chat-demo:api-key）：不得绕过 Hive 登录门，401 后不得静默回退本地 Key
{
  const storage = globalThis.localStorage
  storage.setItem('chat-demo:api-key', 'legacy-local-key')
  const realNodeFetch = globalThis.fetch
  const requested = []
  const stub = (handler) => async (url, init) => {
    requested.push(String(url))
    const res = handler(String(url), init)
    if (res) return res
    return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
  }
  const publicConfigEnabled = () => new Response(JSON.stringify({ enabled: true, baseUrl: 'https://gateway.test', model: 'mock-model', models: [{ id: 'mock-model' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  const modelsOk = () => new Response(JSON.stringify({ data: [{ id: 'mock-model' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  try {
    // 1) 未登录 + 公共配置 enabled:true + 遗留本地 Key → config 必须为 null（显示 HiveLoginGate），不得 source:'local'
    globalThis.fetch = stub((url) => (/\/api\/chat\/public-config/.test(url) ? publicConfigEnabled() : /\/v1\/models/.test(url) ? modelsOk() : null))
    hive.useHiveSession.setState({ token: null, account: null, key: null, keyError: null })
    await config.reloadRuntimeConfig()
    const state1 = config.useRuntimeConfig.getState()
    assert.equal(state1.config, null, `Hive 构建未登录时遗留本地 Key 不得生效（实际 source=${state1.config?.source}）`)
    assert.equal(requested.some((u) => u.includes('/v1/models')), false, '未登录 Hive 不得用遗留本地 Key 请求 /v1/models')
    // ensureApiKey 运行时分支：config 为空 → 打开 Hive 登录弹窗（而不是设置数据管理）
    settingsDialogState.useSettingsDialog.setState({ open: false, section: 'general' })
    hiveAuthState.useHiveAuthDialog.setState({ loginOpen: false, accountOpen: false })
    const ensured1 = settingsDialogState.ensureApiKey()
    assert.equal(ensured1, false, 'Hive 无 config 时 ensureApiKey 返回 false')
    assert.equal(hiveAuthState.useHiveAuthDialog.getState().loginOpen, true, 'Hive 无 config 时 ensureApiKey 打开 Hive 登录弹窗')
    assert.equal(settingsDialogState.useSettingsDialog.getState().open, false, 'Hive ensureApiKey 不打开设置弹窗')
    settingsDialogState.closeSettings()
    hiveAuthState.closeHiveLogin()

    // 2) 已登录 Hive + key/ensure 401 → 清账号并重载后必须 config:null，不得回退本地 Key
    requested.length = 0
    hive.useHiveSession.setState({ token: 'hive-tok', account: { id: 'a1', username: 'alice', displayName: 'Alice' }, key: null, keyError: null })
    globalThis.fetch = stub((url) => {
      if (/\/api\/chat\/key\/ensure/.test(url)) {
        return new Response(JSON.stringify({ code: 'E_UNAUTHENTICATED', message: '登录状态已失效，请重新登录' }), { status: 401, headers: { 'Content-Type': 'application/json' } })
      }
      if (/\/api\/chat\/public-config/.test(url)) return publicConfigEnabled()
      if (/\/v1\/models/.test(url)) return modelsOk()
      return null
    })
    await config.reloadRuntimeConfig()
    const state2 = config.useRuntimeConfig.getState()
    assert.equal(state2.config, null, 'Hive 401 后不得静默回退到遗留本地 Key')
    assert.ok(!requested.some((u) => u.includes('/v1/models')), '401 后不得用遗留本地 Key 请求 /v1/models')
    assert.equal(globalThis.localStorage.getItem('chat-demo:api-key'), 'legacy-local-key', '遗留 localStorage key 不被隐式删除（用户数据保留；仅在 Hive 构建不生效）')
  } finally {
    globalThis.fetch = realNodeFetch
    storage.removeItem('chat-demo:api-key')
    hive.useHiveSession.setState({ token: null, account: null, key: null, keyError: null })
    settingsDialogState.closeSettings()
    hiveAuthState.closeHiveLogin()
  }
}
console.log('OK N2: P1 回归通过（Hive 构建遗留本地 Key 不绕过登录门、401 不回退本地 Key、ensureApiKey 打开登录弹窗）')

// 配置网关（Hive 来源、无 systemPrompt）：验证默认系统提示词真正进入请求体
config.useRuntimeConfig.setState({
  ready: true,
  config: {
    source: 'hive',
    baseUrl: 'https://gateway.test',
    apiKey: 'probe-key',
    model: 'probe-model',
    models: ['probe-model'],
    modelOptions: [{ id: 'probe-model' }],
    systemPrompt: '',
    showModelSelector: true,
  },
  loadError: null,
  modelInfos: [],
})

const sseResponse = (frames) => {
  const text = frames.map((f) => `event: message\ndata: ${JSON.stringify(f)}\n\n`).join('')
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}
const okFrames = (replyText) => [
  { type: 'message_start', message: { id: 'm1', model: 'probe-model', usage: {} } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: replyText } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } },
  { type: 'message_stop' },
]
const realFetch = globalThis.fetch.bind(globalThis)
const requests = []
globalThis.fetch = async (url, init) => {
  const body = init?.body ? JSON.parse(init.body) : undefined
  requests.push({ url: String(url), body })
  return sseResponse(okFrames('探针回复'))
}

dbMock.__reset()
await chatStore.initChat()
assert.equal(chatStore.useChatStore.getState().ready, true)
const result = await chatStore.runHostChat('设置遗留项探针问题')
assert.equal(result.ok, true, JSON.stringify(result))
assert.equal(requests.length, 1, '一次模型请求')
const system = String(requests[0].body?.system ?? '')
assert.ok(system.startsWith('该助手为 FDE2E Chat。'), `请求 body.system 首段应为 FDE2E 默认提示词（实际 ${JSON.stringify(system.slice(0, 40))}）`)
assert.ok(!/DeepSeek|深度求索/.test(system), '请求 system 不含 DeepSeek/深度求索')
assert.equal(chatStore.DEFAULT_SYSTEM_PROMPT, '该助手为 FDE2E Chat。')

// 导出文件名 + ZIP 结构（STORE：明文可查 manifest/index）
const exported = await backup.exportHistory()
const ymd = (() => {
  const d = new Date()
  const pad = (v) => String(v).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
})()
assert.equal(exported.name, `fde2e_chat_${ymd}.zip`, `导出文件名应为 fde2e_chat_${ymd}.zip`)
assert.ok(/^fde2e_chat_\d{4}-\d{2}-\d{2}\.zip$/.test(exported.name), '导出文件名匹配 fde2e_chat_YYYY-MM-DD.zip')
assert.ok(!exported.name.includes('deepseek'), '导出文件名不含 deepseek')
const bytes = new Uint8Array(await exported.blob.arrayBuffer())
assert.deepEqual([...bytes.slice(0, 4)], [0x50, 0x4b, 3, 4], '导出 ZIP 以 PK\\x03\\x04 开头')
const decoded = new TextDecoder('latin1').decode(bytes)
assert.ok(decoded.includes('manifest.json'), '导出 ZIP 含 manifest.json')
assert.ok(decoded.includes('chat_session_index.json'), '导出 ZIP 含 chat_session_index.json')
assert.ok(decoded.includes('chat_sessions/'), '导出 ZIP 含 chat_sessions/')

// 旧文件名仍可导入（不看文件名）；坏文件仍以 BackupError 拒绝
const oldNamed = new File([bytes], 'deepseek_data-2026-12-31.zip', { type: 'application/zip' })
let importOk = false
try {
  const n = await backup.importHistory(oldNamed)
  importOk = true
  assert.equal(typeof n, 'number', 'importHistory 返回导入数量')
} catch (error) {
  assert.fail(`旧文件名 deepseek_data-2026-12-31.zip 应可导入，却失败: ${error}`)
}
assert.equal(importOk, true)
await assert.rejects(
  () => backup.importHistory(new File([new TextEncoder().encode('not a zip')], 'fde2e_chat_2027-01-02.zip', { type: 'application/zip' })),
  (error) => error?.name === 'BackupError' && error?.key === 'backupUnrecognized',
  '非 ZIP 文件应被 BackupError(backupUnrecognized) 拒绝'
)
console.log('OK N: Node 段通过（导出名 fde2e_chat_ + ZIP 结构 + 旧名可导入 + 坏文件拒绝 + 默认提示词 FDE2E + i18n/静态断言）')

// ---------------------------------------------------------------------------
// 2. Chrome 段
// ---------------------------------------------------------------------------
rmSync(shotDir, { recursive: true, force: true })
mkdirSync(shotDir, { recursive: true })
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
if (!existsSync(chromePath)) {
  console.log('SKIP Chrome 段：Chrome 不存在')
  rmSync(tmpRoot, { recursive: true, force: true })
  process.exit(0)
}

const PORT = Number(process.env.SETTINGS_ARCH_PROBE_PORT ?? 13696)
const CDP_PORT = Number(process.env.SETTINGS_ARCH_PROBE_CDP_PORT ?? 9346)
const ORIGIN = `http://127.0.0.1:${PORT}`
const distDir = path.join(root, 'dist')
const distHive = path.join(tmpRoot, 'dist-hive')
const distNohive = path.join(tmpRoot, 'dist-nohive')
const buildDist = (variant, env) => {
  execFileSync(path.join(root, 'node_modules', '.bin', 'rspack'), ['build', '-c', 'rspack.config.ts'], {
    cwd: root,
    stdio: 'pipe',
    env: { ...process.env, NODE_ENV: 'production', ...env },
  })
  rmSync(variant, { recursive: true, force: true })
  execFileSync('mv', [distDir, variant])
}
buildDist(distHive, {
  API_ORIGIN: ORIGIN,
  CHAT_CONFIG_URL: `${ORIGIN}/api/chat/public-config`,
  HIVE_API_ORIGIN: ORIGIN,
  COMM_ORIGIN: ORIGIN,
  USER_HOST_TEMPLATE: `${ORIGIN}/u/{username}`,
})
buildDist(distNohive, {
  API_ORIGIN: ORIGIN,
  CHAT_CONFIG_URL: '',
  HIVE_API_ORIGIN: '',
  COMM_ORIGIN: '',
  USER_HOST_TEMPLATE: `${ORIGIN}/u/{username}`,
})
let activeDistDir = distHive

const A_ACCOUNT = { id: 'acc-settings', username: 'alice', displayName: 'Alice' }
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
  const method = req.method ?? 'GET'
  if (pathname.startsWith('/api/')) {
    if (pathname === '/api/chat/key/ensure' && method === 'POST') {
      return json(res, 200, {
        bound: true,
        apiKey: 'mock-gateway-key',
        baseUrl: `${ORIGIN}/v1`,
        groupKey: 'normal',
        groupName: '普通组',
        balanceCents: 967,
        usedCents: 33,
        concurrency: 4,
      })
    }
    if (pathname === '/api/chat/config' && method === 'GET') {
      return json(res, 200, {
        config: { enabled: true, baseUrl: `${ORIGIN}/v1`, model: 'mock-model', models: [{ id: 'mock-model' }] },
        key: { bound: true, groupKey: 'normal', groupName: '普通组', balanceCents: 967, usedCents: 33, concurrency: 4 },
        account: A_ACCOUNT,
      })
    }
    if (pathname === '/api/chat/public-config') {
      return json(res, 200, { enabled: true, baseUrl: `${ORIGIN}/v1`, model: 'mock-model', models: ['mock-model'] })
    }
    if (pathname === '/api/me/attributes/trade_password') {
      return json(res, 404, { code: 'E_NOT_FOUND', message: '未设置交易密码' })
    }
    if (pathname === '/api/chat/points/me') {
      return json(res, 200, { account: A_ACCOUNT, points: { balanceCents: 967, usedCents: 33, groupKey: 'normal', groupName: '普通组', concurrency: 4 } })
    }
    if (pathname === '/api/chat/points/refresh' && method === 'POST') {
      return json(res, 200, { balanceCents: 967, usedCents: 33, groupKey: 'normal', groupName: '普通组', concurrency: 4 })
    }
    if (pathname === '/api/chat/points/intents' || pathname === '/api/chat/points/ledger') {
      return json(res, 200, { items: [], total: 0 })
    }
    if (pathname === '/api/chat/users') {
      return json(res, 200, { items: [], total: 0 })
    }
    return json(res, 404, { code: 'NOT_FOUND', message: 'mock: not found' })
  }
  if (pathname.startsWith('/v1/models')) {
    return json(res, 200, { data: [{ id: 'mock-model', display_name: 'Mock Model' }] })
  }
  if (pathname.startsWith('/v1/')) {
    return json(res, 200, {})
  }
  let filePath = path.join(activeDistDir, pathname === '/' ? 'index.html' : pathname)
  if (!existsSync(filePath) || !filePath.startsWith(activeDistDir)) {
    filePath = path.join(activeDistDir, 'index.html')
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
// 看门狗：任何 CDP 调用挂死时强制退出（报告可读）
const watchdog = setTimeout(() => {
  console.error('PROBE WATCHDOG: 超过 150s 未完成，强制退出')
  process.exit(2)
}, 150_000)
watchdog.unref()
const chromeUserDir = path.join(tmpRoot, 'chrome-profile')
try {
  execFileSync('pkill', ['-f', 'settings-arch-probe/chrome-profile'], { stdio: 'ignore' })
} catch {}
await sleep(300)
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
  { stdio: ['ignore', 'ignore', 'ignore'], detached: true }
)

let ws
let cdpId = 0
const pending = new Map()
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++cdpId
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`CDP send timeout: ${method}`))
    }, 20_000)
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v) },
      reject: (e) => { clearTimeout(timer); reject(e) },
    })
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
    } catch {}
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timeout: ${label}`)
    }
    await sleep(120)
  }
}
const shotFiles = []
const screenshot = async (name) => {
  const result = await send('Page.captureScreenshot', { format: 'png' })
  const file = path.join(shotDir, `${name}.png`)
  writeFileSync(file, Buffer.from(result.data, 'base64'))
  shotFiles.push(file)
  return file
}
const setViewport = async (width, height, mobile = false, dpr = 1) => {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile })
  await sleep(250)
}
const pageErrors = []
let exitCode = 0
const cleanup = async () => {
  try {
    process.kill(-chrome.pid, 'SIGKILL')
  } catch {}
  try {
    chrome.kill('SIGKILL')
  } catch {}
  try {
    server.closeAllConnections?.()
  } catch {}
  await new Promise((resolve) => server.close(resolve))
  await sleep(200)
  rmSync(tmpRoot, { recursive: true, force: true })
}

const clickSettingsButton = () =>
  evaluate(`(() => {
    const buttons = [...document.querySelectorAll('button')];
    const target = buttons.find((el) => el.textContent && el.textContent.trim() === '设置');
    if (!target) return false;
    target.click();
    return true;
  })()`)
const openSettingsDialog = async () => {
  let clicked = await clickSettingsButton()
  if (!clicked) {
    // 移动端/中屏：侧栏在抽屉里，先打开抽屉再点设置
    const opened = await evaluate(`(() => {
      const btn = document.querySelector('[data-testid="tablet-sider-open"]')
        || [...document.querySelectorAll('button')].find((el) => (el.getAttribute('aria-label') || '').includes('打开边栏'));
      if (!btn) return false;
      btn.click();
      return true;
    })()`)
    assert.ok(opened, '应能打开侧栏抽屉')
    await waitFor(`[...document.querySelectorAll('button')].some((el) => (el.textContent || '').trim() === '设置')`, 5_000, 'settings button in drawer')
    clicked = await clickSettingsButton()
  }
  assert.ok(clicked, '应能点击侧栏设置按钮')
  await waitFor(`document.querySelector('[role="dialog"] [role="tablist"]')`, 8_000, 'settings dialog')
}
const openDataSection = async () => {
  const clicked = await evaluate(`(() => {
    const tabs = [...document.querySelectorAll('[role="dialog"] [role="tab"]')];
    const data = tabs.find((el) => (el.textContent || '').includes('数据管理'));
    if (!data) return false;
    data.click();
    return true;
  })()`)
  assert.ok(clicked, '应能点击数据管理 tab')
  await sleep(250)
}
const closeTopDialog = async () => {
  await evaluate(`(() => {
    const dialogs = [...document.querySelectorAll('[role="dialog"]')];
    const close = dialogs.at(-1)?.querySelector('button[aria-label="关闭"], button[aria-label="Close"]');
    if (close) close.click();
  })()`)
  await waitFor(`document.querySelectorAll('[role="dialog"]').length === 0`, 5_000, 'dialogs closed')
}
const seedSession = async () => {
  await evaluate(`(async () => {
    const DB = 'chat-demo';
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(DB, 15);
      req.onupgradeneeded = () => {
        const d = req.result;
        const mk = (name, keyPath) => {
          if (!d.objectStoreNames.contains(name)) {
            const s = d.createObjectStore(name, { keyPath });
            if (name === 'sessionSummaries') s.createIndex('fileIds', 'fileIds', { multiEntry: true });
          }
        };
        for (const [n, k] of [['sessions','id'],['files','id'],['sessionsStaging','id'],['filesStaging','id'],['sessionSummaries','id'],['products','id'],['orders','id'],['deliveries','orderId'],['goodsKeys','accountId'],['sessionChunks','key'],['messageIndex','key'],['sessionCompactions','key'],['channels','key'],['hostRoutes','key'],['drafts','key']]) mk(n, k);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const tx = db.transaction(['sessionSummaries', 'sessionChunks', 'messageIndex'], 'readwrite');
    const put = (store, val) => new Promise((res, rej) => { const r = tx.objectStore(store).put(val); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const now = Date.now();
    const id = 'SET-S1';
    const msgU = { seq: 1, id: id + '-u1', role: 'user', content: '设置探针问题', files: [], createdAt: now - 1000, parentId: null };
    const msgA = { seq: 2, id: id + '-a1', role: 'assistant', createdAt: now - 500, model: 'mock-model', prefix: true, status: 'done', blocks: [{ type: 'text', text: '设置探针回复' }], parentId: id + '-u1' };
    await put('sessionSummaries', { id, title: '设置探针会话', createdAt: now - 2000, updatedAt: now, fileIds: [], rootMessageId: id + '-u1', leafMessageId: id + '-a1', lastSeq: 2, totalMessages: 2, chunkCount: 1, compactionCount: 0 });
    await put('sessionChunks', { key: id + '\\u0000' + '0', sessionId: id, index: 0, messages: [msgU, msgA], firstCreatedAt: now - 1000, lastCreatedAt: now - 500 });
    await put('messageIndex', { key: id + '\\u0000' + id + '-u1', sessionId: id, messageId: id + '-u1', seq: 1, chunkIndex: 0, offset: 0 });
    await put('messageIndex', { key: id + '\\u0000' + id + '-a1', sessionId: id, messageId: id + '-a1', seq: 2, chunkIndex: 0, offset: 1 });
    await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
    db.close();
    return true;
  })()`)
}

try {
  let wsUrl = null
  for (let i = 0; i < 80; i += 1) {
    await sleep(150)
    try {
      const list = await (await realFetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()
      const page = list.find((item) => item.type === 'page')
      if (page?.webSocketDebuggerUrl) {
        wsUrl = page.webSocketDebuggerUrl
        break
      }
    } catch {}
  }
  if (!wsUrl) {
    console.error('CDP fetch failed; chrome pid=', chrome.pid, 'exitCode=', chrome.exitCode)
    try { console.error(execFileSync('pgrep', ['-fl', 'settings-arch-probe/chrome-profile'], { encoding: 'utf8' })) } catch (e) { console.error('pgrep err', e.status) }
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
      const text = (msg.params?.args ?? []).map((arg) => arg.value ?? arg.description ?? '').join(' ')
      if (text) pageErrors.push(text)
    }
  }
  await send('Page.enable')
  await send('Runtime.enable')
  await setViewport(1440, 900)

  // 预置：Hive 登录态（可被 probe:logout=1 关闭），中文、浅色、桌面侧栏展开；
  // 截获 <a download> 的点击（记录文件名并读取 blob 字节，供旧名导入/结构断言）
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      try {
        if (localStorage.getItem('probe:logout') !== '1') {
          localStorage.setItem('chat-demo:hive-token', 'mock-token');
          localStorage.setItem('chat-demo:hive-account', JSON.stringify(${JSON.stringify(A_ACCOUNT)}));
        }
        if (!localStorage.getItem('chat-demo:locale')) localStorage.setItem('chat-demo:locale', 'zh-CN');
        if (!localStorage.getItem('chat-demo:theme-preference')) localStorage.setItem('chat-demo:theme-preference', 'light');
        localStorage.setItem('chat-demo:sider-collapsed', 'false');
      } catch {}
      window.__downloads = [];
      window.__exportDl = null;
      const origClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        const href = this.getAttribute('href') || '';
        const name = this.getAttribute('download') || '';
        if (name && href.startsWith('blob:')) {
          window.__downloads.push(name);
          const pending = fetch(href).then((r) => r.arrayBuffer()).then((buf) => {
            const u = new Uint8Array(buf);
            let text = '';
            try { text = new TextDecoder('latin1').decode(u); } catch {}
            window.__exportDl = { name, size: u.length, magic: [...u.slice(0, 4)], hasManifest: text.includes('manifest.json'), hasIndex: text.includes('chat_session_index.json'), bytes: Array.from(u) };
            return window.__exportDl;
          });
          window.__exportDlPending = pending;
          return;
        }
        return origClick.call(this);
      };
    })()`,
  })

  // ---- Hive 模式：设置 → 数据管理 ----
  await send('Page.navigate', { url: `${ORIGIN}/` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel hive')
  await sleep(400)
  await seedSession()
  await send('Page.navigate', { url: `${ORIGIN}/` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel hive after seed')
  await waitFor(`document.querySelector('[data-testid="session-item"]')`, 15_000, 'session item rendered')
  await openSettingsDialog()
  await openDataSection()
  await waitFor(`document.querySelector('[data-testid="settings-account-entry"]')`, 6_000, 'settings account entry')
  const hiveData = await evaluate(`(() => {
    const dialog = [...document.querySelectorAll('[role="dialog"]')].at(-1);
    const text = dialog ? dialog.textContent || '' : '';
    const entry = dialog?.querySelector('[data-testid="settings-account-entry"]');
    const entryCell = entry?.closest('div');
    const dialogRect = dialog ? dialog.getBoundingClientRect() : null;
    const content = dialog?.querySelector('[role="tabpanel"]');
    if (content) {
      content.scrollTop = content.scrollHeight;
    }
    const panel = dialog?.querySelector('[role="tabpanel"]');
    const lastCell = panel ? [...panel.querySelectorAll('div')].filter((el) => (el.textContent || '').trim().startsWith('删除所有对话')).at(-1) : null;
    const lastRect = lastCell ? lastCell.getBoundingClientRect() : null;
    const lastReachable = Boolean(lastRect && dialogRect && lastRect.bottom <= dialogRect.bottom + 1 && lastRect.top >= dialogRect.top - 1);
    const debugScroll = { contentScrollTop: content?.scrollTop ?? null, scrollHeight: content?.scrollHeight ?? null, clientHeight: content?.clientHeight ?? null, lastBottom: lastRect?.bottom ?? null, dialogBottom: dialogRect?.bottom ?? null, lastTop: lastRect?.top ?? null, dialogTop: dialogRect?.top ?? null };
    if (content) {
      content.scrollTop = 0;
    }
    return {
      hasPasswordInput: Boolean(dialog?.querySelector('input[type="password"]')),
      hasApiKeyText: text.includes('输入 API Key') || text.includes('请输入 API Key'),
      entryText: (entryCell?.textContent || '').trim(),
      entryVisible: Boolean(entry && entry.getClientRects().length > 0),
      hasImportDesc: text.includes('导入历史对话') && text.includes('支持 FDE2E Chat 导出的 ZIP 文件'),
      hasDeepSeek: text.includes('DeepSeek'),
      dialogInViewport: dialogRect ? dialogRect.top >= 0 && dialogRect.bottom <= window.innerHeight + 1 : false,
      lastCellReachable: lastReachable,
      debugScroll,
    };
  })()`)
  assert.equal(hiveData.hasPasswordInput, false, 'Hive 模式数据管理不应有 password 输入框')
  assert.equal(hiveData.hasApiKeyText, false, 'Hive 模式数据管理不应出现本地 API Key 文案')
  assert.equal(hiveData.entryVisible, true, '账号入口行可见')
  assert.ok(hiveData.entryText.includes('Alice') && hiveData.entryText.includes('967 积分'), `账号入口显示显示名与积分余额（实际 ${JSON.stringify(hiveData.entryText)}）`)
  assert.ok(hiveData.entryText.includes('我的账号'), '已登录账号入口按钮为「我的账号」')
  assert.equal(hiveData.hasImportDesc, true, '导入说明为 FDE2E Chat 口径')
  assert.equal(hiveData.hasDeepSeek, false, '数据管理不含 DeepSeek 文案')
  assert.equal(hiveData.dialogInViewport, true, '设置弹窗在视口内')
  assert.equal(
    hiveData.lastCellReachable,
    true,
    `设置数据管理最后一项滚到底后在弹窗内可达（实际 ${JSON.stringify(hiveData.debugScroll)}）`
  )
  await screenshot('01-hive-data-desktop')

  // 点击账号入口 → 设置关闭 + 账号弹窗打开（Alice / 剩余积分）
  await evaluate(`document.querySelector('[data-testid="settings-account-entry"]').click()`)
  await waitFor(`document.querySelector('[data-testid="account-my-qr"]')`, 8_000, 'account dialog opened from settings entry')
  const accountDialogText = await evaluate(`([...document.querySelectorAll('[role="dialog"]')].at(-1)?.textContent || '')`)
  assert.ok(accountDialogText.includes('Alice'), '账号弹窗显示显示名 Alice')
  assert.ok(accountDialogText.includes('积分余额') || accountDialogText.includes('Points balance'), '账号弹窗显示积分余额')
  await sleep(300)
  await screenshot('02-hive-account-dialog')
  await closeTopDialog()

  // 导出：点击「下载」→ 截获文件名与字节
  await openSettingsDialog()
  await openDataSection()
  await waitFor(`document.querySelector('[data-testid="history-export-download"]')`, 6_000, 'export download button')
  const exportEnabled = await evaluate(`!document.querySelector('[data-testid="history-export-download"]').disabled`)
  assert.equal(exportEnabled, true, '有会话时导出按钮可用')
  await evaluate(`document.querySelector('[data-testid="history-export-download"]').click()`)
  await waitFor(`Boolean(window.__exportDl)`, 15_000, 'export blob captured')
  const dl = await evaluate(`({ name: window.__exportDl.name, size: window.__exportDl.size, magic: window.__exportDl.magic, hasManifest: window.__exportDl.hasManifest, hasIndex: window.__exportDl.hasIndex })`)
  assert.ok(/^fde2e_chat_\d{4}-\d{2}-\d{2}\.zip$/.test(dl.name), `下载文件名应为 fde2e_chat_YYYY-MM-DD.zip（实际 ${dl.name}）`)
  assert.ok(!dl.name.includes('deepseek'), '下载文件名无 deepseek 前缀')
  assert.deepEqual(dl.magic, [80, 75, 3, 4], '导出 ZIP 以 PK 开头')
  assert.equal(dl.hasManifest, true, '导出 ZIP 含 manifest.json')
  assert.equal(dl.hasIndex, true, '导出 ZIP 含 chat_session_index.json')
  assert.ok(dl.size > 200, '导出 ZIP 非空')

  // 旧文件名导入：把导出的字节命名为 deepseek_data-2026-12-31.zip，经隐藏 file input 上传并确认
  await evaluate(`(() => {
    const input = document.querySelector('[data-testid="history-import-input"]');
    const bytes = new Uint8Array(window.__exportDl.bytes);
    const file = new File([bytes], 'deepseek_data-2026-12-31.zip', { type: 'application/zip' });
    const dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`)
  await waitFor(`document.querySelector('[data-testid="history-import-confirm"]')`, 6_000, 'import confirm dialog')
  await screenshot('03-hive-import-confirm')
  await evaluate(`document.querySelector('[data-testid="history-import-confirm"]').click()`)
  await waitFor(`document.body.textContent.includes('已导入 1 个对话')`, 15_000, 'old-named import succeeded')
  const afterImportText = await evaluate(`([...document.querySelectorAll('[role="dialog"]')].map((d) => d.textContent || '').join('\\n'))`)
  assert.ok(!afterImportText.includes('DeepSeek'), '导入成功后文案不含 DeepSeek')
  console.log(`OK C1: Hive 数据管理无本地 API Key + 账号入口 + 导出 ${dl.name} + 旧文件名导入成功`)

  // 坏文件导入失败提示（FDE2E 口径，无 DeepSeek）
  await evaluate(`(() => {
    const input = document.querySelector('[data-testid="history-import-input"]');
    const file = new File(['not a zip'], 'bad.zip', { type: 'application/zip' });
    const dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`)
  await waitFor(`document.querySelector('[data-testid="history-import-confirm"]')`, 6_000, 'bad import confirm dialog')
  await evaluate(`document.querySelector('[data-testid="history-import-confirm"]').click()`)
  await waitFor(`document.body.textContent.includes('无法识别该文件') || document.body.textContent.includes('文件导入失败')`, 15_000, 'bad import failed message')
  const badText = await evaluate(`([...document.querySelectorAll('[role="dialog"]')].map((d) => d.textContent || '').join('\\n'))`)
  assert.ok(badText.includes('无法识别该文件') && badText.includes('FDE2E Chat 导出的历史对话 ZIP'), '非 ZIP 导入失败显示 backupUnrecognized（FDE2E Chat 口径）')
  assert.ok(!badText.includes('DeepSeek'), '导入失败提示不含 DeepSeek')
  await screenshot('04-hive-import-failed')

  // 移动端 390×844：设置数据管理仍可用（入口行/三项操作在视口内，无横向溢出）
  await closeTopDialog()
  await setViewport(390, 844, true, 2)
  await openSettingsDialog()
  await openDataSection()
  await waitFor(`document.querySelector('[data-testid="settings-account-entry"]')`, 6_000, 'mobile account entry')
  const mobileData = await evaluate(`(() => {
    const dialog = [...document.querySelectorAll('[role="dialog"]')].at(-1);
    const r = dialog.getBoundingClientRect();
    const entry = dialog.querySelector('[data-testid="settings-account-entry"]');
    const er = entry ? entry.getBoundingClientRect() : null;
    return {
      dialogInViewport: r.top >= -1 && r.bottom <= window.innerHeight + 1 && r.left >= -1 && r.right <= window.innerWidth + 1,
      entryVisible: Boolean(er && er.width > 0 && er.height > 0 && er.right <= window.innerWidth + 1),
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      hasPasswordInput: Boolean(dialog.querySelector('input[type="password"]')),
    };
  })()`)
  assert.equal(mobileData.dialogInViewport, true, '移动端设置弹窗在视口内')
  assert.equal(mobileData.entryVisible, true, '移动端账号入口行可见且不溢出')
  assert.equal(mobileData.overflowX, false, '移动端无横向溢出')
  assert.equal(mobileData.hasPasswordInput, false, '移动端 Hive 模式也无本地 API Key 输入')
  await screenshot('05-hive-data-mobile')
  await closeTopDialog()

  // 375×667 + 768×1024 + 暗色：设置数据管理仍可用 & 描述文字对比度 ≥4.5（亮）/≥4.5（暗）
  const contrastCheck = async (label) => {
    const c = await evaluate(`(() => {
      const dialog = [...document.querySelectorAll('[role="dialog"]')].at(-1);
      const desc = dialog
        ? [...dialog.querySelectorAll('[role="tabpanel"] [class*="description"]')].find((el) => (el.textContent || '').trim().length > 0)
        : null;
      if (!desc) return null;
      const cs = getComputedStyle(desc);
      const parse = (v) => (v.match(/[\\d.]+/g) || []).slice(0, 3).map(Number);
      const lum = ([r, g, b]) => {
        const f = (x) => { const s = x / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      const fg = parse(cs.color);
      // 背景：向上找第一个非透明背景，否则白色（light）/ 卡片色
      let el = desc, bg = [255, 255, 255];
      while (el) {
        const b = getComputedStyle(el).backgroundColor;
        const m = b.match(/rgba?[(]([^)]+)[)]/);
        if (m) {
          const parts = m[1].split(/[\\s,\\/]+/).filter(Boolean).map(Number);
          if (parts.length >= 3 && Number.isFinite(parts[0]) && Number.isFinite(parts[1]) && Number.isFinite(parts[2]) && (parts.length < 4 || parts[3] > 0.5)) { bg = parts.slice(0, 3); break; }
        }
        el = el.parentElement;
      }
      const l1 = lum(fg), l2 = lum(bg);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      // 导入进度文字用 label-secondary（.importProgress），按同一背景实测令牌对比度
      const token = document.createElement('span');
      token.style.color = 'var(--dsw-alias-label-secondary)';
      token.style.position = 'absolute';
      document.body.appendChild(token);
      const tokenColor = getComputedStyle(token).color;
      token.remove();
      const tl = lum(parse(tokenColor));
      const tokenRatio = (Math.max(tl, l2) + 0.05) / (Math.min(tl, l2) + 0.05);
      return {
        color: cs.color,
        bg: bg.join(','),
        ratio: Math.round(ratio * 100) / 100,
        tokenColor,
        tokenRatio: Math.round(tokenRatio * 100) / 100,
      };
    })()`)
    assert.ok(c, `${label}: 应能读取 description 样式`)
    assert.ok(c.ratio >= 4.5, `${label}: 描述文字对比度应 ≥4.5:1（实际 ${c.ratio}，fg=${c.color} bg=${c.bg}）`)
    assert.ok(
      c.tokenRatio >= 4.5,
      `${label}: label-secondary（导入进度文字）对比度应 ≥4.5:1（实际 ${c.tokenRatio}，fg=${c.tokenColor} bg=${c.bg}）`
    )
  }
  for (const vp of [
    { name: '375x667', width: 375, height: 667, mobile: true, dark: false },
    { name: '768x1024', width: 768, height: 1024, mobile: true, dark: false },
    { name: '1440-dark', width: 1440, height: 900, mobile: false, dark: true },
  ]) {
    await setViewport(vp.width, vp.height, vp.mobile, vp.mobile ? 2 : 1)
    await evaluate(`(() => { const body = document.body; if (${vp.dark}) body.setAttribute('data-ds-dark-theme', 'dark'); else body.removeAttribute('data-ds-dark-theme'); })()`)
    await sleep(300)
    await openSettingsDialog()
    await openDataSection()
    await waitFor(`document.querySelector('[data-testid="settings-account-entry"]')`, 6_000, `${vp.name} account entry`)
    const vpData = await evaluate(`(() => {
      const dialog = [...document.querySelectorAll('[role="dialog"]')].at(-1);
      const r = dialog.getBoundingClientRect();
      const entry = dialog.querySelector('[data-testid="settings-account-entry"]');
      const er = entry?.getBoundingClientRect();
      return {
        dialogInViewport: r.top >= -1 && r.bottom <= window.innerHeight + 1 && r.left >= -1 && r.right <= window.innerWidth + 1,
        entryVisible: Boolean(er && er.width > 0 && er.height > 0 && er.right <= window.innerWidth + 1),
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        hasPasswordInput: Boolean(dialog.querySelector('input[type="password"]')),
      };
    })()`)
    assert.equal(vpData.dialogInViewport, true, `${vp.name}: 设置弹窗在视口内`)
    assert.equal(vpData.entryVisible, true, `${vp.name}: 账号入口行可见不溢出`)
    assert.equal(vpData.overflowX, false, `${vp.name}: 无横向溢出`)
    assert.equal(vpData.hasPasswordInput, false, `${vp.name}: 无本地 API Key 输入`)
    await contrastCheck(vp.name)
    await screenshot(`05c-hive-data-${vp.name}`)
    await closeTopDialog()
  }
  await evaluate(`(() => { document.body.removeAttribute('data-ds-dark-theme'); })()`)
  await setViewport(1440, 900)

  // 未登录 Hive + 遗留本地 API Key：不得绕过 Hive 登录门（P1 回归）
  await evaluate(`(() => {
    localStorage.setItem('probe:logout', '1');
    localStorage.setItem('chat-demo:api-key', 'legacy-local-key');
    localStorage.removeItem('chat-demo:hive-token');
    localStorage.removeItem('chat-demo:hive-account');
  })()`)
  await send('Page.navigate', { url: `${ORIGIN}/` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel hive guest')
  await sleep(400)
  await waitFor(`document.body.innerText.includes('登录 FDE2E 账号')`, 12_000, 'legacy local key does not bypass Hive login gate')
  assert.equal(await evaluate(`Boolean(document.querySelector('textarea'))`), false, 'Hive 未登录 + 遗留本地 Key 仍显示登录门（无输入框）')
  await screenshot('05b-hive-guest-legacy-key-gate')
  await openSettingsDialog()
  await openDataSection()
  await waitFor(`document.querySelector('[data-testid="settings-account-entry"]')`, 6_000, 'guest account entry')
  const guestEntry = await evaluate(`(() => {
    const dialog = [...document.querySelectorAll('[role="dialog"]')].at(-1);
    const entry = dialog.querySelector('[data-testid="settings-account-entry"]');
    const text = dialog.textContent || '';
    return { entryText: (entry?.textContent || '').trim(), dialogText: text };
  })()`)
  assert.ok(guestEntry.entryText.includes('前往 FDE2E 登录'), `未登录入口按钮为前往 FDE2E 登录（实际 ${JSON.stringify(guestEntry.entryText)}）`)
  assert.equal(guestEntry.dialogText.includes('输入 API Key'), false, '未登录 Hive 数据管理也不出现本地 API Key')
  await screenshot('06-hive-data-guest')
  await evaluate(`document.querySelector('[data-testid="settings-account-entry"]').click()`)
  await waitFor(`[...document.querySelectorAll('[role="dialog"]')].some((d) => (d.textContent || '').includes('使用 FDE2E 账号登录'))`, 6_000, 'hive login dialog')
  const loginText = await evaluate(`([...document.querySelectorAll('[role="dialog"]')].at(-1)?.textContent || '')`)
  assert.ok(loginText.includes('OIDC + PKCE'), '登录弹窗说明 OIDC + PKCE')
  assert.ok(loginText.includes('前往 FDE2E 登录'), '登录弹窗含登录按钮')
  assert.ok(!loginText.includes('当前站点未配置'), 'Hive 已配置时不显示未配置提示')
  await screenshot('07-hive-login-dialog')
  await closeTopDialog()
  console.log('OK C2: 未登录 Hive 数据管理入口 → Hive 登录弹窗')

  // ---- 非 Hive 构建（HIVE_API_ORIGIN=''）：本地 API Key 回退表单保留 ----
  activeDistDir = distNohive
  await evaluate(`(() => {
    localStorage.clear();
    localStorage.setItem('probe:logout', '1');
    localStorage.setItem('chat-demo:locale', 'zh-CN');
    localStorage.setItem('chat-demo:theme-preference', 'light');
  })()`)
  await send('Page.navigate', { url: `${ORIGIN}/` })
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel nohive')
  // 本地模式且无配置：App 自动打开设置并选中数据管理（ensureApiKey）
  await waitFor(`document.querySelector('[role="dialog"] [role="tablist"]')`, 10_000, 'nohive settings auto-opened')
  await waitFor(`Boolean(document.querySelector('[role="dialog"] input[type="password"]'))`, 6_000, 'nohive api key input')
  const nohiveData = await evaluate(`(() => {
    const dialog = [...document.querySelectorAll('[role="dialog"]')].at(-1);
    const tabs = [...dialog.querySelectorAll('[role="tab"]')];
    const dataTab = tabs.find((el) => (el.textContent || '').includes('数据管理'));
    const input = dialog.querySelector('input[type="password"]');
    const text = dialog.textContent || '';
    // 对话框外的聊天输入框：必须真实可见且未禁用（不是登录门挡住/被禁用的壳）。
    // 逐级检查 computed display/visibility/opacity，visibility:hidden 与 opacity:0
    // 的祖先都会让 getBoundingClientRect 仍然非零，必须单独排除。
    const shown = (el) => {
      for (let node = el; node; node = node.parentElement) {
        const cs = getComputedStyle(node);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
      }
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const composer = [...document.querySelectorAll('textarea')]
      .filter((el) => !dialog.contains(el))
      .find((el) => !el.disabled && shown(el));
    return {
      dataSelected: dataTab?.getAttribute('aria-selected') === 'true',
      hasAccountEntry: Boolean(dialog.querySelector('[data-testid="settings-account-entry"]')),
      placeholder: input?.getAttribute('placeholder') || '',
      hasApiKeyStart: text.includes('输入 API Key 开始使用'),
      hasHiveLogin: text.includes('前往 FDE2E') || text.includes('FDE2E 账号'),
      composerVisible: Boolean(composer),
      composerPlaceholder: composer?.getAttribute('placeholder') || '',
      hasLoginGate: document.body.innerText.includes('登录 FDE2E 账号开始对话'),
    };
  })()`)
  assert.equal(nohiveData.dataSelected, true, '非 Hive 无配置自动打开数据管理')
  assert.equal(nohiveData.hasAccountEntry, false, '非 Hive 不显示 Hive 账号入口行')
  assert.equal(nohiveData.hasApiKeyStart, true, '非 Hive 显示「输入 API Key 开始使用」')
  assert.equal(nohiveData.placeholder, '请输入 API Key', '非 Hive 显示本地 API Key 输入框')
  assert.equal(nohiveData.hasHiveLogin, false, '非 Hive 不显示 Hive 登录引导')
  assert.equal(nohiveData.hasLoginGate, false, '非 Hive 不渲染 Hive 登录门')
  assert.equal(nohiveData.composerVisible, true, '非 Hive 对话框外聊天输入框可见且未禁用')
  assert.equal(
    nohiveData.composerPlaceholder,
    '请输入消息',
    `非 Hive 聊天输入框为真实输入框（placeholder=${JSON.stringify(nohiveData.composerPlaceholder)}）`
  )
  await screenshot('08-nohive-data')
  // 输入本地 Key 并校验保存（mock /v1/models 200）
  await evaluate(`(() => {
    const input = document.querySelector('[role="dialog"] input[type="password"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'local-test-key-123');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    return true;
  })()`)
  await waitFor(`localStorage.getItem('chat-demo:api-key') === 'local-test-key-123'`, 8_000, 'local api key saved')
  await closeTopDialog()
  console.log('OK C3: 非 Hive 构建保留本地 API Key 表单并可保存')

  assert.deepEqual(pageErrors, [], `页面不应有 console error/exception: ${pageErrors.join('; ')}`)
  console.log(`PROBE PASS: settings-arch-probe 全部通过；截图 ${shotFiles.length} 张保存于 ${shotDir}`)
} catch (error) {
  exitCode = 1
  console.error('PROBE FAIL:', error?.stack || error)
  process.exitCode = 1
} finally {
  await cleanup()
}
if (exitCode !== 0) process.exit(1)

// ---------------------------------------------------------------------------
// 3. 反向突变自证
// ---------------------------------------------------------------------------
if (process.env.SETTINGS_ARCH_PROBE_NO_MUTATION) {
  process.exit(0)
}
if (!process.env.SETTINGS_ARCH_PROBE_NO_MUTATION) {
  const names = Object.keys(MUTATIONS)
  const killed = []
  for (const name of names) {
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), `--mutate=${name}`], {
      cwd: root,
      encoding: 'utf8',
      timeout: 600_000,
    })
    const ok = r.status === 0 && (r.stdout || '').includes('MUTATION KILLED')
    assert.ok(ok, `突变 ${name} 未被探针杀死: stdout=${(r.stdout || '').slice(-300)} stderr=${(r.stderr || '').slice(-300)}`)
    killed.push(name)
  }
  console.log(`MUTATION SELF-PROOF PASS: ${killed.length}/${names.length} → ${killed.join(', ')}`)
}
process.exit(0)
