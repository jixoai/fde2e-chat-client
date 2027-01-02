/**
 * 液态玻璃图标渲染管线 —— Liquid Composer 真实管线的适配层。
 *
 * 管线来源：https://github.com/frontedu/liquid-composer
 *   - `src/engine/LiquidGlass.ts`（逐字移植，见同目录 LiquidGlass.ts）
 *   - `src/engine/IconRenderer.ts`（层阴影 / 倒角 / chiclet / squircle 蒙版 / 合成步骤移植）
 *   - `src/engine/glassContract.ts`（逐字，见同目录 glassContract.ts）
 * 许可：MIT License, Copyright (c) 2026 Eddu
 *
 * 与参考实现的差异（仅限产品模型差异，管线步骤本身不改）：
 *   1. 内容层同步栅格化：把 MiniAppIcon 的 path/svg/glass 层按 `viewBox` 等比放入 74% 安全区，
 *      不再走 `blobUrl` 图片加载（参考实现是设计器上传的位图/SVG 资源）。
 *   2. 背景由调用方提供 canvas（Paper mesh 渐变 / 兜底渐变），不再做 Clear/暗色外观适配。
 *   3. 去掉分组、Clear 模式、导出 ZIP 等设计器专用能力（本产品只用默认外观）。
 *   4. 缓存键换成本产品模型（无 layer.id 稳定性假设，改为直接重算阴影/平均色）。
 */

import type { IconGlass, IconLayer } from '../types.js'
import { squirclePathD } from '../squircle.js'
import {
  CHICLET_HIGHLIGHTS,
  CHICLET_LIGHT_LONGITUDE,
  CHICLET_LUMINANCE,
  LAYER_SHADOW,
  MATERIAL,
} from './glassContract.js'
import type { DarklightPlacement, LiquidGlassParams } from './glassContract.js'
import { LiquidGlassRenderer } from './LiquidGlass.js'

type RGB = { r: number; g: number; b: number }
type Frame = { x: number; y: number; w: number; h: number }

/** 每层 glyph 占画布比例（iOS 图标 glyph 安全区；0.64 边缘留白过大） */
const GLYPH_TARGET_RATIO = 0.74

/** 与参考实现 DEFAULT_EFFECTS 对齐（dome/outerBorder 等按官方默认值） */
const DEFAULT_EFFECTS = {
  domeIntensity: 0,
  domeRadius: 80,
  innerRimWidth: 1.4,
  innerRimLitAlpha: 65,
  innerRimShadowAlpha: 28,
  innerShadowWidth: 1.6,
  innerShadowAlpha: 18,
  outerBorderWidth: 0.16,
  outerBorderAlpha: 35,
  specularEdge: 20,
  rimIntensity: 26,
  bottomHighlight: 35,
  envReflection: 0,
  innerGlow: 20,
  ambientRim: 30,
  aoDarken: 72,
  frostiness: 0,
  edgeDarken: 15,
  bevel: 1.25,
  refraction: 50,
  keyHighlight: 100,
  fillHighlight: 100,
  darklight: 100,
}
type LayerEffects = typeof DEFAULT_EFFECTS

// [1] INNER SPECULAR DOME
const LAYER_DOME_CENTER_ALPHA = 0.18
const LAYER_DOME_MID_ALPHA = 0.09
const LAYER_DOME_EDGE_ALPHA = 0.05
const LAYER_DOME_BLUR_BASE = 0.014

// [2] INNER COLORED RIM
const LAYER_INNER_RIM_MID_ALPHA = 0.5
const LAYER_INNER_RIM_BLUR = 0.0015
const LAYER_INNER_RIM_ALPHA_BLUR = 0.5
const LAYER_INNER_RIM_ALPHA_SHARP = 0.7
const LAYER_HOLES_RIM_ALPHA_BLUR = 0.5
const LAYER_HOLES_RIM_ALPHA_SHARP = 0.7

// [2b] RIM TINT
const LAYER_RIM_BG_SAT = 2.0
const LAYER_RIM_BG_LIFT = 0.35
const LAYER_RIM_BG_MIX = 0.65

// [4] INNER SHADOW
const LAYER_INNER_SHADOW_MID_ALPHA = 0.12
const LAYER_INNER_SHADOW_BLUR = 0.008
const LAYER_INNER_SHADOW_ALPHA_BLUR = 0.8
const LAYER_INNER_SHADOW_ALPHA_SHARP = 0.3

// [5] OUTER BORDER
const LAYER_OUTSIDE_SPEC_WIDTH = 0.0035
const LAYER_OUTSIDE_INNER_SCALE = 0.5

// [6] DROP SHADOW
const LAYER_SHADOW_WORK_SIZE = 512
const LAYER_SHADOW_RING_STEPS = 24

const CHICLET_CONIC_STOPS = 256
const CHICLET_BUILD_SIZE = 2048

/** 折射强度上限（0..1）→ 参考实现的 refraction 百分比（strengthMax=640 单位） */
const REFRACTION_TO_EFFECTS = 100
/** 倒角基准厚度（% 画布）；厚度随折射强度线性增至 25%（=256px @1024） */
const BEVEL_BASE = 1.25

type ResolvedGlass = {
  enabled: boolean
  specular: boolean | DarklightPlacement
  specularIntensity: number
  translucency: number
  shadow: number
  blur: number
  /** 本体密度（内容 alpha）：1 = 不透明；<1 让背景折射透出（轮廓蒙版不受影响） */
  density: number
  blurEnabled: boolean
  refractionEnabled: boolean
  aberration: number
  effects: LayerEffects
}

