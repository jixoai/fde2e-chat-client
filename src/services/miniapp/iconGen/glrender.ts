/**
 * 液态玻璃图标生成器（WebGL2 + Canvas2D fallback）。
 *
 * 确定性：同 `MiniAppIcon` 规格同尺寸 → 同 PNG dataURL（缓存按 iconSpecHash + size）。
 * WebGL2 路径：每层栅格化为纹理（渐变/路径/描边/填充），由形状精确 SDF（网格播种 + 8SSEDT 跳洪）
 * 驱动玻璃 shader：投影、边缘折射 + 磨砂、半透明渐隐、内缘高光/暗侧内阴影/穹顶光、Icon Composer 细边高光；
 * 最后 squircle 蒙版 + 图标板 chiclet 边缘高光输出透明圆角。
 * 无 WebGL2 时 Canvas2D 同形输出（squircle clip + 渐变 + Path2D 主体 + 简化高光/阴影）。
 *
 * 玻璃参数与高光表参考 Liquid Composer（MIT, Copyright (c) 2026 Eddu,
 * https://github.com/frontedu/liquid-composer）与 Vitro（MIT, https://github.com/jhao941/Vitro）。
 */
import type { IconFill, IconGlass, IconLayer, MiniAppIcon } from './types.js'
import { MAX_ICON_LAYERS } from './types.js'
import {
  MASK_SHADER,
  LAYER_SHADER,
  VERTEX_SHADER,
} from './glsl.js'
import { SQUIRCLE_SIZE, squirclePathD } from './squircle.js'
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
/** 形状 SDF 网格边长（1024 画布下每纹素 1px；小尺寸按比例缩小以省算力） */
const SDF_GRID_MAX = 1024
const SDF_GRID_MIN = 128
/** 主体在 1024 画布上的目标占比（旧 0.64 边缘留白过大，Owner 反馈放大） */
const GLYPH_TARGET_RATIO = 0.74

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

/** 默认图标调色板（与 AppIcon 占位一致）：首字按名称哈希选色；mesh = Paper Shaders 渐变 5 色 */
export const DEFAULT_ICON_PALETTE: { from: string; to: string; mesh: string[] }[] = [
  { from: '#6366F1', to: '#A855F7', mesh: ['#6366F1', '#A855F7', '#C4B5FD', '#4C1D95', '#EC4899'] },
  { from: '#0EA5E9', to: '#22D3EE', mesh: ['#0EA5E9', '#22D3EE', '#BAE6FD', '#0369A1', '#1E3A8A'] },
  { from: '#F59E0B', to: '#F97316', mesh: ['#F59E0B', '#F97316', '#FEF3C7', '#EA580C', '#7C2D12'] },
  { from: '#10B981', to: '#34D399', mesh: ['#065F46', '#34D399', '#A7F3D0', '#0F766E', '#10B981'] },
  { from: '#EC4899', to: '#F43F5E', mesh: ['#831843', '#EC4899', '#FECDD3', '#BE123C', '#881337'] },
  { from: '#8B5CF6', to: '#6366F1', mesh: ['#3730A3', '#8B5CF6', '#C4B5FD', '#6D28D9', '#4C1D95'] },
]

/** 默认图标（无 icon 时按名称首字生成：柔和渐变 squircle + 玻璃倒角 + 字母） */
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
          meshDistortion: 0.5,
          meshSwirl: 0.3,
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
        glass: { specular: 1, shadow: 0.34, translucency: 0.5, blur: 0.28, refraction: 0.36 },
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
// 颜色解析（#hex / rgb() / hsl() / 关键字）→ [r,g,b,a] 0..255/0..1
// ---------------------------------------------------------------------------

type RGBA = [number, number, number, number]

const NAMED: Record<string, [number, number, number]> = {
  white: [255, 255, 255],
  black: [0, 0, 0],
  transparent: [0, 0, 0],
  currentcolor: [0, 0, 0],
}

const clamp255 = (value: number): number => Math.max(0, Math.min(255, Math.round(value)))

const hslToRgb = (h: number, s: number, l: number): [number, number, number] => {
  const hh = ((h % 360) + 360) % 360
  const c = (1 - Math.abs(2 * l - 1)) * s
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1))
  const m = l - c / 2
  let r = 0
  let g = 0
  let b = 0
  if (hh < 60) { r = c; g = x }
  else if (hh < 120) { r = x; g = c }
  else if (hh < 180) { g = c; b = x }
  else if (hh < 240) { g = x; b = c }
  else if (hh < 300) { r = x; b = c }
  else { r = c; b = x }
  return [clamp255((r + m) * 255), clamp255((g + m) * 255), clamp255((b + m) * 255)]
}

