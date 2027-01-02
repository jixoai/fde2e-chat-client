/**
 * 图标规格校验/规范化（纯函数，无 DOM；存储、WebMCP、IconDesigner 共用）。
 */
import {
  DEFAULT_ICON_VIEWBOX,
  MAX_ICON_LAYERS,
  MAX_ICON_PATH_LENGTH,
  MAX_ICON_PNG_CHARS,
  MAX_ICON_SVG_LENGTH,
  MAX_ICON_THUMB_CHARS,
  MAX_ICON_TOTAL_PATH_CHARS,
  type IconFill,
  type IconGlass,
  type IconGradient,
  type IconLayer,
  type IconLayerKind,
  type MiniAppIcon,
} from './types.js'

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: 'E_VALIDATION'; message: string }

const fail = (message: string): ValidationResult<never> => ({
  ok: false,
  code: 'E_VALIDATION',
  message,
})

/** 显式拒绝未知字段（未知键 → E_VALIDATION，message 带路径/location） */
const rejectUnknownKeys = (
  raw: Record<string, unknown>,
  allowed: readonly string[],
  path: string
): ValidationResult<never> | null => {
  const unknown = Object.keys(raw).filter((key) => !allowed.includes(key))
  if (unknown.length === 0) {
    return null
  }
  const locations = unknown.map((key) => (path ? `${path}.${key}` : key))
  return fail(`未知字段 ${locations.join(', ')}（location: ${locations.join(', ')}）`)
}

const ICON_KEYS = ['generator', 'version', 'appearance', 'layers', 'png', 'thumb'] as const
const LAYER_KEYS = ['id', 'kind', 'd', 'viewBox', 'fill', 'stroke', 'strokeWidth', 'opacity', 'glass'] as const
const GLASS_KEYS = ['specular', 'shadow', 'translucency', 'blur', 'refraction', 'density', 'tint'] as const
const GRADIENT_KEYS = ['from', 'to', 'angle', 'mesh', 'meshDistortion', 'meshSwirl', 'meshGrainMixer', 'meshGrainOverlay', 'meshFrame'] as const

const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i
const FUNC_COLOR =
  /^(?:rgb|rgba|hsl|hsla)\(\s*[0-9.%]+(?:\s*[,/]?\s*[0-9.%]+){1,3}\s*\)$/i
const NAMED_COLORS = new Set(['transparent', 'white', 'black', 'currentcolor'])

/** 合法颜色串：#hex(3/4/6/8)、rgb()/rgba()/hsl()/hsla()、少量关键字 */
export const isValidColor = (value: unknown): value is string => {
  if (typeof value !== 'string') {
    return false
  }
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 64) {
    return false
  }
  if (HEX_COLOR.test(trimmed) || FUNC_COLOR.test(trimmed)) {
    return true
  }
  return NAMED_COLORS.has(trimmed.toLowerCase())
}

const inUnitRange = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1

const VALID_VIEWBOX = /^-?\d+(?:\.\d+)?\s+-?\d+(?:\.\d+)?\s+\d+(?:\.\d+)?\s+\d+(?:\.\d+)?$/

const isValidViewBox = (value: unknown): value is string => {
  if (typeof value !== 'string' || !VALID_VIEWBOX.test(value.trim())) {
    return false
  }
  const [, , w, h] = value.trim().split(/\s+/).map(Number)
  return Number.isFinite(w) && Number.isFinite(h) && (w as number) > 0 && (h as number) > 0
}

export const isValidKubaiName = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value)

/** 校验玻璃参数（未知键忽略；数值越界/非数字报错） */
export const validateGlass = (input: unknown, path = 'glass'): ValidationResult<IconGlass | undefined> => {
  if (input === undefined || input === null) {
    return { ok: true, value: undefined }
  }
  if (typeof input !== 'object' || Array.isArray(input)) {
    return fail(`${path} 必须是对象`)
  }
  const raw = input as Record<string, unknown>
  const unknownGlass = rejectUnknownKeys(raw, GLASS_KEYS, path)
  if (unknownGlass) {
    return unknownGlass
  }
  const out: IconGlass = {}
  for (const key of ['specular', 'shadow', 'translucency', 'blur', 'refraction', 'density'] as const) {
    const value = raw[key]
    if (value === undefined) {
      continue
    }
    if (!inUnitRange(value)) {
      return fail(`${path}.${key} 必须是 0..1 的数字`)
    }
    out[key] = Math.round(value * 1000) / 1000
  }
  if (raw.tint !== undefined) {
    if (!isValidColor(raw.tint)) {
      return fail(`${path}.tint 颜色不合法（支持 #hex / rgb() / hsl() / 关键字）`)
    }
    out.tint = String(raw.tint).trim()
  }
  return { ok: true, value: out }
}

