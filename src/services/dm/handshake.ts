/**
 * 联系人与握手（微信式，零存储通讯 v1 契约 §4）：
 * - 二维码/名片只含账号链接：`<origin>/#/add?u=<username>`（不含任何公钥）；
 * - 加好友：A 输入 username → `/api/chat/users?q=` 查账号 → 生成全新随机 ML-KEM-768 + ML-DSA-65 密钥对
 *   → relay `contact.hello`（新 sign 私钥签规范串）→ 对方在线同意回 `contact.accept` → 双方 SAS
 *   → 写本地 contacts（私钥用交易密码 KEK 包裹存 IndexedDB `fde2e-dm:<owner>.contacts`）；
 * - 拒绝 `contact.reject`；离线提示「对方不在线，通道建立失败」；删除联系人删私钥，重加换新钥；
 * - 无密钥注册、无服务端公钥目录。
 */
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha3_256 } from '@noble/hashes/sha3.js'
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js'
import {
  base64UrlToBytes,
  bytesToBase64Url,
  concatBytes,
  utf8,
  utf8Decode,
  utf8ByteLength,
  generateKeyPair,
  randomNonce,
  signCanonical,
  verifyCanonicalSignature,
  validateKemPublicKey,
  validateSignPublicKey,
  deriveLocalVaultKek,
  wrapSecret,
  unlockKeyPair,
  keyFingerprint,
} from '../e2ee/index.js'
import { getUnlockedVault } from '../e2ee/vaultSession.js'
import { addRelayListener, sendRelay, type RelayEnvelope } from '../comm/index.js'
import { lookupTradeUsers } from '../trade/api.js'
import { getHiveToken, useHiveSession } from '../hive.js'
import {
  dbDeleteHandshake,
  dbGetAllHandshakes,
  dbGetContact,
  dbGetHandshake,
  dbPutContact,
  dbPutHandshake,
} from './dmDb.js'
import { refreshDmStore, dmSetError, dmPatchState } from './store.js'
import { DmError } from './errors.js'
import type {
  ContactAcceptFrame,
  ContactHelloFrame,
  ContactRejectFrame,
  DmContact,
  DmHandshakeRecord,
} from './types.js'

export const CONTACT_HELLO_SIGN_PREFIX = 'fde2e-contact-hello-v1'
export const CONTACT_ACCEPT_SIGN_PREFIX = 'fde2e-contact-accept-v1'
export const CONTACT_REJECT_SIGN_PREFIX = 'fde2e-contact-reject-v1'
export const CONTACT_KEM_CONFIRMATION_INFO = 'fde2e-contact-accept-kem-v1'
export const CONTACT_KEM_CONFIRMATION_VERSION = 1

/** 当前站点 origin（二维码账号链接用；优先 window.location.origin） */
export const chatOrigin = (): string => {
  const loc = (globalThis as { location?: { origin?: string } }).location
  if (loc && typeof loc.origin === 'string' && /^https?:\/\//.test(loc.origin)) {
    return loc.origin.replace(/\/+$/, '')
  }
  return 'https://chat.fde2e.com'
}

/** 账号链接（二维码/名片唯一内容）：`<origin>/#/add?u=<username>` */
export const buildAccountAddLink = (username: string, origin?: string): string => {
  const normalized = typeof username === 'string' ? username.trim() : ''
  if (!normalized) {
    throw new DmError('E_VALIDATION', 'username 不能为空')
  }
  const base = (origin ?? chatOrigin()).replace(/\/+$/, '')
  return `${base}/#/add?u=${encodeURIComponent(normalized)}`
}

export type ContactAddLink = { kind: 'fde2e-contact-link'; username: string }

/** 解析账号链接（`<origin>/#/add?u=<username>`；也接受对象 {kind,username}）；非法抛 E_VALIDATION */
export const parseContactLink = (payload: unknown): ContactAddLink => {
  let username = ''
  if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>
    if (record.kind !== undefined && record.kind !== 'fde2e-contact-link') {
      throw new DmError('E_VALIDATION', '联系人二维码仅支持账号链接（fde2e-contact-link）')
    }
    if (typeof record.username === 'string') {
      username = record.username.trim()
    }
  } else if (typeof payload === 'string') {
    const text = payload.trim()
    if (!text) {
      throw new DmError('E_VALIDATION', '二维码内容为空')
    }
    // 链接形态：任意 http(s) origin + /#/add?u=<username>
    const hashIndex = text.indexOf('#/add')
    if (hashIndex >= 0) {
      const queryStart = text.indexOf('?', hashIndex)
      if (queryStart >= 0) {
        const params = new URLSearchParams(text.slice(queryStart + 1))
        username = (params.get('u') ?? '').trim()
      }
    } else if (text.startsWith('u=') || text.includes('&u=')) {
      const params = new URLSearchParams(text)
      username = (params.get('u') ?? '').trim()
    }
  }
  if (!username) {
    throw new DmError('E_VALIDATION', '二维码内容不是合法账号链接（应为 #/add?u=<username>）')
  }
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(username)) {
    throw new DmError('E_VALIDATION', '账号链接中的 username 不合法')
  }
  return { kind: 'fde2e-contact-link', username }
}

