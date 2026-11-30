import type {
  Api,
  AssistantMessage,
  Context,
  ImageContent,
  Message,
  Model,
  TextContent,
  Usage,
} from '@earendil-works/pi-ai'
import type { ChatQuestion, ChatTurn, MemoryEntry, ReplayItem } from '../../../shared/protocol.ts'
import { buildMemorySection } from '../memory/prompts.ts'
import type { SandboxUnavailableReason } from '../sandbox/types.ts'
import type { StoredFile } from '../storage/files.ts'
import { uploadPaths, type NamedUpload } from '../storage/workspace.ts'
import { isSandboxTool } from '../tools/index.ts'
import { MEMORY_TOOL_NAMES } from '../tools/memory.ts'
import { SANDBOX_HINT, SANDBOX_PROMPT, sandboxUnavailablePrompt } from '../tools/sandbox.ts'
import { isRecord } from '../values.ts'

/** 把前端的 history 和本次提问转换成 pi-ai 的 Context。 */

const emptyUsage = (): Usage => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
})

/** 联网工具打开时追加的系统提示词。 */
export const WEB_TOOLS_PROMPT = [
  '你可以调用 web_search 搜索互联网，用 web_fetch 读取网页正文。',
  '需要最新信息或不确定的事实时，先搜索再回答。',
  // 编号每轮从 1 重新开始，前一轮的引用在这一轮的界面上没有对应的来源
  '回答里用 [citation:N] 标注引用，N 是本轮工具结果里给出的编号；这一轮没有调用工具时不要标注引用。',
].join('\n')

/**
 * 联网关着时追加的系统提示词。不写明的话，DeepSeek 的模型会按自己内置的搜索习惯行事：
 * 在正文里假装搜索并编造结果，或者把内部的搜索标记、安全检查块原样写出来。
 */
export const WEB_TOOLS_OFF_PROMPT =
  '用户没有开启联网搜索，你不能搜索或读取网页。需要最新信息时，直接说明自己无法联网，不要假装搜索，也不要编造搜索结果。'

/**
 * 联网关着、而这个对话之前搜过时用这一段。不多说一句的话，模型会以为之前那些回答
 * 也是它凭记忆编的，反过来叫用户别信上一轮的真实搜索结果。
 */
export const WEB_TOOLS_OFF_AFTER_SEARCH_PROMPT =
  '用户没有开启联网搜索，你不能搜索或读取网页。需要最新信息时，直接说明自己无法联网，请用户打开联网搜索；不要假装搜索或声称刚搜索过，也不要编造搜索结果。之前的回答来自当时开启的联网搜索，可以引用其中的内容，但要说明这次没有新的搜索。'

/** 沙箱的三种模式，见 doc/plan/13-m3-sandbox-files.md 的「按需加载」。 */
export type SandboxMode = 'off' | 'hint' | 'full'

/**
 * 按沙箱能不能用、历史里有没有用过沙箱和容器在不在运行选这一轮的模式。
 * 完整模式只能由模型的 create_sandbox 进入。闲置回收之后容器是停着的：
 * 这时历史里的沙箱轮次只用正文重建，等模型重新 create_sandbox，不会因为
 * 看过历史就把容器悄悄启动。
 */
export const sandboxModeFor = (options: {
  available: boolean
  history: ChatTurn[]
  /** 这个会话的容器现在在不在运行；调用方只在历史里用过沙箱时去问 */
  sandboxRunning: boolean
}): SandboxMode => {
  if (!options.available) {
    return 'off'
  }
  return historyUsesSandbox(options.history) && options.sandboxRunning ? 'full' : 'hint'
}

type ToolFamilies = { web: boolean; sandbox: boolean; memory: boolean }

const MEMORY_TOOL_SET: ReadonlySet<string> = new Set(MEMORY_TOOL_NAMES)

/** replay 里用过的工具家族：联网的、沙箱的和历史记忆的。 */
export const replayToolFamilies = (replay: ReplayItem[]): ToolFamilies => {
  const families: ToolFamilies = { web: false, sandbox: false, memory: false }
  const add = (name: string): void => {
    if (isSandboxTool(name)) {
      families.sandbox = true
    } else if (MEMORY_TOOL_SET.has(name)) {
      families.memory = true
    } else {
      families.web = true
    }
  }
  for (const item of replay) {
    if (item.role === 'toolResult') {
      if (typeof item.toolName === 'string') {
        add(item.toolName)
      }
      continue
    }
    if (item.role !== 'assistant' || !Array.isArray(item.content)) {
      continue
    }
    for (const block of item.content as unknown[]) {
      if (isRecord(block) && block.type === 'toolCall' && typeof block.name === 'string') {
        add(block.name)
      }
    }
  }
  return families
}

