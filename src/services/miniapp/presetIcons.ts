/**
 * 内置 6 个预设小程序的图标（由液态玻璃图标生成器设计）。
 *
 * 规格：背景渐变 + kubai line path 主体（`kubai-icons@0.38.0` line 2px 档，MIT，路径常量内联以避免
 * 首次导入前异步加载；任意 kubai 名字仍可通过 `loadKubaiPath` 按需加载）+ 玻璃参数。
 * 视觉验证见 `scripts/icongen-preview.mjs`（输出 /private/tmp/icon-gen-preview/）。
 * `png` 由首次渲染（AppIcon / 导入）异步生成并写库缓存。
 */
import type { MiniAppIcon, IconLayer } from './iconGen/types.js'

const KUBO_LINE_VIEWBOX = '0 0 24 24'

const glassLayer = (
  id: string,
  d: string,
  stroke: string,
  glass: NonNullable<IconLayer['glass']>,
  strokeWidth = 2
): IconLayer => ({
  id,
  kind: 'path',
  d,
  viewBox: KUBO_LINE_VIEWBOX,
  stroke,
  strokeWidth,
  opacity: 0.95,
  glass,
})

const makeIcon = (
  bgFrom: string,
  bgTo: string,
  bgAngle: number,
  mesh: string[],
  meshFrame: number,
  glyph: { d: string; stroke: string; glass: NonNullable<IconLayer['glass']> }
): MiniAppIcon => ({
  generator: 'vitro-web',
  version: 1,
  appearance: 'default',
  layers: [
    {
      id: 'bg',
      kind: 'background',
      fill: {
        from: bgFrom,
        to: bgTo,
        angle: bgAngle,
        // Paper Shaders mesh 渐变（@paper-design/shaders，确定性静态帧）：多色流动色场做玻璃折射源
        mesh,
        meshDistortion: 0.55,
        meshSwirl: 0.32,
        meshGrainMixer: 0.1,
        meshGrainOverlay: 0.04,
        meshFrame,
      },
    },
    glassLayer('glyph', glyph.d, glyph.stroke, glyph.glass),
  ],
})

