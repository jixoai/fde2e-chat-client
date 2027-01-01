/**
 * 充值自动选金额（纯函数 + 可注入下单的编排，Node 可测）：
 * 池为空（或服务端 400 manualAmountRequired）时，客户端从商品原价起按尾数顺序
 * 在 [minPayableCents, maxPayableCents] 内自动选金额下单；金额被占用（409 冷却）
 * 时换下一个候选重试，全部占用返回可读错误。
 */

export type RechargeAmountProduct = {
  id?: string
  priceCents: number
  minPayableCents?: number
  maxPayableCents?: number
  qrPoolCount?: number
}

export type PayableRange = {
  minPayableCents: number
  maxPayableCents: number
}

export type RechargeOrderAttempt = {
  amountCents?: number
  replace: boolean
  attempt: number
}

export type AutoRechargeOrderResult<T> =
  | { status: 'created'; order: T; amountCents?: number }
  | { status: 'active-order'; order: T; error: unknown }
  | { status: 'failed'; reason: 'busy-exhausted' | 'error'; error?: unknown }
  | { status: 'cancelled' }

/** 每次下单尝试的幂等键 tag（含 amountCents/replace/attempt：换候选金额必须换幂等键）。 */
export const rechargeIdempotencyTag = (productId: string, attempt: RechargeOrderAttempt): string =>
  `${productId}:${attempt.amountCents ?? ''}:${attempt.replace ? 'r' : ''}:${attempt.attempt}`

/** 原价两侧可调整的尾数槽位（与后端 ProductTailMinSlot/MaxSlot = ±10 对齐） */
const TAIL_SLOTS = 10

const readRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const readErrorDetails = (err: unknown): Record<string, unknown> | null => {
  const record = readRecord(err)
  return record ? readRecord(record.details) : null
}

const readErrorStatus = (err: unknown): number | undefined => {
  const status = readRecord(err)?.status
  return typeof status === 'number' && Number.isFinite(status) ? status : undefined
}

/** 解析可支付范围：显式 override（服务端 400 下发）优先，否则商品自带的 min/max 或原价 ±0.10。 */
export const resolvePayableRange = (
  product: RechargeAmountProduct,
  override?: PayableRange | null
): PayableRange => {
  const rawMin = override?.minPayableCents ?? product.minPayableCents
  const rawMax = override?.maxPayableCents ?? product.maxPayableCents
  const min =
    typeof rawMin === 'number' && Number.isFinite(rawMin)
      ? Math.max(1, Math.ceil(rawMin))
      : Math.max(1, product.priceCents - TAIL_SLOTS)
  const max =
    typeof rawMax === 'number' && Number.isFinite(rawMax)
      ? Math.floor(rawMax)
      : product.priceCents + TAIL_SLOTS
  return { minPayableCents: min, maxPayableCents: max }
}

/**
 * 候选金额（按尝试顺序）：原价 → 原价-1..-10 → 原价+1..+10；
 * 过滤到 [minPayableCents, maxPayableCents] 且 ≥1，并去重。
 */
export const rechargeAmountCandidates = (
  product: RechargeAmountProduct,
  rangeOverride?: PayableRange | null
): number[] => {
  const { minPayableCents: min, maxPayableCents: max } = resolvePayableRange(product, rangeOverride)
  const offsets = [0]
  for (let delta = 1; delta <= TAIL_SLOTS; delta += 1) {
    offsets.push(-delta)
  }
  for (let delta = 1; delta <= TAIL_SLOTS; delta += 1) {
    offsets.push(delta)
  }
  const seen = new Set<number>()
  const candidates: number[] = []
  for (const offset of offsets) {
    const cents = product.priceCents + offset
    if (!Number.isSafeInteger(cents) || cents < 1 || cents < min || cents > max) {
      continue
    }
    if (seen.has(cents)) {
      continue
    }
    seen.add(cents)
    candidates.push(cents)
  }
  return candidates
}

/** 从 409 的 details 中取出 activeOrder（已有充值中订单）。 */
export const extractActiveOrder = <T = unknown>(err: unknown): T | null => {
  const active = readErrorDetails(err)?.activeOrder
  const record = readRecord(active)
  if (record && typeof record.id === 'string' && typeof record.status === 'string') {
    return record as unknown as T
  }
  return null
}

