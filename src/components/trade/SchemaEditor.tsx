import { useState } from 'react'
import clsx from 'clsx'
import { Button } from '../base/Button.js'
import { IconButton } from '../base/IconButton.js'
import { Select } from '../base/Select.js'
import {
  IconChevronDownOutline14,
  IconPlusOutline16,
  IconTrashOutline16,
} from '../base/icons.js'
import {
  emptySchemaField,
  parseSchemaFields,
  resolveSchemaSubmit,
  setSchemaEditorFields,
  setSchemaEditorJsonText,
  switchSchemaEditorToJson,
  switchSchemaEditorToVisual,
  validateSchemaFields,
  type SchemaEditorState,
  type SchemaFieldError,
  type SchemaFieldModel,
  type SchemaFieldType,
} from './schemaModel.js'
import styles from './Trade.module.css'

const TYPE_OPTIONS: { value: SchemaFieldType; label: string }[] = [
  { value: 'string', label: '文本' },
  { value: 'number', label: '数字' },
]

const errorFor = (errors: SchemaFieldError[], index: number, key: SchemaFieldError['key']) =>
  errors.find((item) => item.index === index && item.key === key)?.message ?? null

/**
 * 商品输入字段结构化编辑器：
 * - 默认可视化字段编辑（名称/标签/类型/必填/默认值，增删、上移下移），行内校验；
 * - 「高级：JSON」开关默认关；默认界面无裸 JSON textarea；
 * - JSON 模式与可视化双向同步：非法 JSON 留在 JSON 模式、显示 trade-schema-error、不丢文本且阻止提交；
 * - 未知顶层键/字段键往返保留（由 schemaModel 负责）。
 */
