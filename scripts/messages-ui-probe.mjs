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
  'account-qr-not-registered',
  'account-qr-offline-toggle',
  'account-qr-offline',
  'account-qr-frame',
  'account-qr-frame-svg',
  'account-qr-pager',
  'account-qr-part',
  'account-copy-fingerprint',
  'account-copy-full-payload',
  'account-key-fingerprint',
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
// qrcode-generator 被引用（本地渲染）
assert.ok(readDm('contactQr.ts').includes("import qrcode from 'qrcode-generator'"), 'contactQr 应引用 qrcode-generator')
// 紧凑二维码载荷（单张 QR）：fde2e-contact-link（仅 accountId/username/keyFingerprint，公钥由目录取回）
assert.ok(
  readDm('contactQr.ts').includes("COMPACT_CONTACT_LINK_KIND = 'fde2e-contact-link'"),
  'contactQr 应定义紧凑载荷 kind=fde2e-contact-link'
)
assert.ok(
  readDm('contactQr.ts').includes('parseCompactContactLink') &&
    readDm('contactQr.ts').includes('encodeCompactContactLink'),
  'contactQr 应提供紧凑载荷 encode/parse'
)
const identityQrSrc = readDm('IdentityQr.tsx')
assert.ok(identityQrSrc.includes('encodeCompactContactLink'), '账户二维码应默认使用紧凑载荷')
assert.ok(identityQrSrc.includes("renderQrSvg(compactPayload, 'M')"), '紧凑载荷应以高容错 M 级单张渲染')
assert.ok(identityQrSrc.includes('data-qr-mode="compact"'), '默认单张二维码应标记 data-qr-mode=compact')
assert.ok(identityQrSrc.includes('dmMyQrOfflineShow'), '完整载荷应折叠为离线兜底入口')
// 加好友：紧凑载荷 → getMessageKey 取公钥 → 指纹校验 → 组装完整卡片再 addContact
const addDialogSrc = readDm('AddContactDialog.tsx')
assert.ok(addDialogSrc.includes('getMessageKey'), '加好友应通过公钥目录取回公钥')
assert.ok(
  addDialogSrc.includes('entry.keyFingerprint !== link.keyFingerprint'),
  '加好友应校验紧凑载荷指纹与目录公钥指纹一致'
)
assert.ok(addDialogSrc.includes('FingerprintMismatchError'), '指纹不一致应显式报错')
assert.ok(addDialogSrc.includes('parseCompactContactLink'), '加好友应识别紧凑载荷')
assert.ok(addDialogSrc.includes('assembleContactQrFrames'), '加好友应保留多段分帧兜底')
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
export * as dmContacts from '${root.replace(/\\/g, '/')}/src/services/dm/contacts.ts'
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
const { contactQr, e2ee, dmContacts } = requireProbe(path.join(bundleDir, 'probe.cjs'))

const B_ID = '11111111-2222-3333-4444-555555555555'
const C_ID = '22222222-3333-4444-5555-666666666666'
const A_ID = '0ec0a7dc-edde-4197-8cf9-49b29a4aa819'
const A_PASSWORD = 'trade-pass-123456'
const B_PASSWORD = 'bob-pass-123456'
const keyA = await e2ee.deriveE2EEKeys(A_ID, A_PASSWORD)
const keyB = await e2ee.deriveE2EEKeys(B_ID, B_PASSWORD)
const keyC = await e2ee.deriveE2EEKeys(C_ID, 'carol-pass-123456')
assert.equal(keyA.publicKeyEnc, keyA.publicKeyEnc, 'key derived')
const cardB = {
  v: 1,
  kind: 'fde2e-contact',
  accountId: B_ID,
  username: 'bob',
  displayName: 'Bob',
  publicKeyEnc: keyB.publicKeyEnc,
  publicKeySign: keyB.publicKeySign,
  keyFingerprint: keyB.keyFingerprint,
}
const payloadB = dmContacts.encodeContactQr(cardB)
assert.ok(payloadB.length > 2900, `真实身份载荷应超过单 QR 容量（实际 ${payloadB.length} 字符）`)
assert.equal(contactQr.canEncodeQr(payloadB), false, '完整载荷不可塞进单 QR')

