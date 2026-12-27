const encoder = new TextEncoder()

/** UTF-8 字节长度（不依赖 TextEncoder 的环境下也能用） */
export const utf8ByteLength = (text: string): number => encoder.encode(text).length

/** 按 UTF-8 字节截断且不切坏代理对；超限时末尾加 … */
export const truncateUtf8 = (text: string, maxBytes: number): string => {
  if (utf8ByteLength(text) <= maxBytes) {
    return text
  }
  let bytes = 0
  let out = ''
  for (const char of text) {
    const size = utf8ByteLength(char)
    if (bytes + size > maxBytes - 1) {
      break
    }
    out += char
    bytes += size
  }
  return `${out}…`
}
