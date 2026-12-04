import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { serve } from '@hono/node-server'
import type {
  ChatCommand,
  ChatEvent,
  ModelRef,
  ReasoningLevel,
  ReplayItem,
} from '../../shared/protocol.ts'
import type {
  AssistantMessage,
  FileAttachment,
  Session,
  UserMessage,
} from '../../shared/session.ts'
import { createTurnRegistry, type TurnRegistry } from '../src/chat/turns.ts'
import { loadConfig } from '../src/config.ts'
import { createApp } from '../src/http/app.ts'
import { createLogger } from '../src/log.ts'
import { createModelRegistry } from '../src/providers/registry.ts'
import { createDeepSeekSearch } from '../src/search/deepseek.ts'
import { createUserStore } from '../src/users/store.ts'
import {
  lastToolName,
  lastUserText,
  replyWithError,
  replyWithText,
  replyWithToolUse,
  sleep,
  startFakeUpstream,
  startMessage,
  writeEvent,
  type FakeUpstream,
  type ToolCallReply,
} from './fake-upstream.ts'
import { disabledAutoMemory } from './disabled-memory.ts'

/** 端到端：真实的服务 + 本地假上游（Anthropic Messages 的 SSE）。 */

type SlowConnection = { closed: boolean }

let upstream: FakeUpstream
let searchUpstream: FakeUpstream
let server: Server
let baseUrl: string
let cookie: string
let turns: TurnRegistry
let workDir: string
let noSearchServer: Server
let noSearchBaseUrl: string
const slowConnections: SlowConnection[] = []
/** 第二个模型请求到达时读到的会话回复，用来验证每个模型请求结束后写了盘 */
const watch: { sessionId: string | null; replyId: string; reply: AssistantMessage | null } = {
  sessionId: null,
  replyId: '',
  reply: null,
}

const quiet = createLogger(() => undefined)

const modelIdOf = (body: Record<string, unknown>): string =>
  typeof body.model === 'string' ? body.model : 'deepseek-flash'

