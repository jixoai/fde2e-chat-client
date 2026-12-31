/**
 * 本地频道身份（`channels` store，DB v15（v14 建表））与 `channel.settings` **监听者公钥白名单**：
 * - 频道身份 = 随机 ML-DSA-65 签名密钥对（每次新建随机，不派生）；`channelId = base64url(sha3_256(signPubRaw))`；
 * - 私钥用交易密码派生的 KEK（`wrapSecret`）AES-256-GCM 包裹后存本地；未解锁返回 `TRADE_LOCKED`；
 * - `channel.settings` 的 `allow` 是**监听者公钥白名单**：接收方评估入站普通帧时，若本地 allow 非空，
 *   只有「本机监听者公钥」至少有一个在 allow 中才接受；本机监听者公钥 = 当前账号全部联系人的本端配对
 *   公钥 `ownSignPub` + 本机 channels 记录的 `signPubKey`（本机频道主身份）；
 * - allow 缺省 null / 空数组 = 不限制；频道主（`signPubKey` 派生回 channel）发的 settings 帧不受 allow 限制；
 * - settings 帧必须通过 `(signPubKey, seq)` 去重、`ts` ±5 分钟窗、`lastSettingsSeq` 单调递增（防重放回滚）；
 * - 所有记录按账号隔离（`accountId`）；非本地频道（订阅者）也持久化 allow / lastSettingsSeq。
 */
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js'
import { generateKeyPair } from '../e2ee/index.js'
import { bytesToBase64Url } from '../e2ee/encoding.js'
import { wrapSecret, unwrapSecret } from '../e2ee/random.js'
import { getUnlockedVault } from '../e2ee/vaultSession.js'
import { getHiveToken } from '../hive.js'
import type { LocalChannelRecord } from '../chat/schema.js'
import {
  buildChannelFrame,
  channelIdFromSignPub,
  CHANNEL_SETTINGS_TYPE,
  extractChannelAllowList,
} from './channel.js'
import {
  getChannelLastSettingsSeq,
  getChannelRecent,
  setChannelAllow,
  setChannelLastSettingsSeq,
} from './channelRuntime.js'
import {
  commAccountId,
  localGetChannel,
  localListAllChannelRecords,
  localListChannels,
  localPutChannel,
} from './commDb.js'
import { publishChannel } from './client.js'
import type { ChannelFrame, ChannelPublishResult } from './types.js'

const TRADE_LOCKED_MESSAGE = '交易密码未解锁，请先解锁'
/** settings payload ts 与本地时钟允许偏差（±5 分钟，与 Hive 发布校验一致） */
export const CHANNEL_SETTINGS_TS_WINDOW_MS = 5 * 60 * 1000

