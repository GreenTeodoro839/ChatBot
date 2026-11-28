/** 联网搜索和读网页的适配器。两个能力可以来自不同的后端，组合成 SearchAdapter。 */

export type SearchItem = {
  url: string
  title: string
  snippet: string
  /** 给模型看的较长摘要，可能没有 */
  summary: string | null
  siteName: string | null
  siteIcon: string | null
  publishedAt: string | null
}

export type FetchedPageContent = {
  title: string
  content: string
}

export type RequestOptions = {
  signal?: AbortSignal
}

export type SearchOptions = RequestOptions & {
  /** 返回条数，1 到 50，默认 10 */
  count?: number
}

/** 搜索后端。 */
export type SearchProvider = {
  search: (query: string, options?: SearchOptions) => Promise<SearchItem[]>
}

/** 读网页后端，返回的正文已经转成 Markdown 或原样文本。 */
export type FetchProvider = {
  fetch: (url: string, options?: RequestOptions) => Promise<FetchedPageContent>
}

export type SearchAdapter = SearchProvider & FetchProvider

/** 超时单独成类，工具据此把 tool_end 的 status 报成 timeout。 */
export class SearchTimeoutError extends Error {
  override name = 'SearchTimeoutError'
}

/** 搜索服务返回非 2xx。401、402 是密钥层面的问题，循环会直接结束这一轮。 */
export class SearchRequestError extends Error {
  override name = 'SearchRequestError'
  status: number

  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

/** 只认 http 和 https 的网址，其余丢弃。 */
export const isHttpUrl = (value: string): boolean => {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/** 去掉 #fragment。搜索结果的网址普遍带 #1、#2，同一页面会重复出现。 */
export const normalizeUrl = (value: string): string => {
  const url = new URL(value)
  url.hash = ''
  return url.toString()
}
