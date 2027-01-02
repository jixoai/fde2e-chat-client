import { useEffect, useMemo, useRef, useState } from 'react'
import { useChatStore } from '../../services/chat/store.js'
import { useHiveSession } from '../../services/hive.js'
import { copyText } from '../../utils/clipboard.js'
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
import { clearListingHandoff, setConfirmError, useTradeUiState } from './tradeUiState.js'
import { forgetPendingListing, listingSellerMismatch } from './listingHandoff.js'
import { SchemaEditor } from './SchemaEditor.js'
import {
  createSchemaEditorState,
  resolveSchemaSubmit,
  type SchemaEditorState,
} from './schemaModel.js'
import styles from './Trade.module.css'

/** 不可解析 schema 的兜底：按顶层键生成键值输入（对象且 type=number → 数字，否则文本） */
type FallbackInput = { key: string; label: string; numeric: boolean }

const fallbackInputs = (schema: unknown): FallbackInput[] | null => {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    return null
  }
  const keys = Object.keys(schema as Record<string, unknown>).filter((key) => key !== 'fields')
  if (keys.length === 0) {
    return null
  }
  return keys.map((key) => {
    const meta = (schema as Record<string, unknown>)[key]
    const numeric =
      meta !== null &&
      typeof meta === 'object' &&
      (meta as Record<string, unknown>).type === 'number'
    return { key, label: key, numeric }
  })
}

