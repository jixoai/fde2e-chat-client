/**
 * 抗量子随机密钥对生成（契约 §4 联系人与握手）：
 * - 每次握手/配对新生成 ML-KEM-768 + ML-DSA-65 密钥对（不是密码派生）；
 * - 私钥只存本地（由交易密码派生 KEK 用 AES-256-GCM 包裹后落 IndexedDB，内存仅解锁期间持有）。
 */
import { pbkdf2Async } from '@noble/hashes/pbkdf2.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { sha3_256 } from '@noble/hashes/sha3.js'
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js'
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import { base64UrlToBytes, bytesToBase64Url, concatBytes, utf8 } from './encoding.js'
import { keyFingerprint, validateKeyPair } from './keys.js'
import { E2eeCryptoError } from './errors.js'

export const LOCAL_VAULT_SALT_PREFIX = 'fde2e-local-vault-v1:'
export const LOCAL_VAULT_PBKDF2_ITERATIONS = 600_000
/** 交易密码 verifier 的 PBKDF2 迭代数（与密钥派生独立；verifier 存服务端账号属性 trade_password） */
export const TRADE_VERIFIER_PBKDF2_ITERATIONS = 600_000
export const TRADE_VERIFIER_SALT_PREFIX = 'fde2e-trade-verifier-v1:'

export type KeyPair = {
  kemSecretKey: Uint8Array
  signSecretKey: Uint8Array
  /** ML-KEM-768 公钥（base64url 1184B） */
  publicKeyEnc: string
  /** ML-DSA-65 公钥（base64url 1952B） */
  publicKeySign: string
  keyFingerprint: string
}

const randomBytes = (length: number): Uint8Array => {
  const bytes = new Uint8Array(length)
  const cryptoObj = globalThis.crypto
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== 'function') {
    throw new E2eeCryptoError('NO_CRYPTO', '当前环境缺少安全随机源')
  }
  cryptoObj.getRandomValues(bytes)
  return bytes
}

/** 全新随机 ML-KEM-768 + ML-DSA-65 密钥对 */
export const generateKeyPair = (): KeyPair => {
  const kemSeed = randomBytes(ml_kem768.lengths.seed ?? 64)
  const signSeed = randomBytes(ml_dsa65.lengths.seed ?? 32)
  const kem = ml_kem768.keygen(kemSeed)
  const sign = ml_dsa65.keygen(signSeed)
  const publicKeyEnc = bytesToBase64Url(kem.publicKey)
  const publicKeySign = bytesToBase64Url(sign.publicKey)
  return {
    kemSecretKey: kem.secretKey,
    signSecretKey: sign.secretKey,
    publicKeyEnc,
    publicKeySign,
    keyFingerprint: keyFingerprint(publicKeyEnc, publicKeySign),
  }
}

/** 随机 16 字节 nonce（base64url） */
export const randomNonce = (byteLength = 16): string => bytesToBase64Url(randomBytes(byteLength))

// ---------------------------------------------------------------------------
// 交易密码 verifier（PBKDF2-HMAC-SHA256）：本地计算后存服务端账号属性 trade_password（跨设备）；确认时输入密码校验 verifier，不存明文/无签名
// ---------------------------------------------------------------------------

export type TradeVerifier = {
  v: 1
  alg: 'PBKDF2-HMAC-SHA256'
  iterations: number
  salt: string
  hash: string
}

const sha256Base64Url = async (accountId: string, password: string, iterations: number): Promise<string> => {
  const digest = await pbkdf2Async(
    sha256,
    utf8(password),
    utf8(`${TRADE_VERIFIER_SALT_PREFIX}${accountId}`),
    { c: iterations, dkLen: 32 }
  )
  return bytesToBase64Url(digest)
}

export const createTradeVerifier = async (accountId: string, password: string): Promise<TradeVerifier> => {
  if (!accountId) {
    throw new E2eeCryptoError('ACCOUNT_REQUIRED', '缺少账户信息')
  }
  if (!password) {
    throw new E2eeCryptoError('PASSWORD_REQUIRED', '请输入交易密码')
  }
  const hash = await sha256Base64Url(accountId, password, TRADE_VERIFIER_PBKDF2_ITERATIONS)
  return {
    v: 1,
    alg: 'PBKDF2-HMAC-SHA256',
    iterations: TRADE_VERIFIER_PBKDF2_ITERATIONS,
    salt: `${TRADE_VERIFIER_SALT_PREFIX}${accountId}`,
    hash,
  }
}

