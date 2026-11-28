import { strict as assert } from 'node:assert'
import { after, before, test } from 'node:test'
import { createAnthropicSearch } from '../src/search/anthropic.ts'
import { USER_AGENT } from '../src/search/http.ts'
import { SearchRequestError, SearchTimeoutError } from '../src/search/types.ts'
import { startFakeUpstream, type FakeUpstream } from './fake-upstream.ts'

/** Anthropic 兼容 Messages 接口里的服务端搜索：用本地假服务核对请求和结果映射。 */

let upstream: FakeUpstream
let search: ReturnType<typeof createAnthropicSearch>

const json = (value: unknown): string => JSON.stringify(value)

const queryOf = (body: Record<string, unknown>): string => {
  const messages = body.messages
  if (!Array.isArray(messages)) {
    return ''
  }
  const content = (messages[0] as { content?: unknown }).content
  if (!Array.isArray(content)) {
    return ''
  }
  const text = (content[0] as { text?: unknown }).text
  if (typeof text !== 'string') {
    return ''
  }
  return text.replace('Perform a web search for the query: ', '')
}

const resultBlock = (items: unknown[]): unknown => ({
  type: 'web_search_tool_result',
  tool_use_id: 'srvtoolu_1',
  content: items,
})

const result = (url: unknown, overrides: Record<string, unknown> = {}): unknown => ({
  type: 'web_search_result',
  url,
  title: '标题',
  ...overrides,
})

before(async () => {
  upstream = await startFakeUpstream(async ({ request, res }) => {
    const query = queryOf(request.body)
    if (query === 'auth') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(json({ error: { message: 'invalid key ****-abc' } }))
      return
    }
    if (query === 'quota') {
      res.writeHead(402, { 'content-type': 'application/json' })
      res.end(json({ error: { message: 'insufficient balance' } }))
      return
    }
    if (query === 'servererror') {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(json({ error: { message: 'boom (request_id: abc)' } }))
      return
    }
    if (query === 'redirect') {
      res.writeHead(302, { location: 'https://example.com/elsewhere' })
      res.end()
      return
    }
    if (query === 'slow') {
      await new Promise((resolve) => setTimeout(resolve, 300))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(json({ content: [] }))
      return
    }
    if (query === 'badjson') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('not json')
      return
    }
    if (query === 'noblocks') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(json({ content: [{ type: 'text', text: '没有搜索' }], stop_reason: 'end_turn' }))
      return
    }
    if (query === 'blockerror') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        json({
          content: [
            {
              type: 'web_search_tool_result',
              tool_use_id: 'srvtoolu_1',
              content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' },
            },
          ],
          stop_reason: 'end_turn',
        })
      )
      return
    }
    if (query === 'citations') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        json({
          content: [
            resultBlock([
              result('https://example.com/no-snippet#part'),
              result('https://example.com/own', { snippet: '自带摘要' }),
            ]),
            {
              type: 'text',
              text: '正文',
              citations: [
                {
                  type: 'web_search_result_location',
                  url: 'https://example.com/no-snippet#part',
                  cited_text: '引用摘录',
                },
                { url: 'https://example.com/own', cited_text: '不该覆盖' },
              ],
            },
          ],
          stop_reason: 'end_turn',
        })
      )
      return
    }
    if (query === 'pause') {
      const messages = request.body.messages as unknown[]
      res.writeHead(200, { 'content-type': 'application/json' })
      if (messages.length === 1) {
        res.end(
          json({
            content: [{ type: 'text', text: '正在搜索' }],
            stop_reason: 'pause_turn',
          })
        )
        return
      }
      res.end(json({ content: [resultBlock([result('https://example.com/paused')])] }))
      return
    }
    if (query === 'mapping') {
      const items = [
        result('https://example.com/a#1', {
          title: '第一条',
          snippet: '摘要一',
          site_name: '站点一',
          site_icon: 'https://example.com/icon.png',
          page_age: '2026-01-02',
          encrypted_content: 'ignored',
        }),
        result('https://example.com/a#2', { title: '同一个页面', snippet: '重复' }),
        result('http://example.org/b', { title: '第二条' }),
        result('ftp://example.com/c', { title: '不是网页' }),
        result('', { title: '没有网址' }),
        result('javascript:alert(1)', { title: '假网址' }),
      ]
      // 只留 10 条
      for (let index = 0; index < 12; index += 1) {
        items.push(result(`https://example.net/${index}`))
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(json({ content: [resultBlock(items)], stop_reason: 'end_turn' }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(json({ error: { message: 'unknown query' } }))
  })
  search = createAnthropicSearch({
    apiKey: 'anthropic-test-key',
    baseUrl: upstream.url,
    model: 'deepseek-v4-flash',
    maxUses: 2,
    timeoutMs: 1000,
  })
})

after(async () => {
  await upstream.close()
})

