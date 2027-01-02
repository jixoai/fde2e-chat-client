import clsx from 'clsx'
import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useAnchoredPosition, useDismiss, type Align, type Side } from './anchored.js'
import styles from './Popover.module.css'

/**
 * 点击触发、按需展开的浮层底座（对齐本仓 Select / ContextStatusBar 形态：
 * portal 到 body + useAnchoredPosition 视口内收口 + useDismiss 点外/Esc 关闭）。
 * - Esc 只关闭浮层（captureEscape），不连带关闭外层面板；
 * - 打开时聚焦首个操作、关闭时把焦点还给触发元素（不抢已打开对话框的焦点）。
 */
export const Popover = ({
  open,
  onClose,
  anchorRef,
  side = 'bottom',
  align = 'start',
  offset = 6,
  testId,
  label,
  className,
  children,
}: {
  open: boolean
  onClose: () => void
  anchorRef: RefObject<HTMLElement | null>
  side?: Side
  align?: Align
  offset?: number
  testId?: string
  label?: string
  className?: string
  children: ReactNode
}) => {
  const autoFocusedRef = useRef(false)
  // floatingRef 必须用 useAnchoredPosition 返回的 ref（它负责测量浮层自身尺寸并定位）
  const { position, floatingRef } = useAnchoredPosition<HTMLElement, HTMLDivElement>(open, {
    side,
    align,
    offset,
    measureKey: children,
    anchorRef,
  })
  // Esc 只关浮层，不让外层交易面板一起关闭
  useDismiss(open, [anchorRef, floatingRef], onClose, { captureEscape: true })

  // 关闭/卸载时：若焦点落在浮层内（或随卸载回到 body），归还给触发元素
  useLayoutEffect(() => {
    if (!open) {
      autoFocusedRef.current = false
      return
    }
    const floating = floatingRef.current
    const anchor = anchorRef.current
    return () => {
      autoFocusedRef.current = false
      const active = document.activeElement
      if (!active || active === document.body || (floating && floating.contains(active))) {
        anchor?.focus({ preventScroll: true })
      }
    }
  }, [open, anchorRef, floatingRef])

  // 定位完成后聚焦首个可操作元素（定位前 visibility:hidden 不可聚焦）
  useLayoutEffect(() => {
    if (!open || !position || autoFocusedRef.current) {
      return
    }
    const floating = floatingRef.current
    if (!floating) {
      return
    }
    autoFocusedRef.current = true
    const target = floating.querySelector<HTMLElement>(
      'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'
    )
    target?.focus({ preventScroll: true })
  }, [open, position, floatingRef])

  if (!open) {
    return null
  }
  return createPortal(
    <div
      ref={floatingRef}
      className={clsx(styles.popover, className)}
      style={position ?? { top: 0, left: 0, visibility: 'hidden' }}
      role="dialog"
      aria-label={label}
      data-testid={testId}
    >
      {children}
    </div>,
    document.body
  )
}
