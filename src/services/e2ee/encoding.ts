/**
 * 浏览器 + Node 通用字节编码：base64url 无 padding（与 Hive `base64.RawURLEncoding`
 * 逐字节一致）、UTF-8 编码、等长比较。实现只用 btoa/atob（Node >= 16 全局可用）。
 */
import { E2eeCryptoError } from './errors.js'

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/

export type Bytes = Uint8Array<ArrayBuffer>

export const bytesToBase64Url = (bytes: Uint8Array): string => {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export const base64UrlToBytes = (value: string): Bytes => {
  if (typeof value !== 'string' || value.length === 0 || !BASE64URL_PATTERN.test(value)) {
    throw new E2eeCryptoError('INVALID_BASE64URL', 'base64url 字符串不合法')
  }
  if (value.length % 4 === 1) {
    throw new E2eeCryptoError('INVALID_BASE64URL', 'base64url 长度不合法')
  }
  const padded = value.length % 4 === 0 ? value : value + '='.repeat(4 - (value.length % 4))
  let binary: string
  try {
    binary = atob(padded.replace(/-/g, '+').replace(/_/g, '/'))
  } catch {
    throw new E2eeCryptoError('INVALID_BASE64URL', 'base64url 解码失败')
  }
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

/** base64url 解码并要求规范编码（重新编码后与原串相同，拒 padding/非规范尾位）。 */
export const decodeCanonicalBase64Url = (value: unknown): Bytes | null => {
  if (typeof value !== 'string' || value.length === 0) {
    return null
  }
  try {
    const bytes = base64UrlToBytes(value)
    return bytesToBase64Url(bytes) === value ? bytes : null
  } catch {
    return null
  }
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export const utf8 = (value: string): Bytes => textEncoder.encode(value)
export const utf8Decode = (bytes: Uint8Array): string => textDecoder.decode(bytes)
export const utf8ByteLength = (value: string): number => textEncoder.encode(value).length

export const concatBytes = (...parts: Uint8Array[]): Bytes => {
  let total = 0
  for (const part of parts) {
    total += part.length
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/** 等长常量时间比较（密钥/指纹比对用） */
export const equalBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) {
    return false
  }
  let diff = 0
  for (let i = 0; i < a.length; i += 1) {
    diff |= (a[i] as number) ^ (b[i] as number)
  }
  return diff === 0
}
