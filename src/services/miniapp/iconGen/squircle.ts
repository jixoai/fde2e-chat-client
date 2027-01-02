/**
 * Squircle（Apple 式连续圆角）纯函数：iOS 27 / Icon Composer 图标轮廓（1024 画布，0.26×size 连续圆角）。
 *
 * 角区不是圆弧也不是 |x|^n+|y|^n 超椭圆，而是 Apple 的「连续曲率」构造：
 * 直边 → 三次贝塞尔（缓入）→ 圆弧 → 三次贝塞尔（缓出），曲率从直边 0 连续过渡到圆弧 1/r
 * （构造与 Liquid Composer `ImageProcessor.ts` 的 `traceSquircle` 同源，MIT）。
 * - `squircleSignedDistance(x, y)`：负值在内部，0 在轮廓，正值在外部（精确到折线/圆弧边界，像素单位）；
 * - `isInsideSquircle`：按 SDF 判定；
 * - `squirclePathD`：SVG path（也供 Canvas2D Path2D clip/内联 SVG 复用），顺时针闭合。
 * `SQUIRCLE_EXPONENT` 仅保留作旧探针/参数兼容占位，不再参与轮廓计算。
 */
export const SQUIRCLE_SIZE = 1024
/**
 * 1024 画布下的连续圆角半径（0.26 × 1024）。
 * 注意：它只是 1024 的参考值；所有 API 的 `radius` 默认 0 = 按 `0.26 × size` 等比缩放，
 * 不要把这个绝对像素传给非 1024 尺寸（历史 bug：512/256/128/64 轮廓会全错）。
 */
export const SQUIRCLE_CORNER_RADIUS = 266.24
/** @deprecated 连续圆角不再使用超椭圆指数（保留导出以兼容旧参数签名） */
export const SQUIRCLE_EXPONENT = 5
/** 连续圆角构造常量（与 Icon Composer 0.26×size 等效，APSDA 风格） */
const CORNER_S = 0.52866
const CORNER_BETA = (Math.PI / 4) * CORNER_S
const CORNER_ARC_LEN = Math.sin((Math.PI / 4) * (1 - CORNER_S)) * Math.SQRT2
const CORNER_C = Math.tan(CORNER_BETA / 2) * Math.cos(CORNER_BETA)
const CORNER_D = CORNER_C * Math.tan(CORNER_BETA)
const CORNER_P = 1 + CORNER_S
const CORNER_B = (CORNER_P - CORNER_ARC_LEN - CORNER_C - CORNER_D) / 3
const CORNER_A = 2 * CORNER_B
const CORNER_E = CORNER_P - CORNER_A - CORNER_B - CORNER_C
const CORNER_RADIUS_RATIO = 0.26

/**
 * 圆角半径钳制：`radius <= 0` / 未传 / 非有限值 → 按 `0.26 × size` 等比缩放
 * （连续圆角的定义就是比例，绝不能把 1024 下的绝对像素用到别的尺寸上）；
 * 显式传入的半径按绝对像素处理，上限 `size / p`（再大几何退化）。
 */
const clampRadius = (size: number, radius: number): number => {
  if (!Number.isFinite(radius) || radius <= 0) {
    return CORNER_RADIUS_RATIO * size
  }
  return Math.min(radius, size / CORNER_P + 1e-6)
}

export type Point = { x: number; y: number }