export const parseColor = (input: string): RGBA => {
  const value = (input ?? '').trim().toLowerCase()
  if (!value) {
    return [0, 0, 0, 1]
  }
  if (NAMED[value]) {
    return [...NAMED[value], value === 'transparent' ? 0 : 1] as RGBA
  }
  if (value.startsWith('#')) {
    const hex = value.slice(1)
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16)
      const g = parseInt(hex[1] + hex[1], 16)
      const b = parseInt(hex[2] + hex[2], 16)
      const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1
      return [r, g, b, a]
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16)
      const g = parseInt(hex.slice(2, 4), 16)
      const b = parseInt(hex.slice(4, 6), 16)
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1
      return [r, g, b, a]
    }
  }
  const fn = /^(rgba?|hsla?)\(([^)]+)\)$/.exec(value)
  if (fn) {
    const kind = fn[1] as string
    const raw = (fn[2] as string).split(/[\s,/]+/).filter(Boolean)
    const num = (text: string | undefined, max: number): number => {
      if (!text) { return 0 }
      if (text.endsWith('%')) { return (parseFloat(text) / 100) * max }
      return parseFloat(text)
    }
    const aRaw = raw[3]
    const a = aRaw === undefined ? 1 : aRaw.endsWith('%') ? parseFloat(aRaw) / 100 : parseFloat(aRaw)
    if (kind.startsWith('rgb')) {
      const r = clamp255(num(raw[0], 255))
      const g = clamp255(num(raw[1], 255))
      const b = clamp255(num(raw[2], 255))
      return [r, g, b, Number.isFinite(a) ? Math.max(0, Math.min(1, a)) : 1]
    }
    const [r, g, b] = hslToRgb(parseFloat(raw[0] ?? '0'), (parseFloat(raw[1] ?? '0')) / 100, (parseFloat(raw[2] ?? '0')) / 100)
    return [r, g, b, Number.isFinite(a) ? Math.max(0, Math.min(1, a)) : 1]
  }
  return [0, 0, 0, 1]
}

// ---------------------------------------------------------------------------
// 矢量栅格化（Canvas2D 绘制层内容 → ImageData 纹理）
// ---------------------------------------------------------------------------

const parseViewBox = (viewBox: string | undefined): [number, number, number, number] => {
  const parts = (viewBox || '0 0 24 24').trim().split(/\s+/).map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    return [0, 0, 24, 24]
  }
  return [parts[0] as number, parts[1] as number, parts[2] as number, parts[3] as number]
}

const makeOffscreen = (size: number): HTMLCanvasElement => {
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  return canvas
}

/**
 * 把一层栅格化为 size×size 的 RGBA 像素（透明底），返回 canvas（供纹理/2D 复用）。
 * 内容坐标：viewBox 等比缩放居中到 1024 画布（含安全边距 ~18%）。
 */
const rasterizeLayer = (layer: IconLayer, size: number): HTMLCanvasElement => {
  const canvas = makeOffscreen(size)
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    return canvas
  }
  ctx.scale(size / SQUIRCLE_SIZE, size / SQUIRCLE_SIZE)
  // 不透明度由 shader 的 uOpacity 统一施加（两层都乘会把 0.5 变成 0.25）

  if (layer.kind === 'background') {
    ctx.clearRect(0, 0, SQUIRCLE_SIZE, SQUIRCLE_SIZE)
    const fillSpec = layer.fill
    if (fillSpec && typeof fillSpec === 'object' && Array.isArray(fillSpec.mesh) && fillSpec.mesh.length > 0) {
      // @paper-design/shaders mesh 渐变（确定性静态帧）：Paper 着色器在独立 WebGL2 上下文渲染同尺寸背景
      const meshCanvas = renderPaperMeshBackground(size, {
        colors: fillSpec.mesh,
        distortion: fillSpec.meshDistortion,
        swirl: fillSpec.meshSwirl,
        grainMixer: fillSpec.meshGrainMixer,
        grainOverlay: fillSpec.meshGrainOverlay,
        frame: fillSpec.meshFrame ?? 0,
      })
      if (meshCanvas) {
        ctx.drawImage(meshCanvas, 0, 0, SQUIRCLE_SIZE, SQUIRCLE_SIZE)
        return canvas
      }
    }
    ctx.fillStyle = fillToCanvasStyle(ctx, layer.fill ?? { from: '#3B82F6', to: '#8B5CF6', angle: 135 }, SQUIRCLE_SIZE, SQUIRCLE_SIZE)
    ctx.fillRect(0, 0, SQUIRCLE_SIZE, SQUIRCLE_SIZE)
    // 柔光层：左上白色高光 + 右下暗角（给玻璃折射/磨砂提供可读纹理，避免纯平渐变）
    const glow = ctx.createRadialGradient(SQUIRCLE_SIZE * 0.28, SQUIRCLE_SIZE * 0.16, 0, SQUIRCLE_SIZE * 0.28, SQUIRCLE_SIZE * 0.16, SQUIRCLE_SIZE * 0.92)
    glow.addColorStop(0, 'rgba(255,255,255,0.30)')
    glow.addColorStop(0.42, 'rgba(255,255,255,0.08)')
    glow.addColorStop(1, 'rgba(255,255,255,0)')
    ctx.fillStyle = glow
    ctx.fillRect(0, 0, SQUIRCLE_SIZE, SQUIRCLE_SIZE)
    const vignette = ctx.createRadialGradient(SQUIRCLE_SIZE * 0.82, SQUIRCLE_SIZE * 0.9, 0, SQUIRCLE_SIZE * 0.82, SQUIRCLE_SIZE * 0.9, SQUIRCLE_SIZE * 0.95)
    vignette.addColorStop(0, 'rgba(0,0,0,0.16)')
    vignette.addColorStop(1, 'rgba(0,0,0,0)')
    ctx.fillStyle = vignette
    ctx.fillRect(0, 0, SQUIRCLE_SIZE, SQUIRCLE_SIZE)
    return canvas
  }
  const d = layer.d ?? ''
  if (!d) {
    return canvas
  }
  const [vx, vy, vw, vh] = parseViewBox(layer.viewBox)
  // 主体占据画布约 74%（iOS 图标 glyph 安全区；旧 64% 边缘留白过大）
  const target = SQUIRCLE_SIZE * GLYPH_TARGET_RATIO
  const scale = Math.min(target / vw, target / vh)
  const offsetX = (SQUIRCLE_SIZE - vw * scale) / 2 - vx * scale
  const offsetY = (SQUIRCLE_SIZE - vh * scale) / 2 - vy * scale
  ctx.save()
  ctx.translate(offsetX, offsetY)
  ctx.scale(scale, scale)
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'
  const path2d = new Path2D(d)
  const hasFill = layer.fill !== undefined
  const hasStroke = layer.stroke !== undefined || (layer.kind === 'path' && layer.fill === undefined)
  if (hasFill) {
    ctx.fillStyle = fillToCanvasStyle(ctx, layer.fill as IconFill, vw, vh, vx, vy)
    ctx.fill(path2d)
  }
  if (hasStroke) {
    ctx.strokeStyle = layer.stroke ?? (typeof layer.fill === 'string' ? layer.fill : '#FFFFFF')
    ctx.lineWidth = layer.strokeWidth ?? 2
    ctx.stroke(path2d)
  }
  if (!hasFill && !hasStroke) {
    ctx.fillStyle = '#FFFFFF'
    ctx.fill(path2d)
  }
  ctx.restore()
  return canvas
}

