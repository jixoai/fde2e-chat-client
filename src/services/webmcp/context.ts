/**
 * 工具执行上下文（显式传参，不使用全局可变栈）：
 * - `origin`：AI 工具循环（'tool'）或小程序 iframe（'miniapp'）；
 * - `iframe`：是否来自不可信小程序 iframe（只依据 executeTool 的 options.iframe 构造）；
 * - `instanceId`：iframe 调用绑定的调用方实例（html_* / app_* 只允许访问自身实例）；
 * - `sessionId`：AI 工具循环所在会话（session_send_message 缺省 fromSessionId）。
 * 并发 AI 回合/iframe 请求各自持有自己的上下文对象，互不污染。
 */
export type ToolOrigin = 'tool' | 'miniapp'

export type ToolExecContext = {
  origin: ToolOrigin
  iframe: boolean
  instanceId?: string
  sessionId?: string
}
