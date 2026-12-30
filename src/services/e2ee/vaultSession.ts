/**
 * 本地保险库会话（零存储通讯 v1 契约 §4）：
 * - 交易密码解锁后得到 KEK（PBKDF2-HMAC-SHA256(password, "fde2e-local-vault-v1:"+accountId, 600k, 32)），
 *   仅存内存；用于 AES-256-GCM 包裹/解开联系人私钥与商品私钥；
 * - 锁定/切账号/登出即清空（由 trade store 调用 setUnlockedVault(null)）；
 * - 订阅会话变化以便解锁后补处理锁定期间积压的收件（inbox）。
 */
export type UnlockedVault = {
  accountId: string
  kek: Uint8Array
}

let currentVault: UnlockedVault | null = null
const listeners = new Set<(vault: UnlockedVault | null) => void>()

const notify = () => {
  for (const listener of [...listeners]) {
    try {
      listener(currentVault)
    } catch {
      // 监听器异常不影响会话状态
    }
  }
}

/** 设置/清空当前解锁的保险库会话（null 清空）。 */
export const setUnlockedVault = (vault: UnlockedVault | null): void => {
  currentVault = vault
  notify()
}

export const clearUnlockedVault = (): void => {
  if (currentVault !== null) {
    currentVault = null
    notify()
  }
}

export const getUnlockedVault = (): UnlockedVault | null => currentVault

export const isVaultUnlocked = (accountId?: string | null): boolean => {
  if (!currentVault) {
    return false
  }
  if (accountId && currentVault.accountId !== accountId) {
    return false
  }
  return true
}

/** 当前解锁账号 id（可选校验 override；不一致返回 null，防切账号残留） */
export const getUnlockedVaultAccountId = (accountIdOverride?: string | null): string | null => {
  if (!currentVault) {
    return null
  }
  if (accountIdOverride && currentVault.accountId !== accountIdOverride) {
    return null
  }
  return currentVault.accountId
}

/** 订阅保险库会话变化（返回取消订阅函数）。 */
export const subscribeVault = (
  listener: (vault: UnlockedVault | null) => void
): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
