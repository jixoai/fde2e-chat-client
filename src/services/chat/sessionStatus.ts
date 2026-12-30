import type { TranslationKey } from '../../i18n/index.js'

/**
 * 侧栏会话条目状态点（Owner 2026-12-30）：
 * - 每个会话只渲染一个 6px 状态点（取代原「后台徽标」文本与独立 streamDot）；
 * - 优先级固定为：error > waiting-input > streaming > unread > default；
 *   （error=会话异常；waiting-input=等待用户输入；streaming=AI 正在输出；unread=有未读；default=默认蓝）
 * - 颜色/动画由 SessionItem.module.css 的 data-status 选择器 + 主题令牌实现。
 */
export type SessionStatus = 'default' | 'streaming' | 'unread' | 'error' | 'waiting-input'

export const SESSION_STATUS_PRIORITY: readonly SessionStatus[] = [
  'error',
  'waiting-input',
  'streaming',
  'unread',
  'default',
]

export type SessionStatusFlags = {
  /** 会话异常：AI-API 回复失败（status==='error'）或本地会话读取失败 */
  error?: boolean
  /** 等待用户输入（由 session_request_user_input 工具 / setSessionWaitingInput 设置） */
  waitingInput?: boolean
  /** 该会话正在生成回复（streamingMap） */
  streaming?: boolean
  /** 该会话有未读回复（后台完成且未查看） */
  unread?: boolean
}

/** 按固定优先级把多个来源归约为唯一状态（顺序即优先级，首项命中即返回） */
export const resolveSessionStatus = ({
  error,
  waitingInput,
  streaming,
  unread,
}: SessionStatusFlags): SessionStatus => {
  if (error) {
    return 'error'
  }
  if (waitingInput) {
    return 'waiting-input'
  }
  if (streaming) {
    return 'streaming'
  }
  if (unread) {
    return 'unread'
  }
  return 'default'
}

const SESSION_STATUS_LABEL_KEYS: Record<SessionStatus, TranslationKey> = {
  default: 'sessionStatusDefault',
  streaming: 'sessionStatusStreaming',
  unread: 'sessionStatusUnread',
  error: 'sessionStatusError',
  'waiting-input': 'sessionStatusWaitingInput',
}

/** 状态点 aria-label/title 对应的 i18n key */
export const sessionStatusLabelKey = (status: SessionStatus): TranslationKey =>
  SESSION_STATUS_LABEL_KEYS[status]
