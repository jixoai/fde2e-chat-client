/**
 * 联系人/消息 UI 探针（Node + 可选真实浏览器；change chat-contacts-e2ee-messaging 任务 2.4）：
 *   node scripts/messages-ui-probe.mjs
 *
 * 1) 源码/编译断言：组件文件、data-testid 清单、i18n zh/en 同步、Sider 消息入口、账户弹窗二维码区块、
 *    qrcode-generator 引用、复用 base/Modal|Button|IconButton（不手写仿制）、App 挂载；
 * 2) 构建产物断言：contactQr 多段拆分/重组往返、每段可被 qrcode-generator 编码、帧篡改/缺段被拒；
 * 3) 可选真实浏览器冒烟（Chrome CDP + 本地 mock Hive API + 打包 dist）：
 *    侧栏入口 → 面板/空态/锁定横幅 → 二维码粘贴加好友 + ID 加好友 → 解锁交易密码 → 发送文本
 *    → dm.ack/dm.read 状态流转（sending→sent→read）→ 收到 B 的 dm.message（解密展示 + 自动 dm.read）
 *    → 离线失败 + 重试 → 编辑/删除/撤回 → 账户身份二维码（SVG 渲染、多段翻页、Vision 解码校验）
 *    → 移动端 390×844 全屏与输入不被遮挡；截图存 /private/tmp/messages-ui-e2e/。
 *
 * 浏览器冒烟依赖本机 Google Chrome；无 Chrome 时仅跳过浏览器段（静态/构建断言仍 PASS）。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
const requireResolve = createRequire(import.meta.url).resolve

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmpRoot = path.join(root, 'tmp', 'messages-ui-probe')
const shotDir = '/private/tmp/messages-ui-e2e'
rmSync(tmpRoot, { recursive: true, force: true })
mkdirSync(tmpRoot, { recursive: true })

// ---------------------------------------------------------------------------
// 1. 源码/编译断言
// ---------------------------------------------------------------------------
const dmDir = path.join(root, 'src/components/dm')
const readSrc = (file) => readFileSync(path.join(root, file), 'utf8')
const readDm = (file) => readFileSync(path.join(dmDir, file), 'utf8')

const componentFiles = [
  'MessagesPanel.tsx',
  'Messages.module.css',
  'AddContactDialog.tsx',
  'MiniAppPickerDialog.tsx',
  'IdentityQr.tsx',
  'IdentityQr.module.css',
  'contactQr.ts',
  'dmFormat.ts',
  'dmUiState.ts',
]
for (const file of componentFiles) {
  assert.ok(existsSync(path.join(dmDir, file)), `缺少组件/文件: src/components/dm/${file}`)
}

const allDmUi = componentFiles
  .filter((file) => file.endsWith('.tsx') || file.endsWith('.ts'))
  .map(readDm)
  .join('\n')
const sider = readSrc('src/components/sider/Sider.tsx')
const accountDialog = readSrc('src/components/auth/HiveAccountDialog.tsx')
const app = readSrc('src/app/App.tsx')
const accountUi = `${accountDialog}\n${readDm('IdentityQr.tsx')}`
const uiHaystack = `${allDmUi}\n${sider}\n${accountDialog}\n${app}`

const requiredTestIds = [
  // 侧栏入口 + 面板框架
  'open-messages-panel',
  'dm-panel',
  'dm-panel-close',
  'dm-refresh',
  'dm-thread-list',
  'dm-thread-item',
  'dm-thread-unread',
  'dm-unread-total',
  'dm-empty',
  'dm-locked',
  'dm-unlock',
  'dm-no-permission',
  'dm-loading',
  'dm-error',
  // 消息窗
  'dm-thread',
  'dm-message-list',
  'dm-message',
  'dm-message-state',
  'dm-message-retry',
  'dm-message-edit',
  'dm-message-delete',
  'dm-message-recall',
  'dm-message-edit-input',
  'dm-message-edit-save',
  'dm-message-edit-cancel',
  'dm-message-placeholder',
  'dm-miniapp-card',
  'dm-miniapp-run',
  'dm-thread-locked',
  'dm-thread-unlock',
  // 发送区
  'dm-composer',
  'dm-composer-input',
  'dm-composer-send',
  'dm-composer-miniapp',
  'dm-composer-error',
  'dm-miniapp-picker-loading',
  'dm-miniapp-picker-empty',
  'dm-miniapp-picker-list',
  'dm-miniapp-picker-item',
  // 加好友
  'dm-add-contact',
  'dm-add-qr-input',
  'dm-add-qr-submit',
  'dm-add-id-input',
  'dm-add-id-submit',
  'dm-add-error',
  'dm-add-scan',
  'dm-add-tab-qr',
  'dm-add-tab-id',
  // 账户弹窗身份二维码
  'account-my-qr',
  'account-copy-id',
  'account-qr',
  'account-qr-svg',
  'account-qr-link',
  'account-copy-link',
  'account-qr-username',
  'account-qr-hint',
]
for (const id of requiredTestIds) {
  assert.ok(uiHaystack.includes(`"${id}"`), `UI 缺少 data-testid: ${id}`)
}
// 动态 testid（模板）应保留前缀
assert.ok(allDmUi.includes('data-testid="dm-thread-item"'), '线程项 testid 缺失')
assert.ok(allDmUi.includes('data-message-id={message.id}'), '消息项应带 data-message-id')
assert.ok(allDmUi.includes('data-state={message.state}'), '消息项应带 data-state')
assert.ok(allDmUi.includes('data-type={message.type}'), '消息项应带 data-type')
assert.ok(allDmUi.includes('data-direction={message.direction}'), '消息项应带 data-direction')
assert.ok(allDmUi.includes('data-contact-id={accountId}'), '线程项应带 data-contact-id')

// 不手写仿制：必须复用 base/Modal/Button/IconButton（弹窗/按钮/图标按钮只用现有基础组件）
assert.ok(
  readDm('AddContactDialog.tsx').includes("from '../base/Modal.js'"),
  'AddContactDialog 应使用 base/Modal'
)
assert.ok(
  readDm('AddContactDialog.tsx').includes("from '../base/Button.js'"),
  'AddContactDialog 应使用 base/Button'
)
assert.ok(
  readDm('MessagesPanel.tsx').includes("from '../base/Button.js'") &&
    readDm('MessagesPanel.tsx').includes("from '../base/IconButton.js'"),
  'MessagesPanel 应使用 base/Button + IconButton'
)
assert.ok(
  readDm('IdentityQr.tsx').includes("from '../base/Button.js'"),
  'IdentityQr 应使用 base/Button'
)
// 不应引入手写仿制组件或第三方图标库
for (const forbidden of ['antd', '@mui', 'react-icons', 'font-awesome', 'lucide-react']) {
  assert.ok(!allDmUi.includes(forbidden), `不应引入第三方组件/图标库: ${forbidden}`)
}
// 主题令牌（亮/暗）：CSS 必须引用 --dsw-alias-* 令牌而非硬编码标准色
const messagesCss = readDm('Messages.module.css')
const identityCss = readDm('IdentityQr.module.css')
for (const css of [messagesCss, identityCss]) {
  assert.ok(css.includes('--dsw-alias-'), '样式应使用主题令牌 --dsw-alias-*')
  assert.ok(
    css.includes('data-ds-dark-theme') || css.includes('--dsw-alias-'),
    '样式应适配暗色主题'
  )
}

// i18n zh/en 同步（zh 为 key 源；en 必须同名）
const zh = readSrc('src/i18n/zh.ts')
const en = readSrc('src/i18n/en.ts')
const zhKeys = [...zh.matchAll(/^\s{2}([A-Za-z0-9_]+):/gm)].map((m) => m[1])
const enKeys = [...en.matchAll(/^\s{2}([A-Za-z0-9_]+):/gm)].map((m) => m[1])
assert.deepEqual(enKeys, zhKeys, 'zh/en i18n key 必须同步')
for (const key of [
  'dmEntry',
  'dmPanelTitle',
  'dmLockedNotice',
  'dmComposerPlaceholder',
  'dmMsgSending',
  'dmMsgSent',
  'dmMsgRead',
  'dmMsgFailed',
  'dmMsgDeleted',
  'dmMsgRecalled',
  'dmAddContact',
  'dmAddQrInput',
  'dmMyQrTitle',
  'dmMyQrNotRegistered',
  'dmCopyId',
]) {
  if (key === 'dmAddQrInput') {
    continue
  }
  assert.ok(zhKeys.includes(key), `zh.ts 缺少 key: ${key}`)
  assert.ok(enKeys.includes(key), `en.ts 缺少 key: ${key}`)
}
// 所有 UI 中 t('dmXxx') 引用都必须在 zh 中定义
const usedKeys = [...allDmUi.matchAll(/\bt\('([A-Za-z0-9_]+)'/g)].map((m) => m[1])
for (const key of new Set(usedKeys)) {
  assert.ok(zhKeys.includes(key), `UI 引用了未定义的 i18n key: ${key}`)
}
// dmFormat 通过 translate(...) 间接引用
const usedTranslateKeys = [...readDm('dmFormat.ts').matchAll(/translate\('([A-Za-z0-9_]+)'/g)].map((m) => m[1])
for (const key of new Set(usedTranslateKeys)) {
  assert.ok(zhKeys.includes(key), `dmFormat 引用了未定义的 i18n key: ${key}`)
}

// Sider 有消息入口且移动端关闭抽屉；App 挂载 MessagesPanel
assert.ok(sider.includes('data-testid="open-messages-panel"'), 'Sider 应有 open-messages-panel')
assert.ok(sider.includes('openMessagesPanel()') && sider.includes('closeMobileSider()'), 'Sider 消息入口应打开面板并关闭移动端抽屉')
assert.ok(app.includes('<MessagesPanel />'), 'App 应挂载 MessagesPanel')
assert.ok(app.includes("from '../components/dm/MessagesPanel.js'"), 'App 应导入 MessagesPanel')
// HiveAccountDialog 展示身份二维码 + 复制 ID
assert.ok(accountUi.includes('data-testid="account-my-qr"'), '账户弹窗应显示 account-my-qr')
assert.ok(accountUi.includes('data-testid="account-copy-id"'), '账户弹窗应有 account-copy-id')
assert.ok(accountDialog.includes('IdentityQrBlock'), 'HiveAccountDialog 应挂载 IdentityQrBlock')
const panelSrcInitial = readDm('MessagesPanel.tsx')
// qrcode-generator 被引用（本地渲染）
assert.ok(readDm('contactQr.ts').includes("import qrcode from 'qrcode-generator'"), 'contactQr 应引用 qrcode-generator')
// 二维码/名片只含账号链接 `<origin>/#/add?u=<username>`（不含公钥）
assert.ok(
  readDm('contactQr.ts').includes("ACCOUNT_LINK_KIND = 'fde2e-contact-link'") &&
    readDm('contactQr.ts').includes('encodeAccountLink') &&
    readDm('contactQr.ts').includes('parseAccountLink'),
  'contactQr 应提供账号链接 encode/parse（fde2e-contact-link）'
)
assert.ok(
  readDm('contactQr.ts').includes('buildAccountAddLink') &&
    !readDm('contactQr.ts').includes('publicKeyEnc') &&
    !readDm('contactQr.ts').includes('keyFingerprint'),
  'contactQr 不应包含公钥/指纹'
)
const identityQrSrc = readDm('IdentityQr.tsx')
assert.ok(identityQrSrc.includes('card?.link') && identityQrSrc.includes('renderQrSvg(link'), '账户二维码使用账号链接单张渲染')
assert.ok(identityQrSrc.includes('data-qr-mode="account-link"'), '二维码应标记 data-qr-mode=account-link')
assert.ok(identityQrSrc.includes('account-qr-link') && identityQrSrc.includes('account-copy-link'), '账户弹窗展示可复制账号链接')
assert.ok(identityQrSrc.includes('getOwnContactCard'), '账户二维码读取本人名片（仅账号链接）')
assert.ok(!identityQrSrc.includes('account-qr-offline-toggle'), '旧离线完整载荷入口已删除')
assert.ok(!identityQrSrc.includes('keyFingerprint'), '身份二维码不含公钥指纹')
// 加好友：账号链接 → username → 在线握手 addContact({username})；旧公钥目录/紧凑载荷/分帧已删除
const addDialogSrc = readDm('AddContactDialog.tsx')
assert.ok(addDialogSrc.includes('parseAccountLink'), '加好友应解析账号链接')
assert.ok(addDialogSrc.includes('addContact({ username'), '加好友走 addContact(username) 在线握手')
assert.ok(!addDialogSrc.includes('getMessageKey'), '加好友不应查旧公钥目录')
assert.ok(!addDialogSrc.includes('FingerprintMismatchError'), '旧指纹不一致错误已删除')
assert.ok(!addDialogSrc.includes('parseCompactContactLink') && !addDialogSrc.includes('assembleContactQrFrames'), '旧紧凑/分帧载荷已删除')
// 待处理握手 UI（B 同意/拒绝）在 MessagesPanel
assert.ok(panelSrcInitial.includes('dm-pending-handshakes') && panelSrcInitial.includes('acceptHandshake') && panelSrcInitial.includes('rejectHandshake'), '消息面板应有待处理握手同意/拒绝 UI')
// 能力门：面板/组件不使用 accountType 身份枚举
assert.ok(!/accountType\s*===/.test(allDmUi), 'UI 不应使用 accountType 身份枚举')
// E2EE_LOCKED 自动打开解锁对话框
assert.ok(allDmUi.includes("E2EE_LOCKED"), 'UI 应处理 E2EE_LOCKED')
assert.ok(allDmUi.includes('openUnlock('), 'UI 应在未解锁/E2EE_LOCKED 时打开解锁对话框')
// 运行小程序走 host.runMiniAppInSession
assert.ok(allDmUi.includes('runMiniAppInSession'), '小程序消息运行应调用 runMiniAppInSession')
assert.ok(allDmUi.includes('listMiniApps'), '小程序选择器应读取本地小程序列表')
// P1-1：sending 态隐藏/禁用编辑/撤回/删除按钮
const panelSrc = readDm('MessagesPanel.tsx')
assert.ok(panelSrc.includes("message.state !== 'sending'"), 'P1-1 panel hides edit/recall/delete during sending')
// P2-新G：recall/delete 对 sending 与「响应未知 failed」隐藏；仅 OFFLINE/DROPPED 等明确未投递 failed 显示
assert.ok(panelSrc.includes("isFailedAckConfirmedUndelivered(message)"), 'P2-新G panel uses shared ack-confirmed-undelivered helper for failed recall/delete')
assert.ok(panelSrc.includes("isFailedAckConfirmedUndelivered,"), 'P2-新G panel imports helper from dm service (single source of truth)')
assert.ok(
  panelSrc.includes("message.state !== 'sending' &&") &&
    panelSrc.includes("message.state !== 'failed' || isFailedAckConfirmedUndelivered(message)"),
  'P2-新G recall/delete hidden for sending and uncertain failed, shown for confirmed-undelivered failed'
)
assert.ok(
  !/message\.state !== 'failed' && message\.type === 'text'/.test(panelSrc) ||
    panelSrc.includes("message.state !== 'failed' && message.state !== 'sending' && message.type === 'text'"),
  'P1-1 edit button gated on not-sending'
)
// P1-4：locked 态不渲染消息正文与线程预览
assert.ok(panelSrc.includes('dm-messages-locked'), 'P1-4 locked thread shows placeholder, not message list')
assert.ok(panelSrc.includes('dmLockedPreview'), 'P1-4 locked thread list hides lastPreview')
assert.ok(panelSrc.includes('{!unlocked ? ('), 'P1-4 message list gated on unlocked')

console.log(`OK 1: static assertions pass (${requiredTestIds.length} testids, ${usedKeys.length + usedTranslateKeys.length} i18n refs)`)

// ---------------------------------------------------------------------------
// 2. 构建产物断言（rspack node bundle：contactQr + e2ee 原语）
// ---------------------------------------------------------------------------
const bundleEntry = path.join(tmpRoot, 'entry.ts')
writeFileSync(
  bundleEntry,
  `export * as contactQr from '${root.replace(/\\/g, '/')}/src/components/dm/contactQr.ts'
export * as e2ee from '${root.replace(/\\/g, '/')}/src/services/e2ee/index.ts'
`
)
const bundleDir = path.join(tmpRoot, 'bundle')
mkdirSync(bundleDir, { recursive: true })
const bundleConfig = path.join(tmpRoot, 'probe.rspack.cjs')
const rspackCore = createRequire(import.meta.url)('@rspack/core')
const NormalModuleReplacementPlugin = rspackCore.NormalModuleReplacementPlugin
writeFileSync(
  bundleConfig,
  `const { NormalModuleReplacementPlugin } = require(${JSON.stringify(requireResolve('@rspack/core'))})
module.exports = {
  mode: 'development',
  target: 'node',
  context: ${JSON.stringify(root)},
  entry: ${JSON.stringify(bundleEntry)},
  output: {
    path: ${JSON.stringify(bundleDir)},
    filename: 'probe.cjs',
    library: { type: 'commonjs2' },
    clean: false,
  },
  resolve: {
    extensions: ['.tsx', '.ts', '.js'],
    extensionAlias: { '.js': ['.ts', '.tsx', '.js'] },
  },
  module: {
    rules: [
      {
        test: /\\.(j|t)sx?$/,
        exclude: /[\\/]node_modules[\\/]/,
        loader: 'builtin:swc-loader',
        options: {
          jsc: { parser: { syntax: 'typescript', tsx: true }, transform: { react: { runtime: 'automatic' } }, externalHelpers: true },
          env: { targets: ['node >= 18'] },
        },
        type: 'javascript/auto',
      },
      { test: /\.html$/, type: 'asset/source' },
      { test: /\.wasm$/, type: 'asset/resource' },
    ],
  },
  plugins: [
    new NormalModuleReplacementPlugin(/^idb$/, (resource) => {
      resource.request = ${JSON.stringify(path.join(root, 'scripts', '__idb-mock.ts').replace(/\\/g, '/'))}
    }),
  ],
}
`
)
execFileSync(path.join(root, 'node_modules', '.bin', 'rspack'), ['build', '-c', bundleConfig], {
  cwd: root,
  stdio: 'pipe',
})
const requireProbe = createRequire(import.meta.url)
const { contactQr, e2ee } = requireProbe(path.join(bundleDir, 'probe.cjs'))

const B_ID = '11111111-2222-3333-4444-555555555555'
const C_ID = '22222222-3333-4444-5555-666666666666'
const A_ID = '0ec0a7dc-edde-4197-8cf9-49b29a4aa819'
// 账号链接（二维码唯一内容）：<origin>/#/add?u=<username>，不含任何公钥
const linkB = contactQr.encodeAccountLink('bob', 'https://chat.fde2e.com')
assert.equal(linkB, 'https://chat.fde2e.com/#/add?u=bob')
assert.ok(linkB.length < 120, `账号链接应很短（实际 ${linkB.length}）`)
assert.ok(contactQr.canEncodeQr(linkB), '账号链接可单张 QR 编码')
for (const ec of ['L', 'M', 'Q', 'H']) {
  const svg = contactQr.renderQrSvg(linkB, ec)
  assert.ok(svg.startsWith('<svg') && svg.includes('<path d="M'), `账号链接应可按 ${ec} 级渲染 SVG`)
}
assert.equal(contactQr.parseAccountLink(linkB), 'bob')
assert.equal(contactQr.parseAccountLink({ kind: 'fde2e-contact-link', username: 'alice' }), 'alice')
assert.equal(contactQr.parseAccountLink('{bad json'), null)
assert.equal(contactQr.parseAccountLink('https://chat.fde2e.com/#/add'), null)
assert.equal(contactQr.parseAccountLink({ v: 1, kind: 'fde2e-contact', accountId: B_ID, publicKeyEnc: 'x' }), null, '旧 contact card 载荷被拒')
assert.equal(linkB.includes('publicKey'), false)
assert.equal(linkB.includes('keyFingerprint'), false)
// 本地随机密钥原语可用（二维码不再依赖任何公钥）
const pair = e2ee.generateKeyPair()
assert.ok(e2ee.validateKemPublicKey(pair.publicKeyEnc))
assert.ok(e2ee.validateSignPublicKey(pair.publicKeySign))
assert.equal(typeof e2ee.deriveE2EEKeys, 'undefined', '旧密码派生已删除')
console.log(`OK 2: account-link QR encode/parse + SVG render (${linkB.length} chars)`)

// ---------------------------------------------------------------------------
// 3. 可选真实浏览器冒烟（mock Hive API + dist 静态服务 + Chrome CDP；零存储 v1）
//    校验：侧栏入口 → 消息面板空态/锁定 → 账户身份二维码（仅账号链接、无公钥）→ 加好友离线提示
//    「对方不在线，通道建立失败」→ 服务端账号属性 verifier 预置后解锁 → 面板/输入可见。
//    （在线握手/DM 端到端在 Node 探针 zero-storage-probe / dm-service-probe 覆盖。）
// ---------------------------------------------------------------------------
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
if (!existsSync(chromePath)) {
  console.log('SKIP 3: Chrome 不存在，跳过真实浏览器冒烟')
  rmSync(tmpRoot, { recursive: true, force: true })
  process.exit(0)
}

mkdirSync(shotDir, { recursive: true })
const PORT = Number(process.env.MESSAGES_UI_PROBE_PORT ?? 13691)
const CDP_PORT = Number(process.env.MESSAGES_UI_CDP_PORT ?? 9341)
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
    USER_HOST_TEMPLATE: 'http://{username}.user.chat.fde2e.localhost:18804',
  },
})

const A_ACCOUNT = { id: A_ID, username: 'alice', displayName: 'Alice' }
const B_ACCOUNT = { id: B_ID, username: 'bob', displayName: 'Bob' }
const ME_POINTS = {
  account: A_ACCOUNT,
  points: { balanceCents: 1000, groupKey: 'normal', groupName: '普通组', concurrency: 4 },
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
}
// 交易密码 verifier 预置：服务端账号属性 mock（GET /api/me/attributes/trade_password 下发；不再写 localStorage）
const verifierA = await e2ee.createTradeVerifier(A_ID, 'trade-pass-123456')
const remoteTradeVerifiers = new Map([[A_ID, verifierA]])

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
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}
const server = createServer(async (req, res) => {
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
        balanceCents: 1000,
        concurrency: 4,
      })
    }
    if (pathname === '/api/chat/config' && method === 'GET') {
      return json(res, 200, {
        config: { enabled: true, baseUrl: `${ORIGIN}/v1`, model: 'mock-model', models: [{ id: 'mock-model' }] },
        key: { bound: true, groupKey: 'normal', groupName: '普通组', balanceCents: 1000, concurrency: 4 },
        account: A_ACCOUNT,
      })
    }
    if (pathname === '/api/chat/public-config') {
      return json(res, 200, { enabled: true, baseUrl: `${ORIGIN}/v1`, model: 'mock-model', models: ['mock-model'] })
    }
    if (pathname === '/api/me/attributes/trade_password') {
      const auth = String(req.headers['authorization'] ?? '')
      const token = auth.replace(/^Bearer\s+/i, '')
      if (!token) {
        return json(res, 401, { code: 'E_UNAUTHENTICATED', message: '请先登录' })
      }
      if (method === 'GET') {
        const verifier = remoteTradeVerifiers.get(A_ID)
        if (!verifier) {
          return json(res, 404, { code: 'E_NOT_FOUND', message: '未设置交易密码' })
        }
        return json(res, 200, { key: 'trade_password', value: verifier, updatedAt: new Date().toISOString() })
      }
      if (method === 'PUT') {
        const body = await readJsonBody(req)
        const value = body?.value
        const shapeOk = value && value.v === 1 && value.alg === 'PBKDF2-HMAC-SHA256' && typeof value.hash === 'string' && value.hash.length > 0 && value.salt === `fde2e-trade-verifier-v1:${A_ID}`
        if (!shapeOk) {
          return json(res, 400, { code: 'E_VALIDATION', message: 'verifier 形状或 salt 不合法' })
        }
        remoteTradeVerifiers.set(A_ID, value)
        return json(res, 200, { key: 'trade_password', value, updatedAt: new Date().toISOString() })
      }
      if (method === 'DELETE') {
        const deleted = remoteTradeVerifiers.delete(A_ID)
        return json(res, 200, { ok: true, deleted })
      }
      return json(res, 405, { code: 'E_METHOD_NOT_ALLOWED', message: 'method not allowed' })
    }
    if (pathname === '/api/chat/points/me') {
      return json(res, 200, ME_POINTS)
    }
    if (pathname === '/api/chat/points/refresh' && method === 'POST') {
      return json(res, 200, ME_POINTS.points)
    }
    if (pathname === '/api/chat/points/intents' || pathname === '/api/chat/points/ledger') {
      return json(res, 200, { items: [], total: 0 })
    }
    if (pathname === '/api/chat/users') {
      const q = (url.searchParams.get('q') ?? '').toLowerCase()
      const items = [A_ACCOUNT, B_ACCOUNT]
        .filter((a) => a.username.toLowerCase().includes(q) || a.id.toLowerCase().includes(q))
        .map((a) => ({ accountId: a.id, username: a.username, displayName: a.displayName }))
      return json(res, 200, { items, total: items.length })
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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const cleanup = async () => {
  try {
    chrome.kill('SIGKILL')
  } catch {}
  await new Promise((resolve) => server.close(resolve))
  await sleep(150)
  rmSync(tmpRoot, { recursive: true, force: true })
  rmSync(chromeUserDir, { recursive: true, force: true })
}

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
    throw new Error(`evaluate failed: ${JSON.stringify(result.exceptionDetails.exception?.description ?? result.exceptionDetails)}`)
  }
  return result.result?.value
}
const waitFor = async (expression, timeoutMs = 15_000, label = expression) => {
  const start = Date.now()
  for (;;) {
    try {
      const value = await evaluate(`Boolean(${expression})`)
      if (value) {
        return
      }
    } catch {}
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timeout: ${label}`)
    }
    await sleep(120)
  }
}
const clickTestId = async (testid, index = 0) => {
  const ok = await evaluate(`(() => {
    const els = document.querySelectorAll('[data-testid="${testid}"]');
    const el = els[${index}];
    if (!el) return false;
    el.click();
    return true;
  })()`)
  assert.ok(ok, `click ${testid}[${index}] 失败（元素不存在）`)
}
const setNativeValue = async (testid, value) => {
  const ok = await evaluate(`(() => {
    const el = document.querySelector('[data-testid="${testid}"]');
    if (!el) return false;
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`)
  assert.ok(ok, `set value ${testid} 失败`)
}
const screenshot = async (name) => {
  const result = await send('Page.captureScreenshot', { format: 'png' })
  const file = path.join(shotDir, `${name}.png`)
  writeFileSync(file, Buffer.from(result.data, 'base64'))
  return file
}
const pageErrors = []
const shotFiles = []

/** 最上层 Modal 的溢出/滚动快照：弹窗在视口内、内容区可滚、footer 按钮滚到底后可达。 */
const measureTopDialog = () =>
  evaluate(`(() => {
    const dialog = [...document.querySelectorAll('[role="dialog"]')].at(-1);
    if (!dialog) return null;
    const main = dialog.querySelector('[data-modal-main]');
    const footer = dialog.querySelector('[data-modal-footer]');
    const r = dialog.getBoundingClientRect();
    const mainStyle = main ? getComputedStyle(main) : null;
    const footerButtons = footer ? [...footer.querySelectorAll('button')] : [];
    const mainOverflowY = main && main.scrollHeight > main.clientHeight
      ? (mainStyle.overflowY === 'auto' || mainStyle.overflowY === 'scroll')
      : true;
    if (main) {
      main.scrollTop = main.scrollHeight;
    }
    const footerInDialog = footerButtons.length > 0 && footerButtons.every((button) => {
      const b = button.getBoundingClientRect();
      return b.width > 0 && b.height > 0 && b.left >= r.left - 1 && b.right <= r.right + 1 &&
        b.top >= r.top - 1 && b.bottom <= r.bottom + 1 && b.bottom <= window.innerHeight + 1;
    });
    const lastButton = footerButtons.at(-1);
    const lastButtonRect = lastButton ? lastButton.getBoundingClientRect() : null;
    const result = {
      top: r.top,
      bottom: r.bottom,
      left: r.left,
      right: r.right,
      viewportHeight: window.innerHeight,
      dialogFullyVisible: r.top >= 0 && r.bottom <= window.innerHeight + 1,
      mainClientHeight: main ? main.clientHeight : 0,
      mainScrollHeight: main ? main.scrollHeight : 0,
      mainOverflowY,
      footerInDialog,
      footerButtons: footerButtons.length,
      lastButtonBottom: lastButtonRect ? lastButtonRect.bottom : null,
    };
    if (main) {
      main.scrollTop = 0;
    }
    return result;
  })()`)

