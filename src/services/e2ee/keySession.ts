/**
 * 共享内存密钥环（change chat-contacts-e2ee-messaging）：
 * - trade 与消息共用同一身份/密码；交易密码解锁后把派生私钥放入本 keyring（仅内存，绝不持久化）；
 * - trade store 的解锁/锁定/切账号/登出同步调用 setUnlockedE2eeKeys/clearUnlockedE2eeKeys；
 * - DM 服务通过 getUnlockedE2eeKeys() 取 kemSecretKey/signSecretKey（未解锁返回 null）；
 * - 订阅 keyring 变化以便解锁后补处理锁定期间的收件（inbox）。
 */
export type UnlockedE2eeKeys = {
  accountId: string
  kemSecretKey: Uint8Array
  signSecretKey: Uint8Array
  publicKeyEnc: string
  publicKeySign: string
  keyFingerprint: string
}

let currentKeys: UnlockedE2eeKeys | null = null
const listeners = new Set<(keys: UnlockedE2eeKeys | null) => void>()

const notify = () => {
  for (const listener of [...listeners]) {
    try {
      listener(currentKeys)
    } catch {
      // 监听器异常不影响 keyring 状态
    }
  }
}

/** 设置/清空当前内存密钥（null 清空）。 */
export const setUnlockedE2eeKeys = (keys: UnlockedE2eeKeys | null): void => {
  currentKeys = keys
  notify()
}

export const clearUnlockedE2eeKeys = (): void => {
  if (currentKeys !== null) {
    currentKeys = null
    notify()
  }
}

/** 当前已解锁密钥（未解锁返回 null）。 */
export const getUnlockedE2eeKeys = (): UnlockedE2eeKeys | null => currentKeys

export const isE2eeUnlocked = (): boolean => currentKeys !== null

/**
 * 当前已解锁账号 id；若有 accountIdOverride（如当前登录账号）且与 keyring 不一致返回 null
 * （防止切账号残留）。
 */
export const getOwnAccountId = (accountIdOverride?: string | null): string | null => {
  if (!currentKeys) {
    return null
  }
  if (accountIdOverride && currentKeys.accountId !== accountIdOverride) {
    return null
  }
  return currentKeys.accountId
}

/** 订阅 keyring 变化（返回取消订阅函数）；解锁/锁定/切账号都会收到通知。 */
export const subscribeE2eeKeyring = (
  listener: (keys: UnlockedE2eeKeys | null) => void
): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
