/**
 * 交易 UI 探针（Node，无浏览器）：
 *   node scripts/trade-ui-probe.mjs
 * 验证：
 * - presets.ts 可编译导入且不再含已下线的 trade-market 预设；presets 中任意预设 html 通过 injectHtmlApp；
 * - UI 选择器探针：关键 data-testid / 文案 / 组件文件存在且 TradeDialogs 无旧残留。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'trade-ui-probe-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

// 编译一个小入口：presets + inject（presets 的 *.html import 需通过 asset/source，Node 下用自定义 loader 解析）
const entry = path.join(root, 'scripts', '__trade-ui-probe-entry.ts')
writeFileSync(
  entry,
  `export * as presets from '../src/services/miniapp/presets.js'
export * as inject from '../src/services/miniapp/inject.js'
`
)
// Node 不认 .html 模块：用 rspack 构建一个 CJS bundle 到 outDir 再导入（asset/source 走 rspack.config 同款规则）
const rspackConfig = path.join(root, 'tmp', 'trade-ui-probe.rspack.cjs')
writeFileSync(
  rspackConfig,
  `const path = require('node:path')
const root = ${JSON.stringify(root)}
module.exports = {
  mode: 'development',
  target: 'node',
  entry: ${JSON.stringify(entry)},
  output: {
    path: ${JSON.stringify(outDir)},
    filename: 'probe.cjs',
    library: { type: 'commonjs2' },
    clean: true,
  },
  resolve: {
    extensions: ['.tsx', '.ts', '.js'],
    extensionAlias: { '.js': ['.ts', '.tsx', '.js'] },
  },
  module: {
    rules: [
      {
        test: /\\.(j|t)sx?$/,
        exclude: /[\\\\/]node_modules[\\\\/]/,
        loader: 'builtin:swc-loader',
        options: {
          jsc: {
            parser: { syntax: 'typescript' },
            transform: { react: { runtime: 'automatic' } },
            externalHelpers: true,
          },
          env: { targets: ['node >= 18'] },
        },
        type: 'javascript/auto',
      },
      { test: /\\.html$/, type: 'asset/source' },
    ],
  },
}
`
)

execFileSync(
  path.join(root, 'node_modules', '.bin', 'rspack'),
  ['build', '-c', rspackConfig],
  { cwd: root, stdio: 'pipe' }
)
rmSync(entry, { force: true })
rmSync(rspackConfig, { force: true })

import { createRequire } from 'node:module'
const requireProbe = createRequire(import.meta.url)
const mod = requireProbe(path.join(outDir, 'probe.cjs'))
const { presets, inject } = mod

// trade-market 交易市场预设已按 Owner 要求下线（2026-12-29）；其余预设仍须通过校验/注入
assert.ok(!presets.MINI_APP_PRESETS.some((item) => item.id === 'trade-market'), 'trade-market 预设应已下线')
assert.deepEqual(
  presets.MINI_APP_PRESETS.map((item) => item.id).sort(),
  ['dice-3d', 'doudizhu-3d', 'gomoku-3d', 'guandan-3d', 'math-3d', 'xiangqi-3d'],
  '其余 6 个预设应精确保留'
)
for (const item of presets.MINI_APP_PRESETS) {
  inject.validateSingleFileHtml(item.html)
  const injected = await inject.injectHtmlApp(item.html)
  assert.ok(injected.injectedHtml.includes('fde2e-miniapp-bridge'), `注入后应含 runtime script: ${item.id}`)
}
// 旧交易市场 html 资源不应再存在
assert.ok(!existsSync(path.join(root, 'src/assets/miniapps/trade-market.html')), 'trade-market.html 应已删除')

// 3. UI 源码选择器与残留探针
const tradeDir = path.join(root, 'src/components/trade')
const read = (file) => readFileSync(path.join(tradeDir, file), 'utf8')
const allTradeUi = ['TradePanel.tsx', 'TransferTab.tsx', 'IntentsTab.tsx', 'LedgerTab.tsx', 'ProductsTab.tsx', 'OrdersTab.tsx', 'SubscriptionsTab.tsx', 'TradeDialogs.tsx']
  .map(read)
  .join('\n')
const app = readFileSync(path.join(root, 'src/app/App.tsx'), 'utf8')
const sider = readFileSync(path.join(root, 'src/components/sider/Sider.tsx'), 'utf8')
const account = readFileSync(path.join(root, 'src/components/auth/HiveAccountDialog.tsx'), 'utf8')
const noticeCardSource = readFileSync(path.join(root, 'src/components/messages/MiniAppNoticeCard.tsx'), 'utf8')
const uiHaystack = `${allTradeUi}\n${sider}\n${account}\n${app}\n${noticeCardSource}`
const requiredTestIds = [
  'open-trade-panel', 'account-open-trade-panel', 'trade-panel',
  'trade-tab-transfer', 'trade-tab-intents', 'trade-tab-ledger', 'trade-tab-products', 'trade-tab-orders', 'trade-tab-subscriptions',
  'trade-transfer-query', 'trade-transfer-lookup', 'trade-lookup-item', 'trade-transfer-amount', 'trade-transfer-memo', 'trade-transfer-submit', 'trade-transfer-error',
  'trade-intent-item', 'trade-intent-cancel',
  'trade-ledger-item',
  'trade-product-card', 'trade-product-buy', 'trade-buy-submit', 'trade-buy-json', 'trade-product-name', 'trade-product-desc', 'trade-product-price', 'trade-product-schema', 'trade-product-create-submit', 'trade-product-mine', 'trade-product-unlist', 'trade-product-relist', 'trade-product-subscribe',
  'trade-order-item', 'trade-order-read-delivery', 'trade-order-delivery-result', 'trade-order-decrypt', 'trade-order-input-result', 'trade-order-deliver',
  'trade-subscription-item', 'trade-unsubscribe', 'trade-subscribe-topic', 'trade-subscribe-from', 'trade-subscribe-submit',
  'trade-confirm-layer', 'trade-confirm-submit', 'trade-confirm-cancel-intent', 'trade-confirm-cancel', 'trade-confirm-close', 'trade-confirm-error',
  'trade-password-dialog', 'trade-password-input', 'trade-password-confirm-input', 'trade-password-submit', 'trade-password-error', 'trade-old-password-input', 'trade-new-password-input', 'trade-new-password-confirm-input', 'trade-password-cancel',
  'miniapp-notice-card',
]
for (const id of requiredTestIds) {
  // 模板字面量动态拼接的 testid（如 trade-tab-${item.key}）按前缀检查
  const literal = uiHaystack.includes(`"${id}"`)
  const dynamic =
    id.startsWith('trade-tab-') && uiHaystack.includes('data-testid={`trade-tab-${item.key}`}')
  assert.ok(literal || dynamic, `UI 缺少 data-testid: ${id}`)
}
// 旧版草稿残留不应存在
assert.ok(!allTradeUi.includes('closeDialogsOnlyPassword'), 'TradeDialogs 不应再有旧草稿残留 closeDialogsOnlyPassword')
assert.ok(allTradeUi.includes('role="tab"'), '面板 Tab 应使用 role="tab"')
assert.ok(allTradeUi.includes('aria-modal="true"'), '确认图层与密码对话框应有 aria-modal')

// 4. 文案与 余额 检查（i18n zh/en 同步）
const zh = readFileSync(path.join(root, 'src/i18n/zh.ts'), 'utf8')
const en = readFileSync(path.join(root, 'src/i18n/en.ts'), 'utf8')
assert.ok(zh.includes('积分不足，请充值后重试'))
assert.ok(zh.includes('积分上限'))
assert.ok(zh.includes('积分上限即 Magpie cost 上限'))
assert.ok(zh.includes('充值积分') && zh.includes('去支付'))
assert.ok(en.includes('Insufficient points. Please top up and try again.'))
assert.ok(en.includes('Points cap'))
assert.ok(en.includes('Top up points') && en.includes('Pay now'))
// 充值入口挂载在账号弹窗内（打包前有 account-topup-open / account-topup-pay）
assert.ok(account.includes('data-testid="account-topup-open"'), 'HiveAccountDialog 应有 account-topup-open')
assert.ok(account.includes('data-testid="account-topup-pay"'), 'HiveAccountDialog 应有 account-topup-pay')
const zhKeys = [...zh.matchAll(/^\s{2}([A-Za-z0-9_]+):/gm)].map((m) => m[1])
const enKeys = [...en.matchAll(/^\s{2}([A-Za-z0-9_]+):/gm)].map((m) => m[1])
assert.deepEqual(enKeys, zhKeys, 'zh/en i18n key 必须同步')
// Owner 2026-12-30：交易密码最短 6 位（文案不得再写 8 位）
const tradeDialogsSrc = readFileSync(path.join(root, 'src/components/trade/TradeDialogs.tsx'), 'utf8')
assert.ok(tradeDialogsSrc.includes('密码至少 6 位'), 'TradeDialogs notice mentions 6 chars')
assert.ok(tradeDialogsSrc.includes('交易密码（至少 6 位）'), 'TradeDialogs set label mentions 6 chars')
assert.ok(tradeDialogsSrc.includes('新交易密码（至少 6 位）'), 'TradeDialogs rotate label mentions 6 chars')
assert.ok(!tradeDialogsSrc.includes('至少 8 位'), 'TradeDialogs must not say 8 chars anymore')

// 5. App 挂载与 Sider/Account 入口
assert.ok(app.includes('<TradePanel />') && app.includes('<TradeDialogs />'), 'App 应挂载 TradePanel 与 TradeDialogs')
assert.ok(sider.includes('data-testid="open-trade-panel"'), 'Sider 应有 open-trade-panel')
assert.ok(account.includes('data-testid="account-open-trade-panel"'), 'HiveAccountDialog 应有 account-open-trade-panel')
const userMsg = readFileSync(path.join(root, 'src/components/messages/UserMessage.tsx'), 'utf8')
const noticeCard = readFileSync(path.join(root, 'src/components/messages/MiniAppNoticeCard.tsx'), 'utf8')
assert.ok(userMsg.includes('message.name'), 'UserMessage 应渲染 message.name 徽标')
assert.ok(userMsg.includes('<MiniAppNoticeCard'), 'UserMessage 应渲染小程序通知卡片')
assert.ok(noticeCard.includes('data-testid="miniapp-notice-card"'), 'MiniAppNoticeCard 应有 data-testid="miniapp-notice-card"')

rmSync(outDir, { recursive: true, force: true })
console.log('PROBE PASS: presets 校验/注入 + UI 选择器/文案/挂载探针全部通过；testids =', requiredTestIds.length)
