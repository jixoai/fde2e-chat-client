/**
 * 订单数据（买家输入 / 发货内容）结构化纯函数模型（无 React/DOM 依赖，Node 可直接导入测试）。
 *
 * - 展示侧 `parseOrderDataView`：任意数据 → 视图节点树（标量行 / 列表 / 嵌套对象），含 schema 标签映射；
 * - 发货编辑侧：顶层标量键为可视化可编辑行，嵌套对象/数组/null 保留在 extras 中有序往返；
 * - 编辑器状态机与 schemaModel 同款：默认 visual；JSON 模式完整 payload，非法 JSON 留在 JSON 模式、
 *   保留文本、可读错误、阻止发货；
 * - 默认发货 payload 语义保持既有三分支（数值对 / 已解密对象 / 已交付）。
 */
import { readNumericPair, type SchemaField } from './tradeFormat.js'

export type OrderDataValueType = 'string' | 'number' | 'boolean' | 'null'

export type OrderDataViewNode =
  | {
      kind: 'scalar'
      key?: string
      label: string
      value: string
      valueType: OrderDataValueType
    }
  | { kind: 'list'; key?: string; label: string; items: OrderDataViewNode[]; count: number }
  | { kind: 'object'; key?: string; label: string; children: OrderDataViewNode[]; count: number }

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** 已知键 → 中文标签（schema 未定义该键时使用；键名原样保留在 data-data-key 上） */
const KNOWN_LABELS: Record<string, string> = {
  result: '交付结果',
  wish: '许愿留言',
  play: '玩法',
  model: '模型',
  picks: '选号',
  display: '展示',
  summary: '摘要',
  generatedAt: '生成时间',
  a: '数字 A',
  b: '数字 B',
}

export const labelForKey = (key: string): string =>
  Object.prototype.hasOwnProperty.call(KNOWN_LABELS, key) ? KNOWN_LABELS[key] : key

/** 构建 schema name → label 映射（仅合法字段） */
export const schemaLabelMap = (
  fields: readonly SchemaField[] | null | undefined
): Map<string, string> => {
  const map = new Map<string, string>()
  for (const field of fields ?? []) {
    if (field.name && field.label) {
      map.set(field.name, field.label)
    }
  }
  return map
}

/**
 * 任意数据 → 视图节点树。
 * - 对象：children 按原键序（标签优先 schema 标签，其次已知标签，否则键名）；
 * - 数组：items（标量项直接展示；对象/数组项递归嵌套）；
 * - null/undefined → 占位符「—」；数值/布尔转可读文本。
 */
const MAX_VIEW_DEPTH = 32

export const parseOrderDataView = (
  data: unknown,
  schemaFields: readonly SchemaField[] | null | undefined = null,
  key?: string
): OrderDataViewNode => {
  const labelMap = schemaLabelMap(schemaFields)
  const labelFor = (k: string): string => labelMap.get(k) ?? labelForKey(k)
  const seen = new WeakSet<object>()
  const build = (value: unknown, nodeKey?: string, depth = 0): OrderDataViewNode => {
    const label = nodeKey !== undefined ? labelFor(nodeKey) : ''
    if (depth > MAX_VIEW_DEPTH || (typeof value === 'object' && value !== null && seen.has(value))) {
      return {
        kind: 'scalar',
        ...(nodeKey !== undefined ? { key: nodeKey } : {}),
        label,
        value: depth > MAX_VIEW_DEPTH ? '（层级过深）' : '（循环引用）',
        valueType: 'string',
      }
    }
    if (typeof value === 'object' && value !== null) {
      seen.add(value)
    }
    if (Array.isArray(value)) {
      return {
        kind: 'list',
        ...(nodeKey !== undefined ? { key: nodeKey } : {}),
        label,
        items: value.map((item) => build(item, undefined, depth + 1)),
        count: value.length,
      }
    }
    if (isRecord(value)) {
      // result 主结果优先成卡片行（其余键保持原键序）
      const rawKeys = Object.keys(value)
      const orderedKeys = rawKeys.includes('result')
        ? ['result', ...rawKeys.filter((k) => k !== 'result')]
        : rawKeys
      const children = orderedKeys.map((childKey) => build(value[childKey], childKey, depth + 1))
      return {
        kind: 'object',
        ...(nodeKey !== undefined ? { key: nodeKey } : {}),
        label,
        children,
        count: children.length,
      }
    }
    if (value === null || value === undefined) {
      return {
        kind: 'scalar',
        ...(nodeKey !== undefined ? { key: nodeKey } : {}),
        label,
        value: '—',
        valueType: 'null',
      }
    }
    if (typeof value === 'number') {
      return {
        kind: 'scalar',
        ...(nodeKey !== undefined ? { key: nodeKey } : {}),
        label,
        value: Number.isFinite(value) ? String(value) : '—',
        valueType: 'number',
      }
    }
    if (typeof value === 'boolean') {
      return {
        kind: 'scalar',
        ...(nodeKey !== undefined ? { key: nodeKey } : {}),
        label,
        value: value ? '是' : '否',
        valueType: 'boolean',
      }
    }
    return {
      kind: 'scalar',
      ...(nodeKey !== undefined ? { key: nodeKey } : {}),
      label,
      value: typeof value === 'string' ? value : String(value),
      valueType: 'string',
    }
  }
  return build(data, key)
}

