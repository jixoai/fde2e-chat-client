/**
 * 本地频道身份（`channels` store，DB v14）与 `channel.settings` allow 白名单：
 * - 频道身份 = 随机 ML-DSA-65 签名密钥对（每次新建随机，不派生）；`channelId = base64url(sha3_256(signPubRaw))`；
 * - 私钥用交易密码派生的 KEK（`wrapSecret`）AES-256-GCM 包裹后存本地；未解锁返回 `TRADE_LOCKED`；
 * - 发布帧 / settings 帧用本地包裹私钥解包后 `buildChannelFrame` 签名；
 * - 本地 allow 缺省 null=不限制；空数组同样=不限制（与 `isChannelFrameAllowed` 一致）。
 */
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js'
import { generateKeyPair } from '../e2ee/index.js'
import { bytesToBase64Url } from '../e2ee/encoding.js'
import { wrapSecret, unwrapSecret } from '../e2ee/random.js'
import { getUnlockedVault } from '../e2ee/vaultSession.js'
import { getHiveToken, useHiveSession } from '../hive.js'
import type { LocalChannelRecord } from '../chat/schema.js'
import {
  buildChannelFrame,
  channelIdFromSignPub,
  CHANNEL_SETTINGS_TYPE,
  extractChannelAllowList,
} from './channel.js'
import { getChannelRecent, setChannelAllow } from './channelRuntime.js'
import { localGetChannel, localListChannels, localPutChannel } from './commDb.js'
import { publishChannel } from './client.js'
import type { ChannelFrame, ChannelPublishResult } from './types.js'

const TRADE_LOCKED_MESSAGE = '交易密码未解锁，请先解锁'

/** 每频道严格递增 seq（毫秒时间戳打底；同毫秒多次发布不撞 seq，避免被 (signPubKey, seq) 去重误杀） */
const lastSeqByChannel = new Map<string, number>()
const nextChannelSeq = (channelId: string): number => {
  const prev = lastSeqByChannel.get(channelId) ?? 0
  const next = Math.max(Date.now(), prev + 1)
  lastSeqByChannel.set(channelId, next)
  return next
}

export class ChannelError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'ChannelError'
    this.code = code
  }
}

const ownAccountId = (): string | null => {
  if (!getHiveToken()) {
    return null
  }
  return useHiveSession.getState().account?.id ?? null
}

/** 当前账号解锁的 KEK（仅本地私钥解包用）；未解锁或账号不符抛 TRADE_LOCKED */
const requireVaultKek = (): Uint8Array => {
  const accountId = ownAccountId()
  const vault = getUnlockedVault()
  if (!vault || !accountId || vault.accountId !== accountId) {
    throw new ChannelError('TRADE_LOCKED', TRADE_LOCKED_MESSAGE)
  }
  return vault.kek
}

/** 本地频道身份列表 */
export const listLocalChannels = async (): Promise<LocalChannelRecord[]> => await localListChannels()

/** 创建本地频道身份（随机 ML-DSA-65，KEK 包裹存 channels）；未解锁 → TRADE_LOCKED */
export const createLocalChannel = async (label?: string): Promise<LocalChannelRecord> => {
  const kek = requireVaultKek()
  const pair = generateKeyPair()
  const signPubKey = pair.publicKeySign
  const channelId = channelIdFromSignPub(signPubKey)
  const wrappedSignSecretKey = await wrapSecret(kek, pair.signSecretKey)
  const now = new Date().toISOString()
  const record: LocalChannelRecord = {
    channelId,
    signPubKey,
    wrappedSignSecretKey,
    ...(typeof label === 'string' && label.trim() ? { label: label.trim() } : {}),
    allow: null,
    createdAt: now,
    updatedAt: now,
  }
  await localPutChannel(record)
  setChannelAllow(channelId, null)
  return record
}

