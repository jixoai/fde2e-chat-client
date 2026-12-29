import { useState } from 'react'
import {
  cancelIntent,
  openConfirmById,
  refreshTrade,
  tradeErrorMessage,
  useTradeStore,
} from '../../services/trade/store.js'
import { Button } from '../base/Button.js'
import { setConfirmError } from './tradeUiState.js'
import {
  formatPoints,
  formatTime,
  intentKindLabel,
  intentStatusLabel,
} from './tradeFormat.js'
import styles from './Trade.module.css'

export const IntentsTab = () => {
  const account = useTradeStore((state) => state.account)
  const intents = useTradeStore((state) => state.intents)
  const loading = useTradeStore((state) => state.loading)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const meId = account?.id ?? null

  const onConfirm = async (intentId: string) => {
    if (busyId) {
      return
    }
    setBusyId(intentId)
    setError(null)
    setConfirmError(null)
    try {
      await openConfirmById(intentId)
    } finally {
      setBusyId(null)
    }
  }

  const onCancel = async (intentId: string) => {
    if (busyId) {
      return
    }
    setBusyId(intentId)
    setError(null)
    try {
      const result = await cancelIntent(intentId)
      if (!result.ok) {
        setError(result.error ?? '取消失败，请重试')
      }
    } catch (err) {
      setError(tradeErrorMessage(err, '取消失败，请重试'))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className={styles.section}>
      <div className={styles.sectionHeader}>
        <div>
          <h3 className={styles.sectionTitle}>交易记录</h3>
          <p className={styles.sectionHint}>
            共 {intents.length} 条交易意图；待确认的交易可在此确认或取消。
          </p>
        </div>
        <Button
          size="s"
          variant="outlined"
          data-testid="trade-intents-refresh"
          disabled={loading}
          onClick={() => void refreshTrade()}
        >
          {loading ? '刷新中…' : '刷新'}
        </Button>
      </div>

      {error ? (
        <div className={styles.errorBox} role="alert">
          <p className={styles.error}>{error}</p>
        </div>
      ) : null}

      {intents.length === 0 ? (
        <div className={styles.empty} data-testid="trade-intents-empty">
          暂无交易记录。发起转账或购买商品后会显示在这里。
        </div>
      ) : (
        <div className={styles.list}>
          {intents.map((intent) => {
            const isPayer = meId !== null && intent.fromAccountId === meId
            const isPendingPayer = intent.status === 'pending' && isPayer
            const direction = isPayer ? '转给' : '来自'
            const counterparty = isPayer
              ? `${intent.toDisplayName || intent.toUsername}（@${intent.toUsername}）`
              : `${intent.fromDisplayName || intent.fromUsername}（@${intent.fromUsername}）`
            return (
              <div
                key={intent.id}
                className={styles.item}
                data-testid="trade-intent-item"
                data-intent-id={intent.id}
                data-intent-status={intent.status}
                data-intent-kind={intent.kind}
              >
                <div className={styles.itemHeader}>
                  <span className={styles.itemTitle}>
                    {intentKindLabel(intent.kind)} · {direction} {counterparty}
                  </span>
                  <span
                    className={`${styles.badge}${intent.status === 'pending' ? '' : intent.status === 'completed' ? ` ${styles.badgeSuccess}` : ''}`}
                  >
                    {intentStatusLabel(intent.status)}
                  </span>
                </div>
                <div className={styles.itemHeader}>
                  <span className={styles.amount}>{formatPoints(intent.amountCents)}</span>
                  <span className={styles.itemMeta}>{formatTime(intent.createdAt)}</span>
                </div>
                {intent.memo ? (
                  <span className={styles.itemBody}>备注：{intent.memo}</span>
                ) : null}
                {intent.refOrderId ? (
                  <span className={styles.itemMeta}>关联订单：{intent.refOrderId}</span>
                ) : null}
                <span className={styles.itemMeta}>
                  交易 ID：{intent.id}
                  {intent.refOrderId ? ` · 订单 ref：${intent.refOrderId}` : ''}
                </span>
                {intent.status === 'pending' ? (
                  isPendingPayer ? (
                    <div className={styles.itemActions}>
                      <Button
                        size="s"
                        data-testid="trade-intent-confirm"
                        disabled={busyId === intent.id}
                        onClick={() => void onConfirm(intent.id)}
                      >
                        确认
                      </Button>
                      <Button
                        size="s"
                        variant="outlined"
                        data-testid="trade-intent-cancel"
                        disabled={busyId === intent.id}
                        onClick={() => void onCancel(intent.id)}
                      >
                        取消
                      </Button>
                      <span className={styles.itemMeta}>请先确认或取消未完成交易</span>
                    </div>
                  ) : (
                    <span className={styles.itemMeta}>等待对方确认或取消</span>
                  )
                ) : null}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
