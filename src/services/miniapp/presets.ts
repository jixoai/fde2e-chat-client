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
import tradeMarketHtml from '../../assets/miniapps/trade-market.html'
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
    id: 'trade-market',
    name: '交易市场',
    description: '交易市场：浏览商品（在线/离线约束）、购买下单、卖家上架商品、订阅订单事件、解密买家输入并发货、查看交付结果。',
    actionCount: 1,
    html: tradeMarketHtml,
  },
  {
    id: 'xiangqi-3d',
    name: '玄枰 · 3D 中国象棋',
    description: '3D 中国象棋：人类与智能体对弈，支持悔棋、求和、认输、残局与视角翻转。',
    actionCount: 8,
    html: xiangqiHtml,
  },
  {
    id: 'gomoku-3d',
    name: '五子棋 · 3D',
    description: '3D 五子棋：人机或双人对弈，支持悔棋、认输、求和与棋力设置。',
    actionCount: 8,
    html: gomokuHtml,
  },
  {
    id: 'doudizhu-3d',
    name: '斗地主 · 3D',
    description: '3D 斗地主：叫分、出牌、过牌与提示，可与智能体同桌对局。',
    actionCount: 5,
    html: doudizhuHtml,
  },
  {
    id: 'guandan-3d',
    name: '掼蛋 · 3D',
    description: '3D 掼蛋：进贡、还贡、出牌与过牌，支持 AI 对手与提示。',
    actionCount: 7,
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