const validateFill = (fill: unknown, path: string): ValidationResult<IconFill> => {
  if (typeof fill === 'string') {
    if (!isValidColor(fill)) {
      return fail(`${path} 颜色不合法`)
    }
    return { ok: true, value: fill.trim() }
  }
  if (fill && typeof fill === 'object' && !Array.isArray(fill)) {
    const raw = fill as Record<string, unknown>
    const unknownFill = rejectUnknownKeys(raw, GRADIENT_KEYS, path)
    if (unknownFill) {
      return unknownFill
    }
    if (!isValidColor(raw.from) || !isValidColor(raw.to)) {
      return fail(`${path}.from/to 颜色不合法`)
    }
    if (raw.angle !== undefined) {
      if (typeof raw.angle !== 'number' || !Number.isFinite(raw.angle)) {
        return fail(`${path}.angle 必须是有限数字`)
      }
    }
    const gradient: IconGradient = {
      from: String(raw.from).trim(),
      to: String(raw.to).trim(),
      ...(typeof raw.angle === 'number' ? { angle: raw.angle } : {}),
    }
    if (raw.mesh !== undefined) {
      if (!Array.isArray(raw.mesh) || raw.mesh.length === 0 || raw.mesh.length > 10) {
        return fail(`${path}.mesh 必须是 1..10 个合法颜色的数组`)
      }
      const mesh: string[] = []
      for (const color of raw.mesh) {
        if (!isValidColor(color)) {
          return fail(`${path}.mesh 含非法颜色`)
        }
        mesh.push(String(color).trim())
      }
      gradient.mesh = mesh
    }
    for (const key of ['meshDistortion', 'meshSwirl', 'meshGrainMixer', 'meshGrainOverlay'] as const) {
      const value = raw[key]
      if (value === undefined) {
        continue
      }
      if (!inUnitRange(value)) {
        return fail(`${path}.${key} 必须是 0..1 的数字`)
      }
      gradient[key] = Math.round(value * 1000) / 1000
    }
    if (raw.meshFrame !== undefined) {
      if (typeof raw.meshFrame !== 'number' || !Number.isFinite(raw.meshFrame) || raw.meshFrame < 0 || raw.meshFrame > 600000) {
        return fail(`${path}.meshFrame 必须是 0..600000 的有限数字（毫秒）`)
      }
      gradient.meshFrame = Math.round(raw.meshFrame)
    }
    return { ok: true, value: gradient }
  }
  return fail(`${path} 必须是颜色串或 {from,to,angle?} 渐变`)
}

const LAYER_KINDS: readonly IconLayerKind[] = ['background', 'svg', 'path', 'glass']

