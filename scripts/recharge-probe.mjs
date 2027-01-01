/**
 * 充值队列探针（Node，无浏览器；与 trade-ui-probe.mjs 同款 rspack 打包 + Node stub）：
 *   node scripts/recharge-probe.mjs
 * 验证：
 * - queueCountdownText / formatEtaClock / tailCentsText（zh/en）；orderActiveTransition（同单确认面板保留）；
 * - rechargeAmounts 纯函数：候选金额顺序（原价 → -1..-10 → +1..+10）、范围过滤、去重；isAmountBusyError
 *   只匹配 409「该金额正在被占用或冷却中」（不误伤 activeOrder/其它 409/非 409）；extractPayableRange 只解析
 *   400 manualAmountRequired；createRechargeOrderAutoAmount 编排：池空自动带 amountCents 下单（成功返回
 *   checkoutUrl）、409 金额占用换下一候选、全部占用返回 busy-exhausted、400 manualAmountRequired 自动选金额、
 *   replace 每次尝试都带 replace、409 activeOrder 不重试、取消立即中止、每次尝试幂等键 tag 唯一；
 * - rechargeCategories：单分类隐藏标签行、chat-points 友好名称（zh/en）与其它分类回退原文；
 * - createHiveRechargeOrder 请求体（productId/amountCents/replace/idempotencyKey）、409 details.activeOrder、
 *   400 details.minPayableCents/maxPayableCents、商品分页查询与取消订单端点；
 * - checkoutQrUrl 由 checkoutUrl 推导 qr.svg；rechargeWsUrl 由 HIVE_API_ORIGIN 推导 ws/wss；
 * - WS 客户端 hello/subscribe/state 分发、ping→pong、指数退避重连、4401 不重连、token 变更重建、close() 清理。
 */
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outDir = path.join(root, 'tmp', 'recharge-probe-build')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(outDir, { recursive: true })

const entry = path.join(root, 'scripts', '__recharge-probe-entry.ts')
writeFileSync(
  entry,
  `export * as hive from '../src/services/hive.js'
export * as queue from '../src/services/rechargeQueue.js'
export * as amounts from '../src/services/rechargeAmounts.js'
export * as categories from '../src/services/rechargeCategories.js'
export * as settings from '../src/services/settings.js'
`
)
const rspackConfig = path.join(root, 'tmp', 'recharge-probe.rspack.cjs')
writeFileSync(
  rspackConfig,
  `const { DefinePlugin } = require('@rspack/core')
module.exports = {
  mode: 'development',
  target: 'node',
  entry: ${JSON.stringify(entry)},
  plugins: [
    new DefinePlugin({
      __API_ORIGIN__: JSON.stringify('https://fde2e.aiweb.xin'),
      __CHAT_CONFIG_URL__: JSON.stringify('https://hive.fde2e.com/api/chat/public-config'),
      __HIVE_API_ORIGIN__: JSON.stringify('https://hive.fde2e.com'),
    }),
  ],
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
    ],
  },
}
`
)
execFileSync(path.join(root, 'node_modules', '.bin', 'rspack'), ['build', '-c', rspackConfig], {
  cwd: root,
  stdio: 'pipe',
})
rmSync(entry, { force: true })
rmSync(rspackConfig, { force: true })

// 模块初始化前注入本地存储（locale=zh-CN 保证中文文案断言稳定）
const store = new Map([['chat-demo:locale', 'zh-CN']])
const storage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
}
globalThis.localStorage = storage
globalThis.sessionStorage = storage
globalThis.window = {
  location: { href: 'https://chat.fde2e.com/', origin: 'https://chat.fde2e.com' },
  history: { state: null, replaceState: () => {} },
}

const requireProbe = createRequire(import.meta.url)
const mod = requireProbe(path.join(outDir, 'probe.cjs'))
const { hive, queue, amounts, categories, settings } = mod

const eq = (actual, expected, label) => {
  assert.deepEqual(actual, expected, `${label}: got ${JSON.stringify(actual)} want ${JSON.stringify(expected)}`)
}
const savedFetch = globalThis.fetch

