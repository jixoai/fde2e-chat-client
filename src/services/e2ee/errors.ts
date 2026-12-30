/**
 * 抗量子 E2EE 原语错误：沿用 trade v1 的错误码语义（DECRYPT_FAILED /
 * INVALID_ENVELOPE / ENVELOPE_TOO_LARGE 等），由调用方（trade store / DM 服务 / 工具）
 * 转成可读文案。
 */
export class E2eeCryptoError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'E2eeCryptoError'
    this.code = code
  }
}