const validateLayer = (input: unknown, index: number): ValidationResult<IconLayer> => {
  const path = `layers[${index}]`
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return fail(`${path} 必须是对象`)
  }
  const raw = input as Record<string, unknown>
  const unknownLayer = rejectUnknownKeys(raw, LAYER_KEYS, path)
  if (unknownLayer) {
    return unknownLayer
  }
  if (typeof raw.id !== 'string' || !raw.id.trim() || raw.id.trim().length > 64) {
    return fail(`${path}.id 必须是 1..64 字符的非空字符串`)
  }
  if (typeof raw.kind !== 'string' || !(LAYER_KINDS as readonly string[]).includes(raw.kind)) {
    return fail(`${path}.kind 必须是 ${LAYER_KINDS.join(' | ')}`)
  }
  const kind = raw.kind as IconLayerKind
  const layer: IconLayer = { id: raw.id.trim(), kind }
  if (raw.d !== undefined) {
    if (typeof raw.d !== 'string') {
      return fail(`${path}.d 必须是字符串`)
    }
    const d = raw.d.trim()
    if (d.length > MAX_ICON_PATH_LENGTH) {
      return fail(`${path}.d 超过 ${MAX_ICON_PATH_LENGTH} 字符上限`)
    }
    if (d) {
      layer.d = d
    }
  }
  if (kind === 'path' || kind === 'svg') {
    if (!layer.d) {
      return fail(`${path}.d 是 ${kind} 层的必填路径数据`)
    }
  }
  if (raw.viewBox !== undefined) {
    if (!isValidViewBox(raw.viewBox)) {
      return fail(`${path}.viewBox 必须是 "minX minY width height" 四个数字`)
    }
    layer.viewBox = String(raw.viewBox).trim()
  } else if (kind === 'path' || kind === 'svg') {
    layer.viewBox = DEFAULT_ICON_VIEWBOX
  }
  if (raw.fill !== undefined) {
    const fill = validateFill(raw.fill, `${path}.fill`)
    if (!fill.ok) {
      return fill
    }
    layer.fill = fill.value
  }
  if (raw.stroke !== undefined) {
    if (!isValidColor(raw.stroke)) {
      return fail(`${path}.stroke 颜色不合法`)
    }
    layer.stroke = String(raw.stroke).trim()
  }
  if (raw.strokeWidth !== undefined) {
    if (
      typeof raw.strokeWidth !== 'number' ||
      !Number.isFinite(raw.strokeWidth) ||
      raw.strokeWidth <= 0 ||
      raw.strokeWidth > 64
    ) {
      return fail(`${path}.strokeWidth 必须是 (0,64] 的数字`)
    }
    layer.strokeWidth = raw.strokeWidth
  }
  if (raw.opacity !== undefined) {
    if (!inUnitRange(raw.opacity)) {
      return fail(`${path}.opacity 必须是 0..1 的数字`)
    }
    layer.opacity = raw.opacity
  }
  if (raw.glass !== undefined) {
    const glass = validateGlass(raw.glass, `${path}.glass`)
    if (!glass.ok) {
      return glass
    }
    if (glass.value) {
      layer.glass = glass.value
    }
  }
  if (kind === 'background' && layer.fill === undefined) {
    layer.fill = { from: '#3B82F6', to: '#8B5CF6', angle: 135 }
  }
  return { ok: true, value: layer }
}

/**
 * 校验并将任意输入规范化为 `MiniAppIcon`（丢弃 png/thumb，由渲染层重新生成）。
 * 规则：generator/version 固定；layers 1..16 层；path/svg 必须有 d 且 ≤16KB；颜色合法；玻璃/不透明度 0..1。
 */
export const validateMiniAppIcon = (input: unknown): ValidationResult<MiniAppIcon> => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return fail('icon 必须是对象')
  }
  const raw = input as Record<string, unknown>
  const unknownIcon = rejectUnknownKeys(raw, ICON_KEYS, 'icon')
  if (unknownIcon) {
    return unknownIcon
  }
  if (raw.generator !== undefined && raw.generator !== 'vitro-web') {
    return fail("icon.generator 必须是 'vitro-web'")
  }
  if (raw.version !== undefined && raw.version !== 1) {
    return fail('icon.version 必须是 1')
  }
  if (raw.appearance !== undefined && raw.appearance !== 'default') {
    return fail("icon.appearance 必须是 'default'")
  }
  if (raw.png !== undefined) {
    if (typeof raw.png !== 'string' || !raw.png.startsWith('data:image/png;base64,') || raw.png.length > MAX_ICON_PNG_CHARS) {
      return fail('icon.png 必须是 ≤4MB 的 PNG dataURL')
    }
  }
  if (raw.thumb !== undefined) {
    if (typeof raw.thumb !== 'string' || !raw.thumb.startsWith('data:image/png;base64,') || raw.thumb.length > MAX_ICON_THUMB_CHARS) {
      return fail('icon.thumb 必须是 ≤128KB 的 PNG dataURL')
    }
  }
  if (!Array.isArray(raw.layers) || raw.layers.length === 0) {
    return fail('icon.layers 必须是非空数组')
  }
  if (raw.layers.length > MAX_ICON_LAYERS) {
    return fail(`icon.layers 最多 ${MAX_ICON_LAYERS} 层（当前 ${raw.layers.length}）`)
  }
  let totalPathChars = 0
  const layers: IconLayer[] = []
  for (let i = 0; i < raw.layers.length; i += 1) {
    const checked = validateLayer(raw.layers[i], i)
    if (!checked.ok) {
      return checked
    }
    totalPathChars += checked.value.d?.length ?? 0
    if (totalPathChars > MAX_ICON_TOTAL_PATH_CHARS) {
      return fail(`layers 路径数据总量超过 ${MAX_ICON_TOTAL_PATH_CHARS} 字符上限`)
    }
    layers.push(checked.value)
  }
  return {
    ok: true,
    value: {
      generator: 'vitro-web',
      version: 1,
      appearance: 'default',
      layers,
    },
  }
}

