import { create } from 'zustand'
import { HIVE_ENABLED, getGatewayConfig } from '../../services/config.js'
import { useSettings } from '../../services/settings.js'
import { openHiveLogin } from '../auth/hiveAuthState.js'

/** 设置弹窗的分组：通用设置 / 数据管理 */
export type SettingsSection = 'general' | 'data'

/** 设置弹窗：侧边栏底部、没有 API Key 时的操作与 401 提示都可以打开；section 为打开时选中的分组 */
export const useSettingsDialog = create(() => ({
  open: false,
  section: 'general' as SettingsSection,
}))

export const openSettings = (section: SettingsSection) =>
  useSettingsDialog.setState({ open: true, section })

export const closeSettings = () => useSettingsDialog.setState({ open: false })

/**
 * 没有可用网关配置时的引导，返回是否已有配置：
 * - Hive 模式（HIVE_API_ORIGIN 非空）：打开 Hive 登录弹窗（专属 Magpie Key 由登录下发，设置里没有本地 Key 表单）；
 * - 本地回退模式：打开设置并选中本地 API Key 所在的「数据管理」。
 */
export const ensureApiKey = () => {
  if (getGatewayConfig() || (!HIVE_ENABLED && useSettings.getState().apiKey)) {
    return true
  }
  if (HIVE_ENABLED) {
    openHiveLogin()
  } else {
    openSettings('data')
  }
  return false
}
