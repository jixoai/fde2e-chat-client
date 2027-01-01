import { useTradeStore } from '../../services/trade/store.js'
import { Button } from '../base/Button.js'
import { refreshTrade } from '../../services/trade/store.js'
import { ledgerReasonLabel, formatPoints, formatTime } from './tradeFormat.js'
import styles from './Trade.module.css'

/** 流水过滤模式：买方=全部流水 / 卖方=销售入账（支付且为正） */
export type LedgerMode = 'buyer' | 'seller'

export const filterLedger = <T extends { reason: string; deltaCents: number }>(
  ledger: readonly T[],
  mode: LedgerMode
): T[] =>
  mode === 'seller'
    ? ledger.filter((entry) => entry.reason === 'payment' && entry.deltaCents > 0)
    : [...ledger]

export const LedgerTab = ({ mode = 'buyer' }: { mode?: LedgerMode }) => {
  const allLedger = useTradeStore((state) => state.ledger)
  const loading = useTradeStore((state) => state.loading)
  const ledger = filterLedger(allLedger, mode)

  return (
    <div className={styles.section} data-ledger-mode={mode}>
      <div className={styles.sectionHeader}>
        <div>
          <h3 className={styles.sectionTitle}>{mode === 'seller' ? '销售流水' : '积分流水'}</h3>
          <p className={styles.sectionHint}>共 {ledger.length} 条记录（最新在前）</p>
        </div>
        <Button
          size="s"
          variant="outlined"
          data-testid="trade-ledger-refresh"
          disabled={loading}
          onClick={() => void refreshTrade()}
        >
          {loading ? '刷新中…' : '刷新'}
        </Button>
      </div>

      {ledger.length === 0 ? (
        <div className={styles.empty} data-testid="trade-ledger-empty">
          {mode === 'seller'
            ? '暂无销售流水。买家付款后会在这里显示入账。'
            : '暂无积分流水。完成转账或支付后会记录积分变动。'}
        </div>
      ) : (
        <div className={styles.list}>
          {ledger.map((entry) => {
            const positive = entry.deltaCents >= 0
            return (
              <div
                key={entry.id}
                className={styles.item}
                data-testid="trade-ledger-item"
                data-ledger-id={entry.id}
              >
                <div className={styles.itemHeader}>
                  <span className={`${styles.amount} ${positive ? styles.amountPositive : styles.amountNegative}`}>
                    {positive ? '+' : '-'}
                    {formatPoints(Math.abs(entry.deltaCents))}
                  </span>
                  <span className={styles.itemMeta}>{formatTime(entry.createdAt)}</span>
                </div>
                <div className={styles.itemHeader}>
                  <span className={styles.itemBody}>
                    {ledgerReasonLabel(entry.reason)}
                    {entry.counterpartyUsername ? ` · 对方：@${entry.counterpartyUsername}` : ''}
                  </span>
                  <span className={styles.itemMeta}>结余：{formatPoints(entry.balanceAfterCents)}</span>
                </div>
                <span className={styles.itemMeta}>
                  {entry.counterpartyAccountId ? `对方 ID：${entry.counterpartyAccountId}` : ''}
                  {entry.refId ? `${entry.counterpartyAccountId ? ' · ' : ''}关联单号：${entry.refId}` : ''}
                  {entry.memo ? ` · 备注：${entry.memo}` : ''}
                </span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
