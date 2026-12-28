import { isThinkingEffort, type MessageParam, type ThinkingEffort } from '../api/types.js'

/**
 * 上下文预算（按模型配置的 maxContextTokens 截断历史）。
 *
 * token 估算刻意保守：统一按每 token 2 个字符（中英文混排都偏保守，宁可多留余量），
 * 不依赖分词器，纯函数便于验证。图片 base64 等长字符串同样按字符数计入。
 * maxContextTokens 只用于客户端裁剪，不作为请求的 max_tokens（输出上限另由 DEFAULT_MAX_TOKENS 控制）。
 */
export const CHARS_PER_TOKEN = 2

/**
 * 思考请求字段：开关开启且模型配置了合法 thinkingEffort 时同时带 thinking enabled 与
 * output_config.effort（Anthropic 标准字段；Magpie 在 deepseek host 识别 output_config.effort）；
 * 开关关闭时仅 thinking disabled（不带 output_config）；无强度配置保持原行为。
 */
export const buildThinkingFields = (
  thinking: boolean,
  effort?: ThinkingEffort | null
): { thinking: { type: 'enabled' | 'disabled' }; output_config?: { effort: ThinkingEffort } } => {
  if (!thinking) {
    return { thinking: { type: 'disabled' } }
  }
  if (isThinkingEffort(effort)) {
    return { thinking: { type: 'enabled' }, output_config: { effort } }
  }
  return { thinking: { type: 'enabled' } }
}

/** 估算一段文本的 token 数（空串为 0） */
export const estimateTextTokens = (text: string): number =>
  text ? Math.ceil(text.length / CHARS_PER_TOKEN) : 0

/** 单条消息内容的字符数（对象块近似用 JSON 长度） */
const messageChars = (message: MessageParam): number => {
  const { content } = message
  if (typeof content === 'string') {
    return content.length
  }
  return JSON.stringify(content).length
}

/** 估算 token 数：消息数组 + 可选固定开销文本（系统提示词、工具定义等） */
export const estimateTokens = (messages: MessageParam[], overheadText = ''): number => {
  let chars = overheadText.length
  for (const message of messages) {
    chars += messageChars(message)
  }
  return chars > 0 ? Math.ceil(chars / CHARS_PER_TOKEN) : 0
}

/** 是否为工具结果 user 消息：它延续上一轮 assistant 的 tool_use，不开启新轮次 */
const isToolResultMessage = (message: MessageParam): boolean => {
  if (message.role !== 'user' || typeof message.content === 'string') {
    return false
  }
  return message.content.some((block) => block.type === 'tool_result')
}

/**
 * 按轮次分组：每条非 tool_result 的 user 消息开启新一轮，后续消息（assistant / tool_result 等）
 * 归入同一轮。toRequestMessages 的产出天然满足该结构，按整组丢弃不会切断配对。
 */
const splitIntoRounds = (messages: MessageParam[]): MessageParam[][] => {
  const rounds: MessageParam[][] = []
  for (const message of messages) {
    const last = rounds[rounds.length - 1]
    const startsRound = message.role === 'user' && !isToolResultMessage(message)
    if (!last || startsRound) {
      rounds.push([message])
    } else {
      last.push(message)
    }
  }
  return rounds
}

/** 截断文本时至少保留的字符数（避免空内容） */
const MIN_TRUNCATED_CHARS = 16

const TRUNCATION_SUFFIX = '…（内容过长已截断）'

/** 截断到总长度 maxChars（含截断提示后缀），保证结果长度 <= maxChars */
const truncateText = (text: string, maxChars: number): string => {
  if (text.length <= maxChars) {
    return text
  }
  const keep = Math.max(1, maxChars - TRUNCATION_SUFFIX.length)
  return `${text.slice(0, keep)}${TRUNCATION_SUFFIX}`
}

type TextSlot = {
  messageIndex: number
  /** -1 表示整条字符串消息；否则为 content 块下标 */
  blockIndex: number
  length: number
}

/**
 * 单轮超过预算时的兜底：只截断最长文本项（含 tool_result 正文），
 * 保持消息结构与 tool_use/tool_result 配对不变，尽量保留最多必要内容。
 */
