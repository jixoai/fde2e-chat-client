/**
 * 频道（群聊/广播）帧构造与验签（契约 §1 channel 帧）：
 * 帧 `{v:1, channel, seq, ts, payload, signPubKey, sig}`；
 * channel = base64url(sha3_256(signPubRaw))（无 padding）；
 * 签名串 `fde2e-channel-v1\n<channel>\n<seq>\n<ts>\n<base64url(sha3_256(utf8(JSON.stringify(payload))))>`；
 * 接收方按频道公钥验签，并在本地按 settings 白名单过滤（服务端不存不强制）。
 */
import { sha3_256 } from '@noble/hashes/sha3.js'
import { base64UrlToBytes, bytesToBase64Url, utf8 } from '../e2ee/encoding.js'
import { signCanonical, verifyCanonicalSignature } from '../e2ee/signature.js'
import type { ChannelFrame } from './types.js'

export const CHANNEL_FRAME_VERSION = 1 as const
export const CHANNEL_SIGN_PREFIX = 'fde2e-channel-v1' as const
export const CHANNEL_SETTINGS_TYPE = 'channel.settings' as const

/** channel id = base64url(sha3_256(signPubRaw))（无 padding） */
export const channelIdFromSignPub = (signPubKey: string): string =>
  bytesToBase64Url(sha3_256(base64UrlToBytes(signPubKey)))

export const channelPayloadHash = (payload: unknown): string =>
  bytesToBase64Url(sha3_256(utf8(JSON.stringify(payload ?? null))))

/** 按 payload 原始 JSON 字节计算哈希（P2-2：接收端保留原始文本，避免非 JS 发送方/整数键重排导致验签失败） */
export const channelPayloadHashRaw = (rawPayloadText: string): string =>
  bytesToBase64Url(sha3_256(utf8(rawPayloadText)))

export const channelSigningString = (fields: {
  channel: string
  seq: number
  ts: number
  payloadHash: string
}): string =>
  [
    CHANNEL_SIGN_PREFIX,
    fields.channel,
    String(fields.seq),
    String(fields.ts),
    fields.payloadHash,
  ].join('\n')

/** 构造并签名频道帧（signPubKey/signSecretKey 为频道身份，非联系人身份） */
export const buildChannelFrame = (params: {
  payload: unknown
  signPubKey: string
  signSecretKey: Uint8Array
  seq?: number
  ts?: number
  channel?: string
}): ChannelFrame => {
  const channel = params.channel ?? channelIdFromSignPub(params.signPubKey)
  const seq = params.seq ?? Date.now()
  const ts = params.ts ?? Date.now()
  const payloadHash = channelPayloadHash(params.payload)
  const sig = signCanonical(
    params.signSecretKey,
    channelSigningString({ channel, seq, ts, payloadHash })
  )
  return {
    v: CHANNEL_FRAME_VERSION,
    channel,
    seq,
    ts,
    payload: params.payload,
    signPubKey: params.signPubKey,
    sig,
  }
}

/** 校验频道帧形状（v=1、channel 与 signPubKey 一致、字段类型） */
export const isChannelFrameShape = (value: unknown): value is ChannelFrame => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const record = value as Record<string, unknown>
  if (record.v !== 1 || typeof record.channel !== 'string' || !record.channel) {
    return false
  }
  if (typeof record.seq !== 'number' || !Number.isFinite(record.seq)) {
    return false
  }
  if (typeof record.ts !== 'number' || !Number.isFinite(record.ts)) {
    return false
  }
  if (typeof record.signPubKey !== 'string' || typeof record.sig !== 'string') {
    return false
  }
  try {
    return channelIdFromSignPub(record.signPubKey) === record.channel
  } catch {
    return false
  }
}

/**
 * 验签频道帧：形状/频道 id 一致/sig 对签名串校验通过。
 * `options.rawPayloadText`：原始帧 JSON 中的 payload 字节文本（若提供则优先用于哈希，等同于 Hive RawMessage）；
 * 未提供时回退 `JSON.stringify(frame.payload)`（与 JS 发送方 buildChannelFrame 一致）。
 */
export const verifyChannelFrame = (
  frame: ChannelFrame,
  options: { rawPayloadText?: string } = {}
): boolean => {
  if (!isChannelFrameShape(frame)) {
    return false
  }
  const payloadHash =
    typeof options.rawPayloadText === 'string'
      ? channelPayloadHashRaw(options.rawPayloadText)
      : channelPayloadHash(frame.payload)
  return verifyCanonicalSignature(
    frame.signPubKey,
    channelSigningString({
      channel: frame.channel,
      seq: frame.seq,
      ts: frame.ts,
      payloadHash,
    }),
    frame.sig
  )
}

/** 从频道帧 payload 提取 settings 白名单（allow 为 signPubKey 列表）；非 settings 返回 null */
export const extractChannelAllowList = (frame: ChannelFrame): string[] | null => {
  const payload = frame.payload
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return null
  }
  const record = payload as Record<string, unknown>
  if (record.type !== CHANNEL_SETTINGS_TYPE || !Array.isArray(record.allow)) {
    return null
  }
  return record.allow.filter((item): item is string => typeof item === 'string')
}

/** 按频道公钥验签 + 本地白名单过滤（allow 缺省=不启用白名单） */
export const isChannelFrameAllowed = (
  frame: ChannelFrame,
  allow: readonly string[] | null,
  options: { rawPayloadText?: string } = {}
): boolean => {
  if (!verifyChannelFrame(frame, options)) {
    return false
  }
  if (!allow || allow.length === 0) {
    return true
  }
  return allow.includes(frame.signPubKey)
}
