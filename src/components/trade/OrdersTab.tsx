import { useEffect, useMemo, useRef, useState } from 'react'
import {
  cancelLocalOrder,
  cancelIntent,
  decryptOrderInput,
  resendOrderPaid,
  reverifyPendingPayments,
  deliverOrder,
  getOrder,
  getProduct,
  readOrderDelivery,
  refreshOrders,
  tradeErrorMessage,
  useTradeStore,
  type TradeOrderDTO,
} from '../../services/trade/store.js'
import { Button } from '../base/Button.js'
import { showToast } from '../base/toastState.js'
import {
  formatPoints,
  formatTime,
  orderCounterparty,
  orderStatusLabel,
  parseInputSchema,
  type SchemaField,
} from './tradeFormat.js'
import {
  createDeliverEditorState,
  defaultDeliverPayload,
  resolveDeliverSubmit,
  switchDeliverToJson,
  switchDeliverToVisual,
  type DeliverEditorState,
} from './orderDataModel.js'
import { OrderDataView } from './OrderDataView.js'
import { OrderDataEditor } from './OrderDataEditor.js'
import { setDecryptedInput, setDeliveryResult, useTradeUiState } from './tradeUiState.js'
import styles from './Trade.module.css'

type OrderRole = 'buyer' | 'seller'

type OrderPanelProps = {
  order: TradeOrderDTO
  meId: string | null
  role: OrderRole
  schemaFields: SchemaField[] | null
}

