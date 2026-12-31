/**
 * 零存储通讯 WebSocket 客户端实现（见 types.ts 契约摘要）。
 *
 * 生命周期：
 * - `startCommBridge()` 订阅 Hive 登录态：登录后连接 + hello 鉴权，登出/切账号断开重置；
 * - 断线/异常 close 按指数退避重连；hello 失败（4001/4401）不重连，等 token 变化；
 * - 重连成功（hello.ok）后自动 `host.register` 并重新订阅已登记的频道。
 */
import { create } from 'zustand'
import { getHiveToken, useHiveSession, type HiveChatAccount } from '../hive.js'
import { channelIdFromSignPub, CHANNEL_SETTINGS_TYPE, verifyChannelFrame } from './channel.js'
import {
  appendChannelRecent,
  getChannelAllow,
  markChannelFrameSeen,
  resetChannelRuntimeState,
} from './channelRuntime.js'
import {
  COMM_SAFE_FRAME_BYTES,
  CommError,
  type ChannelFrame,
  type ChannelListener,
  type ChannelPublishResult,
  type ChannelSubscribeResult,
  type CommAccount,
  type CommSocketLike,
  type CommState,
  type HostHandler,
  type HostRequest,
  type HostResponse,
  type RelayEnvelope,
  type RelayListener,
  type RelaySendResult,
} from './types.js'

export type {
  ChannelFrame,
  ChannelListener,
  ChannelPublishResult,
  ChannelSubscribeResult,
  CommAccount,
  CommState,
  HostHandler,
  HostRequest,
  HostResponse,
  RelayEnvelope,
  RelayListener,
  RelaySendResult,
} from './types.js'
export { COMM_MAX_FRAME_BYTES, COMM_SAFE_FRAME_BYTES, CommError, type CommErrorCode } from './types.js'

/** 客户端通讯 origin：`__COMM_ORIGIN__`（空=同 `__HIVE_API_ORIGIN__`） */
export const commOrigin = (): string => {
  const comm = typeof __COMM_ORIGIN__ === 'string' ? __COMM_ORIGIN__.trim() : ''
  const hive = typeof __HIVE_API_ORIGIN__ === 'string' ? __HIVE_API_ORIGIN__.trim() : ''
  return (comm || hive).replace(/\/+$/, '')
}