before(async () => {
  upstream = await startFakeUpstream(async ({ request, res, closed }) => {
    const body = request.body
    const text = lastUserText(body)
    const model = modelIdOf(body)

    if (text.startsWith('err401')) {
      replyWithError(res, 401, 'authentication failed')
      return
    }
    if (text.startsWith('err429')) {
      replyWithError(res, 429, 'rate limited')
      return
    }
    if (text.startsWith('err400')) {
      replyWithError(res, 400, 'bad request')
      return
    }
    if (text.startsWith('err404model')) {
      replyWithError(res, 404, 'model not found')
      return
    }
    if (text.startsWith('err404other')) {
      replyWithError(res, 404, 'endpoint not found')
      return
    }
    if (text.startsWith('err500')) {
      replyWithError(res, 500, 'boom')
      return
    }
    if (text.startsWith('errnetwork')) {
      res.destroy()
      return
    }
    // 慢慢输出，浏览器断开之后后端仍要把它跑完
    if (text.startsWith('断开后')) {
      await replyWithText(res, {
        model,
        text: '断开也写完了。',
        parts: 2,
        delayMs: 150,
      })
      return
    }
    if (text.startsWith('slow')) {
      const record: SlowConnection = { closed: false }
      slowConnections.push(record)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.flushHeaders()
      startMessage(res, model)
      writeEvent(res, 'content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      })
      writeEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: '第一段' },
      })
      await closed
      record.closed = true
      res.end()
      return
    }

    const thinking = body.thinking as { type?: string } | undefined
    const thinkingEnabled = thinking?.type === 'enabled'
    const toolStep = async (toolCalls: ToolCallReply[]): Promise<void> => {
      await replyWithToolUse(res, {
        model,
        toolCalls,
        text: '正在查找。',
        inputTokens: 10,
        outputTokens: 5,
        ...(thinkingEnabled ? { thinking: '先查一下资料。', signature: 'sig-search' } : {}),
      })
    }
    if (text === '联网问题') {
      await toolStep([{ id: 'toolu_search_1', name: 'web_search', input: { query: '今天的头条' } }])
      return
    }
    if (text === '写盘检查') {
      await toolStep([{ id: 'toolu_persist_1', name: 'web_search', input: { query: '写盘' } }])
      return
    }
    if (text === '读网页') {
      await toolStep([
        {
          id: 'toolu_fetch_1',
          name: 'web_fetch',
          input: { url: 'https://example.com/page#part' },
        },
      ])
      return
    }
    if (text === '搜索失败') {
      await toolStep([{ id: 'toolu_fail_1', name: 'web_search', input: { query: 'fail' } }])
      return
    }
    if (text === '搜索超时') {
      await toolStep([{ id: 'toolu_slow_1', name: 'web_search', input: { query: 'slow' } }])
      return
    }
    if (text === '搜索密钥失效') {
      await toolStep([{ id: 'toolu_auth_1', name: 'web_search', input: { query: 'authfail' } }])
      return
    }
    if (text === '两个搜索') {
      await toolStep([
        { id: 'toolu_multi_1', name: 'web_search', input: { query: '第一个' } },
        { id: 'toolu_multi_2', name: 'web_search', input: { query: '第二个' } },
      ])
      return
    }
    if (text === '两步搜索') {
      await toolStep([{ id: 'toolu_two_1', name: 'web_search', input: { query: '两步' } }])
      return
    }
    if (text === '') {
      // 工具循环的后续步骤：请求里只有 tool_result
      // 第二个模型请求已经开始，这时读到的会话应该是第一个请求写完盘的样子
      if (watch.sessionId !== null && lastToolName(body) === 'web_search') {
        const stored = await fetch(`${baseUrl}/api/sessions/${watch.sessionId}`, {
          headers: { cookie },
        })
        const saved = (await stored.json()) as Session
        watch.reply =
          (saved.messages.find((message) => message.id === watch.replyId) as
            | AssistantMessage
            | undefined) ?? null
      }
      if (
        JSON.stringify(body).includes('toolu_two_1') &&
        !JSON.stringify(body).includes('toolu_two_2')
      ) {
        await toolStep([
          {
            id: 'toolu_two_2',
            name: 'web_fetch',
            input: { url: 'https://example.com/page#part' },
          },
        ])
        return
      }
      const tool = lastToolName(body)
      if (tool === 'web_search' || tool === 'web_fetch') {
        await replyWithText(res, {
          model,
          text:
            tool === 'web_search' ? '根据搜索结果，答案是 [citation:1]。' : '读完了，正文如下。',
          inputTokens: 20,
          outputTokens: 7,
          parts: 1,
        })
        return
      }
    }

    await replyWithText(res, {
      model,
      text: '你好，我是助手。',
      ...(thinkingEnabled ? { thinking: '先想一想再回答。', signature: 'sig-1' } : {}),
      inputTokens: 10,
      outputTokens: 7,
    })
  })

  searchUpstream = await startFakeUpstream(async ({ request, res }) => {
    if (request.path === '/v1/tools/search') {
      const query = typeof request.body.query === 'string' ? request.body.query : ''
      if (query === 'fail') {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: '搜索服务暂时不可用' } }))
        return
      }
      if (query === 'authfail') {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'invalid key' } }))
        return
      }
      if (query === 'slow') {
        await sleep(400)
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          results: [
            {
              title: '结果一',
              url: 'https://example.com/one#1',
              snippet: '片段一',
              summary: '摘要一',
              site_name: 'Example',
              site_icon: 'https://example.com/icon.png',
              date: '2026-11-01',
            },
            {
              title: '同一个页面',
              url: 'https://example.com/one#2',
              snippet: '重复',
              summary: null,
              site_name: null,
              site_icon: null,
              date: null,
            },
            {
              title: '结果二',
              url: 'https://example.org/two',
              snippet: '片段二',
              summary: null,
              site_name: null,
              site_icon: null,
              date: null,
            },
          ],
        })
      )
      return
    }
    if (request.path === '/v1/tools/fetch') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ title: '页面标题', content: '# 正文\n\n网页内容' }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'unknown path' } }))
  })

  workDir = mkdtempSync(path.join(tmpdir(), 'chatbot-e2e-'))
  writeFileSync(path.join(workDir, 'api.key'), 'e2e-api-key\n')
  writeFileSync(path.join(workDir, 'search.key'), 'search-e2e-key\n')
  writeFileSync(
    path.join(workDir, 'config.yaml'),
    `
listen: 127.0.0.1:0
dataDir: ./data
providers:
  - id: deepseek
    name: DeepSeek
    api: anthropic-messages
    baseUrl: ${upstream.url}
    apiKeyFile: ./api.key
    models:
      - id: deepseek-flash
      - id: deepseek-v4-pro
search:
  apiKeyFile: ./search.key
limits:
  idleMs: 1000
`
  )
  const config = await loadConfig(path.join(workDir, 'config.yaml'))
  const registry = await createModelRegistry(config)
  turns = createTurnRegistry()
  const users = createUserStore({ dataDir: config.dataDir })
  const added = await users.add({ name: '甲', password: 'e2e-secret' })
  assert.equal(added.ok, true)
  const search = createDeepSeekSearch({
    apiKey: 'search-e2e-key',
    baseUrl: searchUpstream.url,
    timeoutMs: 120,
  })
  const app = createApp({
    config,
    registry,
    users,
    turns,
    search,
    // 这组用例只关心联网和沙箱，关掉默认为开的自动记忆，工具列表保持原样
    autoMemory: await disabledAutoMemory(config.dataDir),
    logger: quiet,
    staticRoot: null,
    heartbeatMs: 50,
  })
  server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: config.listen.port }) as Server
  if (!server.listening) {
    await new Promise<void>((resolve) => {
      server.once('listening', () => resolve())
    })
  }
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  baseUrl = `http://127.0.0.1:${port}`

  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'e2e-secret' }),
  })
  assert.equal(login.status, 204)
  cookie = (login.headers.getSetCookie()[0] ?? '').split(';')[0]

  // 第二个实例：没有配置搜索密钥
  writeFileSync(
    path.join(workDir, 'config-no-search.yaml'),
    `
listen: 127.0.0.1:0
dataDir: ./data-no-search
providers:
  - id: deepseek
    name: DeepSeek
    api: anthropic-messages
    baseUrl: ${upstream.url}
    apiKeyFile: ./api.key
    models:
      - id: deepseek-flash
`
  )
  const noSearchConfig = await loadConfig(path.join(workDir, 'config-no-search.yaml'))
  const noSearchRegistry = await createModelRegistry(noSearchConfig)
  const noSearchApp = createApp({
    config: noSearchConfig,
    registry: noSearchRegistry,
    turns: createTurnRegistry(),
    autoMemory: await disabledAutoMemory(noSearchConfig.dataDir),
    logger: quiet,
    staticRoot: null,
  })
  noSearchServer = serve({
    fetch: noSearchApp.fetch,
    hostname: '127.0.0.1',
    port: noSearchConfig.listen.port,
  }) as Server
  if (!noSearchServer.listening) {
    await new Promise<void>((resolve) => {
      noSearchServer.once('listening', () => resolve())
    })
  }
  const noSearchAddress = noSearchServer.address()
  const noSearchPort =
    typeof noSearchAddress === 'object' && noSearchAddress !== null ? noSearchAddress.port : 0
  noSearchBaseUrl = `http://127.0.0.1:${noSearchPort}`
})

after(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve) => {
    server.close(() => resolve())
  })
  noSearchServer.closeAllConnections()
  await new Promise<void>((resolve) => {
    noSearchServer.close(() => resolve())
  })
  await upstream.close()
  await searchUpstream.close()
  rmSync(workDir, { recursive: true, force: true })
})

let sessionSequence = 0
/** 每个用例默认用新的会话，专门测多轮的用例自己指定同一个 id。 */
const nextSessionId = (): string => `session-e2e-${process.pid}-${++sessionSequence}`

