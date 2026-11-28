import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { ToolCall } from '@earendil-works/pi-ai'
import { createTools } from '../src/tools/index.ts'
import type { ToolContext } from '../src/tools/index.ts'
import { webFetchTool, webSearchTool } from '../src/tools/web.ts'
import { SearchTimeoutError, type SearchAdapter, type SearchItem } from '../src/search/types.ts'

/** 工具本体：结果格式、来源编号、失败时的状态。 */

const call = (name: string, args: Record<string, string>): ToolCall => ({
  type: 'toolCall',
  id: `call-${name}`,
  name,
  arguments: args,
})

const item = (overrides: Partial<SearchItem> = {}): SearchItem => ({
  url: 'https://example.com/a',
  title: '标题 A',
  snippet: '片段 A',
  summary: '摘要 A',
  siteName: 'Example',
  siteIcon: 'https://example.com/icon.png',
  publishedAt: '2026-11-01',
  ...overrides,
})

const context = (search: SearchAdapter | null): ToolContext & { numbers: Map<string, number> } => {
  const numbers = new Map<string, number>()
  let next = 1
  return {
    signal: new AbortController().signal,
    search,
    numbers,
    cite: (url) => {
      const existing = numbers.get(url)
      if (existing !== undefined) {
        return existing
      }
      const number = next
      next += 1
      numbers.set(url, number)
      return number
    },
    redact: (text) => text,
  }
}

const adapter = (overrides: Partial<SearchAdapter> = {}): SearchAdapter => ({
  search: async () => [item()],
  fetch: async () => ({ title: '页面标题', content: '正文' }),
  ...overrides,
})

test('web_search：按顺序编号，格式和字段正确', async () => {
  const ctx = context(
    adapter({
      search: async () => [
        item(),
        item({
          url: 'https://example.com/b',
          title: '标题 B',
          snippet: '片段 B',
          summary: null,
          publishedAt: null,
        }),
      ],
    })
  )
  const outcome = await webSearchTool.execute(call('web_search', { query: 'q' }), ctx, () => {})
  assert.equal(outcome.status, 'done')
  assert.equal(outcome.output, '')
  assert.equal(outcome.pages, null)
  assert.equal(
    outcome.content,
    [
      '[1] 标题 A',
      '    https://example.com/a',
      '    摘要 A（2026-11-01）',
      '',
      '[2] 标题 B',
      '    https://example.com/b',
      '    片段 B',
    ].join('\n')
  )
  assert.equal(outcome.sources?.length, 2)
  assert.deepEqual(outcome.sources?.[0], {
    url: 'https://example.com/a',
    title: '标题 A',
    snippet: '片段 A',
    siteName: 'Example',
    siteIcon: 'https://example.com/icon.png',
    publishedAt: '2026-11-01',
  })
  assert.deepEqual([...ctx.numbers.entries()], [
    ['https://example.com/a', 1],
    ['https://example.com/b', 2],
  ])
})

test('web_search：摘要超过 800 字会截断，同一个网址只编一次', async () => {
  const long = '字'.repeat(900)
  const ctx = context(
    adapter({
      search: async () => [
        item({ url: 'https://example.com/same', summary: long }),
        item({ url: 'https://example.com/same', summary: '一' }),
      ],
    })
  )
  const outcome = await webSearchTool.execute(call('web_search', { query: 'q' }), ctx, () => {})
  assert.equal(outcome.status, 'done')
  assert.equal(outcome.content.includes('字'.repeat(800)), true)
  assert.equal(outcome.content.includes('字'.repeat(801)), false)
  // 两条结果都拿到编号 1
  assert.equal(outcome.content.startsWith('[1] 标题 A'), true)
  assert.equal(outcome.content.includes('\n\n[1] 标题 A'), true)
  assert.equal(ctx.numbers.size, 1)
})

