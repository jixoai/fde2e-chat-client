/**
 * 消息面板 UI 本地状态（zustand，不持久化）：
 * - 面板开合；添加联系人弹窗；发送小程序选择器（供 Esc/遮罩层级判断）。
 * 联系人与消息权威状态在 services/dm/store.ts（useDmStore）。
 */
import { create } from 'zustand'

export type DmUiState = {
  panelOpen: boolean
  addContactOpen: boolean
  miniappPickerOpen: boolean
}

export const useDmUiState = create<DmUiState>(() => ({
  panelOpen: false,
  addContactOpen: false,
  miniappPickerOpen: false,
}))

export const openMessagesPanel = () => useDmUiState.setState({ panelOpen: true })

export const closeMessagesPanel = () =>
  useDmUiState.setState({ panelOpen: false, addContactOpen: false, miniappPickerOpen: false })

export const openAddContact = () => useDmUiState.setState({ addContactOpen: true })

export const closeAddContact = () => useDmUiState.setState({ addContactOpen: false })

export const openMiniAppPicker = () => useDmUiState.setState({ miniappPickerOpen: true })

export const closeMiniAppPicker = () => useDmUiState.setState({ miniappPickerOpen: false })
