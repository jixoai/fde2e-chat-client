import clsx from 'clsx'
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { VIEWPORT_PADDING, useDismiss } from '../base/anchored.js'
import type { MenuOption } from '../base/Menu.js'
import styles from './SessionItem.module.css'

/**
 * 会话右键菜单：按鼠标坐标（或键盘触发时的条目位置）portal 到 body 的 fixed 浮层，
 * 视口内 clamp（8px padding），打开即聚焦首项，ArrowUp/Down 循环、Home/End、
 * Enter/Space 触发（原生 button），Esc/点外关闭；点击任一项后关闭并执行。
 * 选项与省略号 Menu 共用同一 `MenuOption[]` 集合（由 SessionItem 统一构建），避免两套逻辑漂移。
 */
export const SessionContextMenu = ({
  point,
  options,
  onClose,
  label,
  testId = 'session-context-menu',
}: {
  /** 视口坐标（event.clientX/clientY） */
  point: { x: number; y: number }
  options: MenuOption[]
  onClose: () => void
  label?: string
  testId?: string
}) => {
  const floatingRef = useRef<HTMLDivElement | null>(null)
  const menuId = useId()
  const [position, setPosition] = useState<{ left: number; top: number; maxHeight?: number } | null>(
    null
  )

  // 挂载后同步测量自身尺寸，在绘制前完成视口内 clamp（8px padding）
  useLayoutEffect(() => {
    const el = floatingRef.current
    if (!el) {
      return
    }
    const { width, height } = el.getBoundingClientRect()
    const pad = VIEWPORT_PADDING
    const maxHeight = Math.max(40, window.innerHeight - pad * 2)
    const renderedHeight = Math.min(height, maxHeight)
    const left = Math.max(pad, Math.min(point.x, window.innerWidth - width - pad))
    const top = Math.max(pad, Math.min(point.y, window.innerHeight - renderedHeight - pad))
    setPosition(height > maxHeight ? { left, top, maxHeight } : { left, top })
  }, [point.x, point.y])

  useDismiss(true, [floatingRef], onClose, { captureEscape: true })

  // 窗口尺寸变化或页面滚动时关闭（视口坐标已失效；滚动忽略菜单内部滚动）
  useEffect(() => {
    const close = (event?: Event) => {
      if (event?.target instanceof Node && floatingRef.current?.contains(event.target)) {
        return
      }
      onClose()
    }
    window.addEventListener('resize', close, { passive: true })
    window.addEventListener('scroll', close, { capture: true, passive: true })
    return () => {
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', close, { capture: true })
    }
  }, [onClose])

  // 定位完成后聚焦首项（未定位时 visibility:hidden 不可聚焦）；键盘可达入口
  useLayoutEffect(() => {
    if (!position) {
      return
    }
    const el = floatingRef.current
    if (!el || el.contains(document.activeElement)) {
      return
    }
    el.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
  }, [position])

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') {
      return
    }
    const el = floatingRef.current
    if (!el) {
      return
    }
    const items = [...el.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    if (items.length === 0) {
      return
    }
    event.preventDefault()
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    let next = 0
    if (event.key === 'ArrowDown') {
      next = current < 0 ? 0 : (current + 1) % items.length
    } else if (event.key === 'ArrowUp') {
      next = current <= 0 ? items.length - 1 : current - 1
    } else if (event.key === 'End') {
      next = items.length - 1
    }
    items[next]?.focus()
  }

  return createPortal(
    <div
      ref={floatingRef}
      id={menuId}
      className={styles.contextMenu}
      style={
        position
          ? { left: position.left, top: position.top, maxHeight: position.maxHeight }
          : { visibility: 'hidden' }
      }
      role="menu"
      aria-label={label}
      data-testid={testId}
      onKeyDown={onKeyDown}
      onContextMenu={(event) => event.preventDefault()}
    >
      {options.map((option) => (
        <button
          key={option.key}
          type="button"
          role="menuitem"
          className={clsx(styles.contextMenuItem, option.danger && styles.contextMenuDanger)}
          data-testid="session-context-menu-item"
          data-menu-key={option.key}
          onClick={() => {
            onClose()
            option.onSelect()
          }}
        >
          <span className={styles.contextMenuIcon}>{option.icon}</span>
          <span className={styles.contextMenuLabel}>{option.label}</span>
        </button>
      ))}
    </div>,
    document.body
  )
}
