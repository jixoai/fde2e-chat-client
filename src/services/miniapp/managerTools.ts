/**
 * 小程序管理 WebMCP 工具（miniapp_*，spec miniapp-agent-tools / miniapp-code-tools）：
 * - 列出本地小程序（元数据）、读取元数据/源码、创建（单文件 HTML 校验+注入+写 IndexedDB）、
 *   编辑元数据（name/description）与源码（重新校验/注入、保持 id）、删除、在指定/当前会话运行、
 *   停止运行、列出运行中的小程序；
 * - 源码读取/编辑工具（1-based 行号）：miniapp_read_metadata / miniapp_read_lines /
 *   miniapp_replace / miniapp_insert / miniapp_append（写入后重新校验+注入、保持 id、同步运行实例）；
 * - 截屏：miniapp_screenshot {id?, instanceId?, selector?} 在目标实例 iframe 内用内嵌 SnapDOM 截 PNG，
 *   以 tool_result image 交给模型看布局；
 * - 所有读取/写入工具自动返回 lint 诊断（lintBridge，前 20 条 + 计数 + truncated）；
 * - 所有结果由 registry 统一裁剪到 ≤8KB；`source:'custom'`（不标 untrusted）；
 * - 运行/停止与 host.ts 按会话多实例联动；运行会自动把会话加入后台运行。
 */
import {
  registerTool,
  WebMcpToolError,
  withToolImages,
  type WebMcpTool,
} from '../webmcp/registry.js'
import {
  deleteMiniAppById,
  getInstance,
  getInstanceRecord,
  getRunningInstances,
  getSessionInstances,
  loadMiniApps,
  activateMiniAppSessionPanel,
  requestMiniAppScreenshot,
  resumeMiniAppInstance,
  runMiniAppInSession,
  waitForAppInstancesReady,
  suspendMiniAppInstance,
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
  replaceMiniAppHtml,
  updateMiniAppMetadata,
  validateMiniAppHtml,
  type MiniAppMeta,
  type MiniAppRecord,
} from './storage.js'
import { lintForHtml } from './lintBridge.js'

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

const ENV_NOTE =
  '小程序运行在类手机窗口（移动端竖屏全屏约 390×844；桌面端约 480px 宽侧栏、高约 900）：默认按竖屏/窄屏做响应式适配（100dvh/svh、clamp、竖屏媒体查询），不要假设宽屏桌面；可用 FDE2E_HOST.env 获取实时容器尺寸。'

const LINT_NOTE =
  '结果自动附 lint 诊断 {available,count,bySeverity:{error,warning,info},diagnostics(前 20 条),truncated?,error?}（source html|javascript|css，1-based 行号）；lint 引擎不可用/抛错时 available:false 并保留 error，不会伪装成无诊断。'

// ---------------------------------------------------------------------------
// 源码行操作（1-based 行号；LF/CRLF 统一按 \n 拆分，保留原始换行类型）
// ---------------------------------------------------------------------------

type LineSplit = { lines: string[]; eol: '\n' | '\r\n'; trailingNewline: boolean }

/** 按 \n 拆行（行内保留 \r 便于精确还原 CRLF）；行号 1-based */
const splitLines = (html: string): LineSplit => {
  const eol: '\n' | '\r\n' = /\r\n/.test(html) ? '\r\n' : '\n'
  const normalized = html.replace(/\r\n/g, '\n')
  const trailingNewline = normalized.endsWith('\n')
  const raw = normalized.split('\n')
  const lines = trailingNewline ? raw.slice(0, -1) : raw
  return { lines, eol, trailingNewline }
}

const joinLines = (lines: string[], eol: '\n' | '\r\n', trailingNewline: boolean): string => {
  const text = lines.join(eol)
  return trailingNewline && lines.length > 0 ? `${text}${eol}` : text
}

const MAX_READ_LINES = 400
const MAX_READ_BYTES = 64 * 1024
const MAX_EDIT_CONTENT_BYTES = 1024 * 1024
const MAX_REPLACE_LINES = 2000
const MAX_LINE_LENGTH = 4000