try {
  // 1. 纯函数：formatEtaClock / queueCountdownText / tailCentsText（zh/en）
  {
    settings.useSettings.setState({ locale: 'zh-CN' })
    const eta = new Date(2026, 11, 31, 12, 34, 5)
    eq(queue.formatEtaClock(eta.toISOString()), '12:34', 'formatEtaClock 本地 HH:MM')
    eq(queue.formatEtaClock('not-a-date'), '', 'formatEtaClock 非法输入返回空串')
    eq(queue.formatEtaClock(undefined), '', 'formatEtaClock 缺省返回空串')

    eq(
      queue.queueCountdownText({ phase: 'pool_busy', etaAt: eta.toISOString() }),
      '收银正忙，预计 12:34 之前给您分配订单',
      'pool_busy 文案'
    )
    eq(
      queue.queueCountdownText({ phase: 'queue_head_soon', etaSeconds: 5 }),
      '请稍等，预计 5秒 内给您分配订单',
      'queue_head_soon 文案'
    )
    eq(
      queue.queueCountdownText({ phase: 'queued', etaSeconds: 12 }),
      '请稍等，预计 12秒 内给您分配订单',
      'queued 带 etaSeconds 文案'
    )
    eq(
      queue.queueCountdownText({ phase: 'queued', position: 3 }),
      '前面还有 2 位',
      'queued position 1-based → 前面人数 = position-1'
    )
    eq(
      queue.queueCountdownText({ phase: 'queued', position: 3, etaSeconds: 60 }),
      '前面还有 2 位',
      'queued position>1 即使 >5 秒也显示前面人数'
    )
    eq(queue.queueCountdownText({ phase: 'available' }), null, 'available 无倒计时文案')
    // orderActiveTransition（P1-1 回归：每 tick order_active 快照不能清掉同单确认面板）
    {
      const pushed = { id: 'o1', productId: 'p1', activatedAt: '2026-12-31T12:00:00Z', status: 'pending' }
      const first = queue.orderActiveTransition({
        prevOrder: null,
        pushedOrder: pushed,
        confirmOrderId: null,
      })
      eq(first.changed, true, '首次 order_active 视为变化（刷新最近订单）')
      eq(first.clearConfirm, false, '无确认面板时不清')
      eq('clearManual' in first, false, '手动金额面板已移除，transition 不再返回 clearManual')
      const sameWithConfirm = queue.orderActiveTransition({
        prevOrder: pushed,
        pushedOrder: { ...pushed },
        confirmOrderId: 'o1',
      })
      eq(sameWithConfirm.changed, false, '同单每 tick 快照不算变化（不刷最近订单/不清到期计数）')
      eq(sameWithConfirm.clearConfirm, false, '同单快照保留确认面板（重复充值提示可用）')
      const diffWithConfirm = queue.orderActiveTransition({
        prevOrder: pushed,
        pushedOrder: { ...pushed, id: 'o2', activatedAt: '2026-12-31T12:01:00Z' },
        confirmOrderId: 'o1',
      })
      eq(diffWithConfirm.changed, true, '换单/激活时间变化算变化')
      eq(diffWithConfirm.clearConfirm, true, '确认面板指向的旧单与推送单不同时清')
    }
    // 本地倒计时递减（P1-5）：同一快照随本地时刻变化，不依赖服务端再次推送
    const serverNow = Date.UTC(2026, 11, 31, 12, 0, 0)
    const etaAt = new Date(serverNow + 119_000).toISOString()
    const snap = { phase: 'queued', etaAt, serverTime: new Date(serverNow).toISOString(), receivedAtMs: serverNow }
    const snapt = queue.queueCountdownText({ ...snap, nowMs: serverNow })
    assert.ok(snapt.startsWith('预计 ') && snapt.endsWith(' 之前给您分配订单'), `queued 队首 >5 秒显示本地 HH:MM，实际 ${snapt}`)
    eq(queue.queueCountdownText({ ...snap, nowMs: serverNow + 100_000 }), snapt, '剩余仍 >5 秒，HH:MM 不变')
    eq(queue.queueCountdownText({ ...snap, nowMs: serverNow + 115_000 }), '请稍等，预计 4秒 内给您分配订单', '≤5 秒切换「请稍等 N秒」')
    // pool_busy：剩余 >5 秒按 HH:MM，≤5 秒按秒
    const busy = { phase: 'pool_busy', etaAt: new Date(serverNow + 60_000).toISOString(), serverTime: new Date(serverNow).toISOString(), receivedAtMs: serverNow }
    const busyText = queue.queueCountdownText({ ...busy, nowMs: serverNow })
    assert.ok(busyText.startsWith('收银正忙，预计 ') && busyText.endsWith(' 之前给您分配订单'), `pool_busy 初始应为 HH:MM 文案，实际 ${busyText}`)
    eq(queue.queueCountdownText({ ...busy, nowMs: serverNow + 56_000 }), '请稍等，预计 4秒 内给您分配订单', 'pool_busy 本地推算 ≤5 秒改秒文案')
    // queued 无 etaSeconds 但有 etaAt/serverTime 也能本地递减
    const derived = { phase: 'queued', etaAt, serverTime: new Date(serverNow).toISOString(), receivedAtMs: serverNow }
    eq(queue.queueCountdownText({ ...derived, nowMs: serverNow + 117_000 }), '请稍等，预计 2秒 内给您分配订单', 'queued 由 etaAt-serverTime 推导并递减')

    eq(queue.tailCentsText(-1), '幸运红包 −¥0.01', 'tail<0 幸运红包')
    eq(queue.tailCentsText(1), '手续费 +¥0.01', 'tail>0 手续费')
    eq(queue.tailCentsText(0), null, 'tail=0 无说明')
    eq(queue.tailCentsText(undefined), null, 'tail 缺省无说明')

    // 英文 locale
    settings.useSettings.setState({ locale: 'en-US' })
    eq(
      queue.queueCountdownText({ phase: 'pool_busy', etaAt: eta.toISOString() }),
      'Checkout is busy; your order will be assigned before 12:34',
      'pool_busy en 文案'
    )
    eq(
      queue.queueCountdownText({ phase: 'queue_head_soon', etaSeconds: 3 }),
      'Please wait; your order will be assigned within 3s',
      'queue_head_soon en 文案'
    )
    eq(queue.tailCentsText(-1), 'Lucky red packet −¥0.01', 'tail<0 en 文案')
    eq(queue.tailCentsText(1), 'Fee +¥0.01', 'tail>0 en 文案')
    settings.useSettings.setState({ locale: 'zh-CN' })
  }

  // 1b. 自动选金额纯函数 / 重试编排 / 分类显示
  {
    // 候选金额顺序：原价 → -1..-10 → +1..+10（范围 [990, 1010] 全量）
    const product = { id: 'p100', priceCents: 1000, minPayableCents: 990, maxPayableCents: 1010, qrPoolCount: 0 }
    eq(
      amounts.rechargeAmountCandidates(product),
      [1000, 999, 998, 997, 996, 995, 994, 993, 992, 991, 990, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010],
      '候选金额顺序：原价 → -1..-10 → +1..+10'
    )
    // 范围过滤：min 只允许 -2..+2
    eq(
      amounts.rechargeAmountCandidates({ ...product, minPayableCents: 998, maxPayableCents: 1002 }),
      [1000, 999, 998, 1001, 1002],
      '候选金额按 [min,max] 过滤'
    )
    // 缺省 range → 原价 ±0.10；下界仍 ≥1（避免 0/负数金额）
    eq(
      amounts.rechargeAmountCandidates({ priceCents: 5 }),
      [5, 4, 3, 2, 1, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
      '缺省范围按原价 ±10 且金额 ≥1'
    )
    // 去重：极窄范围下不产生重复
    const dedup = amounts.rechargeAmountCandidates({ ...product, minPayableCents: 1000, maxPayableCents: 1000 })
    eq(dedup, [1000], '窄范围候选去重且只留原价')
    eq(amounts.rechargeAmountCandidates({ ...product, minPayableCents: 2000, maxPayableCents: 2001 }), [], '范围不含任何候选时返回空')

    // resolvePayableRange：override 优先；min 至少 1
    eq(amounts.resolvePayableRange(product, { minPayableCents: 0, maxPayableCents: 1001 }), { minPayableCents: 1, maxPayableCents: 1001 }, 'override 范围下界夹到 1')

    // isAmountBusyError：只认 409 + 金额占用/冷却（不误伤 activeOrder 或其它 409/非 409）
    class FakeApiError extends Error {
      constructor(message, status, details) {
        super(message)
        this.status = status
        this.details = details
      }
    }
    eq(amounts.isAmountBusyError(new FakeApiError('该金额正在被占用或冷却中，请稍后重试或换一个金额', 409)), true, '409 金额占用 → busy')
    eq(amounts.isAmountBusyError(new FakeApiError('该金额正在被占用或冷却中，请稍后重试或换一个金额', 400)), false, '非 409 不算 busy')
    eq(amounts.isAmountBusyError(new FakeApiError('已有充值中的订单', 409, { activeOrder: { id: 'o1', status: 'pending' } })), false, '409 activeOrder 不算 busy')
    eq(amounts.isAmountBusyError(new FakeApiError('The payment amount is busy; try another amount', 409)), true, '英文 amount busy 也能识别')
    eq(amounts.isAmountBusyError(new FakeApiError('参数校验失败', 409)), false, '其它 409 文案不算 busy')
    eq(amounts.isAmountBusyError(new Error('该金额正在被占用或冷却中')), false, '无 status 字段不算 busy')

    // extractPayableRange 只解析 400 manualAmountRequired
    eq(
      amounts.extractPayableRange(new FakeApiError('需要手动金额', 400, { manualAmountRequired: true, minPayableCents: 990, maxPayableCents: 1010 })),
      { minPayableCents: 990, maxPayableCents: 1010 },
      '400 manualAmountRequired → 范围'
    )
    eq(amounts.extractPayableRange(new FakeApiError('x', 400, { minPayableCents: 990, maxPayableCents: 1010 })), null, '无 manualAmountRequired 标记不算')
    eq(amounts.extractPayableRange(new FakeApiError('x', 409, { manualAmountRequired: true, minPayableCents: 990, maxPayableCents: 1010 })), null, '非 400 不算')

    // extractActiveOrder
    eq(amounts.extractActiveOrder(new FakeApiError('已有充值中的订单', 409, { activeOrder: { id: 'o1', status: 'pending' } }))?.id, 'o1', 'extractActiveOrder 取出 activeOrder')

    // createRechargeOrderAutoAmount：池空自动带 amountCents（第一次原价即成功）
    {
      const calls = []
      const res = await amounts.createRechargeOrderAutoAmount({
        product,
        tryPoolFirst: false,
        createOrder: async (attempt) => {
          calls.push(attempt)
          return { id: 'ord-1', productId: 'p100', status: 'pending', checkoutUrl: 'https://pay.fde2e.com/checkout/tok1' }
        },
      })
      eq(res.status, 'created', '池空直接下单成功')
      eq(calls, [{ amountCents: 1000, replace: false, attempt: 0 }], '首次尝试带原价 amountCents')
      eq(hive.checkoutQrUrl(res.order.checkoutUrl), 'https://pay.fde2e.com/api/public/v1/checkouts/tok1/qr.svg', '成功订单 checkoutUrl 可推导二维码')
    }

    // 池空 + 409 金额占用：换下一个候选（原价被占 → price-1 成功），幂等键 tag 每次不同
    {
      const calls = []
      const tags = []
      const busyErr = new FakeApiError('该金额正在被占用或冷却中，请稍后重试或换一个金额', 409)
      const res = await amounts.createRechargeOrderAutoAmount({
        product,
        tryPoolFirst: false,
        createOrder: async (attempt) => {
          calls.push(attempt)
          tags.push(amounts.rechargeIdempotencyTag('p100', attempt))
          if (attempt.amountCents === 1000) {
            throw busyErr
          }
          return { id: 'ord-2', productId: 'p100', status: 'pending', checkoutUrl: 'https://pay.fde2e.com/checkout/tok2' }
        },
      })
      eq(res.status, 'created', '409 金额占用后换金额成功')
      eq(res.amountCents, 999, '第一次原价被占 → 第二次用 price-1')
      eq(calls.map((c) => c.amountCents), [1000, 999], '按候选顺序重试')
      assert.equal(new Set(tags).size, tags.length, '每次候选尝试幂等键 tag 唯一（含 amountCents）')
    }

    // 池空 + 全部候选被占用：busy-exhausted（可读错误由调用方翻译）
    {
      let calls = 0
      const busyErr = new FakeApiError('该金额正在被占用或冷却中，请稍后重试或换一个金额', 409)
      const res = await amounts.createRechargeOrderAutoAmount({
        product,
        tryPoolFirst: false,
        createOrder: async () => {
          calls += 1
          throw busyErr
        },
      })
      eq(res.status, 'failed', '全部占用 → failed')
      eq(res.reason, 'busy-exhausted', '全部占用 → busy-exhausted')
      eq(calls, 21, '候选总数 21（原价 + 10 下 + 10 上）')
    }

    // 400 manualAmountRequired（池可用但服务端要求金额 / 或商品 qrPoolCount 误报）：自动按服务端 range 选金额
    {
      const calls = []
      const rangeErr = new FakeApiError('该商品未配置收款二维码，请填写支付金额', 400, {
        manualAmountRequired: true,
        minPayableCents: 990,
        maxPayableCents: 1010,
      })
      const res = await amounts.createRechargeOrderAutoAmount({
        product: { ...product, qrPoolCount: 3 },
        tryPoolFirst: true,
        createOrder: async (attempt) => {
          calls.push(attempt)
          if (calls.length === 1) {
            throw rangeErr
          }
          return { id: 'ord-3', productId: 'p100', status: 'pending', checkoutUrl: 'https://pay.fde2e.com/checkout/tok3' }
        },
      })
      eq(res.status, 'created', '400 manualAmountRequired 后自动带金额成功')
      eq(calls[0].amountCents, undefined, '先不带金额让服务端池分配')
      eq(calls[1].amountCents, 1000, '400 后自动按原价带 amountCents')
    }

    // 池可用（无 amountCents 一次成功）不额外重试
    {
      const calls = []
      const res = await amounts.createRechargeOrderAutoAmount({
        product: { ...product, qrPoolCount: 3 },
        tryPoolFirst: true,
        createOrder: async (attempt) => {
          calls.push(attempt)
          return { id: 'ord-4', productId: 'p100', status: 'queued' }
        },
      })
      eq(res.status, 'created', '池可用一次成功')
      eq(calls, [{ amountCents: undefined, replace: false, attempt: 0 }], '池可用不带 amountCents')
    }

    // replace 路径：每次候选尝试都带 replace（后端先校验后取消，唯一成功那次才取消旧单）
    {
      const calls = []
      const busyErr = new FakeApiError('该金额正在被占用或冷却中，请稍后重试或换一个金额', 409)
      const res = await amounts.createRechargeOrderAutoAmount({
        product,
        replace: true,
        tryPoolFirst: false,
        createOrder: async (attempt) => {
          calls.push(attempt)
          if (attempt.amountCents === 1000) {
            throw busyErr
          }
          return { id: 'ord-5', productId: 'p100', status: 'pending', checkoutUrl: 'https://pay.fde2e.com/checkout/tok5' }
        },
      })
      eq(res.status, 'created', 'replace 池空换金额成功')
      eq(calls.map((c) => c.replace), [true, true], 'replace 每次候选尝试都带 replace')
      eq(calls.map((c) => c.amountCents), [1000, 999], 'replace 按候选顺序')
    }

    // 409 activeOrder 不重试，直接返回 active-order（UI 展示确认面板）
    {
      let calls = 0
      const activeErr = new FakeApiError('已有充值中的订单', 409, {
        activeOrder: { id: 'ord-active', productId: 'p100', status: 'pending' },
      })
      const res = await amounts.createRechargeOrderAutoAmount({
        product,
        tryPoolFirst: false,
        createOrder: async () => {
          calls += 1
          throw activeErr
        },
      })
      eq(res.status, 'active-order', '409 activeOrder → active-order')
      eq(res.order.id, 'ord-active', '返回 activeOrder')
      eq(calls, 1, 'activeOrder 不重试')
    }

    // 其它错误立即失败（不换金额）
    {
      let calls = 0
      const res = await amounts.createRechargeOrderAutoAmount({
        product,
        tryPoolFirst: false,
        createOrder: async () => {
          calls += 1
          throw new FakeApiError('服务器繁忙', 500)
        },
      })
      eq(res.status, 'failed', '其它错误 → failed')
      eq(res.reason, 'error', '其它错误 reason=error')
      eq(calls, 1, '其它错误不重试')
    }

    // 取消（seq 变更）立即中止，不再发下一次尝试
    {
      let calls = 0
      let cancelled = false
      const busyErr = new FakeApiError('该金额正在被占用或冷却中，请稍后重试或换一个金额', 409)
      const res = await amounts.createRechargeOrderAutoAmount({
        product,
        tryPoolFirst: false,
        isCancelled: () => cancelled,
        createOrder: async () => {
          calls += 1
          cancelled = true
          throw busyErr
        },
      })
      eq(res.status, 'cancelled', '取消后返回 cancelled')
      eq(calls, 1, '取消后不再重试候选')
    }

    // rechargeCategories：单分类隐藏标签行；chat-points 友好名称（zh/en），其它分类回退原文
    eq(categories.shouldShowRechargeCategoryTabs(0), false, '0 分类不渲染标签行')
    eq(categories.shouldShowRechargeCategoryTabs(1), false, '单分类隐藏标签行（不暴露 chat-points）')
    eq(categories.shouldShowRechargeCategoryTabs(2), true, '多分类渲染标签行')
    settings.useSettings.setState({ locale: 'zh-CN' })
    eq(categories.rechargeCategoryLabel('chat-points'), '积分充值', 'zh chat-points 友好名')
    eq(categories.rechargeCategoryLabel('other-pack'), 'other-pack', '未知分类回退原文')
    settings.useSettings.setState({ locale: 'en-US' })
    eq(categories.rechargeCategoryLabel('chat-points'), 'Points', 'en chat-points 友好名')
    settings.useSettings.setState({ locale: 'zh-CN' })
  }

  // 2. checkoutQrUrl / rechargeWsUrl
  {
    eq(
      hive.checkoutQrUrl('https://pay.fde2e.com/checkout/tok_abc'),
      'https://pay.fde2e.com/api/public/v1/checkouts/tok_abc/qr.svg',
      'checkoutQrUrl 由 checkoutUrl 推导'
    )
    eq(hive.checkoutQrUrl('https://pay.fde2e.com/checkout/tok_x/'), 'https://pay.fde2e.com/api/public/v1/checkouts/tok_x/qr.svg', 'checkoutQrUrl 容忍尾斜杠')
    eq(hive.checkoutQrUrl('https://pay.fde2e.com/other/tok_abc'), null, '非 checkout 路径应拒绝')
    eq(hive.checkoutQrUrl('javascript:alert(1)/checkout/x'), null, '非 http(s) 应拒绝')
    eq(hive.checkoutQrUrl('https://user:pw@pay.fde2e.com/checkout/tok'), null, '带 userinfo 应拒绝')
    eq(hive.checkoutQrUrl(null), null, 'null 返回 null')
    eq(hive.rechargeWsUrl(), 'wss://hive.fde2e.com/api/chat/recharge/ws', 'https origin → wss')
  }

  // 3. API 请求形状：商品分类/分页/下单/当前/列表/取消
  {
    hive.useHiveSession.setState({ token: 'tok-api' })
    const requests = []
    globalThis.fetch = async (url, init) => {
      requests.push({ url: String(url), method: init?.method ?? 'GET', headers: init?.headers, body: init?.body })
      const pathname = new URL(String(url)).pathname
      let payload = {}
      if (pathname === '/api/chat/products/categories') {
        payload = { categories: [{ category: 'chat-points', count: 2 }] }
      } else if (pathname === '/api/chat/products') {
        payload = { items: [{ id: 'p100', category: 'chat-points', name: '100 积分', description: '', priceCents: 1000, minPayableCents: 990, maxPayableCents: 1010, qrPoolCount: 1, qrPoolAvailable: 1, sortOrder: 1 }], total: 1, limit: 10, offset: 0 }
      } else if (pathname === '/api/chat/recharge/orders/current') {
        payload = {}
      } else if (pathname === '/api/chat/recharge/orders' && (init?.method ?? 'GET') === 'GET') {
        payload = { items: [] }
      } else if (pathname.endsWith('/cancel')) {
        payload = { order: { id: 'ord-1', status: 'cancelled' } }
      } else {
        payload = { order: { id: 'ord-1', productId: 'p100', status: 'pending', payableCents: 1000 } }
      }
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    await hive.fetchHiveProductCategories('tok-api')
    const page = await hive.fetchHiveProducts('tok-api', { category: 'chat-points', limit: 10, offset: 20 })
    eq(page.items.length, 1, '商品列表 items 解析')
    await hive.fetchHiveCurrentRechargeOrder('tok-api')
    await hive.fetchHiveRechargeOrders('tok-api', 20)
    await hive.cancelHiveRechargeOrder('tok-api', 'ord-1')
    eq(requests[0].url, 'https://hive.fde2e.com/api/chat/products/categories', '分类端点')
    eq(requests[0].headers.get('Authorization'), 'Bearer tok-api', '分类请求带 Bearer')
    eq(requests[1].url, 'https://hive.fde2e.com/api/chat/products?category=chat-points&limit=10&offset=20', '商品分页 query')
    eq(requests[2].url, 'https://hive.fde2e.com/api/chat/recharge/orders/current', '当前订单端点')
    eq(requests[3].url, 'https://hive.fde2e.com/api/chat/recharge/orders?limit=20', '订单列表端点')
    eq(requests[4].method, 'POST', '取消订单应为 POST')
    eq(requests[4].url, 'https://hive.fde2e.com/api/chat/recharge/orders/ord-1/cancel', '取消订单端点')
  }

  // 4. createHiveRechargeOrder 请求体 + 409 details.activeOrder + 400 手动金额 details
  {
    const requests = []
    globalThis.fetch = async (url, init) => {
      requests.push({ url: String(url), method: init?.method ?? 'GET', headers: init?.headers, body: init?.body })
      return new Response(JSON.stringify({ order: { id: 'ord-2', status: 'queued' } }), { status: 201, headers: { 'Content-Type': 'application/json' } })
    }
    await hive.createHiveRechargeOrder('tok-api', { productId: 'p200', amountCents: 990, idempotencyKey: 'k1', replace: true })
    await hive.createHiveRechargeOrder('tok-api', { productId: 'p200' })
    eq(JSON.parse(requests[0].body), { productId: 'p200', amountCents: 990, idempotencyKey: 'k1', replace: true }, '下单请求体带 amountCents/replace')
    eq(JSON.parse(requests[1].body), { productId: 'p200' }, '缺省字段不发送')
    eq(requests[0].headers.get('Authorization'), 'Bearer tok-api', '下单带 Bearer')

    globalThis.fetch = async () => new Response(JSON.stringify({
      code: 'E_CONFLICT',
      message: '已有充值中订单',
      details: { activeOrder: { id: 'ord-active', productId: 'p100', productName: '100 积分', productCategory: 'chat-points', creditsCents: 100, priceCents: 1000, status: 'pending', checkoutUrl: 'https://pay.fde2e.com/checkout/tok', createdAt: '2026-12-31T00:00:00Z' } },
    }), { status: 409, headers: { 'Content-Type': 'application/json' } })
    let conflictErr = null
    try {
      await hive.createHiveRechargeOrder('tok-api', { productId: 'p100' })
    } catch (err) {
      conflictErr = err
    }
    assert.ok(conflictErr instanceof hive.HiveApiError, '409 应抛 HiveApiError')
    eq(conflictErr.status, 409, '409 状态')
    eq(conflictErr.code, 'E_CONFLICT', '409 code')
    eq(conflictErr.details?.activeOrder?.id, 'ord-active', '409 details.activeOrder 暴露')
    eq(conflictErr.details?.activeOrder?.checkoutUrl, 'https://pay.fde2e.com/checkout/tok', 'activeOrder.checkoutUrl 暴露')

    globalThis.fetch = async () => new Response(JSON.stringify({
      code: 'E_VALIDATION',
      message: '需要手动金额',
      details: { manualAmountRequired: true, minPayableCents: 990, maxPayableCents: 1010 },
    }), { status: 400, headers: { 'Content-Type': 'application/json' } })
    let rangeErr = null
    try {
      await hive.createHiveRechargeOrder('tok-api', { productId: 'p200' })
    } catch (err) {
      rangeErr = err
    }
    eq(rangeErr?.details?.manualAmountRequired, true, '400 details.manualAmountRequired')
    eq(rangeErr?.details?.minPayableCents, 990, '400 details.minPayableCents')
    eq(rangeErr?.details?.maxPayableCents, 1010, '400 details.maxPayableCents')
  }
  globalThis.fetch = savedFetch

  // 5. WS 客户端：hello/subscribe/state、ping→pong、4401 不重连、指数退避、token 变更重建、close 清理
  {
    const sockets = []
    class MockWebSocket {
      constructor(url) {
        this.url = url
        this.readyState = 1
        this.sent = []
        this.closed = false
        this.onopen = null
        this.onmessage = null
        this.onclose = null
        this.onerror = null
        this.createdAt = Date.now()
        sockets.push(this)
      }
      send(data) {
        this.sent.push(JSON.parse(data))
      }
      close(code, reason) {
        this.closed = true
        this.closeCode = code
        this.closeReason = reason
        if (this.onclose && code !== 1000) {
          this.onclose({ code: code ?? 1006, reason: reason ?? '' })
        }
      }
      serverOpen() {
        this.onopen?.({})
      }
      serverMessage(payload) {
        this.onmessage?.({ data: JSON.stringify(payload) })
      }
      serverClose(code = 1006, reason = '') {
        this.onclose?.({ code, reason })
      }
    }
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    const waitUntil = async (predicate, timeoutMs) => {
      const start = Date.now()
      while (!predicate() && Date.now() - start < timeoutMs) {
        await wait(5)
      }
    }

    // 5a. 基本流程 + 4401 不重连 + close()
    {
      const states = []
      const closes = []
      let opened = 0
      const client = queue.createRechargeQueueClient({
        token: 'tok-ws-1',
        url: 'wss://hive.fde2e.com/api/chat/recharge/ws',
        WebSocketImpl: MockWebSocket,
        onState: (s) => states.push(s),
        onClose: (info) => closes.push(info),
        onOpen: () => { opened += 1 },
        baseDelayMs: 10,
        maxDelayMs: 40,
      })
      client.subscribe('p100')
      eq(sockets.length, 1, 'subscribe 应建一条连接')
      eq(sockets[0].url, 'wss://hive.fde2e.com/api/chat/recharge/ws', 'WS 地址')
      eq(opened, 0, 'open 前不回调 onOpen')
      sockets[0].serverOpen()
      eq(opened, 1, 'open 后回调一次 onOpen（用于补拉快照）')
      eq(sockets[0].sent, [
        { type: 'hello', token: 'tok-ws-1' },
        { type: 'subscribe', productId: 'p100' },
      ], '首帧 hello 后 subscribe')
      sockets[0].serverMessage({ type: 'recharge.state', productId: 'p100', phase: 'pool_busy', etaAt: '2026-12-31T04:34:00Z' })
      eq(states.length, 1, 'recharge.state 应分发到 onState')
      eq(states[0].phase, 'pool_busy', '状态 phase')
      sockets[0].serverMessage({ type: 'ping' })
      eq(sockets[0].sent[2], { type: 'pong' }, 'ping 应答 pong')
      // 其它消息/非法 JSON 不崩
      sockets[0].onmessage({ data: 'not json' })
      sockets[0].serverMessage({ type: 'unknown' })
      eq(states.length, 1, '非 recharge.state 不分发')

      // 4401：不重连
      sockets[0].serverClose(4401, 'unauthorized')
      eq(closes.length, 1, '4401 应触发 onClose')
      eq(closes[0].fatal, true, '4401 fatal=true')
      await wait(60)
      eq(sockets.length, 1, '4401 后不得重连')
      client.close()
      client.close() // 幂等
    }

    // 5b. 指数退避重连（失败两次后成功，重连间隔递增）
    {
      sockets.length = 0
      const closes = []
      const client = queue.createRechargeQueueClient({
        token: 'tok-ws-2',
        url: 'wss://hive.fde2e.com/api/chat/recharge/ws',
        WebSocketImpl: MockWebSocket,
        onState: () => {},
        onClose: (info) => closes.push(info),
        baseDelayMs: 50,
        maxDelayMs: 400,
      })
      client.subscribe('p200')
      eq(sockets.length, 1, '初始连接')
      sockets[0].serverOpen()
      const t0 = Date.now()
      sockets[0].serverClose(1006, 'network') // 第一次断开 → 约 50ms 后重连
      await waitUntil(() => sockets.length >= 2, 800)
      eq(sockets.length, 2, '断开后应重连（第 2 次连接）')
      const gap1 = sockets[1].createdAt - t0
      await wait(80)
      eq(sockets.length, 2, '二次退避（约 100ms）期间尚未重连')
      const t1 = Date.now()
      sockets[1].serverClose(1006, 'network')
      await waitUntil(() => sockets.length >= 3, 1500)
      eq(sockets.length, 3, '退避后应重连（第 3 次连接）')
      const gap2 = sockets[2].createdAt - t1
      assert.ok(gap1 >= 40, `首次退避应约 50ms，实际 ${gap1}`)
      // 二次退避名义 100ms：留出事件循环抖动余量仍能区分于首次 50ms（不比较两次实测值以免负载抖动）
      assert.ok(gap2 >= 80, `二次退避应约 100ms（指数退避），实际 ${gap2}`)
      // 连上并 open 后重置退避
      sockets[2].serverOpen()
      eq(sockets[2].sent.map((m) => m.type), ['hello', 'subscribe'], '重连后重新 hello+subscribe')
      sockets[2].serverClose(1006, 'again')
      await waitUntil(() => sockets.length >= 4, 800)
      eq(sockets.length, 4, 'open 后退避重置为 baseDelay')
      const gap3 = sockets[3].createdAt - sockets[2].createdAt
      assert.ok(gap3 >= 40 && gap3 < 100, `open 后退避应重置为 baseDelay（约 50ms），实际 ${gap3}`)
      client.close()
      await wait(250)
      eq(sockets.length, 4, 'close 后不再重连')
      assert.equal(sockets[3].closed, true, 'close() 应关闭底层 socket')
      eq(closes.length, 3, 'close() 主动 teardown 不应再回调 onClose')
    }

    // 5c. token 变更重建（动态 getToken + setToken）
    {
      sockets.length = 0
      let token = 'tok-a'
      const client = queue.createRechargeQueueClient({
        getToken: () => token,
        url: 'wss://hive.fde2e.com/api/chat/recharge/ws',
        WebSocketImpl: MockWebSocket,
        onState: () => {},
        baseDelayMs: 5,
        maxDelayMs: 10,
      })
      client.subscribe('p300')
      sockets[0].serverOpen()
      eq(sockets[0].sent[0], { type: 'hello', token: 'tok-a' }, '首次 hello 用 tok-a')
      token = 'tok-b'
      client.setToken('tok-b')
      eq(sockets.length, 2, 'token 变更应重建连接')
      assert.equal(sockets[0].closed, true, '旧连接应被关闭')
      sockets[1].serverOpen()
      eq(sockets[1].sent, [
        { type: 'hello', token: 'tok-b' },
        { type: 'subscribe', productId: 'p300' },
      ], '新连接用新 token 重新 hello+subscribe')
      // 空 token 断开
      client.setToken(null)
      assert.equal(sockets[1].closed, true, '空 token 应断开')
      await wait(20)
      eq(sockets.length, 2, '空 token 不重连')
      client.close()
    }

    // 5d. 会话 store token 变化自动重建（未传 getToken）
    {
      sockets.length = 0
      hive.useHiveSession.setState({ token: 'tok-session-1' })
      const client = queue.createRechargeQueueClient({
        url: 'wss://hive.fde2e.com/api/chat/recharge/ws',
        WebSocketImpl: MockWebSocket,
        onState: () => {},
        baseDelayMs: 5,
        maxDelayMs: 10,
      })
      client.subscribe('p400')
      eq(sockets.length, 1, '按会话 token 建立连接')
      sockets[0].serverOpen()
      eq(sockets[0].sent[0], { type: 'hello', token: 'tok-session-1' }, '首次 hello 用会话 token')
      hive.useHiveSession.setState({ token: 'tok-session-2' })
      eq(sockets.length, 2, '会话 token 变更应重建连接')
      sockets[1].serverOpen()
      eq(sockets[1].sent[0], { type: 'hello', token: 'tok-session-2' }, '重建后用新会话 token')
      // 取消订阅断开
      client.subscribe(null)
      assert.equal(sockets[1].closed, true, 'subscribe(null) 应关闭连接')
      eq(client.subscribedProductId(), null, '取消订阅后 productId 为 null')
      client.close()
    }

    // 5e. 顺序消息处理不依赖网络：onopen 前未连上不发送、不抛错
    {
      sockets.length = 0
      const client = queue.createRechargeQueueClient({
        token: 'tok-ws-x',
        url: 'wss://hive.fde2e.com/api/chat/recharge/ws',
        WebSocketImpl: MockWebSocket,
        onState: () => {},
        baseDelayMs: 5,
        maxDelayMs: 10,
      })
      client.subscribe('p500')
      client.subscribe('p500') // 幂等
      eq(sockets.length, 1, '同商品重复 subscribe 幂等')
      eq(sockets[0].sent.length, 0, '未 open 前不发送任何帧')
      client.subscribe('p501')
      eq(sockets.length, 2, '切换商品应重建连接')
      assert.equal(sockets[0].closed, true, '切换商品关闭旧连接')
      client.close()
    }
  }

  console.log('RECHARGE PROBE PASS: 倒计时/尾差文案 + 自动选金额候选/重试 + 分类显示 + 下单/409/400 details + checkoutQrUrl/rechargeWsUrl + WS 客户端全部通过')
} finally {
  globalThis.fetch = savedFetch
  delete globalThis.localStorage
  delete globalThis.sessionStorage
  delete globalThis.window
  rmSync(outDir, { recursive: true, force: true })
}
