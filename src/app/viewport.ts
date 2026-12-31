import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react'

/**
 * 三档视口断点（Owner 2026-12-31 需求 10）：
 * - mobile：宽 < 768；
 * - tablet：768 ≤ 宽 < 1024，或竖屏 pad（宽 < 1200 且高 > 宽，如 1024×1366 竖屏）；
 * - desktop：其余（1024×768 横屏、1440×900 等）。
 * 纯函数，SSR/Node 探针安全。
 */
export type LayoutBreakpoint = 'mobile' | 'tablet' | 'desktop'

const FALLBACK_WIDTH = 1280
const FALLBACK_HEIGHT = 900

export const classifyViewport = (width: number, height: number): LayoutBreakpoint => {
  const w =
    typeof width === 'number' && Number.isFinite(width) && width > 0 ? width : FALLBACK_WIDTH
  const h =
    typeof height === 'number' && Number.isFinite(height) && height > 0 ? height : FALLBACK_HEIGHT
  if (w < 768) {
    return 'mobile'
  }
  if (w < 1024 || (w < 1200 && h > w)) {
    return 'tablet'
  }
  return 'desktop'
}

const readViewport = (): { width: number; height: number } => {
  if (typeof window === 'undefined') {
    return { width: FALLBACK_WIDTH, height: FALLBACK_HEIGHT }
  }
  return { width: window.innerWidth, height: window.innerHeight }
}

const subscribeBreakpoint = (onChange: () => void) => {
  if (typeof window === 'undefined') {
    return () => {}
  }
  window.addEventListener('resize', onChange)
  window.addEventListener('orientationchange', onChange)
  return () => {
    window.removeEventListener('resize', onChange)
    window.removeEventListener('orientationchange', onChange)
  }
}

const getBreakpointSnapshot = (): LayoutBreakpoint => {
  const { width, height } = readViewport()
  return classifyViewport(width, height)
}

const getServerBreakpointSnapshot = (): LayoutBreakpoint => 'desktop'

/** 当前布局断点（resize / orientationchange 订阅；SSR/测试安全，默认 desktop） */
export const useLayoutBreakpoint = (): LayoutBreakpoint =>
  useSyncExternalStore(
    subscribeBreakpoint,
    getBreakpointSnapshot,
    getServerBreakpointSnapshot
  )

/** 窄于 768px 按移动端布局（等价于 useLayoutBreakpoint() === 'mobile'） */
export const useIsMobile = () => useLayoutBreakpoint() === 'mobile'

const preventPageScroll = (event: TouchEvent) => {
  if (event.touches.length !== 1) {
    return
  }
  for (
    let element = event.target instanceof Element ? event.target : null;
    element && element !== document.body;
    element = element.parentElement
  ) {
    const style = getComputedStyle(element)
    const scrollsY =
      /auto|scroll/.test(style.overflowY) && element.scrollHeight > element.clientHeight
    const scrollsX =
      /auto|scroll/.test(style.overflowX) && element.scrollWidth > element.clientWidth
    if (scrollsY || scrollsX) {
      return
    }
  }
  event.preventDefault()
}

/** 阻止移动端整页滚动，保留内部可滚动区域的滚动和双指缩放。 */
export const usePreventPageScroll = (enabled: boolean) => {
  useEffect(() => {
    if (!enabled) {
      return
    }
    document.addEventListener('touchmove', preventPageScroll, { passive: false })
    return () => document.removeEventListener('touchmove', preventPageScroll)
  }, [enabled])
}

/** 移动端页面跟随视觉视口，键盘弹出后顶栏和输入框仍留在可见区域。 */
export const useMobileViewport = (enabled: boolean) => {
  const frameRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const frame = frameRef.current
    if (!enabled || !frame) {
      return
    }
    const viewport = window.visualViewport
    const inputSelector = 'textarea, input:not([type="file"])'
    let animationFrame = 0
    const reset = () => {
      frame.style.removeProperty('--app-viewport-height')
      frame.style.removeProperty('--app-viewport-top')
    }
    const update = () => {
      // 双指缩放由浏览器处理，保持当前布局尺寸。
      if (viewport && viewport.scale !== 1) {
        return
      }
      // 失焦后直接恢复 CSS 的全高布局，不等 Safari 收键盘后的 resize。
      if (!document.activeElement?.matches(inputSelector)) {
        reset()
        return
      }
      frame.style.setProperty(
        '--app-viewport-height',
        `${viewport?.height ?? window.innerHeight}px`
      )
      frame.style.setProperty('--app-viewport-top', `${viewport?.offsetTop ?? 0}px`)
    }
    const scheduleFrame = () => {
      cancelAnimationFrame(animationFrame)
      animationFrame = requestAnimationFrame(update)
    }
    const schedule = () => {
      // 先同步跟上键盘动画，下一帧再校准 Safari 延迟更新的视口读数。
      update()
      scheduleFrame()
    }
    const onFocusIn = () => {
      if (document.activeElement?.matches(inputSelector)) {
        schedule()
      }
    }

    update()
    viewport?.addEventListener('resize', schedule)
    viewport?.addEventListener('scroll', schedule)
    window.addEventListener('resize', schedule)
    document.addEventListener('focusin', onFocusIn)
    // 等点击和焦点切换完成，避免按钮移动、或切换输入框时短暂恢复全高。
    document.addEventListener('focusout', scheduleFrame)
    return () => {
      cancelAnimationFrame(animationFrame)
      viewport?.removeEventListener('resize', schedule)
      viewport?.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
      document.removeEventListener('focusin', onFocusIn)
      document.removeEventListener('focusout', scheduleFrame)
      reset()
    }
  }, [enabled])

  return frameRef
}
