/**
 * Messages API（Anthropic 兼容格式，fde2e.aiweb.xin / magpie）协议类型，只取本应用用到的部分。
 *
 * 与 DeepSeek 官方 demo 的差异：
 * - 模型名由服务端 /v1/models 下发（如 auto/deepseek-v4.1-flash），不再是固定枚举；
 * - 联网搜索使用 Anthropic 标准 `web_search_20250305` 服务端工具，结果块不带 DeepSeek 扩展字段；
 * - 支持客户端工具（tool_use / tool_result），供 HTML 小程序工具调用；
 * - 不支持 Files API、自动标题、latest_reminder、safety_check：附件改为内联块。
 */

export type ChatModel = string

/** 模型配置的思考强度档位（Hive 配置下发，透传到 output_config.effort） */
export const THINKING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type ThinkingEffort = (typeof THINKING_EFFORTS)[number]

export const isThinkingEffort = (value: unknown): value is ThinkingEffort =>
  typeof value === 'string' && (THINKING_EFFORTS as readonly string[]).includes(value)

// ---------- 响应：内容块 ----------

/** 正文引用：服务端把模型的引用标记还原为来源，挂在对应文本块上 */
export type TextCitation = {
  type: 'web_search_result_location'
  url: string
  /** 查不到标题时为 null */
  title: string | null
  cited_text: string
  encrypted_index: string
}

/** 文本块：挂过引用的块之后，后续正文另起新块；同一块内引用按 url 去重 */
export type TextBlock = { type: 'text'; text: string; citations?: TextCitation[] }

/** 思考块：签名在块结束前经 signature_delta 下发 */
export type ThinkingBlock = { type: 'thinking'; thinking: string; signature?: string }

export type ServerToolKind =
  | 'search'
  | 'deep_search'
  | 'read_link'
  | 'image_search'
  | 'deep_image_search'

export type ServerToolInput = { action: 'search'; query?: string; queries: string[] }

/** 服务端工具调用块（web_search 等）；magpie 在流中经 input_json_delta 补齐 input */
export type ServerToolUseBlock = {
  type: 'server_tool_use'
  id: string
  name: 'web_search' | 'deepseek_web_search' | 'deepseek_read_url'
  input: ServerToolInput
  kind: ServerToolKind
  /** 流式累积中的 input JSON 片段，结束后由 parse 清空 */
  partialInput?: string
}

export type WebSearchResult = {
  type: 'web_search_result'
  title: string
  url: string
  /** magpie 不返回摘要时保留空串 */
  snippet: string
  /** 站点图标 URL */
  site_icon: string | null
  site_name: string | null
  encrypted_content: string
  page_age: string | null
}

export type WebSearchToolResultError = {
  type: 'web_search_tool_result_error'
  error_code: string
}

export type WebSearchToolResultBlock = {
  type: 'web_search_tool_result'
  tool_use_id: string
  content: (WebSearchResult | WebSearchToolResultError)[]
  kind: ServerToolKind
}

export type ServerToolBlock = ServerToolUseBlock | WebSearchToolResultBlock

/** 客户端工具调用块（模型请求执行 HTML 小程序 / 页面工具） */
export type ClientToolUseBlock = {
  type: 'tool_use'
  id: string
  name: string
  input: Record<string, unknown>
  /** 流式累积中的 input JSON 片段，结束后由 parse 清空 */
  partialInput?: string
}

/** 客户端工具结果块：宿主执行工具后回填，记录在回复里用于展示与历史上下文 */
export type ClientToolResultBlock = {
  type: 'tool_result'
  tool_use_id: string
  content: string
  is_error?: boolean
  /** 对应工具名（展示用，不发送到 API） */
  tool_name?: string
}

/** 流式 content_block_start 携带的初始内容块 */
export type OutputBlockStart =
  | TextBlock
  | ThinkingBlock
  | ServerToolBlock
  | ClientToolUseBlock

export type ContentBlockDelta =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; thinking: string }
  | { type: 'signature_delta'; signature: string }
  | { type: 'citations_delta'; citation: TextCitation }
  | { type: 'input_json_delta'; partial_json: string }

