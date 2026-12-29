/**
 * 会话「后台运行」状态（仅内存，本页生命周期，不持久化、不进 IndexedDB）。
 *
 * 规则（Owner 2026-12-29 / spec chat-session-runtime）：
 * - 后台运行会话在侧栏单独置顶分区展示（UI 按 `ids` 渲染）；
 * - 进入途径：① 手动 pin；② 会话中运行小程序；③ 本次访问期间会话产生对话（发消息/收回复/事件注入）；
 * - 用户可手动关闭（移出后台运行区，加入 `dismissed`；会话本身与消息不删除）；
 * - `dismissed` 后的流式/活动自动加入跳过（`noteSessionActivity`）；但手动 pin、运行小程序或
 *   新消息（`sendMessage` / 事件注入 / push-chat，走 `noteSessionMessage`）会清除 `dismissed` 并回归；
 * - 刷新/重启即清空。
 */
import { create } from 'zustand'

export type BackgroundSessionsState = {
  /** 后台运行会话 id（按加入顺序；最近加入的在末尾） */
  ids: string[]
  /** 用户手动关闭过的会话 id（本次访问内不再因对话自动加入） */
  dismissed: Set<string>
}

export const useBackgroundSessions = create<BackgroundSessionsState>(() => ({
  ids: [],
  dismissed: new Set<string>(),
}))

const addId = (ids: string[], id: string): string[] =>
  ids.includes(id) ? ids : [...ids, id]

const withoutId = (ids: string[], id: string): string[] =>
  ids.includes(id) ? ids.filter((item) => item !== id) : ids

/** 手动 pin：加入后台运行并清除 dismissed */
export const pinBackgroundSession = (id: string): void => {
  if (!id) {
    return
  }
  useBackgroundSessions.setState((state) => {
    const dismissed = new Set(state.dismissed)
    dismissed.delete(id)
    return { ids: addId(state.ids, id), dismissed }
  })
}

/** 取消 pin（不加入 dismissed） */
export const unpinBackgroundSession = (id: string): void => {
  if (!id) {
    return
  }
  useBackgroundSessions.setState((state) => ({ ids: withoutId(state.ids, id) }))
}

/** 用户手动关闭后台运行：移出 ids 并标记 dismissed（会话本身不删） */
export const closeBackgroundSession = (id: string): void => {
  if (!id) {
    return
  }
  useBackgroundSessions.setState((state) => {
    const dismissed = new Set(state.dismissed)
    dismissed.add(id)
    return { ids: withoutId(state.ids, id), dismissed }
  })
}

/**
 * 会话被删除时清理：从 ids 移除并清除 dismissed（不触发其它副作用）。
 * 与 close（标记 dismissed）和 unpin（保留 dismissed）语义不同。
 */
export const dropBackgroundSession = (id: string): void => {
  if (!id) {
    return
  }
  useBackgroundSessions.setState((state) => {
    if (!state.ids.includes(id) && !state.dismissed.has(id)) {
      return state
    }
    const dismissed = new Set(state.dismissed)
    dismissed.delete(id)
    return { ids: withoutId(state.ids, id), dismissed }
  })
}

export const isBackgroundSession = (id: string): boolean =>
  useBackgroundSessions.getState().ids.includes(id)

/**
 * 对话活动自动加入：本次访问期间会话有对话（发消息/回复/事件注入）即进入后台运行。
 * 已 dismissed 的会话不再自动加入（除非用户再次 pin 或运行小程序）。
 */
export const noteSessionActivity = (id: string): void => {
  if (!id) {
    return
  }
  useBackgroundSessions.setState((state) => {
    if (state.dismissed.has(id) || state.ids.includes(id)) {
      return state
    }
    return { ids: [...state.ids, id] }
  })
}

/**
 * 新消息到达（用户发消息 / 事件注入 / push-chat）：清除 dismissed 并加入后台运行
 * （spec：手动关闭后本次访问不再自动回归，除非再次手动 pin、运行小程序或新消息）。
 */
export const noteSessionMessage = (id: string): void => {
  if (!id) {
    return
  }
  useBackgroundSessions.setState((state) => {
    const dismissed = new Set(state.dismissed)
    dismissed.delete(id)
    return { ids: addId(state.ids, id), dismissed }
  })
}

/** 会话中运行/创建/打开小程序：自动加入并清除 dismissed */
export const noteSessionMiniApp = (id: string): void => {
  if (!id) {
    return
  }
  useBackgroundSessions.setState((state) => {
    const dismissed = new Set(state.dismissed)
    dismissed.delete(id)
    return { ids: addId(state.ids, id), dismissed }
  })
}

export const resetBackgroundSessions = (): void => {
  useBackgroundSessions.setState({ ids: [], dismissed: new Set<string>() })
}

export const listBackgroundSessions = (): string[] => [...useBackgroundSessions.getState().ids]
