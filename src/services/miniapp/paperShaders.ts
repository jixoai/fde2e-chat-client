/**
 * @paper-design/shaders 接入层（Apache-2.0，https://github.com/paper-design/shaders）。
 *
 * 两处消费：
 * 1) 图标生成器背景（`glrender.ts`）：用 Paper 的 `meshGradientFragmentShader` / `staticMeshGradientFragmentShader`
 *    以离屏 WebGL2 跟随确定性 frame（u_time 固定）渲染 1024 网格渐变背景 → 画布纹理，
 *    再走我们的玻璃层合成（图标 PNG 必须确定性，不能跑 rAF 动画）；
 * 2) 小程序桌面壁纸（`MiniAppDesktop`）：用 `ShaderMount` 跑动态 `meshGradientFragmentShader`，
 *    刚进入 1.0× 速度，随后平滑降到 0.1×；遵循 reduced-motion（静态一帧）与主题深浅。
 *
 * 颜色用 Paper 的 `getShaderColorFromString` 转 RGBA 0..1；sizing 走对象模式（等比例 cover）。
 */
import {
  ShaderMount,
  getShaderColorFromString,
  meshGradientFragmentShader,
  meshGradientMeta,
  staticMeshGradientFragmentShader,
  staticMeshGradientMeta,
  ShaderFitOptions,
  defaultObjectSizing,
} from '@paper-design/shaders'
import type { MeshGradientUniforms, StaticMeshGradientUniforms } from '@paper-design/shaders'
/**
 * Paper Shaders 对象模式顶点着色器的等价实现（仅取 `v_objectUV`）：
 * 与 @paper-design/shaders/dist/vertex-shader.js 一致——gl_Position.xy*0.5 ∈ [-0.5,0.5]，
 * 再乘 objectWorldScale（cover：u_resolution / max(res.x,res.y)），fragment 内 `uv += .5` 才回到 [0,1]。
 * 之前误写成 `uv + 0.5`，fragment 再 +0.5 让色点坐标落在 [0.5,1.5] → mesh 色场错乱。
 */
const PAPER_VERTEX_SHADER = `#version 300 es
precision mediump float;
layout(location = 0) in vec4 a_position;
uniform vec2 u_resolution;
out vec2 v_objectUV;
void main() {
  gl_Position = a_position;
  vec2 uv = gl_Position.xy * .5;
  float boxSide = max(u_resolution.x, u_resolution.y);
  vec2 objectWorldScale = u_resolution / max(boxSide, 1.0);
  v_objectUV = uv * objectWorldScale;
}
`

export type PaperMeshColors = {
  colors: string[]
  distortion?: number
  swirl?: number
  grainMixer?: number
  grainOverlay?: number
  frame?: number
}

/** 上传 Paper mesh 背景用的离屏 Harness（独立 WebGL2 上下文，避免和图标玻璃合成共享） */
class OffscreenPaperMesh {
  private canvas: HTMLCanvasElement
  private gl: WebGL2RenderingContext
  private program: WebGLProgram
  private vao: WebGLVertexArrayObject
  private buffer: WebGLBuffer
  private locs: Map<string, WebGLUniformLocation | null> = new Map()