export const verifyTradeVerifier = async (
  accountId: string,
  password: string,
  verifier: TradeVerifier
): Promise<boolean> => {
  if (!password || !verifier || typeof verifier.hash !== 'string') {
    return false
  }
  const iterations = Number.isInteger(verifier.iterations) && verifier.iterations > 0
    ? verifier.iterations
    : TRADE_VERIFIER_PBKDF2_ITERATIONS
  const hash = await sha256Base64Url(accountId, password, iterations)
  return hash === verifier.hash
}

// ---------------------------------------------------------------------------
// 本地保险库密钥（KEK）与私钥包裹（AES-256-GCM）
// ---------------------------------------------------------------------------

const importAesKey = (raw: Uint8Array, usage: KeyUsage[]): Promise<CryptoKey> =>
  crypto.subtle.importKey('raw', raw as BufferSource, 'AES-GCM', false, usage)

/** 交易密码派生 KEK：PBKDF2-HMAC-SHA256(password, "fde2e-local-vault-v1:"+accountId, 600k, 32) */
export const deriveLocalVaultKek = async (
  accountId: string,
  password: string
): Promise<Uint8Array> => {
  if (!accountId) {
    throw new E2eeCryptoError('ACCOUNT_REQUIRED', '缺少账户信息')
  }
  if (!password) {
    throw new E2eeCryptoError('PASSWORD_REQUIRED', '请输入交易密码')
  }
  return await pbkdf2Async(
    sha256,
    utf8(password),
    utf8(`${LOCAL_VAULT_SALT_PREFIX}${accountId}`),
    { c: LOCAL_VAULT_PBKDF2_ITERATIONS, dkLen: 32 }
  )
}

/** 包裹私钥（AES-256-GCM，AAD=`fde2e-local-vault-v1`）→ base64url 字符串 */
export const wrapSecret = async (kek: Uint8Array, secret: Uint8Array): Promise<string> => {
  const iv = randomBytes(12)
  const key = await importAesKey(kek, ['encrypt'])
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: utf8('fde2e-local-vault-v1') as BufferSource },
    key,
    secret as BufferSource
  )
  return bytesToBase64Url(concatBytes(iv, new Uint8Array(cipher)))
}

/** 解开包裹私钥；KEK 错误/篡改抛 E2eeCryptoError('DECRYPT_FAILED') */
export const unwrapSecret = async (kek: Uint8Array, wrapped: string): Promise<Uint8Array> => {
  const raw = base64UrlToBytes(wrapped)
  if (raw.length < 12 + 16) {
    throw new E2eeCryptoError('DECRYPT_FAILED', '密钥包裹格式不合法')
  }
  const iv = raw.slice(0, 12)
  const ct = raw.slice(12)
  try {
    const key = await importAesKey(kek, ['decrypt'])
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource, additionalData: utf8('fde2e-local-vault-v1') as BufferSource },
      key,
      ct as BufferSource
    )
    return new Uint8Array(plain)
  } catch {
    throw new E2eeCryptoError('DECRYPT_FAILED', '交易密码不正确或密钥已损坏')
  }
}

/** 由包裹私钥还原完整密钥对并校验公钥一致（防止包裹内容被替换） */
export const unlockKeyPair = async (
  kek: Uint8Array,
  params: {
    wrappedKemSecretKey: string
    wrappedSignSecretKey: string
    publicKeyEnc: string
    publicKeySign: string
  }
): Promise<KeyPair> => {
  const kemSecretKey = await unwrapSecret(kek, params.wrappedKemSecretKey)
  const signSecretKey = await unwrapSecret(kek, params.wrappedSignSecretKey)
  const publicKeyEnc = bytesToBase64Url(ml_kem768.getPublicKey(kemSecretKey))
  const publicKeySign = bytesToBase64Url(ml_dsa65.getPublicKey(signSecretKey))
  if (publicKeyEnc !== params.publicKeyEnc || publicKeySign !== params.publicKeySign) {
    throw new E2eeCryptoError('KEY_MISMATCH', '密钥对公钥与包裹内容不一致')
  }
  if (!validateKeyPair(publicKeyEnc, publicKeySign)) {
    throw new E2eeCryptoError('INVALID_KEY', '密钥对格式不合法')
  }
  return {
    kemSecretKey,
    signSecretKey,
    publicKeyEnc,
    publicKeySign,
    keyFingerprint: keyFingerprint(publicKeyEnc, publicKeySign),
  }
}

/** 由包裹私钥解出公钥指纹（不需要完整密钥时） */
export const keyFingerprintOf = (publicKeyEnc: string, publicKeySign: string): string =>
  keyFingerprint(publicKeyEnc, publicKeySign)

/** 供探针：验证密钥对随机性（同一调用两次不同） */
export const __sha3 = sha3_256
