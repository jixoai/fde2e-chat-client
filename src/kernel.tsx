import type { Root } from 'react-dom/client'
import { App, bootstrapRuntime } from './app/App.js'
import {
  initChat,
  selectSession,
  useChatStore,
} from './services/chat/store.js'
import { getDraft, hydrateDrafts, setDraftText } from './services/chat/drafts.js'
import { readActiveSessionId, writeActiveSessionId } from './services/chat/activeSession.js'
import { loadAllDrafts } from './boot/draftDb.js'
import { flushQueuedSendsCore, type FlushQueuedSendsResult } from './services/chat/queuedFlush.js'

export type { FlushQueuedSendsOptions, FlushQueuedSendsResult } from './services/chat/queuedFlush.js'

const flushQueuedSends = (): Promise<FlushQueuedSendsResult> =>
  flushQueuedSendsCore(bootstrapRuntime)

/**
 * 内核启动：初始化 chat → 恢复最新活跃会话（仅当存在于列表）→ render App 接管同一根 →
 * 置 bootPhase='kernel' → 按 FIFO flush 壳阶段排队发送。
 * 抛错由 kernelLoader 捕获并展示壳错误态（已排队文本由 kernelLoader 回填草稿）。
 */
export const startKernel = async (root: Root): Promise<void> => {
  // 启动壳已从 IndexedDB 回填草稿；内核 initChat 后再次补读 IDB 兜底（hydrateDrafts 不覆盖 dirty key）。
  await initChat()
  try {
    const drafts = await loadAllDrafts()
    hydrateDrafts(drafts)
  } catch {
    // IDB 失败不阻塞内核启动
  }
  // 活跃会话以 localStorage 最新值为准（壳点击会话立即写入）；不存在则清空。
  const storedActiveId = readActiveSessionId()
  const known = storedActiveId !== null && useChatStore.getState().sessions.some((s) => s.id === storedActiveId)
  if (known && storedActiveId !== null) {
    selectSession(storedActiveId)
  } else {
    writeActiveSessionId(null)
  }
  // 等目标会话加载完毕（成功进入 sessionCache 或失败进入 sessionLoadErrors），再渲染 App。
  const activeId = useChatStore.getState().activeId
  if (activeId !== null) {
    for (let i = 0; i < 400; i += 1) {
      const chat = useChatStore.getState()
      if (
        Object.hasOwn(chat.sessionCache, activeId) ||
        chat.sessionLoadErrors[activeId] === true ||
        !chat.ready
      ) {
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }
  root.render(<App />)
  // 等 App 首帧挂载（DOM 出现 data-boot-app 标记）再置 kernel 阶段；最多 400ms 兜底。
  for (let i = 0; i < 40; i += 1) {
    if (document.querySelector('[data-boot-app="1"]')) {
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  document.documentElement.dataset.bootPhase = 'kernel'
  // 渲染后 flush 排队发送（不阻塞内核渲染返回）。
  void flushQueuedSends()
}

// 供探针/调试读取（不参与 UI）。
export const __kernelInternals = {
  flushQueuedSends,
  getDraft,
  setDraftText,
}