/** `IconGlass`（0..1 参数）→ 参考实现的 LiquidGlassConfig 语义 */
export const resolveGlass = (glass: IconGlass | undefined): ResolvedGlass => {
  const specular = Math.max(0, Math.min(1, glass?.specular ?? 0))
  const refraction = Math.max(0, Math.min(1, glass?.refraction ?? 0))
  const blur = Math.max(0, Math.min(1, glass?.blur ?? 0))
  const translucency = Math.max(0, Math.min(1, glass?.translucency ?? 0))
  const shadow = Math.max(0, Math.min(1, glass?.shadow ?? 0))
  const density = Math.max(0, Math.min(1, glass?.density ?? 1))
  return {
    enabled: Boolean(glass),
    // 参考实现里 `true` = 自动：亮背景（luma ≥ 0.99）用 inside，其余用 outside
    specular: specular > 0.02,
    specularIntensity: specular * 100,
    translucency,
    shadow,
    blur,
    density,
    blurEnabled: blur > 0.01,
    refractionEnabled: refraction > 0.01,
    aberration: Math.min(1, refraction),
    effects: {
      ...DEFAULT_EFFECTS,
      refraction: refraction * REFRACTION_TO_EFFECTS,
      // 厚度：折射越强，玻璃越厚（0 → 12.8px，1 → 256px）
      bevel: BEVEL_BASE + (25 - BEVEL_BASE) * refraction,
    },
  }
}

// ─── 共享 2D 画布池（参考实现同名 getScratchCanvas） ─────────────────────────
type ScratchCanvas = { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D }
const scratchPool = new Map<string, ScratchCanvas>()

function getScratchCanvas(key: string, width: number, height = width, willReadFrequently = false): ScratchCanvas {
  let entry = scratchPool.get(key)
  if (!entry) {
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d', { willReadFrequently })
    if (!ctx) {
      throw new Error('2D canvas context unavailable')
    }
    entry = { canvas, ctx }
    scratchPool.set(key, entry)
  }
  const { canvas, ctx } = entry
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width
    canvas.height = height
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.globalAlpha = 1
  ctx.globalCompositeOperation = 'source-over'
  ctx.filter = 'none'
  ctx.clearRect(0, 0, width, height)
  return entry
}

// ─── 渲染可观测性（探针/排障：区分 WebGL 管线与降级路径） ───────────────────
export type LiquidRenderStats = {
  webglAvailable: boolean
  hdrTargets: boolean
  /** 成功经 LiquidGlassRenderer.render 的层数 */
  glassRenders: number
  /** render() 抛错后降级到 2D 的次数 */
  glassFallbacks: number
  lastError: string
}

const renderStats: LiquidRenderStats = {
  webglAvailable: false,
  hdrTargets: false,
  glassRenders: 0,
  glassFallbacks: 0,
  lastError: '',
}

export const __getLiquidRenderStats = (): LiquidRenderStats => ({ ...renderStats })

// ─── WebGL 渲染器单例（参考实现 getWebGLRenderer） ──────────────────────────
let glCanvas: HTMLCanvasElement | null = null
let glRenderer: LiquidGlassRenderer | null = null
let glSize = 0
let glFailed = false

function getWebGLRenderer(size: number): LiquidGlassRenderer | null {
  if (glFailed) {
    return null
  }
  try {
    if (!glCanvas) {
      glCanvas = document.createElement('canvas')
      glCanvas.width = size
      glCanvas.height = size
      glCanvas.addEventListener('webglcontextlost', (event) => {
        event.preventDefault()
        glRenderer = null
        glSize = 0
      })
      glCanvas.addEventListener('webglcontextrestored', () => {
        glFailed = false
      })
    }
    if (size !== glSize) {
      if (glRenderer) {
        glRenderer.resize(size)
      } else {
        glCanvas.width = size
        glCanvas.height = size
      }
      glSize = size
    }
    if (!glRenderer) {
      try {
        glRenderer = new LiquidGlassRenderer(glCanvas)
      } catch (error) {
        glFailed = true
        throw error
      }
    }
    renderStats.webglAvailable = true
    renderStats.hdrTargets = glRenderer.hasHdrTargets
    return glRenderer
  } catch {
    renderStats.webglAvailable = false
    return null
  }
}

export const disposeLiquidGlassRenderer = (): void => {
  if (glRenderer) {
    try {
      glRenderer.dispose()
    } catch {
      // ignore
    }
    glRenderer = null
  }
  if (glCanvas) {
    glCanvas.width = glCanvas.height = 0
    glCanvas = null
  }
  glSize = 0
  glFailed = false
}

export const isLiquidGlassAvailable = (): boolean => getWebGLRenderer(64) !== null

// ─── squircle 轮廓（连续圆角，与蒙版/边缘 feather 共用） ─────────────────────
const squircleCache = new Map<number, Path2D>()

function squirclePath(size: number): Path2D {
  let path = squircleCache.get(size)
  if (!path) {
    path = new Path2D(squirclePathD(size))
    squircleCache.set(size, path)
    if (squircleCache.size > 12) {
      squircleCache.delete(squircleCache.keys().next().value as number)
    }
  }
  return path
}

// ─── 颜色采样（惰性创建：模块在 Node 探针里也能 import） ────────────────────
let colorSampleCtx: CanvasRenderingContext2D | null = null

function getColorSampleCtx(): CanvasRenderingContext2D {
  if (!colorSampleCtx) {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 16
    colorSampleCtx = canvas.getContext('2d') as CanvasRenderingContext2D
  }
  return colorSampleCtx
}

function averageColor(content: HTMLCanvasElement, under?: HTMLCanvasElement): RGB | null {
  const s = 16
  const tc = getColorSampleCtx()
  tc.clearRect(0, 0, s, s)
  tc.drawImage(content, 0, 0, s, s)
  if (under) {
    tc.globalCompositeOperation = 'source-in'
    tc.drawImage(under, 0, 0, s, s)
    tc.globalCompositeOperation = 'source-over'
  }
  const data = tc.getImageData(0, 0, s, s).data
  let r = 0
  let g = 0
  let b = 0
  let n = 0
  for (let i = 0; i < data.length; i += 4) {
    if ((data[i + 3] as number) > 60) {
      r += data[i] as number
      g += data[i + 1] as number
      b += data[i + 2] as number
      n += 1
    }
  }
  return n === 0 ? null : { r: r / n, g: g / n, b: b / n }
}

