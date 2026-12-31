/**
 * 排队快照失败/配置未就绪回填草稿的文本合并规则（bootState 与 store 共用）：
 * - 同一草稿已有文本时按到达顺序 `\n` 追加；
 * - 草稿总长度上限 MAX_RESTORED_DRAFT_LENGTH（超出保留最新尾部，避免反复失败无限堆积）；
 */
export const MAX_RESTORED_DRAFT_LENGTH = 20_000

export const appendRestoredDraftText = (existing: string, text: string): string => {
  const combined = existing ? `${existing}\n${text}` : text
  return combined.length > MAX_RESTORED_DRAFT_LENGTH
    ? combined.slice(combined.length - MAX_RESTORED_DRAFT_LENGTH)
    : combined
}