const fillToCanvasStyle = (
  ctx: CanvasRenderingContext2D,
  fill: IconFill,
  width: number,
  height: number,
  originX = 0,
  originY = 0
): string | CanvasGradient => {
  if (typeof fill === 'string') {
    return fill
  }
  const angle = ((fill.angle ?? 135) * Math.PI) / 180
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const radius = (Math.abs(cos) * width + Math.abs(sin) * height) / 2
  const cx = originX + width / 2
  const cy = originY + height / 2
  const gradient = ctx.createLinearGradient(
    cx - cos * radius,
    cy - sin * radius,
    cx + cos * radius,
    cy + sin * radius
  )
  gradient.addColorStop(0, fill.from)
  gradient.addColorStop(1, fill.to)
  return gradient
}

// ---------------------------------------------------------------------------
// 形状精确 SDF：silhouette 播种 + 8SSEDT（两趟扫描欧氏距离变换）+ 边界精确化
// 结果单位：1024 画布像素（+ 在形状内）
// ---------------------------------------------------------------------------

/** 8SSEDT（两趟扫描近精确欧氏距离变换）：seed 像素距离 0，返回每个像素到最近 seed 的距离（网格单位） */
const edt = (stride: number, isSeed: Uint8Array): { dist: Float32Array } => {
  const size = stride * stride
  const BIG = 1e9
  const dx = new Float32Array(size)
  const dy = new Float32Array(size)
  for (let i = 0; i < size; i += 1) {
    if (isSeed[i]) {
      dx[i] = 0
      dy[i] = 0
    } else {
      dx[i] = BIG
      dy[i] = BIG
    }
  }
  const compare = (i: number, j: number, ox: number, oy: number): void => {
    const cx = dx[j] + ox
    const cy = dy[j] + oy
    if (cx * cx + cy * cy < dx[i] * dx[i] + dy[i] * dy[i]) {
      dx[i] = cx
      dy[i] = cy
    }
  }
  const forwardPass = (): void => {
    for (let y = 0; y < stride; y += 1) {
      for (let x = 0; x < stride; x += 1) {
        const i = y * stride + x
        if (x > 0) { compare(i, i - 1, 1, 0) }
        if (y > 0) { compare(i, i - stride, 0, 1) }
        if (x > 0 && y > 0) { compare(i, i - stride - 1, 1, 1) }
        if (x < stride - 1 && y > 0) { compare(i, i - stride + 1, -1, 1) }
      }
      for (let x = stride - 1; x >= 0; x -= 1) {
        const i = y * stride + x
        if (x < stride - 1) { compare(i, i + 1, -1, 0) }
        if (x < stride - 1 && y > 0) { compare(i, i - stride + 1, -1, 1) }
        if (x > 0 && y > 0) { compare(i, i - stride - 1, 1, 1) }
      }
    }
  }
  const backwardPass = (): void => {
    for (let y = stride - 1; y >= 0; y -= 1) {
      for (let x = stride - 1; x >= 0; x -= 1) {
        const i = y * stride + x
        if (x < stride - 1) { compare(i, i + 1, -1, 0) }
        if (y < stride - 1) { compare(i, i + stride, 0, -1) }
        if (x < stride - 1 && y < stride - 1) { compare(i, i + stride + 1, -1, -1) }
        if (x > 0 && y < stride - 1) { compare(i, i + stride - 1, 1, -1) }
      }
      for (let x = 0; x < stride; x += 1) {
        const i = y * stride + x
        if (x > 0) { compare(i, i - 1, 1, 0) }
        if (x > 0 && y < stride - 1) { compare(i, i + stride - 1, 1, -1) }
        if (x < stride - 1 && y < stride - 1) { compare(i, i + stride + 1, -1, -1) }
      }
    }
  }
  forwardPass()
  backwardPass()
  const dist = new Float32Array(size)
  for (let i = 0; i < size; i += 1) {
    dist[i] = Math.sqrt(dx[i] * dx[i] + dy[i] * dy[i])
  }
  return { dist }
}