/** 每账号+频道严格递增 seq（毫秒时间戳打底；同毫秒多次发布不撞 seq，避免被 (signPubKey, seq) 去重误杀） */
const lastSeqByChannel = new Map<string, number>()
const nextChannelSeq = (accountId: string, channelId: string): number => {
  const key = `${accountId}|${channelId}`
  const prev = lastSeqByChannel.get(key) ?? 0
  const next = Math.max(Date.now(), prev + 1)
  lastSeqByChannel.set(key, next)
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
  return commAccountId()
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

/**
 * 本机监听者公钥集合（当前账号）：
 * - 当前账号全部联系人记录的本端配对公钥 `ownSignPub`；
 * - 本机 channels 记录中的本地频道身份公钥 `signPubKey`。
 */
export const myListenerPublicKeys = async (): Promise<string[]> => {
  const keys = new Set<string>()
  try {
    const dmDbMod = await import('../dm/dmDb.js')
    const contacts = await dmDbMod.dbGetAllContacts()
    for (const contact of contacts) {
      if (typeof contact.ownSignPub === 'string' && contact.ownSignPub.length > 0) {
        keys.add(contact.ownSignPub)
      }
    }
  } catch {
    // 无联系人 DB（未登录/无环境）忽略
  }
  try {
    const records = await localListAllChannelRecords()
    for (const record of records) {
      if (typeof record.signPubKey === 'string' && record.signPubKey.length > 0) {
        keys.add(record.signPubKey)
      }
    }
  } catch {
    // 未登录忽略
  }
  return [...keys]
}

/**
 * 入站普通帧的监听者白名单判定：allow 为空/null=不限制；否则本机监听者公钥至少一个在 allow 中才接受。
 * 未登录（无法确定本机监听者公钥）时对非空 allow fail-closed。
 */
export const isListenerAllowedByOwnKeys = (allow: readonly string[] | null, myKeys: readonly string[]): boolean => {
  if (!allow || allow.length === 0) {
    return true
  }
  if (myKeys.length === 0) {
    return false
  }
  return myKeys.some((key) => allow.includes(key))
}

/** 本地频道身份列表（不含非本地频道监听记录；不含私钥包裹） */
export const listLocalChannels = async (): Promise<LocalChannelRecord[]> => await localListChannels()

/** 创建本地频道身份（随机 ML-DSA-65，KEK 包裹存 channels）；未解锁 → TRADE_LOCKED */
export const createLocalChannel = async (label?: string): Promise<LocalChannelRecord> => {
  const accountId = ownAccountId()
  if (!accountId) {
    throw new ChannelError('UNAUTHENTICATED', '请先登录 FDE2E 账号')
  }
  const kek = requireVaultKek()
  const pair = generateKeyPair()
  const signPubKey = pair.publicKeySign
  const channelId = channelIdFromSignPub(signPubKey)
  const wrappedSignSecretKey = await wrapSecret(kek, pair.signSecretKey)
  const now = new Date().toISOString()
  const record: LocalChannelRecord = {
    key: `${accountId}|${channelId}`,
    accountId,
    channelId,
    signPubKey,
    wrappedSignSecretKey,
    ...(typeof label === 'string' && label.trim() ? { label: label.trim() } : {}),
    allow: null,
    lastSettingsSeq: null,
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
  if (!record || typeof record.wrappedSignSecretKey !== 'string' || typeof record.signPubKey !== 'string') {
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
  const accountId = ownAccountId()
  if (!accountId) {
    throw new ChannelError('UNAUTHENTICATED', '请先登录 FDE2E 账号')
  }
  const record = await localGetChannel(channelId)
  if (!record || !record.signPubKey) {
    throw new ChannelError('CHANNEL_NOT_FOUND', '本地不存在该频道身份')
  }
  const signSecretKey = await getLocalChannelSignSecretKey(channelId)
  const seq = nextChannelSeq(accountId, channelId)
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

/** 频道主发布 `channel.settings` 监听者白名单：签名帧 → publishChannel → 本地立即生效并持久化 */
export const setLocalChannelAllowlist = async (
  channelId: string,
  allow: readonly string[]
): Promise<{ channel: string; allow: string[]; delivered: boolean; online: boolean; seq: number }> => {
  const accountId = ownAccountId()
  if (!accountId) {
    throw new ChannelError('UNAUTHENTICATED', '请先登录 FDE2E 账号')
  }
  requireVaultKek()
  const record = await localGetChannel(channelId)
  if (!record || !record.signPubKey) {
    throw new ChannelError('CHANNEL_NOT_FOUND', '本地不存在该频道身份')
  }
  const normalized = [...new Set(allow.map((item) => item.trim()).filter((item) => item.length > 0))]
  const signSecretKey = await getLocalChannelSignSecretKey(channelId)
  const seq = nextChannelSeq(accountId, channelId)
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
  setChannelLastSettingsSeq(channelId, seq)
  await localPutChannel({
    ...record,
    allow: normalized,
    lastSettingsSeq: Math.max(record.lastSettingsSeq ?? 0, seq),
    updatedAt: new Date().toISOString(),
  })
  return { channel: channelId, allow: normalized, seq, delivered: result.delivered, online: result.online }
}

export type SettingsApplyResult =
  | { accepted: true; allow: string[] }
  | { accepted: false; reason: string }

/**
 * 入站 `channel.settings` 帧（已验签且已在去重之后调用）：
 * - 仅频道主签名生效（`signPubKey` 派生回 channel）；
 * - `ts` 必须在 ±5 分钟窗内；
 * - `seq` 必须严格大于该频道已应用的 `lastSettingsSeq`（防重放回滚，持久化跨刷新）；
 * - 更新本地 allow + lastSettingsSeq（内存）并按账号持久化（本地频道身份与非本地频道订阅记录都写）；
 * - 非本地频道（本地无记录）也写入监听状态记录 `{accountId, channelId, allow, lastSettingsSeq}` 以便刷新后仍生效。
 */
export const acceptChannelSettingsFrame = async (
  channel: string,
  signPubKey: string,
  frame: ChannelFrame
): Promise<SettingsApplyResult> => {
  const accountId = ownAccountId()
  if (!accountId) {
    return { accepted: false, reason: 'UNAUTHENTICATED' }
  }
  if (channelIdFromSignPub(signPubKey) !== channel) {
    return { accepted: false, reason: 'NOT_OWNER' }
  }
  const allow = extractChannelAllowList(frame)
  if (!allow) {
    return { accepted: false, reason: 'BAD_SETTINGS_PAYLOAD' }
  }
  const payload = frame.payload as { ts?: unknown }
  if (typeof payload.ts !== 'number' || !Number.isFinite(payload.ts)) {
    return { accepted: false, reason: 'MISSING_TS' }
  }
  if (Math.abs(Date.now() - payload.ts) > CHANNEL_SETTINGS_TS_WINDOW_MS) {
    return { accepted: false, reason: 'TS_OUT_OF_WINDOW' }
  }
  const existing = await localGetChannel(channel, accountId)
  const persistedLast = existing?.lastSettingsSeq ?? null
  const lastSeq = Math.max(getChannelLastSettingsSeq(channel), typeof persistedLast === 'number' ? persistedLast : 0)
  if (frame.seq <= lastSeq) {
    return { accepted: false, reason: 'STALE_SEQ' }
  }
  setChannelAllow(channel, allow)
  setChannelLastSettingsSeq(channel, frame.seq)
  const now = new Date().toISOString()
  if (existing) {
    await localPutChannel({
      ...existing,
      allow,
      lastSettingsSeq: frame.seq,
      updatedAt: now,
    })
  } else {
    // 非本地频道：持久化监听状态（不含私钥/公钥身份），刷新后 allow 仍生效
    await localPutChannel({
      key: '',
      accountId,
      channelId: channel,
      allow,
      lastSettingsSeq: frame.seq,
      createdAt: now,
      updatedAt: now,
    })
  }
  return { accepted: true, allow }
}

/** 当前账号是否拥有该频道的本地身份（私钥包裹） */
export const hasLocalChannelIdentity = async (channelId: string): Promise<boolean> => {
  const record = await localGetChannel(channelId)
  return Boolean(record && record.signPubKey && record.wrappedSignSecretKey)
}

/**
 * 从本地持久化的 channels 记录载入 allow / lastSettingsSeq 到运行时（页面重载/重连后恢复白名单；缺省 null=不限制）。
 * 只加载当前账号记录（localListAllChannelRecords 已按 accountId 过滤）。
 */
export const loadLocalChannelAllowState = async (): Promise<void> => {
  const records = await localListAllChannelRecords()
  for (const record of records) {
    setChannelAllow(record.channelId, record.allow ?? null)
    if (typeof record.lastSettingsSeq === 'number') {
      setChannelLastSettingsSeq(record.channelId, record.lastSettingsSeq)
    }
  }
}

/** 读取最近帧（内存有界，去重后） */
export const recentChannelFrames = (channel?: string | null, limit = 20): ChannelFrame[] =>
  getChannelRecent(channel, limit)
