import { memo } from 'react'
import { selectSession } from '../../services/chat/store.js'
import { IconMessageOutline16 } from '../base/icons.js'
import './markdown.css'

/**
 * 会话引用芯片：会话气泡图标（单色 16px）+ 标题，内联可点击。
 * 点击/键盘 Enter/Space 调用 selectSession(id) 切到对应会话（路由由 store 导航入口同步）。
 */
export const SessionRefChip = memo(function SessionRefChip({
  sessionId,
  title,
}: {
  sessionId: string
  title: string
}) {
  const activate = () => {
    selectSession(sessionId)
  }
  return (
    <button
      type="button"
      className="session-ref-chip"
      data-testid="session-ref-chip"
      data-session-id={sessionId}
      role="link"
      aria-label={title}
      title={title}
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        activate()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          // 阻止按钮的原生 click 合成，避免重复触发
          event.preventDefault()
          activate()
        }
      }}
    >
      <span className="session-ref-chip-icon" aria-hidden="true">
        <IconMessageOutline16 />
      </span>
      <span className="session-ref-chip-title">{title}</span>
    </button>
  )
})
