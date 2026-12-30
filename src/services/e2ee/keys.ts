/**
 * 抗量子 E2EE 公钥原语（零存储通讯 v1）：密钥长度常量、指纹、公钥校验。
 * 密钥对由每次握手/商户密钥随机生成（见 random.ts）；旧密码派生派生（deriveE2EEKeys）已删除。
 */
import { sha3_256 } from '@noble/hashes/sha3.js'
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js'
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import { base64UrlToBytes, bytesToBase64Url, concatBytes, decodeCanonicalBase64Url } from './encoding.js'

export const KEM_PUBLIC_KEY_BYTES = 1184
export const KEM_SECRET_KEY_BYTES = 2400
export const KEM_CIPHERTEXT_BYTES = 1088
export const SIGN_PUBLIC_KEY_BYTES = 1952
export const SIGN_SECRET_KEY_BYTES = 4032
export const SIGNATURE_BYTES = 3309
export const AES_GCM_IV_BYTES = 12
export const AES_GCM_TAG_BYTES = 16
export const ALGORITHM_SUITE = 'MLKEM768-MLDSA65-SHA3-AES256GCM'

/** 指纹：base64url(sha3_256(kemPubRaw || signPubRaw)[:16])（22 字符）。 */
export const keyFingerprint = (publicKeyEnc: string, publicKeySign: string): string => {
  const enc = base64UrlToBytes(publicKeyEnc)
  const sign = base64UrlToBytes(publicKeySign)
  const digest = sha3_256(concatBytes(enc, sign))
  return bytesToBase64Url(digest.slice(0, 16))
}

/** 公钥 → 指纹，失败返回 null（校验用，不抛异常）。 */
export const computeFingerprintSafe = (publicKeyEnc: unknown, publicKeySign: unknown): string | null => {
  if (typeof publicKeyEnc !== 'string' || typeof publicKeySign !== 'string') {
    return null
  }
  const enc = decodeCanonicalBase64Url(publicKeyEnc)
  const sign = decodeCanonicalBase64Url(publicKeySign)
  if (!enc || !sign) {
    return null
  }
  return bytesToBase64Url(sha3_256(concatBytes(enc, sign)).slice(0, 16))
}

/**
 * 校验 ML-KEM-768 封装公钥：规范 base64url 无 padding、1184 字节，且能被
 * ml_kem768.encapsulate 解析（模数/编码校验，与 Hive mlkem.NewEncapsulationKey768 一致）。
 */
export const validateKemPublicKey = (value: unknown): boolean => {
  const raw = decodeCanonicalBase64Url(value)
  if (!raw || raw.length !== KEM_PUBLIC_KEY_BYTES) {
    return false
  }
  try {
    ml_kem768.encapsulate(raw, new Uint8Array(32))
    return true
  } catch {
    return false
  }
}

/** 校验 ML-DSA-65 公钥：规范 base64url 无 padding、1952 字节。 */
export const validateSignPublicKey = (value: unknown): boolean => {
  const raw = decodeCanonicalBase64Url(value)
  if (!raw || raw.length !== SIGN_PUBLIC_KEY_BYTES) {
    return false
  }
  try {
    // 18432-bit rho + t0/t1 编码对任意 1952 字节都可解析；这里做一次防御性验证路径确认
    ml_dsa65.verify(new Uint8Array(SIGNATURE_BYTES), new Uint8Array(0), raw)
    return true
  } catch {
    return false
  }
}

export const validatePublicKey = (value: unknown, kind: 'kem' | 'sign'): boolean =>
  kind === 'kem' ? validateKemPublicKey(value) : validateSignPublicKey(value)

/** 由公钥指纹 16 字节摘要比对（注册/联系人确认：先比指纹再比长度）。 */
export const validateKeyPair = (
  publicKeyEnc: unknown,
  publicKeySign: unknown,
  expectedFingerprint?: unknown
): boolean => {
  if (!validateKemPublicKey(publicKeyEnc) || !validateSignPublicKey(publicKeySign)) {
    return false
  }
  if (expectedFingerprint === undefined) {
    return true
  }
  if (typeof expectedFingerprint !== 'string' || expectedFingerprint.length !== 22) {
    return false
  }
  return computeFingerprintSafe(publicKeyEnc, publicKeySign) === expectedFingerprint
}

// 零存储通讯 v1：交易密码不再派生全局身份密钥对（每联系人握手随机生成配对密钥，KEK 包裹本地私钥）。
// deriveE2EEKeys / E2EE_PBKDF2_ITERATIONS / E2EE_SALT_PREFIX / E2EE_KEM_SEED_INFO / E2EE_SIGN_SEED_INFO /
// E2eeKeys（seed 字段）已在 Alpha 零兼容下删除；本地派生仅保留 KEK（fde2e-local-vault-v1）与 verifier。