/** replay 里有没有工具调用或工具结果。 */
export const replayHasTools = (replay: ReplayItem[]): boolean => {
  const families = replayToolFamilies(replay)
  return families.web || families.sandbox || families.memory
}

/** 历史里有没有用过沙箱工具（含 create_sandbox）。 */
export const historyUsesSandbox = (history: ChatTurn[]): boolean =>
  history.some(
    (turn) => turn.assistant?.replay != null && replayToolFamilies(turn.assistant.replay).sandbox
  )

/** 这一轮要注入的用户记忆和客户端时区；enabled 为 false 时整节省略。 */
export type PromptMemory = {
  enabled: boolean
  /** M5 手动设定 */
  entries: readonly MemoryEntry[]
  /** 自动整理的动态画像 */
  profile: string
  /** 客户端时区；没有或不合法时按 UTC 标日期 */
  timeZone?: string
}

const memoryDateFormatter = (timeZone?: string): Intl.DateTimeFormat => {
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }
  if (timeZone !== undefined && timeZone !== '') {
    try {
      return new Intl.DateTimeFormat('en-US', { ...options, timeZone })
    } catch {
      // 时区不合法时退回 UTC
    }
  }
  return new Intl.DateTimeFormat('en-US', { ...options, timeZone: 'UTC' })
}

const formatWith = (formatter: Intl.DateTimeFormat, at: number): string => {
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) {
    return ''
  }
  const parts = formatter.formatToParts(date)
  const value = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? ''
  return `${value('year')}-${value('month')}-${value('day')}`
}

/** 一条记忆的日期：updatedAt 在客户端时区里的 YYYY-MM-DD。 */
export const formatMemoryDate = (at: number, timeZone?: string): string =>
  formatWith(memoryDateFormatter(timeZone), at)

/**
 * 从简：一句身份（模型名和提供方），有记忆时跟在后面的「关于用户」，联网开或关的说明，
 * 沙箱模式的说明，再加上前端算好的 reminder。
 * `unavailable` 只在沙箱确实不可用（Docker 或镜像）时给；没有沙箱在用时保持 undefined，提示词里不提这件事。
 * 记忆关闭，或者手动设定和画像都为空时整节省略，输出和没有记忆功能时逐字节相同。
 */
export const buildSystemPrompt = (
  model: string,
  provider: string,
  reminder: string,
  webTools?: boolean,
  searchedBefore = false,
  sandbox: SandboxMode = 'off',
  unavailable?: SandboxUnavailableReason,
  memory?: PromptMemory
): string => {
  const identity = `你是 ${model}，由 ${provider} 提供，是一个乐于助人的 AI 助手。`
  const lines = [identity]
  if (memory !== undefined) {
    const section = buildMemorySection(memory)
    if (section !== '') {
      lines.push(section)
    }
  }
  if (webTools === true) {
    lines.push(WEB_TOOLS_PROMPT)
  } else if (webTools === false) {
    lines.push(searchedBefore ? WEB_TOOLS_OFF_AFTER_SEARCH_PROMPT : WEB_TOOLS_OFF_PROMPT)
  }
  if (sandbox === 'full') {
    lines.push(SANDBOX_PROMPT)
  } else if (sandbox === 'hint') {
    lines.push(SANDBOX_HINT)
  } else if (unavailable !== undefined) {
    lines.push(sandboxUnavailablePrompt(unavailable))
  }
  const extra = reminder.trim()
  if (extra) {
    lines.push(extra)
  }
  return lines.join('\n')
}

/** 能直接放进用户消息的文本上限：单个文件 64 KB，每个请求合计 192 KB。 */
export const MAX_INLINE_FILE_BYTES = 64 * 1024
export const MAX_INLINE_TOTAL_BYTES = 192 * 1024

const utf8 = new TextDecoder('utf-8', { fatal: true })

/** 存过、不超过 64 KB、没有 NUL、是合法 UTF-8 的文本才内联。 */
export const isInlineText = (data: Buffer): boolean => {
  if (data.length > MAX_INLINE_FILE_BYTES || data.includes(0)) {
    return false
  }
  try {
    utf8.decode(data)
    return true
  } catch {
    return false
  }
}

