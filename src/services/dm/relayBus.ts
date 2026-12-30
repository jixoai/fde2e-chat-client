/**
 * DM relay 帧分发总线（极薄模块，无任何依赖）：
 * - someevents 的 SSE 循环遇到 `event: dm-relay` 时调用 `dispatchDmRelay(payload)`，
 *   不进 handleFrameData、不更新 lastEventId/lastSeq/seenEventKeys；
 * - DM 服务（initDmService）通过 `setDmRelayListener(handleDmRelayEvent)` 注册监听器；
 * - 拆成独立模块避免 someevents ↔ dm/service 循环依赖。
 */
export type DmRelayListener = (payload: unknown) => void | Promise<void>

let listener: DmRelayListener | null = null

/** 注册 DM 中继监听器（返回注销函数；仅当仍是当前监听器时清空）。 */
export const setDmRelayListener = (fn: DmRelayListener | null): (() => void) => {
  listener = fn
  return () => {
    if (listener === fn) {
      listener = null
    }
  }
}

export const hasDmRelayListener = (): boolean => listener !== null

/** 交给已注册的 DM 监听器；未注册或监听器抛错时返回 false（不影响 SSE 循环）。 */
export const dispatchDmRelay = async (payload: unknown): Promise<boolean> => {
  const current = listener
  if (!current) {
    return false
  }
  try {
    await current(payload)
    return true
  } catch {
    return false
  }
}
