import { createRoot } from 'react-dom/client'
import { setupTheme } from './app/theme.js'
import { BootShell } from './boot/BootShell.js'
import { setBootPhase, scheduleKernelLoad } from './boot/kernelLoader.js'
import { loadShellData } from './boot/shellData.js'
import { installDraftFlushHandlers } from './services/chat/drafts.js'
import './app/theme.css'
import './app/global.css'

// 首屏壳：只渲染轻量 BootShell（主题/设置/i18n/草稿/会话列表/输入/排队），
// 内核（App + store/miniapp/trade/dm/comm/markdown 等全量）在首屏绘制后动态 import 接管同一根。
setupTheme()
setBootPhase('shell')

// 壳阶段即安装草稿兜底 flush（pagehide / visibilitychange hidden）。
installDraftFlushHandlers()

const root = createRoot(document.getElementById('root') as HTMLElement)
root.render(<BootShell />)

// 并发恢复会话列表与草稿（IDB 失败/晚到不阻塞输入、不覆盖用户输入）。
void loadShellData()

// 首屏绘制后加载内核 chunk；失败/超时由壳显示错误与重试，排队文本回填草稿。
scheduleKernelLoad(root)
