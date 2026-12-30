/**
 * 零存储通讯（契约「零存储通讯 v1」§1/§4）：客户端单 WebSocket 通道 `/api/chat/ws`。
 *
 * - 单连接、首帧 hello（chat Bearer）鉴权、自动重连（指数退避）、reqId 请求/响应路由；
 * - `relay` 定向中继（DM/握手/订单通知通用）；
 * - `channel.publish` / `channel.subscribe` / `channel.unsubscribe` 频道广播；
 * - `host.register` 后接收 `host.request` 并路由到已注册的 host 处理器（商品子域 REST）。
 */
export type CommAccount = {
  id: string
  username: string
  displayName: string
}

export type CommPhase = 'disconnected' | 'connecting' | 'authenticating' | 'online'

export type CommState = {
  phase: CommPhase
  /** 已建立 WS 连接（尚未完成 hello.ok 时为 false 的 online） */
  connected: boolean
  /** hello.ok 已收到，可收发 relay/host */
  online: boolean
  accountId: string | null
  lastError: string | null
  retryAttempt: number
  hostRegistered: boolean
}

export type RelaySendResult = {
  delivered: boolean
  online: boolean
  reason?: string
}

export type ChannelFrame = {
  v: 1
  channel: string
  seq: number
  ts: number
  payload: unknown
  signPubKey: string
  sig: string
}

export type ChannelPublishResult = {
  delivered: boolean
  online: boolean
}

export type ChannelSubscribeResult = {
  ok: boolean
  online?: boolean
}

export type RelayEnvelope = {
  fromAccountId: string
  frame: Record<string, unknown>
}

export type HostRequest = {
  reqId: string
  method: string
  path: string
  query: string
  headers: Record<string, string>
  bodyBase64: string
  body: Uint8Array
  /** 由 Host / X-Forwarded-Host 头解析出的子域标签（若可识别） */
  host?: string
  username?: string
}

export type HostResponse = {
  status: number
  headers?: Record<string, string>
  body?: string | Uint8Array | unknown
  bodyBase64?: string
}

export type HostHandler = (
  req: HostRequest,
  ctx: { accountId: string; username: string | null }
) => HostResponse | null | undefined | Promise<HostResponse | null | undefined>

export type RelayListener = (envelope: RelayEnvelope) => void | Promise<void>
export type ChannelListener = (frame: ChannelFrame) => void

export type CommErrorCode =
  | 'E_COMM_OFFLINE'
  | 'E_FRAME_TOO_LARGE'
  | 'E_FRAME_INVALID'
  | 'E_TIMEOUT'
  | 'E_PROTOCOL'
  | 'E_RATE_LIMITED'
  | 'E_CHANNEL_SIGNATURE_INVALID'
  | 'E_VALIDATION'

export class CommError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'CommError'
    this.code = code
  }
}

/** 服务端约束：frame 原始字节 ≤ 6MiB */
export const COMM_MAX_FRAME_BYTES = 6 * 1024 * 1024
/** 客户端保守上限（JSON 封装/转义放大余量；DM 5.5MB 信封上限配合） */
export const COMM_SAFE_FRAME_BYTES = Math.floor(5.5 * 1024 * 1024)

/** 最小 WebSocket 抽象（浏览器 WebSocket / Node undici WebSocket / 探针 fake 均可） */
export type CommSocketLike = {
  readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  onopen: ((event?: unknown) => void) | null
  onmessage: ((event: { data?: unknown }) => void) | null
  onclose: ((event?: { code?: number; reason?: string }) => void) | null
  onerror: ((event?: unknown) => void) | null
}