test('搜索：请求头和请求体正确，结果去片段、去重、只留 http(s)、最多 10 条', async () => {
  const results = await search.search('mapping')
  const request = upstream.requests.at(-1)
  assert.ok(request)
  assert.equal(request.path, '/messages')
  assert.equal(request.headers['content-type'], 'application/json')
  assert.equal(request.headers.accept, 'application/json')
  assert.equal(request.headers['anthropic-version'], '2023-06-01')
  assert.equal(request.headers['user-agent'], USER_AGENT)
  assert.equal(request.headers['x-api-key'], 'anthropic-test-key')
  assert.equal(request.headers.authorization, 'Bearer anthropic-test-key')
  assert.deepEqual(request.body, {
    model: 'deepseek-v4-flash',
    max_tokens: 4096,
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: 'Perform a web search for the query: mapping' }],
      },
    ],
    tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 2 }],
    thinking: { type: 'disabled' },
  })

  assert.equal(results.length, 10)
  assert.deepEqual(results[0], {
    url: 'https://example.com/a',
    title: '第一条',
    snippet: '摘要一',
    summary: null,
    siteName: '站点一',
    siteIcon: 'https://example.com/icon.png',
    publishedAt: '2026-01-02',
  })
  assert.deepEqual(results[1], {
    url: 'http://example.org/b',
    title: '第二条',
    snippet: '',
    summary: null,
    siteName: null,
    siteIcon: null,
    publishedAt: null,
  })
  assert.equal(
    results.some((item) => item.url.includes('#')),
    false
  )
  assert.equal(
    results.some((item) => item.url.startsWith('ftp:')),
    false
  )
  // 前三个去重后是 a、b，再加上 example.net/0..7 正好 10 条
  assert.equal(results.at(-1)?.url, 'https://example.net/7')
})

test('搜索：没有 snippet 时用正文块的 cited_text 补，自带的优先', async () => {
  const results = await search.search('citations')
  assert.equal(results.length, 2)
  assert.equal(results[0]?.url, 'https://example.com/no-snippet')
  assert.equal(results[0]?.snippet, '引用摘录')
  assert.equal(results[1]?.snippet, '自带摘要')
})

test('搜索：结果块是错误对象时报错并带上 error_code，不算致命错误', async () => {
  await assert.rejects(search.search('blockerror'), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /max_uses_exceeded/)
    assert.equal(error instanceof SearchRequestError, false)
    return true
  })
})

test('搜索：一个结果块都没有按错误处理', async () => {
  await assert.rejects(search.search('noblocks'), /没有返回搜索结果/)
})

test('搜索：pause_turn 时把 assistant 内容原样追加，带同样的 tools 再请求一次', async () => {
  const before = upstream.requests.length
  const results = await search.search('pause')
  assert.deepEqual(
    results.map((item) => item.url),
    ['https://example.com/paused']
  )
  const requests = upstream.requests.slice(before)
  assert.equal(requests.length, 2)
  const second = requests[1].body
  assert.deepEqual(second.messages, [
    {
      role: 'user',
      content: [{ type: 'text', text: 'Perform a web search for the query: pause' }],
    },
    { role: 'assistant', content: [{ type: 'text', text: '正在搜索' }] },
  ])
  assert.deepEqual(second.tools, requests[0].body.tools)
})

test('搜索：401、402 不带接口返回的说明', async () => {
  for (const [query, status, label] of [
    ['auth', 401, '密钥无效'],
    ['quota', 402, '余额不足'],
  ] as const) {
    await assert.rejects(search.search(query), (error: unknown) => {
      assert.ok(error instanceof SearchRequestError)
      assert.equal(error.status, status)
      assert.equal(error.message, `搜索服务返回 ${status}（${label}）`)
      return true
    })
  }
})

test('搜索：其他非 2xx 带上接口说明，去掉 request_id', async () => {
  await assert.rejects(search.search('servererror'), (error: unknown) => {
    assert.ok(error instanceof SearchRequestError)
    assert.equal(error.status, 500)
    assert.equal(error.message, '搜索服务返回 500（服务端错误）：boom')
    return true
  })
})

test('搜索：响应不是合法 JSON 时报错', async () => {
  await assert.rejects(search.search('badjson'), /不是合法 JSON/)
})

test('搜索：超时抛 SearchTimeoutError', async () => {
  const short = createAnthropicSearch({
    apiKey: 'anthropic-test-key',
    baseUrl: upstream.url,
    timeoutMs: 50,
  })
  await assert.rejects(short.search('slow'), SearchTimeoutError)
})

test('搜索：重定向直接失败', async () => {
  await assert.rejects(search.search('redirect'), /无法连接搜索服务/)
})

test('搜索：查询词长度不合格时不发请求', async () => {
  const before = upstream.requests.length
  await assert.rejects(search.search(''), /1 到 128/)
  await assert.rejects(search.search('x'.repeat(129)), /1 到 128/)
  assert.equal(upstream.requests.length, before)
})
