import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { Config } from '../src/config.ts'
import { createSearchAdapter } from '../src/search/index.ts'

/** 组合函数：按配置选搜索和读网页后端，不改工具和循环。 */

type ConfigOptions = {
  search: 'deepseek' | 'anthropic' | null
  anthropicBaseUrl?: string
  fetch?: 'deepseek' | 'local'
  /** undefined 表示 fetch 自己没有密钥，靠 search 的密钥 */
  fetchKey?: string | undefined
}

const makeConfig = (options: ConfigOptions): Config => ({
  path: '/tmp/config.yaml',
  listen: { host: '127.0.0.1', port: 0 },
  dataDir: '/tmp',
  staticDir: null,
  auth: null,
  providers: [],
  search:
    options.search === null
      ? null
      : {
          provider: options.search,
          apiKey: 'search-key',
          anthropic: {
            baseUrl: options.anthropicBaseUrl ?? 'https://api.deepseek.com/anthropic/v1',
            model: 'deepseek-v4-flash',
            maxUses: 1,
          },
        },
  fetch: {
    provider: options.fetch ?? 'deepseek',
    apiKey: 'fetchKey' in options ? options.fetchKey : 'fetch-key',
  },
  sandbox: { image: 'chatbot-sandbox:local', pidsLimit: 1024, idleMs: 1_800_000 },
  limits: {},
})

type Call = { url: string; init: RequestInit | undefined }

const headerOf = (call: Call, name: string): string | undefined =>
  (call.init?.headers as Record<string, string> | undefined)?.[name]

const withFetch = async (
  handler: (url: string) => Response,
  run: (calls: Call[]) => Promise<void>
): Promise<void> => {
  const original = globalThis.fetch
  const calls: Call[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    return handler(url)
  }) as typeof globalThis.fetch
  try {
    await run(calls)
  } finally {
    globalThis.fetch = original
  }
}

const jsonResponse = (value: unknown): Response =>
  new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })

test('anthropic 搜索 + local 读网页：按配置选对后端', async () => {
  await withFetch(
    (url) => {
      if (url.endsWith('/messages')) {
        return jsonResponse({
          content: [
            {
              type: 'web_search_tool_result',
              content: [{ type: 'web_search_result', url: 'https://example.com/a#1', title: 'A' }],
            },
          ],
        })
      }
      return new Response('<title>Page</title><p>正文</p>', {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
    },
    async (calls) => {
      const adapter = createSearchAdapter(
        makeConfig({
          search: 'anthropic',
          anthropicBaseUrl: 'https://anthropic.test/v1',
          fetch: 'local',
        })
      )
      const results = await adapter.search('q')
      assert.deepEqual(
        results.map((item) => item.url),
        ['https://example.com/a']
      )
      const page = await adapter.fetch('https://example.com/page')
      assert.equal(page.title, 'Page')
      assert.match(page.content, /正文/)

      assert.equal(calls[0]?.url, 'https://anthropic.test/v1/messages')
      assert.equal(headerOf(calls[0], 'x-api-key'), 'search-key')
      // local 读网页是匿名请求
      assert.equal(calls[1]?.url, 'https://example.com/page')
      assert.equal(headerOf(calls[1], 'authorization'), undefined)
    }
  )
})

test('deepseek 搜索 + deepseek 读网页：两边各用各的密钥', async () => {
  await withFetch(
    (url) => {
      if (url.endsWith('/v1/tools/search')) {
        return jsonResponse({ results: [{ url: 'https://example.com/a', title: 'A' }] })
      }
      return jsonResponse({ title: 'T', content: 'C' })
    },
    async (calls) => {
      const adapter = createSearchAdapter(makeConfig({ search: 'deepseek', fetch: 'deepseek' }))
      await adapter.search('q')
      await adapter.fetch('https://example.com/page')

      assert.equal(calls[0]?.url, 'https://api.deepseek.com/v1/tools/search')
      assert.equal(headerOf(calls[0], 'authorization'), 'Bearer search-key')
      assert.equal(calls[1]?.url, 'https://api.deepseek.com/v1/tools/fetch')
      assert.equal(headerOf(calls[1], 'authorization'), 'Bearer fetch-key')
    }
  )
})

test('deepseek 读网页没有密钥时明确报错，没有搜索密钥时也报错', async () => {
  assert.throws(
    () =>
      createSearchAdapter(
        makeConfig({ search: 'anthropic', fetch: 'deepseek', fetchKey: undefined })
      ),
    /读网页后端是 deepseek，但没有可用的密钥/
  )
  assert.throws(
    () => createSearchAdapter(makeConfig({ search: null, fetch: 'local' })),
    /没有配置搜索密钥/
  )
})