/** 推导 WS URL：http→ws / https→wss + `/api/chat/ws`（origin 为空返回 ''） */
export const commWsUrl = (origin: string = commOrigin()): string => {
  const base = origin.replace(/\/+$/, '')
  if (!base) {
    return ''
  }
  try {
    const url = new URL(base)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/api/chat/ws`
    url.search = ''
    url.hash = ''
    return url.toString()
  } catch {
    return ''
  }
}

export const useCommStore = create<CommState>(() => ({
  phase: 'disconnected',
  connected: false,
  online: false,
  accountId: null,
  lastError: null,
  retryAttempt: 0,
  hostRegistered: false,
}))

const DEFAULT_RETRY_BASE_MS = 1_000
const RETRY_MAX_MS = 30_000
const DEFAULT_HELLO_TIMEOUT_MS = 10_000
const REQUEST_TIMEOUT_MS = 15_000
let RETRY_BASE_MS = DEFAULT_RETRY_BASE_MS
let HELLO_TIMEOUT_MS = DEFAULT_HELLO_TIMEOUT_MS
/** hello 失败鉴权 close code：不自动重连（等 token 变化/手动 reconnect） */
const AUTH_CLOSE_CODES = new Set([4001, 4401])

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

type PendingRequest = {
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  timer: ReturnType<typeof setTimeout> | null
  kind: string
}

let socket: CommSocketLike | null = null
let generation = 0
let stopped = true
let retryTimer: ReturnType<typeof setTimeout> | null = null
let connecting = false
let helloWaiter: {
  resolve: () => void
  reject: (error: unknown) => void
  timer: ReturnType<typeof setTimeout> | null
} | null = null
let reqSeq = 0
const pending = new Map<string, PendingRequest>()
const relayListeners = new Set<RelayListener>()
const channelListeners = new Set<{ channel: string | null; fn: ChannelListener }>()
/** 已订阅频道（重连后自动重新 subscribe） */
const subscribedChannels = new Set<string>()
/** host 处理器表（按注册顺序；`*` 通配） */
const hostHandlers: Array<{ path: string; handler: HostHandler }> = []

const setState = (patch: Partial<CommState>): void => {
  useCommStore.setState(patch)
}

const clearTimer = (timer: ReturnType<typeof setTimeout> | null): void => {
  if (timer !== null) {
    clearTimeout(timer)
  }
}

const unrefTimer = (timer: ReturnType<typeof setTimeout>): void => {
  ;(timer as unknown as { unref?: () => void }).unref?.()
}

const newReqId = (prefix: string): string => {
  reqSeq += 1
  return `${prefix}-${reqSeq}`
}

const rawSocketSend = (payload: unknown): boolean => {
  if (!socket || socket.readyState !== 1) {
    return false
  }
  try {
    socket.send(JSON.stringify(payload))
    return true
  } catch {
    return false
  }
}

const settlePending = (error: CommError | null): void => {
  for (const [key, entry] of pending) {
    clearTimer(entry.timer)
    pending.delete(key)
    if (error) {
      entry.reject(error)
    } else {
      entry.reject(new CommError('E_COMM_OFFLINE', '通讯连接已断开'))
    }
  }
}

const rejectHello = (error: CommError): void => {
  if (helloWaiter) {
    clearTimer(helloWaiter.timer)
    const waiter = helloWaiter
    helloWaiter = null
    waiter.reject(error)
  }
}

/** 发送带 reqId 的请求并等待对应结果帧；离线时 reject E_COMM_OFFLINE。 */
const request = <T>(payload: Record<string, unknown>, kind: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> => {
  return new Promise<T>((resolve, reject) => {
    if (!socket || socket.readyState !== 1 || !useCommStore.getState().online) {
      reject(new CommError('E_COMM_OFFLINE', '通讯未连接'))
      return
    }
    const reqId = newReqId(kind)
    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      pending.delete(reqId)
      reject(new CommError('E_TIMEOUT', '通讯请求超时'))
    }, timeoutMs)
    unrefTimer(timer)
    pending.set(reqId, {
      resolve: (value) => resolve(value as T),
      reject,
      timer,
      kind,
    })
    if (!rawSocketSend({ ...payload, reqId })) {
      clearTimer(timer)
      timer = null
      pending.delete(reqId)
      reject(new CommError('E_COMM_OFFLINE', '通讯未连接'))
    }
  })
}

// ---------------------------------------------------------------------------
// 入站帧处理
// ---------------------------------------------------------------------------

const respondHost = (reqId: string, response: HostResponse): void => {
  let bodyBase64 = response.bodyBase64
  if (bodyBase64 === undefined) {
    const body = response.body
    if (body === undefined || body === null) {
      bodyBase64 = ''
    } else if (typeof body === 'string') {
      bodyBase64 = bytesToB64(new TextEncoder().encode(body))
    } else if (body instanceof Uint8Array) {
      bodyBase64 = bytesToB64(body)
    } else {
      bodyBase64 = bytesToB64(new TextEncoder().encode(JSON.stringify(body)))
    }
  }
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    ...(response.headers ?? {}),
  }
  rawSocketSend({ type: 'host.response', reqId, status: response.status, headers, bodyBase64 })
}

const b64ToBytes = (value: string): Uint8Array => {
  if (!value) {
    return new Uint8Array(0)
  }
  try {
    const binary = atob(value)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    return bytes
  } catch {
    return new Uint8Array(0)
  }
}

const bytesToB64 = (bytes: Uint8Array): string => {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

/**
 * 按注册顺序线性匹配 host 处理器：精确/前缀 `/*` 先注册先命中；
 * 泛用兜底 `/*`（root 分发器）永远最后匹配——即使它先于其它处理器注册，也不遮挡更具体的路由
 * （例如内置 `/goods/*` 与后续 `registerHostHandler('/probe/*')`）。
 */
const matchHandler = (path: string): HostHandler | null => {
  for (const entry of hostHandlers) {
    if (entry.path === '/*') {
      continue
    }
    if (entry.path.endsWith('/*')) {
      const prefix = entry.path.slice(0, -1)
      if (path === prefix || path.startsWith(prefix)) {
        return entry.handler
      }
    } else if (entry.path === path) {
      return entry.handler
    }
  }
  const fallback = hostHandlers.find((entry) => entry.path === '/*')
  return fallback ? fallback.handler : null
}

const usernameFromHostHeader = (headers: Record<string, string>): string | undefined => {
  const raw = headers['x-forwarded-host'] ?? headers['host'] ?? ''
  const host = raw.toLowerCase().replace(/:\d+$/, '')
  const template = typeof __USER_HOST_TEMPLATE__ === 'string' ? __USER_HOST_TEMPLATE__ : ''
  let suffix = '.user.chat.fde2e.com'
  try {
    const parsed = new URL(template.replace('{username}', 'x'))
    suffix = `.${parsed.hostname.replace(/^x\./, '')}`.toLowerCase()
  } catch {
    // 模板非法时使用契约默认后缀
  }
  if (!host.endsWith(suffix)) {
    return undefined
  }
  const label = host.slice(0, host.length - suffix.length)
  return /^[a-z0-9]{3,30}$/.test(label) ? label : undefined
}

const handleHostRequest = async (msg: Record<string, unknown>): Promise<void> => {
  const reqId = typeof msg.reqId === 'string' ? msg.reqId : ''
  if (!reqId) {
    return
  }
  const method = typeof msg.method === 'string' ? msg.method.toUpperCase() : 'GET'
  let path = typeof msg.path === 'string' ? msg.path : '/'
  if (!path.startsWith('/')) {
    path = `/${path}`
  }
  const query = typeof msg.query === 'string' ? msg.query : ''
  const headers: Record<string, string> = {}
  if (isPlainObject(msg.headers)) {
    for (const [key, value] of Object.entries(msg.headers)) {
      if (typeof value === 'string') {
        headers[key.toLowerCase()] = value
      }
    }
  }
  const body = typeof msg.bodyBase64 === 'string' ? b64ToBytes(msg.bodyBase64) : new Uint8Array(0)
  const account = useCommStore.getState().accountId ?? ''
  const username = useCommStore.getState() ? useHiveSession.getState().account?.username ?? null : null
  const hostUsername = usernameFromHostHeader(headers)
  const req: HostRequest = {
    reqId,
    method,
    path,
    query,
    headers,
    bodyBase64: typeof msg.bodyBase64 === 'string' ? msg.bodyBase64 : '',
    body,
    ...(headers['x-forwarded-host'] || headers['host']
      ? { host: headers['x-forwarded-host'] ?? headers['host'] }
      : {}),
    ...(hostUsername ? { username: hostUsername } : username ? { username } : {}),
  }
  const handler = matchHandler(path)
  if (!handler) {
    respondHost(reqId, {
      status: 404,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: { error: 'NOT_FOUND' },
    })
    return
  }
  try {
    const response = await handler(req, {
      accountId: account,
      username: hostUsername ?? username,
    })
    if (!response) {
      respondHost(reqId, {
        status: 404,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: { error: 'NOT_FOUND' },
      })
      return
    }
    respondHost(reqId, response)
  } catch (error) {
    respondHost(reqId, {
      status: 500,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: { error: 'HOST_HANDLER_FAILED', message: error instanceof Error ? error.message : String(error) },
    })
  }
}

/**
 * 从原始 WS 文本中提取 `{"type":"channel.frame","frame":{...,"payload":<raw>...}}` 的 payload 原始字节文本
 * （P2-2：与 Hive RawMessage 保持一致，不依赖 JSON.parse/stringify 重排）。找不到返回 undefined。
 */
export const extractRawChannelPayload = (text: string): string | undefined => {
  const scanValueEnd = (source: string, start: number): number => {
    const first = source[start]
    if (first === '"') {
      let i = start + 1
      while (i < source.length) {
        if (source[i] === '\\') {
          i += 2
          continue
        }
        if (source[i] === '"') {
          return i + 1
        }
        i += 1
      }
      return -1
    }
    if (first === '{' || first === '[') {
      let depth = 0
      let i = start
      while (i < source.length) {
        const ch = source[i]
        if (ch === '"') {
          i += 1
          while (i < source.length) {
            if (source[i] === '\\') {
              i += 2
              continue
            }
            if (source[i] === '"') {
              i += 1
              break
            }
            i += 1
          }
          continue
        }
        if (ch === '{' || ch === '[') {
          depth += 1
        } else if (ch === '}' || ch === ']') {
          depth -= 1
          if (depth === 0) {
            return i + 1
          }
        }
        i += 1
      }
      return -1
    }
    let i = start
    while (i < source.length && !/[\s,}\]}]/.test(source[i] ?? '')) {
      i += 1
    }
    return i
  }
  const findTopLevelValue = (source: string, key: string): { start: number; end: number } | null => {
    let depth = 0
    let i = 0
    // P2-1：与 JSON.parse / Hive 一致——重复顶层键取最后一次出现（避免哈希与分发语义错位）
    let found: { start: number; end: number } | null = null
    while (i < source.length) {
      const ch = source[i]
      if (ch === '"') {
        const start = i
        i += 1
        while (i < source.length) {
          if (source[i] === '\\') {
            i += 2
            continue
          }
          if (source[i] === '"') {
            i += 1
            break
          }
          i += 1
        }
        if (depth === 1) {
          const token = source.slice(start, i)
          if (token === `"${key}"`) {
            let j = i
            while (j < source.length && /\s/.test(source[j] ?? '')) {
              j += 1
            }
            if (source[j] === ':') {
              j += 1
              while (j < source.length && /\s/.test(source[j] ?? '')) {
                j += 1
              }
              const valueStart = j
              const valueEnd = scanValueEnd(source, valueStart)
              if (valueEnd > valueStart) {
                found = { start: valueStart, end: valueEnd }
              }
            }
          }
        }
        continue
      }
      if (ch === '{' || ch === '[') {
        depth += 1
      } else if (ch === '}' || ch === ']') {
        depth -= 1
      }
      i += 1
    }
    return found
  }
  const frameRange = findTopLevelValue(text, 'frame')
  if (!frameRange) {
    return undefined
  }
  const frameText = text.slice(frameRange.start, frameRange.end)
  const payloadRange = findTopLevelValue(frameText, 'payload')
  if (!payloadRange) {
    return undefined
  }
  return frameText.slice(payloadRange.start, payloadRange.end)
}

