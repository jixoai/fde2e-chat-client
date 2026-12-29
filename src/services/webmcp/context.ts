/**
 * 工具执行来源上下文：区分 AI 工具循环（'tool'）与小程序 iframe（'miniapp'）。
 *
 * - `registry.executeTool` 默认来源为 'tool'；
 * - 小程序宿主调用 `registry.executeTool` 时用 `withToolOrigin('miniapp', …)` 包裹；
 * - 发起类交易工具按 `getToolOrigin()` 把来源写进确认图层状态（便于 UI 区分展示）。
 * 使用栈式作用域，异步嵌套/并发时按最后一次 push 还原。
 */
export type ToolOrigin = 'tool' | 'miniapp'

const originStack: ToolOrigin[] = []

export const getToolOrigin = (): ToolOrigin =>
  originStack.length > 0 ? (originStack[originStack.length - 1] as ToolOrigin) : 'tool'

export const withToolOrigin = async <T>(
  origin: ToolOrigin,
  fn: () => Promise<T> | T
): Promise<T> => {
  originStack.push(origin)
  try {
    return await fn()
  } finally {
    // 优先移除本次压栈的同类项（从末尾找），避免并发交错时残留过期来源
    for (let i = originStack.length - 1; i >= 0; i -= 1) {
      if (originStack[i] === origin) {
        originStack.splice(i, 1)
        break
      }
    }
  }
}

/**
 * 工具执行会话上下文：AI 工具循环执行工具时记录「当前正在执行工具循环的会话 id」。
 * `session_send_message` 缺省 fromSessionId 取该值（而非用户当前活跃会话），
 * 使后台会话回合里发出的消息来源正确。
 */
const sessionStack: (string | null)[] = []

export const getToolSession = (): string | null =>
  sessionStack.length > 0 ? (sessionStack[sessionStack.length - 1] ?? null) : null

export const withToolSession = async <T>(
  sessionId: string | null | undefined,
  fn: () => Promise<T> | T
): Promise<T> => {
  const value = typeof sessionId === 'string' && sessionId ? sessionId : null
  sessionStack.push(value)
  try {
    return await fn()
  } finally {
    // 从末尾移除本次压栈（按引用位置：本次一定是最后一个）
    sessionStack.pop()
  }
}