/** 连续圆角轮廓（顺时针，从顶边距左角 p·r 处开始）→ Polygon 采样点（用于精确 SDF / Canvas 测试） */
export const squircleOutlinePoints = (
  size: number = SQUIRCLE_SIZE,
  radius = 0,
  exponent: number = SQUIRCLE_EXPONENT,
  samplesPerCorner = 8
): Point[] => {
  void exponent
  const r = clampRadius(size, radius)
  const p = CORNER_P
  const a = CORNER_A
  const b = CORNER_B
  const d = CORNER_D
  const e = CORNER_E
  const steps = Math.max(2, Math.floor(samplesPerCorner))
  const points: Point[] = []
  const push = (x: number, y: number) => points.push({ x, y })
  // 角构造：corner (kx,ky) 为对应外角点；u 指向沿边（朝角外缘），v 指向另一条边
  const corners: [number, number, number, number, number, number][] = [
    [size, 0, -1, 0, 0, 1],
    [size, size, 0, -1, -1, 0],
    [0, size, 1, 0, 0, -1],
    [0, 0, 0, 1, 1, 0],
  ]
  const at = (k: [number, number, number, number, number, number], s: number, t: number): Point => ({
    x: k[0] + (s * k[2] + t * k[4]) * r,
    y: k[1] + (s * k[3] + t * k[5]) * r,
  })
  const bezier = (
    p0: Point,
    p1: Point,
    p2: Point,
    p3: Point,
    count: number
  ): void => {
    for (let i = 1; i <= count; i += 1) {
      const t = i / count
      const mt = 1 - t
      push(
        mt * mt * mt * p0.x + 3 * mt * mt * t * p1.x + 3 * mt * t * t * p2.x + t * t * t * p3.x,
        mt * mt * mt * p0.y + 3 * mt * mt * t * p1.y + 3 * mt * t * t * p2.y + t * t * t * p3.y
      )
    }
  }
  const arc = (k: [number, number, number, number, number, number], count: number): void => {
    const o = at(k, 1, 1)
    const s = at(k, e, d)
    const t = at(k, d, e)
    const a0 = Math.atan2(s.y - o.y, s.x - o.x)
    let a1 = Math.atan2(t.y - o.y, t.x - o.x)
    // 顺时针方向扫过（屏幕坐标 y 向下）：a0 → a1 取正向差，归一到 (−π, π] 的顺时针弧
    let delta = a1 - a0
    while (delta < 0) { delta += 2 * Math.PI }
    while (delta > 2 * Math.PI) { delta -= 2 * Math.PI }
    if (delta > Math.PI) {
      // 走另一侧的短弧（顺时针/逆时针依角方向；保证与外角弧一致）
      delta -= 2 * Math.PI
    }
    for (let i = 1; i <= count; i += 1) {
      const ang = a0 + (delta * i) / count
      push(o.x + Math.cos(ang) * r, o.y + Math.sin(ang) * r)
    }
  }
  // 从顶边（左上角末端）开始顺时针：先走顶边到右上
  push(p * r, 0)
  for (const k of corners) {
    // 直边到角起点
    const start = at(k, p, 0)
    const last = points[points.length - 1] as Point
    if (Math.abs(last.x - start.x) > 1e-6 || Math.abs(last.y - start.y) > 1e-6) {
      push(start.x, start.y)
    }
    // 三次贝塞尔（缓入）
    bezier(start, at(k, p - a, 0), at(k, p - a - b, 0), at(k, e, d), steps)
    // 圆弧
    arc(k, steps)
    // 三次贝塞尔（缓出）
    bezier(at(k, d, e), at(k, 0, p - a - b), at(k, 0, p - a), at(k, 0, p), steps)
  }
  return points
}

/** 点到线段的距离（像素） */
const segmentDistance = (px: number, py: number, a: Point, b: Point): number => {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const len2 = dx * dx + dy * dy
  let t = len2 > 1e-12 ? ((px - a.x) * dx + (py - a.y) * dy) / len2 : 0
  t = Math.max(0, Math.min(1, t))
  return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy))
}

const distanceToOutline = (x: number, y: number, points: Point[]): number => {
  let best = Infinity
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i] as Point
    const b = points[(i + 1) % points.length] as Point
    const d = segmentDistance(x, y, a, b)
    if (d < best) {
      best = d
    }
  }
  return best
}

const insidePolygon = (x: number, y: number, points: Point[]): boolean => {
  let inside = false
  for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
    const pi = points[i] as Point
    const pj = points[j] as Point
    const intersect = (pi.y > y) !== (pj.y > y) && x < ((pj.x - pi.x) * (y - pi.y)) / (pj.y - pi.y) + pi.x
    if (intersect) {
      inside = !inside
    }
  }
  return inside
}

/**
 * 有符号距离场：内部为负、外部为正（像素）。精确到连续圆角轮廓（由折线近似，采样 16 段/弧足够平滑）。
 */
