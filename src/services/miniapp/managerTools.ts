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
  updateMiniAppIcon,
  updateMiniAppMetadata,
  validateMiniAppHtml,
  type MiniAppMeta,
  type MiniAppRecord,
} from './storage.js'
import { lintForHtml } from './lintBridge.js'
import type { RuntimeAction } from './bridge.js'
import {
  extractSvgPaths,
  isValidKubaiName,
  validateMiniAppIcon,
  validatePalette,
  validateGlass,
  type ValidationResult,
} from './iconGen/validate.js'
import { loadKubaiLayers, loadKubaiPath } from './iconGen/kubai.js'
import { iconSpecHash, ICON_CACHE_PNG_SIZE, ICON_THUMB_SIZE, renderIconToPng } from './iconGen/glrender.js'
import type { IconGlass, IconLayer, MiniAppIcon } from './iconGen/types.js'
import { utf8ByteLength } from './utf8.js'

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

/** 工具结果里 path 摘要的总预算（UTF-8 字节，所有层合计）：典型 kubai 图标（d≈2.5KB）完整返回，多层长 path 截断 */
const ICON_SUMMARY_PATH_BUDGET_BYTES = 2400
/** 单个层 id 的 UTF-8 字节上限（64 个 CJK 字符 = 192B × 16 层会单独把整结果撑过 8KB） */
const ICON_SUMMARY_LAYER_ID_BUDGET_BYTES = 24
/** iconSummary 整个对象（不含外部其它字段）的 UTF-8 字节上限：给 miniapp_get/update/set_icon 的其余字段留出余量 */
const ICON_SUMMARY_MAX_TOTAL_BYTES = 6000

const truncateBytes = (text: string, maxBytes: number): string => {
  if (utf8ByteLength(text) <= maxBytes) {
    return text
  }
  let bytes = 0
  let out = ''
  for (const char of text) {
    const size = utf8ByteLength(char)
    if (bytes + size > maxBytes - 3) {
      break
    }
    out += char
    bytes += size
  }
  return `${out}…`
}

/**
 * 图标摘要（工具结果专用，全字段按 UTF-8 字节预算，保证整个结果 <8KB 可解析）：
 * - 彻底不含 png 与 thumb（base64 dataURL 会挤爆 8KB clamp）；
 * - 所有层 path `d` 合计最多 2400 字节，超出按层截断并附 `dLength`/`dHash`（供模型引用/重生成）；
 * - 单层 id 超过 24 字节截断并附 `idLength`；
 * - 极端最坏情况（16 层 × 64 个 CJK id × 全字段全 path）时逐级压缩（先缩 d 预算，再省略
 *   glass/fill/stroke/viewBox 等装饰字段，标记 compressed:true），每次压缩后重新测量，
 *   直到整个 summary ≤ ICON_SUMMARY_MAX_TOTAL_BYTES。
 */
