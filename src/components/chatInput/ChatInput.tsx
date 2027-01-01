import clsx from 'clsx'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  IconGlobeLanguageOutline14,
  IconPaperclipOutline16,
  IconSendOutline16,
  IconStopFill16,
  IconThinkOutline14,
} from '../base/icons.js'
import { setSearch, setThinking, useSettings } from '../../services/settings.js'
import { useIsMobile } from '../../app/viewport.js'
import { sendMessage, stopReply, useChatStore } from '../../services/chat/store.js'
import {
  addDraftFiles,
  EMPTY_DRAFT,
  getDraft,
  prepareDraftMessage,
  removeDraftAttachment,
  setDraftText,
  useDrafts,
} from '../../services/chat/drafts.js'
import { IconButton } from '../base/IconButton.js'
import { Tooltip } from '../base/Tooltip.js'
import { DragMask, useFileDrop } from './DragMask.js'
import { showToast } from '../base/toastState.js'
import { ACCEPT } from '../../services/attachments.js'
import { DraftAttachments } from './DraftAttachments.js'
import { useTranslate } from '../../i18n/index.js'
import { ModelPicker } from '../settings/ModelPicker.js'
import { getModelOption, useRuntimeConfig } from '../../services/config.js'
import {
  applySessionCompletion,
  filterSessionCandidates,
  findSessionCompletionTrigger,
  type SessionCompletionTrigger,
} from '../../services/chat/sessionRefInput.js'
import { SessionCompletionList } from './SessionCompletionList.js'
import styles from './ChatInput.module.css'

/** 输入框：自适应高度的文本框 + 文件 + 深度思考与智能搜索开关 + 发送 / 停止 */
export const ChatInput = memo(function ChatInput({ sessionId }: { sessionId: string | null }) {
  // 切换目标时释放 DOM 状态；文字与附件由草稿服务保留。
  return <Input key={sessionId === null ? 'new' : `session:${sessionId}`} sessionId={sessionId} />
})

