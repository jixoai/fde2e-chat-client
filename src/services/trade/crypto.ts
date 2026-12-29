/**
 * trade-points-p2p 客户端 E2EE 原语（契约 §0 / §6，逐字节一致）。
 *
 * - 密钥派生（交易密码永不离开内存）：PBKDF2-HMAC-SHA256(600k) → seed；
 *   HKDF(seed, salt=accountId, info=...) → encScalar / signScalar；
 *   scalar = (bigint(hkdf32) mod (n-1)) + 1，P-256 未压缩 65 字节公钥 base64url。
 * - 信封：ephemeral P-256 ECDH → sharedX；HKDF(ikm=sharedX, salt=epkPub||recipientPub,
 *   info="fde2e-trade-envelope-v1") → AES-256-GCM（12B iv，AAD 固定串，ct 含 tag）。
 * - 确认/轮换签名：ECDSA P-256 + SHA-256，ASN.1 DER，base64url。
 *
 * 私钥标量（Uint8Array）只在调用方内存中存在，不落盘、不日志、不上传。
 */
import { p256 } from '@noble/curves/nist.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { pbkdf2Async } from '@noble/hashes/pbkdf2.js'
import { sha256 } from '@noble/hashes/sha2.js'
import {
  bytesToHex,
  concatBytes,
  hexToBytes,
  utf8ToBytes,
} from '@noble/hashes/utils.js'

export const ENVELOPE_VERSION = 1 as const
export const ENVELOPE_ALG = 'P256-ECDH-AES-256-GCM' as const
export const ENVELOPE_INFO = 'fde2e-trade-envelope-v1'
export const ENCRYPT_INFO = 'fde2e-trade-enc-p256'
export const SIGN_INFO = 'fde2e-trade-sign-p256'
export const PBKDF2_ITERATIONS = 600_000
export const PBKDF2_SALT_PREFIX = 'fde2e-trade-v1:'
/** 信封 JSON 上限（契约：≤32KB） */
export const MAX_ENVELOPE_JSON_BYTES = 32 * 1024
export const CONFIRM_CANONICAL_PREFIX = 'fde2e-trade-confirm-v1'
export const ROTATE_CANONICAL_PREFIX = 'fde2e-trade-rotate-v1'

export type Envelope = {
  v: typeof ENVELOPE_VERSION
  alg: typeof ENVELOPE_ALG
  /** ephemeral 公钥：未压缩 65 字节点 base64url */
  epk: string
  /** 12 字节随机 iv base64url */
  iv: string
  /** AES-256-GCM 密文 + tag base64url */
  ct: string
}

export class TradeCryptoError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'TradeCryptoError'
    this.code = code
  }
}

export type Base64UrlBytes = Uint8Array<ArrayBuffer>

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/