const channelFrameRawPayloads = new WeakMap<object, string>()

let relayDispatchChain: Promise<void> = Promise.resolve()
const enqueueRelayDispatch = (envelope: RelayEnvelope): void => {
  relayDispatchChain = relayDispatchChain
    .then(async () => {
      for (const listener of [...relayListeners]) {
        try {
          await listener(envelope)
        } catch {
          // 监听器异常不影响其它监听器与后续帧
        }
      }
    })
    .catch(() => {})
}

/** 频道状态（allow / lastSettingsSeq）按账号加载的 promise：hello.ok 后启动；首帧处理前等待其完成（fail-closed） */
let channelStateLoad: Promise<void> | null = null
/** 入站频道帧串行链：保证 verify / 去重 / 白名单 / settings 状态切换按到达顺序执行 */
let channelDispatchChain: Promise<void> = Promise.resolve()

const ensureChannelStateLoaded = async (): Promise<void> => {
  // 未加载（首次/重连/账号切换后）先按当前账号从本地 DB 恢复 allow + lastSettingsSeq，再评估帧（fail-closed）
  if (!channelStateLoad) {
    channelStateLoad = import('./channels.js')
      .then((mod) => mod.loadLocalChannelAllowState())
      .catch(() => {})
  }
  try {
    await channelStateLoad
  } catch {
    // 加载失败按未加载处理（非空 allow 时由 listener 白名单 fail-closed）
  }
}

/**
 * 入站频道帧管线（P0 安全边界）：
 * 1) 先验签（优先用原始 payload 字节文本；空串/缺失回退 JSON.stringify）；失败丢弃、不通知 listener；
 * 2) `channel.settings` 帧（频道主签名）：先 `(signPubKey, seq)` 去重 → ts ±5 分钟窗 → seq 单调递增
 *    （lastSettingsSeq 持久化）→ 更新本地 allow/持久化；重复/超窗/旧 seq 一律不改变状态；
 * 3) 普通帧：本地 allow（**监听者公钥白名单**）非空时，仅当本机监听者公钥（联系人 ownSignPub + 本机频道公钥）
 *    有交集才接受，否则丢弃；
 * 4) `(signPubKey, seq)` 去重（每频道有界）；通过后记录 `channelRecent`（有界）+ 分发 `channelListeners`。
 */
