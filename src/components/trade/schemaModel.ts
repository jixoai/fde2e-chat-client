/**
 * 商品 inputSchema 结构化字段模型（纯函数；无 React/DOM 依赖，Node 可直接导入测试）。
 *
 * - 输入字段约定 `{ fields: [{ name, label, type: 'number' | 'string', required?, defaultValue?, description? }] }`；
 * - 未知顶层键（如 `$schema`、`title`）与字段级未知键往返保留（`extras` / `field.extra`）；
 * - 旧 `{ fields: [{ name, label, type }] }` 兼容：`required` 缺省 true、`defaultValue`/`description` 为空；
 * - 可视化 ↔ JSON 双向：`fieldsToSchema` / `schemaToJsonText` / `parseJsonToSchema`；
 * - 非法 JSON 或结构不合法返回可读中文错误（调用方据此留在 JSON 模式并阻止提交）。
 */

export type SchemaFieldType = 'number' | 'string'

export type SchemaFieldModel = {
  name: string
  label: string
  /** 解析阶段保留任意字符串（含非法值），由 validateSchemaFields 报错 */
  type: string
  required: boolean
  defaultValue?: string
  description?: string
  /** 字段级未知键（往返保留） */
  extra: Record<string, unknown>
}

export type ParsedSchemaFields = {
  fields: SchemaFieldModel[]
  extras: Record<string, unknown>
  /** 结构不可解析时的可读错误（fields 非数组/元素非对象等）；合法时为 undefined */
  error?: string
}

export type SchemaFieldErrorKey = 'name' | 'type' | 'label'

export type SchemaFieldError = {
  index: number
  key: SchemaFieldErrorKey
  message: string
}

export type SchemaValidationResult = {
  ok: boolean
  errors: SchemaFieldError[]
}

export type ParseJsonSchemaResult =
  | { ok: true; schema: Record<string, unknown> | null }
  | { ok: false; error: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const FIELD_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const KNOWN_FIELD_KEYS = new Set(['name', 'label', 'type', 'required', 'defaultValue', 'description'])

export const emptySchemaField = (): SchemaFieldModel => ({
  name: '',
  label: '',
  type: 'string',
  required: true,
  extra: {},
})

/** 解析 inputSchema 为可视化字段模型；结构不可解析时返回 error 并尽量保留已解析部分。 */
export const parseSchemaFields = (schema: unknown): ParsedSchemaFields => {
  if (!isRecord(schema)) {
    return { fields: [], extras: {}, error: '字段定义需为 JSON 对象' }
  }
  const extras: Record<string, unknown> = {}
  for (const key of Object.keys(schema)) {
    if (key !== 'fields') {
      extras[key] = schema[key]
    }
  }
  const rawFields = schema.fields
  if (rawFields === undefined) {
    return { fields: [], extras }
  }
  if (!Array.isArray(rawFields)) {
    return { fields: [], extras, error: 'fields 需为数组' }
  }
  const fields: SchemaFieldModel[] = []
  for (let index = 0; index < rawFields.length; index += 1) {
    const raw = rawFields[index]
    if (!isRecord(raw)) {
      return { fields, extras, error: `第 ${index + 1} 个字段需为对象` }
    }
    const name = typeof raw.name === 'string' ? raw.name.trim() : ''
    const labelRaw = typeof raw.label === 'string' ? raw.label.trim() : ''
    const label = labelRaw || name
    const type = typeof raw.type === 'string' ? raw.type.trim() : ''
    const required = raw.required === false ? false : true
    const extra: Record<string, unknown> = {}
    for (const key of Object.keys(raw)) {
      if (!KNOWN_FIELD_KEYS.has(key)) {
        extra[key] = raw[key]
      }
    }
    const model: SchemaFieldModel = {
      name,
      label,
      type,
      required,
      extra,
    }
    if (raw.defaultValue !== undefined && raw.defaultValue !== null) {
      if (typeof raw.defaultValue === 'string' || typeof raw.defaultValue === 'number') {
        model.defaultValue = String(raw.defaultValue)
      } else {
        // 非字符串/数字默认值原样保留在 extra，不丢失
        extra.defaultValue = raw.defaultValue
      }
    }
    if (raw.description !== undefined && raw.description !== null) {
      if (typeof raw.description === 'string') {
        if (raw.description.trim() !== '') {
          model.description = raw.description
        }
      } else {
        extra.description = raw.description
      }
    }
    fields.push(model)
  }
  return { fields, extras }
}

/** 行级校验：名称非空且为合法标识符、唯一；类型为 number|string；label 非空（缺省回落 name 不算错）。 */
export const validateSchemaFields = (
  fields: readonly SchemaFieldModel[]
): SchemaValidationResult => {
  const errors: SchemaFieldError[] = []
  const seen = new Map<string, number>()
  fields.forEach((field, index) => {
    const name = field.name.trim()
    if (!name) {
      errors.push({ index, key: 'name', message: '请填写字段名称' })
    } else if (!FIELD_NAME_PATTERN.test(name)) {
      errors.push({
        index,
        key: 'name',
        message: '字段名称需以字母或下划线开头，只含字母、数字、下划线',
      })
    } else if (seen.has(name)) {
      errors.push({ index, key: 'name', message: `字段名称「${name}」重复` })
    } else {
      seen.set(name, index)
    }
    if (field.type !== 'number' && field.type !== 'string') {
      errors.push({ index, key: 'type', message: '类型只能选择数字或文本' })
    }
  })
  return { ok: errors.length === 0, errors }
}

/** 可视化字段 + 顶层未知键 → 规范 inputSchema 对象；字段级未知键保留。 */
export const fieldsToSchema = (
  fields: readonly SchemaFieldModel[],
  extras: Record<string, unknown> = {}
): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(extras)) {
    out[key] = extras[key]
  }
  out.fields = fields.map((field) => {
    const name = field.name.trim()
    const label = field.label.trim() || name
    const item: Record<string, unknown> = { ...field.extra }
    item.name = name
    item.label = label
    item.type = field.type
    item.required = field.required !== false
    const defaultValue = field.defaultValue?.trim()
    if (defaultValue) {
      item.defaultValue = defaultValue
    }
    const description = field.description?.trim()
    if (description) {
      item.description = description
    }
    return item
  })
  return out
}

