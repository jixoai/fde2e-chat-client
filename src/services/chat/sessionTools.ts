/**
 * 运行中会话管理 WebMCP 工具（session_*，spec chat-session-runtime / cross-session-events）：
 * - session_list：列出全部会话或仅运行中会话，含 streaming / runningApps 状态；
 * - session_send_message：向指定会话注入一条用户消息并触发 AI 回复（优先走跨会话全局订阅
 *   session:inbox 广播，并在本地同 messageId 去重兜底；未连接时直接本地路由）；
 * - session_stop：停止指定会话正在生成的回复；
 * - session_interrupt：中断当前生成（落 stopped）或报告可恢复状态（Owner 2026-12-31）；
 * - session_resume：校验 canContinueReply 后走 continueReply 继续生成（Owner 2026-12-31）；
 * - session_set_background：手动 pin / unpin 会话的运行中属性（pin 后可被 list 看到）；
 * - session_request_user_input：标记/清除会话「等待用户输入」（侧栏状态点橙色；供 AI 工具/未来澄清&审批链路接入）。
 */
import { registerTool, WebMcpToolError, type WebMcpTool } from '../webmcp/registry.js'
import type { ToolExecContext } from '../webmcp/context.js'
import { getHiveToken } from '../hive.js'
import { canContinueReply } from './reply.js'
import {
  isBackgroundSession,
  listBackgroundSessions,
  pinBackgroundSession,
  unpinBackgroundSession,
  useBackgroundSessions,
} from './backgroundSessions.js'
import { getInstanceRecord, getSessionInstances, type MiniAppInstance } from '../miniapp/host.js'
import { SESSION_INBOX_FROM, SESSION_INBOX_TOPIC } from '../events/someevents.js'
import { MAX_WAITING_INPUT_PROMPT } from './sessionStatus.js'
import * as db from './db.js'
import {
  getSessionMessage,
  querySessionMessages,
  SessionQueryError,
  QUERY_MAX_LIMIT,
} from './sessionQuery.js'


const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

const MAX_CROSS_SESSION_TEXT = 4000

const createMessageId = (): string => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

const runningAppsFor = (sessionId: string) =>
  getSessionInstances(sessionId).map((instance: MiniAppInstance) => {
    const record = getInstanceRecord(instance.instanceId)
    return {
      instanceId: instance.instanceId,
      appId: instance.appId,
      name: record?.name ?? instance.appId,
      status: instance.status,
    }
  })

const sessionItem = async (
  session: {
    id: string
    title: string
    updatedAt: number
    totalMessages?: number
    lastSeq?: number
    activeCompaction?: {
      ordinal: number
      fromSeq: number
      toSeq: number
      createdAt: number
    }
    compactionJob?: unknown
    compactionCount?: number
  },
  streaming: Record<string, unknown>
) => {
  let totalMessages = session.totalMessages
  let lastSeq = session.lastSeq
  let compactionCount = session.compactionCount
  let compacted = session.compactionCount !== undefined || session.activeCompaction !== undefined
  let active = session.activeCompaction
  let jobPending = Boolean(session.compactionJob)
  if (totalMessages === undefined || lastSeq === undefined || !compacted) {
    const summary = await db.getStoredSummary(session.id).catch(() => undefined)
    if (summary) {
      totalMessages ??= summary.totalMessages
      lastSeq ??= summary.lastSeq
      compacted = true
      compactionCount ??= summary.compactionCount
      active = active ?? summary.activeCompaction
      jobPending = jobPending || Boolean(summary.compactionJob)
    }
  }
  return {
    sessionId: session.id,
    title: session.title,
    updatedAt: session.updatedAt,
    background: isBackgroundSession(session.id),
    streaming: Object.prototype.hasOwnProperty.call(streaming, session.id),
    runningApps: runningAppsFor(session.id),
    messageCount: totalMessages ?? 0,
    lastSeq: lastSeq ?? 0,
    compaction: compacted
      ? {
          activeOrdinal: active?.ordinal ?? 0,
          activeCoversToSeq: active?.toSeq ?? 0,
          compactedCount: compactionCount ?? active?.ordinal ?? 0,
          jobPending,
        }
      : null,
  }
}