const newId = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`

const userMessage = (text: string, files: FileAttachment[] = []): UserMessage => ({
  id: newId('question'),
  role: 'user',
  content: text,
  files,
  createdAt: Date.now(),
})

type CommandOverrides = {
  sessionId?: string
  replyId?: string
  model?: ModelRef
  reasoning?: ReasoningLevel
  tools?: { web: boolean }
  question?: UserMessage
}

const chatCommand = (text: string, overrides: CommandOverrides = {}): ChatCommand => ({
  op: 'send',
  sessionId: overrides.sessionId ?? nextSessionId(),
  replyId: overrides.replyId ?? newId('reply'),
  model: overrides.model ?? { provider: 'DeepSeek', name: 'DeepSeek V4.1 Flash' },
  reasoning: overrides.reasoning ?? 'off',
  tools: overrides.tools ?? { web: false },
  client: { timeZone: 'Asia/Shanghai', locale: 'zh-CN', reminder: '今天是 2026-11-28，星期六' },
  question: overrides.question ?? userMessage(text),
})

type SseSession = {
  response: Response
  events: ChatEvent[]
  pings: number
  raw: string
  next: () => Promise<ChatEvent | null>
  abort: () => void
}

const openChat = async (
  request: ChatCommand,
  base: string = baseUrl,
  sessionCookie: string = cookie
): Promise<SseSession> => {
  const controller = new AbortController()
  const response = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: sessionCookie },
    body: JSON.stringify(request),
    signal: controller.signal,
  })
  assert.equal(response.status, 200)
  const reader = response.body?.getReader()
  assert.ok(reader)
  const decoder = new TextDecoder()
  const events: ChatEvent[] = []
  let buffer = ''
  let raw = ''
  let pings = 0

  const pump = async (): Promise<string | null> => {
    for (;;) {
      const boundary = buffer.indexOf('\n\n')
      if (boundary !== -1) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        return frame
      }
      try {
        const { done, value } = await reader.read()
        if (done) {
          return null
        }
        const text = decoder.decode(value, { stream: true })
        raw += text
        buffer += text
      } catch {
        return null
      }
    }
  }

  const next = async (): Promise<ChatEvent | null> => {
    for (;;) {
      const frame = await pump()
      if (frame === null) {
        return null
      }
      const data = frame
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => line.slice('data: '.length))
        .join('\n')
      if (data === '') {
        if (frame.startsWith(':')) {
          pings += 1
        }
        continue
      }
      const event = JSON.parse(data) as ChatEvent
      events.push(event)
      return event
    }
  }

  return {
    response,
    events,
    get pings() {
      return pings
    },
    get raw() {
      return raw
    },
    next,
    abort: () => controller.abort(),
  }
}

const drain = async (session: SseSession): Promise<ChatEvent[]> => {
  for (;;) {
    const event = await session.next()
    if (event === null) {
      return session.events
    }
  }
}

const waitFor = async (condition: () => boolean, timeoutMs = 3000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('等待条件超时')
    }
    await sleep(20)
  }
}

const findRequest = (text: string): Record<string, unknown> | undefined =>
  upstream.requests.find((request) => lastUserText(request.body) === text)?.body

/** 从后端读一份会话。 */
const getSession = async (id: string, base: string = baseUrl): Promise<Session> => {
  const response = await fetch(`${base}/api/sessions/${id}`, {
    headers: { cookie },
  })
  assert.equal(response.status, 200)
  return (await response.json()) as Session
}

const replyIn = (session: Session, replyId: string): AssistantMessage => {
  const message = session.messages.find((item) => item.id === replyId)
  assert.ok(message)
  assert.equal(message.role, 'assistant')
  return message as AssistantMessage
}

const indexesOf = (events: ChatEvent[], type: ChatEvent['type']): number[] =>
  events.flatMap((event) => (event.type === type && 'index' in event ? [event.index] : []))

test('登录后聊天拿到完整事件序列，关着思考', async () => {
  const command = chatCommand('你好')
  const session = await openChat(command)
  const events = await drain(session)

  assert.equal(session.response.headers.get('content-type'), 'text/event-stream; charset=utf-8')
  assert.equal(session.response.headers.get('cache-control'), 'no-cache, no-transform')
  assert.equal(session.response.headers.get('x-accel-buffering'), 'no')
  assert.equal(session.raw.includes('event:'), false)

  const types = events.map((event) => event.type)
  assert.equal(types[0], 'start')
  assert.equal(types[1], 'title')
  assert.equal(types[2], 'text_start')
  const textEnd = types.indexOf('text_end')
  assert.ok(textEnd > 2)
  assert.ok(types.slice(3, textEnd).every((type) => type === 'text_delta'))
  assert.deepEqual(types.slice(textEnd), ['text_end', 'usage', 'done'])
  assert.equal(
    types.some((type) => type.startsWith('thinking')),
    false
  )

  const start = events[0]
  assert.equal(start.type, 'start')
  if (start.type === 'start') {
    assert.deepEqual(start.model, { provider: 'DeepSeek', name: 'DeepSeek V4.1 Flash' })
    assert.match(start.turnId, /^[0-9a-f-]{36}$/)
  }
  const title = events[1]
  assert.deepEqual(title, { type: 'title', title: '你好' })

  const usage = events.find((event) => event.type === 'usage')
  assert.ok(usage)
  if (usage.type === 'usage') {
    assert.equal(usage.input, 10)
    assert.equal(usage.output, 7)
    assert.equal(usage.cacheRead, 0)
    assert.equal(usage.cacheWrite, 0)
    assert.ok(usage.cost >= 0)
  }

  const done = events.at(-1)
  assert.ok(done)
  if (done.type === 'done') {
    assert.equal(done.stopReason, 'end_turn')
    assert.deepEqual(done.files, [])
    assert.equal(done.replay.length, 1)
    const replay = done.replay[0] as Record<string, unknown>
    assert.equal(replay.role, 'assistant')
    assert.equal(replay.stopReason, 'stop')
    assert.deepEqual(replay.content, [{ type: 'text', text: '你好，我是助手。' }])
  }

  const request = findRequest('你好')
  assert.ok(request)
  assert.equal(request.max_tokens, 384_000)
  assert.deepEqual(request.thinking, { type: 'disabled' })
  assert.match(JSON.stringify(request.system), /AI 助手/)
  assert.match(JSON.stringify(request.system), /2026-11-28/)

  // 流结束时会话已经是最终状态，首轮标题也写进了会话
  const stored = await getSession(command.sessionId)
  const reply = replyIn(stored, command.replyId)
  assert.equal(reply.status, 'done')
  assert.equal(reply.stopReason, 'end_turn')
  assert.equal(stored.title, '你好')
})

test('开着思考：有思考事件和签名，多轮把 replay 原样带回', async () => {
  const sessionId = nextSessionId()
  const session = await openChat(chatCommand('想个问题', { sessionId, reasoning: 'high' }))
  const events = await drain(session)
  const types = events.map((event) => event.type)
  const thinkingIndex = types.indexOf('thinking_start')
  const textIndex = types.indexOf('text_start')
  assert.ok(thinkingIndex >= 0)
  assert.ok(textIndex > thinkingIndex)
  assert.equal(types[thinkingIndex], 'thinking_start')
  assert.ok(types.slice(thinkingIndex + 1, textIndex).includes('thinking_delta'))
  assert.equal(types[textIndex - 1], 'thinking_end')

  const upstreamRequest = findRequest('想个问题')
  assert.ok(upstreamRequest)
  const thinking = upstreamRequest.thinking as { type?: string; budget_tokens?: number }
  assert.equal(thinking.type, 'enabled')
  assert.ok((thinking.budget_tokens ?? 0) > 0)

  const done = events.find((event) => event.type === 'done')
  assert.ok(done)
  const replay = (done as { replay: ReplayItem[] }).replay
  const assistant = replay[0] as Record<string, unknown>
  const content = assistant.content as Record<string, unknown>[]
  const thinkingBlock = content.find((block) => block.type === 'thinking')
  assert.ok(thinkingBlock)
  assert.equal(thinkingBlock.thinkingSignature, 'sig-1')

  // 同一个会话再发一条：历史由后端从存着的会话里取，replay 原样带回
  const second = await openChat(chatCommand('继续', { sessionId, reasoning: 'high' }))
  await drain(second)
  const secondRequest = upstream.requests.at(-1)?.body
  assert.ok(secondRequest)
  const messages = secondRequest.messages as Array<Record<string, unknown>>
  assert.equal(messages.length, 3)
  assert.equal(messages[0].role, 'user')
  assert.equal(messages[1].role, 'assistant')
  const secondContent = messages[1].content as Record<string, unknown>[]
  const replayedThinking = secondContent.find((block) => block.type === 'thinking')
  assert.ok(replayedThinking)
  // Anthropic 请求体里签名放在 signature 字段
  assert.equal(replayedThinking.signature, 'sig-1')
  assert.equal(messages[2].role, 'user')
})

test('生成中调用停止接口：204，流直接结束，不发 done 或 error，回复记成 stopped', async () => {
  const command = chatCommand('slow stop')
  const session = await openChat(command)
  const start = await session.next()
  assert.equal(start?.type, 'start')
  const turnId = (start as { turnId: string }).turnId
  const title = await session.next()
  assert.equal(title?.type, 'title')
  const firstDelta = await session.next()
  assert.equal(firstDelta?.type, 'text_start')
  const delta = await session.next()
  assert.equal(delta?.type, 'text_delta')

  // 上游保持连接不发新事件，这时心跳应该在跑
  const pending = session.next()
  await sleep(200)
  assert.ok(session.pings >= 1, `期望至少一条心跳，实际 ${session.pings}`)

  const stop = await fetch(`${baseUrl}/api/chat/${turnId}/stop`, {
    method: 'POST',
    headers: { cookie },
  })
  assert.equal(stop.status, 204)
  const rest = await pending
  assert.equal(rest, null)
  const afterStop = session.events.slice(-1)[0]
  assert.equal(afterStop?.type, 'text_delta')
  assert.equal(
    session.events.some((event) => event.type === 'done' || event.type === 'error'),
    false
  )
  await waitFor(() => slowConnections.some((record) => record.closed))
  await waitFor(() => turns.size() === 0)
  assert.equal(replyIn(await getSession(command.sessionId), command.replyId).status, 'stopped')
})

test('浏览器断开连接后这一轮照常跑完，存下来的回复是 done', async () => {
  const command = chatCommand('断开后继续')
  const session = await openChat(command)
  assert.equal((await session.next())?.type, 'start')
  assert.equal((await session.next())?.type, 'title')
  assert.equal((await session.next())?.type, 'text_start')
  assert.equal((await session.next())?.type, 'text_delta')

  session.abort()
  // 断开不中止这一轮，等它自己跑完
  await waitFor(() => turns.size() === 0, 5000)
  const reply = replyIn(await getSession(command.sessionId), command.replyId)
  assert.equal(reply.status, 'done')
  const text = reply.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')
  assert.equal(text, '断开也写完了。')
})

test('生成中改名：这一轮结束时会话标题还是改后的', async () => {
  const command = chatCommand('断开后改名')
  const session = await openChat(command)
  assert.equal((await session.next())?.type, 'start')
  assert.equal((await session.next())?.type, 'title')
  assert.equal((await session.next())?.type, 'text_start')
  assert.equal((await session.next())?.type, 'text_delta')

  const patch = await fetch(`${baseUrl}/api/sessions/${command.sessionId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ title: '生成中改的名字' }),
  })
  assert.equal(patch.status, 204)

  const events = await drain(session)
  assert.equal(events.at(-1)?.type, 'done')
  const stored = await getSession(command.sessionId)
  assert.equal(stored.title, '生成中改的名字')
  assert.equal(replyIn(stored, command.replyId).status, 'done')
})

