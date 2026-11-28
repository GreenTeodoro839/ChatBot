import type { SearchSource } from '../../../shared/protocol.ts'
import { isHttpUrl } from '../search/deepseek.ts'
import { SearchTimeoutError, type SearchItem } from '../search/types.ts'
import type { ChatTool, ToolContext, ToolOutcome } from './index.ts'

/** 联网工具：web_search 搜索、web_fetch 读网页正文。 */

const MAX_SUMMARY_CHARS = 800
const MAX_CONTENT_BYTES = 16 * 1024
const MAX_ERROR_CHARS = 300

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const truncateCharacters = (text: string, max: number): string => {
  const characters = [...text]
  return characters.length > max ? characters.slice(0, max).join('') : text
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
  return parts.join('')
}

const failure = (
  tool: string,
  status: 'error' | 'timeout',
  message: string,
  ctx: ToolContext
): ToolOutcome => {
  const text = truncateCharacters(ctx.redact(message).trim() || '工具执行失败', MAX_ERROR_CHARS)
  return {
    status,
    content: text,
    output: text,
    sources: tool === 'web_search' ? [] : null,
    pages: tool === 'web_fetch' ? [] : null,
  }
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
        description: '搜索关键词，1 到 128 个字符',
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
        }
      }
      const text = results
        .map((item) => {
          const number = ctx.cite(item.url)
          const summary = truncateCharacters(item.summary ?? item.snippet, MAX_SUMMARY_CHARS)
          const date = item.publishedAt === null ? '' : `（${item.publishedAt}）`
          const lines = [`[${number}] ${item.title || item.url}`, `    ${item.url}`]
          if (summary !== '' || date !== '') {
            lines.push(`    ${summary}${date}`)
          }
          return lines.join('\n')
        })
        .join('\n\n')
      return { status: 'done', content: text, output: '', sources, pages: null }
    } catch (error) {
      if (ctx.signal.aborted) {
        throw error
      }
      const status = error instanceof SearchTimeoutError ? 'timeout' : 'error'
      return failure('web_search', status, reasonOf(error), ctx)
    }
  },
}

export const webFetchTool: ChatTool = {
  name: 'web_fetch',
  description: '读取一个网页的正文，返回 Markdown。需要网页详细内容时使用，网址来自搜索结果或用户提供。',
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
    const url = typeof call.arguments.url === 'string' ? call.arguments.url : ''
    if (!isHttpUrl(url)) {
      return failure('web_fetch', 'error', '只支持 http 和 https 的网址', ctx)
    }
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
      }
    } catch (error) {
      if (ctx.signal.aborted) {
        throw error
      }
      const status = error instanceof SearchTimeoutError ? 'timeout' : 'error'
      return failure('web_fetch', status, reasonOf(error), ctx)
    }
  },
}