/** schema 对象 → JSON 文本（供高级 JSON 模式展示）。 */
export const schemaToJsonText = (schema: unknown): string => {
  if (schema === undefined || schema === null) {
    return ''
  }
  try {
    return JSON.stringify(schema, null, 2) ?? ''
  } catch {
    return ''
  }
}

/**
 * 高级 JSON 文本 → schema 对象：
 * - 空文本 = 无字段（`schema: null`）；
 * - 须为 JSON 对象；`fields` 若存在须为数组且元素为对象；非法返回可读中文错误。
 */
export const parseJsonToSchema = (text: string): ParseJsonSchemaResult => {
  const trimmed = text.trim()
  if (!trimmed) {
    return { ok: true, schema: null }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { ok: false, error: '不是合法的 JSON，请检查括号、引号与逗号' }
  }
  if (!isRecord(parsed)) {
    return { ok: false, error: '字段定义需为 JSON 对象（以 { 开头）' }
  }
  const fields = parsed.fields
  if (fields !== undefined) {
    if (!Array.isArray(fields)) {
      return { ok: false, error: 'fields 需为数组' }
    }
    for (let index = 0; index < fields.length; index += 1) {
      if (!isRecord(fields[index])) {
        return { ok: false, error: `第 ${index + 1} 个字段需为对象` }
      }
    }
  }
  return { ok: true, schema: parsed }
}

/** 从解析结果中提取首个可读错误（行级错误或结构错误）。 */
export const firstSchemaError = (
  parsed: ParsedSchemaFields,
  validation?: SchemaValidationResult
): string | null => {
  if (parsed.error) {
    return parsed.error
  }
  const check = validation ?? validateSchemaFields(parsed.fields)
  if (check.errors.length > 0) {
    const first = check.errors[0]
    return first ? `第 ${first.index + 1} 个字段：${first.message}` : '字段定义不合法'
  }
  return null
}

export const isSchemaFieldType = (value: string): value is SchemaFieldType =>
  value === 'number' || value === 'string'

// ---------------------------------------------------------------------------
// 编辑器状态与提交解析（可视化 ↔ JSON 双向；纯函数，供 SchemaEditor 与 Node 探针共用）
// ---------------------------------------------------------------------------

export type SchemaEditorMode = 'visual' | 'json'

export type SchemaEditorState = {
  mode: SchemaEditorMode
  fields: SchemaFieldModel[]
  extras: Record<string, unknown>
  jsonText: string
  /** 切回可视化失败/JSON 解析错误时保留的错误文案与 JSON 文本（不丢文本） */
  error: string | null
}

/** 上架表单默认字段（原加法器示例：买家填写数字 a、b） */
export const DEFAULT_PRODUCT_SCHEMA = {
  fields: [
    { name: 'a', label: '数字 A', type: 'number' },
    { name: 'b', label: '数字 B', type: 'number' },
  ],
} as const

