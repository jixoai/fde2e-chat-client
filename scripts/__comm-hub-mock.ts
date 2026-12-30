/**
 * Probe-only in-memory Hive comm hub + FakeWebSocket (zero-storage contract §1).
 *
 * - Implements the WS protocol subset the client uses: hello/hello.ok (Bearer token), relay (directed
 *   delivery + relay.result), channel.publish/subscribe/unsubscribe, host.register + host.request/host.response.
 * - Also simulates the host gateway HTTP entry (`httpRequest(username, method, path, headers, body)`)
 *   so probes can exercise the client's built-in /goods/ host handler end-to-end without a real Hive.
 */
type HubAccount = { id: string; username: string; displayName: string }

export type FakeSocketLike = {
  readyState: number
  url: string
  accountId: string | null
  hostRegistered: boolean
  onopen: ((event?: unknown) => void) | null
  onmessage: ((event: { data?: unknown }) => void) | null
  onclose: ((event?: { code?: number; reason?: string }) => void) | null
  onerror: ((event?: unknown) => void) | null
  send(data: string): void
  close(code?: number, reason?: string): void
  emit(data: unknown): void
  __hub: Hub
}

const accountsByToken = new Map<string, HubAccount>()
const accountsById = new Map<string, HubAccount>()
const sockets = new Map<string, Set<FakeSocketLike>>()
const channels = new Map<string, Set<FakeSocketLike>>()
const relayLog: Array<{ fromAccountId: string; toAccountId: string; frame: unknown; delivered: boolean; reason?: string }> = []
let seq = 0

const subscribeLog: string[] = []

export class Hub {
  private tokenCounter = 0
  /** P2-3：置 true 时 hello 不回 hello.ok（模拟鉴权挂起/hello 超时） */
  silentHello = false
  /** P2-1：置 true 时不回 relay.result（模拟在途请求等待中收到无 reqId error 帧） */
  silentRelay = false
  /** P2-1：置 true 时不回 channel.publish.result */
  silentChannelPublish = false

  channelSubscribeLog(): string[] {
    return subscribeLog
  }

  setSilentHello(value: boolean): void {
    this.silentHello = value
  }

  reset(): void {
    accountsByToken.clear()
    accountsById.clear()
    sockets.clear()
    channels.clear()
    relayLog.length = 0
    seq = 0
    subscribeLog.length = 0
    this.silentHello = false
    this.silentRelay = false
    this.silentChannelPublish = false
  }

  /** 注册账号并返回其 chat Bearer token（token 字符串可自定义前缀） */
  addAccount(account: HubAccount, token?: string): string {
    const t = token ?? `token-${account.username}-${++this.tokenCounter}`
    accountsByToken.set(t, account)
    accountsById.set(account.id, account)
    return t
  }

  tokenFor(accountId: string): string {
    for (const [token, account] of accountsByToken) {
      if (account.id === accountId) {
        return token
      }
    }
    return ''
  }

  accountFor(accountId: string): HubAccount | undefined {
    return accountsById.get(accountId)
  }

  accountByUsername(username: string): HubAccount | undefined {
    return [...accountsById.values()].find((a) => a.username === username)
  }

  closeAllFor(accountId: string): void {
    const set = sockets.get(accountId)
    if (!set) {
      return
    }
    for (const sock of [...set]) {
      sock.close(4000, 'OFFLINE')
    }
  }

  /** 注册一个被动虚拟 socket（无客户端逻辑）：所有发往该账号的 relay 帧存入 messages，供探针手动投递给目标客户端上下文 */
  createVirtualSocket(accountId: string, options: { hostRegistered?: boolean } = {}): FakeSocketLike & { messages: Array<Record<string, unknown>> } {
    const messages: Array<Record<string, unknown>> = []
    const sock = {
      readyState: 1,
      url: 'ws://virtual',
      accountId,
      hostRegistered: options.hostRegistered === true,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      messages,
      __hub: this,
      send(_data: string) {},
      close() {
        this.readyState = 3
        this.__hub.detach(this as unknown as FakeSocketLike)
      },
      emit(payload: unknown) {
        messages.push(payload as Record<string, unknown>)
      },
    } as unknown as FakeSocketLike & { messages: Array<Record<string, unknown>> }
    let set = sockets.get(accountId)
    if (!set) {
      set = new Set()
      sockets.set(accountId, set)
    }
    set.add(sock)
    return sock
  }

  onlineSockets(accountId: string): FakeSocketLike[] {
    return [...(sockets.get(accountId) ?? [])].filter((s) => s.readyState === 1 && s.accountId === accountId)
  }

  hostSockets(accountId: string): FakeSocketLike[] {
    return this.onlineSockets(accountId).filter((s) => s.hostRegistered)
  }

  relayLog(): typeof relayLog {
    return relayLog
  }

  openChannels(): string[] {
    return [...channels.keys()]
  }

  attach(sock: FakeSocketLike, token: string): HubAccount | null {
    const account = accountsByToken.get(token)
    if (!account) {
      return null
    }
    sock.accountId = account.id
    let set = sockets.get(account.id)
    if (!set) {
      set = new Set()
      sockets.set(account.id, set)
    }
    set.add(sock)
    return account
  }

