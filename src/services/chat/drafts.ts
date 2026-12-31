import { create } from 'zustand'
import type { TranslationMessage } from '../../i18n/index.js'
import { createId } from '../../utils/id.js'
import { isImage, resolveMimeType, validateFiles } from '../attachments.js'
import {
  deleteAllDrafts,
  deleteDraft,
  draftKeyFor,
  putDraft,
  sessionIdForDraftKey,
} from '../../boot/draftDb.js'
import type { FileAttachment } from './types.js'

export type DraftAttachment = {
  /** 本地标识，也是 IndexedDB 原件与上传任务的 key */
  id: string
  file: File
  isImage: boolean
}

type Draft = { text: string; attachments: DraftAttachment[] }

export const EMPTY_DRAFT: Draft = { text: '', attachments: [] }

/** 草稿保存在内存中（独立于会话详情缓存；null 是新对话的草稿），文本同时防抖持久化到 IndexedDB。 */
export const useDrafts = create<{ drafts: Map<string | null, Draft> }>(() => ({
  drafts: new Map(),
}))

/** 用户已编辑过的草稿键（会话 id / `__new__`）：启动壳的 IDB 回填不得覆盖。 */
const dirtyKeys = new Set<string>()
/** 待落盘的 key → 文本（空串表示删行）。 */
const pendingText = new Map<string, string>()
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>()
let resetPending = false

/** 防抖持久化间隔（ms） */
export const DRAFT_PERSIST_DEBOUNCE_MS = 200

const reportDraftError = (error: unknown) => {
  // 草稿持久化失败不打断输入；仅调试期留痕（禁止 console 泄露到生产）。
  void error
}

const currentTextOfKey = (key: string): string => {
  const sessionId = sessionIdForDraftKey(key)
  if (sessionId === undefined) {
    return ''
  }
  return getDraft(sessionId).text
}

const writeKey = async (key: string): Promise<void> => {
  const text = pendingText.get(key) ?? currentTextOfKey(key)
  pendingText.delete(key)
  try {
    if (text === '') {
      await deleteDraft(key)
    } else {
      await putDraft(key, text)
    }
  } catch (error) {
    reportDraftError(error)
  }
}

const schedulePersist = (key: string) => {
  const existing = persistTimers.get(key)
  if (existing !== undefined) {
    clearTimeout(existing)
  }
  const timer = setTimeout(() => {
    persistTimers.delete(key)
    void writeKey(key)
  }, DRAFT_PERSIST_DEBOUNCE_MS)
  persistTimers.set(key, timer)
}

const markDirty = (sessionId: string | null) => {
  const key = draftKeyFor(sessionId)
  dirtyKeys.add(key)
  pendingText.set(key, getDraft(sessionId).text)
  schedulePersist(key)
}

export const getDraft = (sessionId: string | null): Draft =>
  useDrafts.getState().drafts.get(sessionId) ?? EMPTY_DRAFT

const updateDraft = (sessionId: string | null, update: (draft: Draft) => Draft) =>
  useDrafts.setState((state) => {
    const draft = update(state.drafts.get(sessionId) ?? EMPTY_DRAFT)
    const drafts = new Map(state.drafts)
    if (draft.text || draft.attachments.length > 0) {
      drafts.set(sessionId, draft)
    } else {
      drafts.delete(sessionId)
    }
    return { drafts }
  })

export const setDraftText = (sessionId: string | null, text: string) => {
  updateDraft(sessionId, (draft) => ({ ...draft, text }))
  markDirty(sessionId)
}

/** 整批校验通过后才加入草稿；附件不再上传，发送时内联进请求。附件不持久化（仅文本）。 */
export const addDraftFiles = (
  sessionId: string | null,
  files: File[]
): TranslationMessage | null => {
  if (files.length === 0) {
    return null
  }
  const error = validateFiles(files, getDraft(sessionId).attachments.length)
  if (error) {
    return error
  }
  const added = files.map(
    (file): DraftAttachment => ({
      id: createId(),
      file,
      isImage: isImage(resolveMimeType(file)),
    })
  )
  updateDraft(sessionId, (draft) => ({ ...draft, attachments: [...draft.attachments, ...added] }))
  markDirty(sessionId)
  return null
}

/** 发送按钮和实际提交共用规则：有内容且附件均已就绪（内联附件无需等待） */
export const prepareDraftMessage = (draft: Draft) => {
  const text = draft.text.trim()
  if (!text && draft.attachments.length === 0) {
    return null
  }
  const files: (FileAttachment & { blob: Blob })[] = draft.attachments.map((attachment) => ({
    id: attachment.id,
    name: attachment.file.name,
    size: attachment.file.size,
    isImage: attachment.isImage,
    mimeType: resolveMimeType(attachment.file),
    blob: attachment.file,
  }))
  return { text, files }
}