const acceptInboundChannelFrame = async (frame: ChannelFrame, rawPayload?: string): Promise<void> => {
  const options = typeof rawPayload === 'string' && rawPayload.length > 0 ? { rawPayloadText: rawPayload } : {}
  if (!verifyChannelFrame(frame, options)) {
    return
  }
  const payload = frame.payload
  const isSettings =
    payload !== null && typeof payload === 'object' && !Array.isArray(payload) &&
    (payload as { type?: unknown }).type === CHANNEL_SETTINGS_TYPE
  if (isSettings) {
    // settings 帧仅频道主签名才生效（帧该频道派生的公钥即频道主身份）；篡改/非频道主一律丢弃、不更新本地 allow
    if (channelIdFromSignPub(frame.signPubKey) !== frame.channel) {
      return
    }
    // P1-4：先去重再应用（重复帧不改变任何状态，不回滚 allow）
    if (!markChannelFrameSeen(frame)) {
      return
    }
    await ensureChannelStateLoaded()
    // ts 窗 + lastSettingsSeq 单调递增 + 按账号持久化
    const { acceptChannelSettingsFrame } = await import('./channels.js')
    const result = await acceptChannelSettingsFrame(frame.channel, frame.signPubKey, frame)
    if (!result.accepted) {
      return
    }
  } else {
    await ensureChannelStateLoaded()
    const allow = getChannelAllow(frame.channel)
    if (allow && allow.length > 0) {
      const { isListenerAllowedByOwnKeys, myListenerPublicKeys } = await import('./channels.js')
      const myKeys = await myListenerPublicKeys()
      if (!isListenerAllowedByOwnKeys(allow, myKeys)) {
        return
      }
    }
    if (!markChannelFrameSeen(frame)) {
      return
    }
  }
  appendChannelRecent(frame)
  for (const entry of [...channelListeners]) {
    if (entry.channel === null || entry.channel === frame.channel) {
      try {
        entry.fn(frame)
      } catch {
        // 监听器异常忽略
      }
    }
  }
}

const enqueueInboundChannelFrame = (frame: ChannelFrame, rawPayload?: string): void => {
  channelDispatchChain = channelDispatchChain
    .then(() => acceptInboundChannelFrame(frame, rawPayload))
    .catch(() => {})
}

