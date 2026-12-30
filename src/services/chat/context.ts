import { isThinkingEffort, type MessageParam, type ThinkingEffort } from '../api/types.js'

/**
 * 上下文预算（按模型配置的 maxContextTokens 截断历史）。
 *
 * token 估算刻意保守：统一按每 token 2 个字符（中英文混排都偏保守，宁可多留余量），
 * 不依赖分词器，纯函数便于验证。图片 base64 等长字符串同样按字符数计入。
 * maxContextTokens 只用于客户端裁剪，不作为请求的 max_tokens（输出上限另由 DEFAULT_MAX_TOKENS 控制）。
 */
export const CHARS_PER_TOKEN = 2

/** 模型配置的最大思考量合法区间（与 Hive 契约一致）。 */
export const THINKING_BUDGET_MIN = 1024
export const THINKING_BUDGET_MAX = 1000000

/** 默认输出上限（与 store.DEFAULT_MAX_TOKENS 一致，独立常量避免循环依赖）。 */
const BASE_MAX_TOKENS = 8192
/** 思考预算之外为可见回答预留的余量（Anthropic 要求 budget_tokens < max_tokens）。 */
const THINKING_RESPONSE_HEADROOM = 4096

/**
 * 计算请求 max_tokens 与可用思考预算：
 * - 显式 maxTokens 优先；缺省时 max(8192, budget + 4096)（保证 > budget_tokens）；
 * - 预算仅在 1024 ≤ budget < max_tokens 时可用，否则省略 budget_tokens（保持 thinking enabled）。
 */
export const resolveThinkingBudget = (
  budgetTokens: number | null | undefined,
  requestMaxTokens?: number
): { maxTokens: number; usableBudget: number | null } => {
  const validBudget =
    typeof budgetTokens === 'number' &&
    Number.isInteger(budgetTokens) &&
    budgetTokens >= THINKING_BUDGET_MIN &&
    budgetTokens <= THINKING_BUDGET_MAX
      ? budgetTokens
      : null
  const maxTokens =
    typeof requestMaxTokens === 'number' && requestMaxTokens > 0
      ? requestMaxTokens
      : validBudget !== null
        ? Math.max(BASE_MAX_TOKENS, validBudget + THINKING_RESPONSE_HEADROOM)
        : BASE_MAX_TOKENS
  const usableBudget = validBudget !== null && validBudget < maxTokens ? validBudget : null
  return { maxTokens, usableBudget }
}

/** 只含协议字段的思考请求体片段（绝不包含内部 maxTokens 字段）。 */
export type ThinkingRequestFields = {
  thinking: { type: 'enabled' | 'disabled'; budget_tokens?: number }
  output_config?: { effort: ThinkingEffort }
}

export type ThinkingFields = {
  /** 可直接展开进 CreateMessageRequest 的协议字段（thinking + 可选 output_config） */
  fields: ThinkingRequestFields
  /** 计算后的请求 max_tokens（调用方显式设置 max_tokens，不得展开 fields 之外的字段） */
  maxTokens: number
}

/**
 * 思考请求字段：
 * - 开关关闭：仅 thinking disabled（不带 output_config / budget_tokens），max_tokens 保持基线
 *   （显式 maxTokens 或默认 8192；不因思考预算抬高输出上限）；
 * - 开关开启：thinking enabled；合法 thinkingEffort 带 output_config.effort（Anthropic 标准字段，
 *   Magpie 在 deepseek host 识别）；合法且可满足的 thinkingBudgetTokens 带 thinking.budget_tokens；
 *   两者独立共存，无配置时保持原行为。
 */
export const buildThinkingFields = (
  thinking: boolean,
  effort?: ThinkingEffort | null,
  budgetTokens?: number | null,
  requestMaxTokens?: number
): ThinkingFields => {
  if (!thinking) {
    return {
      fields: { thinking: { type: 'disabled' } },
      maxTokens: typeof requestMaxTokens === 'number' && requestMaxTokens > 0 ? requestMaxTokens : BASE_MAX_TOKENS,
    }
  }
  const { maxTokens, usableBudget } = resolveThinkingBudget(budgetTokens, requestMaxTokens)
  const thinkingField: { type: 'enabled'; budget_tokens?: number } = { type: 'enabled' }
  if (usableBudget !== null) {
    thinkingField.budget_tokens = usableBudget
  }
  const fields: ThinkingRequestFields = { thinking: thinkingField }
  if (isThinkingEffort(effort)) {
    fields.output_config = { effort }
  }
  return { fields, maxTokens }
}

/** 构造请求 temperature 字段：仅配置了 0..1 数值时携带（0 为合法显式值）。 */
export const buildTemperatureField = (temperature: number | null | undefined): { temperature?: number } =>
  typeof temperature === 'number' && Number.isFinite(temperature) && temperature >= 0 && temperature <= 1
    ? { temperature }
    : {}


/** 估算一段文本的 token 数（空串为 0） */
export const estimateTextTokens = (text: string): number =>
  text ? Math.ceil(text.length / CHARS_PER_TOKEN) : 0

/** 单条消息内容的字符数（对象块近似用 JSON 长度；图片按固定 token 计，不按 base64 字符数） */
const IMAGE_FIXED_TOKENS = 1600
/** 图片 block 在 token 估算里的等效字符数（CHARS_PER_TOKEN * IMAGE_FIXED_TOKENS） */
const IMAGE_EQUIV_CHARS = IMAGE_FIXED_TOKENS * CHARS_PER_TOKEN

