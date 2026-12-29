/**
 * 交易 UI 轻量本地状态（zustand）：
 * - 面板开合与当前 Tab；
 * - 密码对话框续跑后的订单解密/交付结果缓存（供订单卡片与确认图层展示）；
 * - 全局确认图层错误文案（密码对话框续跑失败时也能回写）。
 *
 * 仅 UI 状态，不持久化；交易账户/意图/订单等权威状态仍在 services/trade/store.ts。
 */
import { create } from 'zustand'

export type TradeTab = 'transfer' | 'intents' | 'ledger' | 'products' | 'orders' | 'subscriptions'

export type TradeUiState = {
  panelOpen: boolean
  tab: TradeTab
  confirmError: string | null
  /** 最近一次卖家解密买家输入的结果 */
  decryptedInput: { orderId: string; data: unknown } | null
  /** 最近一次买家读取交付内容的结果 */
  delivery: { orderId: string; data: unknown } | null
}

export const useTradeUiState = create<TradeUiState>(() => ({
  panelOpen: false,
  tab: 'transfer',
  confirmError: null,
  decryptedInput: null,
  delivery: null,
}))

export const openTradePanel = (tab?: TradeTab) =>
  useTradeUiState.setState({
    panelOpen: true,
    ...(tab ? { tab } : {}),
  })

export const closeTradePanel = () => useTradeUiState.setState({ panelOpen: false })

export const setTradeTab = (tab: TradeTab) => useTradeUiState.setState({ tab })

export const setConfirmError = (error: string | null) =>
  useTradeUiState.setState({ confirmError: error })

export const setDecryptedInput = (value: { orderId: string; data: unknown } | null) =>
  useTradeUiState.setState({ decryptedInput: value })

export const setDeliveryResult = (value: { orderId: string; data: unknown } | null) =>
  useTradeUiState.setState({ delivery: value })

export const clearTradeUiResults = () =>
  useTradeUiState.setState({ decryptedInput: null, delivery: null, confirmError: null })