const handleMessage = (raw: unknown): void => {
  let text: string
  if (typeof raw === 'string') {
    text = raw
  } else if (raw instanceof ArrayBuffer) {
    text = new TextDecoder().decode(new Uint8Array(raw))
  } else if (ArrayBuffer.isView(raw)) {
    text = new TextDecoder().decode(raw)
  } else {
    return
  }
  let msg: unknown
  try {
    msg = JSON.parse(text)
  } catch {
    return
  }
  if (!isPlainObject(msg)) {
    return
  }
  const type = typeof msg.type === 'string' ? msg.type : ''
  if (type === 'hello.ok') {
    const rawAccount = msg.account
    const account: CommAccount | null = isPlainObject(rawAccount)
      ? {
          id: String(rawAccount.id ?? ''),
          username: String(rawAccount.username ?? ''),
          displayName: String(rawAccount.displayName ?? ''),
        }
      : null
    if (helloWaiter) {
      clearTimer(helloWaiter.timer)
      const waiter = helloWaiter
      helloWaiter = null
      waiter.resolve()
    }
    useHiveSession.setState((state) => {
      if (!state.account && account) {
        return {
          ...state,
          account: { id: account.id, username: account.username, displayName: account.displayName } as HiveChatAccount,
        }
      }
      return state
    })
    setState({
      phase: 'online',
      connected: true,
      online: true,
      accountId: account?.id ?? useCommStore.getState().accountId,
      lastError: null,
      retryAttempt: 0,
    })
    void registerHost().catch(() => {})
    // 恢复本地持久化的频道 allow / lastSettingsSeq（按当前账号；首帧处理前 await 完成，fail-closed）
    channelStateLoad = import('./channels.js')
      .then((mod) => mod.loadLocalChannelAllowState())
      .catch(() => {})
    for (const channel of [...subscribedChannels]) {
      void subscribeChannel(channel).catch(() => {})
    }
    return
  }
  if (type === 'error') {
    const code = typeof msg.code === 'string' ? msg.code : 'E_PROTOCOL'
    const reqId = typeof msg.reqId === 'string' ? msg.reqId : ''
    if (reqId && pending.has(reqId)) {
      const entry = pending.get(reqId) as PendingRequest
      pending.delete(reqId)
      clearTimer(entry.timer)
      entry.reject(new CommError(code, `通讯错误：${code}`))
      return
    }
    // P2-1：服务端限流/验签等 error 帧不带 reqId（Hive commSendError 仅 {type:'error',code}）：
    // 按 kind 拒绝最早的在途请求（relay / channel.publish 等），避免退化为 15s 超时。
    const rejectByKind = (kinds: string[]): boolean => {
      let targetKey: string | null = null
      for (const [key, entry] of pending) {
        if (kinds.includes(entry.kind)) {
          targetKey = key
          break
        }
      }
      if (!targetKey) {
        return false
      }
      const entry = pending.get(targetKey) as PendingRequest
      pending.delete(targetKey)
      clearTimer(entry.timer)
      entry.reject(new CommError(code, `通讯错误：${code}`))
      return true
    }
    if (code === 'E_RATE_LIMITED') {
      setState({ lastError: 'E_RATE_LIMITED' })
      if (!rejectByKind(['relay', 'channel.publish', 'channel.subscribe', 'channel.unsubscribe'])) {
        // 无在途请求：保持 lastError 供上层观察
      }
      return
    }
    if (code === 'E_CHANNEL_SIGNATURE_INVALID' || code === 'E_VALIDATION' || code === 'E_FRAME_TOO_LARGE' || code === 'E_INTERNAL') {
      if (rejectByKind(['channel.publish'])) {
        return
      }
      if (code === 'E_VALIDATION' && rejectByKind(['relay'])) {
        return
      }
      if (rejectByKind(['relay', 'channel.publish', 'host.register', 'channel.subscribe', 'channel.unsubscribe'])) {
        return
      }
    }
    setState({ lastError: code })
    return
  }
  // 请求/响应路由（按 reqId）
  const reqId = typeof msg.reqId === 'string' ? msg.reqId : ''
  if (reqId && pending.has(reqId)) {
    const entry = pending.get(reqId) as PendingRequest
    if (type === 'relay.result' && entry.kind === 'relay') {
      pending.delete(reqId)
      clearTimer(entry.timer)
      entry.resolve({
        delivered: msg.delivered === true,
        online: msg.online === true,
        ...(typeof msg.reason === 'string' ? { reason: msg.reason } : {}),
      })
      return
    }
    if (type === 'channel.publish.result' && entry.kind === 'channel.publish') {
      pending.delete(reqId)
      clearTimer(entry.timer)
      entry.resolve({ delivered: msg.delivered === true, online: msg.online === true })
      return
    }
    if (type === 'channel.subscribe.result' && entry.kind === 'channel.subscribe') {
      pending.delete(reqId)
      clearTimer(entry.timer)
      entry.resolve({
        ok: msg.ok === true,
        ...(typeof msg.online === 'boolean' ? { online: msg.online } : {}),
      })
      return
    }
    if (type === 'channel.unsubscribe.result' && entry.kind === 'channel.unsubscribe') {
      pending.delete(reqId)
      clearTimer(entry.timer)
      entry.resolve({ ok: msg.ok === true })
      return
    }
    if (type === 'host.register.result' && entry.kind === 'host.register') {
      pending.delete(reqId)
      clearTimer(entry.timer)
      entry.resolve({ ok: msg.ok === true })
      return
    }
  }
  if (type === 'relay') {
    const fromAccountId = typeof msg.fromAccountId === 'string' ? msg.fromAccountId : ''
    const frame = isPlainObject(msg.frame) ? msg.frame : null
    if (!fromAccountId || !frame) {
      return
    }
    const envelope: RelayEnvelope = { fromAccountId, frame }
    // P1-2/P2-NEW-6：入站 relay 帧串行队列（单 chain promise）——同一帧内按注册顺序 await 监听器，
    // 且下一帧等待上一帧处理完成，避免握手/订单帧并发交错。
    enqueueRelayDispatch(envelope)
    return
  }
  if (type === 'channel.frame') {
    const frame = isPlainObject(msg.frame) ? (msg.frame as unknown as ChannelFrame) : null
    if (!frame || typeof frame.channel !== 'string') {
      return
    }
    const rawPayload = extractRawChannelPayload(text)
    if (typeof rawPayload === 'string') {
      channelFrameRawPayloads.set(frame, rawPayload)
    }
    enqueueInboundChannelFrame(frame, rawPayload)
    return
  }
  if (type === 'host.request') {
    void handleHostRequest(msg)
  }
}

// ---------------------------------------------------------------------------
// 连接/重连
// ---------------------------------------------------------------------------

const socketFactory = (): ((url: string) => CommSocketLike) | null => {
  const ctor = (globalThis as { WebSocket?: new (url: string) => CommSocketLike }).WebSocket
  if (typeof ctor !== 'function') {
    return null
  }
  return (url) => new ctor(url)
}

const scheduleReconnect = (gen: number): void => {
  if (stopped || gen !== generation) {
    return
  }
  if (typeof setTimeout !== 'function') {
    return
  }
  const attempt = useCommStore.getState().retryAttempt
  const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** attempt)
  const jitter = Math.floor(Math.random() * 250)
  setState({ retryAttempt: attempt + 1 })
  clearTimer(retryTimer)
  retryTimer = setTimeout(() => {
    retryTimer = null
    if (!stopped && gen === generation) {
      void connect()
    }
  }, delay + jitter)
  unrefTimer(retryTimer)
}

const teardownSocket = (): void => {
  const current = socket
  socket = null
  if (current) {
    current.onopen = null
    current.onmessage = null
    current.onclose = null
    current.onerror = null
    try {
      current.close()
    } catch {
      // ignore
    }
  }
  rejectHello(new CommError('E_COMM_OFFLINE', '通讯连接已断开'))
  settlePending(null)
  connecting = false
}