/** 读取 [start,end] 行（1-based 闭区间）：越界 clamp 并说明；非法参数返回 E_VALIDATION */
const readLineRange = (
  html: string,
  startRaw: unknown,
  endRaw: unknown
): { ok: true; start: number; end: number; totalLines: number; lines: { line: number; text: string }[]; text: string; clamped: boolean } | { ok: false; code: string; message: string } => {
  const split = splitLines(html)
  const totalLines = split.lines.length === 0 ? 0 : split.lines.length
  const start = typeof startRaw === 'number' && Number.isInteger(startRaw) ? startRaw : Number(startRaw)
  if (!Number.isFinite(start) || !Number.isInteger(start)) {
    return { ok: false, code: 'E_VALIDATION', message: 'start 必须是整数行号（≥1）' }
  }
  let end: number
  if (endRaw === undefined || endRaw === null) {
    end = Math.min(totalLines, start + 99)
  } else {
    end = typeof endRaw === 'number' ? endRaw : Number(endRaw)
    if (!Number.isFinite(end) || !Number.isInteger(end)) {
      return { ok: false, code: 'E_VALIDATION', message: 'end 必须是整数行号' }
    }
  }
  if (start < 1) {
    return { ok: false, code: 'E_VALIDATION', message: 'start 必须 ≥ 1（1-based 行号）' }
  }
  if (totalLines > 0 && start > totalLines) {
    return { ok: false, code: 'E_VALIDATION', message: `start 超出范围：文件共 ${totalLines} 行（行号 1-based，≤ ${totalLines}）` }
  }
  if (end < start) {
    return { ok: false, code: 'E_VALIDATION', message: 'end 必须 ≥ start' }
  }
  if (totalLines === 0) {
    return { ok: false, code: 'E_VALIDATION', message: '文件为空，没有可读行' }
  }
  let clamped = false
  let rangeEnd = end
  if (rangeEnd > totalLines) {
    rangeEnd = totalLines
    clamped = true
  }
  const effectiveStart = start
  // 行数上限 + 字节上限：从 start 起最多 MAX_READ_LINES 行 / MAX_READ_BYTES 字节（截断时 clamped+提示）
  const collected: { line: number; text: string }[] = []
  let bytes = 0
  for (let line = effectiveStart; line <= rangeEnd; line += 1) {
    if (collected.length >= MAX_READ_LINES) {
      clamped = true
      break
    }
    const text = split.lines[line - 1] ?? ''
    const projected = bytes + text.length + 1
    if (collected.length > 0 && projected > MAX_READ_BYTES) {
      clamped = true
      break
    }
    collected.push({ line, text: text.length > MAX_LINE_LENGTH ? `${text.slice(0, MAX_LINE_LENGTH)}…` : text })
    bytes += text.length + 1
  }
  const firstLine = collected[0]?.line ?? effectiveStart
  const lastLine = collected[collected.length - 1]?.line ?? effectiveStart
  return {
    ok: true,
    start: firstLine,
    end: lastLine,
    totalLines,
    lines: collected,
    text: collected.map((item) => item.text).join('\n'),
    clamped,
  }
}

const byteSize = (text: string): number => {
  // 与 utf8ByteLength 等价（避免额外 import 链）：TextEncoder 优先
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length
  }
  let bytes = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x80) {bytes += 1}
    else if (code < 0x800) {bytes += 2}
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {bytes += 4; i += 1}
    else {bytes += 3}
  }
  return bytes
}

// ---------------------------------------------------------------------------
// 读取/写入共享：record 校验 + lint 附加 + 写入流程
// ---------------------------------------------------------------------------

const notFound = () => ({ error: 'MINIAPP_NOT_FOUND', message: '小程序不存在或已被删除' })

