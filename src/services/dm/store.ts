/**
 * DM zustand store（供 UI 订阅；服务层 actions 成功后统一刷新）。
 *
 * 形状：`{contacts, threads, messages, activeContactId, loading, lastError, inboxCount, version}`。
 * `messages` 以联系人 accountId（threadId）为键；仅缓存当前/最近加载的线程消息
 * （actions 与 setActiveContact 会刷新）。所有持久数据在 IndexedDB `fde2e-dm:<ownerAccountId>`（按登录账号分库）。
 */
import { create } from 'zustand'
import { dbGetAllContacts, dbGetAllInbox, dbGetAllMessages, dbGetAllThreads } from './dmDb.js'
import type { DmContact, DmMessage, DmThread } from './types.js'

export type DmState = {
  contacts: DmContact[]
  threads: DmThread[]
  messages: Record<string, DmMessage[]>
  activeContactId: string | null
  loading: boolean
  lastError: string | null
  inboxCount: number
  /** 每次数据变化递增（UI 可按需订阅） */
  version: number
}

const INITIAL_STATE: DmState = {
  contacts: [],
  threads: [],
  messages: {},
  activeContactId: null,
  loading: false,
  lastError: null,
  inboxCount: 0,
  version: 0,
}

export const useDmStore = create<DmState>(() => ({ ...INITIAL_STATE }))

export const dmGetState = (): DmState => useDmStore.getState()

export const dmPatchState = (patch: Partial<DmState>): void => {
  useDmStore.setState((state) => ({ ...patch, version: state.version + 1 }))
}

export const dmSetError = (error: string | null): void => {
  useDmStore.setState((state) => ({ lastError: error, version: state.version + 1 }))
}

export const dmResetState = (): void => {
  useDmStore.setState((state) => ({ ...INITIAL_STATE, version: state.version + 1 }))
}

export const sortThreads = (threads: DmThread[]): DmThread[] =>
  [...threads].sort((a, b) => b.lastMessageAt - a.lastMessageAt || a.accountId.localeCompare(b.accountId))

export const sortContacts = (contacts: DmContact[]): DmContact[] =>
  [...contacts].sort((a, b) => {
    const an = (a.remark || a.displayName || a.username || '').toLowerCase()
    const bn = (b.remark || b.displayName || b.username || '').toLowerCase()
    return an.localeCompare(bn) || a.accountId.localeCompare(b.accountId)
  })

export const sortMessages = (messages: DmMessage[]): DmMessage[] =>
  [...messages].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))

/** 读取某线程消息（DB 过滤 threadId + createdAt 升序） */
export const loadMessagesForContact = async (contactId: string): Promise<DmMessage[]> => {
  const all = await dbGetAllMessages()
  return sortMessages(all.filter((message) => message.threadId === contactId))
}

/** 从 IndexedDB 重载 store（contacts/threads/inboxCount + activeContactId 的消息） */
export const refreshDmStore = async (options: { activeContactId?: string | null } = {}): Promise<void> => {
  const state = useDmStore.getState()
  const activeContactId =
    options.activeContactId !== undefined ? options.activeContactId : state.activeContactId
  const [contacts, threads, inbox] = await Promise.all([
    dbGetAllContacts(),
    dbGetAllThreads(),
    dbGetAllInbox(),
  ])
  let messages = state.messages
  if (activeContactId) {
    messages = { ...state.messages, [activeContactId]: await loadMessagesForContact(activeContactId) }
  }
  useDmStore.setState((prev) => ({
    contacts: sortContacts(contacts),
    threads: sortThreads(threads),
    messages,
    activeContactId,
    inboxCount: inbox.length,
    version: prev.version + 1,
  }))
}

/** 刷新单个线程消息并更新 store */
export const refreshThreadMessages = async (contactId: string): Promise<DmMessage[]> => {
  const messages = await loadMessagesForContact(contactId)
  useDmStore.setState((prev) => ({
    messages: { ...prev.messages, [contactId]: messages },
    version: prev.version + 1,
  }))
  return messages
}

/** UI：切换当前联系人（加载消息）；传 null 清空 active */
export const setActiveContact = async (contactId: string | null): Promise<void> => {
  if (contactId === null) {
    useDmStore.setState((prev) => ({ activeContactId: null, version: prev.version + 1 }))
    return
  }
  useDmStore.setState((prev) => ({ activeContactId: contactId, version: prev.version + 1 }))
  await refreshThreadMessages(contactId)
}