const Input = ({ sessionId }: { sessionId: string | null }) => {
  const t = useTranslate()
  const draft = useDrafts((state) => state.drafts.get(sessionId) ?? EMPTY_DRAFT)
  const { text, attachments } = draft
  const setText = (value: string) => setDraftText(sessionId, value)
  const draftReady = prepareDraftMessage(draft) !== null
  const streaming = useChatStore(
    (state) => sessionId !== null && Object.hasOwn(state.streaming, sessionId)
  )
  const thinking = useSettings((state) => state.thinking)
  const config = useRuntimeConfig((state) => state.config)
  // 当前模型的思考强度（仅用于提示，不改变开关交互；未配置时沿用原文案）
  const thinkingEffort = getModelOption(config)?.thinkingEffort
  const thinkTooltip = thinkingEffort
    ? t('deactivatedThinkTooltipWithEffort', { effort: thinkingEffort })
    : t('deactivatedThinkTooltip')
  const importingHistory = useChatStore((state) => state.importingHistory)
  const isMobile = useIsMobile()
  const search = useSettings((state) => state.search)
  const sessions = useChatStore((state) => state.sessions)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const textareaWrapperRef = useRef<HTMLDivElement>(null)
  const togglesRef = useRef<HTMLDivElement>(null)
  // `#` 会话补全：触发态来自当前光标；输入法组合中不查询/不提交。
  const [completionTrigger, setCompletionTrigger] = useState<SessionCompletionTrigger | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const composingRef = useRef(false)
  // Esc 关闭后保持关闭，直到触发签名变化（查询词/位置变化）或重新键入 `#`。
  const dismissedSignatureRef = useRef<string | null>(null)
  const triggerSignatureRef = useRef<string>('')
  const pendingCaretRef = useRef<number | null>(null)
  const completionItems = useMemo(
    () =>
      completionTrigger === null ? [] : filterSessionCandidates(sessions, completionTrigger.query),
    [completionTrigger, sessions]
  )
  const clampedActiveIndex =
    completionItems.length === 0 ? -1 : Math.min(activeIndex, completionItems.length - 1)

  const refreshCompletion = useCallback((value: string, caret: number) => {
    if (composingRef.current) {
      setCompletionTrigger(null)
      return
    }
    const trigger = findSessionCompletionTrigger(value, caret)
    if (!trigger) {
      dismissedSignatureRef.current = null
      triggerSignatureRef.current = ''
      setCompletionTrigger(null)
      return
    }
    const signature = `${trigger.start}\u0000${trigger.query}`
    if (dismissedSignatureRef.current === signature) {
      setCompletionTrigger(null)
      return
    }
    if (triggerSignatureRef.current !== signature) {
      triggerSignatureRef.current = signature
      setActiveIndex(0)
    }
    setCompletionTrigger(trigger)
  }, [])

  // 应用补全后等受控 textarea 的 value 更新完，再把焦点与光标放回引用末尾。
  useLayoutEffect(() => {
    const caret = pendingCaretRef.current
    if (caret === null) {
      return
    }
    pendingCaretRef.current = null
    const textarea = textareaRef.current
    if (!textarea) {
      return
    }
    textarea.focus({ preventScroll: true })
    textarea.setSelectionRange(caret, caret)
  }, [text])

  const dismissCompletion = useCallback(() => {
    if (completionTrigger !== null) {
      dismissedSignatureRef.current = `${completionTrigger.start}\u0000${completionTrigger.query}`
      triggerSignatureRef.current = ''
    }
    setCompletionTrigger(null)
  }, [completionTrigger])

  const applyCompletion = useCallback(
    (index: number) => {
      const candidate = completionItems[index]
      if (!candidate || completionTrigger === null) {
        return
      }
      const textarea = textareaRef.current
      const currentText = getDraft(sessionId).text
      const caret = textarea?.selectionStart ?? completionTrigger.end
      // 以最新草稿与光标重算触发区间，避免候选列表渲染期间的编辑造成错位。
      const trigger = findSessionCompletionTrigger(currentText, caret) ?? completionTrigger
      const next = applySessionCompletion(currentText, trigger, candidate, t('untitledChat'))
      dismissedSignatureRef.current = null
      triggerSignatureRef.current = ''
      pendingCaretRef.current = next.caret
      setCompletionTrigger(null)
      setDraftText(sessionId, next.text)
    },
    [completionItems, completionTrigger, sessionId, t]
  )

  // 点外关闭补全浮层（textarea 自身点击由 select/click 刷新）。
  useEffect(() => {
    if (completionTrigger === null) {
      return
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Element)) {
        setCompletionTrigger(null)
        return
      }
      if (target.closest('[data-testid="session-completion"]')) {
        return
      }
      if (target === textareaRef.current) {
        return
      }
      setCompletionTrigger(null)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [completionTrigger])

  useLayoutEffect(() => {
    const toggles = togglesRef.current
    if (!toggles) {
      return
    }

    const updateLabels = () => {
      toggles.classList.remove(styles.collapsedToggles)
      toggles.classList.toggle(styles.collapsedToggles, toggles.scrollWidth > toggles.clientWidth)
    }

    updateLabels()
    const observer = new ResizeObserver(updateLabels)
    observer.observe(toggles)
    return () => observer.disconnect()
  }, [t])

  const acceptFiles = (files: File[]) => {
    if (files.length === 0 || useChatStore.getState().importingHistory) {
      return
    }
    const error = addDraftFiles(sessionId, files)
    if (error) {
      showToast(error)
    }
  }
  const removeFile = useCallback(
    (id: string) => {
      if (!useChatStore.getState().importingHistory) {
        removeDraftAttachment(sessionId, id)
      }
    },
    [sessionId]
  )

  const dragging = useFileDrop(acceptFiles)

  // 排队、上传中或上传失败的附件都留在输入框，全部上传成功后才能发送
  const canSend = !importingHistory && !streaming && draftReady

  const send = () => {
    if (useChatStore.getState().importingHistory || !prepareDraftMessage(getDraft(sessionId))) {
      return
    }
    // 文本与附件由提交动作读取最新快照，不使用上一次渲染的草稿。
    if (!sendMessage(sessionId)) {
      return
    }
    dismissedSignatureRef.current = null
    triggerSignatureRef.current = ''
    setCompletionTrigger(null)
    if (isMobile) {
      textareaRef.current?.blur()
    } else {
      textareaRef.current?.focus()
    }
  }

  return (
    <div
      className={clsx(styles.wrapper, sessionId === null ? styles.home : styles.session)}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          textareaRef.current?.focus({ preventScroll: true })
        }
      }}
    >
      <DraftAttachments items={attachments} onRemove={removeFile} />
      <div ref={textareaWrapperRef} className={styles.textareaWrapper}>
        <textarea
          ref={textareaRef}
          className={styles.textarea}
          placeholder={t('chatInputPlaceholderChat')}
          rows={2}
          // 移动端不自动聚焦，避免一打开就弹出键盘
          autoFocus={!isMobile}
          disabled={importingHistory}
          value={text}
          aria-activedescendant={
            completionTrigger !== null && clampedActiveIndex >= 0
              ? `session-completion-option-${clampedActiveIndex}`
              : undefined
          }
          onChange={(event) => {
            const value = event.target.value
            setText(value)
            refreshCompletion(value, event.target.selectionStart ?? value.length)
          }}
          onCompositionStart={() => {
            composingRef.current = true
            setCompletionTrigger(null)
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false
            refreshCompletion(event.currentTarget.value, event.currentTarget.selectionStart ?? 0)
          }}
          onClick={(event) => {
            const target = event.currentTarget
            refreshCompletion(target.value, target.selectionStart ?? 0)
          }}
          onSelect={(event) => {
            const target = event.currentTarget
            refreshCompletion(target.value, target.selectionStart ?? 0)
          }}
          onKeyUp={(event) => {
            // 只处理影响光标的导航键；普通字符键由 onChange 刷新（避免 selectionStart 更新时序差异）。
            if (
              event.key === 'ArrowLeft' ||
              event.key === 'ArrowRight' ||
              event.key === 'ArrowUp' ||
              event.key === 'ArrowDown' ||
              event.key === 'Home' ||
              event.key === 'End' ||
              event.key === 'PageUp' ||
              event.key === 'PageDown'
            ) {
              const target = event.currentTarget
              refreshCompletion(target.value, target.selectionStart ?? 0)
            }
          }}
          onBlur={() => {
            setCompletionTrigger(null)
          }}
          onMouseDown={(event) => {
            // 首次点击时手动聚焦，避免 Safari 把整个页面滚到输入框位置。
            if (isMobile && event.button === 0 && document.activeElement !== event.currentTarget) {
              event.preventDefault()
              event.currentTarget.focus({ preventScroll: true })
            }
          }}
          onKeyDown={(event) => {
            const composing = composingRef.current || event.nativeEvent.isComposing
            if (completionTrigger !== null && !composing) {
              const key = event.key
              if (key === 'Escape') {
                event.preventDefault()
                dismissCompletion()
                return
              }
              // 空候选时不拦截 Enter/Tab（不阻塞输入/发送），只处理上下键与 Esc。
              if (completionItems.length > 0) {
                if (key === 'ArrowDown' || key === 'ArrowUp') {
                  event.preventDefault()
                  const step = key === 'ArrowDown' ? 1 : -1
                  const count = completionItems.length
                  setActiveIndex((clampedActiveIndex + step + count) % count)
                  return
                }
                if (
                  ((key === 'Enter' && !event.shiftKey) || (key === 'Tab' && !event.shiftKey)) &&
                  clampedActiveIndex >= 0
                ) {
                  event.preventDefault()
                  applyCompletion(clampedActiveIndex)
                  return
                }
              }
            }
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              send()
            }
          }}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData.files)
            if (files.length > 0) {
              event.preventDefault()
              acceptFiles(files)
            }
          }}
        />
        <div className={styles.mirror} aria-hidden>
          {`${text}\n`}
        </div>
        {completionTrigger !== null ? (
          <SessionCompletionList
            anchorRef={textareaWrapperRef}
            items={completionItems}
            activeIndex={clampedActiveIndex}
            emptyLabel={t('sessionCompletionEmpty')}
            label={t('sessionCompletionLabel')}
            onPick={applyCompletion}
            onHover={setActiveIndex}
          />
        ) : null}
      </div>
      <div className={styles.functionRow}>
        {/* 深度思考 / 智能搜索开关，tooltip 在按钮上方 */}
        <div ref={togglesRef} className={styles.toggles}>
          <Tooltip content={thinkTooltip}>
            <button
              type="button"
              className={clsx(styles.toggle, thinking && styles.selected)}
              aria-label={
                thinkingEffort ? `${t('thinkingSwitch')}（${thinkingEffort}）` : t('thinkingSwitch')
              }
              aria-pressed={thinking}
              onClick={() => setThinking(!thinking)}
            >
              <IconThinkOutline14 />
              <span className={styles.toggleLabel}>{t('thinkingSwitch')}</span>
            </button>
          </Tooltip>
          <Tooltip content={t('deactivatedSearchTooltip')}>
            <button
              type="button"
              className={clsx(styles.toggle, search && styles.selected)}
              aria-label={t('search')}
              aria-pressed={search}
              onClick={() => setSearch(!search)}
            >
              <IconGlobeLanguageOutline14 />
              <span className={styles.toggleLabel}>{t('search')}</span>
            </button>
          </Tooltip>
        </div>
        <ModelPicker className={styles.modelPicker} />
        <div className={styles.right}>
          <IconButton
            size="m"
            tone="primary"
            icon={<IconPaperclipOutline16 />}
            tooltip={t('uploadFile')}
            disabled={importingHistory}
            onClick={() => fileInputRef.current?.click()}
          />
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            accept={ACCEPT}
            onChange={(event) => {
              acceptFiles(Array.from(event.target.files ?? []))
              event.target.value = ''
            }}
          />
          {streaming && sessionId ? (
            <button
              type="button"
              className={styles.sendButton}
              aria-label={t('chatInputStopButtonTooltip')}
              onClick={() => {
                stopReply(sessionId)
              }}
            >
              <IconStopFill16 />
            </button>
          ) : (
            <button
              type="button"
              className={clsx(styles.sendButton, !canSend && styles.disabled)}
              aria-label={t('send')}
              aria-disabled={!canSend}
              onClick={send}
            >
              <IconSendOutline16 />
            </button>
          )}
        </div>
      </div>
      {dragging ? <DragMask /> : null}
    </div>
  )
}
