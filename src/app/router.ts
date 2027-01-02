/**
 * Hash 路由（零依赖，纯函数可测；chat-session-refs-router §4）。
 *
 * 路由形态（`location.hash`，默认 `#/`）：
 * - `#/` → 新对话（Welcome，`activeId=null`）；可选查询 `?panel=trade&role=buyer|seller&tab=<tabKey>`
 * - `#/s/<sessionId>` → 会话视图；可选查询 `?panel=trade&role=...&tab=...`
 * - `#/add?u=<username>`（或 `#/add`）→ 账号添加链接：**原样保留不吞不改写**（由既有扫码/粘贴逻辑消费）
 * - 未知 hash → `{ kind: 'home', unknown: true }`（调用方 replaceState 归一为 `#/`；`#/add` 永不归一）
 *
 * 交易面板叠层用查询参数表达：`panel=trade`（仅该值开启面板，其它值忽略）、
 * `role=buyer|seller`（缺省/非法回退 buyer）、`tab=<tabKey>`（非法回退空，由 UI 取角色默认 Tab）。
 */
export type TradeRouteRole = 'buyer' | 'seller'

export type TradeRouteQuery = {
  role: TradeRouteRole
  /** 空串 = 未指定，调用方按角色默认 Tab（buyer: products / seller: products） */
  tab: string
  /** 查询里是否带了 tab 参数（用于区分「指定了 tab」与「未指定」） */
  hasTab: boolean
  /** 上架交接深链的 listing 原始 base64url（仅查询带 listing 参数时出现；不参与 buildRoute） */
  listing?: string
}

export type HomeRoute = {
  kind: 'home'
  /** 交易面板叠在新对话上时的查询参数（`panel=trade`） */
  trade: TradeRouteQuery | null
  /** 原始 hash 不是已知路由（调用方 replaceState 归一） */
  unknown?: boolean
  /** 原始 hash（调试用；不参与 buildRoute） */
  raw?: string
}

export type SessionRoute = {
  kind: 'session'
  sessionId: string
  trade: TradeRouteQuery | null
}

export type AddRoute = {
  kind: 'add'
  username: string | null
  /** 原始 hash（`#/add` 及其查询保持原样） */
  raw: string
}

export type Route = HomeRoute | SessionRoute | AddRoute

const isTradeRole = (value: string): value is TradeRouteRole =>
  value === 'buyer' || value === 'seller'

