/**
 * 抗量子 E2EE 密钥派生（change chat-contacts-e2ee-messaging，契约 §5.1）。
 *
 * 交易密码 = 唯一 E2EE 密码（交易与消息共用同一身份/公钥对）：
 *   seed       = PBKDF2-HMAC-SHA256(password, "fde2e-e2ee-v2:" + accountId, 600000, 32)
 *   kemSeed    = HKDF-SHA3-256(ikm=seed, salt=utf8(accountId), info="fde2e-e2ee-kem-seed-v2", 64)
 *              → ml_kem768.keygen(kemSeed)   // publicKey 1184B / secretKey 2400B
 *   signSeed   = HKDF-SHA3-256(ikm=seed, salt=utf8(accountId), info="fde2e-e2ee-sign-seed-v2", 32)
 *              → ml_dsa65.keygen(signSeed)   // publicKey 1952B / secretKey 4032B
 *   fingerprint = base64url(sha3_256(kemPubRaw || signPubRaw)[:16])  // 22 字符
 *
 * 私钥（kemSecretKey / signSecretKey）只在调用方内存中存在，不落盘、不日志、不上传。
 */
import { hkdf } from '@noble/hashes/hkdf.js'
import { pbkdf2Async } from '@noble/hashes/pbkdf2.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { sha3_256 } from '@noble/hashes/sha3.js'
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js'
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import { base64UrlToBytes, bytesToBase64Url, concatBytes, decodeCanonicalBase64Url, utf8 } from './encoding.js'
import type { Bytes } from './encoding.js'
import { E2eeCryptoError } from './errors.js'

export const E2EE_PBKDF2_ITERATIONS = 600_000
export const E2EE_SALT_PREFIX = 'fde2e-e2ee-v2:'
export const E2EE_KEM_SEED_INFO = 'fde2e-e2ee-kem-seed-v2'
export const E2EE_SIGN_SEED_INFO = 'fde2e-e2ee-sign-seed-v2'

export const KEM_PUBLIC_KEY_BYTES = 1184
export const KEM_SECRET_KEY_BYTES = 2400
export const KEM_CIPHERTEXT_BYTES = 1088
export const SIGN_PUBLIC_KEY_BYTES = 1952
export const SIGN_SECRET_KEY_BYTES = 4032
export const SIGNATURE_BYTES = 3309
export const AES_GCM_IV_BYTES = 12
export const AES_GCM_TAG_BYTES = 16
export const ALGORITHM_SUITE = 'MLKEM768-MLDSA65-SHA3-AES256GCM'

export type E2eeKeys = {
  accountId: string
  /** PBKDF2 中间种子（仅供派生/测试；调用方不应持久化） */
  seed: Bytes
  kemSecretKey: Bytes
  signSecretKey: Bytes
  publicKeyEnc: string
  publicKeySign: string
  keyFingerprint: string
}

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

/**
 * 由账号 id 与密码（交易密码）确定性派生 ML-KEM-768 / ML-DSA-65 密钥对与指纹。
 * 同账号 + 同密码跨设备产生完全相同的公钥与指纹；错误密码会派生出不同公钥。
 */
export const deriveE2EEKeys = async (accountId: string, password: string): Promise<E2eeKeys> => {
  if (!accountId) {
    throw new E2eeCryptoError('ACCOUNT_REQUIRED', '缺少账户信息')
  }
  if (!password) {
    throw new E2eeCryptoError('PASSWORD_REQUIRED', '请输入交易密码')
  }
  const seed = await pbkdf2Async(sha256, password, utf8(`${E2EE_SALT_PREFIX}${accountId}`), {
    c: E2EE_PBKDF2_ITERATIONS,
    dkLen: 32,
  })
  const salt = utf8(accountId)
  const kemSeed = hkdf(sha3_256, seed, salt, utf8(E2EE_KEM_SEED_INFO), 64)
  const signSeed = hkdf(sha3_256, seed, salt, utf8(E2EE_SIGN_SEED_INFO), 32)
  const kem = ml_kem768.keygen(kemSeed)
  const sign = ml_dsa65.keygen(signSeed)
  const publicKeyEnc = bytesToBase64Url(kem.publicKey)
  const publicKeySign = bytesToBase64Url(sign.publicKey)
  return {
    accountId,
    seed,
    kemSecretKey: kem.secretKey,
    signSecretKey: sign.secretKey,
    publicKeyEnc,
    publicKeySign,
    keyFingerprint: keyFingerprint(publicKeyEnc, publicKeySign),
  }
}
