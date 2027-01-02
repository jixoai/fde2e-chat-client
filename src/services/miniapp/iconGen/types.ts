/**
 * 小程序图标模型（本地存储，不落服务端）。
 *
 * 由内置 WebGL 图标生成器（`iconGen/`）解释并渲染为 PNG；预设/设计器/WebMCP 工具共用同一份
 * `MiniAppIcon` 形状。`png` 是 256 渲染缓存（ICON_CACHE_PNG_SIZE；旧 1024 只写不读故降档）、`thumb` 是 128 缩略缓存，均不参与规格哈希。
 */
export type IconGlass = {
  /** 0..1 高光强度（玻璃边缘/主体内部 specular） */
  specular?: number
  /** 0..1 外阴影强度 */
  shadow?: number
  /** 0..1 半透明强度（透出下方内容） */
  translucency?: number
  /** 0..1 模糊（磨砂）强度 */
  blur?: number
  /** 0..1 折射 UV 偏移强度 */
  refraction?: number
  /**
   * 0..1 玻璃本体密度（内容 alpha）：1 = 不透明（Liquid Composer 原行为），
   * 0.2 ≈ 本体只留 20% 白、其余透出被折射的背景。轮廓蒙版始终按 alpha=1 建 SDF/倒角/投影，
   * 所以密度只影响本体透光，不影响边缘高光与投影强度。
   */
  density?: number
  /** 可选着色颜色 */
  tint?: string
}

export type IconGradient = {
  from: string
  to: string
  /** 渐变角度（度，0=从左到右，90=从上到下） */
  angle?: number
  /**
   * Paper Shaders mesh 渐变（多色流动色场，确定性静态帧；来自 @paper-design/shaders meshGradientFragmentShader）。
   * 提供 mesh 时优先用 mesh 渲染背景（最多 10 色）；from/to 仍作 Canvas2D/降级兜底。
   */
  mesh?: string[]
  /** mesh 有机扭曲（0..1，默认 0.55） */
  meshDistortion?: number
  /** mesh 涡旋（0..1，默认 0.3） */
  meshSwirl?: number
  /** mesh 颗粒混合（0..1，默认 0.1） */
  meshGrainMixer?: number
  /** mesh 颗粒叠加（0..1，默认 0.04） */
  meshGrainOverlay?: number
  /** mesh 确定性时间帧（毫秒；同帧同图，默认 0） */
  meshFrame?: number
}

export type IconFill = string | IconGradient

export type IconLayerKind = 'background' | 'svg' | 'path' | 'glass'

export type IconLayer = {
  id: string
  kind: IconLayerKind
  /** 矢量路径数据（kubai line path 或自写 path / SVG path） */
  d?: string
  /** 路径坐标系（默认 '0 0 24 24'） */
  viewBox?: string
  /** 填充颜色或线性渐变 */
  fill?: IconFill
  /** 描边颜色（线稿主体常用） */
  stroke?: string
  /** 描边宽度（viewBox 用户单位） */
  strokeWidth?: number
  /** 0..1 层不透明度 */
  opacity?: number
  /** 玻璃材质参数 */
  glass?: IconGlass
}

export type MiniAppIcon = {
  generator: 'vitro-web'
  version: 1
  appearance: 'default'
  layers: IconLayer[]
  /** data:image/png;base64 256 渲染缓存（ICON_CACHE_PNG_SIZE；不参与 specs 缓存键 hash） */
  png?: string
  /** data:image/png;base64 缩略缓存（不参与 hash） */
  thumb?: string
}

export const DEFAULT_ICON_VIEWBOX = '0 0 24 24'
export const MAX_ICON_LAYERS = 16
export const MAX_ICON_PATH_LENGTH = 16 * 1024
export const MAX_ICON_SVG_LENGTH = 64 * 1024
/**
 * PNG 缓存上限：历史上 1024 玻璃/渐变 PNG 实测 1.05–1.16MB（二进制）/ dataURL 约 1.4–1.6MB，
 * 故校验上限保留 4MB（base64 dataURL 字符数；兼容旧记录与按需 1024 渲染）。
 * 现在落库缓存默认 256（ICON_CACHE_PNG_SIZE，无 >72px 消费者），仅本地 IndexedDB、不落服务端、不进工具结果。
 */
export const MAX_ICON_PNG_CHARS = 4 * 1024 * 1024
/** 所有图层 path 数据总量上限（16 层 × 16KB 已封顶 256KB；显式取 256KB） */
export const MAX_ICON_TOTAL_PATH_CHARS = 256 * 1024
export const MAX_ICON_THUMB_CHARS = 160 * 1024