export const SchemaEditor = ({
  initialSchema,
  onChange,
}: {
  /** 初始 inputSchema（旧 `{fields:[...]}` 形态兼容） */
  initialSchema?: unknown
  /** 状态变化回调（父表单用于校验/提交） */
  onChange?: (state: SchemaEditorState) => void
}) => {
  const [state, setState] = useState<SchemaEditorState>(() => {
    const parsed = parseSchemaFields(
      initialSchema ?? { fields: [{ name: 'a', label: '数字 A', type: 'number' }, { name: 'b', label: '数字 B', type: 'number' }] }
    )
    return {
      mode: 'visual',
      fields: parsed.fields,
      extras: parsed.extras,
      jsonText: '',
      error: parsed.error ?? null,
    }
  })

  const update = (next: SchemaEditorState) => {
    setState(next)
    onChange?.(next)
  }

  const errors = state.mode === 'visual' ? validateSchemaFields(state.fields).errors : []

  const patchField = (index: number, patch: Partial<SchemaFieldModel>) => {
    update(
      setSchemaEditorFields(
        state,
        state.fields.map((field, i) => (i === index ? { ...field, ...patch } : field))
      )
    )
  }

  const addField = () => {
    update(setSchemaEditorFields(state, [...state.fields, emptySchemaField()]))
  }

  const removeField = (index: number) => {
    update(setSchemaEditorFields(state, state.fields.filter((_, i) => i !== index)))
  }

  const moveField = (index: number, direction: -1 | 1) => {
    const target = index + direction
    if (target < 0 || target >= state.fields.length) {
      return
    }
    const next = [...state.fields]
    const [item] = next.splice(index, 1)
    if (!item) {
      return
    }
    next.splice(target, 0, item)
    update(setSchemaEditorFields(state, next))
  }

  const toggleJson = () => {
    if (state.mode === 'visual') {
      update(switchSchemaEditorToJson(state))
    } else {
      update(switchSchemaEditorToVisual(state))
    }
  }

  return (
    <div className={styles.schemaEditor} data-testid="trade-schema-editor" data-mode={state.mode}>
      <div className={styles.schemaHeader}>
        <div>
          <span className={styles.fieldLabel}>买家需要填写</span>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={state.mode === 'json'}
          aria-label="高级：JSON 编辑"
          className={clsx(styles.jsonToggle, state.mode === 'json' && styles.jsonToggleOn)}
          data-testid="trade-schema-json-toggle"
          onClick={toggleJson}
        >
          <span className={styles.jsonToggleLabel}>高级：JSON</span>
          <span className={styles.jsonToggleTrack} aria-hidden="true">
            <span className={styles.jsonToggleThumb} />
          </span>
        </button>
      </div>

      {state.mode === 'visual' ? (
        <>
          {state.fields.length === 0 ? (
            <div className={styles.schemaEmpty} data-testid="trade-schema-empty">
              无需填写输入。
            </div>
          ) : (
            <div className={styles.schemaRows}>
              {state.fields.map((field, index) => {
                const nameError = errorFor(errors, index, 'name')
                const typeError = errorFor(errors, index, 'type')
                return (
                  <div
                    key={index}
                    className={styles.schemaRow}
                    data-testid={`trade-schema-field-${index}`}
                    data-field-name={field.name}
                  >
                    <div className={styles.schemaRowMain}>
                      <label className={styles.field}>
                        <span className={styles.fieldLabel}>名称</span>
                        <input
                          className={clsx(styles.input, nameError && styles.inputInvalid)}
                          data-testid={`trade-schema-field-name-${index}`}
                          aria-label={`第 ${index + 1} 个字段名称`}
                          aria-invalid={nameError ? true : undefined}
                          placeholder="例如 a"
                          value={field.name}
                          onChange={(event) => patchField(index, { name: event.target.value })}
                        />
                      </label>
                      <label className={styles.field}>
                        <span className={styles.fieldLabel}>标签</span>
                        <input
                          className={styles.input}
                          data-testid={`trade-schema-field-label-${index}`}
                          aria-label={`第 ${index + 1} 个字段标签`}
                          placeholder={field.name || '显示给买家看的名称'}
                          value={field.label}
                          onChange={(event) => patchField(index, { label: event.target.value })}
                        />
                      </label>
                      <div className={styles.field}>
                        <span className={styles.fieldLabel}>类型</span>
                        <Select
                          value={(field.type === 'number' ? 'number' : 'string') as SchemaFieldType}
                          options={TYPE_OPTIONS}
                          ariaLabel={`第 ${index + 1} 个字段类型`}
                          dataTestId={`trade-schema-field-type-${index}`}
                          onChange={(value) => patchField(index, { type: value })}
                        />
                        {typeError ? (
                          <span className={styles.fieldError}>{typeError}</span>
                        ) : null}
                      </div>
                      <label className={styles.field}>
                        <span className={styles.fieldLabel}>默认值</span>
                        <input
                          className={styles.input}
                          data-testid={`trade-schema-field-default-${index}`}
                          aria-label={`第 ${index + 1} 个字段默认值`}
                          inputMode={field.type === 'number' ? 'decimal' : 'text'}
                          placeholder="可选"
                          value={field.defaultValue ?? ''}
                          onChange={(event) => patchField(index, { defaultValue: event.target.value })}
                        />
                      </label>
                    </div>
                    <div className={styles.schemaRowMeta}>
                      <label className={styles.checkboxField}>
                        <input
                          type="checkbox"
                          className={styles.checkbox}
                          data-testid={`trade-schema-field-required-${index}`}
                          checked={field.required}
                          onChange={(event) => patchField(index, { required: event.target.checked })}
                        />
                        <span>必填</span>
                      </label>
                      <div className={styles.schemaRowActions}>
                        <IconButton
                          size="xs"
                          icon={
                            <span className={styles.iconRotate180}>
                              <IconChevronDownOutline14 />
                            </span>
                          }
                          tooltip="上移"
                          disabled={index === 0}
                          data-testid={`trade-schema-field-up-${index}`}
                          onClick={() => moveField(index, -1)}
                        />
                        <IconButton
                          size="xs"
                          icon={<IconChevronDownOutline14 />}
                          tooltip="下移"
                          disabled={index === state.fields.length - 1}
                          data-testid={`trade-schema-field-down-${index}`}
                          onClick={() => moveField(index, 1)}
                        />
                        <IconButton
                          size="xs"
                          icon={<IconTrashOutline16 />}
                          tooltip="删除字段"
                          data-testid={`trade-schema-field-remove-${index}`}
                          onClick={() => removeField(index)}
                        />
                      </div>
                    </div>
                    {nameError ? (
                      <p className={styles.fieldError} data-testid={`trade-schema-field-error-${index}`}>
                        {nameError}
                      </p>
                    ) : null}
                  </div>
                )
              })}
            </div>
          )}
          <div>
            <Button
              size="s"
              variant="outlined"
              data-testid="trade-schema-add-field"
              onClick={addField}
            >
              <IconPlusOutline16 />
              添加字段
            </Button>
          </div>
        </>
      ) : (
        <div className={styles.schemaJson}>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>字段定义（JSON）</span>
            <textarea
              className={styles.textarea}
              data-testid="trade-product-schema"
              aria-label="输入字段定义（JSON）"
              rows={8}
              spellCheck={false}
              value={state.jsonText}
              onChange={(event) => update(setSchemaEditorJsonText(state, event.target.value))}
            />
          </label>
          {state.error ? (
            <p className={styles.error} role="alert" data-testid="trade-schema-error">
              {state.error}
            </p>
          ) : null}
        </div>
      )}
      {state.mode === 'visual' && state.error ? (
        <p className={styles.error} role="alert" data-testid="trade-schema-error">
          {state.error}
        </p>
      ) : null}
    </div>
  )
}

/** 供父表单读取：提交前校验（JSON 模式不绕过字段校验） */
export const schemaEditorSubmit = (
  state: SchemaEditorState
): { ok: true; inputSchema?: Record<string, unknown> } | { ok: false; error: string } =>
  resolveSchemaSubmit(state)
