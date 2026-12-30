/**
 * 身份二维码载荷工具与本地渲染（纯函数，无 React）。
 *
 * 默认的「紧凑二维码」载荷只含 `{v:1, kind:'fde2e-contact-link', accountId, username,
 * keyFingerprint}`（约 150 字符）：公钥本身在 Hive `GET /api/chat/message-keys/{accountId}`
 * 公钥目录（服务端只存公开信息），扫码方取回公钥后用 keyFingerprint 校验，单张 QR 高容错即可。
 *
 * 完整 v1 contact card 载荷含两个抗量子公钥（ML-KEM-768 1184B + ML-DSA-65 1952B，base64url 后
 * 约 4180 字符），完整 JSON 约 4.3KB，超过 QR 版本 40-L 单码 2953 字节上限；作为离线兜底
 * 保留多段分帧（splitContactQrPayload），扫码端可累积重组。
 */
import qrcode from 'qrcode-generator'

export const CONTACT_QR_FRAME_KIND = 'fde2e-contact-frame'
export const CONTACT_QR_CHUNK_CHARS = 1000
export const COMPACT_CONTACT_LINK_KIND = 'fde2e-contact-link'
export const FULL_CONTACT_CARD_KIND = 'fde2e-contact'

export type ContactQrFrame = {
  v: 1
  kind: typeof CONTACT_QR_FRAME_KIND
  keyFingerprint: string
  index: number
  total: number
  data: string
}

/** 紧凑身份二维码载荷：单张 QR（公钥由扫码方从 directory 取回并校验指纹）。 */
export type CompactContactLink = {
  v: 1
  kind: typeof COMPACT_CONTACT_LINK_KIND
  accountId: string
  username: string
  keyFingerprint: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** 文本能否被 qrcode-generator 以 8bit 模式装进单个二维码（版本 40-L 上限约 2953 字节）。 */
export const canEncodeQr = (text: string): boolean => {
  try {
    const qr = qrcode(0, 'L')
    qr.addData(text)
    qr.make()
    return true
  } catch {
    return false
  }
}

/** 本地渲染 SVG（cellSize=4，白底；scalable 由 CSS 自适应宽度）。level 缺省 'L'（完整载荷用）。 */
export const renderQrSvg = (text: string, level: 'L' | 'M' | 'Q' | 'H' = 'L'): string => {
  const qr = qrcode(0, level)
  qr.addData(text)
  qr.make()
  return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true })
}

/** 构造紧凑载荷字符串（accountId / username / keyFingerprint 三项均必填）。 */
export const encodeCompactContactLink = (input: {
  accountId: string
  username: string
  keyFingerprint: string
}): string => {
  const link: CompactContactLink = {
    v: 1,
    kind: COMPACT_CONTACT_LINK_KIND,
    accountId: input.accountId.trim(),
    username: input.username.trim(),
    keyFingerprint: input.keyFingerprint.trim(),
  }
  return JSON.stringify(link)
}

/** 解析紧凑载荷（对象或 JSON 字符串）；非紧凑载荷/字段非法返回 null。 */
export const parseCompactContactLink = (value: unknown): CompactContactLink | null => {
  let record: unknown = value
  if (typeof value === 'string') {
    try {
      record = JSON.parse(value)
    } catch {
      return null
    }
  }
  if (!isRecord(record)) {
    return null
  }
  const { v, kind, accountId, username, keyFingerprint } = record
  if (v !== 1 || kind !== COMPACT_CONTACT_LINK_KIND) {
    return null
  }
  if (typeof accountId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(accountId.trim())) {
    return null
  }
  if (typeof username !== 'string' || username.trim().length === 0 || username.length > 128) {
    return null
  }
  if (typeof keyFingerprint !== 'string' || keyFingerprint.length !== 22) {
    return null
  }
  return {
    v: 1,
    kind: COMPACT_CONTACT_LINK_KIND,
    accountId: accountId.trim(),
    username: username.trim(),
    keyFingerprint,
  }
}

export const isCompactContactLink = (value: unknown): boolean => parseCompactContactLink(value) !== null

const readFingerprint = (payload: string): string => {
  try {
    const parsed: unknown = JSON.parse(payload)
    if (isRecord(parsed) && typeof parsed.keyFingerprint === 'string') {
      return parsed.keyFingerprint
    }
  } catch {
    // 非法载荷由调用方/服务层报错
  }
  return ''
}

export const splitContactQrPayload = (payload: string): string[] => {
  if (!payload) {
    return []
  }
  if (canEncodeQr(payload)) {
    return [payload]
  }
  const keyFingerprint = readFingerprint(payload)
  const total = Math.ceil(payload.length / CONTACT_QR_CHUNK_CHARS)
  const frames: string[] = []
  for (let index = 0; index < total; index += 1) {
    const start = index * CONTACT_QR_CHUNK_CHARS
    const frame: ContactQrFrame = {
      v: 1,
      kind: CONTACT_QR_FRAME_KIND,
      keyFingerprint,
      index,
      total,
      data: payload.slice(start, start + CONTACT_QR_CHUNK_CHARS),
    }
    frames.push(JSON.stringify(frame))
  }
  return frames
}

/** 解析单帧（对象或 JSON 字符串）；非帧载荷返回 null。 */
export const parseContactQrFrame = (value: unknown): ContactQrFrame | null => {
  let record: unknown = value
  if (typeof value === 'string') {
    try {
      record = JSON.parse(value)
    } catch {
      return null
    }
  }
  if (!isRecord(record)) {
    return null
  }
  const { v, kind, keyFingerprint, index, total, data } = record
  if (v !== 1 || kind !== CONTACT_QR_FRAME_KIND) {
    return null
  }
  if (typeof keyFingerprint !== 'string') {
    return null
  }
  if (
    typeof index !== 'number' ||
    typeof total !== 'number' ||
    !Number.isInteger(index) ||
    !Number.isInteger(total) ||
    total < 1 ||
    total > 128 ||
    index < 0 ||
    index >= total
  ) {
    return null
  }
  if (typeof data !== 'string') {
    return null
  }
  return { v: 1, kind: CONTACT_QR_FRAME_KIND, keyFingerprint, index, total, data }
}

/** 重组完整载荷；缺帧/指纹不一致/总数不一致返回 null。 */
export const assembleContactQrFrames = (frames: ContactQrFrame[]): string | null => {
  if (frames.length === 0) {
    return null
  }
  const first = frames[0]
  if (!first) {
    return null
  }
  if (frames.length !== first.total) {
    return null
  }
  const parts: Array<string | undefined> = new Array(first.total)
  for (const frame of frames) {
    if (
      frame.total !== first.total ||
      frame.keyFingerprint !== first.keyFingerprint ||
      frame.index < 0 ||
      frame.index >= first.total ||
      parts[frame.index] !== undefined
    ) {
      return null
    }
    parts[frame.index] = frame.data
  }
  if (parts.some((part) => part === undefined)) {
    return null
  }
  return parts.join('')
}