const OrderCard = ({ order, meId, role, schemaFields }: OrderPanelProps) => {
  const isBuyer = role === 'buyer'
  const isSeller = role === 'seller'
  const decryptedInput = useTradeUiState((state) => state.decryptedInput)
  const delivery = useTradeUiState((state) => state.delivery)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [deliverState, setDeliverState] = useState<DeliverEditorState>(() =>
    createDeliverEditorState(defaultDeliverPayload(null), schemaFields)
  )
  const deliverTouchedRef = useRef(false)
  const lastDecryptedRef = useRef<unknown>(null)
  const deliverStateRef = useRef(deliverState)
  deliverStateRef.current = deliverState

  const decrypted = decryptedInput?.orderId === order.id ? decryptedInput.data : null
  const delivered =
    delivery?.orderId === order.id
      ? delivery.data
      : order.deliveryData !== undefined && order.deliveryData !== null
        ? order.deliveryData
        : null

  // 解密结果到达（或变化）时，若卖家尚未手动修改发货内容则按默认规则重建（数值对 → {result,a,b}）；
  // 仅切换「高级：JSON」视图不算手动编辑：重建时保留当前编辑模式（visual/json）。
  useEffect(() => {
    if (lastDecryptedRef.current === decrypted) {
      return
    }
    lastDecryptedRef.current = decrypted
    if (!deliverTouchedRef.current) {
      const next = createDeliverEditorState(defaultDeliverPayload(decrypted), schemaFields)
      setDeliverState(
        deliverStateRef.current.mode === 'json' ? switchDeliverToJson(next) : next
      )
    }
  }, [decrypted, schemaFields])

  const updateDeliverState = (next: DeliverEditorState) => {
    deliverTouchedRef.current = true
    // 字段编辑后清除卡片级陈旧错误（如上次发货被阻止的提示）
    setError(null)
    setDeliverState(next)
  }

  /** 切换可视化/JSON 视图：只切模式，不置「已手动编辑」标记（解密结果到达仍按默认 payload 重建） */
  const toggleDeliverMode = () => {
    setDeliverState((state) =>
      state.mode === 'visual'
        ? switchDeliverToJson(state)
        : switchDeliverToVisual(state, schemaFields)
    )
  }

  const run = async (key: string, action: () => Promise<void>) => {
    if (busy) {
      return
    }
    setBusy(key)
    setError(null)
    try {
      await action()
    } catch (err) {
      setError(tradeErrorMessage(err, '操作失败，请重试'))
    } finally {
      setBusy(null)
    }
  }

  const onCancelOrder = async () => {
    let intentId = order.refIntentId
    if (!intentId) {
      // 从 intents 里找关联订单的 pending 意图
      const state = useTradeStore.getState()
      const found = state.intents.find(
        (item) => item.status === 'pending' && item.refId === order.id && item.fromAccountId === meId
      )
      intentId = found?.id ?? null
    }
    if (intentId) {
      const result = await cancelIntent(intentId)
      if (result.ok) {
        await refreshOrders()
        return
      }
      // 意图可能已过期/已失效：退回本地取消订单（仅 pending_payment 可取消）
    }
    const localResult = await cancelLocalOrder(order.id)
    if (!localResult.ok) {
      setError(localResult.error ?? '取消订单失败，请重试')
      return
    }
    showToast('订单已取消')
    await refreshOrders()
  }

  const onResendPaid = async () => {
    const result = await resendOrderPaid(order.id)
    if (!result.ok) {
      setError(result.error ?? '重发失败')
      return
    }
    showToast('已重发付款通知')
  }

  const onReverifyPaid = async () => {
    const result = await reverifyPendingPayments()
    if (result.verified > 0) {
      showToast('付款核验通过')
    } else if (result.unavailable > 0) {
      showToast('账本暂不可用，请稍后重试')
    } else {
      showToast('未找到匹配的付款记录')
    }
    await refreshOrders()
  }

  const onDecrypt = async () => {
    const fresh = (await getOrder(order.id)) ?? order
    const result = await decryptOrderInput(fresh)
    if (!result.ok) {
      if (result.locked) {
        showToast('已打开验证对话框，输入交易密码后自动解密')
      } else {
        setError(result.error)
      }
      return
    }
    setDecryptedInput({ orderId: fresh.id, data: result.data })
  }

  const onDeliver = async () => {
    if (order.status !== 'paid' && order.status !== 'delivered') {
      setError('当前订单状态不允许发货')
      return
    }
    const resolved = resolveDeliverSubmit(deliverState)
    if (!resolved.ok) {
      if (deliverState.mode === 'json') {
        // 错误显示在编辑器内（role=alert），不重复回写卡片级错误
        setDeliverState((state) => ({ ...state, error: state.error ?? resolved.error }))
        return
      }
      setError(resolved.error)
      return
    }
    const fresh = (await getOrder(order.id)) ?? order
    const result = await deliverOrder(fresh, resolved.payload)
    if (!result.ok) {
      if (result.locked) {
        showToast('已打开验证对话框，输入交易密码后请再次点击发货')
      } else {
        setError(result.error)
      }
      return
    }
    // 离线：已加密保存并记入 outbox，重连/刷新后自动重发；文案明示也可手动重新发货
    showToast(result.offline ? result.message ?? '买家不在线，已保存发货内容，稍后自动重发' : '发货成功')
    await refreshOrders()
  }

  const onReadDelivery = async () => {
    const result = await readOrderDelivery(order.id)
    if (!result.ok) {
      if (result.locked) {
        showToast('已打开验证对话框，输入交易密码后自动读取交付结果')
      } else {
        setError(result.error)
      }
      return
    }
    setDeliveryResult({ orderId: order.id, data: result.data })
    await refreshOrders()
  }

  return (
    <div
      className={styles.item}
      data-testid="trade-order-item"
      data-order-id={order.id}
      data-order-status={order.status}
      data-order-role={role}
    >
      <div className={styles.itemHeader}>
        <span className={styles.itemTitle}>{order.productName}</span>
        <span
          className={`${styles.badge}${
            order.status === 'delivered' || order.status === 'completed'
              ? ` ${styles.badgeSuccess}`
              : order.status === 'paid'
                ? ` ${styles.badgeOnline}`
                : ''
          }`}
          data-testid="trade-order-status"
        >
          {orderStatusLabel(order.status)}
        </span>
        <span className={styles.badge}>{isBuyer ? '我买的' : '我卖的'}</span>
      </div>
      <div className={styles.itemHeader}>
        <span className={styles.amount}>{formatPoints(order.priceCents)}</span>
        <span className={styles.itemMeta}>{formatTime(order.createdAt)}</span>
      </div>
      <span className={styles.itemBody}>{orderCounterparty(order, meId)}</span>
      <span className={styles.itemMeta}>
        订单 ID：{order.id} · 商品 ID：{order.productId}
        {order.refIntentId ? ` · 关联交易：${order.refIntentId}` : ''}
      </span>

      {isBuyer ? (
        <div className={styles.itemActions}>
          {order.status === 'pending_payment' ? (
            <Button
              size="s"
              variant="outlined"
              data-testid="trade-order-cancel"
              disabled={busy === 'cancel'}
              onClick={() => void run('cancel', onCancelOrder)}
            >
              {busy === 'cancel' ? '取消中…' : '取消'}
            </Button>
          ) : null}
          {order.status === 'paid' || order.status === 'delivered' || order.status === 'completed' ? (
            <Button
              size="s"
              data-testid="trade-order-read-delivery"
              disabled={busy === 'read'}
              onClick={() => void run('read', onReadDelivery)}
            >
              {busy === 'read' ? '读取中…' : '查看发货结果'}
            </Button>
          ) : null}
          {order.status === 'paid' ? (
            <Button
              size="s"
              variant="outlined"
              data-testid="trade-order-resend-paid"
              disabled={busy === 'resend'}
              onClick={() => void run('resend', onResendPaid)}
            >
              {busy === 'resend' ? '重发中…' : '重发付款通知'}
            </Button>
          ) : null}
        </div>
      ) : null}

      {isSeller ? (
        <>
          {order.status === 'pending_payment' ? (
            <>
              <span className={styles.itemMeta}>
                {order.paidVerifyPending ? '待核验付款（账本暂不可用，核实前不可发货）' : '等待买家支付'}
              </span>
              {order.paidVerifyPending ? (
                <div className={styles.itemActions}>
                  <Button
                    size="s"
                    variant="outlined"
                    data-testid="trade-order-reverify-paid"
                    disabled={busy === 'reverify'}
                    onClick={() => void run('reverify', onReverifyPaid)}
                  >
                    {busy === 'reverify' ? '核验中…' : '重新核验付款'}
                  </Button>
                </div>
              ) : null}
            </>
          ) : null}
          {order.status === 'paid' || order.status === 'delivered' ? (
            <>
              <div className={styles.itemActions}>
                <Button
                  size="s"
                  variant="outlined"
                  data-testid="trade-order-decrypt"
                  disabled={busy === 'decrypt'}
                  onClick={() => void run('decrypt', onDecrypt)}
                >
                  {busy === 'decrypt' ? '解密中…' : decrypted ? '重新解密买家输入' : '解密买家输入'}
                </Button>
              </div>
              <OrderDataEditor
                state={deliverState}
                onChange={updateDeliverState}
                onToggleMode={toggleDeliverMode}
                schemaFields={schemaFields}
              />
              {order.status === 'paid' || order.status === 'delivered' ? (
                <div className={styles.itemActions}>
                  <Button
                    size="s"
                    data-testid="trade-order-deliver"
                    disabled={busy === 'deliver'}
                    onClick={() => void run('deliver', onDeliver)}
                  >
                    {busy === 'deliver' ? '发货中…' : order.status === 'delivered' ? '重新发货' : '发货'}
                  </Button>
                </div>
              ) : null}
            </>
          ) : null}
        </>
      ) : null}

      {error ? (
        <p className={styles.error} role="alert" data-testid="trade-order-error">
          {error}
        </p>
      ) : null}

      {decrypted !== null ? (
        <OrderDataView
          data={decrypted}
          testId="trade-order-input-result"
          schemaFields={schemaFields}
          title="买家输入"
        />
      ) : null}

      {delivered !== null ? (
        <OrderDataView
          data={delivered}
          testId="trade-order-delivery-result"
          schemaFields={schemaFields}
          title="发货结果"
        />
      ) : null}
    </div>
  )
}