/** 生成二维码/名片内容（账号链接字符串） */
export const encodeContactQr = (input: { username: string } | string, origin?: string): string => {
  const username = typeof input === 'string' ? input : input.username
  return buildAccountAddLink(username, origin)
}

export const contactHelloSigningString = (fields: {
  fromAccountId: string
  toAccountId: string
  nonce: string
  kemPub: string
  signPub: string
}): string =>
  [
    CONTACT_HELLO_SIGN_PREFIX,
    fields.fromAccountId,
    fields.toAccountId,
    fields.nonce,
    fields.kemPub,
    fields.signPub,
  ].join('\n')

export const contactAcceptSigningString = (fields: {
  toAccountId: string
  fromAccountId: string
  nonce: string
  kemPub: string
  signPub: string
}): string =>
  [
    CONTACT_ACCEPT_SIGN_PREFIX,
    fields.toAccountId,
    fields.fromAccountId,
    fields.nonce,
    fields.kemPub,
    fields.signPub,
  ].join('\n')

export const contactRejectSigningString = (fields: {
  toAccountId: string
  fromAccountId: string
  nonce: string
}): string =>
  [CONTACT_REJECT_SIGN_PREFIX, fields.toAccountId, fields.fromAccountId, fields.nonce].join('\n')

/** SAS = base64url(sha3_256(A.kemPub || B.kemPub || nonce)[:4])（双方一致，供核对） */
export const computeContactSas = (aKemPub: string, bKemPub: string, nonce: string): string => {
  const digest = sha3_256(concatBytes(base64UrlToBytes(aKemPub), base64UrlToBytes(bKemPub), utf8(nonce)))
  return bytesToBase64Url(digest.slice(0, 4))
}

// ---------------------------------------------------------------------------
// kemCt 确认信息封装（ML-KEM-768 + HKDF-SHA3-256 + AES-256-GCM）
// ---------------------------------------------------------------------------

type KemConfirmationPayload = {
  type: 'contact.accept'
  fromAccountId: string
  toAccountId: string
  nonce: string
  kemPub: string
  signPub: string
}

const importAesKey = (raw: Uint8Array, usage: KeyUsage[]): Promise<CryptoKey> =>
  crypto.subtle.importKey('raw', raw as BufferSource, 'AES-GCM', false, usage)

export const sealContactConfirmation = async (
  recipientKemPub: string,
  payload: KemConfirmationPayload
): Promise<string> => {
  if (!validateKemPublicKey(recipientKemPub)) {
    throw new DmError('E_VALIDATION', '对端临时加密公钥不合法')
  }
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(base64UrlToBytes(recipientKemPub))
  const kek = hkdf(sha3_256, sharedSecret, cipherText, utf8(CONTACT_KEM_CONFIRMATION_INFO), 32)
  const iv = new Uint8Array(12)
  crypto.getRandomValues(iv)
  const key = await importAesKey(kek, ['encrypt'])
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: utf8(CONTACT_KEM_CONFIRMATION_INFO) },
    key,
    utf8(JSON.stringify(payload))
  )
  return JSON.stringify({
    v: CONTACT_KEM_CONFIRMATION_VERSION,
    ct: bytesToBase64Url(cipherText),
    iv: bytesToBase64Url(iv),
    enc: bytesToBase64Url(new Uint8Array(ct)),
  })
}

export const openContactConfirmation = async (
  ownKemSecretKey: Uint8Array,
  kemCt: string
): Promise<KemConfirmationPayload> => {
  let parsed: unknown
  try {
    parsed = JSON.parse(kemCt)
  } catch {
    throw new DmError('E_VALIDATION', 'contact.accept 的 kemCt 不是合法 JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DmError('E_VALIDATION', 'contact.accept 的 kemCt 形状不合法')
  }
  const record = parsed as Record<string, unknown>
  if (record.v !== CONTACT_KEM_CONFIRMATION_VERSION) {
    throw new DmError('E_VALIDATION', 'kemCt 版本不合法')
  }
  if (typeof record.ct !== 'string' || typeof record.iv !== 'string' || typeof record.enc !== 'string') {
    throw new DmError('E_VALIDATION', 'kemCt 字段缺失')
  }
  let sharedSecret: Uint8Array
  try {
    const cipherText = base64UrlToBytes(record.ct)
    sharedSecret = ml_kem768.decapsulate(cipherText, ownKemSecretKey)
    const kek = hkdf(sha3_256, sharedSecret, cipherText, utf8(CONTACT_KEM_CONFIRMATION_INFO), 32)
    const key = await importAesKey(kek, ['decrypt'])
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64UrlToBytes(record.iv) as BufferSource, additionalData: utf8(CONTACT_KEM_CONFIRMATION_INFO) as BufferSource },
      key,
      base64UrlToBytes(record.enc)
    )
    const decoded = JSON.parse(utf8Decode(new Uint8Array(plain))) as unknown
    if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) {
      throw new Error('bad payload')
    }
    return decoded as KemConfirmationPayload
  } catch {
    throw new DmError('CONTACT_ACCEPT_FAILED', 'contact.accept 确认信息解密/校验失败')
  }
}

