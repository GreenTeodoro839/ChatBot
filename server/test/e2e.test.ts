import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { serve } from '@hono/node-server'
import type { ChatEvent, ChatRequest, ReplayItem } from '../../shared/protocol.ts'
import { createTurnRegistry, type TurnRegistry } from '../src/chat/turns.ts'
import { loadConfig } from '../src/config.ts'
import { createApp } from '../src/http/app.ts'
import { createLogger } from '../src/log.ts'
import { createModelRegistry } from '../src/providers/registry.ts'
import {
  lastUserText,
  replyWithError,
  replyWithText,
  sleep,
  startFakeUpstream,
  startMessage,
  writeEvent,
  type FakeUpstream,
} from './fake-upstream.ts'

/** 端到端：真实的服务 + 本地假上游（Anthropic Messages 的 SSE）。 */

type SlowConnection = { closed: boolean }

let upstream: FakeUpstream
let server: Server
let baseUrl: string
let cookie: string
let turns: TurnRegistry
let workDir: string
const slowConnections: SlowConnection[] = []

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
    await replyWithText(res, {
      model,
      text: '你好，我是助手。',
      ...(thinking?.type === 'enabled' ? { thinking: '先想一想再回答。', signature: 'sig-1' } : {}),
      inputTokens: 10,
      outputTokens: 7,
    })
  })

  workDir = mkdtempSync(path.join(tmpdir(), 'chatbot-e2e-'))
  writeFileSync(path.join(workDir, 'api.key'), 'e2e-api-key\n')
  writeFileSync(
    path.join(workDir, 'config.yaml'),
    `
listen: 127.0.0.1:0
dataDir: ./data
auth:
  password: e2e-secret
providers:
  - id: deepseek
    name: DeepSeek
    api: anthropic-messages
    baseUrl: ${upstream.url}
    apiKeyFile: ./api.key
    models:
      - id: deepseek-flash
      - id: deepseek-v4-pro
limits:
  idleMs: 1000
`
  )
  const config = await loadConfig(path.join(workDir, 'config.yaml'))
  const registry = await createModelRegistry(config)
  turns = createTurnRegistry()
  const app = createApp({
    config,
    registry,
    turns,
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
})

after(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve) => {
    server.close(() => resolve())
  })
  await upstream.close()
  rmSync(workDir, { recursive: true, force: true })
})

const chatRequest = (text: string, overrides: Partial<ChatRequest> = {}): ChatRequest => ({
  sessionId: 'session-e2e',
  replyId: `reply-${Math.random().toString(36).slice(2)}`,
  model: { provider: 'deepseek', id: 'deepseek-flash' },
  reasoning: 'off',
  tools: { web: false, sandbox: false },
  client: { timeZone: 'Asia/Shanghai', locale: 'zh-CN', reminder: '今天是 2026-11-28，星期六' },
  history: [],
  question: { text, images: [], files: [] },
  ...overrides,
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
  request: ChatRequest,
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

test('登录后聊天拿到完整事件序列，关着思考', async () => {
  const session = await openChat(chatRequest('你好'))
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
    assert.equal(start.model.provider, 'deepseek')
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
})

test('开着思考：有思考事件和签名，多轮把 replay 原样带回', async () => {
  const session = await openChat(chatRequest('想个问题', { reasoning: 'high' }))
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

  const second = await openChat(
    chatRequest('继续', {
      reasoning: 'high',
      history: [
        {
          user: { text: '想个问题', images: [], files: [] },
          assistant: { replay, text: '你好，我是助手。' },
        },
      ],
    })
  )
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

test('生成中调用停止接口：204，流直接结束，不发 done 或 error', async () => {
  const session = await openChat(chatRequest('slow stop'))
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
})

test('浏览器断开连接后上游请求被中止', async () => {
  const session = await openChat(chatRequest('slow disconnect'))
  assert.equal((await session.next())?.type, 'start')
  assert.equal((await session.next())?.type, 'title')
  assert.equal((await session.next())?.type, 'text_start')
  assert.equal((await session.next())?.type, 'text_delta')

  const before = slowConnections.filter((record) => record.closed).length
  session.abort()
  await waitFor(() => slowConnections.filter((record) => record.closed).length > before)
  await waitFor(() => turns.size() === 0)
})

test('上游停滞超过 idleMs：中止上游并报 provider_error', async () => {
  const session = await openChat(chatRequest('slow idle'))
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
    const session = await openChat(chatRequest(question))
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
  }
})

test('模型不在列表里时在流里报 model_not_found，不请求上游', async () => {
  const before = upstream.requests.length
  const session = await openChat(
    chatRequest('不存在的模型', { model: { provider: 'deepseek', id: 'nope' } })
  )
  const events = await drain(session)
  assert.deepEqual(
    events.map((event) => event.type),
    ['start', 'title', 'error']
  )
  const error = events.at(-1)
  if (error?.type === 'error') {
    assert.equal(error.kind, 'model_not_found')
  }
  assert.equal(upstream.requests.length, before)
})

test('deepseek-v4-pro 走同一个供应商', async () => {
  const session = await openChat(
    chatRequest('用 pro 回答', {
      model: { provider: 'deepseek', id: 'deepseek-v4-pro' },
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
auth:
  password: shutdown-secret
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

  const session = await openChat(chatRequest('slow shutdown'), childBase, childCookie)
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
