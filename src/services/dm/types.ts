/**
 * DM / 联系人数据模型（change chat-contacts-e2ee-messaging）。
 * 仅本地 IndexedDB `fde2e-dm:<ownerAccountId>`（v1，按登录账号分库）存储；服务端不存联系人关系与消息正文。
 */
import type { Envelope, DmLogRecord, DmLogType } from '../e2ee/index.js'

export type DmContact = {
  accountId: string
  username: string
  displayName: string
  publicKeyEnc: string
  publicKeySign: string
  keyFingerprint: string
  remark?: string
  createdAt: number
  updatedAt: number
}

export type DmThread = {
  /** 联系人 accountId */
  accountId: string
  lastMessageAt: number
  lastPreview?: string
  unread: number
  updatedAt: number
}

export type DmMessageType = 'text' | 'miniapp'

export type DmMessageState =
  | 'sending'
  | 'sent'
  | 'read'
  | 'failed'
  | 'deleted'
  | 'recalled'

export type DmMiniAppAttachment = {
  name: string
  description?: string
  /** 本地小程序库记录 id（接收方自动导入后；发送方为原 appId） */
  appId?: string
}

export type DmMessage = {
  id: string
  /** 联系人 accountId（线程 id） */
  threadId: string
  direction: 'out' | 'in'
  state: DmMessageState
  type: DmMessageType
  text?: string
  miniapp?: DmMiniAppAttachment
  createdAt: number
  updatedAt: number
  failedReason?: string
  envUpdatedAt?: number
  /** 本地发送方保留的信封（重发同一 messageId 时复用；接收方不存） */
  envelope?: Envelope
  /** 本地发送方保留的 miniapp 元数据原始 description */
  senderAccountId?: string
}

export type StoredDmLog = DmLogRecord & {
  /** 主键 `${messageId}:${seq}` */
  key: string
  /** 该记录对应的帧是否已成功投递（relay delivered=true）；false/缺省 = 待重发 */
  delivered?: boolean
  recordedAt?: number
}

export type DmFrameType =
  | 'dm.message'
  | 'dm.ack'
  | 'dm.read'
  | 'dm.edit'
  | 'dm.delete'
  | 'dm.recall'

export const DM_FRAME_TYPES: readonly DmFrameType[] = [
  'dm.message',
  'dm.ack',
  'dm.read',
  'dm.edit',
  'dm.delete',
  'dm.recall',
]

export type DmFrame = {
  v: 1
  type: DmFrameType
  messageId: string
  fromAccountId: string
  toAccountId: string
  createdAt?: string
  envelope?: Envelope
  log?: DmLogRecord
}

export type DmInboxItem = {
  id: string
  fromAccountId: string
  frame: DmFrame
  receivedAt: number
}

export type DmRelayWrapper = {
  seq?: number
  topic?: string
  subid?: string
  from?: string
  createdAt?: string
  data: {
    type: 'dm.relay'
    fromAccountId: string
    toAccountId: string
    frame: DmFrame
  }
}

export type ContactCard = {
  accountId: string
  username: string
  displayName?: string
  publicKeyEnc: string
  publicKeySign: string
  keyFingerprint: string
  createdAt?: number
}

/** 身份二维码载荷（v1 contact card） */
export type ContactQrPayload = {
  v: 1
  kind: 'fde2e-contact'
  accountId: string
  username: string
  displayName?: string
  publicKeyEnc: string
  publicKeySign: string
  keyFingerprint: string
}

export type DmLogSummary = {
  seq: number
  type: DmLogType
  signerAccountId: string
  delivered?: boolean
  hash: string
}
