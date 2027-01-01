import { useMemo, useState, type ReactNode } from 'react'
import clsx from 'clsx'
import { CopyButton } from '../messages/CopyButton.js'
import { formatJson, readNumericPair, type SchemaField } from './tradeFormat.js'
import { parseOrderDataView, type OrderDataViewNode } from './orderDataModel.js'
import styles from './Trade.module.css'

type ScalarNode = Extract<OrderDataViewNode, { kind: 'scalar' }>

const renderScalar = (node: ScalarNode): ReactNode => (
  <span
    className={clsx(styles.orderDataValue, node.valueType === 'null' && styles.orderDataEmpty)}
    data-testid="trade-order-data-value"
  >
    {node.value}
  </span>
)

/**
 * 结构化订单数据视图（买家输入 / 发货结果）：
 * - 默认以键值行/数组芯片或列表/嵌套对象缩进展示，不出现裸 JSON；
 * - 数值对（含 a、b 数字）额外显示 `结果：a + b = sum` 摘要（`trade-order-sum`）；
 * - 「查看 JSON」折叠默认关闭（`trade-order-data-json-toggle` → `trade-order-data-json`）；
 * - 复制按钮复制完整数据 JSON（`trade-order-data-copy`）。
 */
export const OrderDataView = ({
  data,
  testId,
  schemaFields = null,
  title,
}: {
  data: unknown
  /** 容器 data-testid（如 trade-order-input-result / trade-order-delivery-result） */
  testId: string
  schemaFields?: readonly SchemaField[] | null
  title?: string
}) => {
  const [jsonOpen, setJsonOpen] = useState(false)
  const root = useMemo(() => parseOrderDataView(data, schemaFields), [data, schemaFields])
  const pair = useMemo(() => readNumericPair(data), [data])
  const jsonText = useMemo(() => formatJson(data), [data])

  const renderValue = (node: OrderDataViewNode): ReactNode => {
    if (node.kind === 'scalar') {
      return renderScalar(node)
    }
    if (node.kind === 'list') {
      if (node.count === 0) {
        return (
          <span
            className={clsx(styles.orderDataValue, styles.orderDataEmpty)}
            data-testid="trade-order-data-value"
          >
            空列表
          </span>
        )
      }
      const allShortScalars = node.items.every(
        (item) => item.kind === 'scalar' && item.value.length <= 24 && !item.value.includes('\n')
      )
      if (allShortScalars) {
        return (
          <ul className={styles.orderDataList} data-testid="trade-order-data-list">
            {node.items.map((item, index) => (
              <li key={index} className={styles.orderDataChip} data-testid="trade-order-data-item">
                {(item as ScalarNode).value}
              </li>
            ))}
          </ul>
        )
      }
      return (
        <ol className={styles.orderDataOrdered} data-testid="trade-order-data-list">
          {node.items.map((item, index) => (
            <li key={index} data-testid="trade-order-data-item">
              {item.kind === 'scalar' ? renderScalar(item) : renderValue(item)}
            </li>
          ))}
        </ol>
      )
    }
    if (node.count === 0) {
      return (
        <span
          className={clsx(styles.orderDataValue, styles.orderDataEmpty)}
          data-testid="trade-order-data-value"
        >
          空对象
        </span>
      )
    }
    return (
      <div className={styles.orderDataNested} data-testid="trade-order-data-nested">
        {node.children.map((child, index) => (
          <DataRow key={child.key ?? index} node={child} renderValue={renderValue} />
        ))}
      </div>
    )
  }

  return (
    <div
      className={styles.resultBox}
      data-testid={testId}
      data-view-mode="structured"
      data-json-open={jsonOpen ? 'true' : 'false'}
    >
      <div className={styles.orderDataHead}>
        {title ? <span className={styles.orderDataTitle}>{title}</span> : <span />}
        <div className={styles.orderDataActions}>
          <button
            type="button"
            role="switch"
            aria-checked={jsonOpen}
            aria-label="查看 JSON"
            className={clsx(styles.jsonToggle, jsonOpen && styles.jsonToggleOn)}
            data-testid="trade-order-data-json-toggle"
            onClick={() => setJsonOpen((value) => !value)}
          >
            <span className={styles.jsonToggleLabel}>查看 JSON</span>
          </button>
          <CopyButton text={jsonText} dataTestId="trade-order-data-copy" />
        </div>
      </div>
      {pair ? (
        <div className={styles.orderDataSum} data-testid="trade-order-sum">
          结果：{pair.a} + {pair.b} = {pair.sum}
        </div>
      ) : null}
      <div className={styles.orderDataRows} data-testid="trade-order-data-rows">
        {root.kind === 'object' ? (
          root.count === 0 ? (
            <span
              className={clsx(styles.orderDataValue, styles.orderDataEmpty)}
              data-testid="trade-order-data-value"
            >
              暂无内容
            </span>
          ) : (
            root.children.map((child, index) => (
              <DataRow key={child.key ?? index} node={child} renderValue={renderValue} />
            ))
          )
        ) : null}
        {root.kind === 'list' ? renderValue(root) : null}
        {root.kind === 'scalar' ? renderScalar(root) : null}
      </div>
      {jsonOpen ? (
        <pre className={styles.orderDataJson} data-testid="trade-order-data-json">
          {jsonText}
        </pre>
      ) : null}
    </div>
  )
}

const DataRow = ({
  node,
  renderValue,
}: {
  node: OrderDataViewNode
  renderValue: (node: OrderDataViewNode) => ReactNode
}) => (
  <div
    className={styles.orderDataRow}
    data-testid="trade-order-data-row"
    data-data-key={node.key ?? ''}
    data-value-kind={node.kind}
  >
    <span className={styles.orderDataKey}>{node.label}</span>
    {renderValue(node)}
  </div>
)