test('标题为空但有历史：第二轮不再发 title', async () => {
  const sessionId = nextSessionId()
  const first = await openChat(chatCommand('第一句', { sessionId }))
  const firstEvents = await drain(first)
  assert.equal(
    firstEvents.some((event) => event.type === 'title'),
    true
  )

  const patch = await fetch(`${baseUrl}/api/sessions/${sessionId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ title: '' }),
  })
  assert.equal(patch.status, 204)

  const second = await openChat(chatCommand('第二句', { sessionId }))
  const secondEvents = await drain(second)
  assert.equal(secondEvents.at(-1)?.type, 'done')
  assert.equal(
    secondEvents.some((event) => event.type === 'title'),
    false,
    '有回答的历史上不该再补标题'
  )
  assert.equal((await getSession(sessionId)).title, '')
})

test('导入替换全部时中止进行中的一轮，旧会话不会再被写回来', async () => {
  const command = chatCommand('slow import')
  const session = await openChat(command)
  assert.equal((await session.next())?.type, 'start')
  assert.equal((await session.next())?.type, 'title')
  assert.equal((await session.next())?.type, 'text_start')
  assert.equal((await session.next())?.type, 'text_delta')

  // 暂存一份新会话并替换全部
  const created = await fetch(`${baseUrl}/api/imports`, { method: 'POST', headers: { cookie } })
  assert.equal(created.status, 200)
  const { id: importId } = (await created.json()) as { id: string }
  const staged = await fetch(`${baseUrl}/api/imports/${importId}/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify([
      { id: 'imported-e2e', title: '导入的', createdAt: 1, updatedAt: 1, messages: [] },
    ]),
  })
  assert.equal(staged.status, 204)
  const committed = await fetch(`${baseUrl}/api/imports/${importId}/commit`, {
    method: 'POST',
    headers: { cookie },
  })
  assert.equal(committed.status, 200)
  const summaries = (await committed.json()) as { sessions: { id: string }[] }
  assert.deepEqual(
    summaries.sessions.map((item) => item.id),
    ['imported-e2e']
  )

  // 这一轮被中止，流里没有 done；旧会话已经删掉，不会被这一轮写回来
  const events = await drain(session)
  assert.equal(
    events.some((event) => event.type === 'done' || event.type === 'error'),
    false
  )
  assert.equal(
    (await fetch(`${baseUrl}/api/sessions/${command.sessionId}`, { headers: { cookie } })).status,
    404
  )
  await sleep(200)
  assert.equal(
    (await fetch(`${baseUrl}/api/sessions/${command.sessionId}`, { headers: { cookie } })).status,
    404
  )
})

