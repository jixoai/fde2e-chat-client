/**
 * trade-points-p2p 客户端 E2EE 原语 v2（契约 §5.1，抗量子，零 P-256 兼容）。
 *
 * 本文件是 `src/services/e2ee/` 的 trade 用途薄封装：
 * - 派生：`deriveTradeKeys` → `deriveE2EEKeys`（PBKDF2 → HKDF-SHA3-256 → ML-KEM-768 / ML-DSA-65）；
 * - 信封：`{v:2, alg:'MLKEM768-HKDF-SHA3-AES256GCM', kemCt, iv, ct}`，info/AAD=`fde2e-trade-envelope-v2`，
 *   信封 JSON ≤64KB（Hive 契约）；
 * - 确认/轮换规范串：`fde2e-trade-confirm-v2` / `fde2e-trade-rotate-v2`，ML-DSA-65 确定性 3309B 签名。
 *
 * 私钥（kemSecretKey/signSecretKey Uint8Array）只在调用方内存中存在，不落盘、不日志、不上传。
 */
import {
  E2eeCryptoError,
  bytesToBase64Url as e2eeBytesToBase64Url,
  base64UrlToBytes as e2eeBase64UrlToBytes,
  decryptEnvelope as e2eeDecryptEnvelope,
  deriveE2EEKeys,
  encryptEnvelope as e2eeEncryptEnvelope,
  keyFingerprint as e2eeKeyFingerprint,
  parseEnvelope as e2eeParseEnvelope,
  signCanonical as e2eeSignCanonical,
  validatePublicKey as e2eeValidatePublicKey,
  verifyCanonicalSignature as e2eeVerifyCanonicalSignature,
  type E2eeKeys,
  type Envelope as E2eeEnvelope,
  type EncryptEnvelopeOptions,
} from '../e2ee/index.js'

export type TradeCryptoError = E2eeCryptoError
export const TradeCryptoError = E2eeCryptoError

export const ENVELOPE_VERSION = 2 as const
export const ENVELOPE_ALG = 'MLKEM768-HKDF-SHA3-AES256GCM' as const
export const ENVELOPE_INFO = 'fde2e-trade-envelope-v2'
export const MAX_ENVELOPE_JSON_BYTES = 64 * 1024
export const CONFIRM_CANONICAL_PREFIX = 'fde2e-trade-confirm-v2'
export const ROTATE_CANONICAL_PREFIX = 'fde2e-trade-rotate-v2'

export type Envelope = E2eeEnvelope
export type { EncryptEnvelopeOptions }
export type TradeKeys = E2eeKeys

export const bytesToBase64Url = e2eeBytesToBase64Url
export const base64UrlToBytes = e2eeBase64UrlToBytes

/** 由账号 id 与交易密码确定性派生 ML-KEM-768 / ML-DSA-65 密钥对与指纹（PBKDF2 600k 异步）。 */
export const deriveTradeKeys = (accountId: string, password: string): Promise<TradeKeys> =>
  deriveE2EEKeys(accountId, password)

/** 校验公钥：kind 缺省 'kem'（ML-KEM-768 封装公钥 1184B）；'sign' 为 ML-DSA-65 公钥 1952B。 */
export const validatePublicKey = (value: unknown, kind: 'kem' | 'sign' = 'kem'): boolean =>
  e2eeValidatePublicKey(value, kind)

export const keyFingerprint = e2eeKeyFingerprint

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

/** 轮换签名：用旧 ML-DSA-65 sign 私钥对轮换规范串签名。 */
export const signRotate = (
  oldSignSecretKey: Uint8Array,
  params: { accountId: string; newPublicKeyEnc: string; newPublicKeySign: string }
): string =>
  signCanonical(
    oldSignSecretKey,
    rotateCanonicalString(params.accountId, params.newPublicKeyEnc, params.newPublicKeySign)
  )

/** 验证 ML-DSA-65 签名（1952B 公钥 / 3309B 签名；非法输入返回 false）。 */
export const verifyCanonicalSignature = (
  publicKeySign: string,
  canonicalString: string,
  signatureB64u: string
): boolean => e2eeVerifyCanonicalSignature(publicKeySign, canonicalString, signatureB64u)