function resolvePlacement(specular: ResolvedGlass['specular'], iconBright: boolean): DarklightPlacement {
  if (specular === false) {
    return 'off'
  }
  if (specular !== true) {
    return specular
  }
  return iconBright ? 'inside' : 'outside'
}

function backgroundLuma(canvas: HTMLCanvasElement): number {
  const n = canvas.width - 1
  const tc = getColorSampleCtx()
  tc.clearRect(0, 0, 4, 1)
  for (const [i, [x, y]] of ([[0, 0], [n, 0], [0, n], [n, n]] as const).entries()) {
    tc.drawImage(canvas, x, y, 1, 1, i, 0, 1, 1)
  }
  const data = tc.getImageData(0, 0, 4, 1).data
  let luma = 0
  for (let i = 0; i < data.length; i += 4) {
    luma = Math.max(luma, (0.2126 * (data[i] as number) + 0.7152 * (data[i + 1] as number) + 0.0722 * (data[i + 2] as number)) / 255)
  }
  return luma
}

function composite(
  dst: CanvasRenderingContext2D,
  src: HTMLCanvasElement,
  alpha: number,
  blendMode: GlobalCompositeOperation = 'source-over',
  x = 0,
  y = 0,
  w = src.width,
  h = src.height
): void {
  if (alpha <= 0) {
    return
  }
  dst.save()
  dst.globalAlpha = Math.min(1, alpha)
  dst.globalCompositeOperation = blendMode
  dst.drawImage(src, x, y, w, h)
  dst.restore()
}

// ─── [6] 层投影：内环膨胀 + 位移 + 模糊，multiply 合成 ──────────────────────
type LayerShadow = { canvas: HTMLCanvasElement; alpha: number; overdraw: number; x: number; y: number; w: number }

function layerShadow(content: HTMLCanvasElement, size: number, shadowValue: number, translucency: number): LayerShadow | null {
  if (shadowValue <= 0) {
    return null
  }
  // shadowValue 是产品模型里的 0..1（参考实现是 0..100，此处不再 /100）
  const alpha = Math.min(1, LAYER_SHADOW.neutralOpacity * shadowValue)
  const overdraw = Math.min(1, translucency / LAYER_SHADOW.translucencyForMaxOverdraw) * LAYER_SHADOW.maxOverdraw.neutral
  const work = Math.min(size, LAYER_SHADOW_WORK_SIZE)
  const q = work / size
  const u = work / 1024
  const ring = LAYER_SHADOW.ringWidth * u
  const offsetY = LAYER_SHADOW.offsetY * u
  const blurPx = Math.min(LAYER_SHADOW.radius, 1) * MATERIAL.blurMax * u
  const pad = Math.ceil(offsetY + 3 * blurPx)
  const side = work + 2 * pad

  const { canvas: art, ctx: ac } = getScratchCanvas('shadow-art', side)
  ac.imageSmoothingQuality = 'high'
  ac.drawImage(content, pad, pad, work, work)
  const { canvas: outside, ctx: oc } = getScratchCanvas('shadow-outside', side)
  oc.fillStyle = '#000'
  oc.fillRect(0, 0, side, side)
  oc.globalCompositeOperation = 'destination-out'
  oc.drawImage(art, 0, 0)
  const { canvas: near, ctx: nc } = getScratchCanvas('shadow-near', side)
  nc.drawImage(outside, 0, 0)
  for (const r of [ring, ring * 0.75, ring / 2, ring / 4]) {
    for (let i = 0; i < LAYER_SHADOW_RING_STEPS; i += 1) {
      const a = (2 * Math.PI * i) / LAYER_SHADOW_RING_STEPS
      nc.drawImage(outside, r * Math.cos(a), r * Math.sin(a))
    }
  }
  ac.globalCompositeOperation = 'destination-in'
  ac.drawImage(near, 0, 0)
  ac.globalCompositeOperation = 'source-atop'
  ac.fillStyle = '#000'
  ac.fillRect(0, 0, side, side)
  ac.globalCompositeOperation = 'source-over'

  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = side
  const sc = canvas.getContext('2d') as CanvasRenderingContext2D
  sc.filter = `blur(${blurPx}px)`
  sc.drawImage(art, 0, offsetY)
  sc.filter = 'none'
  return { canvas, alpha, overdraw, x: -pad / q, y: -pad / q, w: side / q }
}

// ─── [1][2][2b][4][5] 层倒角（内穹顶 / 内彩色环 / 内阴影 / 外描边） ─────────
type ScratchPool = { getCanvas: (key: string, size: number) => ScratchCanvas }
const layerScratch: ScratchPool = { getCanvas: (key, size) => getScratchCanvas(key, size) }