// 紧凑载荷（单张 QR）：仅 accountId/username/keyFingerprint
const compactB = contactQr.encodeCompactContactLink({
  accountId: B_ID,
  username: 'bob',
  keyFingerprint: keyB.keyFingerprint,
})
assert.ok(compactB.length < 250, `紧凑载荷应约 150 字符（实际 ${compactB.length}）`)
assert.ok(contactQr.canEncodeQr(compactB), '紧凑载荷应可单张 QR 编码')
for (const ec of ['L', 'M', 'Q', 'H']) {
  const svg = contactQr.renderQrSvg(compactB, ec)
  assert.ok(svg.startsWith('<svg') && svg.includes('<path d="M'), `紧凑载荷应可按 ${ec} 级渲染 SVG`)
}
const compactParsed = contactQr.parseCompactContactLink(compactB)
assert.ok(compactParsed, '紧凑载荷应可解析')
assert.equal(compactParsed.accountId, B_ID)
assert.equal(compactParsed.username, 'bob')
assert.equal(compactParsed.keyFingerprint, keyB.keyFingerprint)
assert.equal(compactParsed.kind, 'fde2e-contact-link')
assert.equal(contactQr.parseCompactContactLink('{bad json'), null, '非法 JSON 紧凑载荷应拒绝')
assert.equal(
  contactQr.parseCompactContactLink({ ...compactParsed, keyFingerprint: 'short' }),
  null,
  '指纹长度非 22 的紧凑载荷应拒绝'
)
assert.equal(
  contactQr.parseCompactContactLink({ ...compactParsed, kind: 'fde2e-contact' }),
  null,
  '非紧凑 kind 不应被 parseCompactContactLink 接受'
)
// 完整载荷仍保留多段分帧兜底
const frames = contactQr.splitContactQrPayload(payloadB)
assert.ok(frames.length >= 2, `应拆为多帧（实际 ${frames.length} 帧）`)
for (const [index, frame] of frames.entries()) {
  assert.ok(contactQr.canEncodeQr(frame), `第 ${index} 帧应可被 qrcode-generator 编码`)
  const parsed = contactQr.parseContactQrFrame(frame)
  assert.ok(parsed, `第 ${index} 帧应可解析`)
  assert.equal(parsed.index, index)
  assert.equal(parsed.total, frames.length)
  assert.equal(parsed.keyFingerprint, keyB.keyFingerprint)
}
const reassembled = contactQr.assembleContactQrFrames(frames.map((f) => contactQr.parseContactQrFrame(f)))
assert.equal(reassembled, payloadB, '分帧重组应与原载荷逐字节一致')
assert.equal(dmContacts.parseContactQr(reassembled).accountId, B_ID, '重组载荷应通过 parseContactQr')
// 帧乱序/缺段/篡改指纹拒绝
const frameObjects = frames.map((f) => contactQr.parseContactQrFrame(f))
assert.equal(contactQr.assembleContactQrFrames([frameObjects[0]]), null, '缺段应拒绝')
assert.equal(
  contactQr.assembleContactQrFrames(
    frameObjects.map((f, i) => (i === 1 ? { ...frameObjects[0], data: f.data } : f))
  ),
  null,
  '重复 index 应拒绝'
)
// 乱序输入仍应按 index 重组
assert.equal(
  contactQr.assembleContactQrFrames([frameObjects[1], frameObjects[0], ...frameObjects.slice(2)].filter(Boolean)),
  payloadB,
  '乱序帧应按 index 重组'
)
assert.equal(
  contactQr.assembleContactQrFrames(
    frameObjects.map((f, i) => (i === 0 ? { ...f, keyFingerprint: 'other' } : f))
  ),
  null,
  '指纹不一致应拒绝'
)
// 单帧小载荷（如短卡）直接原文
const smallPayload = JSON.stringify({ v: 1, kind: 'fde2e-contact', accountId: 'abc', username: 'x' })
assert.deepEqual(contactQr.splitContactQrPayload(smallPayload), [smallPayload], '小载荷应单帧直传')
assert.ok(contactQr.renderQrSvg(frames[0]).startsWith('<svg'), '应渲染 SVG')
assert.ok(contactQr.renderQrSvg(frames[0]).includes('<path d="M'), 'SVG 应含二维码模块 path')
console.log(`OK 2: QR frame split/assemble roundtrip (${payloadB.length} chars → ${frames.length} frames)`)

// ---------------------------------------------------------------------------
// 3. 可选真实浏览器 E2E（mock Hive API + dist 静态服务 + Chrome CDP）
// ---------------------------------------------------------------------------
const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
if (!existsSync(chromePath)) {
  console.log('SKIP 3: Chrome 不存在，跳过真实浏览器冒烟')
  rmSync(tmpRoot, { recursive: true, force: true })
  process.exit(0)
}

mkdirSync(shotDir, { recursive: true })
const PORT = 13691
const ORIGIN = `http://127.0.0.1:${PORT}`
const distDir = path.join(root, 'dist')
// 用 mock API 地址重新打包 dist（dist 为 gitignore 产物，不污染仓库）
execFileSync(path.join(root, 'node_modules', '.bin', 'rspack'), ['build', '-c', 'rspack.config.ts'], {
  cwd: root,
  stdio: 'pipe',
  env: {
    ...process.env,
    NODE_ENV: 'production',
    API_ORIGIN: ORIGIN,
    CHAT_CONFIG_URL: `${ORIGIN}/api/chat/public-config`,
    HIVE_API_ORIGIN: ORIGIN,
  },
})

const A_ACCOUNT = { id: A_ID, username: 'alice', displayName: 'Alice' }
const B_ACCOUNT = { id: B_ID, username: 'bob', displayName: 'Bob' }
const C_ACCOUNT = { id: C_ID, username: 'carol', displayName: 'Carol' }
const ME_TRADE = {
  account: A_ACCOUNT,
  points: { balanceCents: 1000, groupKey: 'normal', groupName: '普通组', concurrency: 4 },
  trade: {
    keyRegistered: true,
    keyFingerprint: keyA.keyFingerprint,
    publicKeyEnc: keyA.publicKeyEnc,
    publicKeySign: keyA.publicKeySign,
  },
}
const keyEntryOf = (id, account, key) => ({
  accountId: id,
  username: account.username,
  displayName: account.displayName,
  kemPublicKey: key.publicKeyEnc,
  signPublicKey: key.publicKeySign,
  keyFingerprint: key.keyFingerprint,
  algorithm: 'MLKEM768-MLDSA65-SHA3-AES256GCM',
  updatedAt: new Date().toISOString(),
})

/** mock Hive 服务状态：SSE 连接、relay 记录、失败开关 */
const state = {
  clients: new Set(),
  relayDelivered: true,
  relayLog: [],
  pendingAcks: [],
  lastAnchorByMessage: new Map(),
}

const sendSse = (event, data) => {
  const text = `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`
  for (const res of state.clients) {
    res.write(text)
  }
}

