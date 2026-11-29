import type {
  ChatErrorKind,
  FetchedPage,
  JsonValue,
  ModelRef,
  OutputFile,
  ReplayItem,
  SearchSource,
  ToolStatus,
} from './protocol.js'

/**
 * 消息附件。id 是后端的文件 id（上传到 /api/files/:id，原件按它存储，所有引用同一 id 的消息共用一份）；
 * 导入的附件沿用导出产物里的文件 ID。
 * 服务器上没有原件的附件只展示文件名，请求里仍按 id 带上它，由后端读取。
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

/** 正文引用：服务端把模型的引用标记还原为来源，挂在对应文本块上 */
export type TextCitation = {
  type: 'web_search_result_location'
  url: string
  /** 查不到标题时为 null */
  title: string | null
  /** 当前文本块截至该引用处的全部正文（去除首尾空白） */
  cited_text: string
  /** 恒为空串 */
  encrypted_index: string
}

/** 服务端识别调用所属联网能力用的 kind，区分文字搜索、图搜及边想边搜。 */
export type ServerToolKind =
  | 'search'
  | 'deep_search'
  | 'read_link'
  | 'image_search'
  | 'deep_image_search'

/** server_tool_use 的四种动作，input 结构由 action 决定 */
export type ServerToolInput =
  | { action: 'search'; query?: string; queries: string[] }
  | { action: 'open_page'; url: string }
  /** 找不到关联页面时 url 为空串 */
  | { action: 'find_in_page'; url: string; pattern: string }
  | { action: 'read_link'; url: string }

/** 服务端工具调用块：原子下发，content_block_start 即携带完整 input */
export type ServerToolUseBlock = {
  type: 'server_tool_use'
  /** srvtoolu_{s|ds|rl|is|dis}_{序号}_{32 位 hex} */
  id: string
  /** 文字搜索与图搜均为 deepseek_web_search；read_link 为 deepseek_read_url */
  name: 'deepseek_web_search' | 'deepseek_read_url'
  input: ServerToolInput
  caller: { type: 'direct' }
  kind: ServerToolKind
}

export type WebSearchResult = {
  type: 'web_search_result'
  title: string
  url: string
  /** 图搜召回的原站图片地址，可能缺省；仅保存，当前不展示图片。 */
  image_url?: string
  /** 可直接展示的网页摘要 */
  snippet: string
  /** 站点图标 URL；无法取得注册域名时为 null */
  site_icon: string | null
  /** 无站点名称时为 null */
  site_name: string | null
  /** 搜索摘要经 AES-256-GCM 加密后的 Base64，客户端无法解密展示 */
  encrypted_content: string
  /** RFC 3339 UTC 时间，没有发布时间时为 null */
  page_age: string | null
}

export type WebSearchToolResultError = {
  type: 'web_search_tool_result_error'
  error_code: 'unavailable'
}

export type WebSearchToolResultBlock = {
  type: 'web_search_tool_result'
  tool_use_id: string
  /** 成功且无可见结果时为 []；失败时为只含一个错误项的数组 */
  content: (WebSearchResult | WebSearchToolResultError)[]
  kind: 'search' | 'deep_search' | 'image_search' | 'deep_image_search'
}

export type WebFetchResult = {
  type: 'web_fetch_result'
  url: string
  content: {
    type: 'document'
    /** read_link / deep_search 均为空串；阅读链接的页面加密在结果块的 signature 中 */
    source: { type: 'text'; media_type: 'text/plain'; data: string }
    title: string | null
  }
  /** read_link 为网页解析出的原始日期字符串；deep_search 为 RFC 3339 */
  published_at: string | null
}

export type WebFetchToolResultError = {
  type: 'web_fetch_tool_result_error'
  /** url_not_accessible 抓取失败；url_not_allowed 被拦截；unavailable 服务异常或未完成就结束 */
  error_code: 'url_not_accessible' | 'url_not_allowed' | 'unavailable'
}

export type WebFetchToolResultBlock = {
  type: 'web_fetch_tool_result'
  tool_use_id: string
  content: WebFetchResult | WebFetchToolResultError
  kind: 'read_link' | 'deep_search'
  /** 仅 read_link 成功时返回的加密页面，多轮请求原样回传；失败及 deep_search 不返回 */
  signature?: string
}

export type ServerToolBlock =
  | ServerToolUseBlock
  | WebSearchToolResultBlock
  | WebFetchToolResultBlock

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
    localMessage?: { key: string; params?: Record<string, string | number> }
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