  detach(sock: FakeSocketLike): void {
    if (sock.accountId) {
      sockets.get(sock.accountId)?.delete(sock)
    }
    for (const subs of channels.values()) {
      subs.delete(sock)
    }
  }

  /** 模拟 Hive 网关收到子域 HTTP 请求：按 username 找 host 连接 → host.request → 等 host.response（10s 超时） */
  async httpRequest(
    username: string,
    method: string,
    path: string,
    options: { query?: string; headers?: Record<string, string>; body?: string | Uint8Array } = {}
  ): Promise<{ status: number; headers: Record<string, string>; bodyBase64: string; bodyText: string; json?: unknown }> {
    const account = this.accountByUsername(username)
    if (!account) {
      return this.httpResult(404, {}, JSON.stringify({ error: 'ACCOUNT_NOT_FOUND' }))
    }
    const hosts = this.hostSockets(account.id)
    if (hosts.length === 0) {
      return this.httpResult(503, {}, JSON.stringify({ error: 'HOST_OFFLINE' }))
    }
    const reqId = `host-${++seq}`
    const bodyBytes = options.body instanceof Uint8Array ? options.body : new TextEncoder().encode(options.body ?? '')
    let bodyBase64 = ''
    if (bodyBytes.length > 0) {
      let binary = ''
      for (const b of bodyBytes) binary += String.fromCharCode(b)
      bodyBase64 = btoa(binary)
    }
    const headers: Record<string, string> = {
      accept: 'application/json',
      host: `${username}.user.chat.fde2e.com`,
      ...(options.headers ?? {}),
    }
    return await new Promise((resolve) => {
      let done = false
      const timer = setTimeout(() => {
        if (!done) {
          done = true
          resolve(this.httpResult(504, {}, JSON.stringify({ error: 'HOST_TIMEOUT' })))
        }
      }, 3000)
      const waiter = {
        reqId,
        onResponse: (msg: Record<string, unknown>) => {
          if (done) return
          done = true
          clearTimeout(timer)
          const status = typeof msg.status === 'number' ? msg.status : 200
          const respHeaders = (msg.headers && typeof msg.headers === 'object' ? msg.headers : {}) as Record<string, string>
          const b64 = typeof msg.bodyBase64 === 'string' ? msg.bodyBase64 : ''
          const bodyText = b64 ? b64DecodeUtf8(b64) : ''
          resolve({
            status,
            headers: respHeaders,
            bodyBase64: b64,
            bodyText,
            ...(b64 ? { json: safeJson(bodyText) } : {}),
          })
        },
      }
      hostWaiters.set(reqId, waiter)
      for (const host of hosts) {
        host.emit({
          type: 'host.request',
          reqId,
          method,
          path,
          query: options.query ?? '',
          headers,
          bodyBase64,
        })
      }
    })
  }

  private httpResult(status: number, headers: Record<string, string>, bodyText: string) {
    let binary = ''
    for (const ch of new TextEncoder().encode(bodyText)) binary += String.fromCharCode(ch)
    return {
      status,
      headers,
      bodyBase64: btoa(binary),
      bodyText,
      json: safeJson(bodyText),
    }
  }
}

