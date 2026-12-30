/**
 * 联系人目录与身份二维码（零存储通讯 v1 契约 §4）：
 * - 联系人关系与配对密钥只存本地 IndexedDB（fde2e-dm:<ownerAccountId>.contacts），服务端不存关系/公钥目录；
 * - 身份二维码/名片只含账号链接 `<origin>/#/add?u=<username>`（不含任何公钥）；
 * - 加好友：username/账号链接 → `/api/chat/users?q=` 查账号 → 生成全新随机密钥对 → relay 握手
 *   （contact.hello / contact.accept / contact.reject）→ SAS → 本地 contacts（私钥交易密码 KEK 包裹）；
 * - 删除联系人删密钥；重新加好友换新钥。
 */
import { getHiveToken, useHiveSession } from '../hive.js'
import {
  acceptHandshake,
  addContact as addContactHandshake,
  buildAccountAddLink,
  encodeContactQr as encodeContactLink,
  forgetContactKeys,
  initContactHandshake,
  parseContactLink,
  rejectHandshake,
} from './handshake.js'
import {
  dbDeleteContact,
  dbDeleteLog,
  dbDeleteMessage,
  dbDeleteThread,
  dbGetAllContacts,
  dbGetAllLogs,
  dbGetAllMessages,
  dbGetContact,
  dbGetThread,
} from './dmDb.js'
import { dmPatchState, dmSetError, refreshDmStore, sortContacts } from './store.js'
import type { ContactQrPayload, DmContact } from './types.js'
import { DmError } from './errors.js'
import { validateKeyPair } from '../e2ee/keys.js'

export type OwnContactCard = {
  accountId: string | null
  username: string | null
  displayName?: string
  /** 账号链接（二维码内容 `<origin>/#/add?u=<username>`，不含公钥） */
  link: string
  /** 与 link 同内容（兼容旧字段名） */
  payload: string
  registered: boolean
  hint?: string
}

/** 解析身份二维码（仅账号链接）；非法抛 E_VALIDATION */
export const parseContactQr = (payload: unknown): ContactQrPayload => parseContactLink(payload)

/** 生成身份二维码内容（账号链接字符串） */
export const encodeContactQr = (input: { username: string } | ContactQrPayload | string): string =>
  encodeContactLink(input)

/** 本人身份名片（仅账号链接，不含公钥/私钥；不依赖密钥注册） */
export const getOwnContactCard = async (): Promise<OwnContactCard> => {
  const session = useHiveSession.getState()
  const hiveAccount = getHiveToken() ? session.account : null
  const username = hiveAccount?.username ?? null
  const accountId = hiveAccount?.id ?? null
  if (!username) {
    return {
      accountId,
      username: null,
      link: '',
      payload: '',
      registered: false,
      hint: '请先登录 FDE2E 账号后生成身份二维码',
    }
  }
  const link = buildAccountAddLink(username)
  return {
    accountId,
    username,
    ...(hiveAccount?.displayName ? { displayName: hiveAccount.displayName } : {}),
    link,
    payload: link,
    registered: true,
  }
}

/**
 * 添加联系人（微信式在线握手）：
 * - 输入 username / accountId / 账号链接 qr → 查账号 → 生成全新随机密钥对 → relay contact.hello；
 * - 对方在线并同意后保存本地联系人（含配对公钥 + 交易密码 KEK 包裹私钥）；
 * - 对方离线 → 抛 `E_CONNECT_OFFLINE`（「对方不在线，通道建立失败」）；拒绝 → `CONTACT_REJECTED`。
 */
export const addContact = async (input: {
  accountId?: string
  username?: string
  qr?: string | ContactQrPayload | Record<string, unknown>
  remark?: string
  waitTimeoutMs?: number
}): Promise<DmContact> => {
  return await addContactHandshake({
    ...(input.accountId !== undefined ? { accountId: input.accountId } : {}),
    ...(input.username !== undefined ? { username: input.username } : {}),
    ...(input.qr !== undefined ? { qr: input.qr as string | Record<string, unknown> } : {}),
    ...(input.remark !== undefined ? { remark: input.remark } : {}),
    ...(input.waitTimeoutMs !== undefined ? { waitTimeoutMs: input.waitTimeoutMs } : {}),
  })
}

export const refreshContacts = async (): Promise<DmContact[]> => {
  try {
    const contacts = await dbGetAllContacts()
    const sorted = sortContacts(contacts)
    dmPatchState({ contacts: sorted, lastError: null })
    return sorted
  } catch (error) {
    dmSetError(error instanceof Error ? error.message : '读取联系人失败')
    return []
  }
}

export const listContacts = async (): Promise<DmContact[]> => {
  const contacts = await dbGetAllContacts()
  return sortContacts(contacts)
}

export const getContact = async (accountId: string): Promise<DmContact | null> => {
  if (typeof accountId !== 'string' || !accountId) {
    return null
  }
  const contact = await dbGetContact(accountId)
  return contact ?? null
}

/** 删除联系人及其线程/消息/日志与配对私钥（本地数据）；重加好友重新随机生成新密钥对 */
export const removeContact = async (accountId: string): Promise<{ ok: boolean }> => {
  if (typeof accountId !== 'string' || !accountId) {
    throw new DmError('E_VALIDATION', '需要 accountId')
  }
  const contact = await dbGetContact(accountId)
  const thread = await dbGetThread(accountId)
  if (!contact && !thread) {
    return { ok: true }
  }
  if (contact) {
    await dbDeleteContact(accountId)
  }
  await forgetContactKeys(accountId)
  if (thread) {
    await dbDeleteThread(accountId)
  }
  const messages = (await dbGetAllMessages()).filter((message) => message.threadId === accountId)
  for (const message of messages) {
    await dbDeleteMessage(message.id)
  }
  const messageIds = new Set(messages.map((message) => message.id))
  if (messageIds.size > 0) {
    for (const log of await dbGetAllLogs()) {
      if (messageIds.has(log.messageId)) {
        await dbDeleteLog(log.key)
      }
    }
  }
  await refreshDmStore()
  return { ok: true }
}

/** 供服务层校验联系人配对公钥有效性 */
export const isValidContactKeys = (contact: Pick<DmContact, 'kemPub' | 'signPub' | 'keyFingerprint'>): boolean =>
  validateKeyPair(contact.kemPub, contact.signPub, contact.keyFingerprint)

// 握手相关公开 API（供 service/tools/UI）
export {
  acceptHandshake,
  initContactHandshake,
  rejectHandshake,
  buildAccountAddLink,
  parseContactLink,
}
export type { ContactAddLink } from './handshake.js'

// 模块加载即注册 relay 握手监听（幂等）
initContactHandshake()
