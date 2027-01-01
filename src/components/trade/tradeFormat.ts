/**
 * 交易 UI 展示辅助：状态/来源中文标签、时间格式化、商品 inputSchema 解析、
 * 订单输入/交付结果的人话摘要。所有金额统一按整数积分展示（文案「积分」）。
 */
import type {
  TradeIntentKind,
  TradeIntentStatus,
  TradeOrderDTO,
  TradeOrderStatus,
  TradeProductDTO,
} from '../../services/trade/store.js'

export const formatPoints = (amount: number): string => `${amount} 积分`

export const formatTime = (value?: string | null): string => {
  if (!value) {
    return '—'
  }
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return value
  }
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export const intentKindLabel = (kind: TradeIntentKind): string => (kind === 'payment' ? '支付订单' : '转账')

export const intentStatusLabel = (status: TradeIntentStatus): string => {
  switch (status) {
    case 'pending':
      return '待确认'
    case 'completed':
      return '已完成'
    case 'cancelled':
      return '已取消'
    case 'expired':
      return '已过期'
    default:
      return status
  }
}

export const orderStatusLabel = (status: TradeOrderStatus): string => {
  switch (status) {
    case 'pending_payment':
      return '待支付'
    case 'paid':
      return '已支付'
    case 'delivered':
      return '已交付'
    case 'completed':
      return '已完成'
    case 'cancelled':
      return '已取消'
    default:
      return status
  }
}

export const ledgerReasonLabel = (reason: string): string => {
  switch (reason) {
    case 'transfer':
      return '转账'
    case 'payment':
      return '支付'
    default:
      return reason || '积分变动'
  }
}

export const confirmSourceLabel = (source?: 'tool' | 'ui' | 'miniapp'): string => {
  switch (source) {
    case 'tool':
      return 'AI 工具'
    case 'miniapp':
      return '小程序'
    case 'ui':
    default:
      return '面板'
  }
}

export type SchemaField = {
  name: string
  label: string
  type: 'number' | 'string'
  /** 缺省 true（兼容旧 `{name,label,type}`） */
  required: boolean
  defaultValue?: string
  description?: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** 解析商品 inputSchema：支持 `{fields:[{name,label,type,required?,defaultValue?,description?}]}`；其他形态返回 null */
export const parseInputSchema = (schema: unknown): SchemaField[] | null => {
  if (!isRecord(schema)) {
    return null
  }
  const fields = schema.fields
  if (!Array.isArray(fields)) {
    return null
  }
  const parsed: SchemaField[] = []
  for (const raw of fields) {
    if (!isRecord(raw)) {
      continue
    }
    const name = typeof raw.name === 'string' ? raw.name.trim() : ''
    if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      continue
    }
    const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : name
    const type: SchemaField['type'] = raw.type === 'number' ? 'number' : 'string'
    const required = raw.required !== false
    const defaultValue =
      typeof raw.defaultValue === 'string' || typeof raw.defaultValue === 'number'
        ? String(raw.defaultValue)
        : undefined
    const description =
      typeof raw.description === 'string' && raw.description.trim() ? raw.description.trim() : undefined
    parsed.push({
      name,
      label,
      type,
      required,
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      ...(description !== undefined ? { description } : {}),
    })
  }
  return parsed.length > 0 ? parsed : null
}

export const describeInputSchema = (schema: unknown): string => {
  const fields = parseInputSchema(schema)
  if (fields) {
    return `输入：${fields.map((field) => `${field.label}（${field.type === 'number' ? '数字' : '文本'}）`).join('、')}`
  }
  if (isRecord(schema) && Object.keys(schema).length > 0) {
    return `输入字段：${Object.keys(schema).slice(0, 8).join('、')}`
  }
  return '无需填写输入'
}

export const productSellerLabel = (product: TradeProductDTO): string => {
  const display = product.sellerDisplayName || product.sellerUsername || '卖家'
  return `${display}（@${product.sellerUsername}）`
}

export type NumericPair = { a: number; b: number; sum: number }

/** 识别加法器输入：对象含数字 a、b */
export const readNumericPair = (data: unknown): NumericPair | null => {
  if (!isRecord(data)) {
    return null
  }
  const a = data.a
  const b = data.b
  if (typeof a === 'number' && Number.isFinite(a) && typeof b === 'number' && Number.isFinite(b)) {
    return { a, b, sum: a + b }
  }
  return null
}

export const formatJson = (data: unknown): string => {
  try {
    return JSON.stringify(data, null, 2) ?? String(data)
  } catch {
    return String(data)
  }
}

/** 订单输入/交付结果的人话摘要（含「结果：x」便于 E2E 断言） */
export const describeOrderData = (data: unknown): string => {
  if (isRecord(data) && data.result !== undefined) {
    const pair = readNumericPair(data)
    const resultText =
      typeof data.result === 'object' && data.result !== null
        ? JSON.stringify(data.result)
        : String(data.result)
    if (pair) {
      return `${resultText}（a=${pair.a}，b=${pair.b}，a+b=${pair.sum}）`
    }
    return resultText
  }
  const pair = readNumericPair(data)
  if (pair) {
    return `a=${pair.a}，b=${pair.b}，结果：${pair.sum}`
  }
  return formatJson(data)
}

export const orderCounterparty = (order: TradeOrderDTO, meId: string | null): string => {
  if (meId && order.buyerAccountId === meId) {
    return `卖家：${order.sellerDisplayName || order.sellerUsername}（@${order.sellerUsername}）`
  }
  return `买家：${order.buyerDisplayName || order.buyerUsername}（@${order.buyerUsername}）`
}