export const removeDraftAttachment = (sessionId: string | null, attachmentId: string) => {
  updateDraft(sessionId, (draft) => ({
    ...draft,
    attachments: draft.attachments.filter((item) => item.id !== attachmentId),
  }))
  markDirty(sessionId)
}

/** 发送成功后清空草稿，保留空附件数组 */
export const clearSentDraft = (sessionId: string | null) => {
  updateDraft(sessionId, () => EMPTY_DRAFT)
  markDirty(sessionId)
}

/** 删除会话或替换历史成功后，释放尚未发送的草稿 */
export const clearDraft = (sessionId: string | null) => {
  updateDraft(sessionId, () => EMPTY_DRAFT)
  markDirty(sessionId)
}

/** 清空全部草稿（替换历史）：内存与持久化行一并清理。 */
export const clearAllDrafts = () => {
  for (const timer of persistTimers.values()) {
    clearTimeout(timer)
  }
  persistTimers.clear()
  pendingText.clear()
  dirtyKeys.clear()
  resetPending = true
  useDrafts.setState({ drafts: new Map() })
}

/**
 * 启动壳从 IndexedDB 回填草稿（文本）：
 * - 非法键跳过；
 * - 用户已编辑过的 dirty key 跳过（不得覆盖用户已输入内容）；
 * - 内存里已有内容的 key 不覆盖（保留当前输入/附件）。
 */
export const hydrateDrafts = (
  rows: ReadonlyArray<{ key: string; text: string; updatedAt?: number }>
): void => {
  for (const row of rows) {
    if (!row || typeof row.key !== 'string' || typeof row.text !== 'string') {
      continue
    }
    const sessionId = sessionIdForDraftKey(row.key)
    if (sessionId === undefined) {
      continue
    }
    const key = draftKeyFor(sessionId)
    if (dirtyKeys.has(key)) {
      continue
    }
    if (!row.text) {
      continue
    }
    useDrafts.setState((state) => {
      // setState 内再次校验，避免期间发生的用户输入被覆盖。
      if (dirtyKeys.has(key)) {
        return state
      }
      const existing = state.drafts.get(sessionId) ?? EMPTY_DRAFT
      if (existing.text !== '' || existing.attachments.length > 0) {
        return state
      }
      const drafts = new Map(state.drafts)
      drafts.set(sessionId, { ...existing, text: row.text })
      return { drafts }
    })
  }
}

/**
 * 尽力把待落盘草稿写入 IndexedDB（清空待处理定时器）。
 * 供 pagehide/visibilitychange(hidden) 与内核发送/持久化前调用；失败不抛出。
 */
export const flushDrafts = async (): Promise<void> => {
  for (const timer of persistTimers.values()) {
    clearTimeout(timer)
  }
  persistTimers.clear()
  if (resetPending) {
    resetPending = false
    try {
      await deleteAllDrafts()
    } catch (error) {
      reportDraftError(error)
    }
  }
  const entries = [...pendingText.entries()]
  pendingText.clear()
  for (const [key, text] of entries) {
    try {
      if (text === '') {
        await deleteDraft(key)
      } else {
        await putDraft(key, text)
      }
    } catch (error) {
      reportDraftError(error)
    }
  }
  // 兜底：防抖定时器已取消但未进入 pendingText 的（例如直接 clearAllDrafts 后的输入）
  for (const sessionId of useDrafts.getState().drafts.keys()) {
    const key = draftKeyFor(sessionId)
    const text = getDraft(sessionId).text
    if (text === '') {
      continue
    }
    if (dirtyKeys.has(key) && !entries.some(([k]) => k === key)) {
      try {
        await putDraft(key, text)
      } catch (error) {
        reportDraftError(error)
      }
    }
  }
}

/** 页面隐藏/离开时兜底 flush（幂等安装；返回卸载函数）。 */
let flushHandlersInstalled = false
export const installDraftFlushHandlers = (): (() => void) => {
  if (flushHandlersInstalled) {
    return () => {}
  }
  flushHandlersInstalled = true
  const onPageHide = () => {
    void flushDrafts()
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      void flushDrafts()
    }
  }
  window.addEventListener('pagehide', onPageHide)
  document.addEventListener('visibilitychange', onVisibilityChange)
  return () => {
    flushHandlersInstalled = false
    window.removeEventListener('pagehide', onPageHide)
    document.removeEventListener('visibilitychange', onVisibilityChange)
  }
}