const connect = async (): Promise<void> => {
  if (stopped || connecting) {
    return
  }
  const token = getHiveToken()
  const url = commWsUrl()
  if (!token || !url) {
    return
  }
  const makeSocket = socketFactory()
  if (!makeSocket) {
    setState({ phase: 'disconnected', connected: false, online: false, lastError: 'WEBSOCKET_UNAVAILABLE' })
    return
  }
  connecting = true
  const gen = generation
  setState({ phase: 'connecting', connected: false, online: false, lastError: null })
  let ws: CommSocketLike
  try {
    ws = makeSocket(url)
  } catch (error) {
    connecting = false
    setState({
      phase: 'disconnected',
      connected: false,
      online: false,
      lastError: error instanceof Error ? error.message : 'CONNECT_FAILED',
    })
    scheduleReconnect(gen)
    return
  }
  socket = ws
  ws.onopen = () => {
    if (gen !== generation || socket !== ws) {
      return
    }
    connecting = false
    setState({ phase: 'authenticating', connected: true, online: false })
    // 首帧 hello：10s 内必须发送；等待 hello.ok 超时则断开重试
    rawSocketSend({ type: 'hello', token })
    const timer = setTimeout(() => {
      if (gen !== generation || socket !== ws) {
        return
      }
      rejectHello(new CommError('E_TIMEOUT', '通讯鉴权超时'))
      teardownSocket()
      setState({ phase: 'disconnected', connected: false, online: false, lastError: 'HELLO_TIMEOUT' })
      scheduleReconnect(gen)
    }, HELLO_TIMEOUT_MS)
    unrefTimer(timer)
    helloWaiter = {
      resolve: () => {},
      reject: () => {},
      timer,
    }
  }
  ws.onmessage = (event) => {
    if (gen !== generation || socket !== ws) {
      return
    }
    handleMessage(event?.data)
  }
  ws.onerror = () => {
    if (gen !== generation || socket !== ws) {
      return
    }
    setState({ lastError: 'WS_ERROR' })
  }
  ws.onclose = (event) => {
    if (gen !== generation) {
      return
    }
    const wasCurrent = socket === ws
    if (wasCurrent) {
      socket = null
    }
    connecting = false
    const code = event?.code
    const authFailed = typeof code === 'number' && AUTH_CLOSE_CODES.has(code)
    rejectHello(new CommError(authFailed ? 'AUTH_FAILED' : 'E_COMM_OFFLINE', authFailed ? '通讯鉴权失败' : '通讯连接已断开'))
    settlePending(null)
    setState({
      phase: 'disconnected',
      connected: false,
      online: false,
      hostRegistered: false,
      ...(authFailed ? { lastError: 'AUTH_FAILED' } : {}),
    })
    if (wasCurrent && !stopped && !authFailed) {
      scheduleReconnect(gen)
    }
  }
}

/** 立即建立连接（幂等；已连接/连接中返回当前状态）；返回在线等待 promise */
export const startComm = (): Promise<void> => {
  stopped = false
  if (useCommStore.getState().online) {
    return Promise.resolve()
  }
  if (socket || connecting) {
    return waitForCommOnline()
  }
  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      unsub()
      reject(new CommError('E_TIMEOUT', '等待通讯上线超时'))
    }, REQUEST_TIMEOUT_MS)
    unrefTimer(timeout)
    const unsub = useCommStore.subscribe((state) => {
      if (state.online) {
        clearTimeout(timeout)
        unsub()
        resolve()
      } else if (state.lastError === 'AUTH_FAILED' || state.lastError === 'WEBSOCKET_UNAVAILABLE') {
        clearTimeout(timeout)
        unsub()
        reject(new CommError(state.lastError === 'AUTH_FAILED' ? 'AUTH_FAILED' : 'E_COMM_OFFLINE', state.lastError))
      }
    })
    void connect()
  })
}

/**
 * 断开并停止自动重连（登出/切账号/探针收尾）。
 * 账号作用域的运行时状态（频道 allow / 去重 / recent / 订阅 / 状态加载）一并清空，
 * 避免登出后再登录自动重订阅上一账号频道或复用上一账号白名单。
 */
export const stopComm = (): void => {
  stopped = true
  generation += 1
  clearTimer(retryTimer)
  retryTimer = null
  teardownSocket()
  subscribedChannels.clear()
  resetChannelRuntimeState()
  channelStateLoad = null
  useCommStore.setState({
    phase: 'disconnected',
    connected: false,
    online: false,
    accountId: null,
    lastError: null,
    retryAttempt: 0,
    hostRegistered: false,
  })
}

/** 手动重连：断开当前连接并按当前 token 重新连接 */
export const reconnectComm = async (): Promise<void> => {
  stopped = false
  generation += 1
  clearTimer(retryTimer)
  retryTimer = null
  teardownSocket()
  await connect()
  await waitForCommOnline()
}

const waitForCommOnline = (timeoutMs = REQUEST_TIMEOUT_MS): Promise<void> => {
  if (useCommStore.getState().online) {
    return Promise.resolve()
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      unsub()
      fn()
    }
    const timer = setTimeout(() => finish(() => reject(new CommError('E_TIMEOUT', '等待通讯上线超时'))), timeoutMs)
    unrefTimer(timer)
    const unsub = useCommStore.subscribe((state) => {
      if (state.online) {
        finish(() => resolve())
      } else if (state.lastError === 'AUTH_FAILED' || state.lastError === 'WEBSOCKET_UNAVAILABLE') {
        finish(() => reject(new CommError(state.lastError === 'AUTH_FAILED' ? 'AUTH_FAILED' : 'E_COMM_OFFLINE', state.lastError ?? 'connect failed')))
      }
    })
    if (useCommStore.getState().online) {
      finish(() => resolve())
    }
  })
}

export const isCommOnline = (): boolean => useCommStore.getState().online

export const getCommAccount = (): CommAccount | null => {
  const state = useHiveSession.getState()
  if (!state.account || !state.token) {
    return null
  }
  return state.account
}

/** 等待通讯上线（用于工具/握手；超时 reject CommError） */
export const waitForOnline = (timeoutMs = REQUEST_TIMEOUT_MS): Promise<void> => waitForCommOnline(timeoutMs)

