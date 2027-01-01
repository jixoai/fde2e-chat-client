import { translate } from '../i18n/index.js'

/** 充值商品分类原始 id：积分充值（单分类时隐藏标签行，多分类时显示友好名称）。 */
export const CHAT_POINTS_CATEGORY = 'chat-points'

const FRIENDLY_CATEGORY_KEYS: Record<string, 'hiveRechargeCategoryChatPoints'> = {
  [CHAT_POINTS_CATEGORY]: 'hiveRechargeCategoryChatPoints',
}

/** 分类显示名：已知分类走 i18n 友好名称，其它分类回退原始文本。 */
export const rechargeCategoryLabel = (category: string): string => {
  if (!Object.hasOwn(FRIENDLY_CATEGORY_KEYS, category)) {
    return category
  }
  return translate(FRIENDLY_CATEGORY_KEYS[category])
}

/** 分类标签行只在多分类时渲染（单分类不暴露 chat-points 等原始 id）。 */
export const shouldShowRechargeCategoryTabs = (categoryCount: number): boolean => categoryCount > 1