/** 从 SVG 文本提取 path d 与 viewBox（只读正则提取，绝不执行脚本/注入 DOM） */
export const extractSvgPaths = (
  text: string
): ValidationResult<{ d: string; viewBox?: string }> => {
  if (typeof text !== 'string' || !text.trim()) {
    return fail('svg 文本不能为空')
  }
  if (text.length > MAX_ICON_SVG_LENGTH) {
    return fail(`svg 文本最多 ${MAX_ICON_SVG_LENGTH} 字符`)
  }
  if (/<\s*script\b|<\s*foreignObject\b|javascript:/i.test(text)) {
    return fail('svg 文本不允许包含 script/foreignObject/javascript: 内容')
  }
  const viewBoxMatch = /<svg\b[^>]*\bviewBox\s*=\s*["']([^"']+)["']/i.exec(text)
  const paths: string[] = []
  const pathRe = /<path\b([^>]*)>/gi
  let match: RegExpExecArray | null
  while ((match = pathRe.exec(text)) !== null) {
    const attrs = match[1] ?? ''
    const dMatch = /\bd\s*=\s*["']([^"']+)["']/i.exec(attrs)
    if (dMatch && dMatch[1] && dMatch[1].trim()) {
      paths.push(dMatch[1].trim())
    }
  }
  if (paths.length === 0) {
    return fail('svg 文本中没有找到 <path d="..."> 路径')
  }
  const d = paths.join(' ')
  if (d.length > MAX_ICON_PATH_LENGTH) {
    return fail(`svg 路径数据超过 ${MAX_ICON_PATH_LENGTH} 字符上限`)
  }
  let viewBox: string | undefined
  if (viewBoxMatch && viewBoxMatch[1]) {
    if (!isValidViewBox(viewBoxMatch[1])) {
      return fail('svg viewBox 格式不合法')
    }
    viewBox = viewBoxMatch[1].trim()
  }
  return { ok: true, value: viewBox ? { d, viewBox } : { d } }
}

/** 校验 palette（1..3 个合法颜色） */
export const validatePalette = (input: unknown): ValidationResult<string[]> => {
  if (input === undefined || input === null) {
    return { ok: true, value: [] }
  }
  if (!Array.isArray(input) || input.length === 0 || input.length > 3) {
    return fail('palette 必须是 1..3 个颜色字符串的数组')
  }
  const colors: string[] = []
  for (const item of input) {
    if (!isValidColor(item)) {
      return fail('palette 含非法颜色')
    }
    colors.push(String(item).trim())
  }
  return { ok: true, value: colors }
}


/**
 * 粗略的 SVG path 语法检查（纯函数，无 DOM）：用于 IconDesigner 对自填 path 给可读错误。
 * 必须以 M/m 开头，只允许路径命令与数字/分隔符；不接受时返回 E_VALIDATION。
 */
export const validatePathData = (d: unknown): ValidationResult<string> => {
  if (typeof d !== 'string' || !d.trim()) {
    return fail('path 数据不能为空（需要 d 字符串）')
  }
  const trimmed = d.trim()
  if (trimmed.length > MAX_ICON_PATH_LENGTH) {
    return fail(`path 数据超过 ${MAX_ICON_PATH_LENGTH} 字符上限`)
  }
  if (!/^[Mm]/.test(trimmed)) {
    return fail('path 数据必须以 M 或 m 命令开头')
  }
  if (!/^[MmZzLlHhVvCcSsQqTtAa0-9eE.,+\-\s]*$/.test(trimmed)) {
    return fail('path 数据包含非法字符（只允许 SVG path 命令与数字/分隔符）')
  }
  const numbers = trimmed.match(/[0-9]/g)
  if (!numbers || numbers.length === 0) {
    return fail('path 数据缺少坐标数字')
  }
  return { ok: true, value: trimmed }
}
