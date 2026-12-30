import type { TranslationMessage } from '../../i18n/index.js'
import type { ApiErrorKind } from '../api/client.js'
import type {
  MessageUsage,
  ServerToolBlock,
  StopDetails,
  StopReason,
  TextCitation,
} from '../api/types.js'

/**
 * 消息附件（内联）：网关不支持 Files API，图片在发送时内联为 base64 image 块，
 * 文本文件内联为 text 块；原件烧存在 IndexedDB files 表，按本地 id 引用。
 */
export type FileAttachment = {
  id: string
  name: string
  size: number
  isImage: boolean
  /** 具体 MIME；导入或识别失败时为空字符串 */
  mimeType: string
}

/** 本地消息的分支关系；字段缺省时按线性消息列表处理。 */
type MessageBranch = {
  parentId?: string | null
  /** 当前选中的下一条消息；切换版本时保留每条分支原有的选择。 */
  selectedChildId?: string
}

export type UserMessage = MessageBranch & {
  id: string
  role: 'user'
  content: string
  files: FileAttachment[]
  createdAt: number
  /**
   * 消息注入来源（可选）：someevents 事件注入时记录主题名（如 `product:<id>:orders`），
   * 展示时可用于标注来源；普通用户输入消息不带该字段。历史导入/导出不保留该字段。
   */
  name?: string
  /**
   * 小程序结构化通知（FDE2E_HOST.notify 协议 v2）：name 是事件/工具名称（如「黑方落子」），
   * description 是完整描述（卡片手风琴展开 / 模型上下文），shortDescription 是可选短文案（卡片主文案优先），
   * text 是短文案兜底（派生 = shortDescription || text || description）；command 仅进模型上下文
   * （`[指令] ...`）且绝不渲染给用户；app 为实例 appId，appName 为展示名，instanceId 为运行实例 UUID。
   * 历史记录兼容读取：旧 notice 可能只有 title/text（title→name、text→description/shortDescription 兜底）。
   */
  notice?: UserNotice
}

export type UserNoticeKind = 'info' | 'move' | 'result' | 'hint' | 'error'

export type UserNotice = {
  app: string
  appName: string
  /** 运行实例 UUID（多实例并发时精确路由；历史旧记录可缺省） */
  instanceId?: string
  /** 协议 v3：写会话/进入模型上下文但不渲染卡片（缺省 false） */
  hidden?: boolean
  /** 事件/工具名称（如「黑方落子」）；历史旧记录可能只有 title */
  name?: string
  /** 完整描述（卡片手风琴展开 / 模型上下文）；历史旧记录可能只有 text */
  description?: string
  shortDescription?: string
  /** 卡片主文案兜底（= shortDescription || text || description） */
  text: string
  command?: string
  kind?: UserNoticeKind
  /** @deprecated 仅历史旧记录兼容读取（新记录不再写入，name 为规范字段） */
  title?: string
}

/** 思考块：thinking_delta 累积，签名随 signature_delta 到达；历史轮次的思考不回传 */
export type ThinkingPart = {
  type: 'thinking'
  thinking: string
  signature?: string
  /** content_block_start 的时间；没有事件时间的历史块缺省 */
  startedAt?: number
  /** content_block_stop（或回复结束）的时间 */
  endedAt?: number
  /** 仅有耗时、没有事件时间时保存秒数。 */
  elapsedSeconds?: number
}

/** 文本块：text_delta 累积，citations_delta 追加引用 */
export type TextPart = {
  type: 'text'
  text: string
  citations?: TextCitation[]
  /** 服务端提示文案，仅用于展示，不作为模型回答参与上下文或续写。 */
  isTemplate?: boolean
}

/** 工具结果附带的图片（如 miniapp_screenshot 的 PNG base64，随 tool_result image block 回传） */
export type ToolResultImage = {
  mediaType: string
  /** base64（不含 dataURL 前缀） */
  dataBase64: string
}

/** 客户端工具调用（AI 控制 HTML 小程序 / 页面 DOM） */
export type ClientToolCallPart = {
  type: 'tool_use'
  id: string
  name: string
  input: Record<string, unknown>
  /** 流式累积中的 input JSON 片段，content_block_stop 时清空 */
  partialInput?: string
  /** 执行结果；尚未执行时为 undefined */
  result?: string
  isError?: boolean
  status: 'running' | 'done' | 'error'
  /** 工具结果附带的图片（用于 UI 缩略展示与历史回放的 tool_result image block） */
  resultImages?: ToolResultImage[]
}

/** 服务端工具调用与结果块按协议原样保存（联网搜索） */
export type ReplyBlock = ThinkingPart | TextPart | ServerToolBlock | ClientToolCallPart

/**
 * pending：已发出请求，还没收到事件；streaming：正在接收；
 * done：收到 message_stop；stopped：用户停止或页面关闭；error：请求或流出错
 */