const shrinkRoundText = (
  round: MessageParam[],
  budgetChars: number,
  fixedChars: number
): MessageParam[] => {
  const result: MessageParam[] = round.map((message) =>
    typeof message.content === 'string'
      ? { ...message }
      : ({ ...message, content: message.content.map((block) => ({ ...block })) } as MessageParam)
  )
  const roundChars = () => result.reduce((sum, message) => sum + messageChars(message), 0)
  for (let guard = 0; guard < 1000; guard += 1) {
    const currentChars = roundChars()
    if (fixedChars + currentChars <= budgetChars) {
      break
    }
    let longest: TextSlot | null = null
    result.forEach((message, messageIndex) => {
      if (typeof message.content === 'string') {
        if (message.content.length > (longest?.length ?? MIN_TRUNCATED_CHARS)) {
          longest = { messageIndex, blockIndex: -1, length: message.content.length }
        }
        return
      }
      message.content.forEach((block, blockIndex) => {
        const text =
          block.type === 'text'
            ? block.text
            : block.type === 'tool_result'
              ? block.content
              : ''
        if (text.length > (longest?.length ?? MIN_TRUNCATED_CHARS)) {
          longest = { messageIndex, blockIndex, length: text.length }
        }
      })
    })
    if (!longest) {
      break
    }
    const slot = longest as TextSlot
    const excess = fixedChars + currentChars - budgetChars
    const nextLimit = Math.max(MIN_TRUNCATED_CHARS, slot.length - excess)
    if (nextLimit >= slot.length) {
      break
    }
    const message = result[slot.messageIndex] as MessageParam
    if (slot.blockIndex === -1) {
      if (typeof message.content !== 'string') {
        break
      }
      const next = truncateText(message.content, nextLimit)
      if (next.length >= message.content.length) {
        break
      }
      result[slot.messageIndex] = { ...message, content: next }
      continue
    }
    if (typeof message.content === 'string') {
      break
    }
    const block = message.content[slot.blockIndex]
    if (!block || (block.type !== 'text' && block.type !== 'tool_result')) {
      break
    }
    const text = block.type === 'text' ? block.text : block.content
    const next = truncateText(text, nextLimit)
    if (next.length >= text.length) {
      break
    }
    if (block.type === 'text') {
      message.content[slot.blockIndex] = { ...block, text: next }
    } else {
      message.content[slot.blockIndex] = { ...block, content: next }
    }
  }
  return result
}

export type TrimContextOptions = {
  /** 已配置的最大上下文 token（正整数）；<=0、非整数或未配置时不截断 */
  maxContextTokens?: number | null
  /** 系统提示词等固定请求开销文本，计入预算（不占消息轮次） */
  overheadText?: string
}

/**
 * 按 maxContextTokens 截断历史：保留最近完整轮次与当前问题，从最旧的非当前轮开始整轮丢弃，
 * 直到估算 token ≤ 预算。基于 toRequestMessages 的轮次结构按轮丢弃，不破坏
 * user/assistant/tool 配对；至少保留最后一轮（当前问题；工具循环追加的轮次若超预算
 * 仍保留其消息结构，仅截断过长文本）。未配置或 <=0 时原样返回。
 */
export const trimMessagesForContext = (
  messages: MessageParam[],
  options: TrimContextOptions
): MessageParam[] => {
  const limit = options.maxContextTokens
  if (
    typeof limit !== 'number' ||
    !Number.isInteger(limit) ||
    limit <= 0 ||
    messages.length === 0
  ) {
    return messages
  }
  const overheadText = options.overheadText ?? ''
  // 总字符预算（与 messageChars 同单位比较）；按 2 chars/token 保守估算
  const budgetChars = limit * CHARS_PER_TOKEN - overheadText.length
  const rounds = splitIntoRounds(messages)
  const roundChars = rounds.map((round) =>
    round.reduce((sum, message) => sum + messageChars(message), 0)
  )
  let remaining = roundChars.reduce((sum, chars) => sum + chars, 0)
  if (remaining <= budgetChars && overheadText.length === 0) {
    return messages
  }
  if (remaining + overheadText.length <= limit * CHARS_PER_TOKEN) {
    return messages
  }
  // 从最旧的非当前轮开始整轮丢弃，至少保留最后一轮（当前问题/本轮工具循环）
  let start = 0
  while (start < rounds.length - 1 && remaining + overheadText.length > limit * CHARS_PER_TOKEN) {
    remaining -= roundChars[start] as number
    start += 1
  }
  const kept = rounds.slice(start)
  if (remaining + overheadText.length <= limit * CHARS_PER_TOKEN) {
    return kept.flat()
  }
  const lastRound = kept[kept.length - 1] as MessageParam[]
  const beforeLastChars = kept
    .slice(0, -1)
    .reduce((sum, round) => sum + round.reduce((s, m) => s + messageChars(m), 0), 0)
  if (budgetChars > 0) {
    const shrunk = shrinkRoundText(lastRound, budgetChars, overheadText.length + beforeLastChars)
    if (shrunk.reduce((sum, m) => sum + messageChars(m), 0) + beforeLastChars + overheadText.length <=
        limit * CHARS_PER_TOKEN) {
      return [...kept.slice(0, -1).flat(), ...shrunk]
    }
  }
  // 极端预算：本轮结构消息也塞不下。若最后一条是 tool_result，保留它前面的 tool_use
  // 会超预算、单独保留又会破坏配对，因此退化为只保留本轮开头的 user 消息并截断
  // （协议合法：仅当前问题）；否则截断最后一条消息本身。
  const lastMessage = lastRound[lastRound.length - 1] as MessageParam
  // 协议要求首条为 user（续写前缀可能让最后一条是 assistant）：优先保留本轮的
  // 非 tool_result user 消息；仅最后一条是 tool_result 时退回本轮开头 user。
  let fallback: MessageParam = lastMessage
  if (isToolResultMessage(lastMessage)) {
    if (lastRound[0] && lastRound[0].role === 'user' && !isToolResultMessage(lastRound[0])) {
      fallback = lastRound[0]
    }
  } else if (lastMessage.role !== 'user') {
    for (let i = lastRound.length - 1; i >= 0; i -= 1) {
      const candidate = lastRound[i] as MessageParam
      if (candidate.role === 'user' && !isToolResultMessage(candidate)) {
        fallback = candidate
        break
      }
    }
  }
  const shrunk = shrinkRoundText([fallback], Math.max(1, budgetChars), overheadText.length)
  return [...kept.slice(0, -1).flat(), ...shrunk]
}
