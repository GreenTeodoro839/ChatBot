import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { getVisibleMessages, type Session } from '../../../shared/session.ts'
import { isRecord } from '../values.ts'

/**
 * 历史会话的全文索引，存在 <用户目录>/chat.db 的派生表 chats_fts 里。
 *
 * 不引向量库和分词库：写入时把正文切成 ASCII 词元和 CJK 2-gram，用空格分开后交给
 * FTS5 的 unicode61；检索时对查询做同样的切词，去重、去掉常见的停用双字词，拼成
 * 带引号的 OR 查询。chats_fts 只存派生数据，随时可以从 sessions 重建。
 *
 * 只索引纯对话文本：用户提问和助手回答里的 text 块，不含思考过程、工具调用和返回、
 * 以及只用于展示的服务端模板提示。会话有分支时只算当前选中的那条路径。
 */

/** 默认返回多少个会话，也是 search_chats 的默认 limit。 */
export const DEFAULT_SEARCH_LIMIT = 5
/** 一次最多返回多少个会话，也是 search_chats 的上限。 */
export const MAX_SEARCH_LIMIT = 15
/** 命中片段大约多少个字符。 */
export const SNIPPET_CHARS = 200
/** read_chat 一次最多返回多少字的正文。 */
export const READ_CHAT_MAX_CHARS = 20_000
/** 一条查询最多保留多少个词元，避免超长查询拼出过深的 OR 表达式。 */
const MAX_QUERY_TOKENS = 64

/** 一条命中会话的检索结果。 */
export type ChatSearchResult = {
  sessionId: string
  /** 会话最后更新日期，YYYY-MM-DD，按服务器本地时区 */
  date: string
  title: string
  /** 相关度，越大越相关（取 bm25 的相反数） */
  score: number
  /** 约 200 字的正文片段，尽量把命中词放在中间 */
  snippet: string
}

export type ChatTranscriptMessage = {
  role: 'user' | 'assistant'
  text: string
}

export type ReadChatOptions = {
  /** 从第几条纯文本消息开始读（0 基）；负数表示从末尾倒数（如 -6 表示最后 6 条）。默认 0。 */
  offset?: number
}

/** read_chat 读出来的纯文本会话。 */
export type ChatTranscript = {
  sessionId: string
  /** 会话最后更新日期，YYYY-MM-DD，按服务器本地时区 */
  date: string
  title: string
  messages: ChatTranscriptMessage[]
  /** 正文超过上限，本次未返回完整会话（或单条消息被截断） */
  truncated: boolean
  /** 该会话的纯文本消息总数 */
  totalMessages?: number
  /** 本次读取的 0 基起始下标 */
  offset?: number
  /** 还有后续未读消息时的下一页 offset；已读到末尾时为 null */
  nextOffset?: number | null
}

const isAsciiWordCodePoint = (code: number): boolean =>
  (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)

const isCjkCodePoint = (code: number): boolean =>
  (code >= 0x3040 && code <= 0x30ff) ||
  (code >= 0x3400 && code <= 0x4dbf) ||
  (code >= 0x4e00 && code <= 0x9fff) ||
  (code >= 0xf900 && code <= 0xfaff) ||
  (code >= 0x20000 && code <= 0x2ebef)

/**
 * 切出可以写进 FTS5 的词元：连续的 ASCII 字母数字合成一个词（转小写），
 * 连续的 CJK 字符按 2-gram 重叠切分，单独一个 CJK 字符就保留它自己。
 * 标点、空白和其他文字只起分隔作用。
 */
export const segmentForFts = (text: string): string[] => {
  const tokens: string[] = []
  let ascii = ''
  let cjk: string[] = []

  const flushAscii = (): void => {
    if (ascii !== '') {
      tokens.push(ascii.toLowerCase())
      ascii = ''
    }
  }

  const flushCjk = (): void => {
    if (cjk.length === 1) {
      tokens.push(cjk[0])
    } else {
      for (let index = 0; index + 1 < cjk.length; index += 1) {
        tokens.push(cjk[index] + cjk[index + 1])
      }
    }
    cjk = []
  }

  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    if (isAsciiWordCodePoint(code)) {
      flushCjk()
      ascii += character
    } else if (isCjkCodePoint(code)) {
      flushAscii()
      cjk.push(character)
    } else {
      flushAscii()
      flushCjk()
    }
  }
  flushAscii()
  flushCjk()
  return tokens
}