// ---------------------------------------------------------------------------
// 本地联系人键解包（交易密码 KEK 已解锁时）
// ---------------------------------------------------------------------------

export type ContactOwnKeys = {
  accountId: string
  kemSecretKey: Uint8Array
  signSecretKey: Uint8Array
  publicKeyEnc: string
  publicKeySign: string
  keyFingerprint: string
}

/** 用当前解锁的 KEK 解包联系人对端私钥（本端与该联系人配对的密钥对） */
export const unlockContactKeys = async (
  contact: DmContact,
  kek: Uint8Array
): Promise<ContactOwnKeys> => {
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
}

// ---------------------------------------------------------------------------
// 握手状态（进行中的请求）
// ---------------------------------------------------------------------------

type PendingAdd = {
  accountId: string
  resolve: (contact: DmContact) => void
  reject: (error: unknown) => void
  timer: ReturnType<typeof setTimeout> | null
}

const pendingAdds = new Map<string, PendingAdd>()
/** 等待对方接受的默认超时（ms） */
export const CONTACT_ACCEPT_TIMEOUT_MS = 20_000

const ownAccount = (): { id: string; username: string; displayName: string } => {
  if (!getHiveToken()) {
    throw new DmError('UNAUTHENTICATED', '请先登录 FDE2E 账号')
  }
  const account = useHiveSession.getState().account
  if (!account?.id) {
    throw new DmError('UNAUTHENTICATED', '请先登录 FDE2E 账号')
  }
  return { id: account.id, username: account.username, displayName: account.displayName }
}

const openUnlockForHandshake = async (reason: string): Promise<void> => {
  try {
    const tradeStore = await import('../trade/store.js')
    // P2-NEW-4：新用户未设置交易密码（keyRegistered===false）打开设置密码对话框，而非解锁对话框
    const state = tradeStore.useTradeStore.getState()
    if (state.account && state.trade?.keyRegistered === false) {
      tradeStore.openSetPassword(reason)
      return
    }
    tradeStore.openUnlock({ reason })
  } catch {
    // 无 UI 环境（探针）忽略
  }
}

const ownKek = async (accountId: string, password?: string): Promise<Uint8Array> => {
  const vault = getUnlockedVault()
  if (vault && vault.accountId === accountId) {
    return vault.kek
  }
  if (password) {
    return await deriveLocalVaultKek(accountId, password)
  }
  await openUnlockForHandshake('添加好友/处理好友请求需要输入交易密码解锁')
  throw new DmError('E2EE_LOCKED', '端到端加密未解锁，请先输入交易密码解锁')
}

/** 解锁本地临时握手私钥（KEK 解包；包装串为明文时拒绝，Alpha 零兼容） */
const unlockHandshakePair = async (
  record: DmHandshakeRecord,
  kek: Uint8Array
): Promise<{ kemSecretKey: Uint8Array; signSecretKey: Uint8Array }> => {
  if (!record.wrappedLocalKemSecretKey || !record.wrappedLocalSignSecretKey) {
    throw new DmError('INVALID_HANDSHAKE', '握手记录缺少包裹私钥')
  }
  try {
    const pair = await unlockKeyPair(kek, {
      wrappedKemSecretKey: record.wrappedLocalKemSecretKey,
      wrappedSignSecretKey: record.wrappedLocalSignSecretKey,
      publicKeyEnc: record.localKemPub,
      publicKeySign: record.localSignPub,
    })
    return { kemSecretKey: pair.kemSecretKey, signSecretKey: pair.signSecretKey }
  } catch {
    throw new DmError('E2EE_LOCKED', '握手私钥解包失败（请重新解锁交易密码）')
  }
}