export type ReplyStatus = 'pending' | 'streaming' | 'done' | 'stopped' | 'error'

export type AssistantMessage = MessageBranch & {
  id: string
  role: 'assistant'
  createdAt: number
  /** 未记录模型时为 null，续写使用当前默认模型。 */
  model: string | null
  /** 请求时是否开启深度思考 */
  thinking?: boolean
  /** 请求时是否声明联网搜索 */
  search?: boolean
  /** 是否允许作为续写前缀；仍需满足回复状态与内容限制 */
  prefix: boolean
  status: ReplyStatus
  /** 可识别的内容块按接收顺序排列；多轮工具调用产生的块追加在已有块之后 */
  blocks: ReplyBlock[]
  stopReason?: StopReason
  stopDetails?: StopDetails
  /** 最近一次请求的用量，续写后更新 */
  usage?: MessageUsage
  error?: {
    kind: ApiErrorKind
    message: string
    status?: number
    localMessage?: TranslationMessage
  }
}

export type Message = UserMessage | AssistantMessage

/** 消息的追加序号（会话内单调递增；表面数据与压缩覆盖范围的索引锚点）。 */
export type SequencedMessage = Message & { seq?: number }

/** 压缩摘要覆盖的表面区间（seq 闭区间 + 首尾消息 id + 轮次范围）。 */
export type CompactionCovers = {
  fromSeq: number
  toSeq: number
  fromMessageId: string
  toMessageId: string
  turnFrom: number
  turnTo: number
  messageCount: number
}

/** 隐藏压缩摘要记录（C_k；不对用户展示，但作为模型上下文前缀）。 */
export type CompactionRecord = {
  id: string
  sessionId: string
  ordinal: number
  content: string
  covers: CompactionCovers
  /** 生成该摘要时使用的上一摘要序号（0 表示无前序摘要 / 分支重建未注入前序） */
  baseOrdinal: number
  /** 分支失效后从可见路径起点重建（covers.fromSeq=1，不带前序摘要） */
  rebuild?: boolean
  model: string | null
  createdAt: number
  source: 'auto' | 'manual'
}

/** 持久化的异步压缩作业（快照不可变；刷新/崩溃后按同一快照幂等重跑）。 */
export type CompactionJob = {
  id: string
  /** 本作业将生成的摘要序号（= 当前 active 序号 + 1，或首个为 1）；提交后 record.ordinal 必须等于它 */
  ordinal: number
  /** 生成该摘要时输入的前序摘要序号（0 表示无前序摘要 / 分支重建） */
  baseOrdinal: number
  /** 作业基于的前序摘要序号（分支重建时为当前 active 序号用于排序；见 rebuild） */
  rebuild?: boolean
  fromSeq: number
  toSeq: number
  fromMessageId: string
  toMessageId: string
  /** 快照时的可见路径叶子消息 id（运行期从该叶子回溯加载，禁止改用运行时 leaf） */
  snapshotLeafMessageId: string
  turnFrom: number
  turnTo: number
  createdAt: number
  attempt: number
  status: 'pending' | 'running' | 'failed'
  error?: string
}

/** 会话当前生效的压缩摘要引用（仅元数据，正文按需读取）。 */
export type ActiveCompactionRef = {
  ordinal: number
  id: string
  fromSeq: number
  toSeq: number
  fromMessageId: string
  toMessageId: string
  createdAt: number
}

export type Session = {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  /** 当前内存窗口内的消息（可能只含最近若干块；另有全部分支按块存在 IndexedDB）。 */
  messages: Message[]
  /** undefined 表示线性消息列表；null 表示空会话。 */
  rootMessageId?: string | null
  /** 当前可见路径的末端消息 id（分页窗口回溯可见路径的锚点）。 */
  leafMessageId?: string | null
  /** 窗口首条消息的 seq；>1 表示还有更早消息可按页加载。 */
  windowStartSeq?: number
  /** 会话表面消息总数（含窗口外与分支兄弟版本）。 */
  totalMessages?: number
  /** 会话内已分配的最大追加序号 seq。 */
  lastSeq?: number
  /** 当前生效的隐藏压缩摘要引用（仅元数据）。 */
  activeCompaction?: ActiveCompactionRef
  /** 尚未完成的压缩作业（存在则加载/回复后恢复重跑；null 表示显式清除）。 */
  compactionJob?: CompactionJob | null
  /** 已生成的压缩摘要总数（用于展示与清理）。 */
  compactionCount?: number
}

/** 会话列表元数据；消息只在打开会话时加载。 */
export type SessionSummary = Pick<Session, 'id' | 'title' | 'createdAt' | 'updatedAt'>

/** 显式提取字段，避免将完整会话的消息带进列表。 */
export const toSessionSummary = (session: SessionSummary): SessionSummary => ({
  id: session.id,
  title: session.title,
  createdAt: session.createdAt,
  updatedAt: session.updatedAt,
})
