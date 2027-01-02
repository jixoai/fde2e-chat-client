/**
 * Mesh 渐变调色板工具：把「主色 → 辅色」扩成多色相的多彩色场（Paper Shaders mesh）。
 *
 * 单一色系的渐变看起来像「一层色雾」；真实的多彩 mesh 需要相邻色相跨 40–120°
 * （主色相 + 两枚邻近/对比色相 + 明暗变体），所以这里提供：
 * - `mixHex`：线性混色（提亮/压暗）；
 * - `rotateHue`：RGB → HSL → 色相旋转 → RGB（保饱和/亮度）；
 * - `buildMeshPalette`：主色 + 辅色的明暗变体 + 旋转 55°/-55° 的两枚强调色（共 7 色）。
 */

const clamp255 = (value: number): number => Math.max(0, Math.min(255, Math.round(value)))

export const parseHex = (input: string): [number, number, number] | null => {
  const match = /^#([0-9a-f]{6})$/i.exec(input.trim())
  if (!match) {
    return null
  }
  const value = parseInt(match[1] as string, 16)
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255]
}

export const toHex = (rgb: [number, number, number]): string =>
  `#${rgb.map((channel) => clamp255(channel).toString(16).padStart(2, '0')).join('').toUpperCase()}`

/** 线性混色：t=0 → a，t=1 → b（非法十六进制原样返回 a） */
export const mixHex = (a: string, b: string, t: number): string => {
  const p = parseHex(a)
  const q = parseHex(b)
  if (!p || !q) {
    return a
  }
  return toHex([
    p[0] + (q[0] - p[0]) * t,
    p[1] + (q[1] - p[1]) * t,
    p[2] + (q[2] - p[2]) * t,
  ])
}

const rgbToHsl = (r: number, g: number, b: number): [number, number, number] => {
  const rn = r / 255
  const gn = g / 255
  const bn = b / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const l = (max + min) / 2
  if (max === min) {
    return [0, 0, l]
  }
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h: number
  if (max === rn) {
    h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6
  } else if (max === gn) {
    h = ((bn - rn) / d + 2) / 6
  } else {
    h = ((rn - gn) / d + 4) / 6
  }
  return [h * 360, s, l]
}

const hslToRgb = (h: number, s: number, l: number): [number, number, number] => {
  const hh = ((h % 360) + 360) % 360
  const c = (1 - Math.abs(2 * l - 1)) * s
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1))
  const m = l - c / 2
  let rgb: [number, number, number]
  if (hh < 60) {
    rgb = [c, x, 0]
  } else if (hh < 120) {
    rgb = [x, c, 0]
  } else if (hh < 180) {
    rgb = [0, c, x]
  } else if (hh < 240) {
    rgb = [0, x, c]
  } else if (hh < 300) {
    rgb = [x, 0, c]
  } else {
    rgb = [c, 0, x]
  }
  return [(rgb[0] + m) * 255, (rgb[1] + m) * 255, (rgb[2] + m) * 255]
}

/** 色相旋转（度）：保持饱和度/亮度；非法十六进制原样返回 */
export const rotateHue = (hex: string, degrees: number): string => {
  const rgb = parseHex(hex)
  if (!rgb) {
    return hex
  }
  const [h, s, l] = rgbToHsl(rgb[0], rgb[1], rgb[2])
  // 近中性色（几乎无饱和）旋转没有意义，直接返回
  if (s < 0.08) {
    return hex
  }
  return toHex(hslToRgb(h + degrees, s, l))
}

/** 主/辅色 → 7 色多彩 mesh 调色板（明暗变体 + 两枚色相旋转的强调色） */
export const buildMeshPalette = (from: string, to: string): string[] => [
  from,
  to,
  mixHex(from, '#FFFFFF', 0.45),
  mixHex(from, '#000000', 0.28),
  mixHex(to, '#000000', 0.22),
  rotateHue(from, 58),
  rotateHue(to, -58),
]
