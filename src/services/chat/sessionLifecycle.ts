/**
 * 会话生命周期 choke point（Owner 2026-12-31 / spec chat-session-runtime）：
 * 关闭运行中会话的唯一入口——侧栏运行中分区的关闭按钮（二次确认后）与工具面共用同一函数。
 * 一次调用同时做三件事：
 * 1) 中止该会话正在生成的回复（`stopReply` → abort，流式流程落 `settledReply = stopped`）；
 * 2) 停止该会话全部运行中小程序实例（含 suspended，`stopAllMiniAppsInSession`）；
 * 3) 把会话移出运行中分区并置 `dismissed`（`closeBackgroundSession`，保持既有 dismissed 语义）。
 *
 * 返回 `{stoppedReply, stoppedApps}` 供 UI/探针断言；不报错（对不存在的会话也是幂等空操作）。
 */
import { stopReply, useChatStore } from './store.js'
import { closeBackgroundSession } from './backgroundSessions.js'
import { stopAllMiniAppsInSession } from '../miniapp/host.js'

export type CloseRunningSessionResult = {
  /** 调用前该会话是否正在流式生成（abort 后落 stopped 为异步收尾） */
  stoppedReply: boolean
  /** 被停止的小程序实例数量 */
  stoppedApps: number
}

export const closeRunningSession = (sessionId: string): CloseRunningSessionResult => {
  if (!sessionId) {
    return { stoppedReply: false, stoppedApps: 0 }
  }
  const wasStreaming = Object.prototype.hasOwnProperty.call(
    useChatStore.getState().streaming,
    sessionId
  )
  stopReply(sessionId)
  const stoppedApps = stopAllMiniAppsInSession(sessionId)
  closeBackgroundSession(sessionId)
  return { stoppedReply: wasStreaming, stoppedApps }
}
