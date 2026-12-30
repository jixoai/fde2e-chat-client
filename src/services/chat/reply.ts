import type {
  AssistantBlockParam,
  ClientToolUseBlock,
  ImageBlockParam,
  MessageParam,
  MessageStreamEvent,
  OutputBlockStart,
  TextBlockParam,
  ToolResultParam,
  ToolUseParam,
  UserContentPart,
} from '../api/types.js'
import type {
  AssistantMessage,
  ClientToolCallPart,
  FileAttachment,
  Message,
  ReplyBlock,
  ReplyStatus,
  UserMessage,
  UserMessage as UserMessageType,
} from './types.js'

/** 附件内联后的请求块：图片 → image base64；文本 → text */
export type InlineFilePart = ImageBlockParam | TextBlockParam

/** 把本地附件转换为请求内容块；没有原件（如导入的已丢失附件）时返回 null 跳过 */
export type FilePartResolver = (file: FileAttachment) => InlineFilePart | null

/** 把一条回复中相邻的文本块合并；引用交给 view.ts 展示 */
const toToolStart = (block: OutputBlockStart, now: number): ReplyBlock | null => {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text, citations: block.citations ?? [] }
    case 'thinking':
      return {
        type: 'thinking',
        thinking: block.thinking,
        signature: block.signature,
        startedAt: now,
      }
    case 'server_tool_use':
    case 'web_search_tool_result':
      return block
    case 'tool_use':
      return {
        type: 'tool_use',
        id: block.id,
        name: block.name,
        input: block.input,
        status: 'running',
      } satisfies ClientToolCallPart
    default:
      return null
  }
}

const updateBlock = (
  reply: AssistantMessage,
  index: number,
  update: (block: ReplyBlock) => ReplyBlock
): AssistantMessage => {
  const block = reply.blocks[index]
  if (!block) {
    return reply
  }
  const blocks = [...reply.blocks]
  blocks[index] = update(block)
  return { ...reply, blocks }
}

/** 把 input_json_delta 累积的 JSON 片段落到 input；解析失败时保留 {} */
const mergePartialInput = (
  input: Record<string, unknown>,
  partial: string | undefined
): Record<string, unknown> => {
  if (!partial || !partial.trim()) {
    return input
  }
  try {
    const parsed: unknown = JSON.parse(partial)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ...input, ...(parsed as Record<string, unknown>) }
    }
  } catch {
    // 不完整或非法 JSON：保留已有字段
  }
  return input
}

/**
 * 把一个流式事件合并进回复：只追加可识别的内容块，用本次请求的临时索引映射处理增量。
 * 流式到达的 input_json_delta（web_search 的服务端工具与客户端 tool_use）先累积在
 * partialInput 上，content_block_stop 时解析为 input。
 */
export const applyEvent = (
  reply: AssistantMessage,
  event: MessageStreamEvent,
  now: number,
  blockIndexes: Map<number, number>
): AssistantMessage => {
  const next: AssistantMessage =
    reply.status === 'streaming' ? reply : { ...reply, status: 'streaming' }
  switch (event.type) {
    case 'message_start':
      return { ...next, usage: event.message.usage ?? next.usage }
    case 'content_block_start': {
      blockIndexes.delete(event.index)
      const block = toToolStart(event.content_block, now)
      if (!block) {
        return next
      }
      blockIndexes.set(event.index, next.blocks.length)
      return { ...next, blocks: [...next.blocks, block] }
    }
    case 'content_block_delta': {
      const index = blockIndexes.get(event.index)
      if (index === undefined) {
        return next
      }
      const { delta } = event
      return updateBlock(next, index, (block) => {
        if (block.type === 'text' && delta.type === 'text_delta') {
          return { ...block, text: block.text + delta.text }
        }
        if (block.type === 'thinking' && delta.type === 'thinking_delta') {
          return { ...block, thinking: block.thinking + delta.thinking }
        }
        if (block.type === 'thinking' && delta.type === 'signature_delta') {
          return { ...block, signature: (block.signature ?? '') + delta.signature }
        }
        if (block.type === 'text' && delta.type === 'citations_delta') {
          return { ...block, citations: [...(block.citations ?? []), delta.citation] }
        }
        if (block.type === 'server_tool_use' && delta.type === 'input_json_delta') {
          return { ...block, partialInput: (block.partialInput ?? '') + delta.partial_json }
        }
        if (block.type === 'tool_use' && delta.type === 'input_json_delta') {
          return {
            ...block,
            partialInput: (block.partialInput ?? '') + delta.partial_json,
          } as ClientToolCallPart & { partialInput?: string }
        }
        return block
      })
    }
    case 'content_block_stop': {
      const index = blockIndexes.get(event.index)
      if (index === undefined) {
        return next
      }
      blockIndexes.delete(event.index)
      return updateBlock(next, index, (block) => {
        if (block.type === 'thinking' && block.startedAt !== undefined && block.endedAt === undefined) {
          return { ...block, endedAt: now }
        }
        if (block.type === 'server_tool_use' && block.partialInput !== undefined) {
          const input = mergePartialInput(block.input, block.partialInput) as typeof block.input
          const queries = Array.isArray(input.queries) ? input.queries : input.query ? [input.query] : []
          const { partialInput, ...rest } = block
          void partialInput
          return { ...rest, input: { ...input, queries } }
        }
        if (block.type === 'tool_use' && 'partialInput' in block) {
          const { partialInput, ...rest } = block as ClientToolCallPart & { partialInput?: string }
          return { ...rest, input: mergePartialInput(rest.input, partialInput) }
        }
        return block
      })
    }
    case 'message_delta':
      return {
        ...next,
        stopReason: event.delta.stop_reason,
        stopDetails: event.delta.stop_details,
        usage: event.usage ?? next.usage,
      }
    default:
      return next
  }
}