const persistContact = async (params: {
  accountId: string
  username: string
  displayName: string
  peerKemPub: string
  peerSignPub: string
  ownKemPub: string
  ownSignPub: string
  ownKemSecretKey: Uint8Array
  ownSignSecretKey: Uint8Array
  nonce: string
  sas: string
  remark?: string
}): Promise<DmContact> => {
  const { id: ownAccountId } = ownAccount()
  const kek = await ownKek(ownAccountId)
  const wrappedKemSecretKey = await wrapSecret(kek, params.ownKemSecretKey)
  const wrappedSignSecretKey = await wrapSecret(kek, params.ownSignSecretKey)
  const existing = await dbGetContact(params.accountId)
  const now = Date.now()
  const contact: DmContact = {
    accountId: params.accountId,
    username: params.username,
    displayName: params.displayName || params.username,
    kemPub: params.peerKemPub,
    signPub: params.peerSignPub,
    keyFingerprint: keyFingerprint(params.peerKemPub, params.peerSignPub),
    ownKemPub: params.ownKemPub,
    ownSignPub: params.ownSignPub,
    wrappedKemSecretKey,
    wrappedSignSecretKey,
    handshakeNonce: params.nonce,
    sas: params.sas,
    ...(params.remark
      ? { remark: params.remark }
      : existing?.remark
        ? { remark: existing.remark }
        : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
  await dbPutContact(contact)
  await dbDeleteHandshake(params.accountId)
  await refreshDmStore()
  return contact
}

/** 发起加好友：查账号 → 新密钥对 → relay contact.hello → 等待 accept/reject/离线 */
export const addContact = async (input: {
  username?: string
  accountId?: string
  /** 账号链接或 {kind:'fde2e-contact-link',username} */
  qr?: string | Record<string, unknown>
  remark?: string
  /** 等待对方同意的超时（ms）；0 表示不等待（仅发送，结果通过 store 的 handshakes 呈现） */
  waitTimeoutMs?: number
}): Promise<DmContact> => {
  const me = ownAccount()
  let username = typeof input.username === 'string' ? input.username.trim() : ''
  let accountId = typeof input.accountId === 'string' ? input.accountId.trim() : ''
  if (input.qr !== undefined) {
    const parsed = parseContactLink(input.qr)
    username = parsed.username
  }
  if (!username && !accountId) {
    throw new DmError('E_VALIDATION', '需要提供 username、accountId 或账号链接 qr')
  }
  let targetDisplayName = ''
  if (username) {
    const looked = await lookupTradeUsers(username)
    const lower = username.toLowerCase().replace(/^@/, '')
    const hit =
      looked.items.find((item) => item.username.toLowerCase() === lower) ??
      looked.items.find((item) => item.accountId.toLowerCase() === lower)
    if (!hit) {
      throw new DmError('NOT_FOUND', `未找到用户「${username}」`)
    }
    accountId = hit.accountId
    username = hit.username
    targetDisplayName = hit.displayName || hit.username
  } else {
    const looked = await lookupTradeUsers(accountId)
    const hit = looked.items.find((item) => item.accountId.toLowerCase() === accountId.toLowerCase())
    if (!hit) {
      throw new DmError('NOT_FOUND', `未找到用户「${accountId}」`)
    }
    username = hit.username
    targetDisplayName = hit.displayName || hit.username
  }
  if (accountId === me.id) {
    throw new DmError('E_VALIDATION', '不能添加自己为联系人')
  }
  // P2-6：已是联系人直接报错，不再发 hello 等超时（需先删除好友再重新添加以换新钥）
  if (await dbGetContact(accountId)) {
    throw new DmError('E_ALREADY_CONTACT', '对方已是你的好友（如需重新建立通道请先删除好友）')
  }
  // P1-3：握手临时私钥用交易密码 KEK 包裹后落盘（未解锁先抛 E2EE_LOCKED 并打开解锁框）
  const kek = await ownKek(me.id)
  // 生成全新随机密钥对（每次握手都换新钥；重加好友也换新钥）
  const pair = generateKeyPair()
  const nonce = randomNonce(16)
  const hello: ContactHelloFrame = {
    type: 'contact.hello',
    from: { accountId: me.id, username: me.username, displayName: me.displayName },
    kemPub: pair.publicKeyEnc,
    signPub: pair.publicKeySign,
    ts: Date.now(),
    nonce,
    sig: signCanonical(
      pair.signSecretKey,
      contactHelloSigningString({
        fromAccountId: me.id,
        toAccountId: accountId,
        nonce,
        kemPub: pair.publicKeyEnc,
        signPub: pair.publicKeySign,
      })
    ),
  }
  const record: DmHandshakeRecord = {
    accountId,
    username,
    displayName: targetDisplayName,
    direction: 'out',
    status: 'pending',
    nonce,
    wrappedLocalKemSecretKey: await wrapSecret(kek, pair.kemSecretKey),
    wrappedLocalSignSecretKey: await wrapSecret(kek, pair.signSecretKey),
    localKemPub: pair.publicKeyEnc,
    localSignPub: pair.publicKeySign,
    peerKemPub: '',
    peerSignPub: '',
    ts: hello.ts,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
  // 覆盖同一对端旧的 pending 记录（新握手换新钥）
  await dbPutHandshake(record)
  await refreshDmStore()
  const sent = await sendRelay(accountId, hello as unknown as Record<string, unknown>)
  if (!sent.delivered) {
    await dbDeleteHandshake(accountId)
    await refreshDmStore()
    throw new DmError(
      'E_CONNECT_OFFLINE',
      sent.reason === 'OFFLINE' ? '对方不在线，通道建立失败' : `通道建立失败（${sent.reason ?? 'DELIVERY_FAILED'}）`
    )
  }
  const waitMs = input.waitTimeoutMs ?? CONTACT_ACCEPT_TIMEOUT_MS
  // 等待对方同意：accept/reject listener 会 resolve/reject；超时默认 20s（0 表示不限时，仅由 accept/reject 结束）
  return await new Promise<DmContact>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null
    if (waitMs > 0) {
      timer = setTimeout(() => {
        pendingAdds.delete(accountId)
        // P1-3：超时清理 pending handshake（含包裹私钥），不留存
        void dbGetHandshake(accountId)
          .then((current) => {
            if (current && current.direction === 'out' && current.nonce === nonce && !current.pendingAccept) {
              // 无待重放的 accept 才清理；已暂存 pendingAccept 时保留直至解锁重放后清除
              return dbDeleteHandshake(accountId).then(() => refreshDmStore())
            }
            return undefined
          })
          .catch(() => {})
        reject(new DmError('E_HANDSHAKE_TIMEOUT', '等待对方同意超时，通道建立失败'))
      }, waitMs)
      ;(timer as unknown as { unref?: () => void }).unref?.()
    }
    pendingAdds.set(accountId, { accountId, resolve, reject, timer })
  })
}

// ---------------------------------------------------------------------------
// 入站握手帧处理
// ---------------------------------------------------------------------------

const isHelloFrame = (value: Record<string, unknown>): value is Record<string, unknown> & ContactHelloFrame => {
  return value.type === 'contact.hello' && value.from !== null && typeof value.from === 'object'
}

/** B 收到 contact.hello：校验签名 → 记录 pending 握手（UI 弹出同意/拒绝） */
const handleHello = async (fromAccountId: string, raw: unknown): Promise<void> => {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return
  }
  const frame = raw as Record<string, unknown>
  const from = frame.from
  if (!isHelloFrame(frame) || from === null || typeof from !== 'object') {
    return
  }
  const fromRec = from as Record<string, unknown>
  const frameFromId = typeof fromRec.accountId === 'string' ? fromRec.accountId : ''
  if (!frameFromId || frameFromId !== fromAccountId) {
    return
  }
  const kemPub = frame.kemPub
  const signPub = frame.signPub
  const nonce = frame.nonce
  const sig = frame.sig
  if (
    typeof kemPub !== 'string' ||
    typeof signPub !== 'string' ||
    typeof nonce !== 'string' ||
    !nonce ||
    typeof sig !== 'string' ||
    !validateKemPublicKey(kemPub) ||
    !validateSignPublicKey(signPub)
  ) {
    dmSetError('INVALID_HANDSHAKE: contact.hello 字段不合法')
    return
  }
  const me = ownAccount()
  const canonical = contactHelloSigningString({
    fromAccountId,
    toAccountId: me.id,
    nonce,
    kemPub,
    signPub,
  })
  if (!verifyCanonicalSignature(signPub, canonical, sig)) {
    dmSetError('INVALID_HANDSHAKE: contact.hello 签名校验失败')
    return
  }
  // 已存在联系人：忽略重复/旧 hello（需先删除联系人再重加）
  if (await dbGetContact(fromAccountId)) {
    return
  }
  const record: DmHandshakeRecord = {
    accountId: fromAccountId,
    username: typeof fromRec.username === 'string' ? fromRec.username : fromAccountId,
    displayName: typeof fromRec.displayName === 'string' ? fromRec.displayName : '',
    direction: 'in',
    status: 'pending',
    nonce,
    wrappedLocalKemSecretKey: '',
    wrappedLocalSignSecretKey: '',
    localKemPub: '',
    localSignPub: '',
    peerKemPub: kemPub,
    peerSignPub: signPub,
    helloFrom: {
      type: 'contact.hello',
      from: {
        accountId: frameFromId,
        username: typeof fromRec.username === 'string' ? fromRec.username : '',
        displayName: typeof fromRec.displayName === 'string' ? fromRec.displayName : '',
      },
      kemPub,
      signPub,
      ts: typeof frame.ts === 'number' ? frame.ts : Date.now(),
      nonce,
      sig,
    },
    ts: typeof frame.ts === 'number' ? frame.ts : Date.now(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
  await dbPutHandshake(record)
  await refreshDmStore()
}

/** A 收到 contact.accept：解封确认信息 → 验签 → 保存联系人（自己的临时密钥对 + 对端新公钥） */
const handleAccept = async (fromAccountId: string, raw: unknown): Promise<void> => {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return
  }
  const frame = raw as Partial<ContactAcceptFrame> & Record<string, unknown>
  if (frame.type !== 'contact.accept') {
    return
  }
  const me = ownAccount()
  if (frame.toAccountId !== me.id) {
    return
  }
  if (
    typeof frame.kemPub !== 'string' ||
    typeof frame.signPub !== 'string' ||
    typeof frame.kemCt !== 'string' ||
    typeof frame.nonce !== 'string' ||
    typeof frame.sig !== 'string' ||
    !validateKemPublicKey(frame.kemPub) ||
    !validateSignPublicKey(frame.signPub)
  ) {
    dmSetError('INVALID_HANDSHAKE: contact.accept 字段不合法')
    return
  }
  const record = await dbGetHandshake(fromAccountId)
  if (!record) {
    // 重放/重复 accept：联系人已保存时静默忽略（幂等），避免重复处理报错
    if (await dbGetContact(fromAccountId)) {
      return
    }
    dmSetError('INVALID_HANDSHAKE: contact.accept 与待处理握手不匹配')
    return
  }
  if (record.direction !== 'out' || record.nonce !== frame.nonce) {
    dmSetError('INVALID_HANDSHAKE: contact.accept 与待处理握手不匹配')
    return
  }
  if (record.peerSignPub && record.peerSignPub !== frame.signPub) {
    dmSetError('INVALID_HANDSHAKE: contact.accept 公钥与已处理的不同')
    return
  }
  const canonical = contactAcceptSigningString({
    toAccountId: me.id,
    fromAccountId,
    nonce: frame.nonce,
    kemPub: frame.kemPub,
    signPub: frame.signPub,
  })
  if (!verifyCanonicalSignature(frame.signPub, canonical, frame.sig)) {
    dmSetError('INVALID_HANDSHAKE: contact.accept 签名校验失败')
    return
  }
  // P1-4：锁定态收到的 contact.accept 暂存 pendingAccept，解锁后重放（不静默吞掉）
  const meKek = getUnlockedVault()
  if (!meKek || meKek.accountId !== me.id) {
    if (!record.pendingAccept) {
      await dbPutHandshake({
        ...record,
        pendingAccept: frame as unknown as ContactAcceptFrame,
        updatedAt: Date.now(),
      })
      await refreshDmStore()
    }
    // 提示解锁：解锁后 processPendingHandshakes 重放该 accept；等待中的 addContact 立即提示解锁（不等 20s 超时）
    void openUnlockForHandshake('收到好友同意结果，需要输入交易密码解锁以保存联系人')
    const pendingAdd = pendingAdds.get(fromAccountId)
    if (pendingAdd) {
      pendingAdds.delete(fromAccountId)
      if (pendingAdd.timer) {
        clearTimeout(pendingAdd.timer)
      }
      pendingAdd.reject(new DmError('E2EE_LOCKED', '端到端加密未解锁，请先输入交易密码解锁'))
    }
    return
  }
  let localPair: { kemSecretKey: Uint8Array; signSecretKey: Uint8Array }
  try {
    localPair = await unlockHandshakePair(record, meKek.kek)
  } catch (error) {
    dmSetError(error instanceof Error ? error.message : '握手私钥解包失败')
    return
  }
  let confirmation: KemConfirmationPayload
  try {
    confirmation = await openContactConfirmation(localPair.kemSecretKey, frame.kemCt)
  } catch (error) {
    dmSetError(error instanceof Error ? error.message : 'contact.accept 确认信息解密失败')
    return
  }
  if (
    confirmation.type !== 'contact.accept' ||
    confirmation.fromAccountId !== fromAccountId ||
    confirmation.toAccountId !== me.id ||
    confirmation.nonce !== frame.nonce ||
    confirmation.kemPub !== frame.kemPub ||
    confirmation.signPub !== frame.signPub
  ) {
    dmSetError('INVALID_HANDSHAKE: contact.accept 确认信息与帧不一致')
    return
  }
  const sas = computeContactSas(record.localKemPub, frame.kemPub, frame.nonce)
  let contact: DmContact
  try {
    contact = await persistContact({
      accountId: fromAccountId,
      username: record.username,
      displayName: record.displayName,
      peerKemPub: frame.kemPub,
      peerSignPub: frame.signPub,
      ownKemPub: record.localKemPub,
      ownSignPub: record.localSignPub,
      ownKemSecretKey: localPair.kemSecretKey,
      ownSignSecretKey: localPair.signSecretKey,
      nonce: frame.nonce,
      sas,
    })
  } catch (error) {
    // P1-4：落盘失败（如并发锁定/KEK 不可用）不吞掉：保留 pendingAccept 待解锁后重放，并通知等待方
    await dbPutHandshake({
      ...record,
      pendingAccept: frame as unknown as ContactAcceptFrame,
      updatedAt: Date.now(),
    }).catch(() => {})
    await refreshDmStore().catch(() => {})
    dmSetError(error instanceof Error ? error.message : '保存联系人失败，解锁后将自动重试')
    const pendingAdd = pendingAdds.get(fromAccountId)
    if (pendingAdd) {
      pendingAdds.delete(fromAccountId)
      if (pendingAdd.timer) {
        clearTimeout(pendingAdd.timer)
      }
      await openUnlockForHandshake('收到好友同意结果，需要输入交易密码解锁以保存联系人')
      pendingAdd.reject(new DmError('E2EE_LOCKED', '端到端加密未解锁，请先输入交易密码解锁'))
    }
    return
  }
  const pendingAdd = pendingAdds.get(fromAccountId)
  if (pendingAdd) {
    pendingAdds.delete(fromAccountId)
    if (pendingAdd.timer) {
      clearTimeout(pendingAdd.timer)
    }
    pendingAdd.resolve(contact)
  }
  dmPatchState({ lastError: null })
}

/** A 收到 contact.reject */
const handleReject = async (fromAccountId: string, raw: unknown): Promise<void> => {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return
  }
  const frame = raw as Partial<ContactRejectFrame> & Record<string, unknown>
  if (frame.type !== 'contact.reject') {
    return
  }
  const record = await dbGetHandshake(fromAccountId)
  if (!record || typeof frame.nonce !== 'string' || frame.nonce !== record.nonce) {
    return
  }
  if (typeof frame.sig === 'string' && record.peerSignPub) {
    const canonical = contactRejectSigningString({
      toAccountId: ownAccount().id,
      fromAccountId,
      nonce: frame.nonce,
    })
    if (!verifyCanonicalSignature(record.peerSignPub, canonical, frame.sig)) {
      dmSetError('INVALID_HANDSHAKE: contact.reject 签名校验失败')
      return
    }
  }
  await dbDeleteHandshake(fromAccountId)
  await refreshDmStore()
  const pendingAdd = pendingAdds.get(fromAccountId)
  if (pendingAdd) {
    pendingAdds.delete(fromAccountId)
    if (pendingAdd.timer) {
      clearTimeout(pendingAdd.timer)
    }
    pendingAdd.reject(new DmError('CONTACT_REJECTED', '对方拒绝了你的好友请求'))
  }
}

