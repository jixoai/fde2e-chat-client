/**
 * 小程序管理 WebMCP 工具（miniapp_*，spec miniapp-agent-tools）：
 * - 列出本地小程序（元数据）、读取元数据/源码、创建（单文件 HTML 校验+注入+写 IndexedDB）、
 *   编辑元数据（name/description）与源码（重新校验/注入、保持 id）、删除、在指定/当前会话运行、
 *   停止运行、列出运行中的小程序；
 * - 所有结果由 registry 统一裁剪到 ≤8KB；`source:'custom'`（不标 untrusted）；
 * - 运行/停止与 host.ts 按会话多实例联动；运行会自动把会话加入后台运行。
 */
import { registerTool, WebMcpToolError, type WebMcpTool } from '../webmcp/registry.js'
import {
  deleteMiniAppById,
  getInstance,
  getInstanceRecord,
  getRunningInstances,
  getSessionInstances,
  loadMiniApps,
  runMiniAppInSession,
  stopAllMiniAppsInSession,
  stopInstancesByAppId,
  stopMiniAppInSession,
  stopMiniAppInstance,
  syncInstanceRecord,
  useMiniApp,
  type MiniAppInstance,
} from './host.js'
import {
  getMiniApp,
  importMiniAppFromText,
  updateMiniAppHtml,
  updateMiniAppMetadata,
  validateMiniAppHtml,
  type MiniAppMeta,
} from './storage.js'

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

const requireId = (args: Record<string, unknown>): string => {
  const id = str(args.id) || str(args.appId)
  if (!id) {
    throw new WebMcpToolError('E_VALIDATION', '需要 id（小程序 id）')
  }
  return id
}

const activeSessionId = async (): Promise<string | null> => {
  try {
    const chatStore = await import('../chat/store.js')
    return chatStore.useChatStore.getState().activeId
  } catch {
    return null
  }
}

const appMetaSummary = (meta: MiniAppMeta) => ({
  id: meta.id,
  name: meta.name,
  ...(meta.description ? { description: meta.description } : {}),
  title: meta.title ?? '',
  actions: meta.actions ?? [],
  createdAt: meta.createdAt,
  updatedAt: meta.updatedAt,
  bytes: meta.originalBytes,
})

const listMetaFromStore = async (): Promise<MiniAppMeta[]> => {
  const state = useMiniApp.getState()
  if (!state.loaded) {
    await loadMiniApps()
  }
  return useMiniApp.getState().apps
}

const instanceSummary = (instance: MiniAppInstance) => {
  const record = getInstanceRecord(instance.instanceId)
  return {
    instanceId: instance.instanceId,
    appId: instance.appId,
    sessionId: instance.sessionId,
    name: record?.name ?? instance.appId,
    title: instance.title || record?.title || record?.name || instance.appId,
    status: instance.status,
  }
}

