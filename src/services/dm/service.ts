/**
 * DM 服务层（零存储通讯 v1 契约 §4）：联系人与端到端加密消息。
 *
 * 关键契约：
 * - E2EE：ML-KEM-768 + ML-DSA-65 + HKDF-SHA3-256 + AES-256-GCM；DM 信封 v1 info=`fde2e-dm-v1`；
 * - 服务端不存消息正文/公钥目录/联系人：中继走 `services/comm` 的 `relay` 帧（单 WS 连接），
 *   返回 `{delivered,online,reason?}`；离线/丢弃则本地 state='failed' 并保留记录（可重试）；
 * - 每个联系人的加密/签名密钥是握手时生成的**配对密钥**（各端私钥交易密码 KEK 包裹，仅本地）；
 *   解锁后按联系人对端私钥解包（`resolveContactKeys`），锁定时不持有私钥；
 * - 每条消息锚点（seq=0 anchor）+ 后续签名追加记录（sent/read/edit/delete/recall）形成日志哈希链，
 *   接收方逐条验签并校验 prevHash 后才应用状态；篡改/乱序/未知 signer/签名错误一律拒绝；
 * - 消息状态：sending / sent / read / failed / deleted / recalled；
 * - 小程序消息：payload `{kind:'miniapp', name, description, html}`（html ≤4MB，校验注入失败 → failed INVALID_MINIAPP）；
 * - 锁定状态下收到的帧进 IndexedDB inbox，解锁后 processPendingInbox() 处理并回 ack。
 */
import { getHiveToken, useHiveSession } from '../hive.js'
import { getUnlockedVault, subscribeVault } from '../e2ee/vaultSession.js'
import {
  createSignedLogRecord,
  computeEnvelopeHash,
  decryptEnvelope,
  encryptEnvelope,
  validateKeyPair,
  validateLogRecordShape,
  verifyLogChain,
  utf8ByteLength,
  unlockKeyPair,
  type DmLogRecord,
  type DmLogType,
  type Envelope,
} from '../e2ee/index.js'
import { addRelayListener, sendRelay as sendCommRelay } from '../comm/index.js'
import { E2eeCryptoError } from '../e2ee/errors.js'
import { getMiniApp, importMiniAppFromText } from '../miniapp/storage.js'
import { MAX_HTML_APP_BYTES } from '../miniapp/runtime.js'
import { DM_SAFE_FRAME_BYTES } from './api.js'
import {
  dbDeleteInbox,
  dbGetAllContacts,
  dbGetAllInbox,
  dbGetAllMessages,
  dbGetAllThreads,
  dbGetContact,
  dbGetInbox,
  dbGetLog,
  dbGetLogsByMessage,
  dbGetMessage,
  dbGetThread,
  dbPutInbox,
  dbPutLog,
  dbPutMessage,
  dbPutThread,
  logKey,
} from './dmDb.js'
import {
  dmGetState,
  dmPatchState,
  dmResetState,
  dmSetError,
  refreshDmStore,
  refreshThreadMessages,
  sortContacts,
  sortMessages,
  sortThreads,
} from './store.js'
import { addContact } from './contacts.js'
import { handleContactFrame, initContactHandshake } from './handshake.js'
import { DmError } from './errors.js'
import {
  DM_FRAME_TYPES,
  type DmContact,
  type DmFrame,
  type DmFrameType,
  type DmInboxItem,
  type DmMessage,
  type DmMessageState,
  type DmMiniAppAttachment,
  type DmThread,
  type StoredDmLog,
} from './types.js'

/** 发送后等待 dm.ack 的超时（超时无 ack 标 failed NO_ACK，可重试） */
export const DM_ACK_TIMEOUT_MS = 8_000
const PREVIEW_MAX_CHARS = 80

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

