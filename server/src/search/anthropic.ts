import { isRecord } from '../values.ts'
import { errorDetail, reasonOf, secondsOf, statusLabel, USER_AGENT } from './http.ts'
import {
  isHttpUrl,
  normalizeUrl,
  SearchRequestError,
  SearchTimeoutError,
  type SearchItem,
  type SearchOptions,
  type SearchProvider,
} from './types.ts'

/**
 * Anthropic 兼容 Messages 接口里的 web_search 服务端工具。一次搜索就是一次独立的
 * Messages 请求，不经过 pi-ai：pi-ai 解析不了服务端工具的结果块，这些请求也不该
 * 进入主对话的回放。
 *
 * 请求形状照 dsh 的 packages/web/web-search-deepseek/src/provider.ts（MIT）。
 */

export const DEFAULT_ANTHROPIC_SEARCH_TIMEOUT_MS = 60_000
export const ANTHROPIC_API_VERSION = '2023-06-01'
/** dsh 的默认值；生成内容会被丢掉，4096 已经够用。 */
const MAX_TOKENS = 4096
/** pause_turn 最多续两次，照官方文档。 */
const MAX_CONTINUATIONS = 2
/** 和 DeepSeek 搜索接口的默认条数一致。 */
const MAX_RESULTS = 10
const MAX_QUERY_LENGTH = 128

export type AnthropicSearchOptions = {
  apiKey: string
  /** 默认 https://api.deepseek.com/anthropic/v1，代码在后面拼 /messages */
  baseUrl?: string
  model?: string
  /** 一次请求最多让模型搜几次，默认 1 */
  maxUses?: number
  timeoutMs?: number
  fetch?: typeof globalThis.fetch
}

type Message = {
  role: 'user' | 'assistant'
  content: unknown
}

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '')

const nullableTextOf = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null

/** 从每个 text 块的 citations 里收集 url → cited_text；同一个网址只保留第一次。 */
const citationSnippets = (blocks: readonly unknown[]): Map<string, string> => {
  const snippets = new Map<string, string>()
  for (const block of blocks) {
    if (!isRecord(block) || block.type !== 'text' || !Array.isArray(block.citations)) {
      continue
    }
    for (const cite of block.citations) {
      if (!isRecord(cite)) {
        continue
      }
      const url = textOf(cite.url)
      const text = textOf(cite.cited_text)
      if (url !== '' && text !== '' && !snippets.has(url)) {
        snippets.set(url, text)
      }
    }
  }
  return snippets
}

/** 搜索服务明确返回了错误对象（比如 max_uses_exceeded），带上 error_code。 */
const resultError = (content: unknown): Error | undefined => {
  if (Array.isArray(content)) {
    return undefined
  }
  if (isRecord(content) && content.type === 'web_search_tool_result_error') {
    const code = textOf(content.error_code) || 'unknown'
    return new Error(`搜索服务返回错误：${code}`)
  }
  return new Error('搜索服务的结果格式不对')
}

/**
 * 只认 web_search_tool_result 里的 web_search_result，模型正文不用：它会改写、
 * 编造网址。网址去掉 #fragment 后去重，只留 http 和 https，最多 10 条。
 */
const parseResults = (value: unknown, count: number): SearchItem[] => {
  if (!isRecord(value) || !Array.isArray(value.content)) {
    throw new Error('搜索服务的响应格式不对')
  }
  const blocks = value.content
  const resultBlocks = blocks.filter(
    (block) => isRecord(block) && block.type === 'web_search_tool_result'
  )
  if (resultBlocks.length === 0) {
    throw new Error('搜索服务没有返回搜索结果')
  }

  const snippets = citationSnippets(blocks)
  const items: SearchItem[] = []
  const seen = new Set<string>()
  const limit = Math.min(MAX_RESULTS, Math.max(1, Math.floor(count)))
  for (const block of resultBlocks) {
    if (!isRecord(block)) {
      continue
    }
    const error = resultError(block.content)
    if (error) {
      throw error
    }
    for (const item of block.content as unknown[]) {
      if (!isRecord(item) || item.type !== 'web_search_result') {
        continue
      }
      const rawUrl = textOf(item.url)
      if (!isHttpUrl(rawUrl)) {
        continue
      }
      const url = normalizeUrl(rawUrl)
      if (seen.has(url)) {
        continue
      }
      seen.add(url)
      const ownSnippet = textOf(item.snippet)
      // 官方 Anthropic 的结果没有 snippet，摘录在正文块的 citations 里
      const snippet =
        ownSnippet !== '' ? ownSnippet : (snippets.get(rawUrl) ?? snippets.get(url) ?? '')
      items.push({
        url,
        title: textOf(item.title),
        snippet,
        summary: null,
        siteName: nullableTextOf(item.site_name),
        siteIcon: nullableTextOf(item.site_icon),
        publishedAt: nullableTextOf(item.page_age),
      })
      if (items.length >= limit) {
        return items
      }
    }
  }
  return items
}