function drawLayerBevel(
  outCtx: CanvasRenderingContext2D,
  contentCanvas: HTMLCanvasElement,
  size: number,
  lightAngle: number,
  contentAvg: RGB | null,
  bgAvg: RGB | null,
  placement: DarklightPlacement,
  glass: ResolvedGlass,
  scratch: ScratchPool,
  rect: { cx: number; cy: number; half: number }
): void {
  const angleRad = (lightAngle * Math.PI) / 180
  const lx = Math.cos(angleRad)
  const ly = -Math.sin(angleRad)
  const blurT = glass.blurEnabled ? glass.blur : 0
  const fx = glass.effects
  const rimLit = fx.innerRimLitAlpha / 100
  const rimShadow = fx.innerRimShadowAlpha / 100
  const bottom = fx.bottomHighlight / 100
  const rimBottom = rimShadow + (rimLit - rimShadow) * bottom
  const rimScale = placement === 'outside' ? LAYER_OUTSIDE_INNER_SCALE : 1
  const half = Math.max(rect.half, 1)
  const fit = (dst: CanvasRenderingContext2D, src: CanvasImageSource, px: number) => {
    const k = 1 - px / half
    dst.drawImage(src, rect.cx * (1 - k), rect.cy * (1 - k), size * k, size * k)
  }

  const layerColor = (() => {
    if (!contentAvg) {
      return { r: 255, g: 255, b: 255 }
    }
    const mix = 0.55
    return {
      r: Math.round(contentAvg.r + (255 - contentAvg.r) * mix),
      g: Math.round(contentAvg.g + (255 - contentAvg.g) * mix),
      b: Math.round(contentAvg.b + (255 - contentAvg.b) * mix),
    }
  })()
  const rimColor = (() => {
    if (!bgAvg) {
      return layerColor
    }
    const { r, g, b } = bgAvg
    const gray = 0.299 * r + 0.587 * g + 0.114 * b
    const tint = (c: number, base: number) => {
      const sat = Math.max(0, Math.min(255, gray + (c - gray) * LAYER_RIM_BG_SAT))
      const lift = sat + (255 - sat) * LAYER_RIM_BG_LIFT
      return Math.round(base + (lift - base) * LAYER_RIM_BG_MIX)
    }
    return { r: tint(r, layerColor.r), g: tint(g, layerColor.g), b: tint(b, layerColor.b) }
  })()
  const lc = (a: number) => `rgba(${rimColor.r},${rimColor.g},${rimColor.b},${a})`

  // [1] 内穹顶高光
  if (glass.specular && fx.domeIntensity > 0) {
    const { canvas: domeCv, ctx: dc } = scratch.getCanvas('layer-dome', size)
    dc.drawImage(contentCanvas, 0, 0)
    dc.globalCompositeOperation = 'source-in'
    const litX = rect.cx + lx * rect.half * 0.84
    const litY = rect.cy + ly * rect.half * 0.84
    const grad = dc.createRadialGradient(litX, litY, 0, litX, litY, rect.half * 2 * (fx.domeRadius / 100))
    grad.addColorStop(0.0, `rgba(255,255,255,${LAYER_DOME_CENTER_ALPHA})`)
    grad.addColorStop(0.18, `rgba(255,255,255,${LAYER_DOME_MID_ALPHA})`)
    grad.addColorStop(0.45, `rgba(255,255,255,${LAYER_DOME_EDGE_ALPHA})`)
    grad.addColorStop(0.7, 'rgba(255,255,255,0.00)')
    grad.addColorStop(1.0, 'rgba(255,255,255,0.00)')
    dc.fillStyle = grad
    dc.fillRect(0, 0, size, size)
    dc.globalCompositeOperation = 'source-over'
    const blur = Math.max(6, size * LAYER_DOME_BLUR_BASE + blurT * size * 0.018)
    outCtx.save()
    outCtx.globalCompositeOperation = 'screen'
    outCtx.globalAlpha = fx.domeIntensity / 100
    outCtx.filter = `blur(${blur}px)`
    outCtx.drawImage(domeCv, 0, 0)
    outCtx.filter = 'none'
    outCtx.restore()
  }

  // [2] 内彩色环（含内部孔洞）
  if (placement !== 'off') {
    const rimW = Math.max(3, size * (fx.innerRimWidth / 100) + blurT * size * 0.01)
    const blur = Math.max(0.6, size * LAYER_INNER_RIM_BLUR)

    const buildRimCanvas = (srcCanvas: HTMLCanvasElement, key: string, maskKey: string) => {
      const { canvas: rimCv, ctx: rc } = scratch.getCanvas(key, size)
      rc.drawImage(srcCanvas, 0, 0)
      const { canvas: mask, ctx: mc } = scratch.getCanvas(maskKey, size)
      mc.filter = `blur(${Math.max(1.2, rimW * 0.38)}px)`
      fit(mc, srcCanvas, rimW / 2)
      mc.filter = 'none'
      rc.globalCompositeOperation = 'destination-out'
      rc.drawImage(mask, 0, 0)
      rc.globalCompositeOperation = 'source-in'
      const grad = rc.createLinearGradient(
        rect.cx + lx * rect.half,
        rect.cy + ly * rect.half,
        rect.cx - lx * rect.half,
        rect.cy - ly * rect.half
      )
      grad.addColorStop(0.0, lc(rimLit))
      grad.addColorStop(0.4, lc(LAYER_INNER_RIM_MID_ALPHA))
      grad.addColorStop(0.7, lc(rimShadow))
      grad.addColorStop(1.0, lc(rimBottom))
      rc.fillStyle = grad
      rc.fillRect(0, 0, size, size)
      rc.globalCompositeOperation = 'source-over'
      return rimCv
    }

    const rimCv = buildRimCanvas(contentCanvas, 'layer-rim', 'layer-rim-mask')
    outCtx.save()
    outCtx.globalCompositeOperation = 'screen'
    outCtx.globalAlpha = LAYER_INNER_RIM_ALPHA_BLUR * rimScale
    outCtx.filter = `blur(${blur}px)`
    outCtx.drawImage(rimCv, 0, 0)
    outCtx.filter = 'none'
    outCtx.globalAlpha = LAYER_INNER_RIM_ALPHA_SHARP * rimScale
    outCtx.drawImage(rimCv, 0, 0)
    outCtx.restore()

    {
      const { canvas: holeCv, ctx: hc } = scratch.getCanvas('layer-holes', size)
      hc.fillStyle = 'rgba(255,255,255,1)'
      hc.fillRect(0, 0, size, size)
      hc.globalCompositeOperation = 'destination-out'
      hc.drawImage(contentCanvas, 0, 0)
      const { canvas: holeMask, ctx: hm } = scratch.getCanvas('layer-holes-mask', size)
      hm.filter = `blur(${Math.max(1.2, rimW * 0.38)}px)`
      fit(hm, holeCv, rimW / 2)
      hm.filter = 'none'
      hc.globalCompositeOperation = 'destination-out'
      hc.drawImage(holeMask, 0, 0)
      const { canvas: dilCv, ctx: dc } = scratch.getCanvas('layer-holes-dilate', size)
      const dpad = rimW * 1.2
      dc.filter = `blur(${rimW * 0.6}px)`
      fit(dc, contentCanvas, -dpad)
      dc.filter = 'none'
      hc.globalCompositeOperation = 'destination-in'
      hc.drawImage(dilCv, 0, 0)
      const grad = hc.createLinearGradient(
        rect.cx + lx * rect.half,
        rect.cy + ly * rect.half,
        rect.cx - lx * rect.half,
        rect.cy - ly * rect.half
      )
      grad.addColorStop(0.0, lc(rimLit))
      grad.addColorStop(0.4, lc(LAYER_INNER_RIM_MID_ALPHA))
      grad.addColorStop(0.7, lc(rimShadow))
      grad.addColorStop(1.0, lc(rimBottom))
      hc.globalCompositeOperation = 'source-in'
      hc.fillStyle = grad
      hc.fillRect(0, 0, size, size)
      hc.globalCompositeOperation = 'source-over'
      outCtx.save()
      outCtx.globalCompositeOperation = 'screen'
      outCtx.globalAlpha = LAYER_HOLES_RIM_ALPHA_BLUR * rimScale
      outCtx.filter = `blur(${blur}px)`
      outCtx.drawImage(holeCv, 0, 0)
      outCtx.filter = 'none'
      outCtx.globalAlpha = LAYER_HOLES_RIM_ALPHA_SHARP * rimScale
      outCtx.drawImage(holeCv, 0, 0)
      outCtx.restore()
    }
  }

  // [4] 阴影侧内阴影
  {
    const darkW = Math.max(2, size * (fx.innerShadowWidth / 100) + blurT * size * 0.006)
    const { canvas: darkCv, ctx: dc } = scratch.getCanvas('layer-inner-shadow', size)
    dc.drawImage(contentCanvas, 0, 0)
    const { canvas: darkMask, ctx: dm } = scratch.getCanvas('layer-inner-shadow-mask', size)
    dm.filter = `blur(${Math.max(2, darkW * 0.55)}px)`
    fit(dm, contentCanvas, darkW / 2)
    dm.filter = 'none'
    dc.globalCompositeOperation = 'destination-out'
    dc.drawImage(darkMask, 0, 0)
    dc.globalCompositeOperation = 'source-in'
    const grad = dc.createLinearGradient(
      rect.cx - lx * rect.half,
      rect.cy - ly * rect.half,
      rect.cx + lx * rect.half,
      rect.cy + ly * rect.half
    )
    grad.addColorStop(0.0, `rgba(0,0,10,${fx.innerShadowAlpha / 100})`)
    grad.addColorStop(0.2, `rgba(0,0,10,${LAYER_INNER_SHADOW_MID_ALPHA})`)
    grad.addColorStop(0.5, 'rgba(0,0,10,0.00)')
    dc.fillStyle = grad
    dc.fillRect(0, 0, size, size)
    dc.globalCompositeOperation = 'source-over'
    const blur = Math.max(2, size * LAYER_INNER_SHADOW_BLUR + blurT * size * 0.003)
    outCtx.save()
    outCtx.globalCompositeOperation = 'multiply'
    outCtx.globalAlpha = LAYER_INNER_SHADOW_ALPHA_BLUR
    outCtx.filter = `blur(${blur}px)`
    outCtx.drawImage(darkCv, 0, 0)
    outCtx.filter = 'none'
    outCtx.globalAlpha = LAYER_INNER_SHADOW_ALPHA_SHARP
    outCtx.drawImage(darkCv, 0, 0)
    outCtx.restore()
  }

  // [5] 外描边
  if (placement === 'outside') {
    const d = Math.max(1.5, size * LAYER_OUTSIDE_SPEC_WIDTH)
    const k = d / Math.SQRT2
    const { canvas: outerCv, ctx: oc } = scratch.getCanvas('layer-outer-border', size)
    for (const [dx, dy] of [[d, 0], [-d, 0], [0, d], [0, -d], [k, k], [k, -k], [-k, k], [-k, -k]]) {
      oc.drawImage(contentCanvas, dx as number, dy as number)
    }
    oc.globalCompositeOperation = 'destination-out'
    oc.drawImage(contentCanvas, 0, 0)
    oc.globalCompositeOperation = 'source-in'
    const grad = oc.createLinearGradient(
      rect.cx + lx * rect.half,
      rect.cy + ly * rect.half,
      rect.cx - lx * rect.half,
      rect.cy - ly * rect.half
    )
    grad.addColorStop(0.0, lc(0.85))
    grad.addColorStop(0.5, lc(0.15))
    grad.addColorStop(1.0, lc(0.85 * bottom))
    oc.fillStyle = grad
    oc.fillRect(0, 0, size, size)
    oc.globalCompositeOperation = 'source-over'
    outCtx.drawImage(outerCv, 0, 0)
  } else {
    const dilate = Math.max(1.5, size * (fx.outerBorderWidth / 100))
    const { canvas: outerCv, ctx: oc } = scratch.getCanvas('layer-outer-border', size)
    oc.filter = `blur(${Math.max(0.5, dilate * 0.5)}px)`
    fit(oc, contentCanvas, -dilate)
    oc.filter = 'none'
    oc.globalCompositeOperation = 'destination-out'
    oc.drawImage(contentCanvas, 0, 0)
    oc.globalCompositeOperation = 'source-in'
    oc.fillStyle = lc(1)
    oc.fillRect(0, 0, size, size)
    oc.globalCompositeOperation = 'source-over'
    outCtx.save()
    outCtx.globalAlpha = fx.outerBorderAlpha / 100
    outCtx.drawImage(outerCv, 0, 0)
    outCtx.restore()
  }
}

