/**
 * 液态玻璃图标生成器（WebGL2 + Canvas2D fallback）。
 *
 * 确定性：同 `MiniAppIcon` 规格同尺寸 → 同 PNG dataURL（缓存按 iconSpecHash + size）。
 * WebGL2 路径：每层栅格化为纹理（渐变/路径/描边），再用 SDF + 玻璃 shader 合成（高光、阴影、
 * 半透明、模糊、折射）；最后 squircle 蒙版输出透明圆角。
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
import {
  SQUIRCLE_CORNER_RADIUS,
  SQUIRCLE_EXPONENT,
  SQUIRCLE_SIZE,
  squirclePathD,
} from './squircle.js'
import { validateMiniAppIcon } from './validate.js'

export const ICON_RENDER_SIZE = 1024
/**
 * 持久化 PNG 缓存边长：UI 的 4 处 AppIcon 尺寸为 24/28/64px（全部 ≤72px 走 thumb），
 * 没有 >72px 消费者，故落库的 `icon.png` 缓存降为 256（原 1024 每条约 1.05–1.16MB 且只写不读）；
 * 需要大图（预览/导出）时显式调用 `renderIconToPng(icon, 1024)` 即可。
 */
export const ICON_CACHE_PNG_SIZE = 256
/** 落库缩略图边长（AppIcon ≤72px 优先使用） */
export const ICON_THUMB_SIZE = 128
const SDF_TEXTURE_SIZE = 512
const ALPHA_SDF_RANGE_PX = 48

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

/** 默认图标（无 icon 时按名称首字生成：柔和渐变 squircle + 字母） */
export const defaultIconForName = (name: string): MiniAppIcon => {
  const initial = (name ?? '').trim().slice(0, 1).toUpperCase() || 'A'
  const palette: [string, string][] = [
    ['#6366F1', '#A855F7'],
    ['#0EA5E9', '#22D3EE'],
    ['#F59E0B', '#F97316'],
    ['#10B981', '#34D399'],
    ['#EC4899', '#F43F5E'],
    ['#8B5CF6', '#6366F1'],
  ]
  let sum = 0
  for (let i = 0; i < initial.length; i += 1) {
    sum += initial.charCodeAt(i)
  }
  const [from, to] = palette[sum % palette.length] as [string, string]
  return {
    generator: 'vitro-web',
    version: 1,
    appearance: 'default',
    layers: [
      { id: 'bg', kind: 'background', fill: { from, to, angle: 135 } },
      {
        id: 'letter',
        kind: 'path',
        d: letterPath(initial),
        viewBox: '0 0 100 100',
        fill: '#FFFFFF',
        opacity: 0.94,
        glass: { specular: 0.7, shadow: 0.35, translucency: 0.15 },
      },
    ],
  }
}