export const bytesToBase64Url = (bytes: Uint8Array): string => {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export const base64UrlToBytes = (value: string): Base64UrlBytes => {
  if (typeof value !== 'string' || value.length === 0 || !BASE64URL_PATTERN.test(value)) {
    throw new TradeCryptoError('INVALID_BASE64URL', 'base64url 字符串不合法')
  }
  const padded = value.length % 4 === 0 ? value : value + '='.repeat(4 - (value.length % 4))
  let binary: string
  try {
    binary = atob(padded.replace(/-/g, '+').replace(/_/g, '/'))
  } catch {
    throw new TradeCryptoError('INVALID_BASE64URL', 'base64url 解码失败')
  }
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

const utf8 = (value: string): Base64UrlBytes => utf8ToBytes(value)

/** P-256 曲线阶 n */
const CURVE_N = p256.Point.CURVE().n

const bigintTo32Bytes = (value: bigint): Uint8Array<ArrayBuffer> =>
  value >= 0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffn
    ? hexToBytes(value.toString(16).padStart(66, '0'))
    : hexToBytes(value.toString(16).padStart(64, '0'))

const bytesToBigint = (bytes: Uint8Array): bigint => BigInt(`0x${bytesToHex(bytes)}`)

/**
 * HKDF 输出截断到合法 P-256 标量：`scalar = (bigint(hkdf32) mod (n-1)) + 1`。
 * 结果严格落在 [1, n-1]，编码为 32 字节大端。
 */
export const scalarFromHkdf = (hkdfOutput: Uint8Array): Uint8Array<ArrayBuffer> => {
  const raw = bytesToBigint(hkdfOutput)
  const scalar = (raw % (CURVE_N - 1n)) + 1n
  return bigintTo32Bytes(scalar)
}

export type TradeKeys = {
  accountId: string
  /** PBKDF2 中间种子（仅供调试/测试；调用方不应持久化） */
  seed: Uint8Array<ArrayBuffer>
  encScalar: Uint8Array<ArrayBuffer>
  signScalar: Uint8Array<ArrayBuffer>
  publicKeyEnc: string
  publicKeySign: string
  keyFingerprint: string
}

const deriveScalar = (
  seed: Uint8Array,
  accountId: string,
  info: string
): Uint8Array<ArrayBuffer> => {
  const out = hkdf(sha256, seed, utf8(accountId), utf8(info), 32)
  return scalarFromHkdf(out)
}

export const publicKeyFromScalar = (scalar: Uint8Array): string =>
  bytesToBase64Url(p256.getPublicKey(scalar, false))

export const keyFingerprint = (publicKeyEnc: string, publicKeySign: string): string => {
  const enc = base64UrlToBytes(publicKeyEnc)
  const sign = base64UrlToBytes(publicKeySign)
  const digest = sha256(concatBytes(enc, sign))
  return bytesToBase64Url(digest.slice(0, 16))
}

/**
 * 由账号 id 与交易密码确定性派生 enc/sign 私钥与公钥（PBKDF2 600k，异步不阻塞 UI）。
 * 同账号 + 同密码跨设备产生完全相同的公钥与指纹；错误密码会派生出不同公钥。
 */
export const deriveTradeKeys = async (
  accountId: string,
  password: string
): Promise<TradeKeys> => {
  if (!accountId) {
    throw new TradeCryptoError('ACCOUNT_REQUIRED', '缺少账户信息')
  }
  if (!password) {
    throw new TradeCryptoError('PASSWORD_REQUIRED', '请输入交易密码')
  }
  const salt = utf8(`${PBKDF2_SALT_PREFIX}${accountId}`)
  const seed = await pbkdf2Async(sha256, password, salt, {
    c: PBKDF2_ITERATIONS,
    dkLen: 32,
  })
  const encScalar = deriveScalar(seed, accountId, ENCRYPT_INFO)
  const signScalar = deriveScalar(seed, accountId, SIGN_INFO)
  const publicKeyEnc = publicKeyFromScalar(encScalar)
  const publicKeySign = publicKeyFromScalar(signScalar)
  return {
    accountId,
    seed,
    encScalar,
    signScalar,
    publicKeyEnc,
    publicKeySign,
    keyFingerprint: keyFingerprint(publicKeyEnc, publicKeySign),
  }
}

/** 校验 base64url 是否为合法 P-256 未压缩点（65 字节，0x04||X||Y，且在曲线上且非无穷远）。 */
export const validatePublicKey = (value: unknown): boolean => {
  if (typeof value !== 'string' || value.length === 0) {
    return false
  }
  let bytes: Uint8Array
  try {
    bytes = base64UrlToBytes(value)
  } catch {
    return false
  }
  if (bytes.length !== 65 || bytes[0] !== 0x04) {
    return false
  }
  try {
    const point = p256.Point.fromBytes(bytes)
    if (point.is0()) {
      return false
    }
    point.assertValidity()
    return true
  } catch {
    return false
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** 解析并校验客户端/服务端交换的密文信封（形状 + 大小 + 字段长度）。 */
export const parseEnvelope = (value: unknown): Envelope | null => {
  if (!isPlainObject(value)) {
    return null
  }
  if (value.v !== ENVELOPE_VERSION || value.alg !== ENVELOPE_ALG) {
    return null
  }
  const { epk, iv, ct } = value
  if (typeof epk !== 'string' || typeof iv !== 'string' || typeof ct !== 'string') {
    return null
  }
  let epkBytes: Uint8Array
  let ivBytes: Uint8Array
  let ctBytes: Uint8Array
  try {
    epkBytes = base64UrlToBytes(epk)
    ivBytes = base64UrlToBytes(iv)
    ctBytes = base64UrlToBytes(ct)
  } catch {
    return null
  }
  if (epkBytes.length !== 65 || epkBytes[0] !== 0x04) {
    return null
  }
  if (ivBytes.length !== 12) {
    return null
  }
  // GCM tag 16 字节，密文可为空（0 字节 JSON 不可能，但形状上允许 ct 长度 >=16）
  if (ctBytes.length < 16 || ctBytes.length > MAX_ENVELOPE_JSON_BYTES) {
    return null
  }
  let epkPoint: ReturnType<typeof p256.Point.fromBytes>
  try {
    epkPoint = p256.Point.fromBytes(epkBytes)
    epkPoint.assertValidity()
  } catch {
    return null
  }
  let size: number
  try {
    size = utf8ToBytes(JSON.stringify({ v: value.v, alg: value.alg, epk, iv, ct })).length
  } catch {
    return null
  }
  if (size > MAX_ENVELOPE_JSON_BYTES) {
    return null
  }
  return { v: ENVELOPE_VERSION, alg: ENVELOPE_ALG, epk, iv, ct }
}

const importAesKey = (raw: Uint8Array<ArrayBuffer>, usage: KeyUsage[]): Promise<CryptoKey> =>
  crypto.subtle.importKey('raw', raw, 'AES-GCM', false, usage)

const envelopeKey = (
  sharedPoint: Uint8Array<ArrayBuffer>,
  epkBytes: Uint8Array,
  recipientPubBytes: Uint8Array
): Uint8Array<ArrayBuffer> => {
  const sharedX = sharedPoint.slice(1, 33)
  const salt = concatBytes(epkBytes, recipientPubBytes)
  return hkdf(sha256, sharedX, salt, utf8(ENVELOPE_INFO), 32)
}

export type EncryptEnvelopeOptions = {
  /** 测试向量用：固定 ephemeral 标量（32 字节合法标量）；生产不传 */
  ephemeralScalar?: Uint8Array
  /** 测试向量用：固定 12 字节 iv；生产不传 */
  iv?: Uint8Array
}

/**
 * 用接收方 publicKeyEnc（未压缩点 base64url）加密任意 JSON payload。
 * 生成随机 ephemeral P-256 密钥对；输出 v1 信封。
 */
export const encryptEnvelope = async (
  recipientPublicKeyEnc: string,
  payload: unknown,
  options: EncryptEnvelopeOptions = {}
): Promise<Envelope> => {
  if (!validatePublicKey(recipientPublicKeyEnc)) {
    throw new TradeCryptoError('INVALID_PUBLIC_KEY', '接收方公钥不合法')
  }
  const recipientPubBytes = base64UrlToBytes(recipientPublicKeyEnc)
  const ephemeralScalar = options.ephemeralScalar
    ? new Uint8Array(options.ephemeralScalar)
    : p256.utils.randomSecretKey()
  const epkBytes = p256.getPublicKey(ephemeralScalar, false)
  const epk = bytesToBase64Url(epkBytes)
  const sharedPoint = p256.getSharedSecret(ephemeralScalar, recipientPubBytes, false)
  const key = envelopeKey(sharedPoint, epkBytes, recipientPubBytes)
  const iv = options.iv ? new Uint8Array(options.iv) : crypto.getRandomValues(new Uint8Array(12))
  if (iv.length !== 12) {
    throw new TradeCryptoError('INVALID_IV', 'iv 必须为 12 字节')
  }
  let plaintext: string
  try {
    plaintext = JSON.stringify(payload)
  } catch {
    throw new TradeCryptoError('PAYLOAD_NOT_SERIALIZABLE', '待加密数据无法序列化为 JSON')
  }
  if (typeof plaintext !== 'string') {
    plaintext = 'null'
  }
  const plaintextBytes = utf8ToBytes(plaintext)
  if (plaintextBytes.length > MAX_ENVELOPE_JSON_BYTES - 512) {
    throw new TradeCryptoError('ENVELOPE_TOO_LARGE', '待加密数据超过 32KB 上限')
  }
  const aesKey = await importAesKey(key, ['encrypt'])
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: utf8(ENVELOPE_INFO) },
    aesKey,
    plaintextBytes
  )
  const envelope: Envelope = {
    v: ENVELOPE_VERSION,
    alg: ENVELOPE_ALG,
    epk,
    iv: bytesToBase64Url(iv),
    ct: bytesToBase64Url(new Uint8Array(cipher)),
  }
  if (utf8ToBytes(JSON.stringify(envelope)).length > MAX_ENVELOPE_JSON_BYTES) {
    throw new TradeCryptoError('ENVELOPE_TOO_LARGE', '密文信封超过 32KB 上限')
  }
  return envelope
}

/**
 * 用本地 enc 私钥标量解密信封：ECDH(encScalar, epk) → HKDF → AES-256-GCM。
 * 错误密码派生不同私钥 → GCM 认证失败，抛 DECRYPT_FAILED，不泄露明文。
 */
export const decryptEnvelope = async (
  privateScalar: Uint8Array,
  envelope: Envelope | unknown
): Promise<unknown> => {
  const parsed = parseEnvelope(envelope)
  if (!parsed) {
    throw new TradeCryptoError('INVALID_ENVELOPE', '密文信封格式不合法')
  }
  const epkBytes = base64UrlToBytes(parsed.epk)
  const ivBytes = base64UrlToBytes(parsed.iv)
  const ctBytes = base64UrlToBytes(parsed.ct)
  const recipientPubBytes = p256.getPublicKey(privateScalar, false)
  let key: Uint8Array<ArrayBuffer>
  try {
    const sharedPoint = p256.getSharedSecret(privateScalar, epkBytes, false)
    key = envelopeKey(sharedPoint, epkBytes, recipientPubBytes)
  } catch {
    throw new TradeCryptoError('DECRYPT_FAILED', '交易密码不正确或密文已损坏')
  }
  let plaintextBytes: ArrayBuffer
  try {
    const aesKey = await importAesKey(key, ['decrypt'])
    plaintextBytes = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: ivBytes, additionalData: utf8(ENVELOPE_INFO) },
      aesKey,
      ctBytes
    )
  } catch {
    throw new TradeCryptoError('DECRYPT_FAILED', '交易密码不正确或密文已损坏')
  }
  const text = new TextDecoder().decode(new Uint8Array(plaintextBytes))
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new TradeCryptoError('DECRYPT_FAILED', '解密内容不是合法 JSON')
  }
}