/**
 * 从层 alpha 生成精确 signed distance（1024 画布像素单位，+ 在形状内），返回 (grid+2)×(grid+2) 平铺数组
 * （含 1 格 pad 边框）。
 */
const buildShapeSdf = (alpha: Uint8Array, grid: number): Float32Array => {
  const stride = grid + 2
  const size = stride * stride
  const inside = new Uint8Array(size)
  for (let y = 0; y < grid; y += 1) {
    for (let x = 0; x < grid; x += 1) {
      if ((alpha[y * grid + x] as number) >= 128) {
        inside[(y + 1) * stride + (x + 1)] = 1
      }
    }
  }
  const outside = new Uint8Array(size)
  for (let i = 0; i < size; i += 1) {
    outside[i] = inside[i] ? 0 : 1
  }
  const toInside = edt(stride, inside).dist // 外部像素 → 最近内部像素距离
  const toOutside = edt(stride, outside).dist // 内部像素 → 最近外部像素距离
  const texelCanvas = SQUIRCLE_SIZE / grid
  const result = new Float32Array(size)
  for (let y = 0; y < grid + 2; y += 1) {
    for (let x = 0; x < grid + 2; x += 1) {
      const i = y * stride + x
      const border = x === 0 || y === 0 || x === grid + 1 || y === grid + 1
      if (border) {
        // pad 边框：与最近内格同号并加一格距离，避免边缘采样突变
        const nx = Math.min(grid, Math.max(1, x))
        const ny = Math.min(grid, Math.max(1, y))
        const j = ny * stride + nx
        const base = inside[j]
          ? (toOutside[j] - 0.5) * texelCanvas
          : -(toInside[j] - 0.5) * texelCanvas
        const padDist = Math.hypot(x - nx, y - ny) * texelCanvas
        result[i] = inside[j] ? base + padDist : base - padDist
        continue
      }
      let value = inside[i]
        ? (toOutside[i] - 0.5) * texelCanvas
        : -(toInside[i] - 0.5) * texelCanvas
      // 半覆盖（抗锯齿）区域：按 alpha 给出亚像素偏移，保持边界锐利
      const cov = (alpha[(y - 1) * grid + (x - 1)] as number) / 255
      if (cov > 0 && cov < 1) {
        const sign = cov >= 0.5 ? 1 : -1
        value = sign * Math.min(Math.abs(value), (0.5 - Math.abs(cov - 0.5)) * texelCanvas)
      }
      result[i] = value
    }
  }
  // 轻微 3×3 均值平滑：消除二值种子 EDT 的亚像素阶梯（玻璃边缘高光更顺滑）
  const smoothed = new Float32Array(size)
  for (let y = 1; y < grid + 1; y += 1) {
    for (let x = 1; x < grid + 1; x += 1) {
      let sum = 0
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          sum += result[(y + dy) * stride + (x + dx)] as number
        }
      }
      smoothed[y * stride + x] = sum / 9
    }
  }
  // pad 边框沿用相邻内格平滑值
  for (let y = 0; y < grid + 2; y += 1) {
    for (let x = 0; x < grid + 2; x += 1) {
      if (x === 0 || y === 0 || x === grid + 1 || y === grid + 1) {
        const nx = Math.min(grid, Math.max(1, x))
        const ny = Math.min(grid, Math.max(1, y))
        smoothed[y * stride + x] = smoothed[ny * stride + nx] as number
      }
    }
  }
  return smoothed
}

/** 连续圆角 squircle 的 alpha 网格（用于 EDT 生成蒙版 SDF；1024 画布坐标） */
const rasterizeSquircleAlpha = (grid: number): Uint8Array => {
  const canvas = makeOffscreen(grid)
  const ctx = canvas.getContext('2d')
  const out = new Uint8Array(grid * grid)
  if (!ctx) {
    return out
  }
  ctx.scale(grid / SQUIRCLE_SIZE, grid / SQUIRCLE_SIZE)
  ctx.fillStyle = '#FFFFFF'
  ctx.fill(new Path2D(squirclePathD(SQUIRCLE_SIZE)))
  const src = ctx.getImageData(0, 0, grid, grid)
  for (let i = 0; i < grid * grid; i += 1) {
    out[i] = src.data[i * 4 + 3] as number
  }
  return out
}

let cachedSquircleSdf: { grid: number; data: Float32Array } | null = null
const getSquircleSdf = (grid: number): Float32Array => {
  if (cachedSquircleSdf && cachedSquircleSdf.grid === grid) {
    return cachedSquircleSdf.data
  }
  const alpha = rasterizeSquircleAlpha(grid)
  const data = buildShapeSdf(alpha, grid)
  cachedSquircleSdf = { grid, data }
  return data
}

