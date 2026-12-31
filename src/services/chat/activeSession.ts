/**
 * 活跃会话 id 的内存外持久化（localStorage）：启动壳点击会话即写入，内核启动读取并恢复。
 * 值只存 sessionId；null（新对话）时删除键。
 */
export const ACTIVE_SESSION_KEY = 'chat-demo:active-session-id'

const MAX_ID_LENGTH = 128

const normalize = (id: unknown): string | null => {
  if (typeof id !== 'string') {
    return null
  }
  const trimmed = id.trim()
  if (!trimmed || trimmed.length > MAX_ID_LENGTH) {
    return null
  }
  return trimmed
}

/** 读取持久化的活跃会话 id；无/非法/存储不可用返回 null。 */
export const readActiveSessionId = (): string | null => {
  try {
    return normalize(localStorage.getItem(ACTIVE_SESSION_KEY))
  } catch {
    return null
  }
}

/** 写入/清除活跃会话 id（null = 新对话）。 */
export const writeActiveSessionId = (id: string | null): void => {
  try {
    const next = normalize(id)
    if (next === null) {
      localStorage.removeItem(ACTIVE_SESSION_KEY)
    } else {
      localStorage.setItem(ACTIVE_SESSION_KEY, next)
    }
  } catch {
    // 存储不可用时仅内存态生效
  }
}
