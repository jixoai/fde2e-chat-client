/**
 * 本地交易事件总线（极薄模块，无依赖，避免 hostGateway ↔ store 循环依赖）：
 * - hostGateway 收到买家 `POST /goods/{id}/orders` 写入本地 orders 后 emitLocalOrder，
 *   trade store 监听并刷新本地订单/UI 通知；
 * - relay 监听（order.paid / order.deliver）也经此通知 store。
 */
import type { LocalOrderRecord } from '../chat/schema.js'

export type LocalOrderListener = (order: LocalOrderRecord) => void
const listeners = new Set<LocalOrderListener>()

export const onLocalOrder = (listener: LocalOrderListener): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const emitLocalOrder = (order: LocalOrderRecord): void => {
  for (const listener of [...listeners]) {
    try {
      listener(order)
    } catch {
      // 监听器异常不影响写入方
    }
  }
}
