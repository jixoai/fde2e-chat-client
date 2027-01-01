/**
 * 会话引用文本格式（会话项「复制引用」与后续补全/解析共用；不依赖 DOM/React，可 Node 直接导入）。
 *
 * 引用语法：`[#TITLE](#SESSION_ID)`
 * - TITLE 取会话显示标题（`session.title || untitledChat`）；
 * - 转义：Markdown 行内语法字符（`\`、`` ` ``、`*`、`_`、`[`、`]`、`~`、`$`、`<`、`>`、`&`、`|`、`!`）
 *   用数字实体 `&#NN;` 表示，换行/回车 → 空格，并去除首尾空白（trim）。
 *   实体在 Markdown 渲染时由解析器解码回原字符（mdast 文本节点即解码后纯文本），
 *   避免标题中的 `[`/`]`/反斜杠组合破坏链接解析（`\[` 会被 llm-math 扩展当作公式界定符）。
 */
const ESCAPABLE_CHAR = /[\\`*_[\]~$<>&|!]/g

export const escapeSessionRefTitle = (title: string): string =>
  title
    .replace(/\r\n|\r|\n/g, ' ')
    .trim()
    .replace(ESCAPABLE_CHAR, (char) => `&#${char.charCodeAt(0)};`)

export const formatSessionRef = ({ id, title }: { id: string; title: string }): string =>
  `[#${escapeSessionRefTitle(title)}](#${id})`
