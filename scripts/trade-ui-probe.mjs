/**
 * 交易市场小程序预设探针（Node，无浏览器）：
 *   node scripts/trade-ui-probe.mjs
 * 验证：
 * - src/assets/miniapps/trade-market.html 通过 inject.ts 的 validateSingleFileHtml（无 iframe/base/javascript:/file: 等禁止项）；
 * - presets.ts 可编译导入，MINI_APP_PRESETS 含 trade-market 且 html 已通过 injectHtmlApp；
 * - UI 选择器探针：关键 data-testid / 文案 / 组件文件存在且 TradeDialogs 无旧残留。
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'trade-ui-probe-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

const htmlPath = path.join(root, 'src/assets/miniapps/trade-market.html')
const html = readFileSync(htmlPath, 'utf8')

// 1. 静态禁止项 grep（不依赖构建）
assert.ok(!/<iframe\b/i.test(html), 'trade-market.html 不得包含 iframe')
assert.ok(!/<base\b/i.test(html), 'trade-market.html 不得包含 base')
assert.ok(!/javascript:/i.test(html), 'trade-market.html 不得包含 javascript:')
assert.ok(!/file:/i.test(html), 'trade-market.html 不得包含 file:')
assert.ok(!/new\s+(Shared)?Worker\s*\(/i.test(html), 'trade-market.html 不得包含 Worker URL')
assert.ok(html.includes('<title>交易市场</title>'), 'trade-market.html 标题应为「交易市场」')
for (const token of ['FDE2E_WEBMCP', 'tm-buy-', 'tm-subscribe-', 'tm-delivery-result-', 'fde2e:miniapp:event', 'trade_initiate_payment', 'trade_order_decrypt', 'trade_order_deliver', 'trade_order_read_delivery', 'trade_create_product', 'trade_subscribe', 'trade_unsubscribe']) {
  assert.ok(html.includes(token), `trade-market.html 缺少关键标记 ${token}`)
}
// 页面不输出私钥/交易密码/密文原文
assert.ok(!/交易密码\s*[:：=]/.test(html), '页面不应输出交易密码值')
assert.ok(!/buyerInputCipher\s*\)\s*\.textContent|deliveryCipher\s*\)\s*\.textContent/.test(html), '页面不应渲染密文原文')
// 只用 textContent 渲染动态数据（无 innerHTML 拼接）
assert.ok(!/innerHTML\s*=/.test(html), 'trade-market.html 不得使用 innerHTML 拼接动态数据')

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

const preset = presets.MINI_APP_PRESETS.find((item) => item.id === 'trade-market')
assert.ok(preset, 'MINI_APP_PRESETS 应包含 trade-market')
assert.equal(preset.name, '交易市场')
assert.equal(preset.html, html)
assert.ok(preset.description.includes('上架'), 'preset 描述应覆盖上架/订单处理')

// 2. 真实调用 inject.ts 校验 + 注入
inject.validateSingleFileHtml(html)
const injected = await inject.injectHtmlApp(html)
assert.ok(injected.changed === true || injected.changed === false)
assert.ok(injected.injectedHtml.includes('fde2e-miniapp-bridge'), '注入后应含 runtime script')

// 3. UI 源码选择器与残留探针
const tradeDir = path.join(root, 'src/components/trade')
const read = (file) => readFileSync(path.join(tradeDir, file), 'utf8')
const allTradeUi = ['TradePanel.tsx', 'TransferTab.tsx', 'IntentsTab.tsx', 'LedgerTab.tsx', 'ProductsTab.tsx', 'OrdersTab.tsx', 'SubscriptionsTab.tsx', 'TradeDialogs.tsx']
  .map(read)
  .join('\n')
const app = readFileSync(path.join(root, 'src/app/App.tsx'), 'utf8')
const sider = readFileSync(path.join(root, 'src/components/sider/Sider.tsx'), 'utf8')
const account = readFileSync(path.join(root, 'src/components/auth/HiveAccountDialog.tsx'), 'utf8')
const uiHaystack = `${allTradeUi}\n${sider}\n${account}\n${app}`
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
assert.ok(zh.includes('FDE2E 积分管理页分发积分'))
assert.ok(en.includes('Insufficient points. Please top up and try again.'))
assert.ok(en.includes('Points cap'))
assert.ok(en.includes('FDE2E points admin page'))
const zhKeys = [...zh.matchAll(/^\s{2}([A-Za-z0-9_]+):/gm)].map((m) => m[1])
const enKeys = [...en.matchAll(/^\s{2}([A-Za-z0-9_]+):/gm)].map((m) => m[1])
assert.deepEqual(enKeys, zhKeys, 'zh/en i18n key 必须同步')

// 5. App 挂载与 Sider/Account 入口
assert.ok(app.includes('<TradePanel />') && app.includes('<TradeDialogs />'), 'App 应挂载 TradePanel 与 TradeDialogs')
assert.ok(sider.includes('data-testid="open-trade-panel"'), 'Sider 应有 open-trade-panel')
assert.ok(account.includes('data-testid="account-open-trade-panel"'), 'HiveAccountDialog 应有 account-open-trade-panel')
const userMsg = readFileSync(path.join(root, 'src/components/messages/UserMessage.tsx'), 'utf8')
assert.ok(userMsg.includes('message.name'), 'UserMessage 应渲染 message.name 徽标')

rmSync(outDir, { recursive: true, force: true })
console.log('PROBE PASS: trade-market.html 校验/注入 + presets + UI 选择器/文案/挂载探针全部通过；testids =', requiredTestIds.length)
