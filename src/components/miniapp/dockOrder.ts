/**
 * Dock 排序纯函数（Node 探针可测；不依赖 React/DOM）。
 *
 * - 排序：默认按实例加入顺序（数组顺序）；持久化顺序存 localStorage `chat-demo:miniapp-dock-order`
 *   （appId 数组），已存在的实例按持久化顺序排，新实例追加到末尾；
 * - `moveDockItem(list, from, to)`：重排数组（越界 clamp/原样返回）；
 * - 长按拖动时用 appId 重排（同一 appId 在会话内唯一），pointermove 交换。
 */
export const MINIAPP_DOCK_ORDER_KEY = 'chat-demo:miniapp-dock-order'

export type DockOrderStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

const resolveStorage = (storage?: DockOrderStorage | null): DockOrderStorage | null => {
  if (storage) {
    return storage
  }
  try {
    if (typeof localStorage !== 'undefined') {
      return localStorage
    }
  } catch {
    // 隐私模式/非浏览器
  }
  return null
}

/** 解析持久化顺序：严格 appId 数组（去重、非法值丢弃）；无/非法返回 [] */
export const parseDockOrder = (raw: string | null | undefined): string[] => {
  if (typeof raw !== 'string' || !raw.trim()) {
    return []
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      return []
    }
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of parsed) {
      if (typeof item !== 'string') {
        continue
      }
      const value = item.trim()
      if (!value || seen.has(value)) {
        continue
      }
      seen.add(value)
      out.push(value)
    }
    return out
  } catch {
    return []
  }
}

export const readDockOrder = (storage?: DockOrderStorage | null): string[] => {
  const store = resolveStorage(storage)
  if (!store) {
    return []
  }
  try {
    return parseDockOrder(store.getItem(MINIAPP_DOCK_ORDER_KEY))
  } catch {
    return []
  }
}

export const writeDockOrder = (order: readonly string[], storage?: DockOrderStorage | null): void => {
  const store = resolveStorage(storage)
  if (!store) {
    return
  }
  try {
    store.setItem(MINIAPP_DOCK_ORDER_KEY, JSON.stringify(order))
  } catch {
    // ignore
  }
}

/** 纯函数：重排数组（from→to 插入语义；越界/非法返回原数组副本） */
export const moveDockItem = <T>(list: readonly T[], from: number, to: number): T[] => {
  const copy = [...list]
  if (copy.length === 0) {
    return copy
  }
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from >= copy.length || to >= copy.length) {
    return copy
  }
  if (from === to) {
    return copy
  }
  const [item] = copy.splice(from, 1)
  copy.splice(to, 0, item as T)
  return copy
}

/**
 * 按持久化顺序排序实例（稳定）：持久化中存在的按其顺序，其余按原数组顺序追加到末尾。
 * 新实例（不在持久化里）自然落在末尾。
 */
export const sortDockInstances = <
  T extends { appId: string },
>(list: readonly T[], order: readonly string[]): T[] => {
  if (order.length === 0 || list.length <= 1) {
    return [...list]
  }
  const rank = new Map<string, number>()
  order.forEach((appId, index) => {
    if (!rank.has(appId)) {
      rank.set(appId, index)
    }
  })
  const withRank = list.map((item, index) => ({
    item,
    index,
    rank: rank.has(item.appId) ? (rank.get(item.appId) as number) : Number.POSITIVE_INFINITY,
  }))
  withRank.sort((a, b) => {
    if (a.rank !== b.rank) {
      return a.rank - b.rank
    }
    return a.index - b.index
  })
  return withRank.map((entry) => entry.item)
}

/** 可滚动方向（overflow 横向）：左右是否还有可滚动空间 */
export const scrollDirections = (metrics: {
  scrollLeft: number
  scrollWidth: number
  clientWidth: number
}): { canScrollLeft: boolean; canScrollRight: boolean } => {
  const { scrollLeft, scrollWidth, clientWidth } = metrics
  if (!Number.isFinite(scrollLeft) || !Number.isFinite(scrollWidth) || !Number.isFinite(clientWidth)) {
    return { canScrollLeft: false, canScrollRight: false }
  }
  const max = Math.max(0, scrollWidth - clientWidth)
  return {
    canScrollLeft: scrollLeft > 1,
    canScrollRight: scrollLeft < max - 1,
  }
}