/** 只读结构化摘要（给嵌套值/数组展示用；不返回 JSON 字面量）。递归深度上限防止恶意深层 JSON 爆栈。 */
export const describeDeliverValue = (value: unknown, depth = 0): string => {
  if (depth > 8) {
    return '…'
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return '空列表'
    }
    const preview = value
      .slice(0, 6)
      .map((item) =>
        typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean'
          ? String(item)
          : describeDeliverValue(item, depth + 1)
      )
      .join('、')
    return value.length > 6 ? `共 ${value.length} 项：${preview} 等` : `共 ${value.length} 项：${preview}`
  }
  if (isRecord(value)) {
    const keys = Object.keys(value)
    if (keys.length === 0) {
      return '空对象'
    }
    const preview = keys.slice(0, 6).join('、')
    return keys.length > 6 ? `含 ${keys.length} 个字段：${preview} 等` : `含 ${keys.length} 个字段：${preview}`
  }
  if (value === null || value === undefined) {
    return '空值'
  }
  return String(value)
}

export type DeliverEditorFieldType = 'string' | 'number' | 'boolean'

export type DeliverEditorField = {
  key: string
  /** schema 标签（仅展示） */
  label?: string
  type: DeliverEditorFieldType
  value: string
}

export type DeliverEditorModel = {
  fields: DeliverEditorField[]
  extras: Record<string, unknown>
  /** 顶层键原始顺序（fields 与 extras 混合；合并回 payload 时保持原序） */
  order: string[]
}

const scalarTypeOf = (value: unknown): DeliverEditorFieldType | null => {
  if (typeof value === 'number') {
    return 'number'
  }
  if (typeof value === 'boolean') {
    return 'boolean'
  }
  if (typeof value === 'string') {
    return 'string'
  }
  return null
}

/**
 * 对象（或任意值）→ 可视化字段模型：
 * - 顶层标量（string/number/boolean）成为可编辑行（保留原键序）；
 * - 嵌套对象/数组/null 保留在 extras 中并保留原始键序；
 * - 非对象输入 → 单行 result（字符串化或「已交付」）。
 */
export const parseDeliverFields = (
  payload: unknown,
  schemaFields: readonly SchemaField[] | null | undefined = null
): DeliverEditorModel => {
  const labelMap = schemaLabelMap(schemaFields)
  if (!isRecord(payload)) {
    const text =
      payload === null || payload === undefined
        ? ''
        : typeof payload === 'string'
          ? payload
          : String(payload)
    return {
      fields: [
        {
          key: 'result',
          label: labelMap.get('result') ?? labelForKey('result'),
          type: 'string',
          value: text || '已交付',
        },
      ],
      extras: {},
      order: ['result'],
    }
  }
  const fields: DeliverEditorField[] = []
  const extras: Record<string, unknown> = {}
  // 用 defineProperty 写自有键：JSON.parse('{"__proto__": {...}}') 的结果键需作为普通数据保留，不污染原型
  const setExtra = (key: string, value: unknown): void => {
    Object.defineProperty(extras, key, { value, enumerable: true, writable: true, configurable: true })
  }
  const order: string[] = []
  for (const key of Object.keys(payload)) {
    order.push(key)
    const value = payload[key]
    const type = scalarTypeOf(value)
    if (type !== null) {
      const label = labelMap.get(key) ?? labelForKey(key)
      fields.push({
        key,
        label,
        type,
        value:
          type === 'number'
            ? Number.isFinite(value as number)
              ? String(value)
              : ''
            : type === 'boolean'
              ? value
                ? 'true'
                : 'false'
              : String(value),
      })
    } else if (value !== undefined) {
      setExtra(key, value)
    }
  }
  return { fields, extras, order }
}