/** 字母 → 简化路径（只用于默认图标，无字体依赖）：方块笔画拼出 A-Z 的近似字形 */
const letterPath = (letter: string): string => {
  const strokes: Record<string, [number, number][]> = {}
  const glyphs: Record<string, string> = {
    A: 'M20 78 L50 22 L80 78 M32 56 L68 56 ',
    B: 'M30 22 L30 78 L58 78 Q72 78 72 62 Q72 50 58 50 L30 50 M30 22 L56 22 Q68 22 68 36 Q68 50 56 50 ',
    C: 'M74 34 Q68 22 52 22 Q30 22 30 50 Q30 78 52 78 Q68 78 74 66 ',
    D: 'M32 22 L32 78 L54 78 Q74 78 74 50 Q74 22 54 22 Z ',
    E: 'M72 22 L32 22 L32 78 L72 78 M32 50 L62 50 ',
    F: 'M72 22 L32 22 L32 78 M32 50 L62 50 ',
    G: 'M74 34 Q68 22 52 22 Q30 22 30 50 Q30 78 52 78 Q74 78 74 56 L56 56 ',
    H: 'M32 22 L32 78 M70 22 L70 78 M32 50 L70 50 ',
    I: 'M50 22 L50 78 ',
    J: 'M62 22 L62 62 Q62 78 46 78 Q34 78 30 68 ',
    K: 'M32 22 L32 78 M72 22 L34 52 M46 42 L72 78 ',
    L: 'M32 22 L32 78 L70 78 ',
    M: 'M28 78 L28 22 L50 52 L72 22 L72 78 ',
    N: 'M32 78 L32 22 L68 78 L68 22 ',
    O: 'M50 22 Q74 22 74 50 Q74 78 50 78 Q26 78 26 50 Q26 22 50 22 Z ',
    P: 'M32 78 L32 22 L56 22 Q72 22 72 40 Q72 56 56 56 L32 56 ',
    Q: 'M50 22 Q74 22 74 50 Q74 78 50 78 Q26 78 26 50 Q26 22 50 22 Z M58 64 L78 84 ',
    R: 'M32 78 L32 22 L56 22 Q72 22 72 38 Q72 54 56 54 L32 54 M54 54 L72 78 ',
    S: 'M72 34 Q66 22 50 22 Q32 22 32 36 Q32 48 50 50 Q70 52 70 64 Q70 78 50 78 Q34 78 28 68 ',
    T: 'M26 22 L74 22 M50 22 L50 78 ',
    U: 'M30 22 L30 60 Q30 78 50 78 Q70 78 70 60 L70 22 ',
    V: 'M28 22 L50 78 L72 22 ',
    W: 'M22 22 L34 78 L50 44 L66 78 L78 22 ',
    X: 'M30 22 L70 78 M70 22 L30 78 ',
    Y: 'M30 22 L50 52 L70 22 M50 52 L50 78 ',
    Z: 'M30 22 L70 22 L30 78 L70 78 ',
  }
  const key = letter.toUpperCase()
  if (glyphs[key]) {
    return glyphs[key] as string
  }
  // 非拉丁/符号：圆形占位
  strokes['dot'] = []
  void strokes
  return 'M50 30 A20 20 0 1 1 49.9 30 Z '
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
  ctx.globalAlpha = layer.opacity ?? 1

  if (layer.kind === 'background') {
    ctx.clearRect(0, 0, SQUIRCLE_SIZE, SQUIRCLE_SIZE)
    ctx.fillStyle = fillToCanvasStyle(ctx, layer.fill ?? { from: '#3B82F6', to: '#8B5CF6', angle: 135 }, SQUIRCLE_SIZE, SQUIRCLE_SIZE)
    ctx.fillRect(0, 0, SQUIRCLE_SIZE, SQUIRCLE_SIZE)
    return canvas
  }
  const d = layer.d ?? ''
  if (!d) {
    return canvas
  }
  const [vx, vy, vw, vh] = parseViewBox(layer.viewBox)
  // 主体占据画布约 64%（类似 iOS 图标 glyph 安全区）
  const target = SQUIRCLE_SIZE * 0.64
  const scale = Math.min(target / vw, target / vh)
  const offsetX = (SQUIRCLE_SIZE - vw * scale) / 2 - vx * scale
  const offsetY = (SQUIRCLE_SIZE - vh * scale) / 2 - vy * scale
  ctx.save()
  ctx.translate(offsetX, offsetY)
  ctx.scale(scale, scale)
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'
  const path2d = new Path2D(d)
  const hasFill = layer.fill !== undefined && layer.kind !== 'glass'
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
// Squircle SDF 纹理（Canvas2D 生成后传 WebGL；512 足够平滑）
// ---------------------------------------------------------------------------

const buildSdfTexture = (): Float32Array => {
  const n = SDF_TEXTURE_SIZE
  const data = new Float32Array(n * n)
  const half = SQUIRCLE_SIZE / 2
  const r = SQUIRCLE_CORNER_RADIUS
  const inner = half - r
  const exp = SQUIRCLE_EXPONENT
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      // 画布像素坐标（采样覆盖整个 1024 画布）
      const ux = (x + 0.5) / n
      const uy = (y + 0.5) / n
      const px = ux * SQUIRCLE_SIZE
      const py = uy * SQUIRCLE_SIZE
      const qx = Math.abs(px - half)
      const qy = Math.abs(py - half)
      let d: number
      const u = Math.max(qx - inner, 0) / r
      const v = Math.max(qy - inner, 0) / r
      if (u === 0 || v === 0) {
        d = Math.max(qx, qy) - half
      } else {
        d = (Math.pow(Math.pow(u, exp) + Math.pow(v, exp), 1 / exp) - 1) * r
      }
      // 存 0..1：0.5 = 边界；解码 d = (v - 0.5) * 2 * rangePx（rangePx = 512 = size/2）
      const norm = 0.5 + d / SQUIRCLE_SIZE
      data[y * n + x] = Math.max(0, Math.min(1, norm))
    }
  }
  return data
}

