/**
 * HTML 小程序调试面板的环形日志（仅宿主内存，不落盘、不上传）。
 *
 * 设计：
 * - 只在设置 `miniappDebug` 开启时记录，关闭时不产生任何开销；
 * - 上限 300 条，超出丢弃最旧；
 * - 敏感键（apiKey/token/authorization/password/secret 等）一律替换为 `[redacted]`；
 * - 字符串与 payload 有长度上限，避免把整页快照或提示词塞进内存。
 */
import { create } from 'zustand'
import { useSettings } from '../settings.js'

export type MiniAppDebugCategory =
  | 'tool'
  | 'semantic'
  | 'host-call'
  | 'notice'
  | 'push-chat'
  | 'error'
  | 'lifecycle'

export type MiniAppDebugDirection = 'in' | 'out' | 'info'

export type MiniAppDebugEntry = {
  seq: number
  time: number
  category: MiniAppDebugCategory
  direction: MiniAppDebugDirection
  name: string
  summary: string
  ok?: boolean
  durationMs?: number
  payload?: unknown
}

const MAX_ENTRIES = 300
const MAX_STRING = 600
const MAX_DEPTH = 5
const MAX_KEYS = 40
const MAX_ARRAY = 40
const MAX_PAYLOAD_BYTES = 6 * 1024

const SENSITIVE_KEY = /(api[-_]?key|token|authorization|password|passwd|secret|cookie|credential)/i
/** 文本正文里的凭据形态（sk-… / Bearer …）：即使出现在 summary/自由文本也替换 */
const SENSITIVE_VALUE = /(sk-[A-Za-z0-9_\-…]{6,}|Bearer\s+[A-Za-z0-9._~+/=-]{8,})/gi

const redactText = (text: string): string => text.replace(SENSITIVE_VALUE, '[redacted]')

const truncate = (text: string, max = MAX_STRING): string =>
  text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text

export const redactSensitive = (value: unknown, depth = 0, seen: unknown[] = []): unknown => {
  if (depth > MAX_DEPTH) {return '[depth]'}
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {return value}
  if (typeof value === 'string') {return truncate(redactText(value))}
  if (typeof value === 'bigint') {return `${value.toString()}n`}
  if (typeof value === 'function' || typeof value === 'symbol' || value === undefined) {return null}
  if (typeof value === 'object') {
    if (seen.includes(value)) {return '[circular]'}
    seen.push(value)
    try {
      if (Array.isArray(value)) {
        return value.slice(0, MAX_ARRAY).map((item) => redactSensitive(item, depth + 1, seen))
      }
      const out: Record<string, unknown> = {}
      const keys = Object.keys(value as Record<string, unknown>)
      for (let i = 0; i < keys.length && i < MAX_KEYS; i += 1) {
        const key = keys[i] ?? ''
        const item = (value as Record<string, unknown>)[key]
        out[truncate(key, 60)] = SENSITIVE_KEY.test(key)
          ? '[redacted]'
          : redactSensitive(item, depth + 1, seen)
      }
      return out
    } finally {
      seen.pop()
    }
  }
  return null
}

const capPayload = (value: unknown): unknown => {
  const safe = redactSensitive(value)
  try {
    const text = JSON.stringify(safe)
    if (typeof text === 'string' && text.length > MAX_PAYLOAD_BYTES) {
      return { truncated: true, preview: truncate(text, MAX_PAYLOAD_BYTES - 64) }
    }
  } catch {
    return null
  }
  return safe
}

/** 把任意值压成日志 summary 用的一行短文本 */
export const summarizeValue = (value: unknown, max = 240): string => {
  if (typeof value === 'string') {return truncate(redactText(value), max)}
  if (value === null || value === undefined) {return String(value)}
  if (typeof value !== 'object') {return String(value)}
  try {
    return truncate(JSON.stringify(redactSensitive(value)), max)
  } catch {
    return '[unserializable]'
  }
}

type DebugLogState = {
  entries: MiniAppDebugEntry[]
}

export const useMiniAppDebugLog = create<DebugLogState>(() => ({ entries: [] }))

let seq = 0

export const pushMiniAppDebugLog = (
  entry: Omit<MiniAppDebugEntry, 'seq' | 'time'> & { seq?: number; time?: number }
): MiniAppDebugEntry | null => {
  if (!useSettings.getState().miniappDebug) {return null}
  const item: MiniAppDebugEntry = {
    seq: ++seq,
    time: entry.time ?? Date.now(),
    category: entry.category,
    direction: entry.direction,
    name: truncate(entry.name, 120),
    summary: truncate(redactText(entry.summary), 400),
    ...(entry.ok !== undefined ? { ok: entry.ok } : {}),
    ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
    ...(entry.payload !== undefined ? { payload: capPayload(entry.payload) } : {}),
  }
  useMiniAppDebugLog.setState((state) => {
    const next = state.entries.length >= MAX_ENTRIES
      ? state.entries.slice(state.entries.length - MAX_ENTRIES + 1)
      : state.entries.slice()
    next.push(item)
    return { entries: next }
  })
  return item
}

export const clearMiniAppDebugLog = () => {
  useMiniAppDebugLog.setState({ entries: [] })
}
