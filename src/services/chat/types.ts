import type {
  ChatErrorKind,
  FetchedPage,
  JsonValue,
  ModelRef,
  OutputFile,
  ReplayItem,
  SearchSource,
  ToolStatus,
} from '../../../shared/protocol.js'
import type { TranslationMessage } from '../../i18n/index.js'
import type { ServerToolBlock, TextCitation } from '../api/types.js'

/**
 * 消息附件。id 同时是本地标识（IndexedDB files 表的主键，原件按它存储，所有引用同一 id 的消息共用一份）
 * 和后端文件 id（上传到 /api/files/:id）；导入的附件沿用导出产物里的文件 ID。
 * 本地没有原件的附件只展示文件名，请求里仍按 id 带上它，由后端读取。
 */
export type FileAttachment = {
  id: string
  name: string
  size: number
  /** 附件类别；导入时沿用归档的 is_image，不由 MIME 识别结果决定。 */
  isImage: boolean
  /** 具体 MIME；导入时没有原件或无法识别的为空字符串，不影响图片身份。 */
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
}

/** 思考块：thinking_delta 累积；用时由 thinking_start / thinking_end 的时间算出来 */
export type ThinkingPart = {
  type: 'thinking'
  thinking: string
  signature?: string
  /** 思考开始的时间；没有事件时间的历史块缺省 */
  startedAt?: number
  /** 思考结束的时间 */
  endedAt?: number
  /** 仅有耗时、没有事件时间时保存秒数。 */
  elapsedSeconds?: number
}

/** 文本块：text_delta 累积 */
export type TextPart = {
  type: 'text'
  text: string
  citations?: TextCitation[]
  /** 服务端模板提示，仅用于展示，不作为模型回答参与上下文。 */
  isTemplate?: boolean
}

/** 工具块的进行状态；running 表示工具还在执行，其余为 tool_end 给出的结束状态 */
export type ToolPartStatus = 'running' | ToolStatus

/**
 * 工具调用块：tool_start 新建，tool_update 追加 output，tool_end 补上结果。
 * tool 是 web_search、web_fetch 以及 M3 的 bash、list_dir、read_file、write_file、create_sandbox；
 * sources、pages 原样保存 tool_end 给出的元数据，界面在 view.ts 里再整理。
 */
export type ToolPart = {
  type: 'tool'
  toolCallId: string
  tool: string
  input: JsonValue
  status: ToolPartStatus
  /** 流式输出，tool_update 逐段追加；结束时为 tool_end 给出的完整（已截断）输出 */
  output: string
  exitCode: number | null
  durationMs: number | null
  /** 只有 web_search 带 */
  sources: SearchSource[] | null
  /** 只有 web_fetch 带 */
  pages: FetchedPage[] | null
}

/** 旧版本保存的服务端工具块；M1 不再产生，但旧会话仍要照常展示 */
export type ReplyBlock = ThinkingPart | TextPart | ToolPart | ServerToolBlock

/**
 * pending：已发出请求，还没收到事件；streaming：正在接收；
 * done：收到 done；stopped：用户停止或页面关闭；error：请求或流出错
 */
export type ReplyStatus = 'pending' | 'streaming' | 'done' | 'stopped' | 'error'

/** 新协议只有三种结束原因；refusal / tool_use 只出现在旧版本保存的回复里 */
export type ReplyStopReason = 'end_turn' | 'max_tokens' | 'max_steps' | 'refusal' | 'tool_use'

/** 本轮累计用量，对应流里的 usage 事件 */
export type ReplyUsage = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cost: number
}

/**
 * 后端的 ChatErrorKind，外加前端自己识别的几种：
 * http（受理前的 HTTP 错误）、protocol（响应不符合协议）、disconnected（流在 done 之前断开）。
 * 旧版本保存的 error.kind 在读取会话时归一化为这些值。
 */
export type ReplyErrorKind = ChatErrorKind | 'http' | 'protocol' | 'disconnected'

export type AssistantMessage = MessageBranch & {
  id: string
  role: 'assistant'
  createdAt: number
  /** 未记录模型时为 null；请求历史里用 replay 和正文重建，不依赖模型名 */
  model: ModelRef | null
  /** 请求时实际是否开启了深度思考 */
  thinking?: boolean
  /** 请求时的智能搜索开关 */
  search?: boolean
  /** 请求时的运行代码开关；旧回复没有此字段 */
  sandbox?: boolean
  status: ReplyStatus
  /** 可识别的内容块按接收顺序排列 */
  blocks: ReplyBlock[]
  stopReason?: ReplyStopReason
  usage?: ReplyUsage
  /** 后端原样回传的消息，下次请求时原样带回；旧版本保存的回答为 null */
  replay: ReplayItem[] | null
  /** 本轮在工作区里新增或修改的文件；旧回复没有此字段 */
  files?: OutputFile[]
  error?: {
    kind: ReplyErrorKind
    message: string
    status?: number
    /** 旧版本保存的提示文案，读取时保留，展示时优先使用 */
    localMessage?: TranslationMessage
  }
}

export type Message = UserMessage | AssistantMessage

export type Session = {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  /** 包含所有分支的消息，按创建顺序存储。 */
  messages: Message[]
  /** undefined 表示线性消息列表；null 表示空会话。 */
  rootMessageId?: string | null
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