/** relay 帧分发（contact.hello/accept/reject）；返回是否已处理 */
export const handleContactFrame = async (fromAccountId: string, frame: Record<string, unknown>): Promise<boolean> => {
  const type = frame.type
  if (type === 'contact.hello') {
    await handleHello(fromAccountId, frame)
    return true
  }
  if (type === 'contact.accept') {
    await handleAccept(fromAccountId, frame)
    return true
  }
  if (type === 'contact.reject') {
    await handleReject(fromAccountId, frame)
    return true
  }
  return false
}

// ---------------------------------------------------------------------------
// B 侧同意/拒绝
// ---------------------------------------------------------------------------

export const listPendingHandshakes = async (): Promise<DmHandshakeRecord[]> => {
  const all: DmHandshakeRecord[] = await dbGetAllHandshakes()
  return all.filter((item: DmHandshakeRecord) => item.direction === 'in' && item.status === 'pending')
}

/** B 同意 contact.hello：生成 B 全新随机密钥对 → contact.accept（kemCt 封装确认信息 + 签名）→ 保存联系人 */
export const acceptHandshake = async (accountId: string): Promise<DmContact> => {
  const me = ownAccount()
  const record = await dbGetHandshake(accountId)
  if (!record || record.direction !== 'in' || !record.helloFrom) {
    throw new DmError('NOT_FOUND', '没有待处理的好友请求')
  }
  // P1-4：先确认已解锁 KEK（锁定即抛 E2EE_LOCKED 并弹解锁框，不发送 accept）
  await ownKek(me.id)
  const hello = record.helloFrom
  const pair = generateKeyPair()
  const sas = computeContactSas(hello.kemPub, pair.publicKeyEnc, hello.nonce)
  const confirmation: KemConfirmationPayload = {
    type: 'contact.accept',
    fromAccountId: me.id,
    toAccountId: accountId,
    nonce: hello.nonce,
    kemPub: pair.publicKeyEnc,
    signPub: pair.publicKeySign,
  }
  const kemCt = await sealContactConfirmation(hello.kemPub, confirmation)
  const accept: ContactAcceptFrame = {
    type: 'contact.accept',
    from: { accountId: me.id, username: me.username, displayName: me.displayName },
    kemPub: pair.publicKeyEnc,
    signPub: pair.publicKeySign,
    kemCt,
    nonce: hello.nonce,
    toAccountId: accountId,
    sig: signCanonical(
      pair.signSecretKey,
      contactAcceptSigningString({
        toAccountId: accountId,
        fromAccountId: me.id,
        nonce: hello.nonce,
        kemPub: pair.publicKeyEnc,
        signPub: pair.publicKeySign,
      })
    ),
  }
  // P1-4：先本地落盘（KEK 包裹配对私钥 + 删除 pending handshake），成功后再发 contact.accept；
  // 落盘失败（E2EE_LOCKED 等）不发送；对方离线则回滚本次落盘（删除临时联系人，保留 pending 握手可再次同意）
  const contact = await persistContact({
    accountId,
    username: hello.from.username || record.username,
    displayName: hello.from.displayName || record.displayName,
    peerKemPub: hello.kemPub,
    peerSignPub: hello.signPub,
    ownKemPub: pair.publicKeyEnc,
    ownSignPub: pair.publicKeySign,
    ownKemSecretKey: pair.kemSecretKey,
    ownSignSecretKey: pair.signSecretKey,
    nonce: hello.nonce,
    sas,
  })
  const sent = await sendRelay(accountId, accept as unknown as Record<string, unknown>).catch((error: unknown) => ({
    delivered: false,
    online: false,
    reason: error instanceof Error ? error.message : 'DELIVERY_FAILED',
  }))
  if (!sent.delivered) {
    // 回滚本地联系人（避免单边联系人）；保留 B 侧 pending 握手供用户重试同意
    const { dbDeleteContact } = await import('./dmDb.js')
    await dbDeleteContact(accountId).catch(() => {})
    await dbPutHandshake({ ...record, updatedAt: Date.now() }).catch(() => {})
    await refreshDmStore().catch(() => {})
    throw new DmError('E_CONNECT_OFFLINE', sent.reason === 'OFFLINE' ? '对方不在线，通道建立失败' : `通道建立失败（${sent.reason ?? 'DELIVERY_FAILED'}）`)
  }
  return contact
}

