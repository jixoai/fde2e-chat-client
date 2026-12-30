/**
 * 抗量子 E2EE 通用原语（change chat-contacts-e2ee-messaging）：
 * ML-KEM-768 + ML-DSA-65 + HKDF-SHA3-256 + AES-256-GCM + 确定性派生 + 日志哈希链。
 * trade 与 DM 共用同一身份/公钥对；零 P-256 兼容。
 */
export {
  E2EE_PBKDF2_ITERATIONS,
  E2EE_SALT_PREFIX,
  E2EE_KEM_SEED_INFO,
  E2EE_SIGN_SEED_INFO,
  KEM_PUBLIC_KEY_BYTES,
  KEM_SECRET_KEY_BYTES,
  KEM_CIPHERTEXT_BYTES,
  SIGN_PUBLIC_KEY_BYTES,
  SIGN_SECRET_KEY_BYTES,
  SIGNATURE_BYTES,
  AES_GCM_IV_BYTES,
  AES_GCM_TAG_BYTES,
  ALGORITHM_SUITE,
  deriveE2EEKeys,
  keyFingerprint,
  computeFingerprintSafe,
  validateKemPublicKey,
  validateSignPublicKey,
  validatePublicKey,
  validateKeyPair,
  type E2eeKeys,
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
