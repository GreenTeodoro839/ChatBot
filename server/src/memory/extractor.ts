import {
  getVisibleMessages,
  type AssistantMessage,
  type Message,
  type Session,
  type UserMessage,
} from '../../../shared/session.ts'
import { formatDate } from './time.ts'
import type { SessionWatermark } from './types.ts'

/**
 * 把一份会话抽成送给蒸馏器的增量切片，见 doc/plan/25-auto-memory.md 的「内容抽取」。
 *
 * 只保留纯对话文本：思考过程、工具调用与工具结果、大附件正文全部丢掉，附件只留
 * `[附件: 文件名]` 占位。用户原话尽量完整保留；助手回复只留最后一条的摘要，截断到 180 字。
 * 旧会话续聊时只抽水位之后的增量，并附续聊锚点和续聊前最后一条用户发言作为桥接。
 */

/** 助手回复摘要最多保留多少个字符（按 Unicode 码点）。 */
export const ASSISTANT_SUMMARY_LIMIT = 180
/** 续聊桥接最多保留多少个字符。 */
export const BRIDGE_LIMIT = 120
/** 单条用户发言最多保留多少个字符（超出时保留首尾，省略中间粘贴的大段日志/正文）。 */
export const USER_MESSAGE_LIMIT = 2000
/** 单份切片的用户发言总字数上限，防止单个超长会话撑爆单批上限（12,000 字）。 */
export const SLICE_MAX_USER_CHARS = 10_000

const OMITTED_MIDDLE = '\n…（中间内容过长已省略）…\n'

export type ExtractOptions = {
  /** 上次消费到的水位；没有时按整份新会话抽。 */
  watermark?: SessionWatermark
  assistantLimit?: number
  bridgeLimit?: number
  userLimit?: number
  sliceUserLimit?: number
}

/** 一份可以直接喂给蒸馏器的会话切片。 */
export type SessionSlice = {
  sessionId: string
  title: string
  /** 切片所属日期（会话的 updatedAt，UTC 的 YYYY-MM-DD）。 */
  date: string
  /** 是不是旧会话续聊。 */
  isResumed: boolean
  /** 续聊前最后一条用户发言，截断后的一句话；不是续聊时为 null。 */
  bridgeLine: string | null
  userMessages: string[]
  /** 最后一条助手纯文本回复的摘要，截断到 assistantLimit。 */
  assistantSummary: string
  /** 消费完这份切片后该会话的新水位。 */
  watermark: SessionWatermark
  /** 会话的 updatedAt，调度器用它排序和算冷却。 */
  updatedAt: number
  /** 实际送进蒸馏器的切片字数（用户原话 + 截断后的助手摘要 + 续聊桥接句），用来算定量触发和单批上限。 */
  chars: number
}

type TextEntry = {
  /** 在可见消息路径里的下标 */
  index: number
  id: string
  role: 'user' | 'assistant'
  text: string
}

const textLength = (text: string): number => [...text].length

/** 截断到 limit 个码点，超出的部分丢掉。 */
export const truncateText = (text: string, limit: number): string => {
  const characters = [...text]
  return characters.length > limit ? characters.slice(0, limit).join('') : text
}

/**
 * 超长单条消息做首尾截断（前 60%、后 40%），既保留开头意图，也保留末尾结论或追问。
 * 总码点数严格不超过 limit。
 */
export const truncateHeadTail = (text: string, limit: number): string => {
  const characters = [...text]
  if (characters.length <= limit) {
    return text
  }
  const markerLength = textLength(OMITTED_MIDDLE)
  if (limit <= markerLength + 2) {
    return characters.slice(0, Math.max(limit, 0)).join('')
  }
  const budget = limit - markerLength
  const head = Math.ceil(budget * 0.6)
  const tail = budget - head
  return `${characters.slice(0, head).join('')}${OMITTED_MIDDLE}${characters
    .slice(characters.length - tail)
    .join('')}`
}

