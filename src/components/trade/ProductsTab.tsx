import { useEffect, useMemo, useState } from 'react'
import { useChatStore } from '../../services/chat/store.js'
import {
  browseSellerProducts,
  createOrder,
  createProduct,
  openSetPassword,
  openUnlock,
  refreshProducts,
  relistProduct,
  subscribeTopic,
  tradeErrorMessage,
  unlistProduct,
  useTradeStore,
  type TradeProductDTO,
} from '../../services/trade/store.js'
import { Button } from '../base/Button.js'
import { describeInputSchema, formatPoints, parseInputSchema } from './tradeFormat.js'
import { setConfirmError } from './tradeUiState.js'
import styles from './Trade.module.css'

const DEFAULT_SCHEMA = `{
  "fields": [
    { "name": "a", "label": "数字 A", "type": "number" },
    { "name": "b", "label": "数字 B", "type": "number" }
  ]
}`

/** 商品卡片：浏览 + 购买表单 + 订阅订单 */
const ProductCard = ({ product, meId }: { product: TradeProductDTO; meId: string | null }) => {
  const [open, setOpen] = useState(false)
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({})
  const [jsonText, setJsonText] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [subscribing, setSubscribing] = useState(false)
  const [subscribeMsg, setSubscribeMsg] = useState<string | null>(null)

  const activeId = useChatStore((state) => state.activeId)
  const subscriptions = useTradeStore((state) => state.subscriptions)
  const fields = useMemo(() => parseInputSchema(product.inputSchema), [product.inputSchema])
  const isMine = meId !== null && product.sellerAccountId === meId
  const offline = !product.sellerOnline
  const canBuy = product.status === 'active' && !isMine && !offline

  const topic = `product:${product.id}:orders`
  const subscribed = subscriptions.some((item) => item.topic === topic)

  const resetForm = () => {
    setFieldValues({})
    setJsonText('')
  }

  const buildPayload = (): { ok: true; payload: unknown } | { ok: false; error: string } => {
    if (fields) {
      const payload: Record<string, unknown> = {}
      for (const field of fields) {
        const raw = (fieldValues[field.name] ?? '').trim()
        if (field.type === 'number') {
          if (raw === '') {
            return { ok: false, error: `请填写「${field.label}」` }
          }
          const value = Number(raw)
          if (!Number.isFinite(value)) {
            return { ok: false, error: `「${field.label}」需为数字` }
          }
          payload[field.name] = value
        } else {
          if (raw === '') {
            return { ok: false, error: `请填写「${field.label}」` }
          }
          payload[field.name] = raw
        }
      }
      return { ok: true, payload }
    }
    const text = jsonText.trim()
    if (!text) {
      return { ok: true, payload: {} }
    }
    try {
      const parsed: unknown = JSON.parse(text)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: '输入需为 JSON 对象' }
      }
      return { ok: true, payload: parsed }
    } catch {
      return { ok: false, error: '输入不是合法 JSON' }
    }
  }

  const buy = async () => {
    if (submitting || !canBuy) {
      return
    }
    const built = buildPayload()
    if (!built.ok) {
      setError(built.error)
      return
    }
    setSubmitting(true)
    setError(null)
    setConfirmError(null)
    try {
      const result = await createOrder(product, built.payload, { source: 'ui' })
      if (!result.ok) {
        setError(result.error)
        if (result.code === 'E_TRADE_ACTIVE_PENDING') {
          setError('已有未完成交易，请先在交易记录中确认或取消')
        }
        return
      }
      setOpen(false)
      resetForm()
    } catch (err) {
      setError(tradeErrorMessage(err, '下单失败，请重试'))
    } finally {
      setSubmitting(false)
    }
  }

  const subscribe = async () => {
    if (subscribing) {
      return
    }
    setSubscribing(true)
    setSubscribeMsg(null)
    const result = await subscribeTopic({
      topic,
      from: activeId || 'miniapp:trade-desk',
      subid: `orders-${product.id.slice(0, 8)}`,
    })
    setSubscribing(false)
    setSubscribeMsg(result.ok ? '已订阅本地订单事件（订单写入时本地总线通知）' : result.error ?? '订阅失败')
  }

  return (
    <div
      className={styles.item}
      data-testid="trade-product-card"
      data-product-id={product.id}
      data-seller-online={product.sellerOnline ? 'true' : 'false'}
    >
      <div className={styles.itemHeader}>
        <span className={styles.itemTitle}>{product.name}</span>
        <span
          className={`${styles.badge} ${product.sellerOnline ? styles.badgeOnline : styles.badgeOffline}`}
          data-testid="trade-product-online"
        >
          {product.sellerOnline ? '在线' : '商家不在线'}
        </span>
        {product.status === 'unlisted' ? (
          <span className={styles.badge}>已下架</span>
        ) : null}
      </div>
      {product.description ? <p className={styles.productDesc}>{product.description}</p> : null}
      <div className={styles.rowBetween}>
        <span className={styles.price} data-testid="trade-product-price">
          {formatPoints(product.priceCents)}
        </span>
        <span className={styles.itemMeta}>
          卖家：{product.sellerDisplayName || product.sellerUsername}（@{product.sellerUsername}）
        </span>
      </div>
      <span className={styles.itemMeta}>{describeInputSchema(product.inputSchema)}</span>

      <div className={styles.itemActions}>
        {isMine ? (
          <span className={`${styles.badge} ${styles.badgeSuccess}`}>我的商品</span>
        ) : (
          <Button
            size="s"
            data-testid="trade-product-buy"
            disabled={!canBuy}
            onClick={() => {
              setOpen((value) => !value)
              setError(null)
            }}
          >
            {offline ? '商家不在线' : '购买'}
          </Button>
        )}
        <Button
          size="s"
          variant="outlined"
          data-testid="trade-product-subscribe"
          disabled={subscribing}
          onClick={() => void subscribe()}
        >
          {subscribing ? '订阅中…' : subscribed ? '已订阅订单事件' : '订阅订单事件'}
        </Button>
      </div>
      {subscribeMsg ? <span className={styles.itemMeta}>{subscribeMsg}</span> : null}

      {open && canBuy ? (
        <div className={styles.section} data-testid="trade-buy-form">
          {fields ? (
            fields.map((field) => (
              <label key={field.name} className={styles.field}>
                <span className={styles.fieldLabel}>{field.label}</span>
                <input
                  className={styles.input}
                  data-testid={`trade-buy-input-${field.name}`}
                  aria-label={field.label}
                  inputMode={field.type === 'number' ? 'decimal' : 'text'}
                  value={fieldValues[field.name] ?? ''}
                  onChange={(event) =>
                    setFieldValues((prev) => ({ ...prev, [field.name]: event.target.value }))
                  }
                />
              </label>
            ))
          ) : (
            <label className={styles.field}>
              <span className={styles.fieldLabel}>购买输入（JSON 对象）</span>
              <textarea
                className={styles.textarea}
                data-testid="trade-buy-json"
                aria-label="购买输入（JSON）"
                placeholder='{"text": "你好"}'
                value={jsonText}
                onChange={(event) => setJsonText(event.target.value)}
              />
            </label>
          )}
          {error ? (
            <p className={styles.error} role="alert" data-testid="trade-buy-error">
              {error}
            </p>
          ) : null}
          <div className={styles.buttonRow}>
            <Button
              size="m"
              variant="outlined"
              onClick={() => {
                setOpen(false)
                resetForm()
                setError(null)
              }}
            >
              取消
            </Button>
            <Button
              size="m"
              data-testid="trade-buy-submit"
              disabled={submitting}
              onClick={() => void buy()}
            >
              {submitting ? '发起中…' : `支付 ${formatPoints(product.priceCents)}`}
            </Button>
          </div>
        </div>
      ) : null}
      {error && !open ? (
        <p className={styles.error} role="alert" data-testid="trade-buy-error">
          {error}
        </p>
      ) : null}
    </div>
  )
}