/** 商品卡片：浏览 + 购买表单 + 订阅订单 */
const ProductCard = ({ product, meId }: { product: TradeProductDTO; meId: string | null }) => {
  const [open, setOpen] = useState(false)
  const [fieldValues, setFieldValues] = useState<Record<string, string>>(() => {
    const parsedFields = parseInputSchema(product.inputSchema)
    const initial: Record<string, string> = {}
    for (const field of parsedFields ?? []) {
      if (field.defaultValue !== undefined) {
        initial[field.name] = field.defaultValue
      }
    }
    return initial
  })
  const [jsonMode, setJsonMode] = useState(false)
  const [jsonText, setJsonText] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [subscribing, setSubscribing] = useState(false)
  const [subscribeMsg, setSubscribeMsg] = useState<string | null>(null)

  const activeId = useChatStore((state) => state.activeId)
  const subscriptions = useTradeStore((state) => state.subscriptions)
  const fields = useMemo(() => parseInputSchema(product.inputSchema), [product.inputSchema])
  const fallback = useMemo(
    () => (fields ? null : fallbackInputs(product.inputSchema)),
    [fields, product.inputSchema]
  )
  const topic = `product:${product.id}:orders`
  const subscribed = subscriptions.some((item) => item.topic === topic)
  const isMine = meId !== null && product.sellerAccountId === meId
  const offline = !product.sellerOnline
  const canBuy = product.status === 'active' && !isMine && !offline
  /**
   * 默认结构化；仅当 schema 完全无结构（null/空对象）时才回溯到高级 JSON 开关。
   * 非对象 schema（数组/字符串/数字等）默认不暴露裸 JSON：首选用高级开关折叠，或给出结构化兜底提示。
   */
  const nonObjectSchema =
    product.inputSchema !== null &&
    product.inputSchema !== undefined &&
    (typeof product.inputSchema !== 'object' || Array.isArray(product.inputSchema))
  const structuredMode =
    fields !== null ||
    fallback !== null ||
    product.inputSchema === null ||
    product.inputSchema === undefined ||
    (typeof product.inputSchema === 'object' &&
      !Array.isArray(product.inputSchema) &&
      Object.keys(product.inputSchema as object).filter((k) => k !== 'fields').length === 0)

  const resetForm = () => {
    const next: Record<string, string> = {}
    const parsedFields = parseInputSchema(product.inputSchema)
    for (const field of parsedFields ?? []) {
      if (field.defaultValue !== undefined) {
        next[field.name] = field.defaultValue
      }
    }
    setFieldValues(next)
    setJsonText('')
    setJsonMode(false)
  }

  const buildPayload = (): { ok: true; payload: unknown } | { ok: false; error: string } => {
    if (fields) {
      const payload: Record<string, unknown> = {}
      for (const field of fields) {
        const raw = (fieldValues[field.name] ?? '').trim()
        if (field.type === 'number') {
          if (raw === '') {
            if (!field.required) {
              continue
            }
            return { ok: false, error: `请填写「${field.label}」` }
          }
          const value = Number(raw)
          if (!Number.isFinite(value)) {
            return { ok: false, error: `「${field.label}」需为数字` }
          }
          payload[field.name] = value
        } else {
          if (raw === '') {
            if (!field.required) {
              continue
            }
            return { ok: false, error: `请填写「${field.label}」` }
          }
          payload[field.name] = raw
        }
      }
      return { ok: true, payload }
    }
    if (fallback && !jsonMode) {
      const payload: Record<string, unknown> = {}
      for (const item of fallback) {
        const raw = (fieldValues[item.key] ?? '').trim()
        if (item.numeric) {
          if (raw === '') {
            return { ok: false, error: `请填写「${item.label}」` }
          }
          const value = Number(raw)
          if (!Number.isFinite(value)) {
            return { ok: false, error: `「${item.label}」需为数字` }
          }
          payload[item.key] = value
        } else {
          payload[item.key] = raw
        }
      }
      return { ok: true, payload }
    }
    if (!structuredMode || jsonMode) {
      if (nonObjectSchema && !jsonMode) {
        return { ok: false, error: '请开启「高级：JSON」填写输入' }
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
    return { ok: true, payload: {} }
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
    if (!activeId) {
      setSubscribeMsg('请先进入一个聊天会话再订阅订单')
      return
    }
    setSubscribing(true)
    setSubscribeMsg(null)
    const result = await subscribeTopic({
      topic,
      from: activeId,
      subid: `orders-${product.id.slice(0, 8)}`,
    })
    setSubscribing(false)
    setSubscribeMsg(result.ok ? '已订阅订单' : result.error ?? '订阅失败')
  }

  const renderStructuredInput = () => {
    if (fields) {
      return fields.map((field) => (
        <label key={field.name} className={styles.field}>
          <span className={styles.fieldLabel}>
            {field.label}
            {field.required ? <span className={styles.requiredMark}>*</span> : null}
          </span>
          <input
            className={styles.input}
            data-testid={`trade-buy-input-${field.name}`}
            aria-label={field.label}
            aria-required={field.required ? true : undefined}
            inputMode={field.type === 'number' ? 'decimal' : 'text'}
            placeholder={field.description ?? (field.defaultValue !== undefined ? field.defaultValue : '')}
            value={fieldValues[field.name] ?? ''}
            onChange={(event) =>
              setFieldValues((prev) => ({ ...prev, [field.name]: event.target.value }))
            }
          />
        </label>
      ))
    }
    if (fallback && !jsonMode) {
      return fallback.map((item) => (
        <label key={item.key} className={styles.field}>
          <span className={styles.fieldLabel}>
            {item.label}
            <span className={styles.requiredMark}>*</span>
          </span>
          <input
            className={styles.input}
            data-testid={`trade-buy-input-${item.key}`}
            aria-label={item.label}
            inputMode={item.numeric ? 'decimal' : 'text'}
            value={fieldValues[item.key] ?? ''}
            onChange={(event) =>
              setFieldValues((prev) => ({ ...prev, [item.key]: event.target.value }))
            }
          />
        </label>
      ))
    }
    return null
  }

  const showJsonFallback = !fields && (!fallback || jsonMode)
  const canToggleJson = !fields && (fallback !== null || nonObjectSchema || !structuredMode)
  /** 仅高级开关打开后才渲染裸 JSON（默认不渲染；非对象 schema 也未打开时给可读提示） */
  const showBareJson = jsonMode && canToggleJson && !fields && (!fallback || jsonMode)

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
      {subscribeMsg ? (
        <span className={styles.itemMeta} data-testid="trade-product-subscribe-status">
          {subscribeMsg}
        </span>
      ) : null}

      {open && canBuy ? (
        <div className={styles.section} data-testid="trade-buy-form" data-buy-mode={showBareJson ? 'json' : 'structured'}>
          {showJsonFallback ? (
            <>
              {canToggleJson ? (
                <button
                  type="button"
                  role="switch"
                  aria-checked={jsonMode}
                  className={styles.jsonToggle}
                  data-testid="trade-buy-json-toggle"
                  onClick={() => setJsonMode((value) => !value)}
                >
                  <span className={styles.jsonToggleLabel}>高级：JSON</span>
                </button>
              ) : null}
              {showBareJson ? (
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
              ) : !jsonMode && nonObjectSchema ? (
                <p className={styles.itemMeta} data-testid="trade-buy-structured-fallback">
                  该商品的输入定义无法自动生成表单，请开启「高级：JSON」填写输入。
                </p>
              ) : !jsonMode && !structuredMode ? (
                <p className={styles.itemMeta} data-testid="trade-buy-structured-fallback">
                  该商品无需填写输入。
                </p>
              ) : null}
            </>
          ) : (
            renderStructuredInput()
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

/** 卖家上架表单（结构化字段编辑器；高级 JSON 可选，默认不出现裸 JSON） */
const CreateProductForm = () => {
  const trade = useTradeStore((state) => state.trade)
  const listingHandoff = useTradeUiState((state) => state.listingHandoff)
  const tradeAccount = useTradeStore((state) => state.account)
  const hiveAccount = useHiveSession((state) => state.account)
  const accountUsername = tradeAccount?.username ?? hiveAccount?.username ?? null
  const [name, setName] = useState('加法器')
  const [description, setDescription] = useState('输入两个数字，返回它们的和。')
  const [price, setPrice] = useState('500')
  const [schemaState, setSchemaState] = useState<SchemaEditorState>(() =>
    createSchemaEditorState()
  )
  const [schemaResetKey, setSchemaResetKey] = useState(0)
  const initialSchemaRef = useRef<unknown>(undefined)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [createdProductId, setCreatedProductId] = useState<string | null>(null)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  /** 上架交接提示：非法 listing 错误 / 卖家不一致提示（一次性消费后保留到用户操作） */
  const [handoffNotice, setHandoffNotice] = useState<{ kind: 'error' | 'warn' | 'ok'; text: string } | null>(null)
  const consumedHandoffRef = useRef<unknown>(null)

  // 上架交接深链（listing 参数）：预填表单（名称/描述/价格）或显示可读错误；消费后清空一次性状态
  useEffect(() => {
    if (!listingHandoff || consumedHandoffRef.current === listingHandoff) {
      return
    }
    consumedHandoffRef.current = listingHandoff
    if (listingHandoff.kind === 'ok') {
      const { listing } = listingHandoff
      setName(listing.productName)
      setDescription(listing.description ?? '')
      setPrice(String(listing.priceCents))
      setError(null)
      const mismatch = listingSellerMismatch(listing, accountUsername)
      setHandoffNotice(
        mismatch
          ? { kind: 'warn', text: mismatch }
          : { kind: 'ok', text: `已按 @${listing.seller} 的上架包预填，确认后点「上架商品」` }
      )
    } else {
      // 非法/损坏 listing：不预填、给出可读错误，表单清空（不保留默认示例值）
      setName('')
      setDescription('')
      setPrice('')
      setHandoffNotice({ kind: 'error', text: `上架交接链接无效：${listingHandoff.error}` })
    }
    clearListingHandoff()
    forgetPendingListing()
  }, [listingHandoff, accountUsername])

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
      setError(trade?.keyRegistered === false ? '尚未设置交易密码，请先设置交易密码后上架商品' : '请先验证交易密码后上架商品')
      if (trade?.keyRegistered === false) {
        openSetPassword('上架商品需要先设置交易密码')
      } else {
        openUnlock({ reason: '上架商品需要验证交易密码' })
      }
      return
    }
    const resolved = resolveSchemaSubmit(schemaState)
    if (!resolved.ok) {
      setError(resolved.error)
      return
    }
    if (!canSubmit) {
      return
    }
    const inputSchema = resolved.inputSchema
    setSubmitting(true)
    setError(null)
    setSuccess(null)
    setCreatedProductId(null)
    setCopyState('idle')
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
          if (useTradeStore.getState().trade?.keyRegistered === false) {
            openSetPassword('上架商品需要先设置交易密码')
          } else {
            openUnlock({ reason: '上架商品需要验证交易密码' })
          }
        }
        return
      }
      setSuccess(`已上架商品「${result.product?.name ?? name.trim()}」`)
      setCreatedProductId(result.product?.id ?? null)
      // 上架已成功：交接包的预填/来源提示完成使命，避免与成功框并存造成过期提示
      setHandoffNotice(null)
      setCopyState('idle')
      setName('')
      setDescription('')
      setPrice('500')
      initialSchemaRef.current = undefined
      setSchemaState(createSchemaEditorState())
      setSchemaResetKey((value) => value + 1)
    } catch (err) {
      setError(tradeErrorMessage(err, '上架失败，请重试'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className={styles.section} data-testid="trade-product-create">
      {handoffNotice ? (
        <div
          className={handoffNotice.kind === 'error' ? styles.errorBox : styles.notice}
          role={handoffNotice.kind === 'error' ? 'alert' : 'status'}
          data-testid={
            handoffNotice.kind === 'error'
              ? 'trade-listing-error'
              : handoffNotice.kind === 'warn'
                ? 'trade-listing-seller-mismatch'
                : 'trade-listing-prefilled'
          }
        >
          <p className={handoffNotice.kind === 'error' ? styles.error : styles.notice}>
            {handoffNotice.text}
          </p>
        </div>
      ) : null}
      {!keyRegistered ? (
        <div className={styles.errorBox}>
          <p className={styles.error}>
            {trade?.keyRegistered === false
              ? '尚未设置交易密码，请先设置交易密码后上架商品。'
              : '上架商品前需要验证交易密码。'}
          </p>
          <Button
            size="s"
            onClick={() =>
              trade?.keyRegistered === false
                ? openSetPassword('上架商品需要先设置交易密码')
                : openUnlock({ reason: '上架商品需要验证交易密码' })
            }
          >
            {trade?.keyRegistered === false ? '设置交易密码' : '验证交易密码'}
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
      <SchemaEditor
        key={schemaResetKey}
        initialSchema={initialSchemaRef.current}
        onChange={setSchemaState}
      />
      {error ? (
        <p className={styles.error} role="alert" data-testid="trade-product-create-error">
          {error}
        </p>
      ) : null}
      {success ? (
        <div className={styles.successBox} role="status" data-testid="trade-product-create-success">
          <span>{success}</span>
          {createdProductId ? (
            <span className={styles.successIdRow} data-testid="trade-product-id-row">
              <span className={styles.successIdLabel}>商品 ID：</span>
              <code className={styles.successIdValue} data-testid="trade-product-id">{createdProductId}</code>
              <Button
                size="s"
                variant="outlined"
                data-testid="trade-product-id-copy"
                onClick={async () => {
                  const copied = await copyText(createdProductId)
                  setCopyState(copied ? 'copied' : 'failed')
                }}
              >
                {copyState === 'copied' ? '已复制' : '复制商品 ID'}
              </Button>
              {copyState === 'failed' ? (
                <span className={styles.error} role="alert" data-testid="trade-product-id-copy-error">
                  复制失败，请长按或选中上方商品 ID 手动复制
                </span>
              ) : null}
            </span>
          ) : null}
        </div>
      ) : null}
      <div className={styles.buttonRow}>
        <Button
          data-testid="trade-product-create-submit"
          disabled={!keyRegistered || !canSubmit}
          onClick={() => void submit()}
        >
          {submitting
            ? '上架中…'
            : keyRegistered
              ? '上架商品'
              : trade?.keyRegistered === false
                ? '先设置交易密码'
                : '先验证交易密码'}
        </Button>
      </div>
    </div>
  )
}

/** 买方：逛商品（浏览他人子域 + 可购买商品卡片）；不含任何卖方管理控件 */
const BuyerProducts = () => {
  const account = useTradeStore((state) => state.account)
  const marketProducts = useTradeStore((state) => state.marketProducts)
  const [sellerQuery, setSellerQuery] = useState('')
  const [browsing, setBrowsing] = useState(false)
  const [browseError, setBrowseError] = useState<string | null>(null)
  const [browseMsg, setBrowseMsg] = useState<string | null>(null)

  useEffect(() => {
    void refreshProducts()
  }, [])

  const meId = account?.id ?? null
  const activeProducts = marketProducts.filter(
    (item) => item.status === 'active' && item.id !== '' && item.sellerAccountId !== meId
  )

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

  return (
    <div className={styles.splitLayout} data-products-role="buyer">
      <div className={styles.splitSide}>
        <div className={styles.toolbar}>
          <span className={styles.groupTitle}>浏览卖家商品</span>
          <Button
            size="s"
            variant="outlined"
            data-testid="trade-products-refresh"
            onClick={() => void refreshProducts()}
          >
            刷新
          </Button>
        </div>

        <div className={styles.row} data-testid="trade-market-browse">
          <label className={styles.field + ' ' + styles.rowGrow}>
            <span className={styles.fieldLabel}>卖家用户名</span>
            <input
              className={styles.input}
              data-testid="trade-market-seller-input"
              aria-label="卖家用户名"
              placeholder="例如 bob"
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
          <p className={styles.toolbarMeta} data-testid="trade-market-browse-msg">
            {browseMsg}
          </p>
        ) : null}
      </div>

      <div className={styles.splitMain}>
        <div className={styles.toolbar}>
          <span className={styles.groupTitle}>可购买商品</span>
          <span className={styles.toolbarMeta}>{activeProducts.length} 件</span>
        </div>
        {activeProducts.length === 0 ? (
          <div className={styles.empty} data-testid="trade-products-empty">
            暂无可购买商品。输入卖家用户名浏览其子域商品。
          </div>
        ) : (
          <div className={styles.list}>
            {activeProducts.map((product) => (
              <ProductCard key={product.id} product={product} meId={meId} />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

/** 卖方：上架表单 + 我的商品管理；不含买方浏览购买区 */
const SellerProducts = () => {
  const myProducts = useTradeStore((state) => state.myProducts)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    void refreshProducts()
  }, [])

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
    <div className={styles.splitLayout} data-products-role="seller">
      <div className={styles.splitSide}>
        <div className={styles.toolbar}>
          <span className={styles.groupTitle}>上架商品</span>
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

        <CreateProductForm />
      </div>

      <div className={styles.splitMain}>
        <div className={styles.toolbar}>
          <span className={styles.groupTitle}>我的商品</span>
          <span className={styles.toolbarMeta}>{myProducts.length} 件</span>
        </div>
        {myProducts.length === 0 ? (
          <div className={styles.empty} data-testid="trade-products-mine-empty">
            还没有上架商品。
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
                    {product.status === 'active' ? '上架中' : '已下架'}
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

type ProductsRole = 'buyer' | 'seller'

export const ProductsTab = ({ role = 'buyer' }: { role?: ProductsRole }) =>
  role === 'seller' ? <SellerProducts /> : <BuyerProducts />

const ProductSubscribeButton = ({ product }: { product: TradeProductDTO }) => {
  const activeId = useChatStore((state) => state.activeId)
  const subscriptions = useTradeStore((state) => state.subscriptions)
  const [busy, setBusy] = useState(false)
  const [statusMsg, setStatusMsg] = useState<string | null>(null)
  const topic = `product:${product.id}:orders`
  const subscribed = subscriptions.some((item) => item.topic === topic)
  return (
    <>
      <Button
        size="s"
        variant="outlined"
        data-testid="trade-product-subscribe-seller"
        disabled={busy}
        onClick={async () => {
          if (busy) {
            return
          }
          if (!activeId) {
            setStatusMsg('请先进入一个聊天会话再订阅订单')
            return
          }
          setBusy(true)
          setStatusMsg(null)
          const result = await subscribeTopic({
            topic,
            from: activeId,
            subid: `orders-${product.id.slice(0, 8)}`,
          })
          setBusy(false)
          setStatusMsg(result.ok ? '已订阅订单' : result.error ?? '订阅失败')
        }}
      >
        {busy ? '订阅中…' : subscribed ? '已订阅订单' : '订阅订单'}
      </Button>
      {statusMsg ? (
        <span className={styles.itemMeta} data-testid="trade-product-subscribe-status">
          {statusMsg}
        </span>
      ) : null}
    </>
  )
}
