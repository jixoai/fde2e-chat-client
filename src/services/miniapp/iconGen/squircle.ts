/**
 * Squircle（超椭圆连续圆角）纯函数：iOS/macOS 图标轮廓（1024 画布，corner radius 266.24 等效）。
 *
 * - `squircleSignedDistance(x, y, size, radius)`：负值在内部，0 在轮廓，正值在外部；
 * - `isInsideSquircle`：按 SDF 判定；
 * - `squirclePathD`：SVG path（也供 Canvas2D Path2D clip 复用），顺时针闭合。
 * 角区使用超椭圆 |u|^n + |v|^n = 1 (n≈5)，直边段保持直线，与连续圆角视觉一致。
 */
export const SQUIRCLE_SIZE = 1024
export const SQUIRCLE_CORNER_RADIUS = 266.24
export const SQUIRCLE_EXPONENT = 5

const clampRadius = (size: number, radius: number): number => {
  if (!Number.isFinite(radius) || radius <= 0) {
    return SQUIRCLE_CORNER_RADIUS * (size / SQUIRCLE_SIZE)
  }
  return Math.min(radius, size / 2)
}

/**
 * 有符号距离场（近似连续圆角距离）：内部为负、外部为正，单位为像素。
 * 直边段为到最近直边的距离；角区为超椭圆（指数 exponent）归一化距离。
 */
export const squircleSignedDistance = (
  x: number,
  y: number,
  size: number = SQUIRCLE_SIZE,
  radius: number = SQUIRCLE_CORNER_RADIUS,
  exponent: number = SQUIRCLE_EXPONENT
): number => {
  const half = size / 2
  const r = clampRadius(size, radius)
  const inner = half - r
  const px = Math.abs(x - half)
  const py = Math.abs(y - half)
  const u = Math.max(px - inner, 0) / r
  const v = Math.max(py - inner, 0) / r
  if (u === 0 || v === 0) {
    const edge = u === 0 && v === 0 ? Math.max(px, py) : u === 0 ? py : px
    return edge - half
  }
  const q = Math.pow(u, exponent) + Math.pow(v, exponent)
  return (Math.pow(q, 1 / exponent) - 1) * r
}

export const isInsideSquircle = (
  x: number,
  y: number,
  size: number = SQUIRCLE_SIZE,
  radius: number = SQUIRCLE_CORNER_RADIUS,
  exponent: number = SQUIRCLE_EXPONENT
): boolean => squircleSignedDistance(x, y, size, radius, exponent) <= 0

export type Point = { x: number; y: number }

/**
 * 沿顺时针生成轮廓采样点：四角各 samplesPerCorner+1 个点（含与直边相接的端点），
 * 直边只保留两端点（Catmull-Rom 在共线点上保持直线）。
 */
export const squircleOutlinePoints = (
  size: number = SQUIRCLE_SIZE,
  radius: number = SQUIRCLE_CORNER_RADIUS,
  exponent: number = SQUIRCLE_EXPONENT,
  samplesPerCorner = 8
): Point[] => {
  const half = size / 2
  const r = clampRadius(size, radius)
  const inner = half - r
  const cx = half
  const cy = half
  const steps = Math.max(2, Math.floor(samplesPerCorner))
  const corner = (t: number): { u: number; v: number } => ({
    u: Math.pow(Math.max(Math.cos(t), 0), 2 / exponent),
    v: Math.pow(Math.max(Math.sin(t), 0), 2 / exponent),
  })
  const points: Point[] = []
  const push = (x: number, y: number) => points.push({ x: cx + x, y: cy + y })
  // 1. top-left: top edge (-inner,-half) → left edge (-half,-inner)
  for (let i = 0; i <= steps; i += 1) {
    const t = (Math.PI / 2) * (1 - i / steps)
    const { u, v } = corner(t)
    push(-(inner + u * r), -(inner + v * r))
  }
  // 2. left edge → bottom-left start (-half, +inner)
  push(-half, inner)
  // 3. bottom-left: left edge (-half,+inner) → bottom edge (-inner,+half)
  for (let i = 0; i <= steps; i += 1) {
    const t = (Math.PI / 2) * (i / steps)
    const { u, v } = corner(t)
    push(-(inner + u * r), inner + v * r)
  }
  // 4. bottom edge → bottom-right start (+inner,+half)
  push(inner, half)
  // 5. bottom-right: bottom edge (+inner,+half) → right edge (+half,+inner)
  for (let i = 0; i <= steps; i += 1) {
    const t = (Math.PI / 2) * (1 - i / steps)
    const { u, v } = corner(t)
    push(inner + u * r, inner + v * r)
  }
  // 6. right edge → top-right start (+half,-inner)
  push(half, -inner)
  // 7. top-right: right edge (+half,-inner) → top edge (+inner,-half)
  for (let i = 0; i <= steps; i += 1) {
    const t = (Math.PI / 2) * (i / steps)
    const { u, v } = corner(t)
    push(inner + u * r, -(inner + v * r))
  }
  // 8. top edge → top-left start (-inner,-half)
  push(-inner, -half)
  return points
}

const fmt = (value: number): string => {
  const rounded = Math.round(value * 100) / 100
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2)
}

/**
 * 生成 squircle 的闭合 SVG path（Catmull-Rom → 三次贝塞尔）。
 * 输出确定（同参数同字符串），可交给 Path2D / clip / SVG。
 */
export const squirclePathD = (
  size: number = SQUIRCLE_SIZE,
  radius: number = SQUIRCLE_CORNER_RADIUS,
  exponent: number = SQUIRCLE_EXPONENT,
  samplesPerCorner = 8
): string => {
  const pts = squircleOutlinePoints(size, radius, exponent, samplesPerCorner)
  const n = pts.length
  const at = (index: number): Point => pts[((index % n) + n) % n] as Point
  const first = pts[0] as Point
  const parts: string[] = [`M ${fmt(first.x)} ${fmt(first.y)}`]
  for (let i = 0; i < n; i += 1) {
    // 跳过重复的相邻点（如 1. 的最后一点与 2. 的第一点可能重复）
    const p0 = at(i - 1)
    const p1 = at(i)
    const p2 = at(i + 1)
    const p3 = at(i + 2)
    if (p1.x === p2.x && p1.y === p2.y) {
      continue
    }
    const c1x = p1.x + (p2.x - p0.x) / 6
    const c1y = p1.y + (p2.y - p0.y) / 6
    const c2x = p2.x - (p3.x - p1.x) / 6
    const c2y = p2.y - (p3.y - p1.y) / 6
    parts.push(
      `C ${fmt(c1x)} ${fmt(c1y)} ${fmt(c2x)} ${fmt(c2y)} ${fmt(p2.x)} ${fmt(p2.y)}`
    )
  }
  parts.push('Z')
  return parts.join(' ')
}