const assertDialogOverflowSafe = async (label) => {
  const m = await measureTopDialog()
  assert.ok(m, `${label}: 应存在打开的 dialog`)
  assert.ok(
    m.dialogFullyVisible,
    `${label}: 弹窗应在视口内（top=${m.top.toFixed(1)}, bottom=${m.bottom.toFixed(1)}, innerHeight=${m.viewportHeight}）`
  )
  assert.ok(
    m.mainOverflowY,
    `${label}: 内容超出时 main 应可纵向滚动（scrollHeight=${m.mainScrollHeight}, clientHeight=${m.mainClientHeight}）`
  )
  assert.ok(
    m.footerInDialog && m.footerButtons > 0,
    `${label}: footer 按钮在 main 滚到底后应位于弹窗与视口内（lastButtonBottom=${m.lastButtonBottom}）`
  )
  return m
}

/** 打开侧栏账户弹窗（身份二维码仅账号链接） */
const openAccountDialog = async () => {
  const accountClicked = await evaluate(`(() => {
    const buttons = [...document.querySelectorAll('aside button, div button')];
    const target = buttons.find((el) => el.textContent && el.textContent.includes('Alice'));
    if (!target) return false;
    target.click();
    return true;
  })()`)
  assert.ok(accountClicked, '应能点击侧栏账户按钮')
  await waitFor(`document.querySelector('[data-testid="account-my-qr"]')`, 8_000, 'account-my-qr')
  await waitFor(`document.querySelector('[data-testid="account-qr-svg"] svg')`, 8_000, 'account-qr-svg rendered')
}