/**
 * 回复结束：未结束的思考块以当前时间收尾；未完成的工具调用按失败收尾。
 * 安全拒绝（stop_reason: refusal）时已下发的思考与正文按协议丢弃。
 */
export const settleReply = (
  reply: AssistantMessage,
  status: Extract<ReplyStatus, 'done' | 'stopped' | 'error'>,
  now: number,
  error?: AssistantMessage['error']
): AssistantMessage => ({
  ...reply,
  status,
  error,
  blocks: reply.blocks.flatMap((block): ReplyBlock[] => {
    if (reply.stopReason === 'refusal' && (block.type === 'thinking' || block.type === 'text')) {
      return []
    }
    if (block.type === 'thinking' && block.startedAt !== undefined && block.endedAt === undefined) {
      return [{ ...block, endedAt: now }]
    }
    if (block.type === 'tool_use' && block.status === 'running') {
      return [
        {
          ...block,
          status: 'error',
          isError: true,
          result: block.result ?? '工具调用未完成',
        },
      ]
    }
    return [block]
  }),
})

/** 回复里所有文本块拼起来，用于复制与判断是否有回答 */
export const getReplyText = (reply: AssistantMessage) =>
  reply.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')

/** 是否含客户端工具调用块 */
export const hasToolCalls = (reply: AssistantMessage) =>
  reply.blocks.some((block) => block.type === 'tool_use')

/**
 * 只有正常达到输出上限或被停止的回复可续写，报错回复不能续写。
 * 含服务端工具或客户端工具调用的回复不能续写。
 */
export const canContinueReply = (reply: AssistantMessage): boolean => {
  if (
    !reply.prefix ||
    reply.stopReason === 'refusal' ||
    reply.stopReason === 'tool_use' ||
    reply.blocks.some(
      (block) =>
        block.type === 'server_tool_use' ||
        block.type === 'web_search_tool_result' ||
        block.type === 'tool_use'
    )
  ) {
    return false
  }
  return (
    reply.status === 'stopped' ||
    (reply.status === 'done' && reply.stopReason === 'max_tokens')
  )
}

/** 有回答文本、能进入上下文：已结束/停止且有内容、非拒绝 */
const isUsableReply = (message: Message): message is AssistantMessage =>
  message.role === 'assistant' &&
  (message.status === 'done' || message.status === 'stopped') &&
  message.stopReason !== 'refusal' &&
  getReplyText(message) !== ''

/**
 * 用户消息投影给模型的文本：带 notice 时按协议 v2 组装
 * `[FROM app:<appName>] <name>｜<description 或 text>`，instanceId 存在时追加 `[实例] <uuid>`，
 * command 追加 `\n[指令] <command>`（不渲染给用户）；content 为空但带 notice 时也按此组装，避免丢指令。
 * 历史旧记录兜底：name 缺省取 title，description 缺省取 text。
 */
