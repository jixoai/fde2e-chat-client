/**
 * DM 服务错误（与 registry/tools 的 error code 语义一致：code 为大写稳定错误码）。
 */
export class DmError extends Error {
  readonly code: string
  readonly details?: Record<string, unknown>
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'DmError'
    this.code = code
    if (details) {
      this.details = details
    }
  }
}

export const dmErrorMessage = (error: unknown, fallback = '操作失败，请重试'): string => {
  if (error instanceof Error && error.message) {
    return error.message
  }
  if (error && typeof error === 'object' && 'code' in error) {
    const code = String((error as { code?: unknown }).code)
    if (code) {
      return code
    }
  }
  return fallback
}