const ERROR_KINDS: readonly ReplyErrorKind[] = [
  'model_not_found',
  'provider_unconfigured',
  'provider_auth',
  'rate_limited',
  'provider_error',
  'network',
  'context_overflow',
  'bad_request',
  'sandbox_unavailable',
  'search_unavailable',
  'internal',
  'http',
  'protocol',
  'disconnected',
]

/** 旧版本自行分类的错误类型，读取会话时映射到新类型。 */
const LEGACY_ERROR_KINDS: Record<string, ReplyErrorKind> = {
  http: 'http',
  network: 'network',
  protocol: 'protocol',
  interrupted: 'disconnected',
  stream: 'provider_error',
  upload: 'http',
}

const normalizeErrorKind = (kind: unknown): ReplyErrorKind =>
  typeof kind === 'string' && (ERROR_KINDS as readonly string[]).includes(kind)
    ? (kind as ReplyErrorKind)
    : (LEGACY_ERROR_KINDS[String(kind)] ?? 'http')

/**
 * 旧会话里回答的 model 是 `{ provider, id }`，更早的是字符串。后端读会话时传一个解析函数，
 * 把旧引用换成模型现在的名字，模型不在配置里时返回 null；前端不传，旧形状直接当 null。
 * 见 doc/plan/23-model-names.md。
 */
export type LegacyModelResolver = (provider: string, id: string) => string | null

const isModelRef = (value: unknown): value is ModelRef =>
  typeof value === 'object' && value !== null && typeof (value as ModelRef).name === 'string'

/** 把旧版本的字符串或 `{ provider, id }` 还原成引用；不是旧形状时返回 null。 */
const legacyModelRef = (value: unknown): { provider: string; id: string } | null => {
  if (typeof value === 'string') {
    const slash = value.indexOf('/')
    return slash > 0
      ? { provider: value.slice(0, slash), id: value.slice(slash + 1) }
      : { provider: 'deepseek', id: value }
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { provider?: unknown }).provider === 'string' &&
    typeof (value as { id?: unknown }).id === 'string'
  ) {
    return value as { provider: string; id: string }
  }
  return null
}

const normalizeModel = (value: unknown, resolve?: LegacyModelResolver): ModelRef | null => {
  if (isModelRef(value)) {
    return value
  }
  const legacy = legacyModelRef(value)
  if (legacy === null || resolve === undefined) {
    return null
  }
  const name = resolve(legacy.provider, legacy.id)
  return name === null ? null : { name }
}

/** 旧版本的用量字段名不同，保留数值并换成新结构。 */
const normalizeUsage = (value: unknown): ReplyUsage | undefined => {
  if (typeof value !== 'object' || value === null) {
    return undefined
  }
  if ('input_tokens' in value) {
    const usage = value as Record<string, number>
    return {
      input: usage.input_tokens ?? 0,
      output: usage.output_tokens ?? 0,
      cacheRead: usage.cache_read_input_tokens ?? 0,
      cacheWrite: usage.cache_creation_input_tokens ?? 0,
      cost: 0,
    }
  }
  if (
    ['input', 'output', 'cacheRead', 'cacheWrite', 'cost'].every(
      (key) => typeof (value as Record<string, unknown>)[key] === 'number'
    )
  ) {
    return value as ReplyUsage
  }
  return undefined
}

/**
 * 旧会话里的回复可能是字符串 model、没有 replay、带 prefix / latestReminder / stopDetails，
 * 错误类型和用量结构也不一样。读取时归一化，保存时按新结构写回；已经是新结构时原样返回。
 */
const normalizeAssistant = (
  message: AssistantMessage,
  resolve?: LegacyModelResolver
): AssistantMessage => {
  const raw = message as AssistantMessage & {
    model?: unknown
    replay?: unknown
    usage?: unknown
    error?: { kind?: unknown }
    prefix?: unknown
    latestReminder?: unknown
    stopDetails?: unknown
  }
  const model = normalizeModel(raw.model, resolve)
  const replay: ReplayItem[] | null = Array.isArray(raw.replay) ? raw.replay : null
  const usage = normalizeUsage(raw.usage)
  const errorKind = raw.error ? normalizeErrorKind(raw.error.kind) : undefined
  const error =
    raw.error && errorKind !== raw.error.kind
      ? { ...raw.error, kind: errorKind as ReplyErrorKind }
      : raw.error
  const changed =
    model !== raw.model ||
    !('replay' in raw) ||
    raw.replay !== replay ||
    usage !== raw.usage ||
    error !== raw.error ||
    'prefix' in raw ||
    'latestReminder' in raw ||
    'stopDetails' in raw
  if (!changed) {
    return message
  }
  const rest = { ...raw } as Record<string, unknown>
  delete rest.prefix
  delete rest.latestReminder
  delete rest.stopDetails
  return { ...rest, model, replay, usage, error } as unknown as AssistantMessage
}