// ─── 内容层栅格化（参考实现 buildContentCanvas 的产品化替代） ───────────────
const parseViewBox = (viewBox: string | undefined): [number, number, number, number] => {
  const parts = (viewBox || '0 0 24 24').trim().split(/\s+/).map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    return [0, 0, 24, 24]
  }
  return [parts[0] as number, parts[1] as number, parts[2] as number, parts[3] as number]
}

const fillToCanvasStyle = (
  ctx: CanvasRenderingContext2D,
  fill: NonNullable<IconLayer['fill']>,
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
  const gradient = ctx.createLinearGradient(cx - cos * radius, cy - sin * radius, cx + cos * radius, cy + sin * radius)
  gradient.addColorStop(0, fill.from)
  gradient.addColorStop(1, fill.to)
  return gradient
}

/**
 * 一层内容栅格化。返回两张同尺寸画布：
 * - `mask`：轮廓蒙版，alpha=1（SDF 播种、倒角、投影都用它，保证边缘结构与密度无关）；
 * - `body`：玻璃本体，alpha = `glass.density`（1 = 不透明，低值让背景折射透出）。
 * density ≥ 0.999 时两者共用同一张画布（零拷贝，等价 Liquid Composer 原行为）。
 */
function rasterizeGlyph(
  layer: IconLayer,
  size: number,
  density: number
): { mask: HTMLCanvasElement; body: HTMLCanvasElement; frame: Frame } {
  const { canvas: mask, ctx } = getScratchCanvas('layer-mask', size)
  const [vx, vy, vw, vh] = parseViewBox(layer.viewBox)
  const target = size * GLYPH_TARGET_RATIO
  const scale = Math.min(target / vw, target / vh)
  const x = (size - vw * scale) / 2
  const y = (size - vh * scale) / 2
  const frame: Frame = { x, y, w: vw * scale, h: vh * scale }
  const d = layer.d ?? ''
  if (d) {
    ctx.save()
    ctx.translate(x, y)
    ctx.scale(scale, scale)
    ctx.translate(-vx, -vy)
    ctx.lineJoin = 'round'
    ctx.lineCap = 'round'
    const path = new Path2D(d)
    const hasFill = layer.fill !== undefined
    const hasStroke = layer.stroke !== undefined || (layer.kind === 'path' && layer.fill === undefined)
    if (hasFill) {
      ctx.fillStyle = fillToCanvasStyle(ctx, layer.fill as NonNullable<IconLayer['fill']>, vw, vh, vx, vy)
      ctx.fill(path)
    }
    if (hasStroke) {
      ctx.strokeStyle = layer.stroke ?? (typeof layer.fill === 'string' ? layer.fill : '#FFFFFF')
      ctx.lineWidth = layer.strokeWidth ?? 2
      ctx.stroke(path)
    }
    if (!hasFill && !hasStroke) {
      ctx.fillStyle = '#FFFFFF'
      ctx.fill(path)
    }
    ctx.restore()
  }
  if (density >= 0.999) {
    return { mask, body: mask, frame }
  }
  const { canvas: body, ctx: bc } = getScratchCanvas('layer-content', size)
  bc.globalAlpha = Math.max(0, Math.min(1, density))
  bc.drawImage(mask, 0, 0)
  bc.globalAlpha = 1
  return { mask, body, frame }
}

