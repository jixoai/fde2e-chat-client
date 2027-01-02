/**
 * 液态玻璃材质预设（`IconGlass` 0..1 参数，由 `iconGen/lc/render.ts` 映射到 Liquid Composer 材质表）。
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

/** 五个材质滑块都取默认值的强类型（设计器滑杆表需要非 undefined） */
export type GlassValues = Required<Pick<IconGlass, 'specular' | 'shadow' | 'translucency' | 'blur' | 'refraction'>>

/** 背部玻璃板（厚玻璃：高透 + 磨砂 + 强折射） */
export const GLASS_BACK: GlassValues = { specular: 1, shadow: 0.42, translucency: 0.62, blur: 0.45, refraction: 0.5 }
/** 前景玻璃（crisp：薄倒角 + 弱折射 + 低透） */
export const GLASS_FRONT: GlassValues = { specular: 1, shadow: 0.28, translucency: 0.08, blur: 0.06, refraction: 0.3 }
/** 单层字形（介于两者之间） */
export const GLASS_SINGLE: GlassValues = { specular: 1, shadow: 0.32, translucency: 0.34, blur: 0.18, refraction: 0.34 }