test('web_search：没有结果时 sources 为空数组，不编号', async () => {
  const ctx = context(adapter({ search: async () => [] }))
  const outcome = await webSearchTool.execute(call('web_search', { query: 'q' }), ctx, () => {})
  assert.equal(outcome.status, 'done')
  assert.deepEqual(outcome.sources, [])
  assert.equal(ctx.numbers.size, 0)
})

test('web_search：搜索失败和超时给出 error、timeout，sources 为空', async () => {
  const failed = await webSearchTool.execute(
    call('web_search', { query: 'q' }),
    context(adapter({ search: async () => Promise.reject(new Error('搜索失败（500）：boom')) })),
    () => {}
  )
  assert.equal(failed.status, 'error')
  assert.deepEqual(failed.sources, [])
  assert.equal(failed.content, '搜索失败（500）：boom')
  assert.equal(failed.output, failed.content)

  const timedOut = await webSearchTool.execute(
    call('web_search', { query: 'q' }),
    context(adapter({ search: async () => Promise.reject(new SearchTimeoutError('搜索超时')) })),
    () => {}
  )
  assert.equal(timedOut.status, 'timeout')
  assert.deepEqual(timedOut.sources, [])
  assert.equal(timedOut.content, '搜索超时')
})

test('web_fetch：按请求的网址原样编号，返回标题和正文', async () => {
  let requested = ''
  const ctx = context(
    adapter({
      fetch: async (url) => {
        requested = url
        return { title: '页面标题', content: '# 正文\n\n内容' }
      },
    })
  )
  const outcome = await webFetchTool.execute(
    call('web_fetch', { url: 'https://example.com/x?b=2&a=1' }),
    ctx,
    () => {}
  )
  assert.equal(requested, 'https://example.com/x?b=2&a=1')
  assert.equal(outcome.status, 'done')
  assert.equal(outcome.sources, null)
  assert.deepEqual(outcome.pages, [{ url: 'https://example.com/x?b=2&a=1', title: '页面标题' }])
  assert.equal(
    outcome.content,
    '[1] 页面标题\n    https://example.com/x?b=2&a=1\n\n# 正文\n\n内容'
  )
})

test('web_fetch：正文截到约 16 KB，失败时 pages 为空', async () => {
  const ctx = context(adapter({ fetch: async () => ({ title: 'T', content: 'a'.repeat(20_000) }) }))
  const outcome = await webFetchTool.execute(
    call('web_fetch', { url: 'https://example.com/big' }),
    ctx,
    () => {}
  )
  assert.equal(outcome.status, 'done')
  const body = outcome.content.split('\n\n')[1] ?? ''
  assert.equal(body.length, 16 * 1024)

  const failed = await webFetchTool.execute(
    call('web_fetch', { url: 'https://example.com/x' }),
    context(adapter({ fetch: async () => Promise.reject(new Error('读取网页失败：取不到正文')) })),
    () => {}
  )
  assert.equal(failed.status, 'error')
  assert.deepEqual(failed.pages, [])
  assert.equal(failed.sources, null)

  const badUrl = await webFetchTool.execute(
    call('web_fetch', { url: 'file:///etc/passwd' }),
    context(adapter()),
    () => {}
  )
  assert.equal(badUrl.status, 'error')
  assert.deepEqual(badUrl.pages, [])
})

test('工具中止时把中止原因抛给循环，不转成错误结果', async () => {
  const controller = new AbortController()
  controller.abort()
  const ctx = {
    ...context(
      adapter({
        search: async () => Promise.reject(new Error('Request was aborted')),
      })
    ),
    signal: controller.signal,
  }
  await assert.rejects(
    webSearchTool.execute(call('web_search', { query: 'q' }), ctx, () => {}),
    (error: unknown) => {
      assert.equal(error instanceof Error, true)
      return true
    }
  )
})

test('注册了 web_search 和 web_fetch，参数是 JSON Schema', () => {
  const tools = createTools()
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['web_search', 'web_fetch']
  )
  for (const tool of tools) {
    const parameters = tool.parameters as { type?: string; required?: string[] }
    assert.equal(parameters.type, 'object')
    assert.ok((parameters.required ?? []).length > 0)
  }
})