/** B 拒绝 contact.hello：发 contact.reject（签名）并删除本地待处理记录 */
export const rejectHandshake = async (accountId: string): Promise<{ ok: boolean }> => {
  const me = ownAccount()
  const record = await dbGetHandshake(accountId)
  if (!record || record.direction !== 'in' || !record.helloFrom) {
    throw new DmError('NOT_FOUND', '没有待处理的好友请求')
  }
  const hello = record.helloFrom
  // 用 hello 的 signPub 无法签（私钥不在我们手上）；拒绝帧不要求对方能验签；用随机签名占位会失败；
  // 契约只要求 frame 形状 {type, from, nonce, sig}：用本地新随机密钥签名（接收方仅校验 nonce）。
  const pair = generateKeyPair()
  const reject: ContactRejectFrame = {
    type: 'contact.reject',
    from: { accountId: me.id, username: me.username, displayName: me.displayName },
    nonce: hello.nonce,
    toAccountId: accountId,
    sig: signCanonical(
      pair.signSecretKey,
      contactRejectSigningString({ toAccountId: accountId, fromAccountId: me.id, nonce: hello.nonce })
    ),
  }
  await dbDeleteHandshake(accountId)
  await refreshDmStore()
  await sendRelay(accountId, reject as unknown as Record<string, unknown>).catch(() => {})
  return { ok: true }
}