export type DeliverFieldErrorKey = 'key' | 'value'

export type DeliverFieldError = {
  index: number
  key: DeliverFieldErrorKey
  message: string
}

export type DeliverValidationResult = { ok: boolean; errors: DeliverFieldError[] }

/** 行级校验：键非空、不重复（且不与结构化内容键冲突）；number 行须为有限数字；boolean 行须为 true/false */
export const validateDeliverFields = (
  fields: readonly DeliverEditorField[],
  extras: Record<string, unknown> = {}
): DeliverValidationResult => {
  const errors: DeliverFieldError[] = []
  const seen = new Map<string, number>()
  const extraKeys = new Set(Object.keys(extras))
  fields.forEach((field, index) => {
    const key = field.key.trim()
    if (!key) {
      errors.push({ index, key: 'key', message: '请填写字段名称' })
    } else if (field.key !== key) {
      errors.push({ index, key: 'key', message: '字段名称首尾不能有空白' })
    } else if (seen.has(key)) {
      errors.push({ index, key: 'key', message: `字段名称「${key}」重复` })
    } else if (extraKeys.has(key)) {
      errors.push({ index, key: 'key', message: `字段名称「${key}」与结构化内容重复` })
    } else {
      seen.set(key, index)
    }
    if (field.type === 'number') {
      const raw = field.value.trim()
      if (!raw) {
        errors.push({ index, key: 'value', message: '请填写数值' })
      } else if (!Number.isFinite(Number(raw))) {
        errors.push({ index, key: 'value', message: '需为数字' })
      }
    } else if (field.type === 'boolean') {
      const raw = field.value.trim()
      if (raw !== 'true' && raw !== 'false') {
        errors.push({ index, key: 'value', message: '布尔值只能为 true/false' })
      }
    }
  })
  return { ok: errors.length === 0, errors }
}

export const firstDeliverError = (validation: DeliverValidationResult): string | null => {
  const first = validation.errors[0]
  if (!first) {
    return null
  }
  return `第 ${first.index + 1} 个字段：${first.message}`
}

/**
 * 可视化字段模型 → payload 对象：
 * - 按原始键序（order）输出 extras 与原字段；新增/改名字段随后按行序追加；
 * - number 行无法解析时保留原始字符串（best-effort，供切 JSON 时继续编辑，不静默丢数据）；
 * - boolean 行只有 'true'/'false' 转布尔，其余保留字符串（提交前会经 validateDeliverFields 拦截）。
 */
export const deliverFieldsToPayload = (model: DeliverEditorModel): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  // 防原型污染：可视化行键名可为 `__proto__`/`constructor` 等；普通赋值 `out['__proto__'] = x`
  // 会改写原型而不是产出自有键（JSON.stringify 丢键）。用 defineProperty 写成自有的可枚举属性。
  const setOwn = (obj: Record<string, unknown>, key: string, value: unknown): void => {
    Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true })
  }
  const emitted = new Set<string>()
  const convert = (field: DeliverEditorField): unknown => {
    if (field.type === 'number') {
      const raw = field.value.trim()
      if (raw !== '' && Number.isFinite(Number(raw))) {
        return Number(raw)
      }
      return field.value
    }
    if (field.type === 'boolean') {
      const raw = field.value.trim()
      if (raw === 'true') {
        return true
      }
      if (raw === 'false') {
        return false
      }
      return field.value
    }
    return field.value
  }
  const byKey = new Map<string, DeliverEditorField>()
  for (const field of model.fields) {
    const key = field.key.trim()
    if (key && !byKey.has(key)) {
      byKey.set(key, field)
    }
  }
  const extrasKeys = new Set(Object.keys(model.extras))
  for (const key of model.order) {
    if (extrasKeys.has(key)) {
      setOwn(out, key, model.extras[key])
      emitted.add(key)
    } else if (byKey.has(key) && !emitted.has(key)) {
      const field = byKey.get(key)
      if (field) {
        setOwn(out, key, convert(field))
        emitted.add(key)
      }
    }
  }
  // extras 中未出现在 order 的键（兜底保留）
  for (const key of Object.keys(model.extras)) {
    if (!emitted.has(key)) {
      setOwn(out, key, model.extras[key])
      emitted.add(key)
    }
  }
  // 新增/改名的字段行按行序追加
  for (const field of model.fields) {
    const key = field.key.trim()
    if (key && !emitted.has(key)) {
      setOwn(out, key, convert(field))
      emitted.add(key)
    }
  }
  return out
}