/** 409「该金额正在被占用或冷却中」：自动选金额时换下一个候选重试。 */
export const isAmountBusyError = (err: unknown): boolean => {
  if (readErrorStatus(err) !== 409) {
    return false
  }
  if (extractActiveOrder(err)) {
    return false
  }
  const message = readRecord(err)?.message
  if (typeof message !== 'string') {
    return false
  }
  return (
    message.includes('该金额正在被占用') ||
    message.includes('冷却') ||
    /amount\b.*\b(busy|in use|locked)/i.test(message)
  )
}

/** 从 400 的 details 中取出手动金额范围（manualAmountRequired；客户端据此自动选金额）。 */
export const extractPayableRange = (err: unknown): PayableRange | null => {
  const status = readErrorStatus(err)
  if (status !== undefined && status !== 400) {
    return null
  }
  const details = readErrorDetails(err)
  if (!details || details.manualAmountRequired !== true) {
    return null
  }
  const min = details.minPayableCents
  const max = details.maxPayableCents
  if (typeof min !== 'number' || typeof max !== 'number' || !Number.isFinite(min) || !Number.isFinite(max)) {
    return null
  }
  return { minPayableCents: Math.max(1, Math.ceil(min)), maxPayableCents: Math.floor(max) }
}

/**
 * 自动选金额下单编排：
 * - tryPoolFirst=true（池可用）：先不带 amountCents 让服务端从池中分配尾数金额；
 * - tryPoolFirst=false（池为空）：直接从候选原价起显式带 amountCents 下单；
 * - 任意一次返回 400 manualAmountRequired（带 range）→ 采用服务端 range 重算候选并自动选金额；
 * - 409 金额被占用 → 换下一个候选（每次候选的 idempotencyKey 由调用方按金额生成，互不复用）；
 * - 409 activeOrder → 立即返回 active-order（调用方展示继续/替换确认面板，不再重试）；
 * - replace=true 时每次候选尝试都带 replace：后端先校验金额占用/范围无误后才取消旧单，
 *   所以第一次被占用时旧单仍在，后续候选必须继续带 replace 才能取消旧单；成功一次后旧单
 *   已取消，重复 replace 在无活跃订单时无副作用（不会重复取消/报错）。
 * - 全部候选被占用/范围内无候选 → failed busy-exhausted（调用方展示可读文案）。
 */
export const createRechargeOrderAutoAmount = async <T>(params: {
  product: RechargeAmountProduct
  replace?: boolean
  tryPoolFirst?: boolean
  createOrder: (attempt: RechargeOrderAttempt) => Promise<T>
  isCancelled?: () => boolean
}): Promise<AutoRechargeOrderResult<T>> => {
  const replace = params.replace === true
  const tried = new Set<number>()
  let range: PayableRange | null = null
  let attempt = 0
  let lastError: unknown

  const tryAttempt = async (amountCents?: number): Promise<AutoRechargeOrderResult<T> | null> => {
    if (params.isCancelled?.()) {
      return { status: 'cancelled' }
    }
    if (typeof amountCents === 'number') {
      tried.add(amountCents)
    }
    try {
      const order = await params.createOrder({ amountCents, replace, attempt })
      attempt += 1
      return { status: 'created', order, amountCents }
    } catch (err) {
      attempt += 1
      lastError = err
      const active = extractActiveOrder<T>(err)
      if (active) {
        return { status: 'active-order', order: active, error: err }
      }
      if (isAmountBusyError(err)) {
        return null
      }
      const serverRange = extractPayableRange(err)
      if (serverRange) {
        range = serverRange
        return null
      }
      return { status: 'failed', reason: 'error', error: err }
    }
  }

  if (params.tryPoolFirst) {
    const poolResult = await tryAttempt()
    if (poolResult) {
      return poolResult
    }
  }

  for (;;) {
    if (params.isCancelled?.()) {
      return { status: 'cancelled' }
    }
    const candidates = rechargeAmountCandidates(params.product, range).filter((amount) => !tried.has(amount))
    if (candidates.length === 0) {
      return { status: 'failed', reason: 'busy-exhausted', error: lastError }
    }
    const result = await tryAttempt(candidates[0])
    if (result) {
      return result
    }
  }
}