/** 读取成功后的元数据 + 全量 lint 摘要 */
const metadataPayload = async (record: MiniAppRecord) => {
  const split = splitLines(record.html)
  const lint = await lintForHtml(record.html)
  return {
    id: record.id,
    name: record.name,
    ...(record.description ? { description: record.description } : {}),
    htmlBytes: record.originalBytes,
    lineCount: split.lines.length,
    originalHash: record.originalHash,
    injectedHash: record.injectedHash,
    actions: record.actions ?? [],
    title: record.title ?? '',
    ...(record.updatedAt ? { updatedAt: record.updatedAt } : {}),
    lint,
  }
}

/** 写入后统一结果：{ok,id,replaced?,totalLines,lint}（lint 基于写入后的 html） */
const writeResult = async (
  record: MiniAppRecord,
  extra: Record<string, unknown> = {}
): Promise<Record<string, unknown>> => {
  // 写入已同步实例并触发 srcdoc 重载：等新文档就绪后再返回，使「写入后立刻下一次工具调用」不落入重载窗口。
  // Node 探针无 DOM / 无运行实例时立即 resolve（不阻塞）；等待超时不抛错（写入已成功，后续工具调用会自行等待）。
  await waitForAppInstancesReady(record.id)
  await loadMiniApps()
  const split = splitLines(record.html)
  const lint = await lintForHtml(record.html)
  return {
    ok: true,
    id: record.id,
    ...extra,
    totalLines: split.lines.length,
    lint,
  }
}

