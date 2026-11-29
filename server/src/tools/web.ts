import type { SearchSource } from '../../../shared/protocol.ts'
import {
  isHttpUrl,
  normalizeUrl,
  SearchRequestError,
  SearchTimeoutError,
  type SearchItem,
} from '../search/types.ts'
import type { ChatTool, ToolContext, ToolOutcome } from './index.ts'

/** 联网工具：web_search 搜索、web_fetch 读网页正文。 */

const MAX_SUMMARY_CHARS = 800
// DeepSeek 读网页接口返回的干净 Markdown 也经常超过 16 KB（实测 MDN 页面约 2.7 万字符），
// 本地抓取更长，所以给模型看的正文上限提到 32 KB。
const MAX_CONTENT_BYTES = 32 * 1024
const MAX_ERROR_CHARS = 300

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const truncateCharacters = (text: string, max: number): string => {
  const characters = [...text]
  return characters.length > max ? characters.slice(0, max).join('') : text
}

/** 截断时告诉模型内容没读完。 */
const truncateCharactersWithMarker = (text: string, max: number): string => {
  const characters = [...text]
  return characters.length > max ? `${characters.slice(0, max).join('')}（内容已截断）` : text
}

const truncateBytes = (text: string, maxBytes: number): string => {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text
  }
  let used = 0
  const parts: string[] = []
  for (const character of text) {
    const size = Buffer.byteLength(character, 'utf8')
    if (used + size > maxBytes) {
      break
    }
    used += size
    parts.push(character)
  }
  return `${parts.join('')}\n\n（内容已截断）`
}

/** 给模型看的日期只留年月日；接口给的是 RFC 3339，时间部分没有用。 */
const dateOf = (publishedAt: string | null): string => {
  const match = /^\d{4}-\d{2}-\d{2}/.exec(publishedAt ?? '')
  return match ? `（${match[0]}）` : ''
}

const failure = (
  tool: string,
  status: 'error' | 'timeout',
  message: string,
  ctx: ToolContext
): ToolOutcome => {
  const detail = message.trim() || '未知错误'
  const text = truncateCharacters(ctx.redact(`${tool} 失败：${detail}`), MAX_ERROR_CHARS)
  return {
    status,
    content: text,
    output: text,
    sources: tool === 'web_search' ? [] : null,
    pages: tool === 'web_fetch' ? [] : null,
    exitCode: null,
  }
}

/** 密钥无效或余额不足：收尾当前工具后结束这一轮，不交给模型重试。 */
const authFailure = (tool: string, error: unknown, ctx: ToolContext): ToolOutcome | undefined => {
  if (error instanceof SearchRequestError && (error.status === 401 || error.status === 402)) {
    const outcome = failure(tool, 'error', error.message, ctx)
    return { ...outcome, fatal: { kind: 'search_unavailable', message: outcome.output } }
  }
  return undefined
}

const toSource = (item: SearchItem): SearchSource => ({
  url: item.url,
  title: item.title,
  snippet: item.snippet,
  siteName: item.siteName,
  siteIcon: item.siteIcon,
  publishedAt: item.publishedAt,
})

export const webSearchTool: ChatTool = {
  name: 'web_search',
  description: '搜索互联网，返回带编号的来源列表。需要最新信息、实时数据或不确定的事实时使用。',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: '搜索关键词，1 到 128 个字符，支持 site:、引号等搜索语法',
        minLength: 1,
        maxLength: 128,
      },
    },
    required: ['query'],
    additionalProperties: false,
  },
  execute: async (call, ctx): Promise<ToolOutcome> => {
    if (!ctx.search) {
      return failure('web_search', 'error', '这一轮没有启用联网搜索', ctx)
    }
    const query = typeof call.arguments.query === 'string' ? call.arguments.query : ''
    try {
      const results = await ctx.search.search(query, { signal: ctx.signal })
      const sources = results.map(toSource)
      if (results.length === 0) {
        return {
          status: 'done',
          content: '没有找到相关结果。',
          output: '',
          sources: [],
          pages: null,
          exitCode: null,
        }
      }
      const text = results
        .map((item) => {
          const number = ctx.cite(item.url)
          const summary = truncateCharactersWithMarker(
            item.summary ?? item.snippet,
            MAX_SUMMARY_CHARS
          )
          const date = dateOf(item.publishedAt)
          const lines = [`[${number}] ${item.title || item.url}`, `    ${item.url}`]
          if (summary !== '' || date !== '') {
            lines.push(`    ${summary}${date}`)
          }
          return lines.join('\n')
        })
        .join('\n\n')
      return { status: 'done', content: text, output: '', sources, pages: null, exitCode: null }
    } catch (error) {
      if (ctx.signal.aborted) {
        throw error
      }
      const auth = authFailure('web_search', error, ctx)
      if (auth) {
        return auth
      }
      const status = error instanceof SearchTimeoutError ? 'timeout' : 'error'
      return failure('web_search', status, reasonOf(error), ctx)
    }
  },
}

export const webFetchTool: ChatTool = {
  name: 'web_fetch',
  description:
    '读取一个网页的正文，返回 Markdown。需要网页详细内容时使用，网址来自搜索结果或用户提供。',
  parameters: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: '网页地址，只支持 http 和 https',
        minLength: 1,
      },
    },
    required: ['url'],
    additionalProperties: false,
  },
  execute: async (call, ctx): Promise<ToolOutcome> => {
    if (!ctx.search) {
      return failure('web_fetch', 'error', '这一轮没有启用联网搜索', ctx)
    }
    const requested = typeof call.arguments.url === 'string' ? call.arguments.url : ''
    if (!isHttpUrl(requested)) {
      return failure('web_fetch', 'error', '只支持 http 和 https 的网址', ctx)
    }
    // 来源按去掉 #fragment 的网址登记
    const url = normalizeUrl(requested)
    try {
      const page = await ctx.search.fetch(url, { signal: ctx.signal })
      const number = ctx.cite(url)
      const body = truncateBytes(page.content, MAX_CONTENT_BYTES)
      const heading = `[${number}] ${page.title || url}\n    ${url}`
      const content = body === '' ? heading : `${heading}\n\n${body}`
      return {
        status: 'done',
        content,
        output: '',
        sources: null,
        pages: [{ url, title: page.title }],
        exitCode: null,
      }
    } catch (error) {
      if (ctx.signal.aborted) {
        throw error
      }
      const auth = authFailure('web_fetch', error, ctx)
      if (auth) {
        return auth
      }
      const status = error instanceof SearchTimeoutError ? 'timeout' : 'error'
      return failure('web_fetch', status, reasonOf(error), ctx)
    }
  },
}
