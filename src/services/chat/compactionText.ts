/** 压缩辅助（纯函数）：摘要正文归一化（去多余空白/长度上限）。 */
export const normalizeSummaryText = (raw: string, maxChars: number): string => {
  let text = raw.trim().replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n')
  if (text.length > maxChars) {
    text = `${text.slice(0, Math.max(1, maxChars - 1))}…`
  }
  return text
}