export const OrdersTab = ({ role = 'buyer' }: { role?: OrderRole }) => {
  const account = useTradeStore((state) => state.account)
  const orders = useTradeStore((state) => state.orders)
  const loading = useTradeStore((state) => state.loading)
  const products = useTradeStore((state) => state.products)
  const marketProducts = useTradeStore((state) => state.marketProducts)

  // 打开订单 Tab 时拉取最新订单状态（买家可能在别处已收到卖家发货 -> delivered）
  useEffect(() => {
    void refreshOrders(role)
  }, [role])

  // 商品输入字段定义（用于买家输入/发货结果的字段标签映射）
  const schemaByProductId = useMemo(() => {
    const map = new Map<string, SchemaField[] | null>()
    for (const product of [...marketProducts, ...products]) {
      if (!map.has(product.id)) {
        map.set(product.id, parseInputSchema(product.inputSchema))
      }
    }
    return map
  }, [products, marketProducts])

  // 本地市场浏览结果不持久化（刷新后缺失）：按订单 productId 回源（本地商品库/上次浏览的商城缓存）
  const [fetchedSchemas, setFetchedSchemas] = useState<Record<string, SchemaField[] | null>>({})
  const missingProductIds = useMemo(() => {
    const ids: string[] = []
    for (const order of orders) {
      if (schemaByProductId.has(order.productId)) {
        continue
      }
      if (!Object.hasOwn(fetchedSchemas, order.productId) && !ids.includes(order.productId)) {
        ids.push(order.productId)
      }
    }
    return ids
  }, [orders, schemaByProductId, fetchedSchemas])
  useEffect(() => {
    if (missingProductIds.length === 0) {
      return
    }
    let cancelled = false
    void (async () => {
      const entries: Record<string, SchemaField[] | null> = {}
      for (const productId of missingProductIds) {
        const product = await getProduct(productId)
        entries[productId] = parseInputSchema(product?.inputSchema ?? null)
      }
      if (!cancelled) {
        setFetchedSchemas((prev) => ({ ...prev, ...entries }))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [missingProductIds])

  const meId = account?.id ?? null
  const visible = orders.filter((order) =>
    role === 'buyer'
      ? order.role === 'buyer' && (meId === null || order.buyerAccountId === meId)
      : order.role === 'seller' && (meId === null || order.sellerAccountId === meId)
  )
  const sorted = [...visible].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))

  return (
    <div className={styles.section} data-orders-role={role}>
      <div className={styles.sectionHeader}>
        <div>
          <h3 className={styles.sectionTitle}>{role === 'buyer' ? '我的订单' : '订单'}</h3>
          <p className={styles.sectionHint}>
            {role === 'buyer'
              ? '我买入的商品订单，可查看发货结果或取消待支付订单。'
              : '买家下的订单，可解密买家输入、发货与核验付款。'}
          </p>
        </div>
        <Button
          size="s"
          variant="outlined"
          data-testid="trade-orders-refresh"
          disabled={loading}
          onClick={() => void refreshOrders(role)}
        >
          {loading ? '刷新中…' : '刷新'}
        </Button>
      </div>

      {sorted.length === 0 ? (
        <div className={styles.empty} data-testid="trade-orders-empty">
          {role === 'buyer'
            ? '暂无订单。购买商品后会在这里显示订单状态。'
            : '暂无订单。买家下单后会在这里显示。'}
        </div>
      ) : (
        <div className={styles.list}>
          {sorted.map((order) => (
            <OrderCard
              key={order.id}
              order={order}
              meId={meId}
              role={role}
              schemaFields={
                schemaByProductId.get(order.productId) ??
                (Object.hasOwn(fetchedSchemas, order.productId)
                  ? fetchedSchemas[order.productId]
                  : null)
              }
            />
          ))}
        </div>
      )}
    </div>
  )
}