// ---------------------------------------------------------------------------
// WebGL2 渲染
// ---------------------------------------------------------------------------

type GlResources = {
  gl: WebGL2RenderingContext
  canvas: HTMLCanvasElement
}

const compileShader = (gl: WebGL2RenderingContext, type: number, src: string): WebGLShader => {
  const shader = gl.createShader(type)
  if (!shader) {
    throw new Error('createShader failed')
  }
  gl.shaderSource(shader, src)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader)
    gl.deleteShader(shader)
    throw new Error(`shader compile failed: ${log}`)
  }
  return shader
}

const linkProgram = (gl: WebGL2RenderingContext, vert: string, frag: string): WebGLProgram => {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vert)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, frag)
  const program = gl.createProgram()
  if (!program) {
    throw new Error('createProgram failed')
  }
  gl.attachShader(program, vs)
  gl.attachShader(program, fs)
  gl.linkProgram(program)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program)
    gl.deleteProgram(program)
    throw new Error(`program link failed: ${log}`)
  }
  return program
}

const makeTexture = (gl: WebGL2RenderingContext, filter: number = gl.LINEAR): WebGLTexture => {
  const tex = gl.createTexture()
  if (!tex) {
    throw new Error('createTexture failed')
  }
  gl.bindTexture(gl.TEXTURE_2D, tex)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  return tex
}

const makeFramebuffer = (gl: WebGL2RenderingContext, tex: WebGLTexture): WebGLFramebuffer => {
  const fbo = gl.createFramebuffer()
  if (!fbo) {
    throw new Error('createFramebuffer failed')
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  return fbo
}

const uploadCanvasTexture = (gl: WebGL2RenderingContext, tex: WebGLTexture, canvas: HTMLCanvasElement): void => {
  gl.bindTexture(gl.TEXTURE_2D, tex)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas)
}

/** 上传 R16F 单通道浮点纹理（SDF） */
const uploadRedFloatTexture = (
  gl: WebGL2RenderingContext,
  tex: WebGLTexture,
  grid: number,
  data: Float32Array,
  stride: number
): void => {
  const packed = new Float32Array(grid * grid)
  for (let y = 0; y < grid; y += 1) {
    for (let x = 0; x < grid; x += 1) {
      // 纹理行序：vUV.y=0 → 画布顶部（与 canvas texImage2D 行序一致）
      packed[y * grid + x] = data[(y + 1) * stride + (x + 1)] as number
    }
  }
  gl.bindTexture(gl.TEXTURE_2D, tex)
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, grid, grid, 0, gl.RED, gl.FLOAT, packed)
}

let cachedGl: GlResources | null | undefined

/** WebGL2 是否支持 R16F 纹理（渲染）与 EXT_color_buffer_float（fbo 渲染不需要） */
const getGl = (): GlResources | null => {
  if (cachedGl !== undefined) {
    return cachedGl
  }
  try {
    if (typeof document === 'undefined') {
      cachedGl = null
      return null
    }
    const canvas = makeOffscreen(ICON_RENDER_SIZE)
    const gl = canvas.getContext('webgl2', {
      alpha: true,
      antialias: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: true,
    }) as WebGL2RenderingContext | null
    if (!gl) {
      cachedGl = null
      return null
    }
    // 仅用 R16F 采样纹理（非渲染目标），WebGL2 core 即支持；若不可用则回退 Canvas2D
    cachedGl = { gl, canvas }
    return cachedGl
  } catch {
    cachedGl = null
    return null
  }
}

/** 释放缓存的 WebGL 上下文（探针/测试清理用） */
export const disposeIconGl = (): void => {
  if (cachedGl) {
    try {
      cachedGl.gl.getExtension('WEBGL_lose_context')?.loseContext()
    } catch {
      // ignore
    }
  }
  cachedGl = undefined
}

// ---------------------------------------------------------------------------
// 正式 WebGL2 渲染实现（ping-pong 累积）
// ---------------------------------------------------------------------------

type PingPong = {
  tex: [WebGLTexture, WebGLTexture]
  fbo: [WebGLFramebuffer, WebGLFramebuffer]
  index: number
}

const createPingPong = (gl: WebGL2RenderingContext, size: number): PingPong => {
  const t0 = makeTexture(gl)
  const t1 = makeTexture(gl)
  for (const tex of [t0, t1]) {
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
  }
  return { tex: [t0, t1], fbo: [makeFramebuffer(gl, t0), makeFramebuffer(gl, t1)], index: 0 }
}

const glPersistentState = {
  failed: false,
}

const glUniformCache = new WeakMap<WebGLProgram, Map<string, WebGLUniformLocation | null>>()
const glLoc = (gl: WebGL2RenderingContext, program: WebGLProgram, name: string): WebGLUniformLocation | null => {
  let map = glUniformCache.get(program)
  if (!map) {
    map = new Map()
    glUniformCache.set(program, map)
  }
  if (map.has(name)) {
    return map.get(name) ?? null
  }
  const loc = gl.getUniformLocation(program, name)
  map.set(name, loc)
  return loc
}