/**
 * 查询里常见的双字虚词。它们切出来只会扩大召回、带进噪音，检索前丢掉；
 * 如果整条查询都是这类词，就不过滤，免得什么都搜不到。
 */
const QUERY_STOP_WORDS: ReadonlySet<string> = new Set(
  `我们 你们 他们 她们 它们 咱们 什么 怎么 怎样 这个 那个 这些 那些 这样 那样
  这里 那里 哪里 哪个 哪些 一个 一些 一下 一种 一直 一起 已经 还有 就是 也是
  都是 但是 可是 不过 因为 所以 如果 虽然 然后 而且 或者 以及 现在 当时 之前
  之后 以后 以前 今天 昨天 明天 最近 上次 下次 时候 知道 觉得 认为 可能 应该
  需要 可以 能够 没有 不是 不能 不会 不要 不用 还是 其实 当然 也许 大概 比较
  非常 真的 有点 一点 多少 几个 是否 请问 谢谢 你好 好的 对吧 帮我 帮忙
  告诉 关于 对于 通过 根据 由于 因此 接着 首先 其次 最后 总之 另外 此外
  比如 例如 等等 之类 的话`.split(/\s+/)
)

/** 拼出安全的 FTS5 MATCH 查询；没有可用的词元时返回 null。 */
export const buildFtsMatchQuery = (query: string): string | null => {
  const tokens = [...new Set(segmentForFts(query))]
  if (tokens.length === 0) {
    return null
  }
  const meaningful = tokens.filter((token) => !QUERY_STOP_WORDS.has(token))
  const used = (meaningful.length > 0 ? meaningful : tokens).slice(0, MAX_QUERY_TOKENS)
  return used.map((token) => `"${token.replaceAll('"', '""')}"`).join(' OR ')
}

const visibleMessages = (session: unknown): Record<string, unknown>[] => {
  if (!isRecord(session) || !Array.isArray(session.messages)) {
    return []
  }
  const messages = session.messages.filter(isRecord)
  const value = { ...session, messages } as unknown as Session
  return getVisibleMessages(value).filter(isRecord)
}

/** 一条消息里的纯对话文本；没有可读文本时返回 null。 */
const messageText = (message: Record<string, unknown>): ChatTranscriptMessage | null => {
  if (message.role === 'user') {
    const text = typeof message.content === 'string' ? message.content.trim() : ''
    return text === '' ? null : { role: 'user', text }
  }
  if (message.role !== 'assistant' || !Array.isArray(message.blocks)) {
    return null
  }
  const parts: string[] = []
  for (const block of message.blocks) {
    if (!isRecord(block) || block.type !== 'text' || block.isTemplate === true) {
      continue
    }
    if (typeof block.text === 'string' && block.text.trim() !== '') {
      parts.push(block.text.trim())
    }
  }
  return parts.length === 0 ? null : { role: 'assistant', text: parts.join('\n') }
}

/** 当前选中分支上的纯对话消息，思考、工具和模板提示都不在里面。 */
export const extractChatMessages = (session: unknown): ChatTranscriptMessage[] => {
  const messages: ChatTranscriptMessage[] = []
  for (const message of visibleMessages(session)) {
    const text = messageText(message)
    if (text !== null) {
      messages.push(text)
    }
  }
  return messages
}

/** 会话的纯对话正文，写进 FTS 的就是它。 */
export const sessionPlainText = (session: unknown): string =>
  extractChatMessages(session)
    .map((message) => message.text)
    .join('\n\n')

const pad = (value: number, length = 2): string => String(value).padStart(length, '0')

