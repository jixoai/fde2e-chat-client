/**
 * 交易 UI 探针（Node，无浏览器）：
 *   node scripts/trade-ui-probe.mjs
 * 验证：
 * - presets.ts 可编译导入且不再含已下线的 trade-market 预设；presets 中任意预设 html 通过 injectHtmlApp；
 * - UI 选择器探针：关键 data-testid / 文案 / 组件文件存在且 TradeDialogs 无旧残留；
 * - 积分余额：availablePoints 直接取 balanceCents、refreshHivePoints 请求/保 apiKey/2s 节流/失败静默；
 *   界面（Sider/账号弹窗/TradePanel/TransferTab）使用积分余额且不出现「积分上限/cap」文案；反向突变
 *   --mutate=show-cap 与 --mutate=show-cap-row 必失败。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// 反向突变自证（可选，--mutate=show-cap）：临时把显示改回上限（balanceCents）→ 子探针必须失败 → 还原源码。
const mutateArg = process.argv.find((arg) => arg.startsWith('--mutate='))
const mutateName = mutateArg?.slice('--mutate='.length)
const MUTATIONS = {
  // 把 availablePoints 改回读旧字段 remainingCents（忽略余额）→ 探针必须失败
  'show-cap': [
    {
      file: 'src/services/hive.ts',
      from: "  if (typeof key.balanceCents === 'number' && Number.isFinite(key.balanceCents)) {\n    return key.balanceCents\n  }",
      to: "  if (typeof (key as { remainingCents?: number }).remainingCents === 'number') {\n    return (key as { remainingCents?: number }).remainingCents ?? null\n  }",
    },
  ],
  // 把「积分上限」概念加回账号弹窗 → 探针必须失败
  'show-cap-row': [
    {
      file: 'src/components/auth/HiveAccountDialog.tsx',
      from: "                <span className={styles.label}>{t('hiveKeyUsed')}</span>",
      to: "                <span className={styles.label}>积分上限</span>\n                <span className={styles.label}>{t('hiveKeyUsed')}</span>",
    },
  ],
  // 去掉交易确认后把积分同步到会话 Key 元数据（Sider 显示会停在旧值）→ 探针必须失败
  'no-sync': [
    {
      file: 'src/services/trade/store.ts',
      from: '    syncHivePointsMeta(result.points)\n',
      to: '',
    },
  ],
}
if (mutateName) {
  const mutations = MUTATIONS[mutateName]
  if (!mutations) {
    console.error(`未知突变: ${mutateName}`)
    process.exit(1)
  }
  const originals = []
  try {
    for (const m of mutations) {
      const filePath = path.join(root, m.file)
      const original = readFileSync(filePath, 'utf8')
      if (!original.includes(m.from)) {
        console.error(`突变锚点不存在: ${m.file}`)
        process.exit(1)
      }
      originals.push({ filePath, original })
      writeFileSync(filePath, original.replace(m.from, m.to))
    }
    let failed = false
    try {
      execFileSync(process.execPath, [fileURLToPath(import.meta.url)], {
        cwd: root,
        stdio: 'pipe',
        encoding: 'utf8',
      })
    } catch {
      failed = true
    }
    if (!failed) {
      console.error(`突变 ${mutateName} 未被探针检出（应失败却通过）`)
      process.exit(1)
    }
    console.log(`MUTATION OK: ${mutateName} → 探针 exit 1（改回上限显示必失败）`)
  } finally {
    for (const { filePath, original } of originals) {
      writeFileSync(filePath, original)
    }
  }
  process.exit(0)
}
const probeSaved = { globals: {} }
const outDir = path.join(root, 'tmp', 'trade-ui-probe-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

// 编译一个小入口：presets + inject（presets 的 *.html import 需通过 asset/source，Node 下用自定义 loader 解析）
const entry = path.join(root, 'scripts', '__trade-ui-probe-entry.ts')
writeFileSync(
  entry,
  `export * as presets from '../src/services/miniapp/presets.js'
export * as inject from '../src/services/miniapp/inject.js'
export * as hive from '../src/services/hive.js'
export * as rechargeRefresh from '../src/services/rechargeReturnRefresh.js'
`
)
// Node 不认 .html 模块：用 rspack 构建一个 CJS bundle 到 outDir 再导入（asset/source 走 rspack.config 同款规则）
const rspackConfig = path.join(root, 'tmp', 'trade-ui-probe.rspack.cjs')
const makeRspackConfig = (entryFile, filename) => `const path = require('node:path')
const { DefinePlugin } = require('@rspack/core')
const root = ${JSON.stringify(root)}
module.exports = {
  mode: 'development',
  target: 'node',
  entry: ${JSON.stringify(entryFile)},
  plugins: [
    new DefinePlugin({
      __API_ORIGIN__: JSON.stringify('https://fde2e.aiweb.xin'),
      __CHAT_CONFIG_URL__: JSON.stringify('https://hive.fde2e.com/api/chat/public-config'),
      __HIVE_API_ORIGIN__: JSON.stringify('https://hive.fde2e.com'),
    }),
  ],
  output: {
    path: ${JSON.stringify(outDir)},
    filename: ${JSON.stringify(filename)},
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
const buildProbe = (entryFile, filename) => {
  writeFileSync(rspackConfig, makeRspackConfig(entryFile, filename))
  execFileSync(path.join(root, 'node_modules', '.bin', 'rspack'), ['build', '-c', rspackConfig], { cwd: root, stdio: 'pipe' })
  rmSync(entryFile, { force: true })
  rmSync(rspackConfig, { force: true })
}
buildProbe(entry, 'probe.cjs')

import { createRequire } from 'node:module'
const requireProbe = createRequire(import.meta.url)
const mod = requireProbe(path.join(outDir, 'probe.cjs'))
const { presets, inject, hive, rechargeRefresh } = mod

// trade-market 交易市场预设已按 Owner 要求下线（2026-12-29）；其余预设仍须通过校验/注入
assert.ok(!presets.MINI_APP_PRESETS.some((item) => item.id === 'trade-market'), 'trade-market 预设应已下线')
assert.deepEqual(
  presets.MINI_APP_PRESETS.map((item) => item.id).sort(),
  ['dice-3d', 'doudizhu-3d', 'gomoku-3d', 'guandan-3d', 'math-3d', 'mbti', 'xiangqi-3d'],
  '其余 7 个预设应精确保留'
)
for (const item of presets.MINI_APP_PRESETS) {
  assert.ok(!('html' in item), `${item.id} 元数据不应内联 html（按需加载）`)
  const html = await presets.loadPresetHtml(item.id)
  inject.validateSingleFileHtml(html)
  const injected = await inject.injectHtmlApp(html)
  assert.ok(injected.injectedHtml.includes('fde2e-miniapp-bridge'), `注入后应含 runtime script: ${item.id}`)
  assert.equal(await presets.loadPresetHtml(item.id), html, `${item.id} 二次加载命中缓存`)
}
// 旧交易市场 html 资源不应再存在
assert.ok(!existsSync(path.join(root, 'src/assets/miniapps/trade-market.html')), 'trade-market.html 应已删除')

// 3. UI 源码选择器与残留探针
const tradeDir = path.join(root, 'src/components/trade')
const read = (file) => readFileSync(path.join(tradeDir, file), 'utf8')
const allTradeUi = ['TradePanel.tsx', 'TransferTab.tsx', 'IntentsTab.tsx', 'LedgerTab.tsx', 'ProductsTab.tsx', 'OrdersTab.tsx', 'SubscriptionsTab.tsx', 'TradeDialogs.tsx', 'SchemaEditor.tsx', 'schemaModel.ts', 'merchant.ts', 'orderDataModel.ts', 'OrderDataView.tsx', 'OrderDataEditor.tsx']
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
  'trade-product-card', 'trade-product-buy', 'trade-buy-submit', 'trade-buy-json', 'trade-product-name', 'trade-product-desc', 'trade-product-price', 'trade-product-schema', 'trade-product-create-submit', 'trade-product-mine', 'trade-product-unlist', 'trade-product-relist', 'trade-product-subscribe', 'trade-product-subscribe-seller', 'trade-product-subscribe-status',
  'trade-seller-entry', 'trade-buyer-entry', 'open-seller-panel',
  'trade-schema-editor', 'trade-schema-add-field', 'trade-schema-json-toggle', 'trade-schema-error',
  'trade-market-browse', 'trade-market-seller-input', 'trade-market-browse-submit',
  'trade-products-empty', 'trade-products-mine-empty', 'trade-orders-empty', 'trade-ledger-empty', 'trade-intents-empty',
  'trade-key-status', 'trade-key-fingerprint', 'trade-set-password', 'trade-unlock-password', 'trade-lock-password', 'trade-rotate-password',
  'trade-order-item', 'trade-order-read-delivery', 'trade-order-resend-paid', 'trade-order-reverify-paid', 'trade-order-delivery-result', 'trade-order-decrypt', 'trade-order-input-result', 'trade-order-deliver',
  'trade-order-deliver-editor', 'trade-order-deliver-json-toggle', 'trade-order-deliver-add-field', 'trade-order-deliver-empty', 'trade-order-deliver-error',
  'trade-order-data-rows', 'trade-order-data-value', 'trade-order-data-json-toggle', 'trade-order-data-copy', 'trade-order-sum',
  'trade-notices', 'trade-notice-item', 'trade-notice-open-order', 'trade-notice-dismiss',
  'trade-subscription-item', 'trade-unsubscribe', 'trade-subscribe-topic', 'trade-subscribe-from', 'trade-subscribe-submit',
  'trade-confirm-layer', 'trade-confirm-submit', 'trade-confirm-cancel-intent', 'trade-confirm-cancel', 'trade-confirm-close', 'trade-confirm-error',
  'trade-password-dialog', 'trade-password-input', 'trade-password-confirm-input', 'trade-password-submit', 'trade-password-error', 'trade-old-password-input', 'trade-new-password-input', 'trade-new-password-confirm-input', 'trade-password-cancel',
  'miniapp-notice-card',
]
// 结构化编辑器动态 testid 前缀（模板字面量拼接，按前缀检查）
for (const prefix of [
  'data-testid={`trade-schema-field-${index}`}',
  'data-testid={`trade-schema-field-name-${index}`}',
  'data-testid={`trade-schema-field-label-${index}`}',
  'dataTestId={`trade-schema-field-type-${index}`}',
  'data-testid={`trade-schema-field-required-${index}`}',
  'data-testid={`trade-schema-field-default-${index}`}',
  'data-testid={`trade-schema-field-remove-${index}`}',
  'data-testid={`trade-schema-field-up-${index}`}',
  'data-testid={`trade-schema-field-down-${index}`}',
  'data-testid={`trade-order-deliver-field-${index}`}',
  'data-testid={`trade-order-deliver-key-${index}`}',
  'data-testid={`trade-order-deliver-value-${index}`}',
  'dataTestId={`trade-order-deliver-type-${index}`}',
  'data-testid={`trade-order-deliver-remove-${index}`}',
  'data-testid={`trade-order-deliver-field-error-${index}`}',
  'data-testid={`trade-order-deliver-extra-${index}`}',
]) {
  assert.ok(uiHaystack.includes(prefix), `UI 缺少动态 data-testid: ${prefix}`)
}
for (const id of requiredTestIds) {
  // 模板字面量动态拼接的 testid（如 trade-tab-${item.key}）按前缀检查
  const literal = uiHaystack.includes(`"${id}"`)
  const dynamic =
    id.startsWith('trade-tab-') && uiHaystack.includes('data-testid={`trade-tab-${item.key}`}')
  assert.ok(literal || dynamic, `UI 缺少 data-testid: ${id}`)
}
// P1-7 卖家通知渲染（notices）+ 旧签名校验残留清理（P2-4）
assert.ok(read('TradePanel.tsx').includes('data-testid="trade-notices"'), 'TradePanel 应渲染本地通知 notices')
assert.ok(!allTradeUi.includes('签名校验'), 'TradeDialogs/面板不应残留旧签名校验分支')
// 旧版草稿残留不应存在
assert.ok(!allTradeUi.includes('closeDialogsOnlyPassword'), 'TradeDialogs 不应再有旧草稿残留 closeDialogsOnlyPassword')
assert.ok(allTradeUi.includes('role="tab"'), '面板 Tab 应使用 role="tab"')
assert.ok(allTradeUi.includes('aria-modal="true"'), '确认图层与密码对话框应有 aria-modal')

// 4. 文案与 余额 检查（i18n zh/en 同步）
const zh = readFileSync(path.join(root, 'src/i18n/zh.ts'), 'utf8')
const en = readFileSync(path.join(root, 'src/i18n/en.ts'), 'utf8')
assert.ok(zh.includes('积分不足，请充值后重试'))
assert.ok(zh.includes('充值积分') && zh.includes('去支付'))
assert.ok(en.includes('Insufficient points. Please top up and try again.'))
assert.ok(en.includes('Top up points') && en.includes('Pay now'))
// 不得再出现「积分上限 / Magpie cost 上限」概念（Owner 2027-01-02）
assert.ok(!zh.includes('积分上限') && !zh.includes('Magpie cost 上限'), 'zh 不得出现积分上限/Magpie cost 上限文案')
assert.ok(!en.includes('Points cap') && !en.includes('Magpie cost cap'), 'en 不得出现 Points cap/Magpie cost cap 文案')
assert.ok(!account.includes("t('hiveKeyCap')") && !account.includes('account-points-cap'), '账号弹窗不得再有积分上限行')
assert.ok(!account.includes("t('hiveKeyTopUpHint')"), '账号弹窗不得再有 Magpie 上限提示')
// 充值入口挂载在账号弹窗内（非嵌套 Modal：视图切换 + 商品/订单面板；去支付直接下单出二维码，无手动金额面板）
assert.ok(account.includes('data-testid="account-topup-open"'), 'HiveAccountDialog 应有 account-topup-open')
assert.ok(account.includes('data-testid="account-topup-pay"'), 'HiveAccountDialog 应有 account-topup-pay（商品卡片去支付按钮）')
assert.ok(account.includes('account-topup-buy-'), 'HiveAccountDialog 应有 account-topup-buy-<productId>')
assert.ok(account.includes('account-topup-order'), 'HiveAccountDialog 应有充值中订单面板')
assert.ok(account.includes('account-topup-confirm'), 'HiveAccountDialog 应有重复充值确认面板')
// 手动金额面板已按 Owner 反馈移除（Alpha 零兼容）：不得再出现 account-topup-manual / 金额输入或 manualAmountRequired 手动回退
assert.ok(!account.includes('account-topup-manual'), 'HiveAccountDialog 不应再有 account-topup-manual 手动金额面板')
assert.ok(!account.includes('ManualState') && !account.includes('openManual') && !account.includes('submitManual'), 'HiveAccountDialog 不得残留手动金额状态/函数')
assert.ok(!account.includes('extractManualRange') && !account.includes('renderManualPanel'), 'HiveAccountDialog 不得残留手动金额范围/渲染函数')
assert.ok(!account.includes('hiveRechargeManualAmount') && !account.includes('hiveRechargeAmountLabel') && !account.includes('hiveRechargeManualInvalid'), 'HiveAccountDialog 不得引用已移除的手动金额 i18n key')
assert.ok(!account.includes('styles.manualPanel'), 'HiveAuth.module.css 不得残留 manualPanel')
assert.ok(account.includes('createRechargeOrderAutoAmount'), 'HiveAccountDialog 池为空/400 时应走自动选金额编排')
assert.ok(account.includes('hiveRechargeAmountBusy'), '全部候选金额被占用时应展示可读错误文案')
// 单分类隐藏分类标签行；多分类 chat-points 显示友好名称（不暴露原始 id）
assert.ok(account.includes('shouldShowRechargeCategoryTabs(categories.length)'), '分类标签行应仅在多分类时渲染')
assert.ok(account.includes('rechargeCategoryLabel(cat.category)'), '分类标签应显示友好名称（chat-points 不裸露）')
assert.ok(!/^\s*\{cat\.category\}\s*$/m.test(account), '分类标签不得把原始 category id 直接作为文本渲染')
assert.ok(zh.includes("hiveRechargeCategoryChatPoints: '积分充值'"), 'zh 应有 chat-points 友好名')
assert.ok(en.includes("hiveRechargeCategoryChatPoints: 'Points'"), 'en 应有 chat-points 友好名')
assert.ok(account.includes('account-topup-load-more'), 'HiveAccountDialog 应有加载更多')
assert.ok(account.includes("view === 'recharge'"), 'HiveAccountDialog 应使用视图切换')
assert.equal((account.match(/<Modal/g) ?? []).length, 1, 'HiveAccountDialog 只应有一个 Modal（禁止嵌套模态）')
// P0 回归防护（hook 顺序）：HiveAccountDialog 所有 hook 调用必须在最早的 `if (!open)` 条件 return 之前
{
  const guardMatch = account.match(/if \(!open\) \{\n\s+return null/)
  assert.ok(guardMatch && typeof guardMatch.index === 'number', 'HiveAccountDialog 应有 if (!open) 早退')
  const openGuard = guardMatch.index
  const hookCall = /\buse(?:State|Effect|Callback|Memo|Ref|Id|Translate|HiveSession|RuntimeConfig|HiveAuthDialog)\s*\(/g
  let match
  let lastHook = -1
  while ((match = hookCall.exec(account)) !== null) {
    lastHook = match.index
  }
  assert.ok(lastHook >= 0, '应识别到 hook 调用')
  assert.ok(lastHook < openGuard, `hook 调用必须在条件 return 之前（最后 hook @${lastHook}，早退 @${openGuard}）`)
  // 新增界面不得再用「·」拼连
  assert.ok(!account.includes('{order.productName} ·'), '确认摘要不得用 · 拼连')
  assert.ok(!account.includes('¥{formatPriceYuan(payable)} ·'), '最近订单不得用 · 拼连')
  assert.ok(account.includes('aria-label={`${t(\'hiveRechargePay\')} ${product.name}`}'), '去支付按钮 aria-label 应带商品名')
  // 手动金额错误 aria 关联随手动面板一并移除
  assert.ok(!account.includes('aria-describedby={manual.error'), '手动金额 aria-describedby 残留应移除')
  assert.ok(!account.includes('aria-invalid={manual.error'), '手动金额 aria-invalid 残留应移除')
  // 去支付直达二维码：池为空不再打开手动面板，直接下单/自动选金额
  assert.ok(!account.includes('product.qrPoolCount === 0'), '去支付不得再按 qrPoolCount===0 切手动金额面板')
  // P1 回归防护
  assert.ok(account.includes('page.items.length >= pageLimit'), 'P1-1: 加载更多必须按本页条数推导，不用 total 当总条数')
  assert.ok(!account.includes('products.length < productsTotal'), 'P1-1: 不得用 total 当总条数')
  assert.ok(account.includes('isPending && !activeOrderExpired ? checkoutQrUrl'), 'P1-2: 只有 expiresAt 过期才打码，recycleAt 只提示')
  assert.ok(!account.includes('const activeOrderMasked = activeOrderExpired || activeOrderRecycled'), 'P1-2: 不得在 recycleAt 就整体打码')
  assert.ok(account.includes('recheckCurrentOrder'), 'P1-3: WS 状态不符应刷新当前订单')
  assert.ok(account.includes('onOpen: () =>'), 'P1-3: WS 连接/重连后应补拉当前订单')
  assert.ok(account.includes('onOpenSeq') || account.includes('actionSeqRef.current') && account.includes('openSeq'), 'P1-3: onOpen 补拉的旧值不能覆盖在途 create/cancel')
  assert.ok(account.includes('orderActiveTransition'), 'P1-1: order_active 每 tick 快照不得清掉同单确认面板（走纯函数决策）')
  assert.ok(account.includes('watchInfoRef'), 'P2-2: 观看商品≠活跃订单商品时跳过 recheck 轮询')
  assert.ok(account.includes('productsReqRef'), 'P1-4: 商品请求应有 seq 守卫')
  assert.ok(account.includes('actionSeqRef.current'), 'P1-4: 动作请求应有 seq 守卫')
  assert.ok(account.includes('err instanceof HiveApiError && err.status === 409'), 'P2-2: 取消 409 应同步刷新当前订单')
  assert.equal((account.match(/hiveRechargeOrderMayRecycled/g) ?? []).length, 1, 'P1-2: recycleAt 提示只保留一处')
}
// P2: 未使用的 i18n key 已清理；zh/en key 同步
{
  const zhKeysAfter = [...zh.matchAll(/^\s{2}([A-Za-z0-9_]+):/gm)].map((m) => m[1])
  const enKeysAfter = [...en.matchAll(/^\s{2}([A-Za-z0-9_]+):/gm)].map((m) => m[1])
  assert.deepEqual(enKeysAfter, zhKeysAfter, 'zh/en i18n key 必须同步')
  assert.ok(!zhKeysAfter.includes('hiveRechargeLoadFailed'), '未使用 key hiveRechargeLoadFailed 应清理')
  assert.ok(!zhKeysAfter.includes('hiveRechargeClose'), '未使用 key hiveRechargeClose 应清理')
  assert.ok(!zhKeysAfter.includes('hiveRechargeLead'), '旧 hiveRechargeLead 应清理')
  assert.ok(!zhKeysAfter.includes('hiveRechargeManualAmount'), '手动金额 key hiveRechargeManualAmount 应随面板移除')
  assert.ok(!zhKeysAfter.includes('hiveRechargeAmountLabel'), '手动金额 key hiveRechargeAmountLabel 应随面板移除')
  assert.ok(!zhKeysAfter.includes('hiveRechargeManualInvalid'), '手动金额 key hiveRechargeManualInvalid 应随面板移除')
  assert.ok(zhKeysAfter.includes('hiveRechargeAmountBusy'), '新增金额全占用可读错误 key')
  assert.ok(zhKeysAfter.includes('hiveRechargeCategoryChatPoints'), '新增 chat-points 友好名 key')
  assert.ok(zhKeysAfter.includes('hiveRechargeReturnSuccess') && zhKeysAfter.includes('hiveRechargeReturnRefreshed'), '保留回跳提示 key')
}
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
// 主面板叠加承载（change chat-trade-view-buyer-seller）：TradePanel 渲染在 content 内、位于 MiniAppPanel 之后；无 portal/overlay/dialog
assert.ok(app.indexOf('<MiniAppPanel />') < app.indexOf('<TradePanel />'), 'TradePanel 应在 MiniAppPanel 之后渲染于 main 内容区（不替换/不卸载小程序）')
const panelSrc = read('TradePanel.tsx')
assert.ok(panelSrc.includes('createPortal') && panelSrc.includes('document.body'), 'TradePanel 应 portal 到 document.body 顶层（P0-1：避免 <768px .frame stacking context 困住 z70）')
assert.ok(!panelSrc.includes('styles.overlay'), 'TradePanel 不应有 .overlay 遮罩')
assert.ok(!panelSrc.includes('aria-modal'), 'TradePanel 不应再有 aria-modal')
assert.ok(panelSrc.includes('role="region"'), 'TradePanel 应为 role=region')
assert.ok(panelSrc.includes('data-presentation="main-panel"'), 'TradePanel 应有 data-presentation="main-panel"')
assert.ok(panelSrc.includes('data-role={role}') && panelSrc.includes('data-tab={tab}'), 'TradePanel 应有 data-role/data-tab')
assert.ok(panelSrc.includes('trade-seller-entry') && panelSrc.includes('trade-buyer-entry'), 'TradePanel 应有卖家/买方二级入口')
assert.ok(sider.includes('data-testid="open-seller-panel"'), 'Sider 应有 open-seller-panel 商户入口')
assert.ok(sider.includes('isMerchant'), 'Sider 商户入口应由 isMerchant 判定')
assert.ok(read('ProductsTab.tsx').includes('data-products-role="buyer"') && read('ProductsTab.tsx').includes('data-products-role="seller"'), 'ProductsTab 买卖分区标记')
assert.ok(read('OrdersTab.tsx').includes('data-order-role={role}'), 'OrdersTab data-order-role 恒等于当前角色')
assert.ok(read('LedgerTab.tsx').includes('data-ledger-mode={mode}'), 'LedgerTab 过滤模式标记')
assert.ok(read('SubscriptionsTab.tsx') && read('TradePanel.tsx').includes('SubscriptionsTab'), 'SubscriptionsTab 仅卖方')
assert.ok(read('merchant.ts').includes('export const isMerchant'), 'merchant.ts 导出 isMerchant')
assert.ok(read('schemaModel.ts').includes('parseSchemaFields') && read('schemaModel.ts').includes('parseJsonToSchema'), 'schemaModel 纯函数')
assert.ok(read('SchemaEditor.tsx').includes('trade-schema-json-toggle'), 'SchemaEditor 高级 JSON 开关')
assert.ok(!read('SchemaEditor.tsx').includes('createPortal') && !read('ProductsTab.tsx').includes('createPortal'), '编辑器/商品页无自绘 portal 浮层')
const tradeCssForPortal = read('Trade.module.css')
assert.ok(tradeCssForPortal.includes('position: fixed') && tradeCssForPortal.includes('z-index: 70'), 'TradePanel 根应 body 顶层 fixed + z-index 70')
assert.ok(read('ProductsTab.tsx').includes('keyRegistered === false') && read('ProductsTab.tsx').includes('openUnlock('), '上架失败按 keyRegistered 分流验证/设置密码')
// P2-1/P2-5/P2-7 静态断言
for (const file of ['doudizhu-3d.html', 'guandan-3d.html', 'gomoku-3d.html', 'xiangqi-3d.html']) {
  const html = readFileSync(path.join(root, 'src/assets/miniapps', file), 'utf8')
  assert.ok(!html.includes('未解锁') && !html.includes('已解锁') && !html.includes('解锁密钥库'), `预设 ${file} 不应残留旧解锁文案`)
}
assert.ok(!read('TradeDialogs.tsx').includes('服务端只保存不可逆校验值'), '确认层统一新口径（P2-5）')
assert.ok(!read('LedgerTab.tsx').includes('refId：') && !read('IntentsTab.tsx').includes('订单 ref') && !read('OrdersTab.tsx').includes('支付意图'), '主界面不出现 refId/ref/支付意图 实现术语（P2-7）')
assert.ok(read('ProductsTab.tsx').includes('showBareJson') && read('ProductsTab.tsx').includes('nonObjectSchema'), '购买输入非对象 schema 默认不露裸 JSON（P2-3）')
// 交易 UI 文案：统一「验证交易密码」，不出现旧「解锁/锁定」组合
const tradeUiCode = allTradeUi.split('\n').filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*') && !line.trim().startsWith('/*')).join('\n')
assert.ok(!tradeUiCode.includes('解锁交易密码'), '交易 UI 不应出现「解锁交易密码」')
assert.ok(!tradeUiCode.includes('已解锁') && !tradeUiCode.includes('未解锁'), '交易 UI 不应出现「已解锁/未解锁」')
assert.ok(tradeUiCode.includes('验证交易密码'), '交易 UI 应使用「验证交易密码」')
assert.ok(tradeUiCode.includes('已验证 · 本次使用有效'), '已验证状态文案')
assert.ok(!/上架中 \(active\)|已下架 \(unlisted\)/.test(tradeUiCode), '主界面不应出现 active/unlisted 实现术语')
assert.ok(sider.includes('openTradePanel({ role: \'buyer\' })'), '侧栏积分与交易打开买方默认视图')
assert.ok(sider.includes('openTradePanel({ role: \'seller\' })'), '侧栏卖家中心打开卖方视图')
assert.ok(readFileSync(path.join(root, 'src/components/base/icons.tsx'), 'utf8').includes('IconStoreOutline16'), '新增 IconStoreOutline16 图标')
assert.ok(sider.includes('data-testid="open-trade-panel"'), 'Sider 应有 open-trade-panel')
assert.ok(account.includes('data-testid="account-open-trade-panel"'), 'HiveAccountDialog 应有 account-open-trade-panel')
const userMsg = readFileSync(path.join(root, 'src/components/messages/UserMessage.tsx'), 'utf8')
const noticeCard = readFileSync(path.join(root, 'src/components/messages/MiniAppNoticeCard.tsx'), 'utf8')
assert.ok(userMsg.includes('message.name'), 'UserMessage 应渲染 message.name 徽标')
assert.ok(userMsg.includes('<MiniAppNoticeCard'), 'UserMessage 应渲染小程序通知卡片')
assert.ok(noticeCard.includes('data-testid="miniapp-notice-card"'), 'MiniAppNoticeCard 应有 data-testid="miniapp-notice-card"')

rmSync(outDir, { recursive: true, force: true })


// 6. 充值行为探针（行为级，非子串）：回跳参数剥离、收银台 URL 校验、幂等下单请求形状、
//    401 清会话、回跳补刷新退避（到账后停止）。用 Node 全局最小 stub 驱动真实模块。
const assertEq = (actual, expected, label) => {
  assert.deepEqual(actual, expected, `${label}: got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`)
}
// 6a. 回跳参数剥离：只删 recharge/out_trade_no，保留其它 query/hash
{
  const calls = []
  globalThis.window = {
    location: { href: 'https://chat.fde2e.com/?recharge=return&out_trade_no=chr_abc&foo=1#frag' },
    history: { state: { k: 1 }, replaceState: (...args) => calls.push(args) },
  }
  assert.equal(hive.hasHiveRechargeReturnParams(), true, 'recharge=return 应被识别')
  hive.stripHiveRechargeReturnParams()
  assert.equal(calls.length, 1, 'strip 应调用一次 replaceState')
  assert.equal(calls[0][2], '/?foo=1#frag', 'strip 后应只保留其它 query/hash')
  globalThis.window.location.href = 'https://chat.fde2e.com/?foo=1'
  assert.equal(hive.hasHiveRechargeReturnParams(), false, '无 recharge=return 不应识别')
}
// 6b. 收银台 URL 校验：只允许 https / http loopback，拒绝 javascript/data/userinfo
{
  const allowed = ['https://pay.fde2e.com/checkout/abc', 'http://localhost:8810/checkout/x', 'http://127.0.0.1:8810/checkout/x']
  const blocked = ['javascript:alert(1)', 'data:text/html,x', 'http://pay.fde2e.com/x', 'https://user:pw@pay.fde2e.com/x', 'not a url', '']
  for (const url of allowed) assert.equal(hive.isAllowedCheckoutUrl(url), true, `应允许 ${url}`)
  for (const url of blocked) assert.equal(hive.isAllowedCheckoutUrl(url), false, `应拒绝 ${url}`)
}
// 6c. 幂等下单请求：带 Bearer 与 productId/idempotencyKey/replace 的 POST；401 清会话并抛 HiveAuthError
{
  probeSaved.globals.fetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), method: init?.method ?? 'GET', headers: init?.headers, body: init?.body })
    return new Response(JSON.stringify({
      order: {
        id: 'ord-1', productId: 'p100', productName: '100 积分', productCategory: 'chat-points',
        creditsCents: 100, priceCents: 1000, requestedCents: 1000, payableCents: 1000, tailCents: 0,
        payOrderId: 'pay-1', merchantOrderNo: 'chr_x', checkoutUrl: 'https://pay.fde2e.com/checkout/tok',
        status: 'pending', activatedAt: '2026-12-31T00:00:00Z', recycleAt: '2026-12-31T00:02:00Z',
        expiresAt: '2026-12-31T00:05:00Z', createdAt: '2026-12-31T00:00:00Z',
      },
    }), { status: 201, headers: { 'Content-Type': 'application/json' } })
  }
  // 会话令牌经 localStorage 注入后重新加载模块（模块级 store 初始化时读取）
  const mem = new Map([
    ['chat-demo:hive-token', 'tok-1'],
    ['chat-demo:hive-account', JSON.stringify({ id: 'acc-1', username: 'u', displayName: 'U' })],
  ])
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  }
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  const entry2 = path.join(root, 'scripts', '__trade-ui-probe-entry2.ts')
  writeFileSync(entry2, `export * as hive from '../src/services/hive.js'\nexport * as rechargeRefresh from '../src/services/rechargeReturnRefresh.js'\nexport * as rechargeQueue from '../src/services/rechargeQueue.js'\n`)
  buildProbe(entry2, 'probe2.cjs')
  const mod2 = requireProbe(path.join(outDir, 'probe2.cjs'))
  const hive2 = mod2.hive
  assert.equal(hive2.getHiveToken(), 'tok-1', 'probe 应读到注入的会话令牌')
  const order = await hive2.createHiveRechargeOrder(hive2.getHiveToken(), {
    productId: 'p100', idempotencyKey: 'chat-recharge-fixed-key', replace: true, amountCents: 1000,
  })
  assert.equal(order.checkoutUrl, 'https://pay.fde2e.com/checkout/tok')
  assert.equal(requests.length, 1, '下单应发一次请求')
  assert.equal(requests[0].method, 'POST')
  assert.ok(requests[0].url.endsWith('/api/chat/recharge/orders'), '下单端点应为 /api/chat/recharge/orders')
  assertEq(JSON.parse(requests[0].body), { productId: 'p100', amountCents: 1000, idempotencyKey: 'chat-recharge-fixed-key', replace: true }, '下单请求体')
  assert.equal(requests[0].headers.get('Authorization'), 'Bearer tok-1', '下单必须带 chat Bearer')
  // 401 → 清会话并抛 HiveAuthError（HiveAccountDialog 据此关闭充值弹窗）
  globalThis.fetch = async () => new Response(JSON.stringify({ code: 'E_UNAUTHENTICATED', message: '请先登录' }), { status: 401, headers: { 'Content-Type': 'application/json' } })
  // 注意：当前令牌在 store 中已为 tok-1（第一次下单成功后仍在）；直接调用 createHiveRechargeOrder('tok-1', ...)
  // 会因 hiveRequest 的 getHiveToken() !== token 分支先抛普通 HiveAuthError（name 仍是 HiveAuthError）
  let authError = null
  try {
    await hive2.createHiveRechargeOrder('tok-1', { productId: 'p100' })
  } catch (err) {
    authError = err
  }
  assert.ok(authError instanceof hive2.HiveAuthError, `401 应抛 HiveAuthError，实际 ${authError && authError.constructor?.name}`)
  assert.equal(hive2.getHiveToken(), null, '401 应清本地会话令牌')

  // 6c2. 409 冲突与 400 手动金额 details 暴露：UI 能拿到 activeOrder / min-max
  {
    mem.set('chat-demo:hive-token', 'tok-2')
    mem.set('chat-demo:hive-account', JSON.stringify({ id: 'acc-1', username: 'u', displayName: 'U' }))
    hive2.useHiveSession.setState({ token: 'tok-2', account: { id: 'acc-1', username: 'u', displayName: 'U' } })
    globalThis.fetch = async () => new Response(JSON.stringify({
      code: 'E_CONFLICT',
      message: '已有充值中订单',
      details: { activeOrder: { id: 'ord-active', productId: 'p100', productName: '100 积分', productCategory: 'chat-points', creditsCents: 100, priceCents: 1000, status: 'pending', createdAt: '2026-12-31T00:00:00Z' } },
    }), { status: 409, headers: { 'Content-Type': 'application/json' } })
    let conflictErr = null
    try {
      await hive2.createHiveRechargeOrder('tok-2', { productId: 'p100' })
    } catch (err) {
      conflictErr = err
    }
    assert.ok(conflictErr instanceof hive2.HiveApiError, '409 应抛 HiveApiError')
    assert.equal(conflictErr.status, 409)
    assert.equal(conflictErr.code, 'E_CONFLICT')
    assert.equal(conflictErr.details?.activeOrder?.id, 'ord-active', '409 details.activeOrder 应被暴露')
    globalThis.fetch = async () => new Response(JSON.stringify({
      code: 'E_VALIDATION',
      message: '需要手动金额',
      details: { manualAmountRequired: true, minPayableCents: 990, maxPayableCents: 1010 },
    }), { status: 400, headers: { 'Content-Type': 'application/json' } })
    let rangeErr = null
    try {
      await hive2.createHiveRechargeOrder('tok-2', { productId: 'p200' })
    } catch (err) {
      rangeErr = err
    }
    assert.equal(rangeErr?.details?.minPayableCents, 990, '400 details 应带 minPayableCents')
    assert.equal(rangeErr?.details?.maxPayableCents, 1010, '400 details 应带 maxPayableCents')
  }

  // 6d. 回跳补刷新：首两次未到账继续退避重刷，余额增长后停止；cancel 后不再触发
  {
    let refreshCount = 0
    let balance = 0
    const handle = mod2.rechargeRefresh.scheduleRechargeReturnRefresh({
      initialBalance: 0,
      delaysMs: [5, 5, 5, 5, 5],
      refresh: async () => {
        refreshCount += 1
        if (refreshCount === 3) {
          balance = 100
        }
      },
      readBalance: () => balance,
    })
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(refreshCount, 3, '余额增长后应停止补刷新')
    assert.equal(balance, 100)
    handle.cancel()
    // 未到账到底：用尽次数后停止
    let exhausted = 0
    const handle2 = mod2.rechargeRefresh.scheduleRechargeReturnRefresh({
      initialBalance: 0,
      delaysMs: [3, 3],
      refresh: async () => { exhausted += 1 },
      readBalance: () => 0,
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(exhausted, 2, '次数用尽后应停止（2 次）')
    handle2.cancel()
    // cancel 立即生效
    let afterCancel = 0
    const handle3 = mod2.rechargeRefresh.scheduleRechargeReturnRefresh({
      initialBalance: 0,
      delaysMs: [40, 40],
      refresh: async () => { afterCancel += 1 },
      readBalance: () => 0,
    })
    handle3.cancel()
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(afterCancel, 0, 'cancel 后不应再刷新')
    // refresh reject 时仍继续后续尝试（不留未处理拒绝、不中断退避）
    let rejectedAttempts = 0
    const handle4 = mod2.rechargeRefresh.scheduleRechargeReturnRefresh({
      initialBalance: 0,
      delaysMs: [3, 3, 3],
      refresh: async () => {
        rejectedAttempts += 1
        if (rejectedAttempts === 1) {
          throw new Error('transient')
        }
      },
      readBalance: () => 0,
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(rejectedAttempts, 3, 'refresh reject 后应继续尝试到次数用尽')
    handle4.cancel()
    // 到账回调 onCredited 仅触发一次并带新余额
    let credited = []
    const handle5 = mod2.rechargeRefresh.scheduleRechargeReturnRefresh({
      initialBalance: 50,
      delaysMs: [3, 3, 3, 3],
      refresh: async () => { balance = 250 },
      readBalance: () => balance,
      onCredited: (b) => credited.push(b),
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.deepEqual(credited, [250], 'onCredited 应在余额增长时回调一次新余额')
    handle5.cancel()
  }

  // 6e0. 到账提示文案：模板已含单位，只传原始数字（不得出现 积分 积分 / 积分 points）
{
  const zhSrc = readFileSync(path.join(root, 'src/i18n/zh.ts'), 'utf8')
  const enSrc = readFileSync(path.join(root, 'src/i18n/en.ts'), 'utf8')
  const appSrc = readFileSync(path.join(root, 'src/app/App.tsx'), 'utf8')
  const zhTpl = zhSrc.match(/hiveRechargeReturnRefreshed:\s*'([^']+)'/)[1]
  const enTpl = enSrc.match(/hiveRechargeReturnRefreshed:\s*'([^']+)'/)[1]
  const renderedZh = zhTpl.replace('{balance}', '250')
  const renderedEn = enTpl.replace('{balance}', '250')
  assert.equal(renderedZh, '积分已到账：当前 250 积分。')
  assert.equal(renderedEn, 'Points credited: you now have 250 points.')
  assert.ok(appSrc.includes("{ balance: String(balance) }"), 'App 应传原始数字（模板已带单位）')
  assert.ok(!appSrc.includes('formatBalance(balance)'), '不得再传 formatBalance（会重复单位）')
}
  // 6e. 基线存取：下单前记住余额，回跳后读取并清除
  {
    const store = new Map()
    globalThis.sessionStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    }
    hive2.rememberRechargeBaseline(120)
    assert.equal(hive2.takeRechargeBaseline(), 120, '应取回基线 120')
    assert.equal(hive2.takeRechargeBaseline(), null, '基线读取后应清除')
  }

  // 6f. 积分余额：availablePoints 直接取 balanceCents（余额=可花费积分；0 有效）
  {
    assert.equal(hive2.availablePoints({ balanceCents: 967, usedCents: 33 }), 967, '直接取 balanceCents（余额，不再减 usedCents）')
    assert.equal(hive2.availablePoints({ balanceCents: 0, usedCents: 33 }), 0, 'balanceCents=0 有效（显示 0，不当作空）')
    assert.equal(hive2.availablePoints({ balanceCents: 1000 }), 1000, '仅 balanceCents 也可用')
    // 旧字段 remainingCents 即使存在也被忽略，以余额为准
    assert.equal(hive2.availablePoints({ balanceCents: 967, usedCents: 33, remainingCents: 1000 }), 967, '忽略旧字段 remainingCents，显示余额')
    // 空/异常
    assert.equal(hive2.availablePoints(null), null, '无 key 返回 null')
    assert.equal(hive2.availablePoints({}), null, '无 balanceCents 返回 null')
  }

  // 6g. refreshHivePoints：POST /api/chat/points/refresh（Bearer）更新剩余、保留 apiKey、2s 节流、失败静默
  {
    const mem2 = new Map([
      ['chat-demo:hive-token', 'tok-r1'],
      ['chat-demo:hive-account', JSON.stringify({ id: 'acc-1', username: 'u', displayName: 'U' })],
    ])
    globalThis.localStorage = {
      getItem: (k) => (mem2.has(k) ? mem2.get(k) : null),
      setItem: (k, v) => mem2.set(k, String(v)),
      removeItem: (k) => mem2.delete(k),
    }
    const entry3 = path.join(root, 'scripts', '__trade-ui-probe-entry3.ts')
    const outDir3 = path.join(root, 'tmp', 'trade-ui-probe-build3')
    rmSync(outDir3, { recursive: true, force: true })
    mkdirSync(outDir3, { recursive: true })
    writeFileSync(entry3, `export * as hive from '../src/services/hive.js'\n`)
    const rspackConfig3 = path.join(root, 'tmp', 'trade-ui-probe3.rspack.cjs')
    writeFileSync(rspackConfig3, makeRspackConfig(entry3, 'probe3.cjs').replace(
      `path: ${JSON.stringify(outDir)}`,
      `path: ${JSON.stringify(outDir3)}`
    ))
    execFileSync(path.join(root, 'node_modules', '.bin', 'rspack'), ['build', '-c', rspackConfig3], { cwd: root, stdio: 'pipe' })
    rmSync(entry3, { force: true })
    rmSync(rspackConfig3, { force: true })
    const hive3 = requireProbe(path.join(outDir3, 'probe3.cjs')).hive
    assert.equal(hive3.getHiveToken(), 'tok-r1', 'probe3 应读到注入的会话令牌')
    // 预置已绑定 key（含内存 apiKey）
    hive3.useHiveSession.setState({
      key: { bound: true, balanceCents: 967, usedCents: 33, apiKey: 'mem-key', groupKey: 'normal', groupName: '普通组', concurrency: 4 },
    })
    const refreshRequests = []
    globalThis.fetch = async (url, init) => {
      refreshRequests.push({ url: String(url), method: init?.method ?? 'GET', auth: new Headers(init?.headers).get('authorization') })
      return new Response(JSON.stringify({
        balanceCents: 967,
        usedCents: 40,
        usageSyncedAt: '2027-01-01T00:00:00Z',
        groupKey: 'normal',
        groupName: '普通组',
        concurrency: 4,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    hive3.resetHivePointsRefreshThrottle()
    const refreshed = await hive3.refreshHivePoints()
    assert.equal(refreshRequests.length, 1, '首次刷新应发 1 次请求')
    assert.ok(refreshRequests[0].url.endsWith('/api/chat/points/refresh'), '应调 POST /api/chat/points/refresh')
    assert.equal(refreshRequests[0].method, 'POST', '刷新应走 POST')
    assert.equal(refreshRequests[0].auth, 'Bearer tok-r1', '刷新必须带 Bearer')
    assert.equal(refreshed?.usedCents, 40, '返回 points 结构含 usedCents')
    assert.equal(refreshed?.balanceCents, 967, '刷新返回余额（按 Magpie costLeft 回写；此处 mock 余额不变）')
    const keyAfter = hive3.useHiveSession.getState().key
    assert.equal(keyAfter.usedCents, 40, 'key 元数据 usedCents 更新')
    assert.equal(keyAfter.balanceCents, 967, 'key 元数据 balanceCents（余额）保留')
    assert.equal(keyAfter.apiKey, 'mem-key', '刷新必须保留内存 apiKey')
    assert.equal(keyAfter.bound, true, '刷新后仍为已绑定')
    // 2s 节流：窗口内再调不发请求
    const second = await hive3.refreshHivePoints()
    assert.equal(refreshRequests.length, 1, '2s 节流窗口内不得重复发请求')
    assert.equal(second?.usedCents, 40, '节流期内返回当前缓存值')
    assert.equal(second?.balanceCents, 967, '节流期内返回当前余额')
    // 失败静默：新令牌跳过节流（重置节流模拟过窗），500 不应抛错且保留现值
    hive3.useHiveSession.setState({ token: 'tok-r2' })
    hive3.resetHivePointsRefreshThrottle()
    globalThis.fetch = async () => new Response(JSON.stringify({ code: 'E_UPSTREAM', message: 'magpie down' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json' },
    })
    let throwErr = null
    let failedResult = 'unset'
    try {
      failedResult = await hive3.refreshHivePoints()
    } catch (err) {
      throwErr = err
    }
    assert.equal(throwErr, null, '刷新失败不得抛错（不打断对话）')
    assert.equal(failedResult, null, '刷新失败返回 null')
    const keyAfterFail = hive3.useHiveSession.getState().key
    assert.equal(keyAfterFail.balanceCents, 967, '刷新失败保留余额现值')
    assert.equal(keyAfterFail.usedCents, 40, '刷新失败保留已用现值')
    assert.equal(hive3.getHiveToken(), 'tok-r2', '刷新失败不得改动会话状态')
    // 未绑定（无 key 元数据）时不发请求、不误标 bound
    hive3.useHiveSession.setState({ key: null })
    hive3.resetHivePointsRefreshThrottle()
    const beforeUnbound = refreshRequests.length
    const unboundResult = await hive3.refreshHivePoints()
    assert.equal(unboundResult, null, '未绑定 key 元数据时不刷新')
    assert.equal(hive3.useHiveSession.getState().key, null, '未绑定不得被标成已绑定')
    // 同步积分快照到会话 Key 元数据：仅在已绑定且含余额/用量字段时生效，保留内存 apiKey；
    // balanceCents=0 有效（不得被当作缺省回退），缺省字段不覆盖现值。
    const { syncHivePointsMeta } = hive3
    assert.equal(syncHivePointsMeta(null), undefined, 'null 快照为空操作')
    hive3.useHiveSession.setState({
      key: { bound: true, balanceCents: 967, usedCents: 1, apiKey: 'mem-key', groupKey: 'normal', groupName: '普通组', concurrency: 4 },
    })
    syncHivePointsMeta({ balanceCents: 957, usedCents: 1, groupKey: 'normal', groupName: '普通组', concurrency: 4 })
    const syncedKey = hive3.useHiveSession.getState().key
    assert.equal(syncedKey.balanceCents, 957, 'sync 后 balanceCents（余额）更新')
    assert.equal(syncedKey.apiKey, 'mem-key', 'sync 必须保留内存 apiKey')
    assert.equal(syncedKey.bound, true, 'sync 后仍为已绑定')
    syncHivePointsMeta({ balanceCents: 0, usedCents: 990 })
    assert.equal(hive3.useHiveSession.getState().key.balanceCents, 0, 'balanceCents=0 应写入而非回退')
    syncHivePointsMeta({ usedCents: 995 })
    assert.equal(hive3.useHiveSession.getState().key.balanceCents, 0, '缺省 balanceCents 不覆盖现值')
    syncHivePointsMeta({})
    assert.equal(hive3.useHiveSession.getState().key.usedCents, 995, '无余额/用量字段快照为空操作')
    hive3.useHiveSession.setState({ key: null })
    syncHivePointsMeta({ balanceCents: 957, usedCents: 1 })
    assert.equal(hive3.useHiveSession.getState().key, null, '未绑定 key 时 sync 不得标成已绑定')
    // 交易 store 静态调用点：refreshTrade / refreshMe / confirmIntent 成功后同步到会话
    const tradeStoreSrc = readFileSync(path.join(root, 'src/services/trade/store.ts'), 'utf8')
    assert.ok(tradeStoreSrc.includes('syncHivePointsMeta(result.points)'), 'confirmIntent 成功后应同步积分到会话 Key 元数据（Sider 立即更新）')
    assert.equal((tradeStoreSrc.match(/syncHivePointsMeta\(me\.points\)/g) || []).length, 2, 'refreshTrade 与 refreshMe 都应同步积分到会话 Key 元数据')
    void beforeUnbound
    rmSync(outDir3, { recursive: true, force: true })
  }

  // 6h. UI 使用积分余额且不暴露「上限」概念（静态断言 + 仍保留 account-points）
  {
    const siderSrc = readFileSync(path.join(root, 'src/components/sider/Sider.tsx'), 'utf8')
    assert.ok(siderSrc.includes('availablePoints(key)'), 'Sider 积分应来自 availablePoints（余额）')
    assert.ok(!siderSrc.includes('key.balanceCents'), 'Sider 不得绕过 availablePoints 直接取字段')
    const accountSrc = readFileSync(path.join(root, 'src/components/auth/HiveAccountDialog.tsx'), 'utf8')
    assert.ok(accountSrc.includes('formatBalance(availablePoints(key) ?? 0)'), '账号弹窗首行应为积分余额')
    assert.ok(accountSrc.includes("t('hiveKeyUsed')"), '账号弹窗应展示已使用行')
    assert.ok(!accountSrc.includes("t('hiveKeyCap')"), '账号弹窗不得再有积分上限行')
    assert.ok(!accountSrc.includes('积分上限') && !accountSrc.includes('Magpie cost'), '账号弹窗不得出现上限/Magpie 文案')
    assert.ok(accountSrc.includes('data-testid="account-points"'), '保留 account-points testid')
    assert.ok(!accountSrc.includes('account-points-cap'), '不得再有 account-points-cap')
    assert.ok(accountSrc.includes('refreshHivePoints()'), '账号弹窗打开应触发 refreshHivePoints')
    const tradePanelSrc = readFileSync(path.join(root, 'src/components/trade/TradePanel.tsx'), 'utf8')
    assert.ok(tradePanelSrc.includes('availablePoints(points)'), 'TradePanel 积分 summary 应使用 availablePoints')
    assert.ok(tradePanelSrc.includes('积分余额'), 'TradePanel 标签应为积分余额')
    assert.ok(!tradePanelSrc.includes('points.balanceCents'), 'TradePanel 不得直接取字段')
    assert.ok(!tradePanelSrc.includes('积分上限') && !tradePanelSrc.includes('剩余积分'), 'TradePanel 不得出现上限/剩余文案')
    const transferSrc = readFileSync(path.join(root, 'src/components/trade/TransferTab.tsx'), 'utf8')
    assert.ok(transferSrc.includes("availablePoints(points) ?? '—'"), 'TransferTab 当前积分应显示积分余额')
    assert.ok(transferSrc.includes('积分余额'), 'TransferTab 文案应为积分余额')
    assert.ok(!transferSrc.includes('points.balanceCents'), 'TransferTab 不得直接取字段')
    const storeSrc = readFileSync(path.join(root, 'src/services/chat/store.ts'), 'utf8')
    assert.ok(storeSrc.includes('refreshHivePoints()'), '每轮对话 finally 应调用 refreshHivePoints')
    const zhSrc = readFileSync(path.join(root, 'src/i18n/zh.ts'), 'utf8')
    const enSrc = readFileSync(path.join(root, 'src/i18n/en.ts'), 'utf8')
    assert.ok(zhSrc.includes("hiveKeyBalance: '积分余额'"), 'zh hiveKeyBalance 应为积分余额')
    assert.ok(zhSrc.includes("hiveKeyUsed: '已使用'"), 'zh hiveKeyUsed 应为已使用')
    assert.ok(!zhSrc.includes('hiveKeyCap') && !zhSrc.includes('积分上限'), 'zh 不得再有 hiveKeyCap/积分上限')
    assert.ok(!zhSrc.includes('hiveKeyTopUpHint'), 'zh 不得再有 Magpie 上限提示')
    assert.ok(enSrc.includes("hiveKeyBalance: 'Points balance'"), 'en hiveKeyBalance 应为 Points balance')
    assert.ok(enSrc.includes("hiveKeyUsed: 'Used'"), 'en 应有 hiveKeyUsed')
    assert.ok(!enSrc.includes('hiveKeyCap') && !enSrc.includes('Points cap'), 'en 不得再有 hiveKeyCap/Points cap')
    assert.ok(!enSrc.includes('hiveKeyTopUpHint'), 'en 不得再有 Magpie 上限提示')
  }
}

// 清理探针产物与全局 stub（避免污染后续脚本/CI 工作区）
if ('fetch' in probeSaved.globals) globalThis.fetch = probeSaved.globals.fetch
delete globalThis.window
delete globalThis.localStorage
delete globalThis.sessionStorage
rmSync(outDir, { recursive: true, force: true })
console.log('PROBE PASS: presets 校验/注入 + UI 选择器/文案/挂载探针 + 充值行为探针全部通过；testids =', requiredTestIds.length)