/** 删除联系人（同时已删本地私钥）；重加好友会重新随机生成新密钥对 */
export const forgetContactKeys = async (accountId: string): Promise<void> => {
  await dbDeleteHandshake(accountId)
}

/**
 * 解锁后重放锁定期间暂存的 contact.accept（pendingAccept）：处理成功后清待处理握手；
 * 返回处理条数。由 DM service 的 vault 订阅与 initDmService 调用。
 */
export const processPendingHandshakes = async (): Promise<number> => {
  const account = getHiveToken() ? useHiveSession.getState().account : null
  const meId = account?.id ?? null
  if (!meId) {
    return 0
  }
  const vault = getUnlockedVault()
  if (!vault || vault.accountId !== meId) {
    return 0
  }
  let processed = 0
  for (const record of await dbGetAllHandshakes()) {
    if (!record.pendingAccept) {
      continue
    }
    await handleAccept(record.accountId, record.pendingAccept)
    const after = await dbGetHandshake(record.accountId)
    if (!after?.pendingAccept) {
      processed += 1
    }
  }
  return processed
}

// 注册 relay 监听（幂等；模块加载即挂）
let relayRegistered = false
export const initContactHandshake = (): void => {
  if (relayRegistered) {
    return
  }
  relayRegistered = true
  addRelayListener(async (envelope: RelayEnvelope) => {
    await handleContactFrame(envelope.fromAccountId, envelope.frame)
  })
}

export const __handleContactRelayForTest = handleContactFrame
export const __resetContactHandshakeForTest = (): void => {
  for (const item of pendingAdds.values()) {
    if (item.timer) {
      clearTimeout(item.timer)
    }
  }
  pendingAdds.clear()
}

// 邮箱大小显示（避免未使用 import 警告）
export const __maxContactFrameBytes = (): number => utf8ByteLength('')
export { validateKemPublicKey, validateSignPublicKey }
export type { DmContact }