/**
 * 限制单条用户发言长度及整份切片的用户发言总字数。
 * 超过切片总预算时保留首条发言（开篇意图）和尽可能多的末尾发言，中间放一条省略提示。
 */
const capUserMessages = (
  messages: readonly string[],
  userLimit: number,
  sliceUserLimit: number
): string[] => {
  const capped = messages.map((text) => truncateHeadTail(text, userLimit))
  const total = capped.reduce((sum, text) => sum + textLength(text), 0)
  if (total <= sliceUserLimit) {
    return capped
  }
  if (capped.length === 1) {
    return [truncateHeadTail(capped[0], sliceUserLimit)]
  }
  const first = truncateHeadTail(capped[0], Math.min(userLimit, sliceUserLimit))
  const remaining = sliceUserLimit - textLength(first)
  const tail: string[] = []
  let tailChars = 0
  for (let index = capped.length - 1; index >= 1; index -= 1) {
    const message = capped[index]
    const skipped = index - 1
    const markerLength = skipped > 0 ? textLength(`…（中间省略 ${skipped} 条用户发言）…`) : 0
    if (tailChars + textLength(message) + markerLength > remaining) {
      break
    }
    tail.unshift(message)
    tailChars += textLength(message)
  }
  const skipped = capped.length - 1 - tail.length
  if (skipped <= 0) {
    return [first, ...tail]
  }
  const marker = `…（中间省略 ${skipped} 条用户发言）…`
  if (textLength(first) + textLength(marker) + tailChars <= sliceUserLimit) {
    return [first, marker, ...tail]
  }
  return [first, ...tail]
}

/** 把换行、制表符等非空格空白压成单个空格，保证一句话占一行。 */
const oneLine = (text: string): string => text.replace(/[^\S ]+/g, ' ').trim()

/** 用户消息：正文加上附件的占位，都已去掉首尾空白。 */
const userText = (message: UserMessage): string => {
  const parts: string[] = []
  const content = message.content.trim()
  if (content !== '') {
    parts.push(content)
  }
  for (const file of message.files) {
    const name = file.name.trim() !== '' ? file.name.trim() : file.id
    parts.push(`[附件: ${name}]`)
  }
  return parts.join('\n').trim()
}

/** 助手消息：只取正文文本块，丢掉思考块、工具块和服务端工具块。 */
const assistantText = (message: AssistantMessage): string => {
  const parts: string[] = []
  for (const block of message.blocks) {
    if (block.type !== 'text' || block.isTemplate === true) {
      continue
    }
    const text = block.text.trim()
    if (text !== '') {
      parts.push(text)
    }
  }
  return parts.join('\n').trim()
}

/** 可见路径上的纯文本消息；思考、工具和空消息都不进来。 */
const collectTextEntries = (messages: readonly Message[]): TextEntry[] => {
  const entries: TextEntry[] = []
  messages.forEach((message, index) => {
    const text = message.role === 'user' ? userText(message) : assistantText(message)
    if (text === '') {
      return
    }
    entries.push({ index, id: message.id, role: message.role, text })
  })
  return entries
}

/** 整份会话现在的水位：最后一条消息的 id、纯文本条数和 updatedAt。 */
export const sessionWatermark = (session: Session): SessionWatermark => {
  const messages = getVisibleMessages(session)
  return {
    lastMessageId: messages.at(-1)?.id ?? null,
    consumedCount: collectTextEntries(messages).length,
    updatedAt: session.updatedAt,
  }
}

/**
 * 推进一批会话的水位到当前最新位置。开关从关到开、清除记忆时用它防止追溯蒸馏。
 */
export const advanceWatermarks = (
  sessions: readonly Session[]
): Record<string, SessionWatermark> => {
  const watermarks: Record<string, SessionWatermark> = {}
  for (const session of sessions) {
    watermarks[session.id] = sessionWatermark(session)
  }
  return watermarks
}

