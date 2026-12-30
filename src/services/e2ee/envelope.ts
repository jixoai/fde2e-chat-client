/**
 * 抗量子混合信封（v2 通用，参数化用途）：
 *   {v, alg:"MLKEM768-HKDF-SHA3-AES256GCM", kemCt, iv, ct}  全部 base64url 无 padding。
 *
 * 加密：ml_kem768.encapsulate(recipientKemPub, msg?) → {cipherText, sharedSecret}
 *   salt = kemCt || recipientKemPub
 *   kek  = HKDF-SHA3-256(ikm=sharedSecret, salt, info=utf8(purpose.info), 32)
 *   ct   = AES-256-GCM(kek, iv 12B, plaintext JSON, AAD=utf8(purpose.info))（含 16B tag）
 * 解密：recipientKemPub = ml_kem768.getPublicKey(kemSecretKey) → decapsulate → 同 HKDF/AAD。
 *
 * 用途：
 *   trade：v=2, info="fde2e-trade-envelope-v2"，信封 JSON ≤64KB（Hive 契约）
 *   dm   ：v=1, info="fde2e-dm-v1"，信封 JSON ≤5.5MB（容纳 ≤4MB 小程序 HTML）
 */
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha3_256 } from '@noble/hashes/sha3.js'
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import {
  AES_GCM_IV_BYTES,
  AES_GCM_TAG_BYTES,
  KEM_CIPHERTEXT_BYTES,
  KEM_PUBLIC_KEY_BYTES,
  validateKemPublicKey,
} from './keys.js'
import {
  base64UrlToBytes,
  bytesToBase64Url,
  concatBytes,
  decodeCanonicalBase64Url,
  utf8,
  utf8Decode,
  utf8ByteLength,
} from './encoding.js'
import type { Bytes } from './encoding.js'
import { E2eeCryptoError } from './errors.js'

export const ENVELOPE_ALG = 'MLKEM768-HKDF-SHA3-AES256GCM' as const

export type EnvelopePurposeName = 'trade' | 'dm'

export type EnvelopePurpose = {
  name: EnvelopePurposeName
  version: 1 | 2
  /** HKDF info 与 AES-GCM AAD */
  info: string
  /** 信封 JSON（compact）最大字节数 */
  maxEnvelopeJsonBytes: number
  /** 明文 JSON 最大字节数：信封 JSON 上限中扣除 kemCt/iv/JSON 包装后按 base64 4/3 膨胀反推 */
  maxPlaintextBytes: number
}

/** kemCt(1451) + iv(16) + v/alg/键名/引号约 85 字节，取 1600 留余量 */
const KEM_ENVELOPE_WRAPPER_BYTES = 1600

/** 信封 JSON 上限对应的最大明文 JSON 字节数（ct = 明文 + 16B GCM tag，base64 膨胀 4/3）。 */
const maxPlaintextForEnvelopeLimit = (maxEnvelopeJsonBytes: number): number =>
  Math.floor(((maxEnvelopeJsonBytes - KEM_ENVELOPE_WRAPPER_BYTES) * 3) / 4) - AES_GCM_TAG_BYTES

export const TRADE_ENVELOPE_PURPOSE: EnvelopePurpose = {
  name: 'trade',
  version: 2,
  info: 'fde2e-trade-envelope-v2',
  maxEnvelopeJsonBytes: 64 * 1024,
  maxPlaintextBytes: maxPlaintextForEnvelopeLimit(64 * 1024),
}

export const DM_ENVELOPE_PURPOSE: EnvelopePurpose = {
  name: 'dm',
  version: 1,
  info: 'fde2e-dm-v1',
  maxEnvelopeJsonBytes: Math.floor(5.5 * 1024 * 1024),
  maxPlaintextBytes: maxPlaintextForEnvelopeLimit(Math.floor(5.5 * 1024 * 1024)),
}

export const ENVELOPE_PURPOSES: Record<EnvelopePurposeName, EnvelopePurpose> = {
  trade: TRADE_ENVELOPE_PURPOSE,
  dm: DM_ENVELOPE_PURPOSE,
}

export type Envelope = {
  v: 1 | 2
  alg: typeof ENVELOPE_ALG
  /** 1088 字节 ML-KEM-768 密文 base64url */
  kemCt: string
  /** 12 字节 iv base64url */
  iv: string
  /** AES-256-GCM 密文 + 16B tag base64url */
  ct: string
}

export type PurposeInput = EnvelopePurpose | EnvelopePurposeName

const resolvePurpose = (purpose: PurposeInput): EnvelopePurpose =>
  typeof purpose === 'string' ? ENVELOPE_PURPOSES[purpose] : purpose

