/**
 * 身份二维码（零存储通讯 v1 契约 §4）：
 * 二维码/名片只含账号链接 `<origin>/#/add?u=<username>`（不含任何公钥）。
 * 本地渲染用 qrcode-generator（svg）；解析为 username。
 */
import qrcode from 'qrcode-generator'
import { buildAccountAddLink, parseContactLink } from '../../services/dm/index.js'

export const ACCOUNT_LINK_KIND = 'fde2e-contact-link' as const

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** 文本能否被 qrcode-generator 以 8bit 模式装进单个二维码 */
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
export const renderQrSvg = (text: string, level: 'L' | 'M' | 'Q' | 'H' = 'M'): string => {
  const qr = qrcode(0, level)
  qr.addData(text)
  qr.make()
  return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true })
}

/** 账号链接：`<origin>/#/add?u=<username>`（二维码唯一内容，不含公钥） */
export const encodeAccountLink = (username: string, origin?: string): string => {
  const normalized = typeof username === 'string' ? username.trim() : ''
  if (!normalized) {
    throw new Error('username 不能为空')
  }
  return buildAccountAddLink(normalized, origin)
}

/** 解析账号链接（url 字符串或 {kind:'fde2e-contact-link', username}）→ username；非法返回 null */
export const parseAccountLink = (value: unknown): string | null => {
  try {
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (!trimmed) {
        return null
      }
      return parseContactLink(trimmed).username
    }
    if (isRecord(value)) {
      return parseContactLink(value).username
    }
    return null
  } catch {
    return null
  }
}

export const isAccountLink = (value: unknown): boolean => parseAccountLink(value) !== null