export const squircleSignedDistance = (
  x: number,
  y: number,
  size: number = SQUIRCLE_SIZE,
  radius = 0,
  exponent: number = SQUIRCLE_EXPONENT
): number => {
  const points = squircleOutlinePoints(size, radius, exponent, 16)
  const d = distanceToOutline(x, y, points)
  return insidePolygon(x, y, points) ? -d : d
}

export const isInsideSquircle = (
  x: number,
  y: number,
  size: number = SQUIRCLE_SIZE,
  radius = 0,
  exponent: number = SQUIRCLE_EXPONENT
): boolean => squircleSignedDistance(x, y, size, radius, exponent) <= 0

/**
 * 沿顺时针生成轮廓采样点：四角各 samplesPerCorner+1 个点（含与直边相接的端点），
 * 直边只保留两端点（Catmull-Rom 在共线点上保持直线）。
 */
const fmt = (value: number): string => {
  const rounded = Math.round(value * 100) / 100
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2)
}

/**
 * 生成连续圆角 squircle 的闭合 SVG path（顺时针：直边 L + 缓入三次贝塞尔 C + 圆弧 A + 缓出 C）。
 * 输出确定（同参数同字符串），可交给 Path2D / clip / 内联 SVG。
 */
export const squirclePathD = (
  size: number = SQUIRCLE_SIZE,
  radius = 0,
  exponent: number = SQUIRCLE_EXPONENT
): string => {
  void exponent
  const r = clampRadius(size, radius)
  const p = CORNER_P
  const a = CORNER_A
  const b = CORNER_B
  const d = CORNER_D
  const e = CORNER_E
  const corners: [number, number, number, number, number, number][] = [
    [size, 0, -1, 0, 0, 1],
    [size, size, 0, -1, -1, 0],
    [0, size, 1, 0, 0, -1],
    [0, 0, 0, 1, 1, 0],
  ]
  const at = (k: [number, number, number, number, number, number], s: number, t: number): Point => ({
    x: k[0] + (s * k[2] + t * k[4]) * r,
    y: k[1] + (s * k[3] + t * k[5]) * r,
  })
  const parts: string[] = [`M ${fmt(p * r)} 0`]
  for (const k of corners) {
    const start = at(k, p, 0)
    parts.push(`L ${fmt(start.x)} ${fmt(start.y)}`)
    const c1 = at(k, p - a, 0)
    const c2 = at(k, p - a - b, 0)
    const end = at(k, e, d)
    parts.push(
      `C ${fmt(c1.x)} ${fmt(c1.y)} ${fmt(c2.x)} ${fmt(c2.y)} ${fmt(end.x)} ${fmt(end.y)}`
    )
    // 圆弧：从 bezEnd 到 arcEnd，半径 r，sweep 方向与顺时针轮廓一致（sweep=1 顺时针 in SVG y-down? 实测：顺时针对应 sweep=1）
    const o = at(k, 1, 1)
    const arcEnd = at(k, d, e)
    const a0 = Math.atan2(end.y - o.y, end.x - o.x)
    let a1 = Math.atan2(arcEnd.y - o.y, arcEnd.x - o.x)
    let delta = a1 - a0
    while (delta < 0) { delta += 2 * Math.PI }
    while (delta > 2 * Math.PI) { delta -= 2 * Math.PI }
    if (delta > Math.PI) { delta -= 2 * Math.PI }
    const sweep = delta > 0 ? 1 : 0
    parts.push(`A ${fmt(r)} ${fmt(r)} 0 0 ${sweep} ${fmt(arcEnd.x)} ${fmt(arcEnd.y)}`)
    const c3 = at(k, 0, p - a - b)
    const c4 = at(k, 0, p - a)
    const outEnd = at(k, 0, p)
    parts.push(
      `C ${fmt(c3.x)} ${fmt(c3.y)} ${fmt(c4.x)} ${fmt(c4.y)} ${fmt(outEnd.x)} ${fmt(outEnd.y)}`
    )
  }
  parts.push('Z')
  return parts.join(' ')
}
