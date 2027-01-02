import { useMemo, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { useChatStore } from '../../services/chat/store.js'
import { reconnectEvents, useSomeEvents } from '../../services/events/someevents.js'
import {
  refreshSubscriptions,
  subscribeTopic,
  unsubscribeTopic,
  useTradeStore,
} from '../../services/trade/store.js'
import { Button } from '../base/Button.js'
import { formatTime } from './tradeFormat.js'
import styles from './Trade.module.css'

const TOPIC_HINTS = [
  'product:<商品ID>:orders',
  'order:<订单ID>',
  'account:<账号ID>',
  'session:<名称>',
]

export const SubscriptionsTab = () => {
  const t = useTranslate()
  const subscriptions = useTradeStore((state) => state.subscriptions)
  const connected = useSomeEvents((state) => state.connected)
  const connecting = useSomeEvents((state) => state.connecting)
  const lastError = useSomeEvents((state) => state.lastError)
  const lastSeq = useSomeEvents((state) => state.lastSeq)
  const activeId = useChatStore((state) => state.activeId)

  const defaultFrom = useMemo(() => activeId || 'miniapp:trade-desk', [activeId])
  const [topic, setTopic] = useState('')
  const [from, setFrom] = useState(defaultFrom)
  const [subid, setSubid] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)

  const [fromTouched, setFromTouched] = useState(false)
  const effectiveFrom = fromTouched ? from : defaultFrom

  const onSubscribe = async () => {
    if (busy) {
      return
    }
    const trimmed = topic.trim()
    if (!trimmed) {
      setError('请输入订阅主题')
      return
    }
    setBusy('subscribe')
    setError(null)
    setSuccess(null)
    const result = await subscribeTopic({
      topic: trimmed,
      from: effectiveFrom,
      ...(subid.trim() ? { subid: subid.trim() } : {}),
    })
    setBusy(null)
    if (!result.ok) {
      setError(result.error ?? '订阅失败，请重试')
      return
    }
    setSuccess(`已订阅 ${result.subscription?.topic ?? trimmed}`)
    setTopic('')
    setSubid('')
  }

  const onUnsubscribe = async (targetSubid: string, targetFrom: string) => {
    if (busy) {
      return
    }
    // 全局跨会话订阅不可取消（core 的 unSub 也会拒绝）
    if (targetSubid === 'session-inbox' || targetFrom.startsWith('session:inbox')) {
      setError(t('sessionInboxProtected'))
      return
    }
    setBusy(targetSubid)
    setError(null)
    const result = await unsubscribeTopic({ subid: targetSubid, from: targetFrom })
    setBusy(null)
    if (!result.ok) {
      setError(result.error ?? '取消订阅失败，请重试')
    }
  }

  return (
    <div className={styles.splitLayout}>
      <div className={styles.splitSide}>
        <div className={styles.toolbar}>
          <span className={styles.groupTitle}>新建订阅</span>
          <span className={styles.rowWrap}>
            <span
              className={`${styles.badge}${connected ? ` ${styles.badgeOnline}` : ''}`}
              data-testid="trade-events-status"
            >
              {connected ? '本地总线已就绪' : connecting ? '本地总线连接中…' : '本地总线未就绪'}
            </span>
            <Button
              size="s"
              variant="outlined"
              data-testid="trade-events-reconnect"
              onClick={() => void reconnectEvents()}
            >
              重新连接
            </Button>
          </span>
        </div>
        {lastError ? <p className={styles.error}>{lastError}</p> : null}
        <p className={styles.notice}>最近事件序号：{lastSeq ?? '—'}</p>

        <div className={styles.section} data-testid="trade-subscribe-form">
          <label className={styles.field}>
            <span className={styles.fieldLabel}>主题 topic</span>
            <input
              className={styles.input}
              data-testid="trade-subscribe-topic"
              aria-label="订阅主题 topic"
              placeholder="例如 product:<id>:orders"
              value={topic}
              onChange={(event) => setTopic(event.target.value)}
            />
          </label>
          <p className={styles.notice}>快捷主题：{TOPIC_HINTS.join('、')}</p>
          <div className={styles.row}>
            <label className={styles.field + ' ' + styles.rowGrow}>
              <span className={styles.fieldLabel}>来源 from</span>
              <input
                className={styles.input}
                data-testid="trade-subscribe-from"
                aria-label="订阅来源 from"
                placeholder="chatSession.id 或 miniapp:trade-desk"
                value={effectiveFrom}
                onChange={(event) => {
                  setFromTouched(true)
                  setFrom(event.target.value)
                }}
              />
            </label>
            <label className={styles.field + ' ' + styles.rowGrow}>
              <span className={styles.fieldLabel}>订阅 ID（可选）</span>
              <input
                className={styles.input}
                data-testid="trade-subscribe-subid"
                aria-label="订阅 ID subid"
                placeholder="自动生成"
                value={subid}
                onChange={(event) => setSubid(event.target.value)}
              />
            </label>
          </div>
          {error ? (
            <p className={styles.error} role="alert" data-testid="trade-subscribe-error">
              {error}
            </p>
          ) : null}
          {success ? (
            <div className={styles.successBox} role="status">
              {success}
            </div>
          ) : null}
          <div className={styles.buttonRow}>
            <Button
              data-testid="trade-subscribe-submit"
              disabled={busy === 'subscribe' || !topic.trim()}
              onClick={() => void onSubscribe()}
            >
              {busy === 'subscribe' ? '订阅中…' : '新建订阅'}
            </Button>
          </div>
        </div>
      </div>

      <div className={styles.splitMain}>
        <div className={styles.toolbar}>
          <span className={styles.groupTitle}>我的订阅</span>
          <span className={styles.rowWrap}>
            <span className={styles.toolbarMeta}>{subscriptions.length} 条</span>
            <Button
              size="s"
              variant="outlined"
              onClick={() => void refreshSubscriptions()}
            >
              刷新
            </Button>
          </span>
        </div>
        {subscriptions.length === 0 ? (
          <div className={styles.empty} data-testid="trade-subscriptions-empty">
            暂无订阅。可以订阅 product:&lt;商品ID&gt;:orders 接收订单事件。
          </div>
        ) : (
          <div className={styles.list}>
            {subscriptions.map((sub) => {
              const protectedSub =
                sub.subid === 'session-inbox' || sub.from.startsWith('session:inbox')
              return (
              <div
                key={sub.subid}
                className={styles.item}
                data-testid="trade-subscription-item"
                data-subid={sub.subid}
              >
                <div className={styles.itemHeader}>
                  <span className={styles.itemTitle}>{sub.topic}</span>
                  <span className={styles.badge}>subid: {sub.subid}</span>
                </div>
                <div className={styles.itemHeader}>
                  <span className={styles.itemMeta}>from：{sub.from}</span>
                  <span className={styles.itemMeta}>{formatTime(sub.createdAt)}</span>
                </div>
              <div className={styles.itemActions}>
                {protectedSub ? (
                  <span className={styles.badge} data-testid="trade-subscription-protected">
                    {t('sessionInboxProtected')}
                  </span>
                ) : (
                  <Button
                    size="s"
                    variant="outlined"
                    data-testid="trade-unsubscribe"
                    disabled={busy === sub.subid}
                    onClick={() => void onUnsubscribe(sub.subid, sub.from)}
                  >
                    {busy === sub.subid ? '取消中…' : '取消订阅'}
                  </Button>
                )}
              </div>
            </div>
            )
          })}
        </div>
      )}
      </div>
    </div>
  )
}
