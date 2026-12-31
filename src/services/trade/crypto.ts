/**
 * 交易 E2EE 加密原语薄封装（零存储通讯 v1 契约 §4）：
 * 只保留原语（信封加密/解密、规范串签名/验签、公钥校验）；旧交易密钥派生（deriveTradeKeys）、
 * 确认规范串（confirmCanonicalString）、轮换规范串（rotateCanonicalString/signRotate）已随新架构删除
 * （交易确认改为交易密码 verifier（服务端账号属性 trade_password），无服务端密钥注册/无交易签名）。
 */
import {
  E2eeCryptoError,
  base64UrlToBytes as e2eeBase64UrlToBytes,
  bytesToBase64Url as e2eeBytesToBase64Url,
  decryptEnvelope as e2eeDecryptEnvelope,
  encryptEnvelope as e2eeEncryptEnvelope,
  parseEnvelope as e2eeParseEnvelope,
  signCanonical as e2eeSignCanonical,
  validatePublicKey as e2eeValidatePublicKey,
  verifyCanonicalSignature as e2eeVerifyCanonicalSignature,
  type Envelope as E2eeEnvelope,
  type EncryptEnvelopeOptions,
} from '../e2ee/index.js'

export type TradeCryptoError = E2eeCryptoError
export const TradeCryptoError = E2eeCryptoError

export const ENVELOPE_VERSION = 2 as const
export const ENVELOPE_ALG = 'MLKEM768-HKDF-SHA3-AES256GCM' as const
export const ENVELOPE_INFO = 'fde2e-trade-envelope-v2'
export const MAX_ENVELOPE_JSON_BYTES = 64 * 1024

export type Envelope = E2eeEnvelope
export type { EncryptEnvelopeOptions }

export const bytesToBase64Url = e2eeBytesToBase64Url
export const base64UrlToBytes = e2eeBase64UrlToBytes

/** 校验公钥：kind 缺省 'kem'（ML-KEM-768 封装公钥 1184B）；'sign' 为 ML-DSA-65 公钥 1952B。 */
export const validatePublicKey = (value: unknown, kind: 'kem' | 'sign' = 'kem'): boolean =>
  e2eeValidatePublicKey(value, kind)

/** 解析并校验 trade v2 信封形状/大小（≤64KB、v=2、alg、kemCt 1088B、iv 12B、ct≥17B）。 */
export const parseEnvelope = (value: unknown): Envelope | null =>
  e2eeParseEnvelope(value, { purpose: 'trade' })

/** 用接收方 ML-KEM-768 公钥加密任意 JSON payload（trade 信封，≤64KB 上限）。 */
export const encryptEnvelope = (
  recipientPublicKeyEnc: string,
  payload: unknown,
  options: EncryptEnvelopeOptions = {}
): Promise<Envelope> => e2eeEncryptEnvelope('trade', recipientPublicKeyEnc, payload, options)

/** 用本地 ML-KEM-768 私钥解密 trade v2 信封；错误密码/篡改抛 DECRYPT_FAILED，不泄露明文。 */
export const decryptEnvelope = (
  kemSecretKey: Uint8Array,
  envelope: unknown
): Promise<unknown> => e2eeDecryptEnvelope('trade', kemSecretKey, envelope)

/** 对 canonicalString 做 ML-DSA-65 确定性签名 → base64url(3309B)。 */
export const signCanonical = (signSecretKey: Uint8Array, canonicalString: string): string =>
  e2eeSignCanonical(signSecretKey, canonicalString)

/** 验证 ML-DSA-65 签名（1952B 公钥 / 3309B 签名；非法输入返回 false）。 */
export const verifyCanonicalSignature = (
  publicKeySign: string,
  canonicalString: string,
  signatureB64u: string
): boolean => e2eeVerifyCanonicalSignature(publicKeySign, canonicalString, signatureB64u)
