/**
 * 会话引用文本格式（会话项「复制引用」与后续补全/解析共用；不依赖 DOM/React，可 Node 直接导入）。
 *
 * 引用语法：`[#TITLE](#SESSION_ID)`
 * - TITLE 取会话显示标题（`session.title || untitledChat`）；
 * - 转义：`]` → `\]`，换行/回车 → 空格，并去除首尾空白（trim）。
 */
export const escapeSessionRefTitle = (title: string): string =>
  title.replace(/\r\n|\r|\n/g, ' ').replace(/\]/g, '\\]').trim()

export const formatSessionRef = ({ id, title }: { id: string; title: string }): string =>
  `[#${escapeSessionRefTitle(title)}](#${id})`