  constructor() {
    this.canvas = document.createElement('canvas')
    const gl = this.canvas.getContext('webgl2', { alpha: true, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: true })
    if (!gl) {
      throw new Error('WebGL2 unavailable')
    }
    this.gl = gl
    const vs = this.compile(gl.VERTEX_SHADER, PAPER_VERTEX_SHADER)
    const fs = this.compile(gl.FRAGMENT_SHADER, meshGradientFragmentShader)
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
      throw new Error(`link failed: ${gl.getProgramInfoLog(program)}`)
    }
    this.program = program
    const vao = gl.createVertexArray()
    const buffer = gl.createBuffer()
    if (!vao || !buffer) {
      throw new Error('VAO/buffer failed')
    }
    this.vao = vao
    this.buffer = buffer
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    // 6 个 vec4 顶点（a_position 为 vec4：x,y,0,1）
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 0, 1, 1, -1, 0, 1, -1, 1, 0, 1, -1, 1, 0, 1, 1, -1, 0, 1, 1, 1, 0, 1]), gl.STATIC_DRAW)
    const posLoc = gl.getAttribLocation(program, 'a_position')
    gl.enableVertexAttribArray(posLoc)
    gl.vertexAttribPointer(posLoc, 4, gl.FLOAT, false, 0, 0)
    gl.bindVertexArray(null)
  }

  private compile(type: number, src: string): WebGLShader {
    const gl = this.gl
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

  private loc(name: string): WebGLUniformLocation | null {
    if (!this.locs.has(name)) {
      this.locs.set(name, this.gl.getUniformLocation(this.program, name))
    }
    return this.locs.get(name) ?? null
  }

  /** 渲染 mesh 渐变背景到 size×size canvas（确定性：u_time 由 frame 决定，无 rAF） */
  render(size: number, opts: PaperMeshColors): HTMLCanvasElement {
    const gl = this.gl
    if (this.canvas.width !== size || this.canvas.height !== size) {
      this.canvas.width = size
      this.canvas.height = size
    }
    gl.viewport(0, 0, size, size)
    gl.useProgram(this.program)
    gl.bindVertexArray(this.vao)
    const u = (name: string): WebGLUniformLocation | null => this.loc(name)
    const colors = opts.colors.slice(0, meshGradientMeta.maxColorCount).map((c) => getShaderColorFromString(c))
    const padded: number[][] = []
    for (let i = 0; i < meshGradientMeta.maxColorCount; i += 1) {
      padded.push(i < colors.length ? (colors[i] as number[]) : [0, 0, 0, 0])
    }
    const colorFlat = padded.flat()
    gl.uniform4fv(u('u_colors'), colorFlat)
    gl.uniform1f(u('u_colorsCount'), colors.length)
    gl.uniform1f(u('u_time'), (opts.frame ?? 0) / 1000)
    gl.uniform1f(u('u_distortion'), opts.distortion ?? 0.6)
    gl.uniform1f(u('u_swirl'), opts.swirl ?? 0.35)
    gl.uniform1f(u('u_grainMixer'), opts.grainMixer ?? 0.12)
    gl.uniform1f(u('u_grainOverlay'), opts.grainOverlay ?? 0.06)
    // sizing：对象模式 cover，正方形画布
    const sizing = defaultObjectSizing
    gl.uniform2f(u('u_resolution'), size, size)
    gl.uniform1f(u('u_pixelRatio'), 1)
    gl.uniform1f(u('u_imageAspectRatio'), 1)
    gl.uniform1f(u('u_originX'), sizing.originX)
    gl.uniform1f(u('u_originY'), sizing.originY)
    gl.uniform1f(u('u_worldWidth'), 0)
    gl.uniform1f(u('u_worldHeight'), 0)
    gl.uniform1f(u('u_fit'), ShaderFitOptions.cover)
    gl.uniform1f(u('u_scale'), sizing.scale)
    gl.uniform1f(u('u_rotation'), sizing.rotation)
    gl.uniform1f(u('u_offsetX'), sizing.offsetX)
    gl.uniform1f(u('u_offsetY'), sizing.offsetY)
    gl.clearColor(0, 0, 0, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.drawArrays(gl.TRIANGLES, 0, 6)
    gl.bindVertexArray(null)
    return this.canvas
  }

  dispose(): void {
    try {
      this.gl.deleteProgram(this.program)
      this.gl.deleteBuffer(this.buffer)
      this.gl.deleteVertexArray(this.vao)
      this.gl.getExtension('WEBGL_lose_context')?.loseContext()
    } catch {
      // ignore
    }
  }
}

let cachedMesh: OffscreenPaperMesh | null | undefined
const getOffscreenMesh = (): OffscreenPaperMesh | null => {
  if (cachedMesh !== undefined) {
    return cachedMesh
  }
  try {
    if (typeof document === 'undefined') {
      cachedMesh = null
      return null
    }
    cachedMesh = new OffscreenPaperMesh()
    return cachedMesh
  } catch {
    cachedMesh = null
    return null
  }
}

/** 测试/清理：释放 OffscreenPaperMesh */
export const disposePaperMeshHarness = (): void => {
  cachedMesh?.dispose()
  cachedMesh = undefined
}

/**
 * 渲染 Paper mesh 渐变背景（确定性，无动画）：返回 size×size canvas；WebGL2 不可用时返回 null。
 */
export const renderPaperMeshBackground = (
  size: number,
  opts: PaperMeshColors
): HTMLCanvasElement | null => {
  const harness = getOffscreenMesh()
  if (!harness) {
    return null
  }
  try {
    return harness.render(size, opts)
  } catch {
    return null
  }
}

export type PaperMeshMount = {
  mount: ShaderMount
  setSpeed: (speed: number) => void
  dispose: () => void
}

export type MountPaperMeshWallpaperOptions = {
  colors: string[]
  distortion?: number
  swirl?: number
  grainMixer?: number
  grainOverlay?: number
  /** 初始速度（默认 1.0），随后可降到 0.1 */
  speed?: number
  frame?: number
}

/**
 * 在容器元素上挂载 Paper 动态 mesh 渐变壁纸（ShaderMount；canvas 插到容器最底层 z-index:-1）。
 * 失败返回 null（调用方保留 CSS 渐变兜底）。
 */
export const mountPaperMeshWallpaper = (
  parent: HTMLElement,
  opts: MountPaperMeshWallpaperOptions
): PaperMeshMount | null => {
  try {
    const colors = opts.colors.slice(0, meshGradientMeta.maxColorCount).map((c) => getShaderColorFromString(c))
    const padded: MeshGradientUniforms['u_colors'] = []
    for (let i = 0; i < meshGradientMeta.maxColorCount; i += 1) {
      const c = i < colors.length ? colors[i] : [0, 0, 0, 0]
      padded.push([c[0] ?? 0, c[1] ?? 0, c[2] ?? 0, c[3] ?? 0] as MeshGradientUniforms['u_colors'][number])
    }
    const uniforms: MeshGradientUniforms = {
      u_colors: padded,
      u_colorsCount: colors.length,
      u_distortion: opts.distortion ?? 0.55,
      u_swirl: opts.swirl ?? 0.3,
      u_grainMixer: opts.grainMixer ?? 0.1,
      u_grainOverlay: opts.grainOverlay ?? 0.04,
      u_fit: ShaderFitOptions.cover,
      u_scale: defaultObjectSizing.scale,
      u_rotation: defaultObjectSizing.rotation,
      u_originX: defaultObjectSizing.originX,
      u_originY: defaultObjectSizing.originY,
      u_offsetX: defaultObjectSizing.offsetX,
      u_offsetY: defaultObjectSizing.offsetY,
      u_worldWidth: defaultObjectSizing.worldWidth,
      u_worldHeight: defaultObjectSizing.worldHeight,
    }
    const mount = new ShaderMount(
      parent,
      meshGradientFragmentShader,
      uniforms as unknown as Record<string, boolean | number | number[] | number[][] | HTMLImageElement | undefined>,
      // 关键：preserveDrawingBuffer 让 canvas 可被截图/跨 canvas 读取（关闭后 drawImage/截图只能拿到清空帧或错帧）
      { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: true },
      opts.speed ?? 1,
      opts.frame ?? 0
    )
    return {
      mount,
      setSpeed: (speed: number) => mount.setSpeed(speed),
      dispose: () => mount.dispose(),
    }
  } catch {
    return null
  }
}

/** 由于 Paper 的 staticMeshGradient 也用同一套 fragment 结构，这里导出 meta 以防未来切换 */
export const paperShaderMeta = {
  meshGradient: meshGradientMeta,
  staticMeshGradient: staticMeshGradientMeta,
  staticMeshGradientFragmentShader,
} as const

void (null as unknown as StaticMeshGradientUniforms)
