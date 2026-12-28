import { isTranslationKey, translate } from '../../i18n/index.js'
import type { ApiErrorCondition } from '../api/errors.js'
import { classifyStatus } from '../api/errors.js'
import type { AssistantMessage } from './types.js'

export type Notice = {
  text: string
  /** 模板答复使用正文样式；其余统一为红色错误提示。 */
  presentation?: 'response'
  /** 需要用户处理的问题附带的操作 */
  action?: 'apiKey' | 'topUp' | 'hiveLogin' | 'hiveKey'
}

const getTemplateText = (reply: AssistantMessage) =>
  reply.blocks
    .map((block) => (block.type === 'text' && block.isTemplate ? block.text : ''))
    .join('')

/** Magpie budget cap refusal (402/429/403 gateway_key_limit) message. */
const isMagpieCostLimitMessage = (message: string): boolean =>
  /gateway key .* (has used|estimated cost|total limit)|gateway_key_limit|insufficient (balance|credit)|余额不足/i.test(
    message
  )

/**
 * Magpie 网关在 key 被停用（如余额=0 被 off-key）时返回 401 文案
 * `not an enabled magpie gateway key`；对用户而言是余额不足，不是 API Key 失效。
 */
const isMagpieKeyOffMessage = (message: string): boolean =>
  /not an enabled magpie gateway key|gateway key.*(disabled|turned off|not an enabled)/i.test(
    message
  )

const conditionFromNotice = (condition: ApiErrorCondition) => {
  switch (condition) {
    case 'unauthorized':
      return { text: translate('replyInvalidApiKey'), action: 'hiveKey' as const }
    case 'insufficientBalance':
      return { text: translate('replyInsufficientBalance'), action: 'topUp' as const }
    case 'rateLimited':
      return { text: translate('replyRateLimited') }
    case 'serverBusy':
      return { text: translate('completionServerBusyToast') }
    default:
      return null
  }
}

/** 回复出错或未正常结束时展示的提示 */
export const describeReply = (reply: AssistantMessage): Notice | null => {
  if (reply.status === 'error' && reply.error) {
    const { kind, status, localMessage, message: rawMessage } = reply.error
    // 导入的历史可能来自不同版本；不识别的文案沿用保存时的原文。
    const message =
      localMessage && isTranslationKey(localMessage.key)
        ? translate(localMessage.key, localMessage.params)
        : rawMessage
    if (kind === 'network') {
      return { text: translate('commonNetworkErrorToast') }
    }
    // Magpie 余额/成本上限达到上限时的拒绝（402 或 gateway_key_limit 429/403；
    // SSE error 帧没有 HTTP status，只能按文案判断）
    if (status === 402 || isMagpieCostLimitMessage(message)) {
      return { text: translate('replyInsufficientBalance'), action: 'topUp' }
    }
    // key 被停用（余额=0 off-key）的 401 也在 SSE error 帧里出现，先按余额不足处理
    if (isMagpieKeyOffMessage(message)) {
      return { text: translate('replyInsufficientBalance'), action: 'topUp' }
    }
    const byCondition = conditionFromNotice(classifyStatus(status))
    if (byCondition) {
      return byCondition
    }
    // Magpie returns 401/SSE error with a gateway-key message when the token is gone.
    if (
      (kind === 'stream' || kind === 'http') &&
      /gateway key|api key|unauthorized|invalid api key/i.test(message)
    ) {
      return { text: translate('replyInvalidApiKey'), action: 'hiveKey' }
    }
    return message ? { text: message } : null
  }
  const template = getTemplateText(reply)
  if (reply.status === 'error' && template) {
    return { text: template }
  }
  if (reply.stopReason === 'refusal') {
    return { text: template || translate('replyRefused'), presentation: 'response' }
  }
  if (template) {
    return { text: template, presentation: 'response' }
  }
  return null
}
