import { create } from 'zustand'
import { createId } from '../utils/id.js'
import { readActiveSessionId, writeActiveSessionId } from '../services/chat/activeSession.js'
import {
  flushDrafts,
  getDraft,
  setDraftText,
} from '../services/chat/drafts.js'
import { appendRestoredDraftText } from '../services/chat/restoreText.js'
import type { FileAttachment, SessionSummary } from '../services/chat/types.js'

export type KernelStatus = 'idle' | 'loading' | 'ready' | 'error'

/** 壳阶段排队的发送快照（目标会话 + 文本快照；壳阶段只支持文本，files 恒为空数组）。 */
export type PendingSend = {
  id: string
  targetSessionId: string | null
  text: string
  files: (FileAttachment & { blob: Blob })[]
}

type BootState = {
  kernelStatus: KernelStatus
  activeId: string | null
  summaries: SessionSummary[]
  summariesLoaded: boolean
  pendingSends: PendingSend[]
  /** 对外错误类型（'timeout' | 'load'）；原始错误文本另存 kernelError（仅供调试，不直出 UI） */
  kernelErrorKind?: 'timeout' | 'load'
  /** 失败后正在重试（保留错误横幅与禁用重试按钮，避免错误态闪没） */
  kernelRetrying?: boolean
  kernelError?: string
}

export const useBootState = create<BootState>(() => ({
  kernelStatus: 'idle',
  activeId: readActiveSessionId(),
  summaries: [],
  summariesLoaded: false,
  pendingSends: [],
  kernelErrorKind: undefined,
  kernelRetrying: false,
  kernelError: undefined,
}))

/** 壳侧选中会话：同步写 bootState 与 localStorage（内核启动以 localStorage 最新值为准）。 */
export const setActiveShellSession = (id: string | null): void => {
  const normalized = typeof id === 'string' && id.trim() ? id.trim() : null
  writeActiveSessionId(normalized)
  useBootState.setState({ activeId: normalized })
}

/**
 * 壳阶段回车发送：快照入队（FIFO），立即清空该目标输入并将草稿行从 IndexedDB 删除（保持“已排队=不再是草稿”）。
 * 空/仅空白文本忽略（返回 null）。目标会话必须显式传入（null = 新对话）。
 */
export const queueShellSend = (snapshot: {
  targetSessionId: string | null
  text: string
  files?: (FileAttachment & { blob: Blob })[]
}): PendingSend | null => {
  const text = snapshot.text.trim()
  if (!text) {
    return null
  }
  const send: PendingSend = {
    id: createId(),
    targetSessionId: snapshot.targetSessionId,
    text,
    files: snapshot.files ?? [],
  }
  useBootState.setState((state) => ({ pendingSends: [...state.pendingSends, send] }))
  setDraftText(snapshot.targetSessionId, '')
  void flushDrafts()
  return send
}

/** 取出全部排队发送（清空队列；内核接管且配置就绪后 flush 使用）。 */
export const takePendingSends = (): PendingSend[] => {
  const pending = useBootState.getState().pendingSends
  if (pending.length > 0) {
    useBootState.setState({ pendingSends: [] })
  }
  return pending
}

/**
 * 内核加载失败/配置未就绪时把全部排队快照回填到草稿（不丢内容），并清空队列；
 * 保留同 key 已有输入并按到达顺序追加（共享 appendRestoredDraftText 处理换行/长度上限），
 * 持久化走 flushDrafts（尽力写入 IndexedDB）。
 */
export const restorePendingSendsToDrafts = (): number => {
  const pending = takePendingSends()
  if (pending.length === 0) {
    return 0
  }
  for (const send of pending) {
    const existing = getDraft(send.targetSessionId).text
    setDraftText(send.targetSessionId, appendRestoredDraftText(existing, send.text))
  }
  void flushDrafts()
  return pending.length
}
