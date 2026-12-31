/**
 * 小程序图标组件（面板标题栏 / 底部 Dock / 桌面 / 列表共用）。
 *
 * - 有 `icon.png`：直接显示（img）；
 * - 有 `icon` 但无 png：按需异步渲染（`renderIconToPng`，默认渲染 thumb 尺寸缓存到模块内 map），
 *   渲染中显示同色渐变占位；
 * - 无 icon：按名称首字生成默认渐变 squircle（纯 CSS/内联 SVG，无需异步渲染）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MiniAppIcon } from '../../services/miniapp/iconGen/types.js'
import {
  defaultIconForName,
  iconSpecHash,
  renderIconToPng,
} from '../../services/miniapp/iconGen/glrender.js'
import { squirclePathD } from '../../services/miniapp/iconGen/squircle.js'
import styles from './AppIcon.module.css'

/** 已渲染的 PNG 缓存：`${hash}@${size}` → dataURL（跨组件共享，避免重复渲染） */
const renderedCache = new Map<string, string>()
const pendingRenders = new Map<string, Promise<string>>()

const DEFAULT_COLORS: [string, string][] = [
  ['#6366F1', '#A855F7'],
  ['#0EA5E9', '#22D3EE'],
  ['#F59E0B', '#F97316'],
  ['#10B981', '#34D399'],
  ['#EC4899', '#F43F5E'],
  ['#8B5CF6', '#6366F1'],
]

const paletteForName = (name: string): [string, string] => {
  let sum = 0
  for (let i = 0; i < name.length; i += 1) {
    sum += name.charCodeAt(i)
  }
  return DEFAULT_COLORS[sum % DEFAULT_COLORS.length] as [string, string]
}

const initialForName = (name: string): string => (name.trim().slice(0, 1) || 'A').toUpperCase()

const backgroundStyle = (icon: MiniAppIcon | undefined, name: string): React.CSSProperties => {
  const bg = icon?.layers.find((layer) => layer.kind === 'background')
  if (bg && bg.fill && typeof bg.fill === 'object') {
    const angle = bg.fill.angle ?? 135
    return { backgroundImage: `linear-gradient(${angle}deg, ${bg.fill.from}, ${bg.fill.to})` }
  }
  if (bg && typeof bg.fill === 'string') {
    return { backgroundColor: bg.fill }
  }
  const [from, to] = paletteForName(name)
  return { backgroundImage: `linear-gradient(135deg, ${from}, ${to})` }
}

/** 1024 SVG squircle 轮廓 path（供占位/默认图标 mask 复用；只算一次） */
let squircleMaskPath: string | null = null
const getSquircleMaskPath = (): string => (squircleMaskPath ??= squirclePathD(1024))

export type AppIconProps = {
  /** 图标规格（可选；无则默认生成） */
  icon?: MiniAppIcon | null
  /** 小程序 appId（缓存键） */
  appId?: string
  /** 名称（默认图标首字/渐变色） */
  name?: string
  /** 显示边长（px；默认 32） */
  size?: number
  className?: string
  /** 渲染优先级：thumb 用 128，desktop 用 128，dock 用 64 */
  renderSize?: number
}

/**
 * 小程序图标：优先 png / thumb 缓存；按需异步渲染（renderSize）；无 icon 用默认首字+渐变。
 */
export const AppIcon = ({
  icon,
  appId,
  name = '',
  size = 32,
  className,
  renderSize,
}: AppIconProps) => {
  const effectiveRenderSize = renderSize ?? (size <= 32 ? 64 : size <= 72 ? 128 : 256)
  // P2-8：小尺寸（≤64：标题栏/Dock/桌面 64）优先 thumb（128），避免加载 1024 PNG
  const preferThumb = size <= 72
  const displayName = name || appId || 'A'
  // 无 icon：默认生成（同步可用）
  const fallbackIcon = useMemo(() => defaultIconForName(displayName), [displayName])
  const effectiveIcon = icon ?? fallbackIcon
  const hash = useMemo(
    () => (icon ? `${iconSpecHash(icon)}@${effectiveRenderSize}` : ''),
    [icon, effectiveRenderSize]
  )
  const pickCached = useCallback(
    (target: MiniAppIcon | null | undefined): string | null => {
      if (!target) {
        return null
      }
      if (preferThumb) {
        return target.thumb ?? target.png ?? null
      }
      return target.png ?? target.thumb ?? null
    },
    [preferThumb]
  )
  const [src, setSrc] = useState<string | null>(() => {
    if (!icon) {
      return null
    }
    const picked = pickCached(icon)
    if (picked) {
      return picked
    }
    return hash ? renderedCache.get(hash) ?? null : null
  })
  const mountedRef = useRef(true)

  // 图标规格变化时更新 src 并触发按需渲染
  useEffect(() => {
    mountedRef.current = true
    if (!hash || !icon || icon.png || icon.thumb) {
      setSrc(pickCached(icon))
      return () => {
        mountedRef.current = false
      }
    }
    const cached = renderedCache.get(hash)
    if (cached) {
      setSrc(cached)
      return () => {
        mountedRef.current = false
      }
    }
    setSrc(null)
    let pending = pendingRenders.get(hash)
    if (!pending) {
      pending = renderIconToPng(icon, effectiveRenderSize)
        .then((png) => {
          if (png) {
            renderedCache.set(hash, png)
          }
          return png
        })
        .finally(() => {
          pendingRenders.delete(hash)
        })
      pendingRenders.set(hash, pending)
    }
    void pending
      .then((png) => {
        if (mountedRef.current && png) {
          setSrc(png)
        }
      })
      .catch(() => {})
    return () => {
      mountedRef.current = false
    }
  }, [hash, icon, effectiveRenderSize, pickCached])

  const bg = backgroundStyle(effectiveIcon, displayName)
  const radiusMask = getSquircleMaskPath()
  const sizeStyle = { width: `${size}px`, height: `${size}px` }

  if (src) {
    return (
      <img
        src={src}
        alt={displayName}
        className={className ? `${styles.icon} ${className}` : styles.icon}
        style={sizeStyle}
        draggable={false}
        data-testid="miniapp-app-icon"
        data-app-id={appId ?? ''}
      />
    )
  }

  // 占位/默认：CSS 渐变 squircle（mask 按 1024 坐标系缩放）或内联 SVG 轮廓
  const initial = initialForName(displayName)
  return (
    <span
      className={className ? `${styles.icon} ${styles.fallback} ${className}` : `${styles.icon} ${styles.fallback}`}
      style={{ ...sizeStyle, ...bg }}
      aria-label={displayName}
      role="img"
      data-testid="miniapp-app-icon"
      data-app-id={appId ?? ''}
      data-fallback={icon ? 'rendering' : 'default'}
    >
      <svg
        viewBox="0 0 1024 1024"
        className={styles.fallbackShape}
        aria-hidden="true"
        focusable="false"
      >
        <path d={radiusMask} fill="rgba(255,255,255,0.14)" />
        <path d={radiusMask} fill="none" stroke="rgba(255,255,255,0.35)" strokeWidth="6" />
      </svg>
      <span className={styles.initial} style={{ fontSize: `${Math.round(size * 0.46)}px` }}>
        {initial}
      </span>
    </span>
  )
}

/** 清空渲染缓存（探针/测试用） */
export const __clearAppIconCache = (): void => {
  renderedCache.clear()
  pendingRenders.clear()
}