function drawContentTranslucent(outCtx: CanvasRenderingContext2D, contentCanvas: HTMLCanvasElement, frame: Frame, translucency: number): void {
  if (translucency <= 0 || frame.h <= 0) {
    outCtx.drawImage(contentCanvas, 0, 0)
    return
  }
  const { canvas, ctx } = getScratchCanvas('layer-translucent', contentCanvas.width)
  ctx.drawImage(contentCanvas, 0, 0)
  ctx.globalCompositeOperation = 'destination-in'
  const grad = ctx.createLinearGradient(0, frame.y, 0, frame.y + frame.h)
  for (let i = 0; i <= 4; i += 1) {
    const v = 1 - (translucency * i) / 4
    grad.addColorStop(i / 4, `rgba(0,0,0,${v * v * (3 - 2 * v)})`)
  }
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.globalCompositeOperation = 'source-over'
  outCtx.drawImage(canvas, 0, 0)
}

// ─── 单层渲染（参考实现 renderLayerToCanvas） ───────────────────────────────
type RenderedLayer = {
  canvas: HTMLCanvasElement
  over: { canvas: HTMLCanvasElement; alpha: number } | null
  shadow: LayerShadow | null
}

const LIGHT_ANGLE = 90 // 光从正上方（与参考实现 lightAngle 默认一致）

