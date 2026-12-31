import { useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import { useTranslate } from '../../i18n/index.js'
import type { Session } from '../../services/chat/types.js'
import { computeContextUsage } from '../../services/chat/contextUsage.js'
import { estimateContextOverheadTokens } from '../../services/chat/store.js'
import { useSettings } from '../../services/settings.js'
import { getModelOption, useRuntimeConfig } from '../../services/config.js'
import { useAnchoredPosition, useDismiss } from '../base/anchored.js'
import styles from './ContextStatusBar.module.css'

const RING_RADIUS = 8
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

/** token 数紧凑格式化：< 1000 原样；< 1M 用 K（1 位小数）；否则 M */
export const formatTokens = (tokens: number): string => {
  if (!Number.isFinite(tokens) || tokens < 0) {
    return '0'
  }
  if (tokens < 1000) {
    return String(Math.round(tokens))
  }
  if (tokens < 1_000_000) {
    const k = tokens / 1000
    return `${k >= 100 ? Math.round(k) : Math.round(k * 10) / 10}K`
  }
  return `${Math.round((tokens / 1_000_000) * 10) / 10}M`
}

/**
 * 会话底部状态栏：左侧保留「内容由 AI 生成，请仔细甄别」提示，
 * 右侧上下文占用（SVG 环形进度 + 百分比 / used/max 文本）；点击或 hover 展开浮层明细。
 * 参考 shadcn ai-elements Context（进度环 + HoverCard/Progress）结构，用本仓 base 组件与令牌实现。
 */
export const ContextStatusBar = ({ session }: { session: Session }) => {
  const t = useTranslate()
  const config = useRuntimeConfig((state) => state.config)
  const settingSearch = useSettings((state) => state.search)
  const modelOption = getModelOption(config, config?.model)
  const maxContextTokens = modelOption?.maxContextTokens ?? null
  // 按最后一条 assistant 回复实际的 search 开关估算工具开销（缺省回退全局设置）
  const lastAssistantSearch = useMemo(() => {
    for (let i = session.messages.length - 1; i >= 0; i -= 1) {
      const message = session.messages[i]
      if (message?.role === 'assistant' && typeof message.search === 'boolean') {
        return message.search
      }
    }
    return undefined
  }, [session.messages])
  const search = lastAssistantSearch ?? settingSearch
  // 固定开销（系统提示词 + 当前工具定义 JSON 估算；随小程序实例/搜索开关变化）
  const overheadTokens = useMemo(
    () => estimateContextOverheadTokens(session.id, search),
    [session.id, search]
  )

  const usage = useMemo(
    () =>
      computeContextUsage(session, {
        maxContextTokens,
        overheadTokens,
        model: config?.model,
      }),
    [session, maxContextTokens, overheadTokens, config?.model]
  )
  // 浮层模型名展示
  const modelName = modelOption?.displayName ?? modelOption?.id ?? config?.model ?? '—'

  const [open, setOpen] = useState(false)
  // hover 打开后点击不 toggle 关闭（点按钮保持打开；键盘/无 hover 点击可 toggle）
  const hoveredRef = useRef(false)
  const anchorRef = useRef<HTMLButtonElement>(null)
  const floatingRef = useRef<HTMLDivElement>(null)
  const { position } = useAnchoredPosition<HTMLButtonElement, HTMLDivElement>(open, {
    side: 'top',
    align: 'end',
    offset: 8,
    maxHeight: 360,
  })
  useDismiss(open, [anchorRef, floatingRef], () => setOpen(false))
  const popoverId = useId()

  // 浮层内进度条百分比（无上限时仅显示估算）
  const ringPercent = usage.percent
  const dash = ringPercent === null ? 0 : Math.max(0, Math.min(100, ringPercent)) / 100
  const titleId = `${popoverId}-title`

  const compactText = ringPercent !== null ? `${ringPercent}%` : `${formatTokens(usage.usedTokens)}`
  const fullText =
    usage.maxTokens !== null
      ? `${formatTokens(usage.usedTokens)} / ${formatTokens(usage.maxTokens)}`
      : `${formatTokens(usage.usedTokens)}`
  const ariaLabel = `${t('contextUsageButton')} ${compactText}`

  return (
    <div className={styles.bar} data-testid="session-status-bar">
      <span className={styles.caveat}>{t('contentCaveat')}</span>
      <button
        ref={anchorRef}
        type="button"
        className={styles.button}
        data-testid="context-usage-button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-label={ariaLabel}
        title={ariaLabel}
        onClick={() => {
          if (hoveredRef.current) {
            setOpen(true)
          } else {
            setOpen((value) => !value)
          }
        }}
        onMouseEnter={() => {
          hoveredRef.current = true
          setOpen(true)
        }}
        onMouseLeave={(event) => {
          hoveredRef.current = false
          const next = event.relatedTarget as Node | null
          if (!next || (!floatingRef.current?.contains(next) && !anchorRef.current?.contains(next))) {
            setOpen(false)
          }
        }}
      >
        <svg
          className={styles.ring}
          data-testid="context-usage-ring"
          viewBox="0 0 20 20"
          width="20"
          height="20"
          aria-hidden="true"
          data-percent={ringPercent ?? ''}
        >
          <circle className={styles.ringTrack} cx="10" cy="10" r={RING_RADIUS} fill="none" strokeWidth="2.5" />
          {ringPercent !== null ? (
            <circle
              className={styles.ringValue}
              cx="10"
              cy="10"
              r={RING_RADIUS}
              fill="none"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeDasharray={`${(RING_CIRCUMFERENCE * Math.min(1, dash)).toFixed(2)} ${RING_CIRCUMFERENCE.toFixed(2)}`}
              transform="rotate(-90 10 10)"
            />
          ) : null}
        </svg>
        <span className={styles.compact}>{compactText}</span>
        {usage.maxTokens !== null ? (
          <span className={styles.full}>{fullText}</span>
        ) : null}
      </button>
      {open
        ? createPortal(
            <div
              ref={floatingRef}
              id={popoverId}
              role="dialog"
              aria-labelledby={titleId}
              className={clsx(styles.popover, styles.popoverPosition)}
              data-testid="context-usage-popover"
              style={position ?? { top: 0, left: 0, visibility: 'hidden' }}
              onMouseEnter={() => setOpen(true)}
              onMouseLeave={(event) => {
                const next = event.relatedTarget as Node | null
                if (!next || (!anchorRef.current?.contains(next) && !floatingRef.current?.contains(next))) {
                  hoveredRef.current = false
                  setOpen(false)
                }
              }}
            >
              <div id={titleId} className={styles.popoverTitle}>
                {t('contextUsageTitle')}
              </div>
              {usage.maxTokens !== null ? (
                <>
                  <div
                    className={styles.progress}
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={ringPercent ?? 0}
                    aria-label={t('contextUsageTitle')}
                    data-testid="context-usage-progress"
                  >
                    <div
                      className={styles.progressBar}
                      style={{ width: `${ringPercent ?? 0}%` }}
                      data-testid="context-usage-progress-bar"
                    />
                  </div>
                  <div className={styles.rows}>
                    <div className={styles.row}>
                      <span className={styles.rowLabel}>{t('contextUsageUsed')}</span>
                      <span className={styles.rowValue}>{formatTokens(usage.usedTokens)}</span>
                    </div>
                    <div className={styles.row}>
                      <span className={styles.rowLabel}>{t('contextUsageMax')}</span>
                      <span className={styles.rowValue}>{formatTokens(usage.maxTokens)}</span>
                    </div>
                    <div className={styles.row}>
                      <span className={styles.rowLabel}>{t('contextUsageMessages')}</span>
                      <span className={styles.rowValue}>
                        {formatTokens(usage.messagesTokens)} · {usage.messageCount}
                      </span>
                    </div>
                    <div className={styles.row}>
                      <span className={styles.rowLabel}>{t('contextUsageOverhead')}</span>
                      <span className={styles.rowValue}>{formatTokens(usage.overheadTokens)}</span>
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div className={styles.rows}>
                    <div className={styles.row}>
                      <span className={styles.rowLabel}>{t('contextUsageUsed')}</span>
                      <span className={styles.rowValue}>{formatTokens(usage.usedTokens)}</span>
                    </div>
                    <div className={styles.row}>
                      <span className={styles.rowLabel}>{t('contextUsageMax')}</span>
                      <span className={styles.rowValue}>{t('contextUsageUnknown')}</span>
                    </div>
                    <div className={styles.row}>
                      <span className={styles.rowLabel}>{t('contextUsageMessages')}</span>
                      <span className={styles.rowValue}>
                        {formatTokens(usage.messagesTokens)} · {usage.messageCount}
                      </span>
                    </div>
                    <div className={styles.row}>
                      <span className={styles.rowLabel}>{t('contextUsageOverhead')}</span>
                      <span className={styles.rowValue}>{formatTokens(usage.overheadTokens)}</span>
                    </div>
                  </div>
                </>
              )}
              {usage.lastUsage ? (
                <div className={styles.usageSection} data-testid="context-usage-last-usage">
                  <div className={styles.usageTitle}>{t('contextUsageLastReply')}</div>
                  <div className={styles.rows}>
                    <div className={styles.row}>
                      <span className={styles.rowLabel}>{t('contextUsageInput')}</span>
                      <span className={styles.rowValue}>{formatTokens(usage.lastUsage.input_tokens)}</span>
                    </div>
                    <div className={styles.row}>
                      <span className={styles.rowLabel}>{t('contextUsageOutput')}</span>
                      <span className={styles.rowValue}>{formatTokens(usage.lastUsage.output_tokens)}</span>
                    </div>
                    <div className={styles.row}>
                      <span className={styles.rowLabel}>{t('contextUsageCacheRead')}</span>
                      <span className={styles.rowValue}>{formatTokens(usage.lastUsage.cache_read_input_tokens)}</span>
                    </div>
                    <div className={styles.row}>
                      <span className={styles.rowLabel}>{t('contextUsageCacheWrite')}</span>
                      <span className={styles.rowValue}>{formatTokens(usage.lastUsage.cache_creation_input_tokens)}</span>
                    </div>
                  </div>
                </div>
              ) : null}
              <div className={styles.row}>
                <span className={styles.rowLabel}>{t('contextUsageModel')}</span>
                <span className={styles.rowValue}>{modelName}</span>
              </div>
              <div className={styles.estimateNote}>{t('contextUsageEstimateNote')}</div>
            </div>,
            document.body
          )
        : null}
    </div>
  )
}