test('每个模型请求结束后写盘：第二个模型请求到来时能读到第一步的正文', async () => {
  const command = chatCommand('写盘检查', {
    tools: { web: true },
    reasoning: 'high',
  })
  watch.sessionId = command.sessionId
  watch.replyId = command.replyId
  watch.reply = null
  const session = await openChat(command)
  const events = await drain(session)
  watch.sessionId = null
  assert.equal(events.at(-1)?.type, 'done')

  const during = watch.reply as AssistantMessage | null
  assert.ok(during, '第二个模型请求到达时应该读到了会话')
  assert.equal(during.status, 'streaming')
  const text = during.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')
  assert.equal(text, '正在查找。')
  // 这一轮最后写下的仍是完整回复
  const final = replyIn(await getSession(command.sessionId), command.replyId)
  assert.equal(final.status, 'done')
})

test('上游停滞超过 idleMs：中止上游并报 provider_error，回复记成 error', async () => {
  const command = chatCommand('slow idle')
  const session = await openChat(command)
  assert.equal((await session.next())?.type, 'start')
  assert.equal((await session.next())?.type, 'title')
  assert.equal((await session.next())?.type, 'text_start')
  assert.equal((await session.next())?.type, 'text_delta')

  const before = slowConnections.filter((record) => record.closed).length
  const started = Date.now()
  const error = await session.next()
  const elapsed = Date.now() - started
  assert.ok(error, '应该收到 error 事件')
  assert.equal(error.type, 'error')
  if (error.type === 'error') {
    assert.equal(error.kind, 'provider_error')
    assert.equal(error.message, '上游已经 1 秒没有任何输出')
  }
  assert.ok(elapsed >= 800, `应该等满 idleMs 左右，实际 ${elapsed}ms`)
  assert.equal(
    session.events.some((event) => event.type === 'done'),
    false
  )
  await waitFor(() => slowConnections.filter((record) => record.closed).length > before)
  await waitFor(() => turns.size() === 0)
  const reply = replyIn(await getSession(command.sessionId), command.replyId)
  assert.equal(reply.status, 'error')
  assert.equal(reply.error?.kind, 'provider_error')
})

test('各类供应商错误在流里归类', async () => {
  const cases: Array<[string, string]> = [
    ['err401', 'provider_auth'],
    ['err400', 'bad_request'],
    ['err404model', 'model_not_found'],
    ['err404other', 'provider_error'],
    ['err429', 'rate_limited'],
    ['err500', 'provider_error'],
    ['errnetwork', 'network'],
  ]
  for (const [question, kind] of cases) {
    const command = chatCommand(question)
    const session = await openChat(command)
    const events = await drain(session)
    const error = events.find((event) => event.type === 'error')
    assert.ok(error, `${question} 应该有 error 事件`)
    if (error.type === 'error') {
      assert.equal(error.kind, kind, `${question} 的归类`)
      assert.ok(error.message.length > 0)
      assert.ok([...error.message].length <= 500)
    }
    assert.equal(
      events.some((event) => event.type === 'done'),
      false
    )
    // 出错后存下来的回复是 error，种类和文案跟事件一致
    const reply = replyIn(await getSession(command.sessionId), command.replyId)
    assert.equal(reply.status, 'error')
    assert.equal(reply.error?.kind, kind)
    if (error.type === 'error') {
      assert.equal(reply.error?.message, error.message)
    }
  }
})

test('model 必须是 { provider, name }：不合法的形状在开流之前回 400', async () => {
  const cases: Array<[unknown, RegExp]> = [
    [{ name: 'DeepSeek V4.1 Flash' }, /model\.provider/],
    [{ provider: 'DeepSeek' }, /model\.name/],
    [{ provider: 'deepseek', id: 'deepseek-flash' }, /model\.name/],
    [{ provider: '', name: 'DeepSeek V4.1 Flash' }, /model\.provider/],
  ]
  for (const [model, pattern] of cases) {
    const response = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ ...chatCommand('不合格的模型'), model }),
    })
    assert.equal(response.status, 400)
    assert.equal(response.headers.get('content-type')?.includes('text/event-stream'), false)
    const body = (await response.json()) as { error: { kind?: string; message: string } }
    assert.equal(body.error.kind, 'bad_request')
    assert.match(body.error.message, pattern)
  }
})

test('供应商名或模型名不在列表里时在流里报 model_not_found，不请求上游', async () => {
  const before = upstream.requests.length
  const cases: Array<[ModelRef, RegExp]> = [
    [{ provider: 'DeepSeek', name: 'nope' }, /DeepSeek.*nope/],
    [{ provider: 'nope', name: 'DeepSeek V4.1 Flash' }, /nope.*DeepSeek V4\.1 Flash/],
  ]
  for (const [model, pattern] of cases) {
    const session = await openChat(chatCommand('不存在的模型', { model }))
    const events = await drain(session)
    assert.deepEqual(
      events.map((event) => event.type),
      ['start', 'title', 'error']
    )
    const error = events.at(-1)
    assert.equal(error?.type, 'error')
    if (error?.type === 'error') {
      assert.equal(error.kind, 'model_not_found')
      assert.match(error.message, pattern)
    }
  }
  assert.equal(upstream.requests.length, before)
})

