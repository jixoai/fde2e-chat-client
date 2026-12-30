/**
 * DM 日志哈希链（签名追加记录，change chat-contacts-e2ee-messaging）。
 *
 * 记录形状：
 *   {messageId, seq, type, payload, payloadHash, prevHash, signerAccountId, signature, hash}
 * 规范串：`[prefix, messageId, String(seq), type, payloadHash, prevHash].join('\n')`
 *   prefix = 'fde2e-dm-log-v1'
 *   payloadHash = base64url(sha3_256(utf8(stableJson(payload))))
 *   signature  = base64url(ML-DSA-65 签名(规范串 UTF-8))（3309B）
 *   hash       = base64url(sha3_256(utf8(规范串 + '\n' + signature)))
 *
 * 链规则：seq 从 0 连续；seq=0 的 prevHash=''；后续 prevHash=前一条 hash；
 * 每条 payloadHash/hash/签名都要通过（signer 公钥由调用方按 signerAccountId 解析）。
 */
import { sha3_256 } from '@noble/hashes/sha3.js'
import { signCanonical, verifyCanonicalSignature } from './signature.js'
import { base64UrlToBytes, bytesToBase64Url, decodeCanonicalBase64Url, utf8 } from './encoding.js'
import { E2eeCryptoError } from './errors.js'

export const DM_LOG_CHAIN_PREFIX = 'fde2e-dm-log-v1' as const

export type DmLogType = 'anchor' | 'sent' | 'read' | 'edit' | 'delete' | 'recall'

export const DM_LOG_TYPES: readonly DmLogType[] = ['anchor', 'sent', 'read', 'edit', 'delete', 'recall']

export type DmLogRecord = {
  messageId: string
  seq: number
  type: DmLogType
  payload: Record<string, unknown>
  payloadHash: string
  prevHash: string
  signerAccountId: string
  signature: string
  hash: string
}

/**
 * 确定性 JSON（递归对象键排序；数组保持顺序；undefined 键省略；NaN/Infinity → null）。
 * 与 Hive/对端独立实现须得到相同字节串：对加密信封与日志 payload 只在客户端之间使用。
 */
export const stableJson = (value: unknown): string => {
  const normalize = (input: unknown): unknown => {
    if (input === null || input === undefined) {
      return null
    }
    if (typeof input === 'number') {
      return Number.isFinite(input) ? input : null
    }
    if (typeof input === 'string' || typeof input === 'boolean') {
      return input
    }
    if (Array.isArray(input)) {
      return input.map((item) => normalize(item))
    }
    if (typeof input === 'object') {
      const record = input as Record<string, unknown>
      const out: Record<string, unknown> = {}
      for (const key of Object.keys(record).sort()) {
        const item = record[key]
        if (item === undefined) {
          continue
        }
        out[key] = normalize(item)
      }
      return out
    }
    return null
  }
  return JSON.stringify(normalize(value)) ?? 'null'
}

export const sha3Base64Url = (text: string): string => bytesToBase64Url(sha3_256(utf8(text)))

export const computePayloadHash = (payload: unknown): string => sha3Base64Url(stableJson(payload ?? {}))

/** 加密信封的 envelopeHash：base64url(sha3_256(utf8(stableJson(envelope))))（用于锚点绑定）。 */
export const computeEnvelopeHash = (envelope: unknown): string => sha3Base64Url(stableJson(envelope))

export const logCanonicalString = (fields: {
  messageId: string
  seq: number
  type: string
  payloadHash: string
  prevHash: string
}): string =>
  [
    DM_LOG_CHAIN_PREFIX,
    fields.messageId,
    String(fields.seq),
    fields.type,
    fields.payloadHash,
    fields.prevHash,
  ].join('\n')

export const computeLogHash = (canonicalString: string, signature: string): string =>
  sha3Base64Url(`${canonicalString}\n${signature}`)

