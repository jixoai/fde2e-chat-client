import clsx from 'clsx'
import { memo, useCallback, useId, useState, type ReactElement } from 'react'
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
  IconChevronDownOutline14,
  IconChevronRightOutline14,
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
 * 小程序通知卡片（FDE2E_HOST.notify 协议 v2 → UserMessage.notice）：
 * - 卡片头：应用图标 + 应用名（小字 appName）+ 事件/工具名（粗体 name，如「黑方落子」）+ kind 状态图标；
 *   若 name 与 appName 相同（历史记录/极端情况）只显示一次，不重复；
 * - 主文案行（手风琴触发器）：显示 shortDescription 优先，否则 text，否则 description；
 *   点击主文案行展开/收起完整 description（aria-expanded，独立按钮，stopPropagation 不触发整卡聚焦）；
 * - 整张卡片点击聚焦该通知对应的运行实例并打开面板（instanceId UUID 优先；旧记录缺省按 appId 在会话内解析）；
 *   实例不存在时 data-clickable=0 不可点击；
 * - `command`（给模型的指令）绝不渲染。
 */
const MiniAppNoticeCardBody = memo(function MiniAppNoticeCardBody({
  sessionId,
  notice,
}: {
  sessionId: string
  notice: UserNotice
}) {
  const t = useTranslate()
  const [expanded, setExpanded] = useState(false)
  const kind: UserNoticeKind = notice.kind ?? 'info'
  const Icon = KIND_ICON[kind] ?? KIND_ICON.info
  const appName = notice.appName || notice.app
  // 协议 v2 字段 + 历史旧记录兼容（title→name、text→description）
  const name = (notice.name || notice.title || '').trim()
  const description = (notice.description || notice.text || '').trim()
  const shortText = (notice.shortDescription || notice.text || description).trim()
  const showTitle = name !== '' && name !== appName
  // 手风琴仅当存在与短文案不同的完整 description 时才可展开
  const hasMore = description !== '' && description !== shortText
  const accordionLabel = expanded ? t('miniAppNoticeCollapse') : t('miniAppNoticeExpand')
  const focusInstance = useCallback(() => {
    const list = getSessionInstances(sessionId)
    // UUID 优先（多实例并发精确路由）；旧记录只有 app 时在会话内按 appId 解析
    const instance = notice.instanceId
      ? list.find((item) => item.instanceId === notice.instanceId)
      : list.find((item) => item.appId === notice.app)
    if (!instance) {
      return
    }
    if (focusMiniAppInstance(instance.instanceId)) {
      setMiniAppPanelOpen(true)
    }
  }, [sessionId, notice.instanceId, notice.app])
  // 订阅实例变化：实例停止/重开时卡片可点击态实时更新（点击时仍按最新实例解析）
  const clickable = useMiniApp((state) =>
    (state.instances[sessionId] ?? []).some((item) =>
      notice.instanceId ? item.instanceId === notice.instanceId : item.appId === notice.app
    )
  )
  const toggleAccordion = useCallback((event: { stopPropagation: () => void }) => {
    event.stopPropagation()
    if (!hasMore) {
      return
    }
    setExpanded((value) => !value)
  }, [hasMore])
  // P2-8：每卡唯一 id（aria-controls 仅指向真实存在的 description 节点）
  const uid = useId()
  const descriptionId = `miniapp-notice-description-${uid.replace(/[^A-Za-z0-9_-]/g, '')}`
  const ariaLabel = name && name !== appName
    ? t('miniAppNoticeAriaLabelWithName', { app: appName, name })
    : t('miniAppNoticeAriaLabel', { app: appName })
  return (
    <div
      role="button"
      tabIndex={clickable ? 0 : -1}
      className={clsx(
        styles.card,
        styles[`kind_${kind}`],
        clickable && styles.clickable
      )}
      data-testid="miniapp-notice-card"
      data-kind={kind}
      data-app={notice.app}
      data-app-name={appName}
      data-notice-name={name}
      data-instance-id={notice.instanceId ?? ''}
      data-clickable={clickable ? '1' : '0'}
      aria-label={ariaLabel}
      aria-disabled={clickable ? undefined : true}
      onClick={focusInstance}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) {
          return
        }
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          focusInstance()
        }
      }}
    >
      <span className={styles.header}>
        <span className={styles.appIcon} aria-hidden="true">
          <IconAppOutline16 />
        </span>
        <span className={styles.headText}>
          <span className={styles.appName} data-testid="miniapp-notice-app">
            {appName}
          </span>
          {showTitle ? (
            <span className={styles.title} data-testid="miniapp-notice-title">
              {name}
            </span>
          ) : null}
        </span>
        <span className={styles.kindIcon} aria-hidden="true">
          <Icon />
        </span>
      </span>
      {hasMore ? (
        <button
          type="button"
          className={styles.shortRow}
          data-testid="miniapp-notice-toggle"
          aria-expanded={expanded}
          aria-controls={hasMore && expanded ? descriptionId : undefined}
          aria-label={accordionLabel}
          onClick={toggleAccordion}
        >
          <span className={styles.text} data-testid="miniapp-notice-short">
            {shortText}
          </span>
          {/* 兼容旧 testid：主文案同时标记 miniapp-notice-text（不渲染 command） */}
          <span hidden data-testid="miniapp-notice-text">
            {shortText}
          </span>
          <span className={clsx(styles.chevron, expanded && styles.chevronOpen)} aria-hidden="true">
            {expanded ? <IconChevronDownOutline14 /> : <IconChevronRightOutline14 />}
          </span>
        </button>
      ) : (
        <span className={styles.text} data-testid="miniapp-notice-short">
          {shortText}
          <span hidden data-testid="miniapp-notice-text">
            {shortText}
          </span>
        </span>
      )}
      {hasMore && expanded ? (
        <span id={descriptionId} className={styles.description} data-testid="miniapp-notice-description">
          {description}
        </span>
      ) : null}
    </div>
  )
})

export const MiniAppNoticeCard = memo(function MiniAppNoticeCard({
  sessionId,
  notice,
}: {
  sessionId: string
  notice: UserNotice
}) {
  // 防御性：hidden 通知（协议 v3）仅供模型消费，正常已由 MessageList 过滤，不渲染卡片
  if (notice.hidden) {
    return null
  }
  return <MiniAppNoticeCardBody sessionId={sessionId} notice={notice} />
})
