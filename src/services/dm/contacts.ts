/**
 * 联系人目录与身份二维码（change chat-contacts-e2ee-messaging）：
 * - 联系人关系只存本地 IndexedDB（fde2e-dm:<ownerAccountId>.contacts），服务端不存关系；
 * - 身份二维码载荷 v1：`{v:1, kind:'fde2e-contact', accountId, username, displayName?,
 *   publicKeyEnc, publicKeySign, keyFingerprint}`（本地渲染用 qrcode-generator，UI 负责）；
 * - 加好友：二维码（纯本地校验）或按 accountId/username 走 /api/chat/trade/lookup 取 accountId
 *   → GET /api/chat/message-keys/{accountId} 取抗量子公钥；未注册返回 KEY_NOT_REGISTERED。
 */
import { getHiveToken, useHiveSession } from '../hive.js'
import {
  computeFingerprintSafe,
  validateKemPublicKey,
  validateSignPublicKey,
  validateKeyPair,
} from '../e2ee/keys.js'
import { getUnlockedE2eeKeys } from '../e2ee/keySession.js'
import { getMessageKey, isKeyNotRegisteredError } from './api.js'
import { lookupTradeUsers } from '../trade/api.js'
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
  dbPutContact,
} from './dmDb.js'
import { dmPatchState, dmSetError, refreshDmStore, sortContacts } from './store.js'
import type { ContactCard, ContactQrPayload, DmContact } from './types.js'
import { DmError } from './errors.js'

const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * 解析并校验身份二维码载荷（字符串 JSON 或对象）。
 * 非法（null/非对象/字段缺失/公钥非法/指纹不匹配）抛 E_VALIDATION。
 */
export const parseContactQr = (payload: unknown): ContactQrPayload => {
  let value = payload
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) {
      throw new DmError('E_VALIDATION', '二维码内容为空')
    }
    try {
      value = JSON.parse(text) as unknown
    } catch {
      throw new DmError('E_VALIDATION', '二维码内容不是合法 JSON')
    }
  }
  if (!isPlainObject(value)) {
    throw new DmError('E_VALIDATION', '二维码载荷必须是对象')
  }
  const { v, kind, accountId, username, displayName, publicKeyEnc, publicKeySign, keyFingerprint } =
    value
  if (v !== 1 || kind !== 'fde2e-contact') {
    throw new DmError('E_VALIDATION', '二维码载荷版本或类型不合法')
  }
  if (typeof accountId !== 'string' || !ACCOUNT_ID_PATTERN.test(accountId)) {
    throw new DmError('E_VALIDATION', '二维码载荷 accountId 不合法')
  }
  if (typeof username !== 'string' || username.trim().length === 0 || username.length > 128) {
    throw new DmError('E_VALIDATION', '二维码载荷 username 不合法')
  }
  if (displayName !== undefined && (typeof displayName !== 'string' || displayName.length > 200)) {
    throw new DmError('E_VALIDATION', '二维码载荷 displayName 不合法')
  }
  if (!validateKemPublicKey(publicKeyEnc)) {
    throw new DmError('E_VALIDATION', '二维码载荷 publicKeyEnc 不合法')
  }
  if (!validateSignPublicKey(publicKeySign)) {
    throw new DmError('E_VALIDATION', '二维码载荷 publicKeySign 不合法')
  }
  if (
    typeof keyFingerprint !== 'string' ||
    keyFingerprint.length !== 22 ||
    computeFingerprintSafe(publicKeyEnc, publicKeySign) !== keyFingerprint
  ) {
    throw new DmError('E_VALIDATION', '二维码载荷指纹与公钥不匹配')
  }
  return {
    v: 1,
    kind: 'fde2e-contact',
    accountId,
    username: username.trim(),
    ...(typeof displayName === 'string' && displayName.trim() ? { displayName: displayName.trim() } : {}),
    publicKeyEnc: publicKeyEnc as string,
    publicKeySign: publicKeySign as string,
    keyFingerprint,
  }
}

/** 生成身份二维码载荷字符串（紧凑 JSON，供 qrcode-generator 本地渲染）。 */
export const encodeContactQr = (card: ContactCard | ContactQrPayload): string => {
  if (!isPlainObject(card)) {
    throw new DmError('E_VALIDATION', '联系人名片必须是对象')
  }
  const normalized = parseContactQr({
    v: 1,
    kind: 'fde2e-contact',
    accountId: card.accountId,
    username: card.username,
    ...(card.displayName ? { displayName: card.displayName } : {}),
    publicKeyEnc: card.publicKeyEnc,
    publicKeySign: card.publicKeySign,
    keyFingerprint: card.keyFingerprint,
  })
  return JSON.stringify({
    v: normalized.v,
    kind: normalized.kind,
    accountId: normalized.accountId,
    username: normalized.username,
    ...(normalized.displayName ? { displayName: normalized.displayName } : {}),
    publicKeyEnc: normalized.publicKeyEnc,
    publicKeySign: normalized.publicKeySign,
    keyFingerprint: normalized.keyFingerprint,
  })
}

