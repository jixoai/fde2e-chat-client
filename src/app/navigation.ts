/**
 * 路由 ↔ UI 状态双向同步（chat-session-refs-router §4）：
 * - UI 状态（activeId / 交易面板 open·role·tab）变化 → 写 hash（订阅合并，避免一次交互写多条历史）；
 * - hash 变化（popstate / hashchange / 启动）→ 应用状态（popstate 走 withViewTransition）；
 * - `#/add?u=` 原样保留：被动同步与启动归一都不得改写它；只有用户显式导航才切走；
 * - 交易面板打开时在会话切换 / 抽屉选会话 → 自动关闭交易面板（修复中屏/移动不可导航）。
 */
import { installRouteListener, navigate, parseRoute, buildRoute, type Route, type TradeRouteQuery } from './router.js'
import { withViewTransition } from './viewTransition.js'
import { newChat, selectSession, useChatStore } from '../services/chat/store.js'
import { closeTradePanel, openTradePanel, useTradeUiState } from '../components/trade/tradeUiState.js'
import { recallPendingListing, rememberPendingListing } from '../components/trade/listingHandoff.js'
import { showToast } from '../components/base/toastState.js'

const currentTradeQuery = (): TradeRouteQuery | null => {
  const trade = useTradeUiState.getState()
  if (!trade.panelOpen) {
    return null
  }
  return {
    role: trade.role,
    tab: trade.role === 'seller' ? trade.sellerTab : trade.buyerTab,
    hasTab: true,
  }
}

/** 由当前 UI 状态推导应显示的 hash 路由。 */
export const computeRouteFromState = (): Route => {
  const activeId = useChatStore.getState().activeId
  const trade = currentTradeQuery()
  if (activeId) {
    return { kind: 'session', sessionId: activeId, trade }
  }
  return { kind: 'home', trade }
}

/** 视图键：同键视为同一视图（仅 role/tab 变化时 replace，否则 push）。 */
const viewKey = (route: Route): string => {
  if (route.kind === 'session') {
    return `session:${route.sessionId}:${route.trade ? 'panel' : 'plain'}`
  }
  if (route.kind === 'home') {
    return `home:${route.trade ? 'panel' : 'plain'}`
  }
  return 'add'
}

let syncTimer: ReturnType<typeof setTimeout> | null = null
let routeApplyInFlight = 0
let routingInstalled = false
let applying = false

/** 立即把当前状态同步进 hash（`replace` 强制 replaceState；默认按视图键决定 push/replace）。 */
export const flushRouteSync = (options: { replace?: boolean; force?: boolean } = {}): void => {
  if (typeof window === 'undefined') {
    return
  }
  const currentRaw = window.location.hash
  const current = parseRoute(currentRaw)
  // 注：`#/add?u=` 在启动时由 initializeRoute 原样保留（不归一）；这里只在状态真的发生变化时
  // 才被调用（订阅由 activeId/交易面板变化触发），表示用户已显式导航（点会话/开交易/新对话），
  // 此时应把 hash 切走。`options.force` 供启动归一（含从 add 以外 hash 的归一）使用。
  if (applying) {
    return
  }
  const desired = computeRouteFromState()
  const desiredHash = buildRoute(desired)
  if (currentRaw === desiredHash) {
    return
  }
  const replace = options.replace === true || viewKey(current) === viewKey(desired)
  navigate(desired, { replace })
}

const scheduleRouteSync = (): void => {
  if (typeof window === 'undefined') {
    return
  }
  if (syncTimer !== null) {
    return
  }
  syncTimer = setTimeout(() => {
    syncTimer = null
    if (routeApplyInFlight > 0) {
      // 路由回放（View Transition 回调）尚未落地：下一拍再查，避免用旧状态反写 hash
      scheduleRouteSync()
      return
    }
    flushRouteSync()
  }, 0)
}

/** 路由的交易参数 → openTradePanel 选项（含上架交接 listing 原始串） */
const tradeOpenOptions = (trade: TradeRouteQuery) => ({
  role: trade.role,
  tab: trade.hasTab ? trade.tab : undefined,
  ...(trade.listing !== undefined ? { listingRaw: trade.listing } : {}),
})

/** 带 listing 的深链先落盘 pending（跨 OIDC/刷新），再由 openTradePanel 解码消费。 */
const openListingHandoff = (trade: TradeRouteQuery): void => {
  if (trade.listing !== undefined) {
    rememberPendingListing(trade.listing)
  }
  openTradePanel(tradeOpenOptions(trade))
}

const findSession = (id: string): boolean =>
  useChatStore.getState().sessions.some((session) => session.id === id)

/** 把路由应用到 UI 状态（仅状态变更；hash 已由调用方就位）。 */
const applyRouteState = (route: Route): void => {
  if (route.kind === 'add') {
    return
  }
  const chat = useChatStore.getState()
  const trade = useTradeUiState.getState()
  if (route.kind === 'session') {
    if (!findSession(route.sessionId)) {
      showToast({ key: 'sessionRouteMissing', type: 'error' })
      if (chat.activeId !== null) {
        newChat()
      }
      if (trade.panelOpen) {
        closeTradePanel()
      }
      navigate({ kind: 'home', trade: null }, { replace: true })
      return
    }
    if (chat.activeId !== route.sessionId) {
      selectSession(route.sessionId)
    }
    if (route.trade) {
      openListingHandoff(route.trade)
    } else if (trade.panelOpen) {
      closeTradePanel()
    }
    return
  }
  // home
  if (chat.activeId !== null) {
    newChat()
  }
  if (route.trade) {
    openListingHandoff(route.trade)
  } else if (trade.panelOpen) {
    closeTradePanel()
  }
}