export type DeliverEditorMode = 'visual' | 'json'

export type DeliverEditorState = {
  mode: DeliverEditorMode
  fields: DeliverEditorField[]
  extras: Record<string, unknown>
  order: string[]
  jsonText: string
  /** 结构/JSON 级错误文案（行级错误由 validateDeliverFields 提供） */
  error: string | null
  /**
   * 切 JSON 时非法数字/布尔行的原类型提示（键 → 类型）。
   * 序列化 best-effort 会把非法数字写成字符串；切回可视化时按提示还原类型，
   * 避免「非法数字 → 切 JSON → 切回」静默降级为文本并可提交。
   */
  typeHints: Record<string, DeliverEditorFieldType>
}

const JSON_PARSE_ERROR = '不是合法的 JSON，请检查括号、引号与逗号'
const JSON_OBJECT_ERROR = '发货内容需为 JSON 对象（以 { 开头）'

const parseDeliverJson = (
  text: string
): { ok: true; payload: Record<string, unknown> } | { ok: false; error: string } => {
  const trimmed = text.trim()
  if (!trimmed) {
    return { ok: false, error: '请填写发货内容（JSON 对象）' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { ok: false, error: JSON_PARSE_ERROR }
  }
  if (!isRecord(parsed)) {
    return { ok: false, error: JSON_OBJECT_ERROR }
  }
  return { ok: true, payload: parsed }
}

/**
 * 默认发货内容（保持既有语义）：
 * - 数值对输入 → `{ result: a + b, a, b }`；
 * - 其它已解密对象 → `{ result: decrypted }`；
 * - 无输入/非对象 → `{ result: '已交付' }`。
 */
export const defaultDeliverPayload = (decrypted: unknown): Record<string, unknown> => {
  const pair = decrypted ? readNumericPair(decrypted) : null
  if (pair) {
    return { result: pair.sum, a: pair.a, b: pair.b }
  }
  if (decrypted !== null && typeof decrypted === 'object' && decrypted !== undefined) {
    return { result: decrypted }
  }
  return { result: '已交付' }
}

export const createDeliverEditorState = (
  payload: unknown = { result: '已交付' },
  schemaFields: readonly SchemaField[] | null | undefined = null
): DeliverEditorState => {
  const model = parseDeliverFields(payload, schemaFields)
  return {
    mode: 'visual',
    fields: model.fields,
    extras: model.extras,
    order: model.order,
    jsonText: '',
    error: null,
    typeHints: {},
  }
}

export const setDeliverFields = (
  state: DeliverEditorState,
  fields: DeliverEditorField[]
): DeliverEditorState => ({ ...state, fields, error: null })

export const patchDeliverField = (
  state: DeliverEditorState,
  index: number,
  patch: Partial<DeliverEditorField>
): DeliverEditorState => {
  const next = state.fields.map((field, i) => {
    if (i !== index) {
      return field
    }
    const merged = { ...field, ...patch }
    // 切到布尔类型时规范化值，避免留一个必然非法的文本
    if (patch.type === 'boolean' && patch.value === undefined) {
      const raw = merged.value.trim()
      merged.value = raw === 'true' ? 'true' : 'false'
    }
    return merged
  })
  return { ...state, fields: next, error: null }
}

export const addDeliverField = (
  state: DeliverEditorState,
  schemaLabel?: string
): DeliverEditorState => ({
  ...state,
  fields: [
    ...state.fields,
    {
      key: '',
      ...(schemaLabel ? { label: schemaLabel } : {}),
      type: 'string',
      value: '',
    },
  ],
  error: null,
})

export const removeDeliverField = (state: DeliverEditorState, index: number): DeliverEditorState => ({
  ...state,
  fields: state.fields.filter((_, i) => i !== index),
  error: null,
})

/**
 * 切到 JSON 模式：序列化当前可视化模型（含 extras 原序；非法数字保留字符串不丢信息）。
 * 校验错误不阻止切换（用户可去 JSON 里修）；非法数字/布尔行记录 typeHints，切回可视化时还原类型。
 */
export const switchDeliverToJson = (state: DeliverEditorState): DeliverEditorState => {
  if (state.mode === 'json') {
    return state
  }
  const typeHints: Record<string, DeliverEditorFieldType> = { ...state.typeHints }
  for (const error of validateDeliverFields(state.fields, state.extras).errors) {
    if (error.key !== 'value') {
      continue
    }
    const field = state.fields[error.index]
    const key = field?.key.trim()
    if (field && key && (field.type === 'number' || field.type === 'boolean')) {
      typeHints[key] = field.type
    }
  }
  const payload = deliverFieldsToPayload({
    fields: state.fields,
    extras: state.extras,
    order: state.order,
  })
  let jsonText = '{}'
  try {
    jsonText = JSON.stringify(payload, null, 2) ?? '{}'
  } catch {
    return { ...state, error: '发货内容无法序列化为 JSON（可能包含循环引用）' }
  }
  return {
    ...state,
    mode: 'json',
    jsonText,
    error: null,
    typeHints,
  }
}

/** 切回可视化：解析 JSON；非法 JSON/非对象保留文本并留在 JSON 模式，错误可读 */
export const switchDeliverToVisual = (
  state: DeliverEditorState,
  schemaFields: readonly SchemaField[] | null | undefined = null
): DeliverEditorState => {
  if (state.mode === 'visual') {
    return state
  }
  const parsed = parseDeliverJson(state.jsonText)
  if (!parsed.ok) {
    return { ...state, error: parsed.error }
  }
  const model = parseDeliverFields(parsed.payload, schemaFields)
  const fields = model.fields.map((field) => {
    const hint = state.typeHints[field.key]
    if (hint && hint !== field.type && field.type === 'string') {
      return { ...field, type: hint }
    }
    return field
  })
  return {
    ...state,
    mode: 'visual',
    fields,
    extras: model.extras,
    order: model.order,
    error: null,
    typeHints: {},
  }
}

/** JSON 文本变化：保留文本；即时解析错误写入 error（不切模式） */
export const setDeliverJsonText = (state: DeliverEditorState, jsonText: string): DeliverEditorState => {
  const parsed = parseDeliverJson(jsonText)
  return { ...state, jsonText, error: parsed.ok ? null : parsed.error }
}

export const toggleDeliverEditorMode = (
  state: DeliverEditorState,
  schemaFields: readonly SchemaField[] | null | undefined = null
): DeliverEditorState =>
  state.mode === 'visual'
    ? switchDeliverToJson(state)
    : switchDeliverToVisual(state, schemaFields)

/** 提交前校验（不绕过结构校验）：返回首个可读错误或 null */
export const validateDeliverEditorState = (state: DeliverEditorState): string | null => {
  if (state.mode === 'json') {
    const parsed = parseDeliverJson(state.jsonText)
    if (!parsed.ok) {
      return parsed.error
    }
    const model = parseDeliverFields(parsed.payload)
    return firstDeliverError(validateDeliverFields(model.fields, model.extras))
  }
  return firstDeliverError(validateDeliverFields(state.fields, state.extras))
}

export type DeliverSubmitResolution =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; error: string }

