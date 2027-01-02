/**
 * 上架交接深链解析（跨仓契约：chat 客户端侧）。
 *
 * 深链：`#/?panel=trade&tab=products&listing=<listing>`（可叠在 `#/s/<id>` 上）。
 * `<listing>` = base64url（无 padding）编码的 UTF-8 JSON：
 *   {"v":1,"productName":"...","description":"可选","seller":"alice","priceCents":100,
 *    "tiers":[{"label":"...","priceCents":100}]}
 *
 * 规则：
 * - `priceCents` 有效（正整数且在上架表单范围内）则用它；否则取 `tiers[0].priceCents`；
 *   都无效 → 非法 listing。
 * - `tiers` 可选：chat 商品模型无档位，仅用价格与名称（描述可选）；`seller` 仅用于校验提示，
 *   不用于自动登录。
 * - 所有非法输入（base64 非法、UTF-8 非法、JSON 非法、v≠1、价格非法、字段超长/缺失、tiers 形状非法）
 *   都返回可读错误，不抛出异常。
 */
export type ListingTier = { label: string; priceCents: number }

export type ListingHandoff = {
  v: 1
  productName: string
  description?: string
  seller: string
  /** 最终生效价格（priceCents 优先，其次 tiers[0].priceCents） */
  priceCents: number
  tiers?: ListingTier[]
}

export type ListingDecodeResult =
  | { ok: true; listing: ListingHandoff }
  | { ok: false; error: string }

/** 与上架表单一致的价格范围（积分=分） */
export const LISTING_PRICE_MIN = 1
export const LISTING_PRICE_MAX = 100000000
/** listing 原始字符串上限（防超长 payload） */
export const LISTING_RAW_MAX_LENGTH = 8192
export const LISTING_NAME_MAX_LENGTH = 80
export const LISTING_DESC_MAX_LENGTH = 500
export const LISTING_SELLER_MAX_LENGTH = 64
export const LISTING_TIERS_MAX = 20

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/

