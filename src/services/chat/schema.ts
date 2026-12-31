/**
 * `chat-demo` IndexedDB 共享 schema（聊天会话/文件 + 零存储本地交易数据）。
 *
 * 零存储通讯 v1：商品/订单/交付/商户口令密钥只存本机 IndexedDB（`chat-demo`），服务端不存。
 * 两个打开方（chat/db.ts 与 trade/tradeDb.ts）共用同一 DB_NAME/DB_VERSION 与幂等 upgrade，
 * 保证谁先打开都会创建全部 object store。
 */
import type { DBSchema } from 'idb'

export const CHAT_DEMO_DB_NAME = 'chat-demo'
/**
 * v13：分块消息/消息索引/压缩摘要（sessionChunks/messageIndex/sessionCompactions）+ 零存储本地交易（products/orders/deliveries/goodsKeys）
 * v14：本地频道身份（channels：key=`${accountId}|${channelId}` 或监听记录）与本地子域路由（hostRoutes：key=`${accountId}|<METHOD> <path>`）
 * v15：启动壳文本草稿（drafts：key=sessionId 或 '__new__'，值 {key,text,updatedAt}，仅文本）
 */
export const CHAT_DEMO_DB_VERSION = 15

export type LocalProductRecord = {
  id: string
  sellerAccountId: string
  sellerUsername: string
  sellerDisplayName: string
  name: string
  description: string
  priceCents: number
  inputSchema: unknown
  status: 'active' | 'unlisted'
  /** 商户口令公钥（ML-KEM-768 base64url；随机生成，私钥见 goodsKeys 包裹保存） */
  kemPub: string
  createdAt: string
  updatedAt: string
}

export type LocalGoodsKeyRecord = {
  /** key = accountId */
  accountId: string
  kemPub: string
  /** 私钥交易密码 KEK 包裹（AES-256-GCM） */
  wrappedKemSecretKey: string
  /** 仅用于指纹/一致性校验（可选） */
  createdAt: number
  updatedAt: number
}

export type LocalOrderRecord = {
  id: string
  productId: string
  productName: string
  sellerAccountId: string
  sellerUsername: string
  sellerDisplayName: string
  buyerAccountId: string
  buyerUsername: string
  buyerDisplayName: string
  priceCents: number
  status: 'pending_payment' | 'paid' | 'delivered' | 'cancelled'
  /** 本机在该订单中的角色 */
  role: 'buyer' | 'seller'
  /** 买家订单临时 ML-KEM 公钥（卖家发货加密用） */
  buyerKemPub?: string
  /** 买家输入密文（卖家解密用） */
  buyerInputCipher?: unknown
  /** 买家订单临时私钥（交易密码 KEK 包裹；买家收到交付后解密用） */
  wrappedBuyerKemSecretKey?: string
  /** 卖家交付密文（买家解密用） */
  deliveryCipher?: unknown
  /** 买家已解密交付（本地缓存） */
  deliveryData?: unknown
  refIntentId?: string
  /** 买家：已确认支付但卖家尚未收到 order.paid（待重发通知，outbox） */
  paidNoticePending?: boolean
  /** 卖家：收到 order.paid 但账本暂不可用核验（fail-closed 保留 pending_payment，待重试/重新核验） */
  paidVerifyPending?: boolean
  /** 卖家：已发货但 order.deliver 尚未送达买家（待重发发货通知，outbox） */
  deliverPending?: boolean
  createdAt: string
  paidAt?: string | null
  deliveredAt?: string | null
  updatedAt: string
}

export type LocalDeliveryRecord = {
  orderId: string
  data: unknown
  receivedAt: number
}

/**
 * 本地频道身份 / 频道监听状态（按账号隔离，key = `${accountId}|${channelId}`）：
 * - 本地频道身份：随机 ML-DSA-65 签名密钥对（signPubKey + wrappedSignSecretKey 存在）；
 * - 非本地频道订阅记录：仅保存本地 allow 白名单与 lastSettingsSeq（无 signPubKey/私钥包裹）；
 * - allow 是**监听者公钥白名单**（本机监听者公钥 = 联系人配对本端公钥 ownSignPub + 本机频道公钥）。
 */
export type LocalChannelRecord = {
  /** 账号内唯一存储键 `${accountId}|${channelId}` */
  key: string
  accountId: string
  /** channelId = base64url(sha3_256(signPubRaw))（无 padding） */
  channelId: string
  /** ML-DSA-65 公钥（base64url；仅本地频道身份记录） */
  signPubKey?: string
  /** 签名私钥（交易密码 KEK AES-256-GCM 包裹；仅本地频道身份记录） */
  wrappedSignSecretKey?: string
  label?: string
  /** 本地持久化的 settings 监听者白名单（null/缺省/空数组=不限制） */
  allow?: string[] | null
  /** 已应用到本地的 settings 帧最大 seq（防重放回滚；单调递增） */
  lastSettingsSeq?: number | null
  createdAt: string
  updatedAt: string
}