const buildIconSummary = (
  icon: MiniAppIcon,
  options: { pathBudgetBytes: number; omitDecorations: 0 | 1 | 2 | 3; omitD: boolean }
): Record<string, unknown> => {
  let budget = options.pathBudgetBytes
  const layers = icon.layers.map((layer) => {
    const d = layer.d ?? ''
    let dField: Record<string, unknown> = {}
    if (d) {
      if (options.omitD || budget <= 0) {
        dField = { dLength: d.length, dHash: iconSpecHash({ layers: [layer] }) }
      } else if (utf8ByteLength(d) <= budget) {
        budget -= utf8ByteLength(d)
        dField = { d }
      } else {
        const cut = truncateBytes(d, budget)
        budget = Math.max(0, budget - utf8ByteLength(cut))
        dField = { d: cut, dLength: d.length, dHash: iconSpecHash({ layers: [layer] }) }
      }
    }
    const rawId = layer.id ?? ''
    const idBytes = utf8ByteLength(rawId)
    const idTruncated = idBytes > ICON_SUMMARY_LAYER_ID_BUDGET_BYTES
    const id = idTruncated ? truncateBytes(rawId, ICON_SUMMARY_LAYER_ID_BUDGET_BYTES) : rawId
    const decorationLevel = options.omitDecorations
    return {
      id,
      kind: layer.kind,
      ...(idTruncated ? { idLength: rawId.length } : {}),
      ...dField,
      ...(decorationLevel < 2 && layer.viewBox ? { viewBox: layer.viewBox } : {}),
      ...(decorationLevel < 1 && layer.fill !== undefined ? { fill: layer.fill } : {}),
      ...(decorationLevel < 1 && layer.stroke ? { stroke: layer.stroke } : {}),
      ...(decorationLevel < 1 && layer.strokeWidth !== undefined ? { strokeWidth: layer.strokeWidth } : {}),
      ...(decorationLevel < 1 && layer.opacity !== undefined ? { opacity: layer.opacity } : {}),
      ...(decorationLevel < 3 && layer.glass ? { glass: layer.glass } : {}),
    }
  })
  return {
    generator: icon.generator,
    version: icon.version,
    appearance: icon.appearance,
    layers,
    hasPng: Boolean(icon.png),
    hasThumb: Boolean(icon.thumb),
  }
}

const iconSummary = (
  icon: MiniAppIcon | undefined,
  maxTotalBytes: number = ICON_SUMMARY_MAX_TOTAL_BYTES
): Record<string, unknown> | undefined => {
  if (!icon) {
    return undefined
  }
  const cap = Math.max(256, Math.min(maxTotalBytes, ICON_SUMMARY_MAX_TOTAL_BYTES))
  // 逐级降级：完整 → 缩 d 预算 → 去 strokeWidth/opacity → 去 fill/stroke → 去 viewBox → 去 glass → 去 d
  const attempts: Array<Parameters<typeof buildIconSummary>[1]> = [
    { pathBudgetBytes: ICON_SUMMARY_PATH_BUDGET_BYTES, omitDecorations: 0, omitD: false },
    { pathBudgetBytes: 1200, omitDecorations: 0, omitD: false },
    { pathBudgetBytes: 1200, omitDecorations: 1, omitD: false },
    { pathBudgetBytes: 1200, omitDecorations: 2, omitD: false },
    { pathBudgetBytes: 600, omitDecorations: 3, omitD: false },
    { pathBudgetBytes: 0, omitDecorations: 3, omitD: true },
  ]
  let last: Record<string, unknown> = {}
  for (const attempt of attempts) {
    last = buildIconSummary(icon, attempt)
    if (utf8ByteLength(JSON.stringify(last)) <= cap) {
      return attempt === attempts[0] || attempt === attempts[1]
        ? last
        : { ...last, compressed: true }
    }
  }
  return { ...last, compressed: true }
}

/**
 * list 条目的轻量 icon 摘要（不内嵌 layers；详情走 miniapp_get）：
 * 只回 hasIcon / iconHash / hasPng / hasThumb，保证 50 条带图标记录仍 <8KB 可解析。
 */
const iconListSummary = (meta: MiniAppMeta): Record<string, unknown> | undefined => {
  if (!meta.icon) {
    return undefined
  }
  return {
    hasIcon: true,
    iconHash: iconSpecHash(meta.icon),
    layerCount: meta.icon.layers.length,
    hasPng: meta.hasPng === true,
    hasThumb: meta.hasThumb === true,
  }
}

/**
 * actions 存储/返回总字节预算（P2-2）：桥接层允许 24 条 action（description 200 等），
 * 原样落库/返回会让单条记录在 8KB clamp 下变成不可解析 wrapped partial（即使无图标）。
 * 按 UTF-8 字节保留整条 action，超出预算时只保留 actionCount 摘要（actionsOmitted:true）。
 */