export const createAnthropicSearch = (options: AnthropicSearchOptions): SearchProvider => {
  const baseUrl = (options.baseUrl ?? 'https://api.deepseek.com/anthropic/v1').replace(/\/+$/, '')
  const model = options.model ?? 'deepseek-v4-flash'
  const maxUses = options.maxUses ?? 1
  const timeoutMs = options.timeoutMs ?? DEFAULT_ANTHROPIC_SEARCH_TIMEOUT_MS
  const fetchImpl = options.fetch ?? globalThis.fetch

  const post = async (messages: Message[], signal: AbortSignal | undefined): Promise<unknown> => {
    const timeout = AbortSignal.timeout(timeoutMs)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    const timeoutError = (): SearchTimeoutError =>
      new SearchTimeoutError(`搜索服务超时：${secondsOf(timeoutMs)} 秒内没有响应`)
    let response: Response
    try {
      response = await fetchImpl(`${baseUrl}/messages`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'anthropic-version': ANTHROPIC_API_VERSION,
          'user-agent': USER_AGENT,
          // DeepSeek 官方要 x-api-key，Anthropic 兼容代理可能要 Bearer，两个都发
          'x-api-key': options.apiKey,
          authorization: `Bearer ${options.apiKey}`,
        },
        body: JSON.stringify({
          model,
          max_tokens: MAX_TOKENS,
          messages,
          tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: maxUses }],
          // 辅助搜索生成的正文会丢掉，思考 token 没有消费者
          thinking: { type: 'disabled' },
        }),
        signal: combined,
      })
    } catch (error) {
      // 外部中止（用户停止）原样抛出，由调用方判断
      if (signal?.aborted) {
        throw error
      }
      if (timeout.aborted) {
        throw timeoutError()
      }
      throw new Error(`无法连接搜索服务（${reasonOf(error)}）`)
    }
    if (!response.ok) {
      // 401、402 的说明里带着打码的密钥，不往外传，状态码的说明已经够用
      const detail =
        response.status === 401 || response.status === 402 ? '' : await errorDetail(response)
      const suffix = detail === '' ? '' : `：${detail}`
      throw new SearchRequestError(
        `搜索服务返回 ${response.status}（${statusLabel(response.status)}）${suffix}`,
        response.status
      )
    }
    try {
      return (await response.json()) as unknown
    } catch (error) {
      // 拿到响应头之后超时或被中止，是在读正文的时候才报出来的
      if (signal?.aborted) {
        throw error
      }
      if (timeout.aborted) {
        throw timeoutError()
      }
      throw new Error('搜索服务返回的不是合法 JSON')
    }
  }

  return {
    search: async (query: string, searchOptions: SearchOptions = {}) => {
      const length = [...query].length
      if (length === 0 || length > MAX_QUERY_LENGTH) {
        throw new Error(`搜索关键词长度必须在 1 到 ${MAX_QUERY_LENGTH} 个字符之间`)
      }
      const count = searchOptions.count ?? MAX_RESULTS
      let messages: Message[] = [
        {
          role: 'user',
          content: [{ type: 'text', text: `Perform a web search for the query: ${query}` }],
        },
      ]
      for (let continuations = 0; ; continuations += 1) {
        const value = await post(messages, searchOptions.signal)
        const content = isRecord(value) && Array.isArray(value.content) ? value.content : undefined
        if (content === undefined) {
          throw new Error('搜索服务的响应格式不对')
        }
        const hasResults = content.some(
          (block) => isRecord(block) && block.type === 'web_search_tool_result'
        )
        if (hasResults) {
          return parseResults(value, count)
        }
        // 官方 Anthropic 的 stop_reason 可能是 pause_turn：把这次的 assistant 内容
        // 原样追加进 messages，带上同样的 tools 再请求一次
        if (
          isRecord(value) &&
          value.stop_reason === 'pause_turn' &&
          continuations < MAX_CONTINUATIONS
        ) {
          messages = [...messages, { role: 'assistant', content }]
          continue
        }
        throw new Error('搜索服务没有返回搜索结果')
      }
    },
  }
}