function renderLayer(
  layer: IconLayer,
  size: number,
  iconBright: boolean,
  bgCanvas: HTMLCanvasElement,
  renderer: LiquidGlassRenderer | null,
  shadowOpacity: number,
  bgKey: string
): RenderedLayer {
  const glass = resolveGlass(layer.glass)
  const { mask: contentCanvas, body: bodyCanvas, frame } = rasterizeGlyph(layer, size, glass.density)
  const { canvas: out, ctx: outCtx } = getScratchCanvas('layer-out', size)

  if (!glass.enabled) {
    outCtx.drawImage(contentCanvas, 0, 0)
    return { canvas: out, over: null, shadow: null }
  }

  // 平滑光照掩码：与锐利内容/轮廓分离（SDF 兜底与边缘法线用）；用轮廓蒙版，与本体密度无关
  const lightingBlurPx = Math.max(1, size * 0.0013)
  const { canvas: lightingMask, ctx: mc } = getScratchCanvas('layer-lighting-mask', size)
  mc.filter = `blur(${lightingBlurPx}px)`
  mc.drawImage(contentCanvas, 0, 0)
  mc.filter = 'none'

  const contentAvg = averageColor(lightingMask)
  const placement = resolvePlacement(glass.specular, iconBright)
  const translucency = glass.translucency
  const shadow = layerShadow(contentCanvas, size, glass.shadow, translucency)
  const overdrawAlpha = shadow ? shadow.alpha * shadow.overdraw : 0

  const rect = { cx: size / 2, cy: size / 2, half: (size * 1) / 2 }

  const drawWithoutRefraction = (): RenderedLayer => {
    let over: { canvas: HTMLCanvasElement; alpha: number } | null = null
    if (shadow && overdrawAlpha > 0) {
      const { canvas, ctx } = getScratchCanvas('layer-shadow-over', size)
      ctx.drawImage(shadow.canvas, shadow.x, shadow.y, shadow.w, shadow.w)
      ctx.globalCompositeOperation = 'destination-in'
      ctx.drawImage(contentCanvas, 0, 0)
      ctx.globalCompositeOperation = 'source-over'
      over = { canvas, alpha: overdrawAlpha }
    }
    drawContentTranslucent(outCtx, bodyCanvas, frame, translucency)
    drawLayerBevel(outCtx, lightingMask, size, LIGHT_ANGLE, contentAvg, averageColor(lightingMask, bgCanvas), placement, glass, layerScratch, rect)
    return { canvas: out, over, shadow }
  }

  if (!renderer) {
    return drawWithoutRefraction()
  }

  const u = size / 1024
  const fx = glass.effects
  const strength = fx.refraction / 100
  const params: LiquidGlassParams = {
    darkMode: false,
    blurRadiusPx: glass.blurEnabled ? Math.min(glass.blur, 1) * MATERIAL.blurMax * u : 0,
    frostiness: 0,
    translucency,
    layerBounds: [frame.x / size, frame.y / size, frame.w / size, frame.h / size],
    refractionStrengthPx: glass.refractionEnabled
      ? Math.sign(strength) * Math.min(Math.abs(strength), 1) * MATERIAL.strengthMax * u
      : 0,
    refractionHeightPx: Math.min(
      Math.max((fx.bevel / 100) * size, MATERIAL.heightMin * u),
      (MATERIAL.heightMin + MATERIAL.heightRange) * u
    ),
    aberration: glass.aberration,
    lightAngle: LIGHT_ANGLE,
    placement,
    lightIntensity: glass.specularIntensity / 100,
    keyGain: fx.keyHighlight / 100,
    fillGain: fx.fillHighlight / 100,
    darkGain: fx.darklight / 100,
    useVCM: true,
    lightingBlurPx,
    shadowAlpha: shadow ? shadow.alpha * shadowOpacity : 0,
    overdrawAlpha,
  }

  let shadowTex: HTMLCanvasElement | undefined
  if (shadow) {
    const { canvas, ctx } = getScratchCanvas('layer-shadow-tex', size)
    ctx.drawImage(shadow.canvas, shadow.x, shadow.y, shadow.w, shadow.w)
    shadowTex = canvas
  }

  try {
    renderer.render(bodyCanvas, lightingMask, bgCanvas, params, bgKey, shadowTex, contentCanvas)
    renderStats.glassRenders += 1
  } catch (error) {
    renderStats.glassFallbacks += 1
    renderStats.lastError = error instanceof Error ? error.message.split('\n')[0] ?? '' : String(error)
    return drawWithoutRefraction()
  }

  outCtx.drawImage(renderer.canvas, 0, 0)
  return { canvas: out, over: null, shadow }
}

// ─── Chiclet 边缘高光（参考实现原样） ──────────────────────────────────────
function drawChicletBand(ctx: CanvasRenderingContext2D, size: number, distance: number, bias: number): void {
  const h = (distance * size) / 1024
  const rings = Math.ceil(h)
  const amount = 1 / bias - 2
  const level = (j: number) => {
    const t = 1 - (j - 0.5) / rings
    return j > rings ? 0 : Math.round((255 * t) / (1 + (1 - t) * amount))
  }
  ctx.clearRect(0, 0, size, size)
  ctx.globalCompositeOperation = 'lighter'
  for (let j = 1; j <= rings; j += 1) {
    ctx.strokeStyle = `rgba(255,255,255,${(level(j) - level(j + 1)) / 255})`
    ctx.lineWidth = (2 * j * h) / rings
    ctx.stroke(squirclePath(size))
  }
  ctx.globalCompositeOperation = 'source-over'
}

type ChicletHighlight = { distance: number; spreadDeg: number; bias: number; angleFromKey: number; opacity: number; dark: boolean }
type ChicletHighlightCanvases = { light: HTMLCanvasElement; dark: HTMLCanvasElement }

let chicletCache: ChicletHighlightCanvases | null = null

function getChicletHighlights(): ChicletHighlightCanvases {
  if (chicletCache) {
    return chicletCache
  }
  const size = CHICLET_BUILD_SIZE
  const target = () => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = size
    return { canvas, ctx: canvas.getContext('2d') as CanvasRenderingContext2D }
  }
  const { canvas: light, ctx: lc } = target()
  const { canvas: dark, ctx: dc } = target()
  const { canvas: band, ctx: bc } = target()
  const { canvas: hl, ctx: hc } = target()
  const specs = ([...CHICLET_HIGHLIGHTS] as ChicletHighlight[]).sort((a, b) => a.distance - b.distance || a.bias - b.bias)
  let bandKey = ''
  for (const s of specs) {
    if (`${s.distance}:${s.bias}` !== bandKey) {
      drawChicletBand(bc, size, s.distance, s.bias)
      bandKey = `${s.distance}:${s.bias}`
    }
    hc.globalCompositeOperation = 'copy'
    hc.drawImage(band, 0, 0)
    hc.globalCompositeOperation = 'destination-in'
    const a0 = CHICLET_LIGHT_LONGITUDE + s.angleFromKey - Math.PI / 2
    const cosSpread = Math.cos((s.spreadDeg * Math.PI) / 180)
    const grad = hc.createConicGradient(0, size / 2, size / 2)
    for (let i = 0; i <= CHICLET_CONIC_STOPS; i += 1) {
      const phi = (2 * Math.PI * i) / CHICLET_CONIC_STOPS
      grad.addColorStop(i / CHICLET_CONIC_STOPS, `rgba(0,0,0,${Math.max(0, (Math.cos(phi - a0) - cosSpread) / (1 - cosSpread))})`)
    }
    hc.fillStyle = grad
    hc.fillRect(0, 0, size, size)
    hc.globalCompositeOperation = 'source-over'
    const tc = s.dark ? dc : lc
    tc.globalCompositeOperation = 'lighter'
    for (let a = s.opacity; a > 0; a -= 1) {
      tc.globalAlpha = Math.min(1, a)
      tc.drawImage(hl, 0, 0)
    }
    tc.globalAlpha = 1
    tc.globalCompositeOperation = 'source-over'
  }
  lc.globalCompositeOperation = 'source-in'
  lc.fillStyle = '#ffffff'
  lc.fillRect(0, 0, size, size)
  lc.globalCompositeOperation = 'source-over'
  chicletCache = { light, dark }
  return chicletCache
}