const MAX_ACTIONS_STORE_BYTES = 3600
const compactActions = (
  actions: RuntimeAction[] | undefined,
  budgetBytes: number = MAX_ACTIONS_STORE_BYTES
): { actions: RuntimeAction[]; actionCount: number; actionsOmitted?: true } => {
  const list = Array.isArray(actions) ? actions : []
  const actionCount = list.length
  const kept: RuntimeAction[] = []
  let bytes = 2 // []
  for (const action of list) {
    const actionBytes = utf8ByteLength(JSON.stringify(action)) + 1
    if (kept.length > 0 && bytes + actionBytes > budgetBytes) {
      break
    }
    kept.push(action)
    bytes += actionBytes
  }
  return kept.length === actionCount
    ? { actions: kept, actionCount }
    : { actions: kept, actionCount, actionsOmitted: true }
}

const appMetaSummary = (meta: MiniAppMeta) => {
  const actionView = compactActions(meta.actions)
  return {
    id: meta.id,
    name: meta.name,
    ...(meta.description ? { description: meta.description } : {}),
    title: meta.title ?? '',
    ...actionView,
    ...(meta.icon ? { icon: iconListSummary(meta) } : {}),
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    bytes: meta.originalBytes,
  }
}

const MAX_LIST_ITEMS = 50
const LIST_DEFAULT_LIMIT = 50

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
    ...compactActions(record.actions),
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
      `列出本地保存的小程序（IndexedDB，不上传；轻量条目，不内嵌图标 layers，详情用 miniapp_get）。返回 {items:[{id,name,description?,title,actions,actionCount,actionsOmitted?,icon?{hasIcon,iconHash,layerCount,hasPng,hasThumb},createdAt,updatedAt,bytes}], total, limit, offset, nextOffset?, hasMore?}（actions 按 ${MAX_ACTIONS_STORE_BYTES}B 预算裁剪，超出时 actionsOmitted:true 且 actionCount 仍为全量）。支持 limit（默认 ${LIST_DEFAULT_LIMIT}，最大 ${MAX_LIST_ITEMS}）/offset 分页；结果始终 <8KB 可解析（超出按字节预算裁剪并标 nextOffset/hasMore 供 offset 续读；未返回全部时 items.length < total）。`,
    inputSchema: {
      type: 'object',
      properties: {
        includeHtml: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_ITEMS },
        offset: { type: 'integer', minimum: 0 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
    markUntrusted: true,
    execute: async (args) => {
      const metas = await listMetaFromStore()
      const total = metas.length
      const rawLimit = typeof args.limit === 'number' ? Math.floor(args.limit) : LIST_DEFAULT_LIMIT
      const limit = Math.min(Math.max(1, Number.isFinite(rawLimit) ? rawLimit : LIST_DEFAULT_LIMIT), MAX_LIST_ITEMS)
      const rawOffset = typeof args.offset === 'number' ? Math.floor(args.offset) : 0
      const offset = Math.min(Math.max(0, Number.isFinite(rawOffset) ? rawOffset : 0), total)
      // 预算导向裁剪：从 offset 起逐条累加，摘要结果 UTF-8 字节数超过安全上限（留出 wrapper/untrusted 余量）即停止，
      // 并返回 nextOffset 供模型续读（即使未来单条记录字段变长，结果也不会被 registry 包成不可解析的 partial）。
      const LIST_RESULT_BYTE_BUDGET = 7600
      const base = { items: [] as Record<string, unknown>[], total, limit, offset }
      let bytes = utf8ByteLength(JSON.stringify(base)) + 32
      const items: Record<string, unknown>[] = []
      for (let i = offset; i < Math.min(total, offset + limit); i += 1) {
        const meta = metas[i] as MiniAppMeta
        let item: Record<string, unknown> = { ...appMetaSummary(meta) }
        let itemBytes = utf8ByteLength(JSON.stringify(item)) + 1
        if (bytes + itemBytes > LIST_RESULT_BYTE_BUDGET) {
          if (items.length > 0) {
            break
          }
          // 单条记录（首条）自身超预算：先省略 actions 正文只留 actionCount（P2-2），确保结果仍 <8KB 可解析
          const { actions, ...rest } = item
          item = {
            ...rest,
            actions: [],
            actionCount: Array.isArray(actions) ? actions.length : (meta.actions?.length ?? 0),
            actionsOmitted: true,
          }
          itemBytes = utf8ByteLength(JSON.stringify(item)) + 1
          if (bytes + itemBytes > LIST_RESULT_BYTE_BUDGET) {
            // 仍超（极端描述/名称）：去掉可选 description 后兜底（保留 title 字段形状）
            delete item.description
            itemBytes = utf8ByteLength(JSON.stringify(item)) + 1
          }
        }
        items.push(item)
        bytes += itemBytes
      }
      const nextOffset = offset + items.length
      const hasMore = nextOffset < total
      return {
        items,
        total,
        limit,
        offset,
        ...(hasMore ? { nextOffset, hasMore: true } : {}),
      }
    },
  },
  {
    name: 'miniapp_get',
    source: 'custom',
    description:
      '读取单个小程序的元数据；includeHtml=true 时附原始 HTML 源码（可能被 8KB 结果截断）。返回 {id,name,description?,title,actions,actionCount,actionsOmitted?,html?,bytes,createdAt,updatedAt,icon?}（整结果按 8KB 预算：icon 摘要按其余字段实测字节动态压缩，actions 按 3600B 预算裁剪并保留 actionCount）；或 {error:"MINIAPP_NOT_FOUND"}。',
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
      // P2-1 残余：整个 miniapp_get 结果必须 <8KB 可解析，不能只给 icon 固定 6000B 而忽略 actions/description/html。
      // 先按真实其余字段字节数算出 icon 剩余预算；actions 按总字节预算压缩；includeHtml 时 icon 预算让位给 html。
      const withHtml = args.includeHtml === true
      const actionView = compactActions(record.actions)
      const basePayload: Record<string, unknown> = {
        id: record.id,
        name: record.name,
        ...(record.description ? { description: record.description } : {}),
        title: record.title ?? '',
        ...actionView,
        ...(withHtml ? { html: record.html } : {}),
        bytes: record.originalBytes,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      }
      const RESULT_SOFT_LIMIT = 8192 - 256 // wrapper/untrusted 字段与 JSON 转义余量
      if (withHtml && utf8ByteLength(JSON.stringify(basePayload)) > RESULT_SOFT_LIMIT) {
        // includeHtml 本就可能被 8KB 截断（文档已注明）；icon 摘要不再追加以免放大截断
        return basePayload
      }
      if (record.icon) {
        const baseBytes = utf8ByteLength(JSON.stringify(basePayload))
        const iconBudget = RESULT_SOFT_LIMIT - baseBytes - 16 // `,"icon":` + braces余量
        basePayload.icon = iconSummary(record.icon, Math.max(0, iconBudget))
      }
      return basePayload
    },
  },
  {
    name: 'miniapp_create',
    source: 'custom',
    description:
      `创建单文件 HTML 小程序（校验 + 注入 runtime 后写入本地 IndexedDB）。${ENV_NOTE} 参数 html（≤4MB，仅允许 https/data: 等安全资源，禁 iframe/base/javascript:/Worker）、可选 name（≤64）、可选 description（≤500）、可选 icon（MiniAppIcon 规格，layers 1..16、path≤16KB、颜色/glass 合法、未知字段拒绝；写入时渲染 256 PNG + 128 thumb 缓存）。返回 {ok:true,id,name,icon?,lint}（lint 为写入后全量诊断摘要）或 {error:"E_VALIDATION"|"FILE_TOO_LARGE"|...,message}。`,
    inputSchema: {
      type: 'object',
      properties: {
        html: { type: 'string', minLength: 1 },
        name: { type: 'string', maxLength: 64 },
        description: { type: 'string', maxLength: 500 },
        icon: { type: 'object', description: '可选图标（MiniAppIcon：generator/version/layers 1..16）' },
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
      let iconArg: MiniAppIcon | undefined
      if (args.icon !== undefined) {
        const checkedIcon = validateMiniAppIcon(args.icon)
        if (!checkedIcon.ok) {
          return { error: checkedIcon.code, message: checkedIcon.message }
        }
        iconArg = checkedIcon.value
      }
      const result = await importMiniAppFromText(name, html, {
        ...(description !== undefined ? { description } : {}),
        ...(iconArg ? { icon: iconArg } : {}),
      })
      if (result.ok && iconArg) {
        // 图标带 png 缓存时写入（renderIconToPng 确定性缓存；失败不阻塞创建）
        try {
          const rendered = await renderIconToPng(iconArg, ICON_CACHE_PNG_SIZE)
          const png = rendered || undefined
          const thumb = rendered ? (await renderIconToPng(iconArg, ICON_THUMB_SIZE).catch(() => '')) || undefined : undefined
          if (png) {
            await updateMiniAppIcon(result.record.id, thumb ? { ...iconArg, thumb } : iconArg, png)
          }
        } catch {
          // ignore icon render failure
        }
      }
      if (!result.ok) {
        return { error: result.code, message: result.message }
      }
      // 同哈希重导入可能更新既有记录（保留 name/description 等）→ 同步运行实例
      syncInstanceRecord(result.record.id, result.record)
      await waitForAppInstancesReady(result.record.id)
      await loadMiniApps()
      const lint = await lintForHtml(result.record.html)
      const latest = await getMiniApp(result.record.id).catch(() => undefined)
      return {
        ok: true,
        id: result.record.id,
        name: result.record.name,
        ...(latest?.icon ? { icon: iconSummary(latest.icon) } : {}),
        lint,
      }
    },
  },
  {
    name: 'miniapp_update',
    source: 'custom',
    description:
      `编辑小程序元数据（name/description）、源码（html：重新校验+注入，保持 id 不变）和/或图标（icon：MiniAppIcon 规格 → 校验并渲染 PNG+thumb）。${ENV_NOTE} ${LINT_NOTE} 参数 id、可选 name/description/html/icon。返回 {ok:true,id,name,updatedAt,icon?,lint} 或 {error:"MINIAPP_NOT_FOUND"|"E_VALIDATION"|...,message}。`,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 64 },
        name: { type: 'string', maxLength: 64 },
        description: { type: 'string', maxLength: 500 },
        html: { type: 'string' },
        icon: { type: 'object', description: '可选图标（MiniAppIcon；与 name/description/html 同时校验后写入）' },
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
      const hasIcon = args.icon !== undefined
      if (!hasName && !hasDescription && !hasHtml && !hasIcon) {
        return { error: 'E_VALIDATION', message: '至少需要 name / description / html / icon 之一' }
      }
      let nextIcon: MiniAppIcon | undefined
      if (hasIcon) {
        const checkedIcon = validateMiniAppIcon(args.icon)
        if (!checkedIcon.ok) {
          return { error: checkedIcon.code, message: checkedIcon.message }
        }
        nextIcon = checkedIcon.value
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
      if (nextIcon) {
        let png: string | undefined
        let thumb: string | undefined
        try {
          const rendered = await renderIconToPng(nextIcon, ICON_CACHE_PNG_SIZE)
          if (rendered) {
            png = rendered
            thumb = (await renderIconToPng(nextIcon, ICON_THUMB_SIZE).catch(() => '')) || undefined
          }
        } catch {
          png = undefined
        }
        const iconResult = await updateMiniAppIcon(id, thumb ? { ...nextIcon, thumb } : nextIcon, png)
        if (!iconResult.ok) {
          return { error: iconResult.code, message: iconResult.message }
        }
        record = iconResult.record
      }
      // P2-2：元数据/源码编辑后同步所有运行该 appId 的实例（record/injectedHtml/title/actions）
      syncInstanceRecord(record.id, record)
      // 源码变更会重载实例：等待新文档就绪再返回（避免调用方立刻调用 html_*/app_*/截图落入重载窗口超时）
      await waitForAppInstancesReady(record.id)
      await loadMiniApps()
      const lint = await lintForHtml(record.html)
      return {
        ok: true,
        id: record.id,
        name: record.name,
        updatedAt: record.updatedAt,
        ...(record.icon ? { icon: iconSummary(record.icon) } : {}),
        lint,
      }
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
    name: 'miniapp_set_icon',
    source: 'custom',
    description:
      `设置小程序图标并生成 256 PNG（缓存用；大图按需 renderIconToPng）缓存存库（本地 IndexedDB，不落服务端）。参数 {id, icon}：icon 为 MiniAppIcon 规格 {generator:"vitro-web",version:1,layers:[{id,kind:"background"|"path"|"svg"|"glass",d?,viewBox?,fill?,stroke?,strokeWidth?,opacity?,glass?}]}；校验：layers 1..16、path≤16KB、颜色合法、玻璃/不透明度 0..1。返回 {ok:true,id,icon,pngBytes}（icon 摘要不含 png/thumb、长 path 截断，结果 <8KB 可解析）或 {error:"E_VALIDATION"|"MINIAPP_NOT_FOUND",message}。`,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 64 },
        icon: { type: 'object' },
      },
      required: ['id', 'icon'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    execute: async (args) => {
      const id = requireId(args)
      if (args.icon === undefined) {
        return { error: 'E_VALIDATION', message: '需要 icon' }
      }
      const checked = validateMiniAppIcon(args.icon)
      if (!checked.ok) {
        return { error: checked.code, message: checked.message }
      }
      const existing = await getMiniApp(id).catch(() => undefined)
      if (!existing) {
        return notFound()
      }
      let png: string | undefined
      let thumb: string | undefined
      try {
        png = (await renderIconToPng(checked.value, ICON_CACHE_PNG_SIZE)) || undefined
        thumb = png ? (await renderIconToPng(checked.value, ICON_THUMB_SIZE).catch(() => '')) || undefined : undefined
      } catch {
        png = undefined
      }
      const updated = await updateMiniAppIcon(id, thumb ? { ...checked.value, thumb } : checked.value, png)
      if (!updated.ok) {
        return { error: updated.code, message: updated.message }
      }
      // P1-2：同步运行中实例的 record，标题栏/Dock 即时显示新图标（与 miniapp_update/IconDesigner 一致）
      syncInstanceRecord(updated.record.id, updated.record)
      await loadMiniApps()
      const icon = updated.record.icon
      return {
        ok: true,
        id,
        icon: iconSummary(icon),
        pngBytes: png ? Math.round((png.length * 3) / 4) : 0,
      }
    },
  },
  {
    name: 'miniapp_generate_icon',
    source: 'custom',
    description:
      `按规格生成小程序图标并保存（Paper Shaders mesh 渐变背景 + 主体/分层 path + 玻璃材质 → 渲染 PNG → 写库）。优先自己写 path（SVG path d 或 <svg> 文本）设计贴合应用语义的主体；想要真正的液态玻璃层次感时用分层方案（多层 path 各自设玻璃材质，可先以 kubai duotone 分层作参考再自己改写，或用 miniapp_set_icon 直接传完整 layers 数组）。base 支持 {kind:"kubai",name}（line 线稿，单层）| {kind:"kubai-layers",name}（duotone 分层：底层半透明玻璃板 + 前景玻璃，2..4 层，自动按层设玻璃）| {kind:"path",d,viewBox?} | {kind:"svg",text}；kubai 只是可选参考/兜底素材（不是必须）。参数 {id, base, palette?: [from,to] (1..3 颜色), glass?: IconGlass}；校验：name 合法/已知、path≤16KB、颜色合法、层数≤16。返回 {ok:true,id,icon,pngBytes}（icon 摘要不含 png/thumb，结果 <8KB 可解析）或 {error:"E_VALIDATION"|"MINIAPP_NOT_FOUND",message}。`,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 64 },
        base: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: ['kubai', 'kubai-layers', 'path', 'svg'] },
            name: { type: 'string', maxLength: 64 },
            d: { type: 'string' },
            viewBox: { type: 'string' },
            text: { type: 'string' },
          },
          required: ['kind'],
          additionalProperties: false,
        },
        palette: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 3 },
        glass: { type: 'object' },
      },
      required: ['id', 'base'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
    execute: async (args) => {
      const id = requireId(args)
      const existing = await getMiniApp(id).catch(() => undefined)
      if (!existing) {
        return notFound()
      }
      const base = args.base
      if (!base || typeof base !== 'object' || Array.isArray(base)) {
        return { error: 'E_VALIDATION', message: '需要 base: {kind:"kubai"|"path"|"svg", ...}' }
      }
      const baseRec = base as Record<string, unknown>
      const kind = baseRec.kind
      if (kind !== 'kubai' && kind !== 'kubai-layers' && kind !== 'path' && kind !== 'svg') {
        return { error: 'E_VALIDATION', message: 'base.kind 必须是 kubai | kubai-layers | path | svg' }
      }
      let glyph: { d: string; viewBox: string; stroke?: string }
      let duotoneLayers: { layers: { id: string; mode: 'fill' | 'stroke'; strokeWidth?: number; back?: boolean; d: string }[]; viewBox: string } | null = null
      if (kind === 'kubai-layers') {
        const name = baseRec.name
        if (!isValidKubaiName(name)) {
          return { error: 'E_VALIDATION', message: 'base.name 必须是合法 kubai 图标名（小写字母/数字/连字符）' }
        }
        const loadedLayers = await loadKubaiLayers(name)
        if (!loadedLayers) {
          return { error: 'E_VALIDATION', message: `未找到 kubai 分层图标「${name}」` }
        }
        duotoneLayers = loadedLayers
        glyph = { d: '', viewBox: loadedLayers.viewBox }
      } else if (kind === 'kubai') {
        const name = baseRec.name
        if (!isValidKubaiName(name)) {
          return { error: 'E_VALIDATION', message: 'base.name 必须是合法 kubai 图标名（小写字母/数字/连字符）' }
        }
        const loaded = await loadKubaiPath(name)
        if (!loaded) {
          return { error: 'E_VALIDATION', message: `未找到 kubai 图标「${name}」` }
        }
        glyph = { d: loaded.d, viewBox: loaded.viewBox }
      } else if (kind === 'path') {
        if (typeof baseRec.d !== 'string' || !baseRec.d.trim()) {
          return { error: 'E_VALIDATION', message: 'base.d 必须是非空 path 字符串' }
        }
        glyph = {
          d: baseRec.d.trim(),
          viewBox: typeof baseRec.viewBox === 'string' ? baseRec.viewBox : '0 0 24 24',
        }
      } else {
        if (typeof baseRec.text !== 'string' || !baseRec.text.trim()) {
          return { error: 'E_VALIDATION', message: 'base.text 必须是非空 SVG 文本' }
        }
        const extracted = extractSvgPaths(baseRec.text)
        if (!extracted.ok) {
          return { error: extracted.code, message: extracted.message }
        }
        glyph = {
          d: extracted.value.d,
          viewBox: extracted.value.viewBox ?? '0 0 24 24',
        }
      }
      const paletteResult: ValidationResult<string[]> = validatePalette(args.palette)
      if (!paletteResult.ok) {
        return { error: paletteResult.code, message: paletteResult.message }
      }
      const palette = paletteResult.value
      const glassResult = validateGlass(args.glass)
      if (!glassResult.ok) {
        return { error: glassResult.code, message: glassResult.message }
      }
      const from = palette[0] ?? '#6366F1'
      const to = palette[1] ?? palette[2] ?? '#A855F7'
      const glyphColor = palette[2] ?? '#FFFFFF'
      const glass: IconGlass = {
        specular: 1,
        shadow: 0.34,
        translucency: 0.55,
        blur: 0.3,
        refraction: 0.38,
        ...(glassResult.value ?? {}),
      }
      // 背景用 @paper-design/shaders 的 mesh 渐变（5 色流动色场，确定性静态帧）；from/to 为降级兜底
      const mixHex = (a: string, b: string, t: number): string => {
        const p = /^#([0-9a-f]{6})$/i.exec(a.trim())
        const q = /^#([0-9a-f]{6})$/i.exec(b.trim())
        if (!p || !q) {
          return a
        }
        const ca = parseInt(p[1] as string, 16)
        const cb = parseInt(q[1] as string, 16)
        const ch = (shift: number) => Math.round((((ca >> shift) & 255) * (1 - t)) + (((cb >> shift) & 255) * t))
        return `#${((ch(16) << 16) | (ch(8) << 8) | ch(0)).toString(16).padStart(6, '0').toUpperCase()}`
      }
      const bgLayer: IconLayer = {
        id: 'bg',
        kind: 'background',
        fill: {
          from,
          to,
          angle: 135,
          mesh: [from, to, mixHex(from, '#FFFFFF', 0.45), mixHex(from, '#000000', 0.28), mixHex(to, '#000000', 0.22)],
          meshDistortion: 0.55,
          meshSwirl: 0.32,
          meshGrainMixer: 0.1,
          meshGrainOverlay: 0.04,
          meshFrame: 2400,
        },
      }
      const iconLayers: IconLayer[] = [bgLayer]
      if (duotoneLayers) {
        // kubai duotone 分层 → 多层液态玻璃：底层（back）半透明玻璃板 + 前景层玻璃
        for (const layer of duotoneLayers.layers) {
          const stroke = layer.mode === 'stroke'
          const back = layer.back === true
          const glassOverride = glassResult.value
          iconLayers.push({
            id: `kubai-${layer.id}`,
            kind: 'path',
            d: layer.d,
            viewBox: duotoneLayers.viewBox,
            ...(stroke
              ? { stroke: glyphColor, strokeWidth: layer.strokeWidth ?? 1.25 }
              : { fill: glyphColor }),
            opacity: back ? 0.42 : 0.97,
            glass: back
              ? { specular: 1, shadow: 0.46, translucency: 0.72, blur: 0.42, refraction: 0.55, ...glassOverride }
              : { specular: 1, shadow: 0.28, translucency: 0.12, blur: 0.1, refraction: 0.22, ...glassOverride },
          })
        }
      } else {
        iconLayers.push({
          id: 'glyph',
          kind: 'path',
          d: glyph.d,
          viewBox: glyph.viewBox,
          stroke: glyphColor,
          strokeWidth: 2,
          opacity: 0.95,
          glass,
        })
      }
      const icon: MiniAppIcon = {
        generator: 'vitro-web',
        version: 1,
        appearance: 'default',
        layers: iconLayers,
      }
      const checked = validateMiniAppIcon(icon)
      if (!checked.ok) {
        return { error: checked.code, message: checked.message }
      }
      let png: string | undefined
      let thumb: string | undefined
      try {
        png = (await renderIconToPng(checked.value, ICON_CACHE_PNG_SIZE)) || undefined
        thumb = png ? (await renderIconToPng(checked.value, ICON_THUMB_SIZE).catch(() => '')) || undefined : undefined
      } catch {
        png = undefined
      }
      const updated = await updateMiniAppIcon(id, thumb ? { ...checked.value, thumb } : checked.value, png)
      if (!updated.ok) {
        return { error: updated.code, message: updated.message }
      }
      // P1-2：同步运行中实例 record，标题栏/Dock 即时显示新图标
      syncInstanceRecord(updated.record.id, updated.record)
      await loadMiniApps()
      return {
        ok: true,
        id,
        icon: iconSummary(updated.record.icon),
        pngBytes: png ? Math.round((png.length * 3) / 4) : 0,
      }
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
  'miniapp_set_icon',
  'miniapp_generate_icon',
] as const

export type { MiniAppInstance }
export { getInstance }
