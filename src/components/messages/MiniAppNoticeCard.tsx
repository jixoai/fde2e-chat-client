import clsx from 'clsx'
import { memo, useCallback, type ReactElement } from 'react'
import { useTranslate } from '../../i18n/index.js'
import {
  focusMiniAppInstance,
  getSessionInstances,
  setMiniAppPanelOpen,
  useMiniApp,
} from '../../services/miniapp/host.js'
import type { UserNotice, UserNoticeKind } from '../../services/chat/types.js'
import {
  IconAppOutline16,
  IconNoticeHintOutline16,
  IconNoticeMoveOutline16,
  IconNoticeResultOutline16,
  IconWarningOutline16,
} from '../base/icons.js'
import styles from './MiniAppNoticeCard.module.css'

const KIND_ICON: Record<UserNoticeKind, () => ReactElement> = {
  info: () => <IconAppOutline16 />,
  move: () => <IconNoticeMoveOutline16 />,
  result: () => <IconNoticeResultOutline16 />,
  hint: () => <IconNoticeHintOutline16 />,
  error: () => <IconWarningOutline16 />,
}

/**
 * 小程序通知卡片（FDE2E_HOST.notify → UserMessage.notice）：
 * - 卡片头：应用图标 + 应用名（appName）+ 标题 + kind 状态图标；
 * - 正文只显示给用户看的 `text`；`command`（给模型的指令）绝不渲染；
 * - 点击聚焦该会话中仍在运行的实例并打开面板；实例不可用时无操作。
 */
export const MiniAppNoticeCard = memo(function MiniAppNoticeCard({
  sessionId,
  notice,
}: {
  sessionId: string
  notice: UserNotice
}) {
  const t = useTranslate()
  const kind: UserNoticeKind = notice.kind ?? 'info'
  const Icon = KIND_ICON[kind] ?? KIND_ICON.info
  const appName = notice.appName || notice.app
  const focusInstance = useCallback(() => {
    const instance = getSessionInstances(sessionId).find((item) => item.appId === notice.app)
    if (!instance) {
      return
    }
    if (focusMiniAppInstance(instance.instanceId)) {
      setMiniAppPanelOpen(true)
    }
  }, [sessionId, notice.app])
  // 订阅实例变化：实例停止/重开时卡片可点击态实时更新（点击时仍按最新实例解析）
  const clickable = useMiniApp(
    (state) => (state.instances[sessionId] ?? []).some((item) => item.appId === notice.app)
  )
  return (
    <button
      type="button"
      className={clsx(
        styles.card,
        styles[`kind_${kind}`],
        clickable && styles.clickable
      )}
      data-testid="miniapp-notice-card"
      data-kind={kind}
      data-app={notice.app}
      data-app-name={appName}
      data-clickable={clickable ? '1' : '0'}
      aria-label={t('miniAppNoticeAriaLabel', { app: appName })}
      onClick={focusInstance}
    >
      <span className={styles.header}>
        <span className={styles.appIcon} aria-hidden="true">
          <IconAppOutline16 />
        </span>
        <span className={styles.headText}>
          <span className={styles.appName} data-testid="miniapp-notice-app">
            {appName}
          </span>
          {notice.title ? (
            <span className={styles.title} data-testid="miniapp-notice-title">
              {notice.title}
            </span>
          ) : null}
        </span>
        <span className={styles.kindIcon} aria-hidden="true">
          <Icon />
        </span>
      </span>
      <span className={styles.text} data-testid="miniapp-notice-text">
        {notice.text}
      </span>
    </button>
  )
})