const nowMs = (): number => Date.now()
const nowIso = (): string => new Date().toISOString()

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const randomUuidV4 = (): string => {
  const cryptoObj = globalThis.crypto as Crypto | undefined
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID()
  }
  const bytes = new Uint8Array(16)
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes)
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0'))
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`
}

/** 序列化串行队列：帧处理与动作按到达顺序执行，避免并发写日志链竞态。 */
let serialQueue: Promise<unknown> = Promise.resolve()
const runSerial = <T>(fn: () => Promise<T>): Promise<T> => {
  const next = serialQueue.then(fn, fn)
  serialQueue = next.then(
    () => undefined,
    () => undefined
  )
  return next
}

const ackTimers = new Map<string, ReturnType<typeof setTimeout>>()

const clearAckTimer = (messageId: string): void => {
  const timer = ackTimers.get(messageId)
  if (timer !== undefined) {
    clearTimeout(timer)
    ackTimers.delete(messageId)
  }
}

const clearAllAckTimers = (): void => {
  for (const timer of ackTimers.values()) {
    clearTimeout(timer)
  }
  ackTimers.clear()
}

/** 当前登录账号 id（必须已登录；未登录返回 null） */
export const getDmOwnAccountId = (): string | null => {
  if (!getHiveToken()) {
    return null
  }
  const hiveAccount = useHiveSession.getState().account
  if (!hiveAccount?.id) {
    return null
  }
  return hiveAccount.id
}

const requireOwnAccountId = (): string => {
  const accountId = getDmOwnAccountId()
  if (!accountId) {
    throw new DmError('UNAUTHENTICATED', '请先登录 FDE2E 账号')
  }
  return accountId
}

/** 某联系人的配对密钥（本端对该联系人的私钥 + 对端公钥；由交易密码 KEK 解包得到，仅内存） */
export type ContactKeys = {
  accountId: string
  kemSecretKey: Uint8Array
  signSecretKey: Uint8Array
  publicKeyEnc: string
  publicKeySign: string
  keyFingerprint: string
}

const requireUnlockedVaultKek = async (accountId: string): Promise<Uint8Array> => {
  const vault = getUnlockedVault()
  if (!vault || vault.accountId !== accountId) {
    try {
      const tradeStore = await import('../trade/store.js')
      tradeStore.openUnlock({ reason: '收发加密消息需要输入交易密码解锁' })
    } catch {
      // 无 UI 环境（探针）忽略
    }
    throw new DmError('E2EE_LOCKED', '端到端加密未解锁，请先输入交易密码解锁')
  }
  return vault.kek
}

/** 解包联系人的本端配对私钥（失败抛 CONTACT_KEY_INVALID / E2EE_LOCKED） */
export const resolveContactKeys = async (contact: DmContact): Promise<ContactKeys> => {
  const ownAccountId = requireOwnAccountId()
  const kek = await requireUnlockedVaultKek(ownAccountId)
  if (!contact.wrappedKemSecretKey || !contact.wrappedSignSecretKey) {
    throw new DmError('CONTACT_KEY_INVALID', '联系人缺少配对密钥（请重新添加好友）')
  }
  try {
    const pair = await unlockKeyPair(kek, {
      wrappedKemSecretKey: contact.wrappedKemSecretKey,
      wrappedSignSecretKey: contact.wrappedSignSecretKey,
      publicKeyEnc: contact.ownKemPub || contact.kemPub,
      publicKeySign: contact.ownSignPub || contact.signPub,
    })
    return {
      accountId: contact.accountId,
      kemSecretKey: pair.kemSecretKey,
      signSecretKey: pair.signSecretKey,
      publicKeyEnc: pair.publicKeyEnc,
      publicKeySign: pair.publicKeySign,
      keyFingerprint: pair.keyFingerprint,
    }
  } catch {
    throw new DmError('CONTACT_KEY_INVALID', '联系人配对私钥解包失败（交易密码不正确或密钥已损坏）')
  }
}

/** 当前账号保险库已解锁（返回 KEK）；未解锁抛 E2EE_LOCKED 并打开解锁对话框。 */
const requireUnlockedKeys = async (): Promise<{ kek: Uint8Array; accountId: string }> => {
  const accountId = requireOwnAccountId()
  const kek = await requireUnlockedVaultKek(accountId)
  return { kek, accountId }
}

const isVaultUnlockedFor = (accountId: string | null): boolean => {
  if (!accountId) {
    return false
  }
  const vault = getUnlockedVault()
  return Boolean(vault && vault.accountId === accountId)
}

const toE2eeErrorCode = (error: unknown): string => {
  if (error instanceof E2eeCryptoError) {
    return error.code
  }
  if (error && typeof error === 'object' && 'code' in error) {
    return String((error as { code?: unknown }).code)
  }
  return 'DM_CRYPTO_ERROR'
}

const previewOf = (message: Pick<DmMessage, 'type' | 'text' | 'miniapp'>): string => {
  if (message.type === 'miniapp') {
    const name = message.miniapp?.name ?? '小程序'
    return `[小程序] ${name}`.slice(0, PREVIEW_MAX_CHARS)
  }
  return (message.text ?? '').slice(0, PREVIEW_MAX_CHARS)
}

const isClearedState = (state: DmMessageState): boolean =>
  state === 'deleted' || state === 'recalled'

/** 清理消息正文（删除/撤回后保留占位） */
const clearMessageContent = (message: DmMessage): DmMessage => ({
  ...message,
  text: undefined,
  miniapp: undefined,
  envelope: undefined,
})

// ---------------------------------------------------------------------------
// 日志链辅助
// ---------------------------------------------------------------------------

/** 把存储日志还原为纯日志记录（去 key/delivered/recordedAt 扩展字段）。 */
const stripStoredLog = (stored: StoredDmLog): DmLogRecord => ({
  messageId: stored.messageId,
  seq: stored.seq,
  type: stored.type,
  payload: stored.payload,
  payloadHash: stored.payloadHash,
  prevHash: stored.prevHash,
  signerAccountId: stored.signerAccountId,
  signature: stored.signature,
  hash: stored.hash,
})

const toStoredLog = (record: DmLogRecord, extra: { delivered?: boolean } = {}): StoredDmLog => ({
  ...record,
  key: logKey(record.messageId, record.seq),
  ...(extra.delivered !== undefined ? { delivered: extra.delivered } : {}),
  recordedAt: nowMs(),
})

/** 解析签名公钥：own → 本端配对公钥（针对该联系人的）；对端 → 联系人配对公钥；其余 null。 */
const makeSignResolver = (
  ownAccountId: string,
  ownPublicKeySign: string,
  contact: DmContact | null
): ((signerAccountId: string) => string | null) => {
  return (signerAccountId: string): string | null => {
    if (signerAccountId === ownAccountId) {
      return ownPublicKeySign
    }
    if (contact && contact.accountId === signerAccountId) {
      return contact.signPub
    }
    return null
  }
}

const loadStoredLogs = async (messageId: string): Promise<StoredDmLog[]> =>
  (await dbGetLogsByMessage(messageId)).sort((a, b) => a.seq - b.seq)

/**
 * 校验某消息的完整链（现有日志 + 可选新记录）：现有日志本身必须验证通过，
 * 新记录 seq 必须等于现有最大 seq+1、prevHash 等于最后一条 hash、签名者符合角色。
 */
const verifyAppendingLog = async (params: {
  messageId: string
  message: DmMessage
  contact: DmContact | null
  ownAccountId: string
  ownPublicKeySign: string
  newLog: DmLogRecord
}): Promise<{ ok: true; stored: StoredDmLog[]; record: DmLogRecord } | { ok: false; code: string; message: string }> => {
  const { messageId, message, contact, ownAccountId, ownPublicKeySign, newLog } = params
  const existing = await loadStoredLogs(messageId)
  if (existing.length === 0) {
    return { ok: false, code: 'LOG_MISSING_ANCHOR', message: '缺少消息锚点日志' }
  }
  const existingRecords = existing.map(stripStoredLog)
  const resolver = makeSignResolver(ownAccountId, ownPublicKeySign, contact)
  const existingCheck = verifyLogChain(existingRecords, resolver)
  if (!existingCheck.ok) {
    return { ok: false, code: existingCheck.code, message: existingCheck.message }
  }
  // 角色校验：sent/read 由接收方签；anchor/edit/delete/recall 由发送方签
  const senderAccountId = message.direction === 'out' ? ownAccountId : contact?.accountId ?? ''
  const receiverAccountId = message.direction === 'out' ? contact?.accountId ?? '' : ownAccountId
  const expectedSigner: string | null =
    newLog.type === 'sent' || newLog.type === 'read' ? receiverAccountId || null : senderAccountId || null
  if (expectedSigner && newLog.signerAccountId !== expectedSigner) {
    return {
      ok: false,
      code: 'LOG_SIGNER_ROLE_MISMATCH',
      message: `日志签名者不符合角色（type=${newLog.type}）`,
    }
  }
  const lastSeq = existingRecords[existingRecords.length - 1]?.seq ?? -1
  if (newLog.seq !== lastSeq + 1) {
    return { ok: false, code: 'LOG_SEQ_MISMATCH', message: `日志 seq 应为 ${lastSeq + 1}，实际 ${newLog.seq}` }
  }
  const lastHash = existingRecords[existingRecords.length - 1]?.hash ?? ''
  if (newLog.prevHash !== lastHash) {
    return { ok: false, code: 'LOG_PREV_HASH_MISMATCH', message: '日志 prevHash 与链尾不匹配' }
  }
  if (newLog.messageId !== messageId) {
    return { ok: false, code: 'LOG_MESSAGE_MISMATCH', message: '日志 messageId 与消息不一致' }
  }
  // 追加后整链复验（含签名与 payloadHash/hash）
  const fullCheck = verifyLogChain([...existingRecords, newLog], resolver)
  if (!fullCheck.ok) {
    return { ok: false, code: fullCheck.code, message: fullCheck.message }
  }
  return { ok: true, stored: existing, record: newLog }
}

const resolveThread = async (contactId: string): Promise<DmThread | undefined> => dbGetThread(contactId)

const touchThread = async (contactId: string, patch: Partial<DmThread>): Promise<DmThread> => {
  const existing = await resolveThread(contactId)
  const thread: DmThread = {
    accountId: contactId,
    lastMessageAt: patch.lastMessageAt ?? existing?.lastMessageAt ?? nowMs(),
    ...(patch.lastPreview !== undefined
      ? { lastPreview: patch.lastPreview }
      : existing?.lastPreview !== undefined
        ? { lastPreview: existing.lastPreview }
        : {}),
    unread: patch.unread ?? existing?.unread ?? 0,
    updatedAt: nowMs(),
  }
  await dbPutThread(thread)
  return thread
}

// ---------------------------------------------------------------------------
// 帧构造
// ---------------------------------------------------------------------------

const buildFrame = (
  type: DmFrameType,
  messageId: string,
  fromAccountId: string,
  toAccountId: string,
  extra: { envelope?: Envelope; log?: DmLogRecord; createdAt?: string } = {}
): DmFrame => ({
  v: 1,
  type,
  messageId,
  fromAccountId,
  toAccountId,
  ...(extra.createdAt ? { createdAt: extra.createdAt } : {}),
  ...(extra.envelope ? { envelope: extra.envelope } : {}),
  ...(extra.log ? { log: extra.log } : {}),
})

/** 由日志类型构造重发帧（用于 retryMessage 的未送达日志）。 */
const buildFrameFromLog = (
  message: DmMessage,
  fromAccountId: string,
  toAccountId: string,
  log: DmLogRecord,
  envelope?: Envelope
): DmFrame | null => {
  switch (log.type) {
    case 'anchor':
      if (message.type === 'miniapp') {
        // 小程序重发需要重新加密（信封体大，已存于 message.envelope）
      }
      if (!envelope) {
        return null
      }
      return buildFrame(
        'dm.message',
        log.messageId,
        fromAccountId,
        toAccountId,
        { envelope, log, ...(typeof log.payload.createdAt === 'string' ? { createdAt: log.payload.createdAt } : {}) }
      )
    case 'sent':
      return buildFrame('dm.ack', log.messageId, fromAccountId, toAccountId, { log })
    case 'read':
      return buildFrame('dm.read', log.messageId, fromAccountId, toAccountId, { log })
    case 'edit':
      return buildFrame('dm.edit', log.messageId, fromAccountId, toAccountId, { log })
    case 'delete':
      return buildFrame('dm.delete', log.messageId, fromAccountId, toAccountId, { log })
    case 'recall':
      return buildFrame('dm.recall', log.messageId, fromAccountId, toAccountId, { log })
    default:
      return null
  }
}

const validateFrameShape = (value: unknown): DmFrame | null => {
  if (!isPlainObject(value)) {
    return null
  }
  const { v, type, messageId, fromAccountId, toAccountId, createdAt, envelope, log } = value
  if (v !== 1) {
    return null
  }
  if (typeof type !== 'string' || !DM_FRAME_TYPES.includes(type as DmFrameType)) {
    return null
  }
  if (typeof messageId !== 'string' || messageId.length === 0 || messageId.length > 200) {
    return null
  }
  if (typeof fromAccountId !== 'string' || fromAccountId.length === 0 || fromAccountId.length > 128) {
    return null
  }
  if (typeof toAccountId !== 'string' || toAccountId.length === 0 || toAccountId.length > 128) {
    return null
  }
  if (createdAt !== undefined && typeof createdAt !== 'string') {
    return null
  }
  if (envelope !== undefined && !isPlainObject(envelope)) {
    return null
  }
  if (log !== undefined && !validateLogRecordShape(log)) {
    return null
  }
  return {
    v: 1,
    type: type as DmFrameType,
    messageId,
    fromAccountId,
    toAccountId,
    ...(createdAt ? { createdAt } : {}),
    ...(envelope ? { envelope: envelope as Envelope } : {}),
    ...(log ? { log: log as DmLogRecord } : {}),
  }
}

// ---------------------------------------------------------------------------
// 中继投递（带 delivered 标记）
// ---------------------------------------------------------------------------

const markLogDelivered = async (messageId: string, seq: number, delivered: boolean): Promise<void> => {
  const stored = await dbGetLog(messageId, seq)
  if (!stored) {
    return
  }
  await dbPutLog({ ...stored, delivered })
}

/** 发送中继帧（经 services/comm 单 WS relay）；返回 `{delivered, reason?}`；网络/离线转 delivered:false。 */
const sendRelayFrame = async (
  toAccountId: string,
  frame: DmFrame
): Promise<{ delivered: boolean; online: boolean; reason?: string }> => {
  try {
    const res = await sendCommRelay(toAccountId, frame as unknown as Record<string, unknown>)
    if (res.online) {
      lastRelayOnline.add(toAccountId)
    } else {
      lastRelayOnline.delete(toAccountId)
    }
    return {
      delivered: res.delivered === true,
      online: res.online === true,
      ...(res.reason ? { reason: res.reason } : {}),
    }
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code)
      : toE2eeErrorCode(error)
    if (code === 'E_FRAME_TOO_LARGE' || code === 'DM_FRAME_TOO_LARGE' || code === 'E_FRAME_INVALID' || code === 'DM_FRAME_INVALID') {
      throw error instanceof DmError ? error : new DmError('DM_FRAME_TOO_LARGE', '消息帧超过上限')
    }
    return { delivered: false, online: false, reason: code }
  }
}

// ---------------------------------------------------------------------------
// 接收：dm.message / dm.ack / dm.read / dm.edit / dm.delete / dm.recall
// ---------------------------------------------------------------------------

/** 仅从本地联系人取配对公钥（服务端无公钥目录；未加好友的消息一律无法验证/解密）。 */
const findOrFetchContact = async (
  fromAccountId: string
): Promise<DmContact | null> => {
  const contact = await dbGetContact(fromAccountId)
  if (!contact) {
    dmSetError(`CONTACT_NOT_FOUND: 未找到联系人 ${fromAccountId}，无法接收其消息`)
    return null
  }
  if (!validateKeyPair(contact.kemPub, contact.signPub, contact.keyFingerprint)) {
    dmSetError('对端消息公钥格式或指纹不合法')
    return null
  }
  return contact
}

const handleDmMessageFrame = async (params: {
  frame: DmFrame
  fromAccountId: string
  wrapperCreatedAt?: string
  ownAccountId: string
}): Promise<void> => {
  const { frame, fromAccountId, ownAccountId } = params
  const messageId = frame.messageId
  const existingMessage = await dbGetMessage(messageId)
  const contact = await findOrFetchContact(fromAccountId)
  if (!contact) {
    return
  }
  let ownKeys: ContactKeys
  try {
    ownKeys = await resolveContactKeys(contact)
  } catch {
    dmSetError('E2EE_LOCKED: 端到端加密未解锁或联系人密钥无效，无法处理消息')
    return
  }
  const keys = ownKeys

  if (existingMessage) {
    // 重复投递：幂等重发 ack（不重复插入、不重复未读）
    if (existingMessage.direction === 'in') {
      const logs = await loadStoredLogs(messageId)
      const sentLog = logs.find((log) => log.type === 'sent')
      if (sentLog) {
        const ackFrame = buildFrame('dm.ack', messageId, ownAccountId, fromAccountId, {
          log: stripStoredLog(sentLog),
        })
        const relayed = await sendRelayFrame(fromAccountId, ackFrame)
        if (relayed.delivered) {
          await markLogDelivered(messageId, sentLog.seq, true)
        }
      }
    }
    return
  }
  const anchorRaw = frame.log
  if (
    !anchorRaw ||
    anchorRaw.type !== 'anchor' ||
    anchorRaw.seq !== 0 ||
    anchorRaw.prevHash !== '' ||
    anchorRaw.messageId !== messageId ||
    anchorRaw.signerAccountId !== fromAccountId ||
    !frame.envelope
  ) {
    dmSetError(`INVALID_ANCHOR: 来自 ${fromAccountId} 的消息缺少合法锚点日志`)
    return
  }
  const anchor = validateLogRecordShape(anchorRaw)
  if (!anchor) {
    dmSetError(`INVALID_ANCHOR: 锚点日志形状不合法 (${messageId})`)
    return
  }
  const payload = anchor.payload
  if (
    payload.messageId !== messageId ||
    payload.fromAccountId !== fromAccountId ||
    payload.toAccountId !== ownAccountId ||
    (payload.messageType !== 'text' && payload.messageType !== 'miniapp') ||
    typeof payload.createdAt !== 'string' ||
    typeof payload.envelopeHash !== 'string'
  ) {
    dmSetError(`INVALID_ANCHOR: 锚点 payload 与包裹不一致 (${messageId})`)
    return
  }
  if (computeEnvelopeHash(frame.envelope) !== payload.envelopeHash) {
    dmSetError(`INVALID_ANCHOR: envelopeHash 不匹配 (${messageId})`)
    return
  }
  // 锚点链校验（seq=0/prevHash=''/payloadHash/hash/签名）
  const resolver = makeSignResolver(ownAccountId, keys.publicKeySign, contact)
  const chainCheck = verifyLogChain([anchor], resolver)
  if (!chainCheck.ok) {
    dmSetError(`${chainCheck.code}: ${chainCheck.message} (${messageId})`)
    return
  }
  const createdAtMs =
    Date.parse(payload.createdAt) ||
    (frame.createdAt ? Date.parse(frame.createdAt) : NaN) ||
    (params.wrapperCreatedAt ? Date.parse(params.wrapperCreatedAt) : NaN) ||
    nowMs()
  const createdAt = Number.isFinite(createdAtMs) ? createdAtMs : nowMs()

  // 解密信封
  let decoded: unknown
  try {
    decoded = await decryptEnvelope('dm', keys.kemSecretKey, frame.envelope)
  } catch (error) {
    const code = toE2eeErrorCode(error)
    const failed: DmMessage = {
      id: messageId,
      threadId: fromAccountId,
      direction: 'in',
      state: 'failed',
      type: payload.messageType === 'miniapp' ? 'miniapp' : 'text',
      createdAt,
      updatedAt: nowMs(),
      failedReason: code === 'DECRYPT_FAILED' ? 'DECRYPT_FAILED' : code,
    }
    await dbPutMessage(failed)
    await dbPutLog(toStoredLog(anchor, { delivered: true }))
    await refreshThreadMessages(fromAccountId)
    await refreshDmStore()
    dmSetError(`DECRYPT_FAILED: 无法解密来自 ${fromAccountId} 的消息 ${messageId}`)
    return
  }
  if (!isPlainObject(decoded)) {
    dmSetError(`INVALID_PAYLOAD: 消息载荷不是对象 (${messageId})`)
    return
  }

  let message: DmMessage
  if (payload.messageType === 'miniapp') {
    const name = typeof decoded.name === 'string' ? decoded.name.trim() : ''
    const description = typeof decoded.description === 'string' ? decoded.description : ''
    const html = typeof decoded.html === 'string' ? decoded.html : ''
    if (decoded.kind !== 'miniapp' || !name || !html) {
      const failed: DmMessage = {
        id: messageId,
        threadId: fromAccountId,
        direction: 'in',
        state: 'failed',
        type: 'miniapp',
        createdAt,
        updatedAt: nowMs(),
        failedReason: 'INVALID_MINIAPP',
      }
      await dbPutMessage(failed)
      await dbPutLog(toStoredLog(anchor, { delivered: true }))
      await refreshThreadMessages(fromAccountId)
      await refreshDmStore()
      dmSetError(`INVALID_MINIAPP: 小程序消息载荷不合法 (${messageId})`)
      return
    }
    // 校验 + 注入 + 导入本地小程序库（失败 → failed INVALID_MINIAPP，不写入正文、不回 ack）
    if (utf8ByteLength(html) > MAX_HTML_APP_BYTES) {
      const failed: DmMessage = {
        id: messageId,
        threadId: fromAccountId,
        direction: 'in',
        state: 'failed',
        type: 'miniapp',
        createdAt,
        updatedAt: nowMs(),
        failedReason: 'INVALID_MINIAPP',
      }
      await dbPutMessage(failed)
      await dbPutLog(toStoredLog(anchor, { delivered: true }))
      await refreshThreadMessages(fromAccountId)
      await refreshDmStore()
      dmSetError(`INVALID_MINIAPP: 小程序 HTML 超过 4MB (${messageId})`)
      return
    }
    const imported = await importMiniAppFromText(name, html, {
      ...(description ? { description } : {}),
    })
    if (!imported.ok) {
      const failed: DmMessage = {
        id: messageId,
        threadId: fromAccountId,
        direction: 'in',
        state: 'failed',
        type: 'miniapp',
        createdAt,
        updatedAt: nowMs(),
        failedReason: 'INVALID_MINIAPP',
      }
      await dbPutMessage(failed)
      await dbPutLog(toStoredLog(anchor, { delivered: true }))
      await refreshThreadMessages(fromAccountId)
      await refreshDmStore()
      dmSetError(`INVALID_MINIAPP: ${imported.code} ${imported.message} (${messageId})`)
      return
    }
    const appId = imported.record.id
    const miniapp: DmMiniAppAttachment = {
      name,
      ...(description ? { description } : {}),
      appId,
    }
    message = {
      id: messageId,
      threadId: fromAccountId,
      direction: 'in',
      state: 'sent',
      type: 'miniapp',
      miniapp,
      createdAt,
      updatedAt: nowMs(),
    }
  } else {
    const text = typeof decoded.text === 'string' ? decoded.text : ''
    if (decoded.kind !== 'text') {
      dmSetError(`INVALID_PAYLOAD: 消息 kind 不合法 (${messageId})`)
      return
    }
    message = {
      id: messageId,
      threadId: fromAccountId,
      direction: 'in',
      state: 'sent',
      type: 'text',
      text,
      createdAt,
      updatedAt: nowMs(),
    }
  }

  // 写消息 + 锚点日志 + 线程（unread + 1）
  await dbPutMessage(message)
  await dbPutLog(toStoredLog(anchor, { delivered: true }))
  const thread = await resolveThread(fromAccountId)
  await touchThread(fromAccountId, {
    lastMessageAt: createdAt,
    lastPreview: previewOf(message),
    unread: (thread?.unread ?? 0) + 1,
  })

  // 回 ack（sent 日志，seq=1，signer=own 接收方）
  try {
    const sentRecord = createSignedLogRecord(keys.signSecretKey, {
      messageId,
      seq: 1,
      type: 'sent',
      payload: { at: nowIso() },
      prevHash: anchor.hash,
      signerAccountId: ownAccountId,
    })
    await dbPutLog(toStoredLog(sentRecord, { delivered: false }))
    const ackFrame = buildFrame('dm.ack', messageId, ownAccountId, fromAccountId, { log: sentRecord })
    const relayed = await sendRelayFrame(fromAccountId, ackFrame)
    if (relayed.delivered) {
      await markLogDelivered(messageId, sentRecord.seq, true)
    }
  } catch {
    // ack 发送失败不影响已接收消息（日志已本地保存，delivered=false 可重试）
  }
  await refreshThreadMessages(fromAccountId)
  await refreshDmStore()
  dmPatchState({ lastError: null })
}

const resolveEditDecoded = async (
  envelope: unknown,
  ownKemSecretKey: Uint8Array
): Promise<
  | { ok: true; type: 'text'; text: string }
  | { ok: true; type: 'miniapp'; name: string; description?: string; appId?: string }
  | { ok: false; code: string }
> => {
  let decoded: unknown
  try {
    decoded = await decryptEnvelope('dm', ownKemSecretKey, envelope)
  } catch (error) {
    return { ok: false, code: toE2eeErrorCode(error) }
  }
  if (!isPlainObject(decoded)) {
    return { ok: false, code: 'INVALID_PAYLOAD' }
  }
  if (decoded.kind === 'text' && typeof decoded.text === 'string') {
    return { ok: true, type: 'text', text: decoded.text }
  }
  if (decoded.kind === 'miniapp' && typeof decoded.name === 'string' && typeof decoded.html === 'string') {
    const name = decoded.name.trim()
    const description = typeof decoded.description === 'string' ? decoded.description : ''
    if (!name || utf8ByteLength(decoded.html) > MAX_HTML_APP_BYTES) {
      return { ok: false, code: 'INVALID_MINIAPP' }
    }
    const imported = await importMiniAppFromText(name, decoded.html, {
      ...(description ? { description } : {}),
    })
    if (!imported.ok) {
      return { ok: false, code: 'INVALID_MINIAPP' }
    }
    return {
      ok: true,
      type: 'miniapp',
      name,
      ...(description ? { description } : {}),
      appId: imported.record.id,
    }
  }
  return { ok: false, code: 'INVALID_PAYLOAD' }
}

const applyStatusLogFrame = async (params: {
  frame: DmFrame
  fromAccountId: string
  ownAccountId: string
}): Promise<void> => {
  const { frame, fromAccountId, ownAccountId } = params
  const messageId = frame.messageId
  const message = await dbGetMessage(messageId)
  if (!message) {
    dmSetError(`MESSAGE_NOT_FOUND: 收到 ${frame.type} 但本地不存在消息 ${messageId}`)
    return
  }
  if (message.threadId !== fromAccountId) {
    dmSetError(`FRAME_SENDER_MISMATCH: ${frame.type} 来源与消息线程不一致 (${messageId})`)
    return
  }
  const contactRecord = await dbGetContact(fromAccountId)
  if (!contactRecord) {
    dmSetError(`CONTACT_NOT_FOUND: 未找到联系人 ${fromAccountId}，无法验证 ${frame.type}`)
    return
  }
  let ownKeys: ContactKeys
  try {
    ownKeys = await resolveContactKeys(contactRecord)
  } catch {
    dmSetError('E2EE_LOCKED: 端到端加密未解锁或联系人密钥无效，无法处理状态日志')
    return
  }
  const keys = ownKeys
  const rawLog = frame.log
  if (!rawLog) {
    dmSetError(`INVALID_LOG: ${frame.type} 缺少日志记录 (${messageId})`)
    return
  }
  const newLog = validateLogRecordShape(rawLog)
  if (!newLog) {
    dmSetError(`INVALID_LOG: 日志记录形状或 payloadHash 不合法 (${messageId})`)
    return
  }
  if (newLog.messageId !== messageId || newLog.signerAccountId !== fromAccountId) {
    dmSetError(`INVALID_LOG: 日志 messageId/signer 与帧不一致 (${messageId})`)
    return
  }
  const expectedType: DmLogType =
    frame.type === 'dm.ack'
      ? 'sent'
      : frame.type === 'dm.read'
        ? 'read'
        : frame.type === 'dm.edit'
          ? 'edit'
          : frame.type === 'dm.delete'
            ? 'delete'
            : 'recall'
  if (newLog.type !== expectedType) {
    dmSetError(`INVALID_LOG: 帧类型 ${frame.type} 与日志类型 ${newLog.type} 不一致 (${messageId})`)
    return
  }
  // 幂等：同 seq 日志已存在 → 只标记 delivered 并忽略
  const existingSame = await dbGetLog(messageId, newLog.seq)
  if (existingSame) {
    if (existingSame.hash === newLog.hash) {
      await markLogDelivered(messageId, newLog.seq, true)
    }
    return
  }
  // 角色校验：in 消息的 sent/read 是接收方（自己）的回执，不接受对端（发送方）代签。
  if (message.direction === 'in' && (newLog.type === 'sent' || newLog.type === 'read')) {
    dmSetError(`LOG_SIGNER_ROLE_MISMATCH: 对端不能签署接收方回执 (${messageId})`)
    return
  }
  const verified = await verifyAppendingLog({
    messageId,
    message,
    contact: contactRecord,
    ownAccountId,
    ownPublicKeySign: keys.publicKeySign,
    newLog,
  })
  if (!verified.ok) {
    dmSetError(`${verified.code}: ${verified.message} (${messageId})`)
    return
  }

  // 应用状态变更（按 type）
  const now = nowMs()
  let updated: DmMessage = { ...message, updatedAt: now }
  if (newLog.type === 'sent') {
    if (message.direction === 'out') {
      if (!isClearedState(message.state)) {
        updated.state = 'sent'
        updated.failedReason = undefined
      }
      clearAckTimer(messageId)
    }
  } else if (newLog.type === 'read') {
    if (message.direction === 'out') {
      if (!isClearedState(message.state)) {
        updated.state = 'read'
        updated.failedReason = undefined
      }
      clearAckTimer(messageId)
    }
  } else if (newLog.type === 'edit') {
    if (isClearedState(message.state)) {
      dmSetError(`INVALID_STATE: 已删除/撤回的消息不接受编辑 (${messageId})`)
      return
    }
    const payload = newLog.payload
    const envelope = payload.envelope
    if (!isPlainObject(envelope) || typeof payload.envelopeHash !== 'string') {
      dmSetError(`INVALID_EDIT: edit payload 缺少 envelope/envelopeHash (${messageId})`)
      return
    }
    if (computeEnvelopeHash(envelope) !== payload.envelopeHash) {
      dmSetError(`INVALID_EDIT: envelopeHash 与信封不匹配 (${messageId})`)
      return
    }
    const decoded = await resolveEditDecoded(envelope, keys.kemSecretKey)
    if (!decoded.ok) {
      dmSetError(`INVALID_EDIT: ${decoded.code} (${messageId})`)
      return
    }
    if (decoded.type === 'text') {
      updated = { ...updated, type: 'text', text: decoded.text, miniapp: undefined }
    } else {
      updated = {
        ...updated,
        type: 'miniapp',
        text: undefined,
        miniapp: {
          name: decoded.name,
          ...(decoded.description ? { description: decoded.description } : {}),
          ...(decoded.appId ? { appId: decoded.appId } : {}),
        },
      }
    }
    updated.envUpdatedAt = now
  } else if (newLog.type === 'delete' || newLog.type === 'recall') {
    updated = clearMessageContent(updated)
    updated.state = newLog.type === 'delete' ? 'deleted' : 'recalled'
    clearAckTimer(messageId)
  }

  await dbPutMessage(updated)
  await dbPutLog(toStoredLog(newLog, { delivered: true }))
  // 线程预览同步（edit 更新预览；其它状态变化保持 lastMessageAt）
  if (newLog.type === 'edit') {
    const thread = await resolveThread(message.threadId)
    if (thread) {
      await touchThread(message.threadId, {
        lastMessageAt: thread.lastMessageAt,
        lastPreview: previewOf(updated),
        unread: thread.unread,
      })
    }
  }
  await refreshThreadMessages(message.threadId)
  await refreshDmStore()
  dmPatchState({ lastError: null })
}

/**
 * 处理经 comm relay 投递的 DM 帧（`frame` 即 relay 的 `frame` 字段：`{type:'dm.message'|'dm.ack'|...}`）。
 * 也兼容旧形状 `{type:'dm.relay', fromAccountId, toAccountId, frame}`（探针/兼容）。
 * 锁定状态：帧入 inbox（去重 messageId+type+seq）并返回；解锁后 processPendingInbox 处理。
 */
export const handleDmRelayEvent = (payload: unknown): Promise<void> =>
  runSerial(async () => {
    const ownAccountId = getDmOwnAccountId()
    if (!ownAccountId) {
      return
    }
    if (!isPlainObject(payload)) {
      dmSetError('INVALID_DM_FRAME: 中继事件不是对象')
      return
    }
    let fromAccountId = ''
    let toAccountId = ''
    let rawFrame: unknown = payload
    if (isPlainObject(payload) && (payload as { type?: unknown }).type === 'dm.relay') {
      // 旧 wrapper 形状 `{type:'dm.relay', fromAccountId, toAccountId, frame}`
      const data = payload as Record<string, unknown>
      fromAccountId = typeof data.fromAccountId === 'string' ? data.fromAccountId : ''
      toAccountId = typeof data.toAccountId === 'string' ? data.toAccountId : ''
      rawFrame = data.frame
    }
    if (!fromAccountId || !toAccountId) {
      dmSetError('INVALID_DM_FRAME: 缺少 fromAccountId/toAccountId')
      return
    }
    if (toAccountId !== ownAccountId) {
      return
    }
    if (fromAccountId === ownAccountId) {
      dmSetError('INVALID_DM_FRAME: 忽略发往本人的自发送帧')
      return
    }
    const frame = validateFrameShape(rawFrame)
    if (!frame) {
      dmSetError('INVALID_DM_FRAME: 帧形状不合法')
      return
    }
    if (frame.fromAccountId !== fromAccountId || frame.toAccountId !== toAccountId) {
      dmSetError('INVALID_DM_FRAME: 帧内外层账号不一致')
      return
    }
    if (!isVaultUnlockedFor(ownAccountId)) {
      // 锁定：入 inbox（去重）
      const dedupeId = `${frame.messageId}:${frame.type}:${frame.log?.seq ?? 'nolog'}`
      if (await dbGetInbox(dedupeId)) {
        return
      }
      const item: DmInboxItem = {
        id: dedupeId,
        fromAccountId,
        frame,
        receivedAt: nowMs(),
      }
      await dbPutInbox(item)
      const inbox = await dbGetAllInbox()
      dmPatchState({ inboxCount: inbox.length })
      return
    }
    const wrapperCreatedAt = typeof (payload as Record<string, unknown>).createdAt === 'string'
      ? String((payload as Record<string, unknown>).createdAt)
      : undefined
    if (frame.type === 'dm.message') {
      await handleDmMessageFrame({ frame, fromAccountId, wrapperCreatedAt, ownAccountId })
      return
    }
    await applyStatusLogFrame({ frame, fromAccountId, ownAccountId })
  })

/** 处理锁定期间积压的 inbox（解锁后调用；按收到的顺序逐条处理）。 */
export const processPendingInbox = (): Promise<{ processed: number; remaining: number }> =>
  runSerial(async () => {
    const ownAccountId = getDmOwnAccountId()
    if (!ownAccountId || !isVaultUnlockedFor(ownAccountId)) {
      const inbox = await dbGetAllInbox()
      return { processed: 0, remaining: inbox.length }
    }
    const items = (await dbGetAllInbox()).sort((a, b) => a.receivedAt - b.receivedAt)
    let processed = 0
    for (const item of items) {
      const frame = validateFrameShape(item.frame)
      await dbDeleteInbox(item.id)
      if (!frame) {
        continue
      }
      try {
        if (frame.type === 'dm.message') {
          await handleDmMessageFrame({
            frame,
            fromAccountId: item.fromAccountId,
            ownAccountId,
          })
        } else {
          await applyStatusLogFrame({
            frame,
            fromAccountId: item.fromAccountId,
            ownAccountId,
          })
        }
        processed += 1
      } catch {
        // 单条帧失败不阻塞后续处理
      }
    }
    const remaining = (await dbGetAllInbox()).length
    await refreshDmStore()
    dmPatchState({ inboxCount: remaining })
    return { processed, remaining }
  })

// ---------------------------------------------------------------------------
// 发送
// ---------------------------------------------------------------------------

export type DmSendResult = {
  /** true = 对方在线已投递（或已收到 ack 状态 sent/read）；false = 失败（见 reason 与 message.state） */
  ok: boolean
  message: DmMessage
  reason?: string
  /** 已投递但对端 ack 尚未回达（state=sending）；非错误，稍后自动变 sent/read 或 8s 后 failed NO_ACK */
  pendingAck?: boolean
  /** 已 sent/read 但仍有未送达的续写状态日志（retryMessage 补发未全部送达时） */
  pendingDelivery?: boolean
}

const scheduleAckTimeout = (messageId: string): void => {
  clearAckTimer(messageId)
  const timer = setTimeout(() => {
    ackTimers.delete(messageId)
    void runSerial(async () => {
      const message = await dbGetMessage(messageId)
      if (!message || message.state !== 'sending') {
        return
      }
      const failed: DmMessage = { ...message, state: 'failed', failedReason: 'NO_ACK', updatedAt: nowMs() }
      await dbPutMessage(failed)
      await refreshThreadMessages(message.threadId)
      await refreshDmStore()
    })
  }, DM_ACK_TIMEOUT_MS)
  // Node 探针/后台环境不因等待 ack 阻止进程退出
  ;(timer as unknown as { unref?: () => void }).unref?.()
  ackTimers.set(messageId, timer)
}

const requireContactForSend = async (contactId: string): Promise<DmContact> => {
  const contact = await dbGetContact(contactId)
  if (!contact) {
    throw new DmError('CONTACT_NOT_FOUND', '联系人不存在或尚未添加')
  }
  if (!validateKeyPair(contact.kemPub, contact.signPub, contact.keyFingerprint)) {
    throw new DmError('CONTACT_KEY_INVALID', '联系人公钥不合法或指纹不匹配')
  }
  return contact
}

const relayAndFinalizeSend = async (params: {
  contactId: string
  frame: DmFrame
  messageId: string
  anchorSeq?: number
}): Promise<DmSendResult> => {
  const { contactId, frame, messageId } = params
  const relayed = await sendRelayFrame(contactId, frame)
  let message = (await dbGetMessage(messageId)) as DmMessage
  if (relayed.delivered) {
    await markLogDelivered(messageId, 0, true)
    // 已收到 ack 则保持 sent/read；否则保持 sending 并等待 ack 超时
    if (message.state === 'failed') {
      message = { ...message, state: 'sending', failedReason: undefined, updatedAt: nowMs() }
      await dbPutMessage(message)
    }
    if (message.state === 'sending') {
      scheduleAckTimeout(messageId)
    }
    await refreshThreadMessages(contactId)
    await refreshDmStore()
    const acked = message.state === 'sent' || message.state === 'read'
    return {
      ok: acked,
      message,
      ...(acked ? { reason: 'ACKED' } : { reason: 'WAITING_ACK', pendingAck: true }),
    }
  }
  const reason = relayed.reason ?? 'OFFLINE'
  if (message.state !== 'sent' && message.state !== 'read') {
    message = { ...message, state: 'failed', failedReason: reason, updatedAt: nowMs() }
    await dbPutMessage(message)
  }
  clearAckTimer(messageId)
  await refreshThreadMessages(contactId)
  await refreshDmStore()
  return { ok: false, message, reason }
}

/**
 * 发送文本消息（DM 信封 v1）。未解锁抛 E2EE_LOCKED（并打开解锁对话框）；
 * 联系人不存在抛 CONTACT_NOT_FOUND；离线/丢弃返回 ok:false 且 message.state='failed'。
 */
export const sendTextMessage = async (contactId: string, text: string): Promise<DmSendResult> => {
  const { accountId: ownAccountId } = await requireUnlockedKeys()
  if (typeof text !== 'string' || text.length === 0) {
    throw new DmError('E_VALIDATION', '消息内容不能为空')
  }
  if (text.length > 4096) {
    throw new DmError('E_VALIDATION', '消息内容过长（上限 4096 字符）')
  }
  const contact = await requireContactForSend(contactId)
  return runSerial(async () => {
    // 串行段内重新确认保险库仍解锁
    if (!isVaultUnlockedFor(ownAccountId)) {
      throw new DmError('E2EE_LOCKED', '端到端加密未解锁，请先输入交易密码解锁')
    }
    const keysNow = await resolveContactKeys(contact)
    const messageId = randomUuidV4()
    const createdAtIso = nowIso()
    const createdAtMs = Date.parse(createdAtIso) || nowMs()
    let envelope: Envelope
    try {
      envelope = await encryptEnvelope('dm', contact.kemPub, { kind: 'text', text })
    } catch (error) {
      const code = toE2eeErrorCode(error)
      if (code === 'ENVELOPE_TOO_LARGE') {
        throw new DmError('DM_FRAME_TOO_LARGE', '消息信封超过上限')
      }
      throw new DmError(code, error instanceof Error ? error.message : '加密失败')
    }
    const envelopeHash = computeEnvelopeHash(envelope)
    const anchor = createSignedLogRecord(keysNow.signSecretKey, {
      messageId,
      seq: 0,
      type: 'anchor',
      payload: {
        messageId,
        fromAccountId: ownAccountId,
        toAccountId: contactId,
        messageType: 'text',
        createdAt: createdAtIso,
        envelopeHash,
      },
      prevHash: '',
      signerAccountId: ownAccountId,
    })
    const message: DmMessage = {
      id: messageId,
      threadId: contactId,
      direction: 'out',
      state: 'sending',
      type: 'text',
      text,
      createdAt: createdAtMs,
      updatedAt: createdAtMs,
      envelope,
    }
    await dbPutMessage(message)
    await dbPutLog(toStoredLog(anchor, { delivered: false }))
    const thread = await resolveThread(contactId)
    await touchThread(contactId, {
      lastMessageAt: createdAtMs,
      lastPreview: previewOf(message),
      unread: thread?.unread ?? 0,
    })
    await refreshThreadMessages(contactId)
    await refreshDmStore()
    const frame = buildFrame('dm.message', messageId, ownAccountId, contactId, {
      createdAt: createdAtIso,
      envelope,
      log: anchor,
    })
    return relayAndFinalizeSend({ contactId, frame, messageId })
  })
}

/**
 * 发送小程序消息：payload `{kind:'miniapp', name, description, html}`（≤4MB HTML）。
 * 本地 appId 必须存在于小程序库；HTML 超 4MB / 信封或帧超限稳定抛 DM_FRAME_TOO_LARGE。
 */
export const sendMiniAppMessage = async (contactId: string, appId: string): Promise<DmSendResult> => {
  const { accountId: ownAccountId } = await requireUnlockedKeys()
  if (typeof appId !== 'string' || appId.trim().length === 0) {
    throw new DmError('E_VALIDATION', '需要 appId（本地小程序 id）')
  }
  const record = await getMiniApp(appId.trim())
  if (!record) {
    throw new DmError('MINIAPP_NOT_FOUND', '本地小程序不存在')
  }
  if (utf8ByteLength(record.html) > MAX_HTML_APP_BYTES) {
    throw new DmError('DM_FRAME_TOO_LARGE', '小程序 HTML 超过 4MB 上限', { maxBytes: MAX_HTML_APP_BYTES })
  }
  const contact = await requireContactForSend(contactId)
  return runSerial(async () => {
    if (!isVaultUnlockedFor(ownAccountId)) {
      throw new DmError('E2EE_LOCKED', '端到端加密未解锁，请先输入交易密码解锁')
    }
    const keysNow = await resolveContactKeys(contact)
    const messageId = randomUuidV4()
    const createdAtIso = nowIso()
    const createdAtMs = Date.parse(createdAtIso) || nowMs()
    const description = record.description ?? ''
    const payload = { kind: 'miniapp', name: record.name, description, html: record.html }
    let envelope: Envelope
    try {
      envelope = await encryptEnvelope('dm', contact.kemPub, payload)
    } catch (error) {
      const code = toE2eeErrorCode(error)
      if (code === 'ENVELOPE_TOO_LARGE') {
        throw new DmError('DM_FRAME_TOO_LARGE', '小程序消息信封超过上限')
      }
      throw new DmError(code, error instanceof Error ? error.message : '加密失败')
    }
    const envelopeHash = computeEnvelopeHash(envelope)
    const anchor = createSignedLogRecord(keysNow.signSecretKey, {
      messageId,
      seq: 0,
      type: 'anchor',
      payload: {
        messageId,
        fromAccountId: ownAccountId,
        toAccountId: contactId,
        messageType: 'miniapp',
        createdAt: createdAtIso,
        envelopeHash,
      },
      prevHash: '',
      signerAccountId: ownAccountId,
    })
    const miniapp: DmMiniAppAttachment = {
      name: record.name,
      ...(description ? { description } : {}),
      appId: record.id,
    }
    const message: DmMessage = {
      id: messageId,
      threadId: contactId,
      direction: 'out',
      state: 'sending',
      type: 'miniapp',
      miniapp,
      createdAt: createdAtMs,
      updatedAt: createdAtMs,
      envelope,
    }
    await dbPutMessage(message)
    await dbPutLog(toStoredLog(anchor, { delivered: false }))
    const thread = await resolveThread(contactId)
    await touchThread(contactId, {
      lastMessageAt: createdAtMs,
      lastPreview: previewOf(message),
      unread: thread?.unread ?? 0,
    })
    await refreshThreadMessages(contactId)
    await refreshDmStore()
    const frame = buildFrame('dm.message', messageId, ownAccountId, contactId, {
      createdAt: createdAtIso,
      envelope,
      log: anchor,
    })
    // 帧上限预检（含锚点日志签名 ~4.4KB）：超限抛 DM_FRAME_TOO_LARGE 并回滚消息为 failed
    const frameBytes = utf8ByteLength(JSON.stringify(frame))
    if (frameBytes > DM_SAFE_FRAME_BYTES) {
      const failed: DmMessage = {
        ...message,
        state: 'failed',
        failedReason: 'DM_FRAME_TOO_LARGE',
        updatedAt: nowMs(),
      }
      await dbPutMessage(failed)
      await refreshThreadMessages(contactId)
      await refreshDmStore()
      throw new DmError('DM_FRAME_TOO_LARGE', '小程序消息帧超过中继上限', {
        bytes: frameBytes,
        maxBytes: DM_SAFE_FRAME_BYTES,
      })
    }
    try {
      return await relayAndFinalizeSend({ contactId, frame, messageId })
    } catch (error) {
      if (error instanceof DmError && error.code === 'DM_FRAME_TOO_LARGE') {
        const failed: DmMessage = {
          ...message,
          state: 'failed',
          failedReason: 'DM_FRAME_TOO_LARGE',
          updatedAt: nowMs(),
        }
        await dbPutMessage(failed)
        await refreshThreadMessages(contactId)
        await refreshDmStore()
      }
      throw error
    }
  })
}

// ---------------------------------------------------------------------------
// 本地状态变更 actions（发送方编辑/删除/撤回/重试；接收方 markThreadRead）
// ---------------------------------------------------------------------------

/**
 * P1-新A（白名单）：failed 消息仅当「失败原因是服务端明确返回 delivered:false → ONLINE/OFFLINE」
 * 即 OFFLINE / DROPPED，且锚点未标记 delivered 时，才视为确认未投递（可删除/撤回）。
 * NO_ACK、DM_NETWORK、限流/超时/5xx/未知 code、DECRYPT_FAILED、INVALID_MINIAPP、DM_FRAME_TOO_LARGE
 * 等一律视为「响应未知 / 可能已送达」→ 拒绝 delete/recall；UI 与服务层共用本判定避免口径漂移。
 */
export const isFailedAckConfirmedUndelivered = (
  message: Pick<DmMessage, 'state' | 'failedReason'>,
  anchorDelivered?: boolean
): boolean => {
  if (message.state !== 'failed') {
    return false
  }
  if (anchorDelivered === true) {
    return false
  }
  return message.failedReason === 'OFFLINE' || message.failedReason === 'DROPPED'
}

const requireOwnOutMessage = async (
  messageId: string,
  action: 'edit' | 'delete' | 'recall'
): Promise<{ message: DmMessage; contact: DmContact; keys: ContactKeys; ownAccountId: string }> => {
  const { accountId: ownAccountId } = await requireUnlockedKeys()
  const message = await dbGetMessage(messageId)
  if (!message) {
    throw new DmError('NOT_FOUND', '消息不存在')
  }
  if (message.direction !== 'out') {
    throw new DmError('E_FORBIDDEN', '仅本人发出的消息可以执行该操作')
  }
  if (isClearedState(message.state)) {
    throw new DmError('E_STATE', '消息已删除或已撤回，状态不允许该操作')
  }
  // P1-1：sending 态（锚点已投递但 sent ack 未回）不允许编辑/删除/撤回：
  // 此时对端尚未签署 seq=1 sent 日志，本地追加 seq=1 的 edit/delete/recall 会造成日志链分叉。
  if (message.state === 'sending') {
    throw new DmError('E_STATE', '消息正在发送中，请等待送达后再操作')
  }
  if (action === 'edit' && message.state === 'failed') {
    throw new DmError('E_STATE', '发送失败的消息不能编辑，请先重试或删除')
  }
  if (message.state === 'failed') {
    // P1-新A：只有服务端明确确认未投递（OFFLINE/DROPPED 且锚点未 delivered）的 failed 才允许
    // delete/recall；其余失败（NO_ACK、DM_NETWORK、限流/超时/5xx 等响应未知）对端可能已收到并
    // 签署 seq=1 sent，本地追加 seq=1 的 delete/recall 会与对端 sent 碰撞导致双端链分叉。
    const logs = await loadStoredLogs(messageId)
    const anchor = logs.find((log) => log.seq === 0 && log.type === 'anchor')
    if (!isFailedAckConfirmedUndelivered(message, anchor?.delivered)) {
      throw new DmError('E_STATE', '消息可能已被对方收到但未确认送达，请先重试确认后再操作')
    }
  }
  const contact = await dbGetContact(message.threadId)
  if (!contact) {
    throw new DmError('CONTACT_NOT_FOUND', '联系人不存在')
  }
  const keys = await resolveContactKeys(contact)
  return { message, contact, keys, ownAccountId }
}

/** 追加一条本地签名的日志（seq=链尾+1），保存为 delivered:false，返回记录与更新后的消息。 */
const appendOwnLog = async (params: {
  message: DmMessage
  keys: ContactKeys
  ownAccountId: string
  contact: DmContact
  type: DmLogType
  payload: Record<string, unknown>
}): Promise<{ record: DmLogRecord; message: DmMessage }> => {
  const { message, keys, ownAccountId, contact, type, payload } = params
  const existing = await loadStoredLogs(message.id)
  if (existing.length === 0) {
    throw new DmError('LOG_MISSING_ANCHOR', '消息缺少锚点日志')
  }
  const last = existing[existing.length - 1]
  const record = createSignedLogRecord(keys.signSecretKey, {
    messageId: message.id,
    seq: (last?.seq ?? -1) + 1,
    type,
    payload,
    prevHash: last?.hash ?? '',
    signerAccountId: ownAccountId,
  })
  // 追加前自检链（含角色/prevHash/签名）
  const verified = await verifyAppendingLog({
    messageId: message.id,
    message,
    contact,
    ownAccountId,
    ownPublicKeySign: keys.publicKeySign,
    newLog: record,
  })
  if (!verified.ok) {
    throw new DmError(verified.code, verified.message)
  }
  await dbPutLog(toStoredLog(record, { delivered: false }))
  return { record, message }
}

/**
 * 标记线程已读：unread=0；对本线程所有 direction='in' 且尚未有 read 日志的消息追加 read 日志
 * （signer=own 接收方），并经中继回 dm.read 帧（失败则 delivered=false 保留待 retry）。
 */
export const markThreadRead = async (
  contactId: string
): Promise<{ ok: boolean; count: number }> => {
  const { accountId: ownAccountId } = await requireUnlockedKeys()
  return runSerial(async () => {
    if (!isVaultUnlockedFor(ownAccountId)) {
      throw new DmError('E2EE_LOCKED', '端到端加密未解锁，请先输入交易密码解锁')
    }
    const thread = await resolveThread(contactId)
    if (thread) {
      await touchThread(contactId, {
        lastMessageAt: thread.lastMessageAt,
        lastPreview: thread.lastPreview,
        unread: 0,
      })
    }
    const contact = await dbGetContact(contactId)
    const keysNow = contact ? await resolveContactKeys(contact) : null
    const messages = (await dbGetAllMessages()).filter(
      (message) => message.threadId === contactId && message.direction === 'in'
    )
    let count = 0
    for (const message of messages) {
      if (isClearedState(message.state) || message.state === 'failed' || message.state === 'sending') {
        continue
      }
      const logs = await loadStoredLogs(message.id)
      if (logs.some((log) => log.type === 'read')) {
        continue
      }
      if (!contact || !keysNow) {
        continue
      }
      const at = nowIso()
      try {
        // P1-新B：新 read 日志先落盘为 delivered:false（不直接发送）；随后统一按 seq 顺序 flush，
        // 若此前仍有未送达的 sent ack 等日志，本 read 会排在它们之后发送，不会出现 seq gap。
        await appendOwnLog({
          message,
          keys: keysNow,
          ownAccountId,
          contact,
          type: 'read',
          payload: { at },
        })
        count += 1
      } catch (error) {
        dmSetError(error instanceof Error ? error.message : '追加已读日志失败')
      }
    }
    // P1-2 / P1-新B：按 seq 升序补发本线程所有 in 消息的未送达续写日志（含 sent ack 与刚追加的 read）
    if (contact) {
      for (const message of messages) {
        if (isClearedState(message.state) || message.state === 'failed' || message.state === 'sending') {
          continue
        }
        const logsNow = await loadStoredLogs(message.id)
        if (pendingContinuationLogs(logsNow, message.direction).length > 0) {
          await flushMessageContinuationLogs({
            message,
            contactId,
            ownAccountId,
            logs: logsNow,
          })
        }
      }
    }
    await refreshThreadMessages(contactId)
    await refreshDmStore()
    return { ok: true, count }
  })
}

/** 编辑本人已发送的文本消息（新信封写入 edit 日志 payload；对端解密校验后更新）。 */
export const editMessage = async (messageId: string, text: string): Promise<{ ok: boolean; message: DmMessage }> => {
  if (typeof text !== 'string' || text.length === 0) {
    throw new DmError('E_VALIDATION', '消息内容不能为空')
  }
  if (text.length > 4096) {
    throw new DmError('E_VALIDATION', '消息内容过长（上限 4096 字符）')
  }
  return runSerial(async () => {
    const { message, contact, keys, ownAccountId } = await requireOwnOutMessage(messageId, 'edit')
    let envelope: Envelope
    try {
      envelope = await encryptEnvelope('dm', contact.kemPub, { kind: 'text', text })
    } catch (error) {
      const code = toE2eeErrorCode(error)
      throw new DmError(code, error instanceof Error ? error.message : '加密失败')
    }
    const envelopeHash = computeEnvelopeHash(envelope)
    const at = nowIso()
    await appendOwnLog({
      message,
      keys,
      ownAccountId,
      contact,
      type: 'edit',
      payload: { envelope, envelopeHash, at },
    })
    const updated: DmMessage = {
      ...message,
      type: 'text',
      text,
      miniapp: undefined,
      envelope,
      envUpdatedAt: nowMs(),
      updatedAt: nowMs(),
    }
    await dbPutMessage(updated)
    const thread = await resolveThread(message.threadId)
    if (thread) {
      await touchThread(message.threadId, {
        lastMessageAt: thread.lastMessageAt,
        lastPreview: previewOf(updated),
        unread: thread.unread,
      })
    }
    // P1-新B：新增 edit 日志后按 seq 顺序 flush（若此前有未送达日志，先补发旧的；旧日志未送达时不发送新日志，
    // 避免对端 seq gap 拒收后新日志被标 delivered 而永久丢失）。返回值不阻塞本地状态（already updated）。
    await flushMessageContinuationLogs({
      message: updated,
      contactId: contact.accountId,
      ownAccountId,
    })
    await refreshThreadMessages(message.threadId)
    await refreshDmStore()
    return { ok: true, message: updated }
  })
}

const mutateMessageState = async (
  messageId: string,
  type: 'delete' | 'recall'
): Promise<{ ok: boolean; message: DmMessage }> => {
  return runSerial(async () => {
    const { message, contact, keys, ownAccountId } = await requireOwnOutMessage(
      messageId,
      type === 'delete' ? 'delete' : 'recall'
    )
    const at = nowIso()
    await appendOwnLog({
      message,
      keys,
      ownAccountId,
      contact,
      type,
      payload: { at },
    })
    const updated: DmMessage = {
      ...clearMessageContent(message),
      state: type === 'delete' ? 'deleted' : 'recalled',
      updatedAt: nowMs(),
    }
    await dbPutMessage(updated)
    clearAckTimer(messageId)
    // P1-新B：delete/recall 新日志按 seq 顺序 flush（有更早未送达日志时先补发旧的，不跳过它们直接发新日志）
    await flushMessageContinuationLogs({
      message: updated,
      contactId: contact.accountId,
      ownAccountId,
    })
    await refreshThreadMessages(message.threadId)
    await refreshDmStore()
    return { ok: true, message: updated }
  })
}

/** 删除本人消息（本地清空正文 + 追加 delete 日志 + 通知对端；仅 out）。 */
export const deleteMessage = (messageId: string): Promise<{ ok: boolean; message: DmMessage }> =>
  mutateMessageState(messageId, 'delete')

/** 撤回本人消息（本地清空正文 + 追加 recall 日志 + 通知对端；仅 out）。 */
export const recallMessage = (messageId: string): Promise<{ ok: boolean; message: DmMessage }> =>
  mutateMessageState(messageId, 'recall')

/**
 * 未送达的续写日志（seq>0 且 delivered!==true）。
 * - out 消息的 `sent` 来自对端 ack（本地无需重发），其余 read/edit/delete/recall 由本地签需补发；
 * - in 消息的 `sent` 是本地接收方回执（ack 发送失败时需补发）。
 */
const pendingContinuationLogs = (logs: StoredDmLog[], direction: DmMessage['direction']): StoredDmLog[] =>
  logs
    .filter(
      (log) =>
        log.seq > 0 &&
        log.delivered !== true &&
        !(direction === 'out' && log.type === 'sent')
    )
    .sort((a, b) => a.seq - b.seq)

/**
 * P1-新B：按 seq 严格升序补发未送达续写日志（read/edit/delete/recall；in 消息还含 sent ack）。
 * - 发送前门控：该 seq 之前的所有日志必须 delivered===true；遇到第一条未投递即停止，不发送后续 seq
 *   （对端 verifyAppendingLog 要求 prevHash 连续，gap 会静默拒收并让后发日志永远丢失）；
 * - 仅当 relay delivered 才标 delivered=true；失败保留 delivered:false，交给下一次按序 flush。
 * 返回 `{ sent, pending }`（pending=仍未送达的续写日志数）。
 */
const flushMessageContinuationLogs = async (params: {
  message: DmMessage
  contactId: string
  ownAccountId: string
  logs?: StoredDmLog[]
}): Promise<{ sent: number; pending: number }> => {
  const { message, contactId, ownAccountId } = params
  const logs = params.logs ?? (await loadStoredLogs(message.id))
  const sorted = [...logs].sort((a, b) => a.seq - b.seq)
  let sent = 0
  let pending = 0
  let blocked = false
  for (const log of sorted) {
    if (log.seq === 0) {
      continue
    }
    if (log.delivered === true) {
      continue
    }
    // out 消息的 sent 由对端签，不可由本地重发；若未送达（异常态）后续日志也不能乱序发送
    if (message.direction === 'out' && log.type === 'sent') {
      blocked = true
      continue
    }
    if (blocked) {
      pending += 1
      continue
    }
    const frame = buildFrameFromLog(message, ownAccountId, contactId, stripStoredLog(log))
    if (!frame) {
      blocked = true
      pending += 1
      continue
    }
    const relayed = await sendRelayFrame(contactId, frame)
    if (relayed.delivered) {
      await markLogDelivered(message.id, log.seq, true)
      sent += 1
    } else {
      blocked = true
      pending += 1
    }
  }
  return { sent, pending }
}

/**
 * P1-2：对方上线后补发所有未送达的续写日志（out 消息的 read/edit/delete/recall；
 * 以及 in 消息的 read 回执）。可由 SSE 重连、isContactOnline(true) 或 UI 重试触发。
 * 返回 `{ attempted, delivered }`。
 */
export const flushPendingStatusLogs = (contactId?: string): Promise<{ attempted: number; delivered: number }> =>
  runSerial(async () => {
    const ownAccountId = getDmOwnAccountId()
    if (!ownAccountId || !isVaultUnlockedFor(ownAccountId)) {
      return { attempted: 0, delivered: 0 }
    }
    const messages = (await dbGetAllMessages()).filter(
      (message) => !contactId || message.threadId === contactId
    )
    let attempted = 0
    let delivered = 0
    for (const message of messages) {
      const logs = await loadStoredLogs(message.id)
      const pending = pendingContinuationLogs(logs, message.direction)
      if (pending.length === 0) {
        continue
      }
      attempted += pending.length
      // read 是接收方（in 消息）签的；edit/delete/recall 是发送方（out 消息）签的
      const result = await flushMessageContinuationLogs({
        message,
        contactId: message.threadId,
        ownAccountId,
        logs,
      })
      delivered += result.sent
    }
    if (attempted > 0) {
      await refreshDmStore()
    }
    return { attempted, delivered }
  })

/**
 * 重试本人 out 消息：state=failed 时重发锚点（以及所有未送达续写日志）；
 * 对已 sent/read 但存在未送达续写日志（离线 edit/delete/recall）的消息同样可补发这些日志。
 * 对方在线 → 回到 sending（等待 ack）或保持 sent/read；仍离线 → 保持原状。
 */
export const retryMessage = async (messageId: string): Promise<DmSendResult> => {
  const { accountId: ownAccountId } = await requireUnlockedKeys()
  return runSerial(async () => {
    if (!isVaultUnlockedFor(ownAccountId)) {
      throw new DmError('E2EE_LOCKED', '端到端加密未解锁，请先输入交易密码解锁')
    }
    const message = await dbGetMessage(messageId)
    if (!message) {
      throw new DmError('NOT_FOUND', '消息不存在')
    }
    if (message.direction !== 'out') {
      throw new DmError('E_FORBIDDEN', '仅本人发出的消息可以重试')
    }
    const logs = await loadStoredLogs(messageId)
    const pendingLogs = pendingContinuationLogs(logs, message.direction)
    // 已删除/撤回但 delete/recall 日志尚未送达（离线操作）→ 允许补发
    if (isClearedState(message.state) && pendingLogs.length === 0) {
      throw new DmError('E_STATE', '消息已删除或已撤回，状态不允许该操作')
    }
    if (message.state !== 'failed' && pendingLogs.length === 0) {
      throw new DmError('E_STATE', '只有发送失败或存在未送达状态日志的消息可以重试')
    }
    const contact = await dbGetContact(message.threadId)
    if (!contact || !validateKeyPair(contact.kemPub, contact.signPub, contact.keyFingerprint)) {
      throw new DmError('CONTACT_NOT_FOUND', '联系人不存在或公钥无效')
    }
    // 非 failed（sent/read/deleted/recalled）：仅补发未送达续写日志（不重发锚点、不改状态）
    if (message.state !== 'failed') {
      const result = await flushMessageContinuationLogs({
        message,
        contactId: contact.accountId,
        ownAccountId,
        logs,
      })
      const current = (await dbGetMessage(messageId)) as DmMessage
      await refreshThreadMessages(contact.accountId)
      await refreshDmStore()
      return {
        ok: result.pending === 0,
        message: current,
        ...(result.pending > 0 ? { reason: 'WAITING_DELIVERY', pendingDelivery: true } : {}),
      }
    }
    const anchor = logs.find((log) => log.seq === 0 && log.type === 'anchor')
    if (!anchor) {
      throw new DmError('LOG_MISSING_ANCHOR', '消息缺少锚点日志，无法重试')
    }
    const anchorDelivered = anchor.delivered === true
    // 锚点帧需要信封：文本消息可从本地明文重新加密（与旧信封不同但消息仍同一 messageId）
    // 但锚点 payload 绑定 envelopeHash → 必须复用原 envelope；发送方本地已保存 envelope。
    const anchorFrame = buildFrameFromLog(
      message,
      ownAccountId,
      contact.accountId,
      stripStoredLog(anchor),
      message.envelope
    )
    if (!anchorFrame) {
      throw new DmError('LOG_MISSING_ENVELOPE', '消息缺少信封，无法重发')
    }
    // 先恢复 sending 以等待 ack；若 relay 失败会重新标 failed
    const restoring: DmMessage = {
      ...message,
      state: 'sending',
      failedReason: undefined,
      updatedAt: nowMs(),
    }
    await dbPutMessage(restoring)
    const anchorResult = await sendRelayFrame(contact.accountId, anchorFrame)
    let current = (await dbGetMessage(messageId)) as DmMessage
    if (anchorResult.delivered) {
      await markLogDelivered(messageId, 0, true)
      if (current.state === 'failed') {
        current = { ...current, state: 'sending', failedReason: undefined, updatedAt: nowMs() }
        await dbPutMessage(current)
      }
      if (current.state === 'sending') {
        scheduleAckTimeout(messageId)
      }
      // 重发所有未送达的续写日志（read/edit/delete/recall；sent 由接收方回 ack 不需要重发），
      // P1-新B：严格按 seq 升序门控，遇到第一条未送达即停止，不跳过它发送后续 seq。
      await flushMessageContinuationLogs({
        message,
        contactId: contact.accountId,
        ownAccountId,
        logs,
      })
      current = (await dbGetMessage(messageId)) as DmMessage
      await refreshThreadMessages(contact.accountId)
      await refreshDmStore()
      return {
        ok: current.state === 'sent' || current.state === 'read',
        message: current,
        ...(current.state === 'sending' ? { reason: 'WAITING_ACK' } : {}),
      }
    }
    const reason = anchorResult.reason ?? (anchorDelivered ? 'NO_ACK' : 'OFFLINE')
    if (current.state !== 'sent' && current.state !== 'read') {
      current = { ...current, state: 'failed', failedReason: reason, updatedAt: nowMs() }
      await dbPutMessage(current)
    }
    clearAckTimer(messageId)
    await refreshThreadMessages(contact.accountId)
    await refreshDmStore()
    return { ok: false, message: current, reason }
  })
}

// ---------------------------------------------------------------------------
// 查询
// ---------------------------------------------------------------------------

export const listThreads = async (): Promise<DmThread[]> => {
  const threads = await dbGetAllThreads()
  return sortThreads(threads)
}

export type DmThreadSummary = {
  accountId: string
  username: string
  displayName: string
  lastMessageAt: number
  lastPreview?: string
  unread: number
}

/** 线程 + 联系人信息（工具/UI 列表用；不含公钥） */
export const listThreadSummaries = async (): Promise<DmThreadSummary[]> => {
  const [threads, contacts] = await Promise.all([dbGetAllThreads(), dbGetAllContacts()])
  const contactMap = new Map(contacts.map((contact) => [contact.accountId, contact]))
  return sortThreads(threads).map((thread) => {
    const contact = contactMap.get(thread.accountId)
    return {
      accountId: thread.accountId,
      username: contact?.username ?? thread.accountId,
      displayName: contact?.displayName ?? contact?.username ?? thread.accountId,
      lastMessageAt: thread.lastMessageAt,
      ...(thread.lastPreview !== undefined ? { lastPreview: thread.lastPreview } : {}),
      unread: thread.unread,
    }
  })
}

/** 读取线程消息（createdAt 升序；limit 取最近 N 条，缺省全部）。 */
export const getMessages = async (
  contactId: string,
  options: { limit?: number } = {}
): Promise<DmMessage[]> => {
  const all = await dbGetAllMessages()
  const list = sortMessages(all.filter((message) => message.threadId === contactId))
  if (options.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0) {
    return list.slice(-Math.floor(options.limit))
  }
  return list
}

export type DmMessageStatus = {
  message: DmMessage
  logs: Array<{
    seq: number
    type: DmLogType
    signerAccountId: string
    delivered?: boolean
    hash: string
  }>
  chainValid: boolean
  chainError?: string
}

/** 消息状态与日志链摘要（含本地链复验）。 */
export const getMessageStatus = async (messageId: string): Promise<DmMessageStatus> => {
  const message = await dbGetMessage(messageId)
  if (!message) {
    throw new DmError('NOT_FOUND', '消息不存在')
  }
  const stored = await loadStoredLogs(messageId)
  const ownAccountId = getDmOwnAccountId()
  let chainValid = false
  let chainError: string | undefined
  const contact = ownAccountId ? (await dbGetContact(message.threadId)) ?? null : null
  if (ownAccountId && contact && isVaultUnlockedFor(ownAccountId)) {
    try {
      const ownKeys = await resolveContactKeys(contact)
      const resolver = makeSignResolver(ownAccountId, ownKeys.publicKeySign, contact)
      const check = verifyLogChain(stored.map(stripStoredLog), resolver)
      chainValid = check.ok
      if (!check.ok) {
        chainError = `${check.code}: ${check.message}`
      }
    } catch {
      chainError = 'E2EE_LOCKED'
    }
  } else {
    chainError = 'E2EE_LOCKED'
  }
  return {
    message,
    logs: stored.map((log) => ({
      seq: log.seq,
      type: log.type,
      signerAccountId: log.signerAccountId,
      ...(log.delivered !== undefined ? { delivered: log.delivered } : {}),
      hash: log.hash,
    })),
    chainValid,
    ...(chainError ? { chainError } : {}),
  }
}

/** 未读总数（所有线程 unread 之和）。 */
export const getUnreadTotal = async (): Promise<number> => {
  const threads = await dbGetAllThreads()
  return threads.reduce((sum, thread) => sum + Math.max(0, thread.unread || 0), 0)
}

/**
 * 发送方是否在线（推断：comm WS 在线且最近一次 relay 到该账号成功；无服务端 online 接口）：
 * 在线时自动补发该线程未送达的状态日志（read/edit/delete/recall）。
 */
export const isContactOnline = async (accountId: string): Promise<boolean> => {
  const { isCommOnline } = await import('../comm/index.js')
  if (!isCommOnline()) {
    return false
  }
  if (lastRelayOnline.has(accountId)) {
    void flushPendingStatusLogs(accountId).catch(() => {})
    return true
  }
  return false
}

// ---------------------------------------------------------------------------
// 生命周期
// ---------------------------------------------------------------------------

const lastRelayOnline = new Set<string>()
let initialized = false
let unregisterRelay: (() => void) | null = null
let unsubscribeKeyring: (() => void) | null = null
let unsubscribeHive: (() => void) | null = null
let lastHiveAccountId: string | null = null

const reloadFromDb = async (): Promise<void> => {
  await refreshDmStore()
  dmPatchState({ loading: false })
}

/**
 * 初始化 DM 服务（幂等）：
 * - 注册 dm-relay 监听器（someevents 分发）；
 * - 订阅 hive session 变化：登出/切账号清内存态并重载（DB 保留）；
 * - 订阅 keyring：解锁后自动处理锁定期间积压的 inbox；
 * - 载入 contacts/threads 并（若已解锁）处理 inbox。
 */
export const initDmService = (): Promise<void> => {
  if (initialized) {
    return reloadFromDb().catch(() => {})
  }
  initialized = true
  initContactHandshake()
  unregisterRelay = addRelayListener(async (envelope) => {
    const frameType =
      envelope.frame && typeof envelope.frame === 'object' && typeof envelope.frame.type === 'string'
        ? envelope.frame.type
        : ''
    if (frameType.startsWith('dm.')) {
      await handleDmRelayEvent({
        type: 'dm.relay',
        fromAccountId: envelope.fromAccountId,
        toAccountId: getDmOwnAccountId() ?? '',
        frame: envelope.frame,
      })
    } else if (frameType.startsWith('contact.')) {
      await handleContactFrame(envelope.fromAccountId, envelope.frame)
    }
  })
  unsubscribeKeyring = subscribeVault((vault) => {
    if (vault) {
      void processPendingInbox().catch(() => {})
    }
  })
  lastHiveAccountId = getHiveToken() ? useHiveSession.getState().account?.id ?? null : null
  unsubscribeHive = useHiveSession.subscribe((state) => {
    const nextAccountId = getHiveToken() ? state.account?.id ?? null : null
    if (nextAccountId === lastHiveAccountId) {
      return
    }
    lastHiveAccountId = nextAccountId
    // 切账号/登出：清内存态（keyring 已由 trade store 同步清空/更新；这里再保底清空）
    clearAllAckTimers()
    dmResetState()
    if (nextAccountId) {
      void reloadFromDb().catch(() => {})
    }
  })
  void (async () => {
    try {
      await reloadFromDb()
      const ownAccountId = getDmOwnAccountId()
      if (ownAccountId && isVaultUnlockedFor(ownAccountId)) {
        await processPendingInbox()
      }
    } catch (error) {
      dmSetError(error instanceof Error ? error.message : 'DM 服务初始化失败')
    }
  })()
  return Promise.resolve()
}

/** 测试/探针用：停止 DM 服务（注销监听与订阅，清内存状态；DB 保留）。 */
export const stopDmService = (): void => {
  if (!initialized) {
    return
  }
  initialized = false
  unregisterRelay?.()
  unregisterRelay = null
  unsubscribeKeyring?.()
  unsubscribeKeyring = null
  unsubscribeHive?.()
  unsubscribeHive = null
  clearAllAckTimers()
  dmResetState()
}

/** 供探针：当前是否已初始化 */
export const isDmServiceInitialized = (): boolean => initialized

export { dmGetState, sortContacts, DM_SAFE_FRAME_BYTES, addContact }
export type { DmContact, DmThread, DmMessage, DmLogType }
