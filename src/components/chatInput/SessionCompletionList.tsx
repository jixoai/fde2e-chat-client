import clsx from 'clsx'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { createPortal } from 'react-dom'
import { IconMessageOutline16 } from '../base/icons.js'
import type { SessionCompletionCandidate } from '../../services/chat/sessionRefInput.js'
import { useTranslate } from '../../i18n/index.js'
import styles from './ChatInput.module.css'

type CompletionPosition = {
  left: number
  width: number
  bottom: number
  maxHeight: number
}

const computePosition = (anchor: HTMLElement): CompletionPosition => {
  const rect = anchor.getBoundingClientRect()
  const viewport = window.visualViewport
  // 移动端键盘弹出时 visualViewport 才是可见区域；缩放态保持布局视口。
  const usable = viewport !== null && viewport.scale === 1
  const top = usable ? viewport.offsetTop : 0
  const left = usable ? viewport.offsetLeft : 0
  const height = usable ? viewport.height : window.innerHeight
  const width = usable ? viewport.width : window.innerWidth
  const margin = 8
  const boxWidth = Math.max(160, Math.min(rect.width, width - margin * 2))
  const boxLeft = Math.min(
    Math.max(rect.left, left + margin),
    Math.max(left + margin, left + width - margin - boxWidth)
  )
  const maxHeight = Math.max(48, Math.min(360, rect.top - top - margin * 2))
  // 底部贴 textarea 上方 8px，同时保证浮层顶端不越过视口顶部。
  const bottom = Math.max(
    margin,
    Math.min(top + height - rect.top + margin, top + height - margin - maxHeight - margin)
  )
  return { left: boxLeft, width: boxWidth, bottom, maxHeight }
}

type SessionCompletionListProps = {
  /** 锚点：textareaWrapper，浮层挂在它上方并随视口/滚动重算。 */
  anchorRef: RefObject<HTMLDivElement | null>
  items: SessionCompletionCandidate[]
  activeIndex: number
  emptyLabel: string
  label: string
  onPick: (index: number) => void
  onHover: (index: number) => void
}

/**
 * `#` 会话补全浮层：portal 到 body 的 fixed 定位列表，避免被输入框/消息列表的
 * overflow 裁剪；落在 textarea 上方、视口内 clamp，移动端 390 宽不横向溢出。
 */
export const SessionCompletionList = ({
  anchorRef,
  items,
  activeIndex,
  emptyLabel,
  label,
  onPick,
  onHover,
}: SessionCompletionListProps) => {
  const t = useTranslate()
  const listRef = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<CompletionPosition | null>(null)

  useLayoutEffect(() => {
    const update = () => {
      const anchor = anchorRef.current
      if (!anchor) {
        return
      }
      const next = computePosition(anchor)
      setPosition((previous) =>
        previous &&
        previous.left === next.left &&
        previous.width === next.width &&
        previous.bottom === next.bottom &&
        previous.maxHeight === next.maxHeight
          ? previous
          : next
      )
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    const viewport = window.visualViewport
    viewport?.addEventListener('resize', update)
    viewport?.addEventListener('scroll', update)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
      viewport?.removeEventListener('resize', update)
      viewport?.removeEventListener('scroll', update)
    }
  }, [anchorRef])

  // 键盘切换高亮项时保持其在浮层可视区内。
  useEffect(() => {
    const list = listRef.current
    if (!list || items.length === 0) {
      return
    }
    const option = list.querySelector<HTMLElement>(
      `[data-testid="session-completion-item"]:nth-child(${activeIndex + 1})`
    )
    option?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, items.length])

  if (position === null) {
    return null
  }

  return createPortal(
    <div
      ref={listRef}
      id="session-completion-listbox"
      className={styles.completion}
      data-testid="session-completion"
      role="listbox"
      aria-label={label}
      style={{
        left: position.left,
        width: position.width,
        bottom: position.bottom,
        maxHeight: position.maxHeight,
      }}
      // 保持 textarea 焦点：点击候选项不触发 blur。
      onMouseDown={(event) => event.preventDefault()}
    >
      {items.length === 0 ? (
        <div
          className={styles.completionEmpty}
          data-testid="session-completion-empty"
          role="status"
        >
          {emptyLabel}
        </div>
      ) : (
        items.map((item, index) => (
          <div
            key={item.id}
            id={`session-completion-option-${index}`}
            className={clsx(
              styles.completionItem,
              index === activeIndex && styles.completionItemActive
            )}
            data-testid="session-completion-item"
            data-session-id={item.id}
            role="option"
            aria-selected={index === activeIndex}
            onMouseEnter={() => onHover(index)}
            onClick={() => onPick(index)}
          >
            <span className={styles.completionIcon} aria-hidden>
              <IconMessageOutline16 />
            </span>
            <span className={styles.completionTitle}>{item.title || t('untitledChat')}</span>
          </div>
        ))
      )}
    </div>,
    document.body
  )
}