const b64DecodeUtf8 = (b64: string): string => {
  if (!b64) {
    return ''
  }
  try {
    const binary = atob(b64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    return new TextDecoder().decode(bytes)
  } catch {
    return ''
  }
}

const safeJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

const hostWaiters = new Map<
  string,
  { reqId: string; onResponse: (msg: Record<string, unknown>) => void }
>()

/** 供 FakeSocket 处理入站帧（由 Hub 调用） */
export const hubHandleInbound = (sock: FakeSocketLike, text: string): void => {
  let msg: Record<string, unknown>
  try {
    msg = JSON.parse(text) as Record<string, unknown>
  } catch {
    return
  }
  const hub = sock.__hub
  const type = typeof msg.type === 'string' ? msg.type : ''
  if (type === 'hello') {
    const token = typeof msg.token === 'string' ? msg.token : ''
    const account = hub.attach(sock, token)
    if (!account) {
      sock.close(4001, 'UNAUTHENTICATED')
      return
    }
    if (hub.silentHello) {
      // 保持连接但不回复 hello.ok（探针验证 hello 超时断开重连）
      return
    }
    sock.emit({ type: 'hello.ok', account: { id: account.id, username: account.username, displayName: account.displayName } })
    return
  }
  if (type === 'host.register') {
    sock.hostRegistered = true
    sock.emit({ type: 'host.register.result', reqId: msg.reqId, ok: true })
    return
  }
  if (type === 'host.response') {
    const reqId = typeof msg.reqId === 'string' ? msg.reqId : ''
    const waiter = hostWaiters.get(reqId)
    if (waiter) {
      hostWaiters.delete(reqId)
      waiter.onResponse(msg)
    }
    return
  }
  if (type === 'relay') {
    const fromAccountId = sock.accountId ?? ''
    const toAccountId = typeof msg.toAccountId === 'string' ? msg.toAccountId : ''
    const frame = msg.frame
    const reqId = typeof msg.reqId === 'string' ? msg.reqId : ''
    const fromAccount = fromAccountId ? hub.accountFor(fromAccountId) : undefined
    if (!fromAccount || !toAccountId || toAccountId === fromAccountId) {
      relayLog.push({ fromAccountId, toAccountId, frame, delivered: false, reason: 'E_VALIDATION' })
      sock.emit({ type: 'relay.result', reqId, delivered: false, online: false, reason: 'E_VALIDATION' })
      return
    }
    if (hub.silentRelay) {
      // 探针模拟在途 relay 等待服务端回执（用于无 reqId error 帧拒绝测试）
      return
    }
    const targets = hub.onlineSockets(toAccountId)
    if (targets.length === 0) {
      relayLog.push({ fromAccountId, toAccountId, frame, delivered: false, reason: 'OFFLINE' })
      sock.emit({ type: 'relay.result', reqId, delivered: false, online: false, reason: 'OFFLINE' })
      return
    }
    relayLog.push({ fromAccountId, toAccountId, frame, delivered: true })
    sock.emit({ type: 'relay.result', reqId, delivered: true, online: true })
    for (const target of targets) {
      target.emit({ type: 'relay', fromAccountId, frame })
    }
    return
  }
  if (type === 'channel.publish') {
    const reqId = typeof msg.reqId === 'string' ? msg.reqId : ''
    if (hub.silentChannelPublish) {
      return
    }
    const frame = (msg.frame ?? {}) as Record<string, unknown>
    const channel = typeof frame.channel === 'string' ? frame.channel : ''
    const subs = [...(channels.get(channel) ?? [])]
    sock.emit({ type: 'channel.publish.result', reqId, delivered: subs.length > 0, online: subs.length > 0 })
    for (const target of subs) {
      target.emit({ type: 'channel.frame', frame })
    }
    return
  }
  if (type === 'channel.subscribe') {
    const reqId = typeof msg.reqId === 'string' ? msg.reqId : ''
    const channel = typeof msg.channel === 'string' ? msg.channel : ''
    if (channel) {
      subscribeLog.push(channel)
      let set = channels.get(channel)
      if (!set) {
        set = new Set()
        channels.set(channel, set)
      }
      set.add(sock)
    }
    sock.emit({ type: 'channel.subscribe.result', reqId, ok: true, online: true })
    return
  }
  if (type === 'channel.unsubscribe') {
    const reqId = typeof msg.reqId === 'string' ? msg.reqId : ''
    const channel = typeof msg.channel === 'string' ? msg.channel : ''
    channels.get(channel)?.delete(sock)
    sock.emit({ type: 'channel.unsubscribe.result', reqId, ok: true })
    return
  }
}

export class FakeWebSocket {
  readyState = 0
  url = ''
  accountId: string | null = null
  hostRegistered = false
  onopen: ((event?: unknown) => void) | null = null
  onmessage: ((event: { data?: unknown }) => void) | null = null
  onclose: ((event?: { code?: number; reason?: string }) => void) | null = null
  onerror: ((event?: unknown) => void) | null = null
  __hub: Hub

  constructor(url: string, hub: Hub = activeHub) {
    this.url = url
    this.__hub = hub
    this.readyState = 0
    setTimeout(() => {
      if (this.readyState !== 0) return
      this.readyState = 1
      this.onopen?.({})
    }, 0)
  }

  send(data: string): void {
    if (this.readyState !== 1) {
      return
    }
    hubHandleInbound(this as unknown as FakeSocketLike, data)
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) {
      return
    }
    this.readyState = 3
    this.__hub.detach(this as unknown as FakeSocketLike)
    setTimeout(() => {
      this.onclose?.({ code, reason })
    }, 0)
  }

  emit(payload: unknown): void {
    if (this.readyState !== 1) {
      return
    }
    setTimeout(() => {
      if (this.readyState !== 1) return
      this.onmessage?.({ data: JSON.stringify(payload) })
    }, 0)
  }
}

/** 当前激活的 hub（FakeWebSocket 无参构造时使用） */
let activeHub = new Hub()
export const commHub = activeHub
export const resetCommHub = (): Hub => {
  activeHub.reset()
  return activeHub
}

/** 安装/恢复 globalThis.WebSocket 为 FakeWebSocket */
export const installFakeWebSocket = (): void => {
  ;(globalThis as { __REAL_WEBSOCKET__?: unknown }).__REAL_WEBSOCKET__ = (globalThis as { WebSocket?: unknown }).WebSocket
  ;(globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket
}
export const restoreFakeWebSocket = (): void => {
  const real = (globalThis as { __REAL_WEBSOCKET__?: unknown }).__REAL_WEBSOCKET__
  if (real === undefined) {
    delete (globalThis as { WebSocket?: unknown }).WebSocket
  } else {
    ;(globalThis as { WebSocket?: unknown }).WebSocket = real
  }
}

