import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  cancelIntent,
  closeConfirm,
  confirmIntent,
  decryptOrderInput,
  getOrder,
  lockTrade,
  readOrderDelivery,
  requireUnlockedForConfirm,
  rotateTradePassword,
  setPasswordDialogError,
  setTradePassword,
  unlockTrade,
  useTradeStore,
  validateTradePassword,
} from '../../services/trade/store.js'
import { Button } from '../base/Button.js'
import { IconButton } from '../base/IconButton.js'
import { IconCloseOutline16 } from '../base/icons.js'
import { showToast } from '../base/toastState.js'
import {
  confirmSourceLabel,
  formatPoints,
  formatTime,
  intentKindLabel,
  orderStatusLabel,
} from './tradeFormat.js'
import {
  setConfirmError,
  setDecryptedInput,
  setDeliveryResult,
  useTradeUiState,
} from './tradeUiState.js'
import styles from './Trade.module.css'

const expiryRemaining = (expiresAt?: string): string | null => {
  if (!expiresAt) {
    return null
  }
  const time = new Date(expiresAt).getTime()
  if (Number.isNaN(time)) {
    return null
  }
  const diff = time - Date.now()
  if (diff <= 0) {
    return '已过期'
  }
  const minutes = Math.floor(diff / 60000)
  const seconds = Math.floor((diff % 60000) / 1000)
  return minutes > 0 ? `剩余约 ${minutes} 分 ${seconds} 秒` : `剩余约 ${seconds} 秒`
}

/** 错误密码类文案统一显示为「交易密码不正确」 */
const normalizePasswordError = (message: string | undefined): string => {
  if (!message) {
    return '交易密码不正确'
  }
  if (message.includes('签名校验')) {
    return '交易密码不正确'
  }
  return message
}

