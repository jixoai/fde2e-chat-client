/**
 * DM HTTP API（change chat-contacts-e2ee-messaging，Hive 契约 §5.1）：
 * - message-keys：POST/PUT /api/chat/message-keys、GET /api/chat/message-keys/{accountId}；
 * - 临时中继：POST /api/chat/dm/relay、GET /api/chat/dm/online?accountId=。
 *
 * 全部走 chat Bearer（复用 trade/api.ts 的 tradeRequest：统一 401 会话处理与错误信封解析）。
 * 服务端不存储消息正文：relay 仅在对方有活跃 SSE 连接时投递，否则返回 delivered:false。
 */
import { TradeApiError, tradeRequest, type TradeRequestOptions } from '../trade/api.js'
import { utf8ByteLength } from '../e2ee/encoding.js'
import { DmError } from './errors.js'

/** 服务端契约：frame 紧凑 JSON ≤ 6MB；请求体 ≤ 8MB */
export const DM_MAX_FRAME_BYTES = 6 * 1024 * 1024
export const DM_MAX_RELAY_BODY_BYTES = 8 * 1024 * 1024
/** 客户端更保守的 frame 上限（防止 JSON 封装/转义放大；与 dm 信封 5.5MB 上限配合） */
export const DM_SAFE_FRAME_BYTES = Math.floor(5.5 * 1024 * 1024)

export const MESSAGE_KEY_ALGORITHM = 'MLKEM768-MLDSA65-SHA3-AES256GCM' as const

export type MessageKeyMutationBody = {
  accountId: string
  kemPublicKey: string
  signPublicKey: string
  keyFingerprint: string
  algorithm: string
  created: boolean
  updatedAt: string
}

export type MessageKeyEntry = {
  accountId: string
  username: string
  displayName: string
  kemPublicKey: string
  signPublicKey: string
  keyFingerprint: string
  algorithm: string
  updatedAt: string
}

export type MessageKeyUploadRequest = {
  kemPublicKey: string
  signPublicKey: string
  keyFingerprint: string
}

export type DmRelayRequest = {
  toAccountId: string
  frame: Record<string, unknown>
}

export type DmRelayResponse = {
  delivered: boolean
  online: boolean
  reason?: 'OFFLINE' | 'DROPPED' | string
  relaySeq?: number
}

export type DmOnlineResponse = {
  accountId: string
  online: boolean
}

const enc = (value: string): string => encodeURIComponent(value)

/** 将 tradeRequest 抛出的错误统一为 DmError（保留 code/status，限流/网络给出友好错误码）。 */
const normalizeDmError = (error: unknown): unknown => {
  if (error instanceof DmError) {
    return error
  }
  if (error instanceof TradeApiError) {
    const status = error.status
    if (status === 429 || error.code === 'E_RATE_LIMITED') {
      return new DmError('DM_RATE_LIMITED', '发送过于频繁，请稍后再试', { status: 429 })
    }
    if (error.code === 'E_NETWORK') {
      return new DmError('DM_NETWORK', error.message || '网络异常，请检查网络后重试')
    }
    return new DmError(error.code ?? (status ? `DM_HTTP_${status}` : 'DM_FAILED'), error.message, {
      ...(status !== undefined ? { status } : {}),
      ...(error.hint ? { hint: error.hint } : {}),
    })
  }
  return error
}

const dmRequest = async <T>(
  path: string,
  init: RequestInit = {},
  options?: TradeRequestOptions
): Promise<T> => {
  try {
    return await tradeRequest<T>(path, init, options)
  } catch (error) {
    throw normalizeDmError(error)
  }
}

/** 注册本人消息公钥（首次 201 created=true；相同公钥幂等 200；不同 409 E_MESSAGE_KEY_EXISTS）。 */
export const registerMessageKey = (
  body: MessageKeyUploadRequest,
  options?: TradeRequestOptions
): Promise<MessageKeyMutationBody> =>
  dmRequest<MessageKeyMutationBody>(
    '/api/chat/message-keys',
    { method: 'POST', body: JSON.stringify(body) },
    options
  )