type Range = {
  /** 新切片的第一条纯文本消息在 entries 里的下标 */
  start: number
  isResumed: boolean
  bridgeLine: string | null
}

/**
 * 按水位算出要抽的增量范围。
 * - 水位里的 lastMessageId 在路径上：取它之后的消息。
 * - 找不到（用户编辑或切换分支把那条消息换掉了）：用 consumedCount 兜底，取尾部未消费的部分。
 */
const rangeFor = (
  messages: readonly Message[],
  entries: readonly TextEntry[],
  watermark: SessionWatermark | undefined,
  bridgeLimit: number
): Range | null => {
  if (watermark === undefined) {
    return entries.length === 0 ? null : { start: 0, isResumed: false, bridgeLine: null }
  }
  const indexById = new Map(messages.map((message, index) => [message.id, index]))
  const cut = watermark.lastMessageId === null ? undefined : indexById.get(watermark.lastMessageId)
  let start: number
  let previous: TextEntry | undefined
  if (cut !== undefined) {
    // lastMessageId 之后的纯文本消息
    start = entries.findIndex((entry) => entry.index > cut)
    if (start === -1) {
      start = entries.length
    }
    // 续聊前的最后一条用户发言
    for (const entry of entries) {
      if (entry.index >= cut) {
        break
      }
      if (entry.role === 'user') {
        previous = entry
      }
    }
  } else {
    // 分支或编辑导致找不到锚点：按已消费的纯文本条数取尾部
    start = Math.min(Math.max(watermark.consumedCount, 0), entries.length)
    for (const entry of entries.slice(0, start)) {
      if (entry.role === 'user') {
        previous = entry
      }
    }
  }
  if (start >= entries.length) {
    return null
  }
  const isResumed = start > 0
  return {
    start,
    isResumed,
    bridgeLine: isResumed && previous ? truncateText(oneLine(previous.text), bridgeLimit) : null,
  }
}

/**
 * 抽一份会话的增量切片；没有新的用户发言时返回 null。
 * 注意：只要抽出了切片，水位就一定推进到会话末尾，所以同一批内容不会被重复消费。
 */
export const extractSessionSlice = (
  session: Session,
  options: ExtractOptions = {}
): SessionSlice | null => {
  const assistantLimit = options.assistantLimit ?? ASSISTANT_SUMMARY_LIMIT
  const bridgeLimit = options.bridgeLimit ?? BRIDGE_LIMIT
  const userLimit = options.userLimit ?? USER_MESSAGE_LIMIT
  const sliceUserLimit = options.sliceUserLimit ?? SLICE_MAX_USER_CHARS
  const messages = getVisibleMessages(session)
  const entries = collectTextEntries(messages)
  const range = rangeFor(messages, entries, options.watermark, bridgeLimit)
  if (range === null) {
    return null
  }
  const fresh = entries.slice(range.start)
  const rawUserMessages = fresh.filter((entry) => entry.role === 'user').map((entry) => entry.text)
  if (rawUserMessages.length === 0) {
    // 只有助手消息没有新的用户发言，不值得单独成片
    return null
  }
  const userMessages = capUserMessages(rawUserMessages, userLimit, sliceUserLimit)
  const lastAssistant = [...fresh].reverse().find((entry) => entry.role === 'assistant')
  const assistantSummary =
    lastAssistant === undefined ? '' : truncateText(lastAssistant.text, assistantLimit)
  // 按实际送给蒸馏器的内容计字数，不计入被截断或丢弃的助手长回复
  const chars =
    userMessages.reduce((sum, text) => sum + textLength(text), 0) +
    textLength(assistantSummary) +
    (range.bridgeLine === null ? 0 : textLength(range.bridgeLine))
  return {
    sessionId: session.id,
    title: session.title,
    date: formatDate(session.updatedAt),
    isResumed: range.isResumed,
    bridgeLine: range.bridgeLine,
    userMessages,
    assistantSummary,
    watermark: sessionWatermark(session),
    updatedAt: session.updatedAt,
    chars,
  }
}