let featherMask: HTMLCanvasElement | null = null

function getFeatherMask(size: number): HTMLCanvasElement {
  if (featherMask?.width === size) {
    return featherMask
  }
  const outside = document.createElement('canvas')
  outside.width = outside.height = size
  const oc = outside.getContext('2d') as CanvasRenderingContext2D
  oc.fillStyle = '#000000'
  oc.fillRect(0, 0, size, size)
  oc.globalCompositeOperation = 'destination-out'
  oc.fill(squirclePath(size))

  const featherPx = 1.2
  const mask = featherMask ?? document.createElement('canvas')
  mask.width = mask.height = size
  const mc = mask.getContext('2d') as CanvasRenderingContext2D
  mc.filter = `blur(${featherPx}px)`
  mc.drawImage(outside, 0, 0)
  featherMask = mask
  return mask
}

// ─── 整图渲染（参考实现 renderIconToCanvasImpl） ────────────────────────────
export type RenderLiquidIconOptions = {
  /** false = 无 WebGL 的参考实现降级路径（保留阴影/倒角/chiclet，仅无折射与模糊） */
  webgl?: boolean
}

/**
 * 渲染一张完整图标（含 squircle 蒙版与 chiclet 边缘高光）。
 * @param bg 背景画布（size×size；Paper mesh 或渐变）
 * @param layers 前景层（不含 background 层）
 */
export function renderLiquidIcon(
  bg: HTMLCanvasElement,
  layers: IconLayer[],
  size: number,
  options: RenderLiquidIconOptions = {}
): HTMLCanvasElement {
  const renderer = options.webgl === false ? null : getWebGLRenderer(size)
  const { canvas: masterCanvas, ctx: c } = getScratchCanvas('master-buffer', size)
  c.drawImage(bg, 0, 0, size, size)

  const iconBright = backgroundLuma(bg) >= CHICLET_LUMINANCE.minBright
  const { canvas: runningBg, ctx: rbCtx } = getScratchCanvas('running-bg', size)
  rbCtx.drawImage(bg, 0, 0)
  // 背景纹理不做跨图标缓存：bgKey 恒为空，渲染器每次都上传当前层可见背景（runningBg 纹理）
  const bgKey = ''

  let paintIndex = 0
  for (const layer of layers) {
    const opacity = Math.max(0, Math.min(1, layer.opacity ?? 1))
    const feedBg = layer.glass ? runningBg : bg
    const lc = renderLayer(layer, size, iconBright, feedBg, renderer, opacity, paintIndex === 0 ? bgKey : '')
    paintIndex += 1
    if (lc.shadow) {
      composite(c, lc.shadow.canvas, lc.shadow.alpha * opacity, 'multiply', lc.shadow.x, lc.shadow.y, lc.shadow.w, lc.shadow.w)
      composite(rbCtx, lc.shadow.canvas, lc.shadow.alpha * opacity, 'multiply', lc.shadow.x, lc.shadow.y, lc.shadow.w, lc.shadow.w)
    }
    composite(c, lc.canvas, opacity)
    composite(rbCtx, lc.canvas, opacity)
    if (lc.over) {
      composite(c, lc.over.canvas, lc.over.alpha * opacity, 'multiply')
      composite(rbCtx, lc.over.canvas, lc.over.alpha * opacity, 'multiply')
    }
  }

  // Chiclet 边缘高光：白色 plus-lighter，暗部用 invert → add → invert 实现 plus-darker
  const { light, dark } = getChicletHighlights()
  c.fillStyle = '#ffffff'
  c.globalCompositeOperation = 'lighter'
  c.drawImage(light, 0, 0, size, size)
  c.globalCompositeOperation = 'difference'
  c.fillRect(0, 0, size, size)
  c.globalCompositeOperation = 'lighter'
  c.drawImage(dark, 0, 0, size, size)
  c.globalCompositeOperation = 'difference'
  c.fillRect(0, 0, size, size)
  c.globalCompositeOperation = 'source-over'

  // squircle 蒙版（高光之后，保证减性 pass 读到不透明像素）
  c.globalCompositeOperation = 'destination-in'
  c.fill(squirclePath(size))
  c.globalCompositeOperation = 'source-over'

  // 软边 feather：把 squircle 外 1–2px 擦掉做抗锯齿
  c.save()
  c.globalCompositeOperation = 'destination-out'
  c.drawImage(getFeatherMask(size), 0, 0)
  c.restore()

  const out = document.createElement('canvas')
  out.width = out.height = size
  const outCtx = out.getContext('2d') as CanvasRenderingContext2D
  outCtx.drawImage(masterCanvas, 0, 0)
  return out
}

/** 清空渲染期缓存（探针/测试用） */
export const __resetLiquidRenderCaches = (): void => {
  scratchPool.clear()
  chicletCache = null
  featherMask = null
  squircleCache.clear()
  disposeLiquidGlassRenderer()
}
