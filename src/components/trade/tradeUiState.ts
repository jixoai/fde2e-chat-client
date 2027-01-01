/**
 * 交易 UI 轻量本地状态（zustand）：
 * - 面板开合、买方/卖方角色与各自 Tab；
 * - 密码对话框续跑后的订单解密/交付结果缓存（供订单卡片与确认图层展示）；
 * - 全局确认图层错误文案（密码对话框续跑失败时也能回写）。
 *
 * 仅 UI 状态，不持久化；交易账户/意图/订单等权威状态仍在 services/trade/store.ts。
 */
import { create } from 'zustand'

export type TradeRole = 'buyer' | 'seller'

export type BuyerTab = 'products' | 'orders' | 'intents' | 'ledger' | 'transfer'
export type SellerTab = 'products' | 'orders' | 'ledger' | 'subscriptions'
export type TradeTab = BuyerTab | SellerTab

export const BUYER_TAB_KEYS: readonly BuyerTab[] = ['products', 'orders', 'intents', 'ledger', 'transfer']
export const SELLER_TAB_KEYS: readonly SellerTab[] = ['products', 'orders', 'ledger', 'subscriptions']

const DEFAULT_BUYER_TAB: BuyerTab = 'products'
const DEFAULT_SELLER_TAB: SellerTab = 'products'

const isBuyerTab = (value: string): value is BuyerTab =>
  (BUYER_TAB_KEYS as readonly string[]).includes(value)

const isSellerTab = (value: string): value is SellerTab =>
  (SELLER_TAB_KEYS as readonly string[]).includes(value)

export type TradeUiState = {
  panelOpen: boolean
  role: TradeRole
  buyerTab: BuyerTab
  sellerTab: SellerTab
  confirmError: string | null
  /** 最近一次卖家解密买家输入的结果 */
  decryptedInput: { orderId: string; data: unknown } | null
  /** 最近一次买家读取交付内容的结果 */
  delivery: { orderId: string; data: unknown } | null
}

export const useTradeUiState = create<TradeUiState>(() => ({
  panelOpen: false,
  role: 'buyer',
  buyerTab: DEFAULT_BUYER_TAB,
  sellerTab: DEFAULT_SELLER_TAB,
  confirmError: null,
  decryptedInput: null,
  delivery: null,
}))

export const openTradePanel = (options: { role?: TradeRole; tab?: string } = {}) => {
  const targetRole: TradeRole = options.role ?? 'buyer'
  const requestedTab = options.tab ?? ''
  if (targetRole === 'seller') {
    useTradeUiState.setState({
      panelOpen: true,
      role: 'seller',
      sellerTab: isSellerTab(requestedTab) ? requestedTab : DEFAULT_SELLER_TAB,
    })
    return
  }
  useTradeUiState.setState({
    panelOpen: true,
    role: 'buyer',
    buyerTab: isBuyerTab(requestedTab) ? requestedTab : DEFAULT_BUYER_TAB,
  })
}

export const closeTradePanel = () => useTradeUiState.setState({ panelOpen: false })

/** 切换买方/卖方角色：保留各自角色已选中的 Tab */
export const setTradeRole = (role: TradeRole) => useTradeUiState.setState({ role })

/** 写入当前角色对应的 Tab（不属于该角色的 key 忽略） */
export const setTradeTab = (key: string) =>
  useTradeUiState.setState((state) => {
    if (state.role === 'seller') {
      return isSellerTab(key) ? { sellerTab: key } : {}
    }
    return isBuyerTab(key) ? { buyerTab: key } : {}
  })

export const setConfirmError = (error: string | null) =>
  useTradeUiState.setState({ confirmError: error })

export const setDecryptedInput = (value: { orderId: string; data: unknown } | null) =>
  useTradeUiState.setState({ decryptedInput: value })

export const setDeliveryResult = (value: { orderId: string; data: unknown } | null) =>
  useTradeUiState.setState({ delivery: value })

export const clearTradeUiResults = () =>
  useTradeUiState.setState({ decryptedInput: null, delivery: null, confirmError: null })