// ---------------------------------------------------------------------------
// 中继（relay）
// ---------------------------------------------------------------------------

/**
 * 定向中继一帧到 toAccountId：等待 `relay.result`。
 * 离线（自身未连接/对方无连接/超时）返回 `{delivered:false,online:false,reason}`，不抛异常；
 * 帧不可序列化/超限抛 CommError（调用方按稳定错误码处理）。
 */
export const sendRelay = async (
  toAccountId: string,
  frame: Record<string, unknown>
): Promise<RelaySendResult> => {
  if (typeof toAccountId !== 'string' || !toAccountId) {
    throw new CommError('E_VALIDATION', 'toAccountId 不能为空')
  }
  if (!isPlainObject(frame)) {
    throw new CommError('E_FRAME_INVALID', '中继帧必须是 JSON 对象')
  }
  let json: string
  try {
    json = JSON.stringify(frame)
  } catch {
    throw new CommError('E_FRAME_INVALID', '中继帧无法序列化')
  }
  const bytes = new TextEncoder().encode(json).length
  if (bytes > COMM_SAFE_FRAME_BYTES) {
    throw new CommError('E_FRAME_TOO_LARGE', '中继帧超过 5.5MB 上限')
  }
  if (!isCommOnline()) {
    return { delivered: false, online: false, reason: 'OFFLINE' }
  }
  try {
    return await request<RelaySendResult>({ type: 'relay', toAccountId, frame }, 'relay')
  } catch (error) {
    const code = error instanceof CommError ? error.code : 'E_COMM_OFFLINE'
    if (code === 'E_VALIDATION' || code === 'E_RATE_LIMITED') {
      return { delivered: false, online: false, reason: code }
    }
    return { delivered: false, online: false, reason: code === 'E_TIMEOUT' ? 'TIMEOUT' : 'E_COMM_OFFLINE' }
  }
}

/** 注册 relay 入站监听器（入站 `relay` 帧 `{fromAccountId, frame}`）；返回注销函数 */
export const addRelayListener = (listener: RelayListener): (() => void) => {
  relayListeners.add(listener)
  return () => {
    relayListeners.delete(listener)
  }
}

/** 测试/调试：注入一条入站 error 帧（可无 reqId，模拟限流/验签失败） */
export const __injectErrorFrameForTest = (code: string, reqId?: string): void => {
  handleMessage(JSON.stringify({ type: 'error', code, ...(reqId ? { reqId } : {}) }))
}

/** 测试/调试：注入一条入站 relay 帧（等价于服务端推送） */
export const __injectRelayFrameForTest = (fromAccountId: string, frame: Record<string, unknown>): void => {
  handleMessage(JSON.stringify({ type: 'relay', fromAccountId, frame }))
}

// ---------------------------------------------------------------------------
// host 处理器
// ---------------------------------------------------------------------------

/** 是否已注册指定路径的 host 处理器（供 ensure* 在测试重置后恢复注册） */
export const hasHostHandler = (path: string): boolean => {
  const normalized = path.startsWith('/') ? path : `/${path}`
  return hostHandlers.some((entry) => entry.path === normalized)
}

/** 注册 host 子域网关处理器（path 精确匹配，或以 `/*` 结尾的前缀通配）；返回注销函数 */
export const registerHostHandler = (path: string, handler: HostHandler): (() => void) => {
  const normalized = path.startsWith('/') ? path : `/${path}`
  const entry = { path: normalized, handler }
  hostHandlers.push(entry)
  return () => {
    const index = hostHandlers.indexOf(entry)
    if (index >= 0) {
      hostHandlers.splice(index, 1)
    }
  }
}

/** 发送 host.register（hello.ok 后自动调用；也可手动确保登记） */
export const registerHost = async (): Promise<{ ok: boolean }> => {
  const res = await request<{ ok: boolean }>({ type: 'host.register' }, 'host.register')
  if (res.ok) {
    setState({ hostRegistered: true })
  }
  return res
}

/** 测试/调试：模拟服务端 host.request → 处理器应答（返回原始 host.response 帧） */
export const __dispatchHostRequestForTest = async (
  req: Partial<HostRequest> & { reqId?: string; method: string; path: string }
): Promise<Record<string, unknown>> => {
  const captured: Record<string, unknown>[] = []
  const originalSend = socket
  const fakeSocket = {
    readyState: 1,
    send: (data: string) => {
      try {
        captured.push(JSON.parse(data) as Record<string, unknown>)
      } catch {
        // ignore
      }
    },
    close: () => {},
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  } as CommSocketLike
  socket = fakeSocket
  try {
    await handleHostRequest({
      reqId: req.reqId ?? 'test-req',
      method: req.method,
      path: req.path,
      query: req.query ?? '',
      headers: req.headers ?? {},
      bodyBase64: req.bodyBase64 ?? '',
    })
  } finally {
    socket = originalSend
  }
  return captured.find((item) => item.type === 'host.response') ?? {}
}

/** 直接调用 host 处理器（不经 WS，供探针/内部复用）；ctxOverride 仅供探针模拟另一账号窗口应答 */
export const invokeHostHandler = async (
  req: HostRequest,
  ctxOverride?: { accountId?: string; username?: string | null }
): Promise<HostResponse | null> => {
  const handler = matchHandler(req.path)
  if (!handler) {
    return null
  }
  const account = getCommAccount()
  const result = await handler(req, {
    accountId: ctxOverride?.accountId ?? account?.id ?? useCommStore.getState().accountId ?? '',
    username: ctxOverride && 'username' in ctxOverride ? ctxOverride.username ?? null : req.username ?? account?.username ?? null,
  })
  return result ?? null
}