/** 旧版本给附件存了服务端 id 和图片尺寸检查标记；M3 用本地 id 直接作为文件 id，读取时去掉多余字段。 */
const normalizeFile = (file: FileAttachment): FileAttachment => {
  if (!('serverId' in file) && !('imageSizeChecked' in file)) {
    return file
  }
  const next = { ...file }
  delete (next as Record<string, unknown>).serverId
  delete (next as Record<string, unknown>).imageSizeChecked
  return next
}

const normalizeUser = (message: UserMessage): UserMessage => {
  const files = message.files.map(normalizeFile)
  return files.every((file, index) => file === message.files[index])
    ? message
    : { ...message, files }
}

/**
 * 将线性消息列表规范化为单分支，保留消息 ID、内容及时间；同时升级旧版本的回复结构。
 * 后端读会话时传入 resolve 把旧模型的 `{ provider, id }` 换成现在的名字，前端不传，旧形状变成 null。
 */
export const normalizeSession = (session: Session, resolve?: LegacyModelResolver): Session => {
  const messages = session.messages.map((message) =>
    message.role === 'assistant'
      ? normalizeAssistant(message, resolve)
      : message.role === 'user'
        ? normalizeUser(message)
        : message
  )
  const linear = session.rootMessageId === undefined
  if (!linear && messages.every((message, index) => message === session.messages[index])) {
    return session
  }
  return {
    ...session,
    rootMessageId: linear ? (messages[0]?.id ?? null) : session.rootMessageId,
    messages: linear
      ? messages.map((message, index) => ({
          ...message,
          parentId: messages[index - 1]?.id ?? null,
          selectedChildId: messages[index + 1]?.id,
        }))
      : messages,
  }
}

/**
 * 只把各个分支上回答的 model 换成新形状，其余字段原样保留。
 * 后端的 GET /api/sessions/:id 用它在返回值里转换旧会话，不改写存着的那一行，也不做别的归一化。
 */
export const convertSessionModelRefs = (
  session: Session,
  resolve?: LegacyModelResolver
): Session => {
  let changed = false
  const messages = session.messages.map((message) => {
    if (message.role !== 'assistant') {
      return message
    }
    const model = normalizeModel((message as { model?: unknown }).model, resolve)
    if (model === message.model) {
      return message
    }
    changed = true
    return { ...message, model }
  })
  return changed ? { ...session, messages } : session
}

/** 展示内容与请求上下文共用当前选中的分支路径。 */
export const getVisibleMessages = (session: Session): Message[] => {
  if (session.rootMessageId === undefined) {
    return session.messages
  }
  const byId = new Map(session.messages.map((message) => [message.id, message]))
  const path: Message[] = []
  let id = session.rootMessageId
  while (id) {
    const message = byId.get(id)
    if (!message) {
      break
    }
    path.push(message)
    byId.delete(id)
    id = message.selectedChildId ?? null
  }
  return path
}

/** 新消息挂在指定父节点下，并选择新分支；原节点与其后续对话保持不变。 */
export const appendBranch = (
  original: Session,
  parentId: string | null,
  messages: Message[]
): Session => {
  const session = normalizeSession(original)
  const first = messages[0]
  if (!first) {
    return session
  }
  return {
    ...session,
    rootMessageId: parentId === null ? first.id : session.rootMessageId,
    messages: [
      ...session.messages.map((message) =>
        message.id === parentId ? { ...message, selectedChildId: first.id } : message
      ),
      ...messages.map((message, index) => ({
        ...message,
        parentId: messages[index - 1]?.id ?? parentId,
        selectedChildId: messages[index + 1]?.id,
      })),
    ],
  }
}

/** 仅允许切换当前路径上某一节点的兄弟版本，恢复该版本已选中的后续分支。 */
export const selectVersion = (original: Session, messageId: string): Session => {
  const session = normalizeSession(original)
  const message = session.messages.find((item) => item.id === messageId)
  if (!message || !getVisibleMessages(session).some((item) => item.parentId === message.parentId)) {
    return original
  }
  return {
    ...session,
    rootMessageId: message.parentId === null ? message.id : session.rootMessageId,
    messages: session.messages.map((item) =>
      item.id === message.parentId ? { ...item, selectedChildId: message.id } : item
    ),
  }
}
