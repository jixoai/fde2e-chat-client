/**
 * 消息 UI 展示辅助：联系人显示名/首字、时间格式、状态与失败原因文案、错误码归一。
 */
import { translate } from '../../i18n/index.js'
import type { DmContact, DmMessageState } from '../../services/dm/index.js'

export const CONTACT_EMPTY_INITIAL = '?'

export const contactDisplayName = (
  contact: Pick<DmContact, 'remark' | 'displayName' | 'username' | 'accountId'> & {
    remark?: string
  }
): string => contact.remark?.trim() || contact.displayName?.trim() || contact.username?.trim() || contact.accountId

export const contactInitial = (name: string): string => {
  const trimmed = name.trim()
  if (!trimmed) {
    return CONTACT_EMPTY_INITIAL
  }
  return trimmed.slice(0, 1).toUpperCase()
}

const pad = (value: number): string => String(value).padStart(2, '0')

/** 线程列表时间：今天 HH:mm；今年 MM-DD；更早 YYYY-MM-DD */
export const formatThreadTime = (ms: number, now: number = Date.now()): string => {
  if (!ms || !Number.isFinite(ms)) {
    return ''
  }
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) {
    return ''
  }
  const today = new Date(now)
  if (
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate()
  ) {
    return `${pad(date.getHours())}:${pad(date.getMinutes())}`
  }
  if (date.getFullYear() === today.getFullYear()) {
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 气泡时间 HH:mm */
export const formatMessageTime = (ms: number): string => {
  if (!ms || !Number.isFinite(ms)) {
    return ''
  }
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) {
    return ''
  }
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export const dmStateLabel = (state: DmMessageState): string => {
  switch (state) {
    case 'sending':
      return translate('dmMsgSending')
    case 'sent':
      return translate('dmMsgSent')
    case 'read':
      return translate('dmMsgRead')
    case 'failed':
      return translate('dmMsgFailed')
    case 'deleted':
      return translate('dmMsgDeleted')
    case 'recalled':
      return translate('dmMsgRecalled')
    default:
      return state
  }
}

export const dmFailedReasonText = (reason: string | undefined): string => {
  switch (reason) {
    case 'OFFLINE':
      return translate('dmMsgFailedOffline')
    case 'NO_ACK':
      return translate('dmMsgFailedNoAck')
    case 'DROPPED':
      return translate('dmMsgFailedDropped')
    default:
      return reason ? translate('dmComposerErrorFailed', { message: reason }) : translate('dmMsgFailed')
  }
}

/** 用户可读文案含中文（业务 DmError 均为中文）；纯英文/技术栈文案（IDB、DOMException、Failed to fetch）不得直出 */
const CJK_TEXT_RE = /[\u3400-\u9fff]/

/** 条目错误：E_CONNECT_OFFLINE / CONTACT_REJECTED / NOT_FOUND / E_HANDSHAKE_TIMEOUT 等稳定码 → 可读文案（zh/en 同步） */
export const dmAddErrorText = (error: unknown, fallback: string): string => {
  const code = dmErrorCode(error)
  const message = dmErrorText(error)
  if (code === 'E_CONNECT_OFFLINE') {
    return translate('dmAddErrorOffline')
  }
  if (code === 'CONTACT_REJECTED') {
    return translate('dmAddErrorRejected')
  }
  if (code === 'E_HANDSHAKE_TIMEOUT') {
    return translate('dmAddErrorTimeout')
  }
  if (code === 'E_ALREADY_CONTACT') {
    return translate('dmAddErrorAlreadyContact')
  }
  if (code === 'NOT_FOUND') {
    return translate('dmAddErrorNotFound', { query: fallback })
  }
  if (message.includes('不能添加自己')) {
    return translate('dmAddErrorSelf')
  }
  if (code === 'UNAUTHENTICATED' || message.includes('请先登录')) {
    return translate('dmAddErrorLoginRequired')
  }
  // 兜底：原始浏览器/IndexedDB 英文错误（如 `Failed to execute 'transaction' on 'IDBDatabase'...`）
  // 不直接透出，统一可读文案；业务中文提示（含锁定/校验等）保留原文。
  return CJK_TEXT_RE.test(message) ? message : translate('dmAddErrorFailed')
}

export const dmErrorCode = (error: unknown): string | null => {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : null
  }
  return null
}

export const dmErrorText = (error: unknown): string => {
  if (error instanceof Error && error.message) {
    return error.message
  }
  if (typeof error === 'string' && error) {
    return error
  }
  return dmErrorCode(error) ?? ''
}