/** 把图标层 alpha 通道缩放到 SDF 网格尺寸 */
const alphaGridFromCanvas = (canvas: HTMLCanvasElement, grid: number): Uint8Array => {
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    return new Uint8Array(grid * grid)
  }
  const src = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const out = new Uint8Array(grid * grid)
  const sx = canvas.width / grid
  const sy = canvas.height / grid
  for (let y = 0; y < grid; y += 1) {
    const y0 = Math.floor(y * sy)
    const y1 = Math.max(y0 + 1, Math.min(canvas.height, Math.floor((y + 1) * sy)))
    for (let x = 0; x < grid; x += 1) {
      const x0 = Math.floor(x * sx)
      const x1 = Math.max(x0 + 1, Math.min(canvas.width, Math.floor((x + 1) * sx)))
      let maxA = 0
      for (let yy = y0; yy < y1; yy += 1) {
        for (let xx = x0; xx < x1; xx += 1) {
          const a = src.data[(yy * canvas.width + xx) * 4 + 3] as number
          if (a > maxA) { maxA = a }
        }
      }
      out[y * grid + x] = maxA
    }
  }
  return out
}

const renderIconWebGl = (icon: MiniAppIcon, size: number): string | null => {
  if (glPersistentState.failed) {
    return null
  }
  const resources = getGl()
  if (!resources) {
    return null
  }
  const { gl, canvas: glCanvas } = resources
  let layerProgram: WebGLProgram | null = null
  let maskProgram: WebGLProgram | null = null
  let quadBuffer: WebGLBuffer | null = null
  let vao: WebGLVertexArrayObject | null = null
  let shapeTex: WebGLTexture | null = null
  let sdfTex: WebGLTexture | null = null
  let maskSdfTex: WebGLTexture | null = null
  let ping: PingPong | null = null
  let outputTex: WebGLTexture | null = null
  let outputFbo: WebGLFramebuffer | null = null
  try {
    quadBuffer = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
    vao = gl.createVertexArray()
    gl.bindVertexArray(vao)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)

    layerProgram = linkProgram(gl, VERTEX_SHADER, LAYER_SHADER)
    maskProgram = linkProgram(gl, VERTEX_SHADER, MASK_SHADER)
    ping = createPingPong(gl, size)
    shapeTex = makeTexture(gl)
    gl.bindTexture(gl.TEXTURE_2D, shapeTex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)

    sdfTex = makeTexture(gl)
    maskSdfTex = makeTexture(gl)
    // 清空累积缓冲
    gl.bindFramebuffer(gl.FRAMEBUFFER, ping.fbo[ping.index])
    gl.viewport(0, 0, size, size)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)

    const scale = size / SQUIRCLE_SIZE
    // SDF 网格大小：与渲染尺寸挂钩（1024 渲染 → 512 网格 = 2px/纹素；小图 → 128 网格）
    const sdfGrid = Math.max(SDF_GRID_MIN, Math.min(SDF_GRID_MAX, Math.round(size)))
    const sdfTexel = 1 / sdfGrid
    // 连续圆角 squircle 蒙版 SDF（与形状层同一 8SSEDT，1024 画布坐标）
    gl.activeTexture(gl.TEXTURE2)
    uploadRedFloatTexture(gl, maskSdfTex, sdfGrid, getSquircleSdf(sdfGrid), sdfGrid + 2)

    for (let index = 0; index < icon.layers.length && index < MAX_ICON_LAYERS; index += 1) {
      const layer = icon.layers[index] as IconLayer
      const glass = layer.glass
      const hasGlass = Boolean(glass)
      const layerCanvas = rasterizeLayer(layer, size)

      gl.activeTexture(gl.TEXTURE1)
      uploadCanvasTexture(gl, shapeTex, layerCanvas)

      if (hasGlass) {
        const alphaGrid = alphaGridFromCanvas(layerCanvas, sdfGrid)
        const sdfData = buildShapeSdf(alphaGrid, sdfGrid)
        gl.activeTexture(gl.TEXTURE2)
        uploadRedFloatTexture(gl, sdfTex, sdfGrid, sdfData, sdfGrid + 2)
      } else {
        // 普通覆盖层不使用 SDF（uGlassAmount=0）
        gl.activeTexture(gl.TEXTURE2)
        gl.bindTexture(gl.TEXTURE_2D, sdfTex)
      }

      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, ping.tex[ping.index])
      gl.useProgram(layerProgram)
      gl.uniform1i(glLoc(gl, layerProgram, 'uAccum'), 0)
      gl.uniform1i(glLoc(gl, layerProgram, 'uShape'), 1)
      gl.uniform1i(glLoc(gl, layerProgram, 'uSdf'), 2)
      gl.uniform2f(glLoc(gl, layerProgram, 'uSize'), size, size)
      gl.uniform1f(glLoc(gl, layerProgram, 'uSdfScale'), scale)
      gl.uniform1f(glLoc(gl, layerProgram, 'uSdfTexel'), sdfTexel)
      gl.uniform1f(glLoc(gl, layerProgram, 'uGlassAmount'), hasGlass ? 1 : 0)
      gl.uniform1f(glLoc(gl, layerProgram, 'uSpecular'), glass?.specular ?? 0)
      gl.uniform1f(glLoc(gl, layerProgram, 'uShadow'), glass?.shadow ?? 0)
      gl.uniform1f(glLoc(gl, layerProgram, 'uTranslucency'), glass?.translucency ?? 0)
      gl.uniform1f(glLoc(gl, layerProgram, 'uBlur'), glass?.blur ?? 0)
      gl.uniform1f(glLoc(gl, layerProgram, 'uRefraction'), glass?.refraction ?? 0)
      gl.uniform1f(glLoc(gl, layerProgram, 'uOpacity'), layer.opacity ?? 1)
      gl.uniform1f(glLoc(gl, layerProgram, 'uShadowRadiusPx'), 44 * scale)
      gl.uniform1f(glLoc(gl, layerProgram, 'uShadowOffsetYPx'), 16 * scale)
      gl.uniform1f(glLoc(gl, layerProgram, 'uRefractionHeightPx'), 112 * scale)
      gl.uniform1f(glLoc(gl, layerProgram, 'uRefractionStrengthPx'), 46 * scale)
      gl.uniform1f(glLoc(gl, layerProgram, 'uBlurRadiusPx'), 26 * scale)
      // 内容包围框（uv，y 向下）
      let fx0 = 0, fy0 = 0, fw = 1, fh = 1
      if (layer.kind !== 'background') {
        const d = layer.d ?? ''
        if (d) {
          const [vx, vy, vw, vh] = parseViewBox(layer.viewBox)
          const target = SQUIRCLE_SIZE * GLYPH_TARGET_RATIO
          const s = Math.min(target / vw, target / vh)
          const ox = (SQUIRCLE_SIZE - vw * s) / 2 - vx * s
          const oy = (SQUIRCLE_SIZE - vh * s) / 2 - vy * s
          fx0 = ox / SQUIRCLE_SIZE
          fy0 = oy / SQUIRCLE_SIZE
          fw = (vw * s) / SQUIRCLE_SIZE
          fh = (vh * s) / SQUIRCLE_SIZE
        }
      } else {
        fx0 = 0; fy0 = 0; fw = 1; fh = 1
      }
      gl.uniform4f(glLoc(gl, layerProgram, 'uFrame'), fx0, fy0, fw, fh)
      const tint = glass?.tint ? parseColor(glass.tint) : [255, 255, 255, 0]
      gl.uniform3f(glLoc(gl, layerProgram, 'uTint'), tint[0] / 255, tint[1] / 255, tint[2] / 255)
      gl.uniform1f(glLoc(gl, layerProgram, 'uTintAmount'), glass?.tint ? 1 : 0)

      const writeIndex = 1 - ping.index
      gl.bindFramebuffer(gl.FRAMEBUFFER, ping.fbo[writeIndex])
      gl.viewport(0, 0, size, size)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      ping.index = writeIndex
    }

    // 最终 squircle 蒙版 + chiclet 边缘高光 → output tex
    outputTex = makeTexture(gl)
    gl.bindTexture(gl.TEXTURE_2D, outputTex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    outputFbo = makeFramebuffer(gl, outputTex)
    gl.bindFramebuffer(gl.FRAMEBUFFER, outputFbo)
    gl.viewport(0, 0, size, size)
    gl.useProgram(maskProgram)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, ping.tex[ping.index])
    gl.uniform1i(glLoc(gl, maskProgram, 'uAccum'), 0)
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, maskSdfTex)
    gl.uniform1i(glLoc(gl, maskProgram, 'uSdf'), 2)
    gl.uniform2f(glLoc(gl, maskProgram, 'uSize'), size, size)
    gl.uniform1f(glLoc(gl, maskProgram, 'uSdfScale'), scale)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

    // 读取结果 → 2D canvas（确保 PNG 保留 alpha）
    const pixels = new Uint8Array(size * size * 4)
    gl.bindFramebuffer(gl.FRAMEBUFFER, outputFbo)
    gl.readPixels(0, 0, size, size, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.bindTexture(gl.TEXTURE_2D, null)

    // 纹理 vUV.y=0 对应画布顶部（上传行序），GL 底行（readPixels 第 0 行）即画布顶部 → 无需翻转。
    // mask shader 输出 premultiplied → 转换回 straight alpha。
    const outCanvas = makeOffscreen(size)
    const outCtx = outCanvas.getContext('2d')
    if (!outCtx) {
      return null
    }
    const image = outCtx.createImageData(size, size)
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const src = (y * size + x) * 4
        const dst = src
        const a = pixels[src + 3] as number
        image.data[dst] = a > 0 ? Math.min(255, Math.round(((pixels[src] as number) / a) * 255)) : 0
        image.data[dst + 1] = a > 0 ? Math.min(255, Math.round(((pixels[src + 1] as number) / a) * 255)) : 0
        image.data[dst + 2] = a > 0 ? Math.min(255, Math.round(((pixels[src + 2] as number) / a) * 255)) : 0
        image.data[dst + 3] = a
      }
    }
    outCtx.putImageData(image, 0, 0)
    return outCanvas.toDataURL('image/png')
  } catch {
    glPersistentState.failed = true
    return null
  } finally {
    if (layerProgram) { gl.deleteProgram(layerProgram) }
    if (maskProgram) { gl.deleteProgram(maskProgram) }
    if (quadBuffer) { gl.deleteBuffer(quadBuffer) }
    if (shapeTex) { gl.deleteTexture(shapeTex) }
    if (sdfTex) { gl.deleteTexture(sdfTex) }
    if (maskSdfTex) { gl.deleteTexture(maskSdfTex) }
    if (ping) {
      gl.deleteTexture(ping.tex[0])
      gl.deleteTexture(ping.tex[1])
      gl.deleteFramebuffer(ping.fbo[0])
      gl.deleteFramebuffer(ping.fbo[1])
    }
    if (outputTex) { gl.deleteTexture(outputTex) }
    if (outputFbo) { gl.deleteFramebuffer(outputFbo) }
    try {
      gl.bindVertexArray(null)
    } catch {
      // ignore
    }
    void glCanvas
  }
}

