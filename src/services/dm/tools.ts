/**
 * 联系人 / 消息 WebMCP 工具面（contacts_ 与 dm_，change chat-contacts-e2ee-messaging）：
 * - AI 工具循环可调用（经统一注册表 executeTool）；小程序 iframe 一律 FORBIDDEN
 *   （source='contacts' 或 'dm'，不在 html_ 与自身 app_ 白名单内）；
 * - 返回 JSON 字符串，由 registry 统一裁剪到 ≤8KB；
 * - 不返回私钥/密码/API Key（contacts_my_card 只含公钥/指纹/二维码 payload）。
 */
import { registerTool, WebMcpToolError, type WebMcpTool } from '../webmcp/registry.js'
import type { ToolExecContext } from '../webmcp/context.js'
import {
  addContact,
  getContact,
  getOwnContactCard,
  listContacts,
  removeContact,
  parseContactQr,
  encodeContactQr,
} from './contacts.js'
import {
  deleteMessage,
  editMessage,
  getMessageStatus,
  getMessages,
  getUnreadTotal,
  initDmService,
  listThreadSummaries,
  markThreadRead,
  recallMessage,
  retryMessage,
  sendMiniAppMessage,
  sendTextMessage,
  type DmSendResult,
} from './service.js'
import { DmError } from './errors.js'
import type { DmContact, DmMessage } from './types.js'
import { MAX_HTML_APP_BYTES } from '../miniapp/runtime.js'
import { getUnlockedE2eeKeys } from '../e2ee/keySession.js'
import { getDmOwnAccountId } from './service.js'

const json = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? 'null'
  } catch {
    return JSON.stringify({ error: 'RESULT_NOT_SERIALIZABLE' })
  }
}

const requireString = (args: Record<string, unknown>, field: string, maxLength = 256): string => {
  const value = args[field]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new WebMcpToolError('E_VALIDATION', `${field} 必须是非空字符串`)
  }
  const trimmed = value.trim()
  if (trimmed.length > maxLength) {
    throw new WebMcpToolError('E_VALIDATION', `${field} 过长（上限 ${maxLength}）`)
  }
  return trimmed
}

const optionalString = (args: Record<string, unknown>, field: string): string | undefined => {
  const value = args[field]
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== 'string') {
    throw new WebMcpToolError('E_VALIDATION', `${field} 必须是字符串`)
  }
  return value
}

const clampLimit = (args: Record<string, unknown>, fallback = 20): number => {
  const raw = args.limit
  if (raw === undefined || raw === null) {
    return fallback
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new WebMcpToolError('E_VALIDATION', 'limit 必须是数字')
  }
  const n = Math.floor(raw)
  if (n < 1) {
    return 1
  }
  if (n > 50) {
    return 50
  }
  return n
}

const wrapError = (error: unknown): never => {
  if (error instanceof WebMcpToolError) {
    throw error
  }
  if (error instanceof DmError) {
    throw new WebMcpToolError(error.code, error.message || error.code, error.details)
  }
  if (error instanceof Error) {
    const code =
      'code' in error && typeof (error as { code?: unknown }).code === 'string'
        ? String((error as { code?: unknown }).code)
        : 'TOOL_ERROR'
    throw new WebMcpToolError(code, error.message || code)
  }
  throw new WebMcpToolError('TOOL_ERROR', '操作失败，请重试')
}

const contactSummary = (contact: DmContact) => ({
  accountId: contact.accountId,
  username: contact.username,
  displayName: contact.displayName,
  keyFingerprint: contact.keyFingerprint,
  ...(contact.remark ? { remark: contact.remark } : {}),
  createdAt: contact.createdAt,
})

const contactFull = (contact: DmContact) => ({
  accountId: contact.accountId,
  username: contact.username,
  displayName: contact.displayName,
  publicKeyEnc: contact.publicKeyEnc,
  publicKeySign: contact.publicKeySign,
  keyFingerprint: contact.keyFingerprint,
  ...(contact.remark ? { remark: contact.remark } : {}),
  createdAt: contact.createdAt,
  updatedAt: contact.updatedAt,
})

/** P1-4：未解锁时禁止通过工具读取明文正文（dm_get_messages/dm_get_status） */
const requireUnlockedForRead = (): void => {
  const ownAccountId = getDmOwnAccountId()
  const keys = getUnlockedE2eeKeys()
  if (!keys || !ownAccountId || keys.accountId !== ownAccountId) {
    throw new WebMcpToolError('E2EE_LOCKED', '端到端加密未解锁，请先输入交易密码解锁后查看消息内容')
  }
}

