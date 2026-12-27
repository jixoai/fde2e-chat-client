import type {
  ClientToolUseBlock,
  ContentBlockDelta,
  MessageStreamEvent,
  MessageUsage,
  OutputBlockStart,
  ServerToolKind,
  ServerToolUseBlock,
  TextCitation,
  WebSearchResult,
  WebSearchToolResultBlock,
} from './types.js'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const isString = (value: unknown): value is string => typeof value === 'string'
const isOptionalString = (value: unknown) => value === undefined || isString(value)
const isNullableString = (value: unknown) => value == null || isString(value)
const isIndex = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0
const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const SERVER_TOOL_KINDS: readonly ServerToolKind[] = [
  'search',
  'deep_search',
  'read_link',
  'image_search',
  'deep_image_search',
]

const isCitation = (value: unknown): value is TextCitation =>
  isRecord(value) &&
  value.type === 'web_search_result_location' &&
  isString(value.url) &&
  isNullableString(value.title)

const isWebSearchResult = (value: unknown): value is WebSearchResult =>
  isRecord(value) &&
  value.type === 'web_search_result' &&
  isString(value.url) &&
  isNullableString(value.title) &&
  isNullableString(value.snippet) &&
  isNullableString(value.site_name) &&
  isNullableString(value.site_icon) &&
  isNullableString(value.page_age)

/** 服务端工具的名字与种类：magpie 只给 name，kind 缺省时按名字推断 */
const serverToolKind = (name: string, kind: unknown): ServerToolKind | null => {
  if (isString(kind) && (SERVER_TOOL_KINDS as readonly string[]).includes(kind)) {
    return kind as ServerToolKind
  }
  if (name === 'deepseek_read_url') {
    return 'read_link'
  }
  if (name === 'web_search' || name === 'deepseek_web_search') {
    return 'search'
  }
  return null
}

/** magpie 的 input 以 input_json_delta 流式到达；初始对象可能为空 */
const readServerToolInput = (value: unknown): ServerToolUseBlock['input'] => {
  const input = isRecord(value) ? value : {}
  const raw =
    Array.isArray(input.queries)
      ? input.queries.filter(isString)
      : isString(input.query)
        ? [input.query]
        : []
  return { action: 'search', ...(isString(input.query) ? { query: input.query } : {}), queries: raw }
}

/** 只检查消费内容所需的字段，签名及服务端附带的信息保持原样。 */
const readBlock = (value: unknown): OutputBlockStart | null => {
  if (!isRecord(value)) {
    return null
  }
  switch (value.type) {
    case 'text':
      if (!isString(value.text)) {
        return null
      }
      return {
        ...value,
        type: 'text',
        text: value.text,
        ...(value.citations === undefined
          ? {}
          : {
              citations: Array.isArray(value.citations) ? value.citations.filter(isCitation) : [],
            }),
      }
    case 'thinking':
      if (!isString(value.thinking)) {
        return null
      }
      return {
        ...value,
        signature: isOptionalString(value.signature) ? value.signature : undefined,
      } as OutputBlockStart
    case 'server_tool_use': {
      if (!isString(value.id) || !isString(value.name)) {
        return null
      }
      const kind = serverToolKind(value.name, value.kind)
      if (kind === null) {
        return null
      }
      return {
        ...value,
        type: 'server_tool_use',
        id: value.id,
        name: value.name,
        input: readServerToolInput(value.input),
        kind,
      } as OutputBlockStart
    }
    case 'web_search_tool_result': {
      if (!isString(value.tool_use_id) || !Array.isArray(value.content)) {
        return null
      }
      const kind =
        isString(value.kind) && (SERVER_TOOL_KINDS as readonly string[]).includes(value.kind)
          ? (value.kind as ServerToolKind)
          : 'search'
      return {
        ...value,
        type: 'web_search_tool_result',
        tool_use_id: value.tool_use_id,
        kind,
        content: value.content.filter((item) => {
          if (!isRecord(item)) {
            return false
          }
          if (item.type === 'web_search_tool_result_error') {
            return isString(item.error_code)
          }
          return isWebSearchResult(item)
        }),
      } as WebSearchToolResultBlock
    }
    case 'tool_use':
      if (!isString(value.id) || !isString(value.name) || !isRecord(value.input)) {
        return null
      }
      return {
        type: 'tool_use',
        id: value.id,
        name: value.name,
        input: value.input,
      } satisfies ClientToolUseBlock
    default:
      return null
  }
}