export type HostRouteMethod = 'GET' | 'POST' | 'OPTIONS'

/** 本地子域自定义路由（按账号隔离，存储键 key = `${accountId}|<METHOD> <path>`；逻辑键 = "<METHOD> <path>"） */
export type LocalHostRouteRecord = {
  /** 账号内唯一存储键 `${accountId}|<METHOD> <path>`（keyPath key） */
  key: string
  accountId: string
  method: HostRouteMethod
  path: string
  status: number
  headers: Record<string, string>
  /** 静态 JSON 响应体（已校验可序列化且 ≤64KB） */
  body: unknown
  createdAt: string
  updatedAt: string
}

/** 启动壳持久化的文本草稿；key = 会话 id 或新对话固定键 '__new__'。仅文本，不含附件二进制。 */
export type LocalDraftRecord = {
  key: string
  text: string
  updatedAt: number
}

export interface ChatDemoDB extends DBSchema {
  sessions: { key: string; value: unknown }
  sessionSummaries: {
    key: string
    value: unknown
    indexes: { fileIds: string }
  }
  files: { key: string; value: unknown }
  sessionsStaging: { key: string; value: unknown }
  filesStaging: { key: string; value: unknown }
  products: { key: string; value: LocalProductRecord }
  orders: { key: string; value: LocalOrderRecord }
  deliveries: { key: string; value: LocalDeliveryRecord }
  goodsKeys: { key: string; value: LocalGoodsKeyRecord }
  channels: { key: string; value: LocalChannelRecord }
  hostRoutes: { key: string; value: LocalHostRouteRecord }
  drafts: { key: string; value: LocalDraftRecord }
}

/** 幂等建表（供两个 openDB 的 upgrade 共用） */
export const ensureChatDemoSchema = (
  db: {
    objectStoreNames: { contains: (name: string) => boolean }
    createObjectStore: (name: string, options?: { keyPath?: string }) => {
      createIndex: (name: string, keyPath: string | string[], options?: { multiEntry?: boolean }) => unknown
      indexNames?: { contains: (name: string) => boolean }
    }
  },
  _tx?: unknown
): void => {
  for (const name of ['sessions', 'files', 'sessionsStaging', 'filesStaging'] as const) {
    if (!db.objectStoreNames.contains(name)) {
      db.createObjectStore(name, { keyPath: 'id' })
    }
  }
  if (!db.objectStoreNames.contains('sessionSummaries')) {
    const store = db.createObjectStore('sessionSummaries', { keyPath: 'id' })
    store.createIndex('fileIds', 'fileIds', { multiEntry: true })
  } else if (_tx && typeof (_tx as { objectStore?: unknown }).objectStore === 'function') {
    try {
      const tx = _tx as { objectStore: (name: string) => { indexNames: { contains: (n: string) => boolean }; createIndex: (a: string, b: string, c?: unknown) => unknown } }
      const summaries = tx.objectStore('sessionSummaries')
      if (!summaries.indexNames.contains('fileIds')) {
        summaries.createIndex('fileIds', 'fileIds', { multiEntry: true })
      }
    } catch {
      // 最小 IDB mock 无 indexNames：忽略
    }
  }
  if (!db.objectStoreNames.contains('products')) {
    db.createObjectStore('products', { keyPath: 'id' })
  }
  if (!db.objectStoreNames.contains('orders')) {
    db.createObjectStore('orders', { keyPath: 'id' })
  }
  if (!db.objectStoreNames.contains('deliveries')) {
    db.createObjectStore('deliveries', { keyPath: 'orderId' })
  }
  if (!db.objectStoreNames.contains('goodsKeys')) {
    db.createObjectStore('goodsKeys', { keyPath: 'accountId' })
  }
  // 自动压缩分块存储（v13）：键 `${sessionId}\u0000${chunkIndex}` 等，使用 keyPath 'key'
  for (const name of ['sessionChunks', 'messageIndex', 'sessionCompactions'] as const) {
    if (!db.objectStoreNames.contains(name)) {
      db.createObjectStore(name, { keyPath: 'key' })
    }
  }
  // v14：本地频道身份/监听状态（keyPath key = `${accountId}|${channelId}`）与本地子域路由
  // （keyPath key = `${accountId}|<METHOD> <path>`）；均按账号隔离。
  if (!db.objectStoreNames.contains('channels')) {
    db.createObjectStore('channels', { keyPath: 'key' })
  }
  if (!db.objectStoreNames.contains('hostRoutes')) {
    db.createObjectStore('hostRoutes', { keyPath: 'key' })
  }
  // 启动壳文本草稿（v15）：keyPath 'key'（会话 id 或 '__new__'）
  if (!db.objectStoreNames.contains('drafts')) {
    db.createObjectStore('drafts', { keyPath: 'key' })
  }
}
