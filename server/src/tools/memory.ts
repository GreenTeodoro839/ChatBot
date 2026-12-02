import {
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT,
  type ChatSearchOptions,
  type ChatSearchResult,
  type ChatTranscript,
  type ReadChatOptions,
} from '../storage/fts.ts'
import type { ChatTool, ToolContext, ToolOutcome } from './index.ts'

/**
 * 只读的历史记忆工具：search_chats、read_chat、read_monthly_digests。
 * 工具描述照 doc/plan/26-memory-prompts.md 第 5 节，只在记忆开关打开时注册。
 *
 * 月度摘要账本由调用方通过 readMonthlyDigests 注入，这里不依赖自动记忆的存储实现，
 * 自动蒸馏和检索索引可以分开做。
 */

/** 月度摘要账本里的一条。 */
export type MonthlyDigest = {
  /** 月份，YYYY-MM */
  month: string
  /** 摘要正文，通常以 [YYYY-MM] 开头 */
  text: string
}

/** 三个工具的数据来源；接会话库时传 store.searchChats、store.readChat。 */
export type MemoryToolDeps = {
  searchChats: (query: string, limit?: number, options?: ChatSearchOptions) => ChatSearchResult[]
  readChat: (sessionId: string, options?: ReadChatOptions) => ChatTranscript | null
  /** 读取全部月度摘要；还没有摘要时返回空数组 */
  readMonthlyDigests: () => Promise<readonly MonthlyDigest[]> | readonly MonthlyDigest[]
  /** 正在进行的当前会话 id；提供时 search_chats 自动排除它，read_chat 也不重复读取它 */
  currentSessionId?: string
}

export const MEMORY_TOOL_NAMES = ['search_chats', 'read_chat', 'read_monthly_digests'] as const

const MAX_ERROR_CHARS = 300

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const truncate = (text: string, max: number): string => {
  const characters = [...text]
  return characters.length > max ? characters.slice(0, max).join('') : text
}

const failure = (tool: string, message: string, ctx: ToolContext): ToolOutcome => {
  const detail = message.trim() || '未知错误'
  const text = truncate(ctx.redact(`${tool} 失败：${detail}`), MAX_ERROR_CHARS)
  return {
    status: 'error',
    content: text,
    output: text,
    sources: null,
    pages: null,
    exitCode: null,
  }
}

const success = (content: string): ToolOutcome => ({
  status: 'done',
  content,
  output: '',
  sources: null,
  pages: null,
  exitCode: null,
})

/** limit 缺省是 5；不是 1 到 15 的整数时返回 null。 */
const parseLimit = (value: unknown): number | null => {
  if (value === undefined) {
    return DEFAULT_SEARCH_LIMIT
  }
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_SEARCH_LIMIT
  ) {
    return null
  }
  return value
}

const formatSearchResults = (results: readonly ChatSearchResult[]): string => {
  if (results.length === 0) {
    return '没有找到匹配的历史对话。可以换一个关键词再试。'
  }
  const entries = results.map((result, index) => {
    const title = result.title.trim() === '' ? '（无标题）' : result.title
    const lines = [`[${index + 1}] ${result.date} ${title}（session_id: ${result.sessionId}）`]
    if (result.snippet !== '') {
      lines.push(`    ${result.snippet}`)
    }
    return lines.join('\n')
  })
  return `找到 ${results.length} 个历史会话：\n\n${entries.join('\n\n')}`
}

/** offset 缺省为 undefined（从头开始）；传入时必须是整数（负数表示从末尾倒数）。 */
const parseOffset = (value: unknown): { ok: true; offset: number | undefined } | { ok: false } => {
  if (value === undefined) {
    return { ok: true, offset: undefined }
  }
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return { ok: false }
  }
  return { ok: true, offset: value }
}

const formatTranscript = (transcript: ChatTranscript): string => {
  const title = transcript.title.trim() === '' ? '（无标题）' : transcript.title
  const lines = [
    `会话：${title}`,
    `日期：${transcript.date}`,
    `session_id: ${transcript.sessionId}`,
  ]
  const total = transcript.totalMessages
  const start = transcript.offset ?? 0
  if (transcript.messages.length === 0) {
    if (total !== undefined && total > 0 && start >= total) {
      lines.push(
        '',
        `offset 超出范围（这个会话共 ${total} 条纯文本消息，有效范围 0 到 ${total - 1}，也可传负数如 -6 查看末尾）。`
      )
      return lines.join('\n')
    }
    lines.push('', '这个会话里没有可读的纯文本内容。')
    return lines.join('\n')
  }
  const from = start + 1
  const to = start + transcript.messages.length
  if (total !== undefined && (start > 0 || to < total)) {
    lines.push(`消息范围：第 ${from}–${to} 条（共 ${total} 条）`)
  }
  for (const message of transcript.messages) {
    lines.push('', message.role === 'user' ? '用户：' : '助手：', message.text)
  }
  if (transcript.truncated) {
    const next = transcript.nextOffset
    if (next !== undefined && next !== null && total !== undefined) {
      lines.push(
        '',
        `（会话内容过长，已截断；当前展示第 ${from}–${to} 条，共 ${total} 条。可传 offset=${next} 继续往后读，或传负数如 offset=-6 查看末尾。）`
      )
    } else {
      lines.push('', '（会话内容过长，已截断）')
    }
  }
  return lines.join('\n')
}