/** 信封用途判定（按 v/alg 推断，仅支持已定义用途）。 */
export const inferEnvelopePurpose = (value: unknown): EnvelopePurpose | null => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }
  const record = value as Record<string, unknown>
  if (record.alg !== ENVELOPE_ALG) {
    return null
  }
  if (record.v === 2) {
    return TRADE_ENVELOPE_PURPOSE
  }
  if (record.v === 1) {
    return DM_ENVELOPE_PURPOSE
  }
  return null
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export type ParseEnvelopeOptions = {
  /** 若给出，除形状校验外还核对 v/alg 与用途一致（默认要求严格匹配）。 */
  purpose?: PurposeInput
  /** 默认 true：要求 v/alg 与给定用途一致；false 时只做通用形状校验。 */
  strictPurpose?: boolean
}

/**
 * 解析并校验信封形状/长度/大小；非法返回 null（不抛异常）。
 * - v/alg 与用途一致（strictPurpose，默认 true；purpose 缺省时按 v/alg 推断用途做上限判断）
 * - kemCt 1088B、iv 12B、ct ≥17B（16B GCM tag + ≥1B 密文）
 * - 三个字段均为规范 base64url 无 padding；整体 JSON ≤ 用途上限
 */
export const parseEnvelope = (
  value: unknown,
  options: ParseEnvelopeOptions = {}
): Envelope | null => {
  if (!isPlainObject(value)) {
    return null
  }
  const purpose =
    options.purpose !== undefined
      ? resolvePurpose(options.purpose)
      : inferEnvelopePurpose(value)
  if (!purpose) {
    return null
  }
  if (options.strictPurpose !== false && options.purpose !== undefined) {
    if (value.v !== purpose.version || value.alg !== ENVELOPE_ALG) {
      return null
    }
  }
  if (value.v !== purpose.version || value.alg !== ENVELOPE_ALG) {
    return null
  }
  const { kemCt, iv, ct } = value
  const kemCtBytes = decodeCanonicalBase64Url(kemCt)
  const ivBytes = decodeCanonicalBase64Url(iv)
  const ctBytes = decodeCanonicalBase64Url(ct)
  if (!kemCtBytes || kemCtBytes.length !== KEM_CIPHERTEXT_BYTES) {
    return null
  }
  if (!ivBytes || ivBytes.length !== AES_GCM_IV_BYTES) {
    return null
  }
  if (!ctBytes || ctBytes.length < AES_GCM_TAG_BYTES + 1) {
    return null
  }
  if (ctBytes.length > purpose.maxEnvelopeJsonBytes) {
    return null
  }
  let size: number
  try {
    size = utf8ByteLength(JSON.stringify({ v: value.v, alg: value.alg, kemCt, iv, ct }))
  } catch {
    return null
  }
  if (size > purpose.maxEnvelopeJsonBytes) {
    return null
  }
  return {
    v: purpose.version,
    alg: ENVELOPE_ALG,
    kemCt: kemCt as string,
    iv: iv as string,
    ct: ct as string,
  }
}

export type EncryptEnvelopeOptions = {
  /** 测试向量用：固定 32 字节 KEM 封装随机数（msg）；生产不传 */
  msg?: Uint8Array
  /** 测试向量用：固定 12 字节 iv；生产不传 */
  iv?: Uint8Array
}

const importAesKey = (raw: Bytes, usage: KeyUsage[]): Promise<CryptoKey> =>
  crypto.subtle.importKey('raw', raw, 'AES-GCM', false, usage)

const deriveKek = (
  sharedSecret: Uint8Array,
  kemCt: Uint8Array,
  recipientKemPub: Uint8Array,
  purpose: EnvelopePurpose
): Bytes => {
  const salt = concatBytes(kemCt, recipientKemPub)
  return hkdf(sha3_256, sharedSecret, salt, utf8(purpose.info), 32)
}

/**
 * 用接收方 ML-KEM-768 公钥（base64url）加密任意 JSON payload，输出该用途信封。
 * 信封 JSON 超过用途上限抛 ENVELOPE_TOO_LARGE；接收方公钥非法抛 INVALID_PUBLIC_KEY。
 */
