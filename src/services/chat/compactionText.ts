/**
 * 压缩辅助（纯函数）：消息文本投影、token 估算、摘要正文归一化。
 * 放在独立模块供 compaction / contextBuilder 共用（避免循环依赖）。
 */
import { estimateTextTokens } from './context.js'
import type { Message } from './types.js'

export const normalizeSummaryText = (raw: string, maxChars: number): string => {
  let text = raw.trim().replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n')
  if (text.length > maxChars) {
    text = `${text.slice(0, Math.max(1, maxChars - 1))}…`
  }
  return text
}

/** 消息纯文本投影（压缩输入/查询预览/token 估算共用）。 */
export const messagePlainText = (message: Message): string => {
  if (message.role === 'user') {
    if (message.content) {
      return message.content
    }
    const notice = message.notice
    if (!notice) {
      return ''
    }
    const name = notice.name || notice.title || ''
    const desc = notice.description || notice.text || ''
    return `[事件 ${notice.appName || notice.app || 'app'}] ${name}｜${desc}${notice.command ? `\n[指令] ${notice.command}` : ''}`
  }
  return message.blocks
    .flatMap((block) => {
      if (block.type === 'text') {
        return [block.text]
      }
      if (block.type === 'thinking') {
        return [block.thinking]
      }
      if (block.type === 'tool_use') {
        return [`[工具 ${block.name}] ${block.result ?? ''}`]
      }
      if (block.type === 'server_tool_use') {
        return [`[搜索] ${block.input.queries.join(' ')}`]
      }
      if (block.type === 'web_search_tool_result') {
        return [
          block.content
            .map((item) =>
              item.type === 'web_search_result' ? `${item.title} ${item.url}` : item.error_code
            )
            .join('\n'),
        ]
      }
      return []
    })
    .join('\n')
}

/** 估算一条表面消息的 token（2 字符/token 保守估算，与上下文预算同口径）。 */
export const estimateMessageTokens = (message: Message): number => {
  const filesTokens = message.role === 'user' ? message.files.length * 1600 : 0
  return estimateTextTokens(messagePlainText(message)) + filesTokens
}

export const isUserTurnStart = (message: Message): boolean =>
  message.role === 'user' && !message.notice?.hidden