/** 解包本地频道签名私钥（核对公钥，防替换）；未解锁 → TRADE_LOCKED；非本地频道 → CHANNEL_NOT_FOUND */
export const getLocalChannelSignSecretKey = async (channelId: string): Promise<Uint8Array> => {
  const kek = requireVaultKek()
  const record = await localGetChannel(channelId)
  if (!record) {
    throw new ChannelError('CHANNEL_NOT_FOUND', '本地不存在该频道身份')
  }
  const raw = await unwrapSecret(kek, record.wrappedSignSecretKey)
  if (bytesToBase64Url(ml_dsa65.getPublicKey(raw)) !== record.signPubKey) {
    throw new ChannelError('KEY_MISMATCH', '频道私钥与公钥不一致')
  }
  return raw
}

/** 用本地频道私钥签名并发布任意 payload；返回 `{channel, seq, delivered, online}` */
export const publishLocalChannel = async (
  channelId: string,
  payload: unknown
): Promise<{ channel: string; seq: number; delivered: boolean; online: boolean }> => {
  const record = await localGetChannel(channelId)
  if (!record) {
    throw new ChannelError('CHANNEL_NOT_FOUND', '本地不存在该频道身份')
  }
  const signSecretKey = await getLocalChannelSignSecretKey(channelId)
  const seq = nextChannelSeq(channelId)
  const frame = buildChannelFrame({
    payload,
    signPubKey: record.signPubKey,
    signSecretKey,
    seq,
    ts: Date.now(),
    channel: channelId,
  })
  const result: ChannelPublishResult = await publishChannel(frame)
  return { channel: channelId, seq, delivered: result.delivered, online: result.online }
}

/** 频道主发布 `channel.settings` allow 白名单：签名帧 → publishChannel → 本地立即生效并持久化 */
export const setLocalChannelAllowlist = async (
  channelId: string,
  allow: readonly string[]
): Promise<{ channel: string; allow: string[]; delivered: boolean; online: boolean; seq: number }> => {
  requireVaultKek()
  const record = await localGetChannel(channelId)
  if (!record) {
    throw new ChannelError('CHANNEL_NOT_FOUND', '本地不存在该频道身份')
  }
  const normalized = [...new Set(allow.map((item) => item.trim()).filter((item) => item.length > 0))]
  const signSecretKey = await getLocalChannelSignSecretKey(channelId)
  const seq = nextChannelSeq(channelId)
  const ts = Date.now()
  const frame = buildChannelFrame({
    payload: { type: CHANNEL_SETTINGS_TYPE, allow: normalized, ts },
    signPubKey: record.signPubKey,
    signSecretKey,
    seq,
    ts,
    channel: channelId,
  })
  const result = await publishChannel(frame)
  setChannelAllow(channelId, normalized)
  await localPutChannel({ ...record, allow: normalized, updatedAt: new Date().toISOString() })
  return { channel: channelId, allow: normalized, seq, delivered: result.delivered, online: result.online }
}

/**
 * 入站已验签的 `channel.settings` 帧：验签通过 + 频道主身份（`signPubKey` 派生回 frame.channel）即接受；
 * 更新本地 allow（内存）并在本地存在该频道身份记录时持久化。返回是否接受。
 */
export const acceptChannelSettingsFrame = async (
  channel: string,
  signPubKey: string,
  frame: ChannelFrame
): Promise<boolean> => {
  if (channelIdFromSignPub(signPubKey) !== channel) {
    return false
  }
  const allow = extractChannelAllowList(frame)
  if (!allow) {
    return false
  }
  // 仅频道主签名可更新本地 allow：帧的 signPubKey（已由验签/派生校验）即频道主身份；
  // 篡改 allow 不重签会在 verifyChannelFrame 失败；signPubKey 不派生回 channel 的帧在此拒绝。
  setChannelAllow(channel, allow)
  const record = await localGetChannel(channel)
  if (record && record.signPubKey === signPubKey) {
    await localPutChannel({ ...record, allow, updatedAt: new Date().toISOString() })
  }
  return true
}

/** 从本地持久化的 channels 记录载入 allow 到运行时（页面重载/重连后恢复白名单；缺省 null=不限制） */
export const loadLocalChannelAllowState = async (): Promise<void> => {
  const records = await localListChannels()
  for (const record of records) {
    setChannelAllow(record.channelId, record.allow ?? null)
  }
}

/** 读取最近帧（内存有界，去重后） */
export const recentChannelFrames = (channel?: string | null, limit = 20): ChannelFrame[] =>
  getChannelRecent(channel, limit)