// ---------------------------------------------------------------------------
// 频道（channel.*）
// ---------------------------------------------------------------------------

const normalizeChannelId = (channel: string): string => {
  const value = typeof channel === 'string' ? channel.trim() : ''
  if (!value || value.length > 256) {
    throw new CommError('E_VALIDATION', 'channel 不合法')
  }
  return value
}

/** 订阅频道（登记到重连列表；返回服务端结果） */
export const subscribeChannel = async (channel: string): Promise<ChannelSubscribeResult> => {
  const id = normalizeChannelId(channel)
  subscribedChannels.add(id)
  return await request<ChannelSubscribeResult>({ type: 'channel.subscribe', channel: id }, 'channel.subscribe')
}

export const unsubscribeChannel = async (channel: string): Promise<{ ok: boolean }> => {
  const id = normalizeChannelId(channel)
  subscribedChannels.delete(id)
  return await request<{ ok: boolean }>({ type: 'channel.unsubscribe', channel: id }, 'channel.unsubscribe')
}

/** 发布频道帧（frames 由 channel 服务构造/签名；这里只做形状校验与发送） */
export const publishChannel = async (frame: ChannelFrame): Promise<ChannelPublishResult> => {
  if (!isPlainObject(frame) || typeof frame.channel !== 'string' || !frame.channel) {
    throw new CommError('E_FRAME_INVALID', '频道帧形状不合法')
  }
  let json: string
  try {
    json = JSON.stringify(frame)
  } catch {
    throw new CommError('E_FRAME_INVALID', '频道帧无法序列化')
  }
  if (new TextEncoder().encode(json).length > COMM_SAFE_FRAME_BYTES) {
    throw new CommError('E_FRAME_TOO_LARGE', '频道帧超过上限')
  }
  return await request<ChannelPublishResult>({ type: 'channel.publish', frame }, 'channel.publish')
}

/** 注册频道帧监听器（channel 为 null 表示所有频道）；返回注销函数 */
export const addChannelListener = (channel: string | null, listener: ChannelListener): (() => void) => {
  const entry = { channel, fn: listener }
  channelListeners.add(entry)
  return () => {
    channelListeners.delete(entry)
  }
}

export const getSubscribedChannels = (): string[] => [...subscribedChannels]

/** 测试/调试：注入入站频道帧 */
export const __injectChannelFrameForTest = (frame: ChannelFrame): void => {
  handleMessage(JSON.stringify({ type: 'channel.frame', frame }))
}

/** 测试/调试：注入原始 WS 文本频道帧（保留 payload 原始字节，用于 P2-2 验签测试） */
export const __injectRawChannelFrameTextForTest = (frameJsonText: string): void => {
  handleMessage(`{"type":"channel.frame","frame":${frameJsonText}}`)
}

/** 取频道帧的原始 payload 文本（供 listener 调 verifyChannelFrame(frame, {rawPayloadText})） */
export const rawChannelPayload = (frame: ChannelFrame): string | undefined =>
  channelFrameRawPayloads.get(frame as unknown as object)

/** 测试/调试：覆盖重连退避基数与 hello 超时（默认 1s / 10s；探针加速用） */
export const __setCommTimingForTest = (options: { retryBaseMs?: number; helloTimeoutMs?: number } = {}): void => {
  RETRY_BASE_MS = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS
  HELLO_TIMEOUT_MS = options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS
}

/** 测试/调试：重置模块状态（断开、清监听/处理器/订阅/待决请求） */
export const __resetCommForTest = (): void => {
  stopComm()
  RETRY_BASE_MS = DEFAULT_RETRY_BASE_MS
  HELLO_TIMEOUT_MS = DEFAULT_HELLO_TIMEOUT_MS
  relayListeners.clear()
  channelListeners.clear()
  subscribedChannels.clear()
  hostHandlers.length = 0
  pending.clear()
  helloWaiter = null
  channelStateLoad = null
  reqSeq = 0
  useCommStore.setState({
    phase: 'disconnected',
    connected: false,
    online: false,
    accountId: null,
    lastError: null,
    retryAttempt: 0,
    hostRegistered: false,
  })
}

// ---------------------------------------------------------------------------
// 登录态桥接（App/chat 启动调用）
// ---------------------------------------------------------------------------

let bridgeStarted = false
let bridgeUnsub: (() => void) | null = null
let lastToken: string | null = null

/** 启动通讯桥：Hive 登录后自动连接 hello；登出/切账号断连重置。幂等；返回停止函数。 */
export const startCommBridge = (): (() => void) => {
  if (bridgeStarted) {
    return () => {}
  }
  bridgeStarted = true
  const sync = () => {
    const token = getHiveToken()
    if (!token) {
      if (lastToken !== null) {
        lastToken = null
        stopComm()
      }
      return
    }
    if (token !== lastToken) {
      lastToken = token
      // token 变化（登录/重新登录/账号切换）：重建连接、清空上一账号的订阅与频道运行时状态并重置退避
      stopped = false
      generation += 1
      clearTimer(retryTimer)
      retryTimer = null
      teardownSocket()
      subscribedChannels.clear()
      resetChannelRuntimeState()
      channelStateLoad = null
      useCommStore.setState({ retryAttempt: 0 })
      void connect()
      return
    }
    if (!socket && !connecting && useCommStore.getState().lastError !== 'AUTH_FAILED') {
      void connect()
    }
  }
  bridgeUnsub = useHiveSession.subscribe(sync)
  sync()
  return () => {
    bridgeStarted = false
    bridgeUnsub?.()
    bridgeUnsub = null
    lastToken = null
    stopComm()
  }
}
