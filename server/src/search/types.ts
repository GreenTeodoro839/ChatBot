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

/** 搜索服务返回非 2xx。401、402 是密钥层面的问题，循环会直接结束这一轮。 */
export class SearchRequestError extends Error {
  override name = 'SearchRequestError'
  status: number

  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

/** 去掉 #fragment。搜索结果的网址普遍带 #1、#2，同一页面会重复出现。 */
export const normalizeUrl = (value: string): string => {
  const url = new URL(value)
  url.hash = ''
  return url.toString()
}
