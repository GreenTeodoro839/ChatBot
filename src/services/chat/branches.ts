import type { ModelRef, ReplayItem } from '../../../shared/protocol.js'
import type {
  AssistantMessage,
  FileAttachment,
  Message,
  ReplyErrorKind,
  ReplyUsage,
  Session,
  UserMessage,
} from './types.js'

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

/** 旧版本把模型存成字符串；M1 开始存 { provider, id }。 */
const normalizeModel = (value: unknown): ModelRef | null => {
  if (typeof value === 'string') {
    const slash = value.indexOf('/')
    return slash > 0
      ? { provider: value.slice(0, slash), id: value.slice(slash + 1) }
      : { provider: 'deepseek', id: value }
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ModelRef).provider === 'string' &&
    typeof (value as ModelRef).id === 'string'
  ) {
    return value as ModelRef
  }
  return null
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
const normalizeAssistant = (message: AssistantMessage): AssistantMessage => {
  const raw = message as AssistantMessage & {
    model?: unknown
    replay?: unknown
    usage?: unknown
    error?: { kind?: unknown }
    prefix?: unknown
    latestReminder?: unknown
    stopDetails?: unknown
  }
  const model = normalizeModel(raw.model)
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

/** 将线性消息列表规范化为单分支，保留消息 ID、内容及时间；同时升级旧版本的回复结构。 */
export const normalizeSession = (session: Session): Session => {
  const messages = session.messages.map((message) =>
    message.role === 'assistant'
      ? normalizeAssistant(message)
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

export type MessageVersions = { ids: string[]; index: number }

/** 一次遍历收集兄弟版本；版本列表未变化时复用旧对象与索引，避免流式正文更新重绘历史消息。 */
export const buildMessageVersions = (
  session: Session,
  previous: ReadonlyMap<string, MessageVersions>
): ReadonlyMap<string, MessageVersions> => {
  const groups = new Map<string | null | undefined, string[]>()
  for (const message of session.messages) {
    const key = session.rootMessageId === undefined ? message.id : message.parentId
    const ids = groups.get(key)
    if (ids) {
      ids.push(message.id)
    } else {
      groups.set(key, [message.id])
    }
  }

  const versions = new Map<string, MessageVersions>()
  let unchanged = previous.size === session.messages.length
  for (const ids of groups.values()) {
    const cachedIds = previous.get(ids[0])?.ids
    const stableIds =
      cachedIds?.length === ids.length && ids.every((id, index) => id === cachedIds[index])
        ? cachedIds
        : ids
    ids.forEach((id, index) => {
      const cached = previous.get(id)
      const version =
        cached?.ids === stableIds && cached.index === index ? cached : { ids: stableIds, index }
      versions.set(id, version)
      if (version !== cached) {
        unchanged = false
      }
    })
  }
  return unchanged ? previous : versions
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