const escapeAttribute = (text: string): string =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')

const inlineWrapper = (name: string, text: string): string =>
  `<file name="${escapeAttribute(name)}">\n${text}\n</file>`

/** 内联文件之后的一句提醒，避免模型把「读文件」当成需要沙箱的工作。 */
const INLINE_FILE_NOTE =
  '（以上文件的内容已经完整给出，可以直接阅读；阅读、总结、解释时不要创建沙箱。）'

/** 没有回答的历史请求：保留提问，但说明不要再主动做一遍。 */
const UNANSWERED_NOTE = '[这条请求没有得到回答（已停止或出错），不要主动重做，除非用户要求]'

/** 读不进上下文的文件只写一行，说明要用沙箱读。 */
const fileNotice = (name: string, mode: SandboxMode): string => {
  if (mode === 'hint') {
    return `文件 ${name} 需要先调用 create_sandbox 创建沙箱，再用 read_file 或 bash 读取。`
  }
  if (mode === 'full') {
    return `文件 ${name} 需要沙箱读取，可以用 read_file 或 bash 处理。`
  }
  return `文件 ${name} 无法直接读取。`
}

export type ContextInput = {
  history: ChatTurn[]
  question: ChatQuestion
  model: Model<Api>
  /** 提供方在配置里的名字，缺省时用它的 id */
  providerName?: string
  reminder: string
  /**
   * 这一轮的联网开关。打开时系统提示词里加工具说明；
   * 关着时写明不能联网，用过联网工具的历史轮次只用正文重建。
   */
  web?: boolean
  /** 这一轮的沙箱模式。决定系统提示词和沙箱历史能不能回放。 */
  sandbox?: SandboxMode
  /** 沙箱不可用的原因；只有沙箱确实不可用（Docker 或镜像）时给，提示词里写明原因 */
  sandboxUnavailable?: SandboxUnavailableReason
  /** 这一轮注入的用户记忆；没有条目时省略，系统提示词保持原样 */
  memory?: PromptMemory
  /** 读附件用的存储。不传时附件只按文件名提到。 */
  files?: { get: (id: string) => Promise<StoredFile | null> }
  now?: () => number
}