const ConfirmLayer = () => {
  const confirmDialog = useTradeStore((state) => state.confirmDialog)
  const orders = useTradeStore((state) => state.orders)
  const passwordDialog = useTradeStore((state) => state.passwordDialog)
  const confirmError = useTradeUiState((state) => state.confirmError)
  const [busy, setBusy] = useState<'confirm' | 'cancel' | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)
  const [remainingText, setRemainingText] = useState<string | null>(null)

  // 有效期为动态倒计时：按秒刷新
  const expiresAt = confirmDialog?.intent?.expiresAt
  useEffect(() => {
    if (!confirmDialog) {
      return
    }
    setRemainingText(expiryRemaining(expiresAt))
    const timer = window.setInterval(() => {
      setRemainingText(expiryRemaining(expiresAt))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [confirmDialog, expiresAt])

  // 打开新的确认图层时清掉旧错误
  const activeIntentId = confirmDialog?.intentId
  useEffect(() => {
    if (activeIntentId) {
      setConfirmError(null)
      setLocalError(null)
    }
  }, [activeIntentId])

  if (!confirmDialog) {
    return null
  }

  const { intent, source, summary, orderId, intentId } = confirmDialog
  const order = orderId ? orders.find((item) => item.id === orderId) : undefined
  const combinedError = localError ?? confirmError
  const missingIntent = intent === null
  const passwordOpen = passwordDialog !== null

  const dismiss = () => {
    setConfirmError(null)
    setLocalError(null)
    closeConfirm()
  }

  const onConfirm = async () => {
    if (busy || missingIntent || !intent) {
      return
    }
    setLocalError(null)
    setConfirmError(null)
    // 未解锁 → 打开密码对话框（未注册公钥 → 设置密码；已注册 → confirm 密码框），图层保持打开
    if (!requireUnlockedForConfirm(intent.id)) {
      const state = useTradeStore.getState()
      if (state.passwordDialog?.mode === 'set') {
        useTradeStore.setState({
          passwordDialog: {
            ...state.passwordDialog,
            pendingAction: 'confirm_intent',
            intentId: intent.id,
          },
        })
      }
      return
    }
    setBusy('confirm')
    const result = await confirmIntent(intent)
    setBusy(null)
    if (!result.ok) {
      if (result.locked) {
        return
      }
      const message = result.error ?? '交易确认失败，请重试'
      if (String(message).includes('签名校验')) {
        // 签名失败：锁定后重试，打开 confirm 密码框
        lockTrade()
        setLocalError('交易密码不正确，请重新输入交易密码')
        requireUnlockedForConfirm(intent.id)
        return
      }
      setLocalError(message)
      return
    }
    showToast('交易已完成')
    setConfirmError(null)
    setLocalError(null)
    closeConfirm()
  }

  const onCancelIntent = async () => {
    if (busy) {
      return
    }
    setBusy('cancel')
    setLocalError(null)
    const result = await cancelIntent(intentId)
    setBusy(null)
    if (!result.ok) {
      setLocalError(result.error ?? '取消交易失败，请重试')
      return
    }
    showToast('已取消交易')
    setConfirmError(null)
    setLocalError(null)
    closeConfirm()
  }

  const title = intent ? (intent.kind === 'payment' ? '确认支付订单' : '确认转账') : '确认交易'
  const payer = intent
    ? { name: intent.fromDisplayName || intent.fromUsername, username: intent.fromUsername }
    : { name: '当前账号', username: '' }
  const payee = intent
    ? { name: intent.toDisplayName || intent.toUsername, username: intent.toUsername }
    : { name: '—', username: '' }

  return createPortal(
    <div className={`${styles.overlay} ${styles.overlayConfirm}`} data-testid="trade-confirm-layer">
      <div
        className={styles.confirmCard}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid="trade-confirm-card"
      >
        <div className={styles.confirmHeader}>
          <div>
            <h2 className={styles.confirmTitle}>{title}</h2>
            <p className={styles.confirmSub}>
              来源：{confirmSourceLabel(source)} · 交易 ID：{intentId}
            </p>
          </div>
          <IconButton
            icon={<IconCloseOutline16 />}
            tooltip="关闭"
            aria-label="关闭"
            data-testid="trade-confirm-close"
            onClick={dismiss}
          />
        </div>

        <div className={styles.confirmBadges}>
          <span className={styles.badge}>{intent ? intentKindLabel(intent.kind) : '交易摘要'}</span>
          <span className={styles.badge}>来源：{confirmSourceLabel(source)}</span>
          {intent ? <span className={styles.badge}>待确认</span> : null}
        </div>

        {missingIntent ? (
          <>
            <div className={styles.errorBox} data-testid="trade-confirm-missing-intent">
              <p className={styles.error}>
                该交易来自交易记录摘要，缺少待签名确认信息，无法在此直接确认。请从交易记录取消后重新发起以获取确认信息。
              </p>
            </div>
            {summary ? <p className={styles.confirmNotice}>{summary}</p> : null}
            <p className={styles.confirmNotice}>
              交易密码仅用于在本机派生密钥并签名确认，不会发送到服务器。
            </p>
          </>
        ) : (
          <>
            <div className={styles.confirmFlow}>
              <div className={styles.confirmParty}>
                <span className={styles.confirmPartyLabel}>付款方</span>
                <span className={styles.confirmPartyName}>{payer.name}</span>
                {payer.username ? (
                  <span className={styles.confirmPartyHandle}>@{payer.username}</span>
                ) : null}
              </div>
              <div className={styles.confirmArrow} aria-hidden="true">
                →
              </div>
              <div className={styles.confirmParty}>
                <span className={styles.confirmPartyLabel}>收款方</span>
                <span className={styles.confirmPartyName}>{payee.name}</span>
                {payee.username ? (
                  <span className={styles.confirmPartyHandle}>@{payee.username}</span>
                ) : null}
              </div>
            </div>

            <div className={styles.confirmAmount} data-testid="trade-confirm-amount">
              <span className={styles.confirmAmountLabel}>金额</span>
              <span className={styles.confirmAmountValue}>{formatPoints(intent.amountCents)}</span>
            </div>

            <div className={styles.confirmRows}>
              {intent.memo && !/^order:[0-9a-f-]{36}$/i.test(intent.memo) ? (
                <div className={styles.confirmRow}>
                  <span className={styles.confirmRowLabel}>备注</span>
                  <span className={styles.confirmRowValue}>{intent.memo}</span>
                </div>
              ) : null}
              {summary ? (
                <div className={styles.confirmRow}>
                  <span className={styles.confirmRowLabel}>摘要</span>
                  <span className={styles.confirmRowValue}>{summary}</span>
                </div>
              ) : null}
              {orderId || intent.refOrderId || order ? (
                <div className={styles.confirmRow}>
                  <span className={styles.confirmRowLabel}>关联订单</span>
                  <span className={styles.confirmRowValue} data-testid="trade-confirm-order">
                    {order
                      ? `${order.productName} · ${formatPoints(order.priceCents)} · ${orderStatusLabel(order.status)}`
                      : orderId || intent.refOrderId || '—'}
                  </span>
                </div>
              ) : null}
              <div className={styles.confirmRow}>
                <span className={styles.confirmRowLabel}>收款方账号</span>
                <span className={styles.confirmRowValue}>{intent.toAccountId || '—'}</span>
              </div>
              <div className={styles.confirmRow}>
                <span className={styles.confirmRowLabel}>创建时间</span>
                <span className={styles.confirmRowValue}>{formatTime(intent.createdAt)}</span>
              </div>
              <div className={styles.confirmRow}>
                <span className={styles.confirmRowLabel}>确认有效期</span>
                <span className={styles.confirmRowValue} data-testid="trade-confirm-expiry">
                  {remainingText ?? '—'}
                  {intent.expiresAt ? `（${formatTime(intent.expiresAt)} 前）` : ''}
                </span>
              </div>
            </div>

            <p className={styles.confirmNotice}>
              交易密码用于本地签名，不会发送到服务器；请核对收款方与金额后再确认。
            </p>
          </>
        )}

        {combinedError ? (
          <div className={styles.errorBox} role="alert" data-testid="trade-confirm-error">
            <p className={styles.error}>{combinedError}</p>
            {String(combinedError).includes('签名校验') || String(combinedError).includes('交易密码不正确') ? (
              <Button
                size="s"
                variant="outlined"
                data-testid="trade-confirm-relock"
                onClick={() => {
                  lockTrade()
                  requireUnlockedForConfirm(intentId)
                }}
              >
                重新输入交易密码
              </Button>
            ) : null}
          </div>
        ) : null}

        {!missingIntent ? (
          <div className={styles.confirmActions}>
            <Button
              variant="outlined"
              data-testid="trade-confirm-cancel"
              disabled={busy !== null}
              onClick={dismiss}
            >
              关闭
            </Button>
            <Button
              variant="dangerOutlined"
              data-testid="trade-confirm-cancel-intent"
              disabled={busy !== null}
              onClick={() => void onCancelIntent()}
            >
              {busy === 'cancel' ? '取消中…' : '取消交易'}
            </Button>
            <Button
              data-testid="trade-confirm-submit"
              disabled={busy !== null || passwordOpen}
              onClick={() => void onConfirm()}
            >
              {busy === 'confirm' ? '确认中…' : '确认交易'}
            </Button>
          </div>
        ) : (
          <div className={styles.confirmActions}>
            <Button
              variant="outlined"
              data-testid="trade-confirm-cancel"
              disabled={busy !== null}
              onClick={dismiss}
            >
              关闭
            </Button>
            <Button
              variant="dangerOutlined"
              data-testid="trade-confirm-cancel-intent"
              disabled={busy !== null}
              onClick={() => void onCancelIntent()}
            >
              {busy === 'cancel' ? '取消中…' : '取消交易并关闭'}
            </Button>
          </div>
        )}
      </div>
    </div>,
    document.body
  )
}

type PendingAction = 'confirm_intent' | 'decrypt_order' | 'deliver_order' | 'read_delivery'

/** 密码对话框提交成功后的续跑：确认意图 / 解密订单 / 读取交付 / 提示再次发货 */
const continueAfterUnlock = async (pending: {
  pendingAction?: PendingAction
  orderId?: string
}) => {
  const { pendingAction, orderId } = pending
  if (pendingAction === 'confirm_intent') {
    const intent = useTradeStore.getState().confirmDialog?.intent
    if (!intent) {
      return
    }
    const result = await confirmIntent(intent)
    if (result.ok) {
      showToast('交易已完成')
      setConfirmError(null)
      closeConfirm()
    } else if (!result.locked) {
      setConfirmError(normalizePasswordError(result.error))
    }
    return
  }
  if (pendingAction === 'decrypt_order' && orderId) {
    const order =
      (await getOrder(orderId)) ?? useTradeStore.getState().orders.find((item) => item.id === orderId)
    if (!order) {
      showToast('订单不存在或无权查看')
      return
    }
    const result = await decryptOrderInput(order, { openDialog: false })
    if (result.ok) {
      setDecryptedInput({ orderId: result.orderId, data: result.data })
      showToast('已解密买家输入')
    } else if (!result.locked) {
      showToast(result.error)
    }
    return
  }
  if (pendingAction === 'read_delivery' && orderId) {
    const result = await readOrderDelivery(orderId, { openDialog: false })
    if (result.ok) {
      setDeliveryResult({ orderId: result.orderId, data: result.data })
      showToast('已读取发货结果')
    } else if (!result.locked) {
      showToast(result.error)
    }
    return
  }
  if (pendingAction === 'deliver_order') {
    showToast('已解锁，请再次点击发货')
  }
}

/** 仅关闭密码对话框，保留确认图层 */
const closePasswordDialogOnly = () => {
  setPasswordDialogError(null)
  useTradeStore.setState({ passwordDialog: null })
}

const PasswordDialog = () => {
  const passwordDialog = useTradeStore((state) => state.passwordDialog)
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [oldPassword, setOldPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [newPasswordConfirm, setNewPasswordConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const busyRef = useRef(busy)
  busyRef.current = busy

  // 打开/切换模式时清空输入与错误
  const dialogMode = passwordDialog?.mode
  const dialogIntentId = passwordDialog?.intentId
  const dialogOrderId = passwordDialog?.orderId
  const dialogReason = passwordDialog?.reason
  useEffect(() => {
    setPassword('')
    setConfirmPassword('')
    setOldPassword('')
    setNewPassword('')
    setNewPasswordConfirm('')
    setLocalError(null)
    setBusy(false)
  }, [dialogMode, dialogIntentId, dialogOrderId, dialogReason])

  // Esc 关闭密码对话框（确认图层保持）
  useEffect(() => {
    if (!passwordDialog) {
      return
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busyRef.current) {
        closePasswordDialogOnly()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [passwordDialog])

  if (!passwordDialog) {
    return null
  }

  const mode = passwordDialog.mode
  const errorText = localError ?? passwordDialog.error ?? null

  const close = () => {
    if (busy) {
      return
    }
    setLocalError(null)
    closePasswordDialogOnly()
  }

  const finishAndContinue = async (pending: {
    pendingAction?: PendingAction
    orderId?: string
  }) => {
    setPassword('')
    setConfirmPassword('')
    setOldPassword('')
    setNewPassword('')
    setNewPasswordConfirm('')
    setLocalError(null)
    if (useTradeStore.getState().passwordDialog) {
      useTradeStore.setState({ passwordDialog: null })
    }
    await continueAfterUnlock(pending)
  }

  const submit = async () => {
    if (busy) {
      return
    }
    setLocalError(null)
    setPasswordDialogError(null)
    if (mode === 'set') {
      const problem = validateTradePassword(password)
      if (problem) {
        setLocalError(problem)
        return
      }
      if (password !== confirmPassword) {
        setLocalError('两次输入的交易密码不一致')
        return
      }
      setBusy(true)
      const result = await setTradePassword(password)
      setBusy(false)
      if (!result.ok) {
        setLocalError(result.error ?? '设置交易密码失败')
        return
      }
      showToast('交易密码已设置')
      await finishAndContinue({ ...passwordDialog })
      return
    }
    if (mode === 'rotate') {
      const problem = validateTradePassword(newPassword)
      if (problem) {
        setLocalError(problem)
        return
      }
      if (newPassword !== newPasswordConfirm) {
        setLocalError('两次输入的新交易密码不一致')
        return
      }
      if (!oldPassword) {
        setLocalError('请输入旧交易密码')
        return
      }
      setBusy(true)
      const result = await rotateTradePassword(oldPassword, newPassword)
      setBusy(false)
      if (!result.ok) {
        setLocalError(normalizePasswordError(result.error))
        return
      }
      showToast('交易密码已修改并更新公钥')
      setOldPassword('')
      setNewPassword('')
      setNewPasswordConfirm('')
      closePasswordDialogOnly()
      return
    }
    // unlock / confirm
    if (!password) {
      setLocalError('请输入交易密码')
      return
    }
    setBusy(true)
    const intent = useTradeStore.getState().confirmDialog?.intent ?? null
    if (mode === 'confirm' && intent && passwordDialog.pendingAction === 'confirm_intent') {
      // 一次完成解锁 + 签名确认
      const result = await confirmIntent(intent, password)
      setBusy(false)
      if (!result.ok) {
        setLocalError(normalizePasswordError(result.error))
        return
      }
      showToast('交易已完成')
      setPassword('')
      setConfirmError(null)
      closeConfirm()
      if (useTradeStore.getState().passwordDialog) {
        useTradeStore.setState({ passwordDialog: null })
      }
      return
    }
    const result = await unlockTrade(password)
    setBusy(false)
    if (!result.ok) {
      setLocalError(normalizePasswordError(result.error))
      return
    }
    showToast('交易密码已解锁')
    await finishAndContinue({ ...passwordDialog })
  }

  const title =
    mode === 'set'
      ? '设置交易密码'
      : mode === 'rotate'
        ? '修改交易密码'
        : mode === 'confirm'
          ? '输入交易密码确认交易'
          : '解锁交易密码'

  return createPortal(
    <div className={`${styles.overlay} ${styles.overlayPassword}`} data-testid="trade-password-dialog-layer">
      <div
        className={styles.passwordDialog}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid="trade-password-dialog"
        data-mode={mode}
      >
        <div className={styles.passwordHeader}>
          <h2 className={styles.passwordTitle}>{title}</h2>
          <IconButton
            icon={<IconCloseOutline16 />}
            tooltip="关闭"
            aria-label="关闭"
            data-testid="trade-password-close"
            onClick={close}
          />
        </div>

        {passwordDialog.reason ? (
          <p className={styles.passwordReason} data-testid="trade-password-reason">
            {passwordDialog.reason}
          </p>
        ) : null}

        {mode === 'set' ? (
          <>
            <p className={styles.notice}>
              交易密码只在本机派生密钥，服务端只保存公钥；忘记只能重置/轮换。密码至少 8 位。
            </p>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>交易密码（至少 8 位）</span>
              <input
                className={styles.input}
                type="password"
                autoComplete="new-password"
                data-testid="trade-password-input"
                aria-label="交易密码"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    void submit()
                  }
                }}
              />
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>再次输入交易密码</span>
              <input
                className={styles.input}
                type="password"
                autoComplete="new-password"
                data-testid="trade-password-confirm-input"
                aria-label="确认交易密码"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    void submit()
                  }
                }}
              />
            </label>
          </>
        ) : null}

        {mode === 'rotate' ? (
          <>
            <p className={styles.notice}>
              修改交易密码会用旧密码签名授权轮换，成功后更新公钥并立即用新密钥解锁。
            </p>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>旧交易密码</span>
              <input
                className={styles.input}
                type="password"
                autoComplete="current-password"
                data-testid="trade-old-password-input"
                aria-label="旧交易密码"
                value={oldPassword}
                onChange={(event) => setOldPassword(event.target.value)}
              />
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>新交易密码（至少 8 位）</span>
              <input
                className={styles.input}
                type="password"
                autoComplete="new-password"
                data-testid="trade-new-password-input"
                aria-label="新交易密码"
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
              />
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>再次输入新交易密码</span>
              <input
                className={styles.input}
                type="password"
                autoComplete="new-password"
                data-testid="trade-new-password-confirm-input"
                aria-label="确认新交易密码"
                value={newPasswordConfirm}
                onChange={(event) => setNewPasswordConfirm(event.target.value)}
              />
            </label>
          </>
        ) : null}

        {mode === 'unlock' || mode === 'confirm' ? (
          <>
            <p className={styles.notice}>交易密码仅在本机用于派生密钥，不会发送到服务器。</p>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>交易密码</span>
              <input
                className={styles.input}
                type="password"
                autoComplete="current-password"
                data-testid="trade-password-input"
                aria-label="交易密码"
                autoFocus
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    void submit()
                  }
                }}
              />
            </label>
          </>
        ) : null}

        {errorText ? (
          <p className={styles.error} role="alert" data-testid="trade-password-error">
            {errorText}
          </p>
        ) : null}

        <div className={styles.buttonRow}>
          <Button
            variant="outlined"
            data-testid="trade-password-cancel"
            disabled={busy}
            onClick={close}
          >
            取消
          </Button>
          <Button data-testid="trade-password-submit" disabled={busy} onClick={() => void submit()}>
            {busy
              ? '处理中…'
              : mode === 'set'
                ? '设置交易密码'
                : mode === 'rotate'
                  ? '确认修改'
                  : mode === 'confirm'
                    ? '确认交易'
                    : '解锁'}
          </Button>
        </div>
      </div>
    </div>,
    document.body
  )
}

export const TradeDialogs = () => (
  <>
    <ConfirmLayer />
    <PasswordDialog />
  </>
)
