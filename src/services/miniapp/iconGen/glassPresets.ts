/**
 * 液态玻璃材质预设（`IconGlass` 0..1 参数，由 `iconGen/lc/render.ts` 映射到 Liquid Composer 材质表）。
 *
 * 透明由 `density`（玻璃本体内容 alpha）承担，而不是 `layer.opacity`：后者会把边缘高光/投影
 * 一起压暗（VCM 高光在纯白上已经到顶），这正是「半透明白涂层」观感的来源。
 *
 * 三档：
 * - `GLASS_BACK`：背部玻璃板——更厚、更磨砂、更透，让层叠关系可读（kubai duotone layer0）；
 * - `GLASS_FRONT`：前景玻璃——crisp 白玻璃，薄倒角 + 弱折射（主字形 / duotone layer1+）；
 * - `GLASS_SINGLE`：单层字形——中等厚度玻璃（默认图标、单 path 图标、`miniapp_generate_icon` 兜底）。
 *
 * 参考视觉基准：Liquid Composer 自身 icon（白卡 + 软倒角 + 下缘内阴影），
 * 参数经 1024 渲染对照选取（见 scripts/icongen-preview.mjs 输出与 MINIAPP.md）。
 */
import type { IconGlass } from './types.js'

/** 材质参数全取值的强类型（设计器滑杆表需要非 undefined；density 由玻璃管线消费） */
export type GlassValues = Required<
  Pick<IconGlass, 'specular' | 'shadow' | 'translucency' | 'blur' | 'refraction' | 'density'>
>

/** 背部玻璃板（厚玻璃：本体 50% 白 + 强折射 + 磨砂，背景在体内被明显弯曲） */
export const GLASS_BACK: GlassValues = { specular: 1, shadow: 0.45, translucency: 0.45, blur: 0.3, refraction: 0.72, density: 0.5 }
/** 前景玻璃（crisp：本体 38% 白 + 中等折射，边缘倒角清晰） */
export const GLASS_FRONT: GlassValues = { specular: 1, shadow: 0.3, translucency: 0.35, blur: 0.12, refraction: 0.6, density: 0.38 }
/** 单层字形（介于两者之间：44% 白） */
export const GLASS_SINGLE: GlassValues = { specular: 1, shadow: 0.34, translucency: 0.4, blur: 0.16, refraction: 0.66, density: 0.44 }
