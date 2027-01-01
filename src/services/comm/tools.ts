/**
 * 频道/子域 WebMCP 工具面（`channel_*` + `host_*`，零存储通讯 v1 §4/§6）：
 * - 12 个工具：channel_create / channel_list / channel_publish / channel_subscribe / channel_unsubscribe /
 *   channel_set_allowlist / channel_recent（7）+ host_status / host_routes_list / host_route_set /
 *   host_route_delete / host_invoke（5）；
 * - source: `'comm'`；iframe 一律不可调用（缺省白名单之外 → FORBIDDEN；AI 工具循环可调）；
 * - `channel_create`/`channel_set_allowlist` 需已验证（KEK），否则返回可读 `TRADE_LOCKED`；
 * - `host_invoke` 本机自测调用已注册 host 处理器（走网关相同分发，不发起网络请求）。
 */
import { registerTool, WebMcpToolError, type WebMcpTool } from '../webmcp/registry.js'
import type { ToolExecContext } from '../webmcp/context.js'
import { useHiveSession } from '../hive.js'
import { getChannelAllow } from './channelRuntime.js'
import {
  ChannelError,
  createLocalChannel,
  listLocalChannels,
  publishLocalChannel,
  recentChannelFrames,
  setLocalChannelAllowlist,
} from './channels.js'
import {
  deleteHostRoute,
  HostRouteError,
  invokeHostRoute,
  listHostRoutes,
  BUILTIN_HOST_ROUTES,
  setHostRoute,
  type HostRouteInput,
} from './hostRoutes.js'
import {
  getSubscribedChannels,
  isCommOnline,
  subscribeChannel,
  unsubscribeChannel,
  useCommStore,
} from './client.js'
import { userHostUrl } from './userHost.js'

const json = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? 'null'
  } catch {
    return JSON.stringify({ error: 'RESULT_NOT_SERIALIZABLE' })
  }
}

const requireString = (args: Record<string, unknown>, field: string, maxLength = 256): string => {
  const value = args[field]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new WebMcpToolError('E_VALIDATION', `${field} 必须是非空字符串`)
  }
  const trimmed = value.trim()
  if (trimmed.length > maxLength) {
    throw new WebMcpToolError('E_VALIDATION', `${field} 过长（上限 ${maxLength}）`)
  }
  return trimmed
}

const optionalString = (args: Record<string, unknown>, field: string, maxLength = 256): string | undefined => {
  const value = args[field]
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== 'string') {
    throw new WebMcpToolError('E_VALIDATION', `${field} 必须是字符串`)
  }
  const trimmed = value.trim()
  if (trimmed.length > maxLength) {
    throw new WebMcpToolError('E_VALIDATION', `${field} 过长（上限 ${maxLength}）`)
  }
  return trimmed || undefined
}

const clampLimit = (args: Record<string, unknown>, fallback = 20): number => {
  const raw = args.limit
  if (raw === undefined || raw === null) {
    return fallback
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new WebMcpToolError('E_VALIDATION', 'limit 必须是数字')
  }
  return Math.max(1, Math.min(100, Math.floor(raw)))
}

const wrapError = (error: unknown): never => {
  if (error instanceof WebMcpToolError) {
    throw error
  }
  if (error instanceof ChannelError || error instanceof HostRouteError) {
    throw new WebMcpToolError(error.code, error.message || error.code)
  }
  if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
    const code = String((error as { code: string }).code)
    const message = error instanceof Error ? error.message : code
    throw new WebMcpToolError(code, message || code)
  }
  if (error instanceof Error) {
    throw new WebMcpToolError('TOOL_ERROR', error.message || 'TOOL_ERROR')
  }
  throw new WebMcpToolError('TOOL_ERROR', '操作失败，请重试')
}

type ChannelMcpTool = WebMcpTool & {
  name: string
  source: 'comm'
}

