/**
 * 页面离开守卫（Owner 2026-12-31 / spec chat-session-runtime）：
 * - 当前有任意会话正在流式回复，或当前有任意运行中小程序实例（不含 suspended——挂起不占用运行资源）时，
 *   `beforeunload` 触发原生离开确认（`event.preventDefault()` + `event.returnValue = ''`）；
 * - 无运行中内容时不拦截；
 * - `pagehide` / `visibilitychange` 的既有保存逻辑仍在 `bindChatPersistence`，互不替代。
 *
 * 纯函数 `shouldWarnBeforeUnload({streamingIds, instances})` 供探针直接断言；hook 在 App 顶层挂监听。
 */
import { useEffect } from 'react'
import { useChatStore } from './store.js'
import { getRunningInstances } from '../miniapp/host.js'

export type RunningGuardInput = {
  /** 正在流式回复的会话 id */
  streamingIds: readonly string[]
  /** 当前运行中的小程序实例（含 suspended；suspended 不算运行资源） */
  instances: readonly { status: string }[]
}

/** 是否存在需要离开确认的运行中内容（流式回复，或非 suspended 的小程序实例） */
export const hasRunningWork = (input: RunningGuardInput): boolean =>
  input.streamingIds.length > 0 ||
  input.instances.some((instance) => instance.status !== 'suspended')

/** 给定 beforeunload 事件是否需要拦截并弹原生确认（纯函数，供探针） */
export const shouldWarnBeforeUnload = (input: RunningGuardInput): boolean => hasRunningWork(input)

/** 读取当前 store/host 实时状态判定是否需要离开确认 */
export const hasRunningWorkNow = (): boolean =>
  hasRunningWork({
    streamingIds: Object.keys(useChatStore.getState().streaming),
    instances: getRunningInstances(),
  })

/**
 * 返回 beforeunload 事件处理器（Node 探针可直接调用验证 preventDefault/returnValue 语义）。
 * 仅当存在运行中内容时拦截；无运行内容时什么都不做（allow navigation）。
 */
export const createBeforeUnloadHandler = () => (event: BeforeUnloadEvent): string | undefined => {
  if (!hasRunningWorkNow()) {
    return undefined
  }
  event.preventDefault()
  // 兼容 Chromium / Firefox / Safari 触发原生离开确认
  event.returnValue = ''
  return ''
}

/** App 顶层挂载 beforeunload 守卫（页面生命周期内常驻；无运行内容时不拦截） */
export const useBeforeUnloadGuard = (): void => {
  useEffect(() => {
    if (typeof window === 'undefined') {
      return
    }
    const handler = createBeforeUnloadHandler()
    window.addEventListener('beforeunload', handler)
    return () => {
      window.removeEventListener('beforeunload', handler)
    }
  }, [])
}