export const PRESET_ICONS = {
  /** 玄枰 · 3D 中国象棋 — 王者之冠（赤金渐变） */
  'xiangqi-3d': makeIcon('#7F1D1D', '#F59E0B', 140, ['#7F1D1D', '#F59E0B', '#FDE68A', '#DC2626', '#78350F'], 0, {
    d: 'M3 9.931C3 7.111 3 6.016 3.838 5.751C4.676 5.486 5.306 6.382 6.927 8.689L8.2 10.5L9.999 6.074C10.825 4.041 11.192 3.137 12 3.137C12.808 3.137 13.175 4.041 14.001 6.074L15.8 10.5L17.073 8.689C18.694 6.382 19.324 5.486 20.162 5.751C21 6.016 21 7.111 21 9.931L21 14.03C21 15.256 21 16.033 20.517 16.517C20.033 17 19.256 17 18.03 17L5.97 17C4.744 17 3.967 17 3.483 16.517C3 16.033 3 15.256 3 14.03Z M3 21L21 21',
    stroke: '#FFF7E6',
    glass: { specular: 1, shadow: 0.36, translucency: 0.56, blur: 0.32, refraction: 0.38 },
  }),
  /** 五子棋 · 3D — 棋盘格（墨绿玻璃） */
  'gomoku-3d': makeIcon('#064E3B', '#34D399', 135, ['#064E3B', '#34D399', '#A7F3D0', '#0F766E', '#065F46'], 1600, {
    d: 'M3 10.2C3 7.228 3 5.343 4.172 4.172C5.343 3 7.228 3 10.2 3L13.8 3C16.772 3 18.657 3 19.828 4.172C21 5.343 21 7.228 21 10.2L21 13.8C21 16.772 21 18.657 19.828 19.828C18.657 21 16.772 21 13.8 21L10.2 21C7.228 21 5.343 21 4.172 19.828C3 18.657 3 16.772 3 13.8Z M9 4L9 20 M15 4L15 20 M4 9L20 9 M4 15L20 15',
    stroke: '#ECFDF5',
    glass: { specular: 1, shadow: 0.34, translucency: 0.54, blur: 0.3, refraction: 0.36 },
  }),
  /** 斗地主 · 3D — 黑桃（靛紫玻璃） */
  'doudizhu-3d': makeIcon('#3730A3', '#8B5CF6', 130, ['#3730A3', '#8B5CF6', '#C4B5FD', '#4C1D95', '#EC4899'], 3200, {
    d: 'M12 21.7L4.709 17.108A5.8 5.8 0 1 1 12 8.2A5.8 5.8 0 1 1 19.291 17.108Z M12 15.8L12 22',
    stroke: '#F5F3FF',
    glass: { specular: 1, shadow: 0.36, translucency: 0.58, blur: 0.34, refraction: 0.38 },
  }),
  /** 掼蛋 · 3D — 叠层牌面（玫红玻璃） */
  'guandan-3d': makeIcon('#831843', '#FB7185', 145, ['#831843', '#FB7185', '#FECDD3', '#BE123C', '#881337'], 900, {
    d: 'M3 17.04L12 20.82L21 17.04 M3 12.44L12 16.22L21 12.44 M6.265 9.211C4.308 8.389 3.423 8.018 3.423 7.22C3.423 6.422 4.308 6.051 6.265 5.229L10.954 3.259C11.386 3.078 11.698 2.947 12 2.947C12.302 2.947 12.614 3.078 13.046 3.259L17.735 5.229C19.692 6.051 20.577 6.422 20.577 7.22C20.577 8.018 19.692 8.389 17.735 9.211L13.046 11.181C12.614 11.362 12.302 11.493 12 11.493C11.698 11.493 11.386 11.362 10.954 11.181Z',
    stroke: '#FFF1F2',
    glass: { specular: 1, shadow: 0.36, translucency: 0.56, blur: 0.31, refraction: 0.37 },
  }),
  /** 摇骰子 · 3D — 骰子（天蓝玻璃） */
  'dice-3d': makeIcon('#075985', '#38BDF8', 135, ['#075985', '#38BDF8', '#BAE6FD', '#0369A1', '#1E3A8A'], 2400, {
    d: 'M3 10.2C3 7.228 3 5.343 4.172 4.172C5.343 3 7.228 3 10.2 3L13.8 3C16.772 3 18.657 3 19.828 4.172C21 5.343 21 7.228 21 10.2L21 13.8C21 16.772 21 18.657 19.828 19.828C18.657 21 16.772 21 13.8 21L10.2 21C7.228 21 5.343 21 4.172 19.828C3 18.657 3 16.772 3 13.8Z M6.24 8A1.76 1.76 0 1 1 9.76 8A1.76 1.76 0 1 1 6.24 8Z M14.24 8A1.76 1.76 0 1 1 17.76 8A1.76 1.76 0 1 1 14.24 8Z M10.24 12A1.76 1.76 0 1 1 13.76 12A1.76 1.76 0 1 1 10.24 12Z M6.24 16A1.76 1.76 0 1 1 9.76 16A1.76 1.76 0 1 1 6.24 16Z M14.24 16A1.76 1.76 0 1 1 17.76 16A1.76 1.76 0 1 1 14.24 16Z',
    stroke: '#F0F9FF',
    glass: { specular: 1, shadow: 0.34, translucency: 0.55, blur: 0.3, refraction: 0.37 },
  }),
  /** 加法练习 · 3D — 计算器（橙黄玻璃） */
  'math-3d': makeIcon('#9A3412', '#FBBF24', 140, ['#9A3412', '#FBBF24', '#FEF3C7', '#EA580C', '#7C2D12'], 4000, {
    d: 'M4 7.85C4 5.435 4 3.904 4.952 2.952C5.904 2 7.435 2 9.85 2L14.15 2C16.565 2 18.096 2 19.048 2.952C20 3.904 20 5.435 20 7.85L20 16.15C20 18.565 20 20.096 19.048 21.048C18.096 22 16.565 22 14.15 22L9.85 22C7.435 22 5.904 22 4.952 21.048C4 20.096 4 18.565 4 16.15Z M8 7L16 7 M7 13A1 1 0 1 1 9 13A1 1 0 1 1 7 13Z M11 13A1 1 0 1 1 13 13A1 1 0 1 1 11 13Z M15 13A1 1 0 1 1 17 13A1 1 0 1 1 15 13Z M7 17A1 1 0 1 1 9 17A1 1 0 1 1 7 17Z M11 17A1 1 0 1 1 13 17A1 1 0 1 1 11 17Z M15 17A1 1 0 1 1 17 17A1 1 0 1 1 15 17Z',
    stroke: '#FFFBEB',
    glass: { specular: 1, shadow: 0.34, translucency: 0.55, blur: 0.29, refraction: 0.36 },
  }),
} as const satisfies Record<string, MiniAppIcon>

/** 取预设图标（未知预设名返回 undefined） */
export const presetIcon = (presetId: string): MiniAppIcon | undefined => {
  return (PRESET_ICONS as Record<string, MiniAppIcon | undefined>)[presetId]
}
