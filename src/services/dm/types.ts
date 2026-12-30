/**
 * DM / 联系人数据模型（零存储通讯 v1 契约 §4）。
 * 仅本地 IndexedDB `fde2e-dm:<ownerAccountId>`（v1，按登录账号分库）存储；服务端不存联系人关系、公钥目录与消息正文。
 *
 * 每个联系人保存本次配对生成的公钥（kemPub/signPub）与由交易密码 KEK 包裹的私钥
 * （wrappedKemSecretKey/wrappedSignSecretKey，AES-256-GCM，PBKDF2 600k）。删除联系人即删私钥；
 * 重新加好友会重新随机生成新密钥对。
 */
import type { Envelope, DmLogRecord, DmLogType } from '../e2ee/index.js'

export type DmContact = {
  accountId: string
  username: string
  displayName: string
  /** 本次配对的对端 ML-KEM-768 公钥（base64url） */
  kemPub: string
  /** 本次配对的对端 ML-DSA-65 公钥（base64url） */
  signPub: string
  /** 公钥指纹（base64url(sha3_256(kemPub||signPub)[:16])） */
  keyFingerprint: string
  /** 本端本次配对的公钥（用于校验解包私钥与签名方解析；对端公钥见 kemPub/signPub） */
  ownKemPub: string
  ownSignPub: string
  /** 本端本次配对私钥（交易密码 KEK 包裹的 AES-256-GCM 密文 base64url） */
  wrappedKemSecretKey: string
  wrappedSignSecretKey: string
  /** 握手 nonce（用于 SAS 核对与握手消息绑定） */
  handshakeNonce?: string
  /** SAS 短校验码（双方一致，供用户比对） */
  sas?: string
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

// ---------------------------------------------------------------------------
// 握手（contract.hello / contact.accept / contact.reject）
// ---------------------------------------------------------------------------

export type ContactHelloFrame = {
  type: 'contact.hello'
  from: { accountId: string; username: string; displayName: string }
  kemPub: string
  signPub: string
  ts: number
  nonce: string
  sig: string
}

export type ContactAcceptFrame = {
  type: 'contact.accept'
  from?: { accountId?: string; username?: string; displayName?: string }
  kemPub: string
  signPub: string
  kemCt: string
  nonce: string
  toAccountId: string
  sig: string
}

export type ContactRejectFrame = {
  type: 'contact.reject'
  from: { accountId: string; username?: string; displayName?: string }
  nonce: string
  toAccountId?: string
  sig: string
}

/**
 * 握手进行中的本地记录（按对端 accountId 索引）：
 * - A 侧临时私钥（localKem/localSign）与联系人私钥一样用交易密码 KEK 包裹（AES-256-GCM），不落明文；
 * - 发起/接受握手均需解锁 KEK；超时/拒绝/失败/取消即清理记录；
 * - pendingAccept：A 侧锁定态收到的 contact.accept 帧暂存于此，解锁后重放（不静默吞掉）。
 */
export type DmHandshakeRecord = {
  /** 对端 accountId */
  accountId: string
  username: string
  displayName: string
  direction: 'out' | 'in'
  status: 'pending' | 'accepted'
  nonce: string
  /** A 侧：本端临时密钥对（ML-KEM/ML-DSA）公钥；私钥由交易密码 KEK 包裹 */
  wrappedLocalKemSecretKey: string
  wrappedLocalSignSecretKey: string
  localKemPub: string
  localSignPub: string
  /** A 侧：对端（B）的 hello 中的临时公钥 */
  peerKemPub: string
  peerSignPub: string
  /** B 侧：收到的 A hello（待用户处理） */
  helloFrom?: ContactHelloFrame
  /** A 侧：锁定态收到的 contact.accept，解锁后重放 */
  pendingAccept?: ContactAcceptFrame
  /** B 侧：A 侧 hello 的签名已校验后的信息 */
  ts: number
  createdAt: number
  updatedAt: number
}

export type ContactQrPayload = {
  kind: 'fde2e-contact-link'
  username: string
}

export type DmLogSummary = {
  seq: number
  type: DmLogType
  signerAccountId: string
  delivered?: boolean
  hash: string
}
