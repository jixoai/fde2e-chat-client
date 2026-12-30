/**
 * 内置 HTML 小程序预设（单文件、经 asset/source 以字符串导入）。
 *
 * 预设与用户导入走同一条 `importMiniAppFromText` 校验/注入/存储路径：
 * 同一内容哈希得到同一 id，已存在则复用记录并保留原有 meta（标题/语义动作）。
 */
import diceHtml from '../../assets/miniapps/dice-3d.html'
import doudizhuHtml from '../../assets/miniapps/doudizhu-3d.html'
import gomokuHtml from '../../assets/miniapps/gomoku-3d.html'
import guandanHtml from '../../assets/miniapps/guandan-3d.html'
import mathHtml from '../../assets/miniapps/math-3d.html'
import xiangqiHtml from '../../assets/miniapps/xiangqi-3d.html'

export type MiniAppPreset = {
  /** 稳定预设标识（非存储 id；存储 id 由内容哈希推导） */
  id: string
  name: string
  description: string
  /** 页面声明的语义动作数量（用于列表展示） */
  actionCount: number
  html: string
}

export const MINI_APP_PRESETS: readonly MiniAppPreset[] = [
  {
    id: 'xiangqi-3d',
    name: '玄枰 · 3D 中国象棋',
    description: '3D 中国象棋：人类与智能体（AI）对弈，支持工具化走棋、演算提示、悔棋、求和、认输、残局与视角翻转。',
    actionCount: 9,
    html: xiangqiHtml,
  },
  {
    id: 'gomoku-3d',
    name: '五子棋 · 3D',
    description: '3D 五子棋：双人或与机器人/智能体（AI）对弈，支持工具化落子、演算提示、悔棋、认输、求和与棋力设置。',
    actionCount: 9,
    html: gomokuHtml,
  },
  {
    id: 'doudizhu-3d',
    name: '斗地主 · 3D',
    description: '3D 斗地主：叫分、出牌、过牌、演算与提示，可与机器人或智能体（AI）同桌对局。',
    actionCount: 6,
    html: doudizhuHtml,
  },
  {
    id: 'guandan-3d',
    name: '掼蛋 · 3D',
    description: '3D 掼蛋：进贡、还贡、出牌、过牌与演算提示，支持机器人与智能体（AI）对手。',
    actionCount: 8,
    html: guandanHtml,
  },
  {
    id: 'dice-3d',
    name: '摇骰子 · 3D',
    description: '3D 骰子：1–6 颗骰子投掷、数量设置与历史记录。',
    actionCount: 4,
    html: diceHtml,
  },
  {
    id: 'math-3d',
    name: '加法练习 · 3D',
    description: '3D 加法练习：练习与口算挑战模式，自动统计正确率。',
    actionCount: 5,
    html: mathHtml,
  },
]

export const findMiniAppPreset = (id: string): MiniAppPreset | undefined =>
  MINI_APP_PRESETS.find((preset) => preset.id === id)