// ---------------------------------------------------------------------------
// Canvas2D fallback（无 WebGL2 / 渲染失败）
// ---------------------------------------------------------------------------

const renderIconCanvas2d = (icon: MiniAppIcon, size: number): string => {
  const canvas = makeOffscreen(size)
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    return ''
  }
  const scale = size / SQUIRCLE_SIZE
  ctx.save()
  ctx.scale(scale, scale)
  // squircle clip
  const clipPath = new Path2D(squirclePathD(SQUIRCLE_SIZE))
  ctx.clip(clipPath)

  for (const layer of icon.layers.slice(0, MAX_ICON_LAYERS)) {
    ctx.save()
    ctx.globalAlpha = layer.opacity ?? 1
    if (layer.kind === 'background') {
      ctx.fillStyle = fillToCanvasStyle(ctx, layer.fill ?? { from: '#3B82F6', to: '#8B5CF6', angle: 135 }, SQUIRCLE_SIZE, SQUIRCLE_SIZE)
      ctx.fillRect(0, 0, SQUIRCLE_SIZE, SQUIRCLE_SIZE)
    } else {
      const layerCanvas = rasterizeLayer(layer, SQUIRCLE_SIZE)
      // 阴影 + 玻璃简化：先用主体自身画阴影
      const glass = layer.glass
      if (glass?.shadow) {
        ctx.save()
        ctx.globalAlpha = (layer.opacity ?? 1) * glass.shadow * 0.35
        ctx.filter = `blur(${Math.round(18 * (glass.blur ?? 0.4))}px)`
        ctx.shadowColor = 'rgba(0,0,0,0.45)'
        ctx.shadowBlur = 26
        ctx.shadowOffsetY = 14
        ctx.drawImage(layerCanvas, 0, 0)
        ctx.restore()
      }
      ctx.drawImage(layerCanvas, 0, 0)
      if (glass?.specular) {
        // 顶部/底部边缘高光简化
        ctx.save()
        ctx.globalCompositeOperation = 'source-atop'
        const grad = ctx.createLinearGradient(0, 0, 0, SQUIRCLE_SIZE)
        grad.addColorStop(0, `rgba(255,255,255,${0.28 * glass.specular})`)
        grad.addColorStop(0.35, 'rgba(255,255,255,0)')
        grad.addColorStop(0.82, 'rgba(255,255,255,0)')
        grad.addColorStop(1, `rgba(0,0,0,${0.16 * glass.specular})`)
        ctx.fillStyle = grad
        ctx.fillRect(0, 0, SQUIRCLE_SIZE, SQUIRCLE_SIZE)
        ctx.restore()
      }
    }
    ctx.restore()
  }

  // 图标板边缘高光/暗边（同 WebGL mask shader 的简化版）
  ctx.save()
  const edgePath = new Path2D(squirclePathD(SQUIRCLE_SIZE))
  ctx.clip(edgePath)
  const sheen = ctx.createLinearGradient(0, 0, 0, SQUIRCLE_SIZE)
  sheen.addColorStop(0, 'rgba(255,255,255,0.22)')
  sheen.addColorStop(0.28, 'rgba(255,255,255,0.04)')
  sheen.addColorStop(0.7, 'rgba(0,0,0,0.02)')
  sheen.addColorStop(1, 'rgba(0,0,0,0.12)')
  ctx.fillStyle = sheen
  ctx.fillRect(0, 0, SQUIRCLE_SIZE, SQUIRCLE_SIZE)
  ctx.restore()
  ctx.restore()
  return canvas.toDataURL('image/png')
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
  let png: string | null = null
  try {
    png = renderIconWebGl(normalised, safeSize)
  } catch {
    png = null
  }
  if (!png) {
    try {
      png = renderIconCanvas2d(normalised, safeSize)
    } catch {
      png = null
    }
  }
  const result = png ?? ''
  if (result) {
    pngCache.delete(key)
    pngCache.set(key, result)
    while (pngCache.size > PNG_CACHE_LIMIT) {
      const firstKey = pngCache.keys().next().value
      if (firstKey === undefined) {
        break
      }
      pngCache.delete(firstKey)
    }
  }
  return result
}

/** 同步：是否可用 WebGL2（探针/设计器提示用） */
export const isWebGl2Available = (): boolean => {
  const resources = getGl()
  if (!resources) {
    return false
  }
  try {
    return !resources.gl.isContextLost()
  } catch {
    return false
  }
}

export const __resetIconGenCache = (): void => {
  pngCache.clear()
  disposeIconGl()
  glPersistentState.failed = false
}

export type { IconGlass, IconLayer, MiniAppIcon }