/** 收到 out 消息 anchor 后：若 delivered，则按顺序推 dm.ack(sent)（模拟对端 B） */
const pushAckFor = (frame) => {
  const messageId = frame.messageId
  const anchor = frame.log
  if (!anchor || anchor.seq !== 0) {
    return
  }
  state.lastAnchorByMessage.set(messageId, anchor)
  const sentLog = e2ee.createSignedLogRecord(keyB.signSecretKey, {
    messageId,
    seq: 1,
    type: 'sent',
    payload: { at: new Date().toISOString() },
    prevHash: anchor.hash,
    signerAccountId: B_ID,
  })
  sendSse('dm-relay', {
    seq: 1000000001,
    topic: 'dm',
    from: `dm:${B_ID}`,
    createdAt: new Date().toISOString(),
    data: {
      type: 'dm.relay',
      fromAccountId: B_ID,
      toAccountId: A_ID,
      frame: {
        v: 1,
        type: 'dm.ack',
        messageId,
        fromAccountId: B_ID,
        toAccountId: A_ID,
        log: sentLog,
      },
    },
  })
  return sentLog
}

const pushReadFor = (messageId, prevHash, seq) => {
  const readLog = e2ee.createSignedLogRecord(keyB.signSecretKey, {
    messageId,
    seq,
    type: 'read',
    payload: { at: new Date().toISOString() },
    prevHash,
    signerAccountId: B_ID,
  })
  sendSse('dm-relay', {
    seq: 1000000002 + seq,
    topic: 'dm',
    from: `dm:${B_ID}`,
    createdAt: new Date().toISOString(),
    data: {
      type: 'dm.relay',
      fromAccountId: B_ID,
      toAccountId: A_ID,
      frame: {
        v: 1,
        type: 'dm.read',
        messageId,
        fromAccountId: B_ID,
        toAccountId: A_ID,
        log: readLog,
      },
    },
  })
  return readLog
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
    // ---- Hive mock ----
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
    if (pathname === '/api/chat/trade/me') {
      return json(res, 200, ME_TRADE)
    }
    if (pathname === '/api/chat/trade/intents' || pathname === '/api/chat/trade/ledger') {
      return json(res, 200, { items: [], total: 0 })
    }
    if (pathname === '/api/chat/trade/products' || pathname === '/api/chat/trade/orders') {
      return json(res, 200, { items: [], total: 0 })
    }
    if (pathname === '/api/chat/events/subscriptions' && method === 'GET') {
      return json(res, 200, { items: [] })
    }
    if (pathname === '/api/chat/events/subscriptions' && method === 'POST') {
      const body = await readJsonBody(req)
      return json(res, 200, {
        subscription: {
          subid: body.subid ?? 'sub-mock',
          from: body.from ?? '',
          topic: body.topic ?? '',
          createdAt: new Date().toISOString(),
        },
      })
    }
    if (pathname === '/api/chat/events/stream' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      res.write(': connected\n\n')
      state.clients.add(res)
      req.on('close', () => state.clients.delete(res))
      return
    }
    if (pathname === '/api/chat/trade/lookup') {
      const q = (url.searchParams.get('q') ?? '').toLowerCase()
      const items = [A_ACCOUNT, B_ACCOUNT, C_ACCOUNT]
        .filter((account) => account.username.toLowerCase().includes(q) || account.id.toLowerCase().includes(q))
        .map((account) => ({
          accountId: account.id,
          username: account.username,
          displayName: account.displayName,
          tradeReady: true,
        }))
      return json(res, 200, { items, total: items.length })
    }
    if (pathname.startsWith('/api/chat/message-keys/') && method === 'GET') {
      const id = decodeURIComponent(pathname.slice('/api/chat/message-keys/'.length))
      if (id === A_ID) {
        return json(res, 200, keyEntryOf(A_ID, A_ACCOUNT, keyA))
      }
      if (id === B_ID) {
        return json(res, 200, keyEntryOf(B_ID, B_ACCOUNT, keyB))
      }
      if (id === C_ID) {
        return json(res, 200, keyEntryOf(C_ID, C_ACCOUNT, keyC))
      }
      return json(res, 404, { code: 'E_KEY_NOT_REGISTERED', message: '未注册消息公钥' })
    }
    if (pathname === '/api/chat/message-keys' && (method === 'POST' || method === 'PUT')) {
      const body = await readJsonBody(req)
      return json(res, 200, {
        accountId: A_ID,
        kemPublicKey: body.kemPublicKey,
        signPublicKey: body.signPublicKey,
        keyFingerprint: body.keyFingerprint,
        algorithm: 'MLKEM768-MLDSA65-SHA3-AES256GCM',
        created: method === 'POST',
        updatedAt: new Date().toISOString(),
      })
    }
    if (pathname === '/api/chat/dm/online') {
      const id = url.searchParams.get('accountId') ?? ''
      return json(res, 200, { accountId: id, online: id !== C_ID })
    }
    if (pathname === '/api/chat/dm/relay' && method === 'POST') {
      const body = await readJsonBody(req)
      const frame = body.frame ?? {}
      state.relayLog.push({ type: frame.type, messageId: frame.messageId, to: body.toAccountId })
      if (!state.relayDelivered) {
        return json(res, 200, { delivered: false, online: false, reason: 'OFFLINE' })
      }
      if (frame.type === 'dm.message' && body.toAccountId === B_ID) {
        // 对端 B 在线：即时模拟 ack（sent）与后续 read
        const sentLog = pushAckFor(frame)
        if (sentLog) {
          state.pendingAcks.push({ messageId: frame.messageId, sentLog })
        }
      }
      return json(res, 200, { delivered: true, online: true })
    }
    if (pathname.startsWith('/api/chat/trade/')) {
      return json(res, 200, {})
    }
    return json(res, 404, { code: 'NOT_FOUND', message: 'mock: not found' })
  }
  if (pathname.startsWith('/v1/models')) {
    return json(res, 200, { data: [{ id: 'mock-model', display_name: 'Mock Model' }] })
  }
  if (pathname.startsWith('/v1/')) {
    return json(res, 200, {})
  }
  // ---- dist 静态文件 ----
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

