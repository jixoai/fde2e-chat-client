import { useMemo } from 'react'
import clsx from 'clsx'
import { Button } from '../base/Button.js'
import { IconButton } from '../base/IconButton.js'
import { Select } from '../base/Select.js'
import { IconPlusOutline16, IconTrashOutline16 } from '../base/icons.js'
import {
  addDeliverField,
  deliverFieldErrors,
  describeDeliverValue,
  labelForKey,
  patchDeliverField,
  removeDeliverField,
  schemaLabelMap,
  setDeliverJsonText,
  switchDeliverToJson,
  switchDeliverToVisual,
  type DeliverEditorFieldType,
  type DeliverEditorState,
} from './orderDataModel.js'
import type { SchemaField } from './tradeFormat.js'
import styles from './Trade.module.css'

const TYPE_OPTIONS: { value: DeliverEditorFieldType; label: string }[] = [
  { value: 'string', label: '文本' },
  { value: 'number', label: '数字' },
  { value: 'boolean', label: '布尔' },
]

const BOOLEAN_OPTIONS: { value: 'true' | 'false'; label: string }[] = [
  { value: 'true', label: '是' },
  { value: 'false', label: '否' },
]

/**
 * 发货内容可视化编辑器：
 * - 默认可视化字段行（键/值/类型 文本|数字|布尔，增删行），默认无裸 JSON 文本域；
 * - 嵌套对象/数组等结构化值以只读摘要展示并提示可切高级 JSON 编辑（往返保留）；
 * - 「高级：JSON」开关与可视化双向同步；非法 JSON 留在 JSON 模式、可读错误、保留文本。
 * 状态由父组件持有（`state` + `onChange`），提交用 `resolveDeliverSubmit(state)`。
 */
