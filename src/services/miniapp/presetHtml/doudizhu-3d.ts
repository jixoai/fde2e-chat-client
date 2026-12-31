/**
 * 内置预设「doudizhu-3d」单文件 HTML（asset/source 字符串）。
 * 仅通过 `presets.ts` 的 `loadPresetHtml('doudizhu-3d')` 动态 import 按需加载为独立 chunk，不进入主 bundle。
 */
import html from '../../../assets/miniapps/doudizhu-3d.html'

export const presetHtml = html