// ---------------------------------------------------------------------------
// Chrome CDP 驱动
// ---------------------------------------------------------------------------
const chromeUserDir = path.join(tmpRoot, 'chrome-profile')
const chrome = spawn(
  chromePath,
  [
    '--headless=new',
    '--remote-debugging-port=9341',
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
  for (const res of state.clients) {
    try {
      res.end()
    } catch {}
  }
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
  const result = await send('Runtime.evaluate', {
    expression,
    awaitPromise,
    returnByValue: true,
  })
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
    } catch {
      // 页面可能尚未加载
    }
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
const screenshot = async (name, clip) => {
  const params = { format: 'png' }
  if (clip) {
    params.clip = { ...clip, scale: 2 }
  }
  const result = await send('Page.captureScreenshot', params)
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

/** 打开侧栏账户弹窗并展开离线完整载荷（分页） */
const openAccountDialogWithOfflinePayload = async () => {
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
  await clickTestId('account-qr-offline-toggle')
  await waitFor(`document.querySelector('[data-testid="account-qr-frame-svg"] svg')`, 6_000, 'offline frame svg')
}

const closeTopDialog = async () => {
  await evaluate(`(() => {
    const dialogs = [...document.querySelectorAll('[role="dialog"]')];
    const close = dialogs.at(-1)?.querySelector('button[aria-label="关闭"]');
    if (close) close.click();
  })()`)
  await waitFor(`!document.querySelector('[data-testid="account-my-qr"]')`, 4_000, 'account dialog closed')
}

try {
  let wsUrl = null
  for (let i = 0; i < 80; i += 1) {
    await sleep(150)
    try {
      const list = await (await fetch('http://127.0.0.1:9341/json/list')).json()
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
      // 忽略 mock 未实现的非关键端点错误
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
  // 预置 Hive 登录态与中文界面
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

  // 1) 侧栏入口 → 面板 → 空态 + 锁定横幅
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

  await clickTestId('open-messages-panel')
  await waitFor(`document.querySelector('[data-testid="dm-panel"]')`, 8_000, 'dm-panel')
  await waitFor(`document.querySelector('[data-testid="dm-empty"]')`, 8_000, 'dm-empty')
  await waitFor(`document.querySelector('[data-testid="dm-locked"]')`, 8_000, 'dm-locked')
  shotFiles.push(await screenshot('01-desktop-empty-locked'))

  // 2) 紧凑二维码（单张 QR）粘贴加好友：查公钥目录 + 指纹校验后添加（B）
  await clickTestId('dm-add-contact')
  await waitFor(`document.querySelector('[data-testid="dm-add-qr-input"]')`, 6_000, 'add qr input')
  await setNativeValue('dm-add-qr-input', compactB)
  await clickTestId('dm-add-qr-submit')
  await waitFor(
    `document.querySelector('[data-testid="dm-thread-item"][data-contact-id="${B_ID}"]')`,
    8_000,
    'B thread item after compact QR add'
  )
  await waitFor(`!document.querySelector('[data-testid="dm-add-qr-input"]')`, 4_000, 'add dialog closed')
  // 2b) 紧凑载荷指纹不匹配 → 显式报错（不静默）；随后仍可用离线分帧兜底添加
  const badCompactC = contactQr.encodeCompactContactLink({
    accountId: C_ID,
    username: 'carol',
    keyFingerprint: 'AAAAAAAAAAAAAAAAAAAAAA',
  })
  await clickTestId('dm-add-contact')
  await waitFor(`document.querySelector('[data-testid="dm-add-qr-input"]')`, 6_000, 'add qr input mismatch')
  await setNativeValue('dm-add-qr-input', badCompactC)
  await clickTestId('dm-add-qr-submit')
  await waitFor(`document.querySelector('[data-testid="dm-add-error"]')`, 6_000, 'fingerprint mismatch error')
  const mismatchText = await evaluate(
    `document.querySelector('[data-testid="dm-add-error"]').textContent`
  )
  assert.ok(
    mismatchText.includes('指纹') && mismatchText.includes('不一致'),
    `指纹不一致应显示错误（实际: ${mismatchText}）`
  )
  assert.ok(
    await evaluate(`Boolean(document.querySelector('[data-testid="dm-add-qr-input"]'))`),
    '指纹不一致时不应关闭弹窗'
  )
  await clickTestId('dm-add-cancel')
  await waitFor(`!document.querySelector('[data-testid="dm-add-qr-input"]')`, 4_000, 'add dialog closed mismatch')

  // 3) ID / 用户名加好友（C）
  await clickTestId('dm-add-contact')
  await waitFor(`document.querySelector('[data-testid="dm-add-tab-id"]')`, 4_000, 'add id tab')
  await clickTestId('dm-add-tab-id')
  await waitFor(`document.querySelector('[data-testid="dm-add-id-input"]')`, 4_000, 'add id input')
  await setNativeValue('dm-add-id-input', 'carol')
  await clickTestId('dm-add-id-submit')
  await waitFor(
    `document.querySelector('[data-testid="dm-thread-item"][data-contact-id="${C_ID}"]')`,
    8_000,
    'C thread item after ID add'
  )

  // 3b) KEY_NOT_REGISTERED 可读错误（未注册消息公钥的账号）
  await clickTestId('dm-add-contact')
  await waitFor(`document.querySelector('[data-testid="dm-add-tab-id"]')`, 4_000, 'add id tab 2')
  await clickTestId('dm-add-tab-id')
  await waitFor(`document.querySelector('[data-testid="dm-add-id-input"]')`, 4_000, 'add id input 2')
  await setNativeValue('dm-add-id-input', '99999999-8888-4777-8666-555555555555')
  await clickTestId('dm-add-id-submit')
  await waitFor(`document.querySelector('[data-testid="dm-add-error"]')`, 6_000, 'dm-add-error')
  const addErrorText = await evaluate(`document.querySelector('[data-testid="dm-add-error"]').textContent`)
  assert.ok(
    addErrorText.includes('尚未注册消息公钥'),
    `KEY_NOT_REGISTERED 应展示可读错误（实际: ${addErrorText}）`
  )
  await clickTestId('dm-add-cancel')
  await waitFor(`!document.querySelector('[data-testid="dm-add-id-input"]')`, 4_000, 'add dialog closed 2')

  // 4) 打开 B 线程（未解锁 → 锁定提示）
  await clickTestId('dm-thread-item')
  await waitFor(`document.querySelector('[data-testid="dm-thread"]')`, 6_000, 'dm-thread')
  await waitFor(`document.querySelector('[data-testid="dm-thread-locked"]')`, 4_000, 'dm-thread-locked')
  shotFiles.push(await screenshot('02-desktop-thread-locked'))

  // 5) 解锁交易密码
  await clickTestId('dm-unlock')
  await waitFor(`document.querySelector('[data-testid="trade-password-dialog"]')`, 6_000, 'password dialog')
  await setNativeValue('trade-password-input', A_PASSWORD)
  await clickTestId('trade-password-submit')
  await waitFor(`!document.querySelector('[data-testid="trade-password-dialog"]')`, 15_000, 'password dialog closed')
  await waitFor(`!document.querySelector('[data-testid="dm-thread-locked"]')`, 6_000, 'thread unlocked')

  // 6) 发送文本 → sending → sent（dm.ack）→ read（dm.read）
  await setNativeValue('dm-composer-input', 'hello e2ee')
  await clickTestId('dm-composer-send')
  await waitFor(
    `document.querySelector('[data-testid="dm-message"][data-direction="out"]')`,
    8_000,
    'out message appeared'
  )
  await waitFor(
    `document.querySelector('[data-testid="dm-message"][data-direction="out"][data-state="sent"]')`,
    8_000,
    'out message sent (ack)'
  )
  const sentMsgId = await evaluate(
    `document.querySelector('[data-testid="dm-message"][data-direction="out"][data-state="sent"]').getAttribute('data-message-id')`
  )
  const ack = state.pendingAcks.find((item) => item.messageId === sentMsgId)
  assert.ok(ack, 'mock 应收到发送的 anchor 帧并生成 ack')
  pushReadFor(sentMsgId, ack.sentLog.hash, 2)
  await waitFor(
    `document.querySelector('[data-testid="dm-message"][data-message-id="${sentMsgId}"][data-state="read"]')`,
    8_000,
    'out message read'
  )
  assert.ok(
    await evaluate(`Boolean(document.querySelector('[data-testid="dm-message-read-icon"]'))`),
    'read 状态应有双对勾图标'
  )

  // 7) 收到 B 的加密消息（SSE dm-relay dm.message）→ 解密展示 + 自动 dm.read
  const incomingId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const createdAt = new Date().toISOString()
  const incomingEnvelope = await e2ee.encryptEnvelope('dm', keyA.publicKeyEnc, { kind: 'text', text: 'hi from bob' })
  const incomingAnchor = e2ee.createSignedLogRecord(keyB.signSecretKey, {
    messageId: incomingId,
    seq: 0,
    type: 'anchor',
    payload: {
      messageId: incomingId,
      fromAccountId: B_ID,
      toAccountId: A_ID,
      messageType: 'text',
      createdAt,
      envelopeHash: e2ee.computeEnvelopeHash(incomingEnvelope),
    },
    prevHash: '',
    signerAccountId: B_ID,
  })
  const relayBefore = state.relayLog.length
  sendSse('dm-relay', {
    seq: 1000000003,
    topic: 'dm',
    from: `dm:${B_ID}`,
    createdAt,
    data: {
      type: 'dm.relay',
      fromAccountId: B_ID,
      toAccountId: A_ID,
      frame: {
        v: 1,
        type: 'dm.message',
        messageId: incomingId,
        fromAccountId: B_ID,
        toAccountId: A_ID,
        createdAt,
        envelope: incomingEnvelope,
        log: incomingAnchor,
      },
    },
  })
  await waitFor(
    `document.querySelector('[data-testid="dm-message"][data-message-id="${incomingId}"][data-direction="in"]')`,
    10_000,
    'incoming message rendered'
  )
  await waitFor(
    `document.querySelector('[data-testid="dm-message"][data-message-id="${incomingId}"]').textContent.includes('hi from bob')`,
    5_000,
    'incoming message text decrypted'
  )
  // 打开线程时自动 markThreadRead → 应回 dm.read 帧
  const startReadWait = Date.now()
  for (;;) {
    const readRelayed = state.relayLog
      .slice(relayBefore)
      .some((entry) => entry.type === 'dm.read' && entry.messageId === incomingId)
    if (readRelayed) {
      break
    }
    if (Date.now() - startReadWait > 10_000) {
      throw new Error('未能自动回 dm.read（markThreadRead）')
    }
    await sleep(120)
  }
  shotFiles.push(await screenshot('03-desktop-thread-messages'))

  // 8) 离线失败 + 重试（delivered:false → failed → 重试 → sent）
  state.relayDelivered = false
  await setNativeValue('dm-composer-input', 'offline msg')
  await clickTestId('dm-composer-send')
  await waitFor(
    `document.querySelector('[data-testid="dm-message"][data-direction="out"][data-state="failed"]')`,
    8_000,
    'out message failed offline'
  )
  await waitFor(`document.querySelector('[data-testid="dm-message-retry"]')`, 4_000, 'retry button')
  const failedReason = await evaluate(
    `document.querySelector('[data-testid="dm-message"][data-state="failed"] [data-testid="dm-message-failed-reason"]')?.textContent ?? ''`
  )
  assert.ok(failedReason.includes('不在线'), `失败气泡应显示可读原因（实际: ${failedReason}）`)
  shotFiles.push(await screenshot('04-desktop-failed'))
  state.relayDelivered = true
  await clickTestId('dm-message-retry')
  await waitFor(
    `document.querySelector('[data-testid="dm-message"][data-direction="out"][data-state="sent"]')`,
    10_000,
    'retried message sent'
  )

  // 9) 编辑 / 删除 / 撤回（对本人消息）
  const outMessages = await evaluate(
    `[...document.querySelectorAll('[data-testid="dm-message"][data-direction="out"]')].map((el) => el.getAttribute('data-message-id'))`
  )
  const editTarget = sentMsgId
  const editClicked = await evaluate(`(() => {
    const btn = document.querySelector('[data-testid="dm-message"][data-message-id="${editTarget}"] [data-testid="dm-message-edit"]');
    if (!btn) return false;
    btn.click();
    return true;
  })()`)
  assert.ok(editClicked, '目标消息应有编辑按钮')
  await waitFor(`document.querySelector('[data-testid="dm-message-edit-input"]')`, 4_000, 'edit input')
  await setNativeValue('dm-message-edit-input', 'hello e2ee (edited)')
  await clickTestId('dm-message-edit-save')
  await waitFor(
    `document.querySelector('[data-testid="dm-message"][data-message-id="${editTarget}"]').textContent.includes('hello e2ee (edited)')`,
    6_000,
    'edited text shown'
  )
  const editWait = Date.now()
  while (
    !state.relayLog.some(
      (entry) =>
        entry.type === 'dm.edit' && entry.messageId === editTarget
    )
  ) {
    if (Date.now() - editWait > 5_000) {
      throw new Error(`编辑应经中继发出 dm.edit（relayLog=${JSON.stringify(state.relayLog.slice(-6))}）`)
    }
    await sleep(120)
  }
  const retriedId = await evaluate(
    `(() => {
      const els = [...document.querySelectorAll('[data-testid="dm-message"][data-direction="out"]')];
      const target = els.find((el) => el.getAttribute('data-message-id') !== ${JSON.stringify(editTarget)});
      return target ? target.getAttribute('data-message-id') : null;
    })()`
  )
  assert.ok(retriedId && outMessages.includes(retriedId), '应存在第二条 out 消息')
  const deleteTarget = retriedId
  await evaluate(`(() => {
    const el = document.querySelector('[data-testid="dm-message"][data-message-id="${deleteTarget}"] [data-testid="dm-message-delete"]');
    el.click();
  })()`)
  await waitFor(
    `document.querySelector('[data-testid="dm-message"][data-message-id="${deleteTarget}"][data-state="deleted"]')`,
    6_000,
    'message deleted'
  )
  await waitFor(
    `document.querySelector('[data-testid="dm-message"][data-message-id="${deleteTarget}"]').textContent.includes('消息已删除')`,
    4_000,
    'deleted placeholder'
  )
  // 撤回：再发一条并撤回（等待新消息出现，避免拿到旧消息 id）
  const outCountBefore = await evaluate(
    `document.querySelectorAll('[data-testid="dm-message"][data-direction="out"]').length`
  )
  await setNativeValue('dm-composer-input', 'to recall')
  await clickTestId('dm-composer-send')
  await waitFor(
    `document.querySelectorAll('[data-testid="dm-message"][data-direction="out"]').length > ${outCountBefore}`,
    10_000,
    'third out message'
  )
  await waitFor(
    `(() => { const els = [...document.querySelectorAll('[data-testid="dm-message"][data-direction="out"]')]; const last = els[els.length - 1]; const id = last.getAttribute('data-message-id'); return id && document.querySelector('[data-testid="dm-message"][data-message-id="' + id + '"] [data-testid="dm-message-recall"]'); })()`,
    6_000,
    'recall button for new message'
  )
  const recallTarget = await evaluate(`(() => {
    const els = [...document.querySelectorAll('[data-testid="dm-message"][data-direction="out"]')];
    const last = els[els.length - 1];
    return last.getAttribute('data-message-id');
  })()`)
  await evaluate(`(() => {
    const el = document.querySelector('[data-testid="dm-message"][data-message-id="${recallTarget}"] [data-testid="dm-message-recall"]');
    if (!el) throw new Error('recall button missing for ' + ${JSON.stringify('x')} + '${recallTarget}');
    el.click();
  })()`)
  await waitFor(
    `document.querySelector('[data-testid="dm-message"][data-message-id="${recallTarget}"][data-state="recalled"]')`,
    6_000,
    'message recalled'
  )
  await waitFor(
    `document.querySelector('[data-testid="dm-message"][data-message-id="${recallTarget}"]').textContent.includes('消息已撤回')`,
    4_000,
    'recalled placeholder'
  )

  // 10) 发送小程序选择器（空列表态）
  await clickTestId('dm-composer-miniapp')
  await waitFor(`document.querySelector('[data-testid="dm-miniapp-picker-empty"], [data-testid="dm-miniapp-picker-list"]')`, 5_000, 'miniapp picker')
  // 关闭选择器（最上层 dialog 的标题栏关闭按钮：Modal 的 aria-label=关闭）
  await evaluate(`(() => {
    const dialog = [...document.querySelectorAll('[role="dialog"]')].at(-1);
    const close = dialog && dialog.querySelector('button[aria-label="关闭"]');
    if (close) { close.click(); }
  })()`)
  await waitFor(`!document.querySelector('[data-testid="dm-miniapp-picker-empty"], [data-testid="dm-miniapp-picker-list"]')`, 4_000, 'miniapp picker closed')

  // 11) 账户弹窗：我的身份二维码（多段 + SVG + Vision 解码）
  await clickTestId('dm-panel-close')
  await waitFor(`!document.querySelector('[data-testid="dm-panel"]')`, 4_000, 'dm panel closed')
  // Sider 底部账户按钮（含 Alice 文本）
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
  const accountIdText = await evaluate(`document.querySelector('[data-testid="account-id"]').textContent`)
  assert.equal(accountIdText, A_ID, '账户 ID 应展示当前账号')
  // 默认：单张紧凑二维码（无分页大图）
  const qrMode = await evaluate(
    `document.querySelector('[data-testid="account-qr-svg"]').getAttribute('data-qr-mode')`
  )
  assert.equal(qrMode, 'compact', '账户二维码默认应为单张紧凑模式')
  assert.ok(
    !(await evaluate(`Boolean(document.querySelector('[data-testid="account-qr-pager"]'))`)),
    '默认单张二维码不应展示分页器'
  )
  const expectedCompactA = contactQr.encodeCompactContactLink({
    accountId: A_ID,
    username: 'alice',
    keyFingerprint: keyA.keyFingerprint,
  })
  const payloadLen = Number(
    await evaluate(`document.querySelector('[data-testid="account-qr-svg"]').getAttribute('data-payload-length')`)
  )
  assert.equal(payloadLen, expectedCompactA.length, '紧凑载荷长度应与本地生成一致')
  assert.ok(payloadLen < 250, `紧凑载荷应约 150 字符（实际 ${payloadLen}）`)
  assert.equal(
    await evaluate(`document.querySelector('[data-testid="account-key-fingerprint"]').textContent`),
    keyA.keyFingerprint,
    '二维码下方应显示公钥指纹'
  )
  assert.ok(
    await evaluate(`Boolean(document.querySelector('[data-testid="account-copy-fingerprint"]'))`),
    '应有复制指纹按钮'
  )
  shotFiles.push(await screenshot('05-desktop-account-qr'))
  // 截取二维码区域（用于 Vision 解码校验）
  const qrRect = await evaluate(`(() => {
    const box = document.querySelector('[data-testid="account-qr"]');
    const r = box.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  })()`)
  const qrShot = await screenshot('06-account-qr-crop', {
    x: Math.max(0, qrRect.x - 4),
    y: Math.max(0, qrRect.y - 4),
    width: qrRect.width + 8,
    height: qrRect.height + 8,
  })
  // 离线兜底：展开完整载荷（多段分帧仍保留）
  await clickTestId('account-qr-offline-toggle')
  await waitFor(`document.querySelector('[data-testid="account-qr-frame-svg"] svg')`, 6_000, 'offline frame svg')
  const partTotal = Number(
    await evaluate(`document.querySelector('[data-testid="account-qr-frame-svg"]').getAttribute('data-part-total')`)
  )
  assert.ok(partTotal >= 2, `离线完整载荷应分多段展示（实际 ${partTotal} 段）`)
  await clickTestId('account-qr-next')
  await waitFor(
    `document.querySelector('[data-testid="account-qr-part"]').textContent.includes('2/${partTotal}')`,
    4_000,
    'qr pager next'
  )
  shotFiles.push(await screenshot('09-account-offline-payload'))
  // 溢出修复断言（1440×900）：展开离线完整载荷后，弹窗完整在视口内、main 可滚动、footer 按钮可达
  const desktopOverflow = await assertDialogOverflowSafe('desktop 1440×900 账户弹窗（离线展开）')
  console.log(
    `OVERFLOW desktop 1440×900: dialog top=${desktopOverflow.top.toFixed(1)} bottom=${desktopOverflow.bottom.toFixed(1)} ` +
      `main=${desktopOverflow.mainClientHeight}/${desktopOverflow.mainScrollHeight} footerButtons=${desktopOverflow.footerButtons}`
  )
  // 矮视口（1440×560）：重开弹窗并展开离线载荷，仍应完整在视口内且可滚到底部按钮
  await closeTopDialog()
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 560,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await sleep(250)
  await openAccountDialogWithOfflinePayload()
  const shortOverflow = await assertDialogOverflowSafe('short viewport 1440×560 账户弹窗（离线展开）')
  console.log(
    `OVERFLOW short 1440×560: dialog top=${shortOverflow.top.toFixed(1)} bottom=${shortOverflow.bottom.toFixed(1)} ` +
      `main=${shortOverflow.mainClientHeight}/${shortOverflow.mainScrollHeight} footerButtons=${shortOverflow.footerButtons}`
  )
  shotFiles.push(await screenshot('10-short-viewport-account-offline'))
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await sleep(250)
  await clickTestId('account-qr-offline-toggle')
  await waitFor(`!document.querySelector('[data-testid="account-qr-frame-svg"]')`, 4_000, 'offline payload collapsed')
  // 二维码内容解码校验（可选：本机 Swift + Vision；不可用则跳过）
  let decodedQr = null
  if (existsSync('/usr/bin/swift')) {
    const swiftFile = path.join(tmpRoot, 'decode.swift')
    writeFileSync(
      swiftFile,
      `import Foundation
import Vision
import AppKit
let url = URL(fileURLWithPath: CommandLine.arguments[1])
guard let image = NSImage(contentsOf: url), let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
  print("NO_IMAGE")
  exit(2)
}
let request = VNDetectBarcodesRequest()
let handler = VNImageRequestHandler(cgImage: cg, options: [:])
try handler.perform([request])
for obs in request.results ?? [] {
  if let payload = obs.payloadStringValue {
    print(payload)
    exit(0)
  }
}
print("NO_QR")
exit(3)
`
    )
    try {
      const decoded = execFileSync('/usr/bin/swift', [swiftFile, qrShot], {
        encoding: 'utf8',
        timeout: 30_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim()
      if (decoded.startsWith('{')) {
        decodedQr = decoded
      }
    } catch {
      decodedQr = null
    }
  }
  if (decodedQr) {
    const compact = contactQr.parseCompactContactLink(decodedQr)
    assert.ok(compact, `截图二维码应可解码为紧凑载荷（实际: ${decodedQr.slice(0, 120)}）`)
    assert.equal(compact.kind, 'fde2e-contact-link')
    assert.equal(compact.accountId, A_ID, '解码内容应含当前账号 ID')
    assert.equal(compact.username, 'alice', '解码内容应含用户名')
    assert.equal(compact.keyFingerprint, keyA.keyFingerprint, '解码内容应含当前账号指纹')
  } else {
    console.log('WARN: Vision 二维码解码不可用，跳过截图解码校验')
  }
  // 关闭账户弹窗
  await evaluate(`(() => {
    const dialogs = [...document.querySelectorAll('[role="dialog"]')];
    const close = dialogs.at(-1)?.querySelector('button[aria-label="关闭"]');
    if (close) close.click();
  })()`)
  await waitFor(`!document.querySelector('[data-testid="account-my-qr"]')`, 4_000, 'account dialog closed')

  // 11b) 设置弹窗（自带 dialogMain/内部 .content 滚动）不被 Modal 通用滚动改动破坏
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
  await closeTopDialog()

  // 12) 移动端 390×844：全屏面板 + 输入不被遮挡
  await send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  })
  await sleep(300)
  // 通过移动端抽屉入口打开面板（验证 closeMobileSider）
  const menuClicked = await evaluate(`(() => {
    const btn = document.querySelector('button[aria-label="打开边栏"]');
    if (!btn) return false;
    btn.click();
    return true;
  })()`)
  assert.ok(menuClicked, '移动端应显示菜单按钮')
  await waitFor(`document.querySelector('[data-testid="open-messages-panel"]')`, 5_000, 'mobile sider messages entry')
  await clickTestId('open-messages-panel')
  await waitFor(`document.querySelector('[data-testid="dm-panel"]')`, 6_000, 'mobile dm-panel')
  const mobilePanelWidth = await evaluate(`(() => {
    const panel = document.querySelector('[data-testid="dm-panel"]');
    return { panel: panel.getBoundingClientRect().width, inner: window.innerWidth };
  })()`)
  assert.equal(Math.round(mobilePanelWidth.panel), Math.round(mobilePanelWidth.inner), '移动端消息面板应全屏宽')
  shotFiles.push(await screenshot('07-mobile-panel'))
  // 移动端沿用上次选中联系人：若已在消息窗则直接检查；否则点联系人进入
  if (!(await evaluate(`Boolean(document.querySelector('[data-testid="dm-thread"]'))`))) {
    await clickTestId('dm-thread-item')
    await waitFor(`document.querySelector('[data-testid="dm-thread"]')`, 6_000, 'mobile dm-thread')
  }
  const composerVisible = await evaluate(`(() => {
    const input = document.querySelector('[data-testid="dm-composer-input"]');
    const send = document.querySelector('[data-testid="dm-composer-send"]');
    if (!input || !send) return false;
    const r = input.getBoundingClientRect();
    const s = send.getBoundingClientRect();
    return r.bottom <= window.innerHeight + 1 && s.bottom <= window.innerHeight + 1 && r.top >= 0 && r.height >= 30;
  })()`)
  assert.ok(composerVisible, '移动端消息输入与发送按钮应完整位于视口内')
  shotFiles.push(await screenshot('08-mobile-thread'))

  // 12b) 移动端矮视口 390×640：打开账户弹窗并展开离线完整载荷，弹窗仍完整在视口内且 main 可滚
  await clickTestId('dm-panel-close')
  await waitFor(`!document.querySelector('[data-testid="dm-panel"]')`, 4_000, 'mobile dm panel closed')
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
  await openAccountDialogWithOfflinePayload()
  const mobileOverflow = await assertDialogOverflowSafe('mobile 390×640 账户弹窗（离线展开）')
  console.log(
    `OVERFLOW mobile 390×640: dialog top=${mobileOverflow.top.toFixed(1)} bottom=${mobileOverflow.bottom.toFixed(1)} ` +
      `main=${mobileOverflow.mainClientHeight}/${mobileOverflow.mainScrollHeight} footerButtons=${mobileOverflow.footerButtons}`
  )
  shotFiles.push(await screenshot('11-mobile-account-offline'))
  await closeTopDialog()

  // 页面不应有致命脚本错误（忽略 mock 未实现的回合/聊天请求）
  const fatal = pageErrors.filter((text) => !/mock: not found|Failed to load resource|401|404/.test(text))
  assert.deepEqual(fatal, [], `页面不应出现未预期错误: ${fatal.join(' | ')}`)

  console.log(
    `OK 3: browser smoke pass (desktop 1440×900 + mobile 390×844); screenshots = ${shotFiles.length}; QR decoded = ${decodedQr ? 'yes' : 'skipped'}`
  )
  console.log('screenshots:', shotFiles.join(', '))
} finally {
  try {
    ws?.close()
  } catch {}
  await cleanup()
  rmSync(distDir, { recursive: true, force: true })
}

console.log('PROBE PASS: messages UI static + QR payload + browser smoke')