const blockChars = (block: unknown): number => {
  if (block && typeof block === 'object') {
    const record = block as { type?: unknown }
    if (record.type === 'image') {
      // 图片按固定小 token 计，避免 base64 撑爆预算
      return IMAGE_EQUIV_CHARS
    }
    if (record.type === 'tool_result') {
      const content = (record as { content?: unknown }).content
      if (typeof content === 'string') {
        return content.length + 32
      }
      if (Array.isArray(content)) {
        let sum = 32
        for (const part of content) {
          if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'image') {
            sum += IMAGE_EQUIV_CHARS
          } else if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text') {
            sum += String((part as { text?: unknown }).text ?? '').length + 16
          } else {
            try {
              sum += JSON.stringify(part).length
            } catch {
              // ignore
            }
          }
        }
        return sum
      }
    }
  }
  try {
    return JSON.stringify(block).length
  } catch {
    return 0
  }
}

/** 单条消息内容的字符数（对象块近似用 JSON 长度） */
const messageChars = (message: MessageParam): number => {
  const { content } = message
  if (typeof content === 'string') {
    return content.length
  }
  let sum = 0
  for (const block of content) {
    sum += blockChars(block)
  }
  return sum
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

/** 从带 tool_result 的 user 消息中提取纯文本部分（保留 image 块；无文本返回 null） */
const textOnlyUserMessage = (message: MessageParam): MessageParam | null => {
  if (message.role !== 'user') {
    return null
  }
  if (typeof message.content === 'string') {
    return message.content ? message : null
  }
  const parts = message.content.filter((block) => block.type === 'text' || block.type === 'image')
  if (parts.length === 0) {
    return null
  }
  if (parts.length === 1 && parts[0]?.type === 'text') {
    return { role: 'user', content: parts[0].text }
  }
  return { role: 'user', content: parts }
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
  /** 多模态 tool_result 内的子块下标（-1 表示块本身/字符串） */
  partIndex: number
  length: number
}

const toolResultText = (content: unknown): string => {
  if (typeof content === 'string') {
    return content
  }
  if (Array.isArray(content)) {
    let text = ''
    for (const part of content) {
      if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text') {
        text += String((part as { text?: unknown }).text ?? '')
      }
    }
    return text
  }
  return ''
}

const truncateToolResultContent = (
  content: unknown,
  nextLimit: number
): { content: unknown; changed: boolean } => {
  if (typeof content === 'string') {
    const next = truncateText(content, nextLimit)
    return { content: next, changed: next.length < content.length }
  }
  if (Array.isArray(content)) {
    let changed = false
    const next = content.map((part) => {
      if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text') {
        const text = String((part as { text?: unknown }).text ?? '')
        const cut = truncateText(text, nextLimit)
        if (cut.length < text.length) {
          changed = true
          return { ...(part as Record<string, unknown>), text: cut }
        }
      }
      return part
    })
    return { content: next, changed }
  }
  return { content, changed: false }
}

/**
 * 单轮超过预算时的兜底：只截断最长文本项（含 tool_result 正文/多模态 text 子块），
 * 保持消息结构与 tool_use/tool_result 配对不变（image 块按固定 token 计不截断），尽量保留最多必要内容。
 */
const shrinkRoundText = (
  round: MessageParam[],
  budgetChars: number,
  fixedChars: number
): MessageParam[] => {
  const result: MessageParam[] = round.map((message) =>
    typeof message.content === 'string'
      ? { ...message }
      : ({
          ...message,
          content: message.content.map((block) => {
            if (block.type !== 'tool_result' || typeof block.content === 'string') {
              return { ...block }
            }
            return { ...block, content: block.content.map((part) => ({ ...part })) }
          }),
        } as MessageParam)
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
          longest = { messageIndex, blockIndex: -1, partIndex: -1, length: message.content.length }
        }
        return
      }
      message.content.forEach((block, blockIndex) => {
        if (block.type === 'text') {
          if (block.text.length > (longest?.length ?? MIN_TRUNCATED_CHARS)) {
            longest = { messageIndex, blockIndex, partIndex: -1, length: block.text.length }
          }
          return
        }
        if (block.type === 'tool_result') {
          const text = toolResultText(block.content)
          if (text.length > (longest?.length ?? MIN_TRUNCATED_CHARS)) {
            longest = { messageIndex, blockIndex, partIndex: -1, length: text.length }
          }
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
    if (block.type === 'text') {
      const next = truncateText(block.text, nextLimit)
      if (next.length >= block.text.length) {
        break
      }
      message.content[slot.blockIndex] = { ...block, text: next }
    } else {
      const cut = truncateToolResultContent(block.content, nextLimit)
      if (!cut.changed) {
        break
      }
      message.content[slot.blockIndex] = { ...block, content: cut.content as typeof block.content }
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
  // 非 tool_result user 消息；若最后一条是「tool_result + 当前提问文本」合并块
  // （P2-新H：上一轮 assistant 以 tool_use 结尾时），去掉 tool_result 块只保留文本提问
  // （独立 user 合法，且不丢当前提问）；纯 tool_result 才退回本轮开头 user。
  let fallback: MessageParam = lastMessage
  if (isToolResultMessage(lastMessage)) {
    const textOnly = textOnlyUserMessage(lastMessage)
    if (textOnly) {
      fallback = textOnly
    } else if (lastRound[0] && lastRound[0].role === 'user' && !isToolResultMessage(lastRound[0])) {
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