/** 应用外部路由（popstate / hashchange）：带 View Transition，且期间禁止状态反写 hash。 */
const applyRoute = (route: Route): void => {
  if (route.kind === 'add') {
    return
  }
  routeApplyInFlight += 1
  withViewTransition(() => {
    applying = true
    try {
      applyRouteState(route)
    } finally {
      applying = false
      routeApplyInFlight -= 1
    }
  }).finally(() => {
    // 回调已执行（或降级同步路径）：若此时状态推导与 hash 不一致（如非法参数归一）补齐一次
    scheduleRouteSync()
  })
}

/**
 * 启动/刷新初始化（kernel 在恢复 activeId 后、render 后调用）：
 * - `#/add?u=` → 原样保留，不动；
 * - `#/s/<id>`（存在）→ 选中该会话并应用交易参数，replaceState 归一；
 * - `#/s/<id>`（不存在）→ toast + 回新对话 + replaceState `#/`；
 * - `#/` / 未知 hash → 保留已恢复的 activeId（或 null），应用交易参数并 replaceState 归一。
 */
export const initializeRoute = (): void => {
  if (typeof window === 'undefined') {
    return
  }
  const route = parseRoute(window.location.hash)
  if (route.kind === 'add') {
    return
  }
  const chat = useChatStore.getState()
  if (route.kind === 'session') {
    if (findSession(route.sessionId)) {
      if (chat.activeId !== route.sessionId) {
        selectSession(route.sessionId)
      }
      if (route.trade) {
        openListingHandoff(route.trade)
      } else if (recallPendingListing() !== null) {
        openTradePanel({ role: 'seller', tab: 'products', listingRaw: recallPendingListing() ?? undefined })
      } else if (useTradeUiState.getState().panelOpen) {
        closeTradePanel()
      }
      flushRouteSync({ replace: true, force: true })
      return
    }
    showToast({ key: 'sessionRouteMissing', type: 'error' })
    if (chat.activeId !== null) {
      newChat()
    }
    if (useTradeUiState.getState().panelOpen) {
      closeTradePanel()
    }
    navigate({ kind: 'home', trade: null }, { replace: true })
    return
  }
  // home / 未知 hash：保留 kernel 已恢复的 activeId，应用交易参数后归一 hash
  // （归一同时移除 `listing` 参数：刷新不再二次弹、预填后不重复预填）
  if (route.trade) {
    openListingHandoff(route.trade)
  } else {
    // OIDC 跳转/刷新会丢 hash：未消费的上架交接包从 sessionStorage 恢复
    const pending = recallPendingListing()
    if (pending !== null) {
      openTradePanel({ role: 'seller', tab: 'products', listingRaw: pending })
    }
  }
  flushRouteSync({ replace: true, force: true })
}

/**
 * 在 App 挂载时安装：路由监听（popstate/hashchange）+ 状态订阅（activeId / 交易面板）→ 同步 hash。
 * 幂等：重复调用只保留一份监听。返回卸载函数。
 */
export const installAppRouting = (): (() => void) => {
  if (typeof window === 'undefined' || routingInstalled) {
    return () => {}
  }
  routingInstalled = true
  const unsubscribeChat = useChatStore.subscribe((state, prev) => {
    if (state.activeId === prev.activeId) {
      return
    }
    // 切换会话/新对话一律关闭交易面板（桌面侧栏、抽屉、引用芯片、小程序等所有入口统一）
    if (!applying && useTradeUiState.getState().panelOpen) {
      closeTradePanel()
    }
    scheduleRouteSync()
  })
  const unsubscribeTrade = useTradeUiState.subscribe((state, prev) => {
    if (
      state.panelOpen === prev.panelOpen &&
      state.role === prev.role &&
      state.buyerTab === prev.buyerTab &&
      state.sellerTab === prev.sellerTab
    ) {
      return
    }
    if (state.panelOpen !== prev.panelOpen || state.role !== prev.role) {
      // 关闭旧抽屉入口关联的面板不自动收抽屉；打开/关闭/切角色只同步 hash
      scheduleRouteSync()
      return
    }
    scheduleRouteSync()
  })
  const uninstallListener = installRouteListener(applyRoute)
  return () => {
    unsubscribeChat()
    unsubscribeTrade()
    uninstallListener()
    if (syncTimer !== null) {
      clearTimeout(syncTimer)
      syncTimer = null
    }
    routingInstalled = false
  }
}

/** 仅测试/探针用：重置路由模块内部状态（不触碰 history）。 */
export const __resetRoutingForTests = (): void => {
  applying = false
  routeApplyInFlight = 0
  routingInstalled = false
  if (syncTimer !== null) {
    clearTimeout(syncTimer)
    syncTimer = null
  }
}