/** 卖家上架表单 */
const CreateProductForm = () => {
  const trade = useTradeStore((state) => state.trade)
  const [name, setName] = useState('加法器')
  const [description, setDescription] = useState('输入两个数字，返回它们的和。')
  const [price, setPrice] = useState('500')
  const [schemaText, setSchemaText] = useState(DEFAULT_SCHEMA)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)

  const unlocked = useTradeStore((state) => state.unlocked)
  const keyRegistered = unlocked && trade?.keyRegistered === true
  const priceNumber = Number(price)
  const priceValid = /^\d+$/.test(price.trim()) && Number.isInteger(priceNumber) && priceNumber >= 1 && priceNumber <= 100000000
  const canSubmit = name.trim().length > 0 && priceValid && !submitting

  const submit = async () => {
    if (submitting) {
      return
    }
    if (!keyRegistered) {
      setError(trade?.keyRegistered === false ? '尚未设置交易密码，请先设置交易密码后上架商品' : '交易密码未解锁，请先输入交易密码解锁后上架商品')
      if (trade?.keyRegistered === false) {
        openSetPassword('上架商品需要先设置交易密码（账号属性同步 verifier + 商户口令密钥）')
      } else {
        openUnlock({ reason: '上架商品需要先输入交易密码解锁（生成商户口令密钥）' })
      }
      return
    }
    if (!canSubmit) {
      return
    }
    let inputSchema: Record<string, unknown> | undefined
    if (schemaText.trim()) {
      try {
        const parsed: unknown = JSON.parse(schemaText)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          setError('输入字段定义需为 JSON 对象')
          return
        }
        inputSchema = parsed as Record<string, unknown>
      } catch {
        setError('输入字段定义不是合法 JSON')
        return
      }
    }
    setSubmitting(true)
    setError(null)
    setSuccess(null)
    try {
      const result = await createProduct({
        name: name.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        priceCents: priceNumber,
        ...(inputSchema ? { inputSchema } : {}),
      })
      if (!result.ok) {
        setError(result.error ?? '上架失败，请重试')
        if (result.error?.includes('交易密码')) {
          openSetPassword('上架商品需要先设置交易密码（派生并注册卖家公钥）')
        }
        return
      }
      setSuccess(`已上架商品「${result.product?.name ?? name.trim()}」`)
      setName('')
      setDescription('')
      setPrice('500')
      setSchemaText(DEFAULT_SCHEMA)
    } catch (err) {
      setError(tradeErrorMessage(err, '上架失败，请重试'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className={styles.section} data-testid="trade-product-create">
      <h3 className={styles.sectionTitle}>上架商品</h3>
      {!keyRegistered ? (
        <div className={styles.errorBox}>
          <p className={styles.error}>
            {trade?.keyRegistered === false
              ? '尚未设置交易密码，请先设置交易密码（设置后 verifier 随账号同步，仅存校验值不存明文）。'
              : '交易密码未解锁，上架商品前请输入交易密码解锁。'}
          </p>
          <Button
            size="s"
            onClick={() =>
              trade?.keyRegistered === false
                ? openSetPassword('上架商品需要先设置交易密码')
                : openUnlock({ reason: '上架商品需要先输入交易密码解锁' })
            }
          >
            {trade?.keyRegistered === false ? '设置交易密码' : '解锁交易密码'}
          </Button>
        </div>
      ) : null}
      <div className={styles.row}>
        <label className={styles.field + ' ' + styles.rowGrow}>
          <span className={styles.fieldLabel}>商品名称</span>
          <input
            className={styles.input}
            data-testid="trade-product-name"
            aria-label="商品名称"
            maxLength={80}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <label className={styles.field + ' ' + styles.rowGrow}>
          <span className={styles.fieldLabel}>价格（积分）</span>
          <input
            className={styles.input}
            data-testid="trade-product-price"
            aria-label="价格（积分）"
            inputMode="numeric"
            value={price}
            onChange={(event) => setPrice(event.target.value)}
          />
        </label>
      </div>
      <label className={styles.field}>
        <span className={styles.fieldLabel}>商品描述（可选）</span>
        <input
          className={styles.input}
          data-testid="trade-product-desc"
          aria-label="商品描述"
          maxLength={500}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
        />
      </label>
      <label className={styles.field}>
        <span className={styles.fieldLabel}>输入字段定义（JSON，可选；默认加法器示例）</span>
        <textarea
          className={styles.textarea}
          data-testid="trade-product-schema"
          aria-label="输入字段定义（JSON）"
          rows={6}
          value={schemaText}
          onChange={(event) => setSchemaText(event.target.value)}
        />
      </label>
      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
      {success ? (
        <div className={styles.successBox} role="status" data-testid="trade-product-create-success">
          {success}
        </div>
      ) : null}
      <div className={styles.buttonRow}>
        <Button
          data-testid="trade-product-create-submit"
          disabled={!keyRegistered || !canSubmit}
          onClick={() => void submit()}
        >
          {submitting ? '上架中…' : keyRegistered ? '上架商品' : trade?.keyRegistered === false ? '先设置交易密码' : '先解锁交易密码'}
        </Button>
      </div>
    </div>
  )
}

export const ProductsTab = () => {
  const account = useTradeStore((state) => state.account)
  const myProducts = useTradeStore((state) => state.myProducts)
  const marketProducts = useTradeStore((state) => state.marketProducts)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [sellerQuery, setSellerQuery] = useState('')
  const [browsing, setBrowsing] = useState(false)
  const [browseError, setBrowseError] = useState<string | null>(null)
  const [browseMsg, setBrowseMsg] = useState<string | null>(null)

  useEffect(() => {
    void refreshProducts()
  }, [])

  const meId = account?.id ?? null
  const activeProducts = marketProducts.filter((item) => item.status === 'active' && item.id !== '')

  const browse = async () => {
    if (browsing) {
      return
    }
    const username = sellerQuery.trim().replace(/^@/, '')
    if (!username) {
      setBrowseError('请输入卖家用户名')
      return
    }
    setBrowsing(true)
    setBrowseError(null)
    setBrowseMsg(null)
    const result = await browseSellerProducts(username)
    setBrowsing(false)
    if (!result.ok) {
      setBrowseError(result.error)
      return
    }
    setBrowseMsg(`已加载 @${result.username} 的商品（${result.items.length}）`)
  }

  const toggleStatus = async (product: TradeProductDTO) => {
    if (busyId) {
      return
    }
    setBusyId(product.id)
    setError(null)
    const result =
      product.status === 'active'
        ? await unlistProduct(product.id)
        : await relistProduct(product.id)
    setBusyId(null)
    if (!result.ok) {
      setError(result.error ?? '操作失败，请重试')
    }
  }

  return (
    <div className={styles.section}>
      <div className={styles.sectionHeader}>
        <div>
          <h3 className={styles.sectionTitle}>商品</h3>
          <p className={styles.sectionHint}>
            输入任意卖家用户名浏览其子域商品并购买（卖家需在线）；在下方管理我的本地商品。
          </p>
        </div>
        <Button
          size="s"
          variant="outlined"
          data-testid="trade-products-refresh"
          onClick={() => void refreshProducts()}
        >
          刷新
        </Button>
      </div>

      {error ? (
        <div className={styles.errorBox} role="alert">
          <p className={styles.error}>{error}</p>
        </div>
      ) : null}

      <div className={styles.row} data-testid="trade-market-browse">
        <label className={styles.field + ' ' + styles.rowGrow}>
          <span className={styles.fieldLabel}>卖家用户名</span>
          <input
            className={styles.input}
            data-testid="trade-market-seller-input"
            aria-label="卖家用户名"
            placeholder="输入卖家 username 浏览其子域商品"
            value={sellerQuery}
            onChange={(event) => setSellerQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                void browse()
              }
            }}
          />
        </label>
        <Button
          size="l"
          variant="outlined"
          data-testid="trade-market-browse-submit"
          disabled={browsing}
          onClick={() => void browse()}
        >
          {browsing ? '浏览中…' : '浏览商品'}
        </Button>
      </div>
      {browseError ? (
        <p className={styles.error} role="alert" data-testid="trade-market-browse-error">
          {browseError}
        </p>
      ) : null}
      {browseMsg ? (
        <p className={styles.itemMeta} data-testid="trade-market-browse-msg">
          {browseMsg}
        </p>
      ) : null}

      <h3 className={styles.sectionTitle}>可购买商品</h3>
      {activeProducts.length === 0 ? (
        <div className={styles.empty} data-testid="trade-products-empty">
          暂无可购买商品。输入卖家用户名浏览其子域商品，或上架自己的商品。
        </div>
      ) : (
        <div className={styles.list}>
          {activeProducts.map((product) => (
            <ProductCard key={product.id} product={product} meId={meId} />
          ))}
        </div>
      )}

      <CreateProductForm />

      <div className={styles.section}>
        <h3 className={styles.sectionTitle}>我的商品</h3>
        {myProducts.length === 0 ? (
          <div className={styles.empty} data-testid="trade-products-mine-empty">
            还没有上架商品。填写上方表单即可上架第一个商品。
          </div>
        ) : (
          <div className={styles.list}>
            {myProducts.map((product) => (
              <div
                key={product.id}
                className={styles.item}
                data-testid="trade-product-mine"
                data-product-id={product.id}
                data-product-status={product.status}
              >
                <div className={styles.itemHeader}>
                  <span className={styles.itemTitle}>{product.name}</span>
                  <span className={`${styles.badge}${product.status === 'active' ? ` ${styles.badgeOnline}` : ''}`}>
                    {product.status === 'active' ? '上架中 (active)' : '已下架 (unlisted)'}
                  </span>
                </div>
                <div className={styles.rowBetween}>
                  <span className={styles.price}>{formatPoints(product.priceCents)}</span>
                  <span className={styles.itemMeta}>{describeInputSchema(product.inputSchema)}</span>
                </div>
                <span className={styles.itemMeta}>商品 ID：{product.id}</span>
                <div className={styles.itemActions}>
                  {product.status === 'active' ? (
                    <Button
                      size="s"
                      variant="outlined"
                      data-testid="trade-product-unlist"
                      disabled={busyId === product.id}
                      onClick={() => void toggleStatus(product)}
                    >
                      {busyId === product.id ? '处理中…' : '下架'}
                    </Button>
                  ) : (
                    <Button
                      size="s"
                      data-testid="trade-product-relist"
                      disabled={busyId === product.id}
                      onClick={() => void toggleStatus(product)}
                    >
                      {busyId === product.id ? '处理中…' : '重新上架'}
                    </Button>
                  )}
                  <ProductSubscribeButton product={product} />
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

const ProductSubscribeButton = ({ product }: { product: TradeProductDTO }) => {
  const activeId = useChatStore((state) => state.activeId)
  const subscriptions = useTradeStore((state) => state.subscriptions)
  const [busy, setBusy] = useState(false)
  const topic = `product:${product.id}:orders`
  const subscribed = subscriptions.some((item) => item.topic === topic)
  return (
    <Button
      size="s"
      variant="outlined"
      disabled={busy}
      onClick={async () => {
        setBusy(true)
        await subscribeTopic({
          topic,
          from: activeId || 'miniapp:trade-desk',
          subid: `orders-${product.id.slice(0, 8)}`,
        })
        setBusy(false)
      }}
    >
      {busy ? '订阅中…' : subscribed ? '已订阅订单' : '订阅订单'}
    </Button>
  )
}