const decodeSegment = (value: string): string => {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

const encodeSegment = (value: string): string => encodeURIComponent(value)

/** 解析查询串（不带 `?`）中的交易面板参数；无 `panel=trade` 返回 null。 */
const parseTradeQuery = (query: string): TradeRouteQuery | null => {
  if (!query) {
    return null
  }
  const params = new URLSearchParams(query)
  if (params.get('panel') !== 'trade') {
    return null
  }
  const hasListing = params.has('listing')
  const listingRaw = hasListing ? (params.get('listing') ?? '') : undefined
  const roleParam = params.get('role') ?? ''
  // 带 listing 的上架交接深链：强制落到卖家角色（「上架商品」表单位于卖家商品页）
  const role: TradeRouteRole = hasListing
    ? 'seller'
    : isTradeRole(roleParam)
      ? roleParam
      : 'buyer'
  // 上架交接必须落到卖家「商品管理」页：忽略请求里的 tab（否则 orders 页不挂载预填表单）
  const tab = hasListing ? 'products' : (params.get('tab') ?? '')
  return {
    role,
    tab,
    hasTab: hasListing ? true : params.has('tab'),
    ...(hasListing ? { listing: listingRaw } : {}),
  }
}

/** 把交易面板查询参数编码为 `?panel=trade&role=...&tab=...`（无面板返回空串）。 */
const buildTradeQuery = (trade: TradeRouteQuery | null): string => {
  if (!trade) {
    return ''
  }
  const params = new URLSearchParams()
  params.set('panel', 'trade')
  params.set('role', trade.role === 'seller' ? 'seller' : 'buyer')
  if (trade.tab) {
    params.set('tab', trade.tab)
  }
  return `?${params.toString()}`
}

/**
 * 解析 `location.hash`（可带或不带前导 `#`）为 Route。
 * 纯函数：不读写 window/history，不抛异常。
 */
export const parseRoute = (hash: string): Route => {
  const raw = typeof hash === 'string' ? hash : ''
  // hash 可能是 '#/s/x?panel=trade'、'#/s/x'、'/'（无 # 的裸路径）或 ''
  const withoutHash = raw.startsWith('#') ? raw.slice(1) : raw
  const qIndex = withoutHash.indexOf('?')
  const pathPart = qIndex >= 0 ? withoutHash.slice(0, qIndex) : withoutHash
  const query = qIndex >= 0 ? withoutHash.slice(qIndex + 1) : ''

  // 账号添加链接：#/add 或 #/add?...：原样保留，不归一、不改写
  if (pathPart === '/add' || pathPart === '/add/') {
    let username: string | null = null
    if (query) {
      const u = new URLSearchParams(query).get('u')
      username = u && u.trim() ? u.trim() : null
    }
    return { kind: 'add', username, raw }
  }

  if (pathPart === '/' || pathPart === '' || pathPart === '/trade' || pathPart === '/trade/') {
    const trade = parseTradeQuery(query)
    // 无 hash（首次打开）、'#/' 与上架交接深链 '#/trade?panel=trade...'（含可选 panel 查询）都是 home；
    // 其余未知查询也仍视作 home
    return { kind: 'home', trade }
  }

  if (pathPart.startsWith('/s/')) {
    const rest = pathPart.slice('/s/'.length)
    const slash = rest.indexOf('/')
    const idPart = slash >= 0 ? rest.slice(0, slash) : rest
    const sessionId = decodeSegment(idPart).trim()
    if (!sessionId || slash >= 0) {
      return { kind: 'home', trade: parseTradeQuery(query), unknown: true, raw }
    }
    return { kind: 'session', sessionId, trade: parseTradeQuery(query) }
  }

  return { kind: 'home', trade: parseTradeQuery(query), unknown: true, raw }
}

/** Route → hash 字符串（以 `#` 开头；`#/add` 原样返回 raw）。 */
export const buildRoute = (route: Route): string => {
  if (route.kind === 'add') {
    return route.raw && route.raw.startsWith('#') ? route.raw : `#${route.raw || '/add'}`
  }
  if (route.kind === 'session') {
    return `#/s/${encodeSegment(route.sessionId)}${buildTradeQuery(route.trade)}`
  }
  return `#/${buildTradeQuery(route.trade)}`
}

/** 与 `route` 语义等价的 canonical hash（用于归一/比较）。 */
export const canonicalHash = (route: Route): string => buildRoute(route)

export type NavigateOptions = {
  /** true = replaceState（不新增历史项）；缺省 pushState */
  replace?: boolean
}

/**
 * 写 history（只改 hash，保持 pathname/search 不变——OIDC 回调的 `?code=` 等 search 参数不受影响）。
 * 不触发 hashchange/popstate（pushState 本身不触发）；路由监听靠调用方显式应用或浏览器前进/后退。
 */
export const navigate = (route: Route, options: NavigateOptions = {}): string => {
  const hash = buildRoute(route)
  if (typeof window === 'undefined' || typeof window.history === 'undefined') {
    return hash
  }
  const { pathname, search } = window.location
  const url = `${pathname}${search}${hash}`
  try {
    if (options.replace) {
      window.history.replaceState(window.history.state, '', url)
    } else {
      window.history.pushState(window.history.state, '', url)
    }
  } catch {
    // 历史 API 不可用（极端沙盒）时退回直接写 hash（会触发 hashchange）
    try {
      window.location.hash = hash
    } catch {
      // ignore
    }
  }
  return hash
}

/** 仅把当前 hash 归一为 canonical（replaceState），不新增历史项。 */
export const normalizeHash = (route: Route): string => navigate(route, { replace: true })

/**
 * 安装路由变化监听（popstate + hashchange）：浏览器前进/后退、手动改 hash、外部链接跳转。
 * 返回卸载函数。回调收到解析后的 Route；`#/add` 也会正常回调（调用方不得改写它）。
 */
export const installRouteListener = (onRoute: (route: Route) => void): (() => void) => {
  if (typeof window === 'undefined') {
    return () => {}
  }
  let timer: ReturnType<typeof setTimeout> | null = null
  // popstate 与 hashchange 在同一导航中可能各触发一次（同一 hash）：
  // 以微任务/下一拍合并，读取最终 location.hash 只派发一次（不能用“与上次 hash 比较”去重，
  // 因为 navigate() 的 pushState 不会通知监听器，会让记录的旧 hash 把真正的回退吞掉）。
  const schedule = () => {
    if (timer !== null) {
      return
    }
    timer = setTimeout(() => {
      timer = null
      onRoute(parseRoute(window.location.hash))
    }, 0)
  }
  const onPop = () => schedule()
  const onHashChange = () => schedule()
  window.addEventListener('popstate', onPop)
  window.addEventListener('hashchange', onHashChange)
  return () => {
    window.removeEventListener('popstate', onPop)
    window.removeEventListener('hashchange', onHashChange)
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }
}