/** 覆盖/轮换本人消息公钥（首次 201；已存在 200；身份由 chat Bearer 会话保证，无旧钥签名要求）。 */
export const rotateMessageKey = (
  body: MessageKeyUploadRequest,
  options?: TradeRequestOptions
): Promise<MessageKeyMutationBody> =>
  dmRequest<MessageKeyMutationBody>(
    '/api/chat/message-keys',
    { method: 'PUT', body: JSON.stringify(body) },
    options
  )

/** 查询对端消息公钥；未注册/不存在 404 E_KEY_NOT_REGISTERED。 */
export const getMessageKey = (
  accountId: string,
  options?: TradeRequestOptions
): Promise<MessageKeyEntry> =>
  dmRequest<MessageKeyEntry>(
    `/api/chat/message-keys/${enc(accountId)}`,
    { method: 'GET' },
    options
  )

/** 判断错误是否为「对端未注册消息公钥」（404 E_KEY_NOT_REGISTERED）。 */
export const isKeyNotRegisteredError = (error: unknown): boolean =>
  (error instanceof TradeApiError || (error instanceof Error && 'code' in error)) &&
  (error as { code?: unknown }).code === 'E_KEY_NOT_REGISTERED'

export const isRateLimitedError = (error: unknown): boolean =>
  (error instanceof Error && 'code' in error) &&
  ((error as { code?: unknown }).code === 'E_RATE_LIMITED' ||
    (error as { status?: unknown }).status === 429)

/**
 * 临时 DM 中继（不落库、仅在线直投）：
 * - frame 紧凑 JSON ≤ 5.5MB、body ≤ 8MB 本地预检（超限抛 DM_FRAME_TOO_LARGE，不发起请求）；
 * - 429 E_RATE_LIMITED 转为可读的 DM_RATE_LIMITED 错误；
 * - 返回 `{delivered, online, reason?, relaySeq?}`。
 */
export const relayDm = async (
  body: DmRelayRequest,
  options?: TradeRequestOptions
): Promise<DmRelayResponse> => {
  let frameJson: string
  try {
    frameJson = JSON.stringify(body.frame)
  } catch {
    throw new DmError('DM_FRAME_INVALID', '消息帧无法序列化')
  }
  if (frameJson === undefined || frameJson === 'null') {
    throw new DmError('DM_FRAME_INVALID', '消息帧必须为 JSON 对象')
  }
  const frameBytes = utf8ByteLength(frameJson)
  if (frameBytes > DM_SAFE_FRAME_BYTES) {
    throw new DmError('DM_FRAME_TOO_LARGE', `消息帧超过 ${Math.floor(DM_SAFE_FRAME_BYTES / 1024 / 1024 * 10) / 10}MB 上限`, {
      bytes: frameBytes,
      maxBytes: DM_SAFE_FRAME_BYTES,
    })
  }
  const payload = JSON.stringify({ toAccountId: body.toAccountId, frame: body.frame })
  if (utf8ByteLength(payload) > DM_MAX_RELAY_BODY_BYTES) {
    throw new DmError('DM_FRAME_TOO_LARGE', '中继请求体超过 8MB 上限')
  }
  // dmRequest 已把 429 → DM_RATE_LIMITED、网络 → DM_NETWORK、其它保留服务端错误码
  return dmRequest<DmRelayResponse>(
    '/api/chat/dm/relay',
    { method: 'POST', body: payload },
    options
  )
}

/** 查询账号 SSE 在线状态（仅用于列表在线点/发送前判断）。 */
export const dmOnline = (
  accountId: string,
  options?: TradeRequestOptions
): Promise<DmOnlineResponse> =>
  dmRequest<DmOnlineResponse>(
    `/api/chat/dm/online?accountId=${enc(accountId)}`,
    { method: 'GET' },
    options
  )
