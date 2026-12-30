/**
 * ML-DSA-65 签名/验签（对规范串 UTF-8 字节签名，确定性 3309 字节 base64url 无 padding）。
 * noble `extraEntropy:false` 确定性签名与 Hive golden vectors 逐字节一致；
 * Hive Go 验证同时接受确定性/随机化 FIPS 204 签名。
 */
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js'
import { SIGNATURE_BYTES, validateSignPublicKey } from './keys.js'
import { base64UrlToBytes, bytesToBase64Url, utf8 } from './encoding.js'
import { E2eeCryptoError } from './errors.js'

/** 对 canonicalString 签名 → base64url(3309B ML-DSA-65 签名)。 */
export const signCanonical = (signSecretKey: Uint8Array, canonicalString: string): string => {
  if (typeof canonicalString !== 'string') {
    throw new E2eeCryptoError('E_VALIDATION', '待签名规范串必须为字符串')
  }
  const signature = ml_dsa65.sign(utf8(canonicalString), signSecretKey, { extraEntropy: false })
  return bytesToBase64Url(signature)
}

/**
 * 验证 base64url 签名是否匹配 signPublicKey（1952B）与 canonicalString。
 * 非法公钥/非 3309B 签名/篡改内容一律返回 false，不抛异常。
 */
export const verifyCanonicalSignature = (
  signPublicKey: string,
  canonicalString: string,
  signatureB64u: string
): boolean => {
  if (typeof canonicalString !== 'string' || !validateSignPublicKey(signPublicKey)) {
    return false
  }
  if (typeof signatureB64u !== 'string' || signatureB64u.length === 0) {
    return false
  }
  let sigBytes: Uint8Array
  let pubBytes: Uint8Array
  try {
    sigBytes = base64UrlToBytes(signatureB64u)
    pubBytes = base64UrlToBytes(signPublicKey)
  } catch {
    return false
  }
  if (sigBytes.length !== SIGNATURE_BYTES || pubBytes.length !== 1952) {
    return false
  }
  // 规范 base64url 校验：拒绝 padding / 非规范尾位
  if (bytesToBase64Url(sigBytes) !== signatureB64u) {
    return false
  }
  try {
    return ml_dsa65.verify(sigBytes, utf8(canonicalString), pubBytes)
  } catch {
    return false
  }
}
