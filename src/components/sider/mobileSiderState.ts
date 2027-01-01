import { create } from 'zustand'
import { withViewTransition } from '../../app/viewTransition.js'

/** 移动端侧边栏抽屉：顶栏菜单按钮打开，点遮罩、切换会话或开启新对话后关闭 */
export const useMobileSider = create(() => ({ open: false }))

/** 幂等：状态未变时不发起过渡（避免挂载/切换会话等重复调用触发空过渡） */
export const openMobileSider = () => {
  if (useMobileSider.getState().open) {
    return
  }
  withViewTransition(() => useMobileSider.setState({ open: true }))
}

export const closeMobileSider = () => {
  if (!useMobileSider.getState().open) {
    return
  }
  withViewTransition(() => useMobileSider.setState({ open: false }))
}
