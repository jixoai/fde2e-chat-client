import type {
  AssistantBlockParam,
  ImageBlockParam,
  MessageParam,
  TextBlockParam,
  ToolResultParam,
  UserContentPart,
} from '../api/types.js'
import { getVisibleMessages } from './branches.js'
import { estimateTextTokens, estimateTokens } from './context.js'
import type { MessageUsage } from '../api/types.js'
import type { AssistantMessage, Message, Session, UserMessage } from './types.js'

/**
 * 上下文占用估算（纯函数，供状态栏/探针复用）：
 * - 与请求预算同口径：统一 2 字符/token，图片按固定 token（estimateTokens 内处理）；
 * - messagesTokens 基于当前可见路径（getVisibleMessages）投影成请求消息形态后估算；
 * - overheadTokens 由调用方传入（系统提示词 + 工具定义 JSON 的估算）；
 * - maxTokens 由调用方从模型配置 `getModelOption(config, model)?.maxContextTokens` 传入，
 *   未配置时 percent 为 null（UI 降级只显示估算 tokens）。
 */

export type ContextUsage = {
  usedTokens: number
  maxTokens: number | null
  /** 0..100 整数（仅 maxTokens 有效时） */
  percent: number | null
  messagesTokens: number
  overheadTokens: number
  /** 最后一条（带 usage 的）可见 assistant 消息的用量 */
  lastUsage?: MessageUsage
  /** 可见路径消息条数 */
  messageCount: number
}

const userText = (message: UserMessage): string => {
  if (message.content) {
    return message.content
  }
  const notice = message.notice
  if (!notice) {
    return ''
  }
  const appName = notice.appName || notice.app || 'app'
  const name = notice.name || notice.title || ''
  const description = notice.description || notice.text || ''
  const head = notice.text || description
  const line = `[FROM app:${appName}] ${name ? `${name}｜${description || head}` : description || head}`
  const instanceLine = notice.instanceId ? `\n[实例] ${notice.instanceId}` : ''
  const commandLine = notice.command ? `\n[指令] ${notice.command}` : ''
  return `${line}${instanceLine}${commandLine}`
}

/** 用户消息 → 请求消息（文本 + 附件近似：图片按固定 token，文本文件按文件名长度近似） */
const toUserParam = (message: UserMessage): MessageParam => {
  const blocks: UserContentPart[] = []
  for (const file of message.files) {
    if (file.isImage) {
      const image: ImageBlockParam = {
        type: 'image',
        source: { type: 'base64', media_type: file.mimeType || 'image/png', data: '' },
      }
      blocks.push(image)
    } else {
      const text: TextBlockParam = { type: 'text', text: `[附件] ${file.name}` }
      blocks.push(text)
    }
  }
  const content = userText(message)
  if (content) {
    blocks.push({ type: 'text', text: content })
  }
  if (blocks.length === 0) {
    return { role: 'user', content }
  }
  if (blocks.length === 1 && blocks[0]?.type === 'text') {
    return { role: 'user', content: blocks[0].text }
  }
  return { role: 'user', content: blocks }
}

/** 助手回复 → 请求消息序列（文本 + 工具调用 + 工具结果；思考/搜索块不回传） */
const toAssistantParams = (reply: AssistantMessage): MessageParam[] => {
  const messages: MessageParam[] = []
  let assistant: AssistantBlockParam[] = []
  let toolResults: ToolResultParam[] = []
  const flushAssistant = () => {
    if (assistant.some((block) => block.type === 'tool_use' || block.text.trim())) {
      messages.push({
        role: 'assistant',
        content: assistant.filter((block) => block.type !== 'text' || block.text !== ''),
      })
    }
    assistant = []
  }
  const flushResults = () => {
    if (toolResults.length > 0) {
      messages.push({ role: 'user', content: toolResults })
      toolResults = []
    }
  }
  for (const block of reply.blocks) {
    if (block.type === 'text') {
      if (block.text === '' && assistant.length === 0) {
        continue
      }
      if (toolResults.length > 0) {
        flushAssistant()
        flushResults()
      }
      assistant.push({ type: 'text', text: block.text })
      continue
    }
    if (block.type === 'tool_use') {
      assistant.push({
        type: 'tool_use',
        id: block.id,
        name: block.name,
        input: block.input,
      })
      if (block.result !== undefined) {
        const content: ToolResultParam['content'] =
          block.resultImages && block.resultImages.length > 0
            ? [
                { type: 'text', text: block.result },
                ...block.resultImages
                  .filter((image) => image.mediaType.startsWith('image/'))
                  .map(
                    (image): ImageBlockParam => ({
                      type: 'image',
                      source: {
                        type: 'base64',
                        media_type: image.mediaType,
                        data: image.dataBase64,
                      },
                    })
                  ),
              ]
            : block.result
        toolResults.push({
          type: 'tool_result',
          tool_use_id: block.id,
          content,
          ...(block.status === 'done' ? {} : { is_error: true }),
        })
      }
      continue
    }
    // thinking / server_tool_use / web_search_tool_result 不回传
  }
  flushAssistant()
  flushResults()
  return messages
}

/** 可见路径消息 → 请求消息列表（只保留 user/assistant 文本与工具结果；图片固定 token） */
export const messagesForEstimate = (messages: Message[]): MessageParam[] => {
  const params: MessageParam[] = []
  for (const message of messages) {
    if (message.role === 'user') {
      if (!message.content && message.files.length === 0 && !message.notice) {
        continue
      }
      params.push(toUserParam(message))
    } else {
      params.push(...toAssistantParams(message))
    }
  }
  return params
}

export const computeContextUsage = (
  session: Session,
  options: {
    maxContextTokens?: number | null
    overheadTokens?: number
    model?: string
  } = {}
): ContextUsage => {
  const visible = getVisibleMessages(session)
  const messagesTokens = estimateTokens(messagesForEstimate(visible))
  const overheadTokens =
    typeof options.overheadTokens === 'number' &&
    Number.isFinite(options.overheadTokens) &&
    options.overheadTokens > 0
      ? Math.round(options.overheadTokens)
      : 0
  const usedTokens = messagesTokens + overheadTokens
  const maxRaw = options.maxContextTokens
  const maxTokens =
    typeof maxRaw === 'number' && Number.isFinite(maxRaw) && maxRaw > 0 ? Math.round(maxRaw) : null
  const percent = maxTokens !== null ? Math.min(100, Math.round((usedTokens / maxTokens) * 100)) : null
  let lastUsage: MessageUsage | undefined
  for (let i = visible.length - 1; i >= 0; i -= 1) {
    const message = visible[i]
    if (message?.role === 'assistant' && message.usage) {
      lastUsage = message.usage
      break
    }
  }
  return {
    usedTokens,
    maxTokens,
    percent,
    messagesTokens,
    overheadTokens,
    ...(lastUsage ? { lastUsage } : {}),
    messageCount: visible.length,
  }
}

/** 文本 token 估算（供调用方估算 overhead 文本用；与 estimateTokens 同口径） */
export const estimateOverheadTokens = (text: string): number => estimateTextTokens(text)