/** 会话日期按服务器本地时区算，和前端显示保持一致。 */
export const formatChatDate = (timestamp: number): string => {
  const date = new Date(timestamp)
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

const stringColumn = (row: Record<string, SQLOutputValue>, name: string): string => {
  const value = row[name]
  if (typeof value !== 'string') {
    throw new Error(`数据库列 ${name} 不是字符串`)
  }
  return value
}

const numberColumn = (row: Record<string, SQLOutputValue>, name: string): number => {
  const value = row[name]
  if (typeof value !== 'number') {
    throw new Error(`数据库列 ${name} 不是数字`)
  }
  return value
}

const CHATS_FTS_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS chats_fts USING fts5(
  session_id UNINDEXED,
  updated_at UNINDEXED,
  title,
  body,
  tokenize='unicode61'
);
`

/** 建派生表。老库和新库都要在打开时调用一次。 */
export const ensureChatsFts = (db: DatabaseSync): void => {
  db.exec(CHATS_FTS_SQL)
}

/**
 * 会话的派生索引形状。sessions.ts 存进去的会话一定满足；rename 这类
 * 拿到历史数据的地方如果形状不对，就跳过索引，不让它影响主流程。
 */
const indexable = (value: unknown): { id: string; title: string; updatedAt: number } | null => {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    value.id === '' ||
    typeof value.title !== 'string' ||
    typeof value.updatedAt !== 'number' ||
    !Number.isFinite(value.updatedAt)
  ) {
    return null
  }
  return { id: value.id, title: value.title, updatedAt: value.updatedAt }
}

/** 重写一条会话的索引；形状不合法时返回 false，什么也不做。 */
export const indexChat = (db: DatabaseSync, value: unknown): boolean => {
  const session = indexable(value)
  if (session === null) {
    return false
  }
  const title = segmentForFts(session.title).join(' ')
  const body = segmentForFts(sessionPlainText(value)).join(' ')
  db.prepare('DELETE FROM chats_fts WHERE session_id = ?').run(session.id)
  db.prepare('INSERT INTO chats_fts (session_id, updated_at, title, body) VALUES (?, ?, ?, ?)').run(
    session.id,
    session.updatedAt,
    title,
    body
  )
  return true
}

/** 删除一条会话的索引。 */
export const deleteChatIndex = (db: DatabaseSync, sessionId: string): void => {
  db.prepare('DELETE FROM chats_fts WHERE session_id = ?').run(sessionId)
}

/** 只改标题的索引，正文不动。 */
export const updateChatTitle = (db: DatabaseSync, sessionId: string, title: string): void => {
  db.prepare('UPDATE chats_fts SET title = ? WHERE session_id = ?').run(
    segmentForFts(title).join(' '),
    sessionId
  )
}

/** 清空全部索引。 */
export const clearChats = (db: DatabaseSync): void => {
  db.exec('DELETE FROM chats_fts')
}

/**
 * 老库升级：sessions 里有会话但 chats_fts 还是空的时候补建一次。
 * 调用方负责把它放进事务里；返回补了多少条。
 */
export const backfillChatsFtsIfEmpty = (db: DatabaseSync): number => {
  const indexedRow = db.prepare('SELECT count(*) AS count FROM chats_fts').get()
  if (indexedRow === undefined || numberColumn(indexedRow, 'count') > 0) {
    return 0
  }
  const rows = db.prepare('SELECT id, title, updated_at, data FROM sessions').all()
  let count = 0
  for (const row of rows) {
    const stored = JSON.parse(stringColumn(row, 'data')) as unknown
    // 以表里的摘要列为准，消息和分支从 JSON 里取
    const value = isRecord(stored)
      ? {
          ...stored,
          id: stringColumn(row, 'id'),
          title: stringColumn(row, 'title'),
          updatedAt: numberColumn(row, 'updated_at'),
        }
      : stored
    if (indexChat(db, value)) {
      count += 1
    }
  }
  return count
}

/**
 * bm25 的权重按表里的列顺序给，UNINDEXED 的 session_id、updated_at 也各占一个参数，
 * 所以标题的 3 倍权重写在第三位、正文的 1 倍写在第四位。
 */
const BM25_SCORE = 'bm25(chats_fts, 0.0, 0.0, 3.0, 1.0)'

const normalizeLimit = (limit: number | undefined): number => {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_SEARCH_LIMIT
  }
  return Math.min(Math.max(Math.trunc(limit), 1), MAX_SEARCH_LIMIT)
}

/** 把正文压成一行，取约 200 字的窗口，尽量让命中词落在中间。 */
const buildSnippet = (body: string, query: string): string => {
  const text = body.replace(/\s+/g, ' ').trim()
  if (text === '') {
    return ''
  }
  const characters = [...text]
  if (characters.length <= SNIPPET_CHARS) {
    return text
  }
  const lower = text.toLowerCase()
  let hit = -1
  let hitLength = 0
  for (const token of new Set(segmentForFts(query))) {
    const index = lower.indexOf(token)
    if (index !== -1 && (hit === -1 || index < hit)) {
      hit = index
      hitLength = token.length
    }
  }
  if (hit === -1) {
    return `${characters.slice(0, SNIPPET_CHARS).join('')}…`
  }
  const hitIndex = [...text.slice(0, hit)].length
  const hitChars = [...text.slice(hit, hit + hitLength)].length
  const start = Math.max(
    0,
    Math.min(
      characters.length - SNIPPET_CHARS,
      hitIndex - Math.floor((SNIPPET_CHARS - hitChars) / 2)
    )
  )
  const end = Math.min(characters.length, start + SNIPPET_CHARS)
  return `${start > 0 ? '…' : ''}${characters.slice(start, end).join('')}${
    end < characters.length ? '…' : ''
  }`
}

export type ChatSearchOptions = {
  /** 排除正在进行的当前会话，避免搜到用户刚发出的这条提问 */
  excludeSessionId?: string
}

/**
 * 按关键词检索历史会话。相关度用 bm25（标题 3 倍权重），同分时更新时间晚的在前。
 * 片段从原始正文里取，不用 FTS 里切好的词元，读起来才是正常中文。
 */
export const searchChats = (
  db: DatabaseSync,
  query: string,
  limit?: number,
  options?: ChatSearchOptions
): ChatSearchResult[] => {
  const match = buildFtsMatchQuery(query)
  if (match === null) {
    return []
  }
  const excluded = options?.excludeSessionId
  const normalizedLimit = normalizeLimit(limit)
  const rows =
    excluded !== undefined && excluded !== ''
      ? db
          .prepare(
            `SELECT session_id, -${BM25_SCORE} AS score
             FROM chats_fts
             WHERE chats_fts MATCH ? AND session_id != ?
             ORDER BY ${BM25_SCORE}, updated_at DESC
             LIMIT ?`
          )
          .all(match, excluded, normalizedLimit)
      : db
          .prepare(
            `SELECT session_id, -${BM25_SCORE} AS score
             FROM chats_fts
             WHERE chats_fts MATCH ?
             ORDER BY ${BM25_SCORE}, updated_at DESC
             LIMIT ?`
          )
          .all(match, normalizedLimit)
  const sessionStatement = db.prepare('SELECT title, updated_at, data FROM sessions WHERE id = ?')
  const results: ChatSearchResult[] = []
  for (const row of rows) {
    const sessionId = stringColumn(row, 'session_id')
    const sessionRow = sessionStatement.get(sessionId)
    if (sessionRow === undefined) {
      continue
    }
    const session = JSON.parse(stringColumn(sessionRow, 'data')) as unknown
    results.push({
      sessionId,
      date: formatChatDate(numberColumn(sessionRow, 'updated_at')),
      title: stringColumn(sessionRow, 'title'),
      score: numberColumn(row, 'score'),
      snippet: buildSnippet(sessionPlainText(session), query),
    })
  }
  return results
}

const resolveOffset = (offset: number | undefined, total: number): number => {
  if (offset === undefined || !Number.isFinite(offset)) {
    return 0
  }
  const integer = Math.trunc(offset)
  if (integer < 0) {
    return Math.max(0, total + integer)
  }
  return Math.min(integer, total)
}

/**
 * 读取指定会话的纯文本正文；不存在时返回 null。
 * 超长时按消息边界安全截断，支持通过 offset 翻页或传负数直接看末尾。
 */
export const readChat = (
  db: DatabaseSync,
  sessionId: string,
  options?: ReadChatOptions
): ChatTranscript | null => {
  const row = db.prepare('SELECT title, updated_at, data FROM sessions WHERE id = ?').get(sessionId)
  if (row === undefined) {
    return null
  }
  const session = JSON.parse(stringColumn(row, 'data')) as unknown
  const allMessages = extractChatMessages(session)
  const totalMessages = allMessages.length
  const start = resolveOffset(options?.offset, totalMessages)
  const messages: ChatTranscriptMessage[] = []
  let remaining = READ_CHAT_MAX_CHARS
  let truncated = false
  let consumed = 0

  for (let index = start; index < totalMessages; index += 1) {
    const message = allMessages[index]
    const characters = [...message.text]
    if (characters.length > remaining) {
      if (messages.length === 0) {
        // 本页第一条消息就超出上限：截断这一条以保证推进，不返回空页
        messages.push({ role: message.role, text: characters.slice(0, remaining).join('') })
        consumed += 1
      }
      truncated = true
      break
    }
    messages.push(message)
    consumed += 1
    remaining -= characters.length
  }

  const end = start + consumed
  const nextOffset = end < totalMessages ? end : null
  if (nextOffset !== null) {
    truncated = true
  }

  return {
    sessionId,
    date: formatChatDate(numberColumn(row, 'updated_at')),
    title: stringColumn(row, 'title'),
    messages,
    truncated,
    totalMessages,
    offset: start,
    nextOffset,
  }
}