let cachedSdf: Float32Array | null = null
const getSdfData = (): Float32Array => (cachedSdf ??= buildSdfTexture())

// ---------------------------------------------------------------------------
// 栅格化路径的 SDF（形状层边缘：用于玻璃层的主体轮廓）
// 由层 alpha 通道经两层模糊近似距离场（在 shader 外向 1024 生成小图，512 分辨率足够）
// ---------------------------------------------------------------------------

const buildAlphaSdf = (canvas: HTMLCanvasElement, size = 256): Uint8Array => {
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    return new Uint8Array(size * size).fill(128)
  }
  const src = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const out = new Uint8Array(size * size)
  const sx = canvas.width / size
  const sy = canvas.height / size
  const alphaAt = (x: number, y: number): number => {
    const px = Math.min(canvas.width - 1, Math.max(0, Math.floor(x * sx)))
    const py = Math.min(canvas.height - 1, Math.max(0, Math.floor(y * sy)))
    return src.data[(py * canvas.width + px) * 4 + 3] ?? 0
  }
  // 近似：在半径 R 窗口内统计 alpha 覆盖 → 距离估计（smooth 边缘）
  const R = 6
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const center = alphaAt(x + 0.5, y + 0.5) / 255
      const edge = center > 0.5 ? 1 : -1
      let d = R
      for (let dy = -R; dy <= R; dy += 1) {
        for (let dx = -R; dx <= R; dx += 1) {
          if (dx === 0 && dy === 0) { continue }
          const a = alphaAt(x + 0.5 + dx, y + 0.5 + dy) / 255
          if ((a > 0.5 ? 1 : -1) !== edge) {
            d = Math.min(d, Math.hypot(dx, dy))
          }
        }
      }
      const texelPx = canvas.width / size
      const signedPx = (edge > 0 ? d : -d) * texelPx
      out[y * size + x] = Math.max(0, Math.min(255, Math.round(128 + (signedPx / (2 * ALPHA_SDF_RANGE_PX)) * 255)))
    }
  }
  return out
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

let cachedGl: GlResources | null | undefined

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