// ---------------------------------------------------------------------------
// 工具定义
// ---------------------------------------------------------------------------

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
        return notFound()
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
      `创建单文件 HTML 小程序（校验 + 注入 runtime 后写入本地 IndexedDB）。${ENV_NOTE} 参数 html（≤4MB，仅允许 https/data: 等安全资源，禁 iframe/base/javascript:/Worker）、可选 name（≤64）、可选 description（≤500）。返回 {ok:true,id,name,lint}（lint 为写入后全量诊断摘要）或 {error:"E_VALIDATION"|"FILE_TOO_LARGE"|...,message}。`,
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
      await waitForAppInstancesReady(result.record.id)
      await loadMiniApps()
      const lint = await lintForHtml(result.record.html)
      return { ok: true, id: result.record.id, name: result.record.name, lint }
    },
  },
  {
    name: 'miniapp_update',
    source: 'custom',
    description:
      `编辑小程序元数据（name/description）和/或源码（html：重新校验+注入，保持 id 不变）。${ENV_NOTE} ${LINT_NOTE} 参数 id、可选 name/description/html。返回 {ok:true,id,name,updatedAt,lint} 或 {error:"MINIAPP_NOT_FOUND"|"E_VALIDATION"|...,message}。`,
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
        return notFound()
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
        const updated = await replaceMiniAppHtml(id, String(args.html))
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
      // 源码变更会重载实例：等待新文档就绪再返回（避免调用方立刻调用 html_*/app_*/截图落入重载窗口超时）
      await waitForAppInstancesReady(record.id)
      await loadMiniApps()
      const lint = await lintForHtml(record.html)
      return { ok: true, id: record.id, name: record.name, updatedAt: record.updatedAt, lint }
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
        return notFound()
      }
      await deleteMiniAppById(id)
      return { ok: true, id }
    },
  },
  {
    name: 'miniapp_run',
    source: 'custom',
    description:
      `在指定会话（默认当前活跃会话；没有活跃会话时自动新建一个会话承载）中运行小程序（同会话同 appId 幂等；每会话最多 4 个）。${ENV_NOTE} 参数 id、可选 sessionId。返回 {ok:true,sessionId,instanceId(UUID),appId,name} 或 {error:"MINIAPP_NOT_FOUND"|"MINIAPP_LIMIT_REACHED",message}；instanceId 是运行实例 UUID（后续 app_* / html_* / miniapp_screenshot / notify command 用它精确路由）。`,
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
      // Owner 2026-12-31：运行后激活对应会话右侧面板（切到目标会话 + 打开面板 + 聚焦实例）
      await activateMiniAppSessionPanel(result.instanceId, result.sessionId)
      return { ok: true, sessionId: result.sessionId, instanceId: result.instanceId, appId: id, name: result.name }
    },
  },
  {
    name: 'miniapp_stop',
    source: 'custom',
    description:
      '停止运行中的小程序：给 instanceId（运行实例 UUID）停指定实例；给 appId（+可选 sessionId）停该 app 的实例；只给 sessionId 停该会话全部实例；都不给则停活跃会话全部实例。返回 {ok:true,stopped}。',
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
      '列出运行中的小程序实例（可限定 sessionId；含 suspended 挂起实例，status 可为 loading/ready/error/suspended）。返回 {items:[{instanceId(UUID),appId,sessionId,name,title,status}], sessions:{sessionId:count}}。',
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
  {
    name: 'miniapp_suspend',
    source: 'custom',
    description:
      '挂起运行中的小程序实例（中断）：先截屏（隐藏槽位自动临时展示），再卸载其 iframe 并释放挂起中的工具/控制器，保留实例条目为 suspended（槽位显示灰+模糊截屏占位与「运行」按钮；仍占每会话 4 个槽位）。截屏失败仍挂起（仅无图占位）。参数 instanceId（运行实例 UUID）。返回 {ok:true, instanceId, screenshot:boolean}；未知 instanceId 返回 MINIAPP_INSTANCE_NOT_FOUND。',
    inputSchema: {
      type: 'object',
      properties: { instanceId: { type: 'string', minLength: 1, maxLength: 256 } },
      required: ['instanceId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    execute: async (args) => {
      const instanceId = str(args.instanceId)
      if (!instanceId) {
        throw new WebMcpToolError('E_VALIDATION', 'instanceId 不能为空')
      }
      const result = await suspendMiniAppInstance(instanceId)
      if (!result.ok) {
        return {
          error: result.code ?? 'MINIAPP_INSTANCE_NOT_FOUND',
          message: result.message ?? '没有找到该运行实例',
          instanceId,
        }
      }
      return { ok: true, instanceId, screenshot: result.screenshot === true }
    },
  },
  {
    name: 'miniapp_resume',
    source: 'custom',
    description:
      '恢复已挂起的小程序实例：重新装载记录注入的 HTML 并重建 iframe，状态 loading→ready（等价重新运行，不从旧内存续跑）；清除截屏与挂起时间。参数 instanceId（运行实例 UUID）。返回 {ok:true, instanceId, status}；未知 instanceId 返回 MINIAPP_INSTANCE_NOT_FOUND。',
    inputSchema: {
      type: 'object',
      properties: { instanceId: { type: 'string', minLength: 1, maxLength: 256 } },
      required: ['instanceId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    execute: async (args) => {
      const instanceId = str(args.instanceId)
      if (!instanceId) {
        throw new WebMcpToolError('E_VALIDATION', 'instanceId 不能为空')
      }
      const result = await resumeMiniAppInstance(instanceId)
      if (!result.ok) {
        return {
          error: result.code,
          message: result.message,
          instanceId,
        }
      }
      return { ok: true, instanceId, status: result.status }
    },
  },
  // -------------------------------------------------------------------------
  // miniapp-code-tools：源码读取 / 精确编辑 / 范围插入 / 追加
  // -------------------------------------------------------------------------
  {
    name: 'miniapp_read_metadata',
    source: 'custom',
    description:
      `读取小程序元数据（不返回 HTML 正文）：{id,name,description?,htmlBytes,lineCount,originalHash,injectedHash,actions,title,updatedAt?,lint}。${LINT_NOTE} 先看这里确认文件大小/行数/动作与全文件 lint，再用 miniapp_read_lines 精读片段、miniapp_replace/insert/append 编辑。${ENV_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', minLength: 1, maxLength: 64 } },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    execute: async (args) => {
      const id = requireId(args)
      const record = await getMiniApp(id).catch(() => undefined)
      if (!record) {
        return notFound()
      }
      return await metadataPayload(record)
    },
  },
  {
    name: 'miniapp_read_lines',
    source: 'custom',
    description:
      `按 1-based 行号闭区间读取源码：{id,totalLines,start,end,lines:[{line,text}],text,lint,clamped?}；超出文件末尾自动 clamp 到总行数，start 越界/end<start/非整数返回 E_VALIDATION；单次最多 400 行/64KB（超出截断并 clamped:true）。lint 只包含落在 [start,end] 行范围内的诊断。先用 miniapp_read_metadata 拿 totalLines。`,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 64 },
        start: { type: 'integer', minimum: 1 },
        end: { type: 'integer', minimum: 1 },
      },
      required: ['id', 'start'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    execute: async (args) => {
      const id = requireId(args)
      const record = await getMiniApp(id).catch(() => undefined)
      if (!record) {
        return notFound()
      }
      const range = readLineRange(record.html, args.start, args.end)
      if (!range.ok) {
        return { error: range.code, message: range.message }
      }
      const lint = await lintForHtml(record.html, { startLine: range.start, endLine: range.end })
      return {
        id: record.id,
        totalLines: range.totalLines,
        start: range.start,
        end: range.end,
        lines: range.lines,
        text: range.text,
        ...(range.clamped ? { clamped: true } : {}),
        lint,
      }
    },
  },
  {
    name: 'miniapp_replace',
    source: 'custom',
    description:
      `编辑小程序源码（两种模式，保持 id 不变；重新校验+注入+写库+同步运行实例；失败不修改原记录）：
1) 精确文本替换：{id, old, new}（默认只替换首次出现；old 找不到返回 NOT_FOUND 且提示用 miniapp_read_lines 查看；可选 all:true 替换全部、occurrence:N 指定第 N 次）；
2) 按行范围替换：{id, startLine, endLine, new}（或 range:{start,end}；1-based 闭区间；new 为空串删除该范围；范围最多 2000 行，超出返回 E_VALIDATION；行号越界返回 E_VALIDATION；不套用 read_lines 的 400 行/64KB 读上限）。
返回 {ok:true,id,replaced,totalLines,lint} 或 {error:"MINIAPP_NOT_FOUND"|"E_VALIDATION"|"NOT_FOUND"|校验错误码,message}。${LINT_NOTE}${ENV_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 64 },
        old: { type: 'string', minLength: 1 },
        new: { type: 'string' },
        all: { type: 'boolean' },
        occurrence: { type: 'integer', minimum: 1 },
        startLine: { type: 'integer', minimum: 1 },
        endLine: { type: 'integer', minimum: 1 },
        range: {
          type: 'object',
          properties: {
            start: { type: 'integer', minimum: 1 },
            end: { type: 'integer', minimum: 1 },
          },
          required: ['start', 'end'],
          additionalProperties: false,
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    execute: async (args) => {
      const id = requireId(args)
      const record = await getMiniApp(id).catch(() => undefined)
      if (!record) {
        return notFound()
      }
      const hasOld = typeof args.old === 'string' && args.old.length > 0
      const hasRangeArgs =
        args.startLine !== undefined || args.endLine !== undefined || args.range !== undefined
      if (hasOld === hasRangeArgs) {
        return {
          error: 'E_VALIDATION',
          message: '需要 old（精确替换）或 startLine+endLine/range（按行范围替换）其中一种，不能都为空或同时给',
        }
      }
      const hasNew = typeof args.new === 'string'
      if (!hasNew) {
        return { error: 'E_VALIDATION', message: '需要 new（替换内容；删除文本时可传空串）' }
      }
      const nextText = String(args.new)
      if (byteSize(nextText) > MAX_EDIT_CONTENT_BYTES) {
        return { error: 'E_VALIDATION', message: 'new 超过 1MB 上限' }
      }
      let nextHtml: string
      let replaced: number
      if (hasOld) {
        const oldText = String(args.old)
        if (byteSize(oldText) > MAX_EDIT_CONTENT_BYTES) {
          return { error: 'E_VALIDATION', message: 'old 超过 1MB 上限' }
        }
        if (oldText === nextText) {
          return { error: 'E_VALIDATION', message: 'old 与 new 相同，无需替换' }
        }
        const count = record.html.split(oldText).length - 1
        if (count === 0) {
          return {
            error: 'NOT_FOUND',
            message: 'old 在源码中未找到；请先用 miniapp_read_metadata 查看行数，再用 miniapp_read_lines 查看当前文本（注意缩进与换行）',
          }
        }
        if (args.all === true) {
          nextHtml = record.html.split(oldText).join(nextText)
          replaced = count
        } else {
          const occurrenceRaw = args.occurrence
          const occurrence =
            occurrenceRaw === undefined ? 1 : Number(occurrenceRaw)
          if (!Number.isInteger(occurrence) || occurrence < 1 || occurrence > count) {
            return {
              error: 'E_VALIDATION',
              message: `occurrence 超出范围：old 共出现 ${count} 次（可用 all:true 全部替换）`,
            }
          }
          let index = -1
          let from = 0
          for (let i = 0; i < occurrence; i += 1) {
            index = record.html.indexOf(oldText, from)
            if (index < 0) {
              break
            }
            from = index + oldText.length
          }
          if (index < 0) {
            return { error: 'NOT_FOUND', message: 'old 在指定 occurrence 处未找到' }
          }
          nextHtml =
            record.html.slice(0, index) + nextText + record.html.slice(index + oldText.length)
          replaced = 1
        }
      } else {
        // 范围替换使用独立的范围解析：不套用 readLineRange 的读上限（400 行/64KB）截断，
        // 超长范围必须完整替换或明确报错，绝不静默截断。
        const rangeStartRaw = args.range && typeof args.range === 'object'
          ? (args.range as { start?: unknown }).start
          : args.startLine
        const rangeEndRaw = args.range && typeof args.range === 'object'
          ? (args.range as { end?: unknown }).end
          : args.endLine
        const split = splitLines(record.html)
        const totalLines = split.lines.length
        const startNum = typeof rangeStartRaw === 'number' ? rangeStartRaw : Number(rangeStartRaw)
        if (!Number.isFinite(startNum) || !Number.isInteger(startNum) || startNum < 1) {
          return { error: 'E_VALIDATION', message: 'startLine 必须是整数行号（≥1，1-based）' }
        }
        if (rangeEndRaw === undefined || rangeEndRaw === null) {
          return { error: 'E_VALIDATION', message: '按行范围替换需要 endLine（或 range.end）' }
        }
        const endNum = typeof rangeEndRaw === 'number' ? rangeEndRaw : Number(rangeEndRaw)
        if (!Number.isFinite(endNum) || !Number.isInteger(endNum)) {
          return { error: 'E_VALIDATION', message: 'endLine 必须是整数行号' }
        }
        if (totalLines === 0) {
          return { error: 'E_VALIDATION', message: '文件为空，没有可替换行' }
        }
        if (startNum > totalLines) {
          return {
            error: 'E_VALIDATION',
            message: `startLine 超出范围：文件共 ${totalLines} 行（行号 1-based，≤ ${totalLines}）`,
          }
        }
        if (endNum < startNum) {
          return { error: 'E_VALIDATION', message: 'endLine 必须 ≥ startLine' }
        }
        if (endNum > totalLines) {
          return {
            error: 'E_VALIDATION',
            message: `endLine 超出范围：允许 ${startNum}..${totalLines}（文件共 ${totalLines} 行）`,
          }
        }
        const rangeCount = endNum - startNum + 1
        if (rangeCount > MAX_REPLACE_LINES) {
          return {
            error: 'E_VALIDATION',
            message: `单次最多替换 ${MAX_REPLACE_LINES} 行（当前请求 ${rangeCount} 行）`,
          }
        }
        const before = split.lines.slice(0, startNum - 1)
        const after = split.lines.slice(endNum)
        // P2-1：new 为空串且命中文件末尾仍按范围删除；修正：空 new 一律删除该范围（不插入空行）
        const deleteRange = nextText === ''
        const insertedLines = deleteRange ? [] : nextText.replace(/\r\n/g, '\n').split('\n')
        const nextLines = [...before, ...insertedLines, ...after]
        nextHtml = joinLines(
          nextLines,
          split.eol,
          deleteRange && endNum === totalLines ? false : split.trailingNewline
        )
        replaced = rangeCount
      }
      const updated = await replaceMiniAppHtml(id, nextHtml)
      if (!updated.ok) {
        return { error: updated.code, message: updated.message }
      }
      syncInstanceRecord(updated.record.id, updated.record)
      return await writeResult(updated.record, { replaced })
    },
  },
  {
    name: 'miniapp_insert',
    source: 'custom',
    description:
      `在指定行之前或之后插入内容（保持 id 不变；重新校验+注入+写库+同步运行实例；失败不修改原记录）。参数 {id, startLine, content, position?:"before"|"after"}（position 默认 after；startLine 为 1..lineCount+1 的 1-based 行号，线尾 lineCount+1 等价追加到末尾；越界/非整数返回 E_VALIDATION）。content 可含多行。返回 {ok:true,id,insertedAt,totalLines,lint}。${LINT_NOTE}${ENV_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 64 },
        startLine: { type: 'integer', minimum: 1 },
        content: { type: 'string', minLength: 1 },
        position: { type: 'string', enum: ['before', 'after'] },
      },
      required: ['id', 'startLine', 'content'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    execute: async (args) => {
      const id = requireId(args)
      const record = await getMiniApp(id).catch(() => undefined)
      if (!record) {
        return notFound()
      }
      const content = typeof args.content === 'string' ? args.content : ''
      if (content === '') {
        return { error: 'E_VALIDATION', message: '需要 content（非空字符串）' }
      }
      if (byteSize(content) > MAX_EDIT_CONTENT_BYTES) {
        return { error: 'E_VALIDATION', message: 'content 超过 1MB 上限' }
      }
      const position = args.position === undefined ? 'after' : String(args.position)
      if (position !== 'before' && position !== 'after') {
        return { error: 'E_VALIDATION', message: 'position 只能是 before | after' }
      }
      const lineRaw = Number(args.startLine)
      if (!Number.isInteger(lineRaw)) {
        return { error: 'E_VALIDATION', message: 'startLine 必须是整数（1-based 行号）' }
      }
      const split = splitLines(record.html)
      const totalLines = split.lines.length
      if (lineRaw < 1 || lineRaw > totalLines + 1) {
        return {
          error: 'E_VALIDATION',
          message: `startLine 超出范围：允许 1..${totalLines + 1}（文件共 ${totalLines} 行；${totalLines + 1} 等价追加到末尾）`,
        }
      }
      const insertLines = content.replace(/\r\n/g, '\n').split('\n')
      // before at line L → 插在 L-1 之后；after at line L → 插在 L 之后；lineCount+1 等价 append
      const at = position === 'before' ? lineRaw - 1 : lineRaw
      const nextLines = [...split.lines.slice(0, at), ...insertLines, ...split.lines.slice(at)]
      const nextHtml = joinLines(nextLines, split.eol, split.trailingNewline || lineRaw === totalLines + 1)
      const updated = await replaceMiniAppHtml(id, nextHtml)
      if (!updated.ok) {
        return { error: updated.code, message: updated.message }
      }
      syncInstanceRecord(updated.record.id, updated.record)
      return await writeResult(updated.record, { insertedAt: lineRaw, position })
    },
  },
  {
    name: 'miniapp_append',
    source: 'custom',
    description:
      `追加内容到小程序源码末尾：若存在 </body> 则插在最后一个 </body> 之前，否则追加到末尾（保持 id 不变；重新校验+注入+写库+同步运行实例；失败不修改原记录；注入 runtime 幂等）。参数 {id, content}。返回 {ok:true,id,appendedTo:"body-end"|"file-end",totalLines,lint}。${LINT_NOTE}${ENV_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 64 },
        content: { type: 'string', minLength: 1 },
      },
      required: ['id', 'content'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    execute: async (args) => {
      const id = requireId(args)
      const record = await getMiniApp(id).catch(() => undefined)
      if (!record) {
        return notFound()
      }
      const content = typeof args.content === 'string' ? args.content : ''
      if (content === '') {
        return { error: 'E_VALIDATION', message: '需要 content（非空字符串）' }
      }
      if (byteSize(content) > MAX_EDIT_CONTENT_BYTES) {
        return { error: 'E_VALIDATION', message: 'content 超过 1MB 上限' }
      }
      const lower = record.html.toLowerCase()
      const bodyEnd = lower.lastIndexOf('</body')
      let nextHtml: string
      let appendedTo: 'body-end' | 'file-end'
      if (bodyEnd >= 0) {
        nextHtml = record.html.slice(0, bodyEnd) + content + record.html.slice(bodyEnd)
        appendedTo = 'body-end'
      } else {
        nextHtml = record.html + content
        appendedTo = 'file-end'
      }
      if (nextHtml === record.html) {
        return { error: 'E_VALIDATION', message: 'content 为空或无变化' }
      }
      const updated = await replaceMiniAppHtml(id, nextHtml)
      if (!updated.ok) {
        return { error: updated.code, message: updated.message }
      }
      syncInstanceRecord(updated.record.id, updated.record)
      return await writeResult(updated.record, { appendedTo })
    },
  },
  {
    name: 'miniapp_screenshot',
    source: 'custom',
    description:
      `给运行中的小程序实例截屏（iframe 内嵌 SnapDOM 渲染为 PNG），图片作为 tool_result image 一并返回，供你看布局/渲染问题（例如移动端只占 1/4 区域、元素溢出/被裁切）。参数可选 instanceId（运行实例 UUID，多实例并发时精确路由）/ appId / id（默认当前聚焦/活跃会话实例）、可选 selector（CSS 选择器，默认整个文档 documentElement）。返回 {ok:true,instanceId,width,height,bytes} 并附带 image；无运行实例返回 HTML_APP_UNAVAILABLE，未知 instanceId 返回 TARGET_NOT_FOUND，selector 无效 INVALID_SELECTOR，找不到 TARGET_NOT_FOUND，超时 HTML_APP_TIMEOUT。${ENV_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', maxLength: 64 },
        appId: { type: 'string', maxLength: 64 },
        instanceId: { type: 'string', maxLength: 256 },
        selector: { type: 'string', maxLength: 200 },
        sessionId: { type: 'string', maxLength: 128 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    execute: async (args) => {
      const instanceId = str(args.instanceId)
      const appId = str(args.appId) || str(args.id)
      const sessionId = str(args.sessionId)
      const selector = typeof args.selector === 'string' ? args.selector.trim() : ''
      const shot = await requestMiniAppScreenshot({
        ...(instanceId ? { instanceId } : {}),
        ...(appId ? { appId } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(selector ? { selector } : {}),
      })
      if (!shot.dataUrl.startsWith('data:image/png;base64,')) {
        throw new WebMcpToolError('SCREENSHOT_FAILED', '截屏结果不是 PNG')
      }
      const dataBase64 = shot.dataUrl.slice('data:image/png;base64,'.length)
      return withToolImages(
        {
          ok: true,
          instanceId: shot.instanceId,
          width: shot.width,
          height: shot.height,
          bytes: shot.bytes,
        },
        [{ mediaType: 'image/png', dataBase64 }]
      )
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
  'miniapp_suspend',
  'miniapp_resume',
  'miniapp_read_metadata',
  'miniapp_read_lines',
  'miniapp_replace',
  'miniapp_insert',
  'miniapp_append',
  'miniapp_screenshot',
] as const

export type { MiniAppInstance }
export { getInstance }
