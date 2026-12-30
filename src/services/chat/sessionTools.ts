/**
 * 运行中会话管理 WebMCP 工具（session_*，spec chat-session-runtime / cross-session-events）：
 * - session_list：列出全部会话或仅运行中会话，含 streaming / runningApps 状态；
 * - session_send_message：向指定会话注入一条用户消息并触发 AI 回复（优先走跨会话全局订阅
 *   session:inbox 广播，并在本地同 messageId 去重兜底；未连接时直接本地路由）；
 * - session_stop：停止指定会话正在生成的回复；
 * - session_set_background：手动 pin / unpin 会话的运行中属性（pin 后可被 list 看到）；
 * - session_request_user_input：标记/清除会话「等待用户输入」（侧栏状态点橙色；供 AI 工具/未来澄清&审批链路接入）。
 */
import { registerTool, WebMcpToolError, type WebMcpTool } from '../webmcp/registry.js'
import type { ToolExecContext } from '../webmcp/context.js'
import { getHiveToken } from '../hive.js'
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

const sessionItem = (session: { id: string; title: string; updatedAt: number }, streaming: Record<string, unknown>) => ({
  sessionId: session.id,
  title: session.title,
  updatedAt: session.updatedAt,
  background: isBackgroundSession(session.id),
  streaming: Object.prototype.hasOwnProperty.call(streaming, session.id),
  runningApps: runningAppsFor(session.id),
})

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
  let published = false
  try {
    const events = await import('../events/someevents.js')
    // P2-2：只要已登录（有 token）就尝试 publish，不依赖 SSE connected（离线时发布可能失败，
    // 随后本地路由兜底；同一 messageId 经去重不会双注入）
    // P2-5：token 统一取 hive 单源 getHiveToken()
    const hasToken = !!getHiveToken()
    const snapshot = events.useSomeEvents.getState()
    if (snapshot.connected || hasToken) {
      try {
        await events.someevents.publish(SESSION_INBOX_TOPIC, payload)
        published = true
      } catch {
        // 发布失败（如网络/未订阅）走本地路由兜底
      }
    }
    // 本地路由兜底：与 SSE 回传按 messageId 去重（in-flight set 防并发重复注入）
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
    void published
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
      '列出会话（默认全部；backgroundOnly=true 仅运行中会话）。返回 {items:[{sessionId,title,updatedAt,background,streaming,runningApps:[{instanceId,appId,name,status}]}], backgroundIds}。',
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
      const items = source.map((session) => sessionItem(session, state.streaming))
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
      '向指定会话（通常为运行中会话）注入一条用户消息并触发 AI 回复：内容为 `[FROM session:<fromSessionId>]\\n<text>`，按 messageId 去重；优先经全局订阅 session:inbox 广播，本地兜底。参数 sessionId、text（≤4000 字符）、可选 fromSessionId（默认当前工具循环所在会话 ctx.sessionId 或 "agent"）。返回 {ok:true,sessionId} 或 {error:"SESSION_BUSY"|"SESSION_NOT_FOUND"|"NOT_READY"|"SESSION_INJECT_FAILED"|"CROSS_SESSION_FAILED"|"E_VALIDATION",message}。',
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
  'session_set_background',
  'session_request_user_input',
] as const

export { useBackgroundSessions, SESSION_INBOX_FROM }