export type OwnContactCard = {
  accountId: string | null
  username: string | null
  displayName?: string
  keyFingerprint?: string
  /** 身份二维码载荷紧凑 JSON（已含 publicKeyEnc/publicKeySign/keyFingerprint） */
  payload?: string
  registered: boolean
  hint?: string
}

/** 本人身份名片（公钥来自已解锁 keyring 或 GET /api/chat/message-keys/{own}；不含私钥/密码）。 */
export const getOwnContactCard = async (): Promise<OwnContactCard> => {
  const session = useHiveSession.getState()
  const hiveAccount = getHiveToken() ? session.account : null
  const ownAccountId = hiveAccount?.id ?? getUnlockedE2eeKeys()?.accountId ?? null
  const keys = getUnlockedE2eeKeys()
  let card: ContactCard | null = null
  if (keys && (!ownAccountId || keys.accountId === ownAccountId)) {
    card = {
      accountId: keys.accountId,
      username: hiveAccount?.username ?? '',
      ...(hiveAccount?.displayName ? { displayName: hiveAccount.displayName } : {}),
      publicKeyEnc: keys.publicKeyEnc,
      publicKeySign: keys.publicKeySign,
      keyFingerprint: keys.keyFingerprint,
    }
  } else if (ownAccountId) {
    try {
      const entry = await getMessageKey(ownAccountId)
      if (validateKeyPair(entry.kemPublicKey, entry.signPublicKey, entry.keyFingerprint)) {
        card = {
          accountId: entry.accountId,
          username: entry.username,
          ...(entry.displayName ? { displayName: entry.displayName } : {}),
          publicKeyEnc: entry.kemPublicKey,
          publicKeySign: entry.signPublicKey,
          keyFingerprint: entry.keyFingerprint,
        }
      }
    } catch (error) {
      if (!isKeyNotRegisteredError(error)) {
        throw error
      }
      return {
        accountId: ownAccountId,
        username: hiveAccount?.username ?? null,
        ...(hiveAccount?.displayName ? { displayName: hiveAccount.displayName } : {}),
        registered: false,
        hint: '尚未设置/解锁交易密码，未注册消息公钥；请先设置或解锁交易密码后生成身份二维码',
      }
    }
  }
  if (!card) {
    return {
      accountId: ownAccountId,
      username: hiveAccount?.username ?? null,
      ...(hiveAccount?.displayName ? { displayName: hiveAccount.displayName } : {}),
      registered: false,
      hint: '尚未设置/解锁交易密码，未注册消息公钥；请先设置或解锁交易密码后生成身份二维码',
    }
  }
  // username 为空（keyring 解锁但会话未取到）时用占位（二维码仍可用于校验公钥）
  const normalized: ContactCard = {
    ...card,
    username: card.username || 'me',
  }
  const payload = encodeContactQr(normalized)
  // 注意：payload 本身已包含两个公钥；不再重复返回 publicKeyEnc/publicKeySign，
  // 避免 contacts_my_card 结果超过 WebMCP 8KB 截断阈值（payload ≈ 4.4KB）。
  return {
    accountId: normalized.accountId,
    username: normalized.username,
    ...(normalized.displayName ? { displayName: normalized.displayName } : {}),
    keyFingerprint: normalized.keyFingerprint,
    payload,
    registered: true,
  }
}

const displayNameForLookup = (value: unknown): string =>
  typeof value === 'string' && value.trim() ? value.trim() : ''