export const createMiniAppManagerTools = (): WebMcpTool[] => [
  {
    name: 'miniapp_list',
    source: 'custom',
    description:
      '列出本地保存的小程序（IndexedDB，不上传）。返回 {items:[{id,name,description?,title,actions,createdAt,updatedAt,bytes?}]}。',
    inputSchema: {
      type: 'object',
      properties: { includeHtml: { type: 'boolean' } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    markUntrusted: true,
    execute: async () => {
      const metas = await listMetaFromStore()
      const items = metas.map(appMetaSummary)
      return { items, total: items.length }
    },
  },
  {
    name: 'miniapp_get',
    source: 'custom',
    description:
      '读取单个小程序的元数据；includeHtml=true 时附原始 HTML 源码（可能被 8KB 结果截断）。返回 {id,name,description?,title,actions,html?,bytes,createdAt,updatedAt} 或 {error:"MINIAPP_NOT_FOUND"}。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 64 },
        includeHtml: { type: 'boolean' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    markUntrusted: true,
    execute: async (args) => {
      const id = requireId(args)
      const record = await getMiniApp(id).catch(() => undefined)
      if (!record) {
        return { error: 'MINIAPP_NOT_FOUND', message: '小程序不存在或已被删除' }
      }
      return {
        id: record.id,
        name: record.name,
        ...(record.description ? { description: record.description } : {}),
        title: record.title ?? '',
        actions: record.actions ?? [],
        ...(args.includeHtml === true ? { html: record.html } : {}),
        bytes: record.originalBytes,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      }
    },
  },
  {
    name: 'miniapp_create',
    source: 'custom',
    description:
      '创建单文件 HTML 小程序（校验 + 注入 runtime 后写入本地 IndexedDB）。参数 html（≤4MB，仅允许 https/data: 等安全资源，禁 iframe/base/javascript:/Worker）、可选 name（≤64）、可选 description（≤500）。返回 {ok:true,id,name} 或 {error:"E_VALIDATION"|"FILE_TOO_LARGE"|...,message}。',
    inputSchema: {
      type: 'object',
      properties: {
        html: { type: 'string', minLength: 1 },
        name: { type: 'string', maxLength: 64 },
        description: { type: 'string', maxLength: 500 },
      },
      required: ['html'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    execute: async (args) => {
      const html = typeof args.html === 'string' ? args.html : ''
      if (!html.trim()) {
        return { error: 'E_VALIDATION', message: 'html 不能为空' }
      }
      const name = str(args.name) || 'HTML 小程序'
      const description = typeof args.description === 'string' ? args.description : undefined
      const result = await importMiniAppFromText(name, html, description !== undefined ? { description } : {})
      if (!result.ok) {
        return { error: result.code, message: result.message }
      }
      // 同哈希重导入可能更新既有记录（保留 name/description 等）→ 同步运行实例
      syncInstanceRecord(result.record.id, result.record)
      await loadMiniApps()
      return { ok: true, id: result.record.id, name: result.record.name }
    },
  },
  {
    name: 'miniapp_update',
    source: 'custom',
    description:
      '编辑小程序元数据（name/description）和/或源码（html：重新校验+注入，保持 id 不变）。参数 id、可选 name/description/html。返回 {ok:true,id,name,updatedAt} 或 {error:"MINIAPP_NOT_FOUND"|"E_VALIDATION"|...,message}。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 64 },
        name: { type: 'string', maxLength: 64 },
        description: { type: 'string', maxLength: 500 },
        html: { type: 'string' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    execute: async (args) => {
      const id = requireId(args)
      const hasName = typeof args.name === 'string'
      const hasDescription = typeof args.description === 'string'
      const hasHtml = typeof args.html === 'string'
      if (!hasName && !hasDescription && !hasHtml) {
        return { error: 'E_VALIDATION', message: '至少需要 name / description / html 之一' }
      }
      let record = await getMiniApp(id).catch(() => undefined)
      if (!record) {
        return { error: 'MINIAPP_NOT_FOUND', message: '小程序不存在或已被删除' }
      }
      // P2-6④/P2-7：原子性——先校验所有输入（不通过直接返回，不写任何字段），再写 html，最后写元数据
      if (hasName && String(args.name).trim().length > 64) {
        return { error: 'E_VALIDATION', message: 'name 最多 64 字符' }
      }
      if (hasDescription && String(args.description).length > 500) {
        return { error: 'E_VALIDATION', message: 'description 最多 500 字符' }
      }
      if (hasHtml) {
        const checked = await validateMiniAppHtml(String(args.html))
        if (!checked.ok) {
          return { error: checked.code, message: checked.message }
        }
      }
      if (hasHtml) {
        const updated = await updateMiniAppHtml(id, String(args.html))
        if (!updated.ok) {
          return { error: updated.code, message: updated.message }
        }
        record = updated.record
      }
      if (hasName || hasDescription) {
        const meta = await updateMiniAppMetadata(id, {
          ...(hasName ? { name: String(args.name) } : {}),
          ...(hasDescription ? { description: String(args.description) } : {}),
        })
        if (!meta.ok) {
          return { error: meta.code, message: meta.message }
        }
        record = meta.record
      }
      // P2-2：元数据/源码编辑后同步所有运行该 appId 的实例（record/injectedHtml/title/actions）
      syncInstanceRecord(record.id, record)
      await loadMiniApps()
      return { ok: true, id: record.id, name: record.name, updatedAt: record.updatedAt }
    },
  },
  {
    name: 'miniapp_delete',
    source: 'custom',
    description: '删除本地小程序（先停止其所有运行中实例）。参数 id。返回 {ok:true,id} 或 {error:"MINIAPP_NOT_FOUND"}。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', minLength: 1, maxLength: 64 } },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
    execute: async (args) => {
      const id = requireId(args)
      const existing = await getMiniApp(id).catch(() => undefined)
      if (!existing) {
        return { error: 'MINIAPP_NOT_FOUND', message: '小程序不存在或已被删除' }
      }
      await deleteMiniAppById(id)
      return { ok: true, id }
    },
  },
  {
    name: 'miniapp_run',
    source: 'custom',
    description:
      '在指定会话（默认当前活跃会话；没有活跃会话时自动新建一个会话承载）中运行小程序（同会话同 appId 幂等；每会话最多 4 个）。参数 id、可选 sessionId。返回 {ok:true,sessionId,instanceId} 或 {error:"MINIAPP_NOT_FOUND"|"MINIAPP_LIMIT_REACHED",message}。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 64 },
        appId: { type: 'string', minLength: 1, maxLength: 64 },
        sessionId: { type: 'string', maxLength: 128 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    execute: async (args) => {
      const id = requireId(args)
      const sessionId = str(args.sessionId)
      const result = await runMiniAppInSession(id, sessionId)
      if (!result.ok) {
        return { error: result.code, message: result.message }
      }
      return { ok: true, sessionId: result.sessionId, instanceId: result.instanceId }
    },
  },
  {
    name: 'miniapp_stop',
    source: 'custom',
    description:
      '停止运行中的小程序：给 instanceId 停指定实例；给 appId（+可选 sessionId）停该 app 的实例；只给 sessionId 停该会话全部实例；都不给则停活跃会话全部实例。返回 {ok:true,stopped}。',
    inputSchema: {
      type: 'object',
      properties: {
        instanceId: { type: 'string', maxLength: 256 },
        appId: { type: 'string', maxLength: 64 },
        id: { type: 'string', maxLength: 64 },
        sessionId: { type: 'string', maxLength: 128 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    execute: async (args) => {
      const instanceId = str(args.instanceId)
      const appId = str(args.appId) || str(args.id)
      const sessionId = str(args.sessionId)
      let stopped = 0
      if (instanceId) {
        stopped = stopMiniAppInstance(instanceId) ? 1 : 0
      } else if (appId && sessionId) {
        // 只停指定会话中该 app 的实例
        stopped = stopMiniAppInSession(appId, sessionId) ? 1 : 0
      } else if (appId) {
        stopped = stopInstancesByAppId(appId)
      } else if (sessionId) {
        stopped = stopAllMiniAppsInSession(sessionId)
      } else {
        const active = await activeSessionId()
        stopped = active ? stopAllMiniAppsInSession(active) : 0
      }
      return { ok: true, stopped }
    },
  },
  {
    name: 'miniapp_list_running',
    source: 'custom',
    description:
      '列出运行中的小程序实例（可限定 sessionId）。返回 {items:[{instanceId,appId,sessionId,name,title,status}], sessions:{sessionId:count}}。',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string', maxLength: 128 } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    execute: async (args) => {
      const sessionId = str(args.sessionId)
      const instances = sessionId ? getSessionInstances(sessionId) : getRunningInstances()
      const sessions: Record<string, number> = {}
      for (const instance of getRunningInstances()) {
        sessions[instance.sessionId] = (sessions[instance.sessionId] ?? 0) + 1
      }
      const items = instances.map(instanceSummary)
      return { items, sessions }
    },
  },
]

let registered = false

/** 注册 miniapp_* 管理工具到 WebMCP 注册表（幂等） */
export const registerMiniAppManagerTools = (): void => {
  if (registered) {
    return
  }
  registered = true
  for (const tool of createMiniAppManagerTools()) {
    registerTool(tool)
  }
}

/** 供测试/UI 查看工具名清单 */
export const MINIAPP_MANAGER_TOOL_NAMES = [
  'miniapp_list',
  'miniapp_get',
  'miniapp_create',
  'miniapp_update',
  'miniapp_delete',
  'miniapp_run',
  'miniapp_stop',
  'miniapp_list_running',
] as const

export type { MiniAppInstance }
export { getInstance }
