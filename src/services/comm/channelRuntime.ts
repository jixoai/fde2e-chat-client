/**
 * 频道接收管线运行时状态（内存，有界；按浏览器上下文 `__IDB_CLIENT__` 隔离，与本地 DB 一致）：
 * - 本地 allow 白名单（按频道 channelId；默认 null=不限制）；持久化见 channels record.allow；
 * - `(signPubKey, seq)` 去重（每频道有界 LRU，最多 512 条，超出淘汰最旧）；
 * - 最近已接受帧（去重后，每上下文最多 100 条，供 channel_recent / UI）。
 */
import type { ChannelFrame } from './types.js'

export const CHANNEL_DEDUPE_LIMIT = 512
export const CHANNEL_RECENT_LIMIT = 100

const clientId = (): string => {
  const value = (globalThis as { __IDB_CLIENT__?: unknown }).__IDB_CLIENT__
  return typeof value === 'string' && value ? value : 'default'
}

const channelAllows = new Map<string, string[] | null>()
/** scopeKey -> Map(`${signPubKey}\u0000${seq}` -> true)（Map 插入序即淘汰顺序） */
const channelSeen = new Map<string, Map<string, true>>()
const recentFrames = new Map<string, ChannelFrame[]>()

const scopeKey = (channelId: string): string => `${clientId()}|${channelId}`

const recentFor = (): ChannelFrame[] => {
  const scope = clientId()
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

/** 记录一条已验签且被白名单接受的帧到有界 recent 列表 */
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

/** 测试/探针用：清空运行时状态（allow / 去重 / recent；全部上下文） */
export const resetChannelRuntimeState = (): void => {
  channelAllows.clear()
  channelSeen.clear()
  recentFrames.clear()
}