const isUnlockedForCurrentAccount = (): boolean => {
  const ownAccountId = getDmOwnAccountId()
  const keys = getUnlockedE2eeKeys()
  return Boolean(keys && ownAccountId && keys.accountId === ownAccountId)
}

const messagePayload = (message: DmMessage) => ({
  id: message.id,
  direction: message.direction,
  state: message.state,
  type: message.type,
  ...(message.text !== undefined ? { text: message.text } : {}),
  ...(message.miniapp
    ? {
        miniapp: {
          name: message.miniapp.name,
          ...(message.miniapp.description ? { description: message.miniapp.description } : {}),
          ...(message.miniapp.appId ? { appId: message.miniapp.appId } : {}),
        },
      }
    : {}),
  createdAt: message.createdAt,
  updatedAt: message.updatedAt,
  ...(message.failedReason ? { failedReason: message.failedReason } : {}),
})

const sendResultPayload = (result: DmSendResult) => {
  const reason = result.reason
  const failedReason = result.message.failedReason
  const failed = result.ok !== true && result.message.state === 'failed'
  // P2-7：已投递但未收 ack（state=sending）时 ok:true + pendingAck:true（与工具描述一致），
  // 不是失败，避免 AI 误判为失败去 retryMessage（会命中 E_STATE）。
  const pendingAck = result.ok !== true && result.message.state === 'sending'
  // P2-新B：消息状态已确定（sent/read/deleted/recalled）但仍有未送达续写日志（部分成功）→
  // ok:true + pendingDelivery:true + reason:'WAITING_DELIVERY'；不是失败（可稍后再 retry/flush）。
  const pendingDelivery = result.pendingDelivery === true
  const ok = failed ? false : result.ok === true || pendingAck || pendingDelivery
  return {
    ok,
    message: {
      id: result.message.id,
      state: result.message.state,
      ...(failedReason ? { failedReason } : {}),
    },
    ...(reason ? { reason } : {}),
    ...(pendingAck ? { pendingAck: true } : {}),
    ...(pendingDelivery ? { pendingDelivery: true } : {}),
    // 仅真正 failed 时给出错误码；在线已投递但尚未收到 ack（state=sending, reason=WAITING_ACK）
    // 不是错误（对端在线，回执可稍后到达或 8s 后转 failed/NO_ACK）。
    ...(failed
      ? {
          error:
            failedReason === 'OFFLINE'
              ? 'DM_OFFLINE'
              : failedReason === 'DROPPED'
                ? 'DM_DROPPED'
                : failedReason === 'NO_ACK'
                  ? 'DM_NO_ACK'
                  : (failedReason ?? 'DM_SEND_FAILED'),
        }
      : {}),
  }
}

const okMessagePayload = (result: { ok: boolean; message: DmMessage }) => ({
  ok: result.ok,
  message: messagePayload(result.message),
})

