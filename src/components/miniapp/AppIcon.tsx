/**
 * 小程序图标组件（面板标题栏 / 底部 Dock / 桌面 / 列表共用）。
 *
 * - 有 `icon`（含内置预设）：优先用 `icon.png`/`icon.thumb` 缓存；没有则按需异步渲染
 *   `renderIconToPng`，渲染中显示同色 squircle 占位（`data-fallback="rendering"`）；
 * - 无 `icon`：按名称首字生成默认图标（`defaultIconForName`）走同一条渲染管线，输出
 *   真 squircle + 玻璃倒角 PNG（`data-fallback="default"`）；首帧占位为内联 SVG squircle。
 * - 渲染 PNG 自带 squircle alpha 轮廓，CSS 不得再叠 `border-radius` 圆形裁剪（会毁掉超椭圆）。
 * - 阴影用 `filter: drop-shadow`（跟随 alpha 轮廓），不用 `box-shadow`（矩形）。
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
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

/** 1024 SVG squircle 轮廓 path（供占位/默认图标复用；只算一次） */
let squircleMaskPath: string | null = null
const getSquircleMaskPath = (): string => (squircleMaskPath ??= squirclePathD(1024))

type BackgroundSpec = { from: string; to: string; angle: number }

const backgroundSpec = (icon: MiniAppIcon | undefined, name: string): BackgroundSpec => {
  const bg = icon?.layers.find((layer) => layer.kind === 'background')
  if (bg && bg.fill && typeof bg.fill === 'object') {
    return { from: bg.fill.from, to: bg.fill.to, angle: bg.fill.angle ?? 135 }
  }
  if (bg && typeof bg.fill === 'string') {
    return { from: bg.fill, to: bg.fill, angle: 135 }
  }
  // 理论上不会走到：defaultIconForName 永远给 background 层
  const palette: [string, string][] = [
    ['#6366F1', '#A855F7'],
    ['#0EA5E9', '#22D3EE'],
    ['#F59E0B', '#F97316'],
    ['#10B981', '#34D399'],
    ['#EC4899', '#F43F5E'],
    ['#8B5CF6', '#6366F1'],
  ]
  const seed = name || 'A'
  let sum = 0
  for (let i = 0; i < seed.length; i += 1) {
    sum += seed.charCodeAt(i)
  }
  const [from, to] = palette[sum % palette.length] as [string, string]
  return { from, to, angle: 135 }
}

const initialForName = (name: string): string => (name.trim().slice(0, 1) || 'A').toUpperCase()

export type AppIconProps = {
  /** 图标规格（可选；无则按名称自动生成默认玻璃图标） */
  icon?: MiniAppIcon | null
  /** 小程序 appId（缓存键/属性） */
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
 * 小程序图标：优先 png / thumb 缓存；按需异步渲染（renderSize）；无 icon 时按名称生成默认玻璃图标。
 */
export const AppIcon = ({
  icon,
  appId,
  name = '',
  size = 32,
  className,
  renderSize,
}: AppIconProps) => {
  const gradientId = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const effectiveRenderSize = renderSize ?? (size <= 32 ? 64 : size <= 72 ? 128 : 256)
  // P2-8：小尺寸（≤64：标题栏/Dock/桌面 64）优先 thumb（128），避免加载 1024 PNG
  const preferThumb = size <= 72
  const displayName = name || appId || 'A'
  const isDefault = !icon
  // 无 icon：默认生成（与普通图标走同一渲染管线）
  const fallbackIcon = useMemo(() => (isDefault ? defaultIconForName(displayName) : null), [isDefault, displayName])
  const effectiveIcon = icon ?? fallbackIcon
  const hash = useMemo(
    () => (effectiveIcon ? `${iconSpecHash(effectiveIcon)}@${effectiveRenderSize}` : ''),
    [effectiveIcon, effectiveRenderSize]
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
    if (!effectiveIcon) {
      return null
    }
    const picked = pickCached(effectiveIcon)
    if (picked) {
      return picked
    }
    return hash ? renderedCache.get(hash) ?? null : null
  })
  const mountedRef = useRef(true)

  // 图标规格变化时更新 src 并触发按需渲染
  useEffect(() => {
    mountedRef.current = true
    if (!effectiveIcon) {
      setSrc(null)
      return () => {
        mountedRef.current = false
      }
    }
    const picked = pickCached(effectiveIcon)
    if (picked) {
      setSrc(picked)
      return () => {
        mountedRef.current = false
      }
    }
    const cached = hash ? renderedCache.get(hash) : null
    if (cached) {
      setSrc(cached)
      return () => {
        mountedRef.current = false
      }
    }
    setSrc(null)
    if (!hash) {
      return () => {
        mountedRef.current = false
      }
    }
    let pending = pendingRenders.get(hash)
    if (!pending) {
      pending = renderIconToPng(effectiveIcon, effectiveRenderSize)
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
  }, [hash, effectiveIcon, effectiveRenderSize, pickCached])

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
        data-fallback={isDefault ? 'default' : undefined}
      />
    )
  }

  // 占位/默认（渲染完成前的一帧）：真 squircle 轮廓的内联 SVG 渐变，不用 CSS 圆形 border-radius。
  const spec = backgroundSpec(effectiveIcon ?? undefined, displayName)
  const angleRad = (spec.angle * Math.PI) / 180
  const dx = Math.cos(angleRad)
  const dy = Math.sin(angleRad)
  const initial = initialForName(displayName)
  const radiusMask = getSquircleMaskPath()
  return (
    <span
      className={className ? `${styles.icon} ${styles.fallback} ${className}` : `${styles.icon} ${styles.fallback}`}
      style={sizeStyle}
      aria-label={displayName}
      role="img"
      data-testid="miniapp-app-icon"
      data-app-id={appId ?? ''}
      data-fallback={isDefault ? 'default' : 'rendering'}
    >
      <svg viewBox="0 0 1024 1024" className={styles.fallbackShape} aria-hidden="true" focusable="false">
        <defs>
          <linearGradient
            id={`squircle-bg-${gradientId}`}
            gradientUnits="userSpaceOnUse"
            x1={512 - dx * 512}
            y1={512 - dy * 512}
            x2={512 + dx * 512}
            y2={512 + dy * 512}
          >
            <stop offset="0" stopColor={spec.from} />
            <stop offset="1" stopColor={spec.to} />
          </linearGradient>
        </defs>
        <path d={radiusMask} fill={`url(#squircle-bg-${gradientId})`} />
        <path d={radiusMask} fill="rgba(255,255,255,0.10)" />
        <path d={radiusMask} fill="none" stroke="rgba(255,255,255,0.42)" strokeWidth="10" />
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