// ---------- 请求 ----------

export type TextBlockParam = { type: 'text'; text: string }

/** 内联图片：网关不支持 Files API，图片消息以 base64 直传 */
export type ImageBlockParam = {
  type: 'image'
  source: { type: 'base64'; media_type: string; data: string }
}

export type ToolUseParam = {
  type: 'tool_use'
  id: string
  name: string
  input: Record<string, unknown>
}

/** tool_result 的内容块（Anthropic 协议：文本 + 可选 image） */
export type ToolResultContentBlock = TextBlockParam | ImageBlockParam

export type ToolResultParam = {
  type: 'tool_result'
  tool_use_id: string
  /** 纯文本，或多模态块数组（如 miniapp_screenshot 的文本 + PNG image） */
  content: string | ToolResultContentBlock[]
  is_error?: boolean
}

export type AssistantBlockParam = { type: 'text'; text: string } | ToolUseParam

export type UserContentPart = TextBlockParam | ImageBlockParam | ToolResultParam

export type MessageParam =
  | { role: 'user'; content: string | UserContentPart[] }
  | { role: 'assistant'; content: string | AssistantBlockParam[] }

/** Anthropic 标准联网搜索工具（服务端执行） */
export type ServerWebSearchTool = {
  type: 'web_search_20250305'
  name: 'web_search'
  max_uses?: number
}

/** 客户端工具定义（HTML 小程序工具） */
export type ClientToolDef = {
  name: string
  description: string
  input_schema: Record<string, unknown>
}

export type ToolDef = ServerWebSearchTool | ClientToolDef

/** 思考块：budget_tokens 为最大思考量（Anthropic 兼容字段，需 1024 ≤ budget < max_tokens） */
export type ThinkingParam = { type: 'enabled' | 'disabled'; budget_tokens?: number }

export type CreateMessageRequest = {
  model: ChatModel
  system?: string
  messages: MessageParam[]
  thinking: ThinkingParam
  /** Anthropic 标准思考强度字段（Magpie 在 deepseek host 识别 output_config.effort）；仅模型配置了 thinkingEffort 且思考开启时携带 */
  output_config?: { effort?: ThinkingEffort }
  /** 采样温度（0..1）；仅模型配置了 temperature 时携带（0 为合法显式值） */
  temperature?: number
  tools?: ToolDef[]
  max_tokens?: number
}

// ---------- 响应：流式事件 ----------

export type StopReason = 'end_turn' | 'max_tokens' | 'tool_use' | 'refusal' | 'stop_sequence'

export type StopDetails = { type: 'refusal'; category: null; explanation: null }

export type MessageUsage = {
  /** 未命中缓存的输入 Token */
  input_tokens: number
  cache_creation_input_tokens: number
  cache_read_input_tokens: number
  /** message_start 中为 0，message_delta 中为全轮累积值 */
  output_tokens: number
  /** 仅当 message_delta 中有对外输出的搜索结果块时出现 */
  server_tool_use?: { web_search_requests: number; tool_search?: number }
}

export type MessageStreamEvent =
  | {
      type: 'message_start'
      message: { id: string; model: string; usage?: MessageUsage }
    }
  | { type: 'content_block_start'; index: number; content_block: OutputBlockStart }
  | { type: 'content_block_delta'; index: number; delta: ContentBlockDelta }
  | { type: 'content_block_stop'; index: number }
  | {
      type: 'message_delta'
      delta: {
        stop_reason: StopReason
        stop_sequence: null | string
        stop_details?: StopDetails
      }
      usage?: MessageUsage
    }
  | { type: 'message_stop' }
  | { type: 'ping' }

/** 非 2xx 响应体；流中出现只含 error 的无名 data 帧时同样按此解析 */
export type ApiErrorBody = {
  error: {
    message: string
    type?: string
    param?: string | null
    code?: string | null
  }
}

export type ModelInfo = {
  id: string
  displayName: string
  reasoning: boolean
  inputModalities: string[]
}