/** 确认签名：对 canonicalString 的 UTF-8 字节做 ECDSA P-256 SHA-256（DER，base64url）。 */
export const signCanonical = (
  signPrivateScalar: Uint8Array,
  canonicalString: string
): string => {
  const der = p256.sign(utf8ToBytes(canonicalString), signPrivateScalar, {
    format: 'der',
    lowS: true,
  })
  return bytesToBase64Url(der)
}

export const confirmCanonicalString = (fields: {
  intentId: string
  intentKind: string
  fromAccountId: string
  toAccountId: string
  amountCents: number
  confirmNonce: string
}): string =>
  [
    CONFIRM_CANONICAL_PREFIX,
    fields.intentId,
    fields.intentKind,
    fields.fromAccountId,
    fields.toAccountId,
    String(fields.amountCents),
    fields.confirmNonce,
  ].join('\n')

export const rotateCanonicalString = (
  accountId: string,
  newPublicKeyEnc: string,
  newPublicKeySign: string
): string => [ROTATE_CANONICAL_PREFIX, accountId, newPublicKeyEnc, newPublicKeySign].join('\n')

/** 轮换签名：用旧 sign 私钥标量对轮换规范串签名（DER base64url）。 */
export const signRotate = (
  oldSignPrivateScalar: Uint8Array,
  params: { accountId: string; newPublicKeyEnc: string; newPublicKeySign: string }
): string =>
  signCanonical(
    oldSignPrivateScalar,
    rotateCanonicalString(params.accountId, params.newPublicKeyEnc, params.newPublicKeySign)
  )

/**
 * 客户端独立验签辅助（仅测试/自检用）：验证 DER base64url 签名是否匹配 sign 公钥。
 * 浏览器可改用 WebCrypto：导入 JWK 公钥后 verify `{name:'ECDSA', hash:'SHA-256'}`（注意
 * WebCrypto ECDSA 签名格式是 raw r||s 而非 DER，不能直接喂入 DER）。
 */
export const verifyCanonicalSignature = (
  publicKeySign: string,
  canonicalString: string,
  signatureB64u: string
): boolean => {
  if (!validatePublicKey(publicKeySign)) {
    return false
  }
  try {
    const pubBytes = base64UrlToBytes(publicKeySign)
    const sigDer = base64UrlToBytes(signatureB64u)
    // noble v2 verify 只接受 compact（64 字节 r||s）：将 DER 解析为 compact 再验签
    const compact = p256.Signature.fromBytes(sigDer, 'der').toBytes()
    return p256.verify(compact, utf8ToBytes(canonicalString), pubBytes, {
      format: 'compact',
      lowS: true,
    })
  } catch {
    return false
  }
}