/** 构造 contacts_* / dm_* 工具清单（注册前可单测）；execute 统一返回 JSON 字符串。 */
export const createDmTools = (): WebMcpTool[] => {
  const tools: WebMcpTool[] = [
    // ---------------------------------------------------------------------
    // contacts_*（5）
    // ---------------------------------------------------------------------
    {
      name: 'contacts_list',
      source: 'contacts',
      description:
        '列出本地联系人（IndexedDB fde2e-dm:<ownerAccountId>.contacts；服务端不存联系人关系）。返回 {items:[{accountId,username,displayName,keyFingerprint,remark?,createdAt}],total}。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: async () => {
        try {
          const contacts = await listContacts()
          return {
            items: contacts.map(contactSummary),
            total: contacts.length,
          }
        } catch (error) {
          return wrapError(error)
        }
      },
    },
    {
      name: 'contacts_get',
      source: 'contacts',
      description:
        '读取单个联系人完整信息（含公钥 publicKeyEnc/publicKeySign/keyFingerprint）。参数 accountId。不存在返回 NOT_FOUND。',
      inputSchema: {
        type: 'object',
        properties: { accountId: { type: 'string', minLength: 1, maxLength: 128 } },
        required: ['accountId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        try {
          const accountId = requireString(args, 'accountId', 128)
          const contact = await getContact(accountId)
          if (!contact) {
            throw new WebMcpToolError('NOT_FOUND', '联系人不存在')
          }
          return contactFull(contact)
        } catch (error) {
          return wrapError(error)
        }
      },
    },
    {
      name: 'contacts_add',
      source: 'contacts',
      description:
        '添加/更新联系人：通过 qr（身份二维码载荷字符串或对象 {v:1,kind:"fde2e-contact",accountId,username,publicKeyEnc,publicKeySign,keyFingerprint}，本地校验指纹），或 accountId / username（走 /api/chat/trade/lookup + GET /api/chat/message-keys/{accountId} 取对端抗量子公钥）。至少提供其一。对方未注册消息公钥返回 KEY_NOT_REGISTERED；未找到用户返回 NOT_FOUND。返回 {ok:true, contact}。',
      inputSchema: {
        type: 'object',
        properties: {
          accountId: { type: 'string', minLength: 1, maxLength: 128 },
          username: { type: 'string', minLength: 1, maxLength: 128 },
          qr: { type: ['string', 'object'] },
          remark: { type: 'string', maxLength: 64 },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      execute: async (args) => {
        try {
          const accountId = optionalString(args, 'accountId')
          const username = optionalString(args, 'username')
          const qr = args.qr
          if (!accountId && !username && qr === undefined) {
            throw new WebMcpToolError('E_VALIDATION', '需要提供 accountId、username 或 qr 之一')
          }
          if (qr !== undefined && typeof qr !== 'string' && (qr === null || typeof qr !== 'object' || Array.isArray(qr))) {
            throw new WebMcpToolError('E_VALIDATION', 'qr 必须是字符串或对象')
          }
          const contact = await addContact({
            ...(accountId ? { accountId } : {}),
            ...(username ? { username } : {}),
            ...(qr !== undefined ? { qr: qr as string | Record<string, unknown> } : {}),
            ...(optionalString(args, 'remark') !== undefined ? { remark: optionalString(args, 'remark') as string } : {}),
          })
          return { ok: true, contact: contactFull(contact) }
        } catch (error) {
          return wrapError(error)
        }
      },
    },
    {
      name: 'contacts_remove',
      source: 'contacts',
      description: '删除本地联系人及其线程/消息/日志（仅本地数据；幂等）。参数 accountId。返回 {ok:true}。',
      inputSchema: {
        type: 'object',
        properties: { accountId: { type: 'string', minLength: 1, maxLength: 128 } },
        required: ['accountId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      execute: async (args) => {
        try {
          const accountId = requireString(args, 'accountId', 128)
          return await removeContact(accountId)
        } catch (error) {
          return wrapError(error)
        }
      },
    },
    {
      name: 'contacts_my_card',
      source: 'contacts',
      description:
        '读取本人身份名片/二维码载荷（payload 为 v1 fde2e-contact 紧凑 JSON，含 accountId、username、displayName?、publicKeyEnc、publicKeySign、keyFingerprint；结果不含私钥/密码）。未解锁/未注册返回 registered:false + hint。返回 {accountId, username, displayName?, keyFingerprint?, payload?, registered, hint?}。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: async () => {
        try {
          await initDmService()
          return await getOwnContactCard()
        } catch (error) {
          return wrapError(error)
        }
      },
    },
    // ---------------------------------------------------------------------
    // dm_*（10）
    // ---------------------------------------------------------------------
    {
      name: 'dm_list_threads',
      source: 'dm',
      description:
        '列出消息线程（最近消息时间倒序）。返回 {items:[{accountId,username,displayName,lastMessageAt,lastPreview?,unread}],total,unreadTotal}。未解锁时 lastPreview 省略（不返回明文预览）。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: async () => {
        try {
          await initDmService()
          const unlocked = isUnlockedForCurrentAccount()
          const items = (await listThreadSummaries()).map((item) => {
            if (unlocked || item.lastPreview === undefined) {
              return item
            }
            const { lastPreview: _preview, ...rest } = item
            void _preview
            return rest
          })
          const unreadTotal = await getUnreadTotal()
          return { items, total: items.length, unreadTotal }
        } catch (error) {
          return wrapError(error)
        }
      },
    },
    {
      name: 'dm_get_messages',
      source: 'dm',
      description:
        '读取某个联系人的最近消息（createdAt 升序最后 N 条；limit 1..50 默认 20）。需先解锁交易密码（未解锁返回 E2EE_LOCKED，不返回明文）。返回 {items:[{id,direction,state,type,text?,miniapp?:{name,description?,appId?},createdAt,updatedAt,failedReason?}],total,contactId}。文本过长由注册表截断到 8KB。',
      inputSchema: {
        type: 'object',
        properties: {
          contactId: { type: 'string', minLength: 1, maxLength: 128 },
          limit: { type: 'integer', minimum: 1, maximum: 50 },
        },
        required: ['contactId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        try {
          await initDmService()
          requireUnlockedForRead()
          const contactId = requireString(args, 'contactId', 128)
          const limit = clampLimit(args, 20)
          const all = await getMessages(contactId)
          const items = all.slice(-limit).map(messagePayload)
          return { items, total: all.length, contactId }
        } catch (error) {
          return wrapError(error)
        }
      },
    },
    {
      name: 'dm_send_message',
      source: 'dm',
      description:
        '向已添加的联系人发送端到端加密文本消息（DM 信封 fde2e-dm-v1 + 日志锚点 + 临时中继）。参数 contactId、text（1..4096 字符）。需先解锁交易密码（未解锁返回 E2EE_LOCKED，并打开解锁对话框）；未加好友返回 CONTACT_NOT_FOUND。对方在线返回 {ok:true,message:{id,state},pendingAck?}（已投递但 8 秒内未回 ack 时 state=sending + pendingAck:true，稍后自动变 sent/read 或 failed NO_ACK）；离线/丢弃返回 {ok:false,error:"DM_OFFLINE"|"DM_DROPPED",message:{id,state:"failed",failedReason}}（本地保留，可 dm_retry_message 重试）。',
      inputSchema: {
        type: 'object',
        properties: {
          contactId: { type: 'string', minLength: 1, maxLength: 128 },
          text: { type: 'string', minLength: 1, maxLength: 4096 },
        },
        required: ['contactId', 'text'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      execute: async (args) => {
        try {
          await initDmService()
          const contactId = requireString(args, 'contactId', 128)
          const text = args.text
          if (typeof text !== 'string' || text.length === 0) {
            throw new WebMcpToolError('E_VALIDATION', 'text 必须是非空字符串')
          }
          if (text.length > 4096) {
            throw new WebMcpToolError('E_VALIDATION', 'text 过长（上限 4096 字符）')
          }
          const result = await sendTextMessage(contactId, text)
          return sendResultPayload(result)
        } catch (error) {
          return wrapError(error)
        }
      },
    },
    {
      name: 'dm_send_miniapp',
      source: 'dm',
      description:
        `向已添加的联系人发送本地小程序（类型 miniapp，payload 含 name/description/html；HTML ≤4MB）。参数 contactId、appId（本地小程序记录 id，可先用 miniapp_list 查询）。未解锁返回 E2EE_LOCKED；本地无该小程序返回 MINIAPP_NOT_FOUND；HTML 超 4MB 或消息帧超中继上限返回 DM_FRAME_TOO_LARGE。返回同 dm_send_message（{ok,message:{id,state,failedReason?},reason?}）。`,
      inputSchema: {
        type: 'object',
        properties: {
          contactId: { type: 'string', minLength: 1, maxLength: 128 },
          appId: { type: 'string', minLength: 1, maxLength: 128 },
        },
        required: ['contactId', 'appId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      execute: async (args) => {
        try {
          await initDmService()
          const contactId = requireString(args, 'contactId', 128)
          const appId = requireString(args, 'appId', 128)
          const result = await sendMiniAppMessage(contactId, appId)
          return sendResultPayload(result)
        } catch (error) {
          return wrapError(error)
        }
      },
    },
    {
      name: 'dm_mark_read',
      source: 'dm',
      description:
        '标记某个联系人的线程已读（unread=0），并对该线程未回执的来信追加签名的 read 日志并回 dm.read 帧。参数 contactId。返回 {ok,count}（count=本次追加已读日志的消息数）。',
      inputSchema: {
        type: 'object',
        properties: { contactId: { type: 'string', minLength: 1, maxLength: 128 } },
        required: ['contactId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      execute: async (args) => {
        try {
          await initDmService()
          const contactId = requireString(args, 'contactId', 128)
          return await markThreadRead(contactId)
        } catch (error) {
          return wrapError(error)
        }
      },
    },
    {
      name: 'dm_edit_message',
      source: 'dm',
      description:
        '编辑本人发出的文本消息（新密文信封写入 edit 日志并通知对端；仅 out 消息，已删除/撤回/失败状态返回 E_STATE/E_FORBIDDEN）。参数 messageId、text（1..4096 字符）。返回 {ok,message}。',
      inputSchema: {
        type: 'object',
        properties: {
          messageId: { type: 'string', minLength: 1, maxLength: 200 },
          text: { type: 'string', minLength: 1, maxLength: 4096 },
        },
        required: ['messageId', 'text'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      execute: async (args) => {
        try {
          const messageId = requireString(args, 'messageId', 200)
          const text = args.text
          if (typeof text !== 'string' || text.length === 0) {
            throw new WebMcpToolError('E_VALIDATION', 'text 必须是非空字符串')
          }
          if (text.length > 4096) {
            throw new WebMcpToolError('E_VALIDATION', 'text 过长（上限 4096 字符）')
          }
          return okMessagePayload(await editMessage(messageId, text))
        } catch (error) {
          return wrapError(error)
        }
      },
    },
    {
      name: 'dm_delete_message',
      source: 'dm',
      description:
        '删除本人发出的消息（本地清空正文保留占位，追加签名 delete 日志并通知对端；仅 out 消息）。参数 messageId。返回 {ok,message}。',
      inputSchema: {
        type: 'object',
        properties: { messageId: { type: 'string', minLength: 1, maxLength: 200 } },
        required: ['messageId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      execute: async (args) => {
        try {
          const messageId = requireString(args, 'messageId', 200)
          return okMessagePayload(await deleteMessage(messageId))
        } catch (error) {
          return wrapError(error)
        }
      },
    },
    {
      name: 'dm_recall_message',
      source: 'dm',
      description:
        '撤回本人发出的消息（本地清空正文保留占位，追加签名 recall 日志并通知对端；仅 out 消息）。参数 messageId。返回 {ok,message}。',
      inputSchema: {
        type: 'object',
        properties: { messageId: { type: 'string', minLength: 1, maxLength: 200 } },
        required: ['messageId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      execute: async (args) => {
        try {
          const messageId = requireString(args, 'messageId', 200)
          return okMessagePayload(await recallMessage(messageId))
        } catch (error) {
          return wrapError(error)
        }
      },
    },
    {
      name: 'dm_retry_message',
      source: 'dm',
      description:
        '重试发送失败的本人消息（同一 messageId/锚点 + 所有未送达的后续日志经临时中继重发）；也用于已 sent/read 但存在未送达状态日志（离线时编辑/删除/撤回/已读回执）的消息补发。参数 messageId。仅 out 消息可重试（否则 E_FORBIDDEN）；无失败且无未送达日志时 E_STATE。返回同 dm_send_message（{ok,message:{id,state,failedReason?},reason?,pendingAck?,pendingDelivery?}）；消息状态已确定但仍存在未送达状态日志时 ok:true + pendingDelivery:true + reason:"WAITING_DELIVERY"（稍后再重试/自动 flush 即可）。',
      inputSchema: {
        type: 'object',
        properties: { messageId: { type: 'string', minLength: 1, maxLength: 200 } },
        required: ['messageId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      execute: async (args) => {
        try {
          const messageId = requireString(args, 'messageId', 200)
          return sendResultPayload(await retryMessage(messageId))
        } catch (error) {
          return wrapError(error)
        }
      },
    },
    {
      name: 'dm_get_status',
      source: 'dm',
      description:
        '读取一条消息的状态与签名日志链摘要（含本地链复验结果）。参数 messageId。返回 {message, logs:[{seq,type,signerAccountId,delivered?,hash}], chainValid, chainError?}。',
      inputSchema: {
        type: 'object',
        properties: { messageId: { type: 'string', minLength: 1, maxLength: 200 } },
        required: ['messageId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        try {
          await initDmService()
          requireUnlockedForRead()
          const messageId = requireString(args, 'messageId', 200)
          const status = await getMessageStatus(messageId)
          return {
            message: messagePayload(status.message),
            logs: status.logs,
            chainValid: status.chainValid,
            ...(status.chainError ? { chainError: status.chainError } : {}),
          }
        } catch (error) {
          return wrapError(error)
        }
      },
    },
  ]
  return tools.map((tool) => ({
    ...tool,
    execute: async (args: Record<string, unknown>, ctx: ToolExecContext) => {
      void ctx
      return json(await tool.execute(args, ctx))
    },
  }))
}

let registered = false

/** 注册全部 contacts_* / dm_* 工具到 WebMCP 注册表（幂等）。 */
export const registerDmTools = (): void => {
  if (registered) {
    return
  }
  registered = true
  for (const tool of createDmTools()) {
    registerTool(tool)
  }
}

/** 供测试/UI 查看工具名清单 */
export const CONTACTS_TOOL_NAMES = [
  'contacts_list',
  'contacts_get',
  'contacts_add',
  'contacts_remove',
  'contacts_my_card',
] as const

export const DM_TOOL_NAMES = [
  'dm_list_threads',
  'dm_get_messages',
  'dm_send_message',
  'dm_send_miniapp',
  'dm_mark_read',
  'dm_edit_message',
  'dm_delete_message',
  'dm_recall_message',
  'dm_retry_message',
  'dm_get_status',
] as const

export type ContactsToolName = (typeof CONTACTS_TOOL_NAMES)[number]
export type DmToolName = (typeof DM_TOOL_NAMES)[number]

export { MAX_HTML_APP_BYTES, parseContactQr, encodeContactQr }