test('deepseek-v4-pro 走同一个供应商', async () => {
  const session = await openChat(
    chatCommand('用 pro 回答', {
      model: { provider: 'DeepSeek', name: 'DeepSeek V4 Pro' },
      reasoning: 'high',
    })
  )
  const events = await drain(session)
  const done = events.find((event) => event.type === 'done')
  assert.ok(done)
  const request = findRequest('用 pro 回答')
  assert.ok(request)
  assert.equal(request.model, 'deepseek-v4-pro')
  // pro 的档位是 off/high/max，high 的预算是有的
  const thinking = request.thinking as { type?: string }
  assert.equal(thinking.type, 'enabled')
})

test('服务收到退出信号时中止进行中的轮次', async () => {
  const serverDir = path.resolve(import.meta.dirname, '..')
  const childConfig = path.join(workDir, 'shutdown.yaml')
  writeFileSync(
    childConfig,
    `
listen: 127.0.0.1:0
dataDir: ./data-shutdown
providers:
  - id: deepseek
    name: DeepSeek
    api: anthropic-messages
    baseUrl: ${upstream.url}
    apiKeyFile: ./api.key
    models:
      - id: deepseek-flash
`
  )
  const childUsers = createUserStore({ dataDir: path.join(workDir, 'data-shutdown') })
  const childUserAdded = await childUsers.add({ name: '甲', password: 'shutdown-secret' })
  assert.equal(childUserAdded.ok, true)
  const child = spawn(
    process.execPath,
    [path.join(serverDir, 'src/main.ts'), '--config', childConfig],
    { cwd: serverDir, stdio: ['ignore', 'pipe', 'pipe'] }
  )
  let output = ''
  let port = 0
  const exited = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code))
  })
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`子进程没有启动：${output}`)), 8000)
    const onData = (chunk: Buffer): void => {
      output += chunk.toString()
      const match = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(output)
      if (match) {
        port = Number(match[1])
        clearTimeout(timer)
        resolve()
      }
    }
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.once('exit', () => {
      clearTimeout(timer)
      reject(new Error(`子进程提前退出：${output}`))
    })
  })

  const childBase = `http://127.0.0.1:${port}`
  const login = await fetch(`${childBase}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'shutdown-secret' }),
  })
  assert.equal(login.status, 204)
  const childCookie = (login.headers.getSetCookie()[0] ?? '').split(';')[0]

  const session = await openChat(chatCommand('slow shutdown'), childBase, childCookie)
  assert.equal((await session.next())?.type, 'start')
  assert.equal((await session.next())?.type, 'title')
  assert.equal((await session.next())?.type, 'text_start')
  assert.equal((await session.next())?.type, 'text_delta')
  const before = slowConnections.filter((record) => record.closed).length

  child.kill('SIGTERM')
  assert.equal(await exited, 0)
  const rest = await drain(session)
  assert.equal(
    rest.some((event) => event.type === 'done' || event.type === 'error'),
    false
  )
  await waitFor(() => slowConnections.filter((record) => record.closed).length > before)
})

test('开着联网：搜索工具的事件、来源、replay 和累计用量', async () => {
  const models = await fetch(`${baseUrl}/api/models`, { headers: { cookie } })
  const modelsBody = (await models.json()) as { web: { available: boolean } }
  assert.deepEqual(modelsBody.web, { available: true })

  const searchesBefore = searchUpstream.requests.length
  const session = await openChat(
    chatCommand('联网问题', { reasoning: 'high', tools: { web: true } })
  )
  const events = await drain(session)

  assert.equal(events[0].type, 'start')
  assert.equal(events[1].type, 'title')
  // 第一步：思考 0、正文 1、工具调用 2；第二步正文接着编号 3
  assert.deepEqual(indexesOf(events, 'thinking_start'), [0])
  assert.deepEqual(indexesOf(events, 'thinking_delta'), [0, 0])
  assert.deepEqual(indexesOf(events, 'thinking_end'), [0])
  assert.deepEqual(indexesOf(events, 'tool_start'), [2])
  assert.deepEqual(indexesOf(events, 'tool_end'), [2])
  const textIndexes = [...new Set(indexesOf(events, 'text_start'))]
  assert.deepEqual(textIndexes, [1, 3])

  const start = events.find((event) => event.type === 'tool_start')
  assert.ok(start)
  if (start.type === 'tool_start') {
    assert.equal(start.toolCallId, 'toolu_search_1')
    assert.equal(start.tool, 'web_search')
    assert.deepEqual(start.input, { query: '今天的头条' })
  }
  const end = events.find((event) => event.type === 'tool_end')
  assert.ok(end)
  if (end.type === 'tool_end') {
    assert.equal(end.status, 'done')
    assert.equal(end.exitCode, null)
    assert.equal(end.output, '')
    assert.equal(end.pages, null)
    assert.equal(end.sources?.length, 2)
    assert.deepEqual(end.sources?.[0], {
      url: 'https://example.com/one',
      title: '结果一',
      snippet: '片段一',
      siteName: 'Example',
      siteIcon: 'https://example.com/icon.png',
      publishedAt: '2026-11-01',
    })
    assert.equal(end.sources?.[1].url, 'https://example.org/two')
    assert.equal(end.sources?.[1].siteName, null)
  }

  const usage = events.find((event) => event.type === 'usage')
  assert.ok(usage)
  if (usage.type === 'usage') {
    assert.equal(usage.input, 30)
    assert.equal(usage.output, 12)
  }

  const done = events.at(-1)
  assert.ok(done)
  if (done.type !== 'done') {
    return
  }
  assert.equal(done.stopReason, 'end_turn')
  assert.equal(done.replay.length, 3)
  const [first, toolResult, answer] = done.replay as Record<string, unknown>[]
  assert.equal(first.role, 'assistant')
  const content = first.content as Record<string, unknown>[]
  const thinking = content.find((block) => block.type === 'thinking')
  assert.equal(thinking?.thinkingSignature, 'sig-search')
  const call = content.find((block) => block.type === 'toolCall')
  assert.equal(call?.id, 'toolu_search_1')
  assert.equal(toolResult.role, 'toolResult')
  assert.equal(toolResult.toolName, 'web_search')
  assert.equal(toolResult.isError, false)
  const resultText = (toolResult.content as { text: string }[])[0].text
  assert.match(resultText, /\[1\] 结果一/)
  assert.match(resultText, /摘要一（2026-11-01）/)
  assert.match(resultText, /\[2\] 结果二/)
  assert.match(resultText, /片段二/)
  assert.equal(answer.role, 'assistant')

  const requests = searchUpstream.requests.slice(searchesBefore)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].path, '/v1/tools/search')
  assert.equal(requests[0].headers.authorization, 'Bearer search-e2e-key')
  assert.deepEqual(requests[0].body, { query: '今天的头条', count: 10 })
})

test('上一轮的 replay 原样带回上游：思考签名、工具调用和工具结果都在', async () => {
  const sessionId = nextSessionId()
  const first = await openChat(
    chatCommand('联网问题', {
      sessionId,
      reasoning: 'high',
      tools: { web: true },
    })
  )
  const firstEvents = await drain(first)
  const done = firstEvents.find((event) => event.type === 'done')
  assert.ok(done)
  if (done.type !== 'done') {
    return
  }

  const second = await openChat(
    chatCommand('追问', {
      sessionId,
      reasoning: 'off',
      tools: { web: true },
    })
  )
  await drain(second)

  const request = upstream.requests
    .filter((item) => lastUserText(item.body) === '追问')
    .at(-1)?.body
  assert.ok(request)
  const messages = request.messages as Array<Record<string, unknown>>
  assert.equal(messages.length, 5)
  assert.deepEqual(
    messages.map((item) => item.role),
    ['user', 'assistant', 'user', 'assistant', 'user']
  )
  const raw = JSON.stringify(messages)
  // 思考签名原样带回（Anthropic 请求体里字段叫 signature）
  assert.match(raw, /"signature":"sig-search"/)
  assert.match(raw, /"type":"tool_use"/)
  assert.match(raw, /"id":"toolu_search_1"/)
  assert.match(raw, /"type":"tool_result"/)
  assert.match(raw, /"tool_use_id":"toolu_search_1"/)
})

test('关着联网时上游请求里没有 tools', async () => {
  const session = await openChat(chatCommand('不用搜索'))
  await drain(session)
  const request = findRequest('不用搜索')
  assert.ok(request)
  assert.equal(request.tools, undefined)
  // 系统提示词里写明不能联网，模型才知道自己没有搜索工具
  assert.match(JSON.stringify(request.system), /用户没有开启联网搜索/)
  assert.equal(JSON.stringify(request.system).includes('web_search'), false)
})

test('关着联网追问：历史里的工具块不回放，上游请求里也没有 tools', async () => {
  // 先开着联网搜一轮，拿到带工具调用的 reply
  const sessionId = nextSessionId()
  const first = await openChat(chatCommand('联网问题', { sessionId, tools: { web: true } }))
  const events = await drain(first)
  const done = events.find((event) => event.type === 'done')
  if (done?.type !== 'done') {
    assert.fail('开着联网的那一轮没有正常结束')
  }
  assert.ok(done.replay.some((item) => item.role === 'toolResult'))

  const before = upstream.requests.length
  const second = await openChat(chatCommand('关着联网追问', { sessionId }))
  const followUp = await drain(second)
  assert.equal(followUp.at(-1)?.type, 'done')
  assert.equal(
    followUp.some((event) => event.type === 'tool_start' || event.type === 'tool_end'),
    false
  )

  // 那一轮只用正文重建：模型看不到工具调用的样例，也就不会照着格式把调用写成正文
  const request = upstream.requests
    .slice(before)
    .find((item) => lastUserText(item.body) === '关着联网追问')?.body
  assert.ok(request)
  assert.equal(request.tools, undefined)
  const messages = request.messages as Array<Record<string, unknown>>
  assert.deepEqual(
    messages.map((item) => item.role),
    ['user', 'assistant', 'user']
  )
  const raw = JSON.stringify(messages)
  assert.equal(raw.includes('tool_use'), false)
  assert.equal(raw.includes('tool_result'), false)
})

test('没配搜索密钥：web.available 为 false，开着联网的请求报 search_unavailable', async () => {
  const models = await fetch(`${noSearchBaseUrl}/api/models`)
  const modelsBody = (await models.json()) as { web: { available: boolean } }
  assert.deepEqual(modelsBody.web, { available: false })

  const before = upstream.requests.length
  const session = await openChat(
    chatCommand('需要联网', { tools: { web: true } }),
    noSearchBaseUrl,
    ''
  )
  const events = await drain(session)
  assert.deepEqual(
    events.map((event) => event.type),
    ['start', 'title', 'error']
  )
  const error = events.at(-1)
  if (error?.type === 'error') {
    assert.equal(error.kind, 'search_unavailable')
  }
  assert.equal(upstream.requests.length, before)
})

test('搜索失败：tool_end 是 error，模型拿到 isError 结果后继续', async () => {
  const session = await openChat(chatCommand('搜索失败', { tools: { web: true } }))
  const events = await drain(session)
  const end = events.find((event) => event.type === 'tool_end')
  assert.ok(end)
  if (end.type === 'tool_end') {
    assert.equal(end.status, 'error')
    assert.deepEqual(end.sources, [])
    assert.equal(end.pages, null)
    assert.match(end.output, /web_search 失败：搜索服务返回 500（服务端错误）：搜索服务暂时不可用/)
  }
  assert.equal(
    events.some((event) => event.type === 'text_start'),
    true
  )
  assert.equal(events.at(-1)?.type, 'done')

  const second = upstream.requests.find(
    (item) =>
      JSON.stringify(item.body).includes('toolu_fail_1') &&
      JSON.stringify(item.body).includes('tool_result')
  )?.body
  assert.ok(second)
  assert.match(JSON.stringify(second.messages), /"is_error":true/)
})

test('搜索超时：tool_end 是 timeout，模型继续', async () => {
  const session = await openChat(chatCommand('搜索超时', { tools: { web: true } }))
  const events = await drain(session)
  const end = events.find((event) => event.type === 'tool_end')
  assert.ok(end)
  if (end.type === 'tool_end') {
    assert.equal(end.status, 'timeout')
    assert.deepEqual(end.sources, [])
    assert.match(end.output, /超时/)
    assert.ok(end.durationMs >= 100)
  }
  assert.equal(events.at(-1)?.type, 'done')
})

test('读网页：pages 用去掉片段的网址，sources 为 null', async () => {
  const fetchesBefore = searchUpstream.requests.length
  const session = await openChat(chatCommand('读网页', { tools: { web: true } }))
  const events = await drain(session)
  const start = events.find((event) => event.type === 'tool_start')
  assert.ok(start)
  if (start.type === 'tool_start') {
    assert.equal(start.tool, 'web_fetch')
    // tool_start 里是模型给的原始网址
    assert.deepEqual(start.input, { url: 'https://example.com/page#part' })
  }
  const end = events.find((event) => event.type === 'tool_end')
  assert.ok(end)
  if (end.type === 'tool_end') {
    assert.equal(end.status, 'done')
    assert.equal(end.sources, null)
    // 来源登记用去掉 #fragment 的网址
    assert.deepEqual(end.pages, [{ url: 'https://example.com/page', title: '页面标题' }])
  }
  const requests = searchUpstream.requests.slice(fetchesBefore)
  assert.equal(requests[0].path, '/v1/tools/fetch')
  assert.deepEqual(requests[0].body, { url: 'https://example.com/page' })
  assert.equal(events.at(-1)?.type, 'done')
})

test('搜索密钥无效：tool_end 收尾后发 search_unavailable，不再调模型', async () => {
  const before = upstream.requests.length
  const session = await openChat(chatCommand('搜索密钥失效', { tools: { web: true } }))
  const events = await drain(session)
  assert.equal(events[0].type, 'start')
  assert.equal(events[1].type, 'title')
  const end = events.find((event) => event.type === 'tool_end')
  assert.ok(end)
  if (end.type === 'tool_end') {
    assert.equal(end.status, 'error')
    assert.equal(end.output, 'web_search 失败：搜索服务返回 401（密钥无效）')
  }
  const error = events.at(-1)
  assert.equal(error?.type, 'error')
  if (error?.type === 'error') {
    assert.equal(error.kind, 'search_unavailable')
    // 接口说明里带着打码的密钥，不往外传
    assert.equal(error.message, 'web_search 失败：搜索服务返回 401（密钥无效）')
    assert.equal(error.message.includes('search-e2e-key'), false)
  }
  assert.equal(
    events.some((event) => event.type === 'done'),
    false
  )
  // 只调了一次模型，没有进入重试
  assert.equal(upstream.requests.length, before + 1)
})

test('一次返回两个工具调用：正文在调用前，按顺序执行并各自带来源', async () => {
  const session = await openChat(chatCommand('两个搜索', { tools: { web: true } }))
  const events = await drain(session)
  const types = events.map((event) => event.type)
  const textStart = types.indexOf('text_start')
  const toolStart = types.indexOf('tool_start')
  assert.ok(textStart >= 0 && textStart < toolStart)

  const starts = events.filter((event) => event.type === 'tool_start')
  assert.equal(starts.length, 2)
  assert.deepEqual(
    starts.map((event) => (event.type === 'tool_start' ? event.input : null)),
    [{ query: '第一个' }, { query: '第二个' }]
  )
  // 正文 0，两个工具依次 1、2，第二步正文 3
  assert.deepEqual(
    starts.map((event) => (event.type === 'tool_start' ? event.index : -1)),
    [1, 2]
  )
  const ends = events.filter((event) => event.type === 'tool_end')
  assert.equal(ends.length, 2)
  for (const end of ends) {
    if (end.type === 'tool_end') {
      assert.equal(end.status, 'done')
      assert.equal(end.sources?.length, 2)
    }
  }

  const done = events.at(-1)
  assert.ok(done)
  if (done.type !== 'done') {
    return
  }
  assert.equal(done.replay.length, 4)
  const results = done.replay.filter(
    (item) => (item as Record<string, unknown>).role === 'toolResult'
  ) as Record<string, unknown>[]
  assert.equal(results.length, 2)
  // 两个搜索命中的是同一批网址，编号沿用 1、2
  for (const result of results) {
    const text = (result.content as { text: string }[])[0].text
    assert.match(text, /\[1\] 结果一/)
    assert.match(text, /\[2\] 结果二/)
  }
})

test('v4-pro 开思考多步：搜索后读网页，回放带思考块和签名，不报 400', async () => {
  const session = await openChat(
    chatCommand('两步搜索', {
      model: { provider: 'DeepSeek', name: 'DeepSeek V4 Pro' },
      reasoning: 'high',
      tools: { web: true },
    })
  )
  const events = await drain(session)
  const starts = events.filter((event) => event.type === 'tool_start')
  assert.deepEqual(
    starts.map((event) => (event.type === 'tool_start' ? event.tool : '')),
    ['web_search', 'web_fetch']
  )
  const done = events.at(-1)
  assert.ok(done)
  if (done.type !== 'done') {
    return
  }
  assert.equal(done.replay.length, 5)

  // 最后一次上游请求以 toolResult 结尾，思考开着；最后一条 assistant 带 tool_use，
  // 必须有同一个模型产出的 thinking 块，否则 Anthropic 兼容端点会 400。
  const finalRequest = upstream.requests.find(
    (item) =>
      JSON.stringify(item.body).includes('toolu_two_2') &&
      JSON.stringify(item.body).includes('tool_result')
  )?.body
  assert.ok(finalRequest)
  assert.equal((finalRequest.thinking as { type?: string }).type, 'enabled')
  const messages = finalRequest.messages as Array<Record<string, unknown>>
  const assistants = messages.filter((item) => item.role === 'assistant')
  const lastAssistant = assistants.at(-1)
  assert.ok(lastAssistant)
  const blocks = lastAssistant.content as Record<string, unknown>[]
  const thinking = blocks.find((block) => block.type === 'thinking')
  assert.equal(thinking?.signature, 'sig-search')
  assert.equal(
    blocks.some((block) => block.type === 'tool_use' && block.id === 'toolu_two_2'),
    true
  )
  const last = messages.at(-1)
  assert.equal(last?.role, 'user')
  assert.match(JSON.stringify(last), /tool_result/)
})
