/**
 * 内置预设「mbti」单文件 HTML（asset/source 字符串）。
 * 仅通过 `presets.ts` 的 `loadPresetHtml('mbti')` 动态 import 按需加载为独立 chunk，不进入主 bundle。
 */
import html from '../../../assets/miniapps/mbti.html'

export const presetHtml = html