export const encryptEnvelope = async (
  purpose: PurposeInput,
  recipientPublicKeyEnc: string,
  payload: unknown,
  options: EncryptEnvelopeOptions = {}
): Promise<Envelope> => {
  const resolved = resolvePurpose(purpose)
  if (!validateKemPublicKey(recipientPublicKeyEnc)) {
    throw new E2eeCryptoError('INVALID_PUBLIC_KEY', '接收方公钥不合法')
  }
  const recipientPubBytes = base64UrlToBytes(recipientPublicKeyEnc)
  if (recipientPubBytes.length !== KEM_PUBLIC_KEY_BYTES) {
    throw new E2eeCryptoError('INVALID_PUBLIC_KEY', '接收方公钥不合法')
  }
  const iv = options.iv ? new Uint8Array(options.iv) : crypto.getRandomValues(new Uint8Array(12))
  if (iv.length !== AES_GCM_IV_BYTES) {
    throw new E2eeCryptoError('INVALID_IV', 'iv 必须为 12 字节')
  }
  let msg: Uint8Array | undefined
  if (options.msg) {
    msg = new Uint8Array(options.msg)
    if (msg.length !== 32) {
      throw new E2eeCryptoError('INVALID_MSG', 'KEM 封装随机数必须为 32 字节')
    }
  }
  let plaintext: string
  try {
    plaintext = JSON.stringify(payload)
  } catch {
    throw new E2eeCryptoError('PAYLOAD_NOT_SERIALIZABLE', '待加密数据无法序列化为 JSON')
  }
  if (typeof plaintext !== 'string') {
    plaintext = 'null'
  }
  const plaintextBytes = utf8(plaintext)
  if (plaintextBytes.length > resolved.maxPlaintextBytes) {
    throw new E2eeCryptoError('ENVELOPE_TOO_LARGE', `待加密数据超过 ${Math.floor(resolved.maxEnvelopeJsonBytes / 1024)}KB 上限`)
  }
  let kemCtBytes: Uint8Array<ArrayBuffer>
  let sharedSecret: Uint8Array<ArrayBuffer>
  try {
    const encapsulated = ml_kem768.encapsulate(recipientPubBytes, msg)
    kemCtBytes = encapsulated.cipherText
    sharedSecret = encapsulated.sharedSecret
  } catch {
    throw new E2eeCryptoError('INVALID_PUBLIC_KEY', '接收方公钥不合法')
  }
  const kek = deriveKek(sharedSecret, kemCtBytes, recipientPubBytes, resolved)
  const aesKey = await importAesKey(kek, ['encrypt'])
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: utf8(resolved.info) },
    aesKey,
    plaintextBytes
  )
  const envelope: Envelope = {
    v: resolved.version,
    alg: ENVELOPE_ALG,
    kemCt: bytesToBase64Url(kemCtBytes),
    iv: bytesToBase64Url(iv),
    ct: bytesToBase64Url(new Uint8Array(cipher)),
  }
  if (utf8ByteLength(JSON.stringify(envelope)) > resolved.maxEnvelopeJsonBytes) {
    throw new E2eeCryptoError('ENVELOPE_TOO_LARGE', '密文信封超过上限')
  }
  return envelope
}

/**
 * 用本地 ML-KEM-768 私钥解密信封：getPublicKey → decapsulate → HKDF → AES-256-GCM。
 * 错误密码派生不同私钥 → GCM 认证失败，抛 DECRYPT_FAILED，不泄露明文。
 */
export const decryptEnvelope = async (
  purpose: PurposeInput,
  kemSecretKey: Uint8Array,
  envelope: unknown
): Promise<unknown> => {
  const resolved = resolvePurpose(purpose)
  const parsed = parseEnvelope(envelope, { purpose: resolved })
  if (!parsed) {
    throw new E2eeCryptoError('INVALID_ENVELOPE', '密文信封格式不合法')
  }
  const kemCtBytes = base64UrlToBytes(parsed.kemCt)
  const ivBytes = base64UrlToBytes(parsed.iv)
  const ctBytes = base64UrlToBytes(parsed.ct)
  let recipientPubBytes: Uint8Array<ArrayBuffer>
  let sharedSecret: Uint8Array<ArrayBuffer>
  try {
    recipientPubBytes = ml_kem768.getPublicKey(kemSecretKey)
    sharedSecret = ml_kem768.decapsulate(kemCtBytes, kemSecretKey)
  } catch {
    throw new E2eeCryptoError('DECRYPT_FAILED', '交易密码不正确或密文已损坏')
  }
  const kek = deriveKek(sharedSecret, kemCtBytes, recipientPubBytes, resolved)
  let plaintextBytes: ArrayBuffer
  try {
    const aesKey = await importAesKey(kek, ['decrypt'])
    plaintextBytes = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: ivBytes, additionalData: utf8(resolved.info) },
      aesKey,
      ctBytes
    )
  } catch {
    throw new E2eeCryptoError('DECRYPT_FAILED', '交易密码不正确或密文已损坏')
  }
  const text = utf8Decode(new Uint8Array(plaintextBytes))
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new E2eeCryptoError('DECRYPT_FAILED', '解密内容不是合法 JSON')
  }
}