const chatState = async () => {
  const chatStore = await import('./store.js')
  return chatStore
}

export type SessionSendMessageResult =
  | { ok: true; sessionId: string }
  | { error: string; message: string; sessionId?: string }

const sendCrossSessionMessage = async (input: {
  sessionId: string
  text: string
  fromSessionId: string
}): Promise<SessionSendMessageResult> => {
  const chatStore = await chatState()
  const state = chatStore.useChatStore.getState()
  if (!state.sessions.some((session) => session.id === input.sessionId)) {
    return { error: 'SESSION_NOT_FOUND', message: '目标会话不存在', sessionId: input.sessionId }
  }
  if (input.sessionId === input.fromSessionId) {
    return { error: 'E_VALIDATION', message: '不能向来源会话本身发送跨会话消息', sessionId: input.sessionId }
  }
  const payload = {
    type: 'session.message' as const,
    toSessionId: input.sessionId,
    fromSessionId: input.fromSessionId,
    text: input.text,
    messageId: createMessageId(),
  }
  try {
    const events = await import('../events/someevents.js')
    // 本地事件总线发布（session:inbox 主题 → routeCrossSessionMessage 本地路由；同 messageId 去重不重复注入）
    if (getHiveToken()) {
      try {
        await events.someevents.publish(SESSION_INBOX_TOPIC, payload)
      } catch {
        // 发布失败走本地路由兜底
      }
    }
    const routed = await events.routeCrossSessionMessage(payload)
    if (routed.ok) {
      return { ok: true, sessionId: routed.sessionId }
    }
    return {
      error: routed.error,
      message: routed.message,
      ...(routed.sessionId ? { sessionId: routed.sessionId } : {}),
    }
  } catch (error) {
    return {
      error: 'CROSS_SESSION_FAILED',
      message: error instanceof Error ? error.message : '跨会话消息发送失败',
      sessionId: input.sessionId,
    }
  }
}