const renderIconWebGl = (icon: MiniAppIcon, size: number): string | null => {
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
  let shapeSdfTex: WebGLTexture | null = null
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

    // 全局 squircle SDF（R8 512²）
    sdfTex = makeTexture(gl)
    const sdfData = getSdfData()
    const sdfBytes = new Uint8Array(sdfData.length)
    for (let i = 0; i < sdfData.length; i += 1) {
      sdfBytes[i] = Math.round((sdfData[i] as number) * 255)
    }
    gl.bindTexture(gl.TEXTURE_2D, sdfTex)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, SDF_TEXTURE_SIZE, SDF_TEXTURE_SIZE, 0, gl.RED, gl.UNSIGNED_BYTE, sdfBytes)

    const scale = size / SQUIRCLE_SIZE
    const loc = (program: WebGLProgram, name: string): WebGLUniformLocation | null =>
      gl.getUniformLocation(program, name)
    gl.useProgram(layerProgram)
    gl.uniform1i(loc(layerProgram, 'uAccum'), 0)
    gl.uniform1i(loc(layerProgram, 'uShape'), 1)
    gl.uniform1i(loc(layerProgram, 'uSdf'), 2)
    gl.uniform2f(loc(layerProgram, 'uSize'), size, size)
    gl.uniform1f(loc(layerProgram, 'uSdfRange'), size / 2)
    gl.uniform1f(loc(layerProgram, 'uShadowRadiusPx'), 48 * scale)
    gl.uniform1f(loc(layerProgram, 'uShadowOffsetYPx'), 18 * scale)
    gl.uniform1f(loc(layerProgram, 'uRefractionHeightPx'), 64 * scale)
    gl.uniform1f(loc(layerProgram, 'uRefractionStrengthPx'), 26 * scale)
    gl.uniform1f(loc(layerProgram, 'uBlurRadiusPx'), 30 * scale)

    // 清空累积缓冲
    const clearIndex = ping.index
    gl.bindFramebuffer(gl.FRAMEBUFFER, ping.fbo[clearIndex])
    gl.viewport(0, 0, size, size)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)

    for (let index = 0; index < icon.layers.length && index < MAX_ICON_LAYERS; index += 1) {
      const layer = icon.layers[index] as IconLayer
      const glass = layer.glass
      const hasGlass = Boolean(glass)
      const layerCanvas = rasterizeLayer(layer, size)

      gl.activeTexture(gl.TEXTURE1)
      uploadCanvasTexture(gl, shapeTex, layerCanvas)

      gl.activeTexture(gl.TEXTURE2)
      if (hasGlass) {
        if (!shapeSdfTex) {
          shapeSdfTex = makeTexture(gl)
          gl.bindTexture(gl.TEXTURE_2D, shapeSdfTex)
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 256, 256, 0, gl.RED, gl.UNSIGNED_BYTE, null)
        }
        const alphaSdf = buildAlphaSdf(layerCanvas, 256)
        gl.bindTexture(gl.TEXTURE_2D, shapeSdfTex)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 256, 256, 0, gl.RED, gl.UNSIGNED_BYTE, alphaSdf)
        gl.uniform1f(loc(layerProgram, 'uSdfRange'), ALPHA_SDF_RANGE_PX)
      } else {
        gl.bindTexture(gl.TEXTURE_2D, sdfTex)
        gl.uniform1f(loc(layerProgram, 'uSdfRange'), size / 2)
      }

      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, ping.tex[ping.index])
      gl.useProgram(layerProgram)
      gl.uniform1f(loc(layerProgram, 'uGlassAmount'), hasGlass ? 1 : 0)
      gl.uniform1f(loc(layerProgram, 'uSpecular'), glass?.specular ?? 0)
      gl.uniform1f(loc(layerProgram, 'uShadow'), glass?.shadow ?? 0)
      gl.uniform1f(loc(layerProgram, 'uTranslucency'), glass?.translucency ?? 0)
      gl.uniform1f(loc(layerProgram, 'uBlur'), glass?.blur ?? 0)
      gl.uniform1f(loc(layerProgram, 'uRefraction'), glass?.refraction ?? 0)
      gl.uniform1f(loc(layerProgram, 'uOpacity'), layer.opacity ?? 1)

      const writeIndex = 1 - ping.index
      gl.bindFramebuffer(gl.FRAMEBUFFER, ping.fbo[writeIndex])
      gl.viewport(0, 0, size, size)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      ping.index = writeIndex
    }

    // 最终 squircle 蒙版 → output tex
    outputTex = makeTexture(gl)
    gl.bindTexture(gl.TEXTURE_2D, outputTex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
    outputFbo = makeFramebuffer(gl, outputTex)
    gl.bindFramebuffer(gl.FRAMEBUFFER, outputFbo)
    gl.viewport(0, 0, size, size)
    gl.useProgram(maskProgram)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, ping.tex[ping.index])
    gl.uniform1i(loc(maskProgram, 'uAccum'), 0)
    gl.uniform2f(loc(maskProgram, 'uSize'), size, size)
    gl.uniform1f(loc(maskProgram, 'uCornerRadius'), SQUIRCLE_CORNER_RADIUS)
    gl.uniform1f(loc(maskProgram, 'uExponent'), SQUIRCLE_EXPONENT)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

    // 读取结果 → 2D canvas（确保 PNG 保留 alpha）
    const pixels = new Uint8Array(size * size * 4)
    gl.bindFramebuffer(gl.FRAMEBUFFER, outputFbo)
    gl.readPixels(0, 0, size, size, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)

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
    return null
  } finally {
    if (layerProgram) { gl.deleteProgram(layerProgram) }
    if (maskProgram) { gl.deleteProgram(maskProgram) }
    if (quadBuffer) { gl.deleteBuffer(quadBuffer) }
    if (shapeTex) { gl.deleteTexture(shapeTex) }
    if (sdfTex) { gl.deleteTexture(sdfTex) }
    if (shapeSdfTex) { gl.deleteTexture(shapeSdfTex) }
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
}

export type { IconGlass, IconLayer, MiniAppIcon }