const toUserText = (message: UserMessage): string => {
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

/** 用户消息转请求：文本 + 内联附件块（图片在前，文本文件在后） */
const toUserParam = (message: UserMessage, resolveFile?: FilePartResolver): MessageParam => {
  const blocks: (InlineFilePart | TextBlockParam)[] = []
  for (const file of message.files) {
    const part = resolveFile?.(file)
    if (part) {
      blocks.push(part)
    }
  }
  const content = toUserText(message)
  if (content) {
    blocks.push({ type: 'text', text: content })
  }
  if (blocks.length === 0) {
    return { role: 'user', content }
  }
  if (blocks.length === 1 && blocks[0].type === 'text') {
    return { role: 'user', content: blocks[0].text }
  }
  return { role: 'user', content: blocks }
}

/**
 * 工具结果 → tool_result content：有 resultImages 时输出多模态块数组
 * [{type:'text',text}, {type:'image',source:{...}}]（Anthropic 协议允许 tool_result content 为块数组），
 * 否则保持纯字符串。图片超过可选字节上限时省略（避免撑爆上下文/请求体）。
 */
export const TOOL_RESULT_IMAGE_MAX_BYTES = 5 * 1024 * 1024

export const toolResultContent = (
  result: string,
  images?: { mediaType: string; dataBase64: string }[]
): ToolResultParam['content'] => {
  const usable = (images ?? []).filter(
    (item) =>
      typeof item.mediaType === 'string' &&
      item.mediaType.startsWith('image/') &&
      typeof item.dataBase64 === 'string' &&
      item.dataBase64.length > 0 &&
      item.dataBase64.length <= TOOL_RESULT_IMAGE_MAX_BYTES
  )
  if (usable.length === 0) {
    return result
  }
  return [
    { type: 'text', text: result },
    ...usable.map(
      (item): ImageBlockParam => ({
        type: 'image',
        source: { type: 'base64', media_type: item.mediaType, data: item.dataBase64 },
      })
    ),
  ]
}

/**
 * 把一条助手回复转成请求消息序列（Anthropic 协议）：
 * 文本与工具调用归入 assistant 消息；每个工具调用的结果作为下一条 user 消息的
 * tool_result 块；工具调用后的新文本另起 assistant 消息。不含思考块与联网搜索服务端块
 * （网关不接受回传，历史搜索仅靠文本保留）。
 */
export const toAssistantParams = (reply: AssistantMessage): MessageParam[] => {
  const messages: MessageParam[] = []
  let assistant: AssistantBlockParam[] = []
  let toolResults: ToolResultParam[] = []
  const text: TextBlockParam | null = null
  void text

  const flushAssistant = () => {
    if (assistant.some((b) => b.type === 'tool_use' || b.text.trim())) {
      messages.push({ role: 'assistant', content: assistant.filter((b) => b.type !== 'text' || b.text !== '') })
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
      // 上一个工具调用的结果已经说明了模型开始了新一轮回答：先结束前一轮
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
      const content = toolResultContent(block.result ?? '', block.resultImages)
      if (block.result !== undefined && block.status === 'done') {
        toolResults.push({ type: 'tool_result', tool_use_id: block.id, content })
      } else if (block.result !== undefined) {
        toolResults.push({
          type: 'tool_result',
          tool_use_id: block.id,
          content,
          is_error: true,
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

export type ContextTurn =
  | { notices: UserMessage[]; question: UserMessage; reply: AssistantMessage }
  | { notices: UserMessage[]; question: null; reply: null }

/**
 * P2-5：收集进入上下文的轮次，并把配对 round 前的事件卡（notice 型 user 消息，
 * 如 run:false 的人类落子事件）附在该 round 上保留进模型上下文，而不是被丢弃。
 * 一个可用回复前的连续 user 消息：最后一条作为提问，其余 notice 型用户消息作为前置上下文。
 * 若其后回复失败/中止，notice 消息仍保留（附到下一个有效轮次或末尾，不丢失事件事实）。
 */
export const getContextTurns = (history: Message[]): ContextTurn[] => {
  const turns: ContextTurn[] = []
  let pending: UserMessage[] = []
  for (const message of history) {
    if (message.role === 'user') {
      pending.push(message)
      continue
    }
    if (isUsableReply(message)) {
      if (pending.length > 0) {
        const question = pending[pending.length - 1] as UserMessage
        const notices = pending.slice(0, -1).filter((item) => Boolean(item.notice))
        turns.push({ notices, question, reply: message })
      }
      pending = []
    } else {
      // 回复不可用（失败/拒绝/空）：notice 事件保留到后续轮次，普通提问丢弃
      pending = pending.filter((item) => Boolean(item.notice))
    }
  }
  // 末尾仍未配对的 notice 事件（触发轮失败/中止）保留进上下文
  const trailingNotices = pending.filter((item) => Boolean(item.notice))
  if (trailingNotices.length > 0) {
    turns.push({ notices: trailingNotices, question: null, reply: null })
  }
  return turns
}

/**
 * P1-新C：合并相邻的同角色 user 消息为一条，保持请求消息严格 user/assistant 交替
 * （事件卡 + 触发/提问是连续 user 消息；严格 Anthropic 兼容网关要求交替）。
 * 文本拼成 `text1\n\ntext2`；含内容块时合并为块数组，文本块并入（不拆开 tool_result 结构）。
 */
const mergeAdjacentUserMessages = (messages: MessageParam[]): MessageParam[] => {
  const merged: MessageParam[] = []
  for (const message of messages) {
    const prev = merged[merged.length - 1]
    if (!prev || prev.role !== 'user' || message.role !== 'user') {
      merged.push(message)
      continue
    }
    const prevContent = prev.content
    const curContent = message.content
    const prevIsBlocks = Array.isArray(prevContent)
    const curIsBlocks = Array.isArray(curContent)
    if (!prevIsBlocks && !curIsBlocks) {
      const combined = [prevContent, curContent].filter((text) => text !== '').join('\n\n')
      merged[merged.length - 1] = { role: 'user', content: combined }
      continue
    }
    const toBlocks = (content: string | UserContentPart[]): UserContentPart[] => {
      if (Array.isArray(content)) {
        return content
      }
      return content === '' ? [] : [{ type: 'text', text: content }]
    }
    let blocks = [...toBlocks(prevContent), ...toBlocks(curContent)]
    // 合并后的连续纯文本块不必拆分（但保留 tool_result / image 结构）
    if (blocks.length === 0) {
      blocks = []
    }
    if (blocks.length === 1 && blocks[0]?.type === 'text') {
      merged[merged.length - 1] = { role: 'user', content: blocks[0].text }
      continue
    }
    merged[merged.length - 1] = { role: 'user', content: blocks }
  }
  return merged
}

/**
 * 把会话转成请求的 messages：只保留「提问 + 有回答的回复」成对的轮次（前置 notice 事件卡保留），
 * 最后接上本轮提问；相邻同角色 user 合并，保持严格交替。失败或没有回答的轮次不进上下文
 * （notice 事件卡除外）。续写时末尾再带上本轮 assistant 前缀。
 */
export const toRequestMessages = (
  history: Message[],
  question: UserMessageType,
  prefix?: AssistantMessage,
  resolveFile?: FilePartResolver
): MessageParam[] => {
  const messages: MessageParam[] = []
  for (const turn of getContextTurns(history)) {
    for (const notice of turn.notices) {
      if (!notice.content && notice.files.length === 0 && !notice.notice) {
        continue
      }
      messages.push(toUserParam(notice, resolveFile))
    }
    if (turn.question === null || turn.reply === null) {
      continue
    }
    if (!turn.question.content && turn.question.files.length === 0 && !turn.question.notice) {
      continue
    }
    messages.push(toUserParam(turn.question, resolveFile))
    messages.push(...toAssistantParams(turn.reply))
  }
  messages.push(toUserParam(question, resolveFile))
  const finalMessages = mergeAdjacentUserMessages(messages)
  if (prefix?.prefix) {
    const assistant = toAssistantParams(prefix)
    // 只有文本前缀才有意义；含工具调用时不能作为续写前缀
    const tail = assistant.at(-1)
    if (tail && tail.role === 'assistant' && typeof tail.content !== 'string') {
      const hasTool = tail.content.some((block) => block.type === 'tool_use')
      if (!hasTool) {
        finalMessages.push(tail)
      }
    }
  }
  return finalMessages
}

/** 思考用时（秒），至少 1 秒 */
export const getThinkingSeconds = (startedAt: number, endedAt: number) =>
  Math.max(1, Math.round((endedAt - startedAt) / 1000))

export type { ClientToolUseBlock, ToolUseParam }

/** 压缩摘要作为模型上下文前缀文本（隐藏消息，不对用户展示；C_k）。 */
export const COMPACTION_SUMMARY_PREFIX = '[历史对话压缩摘要]'
export const COMPACTION_SUMMARY_SUFFIX = '\n[以上为已压缩的历史对话摘要，后续为未压缩的最近对话]'

/** 把压缩摘要包装为 pinned 前缀文本。 */
export const toCompactionSummaryText = (content: string): string =>
  `${COMPACTION_SUMMARY_PREFIX}\n${content}${COMPACTION_SUMMARY_SUFFIX}`

/**
 * 把 pinned 摘要文本合并到首位 user 消息（保持严格 user/assistant 交替；不会被轮次裁剪）。
 * 用于 trimMessagesForContext 之后注入，摘要永不丢弃。
 */
export const prependPinnedSummary = (
  messages: MessageParam[],
  summaryText: string
): MessageParam[] => {
  const first = messages[0]
  if (!first) {
    return [{ role: 'user', content: summaryText }]
  }
  if (first.role !== 'user') {
    return [{ role: 'user', content: summaryText }, ...messages]
  }
  if (typeof first.content === 'string') {
    return [
      {
        role: 'user',
        content: first.content ? `${summaryText}\n\n${first.content}` : summaryText,
      },
      ...messages.slice(1),
    ]
  }
  return [
    { role: 'user', content: [{ type: 'text', text: summaryText }, ...first.content] },
    ...messages.slice(1),
  ]
}
