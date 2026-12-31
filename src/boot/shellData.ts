/**
 * 启动壳数据加载：并发读 sessionSummaries（仅 id/title/createdAt/updatedAt）与 drafts，
 * 写入 bootState 并回填草稿内存。任一失败只记录不阻塞壳（输入框立即可用）。
 */
import { hydrateDrafts } from '../services/chat/drafts.js'
import { useBootState } from './bootState.js'
import { loadAllDrafts, loadShellSummaries } from './draftDb.js'

export const loadShellData = async (): Promise<void> => {
  const [summariesResult, draftsResult] = await Promise.allSettled([
    loadShellSummaries(),
    loadAllDrafts(),
  ])
  if (draftsResult.status === 'fulfilled') {
    hydrateDrafts(draftsResult.value)
  } else {
    // IDB 不可用：不覆盖已输入内容，不阻塞输入；壳继续显示占位/空列表。
    void draftsResult.reason
  }
  if (summariesResult.status === 'fulfilled') {
    useBootState.setState({ summaries: summariesResult.value, summariesLoaded: true })
  } else {
    useBootState.setState({ summaries: [], summariesLoaded: true })
    void summariesResult.reason
  }
}