export type SignLogInput = {
  messageId: string
  seq: number
  type: DmLogType
  payload: Record<string, unknown>
  prevHash: string
  signerAccountId: string
}

/** 构造并签名一条日志记录（payloadHash/prevHash/signature/hash 全部按规范生成）。 */
export const createSignedLogRecord = (signSecretKey: Uint8Array, input: SignLogInput): DmLogRecord => {
  if (typeof input.messageId !== 'string' || input.messageId.length === 0) {
    throw new E2eeCryptoError('E_VALIDATION', '日志缺少 messageId')
  }
  if (!Number.isInteger(input.seq) || input.seq < 0) {
    throw new E2eeCryptoError('E_VALIDATION', '日志 seq 必须为非负整数')
  }
  if (!DM_LOG_TYPES.includes(input.type)) {
    throw new E2eeCryptoError('E_VALIDATION', '日志 type 不合法')
  }
  if (typeof input.prevHash !== 'string') {
    throw new E2eeCryptoError('E_VALIDATION', '日志 prevHash 必须为字符串')
  }
  if (typeof input.signerAccountId !== 'string' || input.signerAccountId.length === 0) {
    throw new E2eeCryptoError('E_VALIDATION', '日志缺少 signerAccountId')
  }
  const payload = input.payload ?? {}
  const payloadHash = computePayloadHash(payload)
  const canonical = logCanonicalString({
    messageId: input.messageId,
    seq: input.seq,
    type: input.type,
    payloadHash,
    prevHash: input.prevHash,
  })
  const signature = signCanonical(signSecretKey, canonical)
  return {
    messageId: input.messageId,
    seq: input.seq,
    type: input.type,
    payload,
    payloadHash,
    prevHash: input.prevHash,
    signerAccountId: input.signerAccountId,
    signature,
    hash: computeLogHash(canonical, signature),
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** sha3-256（32B）的 base64url 无 padding 编码为 43 字符 */
const isValidHash = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 43 && decodeCanonicalBase64Url(value) !== null

/** 单条记录逐字段校验（不含签名；verifyLogChain 用）。 */
export const validateLogRecordShape = (value: unknown): DmLogRecord | null => {
  if (!isPlainObject(value)) {
    return null
  }
  const { messageId, seq, type, payload, payloadHash, prevHash, signerAccountId, signature, hash } =
    value
  if (typeof messageId !== 'string' || messageId.length === 0) {
    return null
  }
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) {
    return null
  }
  if (typeof type !== 'string' || !DM_LOG_TYPES.includes(type as DmLogType)) {
    return null
  }
  if (!isPlainObject(payload)) {
    return null
  }
  if (!isValidHash(payloadHash) || !isValidHash(hash)) {
    return null
  }
  if (typeof prevHash !== 'string' || (prevHash !== '' && !isValidHash(prevHash))) {
    return null
  }
  if (typeof signerAccountId !== 'string' || signerAccountId.length === 0) {
    return null
  }
  if (typeof signature !== 'string' || signature.length === 0) {
    return null
  }
  // 重算 payloadHash 必须一致（篡改 payload 会被这里拦住）
  if (computePayloadHash(payload) !== payloadHash) {
    return null
  }
  return {
    messageId,
    seq,
    type: type as DmLogType,
    payload: payload as Record<string, unknown>,
    payloadHash,
    prevHash,
    signerAccountId,
    signature,
    hash,
  }
}

export type LogChainVerifyResult =
  | { ok: true; records: DmLogRecord[] }
  | { ok: false; code: string; message: string; index?: number; reason?: string }

/**
 * 验证整条消息日志链：
 * - records 非空；seq 必须从 0 开始连续递增（乱序/缺号/重复拒绝）；
 * - seq=0 必须 type='anchor' 且 prevHash=''；后续 prevHash === 前一条 hash；
 * - 每条 payloadHash、hash（重算规范串 + signature）、ML-DSA-65 签名（按 signerAccountId 解析公钥）通过；
 * - signer 未知（resolveSignPublicKey 返回 null/空）拒绝（未知 signer）。
 * 失败返回 `{ok:false, code, reason}`，绝不抛出。
 */
export const verifyLogChain = (
  records: unknown,
  resolveSignPublicKey: (signerAccountId: string) => string | null | undefined
): LogChainVerifyResult => {
  if (!Array.isArray(records) || records.length === 0) {
    return { ok: false, code: 'EMPTY_LOG_CHAIN', message: '日志链为空', reason: 'EMPTY' }
  }
  const parsed: DmLogRecord[] = []
  let prevHash = ''
  for (let index = 0; index < records.length; index += 1) {
    const record = validateLogRecordShape(records[index])
    if (!record) {
      return {
        ok: false,
        code: 'INVALID_LOG_RECORD',
        message: `第 ${index} 条日志记录形状或 payloadHash 不合法`,
        index,
        reason: 'SHAPE',
      }
    }
    if (record.seq !== index) {
      return {
        ok: false,
        code: 'LOG_SEQ_MISMATCH',
        message: `日志 seq 不连续：期望 ${index}，实际 ${record.seq}`,
        index,
        reason: 'SEQ',
      }
    }
    if (record.prevHash !== prevHash) {
      return {
        ok: false,
        code: 'LOG_PREV_HASH_MISMATCH',
        message: `日志 prevHash 链断裂（seq=${record.seq}）`,
        index,
        reason: 'PREV_HASH',
      }
    }
    if (index === 0) {
      if (record.type !== 'anchor') {
        return {
          ok: false,
          code: 'LOG_ANCHOR_MISSING',
          message: 'seq=0 必须是 anchor 记录',
          index,
          reason: 'ANCHOR',
        }
      }
    } else if (record.type === 'anchor') {
      return {
        ok: false,
        code: 'LOG_INVALID_TYPE',
        message: 'anchor 只能出现在 seq=0',
        index,
        reason: 'TYPE',
      }
    }
    const canonical = logCanonicalString({
      messageId: record.messageId,
      seq: record.seq,
      type: record.type,
      payloadHash: record.payloadHash,
      prevHash: record.prevHash,
    })
    if (computeLogHash(canonical, record.signature) !== record.hash) {
      return {
        ok: false,
        code: 'LOG_HASH_MISMATCH',
        message: `日志 hash 校验失败（seq=${record.seq}）`,
        index,
        reason: 'HASH',
      }
    }
    let signPublicKey: string | null | undefined
    try {
      signPublicKey = resolveSignPublicKey(record.signerAccountId)
    } catch {
      signPublicKey = null
    }
    if (typeof signPublicKey !== 'string' || signPublicKey.length === 0) {
      return {
        ok: false,
        code: 'LOG_UNKNOWN_SIGNER',
        message: `未知签名者（${record.signerAccountId}）`,
        index,
        reason: 'SIGNER',
      }
    }
    if (!verifyCanonicalSignature(signPublicKey, canonical, record.signature)) {
      return {
        ok: false,
        code: 'LOG_SIGNATURE_INVALID',
        message: `日志签名校验失败（seq=${record.seq}）`,
        index,
        reason: 'SIGNATURE',
      }
    }
    // 每条记录 messageId 必须一致（链属于同一条消息）
    if (index > 0 && record.messageId !== parsed[0]?.messageId) {
      return {
        ok: false,
        code: 'LOG_MESSAGE_MISMATCH',
        message: '日志链包含不同 messageId 的记录',
        index,
        reason: 'MESSAGE_ID',
      }
    }
    parsed.push(record)
    prevHash = record.hash
  }
  return { ok: true, records: parsed }
}

/** 从记录中读取 hash（校验是否等于 base64url(xx)；供测试/诊断用）。 */
export const hashBytesLength = (value: string): number => {
  try {
    return base64UrlToBytes(value).length
  } catch {
    return 0
  }
}
