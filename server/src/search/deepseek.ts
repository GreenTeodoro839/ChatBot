import { isRecord } from '../values.ts'
import {
  normalizeUrl,
  SearchRequestError,
  SearchTimeoutError,
  type FetchedPageContent,
  type RequestOptions,
  type SearchAdapter,
  type SearchItem,
  type SearchOptions,
} from './types.ts'

/** DeepSeek 官方搜索接口。用 node 自带的 fetch，不引依赖。 */

export const DEFAULT_SEARCH_TIMEOUT_MS = 60_000
export const DEFAULT_SEARCH_COUNT = 10
const MAX_SEARCH_COUNT = 50
const MAX_QUERY_LENGTH = 128

export type DeepSeekSearchOptions = {
  apiKey: string
  /** 默认 https://api.deepseek.com，测试里指向本地假服务 */
  baseUrl?: string
  timeoutMs?: number
  fetch?: typeof globalThis.fetch
}

/** 服务返回了非 2xx，带上状态码，读网页的 403、404 据此给出更具体的说明。 */
const statusLabel = (status: number): string => {
  if (status === 400) {
    return '请求不合法'
  }
  if (status === 401) {
    return '密钥无效'
  }
  if (status === 402) {
    return '余额不足'
  }
  if (status === 403 || status === 404) {
    return '读不到'
  }
  if (status === 429) {
    return '限流'
  }
  if (status >= 500) {
    return '服务端错误'
  }
  return '请求失败'
}

const secondsOf = (ms: number): string => {
  const seconds = ms / 1000
  return Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1)
}

const truncate = (text: string, max: number): string =>
  text.length > max ? text.slice(0, max) : text

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** 只认 http 和 https 的网址，其余丢弃。 */
export const isHttpUrl = (value: string): boolean => {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '')

const nullableTextOf = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null

const errorDetail = async (response: Response): Promise<string> => {
  let raw = ''
  try {
    raw = await response.text()
  } catch {
    return ''
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === 'string') {
      // 末尾的 (request_id: ...) 对模型和用户都没有用
      return parsed.error.message.replace(/\s*\(request_id:[^)]*\)\s*$/, '')
    }
  } catch {
    // 不是 JSON，按纯文本处理
  }
  return truncate(raw.trim(), 200)
}

const parseSearchResults = (value: unknown): SearchItem[] => {
  if (!isRecord(value) || !Array.isArray(value.results)) {
    throw new Error('搜索服务的响应格式不对')
  }
  const items: SearchItem[] = []
  const seen = new Set<string>()
  for (const raw of value.results) {
    if (!isRecord(raw)) {
      continue
    }
    const rawUrl = textOf(raw.url)
    if (!isHttpUrl(rawUrl)) {
      continue
    }
    // 去掉 #fragment 之后重复的网址只保留第一条
    const url = normalizeUrl(rawUrl)
    if (seen.has(url)) {
      continue
    }
    seen.add(url)
    items.push({
      url,
      title: textOf(raw.title),
      snippet: textOf(raw.snippet),
      summary: nullableTextOf(raw.summary),
      siteName: nullableTextOf(raw.site_name),
      siteIcon: nullableTextOf(raw.site_icon),
      publishedAt: nullableTextOf(raw.date),
    })
  }
  return items
}

const parseFetchedPage = (value: unknown): FetchedPageContent => {
  if (!isRecord(value) || typeof value.content !== 'string') {
    throw new Error('读取网页的响应格式不对')
  }
  return { title: textOf(value.title), content: value.content }
}

export const createDeepSeekSearch = (options: DeepSeekSearchOptions): SearchAdapter => {
  const baseUrl = (options.baseUrl ?? 'https://api.deepseek.com').replace(/\/+$/, '')
  const timeoutMs = options.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS
  const fetchImpl = options.fetch ?? globalThis.fetch

  const post = async (
    path: string,
    body: unknown,
    label: string,
    signal: AbortSignal | undefined
  ): Promise<unknown> => {
    const timeout = AbortSignal.timeout(timeoutMs)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    const timeoutError = (): SearchTimeoutError =>
      new SearchTimeoutError(`${label}超时：${secondsOf(timeoutMs)} 秒内没有响应`)
    let response: Response
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${options.apiKey}`,
        },
        body: JSON.stringify(body),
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
      throw new Error(`无法连接${label}（${reasonOf(error)}）`)
    }
    if (!response.ok) {
      // 401、402 的说明里带着打码的密钥，不往外传，状态码的说明已经够用
      const detail =
        response.status === 401 || response.status === 402 ? '' : await errorDetail(response)
      const suffix = detail === '' ? '' : `：${detail}`
      throw new SearchRequestError(
        `${label}返回 ${response.status}（${statusLabel(response.status)}）${suffix}`,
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
      throw new Error(`${label}返回的不是合法 JSON`)
    }
  }

  return {
    search: async (query, searchOptions: SearchOptions = {}) => {
      const length = [...query].length
      if (length === 0 || length > MAX_QUERY_LENGTH) {
        throw new Error(`搜索关键词长度必须在 1 到 ${MAX_QUERY_LENGTH} 个字符之间`)
      }
      const count = Math.min(
        MAX_SEARCH_COUNT,
        Math.max(1, Math.floor(searchOptions.count ?? DEFAULT_SEARCH_COUNT))
      )
      const value = await post(
        '/v1/tools/search',
        { query, count },
        '搜索服务',
        searchOptions.signal
      )
      return parseSearchResults(value)
    },

    fetch: async (url: string, fetchOptions: RequestOptions = {}) => {
      if (!isHttpUrl(url)) {
        throw new Error('只支持 http 和 https 的网址')
      }
      try {
        const value = await post('/v1/tools/fetch', { url }, '读取网页', fetchOptions.signal)
        return parseFetchedPage(value)
      } catch (error) {
        // 403 和 404 不区分：对用户都是读不到正文，但仍保留状态码
        if (error instanceof SearchRequestError && (error.status === 403 || error.status === 404)) {
          throw new SearchRequestError('读不到这个网页的正文', error.status)
        }
        throw error
      }
    },
  }
}
