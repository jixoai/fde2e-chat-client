/**
 * 液态玻璃图标生成器。
 *
 * 渲染管线 = Liquid Composer 的真实管线（`./lc/`，逐字移植 + 产品适配）：
 *   JFA SDF 距离场 → 折射/色散/模糊（RGBA16F 双 pass）→ Icon Composer 高光表 / VCM 明暗 →
 *   Canvas2D 层阴影 + 倒角内环/内阴影/外描边 → chiclet 边缘高光 → squircle 蒙版 + 1.2px 羽化。
 * 背景由 Paper Shaders 的 Mesh 渐变（`@paper-design/shaders`，确定性静态帧）绘制；
 * 无 WebGL2 时走同一管线的降级分支（保留阴影/倒角/chiclet/squircle，仅无折射与模糊）。
 *
 * 确定性：同 `MiniAppIcon` 规格同尺寸 → 同 PNG dataURL（缓存按 iconSpecHash + size）。
 *
 * 管线与材质表来源：Liquid Composer（MIT, Copyright (c) 2026 Eddu,
 * https://github.com/frontedu/liquid-composer）。
 */
import type { IconFill, IconGlass, IconLayer, MiniAppIcon } from './types.js'
import { MAX_ICON_LAYERS } from './types.js'
import {
  __resetLiquidRenderCaches,
  disposeLiquidGlassRenderer,
  isLiquidGlassAvailable,
  renderLiquidIcon,
} from './lc/render.js'
import { GLASS_SINGLE } from './glassPresets.js'
import { validateMiniAppIcon } from './validate.js'
import { renderPaperMeshBackground } from '../paperShaders.js'

export const ICON_RENDER_SIZE = 1024
/**
 * 持久化 PNG 缓存边长：UI 的 4 处 AppIcon 尺寸为 24/28/64px（全部 ≤72px 走 thumb），
 * 没有 >72px 消费者，故落库的 `icon.png` 缓存降为 256（原 1024 每条约 1.05–1.16MB 且只写不读）；
 * 需要大图（预览/导出）时显式调用 `renderIconToPng(icon, 1024)` 即可。
 */
export const ICON_CACHE_PNG_SIZE = 256
/** 落库缩略图边长（AppIcon ≤72px 优先使用） */
export const ICON_THUMB_SIZE = 128

// ---------------------------------------------------------------------------
// iconSpecHash（确定性缓存键：不含 png/thumb）
// ---------------------------------------------------------------------------

const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(canonical)
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      if (key === 'png' || key === 'thumb') {
        continue
      }
      const item = (value as Record<string, unknown>)[key]
      if (item !== undefined) {
        out[key] = canonical(item)
      }
    }
    return out
  }
  return value
}

