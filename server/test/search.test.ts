import { strict as assert } from 'node:assert'
import { after, before, test } from 'node:test'
import { createDeepSeekSearch } from '../src/search/deepseek.ts'
import {
  isHttpUrl,
  normalizeUrl,
  SearchRequestError,
  SearchTimeoutError,
} from '../src/search/types.ts'
import { startFakeUpstream, type FakeUpstream } from './fake-upstream.ts'

/** 搜索适配器：用本地假服务模拟 DeepSeek 的搜索和读网页接口。 */

let upstream: FakeUpstream
let search: ReturnType<typeof createDeepSeekSearch>

const json = (value: unknown): string => JSON.stringify(value)

before(async () => {
  upstream = await startFakeUpstream(async ({ request, res }) => {
    const query = typeof request.body.query === 'string' ? request.body.query : ''
    const url = typeof request.body.url === 'string' ? request.body.url : ''
    if (request.path === '/v1/tools/search') {
      if (query === 'empty') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(json({ results: [] }))
        return
      }
      if (query === 'badbody') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(json({ nope: true }))
        return
      }
      if (query === 'badquery') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(
          json({
            error: {
              message: "'query' must be at most 128 characters (request_id: abc-123)",
              type: 'invalid_request_error',
            },
          })
        )
        return
      }
      if (query === 'fail') {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(
          json({
            error: { message: 'Your api key: ****-xyz is invalid', type: 'auth', code: '401' },
          })
        )
        return
      }
      if (query === 'quota') {
        res.writeHead(402, { 'content-type': 'application/json' })
        res.end(json({ error: { message: 'insufficient balance (request_id: q-1)' } }))
        return
      }
      if (query === 'slow') {
        await new Promise((resolve) => setTimeout(resolve, 300))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(json({ results: [] }))
        return
      }
      if (query === 'slowbody') {
        // 响应头立刻发出去，正文拖到超时之后
        res.writeHead(200, { 'content-type': 'application/json' })
        res.flushHeaders()
        await new Promise((resolve) => setTimeout(resolve, 300))
        res.end(json({ results: [] }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        json({
          results: [
            {
              title: '第一条',
              url: 'https://example.com/a#1',
              snippet: '摘要一',
              summary: '详细摘要一',
              site_name: 'Example',
              site_icon: 'https://example.com/icon.png',
              date: '2026-11-01',
              rerank_score: 0.9,
              authority: 1,
              content: '正文一',
            },
            {
              title: '同一个页面',
              url: 'https://example.com/a#2',
              snippet: '重复',
              summary: null,
            },
            {
              title: '第二条',
              url: 'http://example.org/b',
              snippet: '',
              summary: null,
              site_name: null,
              site_icon: null,
              date: null,
            },
            { title: '不是网页', url: 'ftp://example.com/file', snippet: '', summary: null },
            { title: '假网址', url: 'javascript:alert(1)', snippet: '', summary: null },
            { title: '没有网址', snippet: '', summary: null },
          ],
        })
      )
      return
    }
    if (request.path === '/v1/tools/fetch') {
      if (url === 'https://example.com/blocked') {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(json({ error: { message: 'blocked' } }))
        return
      }
      if (url === 'https://example.com/missing') {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(json({ error: { message: 'not found' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(json({ title: '读到的标题', content: '# 正文\n\n内容' }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(json({ error: { message: 'unknown path' } }))
  })
  search = createDeepSeekSearch({
    apiKey: 'search-test-key',
    baseUrl: upstream.url,
    timeoutMs: 1000,
  })
})

after(async () => {
  await upstream.close()
})

test('搜索：请求头和请求体正确，网址去掉片段并去重', async () => {
  const results = await search.search('最新消息', { count: 5 })
  const request = upstream.requests.filter((item) => item.path === '/v1/tools/search').at(-1)
  assert.ok(request)
  assert.equal(request.headers.authorization, 'Bearer search-test-key')
  assert.equal(request.headers['content-type'], 'application/json')
  assert.deepEqual(request.body, { query: '最新消息', count: 5 })

  // 只保留 http 和 https；#1、#2 去掉后重复的只留第一条
  assert.equal(results.length, 2)
  assert.deepEqual(results[0], {
    url: 'https://example.com/a',
    title: '第一条',
    snippet: '摘要一',
    summary: '详细摘要一',
    siteName: 'Example',
    siteIcon: 'https://example.com/icon.png',
    publishedAt: '2026-11-01',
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
})

test('搜索：不传 count 时默认 10，空结果返回空数组', async () => {
  assert.deepEqual(await search.search('empty'), [])
  const request = upstream.requests.filter((item) => item.path === '/v1/tools/search').at(-1)
  assert.deepEqual(request?.body, { query: 'empty', count: 10 })
})

test('搜索：错误体里的说明会带上并去掉 request_id，错误对象带状态码', async () => {
  await assert.rejects(search.search('badquery'), (error: unknown) => {
    assert.ok(error instanceof SearchRequestError)
    assert.equal(error.status, 400)
    assert.equal(
      error.message,
      "搜索服务返回 400（请求不合法）：'query' must be at most 128 characters"
    )
    return true
  })
})

test('搜索：401、402 的说明里带着打码的密钥，不往外传', async () => {
  await assert.rejects(search.search('fail'), (error: unknown) => {
    assert.ok(error instanceof SearchRequestError)
    assert.equal(error.status, 401)
    assert.equal(error.message, '搜索服务返回 401（密钥无效）')
    return true
  })
  await assert.rejects(search.search('quota'), (error: unknown) => {
    assert.ok(error instanceof SearchRequestError)
    assert.equal(error.status, 402)
    assert.equal(error.message, '搜索服务返回 402（余额不足）')
    return true
  })
})

test('搜索：响应格式不对时报错', async () => {
  await assert.rejects(search.search('badbody'), /响应格式不对/)
})

test('搜索：超时抛 SearchTimeoutError', async () => {
  const short = createDeepSeekSearch({
    apiKey: 'search-test-key',
    baseUrl: upstream.url,
    timeoutMs: 50,
  })
  await assert.rejects(short.search('slow'), (error: unknown) => {
    assert.ok(error instanceof SearchTimeoutError)
    assert.match(error.message, /超时/)
    return true
  })
})

test('搜索：响应头到了、正文迟迟不来，也算超时', async () => {
  const short = createDeepSeekSearch({
    apiKey: 'search-test-key',
    baseUrl: upstream.url,
    timeoutMs: 50,
  })
  await assert.rejects(short.search('slowbody'), SearchTimeoutError)
})

test('搜索：网络不通时报出可读的错误', async () => {
  const broken = createDeepSeekSearch({
    apiKey: 'search-test-key',
    baseUrl: 'http://127.0.0.1:1',
    timeoutMs: 1000,
  })
  await assert.rejects(broken.search('任意'), /无法连接搜索服务/)
})

test('搜索：查询词长度不合格时不发请求', async () => {
  const before = upstream.requests.length
  await assert.rejects(search.search(''), /1 到 128/)
  await assert.rejects(search.search('x'.repeat(129)), /1 到 128/)
  assert.equal(upstream.requests.length, before)
})

test('读网页：请求体是网址，返回标题和正文', async () => {
  const page = await search.fetch('https://example.com/article')
  const request = upstream.requests.filter((item) => item.path === '/v1/tools/fetch').at(-1)
  assert.deepEqual(request?.body, { url: 'https://example.com/article' })
  assert.deepEqual(page, { title: '读到的标题', content: '# 正文\n\n内容' })
})

test('读网页：403 和 404 不区分，都算读不到正文，状态码保留', async () => {
  for (const [url, status] of [
    ['https://example.com/blocked', 403],
    ['https://example.com/missing', 404],
  ] as const) {
    await assert.rejects(search.fetch(url), (error: unknown) => {
      assert.ok(error instanceof SearchRequestError)
      assert.equal(error.status, status)
      assert.equal(error.message, '读不到这个网页的正文')
      return true
    })
  }
})

test('读网页：非 http 和 https 的网址直接拒绝', async () => {
  await assert.rejects(search.fetch('file:///etc/passwd'), /只支持 http 和 https/)
})

test('外部中止原样抛出，不算超时', async () => {
  const controller = new AbortController()
  const pending = search.search('slow', { signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, (error: unknown) => {
    assert.equal(error instanceof SearchTimeoutError, false)
    return true
  })
})

test('isHttpUrl 只认 http 和 https', () => {
  assert.equal(isHttpUrl('https://example.com'), true)
  assert.equal(isHttpUrl('http://example.com'), true)
  assert.equal(isHttpUrl('ftp://example.com'), false)
  assert.equal(isHttpUrl('javascript:alert(1)'), false)
  assert.equal(isHttpUrl('not a url'), false)
})

test('normalizeUrl 去掉 #fragment，保留查询参数', () => {
  assert.equal(normalizeUrl('https://example.com/a#1'), 'https://example.com/a')
  assert.equal(normalizeUrl('https://example.com/a?q=1#part'), 'https://example.com/a?q=1')
  assert.equal(normalizeUrl('https://example.com/a'), 'https://example.com/a')
})