export const createSessionTools = (): WebMcpTool[] => [
  {
    name: 'session_list',
    source: 'custom',
    description:
      '列出会话（默认全部；backgroundOnly=true 仅运行中会话）。返回 {items:[{sessionId,title,updatedAt,background,streaming,runningApps:[{instanceId,appId,name,status}],messageCount,lastSeq,compaction:{activeOrdinal,activeCoversToSeq,compactedCount,jobPending}|null}], backgroundIds}。',
    inputSchema: {
      type: 'object',
      properties: { backgroundOnly: { type: 'boolean' } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    execute: async (args) => {
      const chatStore = await chatState()
      const state = chatStore.useChatStore.getState()
      const backgroundIds = listBackgroundSessions()
      const backgroundOnly = args.backgroundOnly === true
      const source = backgroundOnly
        ? backgroundIds
            .map((id) => state.sessions.find((session) => session.id === id))
            .filter((session): session is NonNullable<typeof session> => !!session)
        : [...state.sessions].sort((a, b) => {
            const aBg = backgroundIds.includes(a.id) ? 1 : 0
            const bBg = backgroundIds.includes(b.id) ? 1 : 0
            if (aBg !== bBg) {
              return bBg - aBg
            }
            return b.updatedAt - a.updatedAt
          })
      const items = await Promise.all(
        source.map((session) => sessionItem(session, state.streaming))
      )
      return {
        items,
        backgroundIds,
        total: items.length,
      }
    },
  },
  {
    name: 'session_send_message',
    source: 'custom',
    description:
      '向指定会话（通常为运行中会话）注入一条用户消息并触发 AI 回复：内容为 `[FROM session:<fromSessionId>]\\n<text>`，按 messageId 去重；经本地事件总线 session:inbox 路由（无服务端请求）。参数 sessionId、text（≤4000 字符）、可选 fromSessionId（默认当前工具循环所在会话 ctx.sessionId 或 "agent"）。返回 {ok:true,sessionId} 或 {error:"SESSION_BUSY"|"SESSION_NOT_FOUND"|"NOT_READY"|"SESSION_INJECT_FAILED"|"CROSS_SESSION_FAILED"|"E_VALIDATION",message}。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', minLength: 1, maxLength: 128 },
        text: { type: 'string', minLength: 1, maxLength: 4000 },
        fromSessionId: { type: 'string', minLength: 1, maxLength: 128 },
      },
      required: ['sessionId', 'text'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    execute: async (args, ctx?: ToolExecContext) => {
      const sessionId = str(args.sessionId)
      if (!sessionId) {
        throw new WebMcpToolError('E_VALIDATION', 'sessionId 不能为空')
      }
      const text = typeof args.text === 'string' ? args.text.trim() : ''
      if (!text) {
        return { error: 'E_VALIDATION', message: 'text 不能为空' }
      }
      if (text.length > MAX_CROSS_SESSION_TEXT) {
        return { error: 'E_VALIDATION', message: `text 超过 ${MAX_CROSS_SESSION_TEXT} 字符上限` }
      }
      // P1-7/P1-2：缺省 fromSessionId = 当前工具循环所在会话（显式 ctx.sessionId，不用全局栈）
      const explicitFrom = str(args.fromSessionId)
      const fromSessionId = explicitFrom || ctx?.sessionId || 'agent'
      if (explicitFrom && explicitFrom === sessionId) {
        return { error: 'E_VALIDATION', message: '不能向来源会话本身发送跨会话消息', sessionId }
      }
      return await sendCrossSessionMessage({ sessionId, text, fromSessionId })
    },
  },
  {
    name: 'session_stop',
    source: 'custom',
    description:
      '停止指定会话正在生成的回复（stopReply）。参数 sessionId。返回 {ok:true, sessionId, stopped:boolean} 或 {error:"SESSION_NOT_FOUND"}。',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string', minLength: 1, maxLength: 128 } },
      required: ['sessionId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    execute: async (args) => {
      const sessionId = str(args.sessionId)
      if (!sessionId) {
        throw new WebMcpToolError('E_VALIDATION', 'sessionId 不能为空')
      }
      const chatStore = await chatState()
      const state = chatStore.useChatStore.getState()
      if (!state.sessions.some((session) => session.id === sessionId)) {
        return { error: 'SESSION_NOT_FOUND', message: '会话不存在' }
      }
      const wasStreaming = Object.prototype.hasOwnProperty.call(state.streaming, sessionId)
      chatStore.stopReply(sessionId)
      return { ok: true, sessionId, stopped: wasStreaming }
    },
  },
  {
    name: 'session_interrupt',
    source: 'custom',
    description:
      '中断指定会话当前的回复生成（Owner 2026-12-31）：正在流式生成时 abort 并落为 stopped（可随后 session_resume 续写），返回 {ok:true, sessionId, interrupted:true, messageId}；未在生成时返回 {ok:true, sessionId, interrupted:false, resumable:boolean, messageId?}（不报错）。参数 sessionId。会话不存在返回 SESSION_NOT_FOUND。',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string', minLength: 1, maxLength: 128 } },
      required: ['sessionId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    execute: async (args) => {
      const sessionId = str(args.sessionId)
      if (!sessionId) {
        throw new WebMcpToolError('E_VALIDATION', 'sessionId 不能为空')
      }
      const chatStore = await chatState()
      const state = chatStore.useChatStore.getState()
      if (!state.sessions.some((session) => session.id === sessionId)) {
        return { error: 'SESSION_NOT_FOUND', message: '会话不存在', sessionId }
      }
      const wasStreaming = Object.prototype.hasOwnProperty.call(state.streaming, sessionId)
      const path = (await chatStore.getVisibleSessionMessages(sessionId)) ?? []
      const last = path.at(-1)
      // 与 design §3 对齐：messageId 仅取「当前可见路径末条 assistant」（即 session_resume 默认目标）；
      // 末条是 user/空路径时不返回 messageId，resumable 与 messageId 口径一致。
      const lastAssistant = last?.role === 'assistant' ? last : undefined
      if (wasStreaming) {
        chatStore.stopReply(sessionId)
        return {
          ok: true,
          sessionId,
          interrupted: true,
          ...(lastAssistant ? { messageId: lastAssistant.id } : {}),
        }
      }
      const resumable = lastAssistant !== undefined && canContinueReply(lastAssistant)
      return {
        ok: true,
        sessionId,
        interrupted: false,
        resumable,
        ...(lastAssistant ? { messageId: lastAssistant.id } : {}),
      }
    },
  },
  {
    name: 'session_resume',
    source: 'custom',
    description:
      '恢复被中断/未完成的回复（Owner 2026-12-31）：缺省 messageId 取当前可见路径最后一条助手消息；校验 canContinueReply（stopped 或 max_tokens 且无工具调用）后走 continueReply 继续生成，返回 {ok:true, sessionId, messageId, resumed:true}。错误码 SESSION_NOT_FOUND（会话不存在）/SESSION_BUSY（正在生成）/SESSION_NOT_RESUMABLE（消息不在路径末条或不可续写，带 messageId）。参数 sessionId、可选 messageId。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', minLength: 1, maxLength: 128 },
        messageId: { type: 'string', minLength: 1, maxLength: 128 },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    execute: async (args) => {
      const sessionId = str(args.sessionId)
      if (!sessionId) {
        throw new WebMcpToolError('E_VALIDATION', 'sessionId 不能为空')
      }
      const explicitMessageId = str(args.messageId)
      const chatStore = await chatState()
      const state = chatStore.useChatStore.getState()
      if (!state.sessions.some((session) => session.id === sessionId)) {
        return { error: 'SESSION_NOT_FOUND', message: '会话不存在', sessionId }
      }
      if (Object.prototype.hasOwnProperty.call(state.streaming, sessionId)) {
        return { error: 'SESSION_BUSY', message: '会话正在生成回复', sessionId }
      }
      const path = (await chatStore.getVisibleSessionMessages(sessionId)) ?? []
      const last = path.at(-1)
      const targetId = explicitMessageId || (last?.role === 'assistant' ? last.id : '')
      if (!targetId) {
        return { error: 'SESSION_NOT_RESUMABLE', message: '当前路径没有可续写的助手消息', sessionId }
      }
      // 与 continueReply 同一校验：目标必须是可见路径最后一条助手消息，且 canContinueReply 为真
      const target = path.find((message) => message.id === targetId)
      if (
        !target ||
        target.role !== 'assistant' ||
        last?.id !== target.id ||
        !canContinueReply(target)
      ) {
        return {
          error: 'SESSION_NOT_RESUMABLE',
          message: '该消息不可续写（需为路径末条且状态为 stopped 或 max_tokens）',
          sessionId,
          messageId: targetId,
        }
      }
      const started = chatStore.continueReply(sessionId, targetId)
      if (!started) {
        return {
          error: 'SESSION_NOT_RESUMABLE',
          message: '该消息不可续写',
          sessionId,
          messageId: targetId,
        }
      }
      const after = chatStore.useChatStore.getState()
      if (!Object.prototype.hasOwnProperty.call(after.streaming, sessionId)) {
        return {
          error: 'SESSION_NOT_RESUMABLE',
          message: '续写未启动',
          sessionId,
          messageId: targetId,
        }
      }
      return { ok: true, sessionId, messageId: targetId, resumed: true }
    },
  },
  {
    name: 'session_messages',
    source: 'custom',
    description:
      '遍历查询指定会话的表面消息（用户输入与助手输出，按追加序号 seq 稳定排序；隐藏压缩摘要不在其中）。每次最多 200 条（limit 1..200，默认 50），返回 {sessionId,order,total,returned,hasMore,nextCursor,prevCursor,messages:[{seq,id,role,createdAt,chars,preview}]}。游标：nextCursor 自包含，直接传回 cursor 继续翻页；也支持锚点 afterSeq/beforeSeq/afterId/beforeId（ID 游标经消息索引解析）、since/until（时间过滤，按 (createdAt,seq) 稳定续读，返回的 nextCursor 自带过滤）；锚点互斥；非法参数返回 error=E_VALIDATION。sessionId 缺省=当前工具循环会话 ctx.sessionId 或活跃会话；不存在返回 SESSION_NOT_FOUND。返回体按字节预算自适应（≤8KB），游标始终完整。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', minLength: 1, maxLength: 128 },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
        cursor: { type: 'string', maxLength: 512 },
        afterSeq: { type: 'integer', minimum: 0 },
        beforeSeq: { type: 'integer', minimum: 0 },
        afterId: { type: 'string', maxLength: 128 },
        beforeId: { type: 'string', maxLength: 128 },
        since: { type: 'number', minimum: 0 },
        until: { type: 'number', minimum: 0 },
        order: { type: 'string', enum: ['asc', 'desc'] },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    execute: async (args, ctx) => {
      const chatStore = await chatState()
      const state = chatStore.useChatStore.getState()
      const explicit = str(args.sessionId)
      const sessionId = explicit || ctx?.sessionId || state.activeId || ''
      if (!sessionId) {
        return { error: 'SESSION_NOT_FOUND', message: '当前没有可查询的会话' }
      }
      if (!state.sessions.some((session) => session.id === sessionId)) {
        return { error: 'SESSION_NOT_FOUND', message: '会话不存在', sessionId }
      }
      try {
        return await querySessionMessages({
          sessionId,
          limit: typeof args.limit === 'number' ? args.limit : undefined,
          cursor: typeof args.cursor === 'string' ? args.cursor : undefined,
          afterSeq: typeof args.afterSeq === 'number' ? args.afterSeq : undefined,
          beforeSeq: typeof args.beforeSeq === 'number' ? args.beforeSeq : undefined,
          afterId: str(args.afterId) || undefined,
          beforeId: str(args.beforeId) || undefined,
          since: typeof args.since === 'number' ? args.since : undefined,
          until: typeof args.until === 'number' ? args.until : undefined,
          order: args.order === 'desc' ? 'desc' : args.order === 'asc' ? 'asc' : undefined,
        })
      } catch (error) {
        if (error instanceof SessionQueryError) {
          return { error: error.code, message: error.message, sessionId }
        }
        throw error
      }
    },
  },
  {
    name: 'session_message_get',
    source: 'custom',
    description:
      `读取指定会话的单条表面消息全文（含工具调用/附件元数据，脱敏不含密钥）。参数 sessionId（缺省同 session_messages）、messageId 或 seq（二选一）。返回 {sessionId,seq,id,role,createdAt,status?,chars,text,truncated,attachments?/toolCalls?}；超长文本截断（truncated:true）；不存在返回 MESSAGE_NOT_FOUND；参数非法 E_VALIDATION。最多 ${QUERY_MAX_LIMIT} 条仅适用分页工具；单条 ≤8KB。`,
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', minLength: 1, maxLength: 128 },
        messageId: { type: 'string', maxLength: 128 },
        seq: { type: 'integer', minimum: 1 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    execute: async (args, ctx) => {
      const chatStore = await chatState()
      const state = chatStore.useChatStore.getState()
      const explicit = str(args.sessionId)
      const sessionId = explicit || ctx?.sessionId || state.activeId || ''
      if (!sessionId) {
        return { error: 'SESSION_NOT_FOUND', message: '当前没有可查询的会话' }
      }
      if (!state.sessions.some((session) => session.id === sessionId)) {
        return { error: 'SESSION_NOT_FOUND', message: '会话不存在', sessionId }
      }
      try {
        return await getSessionMessage({
          sessionId,
          messageId: str(args.messageId) || undefined,
          seq: typeof args.seq === 'number' ? args.seq : undefined,
        })
      } catch (error) {
        if (error instanceof SessionQueryError) {
          return { error: error.code, message: error.message, sessionId }
        }
        throw error
      }
    },
  },
  {
    name: 'session_set_background',
    source: 'custom',
    description:
      '设置会话的运行中属性（仅内存，不持久化）：background=true 手动 pin（加入运行中区并清除手动关闭标记）；background=false 取消 pin（不清除手动关闭标记）。参数 sessionId、background。返回 {ok:true, sessionId, background}。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', minLength: 1, maxLength: 128 },
        background: { type: 'boolean' },
      },
      required: ['sessionId', 'background'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    execute: async (args) => {
      const sessionId = str(args.sessionId)
      if (!sessionId) {
        throw new WebMcpToolError('E_VALIDATION', 'sessionId 不能为空')
      }
      if (typeof args.background !== 'boolean') {
        throw new WebMcpToolError('E_VALIDATION', 'background 必须是布尔值')
      }
      const chatStore = await chatState()
      const state = chatStore.useChatStore.getState()
      if (!state.sessions.some((session) => session.id === sessionId)) {
        return { error: 'SESSION_NOT_FOUND', message: '会话不存在' }
      }
      if (args.background) {
        pinBackgroundSession(sessionId)
      } else {
        unpinBackgroundSession(sessionId)
      }
      return { ok: true, sessionId, background: isBackgroundSession(sessionId) }
    },
  },
  {
    name: 'session_request_user_input',
    source: 'custom',
    description:
      '标记指定会话「等待用户输入」（侧栏状态点橙色 waiting-input；仅内存）。参数 sessionId、可选 prompt（提示文案，随状态点 tooltip 展示（超长省略），≤2000 字符，超限 E_VALIDATION）、可选 waiting（默认 true；false 清除）。用户在该会话发送下一条消息或新回复开始时自动清除。返回 {ok:true, sessionId, waitingInput, prompt?} 或 {error:"SESSION_NOT_FOUND"|"E_VALIDATION"}。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', minLength: 1, maxLength: 128 },
        prompt: { type: 'string', maxLength: 2000 },
        waiting: { type: 'boolean' },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    execute: async (args) => {
      const sessionId = str(args.sessionId)
      if (!sessionId) {
        throw new WebMcpToolError('E_VALIDATION', 'sessionId 不能为空')
      }
      if (args.waiting !== undefined && typeof args.waiting !== 'boolean') {
        throw new WebMcpToolError('E_VALIDATION', 'waiting 必须是布尔值')
      }
      if (args.prompt !== undefined && typeof args.prompt !== 'string') {
        throw new WebMcpToolError('E_VALIDATION', 'prompt 必须是字符串')
      }
      const rawPrompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      // P2-2：与 session_send_message 一致，超限显式 E_VALIDATION，不静默截断
      if (rawPrompt.length > MAX_WAITING_INPUT_PROMPT) {
        throw new WebMcpToolError('E_VALIDATION', `prompt 超过 ${MAX_WAITING_INPUT_PROMPT} 字符上限`)
      }
      const chatting = await chatState()
      const state = chatting.useChatStore.getState()
      if (!state.sessions.some((session) => session.id === sessionId)) {
        return { error: 'SESSION_NOT_FOUND', message: '会话不存在', sessionId }
      }
      const waiting = args.waiting !== false
      const prompt = rawPrompt
      chatting.setSessionWaitingInput(sessionId, waiting, prompt || undefined)
      return {
        ok: true,
        sessionId,
        waitingInput: waiting,
        ...(waiting && prompt ? { prompt } : {}),
      }
    },
  },
]

let registered = false

/** 注册 session_* 工具到 WebMCP 注册表（幂等） */
export const registerSessionTools = (): void => {
  if (registered) {
    return
  }
  registered = true
  for (const tool of createSessionTools()) {
    registerTool(tool)
  }
}

export const SESSION_TOOL_NAMES = [
  'session_list',
  'session_send_message',
  'session_stop',
  'session_interrupt',
  'session_resume',
  'session_set_background',
  'session_request_user_input',
  'session_messages',
  'session_message_get',
] as const

export { useBackgroundSessions, SESSION_INBOX_FROM }
