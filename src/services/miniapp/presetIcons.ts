/**
 * 内置 7 个预设小程序的图标（由液态玻璃图标生成器设计）。
 *
 * 主体分层来自 kubai duotone（`kubai-icons@0.38.0` MIT，每图标 2..7 个语义层）：
 * kubai 的淡色 tone 层（`back:true`，不保证是第 0 层）= 半透明玻璃板
 * （高 blur/refraction/translucency，透出 Paper mesh 背景），其余层 = 玻璃描边/点（crisp specular）；
 * 背景 = @paper-design/shaders mesh 渐变（7 色多色相，确定性静态帧）。
 * 注意：kubai 仅是参考素材库；AI 生成图标应优先自己写 SVG path/分层结构。
 * 视觉验证见 `scripts/icongen-preview.mjs`（输出 /private/tmp/icon-gen-preview/）。
 * `png` 由首次渲染（AppIcon / 导入）异步生成并写库缓存。
 */
import type { MiniAppIcon, IconLayer } from './iconGen/types.js'
import { KUBI_PRESET_LAYERS } from './iconGen/kubaiPresetLayers.js'
import { GLASS_BACK, GLASS_FRONT } from './iconGen/glassPresets.js'

const KUBI_VIEWBOX = '0 0 16 16'
type KubaiLayer = { id: string; mode: 'fill' | 'stroke'; strokeWidth?: number; back?: boolean; d: string }
const KUBI_LAYERS: Record<string, KubaiLayer[]> = KUBI_PRESET_LAYERS

const makeGlassLayer = (name: string, layer: KubaiLayer): IconLayer => {
  const stroke = layer.mode === 'stroke'
  const back = layer.back === true
  const base: IconLayer = {
    id: `${name}-${layer.id}`,
    kind: 'path',
    d: layer.d,
    viewBox: KUBI_VIEWBOX,
  }
  if (stroke) {
    base.stroke = '#FFFFFF'
    base.strokeWidth = layer.strokeWidth ?? 1.25
    base.opacity = 1
  } else {
    base.fill = '#FFFFFF'
    base.opacity = 1
  }
  base.glass = back ? GLASS_BACK : GLASS_FRONT
  return base
}

const makeIcon = (bgFill: NonNullable<IconLayer['fill']>, kubaiName: string): MiniAppIcon => {
  const layers: IconLayer[] = [{ id: 'bg', kind: 'background', fill: bgFill }]
  for (const layer of KUBI_LAYERS[kubaiName] ?? []) {
    layers.push(makeGlassLayer(kubaiName, layer))
  }
  return { generator: 'vitro-web', version: 1, appearance: 'default', layers }
}

export const PRESET_ICONS = {
  /** 玄枰 · 3D 中国象棋 — 王者之冠（赤金渐变）（kubai duotone: crown） */
  'xiangqi-3d': makeIcon({"from": "#7F1D1D", "to": "#F59E0B", "angle": 140, "mesh": ["#7F1D1D", "#F59E0B", "#FDE68A", "#7C2D12", "#B91C1C", "#BE185D", "#4C1D95"], "meshDistortion": 0.62, "meshSwirl": 0.42, "meshGrainMixer": 0.1, "meshGrainOverlay": 0.04, "meshFrame": 0}, 'crown'),
  /** 五子棋 · 3D — 棋盘格（墨绿玻璃）（kubai duotone: grid-3x3） */
  'gomoku-3d': makeIcon({"from": "#064E3B", "to": "#34D399", "angle": 135, "mesh": ["#064E3B", "#34D399", "#A7F3D0", "#065F46", "#0F766E", "#22D3EE", "#BEF264"], "meshDistortion": 0.62, "meshSwirl": 0.42, "meshGrainMixer": 0.1, "meshGrainOverlay": 0.04, "meshFrame": 1600}, 'grid-3x3'),
  /** 斗地主 · 3D — 牌堆（靛紫玻璃）（kubai duotone: playing-cards） */
  'doudizhu-3d': makeIcon({"from": "#3730A3", "to": "#8B5CF6", "angle": 130, "mesh": ["#3730A3", "#8B5CF6", "#C4B5FD", "#4C1D95", "#6366F1", "#EC4899", "#22D3EE"], "meshDistortion": 0.62, "meshSwirl": 0.42, "meshGrainMixer": 0.1, "meshGrainOverlay": 0.04, "meshFrame": 3200}, 'playing-cards'),
  /** 掼蛋 · 3D — 叠层牌面（玫红玻璃）（kubai duotone: layers） */
  'guandan-3d': makeIcon({"from": "#831843", "to": "#FB7185", "angle": 145, "mesh": ["#831843", "#FB7185", "#FECDD3", "#881337", "#BE123C", "#A78BFA", "#F59E0B"], "meshDistortion": 0.62, "meshSwirl": 0.42, "meshGrainMixer": 0.1, "meshGrainOverlay": 0.04, "meshFrame": 900}, 'layers'),
  /** 摇骰子 · 3D — 骰子（天蓝玻璃）（kubai duotone: dice） */
  'dice-3d': makeIcon({"from": "#075985", "to": "#38BDF8", "angle": 135, "mesh": ["#2DD4BF", "#38BDF8", "#075985", "#818CF8", "#BAE6FD", "#1E3A8A", "#0369A1"], "meshDistortion": 0.62, "meshSwirl": 0.42, "meshGrainMixer": 0.1, "meshGrainOverlay": 0.04, "meshFrame": 2400}, 'dice'),
  /** 加法练习 · 3D — 计算器（橙黄玻璃）（kubai duotone: calculator） */
  'math-3d': makeIcon({"from": "#9A3412", "to": "#FBBF24", "angle": 140, "mesh": ["#9A3412", "#FBBF24", "#FEF3C7", "#7C2D12", "#EA580C", "#F472B6", "#0EA5E9"], "meshDistortion": 0.62, "meshSwirl": 0.42, "meshGrainMixer": 0.1, "meshGrainOverlay": 0.04, "meshFrame": 4000}, 'calculator'),
  /** MBTI · 人格香水 — 香水瓶（靛紫玻璃）（kubai duotone: perfume） */
  'mbti': makeIcon({"from": "#312E81", "to": "#A78BFA", "angle": 135, "mesh": ["#312E81", "#A78BFA", "#DDD6FE", "#4C1D95", "#6366F1", "#C084FC", "#22D3EE"], "meshDistortion": 0.62, "meshSwirl": 0.42, "meshGrainMixer": 0.1, "meshGrainOverlay": 0.04, "meshFrame": 2800}, 'perfume'),
} as const satisfies Record<string, MiniAppIcon>

/** 取预设图标（未知预设名返回 undefined） */
export const presetIcon = (presetId: string): MiniAppIcon | undefined => {
  return (PRESET_ICONS as Record<string, MiniAppIcon | undefined>)[presetId]
}