const readDelta = (value: unknown): ContentBlockDelta | null => {
  if (!isRecord(value)) {
    return null
  }
  switch (value.type) {
    case 'text_delta':
      return isString(value.text) ? (value as ContentBlockDelta) : null
    case 'thinking_delta':
      return isString(value.thinking) ? (value as ContentBlockDelta) : null
    case 'signature_delta':
      return isString(value.signature) ? (value as ContentBlockDelta) : null
    case 'citations_delta':
      return isCitation(value.citation) ? (value as ContentBlockDelta) : null
    case 'input_json_delta':
      return isString(value.partial_json) ? (value as ContentBlockDelta) : null
    default:
      return null
  }
}

/** magpie 的 usage 用 cache_creation 对象承载写入 token；兼容裸字段并归一化 */
const readUsage = (value: unknown): MessageUsage | undefined => {
  if (!isRecord(value)) {
    return undefined
  }
  const input = value.input_tokens
  const output = value.output_tokens
  if (!isFiniteNumber(input) || !isFiniteNumber(output)) {
    return undefined
  }
  const cacheRead = isFiniteNumber(value.cache_read_input_tokens) ? value.cache_read_input_tokens : 0
  let cacheCreate = isFiniteNumber(value.cache_creation_input_tokens)
    ? value.cache_creation_input_tokens
    : 0
  if (cacheCreate === 0 && isRecord(value.cache_creation)) {
    const nested = value.cache_creation.ephemeral_5m_input_tokens
    cacheCreate = isFiniteNumber(nested) ? nested : 0
  }
  const serverToolUse = isRecord(value.server_tool_use)
    ? {
        web_search_requests: isFiniteNumber(value.server_tool_use.web_search_requests)
          ? value.server_tool_use.web_search_requests
          : 0,
        ...(isFiniteNumber(value.server_tool_use.tool_search)
          ? { tool_search: value.server_tool_use.tool_search }
          : {}),
      }
    : undefined
  return {
    input_tokens: input,
    cache_creation_input_tokens: cacheCreate,
    cache_read_input_tokens: cacheRead,
    output_tokens: output,
    ...(serverToolUse ? { server_tool_use: serverToolUse } : {}),
  }
}

const STOP_REASONS = ['end_turn', 'max_tokens', 'tool_use', 'refusal', 'stop_sequence']

/** 未识别或无法安全消费的事件静默丢弃，不影响后续有效内容与正常结束。 */
export const readMessageEvent = (value: unknown): MessageStreamEvent | null => {
  if (!isRecord(value)) {
    return null
  }
  switch (value.type) {
    case 'message_start': {
      if (!isRecord(value.message)) {
        return null
      }
      const message = value.message
      return {
        ...value,
        message: {
          ...message,
          // magpie 的 message_start 里 usage 可能是空对象；容错为 undefined
          usage: readUsage(message.usage),
        },
      } as MessageStreamEvent
    }
    case 'content_block_start': {
      const block = readBlock(value.content_block)
      return isIndex(value.index) && block
        ? { type: 'content_block_start', index: value.index as number, content_block: block }
        : null
    }
    case 'content_block_delta': {
      const delta = readDelta(value.delta)
      return isIndex(value.index) && delta
        ? { type: 'content_block_delta', index: value.index as number, delta }
        : null
    }
    case 'content_block_stop':
      if (!isIndex(value.index)) {
        return null
      }
      break
    case 'message_delta':
      if (!isRecord(value.delta) || !STOP_REASONS.includes(value.delta.stop_reason as string)) {
        return null
      }
      return {
        ...value,
        delta: { ...value.delta },
        usage: readUsage(value.usage),
      } as MessageStreamEvent
    case 'message_stop':
    case 'ping':
      break
    default:
      return null
  }
  return value as MessageStreamEvent
}
