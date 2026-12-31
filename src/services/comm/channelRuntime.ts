/**
 * 频道接收管线运行时状态（内存，有界；**按当前登录账号 + 浏览器上下文隔离**）：
 * - 本地 allow 白名单（按频道 channelId；默认 null=不限制）；**监听者公钥白名单**：allow 非空时，
 *   只有本机监听者公钥（联系人配对本端公钥 ownSignPub + 本机频道公钥）在 allow 中才接受普通帧；
 *   持久化见 `channels` 记录（本地频道身份与非本地频道订阅记录都保存 allow / lastSettingsSeq）；
 * - `(signPubKey, seq)` 去重（每频道有界 LRU，最多 512 条，超出淘汰最旧）；
 * - 最近已接受帧（去重后，每账号最多 100 条，供 channel_recent / UI）。
 */
import { useHiveSession } from '../hive.js'
import type { ChannelFrame } from './types.js'

export const CHANNEL_DEDUPE_LIMIT = 512
export const CHANNEL_RECENT_LIMIT = 100

const clientId = (): string => {
  const value = (globalThis as { __IDB_CLIENT__?: unknown }).__IDB_CLIENT__
  return typeof value === 'string' && value ? value : 'default'
}

/** 当前账号作用域 id（未登录时退回匿名作用域；账号切换后自然隔离） */
export const currentChannelScope = (): string => {
  const accountId = useHiveSession.getState().account?.id ?? null
  return `${clientId()}|${accountId ? String(accountId) : '__anonymous__'}`
}

const channelAllows = new Map<string, string[] | null>()
/** scopeKey -> Map(`${signPubKey}\u0000${seq}` -> true)（Map 插入序即淘汰顺序） */
const channelSeen = new Map<string, Map<string, true>>()
/** accountScope -> ChannelFrame[] */
const recentFrames = new Map<string, ChannelFrame[]>()
/** scopeKey -> 已应用的 settings 帧最大 seq（内存镜像；持久化见 channels 记录 lastSettingsSeq） */
const channelSettingsSeq = new Map<string, number>()

const scopeKey = (channelId: string): string => `${currentChannelScope()}|${channelId}`

const recentFor = (): ChannelFrame[] => {
  const scope = currentChannelScope()
  let list = recentFrames.get(scope)
  if (!list) {
    list = []
    recentFrames.set(scope, list)
  }
  return list
}

/** 取本地 allow（未设置返回 null=不限制） */
export const getChannelAllow = (channelId: string): string[] | null => {
  const value = channelAllows.get(scopeKey(channelId))
  return value === undefined ? null : value
}

/** 设置本地 allow（null/空数组=不限制；仅更新内存） */
export const setChannelAllow = (channelId: string, allow: readonly string[] | null): void => {
  if (!allow || allow.length === 0) {
    channelAllows.set(scopeKey(channelId), null)
    return
  }
  channelAllows.set(scopeKey(channelId), [...new Set(allow)])
}

/** 已应用的 settings 最大 seq（无则 0） */
export const getChannelLastSettingsSeq = (channelId: string): number =>
  channelSettingsSeq.get(scopeKey(channelId)) ?? 0

/** 记录已应用的 settings seq（单调递增） */
export const setChannelLastSettingsSeq = (channelId: string, seq: number): void => {
  const key = scopeKey(channelId)
  const prev = channelSettingsSeq.get(key) ?? 0
  if (seq > prev) {
    channelSettingsSeq.set(key, seq)
  }
}

/** 标记 `(signPubKey, seq)` 是否首次见到；重复（已见过）返回 false */
export const markChannelFrameSeen = (frame: ChannelFrame): boolean => {
  const key = scopeKey(frame.channel)
  let seen = channelSeen.get(key)
  if (!seen) {
    seen = new Map()
    channelSeen.set(key, seen)
  }
  const dedupeKey = `${frame.signPubKey}\u0000${frame.seq}`
  if (seen.has(dedupeKey)) {
    return false
  }
  seen.set(dedupeKey, true)
  while (seen.size > CHANNEL_DEDUPE_LIMIT) {
    const oldest = seen.keys().next().value
    if (oldest === undefined) {
      break
    }
    seen.delete(oldest)
  }
  return true
}

/** 记录一条已验签且通过监听者白名单的帧到有界 recent 列表 */
export const appendChannelRecent = (frame: ChannelFrame): void => {
  const list = recentFor()
  list.push(frame)
  while (list.length > CHANNEL_RECENT_LIMIT) {
    list.shift()
  }
}

/** 读取最近帧（可按频道过滤；返回副本） */
export const getChannelRecent = (channel?: string | null, limit = 20): ChannelFrame[] => {
  const max = Math.max(1, Math.min(CHANNEL_RECENT_LIMIT, Math.floor(limit) || 20))
  const list = recentFor()
  const filtered = channel ? list.filter((frame) => frame.channel === channel) : list
  return filtered.slice(-max)
}

/** 测试/探针用：清空运行时状态（allow / 去重 / recent / settings seq；全部或指定账号） */
export const resetChannelRuntimeState = (accountId?: string | null): void => {
  if (accountId === undefined) {
    channelAllows.clear()
    channelSeen.clear()
    recentFrames.clear()
    channelSettingsSeq.clear()
    return
  }
  const prefix = `${clientId()}|${accountId ? String(accountId) : '__anonymous__'}|`
  for (const map of [channelAllows, channelSeen, channelSettingsSeq]) {
    for (const key of [...map.keys()]) {
      if (key.startsWith(prefix)) {
        map.delete(key)
      }
    }
  }
  recentFrames.delete(prefix.slice(0, -1))
}
