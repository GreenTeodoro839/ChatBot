import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { ToolCall } from '@earendil-works/pi-ai'
import { createTools } from '../src/tools/index.ts'
import type { ToolContext } from '../src/tools/index.ts'
import { webFetchTool, webSearchTool } from '../src/tools/web.ts'
import {
  SearchRequestError,
  SearchTimeoutError,
  type SearchAdapter,
  type SearchItem,
} from '../src/search/types.ts'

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
    sandbox: null,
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
  assert.deepEqual(
    [...ctx.numbers.entries()],
    [
      ['https://example.com/a', 1],
      ['https://example.com/b', 2],
    ]
  )
})

test('web_search：日期只留年月日', async () => {
  const ctx = context(
    adapter({
      search: async () => [
        item({ publishedAt: '2026-04-25T16:00:00+00:00' }),
        item({ url: 'https://example.com/c', publishedAt: '上周' }),
      ],
    })
  )
  const outcome = await webSearchTool.execute(call('web_search', { query: 'q' }), ctx, () => {})
  assert.equal(
    outcome.content,
    [
      '[1] 标题 A',
      '    https://example.com/a',
      '    摘要 A（2026-04-25）',
      '',
      '[2] 标题 A',
      '    https://example.com/c',
      '    摘要 A',
    ].join('\n')
  )
})

test('web_search：摘要超过 800 字会截断并标记，同一个网址只编一次', async () => {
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
  assert.equal(outcome.content.includes('（内容已截断）'), true)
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
    context(
      adapter({
        search: async () => Promise.reject(new Error('搜索服务返回 500（服务端错误）：boom')),
      })
    ),
    () => {}
  )
  assert.equal(failed.status, 'error')
  assert.deepEqual(failed.sources, [])
  assert.equal(failed.content, 'web_search 失败：搜索服务返回 500（服务端错误）：boom')
  assert.equal(failed.output, failed.content)

  const timedOut = await webSearchTool.execute(
    call('web_search', { query: 'q' }),
    context(
      adapter({
        search: async () => Promise.reject(new SearchTimeoutError('搜索服务超时：60 秒内没有响应')),
      })
    ),
    () => {}
  )
  assert.equal(timedOut.status, 'timeout')
  assert.deepEqual(timedOut.sources, [])
  assert.equal(timedOut.content, 'web_search 失败：搜索服务超时：60 秒内没有响应')
})

test('搜索密钥无效或余额不足：工具收尾后带 fatal，交给循环结束这一轮', async () => {
  for (const status of [401, 402]) {
    const outcome = await webSearchTool.execute(
      call('web_search', { query: 'q' }),
      context(
        adapter({
          search: async () =>
            Promise.reject(new SearchRequestError(`搜索服务返回 ${status}（密钥无效）`, status)),
        })
      ),
      () => {}
    )
    assert.equal(outcome.status, 'error')
    assert.deepEqual(outcome.sources, [])
    assert.deepEqual(outcome.fatal, {
      kind: 'search_unavailable',
      message: `web_search 失败：搜索服务返回 ${status}（密钥无效）`,
    })
    assert.equal(outcome.output, outcome.fatal?.message)
  }
})

test('web_fetch：按去掉片段的网址编号，返回标题和正文', async () => {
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
    call('web_fetch', { url: 'https://example.com/x?b=2&a=1#part' }),
    ctx,
    () => {}
  )
  // 发给适配器和登记来源都用去掉 #fragment 的网址
  assert.equal(requested, 'https://example.com/x?b=2&a=1')
  assert.equal(outcome.status, 'done')
  assert.equal(outcome.sources, null)
  assert.deepEqual(outcome.pages, [{ url: 'https://example.com/x?b=2&a=1', title: '页面标题' }])
  assert.equal(outcome.content, '[1] 页面标题\n    https://example.com/x?b=2&a=1\n\n# 正文\n\n内容')
})

test('web_fetch：正文截到约 32 KB 并标记，失败时 pages 为空', async () => {
  const ctx = context(adapter({ fetch: async () => ({ title: 'T', content: 'a'.repeat(40_000) }) }))
  const outcome = await webFetchTool.execute(
    call('web_fetch', { url: 'https://example.com/big' }),
    ctx,
    () => {}
  )
  assert.equal(outcome.status, 'done')
  const body = outcome.content.split('\n\n')[1] ?? ''
  assert.equal(body.length, 32 * 1024)
  assert.match(outcome.content, /（内容已截断）$/)

  const failed = await webFetchTool.execute(
    call('web_fetch', { url: 'https://example.com/x' }),
    context(adapter({ fetch: async () => Promise.reject(new Error('读不到这个网页的正文')) })),
    () => {}
  )
  assert.equal(failed.status, 'error')
  assert.deepEqual(failed.pages, [])
  assert.equal(failed.sources, null)
  assert.equal(failed.output, 'web_fetch 失败：读不到这个网页的正文')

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

test('注册了联网和沙箱工具，参数是 JSON Schema', () => {
  const tools = createTools()
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['web_search', 'web_fetch', 'bash', 'list_dir', 'read_file', 'write_file', 'create_sandbox']
  )
  for (const tool of tools) {
    const parameters = tool.parameters as { type?: string; required?: string[] }
    assert.equal(parameters.type, 'object')
    if (tool.name !== 'create_sandbox' && tool.name !== 'list_dir') {
      assert.ok((parameters.required ?? []).length > 0)
    }
  }
})