const hashString = (text: string): string => {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ code, 0x9e3779b1) >>> 0
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`
}

/** 图标规格哈希（FNV 双路；同 icon 规格恒等，png/thumb 不影响） */
export const iconSpecHash = (icon: MiniAppIcon | { layers?: unknown }): string =>
  hashString(JSON.stringify(canonical(icon)))

/** 默认图标调色板（与 AppIcon 占位一致）：首字按名称哈希选色；mesh = Paper Shaders 渐变 7 色（多色相） */
export const DEFAULT_ICON_PALETTE: { from: string; to: string; mesh: string[] }[] = [
  { from: '#6366F1', to: '#A855F7', mesh: ['#6366F1', '#A855F7', '#C4B5FD', '#4C1D95', '#4338CA', '#EC4899', '#22D3EE'] },
  { from: '#0EA5E9', to: '#22D3EE', mesh: ['#0EA5E9', '#22D3EE', '#BAE6FD', '#1E3A8A', '#0369A1', '#2DD4BF', '#818CF8'] },
  { from: '#F59E0B', to: '#F97316', mesh: ['#F59E0B', '#F97316', '#FEF3C7', '#7C2D12', '#EA580C', '#F472B6', '#FDE047'] },
  { from: '#10B981', to: '#34D399', mesh: ['#10B981', '#34D399', '#A7F3D0', '#065F46', '#0F766E', '#22D3EE', '#BEF264'] },
  { from: '#EC4899', to: '#F43F5E', mesh: ['#EC4899', '#F43F5E', '#FECDD3', '#831843', '#BE123C', '#A78BFA', '#F59E0B'] },
  { from: '#8B5CF6', to: '#6366F1', mesh: ['#8B5CF6', '#6366F1', '#C4B5FD', '#4C1D95', '#3730A3', '#EC4899', '#22D3EE'] },
]

/** 默认图标（无 icon 时按名称首字生成：mesh 渐变 squircle + 液态玻璃笔画 + 字母） */
export const defaultIconForName = (name: string): MiniAppIcon => {
  const initial = (name ?? '').trim().slice(0, 1).toUpperCase() || 'A'
  let sum = 0
  for (let i = 0; i < initial.length; i += 1) {
    sum += initial.charCodeAt(i)
  }
  const paletteEntry = DEFAULT_ICON_PALETTE[sum % DEFAULT_ICON_PALETTE.length] as { from: string; to: string; mesh: string[] }
  // letterPath 只描述笔画（无 canvas 端不可测距），由 path 描边成字形
  return {
    generator: 'vitro-web',
    version: 1,
    appearance: 'default',
    layers: [
      {
        id: 'bg',
        kind: 'background',
        fill: {
          from: paletteEntry.from,
          to: paletteEntry.to,
          angle: 135,
          mesh: paletteEntry.mesh,
          meshDistortion: 0.62,
          meshSwirl: 0.42,
          meshGrainMixer: 0.1,
          meshGrainOverlay: 0.04,
          meshFrame: (sum % 6) * 1000,
        },
      },
      {
        id: 'letter',
        kind: 'path',
        d: letterPath(initial),
        viewBox: '0 0 100 100',
        stroke: '#FFFFFF',
        strokeWidth: 10,
        opacity: 0.95,
        glass: GLASS_SINGLE,
      },
    ],
  }
}

/** 字母 → 简化路径（只用于默认图标，无字体依赖）：方块笔画拼出 A-Z 的近似字形 */
const letterPath = (letter: string): string => {
  const glyphs: Record<string, string> = {
    A: 'M24 76 L50 24 L76 76 M34 57 L66 57 ',
    B: 'M32 24 L32 76 L56 76 Q70 76 70 63 Q70 50 56 50 L32 50 M32 24 L54 24 Q66 24 66 37 Q66 50 54 50 ',
    C: 'M72 34 Q66 24 52 24 Q32 24 32 50 Q32 76 52 76 Q66 76 72 66 ',
    D: 'M34 24 L34 76 L52 76 Q70 76 70 50 Q70 24 52 24 Z ',
    E: 'M68 24 L34 24 L34 76 L68 76 M34 50 L60 50 ',
    F: 'M68 24 L34 24 L34 76 M34 50 L60 50 ',
    G: 'M70 34 Q64 24 51 24 Q32 24 32 50 Q32 76 51 76 Q70 76 70 57 L54 57 ',
    H: 'M34 24 L34 76 M66 24 L66 76 M34 50 L66 50 ',
    I: 'M50 24 L50 76 ',
    J: 'M62 24 L62 62 Q62 76 47 76 Q36 76 32 67 ',
    K: 'M34 24 L34 76 M68 24 L36 50 M47 41 L68 76 ',
    L: 'M34 24 L34 76 L66 76 ',
    M: 'M30 76 L30 24 L50 52 L70 24 L70 76 ',
    N: 'M34 76 L34 24 L66 76 L66 24 ',
    O: 'M50 24 Q68 24 68 50 Q68 76 50 76 Q32 76 32 50 Q32 24 50 24 Z ',
    P: 'M34 76 L34 24 L55 24 Q68 24 68 40 Q68 55 55 55 L34 55 ',
    Q: 'M50 24 Q68 24 68 50 Q68 76 50 76 Q32 76 32 50 Q32 24 50 24 Z M58 64 L74 80 ',
    R: 'M34 76 L34 24 L55 24 Q68 24 68 38 Q68 52 55 52 L34 52 M54 52 L68 76 ',
    S: 'M68 34 Q62 24 50 24 Q35 24 35 37 Q35 48 50 50 Q67 52 67 63 Q67 76 50 76 Q37 76 32 67 ',
    T: 'M28 24 L72 24 M50 24 L50 76 ',
    U: 'M32 24 L32 60 Q32 76 50 76 Q68 76 68 60 L68 24 ',
    V: 'M30 24 L50 76 L70 24 ',
    W: 'M24 24 L35 76 L50 45 L65 76 L76 24 ',
    X: 'M32 24 L68 76 M68 24 L32 76 ',
    Y: 'M32 24 L50 50 L68 24 M50 50 L50 76 ',
    Z: 'M32 24 L68 24 L32 76 L68 76 ',
  }
  const key = letter.toUpperCase()
  return glyphs[key] ?? 'M50 30 A20 20 0 1 1 49.9 30 Z '
}

// ---------------------------------------------------------------------------
// 背景层：Paper Shaders Mesh 渐变（7 色多色相确定性帧）/ 线性渐变兜底
// ---------------------------------------------------------------------------

const makeOffscreen = (size: number): HTMLCanvasElement => {
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  return canvas
}

const fillToCanvasStyle = (ctx: CanvasRenderingContext2D, fill: IconFill, width: number, height: number): string | CanvasGradient => {
  if (typeof fill === 'string') {
    return fill
  }
  const angle = ((fill.angle ?? 135) * Math.PI) / 180
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const radius = (Math.abs(cos) * width + Math.abs(sin) * height) / 2
  const cx = width / 2
  const cy = height / 2
  const gradient = ctx.createLinearGradient(cx - cos * radius, cy - sin * radius, cx + cos * radius, cy + sin * radius)
  gradient.addColorStop(0, fill.from)
  gradient.addColorStop(1, fill.to)
  return gradient
}

/** 背景层 → size×size 画布（Paper mesh 优先；兜底为线性渐变 + 柔光/暗角） */
const renderBackground = (icon: MiniAppIcon, size: number): HTMLCanvasElement => {
  const canvas = makeOffscreen(size)
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    return canvas
  }
  const bgLayer = icon.layers.find((layer) => layer.kind === 'background')
  const fill = bgLayer?.fill
  if (fill && typeof fill === 'object' && Array.isArray(fill.mesh) && fill.mesh.length > 0) {
    const meshCanvas = renderPaperMeshBackground(size, {
      colors: fill.mesh,
      distortion: fill.meshDistortion,
      swirl: fill.meshSwirl,
      grainMixer: fill.meshGrainMixer,
      grainOverlay: fill.meshGrainOverlay,
      frame: fill.meshFrame ?? 0,
    })
    if (meshCanvas) {
      ctx.drawImage(meshCanvas, 0, 0, size, size)
      return canvas
    }
  }
  ctx.fillStyle = fillToCanvasStyle(ctx, fill ?? { from: '#3B82F6', to: '#8B5CF6', angle: 135 }, size, size)
  ctx.fillRect(0, 0, size, size)
  // 柔光层：左上白色高光 + 右下暗角（给玻璃折射/磨砂提供可读纹理，避免纯平渐变）
  const glow = ctx.createRadialGradient(size * 0.28, size * 0.16, 0, size * 0.28, size * 0.16, size * 0.92)
  glow.addColorStop(0, 'rgba(255,255,255,0.30)')
  glow.addColorStop(0.42, 'rgba(255,255,255,0.08)')
  glow.addColorStop(1, 'rgba(255,255,255,0)')
  ctx.fillStyle = glow
  ctx.fillRect(0, 0, size, size)
  const vignette = ctx.createRadialGradient(size * 0.82, size * 0.9, 0, size * 0.82, size * 0.9, size * 0.95)
  vignette.addColorStop(0, 'rgba(0,0,0,0.16)')
  vignette.addColorStop(1, 'rgba(0,0,0,0)')
  ctx.fillStyle = vignette
  ctx.fillRect(0, 0, size, size)
  return canvas
}

// ---------------------------------------------------------------------------
// 渲染入口
// ---------------------------------------------------------------------------

const renderIcon = (icon: MiniAppIcon, size: number, webgl: boolean): string => {
  const bg = renderBackground(icon, size)
  const layers = icon.layers.filter((layer) => layer.kind !== 'background').slice(0, MAX_ICON_LAYERS - 1)
  const canvas = renderLiquidIcon(bg, layers, size, { webgl })
  return canvas.toDataURL('image/png')
}

const renderIconSafely = (icon: MiniAppIcon, size: number): string | null => {
  try {
    return renderIcon(icon, size, true)
  } catch {
    try {
      return renderIcon(icon, size, false)
    } catch {
      return null
    }
  }
}

// ---------------------------------------------------------------------------
// 公共 API
// ---------------------------------------------------------------------------

/** 渲染缓存（LRU：上限 16 项，避免大尺寸 PNG 占内存；超出淘汰最久未用） */
const PNG_CACHE_LIMIT = 16
const pngCache = new Map<string, string>()

/** 渲染图标为 PNG dataURL（默认 1024，供按需大图；落库缓存用 ICON_CACHE_PNG_SIZE=256。确定性缓存：同规格同 size 复用结果） */
export const renderIconToPng = async (
  icon: MiniAppIcon,
  size: number = ICON_RENDER_SIZE
): Promise<string> => {
  const safeSize = Number.isFinite(size) && size > 0 ? Math.min(2048, Math.round(size)) : ICON_RENDER_SIZE
  const checked = validateMiniAppIcon(icon)
  const normalised = checked.ok ? checked.value : icon
  const key = `${iconSpecHash(normalised)}@${safeSize}`
  const cached = pngCache.get(key)
  if (cached) {
    // LRU：命中后移到末尾
    pngCache.delete(key)
    pngCache.set(key, cached)
    return cached
  }
  const png = renderIconSafely(normalised, safeSize) ?? ''
  if (png) {
    pngCache.delete(key)
    pngCache.set(key, png)
    while (pngCache.size > PNG_CACHE_LIMIT) {
      const firstKey = pngCache.keys().next().value
      if (firstKey === undefined) {
        break
      }
      pngCache.delete(firstKey)
    }
  }
  return png
}

/** 同步：是否可用 WebGL2（探针/设计器提示用） */
export const isWebGl2Available = (): boolean => isLiquidGlassAvailable()

export const __resetIconGenCache = (): void => {
  pngCache.clear()
  __resetLiquidRenderCaches()
  disposeLiquidGlassRenderer()
}

export type { IconGlass, IconLayer, MiniAppIcon }