export const createSchemaEditorState = (schema: unknown = DEFAULT_PRODUCT_SCHEMA): SchemaEditorState => {
  const parsed = parseSchemaFields(schema)
  return {
    mode: 'visual',
    fields: parsed.fields,
    extras: parsed.extras,
    jsonText: '',
    error: parsed.error ?? null,
  }
}

export const setSchemaEditorFields = (
  state: SchemaEditorState,
  fields: SchemaFieldModel[]
): SchemaEditorState => ({ ...state, fields, error: state.mode === 'json' ? null : state.error })

export const setSchemaEditorJsonText = (
  state: SchemaEditorState,
  jsonText: string
): SchemaEditorState => ({ ...state, jsonText, error: null })

export const switchSchemaEditorToJson = (state: SchemaEditorState): SchemaEditorState => {
  if (state.mode === 'json') {
    return state
  }
  const schema = fieldsToSchema(state.fields, state.extras)
  return {
    ...state,
    mode: 'json',
    jsonText: schemaToJsonText(schema),
    error: null,
  }
}

export const switchSchemaEditorToVisual = (state: SchemaEditorState): SchemaEditorState => {
  if (state.mode === 'visual') {
    return state
  }
  const parsed = parseJsonToSchema(state.jsonText)
  if (!parsed.ok) {
    return { ...state, error: parsed.error }
  }
  const schema = parsed.schema
  if (schema === null) {
    return { ...state, mode: 'visual', fields: [], extras: {}, error: null }
  }
  const parsedFields = parseSchemaFields(schema)
  if (parsedFields.error) {
    return { ...state, error: parsedFields.error }
  }
  const validation = validateSchemaFields(parsedFields.fields)
  if (!validation.ok) {
    const first = validation.errors[0]
    return {
      ...state,
      error: first ? `第 ${first.index + 1} 个字段：${first.message}` : '字段定义不合法',
    }
  }
  return {
    ...state,
    mode: 'visual',
    fields: parsedFields.fields,
    extras: parsedFields.extras,
    error: null,
  }
}

export const toggleSchemaEditorMode = (state: SchemaEditorState): SchemaEditorState =>
  state.mode === 'visual' ? switchSchemaEditorToJson(state) : switchSchemaEditorToVisual(state)

const fieldErrorMessage = (validation: SchemaValidationResult): string | null => {
  const first = validation.errors[0]
  return first ? `第 ${first.index + 1} 个字段：${first.message}` : null
}

/** 提交前校验：可视化模式校验字段并序列化；JSON 模式重新解析校验且不绕过字段校验。 */
export const validateSchemaEditorState = (state: SchemaEditorState): string | null => {
  if (state.mode === 'json') {
    const parsed = parseJsonToSchema(state.jsonText)
    if (!parsed.ok) {
      return parsed.error
    }
    if (parsed.schema === null) {
      return null
    }
    const fields = parseSchemaFields(parsed.schema)
    if (fields.error) {
      return fields.error
    }
    return fieldErrorMessage(validateSchemaFields(fields.fields))
  }
  return (
    fieldErrorMessage(validateSchemaFields(state.fields)) ??
    (state.error && state.error !== 'fields 需为数组' && state.error !== '字段定义需为 JSON 对象'
      ? state.error
      : null)
  )
}

export type SchemaSubmitResolution =
  | { ok: true; inputSchema?: Record<string, unknown> }
  | { ok: false; error: string }

export const resolveSchemaSubmit = (state: SchemaEditorState): SchemaSubmitResolution => {
  if (state.mode === 'json') {
    const parsed = parseJsonToSchema(state.jsonText)
    if (!parsed.ok) {
      return { ok: false, error: parsed.error }
    }
    if (parsed.schema === null) {
      return { ok: true }
    }
    const fields = parseSchemaFields(parsed.schema)
    if (fields.error) {
      return { ok: false, error: fields.error }
    }
    const validation = validateSchemaFields(fields.fields)
    if (!validation.ok) {
      return { ok: false, error: fieldErrorMessage(validation) ?? '字段定义不合法' }
    }
    return { ok: true, inputSchema: parsed.schema }
  }
  const validation = validateSchemaFields(state.fields)
  if (!validation.ok) {
    return { ok: false, error: fieldErrorMessage(validation) ?? '字段定义不合法' }
  }
  if (state.fields.length === 0 && Object.keys(state.extras).length === 0) {
    return { ok: true }
  }
  return { ok: true, inputSchema: fieldsToSchema(state.fields, state.extras) }
}