export const OrderDataEditor = ({
  state,
  onChange,
  onToggleMode,
  schemaFields = null,
}: {
  state: DeliverEditorState
  onChange: (next: DeliverEditorState) => void
  /** 切可视化/JSON 视图（父组件用独立回调避免把「切视图」误记为内容编辑） */
  onToggleMode?: () => void
  schemaFields?: readonly SchemaField[] | null
}) => {
  const labelMap = useMemo(() => schemaLabelMap(schemaFields), [schemaFields])
  const rowErrors = useMemo(
    () => deliverFieldErrors(state.fields, state.extras),
    [state.fields, state.extras]
  )
  const extraKeys = useMemo(() => {
    const known = new Set(Object.keys(state.extras))
    const ordered = state.order.filter((key) => known.has(key))
    for (const key of Object.keys(state.extras)) {
      if (!ordered.includes(key)) {
        ordered.push(key)
      }
    }
    return ordered
  }, [state.extras, state.order])

  const toggleJson = () => {
    if (onToggleMode) {
      onToggleMode()
      return
    }
    if (state.mode === 'visual') {
      onChange(switchDeliverToJson(state))
    } else {
      onChange(switchDeliverToVisual(state, schemaFields))
    }
  }

  return (
    <div
      className={styles.schemaEditor}
      data-testid="trade-order-deliver-editor"
      data-mode={state.mode}
    >
      <div className={styles.schemaHeader}>
        <span className={styles.fieldLabel}>发货内容</span>
        <button
          type="button"
          role="switch"
          aria-checked={state.mode === 'json'}
          aria-label="高级：JSON 编辑"
          className={clsx(styles.jsonToggle, state.mode === 'json' && styles.jsonToggleOn)}
          data-testid="trade-order-deliver-json-toggle"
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
            <div className={styles.schemaEmpty} data-testid="trade-order-deliver-empty">
              暂无发货字段。点击「添加字段」新增要交付的内容。
            </div>
          ) : (
            <div className={styles.schemaRows}>
              {state.fields.map((field, index) => {
                const errors = rowErrors.get(index) ?? {}
                const keyError = errors.key
                const valueError = errors.value
                const rowError = keyError ?? valueError
                const key = field.key.trim()
                const keyHint = key ? (labelMap.get(key) ?? labelForKey(key)) : ''
                return (
                  <div
                    key={index}
                    className={styles.schemaRow}
                    data-testid={`trade-order-deliver-field-${index}`}
                    data-field-key={field.key}
                    data-field-type={field.type}
                  >
                    <div className={styles.deliverRowMain}>
                      <label className={styles.field}>
                        <span className={styles.fieldLabel}>
                          字段名称
                          {keyHint && keyHint !== key ? `（${keyHint}）` : ''}
                        </span>
                        <input
                          className={clsx(styles.input, keyError && styles.inputInvalid)}
                          data-testid={`trade-order-deliver-key-${index}`}
                          aria-label={`第 ${index + 1} 个字段名称`}
                          aria-invalid={keyError ? true : undefined}
                          placeholder="例如 result"
                          value={field.key}
                          onChange={(event) =>
                            onChange(patchDeliverField(state, index, { key: event.target.value }))
                          }
                        />
                      </label>
                      <div className={styles.field}>
                        <span className={styles.fieldLabel}>值</span>
                        {field.type === 'boolean' ? (
                          <Select
                            value={field.value.trim() === 'false' ? 'false' : 'true'}
                            options={BOOLEAN_OPTIONS}
                            ariaLabel={`第 ${index + 1} 个字段值`}
                            dataTestId={`trade-order-deliver-value-${index}`}
                            onChange={(value) =>
                              onChange(patchDeliverField(state, index, { value }))
                            }
                          />
                        ) : (
                          <input
                            className={clsx(styles.input, valueError && styles.inputInvalid)}
                            data-testid={`trade-order-deliver-value-${index}`}
                            aria-label={`第 ${index + 1} 个字段值`}
                            aria-invalid={valueError ? true : undefined}
                            aria-required={field.type === 'number' ? true : undefined}
                            inputMode={field.type === 'number' ? 'decimal' : 'text'}
                            placeholder={field.type === 'number' ? '数字' : '文本'}
                            value={field.value}
                            onChange={(event) =>
                              onChange(
                                patchDeliverField(state, index, { value: event.target.value })
                              )
                            }
                          />
                        )}
                      </div>
                      <div className={styles.field}>
                        <span className={styles.fieldLabel}>类型</span>
                        <Select
                          value={field.type}
                          options={TYPE_OPTIONS}
                          ariaLabel={`第 ${index + 1} 个字段类型`}
                          dataTestId={`trade-order-deliver-type-${index}`}
                          onChange={(value) =>
                            onChange(patchDeliverField(state, index, { type: value }))
                          }
                        />
                      </div>
                      <div className={styles.schemaRowActions}>
                        <IconButton
                          size="xs"
                          icon={<IconTrashOutline16 />}
                          tooltip="删除字段"
                          data-testid={`trade-order-deliver-remove-${index}`}
                          onClick={() => onChange(removeDeliverField(state, index))}
                        />
                      </div>
                    </div>
                    {rowError ? (
                      <p
                        className={styles.fieldError}
                        role="alert"
                        data-testid={`trade-order-deliver-field-error-${index}`}
                      >
                        {rowError}
                      </p>
                    ) : null}
                  </div>
                )
              })}
            </div>
          )}

          {extraKeys.length > 0 ? (
            <div className={styles.schemaRows} data-testid="trade-order-deliver-extras">
              {extraKeys.map((key, index) => (
                <div
                  key={key}
                  className={styles.deliverExtra}
                  data-testid={`trade-order-deliver-extra-${index}`}
                  data-extra-key={key}
                >
                  <span className={styles.orderDataKey}>
                    {labelMap.get(key) ?? labelForKey(key)}
                  </span>
                  <span className={styles.itemMeta}>{describeDeliverValue(state.extras[key])}</span>
                  <span className={styles.itemMeta}>
                    含结构化内容，可在「高级：JSON」中查看与编辑
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          <div>
            <Button
              size="s"
              variant="outlined"
              data-testid="trade-order-deliver-add-field"
              onClick={() => onChange(addDeliverField(state))}
            >
              <IconPlusOutline16 />
              添加字段
            </Button>
          </div>
        </>
      ) : (
        <div className={styles.schemaJson}>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>发货内容（JSON 对象）</span>
            <textarea
              className={styles.textarea}
              data-testid="trade-order-deliver-payload"
              aria-label="发货内容（JSON）"
              rows={6}
              spellCheck={false}
              value={state.jsonText}
              onChange={(event) => onChange(setDeliverJsonText(state, event.target.value))}
            />
          </label>
          {state.error ? (
            <p className={styles.error} role="alert" data-testid="trade-order-deliver-error">
              {state.error}
            </p>
          ) : null}
        </div>
      )}
      {state.mode === 'visual' && state.error ? (
        <p className={styles.error} role="alert" data-testid="trade-order-deliver-error">
          {state.error}
        </p>
      ) : null}
    </div>
  )
}