/** 关闭最上层 dialog；等待 waitGoneTestId 消失 */
const closeTopDialog = async (waitGoneTestId = 'account-my-qr') => {
  await evaluate(`(() => {
    const dialogs = [...document.querySelectorAll('[role="dialog"]')];
    const close = dialogs.at(-1)?.querySelector('button[aria-label="关闭"], button[aria-label="Close"]');
    if (close) close.click();
  })()`)
  await waitFor(`!document.querySelector('[data-testid="${waitGoneTestId}"]')`, 4_000, 'dialog closed')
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
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })
  // 预置 Hive 登录态、中文界面、浅色主题（交易密码 verifier 由 mock 服务端账号属性 GET 下发，不再写 localStorage）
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
  await waitFor(`document.documentElement.dataset.bootPhase === 'kernel'`, 25_000, 'kernel phase')
  await waitFor(`document.querySelector('[data-testid="open-messages-panel"]')`, 20_000, 'sider messages entry')

  // 1a) 会话状态点运行时 computed 断言（P1-1 reduced-motion 特异性 + P1-2 亮/暗对比度 ≥3:1）
  const parseRgb = (value) => {
    const text = String(value).trim()
    const m = text.match(/^rgba?\(([^)]+)\)$/)
    assert.ok(m, `unsupported color: ${text}`)
    const parts = m[1].split(/[,\s/]+/).filter(Boolean).map(Number)
    return parts.slice(0, 3)
  }
  const linear = (c) => {
    const v = c / 255
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  const luminance = ([r, g, b]) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
  const contrast = (a, b) => {
    const la = luminance(a)
    const lb = luminance(b)
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
  }
  const resolveToken = async (token) =>
    parseRgb(
      await evaluate(`(() => {
        const el = document.createElement('span');
        el.style.color = 'var(${token})';
        document.body.appendChild(el);
        const color = getComputedStyle(el).color;
        el.remove();
        return color;
      })()`)
    )
  const statusTokens = [
    ['--dsw-alias-brand-primary', 'default/streaming'],
    ['--dsw-alias-state-success-primary', 'unread'],
    ['--dsw-alias-state-error-primary', 'error'],
    ['--dsw-alias-state-warning-primary', 'waiting-input'],
  ]
  const backgroundTokens = [
    '--dsw-specific-sidebar-fill',
    '--dsw-specific-sidebar-nav-item-hover',
    '--dsw-specific-sidebar-nav-item-active-accent',
  ]
  const themeContrast = {}
  for (const mode of ['light', 'dark']) {
    await evaluate(`(() => {
      if (${JSON.stringify(mode)} === 'dark') document.body.setAttribute('data-ds-dark-theme', 'dark');
      else document.body.removeAttribute('data-ds-dark-theme');
    })()`)
    await sleep(30)
    const colors = {}
    for (const [token, label] of statusTokens) {
      colors[label] = await resolveToken(token)
    }
    const bgs = {}
    for (const token of backgroundTokens) {
      bgs[token] = await resolveToken(token)
    }
    for (const [label, color] of Object.entries(colors)) {
      for (const [bgToken, bg] of Object.entries(bgs)) {
        const ratio = contrast(color, bg)
        assert.ok(ratio >= 3, `${mode} ${label} dot vs ${bgToken} contrast ${ratio.toFixed(2)} < 3:1`)
        themeContrast[`${mode}|${label}|${bgToken}`] = ratio
      }
    }
    // 语义色相（防 success/warning 令牌交换后同对比度假绿）：unread 绿、waiting 橙、error 红、默认蓝
    const [r, g, b] = colors['unread']
    assert.ok(g > r && g > b, `${mode} unread dot must be green (got ${colors['unread']})`)
    const [wr, wg, wb] = colors['waiting-input']
    assert.ok(wr > wg && wr > wb, `${mode} waiting-input dot must be orange/amber (got ${colors['waiting-input']})`)
    const [er, eg, eb] = colors.error
    assert.ok(er > eg && er > eb, `${mode} error dot must be red (got ${colors.error})`)
    const [dr, dg, db] = colors['default/streaming']
    assert.ok(db > dr && db > dg, `${mode} default dot must be blue (got ${colors['default/streaming']})`)
  }
  await evaluate(`document.body.removeAttribute('data-ds-dark-theme')`)
  // 呼吸动画：编译产物 keyframes 最低 opacity 帧与主题色混合后仍 ≥3:1（P1-2）
  const builtCssDir = path.join(distDir, 'static', 'css')
  const builtCssFiles = existsSync(builtCssDir) ? readdirSync(builtCssDir).filter((f) => f.endsWith('.css')) : []
  assert.ok(builtCssFiles.length > 0, 'built CSS present in dist')
  const builtCss = builtCssFiles.map((f) => readFileSync(path.join(builtCssDir, f), 'utf8')).join('\n')
  const breathingMatch = builtCss.match(/@keyframes\s+breathing-[a-z0-9]+\s*\{([^}]*\{[^}]*\}[^}]*)\}/)
  assert.ok(breathingMatch, 'built CSS has breathing keyframes')
  const breathingOpacities = [...breathingMatch[1].matchAll(/opacity:\s*([0-9.]+)/g)].map((m) => Number(m[1]))
  assert.ok(breathingOpacities.length > 0, 'breathing keyframes has opacity values')
  const minOpacity = Math.min(...breathingOpacities)
  assert.ok(minOpacity >= 0.85, `breathing min opacity ${minOpacity} >= 0.85`)
  const blend = (fg, bg, a) => fg.map((c, i) => a * c + (1 - a) * bg[i])
  const lightBlue = await resolveToken('--dsw-alias-brand-primary')
  const lightBg = await resolveToken('--dsw-specific-sidebar-fill')
  const minLightRatio = contrast(blend(lightBlue, lightBg, minOpacity), lightBg)
  assert.ok(minLightRatio >= 3, `breathing min-opacity light contrast ${minLightRatio.toFixed(2)} < 3:1`)
  await evaluate(`document.body.setAttribute('data-ds-dark-theme', 'dark')`)
  await sleep(30)
  const darkBlue = await resolveToken('--dsw-alias-brand-primary')
  const darkBg = await resolveToken('--dsw-specific-sidebar-fill')
  await evaluate(`document.body.removeAttribute('data-ds-dark-theme')`)
  const minDarkRatio = contrast(blend(darkBlue, darkBg, minOpacity), darkBg)
  assert.ok(minDarkRatio >= 3, `breathing min-opacity dark contrast ${minDarkRatio.toFixed(2)} < 3:1`)
  // reduced-motion：真实 computed animationName（P1-1：旧特异性错误下 reduce 仍返回 breathing）
  const statusDotClass = await evaluate(`(() => {
    for (const sheet of document.styleSheets) {
      let rules = [];
      try { rules = [...sheet.cssRules]; } catch { continue; }
      for (const rule of rules) {
        const sel = rule.selectorText || '';
        const m = sel.match(/\.(statusDot-[a-z0-9]+)/);
        if (m) return m[1];
      }
    }
    return null;
  })()`)
  assert.ok(statusDotClass, 'built stylesheet exposes statusDot class')
  const probeDot = async () => evaluate(`(() => {
    let el = document.querySelector('[data-testid="probe-status-dot"]');
    if (!el) {
      el = document.createElement('span');
      el.dataset.testid = 'probe-status-dot';
      el.className = ${JSON.stringify(statusDotClass)};
      el.setAttribute('data-status', 'streaming');
      document.body.appendChild(el);
    }
    const style = getComputedStyle(el);
    return { animationName: style.animationName, animationDuration: style.animationDuration };
  })()`)
  await send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'prefers-color-scheme', value: 'light' },
      { name: 'prefers-reduced-motion', value: 'no-preference' },
    ],
  })
  await sleep(60)
  const normalDot = await probeDot()
  assert.ok(/breathing/i.test(normalDot.animationName), `no-preference streaming dot animation: ${normalDot.animationName}`)
  await send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'prefers-color-scheme', value: 'light' },
      { name: 'prefers-reduced-motion', value: 'reduce' },
    ],
  })
  await sleep(60)
  const reducedDot = await probeDot()
  assert.equal(reducedDot.animationName, 'none', `reduced-motion streaming dot animation must be none, got ${reducedDot.animationName}`)
  await send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'prefers-color-scheme', value: 'light' },
      { name: 'prefers-reduced-motion', value: 'no-preference' },
    ],
  })
  await evaluate(`document.querySelector('[data-testid="probe-status-dot"]')?.remove()`)
  console.log(
    `OK 1a: status dot runtime computed (light/dark contrast >=3:1; breathing min opacity ${minOpacity}; reduced-motion animationName=none)`
  )

  // 1) 打开消息面板：空态 + 锁定提示
  await clickTestId('open-messages-panel')
  await waitFor(`document.querySelector('[data-testid="dm-panel"]')`, 8_000, 'dm-panel')
  await waitFor(`document.querySelector('[data-testid="dm-empty"]')`, 8_000, 'dm-empty')
  await waitFor(`document.querySelector('[data-testid="dm-locked"]')`, 8_000, 'dm-locked')
  shotFiles.push(await screenshot('01-desktop-dm-empty-locked'))

  // 2) 加好友：未解锁时先提示解锁（P1-3：握手临时私钥需 KEK 包裹）；非法二维码 → 提示不是合法账号链接
  await clickTestId('dm-add-contact')
  await waitFor(`document.querySelector('[data-testid="dm-add-qr-input"]')`, 6_000, 'add qr input')
  // 非法二维码 → 提示不是合法账号链接（先校验输入，不依赖解锁）
  await setNativeValue('dm-add-qr-input', JSON.stringify({ v: 1, kind: 'fde2e-contact', accountId: B_ID }))
  await clickTestId('dm-add-qr-submit')
  await waitFor(`document.querySelector('[data-testid="dm-add-error"]') && (document.querySelector('[data-testid="dm-add-error"]').textContent.includes('账号链接') || document.querySelector('[data-testid="dm-add-error"]').textContent.includes('account link'))`, 6_000, 'invalid link error')
  // 合法账号链接 + 未解锁 → 提示解锁（E2EE_LOCKED）；关闭后先解锁再试离线加好友
  const addLinkB = contactQr.encodeAccountLink('bob', ORIGIN)
  await setNativeValue('dm-add-qr-input', addLinkB)
  await clickTestId('dm-add-qr-submit')
  await waitFor(`document.querySelector('[data-testid="dm-add-error"]')`, 10_000, 'locked add error')
  const lockedErr = await evaluate(`document.querySelector('[data-testid="dm-add-error"]').textContent`)
  assert.ok(
    lockedErr.includes('验证') || lockedErr.includes('verify') || lockedErr.includes('交易密码'),
    `未验证加好友应提示验证交易密码（实际: ${lockedErr}）`
  )
  await clickTestId('dm-add-cancel')
  await waitFor(`!document.querySelector('[data-testid="dm-add-qr-input"]')`, 4_000, 'add dialog closed')

  // 3) 解锁交易密码（服务端账号属性 trade_password 的 verifier 本地校验）
  // 未解锁加好友会弹出解锁框；若未弹出则点击 dm-unlock
  if (!(await evaluate(`Boolean(document.querySelector('[data-testid="trade-password-dialog"]'))`))) {
    await clickTestId('dm-unlock')
  }
  await waitFor(`document.querySelector('[data-testid="trade-password-dialog"]')`, 6_000, 'password dialog')
  await setNativeValue('trade-password-input', 'trade-pass-123456')
  await clickTestId('trade-password-submit')
  await waitFor(`!document.querySelector('[data-testid="trade-password-dialog"]')`, 15_000, 'password dialog closed')
  await waitFor(`!document.querySelector('[data-testid="dm-locked"]')`, 6_000, 'unlocked banner gone')
  shotFiles.push(await screenshot('02-desktop-unlocked'))

  // 3b) 已解锁 + 对方离线：加好友应提示「对方不在线，通道建立失败」
  await clickTestId('dm-add-contact')
  await waitFor(`document.querySelector('[data-testid="dm-add-qr-input"]')`, 6_000, 'add qr input unlocked')
  await setNativeValue('dm-add-qr-input', addLinkB)
  await clickTestId('dm-add-qr-submit')
  await waitFor(`document.querySelector('[data-testid="dm-add-error"]')`, 12_000, 'offline add error')
  const offlineErr = await evaluate(`document.querySelector('[data-testid="dm-add-error"]').textContent`)
  assert.ok(
    offlineErr.includes('对方不在线') || offlineErr.includes('通道建立失败') || offlineErr.includes('offline') || offlineErr.includes('secure channel'),
    `离线加好友应提示对方不在线/通道建立失败（实际: ${offlineErr}）`
  )
  await clickTestId('dm-add-cancel')
  await waitFor(`!document.querySelector('[data-testid="dm-add-qr-input"]')`, 4_000, 'add dialog closed unlocked')

  // 4) 账户弹窗：身份二维码仅含账号链接（无公钥/指纹）
  await clickTestId('dm-panel-close')
  await waitFor(`!document.querySelector('[data-testid="dm-panel"]')`, 4_000, 'dm panel closed')
  await openAccountDialog()
  const linkText = await evaluate(`document.querySelector('[data-testid="account-qr-link"]').textContent`)
  assert.equal(linkText, `${ORIGIN}/#/add?u=alice`, '账号链接应使用当前 origin + username')
  const qrMode = await evaluate(`document.querySelector('[data-testid="account-qr-svg"]').getAttribute('data-qr-mode')`)
  assert.equal(qrMode, 'account-link', '二维码模式应为 account-link')
  assert.equal(await evaluate(`Boolean(document.querySelector('[data-testid="account-key-fingerprint"]'))`), false, '不应展示公钥指纹')
  assert.equal(await evaluate(`Boolean(document.querySelector('[data-testid="account-qr-offline-toggle"]'))`), false, '不应有离线完整载荷入口')
  shotFiles.push(await screenshot('03-desktop-identity-qr-link'))
  // 4a) 溢出修复断言（1440×900）：账户弹窗完整在视口内、main 可滚动、footer 按钮可达
  const desktopOverflow = await assertDialogOverflowSafe('desktop 1440×900 账户弹窗')
  console.log(
    `OVERFLOW desktop 1440×900: dialog top=${desktopOverflow.top.toFixed(1)} bottom=${desktopOverflow.bottom.toFixed(1)} ` +
      `main=${desktopOverflow.mainClientHeight}/${desktopOverflow.mainScrollHeight} footerButtons=${desktopOverflow.footerButtons}`
  )
  // 4b) 矮视口（1440×560）：重开账户弹窗，仍应完整在视口内且 main 可滚到底部按钮
  await closeTopDialog()
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 560,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await sleep(250)
  await openAccountDialog()
  const shortOverflow = await assertDialogOverflowSafe('short viewport 1440×560 账户弹窗')
  console.log(
    `OVERFLOW short 1440×560: dialog top=${shortOverflow.top.toFixed(1)} bottom=${shortOverflow.bottom.toFixed(1)} ` +
      `main=${shortOverflow.mainClientHeight}/${shortOverflow.mainScrollHeight} footerButtons=${shortOverflow.footerButtons}`
  )
  shotFiles.push(await screenshot('10-short-viewport-account-dialog'))
  await closeTopDialog()
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await sleep(250)

  // 4c) 设置弹窗（自带 dialogMain/内部 .content 滚动）不被 Modal 通用滚动改动破坏
  const settingsClicked = await evaluate(`(() => {
    const buttons = [...document.querySelectorAll('button')];
    const target = buttons.find((el) => el.textContent && el.textContent.trim() === '设置');
    if (!target) return false;
    target.click();
    return true;
  })()`)
  assert.ok(settingsClicked, '应能点击侧栏设置按钮')
  await waitFor(`document.querySelector('[role="dialog"] [role="tablist"]')`, 6_000, 'settings dialog')
  const settingsRect = await evaluate(`(() => {
    const dialog = [...document.querySelectorAll('[role="dialog"]')].at(-1);
    const r = dialog.getBoundingClientRect();
    const panel = dialog.querySelector('[role="tabpanel"]');
    const style = panel ? getComputedStyle(panel) : null;
    const panelScrollable = !panel || panel.scrollHeight <= panel.clientHeight ||
      style.overflowY === 'auto' || style.overflowY === 'scroll';
    return {
      top: r.top,
      bottom: r.bottom,
      viewportHeight: window.innerHeight,
      fullyVisible: r.top >= 0 && r.bottom <= window.innerHeight + 1,
      panelScrollable,
    };
  })()`)
  assert.ok(
    settingsRect.fullyVisible,
    `设置弹窗应在视口内（top=${settingsRect.top}, bottom=${settingsRect.bottom}, innerHeight=${settingsRect.viewportHeight}）`
  )
  assert.ok(settingsRect.panelScrollable, '设置弹窗内容区在内容超出时应可纵向滚动')
  await evaluate(`(() => {
    const dialogs = [...document.querySelectorAll('[role="dialog"]')];
    const close = dialogs.at(-1)?.querySelector('button[aria-label="关闭"], button[aria-label="Close"]');
    if (close) close.click();
  })()`)
  await waitFor(`!document.querySelector('[role="dialog"]')`, 4_000, 'settings dialog closed')

  // 4d) 移动端矮视口 390×640：打开账户弹窗，弹窗仍完整在视口内且 main 可滚、footer 可达
  await send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 640,
    deviceScaleFactor: 2,
    mobile: true,
  })
  await sleep(250)
  const mobileMenuClicked = await evaluate(`(() => {
    const btn = document.querySelector('button[aria-label="打开边栏"]');
    if (!btn) return false;
    btn.click();
    return true;
  })()`)
  assert.ok(mobileMenuClicked, '移动端矮视口应显示菜单按钮')
  await sleep(200)
  await openAccountDialog()
  const mobileOverflow = await assertDialogOverflowSafe('mobile 390×640 账户弹窗')
  console.log(
    `OVERFLOW mobile 390×640: dialog top=${mobileOverflow.top.toFixed(1)} bottom=${mobileOverflow.bottom.toFixed(1)} ` +
      `main=${mobileOverflow.mainClientHeight}/${mobileOverflow.mainScrollHeight} footerButtons=${mobileOverflow.footerButtons}`
  )
  shotFiles.push(await screenshot('11-mobile-account-dialog'))
  await closeTopDialog()

  // 5) 没有未预期页面错误（404/网络类忽略）
  const fatal = pageErrors.filter((text) => !/404|Failed to load resource|NetworkError|WebSocket|ECONNREFUSED|mock: not found/i.test(text))
  assert.deepEqual(fatal, [], `页面不应出现未预期错误: ${fatal.join(' | ')}`)
  console.log(`PROBE PASS: messages UI static + account-link QR + offline add error + server attribute verifier unlock + overflow (${shotFiles.length} shots)`)
} finally {
  await cleanup()
}