const isValidPrice = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= LISTING_PRICE_MIN &&
  value <= LISTING_PRICE_MAX

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** base64url（无 padding）→ UTF-8 字符串；非法时返回 null（不抛异常） */
const decodeBase64UrlUtf8 = (raw: string): string | null => {
  if (!BASE64URL_RE.test(raw) || raw.length % 4 === 1) {
    return null
  }
  try {
    const normalized = raw.replace(/-/g, '+').replace(/_/g, '/')
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

const decodeListingObject = (parsed: unknown): ListingDecodeResult => {
  if (!isRecord(parsed)) {
    return { ok: false, error: '上架包内容不是 JSON 对象' }
  }
  if (parsed.v !== 1) {
    return { ok: false, error: `上架包版本不受支持（v=${String(parsed.v)}）` }
  }
  if (typeof parsed.productName !== 'string') {
    return { ok: false, error: '上架包缺少商品名称（productName）' }
  }
  const productName = parsed.productName.trim()
  if (!productName) {
    return { ok: false, error: '上架包的商品名称为空' }
  }
  if (productName.length > LISTING_NAME_MAX_LENGTH) {
    return { ok: false, error: `商品名称过长（最多 ${LISTING_NAME_MAX_LENGTH} 字）` }
  }
  let description: string | undefined
  if (parsed.description !== undefined) {
    if (typeof parsed.description !== 'string') {
      return { ok: false, error: '上架包描述（description）不是字符串' }
    }
    const trimmed = parsed.description.trim()
    if (trimmed.length > LISTING_DESC_MAX_LENGTH) {
      return { ok: false, error: `商品描述过长（最多 ${LISTING_DESC_MAX_LENGTH} 字）` }
    }
    if (trimmed) {
      description = trimmed
    }
  }
  if (typeof parsed.seller !== 'string') {
    return { ok: false, error: '上架包缺少卖家（seller）' }
  }
  const seller = parsed.seller.trim().replace(/^@/, '')
  if (!seller) {
    return { ok: false, error: '上架包卖家（seller）为空' }
  }
  if (seller.length > LISTING_SELLER_MAX_LENGTH) {
    return { ok: false, error: `卖家用户名过长（最多 ${LISTING_SELLER_MAX_LENGTH} 字）` }
  }
  let tiers: ListingTier[] | undefined
  if (parsed.tiers !== undefined) {
    if (!Array.isArray(parsed.tiers)) {
      return { ok: false, error: '上架包档位（tiers）不是数组' }
    }
    if (parsed.tiers.length > LISTING_TIERS_MAX) {
      return { ok: false, error: `上架包档位过多（最多 ${LISTING_TIERS_MAX} 档）` }
    }
    const parsedTiers: ListingTier[] = []
    for (const item of parsed.tiers) {
      if (!isRecord(item) || typeof item.label !== 'string' || !item.label.trim()) {
        return { ok: false, error: '上架包档位缺少标签（label）' }
      }
      if (!isValidPrice(item.priceCents)) {
        return { ok: false, error: '上架包档位价格非法' }
      }
      parsedTiers.push({ label: item.label.trim(), priceCents: item.priceCents })
    }
    if (parsedTiers.length > 0) {
      tiers = parsedTiers
    }
  }
  const directPrice = isValidPrice(parsed.priceCents) ? parsed.priceCents : null
  const tierPrice = tiers && tiers.length > 0 ? tiers[0].priceCents : null
  const priceCents = directPrice ?? tierPrice
  if (priceCents === null) {
    return { ok: false, error: '上架包价格非法（priceCents 与 tiers[0].priceCents 均无效）' }
  }
  return {
    ok: true,
    listing: {
      v: 1,
      productName,
      ...(description !== undefined ? { description } : {}),
      seller,
      priceCents,
      ...(tiers !== undefined ? { tiers } : {}),
    },
  }
}

/** 解码并校验 listing 参数；非法返回可读错误，绝不抛异常。 */
export const decodeListing = (raw: string | null | undefined): ListingDecodeResult => {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { ok: false, error: '缺少上架包参数（listing）' }
  }
  if (raw.length > LISTING_RAW_MAX_LENGTH) {
    return { ok: false, error: '上架包参数过长' }
  }
  const text = decodeBase64UrlUtf8(raw)
  if (text === null) {
    return { ok: false, error: '上架包编码非法（base64url 或 UTF-8 无效）' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, error: '上架包内容不是合法 JSON' }
  }
  try {
    return decodeListingObject(parsed)
  } catch {
    return { ok: false, error: '上架包解析失败' }
  }
}

/** 卖家校验：返回不一致提示；一致/未提供 seller/未登录（username 为 null）时返回 null。 */
export const listingSellerMismatch = (
  listing: Pick<ListingHandoff, 'seller'>,
  currentUsername: string | null | undefined
): string | null => {
  if (!listing.seller || !currentUsername) {
    return null
  }
  const expected = listing.seller.trim().replace(/^@/, '').toLowerCase()
  const actual = currentUsername.trim().replace(/^@/, '').toLowerCase()
  if (!expected || !actual || expected === actual) {
    return null
  }
  return `该上架包属于 @${listing.seller}，你当前是 @${currentUsername}`
}


const PENDING_KEY = 'trade:listing:pending:v1'

/** 记住尚未消费的上架交接包（sessionStorage，跨 OIDC 跳转/刷新保留；成功后清除）。 */
export const rememberPendingListing = (raw: string): void => {
  try {
    sessionStorage.setItem(PENDING_KEY, JSON.stringify({ raw, at: Date.now() }))
  } catch {
    // 隐私模式/存储被禁：不影响当前页面内的预填
  }
}

export const recallPendingListing = (): string | null => {
  try {
    const text = sessionStorage.getItem(PENDING_KEY)
    if (!text) {
      return null
    }
    const parsed: unknown = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object') {
      return null
    }
    const raw = (parsed as { raw?: unknown }).raw
    return typeof raw === 'string' && raw !== '' ? raw : null
  } catch {
    return null
  }
}

export const forgetPendingListing = (): void => {
  try {
    sessionStorage.removeItem(PENDING_KEY)
  } catch {
    // ignore
  }
}