const formatDigests = (digests: readonly MonthlyDigest[]): string => {
  const entries: string[] = []
  for (const digest of [...digests].sort((left, right) => left.month.localeCompare(right.month))) {
    const text = digest.text.trim()
    if (text === '') {
      continue
    }
    entries.push(text.startsWith('[') ? text : `[${digest.month}] ${text}`)
  }
  if (entries.length === 0) {
    return '还没有月度摘要。'
  }
  return `历史月度摘要（共 ${entries.length} 个月）：\n\n${entries.join('\n')}`
}

export const createMemoryTools = (deps: MemoryToolDeps): ChatTool[] => {
  const searchChatsTool: ChatTool = {
    name: 'search_chats',
    description:
      '按关键词检索用户历史对话，返回匹配的会话 id、日期、标题和片段。当用户提到“之前/上次/以前”讨论过的具体细节（如硬件引脚、配置参数、某次排障或某笔账单），或需要核实某件事是否真的发生过时调用。先用 1 个包含核心关键词的简洁查询搜索，未命中再换词重试，不要一次并发多个重复查询。',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '检索关键词，尽量包含能定位到这件事的核心词',
          minLength: 1,
        },
        limit: {
          type: 'integer',
          description: `返回的会话数量，默认 ${DEFAULT_SEARCH_LIMIT}，最多 ${MAX_SEARCH_LIMIT}`,
          minimum: 1,
          maximum: MAX_SEARCH_LIMIT,
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    execute: async (call, ctx): Promise<ToolOutcome> => {
      const query = typeof call.arguments.query === 'string' ? call.arguments.query.trim() : ''
      if (query === '') {
        return failure('search_chats', 'query 必须是非空字符串', ctx)
      }
      const limit = parseLimit(call.arguments.limit)
      if (limit === null) {
        return failure('search_chats', `limit 必须是 1 到 ${MAX_SEARCH_LIMIT} 的整数`, ctx)
      }
      try {
        const searchOptions =
          deps.currentSessionId !== undefined && deps.currentSessionId !== ''
            ? { excludeSessionId: deps.currentSessionId }
            : undefined
        return success(
          ctx.redact(formatSearchResults(deps.searchChats(query, limit, searchOptions)))
        )
      } catch (error) {
        if (ctx.signal.aborted) {
          throw error
        }
        return failure('search_chats', reasonOf(error), ctx)
      }
    },
  }

  const readChatTool: ChatTool = {
    name: 'read_chat',
    description:
      '根据 search_chats 返回的 session_id 读取该历史对话的纯文本内容，用于确认具体参数、日期和上下文。长对话超过单次上限时会按消息边界截断并给出下一页 offset，可传 offset 继续翻页，或传负数（如 -6）直接查看对话末尾结论。',
    parameters: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'search_chats 返回的会话 id',
          minLength: 1,
        },
        offset: {
          type: 'integer',
          description:
            '从第几条消息开始读（0 基，默认 0）；传负数表示从末尾倒数（如 -6 表示最后 6 条）',
        },
      },
      required: ['session_id'],
      additionalProperties: false,
    },
    execute: async (call, ctx): Promise<ToolOutcome> => {
      const sessionId =
        typeof call.arguments.session_id === 'string' ? call.arguments.session_id.trim() : ''
      if (sessionId === '') {
        return failure('read_chat', 'session_id 必须是非空字符串', ctx)
      }
      const parsedOffset = parseOffset(call.arguments.offset)
      if (!parsedOffset.ok) {
        return failure('read_chat', 'offset 必须是整数', ctx)
      }
      if (deps.currentSessionId !== undefined && sessionId === deps.currentSessionId) {
        return success('这是当前正在进行的对话，内容已经在你的上下文中，不需要用 read_chat 读取。')
      }
      try {
        const transcript = deps.readChat(
          sessionId,
          parsedOffset.offset === undefined ? undefined : { offset: parsedOffset.offset }
        )
        if (transcript === null) {
          return failure('read_chat', `没有找到会话 ${sessionId}`, ctx)
        }
        return success(ctx.redact(formatTranscript(transcript)))
      } catch (error) {
        if (ctx.signal.aborted) {
          throw error
        }
        return failure('read_chat', reasonOf(error), ctx)
      }
    },
  }

  const readMonthlyDigestsTool: ChatTool = {
    name: 'read_monthly_digests',
    description:
      '读取按月整理的极简历史摘要账本（全年仅一两千字）。当用户进行跨月或全年维度的宽泛盘点（如“我之前做过哪些项目”“今年都在忙什么”）时，优先调用本工具一次了解全貌，再按需用 search_chats 查细节，避免连续发起多次搜索。',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    execute: async (_call, ctx): Promise<ToolOutcome> => {
      try {
        return success(ctx.redact(formatDigests(await deps.readMonthlyDigests())))
      } catch (error) {
        if (ctx.signal.aborted) {
          throw error
        }
        return failure('read_monthly_digests', reasonOf(error), ctx)
      }
    },
  }

  return [searchChatsTool, readChatTool, readMonthlyDigestsTool]
}
