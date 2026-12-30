/**
 * 身份二维码帧拆分/重组与本地渲染（纯函数，无 React）。
 *
 * v1 contact card 载荷含两个抗量子公钥（ML-KEM-768 1184B + ML-DSA-65 1952B，base64url 后
 * 约 4180 字符），完整 JSON 约 4.3KB，超过 QR 版本 40-L 单码 2953 字节上限，因此按固定
 * 字符数拆成多帧；每帧为一小段 JSON，携带 keyFingerprint / index / total 以便扫码端重组。
 * 若载荷本身能装进单码（如测试用短载荷），则直接编码原文，不做分帧。
 */
import qrcode from 'qrcode-generator'

export const CONTACT_QR_FRAME_KIND = 'fde2e-contact-frame'
export const CONTACT_QR_CHUNK_CHARS = 1000

export type ContactQrFrame = {
  v: 1
  kind: typeof CONTACT_QR_FRAME_KIND
  keyFingerprint: string
  index: number
  total: number
  data: string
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

/** 本地渲染 SVG（cellSize=4，白底；scalable 由 CSS 自适应宽度）。 */
export const renderQrSvg = (text: string): string => {
  const qr = qrcode(0, 'L')
  qr.addData(text)
  qr.make()
  return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true })
}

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

