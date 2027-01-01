/**
 * 商户信号判定（纯函数；无 React/DOM 依赖，Node 可直接导入测试）。
 *
 * 商户（可看到侧栏「卖家中心」独立入口）判定：
 * - 本机当前账号有商品（含已下架）：myProducts.length > 0
 * - 或存在卖家角色订单：orders.some(o => o.role === 'seller' || (accountId && o.sellerAccountId === accountId))
 * - 或积分流水存在支付入账：ledger.some(e => e.reason === 'payment' && e.deltaCents > 0)
 *
 * myProducts / orders / ledger 均由 store 按当前账号过滤；accountId 参与订单归属兜底。
 */
export type MerchantProductLike = {
  sellerAccountId?: string
}

export type MerchantOrderLike = {
  role?: string
  sellerAccountId?: string
}

export type MerchantLedgerLike = {
  reason?: string
  deltaCents?: number
}

export type MerchantInput = {
  myProducts: readonly MerchantProductLike[] | null | undefined
  orders: readonly MerchantOrderLike[] | null | undefined
  ledger: readonly MerchantLedgerLike[] | null | undefined
  accountId: string | null | undefined
}

export const isMerchant = ({ myProducts, orders, ledger, accountId }: MerchantInput): boolean => {
  if ((myProducts ?? []).length > 0) {
    return true
  }
  if (
    (orders ?? []).some(
      (order) =>
        order.role === 'seller' ||
        Boolean(accountId && order.sellerAccountId && order.sellerAccountId === accountId)
    )
  ) {
    return true
  }
  return (ledger ?? []).some(
    (entry) => entry.reason === 'payment' && (entry.deltaCents ?? 0) > 0
  )
}
