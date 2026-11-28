import type { Config } from '../config.ts'
import { createAnthropicSearch } from './anthropic.ts'
import { createDeepSeekSearch } from './deepseek.ts'
import { createLocalFetch } from './local.ts'
import type { FetchProvider, SearchAdapter, SearchProvider } from './types.ts'

/** 按配置组合搜索和读网页；两边可以来自不同的后端。 */

export const createSearchAdapter = (config: Config): SearchAdapter => {
  const search = config.search
  if (!search || search.apiKey === undefined) {
    throw new Error('没有配置搜索密钥，联网不可用')
  }

  const searchProvider: SearchProvider =
    search.provider === 'anthropic'
      ? createAnthropicSearch({
          apiKey: search.apiKey,
          baseUrl: search.anthropic.baseUrl,
          model: search.anthropic.model,
          maxUses: search.anthropic.maxUses,
        })
      : createDeepSeekSearch({ apiKey: search.apiKey })

  let fetchProvider: FetchProvider
  if (config.fetch.provider === 'local') {
    fetchProvider = createLocalFetch()
  } else {
    if (config.fetch.apiKey === undefined) {
      throw new Error('读网页后端是 deepseek，但没有可用的密钥')
    }
    fetchProvider = createDeepSeekSearch({ apiKey: config.fetch.apiKey })
  }

  // 只取用到的能力，两个后端各管一件事
  const { search: runSearch } = searchProvider
  const { fetch: runFetch } = fetchProvider
  return { search: runSearch, fetch: runFetch }
}
