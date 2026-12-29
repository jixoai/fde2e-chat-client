import { translate, type TranslationMessage } from '../../i18n/index.js'
import { readMessageEvent } from './parseEvent.js'
import { readServerSentEvents } from './sse.js'
import type {
  ApiErrorBody,
  CreateMessageRequest,
  MessageParam,
  MessageStreamEvent,
  ModelInfo,
} from './types.js'

export type ApiErrorKind =
  /** 非 2xx 响应 */
  | 'http'
  /** 流中返回的错误帧（如等待生成超时），随后连接关闭 */
  | 'stream'
  /** 请求没有到达服务端（断网、跨域被拦截等） */
  | 'network'
  /** 流在 message_stop 之前结束 */
  | 'interrupted'
  /** 响应不符合协议（如非 SSE 响应） */
  | 'protocol'

export class ApiError extends Error {
  readonly localMessage?: TranslationMessage

  constructor(
    readonly kind: ApiErrorKind,
    message: string | TranslationMessage,
    readonly status?: number
  ) {
    super(typeof message === 'string' ? message : translate(message.key, message.params))
    this.name = 'ApiError'
    this.localMessage = typeof message === 'string' ? undefined : message
  }
}

const isErrorBody = (value: unknown): value is ApiErrorBody =>
  typeof value === 'object' &&
  value !== null &&
  'error' in value &&
  typeof (value as ApiErrorBody).error?.message === 'string'

const readErrorResponse = async (
  response: Response,
  kind: 'http' | 'protocol' = 'http',
  fallback = response.statusText
): Promise<ApiError> => {
  const text = await response.text().catch(() => '')
  let message = text || fallback
  try {
    const body: unknown = JSON.parse(text)
    if (isErrorBody(body)) {
      message = body.error.message
    }
  } catch {
    // 非 JSON 响应体直接展示原文
  }
  return new ApiError(kind, message, response.status)
}

export const request = async (url: string, init: RequestInit): Promise<Response> => {
  let response: Response
  try {
    response = await fetch(url, init)
  } catch (error) {
    if (init.signal?.aborted) {
      throw error
    }
    throw new ApiError('network', error instanceof Error ? error.message : String(error))
  }
  if (!response.ok) {
    throw await readErrorResponse(response)
  }
  return response
}

/** 网关鉴权头：magpie 同时接受 Authorization: Bearer 与 x-api-key */
const gatewayHeaders = (apiKey: string): Record<string, string> => ({
  Authorization: `Bearer ${apiKey}`,
  'x-api-key': apiKey,
  'anthropic-version': '2023-06-01',
})

/** 用 GET /v1/models 校验 API Key（不产生费用）并返回模型元信息 */
export const listModels = async (
  apiKey: string,
  baseUrl: string,
  signal?: AbortSignal
): Promise<ModelInfo[]> => {
  const response = await request(`${baseUrl.replace(/\/+$/, '')}/v1/models`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${apiKey}`, 'x-api-key': apiKey },
    signal,
  })
  const body: unknown = await response.json()
  const data =
    body !== null && typeof body === 'object' && Array.isArray((body as { data?: unknown }).data)
      ? ((body as { data: unknown[] }).data as unknown[])
      : []
  return data.flatMap((item): ModelInfo[] => {
    if (item === null || typeof item !== 'object') {
      return []
    }
    const record = item as Record<string, unknown>
    if (typeof record.id !== 'string') {
      return []
    }
    const modalities = record.modalities
    const input =
      modalities !== null &&
      typeof modalities === 'object' &&
      Array.isArray((modalities as { input?: unknown }).input)
        ? ((modalities as { input: unknown[] }).input as unknown[]).filter(
            (value): value is string => typeof value === 'string'
          )
        : ['text']
    return [
      {
        id: record.id,
        displayName:
          typeof record.display_name === 'string' && record.display_name
            ? record.display_name
            : record.id,
        reasoning: record.reasoning === true,
        inputModalities: input,
      },
    ]
  })
}

/** 用 GET /v1/models 校验 API Key（不产生费用） */
export const verifyApiKey = async (
  apiKey: string,
  baseUrl: string,
  signal?: AbortSignal
): Promise<void> => {
  await request(`${baseUrl.replace(/\/+$/, '')}/v1/models`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${apiKey}`, 'x-api-key': apiKey },
    signal,
  })
}

/** POST /v1/messages（stream: true），逐个产出流式事件，收到 message_stop 时结束。 */
export async function* streamMessage(
  apiKey: string,
  baseUrl: string,
  body: CreateMessageRequest,
  signal: AbortSignal
): AsyncGenerator<MessageStreamEvent> {
  const response = await request(`${baseUrl.replace(/\/+$/, '')}/v1/messages`, {
    method: 'POST',
    headers: {
      ...gatewayHeaders(apiKey),
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify({ ...body, stream: true }),
    signal,
  })
  const contentType = response.headers.get('Content-Type') ?? ''
  if (!response.body || !contentType.includes('text/event-stream')) {
    throw await readErrorResponse(response, 'protocol', '')
  }
  for await (const { event: eventName, data } of readServerSentEvents(response.body, signal)) {
    let payload: unknown
    try {
      payload = JSON.parse(data)
    } catch {
      if (eventName !== 'error') {
        continue
      }
    }
    if (isErrorBody(payload)) {
      throw new ApiError('stream', payload.error.message)
    }
    if (eventName === 'error') {
      throw new ApiError('stream', data)
    }
    const event = readMessageEvent(payload)
    if (!event) {
      continue
    }
    yield event
    if (event.type === 'message_stop') {
      return
    }
  }
  // 服务端没有提供错误内容时保持为空，不推测断流原因。
  throw new ApiError('interrupted', '')
}

/**
 * POST /v1/messages（非流式），返回纯文本。
 * 当前仅保留为通用小任务/测试辅助：小程序宿主 `FDE2E_HOST.call("chat")` 已改为走
 * 正常会话/流式回复管线（chat store `runHostChat`），不再直接调用本函数。
 */
export const completeMessage = async (
  apiKey: string,
  baseUrl: string,
  body: { model: string; system?: string; messages: MessageParam[]; max_tokens?: number },
  signal?: AbortSignal
): Promise<string> => {
  const response = await request(`${baseUrl.replace(/\/+$/, '')}/v1/messages`, {
    method: 'POST',
    headers: { ...gatewayHeaders(apiKey), 'Content-Type': 'application/json' },
    // 非流式用途（小程序 host-call / 小任务）关闭思考，避免 max_tokens 被思考耗尽而正文为空
    body: JSON.stringify({ ...body, stream: false, thinking: { type: 'disabled' } }),
    signal,
  })
  const payload: unknown = await response.json()
  if (
    payload === null ||
    typeof payload !== 'object' ||
    !Array.isArray((payload as { content?: unknown }).content)
  ) {
    throw new ApiError('protocol', '响应缺少 content')
  }
  const text = ((payload as { content: unknown[] }).content as unknown[])
    .flatMap((block) => {
      if (
        block !== null &&
        typeof block === 'object' &&
        (block as { type?: unknown }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string'
      ) {
        return [(block as { text: string }).text]
      }
      return []
    })
    .join('')
  return text
}
