import { useState } from 'react'
import {
  initiateTransfer,
  lookupUser,
  tradeErrorMessage,
  useTradeStore,
  type TradeLookupItem,
} from '../../services/trade/store.js'
import { Button } from '../base/Button.js'
import { setTradeTab } from './tradeUiState.js'
import styles from './Trade.module.css'

export const TransferTab = () => {
  const account = useTradeStore((state) => state.account)
  const points = useTradeStore((state) => state.points)
  const intents = useTradeStore((state) => state.intents)
  const [query, setQuery] = useState('')
  const [lookupLoading, setLookupLoading] = useState(false)
  const [lookupError, setLookupError] = useState<string | null>(null)
  const [lookupDone, setLookupDone] = useState(false)
  const [items, setItems] = useState<TradeLookupItem[]>([])
  const [selected, setSelected] = useState<TradeLookupItem | null>(null)
  const [amount, setAmount] = useState('')
  const [memo, setMemo] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<{ message: string; activePending: boolean } | null>(null)

  const meId = account?.id ?? null
  const myPending = intents.find((item) => item.status === 'pending' && item.fromAccountId === meId)

  const trimmedQuery = query.trim()
  const amountNumber = Number(amount)
  const amountValid = /^\d+$/.test(amount.trim()) && Number.isInteger(amountNumber) && amountNumber >= 1 && amountNumber <= 100000000
  const amountError =
    amount.trim() !== '' && !amountValid ? '金额需为整数且不少于 1 积分' : null
  const canSubmit = Boolean(selected && selected.tradeReady && amountValid && !submitting)

  const doLookup = async () => {
    if (!trimmedQuery || lookupLoading) {
      return
    }
    setLookupLoading(true)
    setLookupError(null)
    setLookupDone(false)
    setError(null)
    try {
      const result = await lookupUser(trimmedQuery)
      setItems(result.items)
      setSelected(result.items.find((item) => item.tradeReady) ?? null)
      setLookupDone(true)
      if (result.items.length === 0) {
        setError(null)
      }
    } catch (err) {
      setItems([])
      setSelected(null)
      setLookupError(tradeErrorMessage(err, '查询用户失败，请重试'))
    } finally {
      setLookupLoading(false)
    }
  }

  const submit = async () => {
    if (!canSubmit || !selected) {
      return
    }
    setSubmitting(true)
    setError(null)
    // 复用最近一次同对象的幂等键，避免重复点击产生多笔意图
    const result = await initiateTransfer({
      toAccountId: selected.accountId,
      amountCents: amountNumber,
      ...(memo.trim() ? { memo: memo.trim() } : {}),
      source: 'ui',
    })
    setSubmitting(false)
    if (!result.ok) {
      setError({
        message: result.error,
        activePending: result.code === 'E_TRADE_ACTIVE_PENDING',
      })
      return
    }
    setAmount('')
    setMemo('')
    setError(null)
  }

  return (
    <div className={styles.section}>
      <div>
        <h3 className={styles.sectionTitle}>转账积分</h3>
        <p className={styles.sectionHint}>
          当前积分：{points ? points.balanceCents : '—'} 积分。输入对方用户名或用户 ID 查询后发起，
          金额单位为整数积分。
        </p>
      </div>

      {myPending ? (
        <div className={styles.errorBox} data-testid="trade-transfer-pending-hint">
          <p className={styles.error}>已有未完成交易，请先确认或取消未完成交易。</p>
          <div className={styles.rowWrap}>
            <Button size="s" variant="outlined" onClick={() => setTradeTab('intents')}>
              查看交易记录
            </Button>
          </div>
        </div>
      ) : null}

      <div className={styles.row}>
        <label className={styles.field + ' ' + styles.rowGrow}>
          <span className={styles.fieldLabel}>用户 ID 或用户名</span>
          <input
            className={styles.input}
            data-testid="trade-transfer-query"
            aria-label="用户 ID 或用户名"
            placeholder="例如 tradepeer 或 account id"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                void doLookup()
              }
            }}
          />
        </label>
        <Button
          size="l"
          variant="outlined"
          data-testid="trade-transfer-lookup"
          disabled={!trimmedQuery || lookupLoading}
          onClick={() => void doLookup()}
        >
          {lookupLoading ? '查询中…' : '查询'}
        </Button>
      </div>

      {lookupError ? (
        <p className={styles.error} role="alert">
          {lookupError}
        </p>
      ) : null}

      {lookupDone && items.length === 0 && !lookupError ? (
        <div className={styles.empty} data-testid="trade-lookup-empty">
          未找到匹配的用户，请检查用户名或用户 ID。
        </div>
      ) : null}

      {items.length > 0 ? (
        <div className={styles.lookupList} data-testid="trade-lookup-list">
          {items.map((item) => {
            const isSelf = meId !== null && item.accountId === meId
            const disabled = !item.tradeReady || isSelf
            const active = selected?.accountId === item.accountId
            return (
              <button
                key={item.accountId}
                type="button"
                className={`${styles.item} ${styles.itemClickable}${active ? ` ${styles.itemActive}` : ''}`}
                data-testid="trade-lookup-item"
                data-account-id={item.accountId}
                aria-pressed={active}
                disabled={disabled}
                onClick={() => {
                  setSelected(item)
                  setError(null)
                }}
              >
                <div className={styles.itemHeader}>
                  <span className={styles.itemTitle}>{item.displayName || item.username}</span>
                  <span
                    className={`${styles.badge} ${item.tradeReady ? styles.badgeOnline : styles.badgeOffline}`}
                  >
                    {item.tradeReady ? '可交易' : '不可交易'}
                  </span>
                </div>
                <span className={styles.itemMeta}>
                  @{item.username} · 用户 ID：{item.accountId}
                </span>
                {!item.tradeReady ? (
                  <span className={styles.itemMeta}>对方尚未设置交易密码，暂不可交易</span>
                ) : isSelf ? (
                  <span className={styles.itemMeta}>不能转账给自己</span>
                ) : null}
              </button>
            )
          })}
        </div>
      ) : null}

      {selected ? (
        <div className={styles.section} data-testid="trade-transfer-target">
          <p className={styles.itemBody} data-testid="trade-transfer-target-label">
            将转给 {selected.displayName || selected.username}（@{selected.username}）
          </p>
          <div className={styles.row}>
            <label className={styles.field + ' ' + styles.rowGrow}>
              <span className={styles.fieldLabel}>金额（积分，整数 ≥ 1）</span>
              <input
                className={styles.input}
                data-testid="trade-transfer-amount"
                aria-label="金额（积分）"
                inputMode="numeric"
                placeholder="例如 100"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
              />
              {amountError ? <span className={styles.error}>{amountError}</span> : null}
            </label>
            <label className={styles.field + ' ' + styles.rowGrow}>
              <span className={styles.fieldLabel}>备注（可选）</span>
              <input
                className={styles.input}
                data-testid="trade-transfer-memo"
                aria-label="备注"
                maxLength={200}
                placeholder="例如 还款"
                value={memo}
                onChange={(event) => setMemo(event.target.value)}
              />
            </label>
          </div>
        </div>
      ) : null}

      {error ? (
        <div className={styles.errorBox} role="alert" data-testid="trade-transfer-error">
          <p className={styles.error}>{error.message}</p>
          {error.activePending ? (
            <div className={styles.rowWrap}>
              <Button size="s" variant="outlined" onClick={() => setTradeTab('intents')}>
                查看交易记录
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className={styles.buttonRow}>
        <Button
          data-testid="trade-transfer-submit"
          disabled={!canSubmit}
          onClick={() => void submit()}
        >
          {submitting ? '发起中…' : '发起转账'}
        </Button>
      </div>
    </div>
  )
}