/** 解析待添加对象（qr 或 accountId/username），返回已校验的联系人字段。 */
const resolveContactTarget = async (input: {
  accountId?: string
  username?: string
  qr?: string | ContactQrPayload | Record<string, unknown>
}): Promise<ContactCard> => {
  if (input.qr !== undefined) {
    const parsed = parseContactQr(input.qr)
    return {
      accountId: parsed.accountId,
      username: parsed.username,
      ...(parsed.displayName ? { displayName: parsed.displayName } : {}),
      publicKeyEnc: parsed.publicKeyEnc,
      publicKeySign: parsed.publicKeySign,
      keyFingerprint: parsed.keyFingerprint,
    }
  }
  const accountIdInput = typeof input.accountId === 'string' ? input.accountId.trim() : ''
  const usernameInput = typeof input.username === 'string' ? input.username.trim() : ''
  if (!accountIdInput && !usernameInput) {
    throw new DmError('E_VALIDATION', '需要提供 accountId、username 或 qr 之一')
  }
  let accountId = accountIdInput
  let username = usernameInput
  let displayName = ''
  if (usernameInput && !accountIdInput) {
    const looked = await lookupTradeUsers(usernameInput)
    const q = usernameInput.toLowerCase()
    const hit =
      looked.items.find((item) => item.username.toLowerCase() === q) ??
      looked.items.find((item) => item.accountId.toLowerCase() === q)
    if (!hit) {
      throw new DmError('NOT_FOUND', `未找到用户「${usernameInput}」`)
    }
    accountId = hit.accountId
    username = hit.username
    displayName = displayNameForLookup(hit.displayName)
  } else {
    // accountId 优先；如给 username 再尝试 lookup 补全（失败不阻塞直接查消息公钥）
    if (!username) {
      try {
        const looked = await lookupTradeUsers(accountId)
        const lower = accountId.toLowerCase()
        const hit = looked.items.find((item) => item.accountId.toLowerCase() === lower)
        if (hit) {
          username = hit.username
          displayName = displayNameForLookup(hit.displayName)
        }
      } catch {
        // lookup 失败不阻塞：GET message-keys 会返回 username/displayName
      }
    }
  }
  let entry
  try {
    entry = await getMessageKey(accountId)
  } catch (error) {
    if (isKeyNotRegisteredError(error)) {
      throw new DmError('KEY_NOT_REGISTERED', '对方尚未注册消息公钥，请等待对方首次使用通讯功能')
    }
    throw error instanceof DmError ? error : new DmError('KEY_LOOKUP_FAILED', '查询消息公钥失败，请稍后重试')
  }
  if (!validateKeyPair(entry.kemPublicKey, entry.signPublicKey, entry.keyFingerprint)) {
    throw new DmError('E_VALIDATION', '对端消息公钥格式或指纹不合法')
  }
  return {
    accountId: entry.accountId || accountId,
    username: username || entry.username || accountId,
    ...(displayName || entry.displayName
      ? { displayName: displayName || entry.displayName }
      : {}),
    publicKeyEnc: entry.kemPublicKey,
    publicKeySign: entry.signPublicKey,
    keyFingerprint: entry.keyFingerprint,
  }
}

/**
 * 添加/更新联系人：
 * - qr：纯本地校验（公钥/指纹匹配）；
 * - accountId/username：lookup 取 accountId → GET message-keys 取公钥（404 → KEY_NOT_REGISTERED）；
 * - 已存在则更新公钥/显示名并保留 createdAt/remark。
 */
export const addContact = async (input: {
  accountId?: string
  username?: string
  qr?: string | ContactQrPayload | Record<string, unknown>
  remark?: string
}): Promise<DmContact> => {
  const ownAccountId = getHiveToken() ? useHiveSession.getState().account?.id ?? null : null
  const target = await resolveContactTarget(input)
  if (ownAccountId && target.accountId === ownAccountId) {
    throw new DmError('E_VALIDATION', '不能添加自己为联系人')
  }
  const existing = await dbGetContact(target.accountId)
  const now = Date.now()
  const contact: DmContact = {
    accountId: target.accountId,
    username: target.username,
    displayName: target.displayName ?? target.username,
    publicKeyEnc: target.publicKeyEnc,
    publicKeySign: target.publicKeySign,
    keyFingerprint: target.keyFingerprint,
    ...(input.remark !== undefined
      ? input.remark.trim()
        ? { remark: input.remark.trim().slice(0, 64) }
        : {}
      : existing?.remark
        ? { remark: existing.remark }
        : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
  await dbPutContact(contact)
  await refreshDmStore()
  return contact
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

/** 删除联系人及其线程/消息/日志（本地数据）。 */
export const removeContact = async (accountId: string): Promise<{ ok: boolean }> => {
  if (typeof accountId !== 'string' || !accountId) {
    throw new DmError('E_VALIDATION', '需要 accountId')
  }
  const contact = await dbGetContact(accountId)
  const thread = await dbGetThread(accountId)
  if (!contact && !thread) {
    // 幂等：不存在也返回 ok
    return { ok: true }
  }
  if (contact) {
    await dbDeleteContact(accountId)
  }
  if (thread) {
    await dbDeleteThread(accountId)
  }
  const messages = (await dbGetAllMessages()).filter((message) => message.threadId === accountId)
  for (const message of messages) {
    await dbDeleteMessage(message.id)
  }
  // 日志记录随消息清理（保留其他联系人不受影响）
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

/** 供服务层校验联系人公钥有效性（与 QR 同一规则）。 */
export const isValidContactKeys = (contact: Pick<DmContact, 'publicKeyEnc' | 'publicKeySign' | 'keyFingerprint'>): boolean =>
  validateKeyPair(contact.publicKeyEnc, contact.publicKeySign, contact.keyFingerprint)
