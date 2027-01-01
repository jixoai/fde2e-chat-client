import { memo, useMemo } from 'react'
import type { Source } from '../../services/chat/view.js'
import { toMdAst } from '../../services/markdown/parse.js'
import type { SessionRefInfo } from '../../services/markdown/sessionRef.js'
import { useScrollToBottom } from '../messages/scrollContext.js'
import { MarkdownAstRenderer } from './MarkdownAstRenderer.js'
import { useThrottleMarkdownRender } from './useThrottleMarkdownRender.js'
import './markdown.css'
import './highlight.css'

/**
 * 渲染链路：节流 → 解析 AST → 渲染。
 * 传入 sources 时把正文里的 [citation:N] 渲染为角标。
 * 传入 sessionList 时把 [#TITLE](#sessionId) 渲染为会话芯片（未知 id 回退纯标题文本）。
 */
export const Markdown = memo(function Markdown({
  content,
  loading,
  cacheKey,
  className,
  disableLink,
  sources,
  sessionList,
}: {
  content: string
  loading: boolean
  cacheKey: string
  className?: string
  disableLink: boolean
  sources?: Source[]
  sessionList?: SessionRefInfo[]
}) {
  const scrollToBottom = useScrollToBottom()
  const throttledMarkdown = useThrottleMarkdownRender(content, loading)
  const { resolveSessionRef } = useMemo(() => {
    if (!sessionList) {
      return { resolveSessionRef: undefined }
    }
    const byId = new Map(sessionList.map((session) => [session.id, session] as const))
    return {
      resolveSessionRef: (id: string) => byId.get(id) ?? null,
    }
  }, [sessionList])
  const ast = useMemo(
    () =>
      throttledMarkdown
        ? toMdAst(throttledMarkdown, { sources, disableLink, resolveSessionRef })
        : null,
    [throttledMarkdown, sources, disableLink, resolveSessionRef]
  )
  return ast ? (
    <MarkdownAstRenderer
      key={cacheKey}
      className={className}
      ast={ast}
      loading={loading}
      onUpdate={scrollToBottom}
    />
  ) : null
})
