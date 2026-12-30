/**
 * 收银台回跳后的补刷新调度（纯逻辑，无模块副作用；便于探针行为测试）。
 *
 * 页面从 PAY 收银台回跳会整页重载：SSE 从 lastSeq=0 起连且不补发历史事件，
 * 若 points.recharged 在首刷之后、SSE 建连之前落库会漏掉。按退避多次刷新，
 * 直到余额相对初始值增长或次数用尽。
 */
export type RechargeReturnRefreshHandle = { cancel: () => void }

export const scheduleRechargeReturnRefresh = (options: {
  initialBalance: number | null
  refresh: () => Promise<void>
  readBalance: () => number | null
  delaysMs?: number[]
}): RechargeReturnRefreshHandle => {
  const { initialBalance, refresh, readBalance } = options
  const delaysMs = options.delaysMs && options.delaysMs.length > 0
    ? options.delaysMs
    : [2000, 5000, 10000, 20000, 30000, 30000]
  let cancelled = false
  const timers: Array<ReturnType<typeof setTimeout>> = []
  const attempt = (index: number): void => {
    if (cancelled || index >= delaysMs.length) {
      return
    }
    const timer = setTimeout(() => {
      if (cancelled) {
        return
      }
      void refresh().then(() => {
        if (cancelled) {
          return
        }
        const current = readBalance()
        if (initialBalance !== null && current !== null && current > initialBalance) {
          return
        }
        attempt(index + 1)
      })
    }, delaysMs[index])
    timers.push(timer)
  }
  attempt(0)
  return {
    cancel: () => {
      cancelled = true
      for (const timer of timers) {
        clearTimeout(timer)
      }
      timers.length = 0
    },
  }
}
