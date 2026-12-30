/**
 * 抗量子 E2EE 通用原语（零存储通讯 v1）：
 * ML-KEM-768 + ML-DSA-65 + HKDF-SHA3-256 + AES-256-GCM + 随机配对密钥 + 本地 KEK/verifier + 日志哈希链。
 * 零 P-256 兼容；旧密码派生全局密钥对已删除。
 */
export {
  KEM_PUBLIC_KEY_BYTES,
  KEM_SECRET_KEY_BYTES,
  KEM_CIPHERTEXT_BYTES,
  SIGN_PUBLIC_KEY_BYTES,
  SIGN_SECRET_KEY_BYTES,
  SIGNATURE_BYTES,
  AES_GCM_IV_BYTES,
  AES_GCM_TAG_BYTES,
  ALGORITHM_SUITE,
  keyFingerprint,
  computeFingerprintSafe,
  validateKemPublicKey,
  validateSignPublicKey,
  validatePublicKey,
  validateKeyPair,
} from './keys.js'
export {
  ENVELOPE_ALG,
  TRADE_ENVELOPE_PURPOSE,
  DM_ENVELOPE_PURPOSE,
  ENVELOPE_PURPOSES,
  parseEnvelope,
  encryptEnvelope,
  decryptEnvelope,
  inferEnvelopePurpose,
  type Envelope,
  type EnvelopePurpose,
  type EnvelopePurposeName,
  type EncryptEnvelopeOptions,
  type ParseEnvelopeOptions,
} from './envelope.js'
export {
  LOCAL_VAULT_SALT_PREFIX,
  LOCAL_VAULT_PBKDF2_ITERATIONS,
  TRADE_VERIFIER_PBKDF2_ITERATIONS,
  TRADE_VERIFIER_SALT_PREFIX,
  generateKeyPair,
  randomNonce,
  createTradeVerifier,
  verifyTradeVerifier,
  deriveLocalVaultKek,
  wrapSecret,
  unwrapSecret,
  unlockKeyPair,
  keyFingerprintOf,
  type KeyPair,
  type TradeVerifier,
} from './random.js'
export { signCanonical, verifyCanonicalSignature } from './signature.js'
export {
  DM_LOG_CHAIN_PREFIX,
  DM_LOG_TYPES,
  stableJson,
  sha3Base64Url,
  computePayloadHash,
  computeEnvelopeHash,
  logCanonicalString,
  computeLogHash,
  createSignedLogRecord,
  validateLogRecordShape,
  verifyLogChain,
  type DmLogType,
  type DmLogRecord,
  type SignLogInput,
  type LogChainVerifyResult,
} from './logChain.js'
export {
  bytesToBase64Url,
  base64UrlToBytes,
  decodeCanonicalBase64Url,
  utf8,
  utf8Decode,
  utf8ByteLength,
  concatBytes,
  equalBytes,
  type Bytes,
} from './encoding.js'
export { E2eeCryptoError } from './errors.js'
