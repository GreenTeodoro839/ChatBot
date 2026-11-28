/** 联网搜索适配器。搜索和读网页都走同一个服务，网页正文已经转成 Markdown。 */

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

export type SearchAdapter = {
  search: (query: string, options?: SearchOptions) => Promise<SearchItem[]>
  fetch: (url: string, options?: RequestOptions) => Promise<FetchedPageContent>
}

/** 超时单独成类，工具据此把 tool_end 的 status 报成 timeout。 */
export class SearchTimeoutError extends Error {
  override name = 'SearchTimeoutError'
}