/** 构造 channel_* 与 host_* 工具清单（execute 统一返回 JSON 字符串） */
export const createCommTools = (): ChannelMcpTool[] => {
  const tools: ChannelMcpTool[] = [
    {
      name: 'channel_create',
      source: 'comm',
      description:
        '创建本地频道身份（随机 ML-DSA-65 签名密钥对，私钥用交易密码 KEK 包裹存本地 IndexedDB channels；channelId = base64url(sha3_256(signPubRaw))；按当前账号隔离）。需先验证交易密码，未验证返回 TRADE_LOCKED。参数 label?（可选频道标签，≤128 字符）。返回 {channelId, signPubKey, label?, createdAt, updatedAt}。',
      inputSchema: {
        type: 'object',
        properties: { label: { type: 'string', maxLength: 128 } },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      execute: async (args) => {
        const label = optionalString(args, 'label', 128)
        const record = await createLocalChannel(label)
        return {
          channelId: record.channelId,
          signPubKey: record.signPubKey,
          ...(record.label ? { label: record.label } : {}),
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
        }
      },
    },
    {
      name: 'channel_list',
      source: 'comm',
      description:
        '列出当前账号的本地频道身份（channels store；不含私钥包裹，按账号隔离）。返回 {items:[{channelId, signPubKey, label?, allow, createdAt, updatedAt}], total}。allow 为该频道本地监听者公钥白名单（null=不限制）。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: async () => {
        const items = await listLocalChannels()
        return {
          items: items.map((item) => ({
            channelId: item.channelId,
            signPubKey: item.signPubKey,
            ...(item.label ? { label: item.label } : {}),
            allow: item.allow ?? getChannelAllow(item.channelId) ?? null,
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
          })),
          total: items.length,
        }
      },
    },
    {
      name: 'channel_publish',
      source: 'comm',
      description:
        '用本地频道身份私钥构造并签名频道帧（fde2e-channel-v1）后经 WS channel.publish 发布。参数 channel（本地 channelId）、payload（任意 JSON）。返回 {channel, seq, delivered, online}。未验证返回 TRADE_LOCKED；非本地频道返回 CHANNEL_NOT_FOUND。',
      inputSchema: {
        type: 'object',
        properties: {
          channel: { type: 'string', minLength: 1, maxLength: 256 },
          payload: {},
        },
        required: ['channel', 'payload'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      execute: async (args) => {
        const channel = requireString(args, 'channel')
        if (!('payload' in args)) {
          throw new WebMcpToolError('E_VALIDATION', 'payload 必填')
        }
        return await publishLocalChannel(channel, args.payload)
      },
    },
    {
      name: 'channel_subscribe',
      source: 'comm',
      description:
        '订阅频道（WS channel.subscribe；重连后自动重订阅）。参数 channel。返回 {ok, online?, channel}。离线时返回 E_COMM_OFFLINE。',
      inputSchema: {
        type: 'object',
        properties: { channel: { type: 'string', minLength: 1, maxLength: 256 } },
        required: ['channel'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      execute: async (args) => {
        const channel = requireString(args, 'channel')
        const result = await subscribeChannel(channel)
        return { channel, ...result }
      },
    },
    {
      name: 'channel_unsubscribe',
      source: 'comm',
      description: '退订频道（WS channel.unsubscribe；同时从重连重订阅列表移除）。参数 channel。返回 {ok, channel}。',
      inputSchema: {
        type: 'object',
        properties: { channel: { type: 'string', minLength: 1, maxLength: 256 } },
        required: ['channel'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      execute: async (args) => {
        const channel = requireString(args, 'channel')
        const result = await unsubscribeChannel(channel)
        return { channel, ...result }
      },
    },
    {
      name: 'channel_set_allowlist',
      source: 'comm',
      description:
        '频道主发布并签名 channel.settings 帧（payload {type:"channel.settings", allow:[...], ts}）→ WS publishChannel，同时本地立即生效并持久化（channels.allow）。allow 是**监听者公钥白名单**（ML-DSA-65 公钥 base64url 数组，元素 ≤256 个、每个 ≤4096 字符；空数组=不限制）：订阅方本地 allow 非空时，只有其本机监听者公钥（联系人配对本端公钥 ownSignPub + 本机频道公钥）在 allow 中才接受该频道普通帧。参数 channel（本地频道）、allow。返回 {channel, allow, seq, delivered, online}。未验证返回 TRADE_LOCKED。',
      inputSchema: {
        type: 'object',
        properties: {
          channel: { type: 'string', minLength: 1, maxLength: 256 },
          allow: { type: 'array', items: { type: 'string' } },
        },
        required: ['channel', 'allow'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      execute: async (args) => {
        const channel = requireString(args, 'channel')
        if (!Array.isArray(args.allow) || args.allow.some((item) => typeof item !== 'string')) {
          throw new WebMcpToolError('E_VALIDATION', 'allow 必须是字符串数组')
        }
        const allow = args.allow as string[]
        if (allow.length > 256) {
          throw new WebMcpToolError('E_VALIDATION', 'allow 不能超过 256 个元素')
        }
        for (const pub of allow) {
          if (!pub || pub.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(pub)) {
            throw new WebMcpToolError('E_VALIDATION', 'allow 元素必须是合法 base64url 公钥（每个 ≤4096 字符，覆盖 ML-DSA-65 2603 字符公钥）')
          }
        }
        return await setLocalChannelAllowlist(channel, allow)
      },
    },
    {
      name: 'channel_recent',
      source: 'comm',
      description:
        '读取当前账号已验签且通过监听者白名单的最近频道帧（去重后，内存有界，最多 100 条）。参数 channel?（过滤频道）、limit?（默认 20，最大 100）。返回 {items:[{channel, seq, ts, signPubKey, payload}], total}（不返回大体积 sig，需完整帧可经监听器/原始帧获取）。',
      inputSchema: {
        type: 'object',
        properties: {
          channel: { type: 'string', maxLength: 256 },
          limit: { type: 'number', minimum: 1, maximum: 100 },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const channel = optionalString(args, 'channel') ?? null
        const limit = clampLimit(args)
        const items = recentChannelFrames(channel, limit).map((frame) => ({
          channel: frame.channel,
          seq: frame.seq,
          ts: frame.ts,
          signPubKey: frame.signPubKey,
          payload: frame.payload,
        }))
        return { items, total: items.length }
      },
    },
    {
      name: 'host_status',
      source: 'comm',
      description:
        '读取用户子域网关状态：{online, commOnline, registered, hostUrl, username, subscribedChannels}。online/commOnline 为通讯在线状态，registered 为 host.register 是否完成，hostUrl 为当前账号子域 URL 基（如 https://alice.user.chat.fde2e.com/），subscribedChannels 为当前账号已订阅频道列表。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: async () => {
        const state = useCommStore.getState()
        const username = useHiveSession.getState().account?.username ?? null
        let hostUrl: string | null = null
        if (username) {
          try {
            hostUrl = `${userHostUrl(username, '/').replace(/\/+$/, '')}/`
          } catch {
            hostUrl = null
          }
        }
        return {
          online: state.online,
          commOnline: isCommOnline(),
          registered: state.hostRegistered,
          hostUrl,
          username,
          subscribedChannels: getSubscribedChannels(),
        }
      },
    },
    {
      name: 'host_routes_list',
      source: 'comm',
      description:
        '列出已注册的子域路由：内置 /goods 处理器（5 条）+ 当前账号本地自定义 hostRoutes（按账号隔离）。返回 {items:[{method, path, builtin, status?, headers?, body?}], total, localTotal}。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: async () => {
        const local = await listHostRoutes()
        const builtin = BUILTIN_HOST_ROUTES.map((item) => ({ ...item }))
        const custom = local.map((item) => ({
          method: item.method,
          path: item.path,
          key: `${item.method} ${item.path}`,
          builtin: false,
          status: item.status,
          headers: item.headers,
          body: item.body,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
        }))
        return { items: [...builtin, ...custom], total: builtin.length + custom.length, localTotal: custom.length }
      },
    },
    {
      name: 'host_route_set',
      source: 'comm',
      description:
        'upsert 当前账号的本地子域自定义路由（hostRoutes store；逻辑 key="<METHOD> <path>"，存储按账号隔离，只服务本人子域）。参数 method（GET/POST/OPTIONS）、path（必须以 / 开头；仅 ASCII 安全字符 [A-Za-z0-9-._~/$]，不得含 ..、?、#、//、%、反斜杠、空白、控制字符，≤256；保留前缀 /goods、/goods/... 拒绝）、status?（100..599，默认 200）、headers?（字符串键值；合法 header 名、无 CR/LF/控制字符；access-control-*、vary、cache-control、content-type、set-cookie、CSP/XFO 等保留头不可覆盖）、body（JSON 可序列化 ≤64KB）。校验失败返回可读错误且不写库。返回 {ok, route}。',
      inputSchema: {
        type: 'object',
        properties: {
          method: { type: 'string', enum: ['GET', 'POST', 'OPTIONS'] },
          path: { type: 'string', minLength: 1, maxLength: 256 },
          status: { type: 'number', minimum: 100, maximum: 599 },
          headers: { type: 'object' },
          body: {},
        },
        required: ['method', 'path'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      execute: async (args) => {
        const input: HostRouteInput = {
          method: args.method,
          path: args.path,
          ...('status' in args ? { status: args.status } : {}),
          ...('headers' in args ? { headers: args.headers } : {}),
          ...('body' in args ? { body: args.body } : {}),
        }
        const record = await setHostRoute(input)
        return {
          ok: true,
          route: { ...record, key: `${record.method} ${record.path}` },
        }
      },
    },
    {
      name: 'host_route_delete',
      source: 'comm',
      description:
        '删除当前账号的本地子域自定义路由（幂等，按账号隔离）。参数 method（GET/POST/OPTIONS）、path（合法路径）。返回 {ok:true, deleted:boolean, key}；不存在时 deleted=false。',
      inputSchema: {
        type: 'object',
        properties: {
          method: { type: 'string', enum: ['GET', 'POST', 'OPTIONS'] },
          path: { type: 'string', minLength: 1, maxLength: 256 },
        },
        required: ['method', 'path'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      execute: async (args) => await deleteHostRoute(args.method, args.path),
    },
    {
      name: 'host_invoke',
      source: 'comm',
      description:
        '本机自测调用当前账号已注册的 host 处理器（走与网关相同的分发：只服务本人路由、/goods 优先；不发起网络请求、不经过服务端）。参数 method?（GET/POST/OPTIONS，默认 GET）、path（与 host_route_set 同等严格校验，保留前缀 /goods 允许调用内置处理器）、query?、headers?（同 host_route_set 校验）、body?（可序列化，≤1MiB 网关请求体上限）。返回 {status, headers, body}（未命中 404）。',
      inputSchema: {
        type: 'object',
        properties: {
          method: { type: 'string' },
          path: { type: 'string', minLength: 1, maxLength: 256 },
          query: { type: 'string' },
          headers: { type: 'object' },
          body: {},
        },
        required: ['path'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      execute: async (args) => {
        const path = requireString(args, 'path')
        const query = optionalString(args, 'query')
        return await invokeHostRoute({
          method: args.method,
          path,
          ...(query !== undefined ? { query } : {}),
          ...('headers' in args ? { headers: args.headers } : {}),
          ...('body' in args ? { body: args.body } : {}),
        })
      },
    },
  ]
  return tools.map((tool) => ({
    ...tool,
    execute: async (args: Record<string, unknown>, ctx: ToolExecContext) => {
      void ctx
      try {
        return json(await tool.execute(args, ctx))
      } catch (error) {
        return wrapError(error)
      }
    },
  }))
}

let registered = false

/** 注册全部 channel_* 与 host_* 工具到 WebMCP 注册表（幂等） */
export const registerCommTools = (): void => {
  if (registered) {
    return
  }
  registered = true
  for (const tool of createCommTools()) {
    registerTool(tool)
  }
}

/** 供测试/UI 查看工具名清单 */
export const COMM_TOOL_NAMES = [
  'channel_create',
  'channel_list',
  'channel_publish',
  'channel_subscribe',
  'channel_unsubscribe',
  'channel_set_allowlist',
  'channel_recent',
  'host_status',
  'host_routes_list',
  'host_route_set',
  'host_route_delete',
  'host_invoke',
] as const

export type CommToolName = (typeof COMM_TOOL_NAMES)[number]