/** 提交解析：可视化（校验后转换）或 JSON（重新解析校验，非对象/非法 JSON 拒绝） */
export const resolveDeliverSubmit = (state: DeliverEditorState): DeliverSubmitResolution => {
  if (state.mode === 'json') {
    const parsed = parseDeliverJson(state.jsonText)
    if (!parsed.ok) {
      return { ok: false, error: parsed.error }
    }
    const payload = parsed.payload
    const model = parseDeliverFields(payload)
    const validation = validateDeliverFields(model.fields, model.extras)
    if (!validation.ok) {
      return { ok: false, error: firstDeliverError(validation) ?? '发货内容不合法' }
    }
    return { ok: true, payload }
  }
  const validation = validateDeliverFields(state.fields, state.extras)
  if (!validation.ok) {
    return { ok: false, error: firstDeliverError(validation) ?? '发货内容不合法' }
  }
  return {
    ok: true,
    payload: deliverFieldsToPayload({
      fields: state.fields,
      extras: state.extras,
      order: state.order,
    }),
  }
}

/** 供编辑器渲染行级错误：index → { key?, value? } */
export const deliverFieldErrors = (
  fields: readonly DeliverEditorField[],
  extras: Record<string, unknown>
): Map<number, { key?: string; value?: string }> => {
  const map = new Map<number, { key?: string; value?: string }>()
  for (const error of validateDeliverFields(fields, extras).errors) {
    const current = map.get(error.index) ?? {}
    current[error.key] = error.message
    map.set(error.index, current)
  }
  return map
}