export const buildContext = async (input: ContextInput): Promise<Context> => {
  const now = input.now ?? Date.now
  const sandboxMode = input.sandbox ?? 'off'
  const webEnabled = input.web !== false
  const supportsImages = input.model.input.includes('image')
  const messages: Message[] = []
  /** 这个对话之前有没有用过联网工具 */
  let usedWebToolsBefore = false
  /** 已经内联的文本字节数，整个请求共用 192 KB 的预算 */
  let inlineUsed = 0
  const fileCache = new Map<string, Promise<StoredFile | null>>()
  const readStored = (id: string): Promise<StoredFile | null> => {
    const cached = fileCache.get(id)
    if (cached !== undefined) {
      return cached
    }
    const loaded = input.files ? input.files.get(id) : Promise.resolve(null)
    fileCache.set(id, loaded)
    return loaded
  }

  // 完整模式下模型看到的图片路径必须和 syncUploads 写进工作区的路径一致。按 history、
  // 本次提问的顺序，只算存过的图片；提示模式和关沙箱时不用给模型路径。
  const imagePaths = new Map<string, string>()
  if (sandboxMode === 'full') {
    const storedImages: NamedUpload[] = []
    for (const turn of [...input.history.map((item) => item.user), input.question]) {
      for (const image of turn.images) {
        const stored = await readStored(image.fileId)
        if (stored !== null) {
          storedImages.push({ fileId: image.fileId, name: stored.name, isImage: true })
        }
      }
    }
    for (const [fileId, relative] of uploadPaths(storedImages)) {
      imagePaths.set(fileId, relative)
    }
  }

  const buildUserMessage = async (question: ChatQuestion, unanswered = false): Promise<Message> => {
    const parts: string[] = []
    if (question.text !== '') {
      parts.push(question.text)
    }
    const images: (TextContent | ImageContent)[] = []
    let inlined = false

    for (const file of question.files) {
      const stored = await readStored(file.fileId)
      const name = file.name || stored?.name || file.fileId
      if (stored === null) {
        // 没存到服务器上的附件（例如从归档导入的）不在 uploads/ 里，让模型去沙箱也找不到。
        parts.push(
          `附件 ${name} 的内容不可用（没有上传到服务器）；需要它的内容时，请让用户重新上传。`
        )
      } else if (
        isInlineText(stored.data) &&
        inlineUsed + stored.data.length <= MAX_INLINE_TOTAL_BYTES
      ) {
        parts.push(inlineWrapper(name, stored.data.toString('utf8')))
        inlineUsed += stored.data.length
        inlined = true
      } else {
        parts.push(fileNotice(name, sandboxMode))
      }
    }
    if (inlined) {
      parts.push(INLINE_FILE_NOTE)
    }

    for (const image of question.images) {
      const stored = await readStored(image.fileId)
      if (supportsImages && stored !== null) {
        // 完整模式下每张图片前面写明它在 uploads/ 里的路径：图片已经内联，
        // 模型要把它交给代码处理时不用再问用户要文件。提示模式没有沙箱，不加这句。
        if (sandboxMode === 'full') {
          const relative = imagePaths.get(image.fileId)
          if (relative !== undefined) {
            images.push({
              type: 'text',
              text: `图片 ${stored.name}：uploads/${relative}（只读）。这张图已经加载进你的上下文，回答图片内容时直接看图，不要用工具去读取或检查它；只有需要用代码处理这张图时才读取这个文件。`,
            })
          }
        }
        images.push({
          type: 'image',
          data: stored.data.toString('base64'),
          mimeType: stored.type || image.mimeType,
        })
      } else if (supportsImages) {
        // 服务器上没有这张图片，upload 目录里也没有它，不能写路径
        parts.push(`图片 ${image.fileId}`)
      } else {
        // 照 dsh 的写法，不支持图片的模型得到一句占位说明
        parts.push(
          `[image omitted because this model accepts text only; attachment ${image.fileId}]`
        )
      }
    }

    let text = parts.filter((part) => part !== '').join('\n\n')
    if (unanswered) {
      text = text === '' ? UNANSWERED_NOTE : `${text}\n\n${UNANSWERED_NOTE}`
    }
    if (images.length === 0) {
      return { role: 'user', content: text, timestamp: now() }
    }
    const content: (TextContent | ImageContent)[] = []
    if (text !== '') {
      content.push({ type: 'text', text })
    }
    content.push(...images)
    return { role: 'user', content, timestamp: now() }
  }

  for (const turn of input.history) {
    const assistant = turn.assistant
    const hasAttachments = turn.user.files.length > 0 || turn.user.images.length > 0
    if (assistant === null && turn.user.text.trim() === '' && !hasAttachments) {
      continue
    }
    messages.push(await buildUserMessage(turn.user, assistant === null))
    if (assistant === null) {
      continue
    }
    // 工具块只在对应的工具家族这一轮启用时回放：联网开着才能回放联网工具，
    // 沙箱是完整模式才能回放沙箱工具。否则只留正文。模型看到工具调用的样例、
    // 请求里却没有声明工具，就会照着格式把调用写成正文。
    const replay = assistant.replay
    const families =
      replay === null ? { web: false, sandbox: false, memory: false } : replayToolFamilies(replay)
    usedWebToolsBefore ||= families.web
    const webOk = !families.web || webEnabled
    const sandboxOk = !families.sandbox || sandboxMode === 'full'
    // 记忆关着时不回放历史检索工具，和没有这组工具时一样只用正文重建
    const memoryOk = !families.memory || input.memory?.enabled === true
    if (replay !== null && webOk && sandboxOk && memoryOk) {
      for (const item of replay) {
        messages.push(item as unknown as Message)
      }
    } else if (assistant.text !== '') {
      const rebuilt: AssistantMessage = {
        role: 'assistant',
        content: [{ type: 'text', text: assistant.text }],
        api: input.model.api,
        provider: input.model.provider,
        model: input.model.id,
        usage: emptyUsage(),
        stopReason: 'stop',
        timestamp: now(),
      }
      messages.push(rebuilt)
    }
  }
  messages.push(await buildUserMessage(input.question))
  return {
    systemPrompt: buildSystemPrompt(
      input.model.name,
      input.providerName ?? input.model.provider,
      input.reminder,
      input.web,
      usedWebToolsBefore,
      sandboxMode,
      input.sandboxUnavailable,
      input.memory
    ),
    messages,
  }
}
