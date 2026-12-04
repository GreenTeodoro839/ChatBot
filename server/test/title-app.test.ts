import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { serve } from '@hono/node-server'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { ChatCommand, ChatEvent, ReasoningLevel } from '../../shared/protocol.ts'
import type { FileAttachment, Session, UserMessage } from '../../shared/session.ts'
import {
  createTitleRuntime,
  generateTitleWithModel,
  TITLE_SYSTEM_PROMPT,
  type TitleGenerator,
} from '../src/chat/title.ts'
import { createTurnRegistry, type TurnRegistry } from '../src/chat/turns.ts'
import { loadConfig } from '../src/config.ts'
import { createApp } from '../src/http/app.ts'
import { createLogger } from '../src/log.ts'
import { createModelRegistry, type ModelRegistry } from '../src/providers/registry.ts'
import { createUserStore } from '../src/users/store.ts'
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
import { disabledAutoMemory } from './disabled-memory.ts'

/** 自动标题的 app 集成：假上游、真实 registry、真实 SSE。 */

let upstream: FakeUpstream
let server: Server
let baseUrl: string
let cookie: string
let workDir: string
let registry: ModelRegistry
let turns: TurnRegistry
let titleImpl: TitleGenerator
let titleRequests: number
let titleBodies: Record<string, unknown>[]
let titleMode: 'ok' | 'error' | 'empty'
let titleDelayMs: number
let titleGate: Promise<void> | null

const quiet = createLogger(() => undefined)
const modelName = 'title-test-model'
const providerName = 'DeepSeek'
const model = { provider: providerName, name: modelName }
let sequence = 0
const newId = (prefix: string): string => `${prefix}-${process.pid}-${++sequence}`

const systemText = (body: Record<string, unknown>): string => {
  const system = body.system
  if (typeof system === 'string') {
    return system
  }
  if (Array.isArray(system)) {
    return system
      .map((part) =>
        typeof part === 'object' &&
        part !== null &&
        typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : ''
      )
      .join('')
  }
  return ''
}

const isTitleRequest = (body: Record<string, unknown>): boolean =>
  systemText(body).includes(TITLE_SYSTEM_PROMPT)

const userMessage = (text: string, files: FileAttachment[] = []): UserMessage => ({
  id: newId('question'),
  role: 'user',
  content: text,
  files,
  createdAt: Date.now(),
})

const settings = {
  model,
  reasoning: 'off' as ReasoningLevel,
  tools: { web: false },
  client: { timeZone: 'Asia/Shanghai', locale: 'zh-CN', reminder: '' },
}

type SseSession = {
  response: Response
  events: ChatEvent[]
  next: () => Promise<ChatEvent | null>
  abort: () => void
}

const openChat = async (command: ChatCommand): Promise<SseSession> => {
  const controller = new AbortController()
  const response = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(command),
    signal: controller.signal,
  })
  assert.equal(response.status, 200)
  const reader = response.body?.getReader()
  assert.ok(reader)
  const decoder = new TextDecoder()
  const events: ChatEvent[] = []
  let buffer = ''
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
        buffer += decoder.decode(value, { stream: true })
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
        continue
      }
      const event = JSON.parse(data) as ChatEvent
      events.push(event)
      return event
    }
  }
  return { response, events, next, abort: () => controller.abort() }
}

const drain = async (session: SseSession): Promise<ChatEvent[]> => {
  for (;;) {
    if ((await session.next()) === null) {
      return session.events
    }
  }
}

const getSession = async (id: string): Promise<Session> => {
  const response = await fetch(`${baseUrl}/api/sessions/${id}`, { headers: { cookie } })
  assert.equal(response.status, 200)
  return (await response.json()) as Session
}

const waitFor = async (condition: () => boolean, timeoutMs = 3000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('等待条件超时')
    }
    await sleep(10)
  }
}

const sendCommand = (text: string, sessionId = newId('session')): ChatCommand => ({
  op: 'send',
  sessionId,
  question: userMessage(text),
  replyId: newId('reply'),
  ...settings,
})

before(async () => {
  upstream = await startFakeUpstream(async ({ request, res, closed }) => {
    const body = request.body
    if (isTitleRequest(body)) {
      titleRequests += 1
      titleBodies.push(body)
      if (titleMode === 'error') {
        replyWithError(res, 500, 'title failed')
        return
      }
      if (titleGate !== null) {
        await titleGate
      }
      if (titleDelayMs > 0) {
        await sleep(titleDelayMs)
      }
      await replyWithText(res, {
        model: typeof body.model === 'string' ? body.model : modelName,
        text: titleMode === 'empty' ? '' : '正式标题',
        parts: 1,
      })
      return
    }
    const text = lastUserText(body)
    if (text.startsWith('err500')) {
      replyWithError(res, 500, 'boom')
      return
    }
    if (text.startsWith('slow')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.flushHeaders()
      startMessage(res, typeof body.model === 'string' ? body.model : modelName)
      writeEvent(res, 'content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      })
      writeEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: '先写一段' },
      })
      await closed
      res.end()
      return
    }
    await replyWithText(res, {
      model: typeof body.model === 'string' ? body.model : modelName,
      text: `回答：${text}`,
      parts: 1,
    })
  })

  workDir = mkdtempSync(path.join(tmpdir(), 'chatbot-title-app-'))
  writeFileSync(path.join(workDir, 'api.key'), 'title-test-key\n')
  writeFileSync(
    path.join(workDir, 'config.yaml'),
    `
listen: 127.0.0.1:0
dataDir: ./data
providers:
  - id: deepseek
    name: ${providerName}
    api: anthropic-messages
    baseUrl: ${upstream.url}
    apiKeyFile: ./api.key
    models:
      - id: deepseek-flash
        name: ${modelName}
title:
  model: ${modelName}
limits:
  idleMs: 2000
`
  )
  const config = await loadConfig(path.join(workDir, 'config.yaml'))
  registry = await createModelRegistry(config)
  const baseTitle = createTitleRuntime(config, registry, { timeoutMs: 200, log: () => undefined })
  assert.ok(baseTitle)
  titleImpl = baseTitle.generate
  turns = createTurnRegistry()
  const users = createUserStore({ dataDir: config.dataDir })
  const added = await users.add({ name: '甲', password: 'title-secret' })
  assert.equal(added.ok, true)
  const app = createApp({
    config,
    registry,
    users,
    turns,
    title: {
      modelName: baseTitle.modelName,
      generate: (input, signal) => titleImpl(input, signal),
    },
    autoMemory: await disabledAutoMemory(config.dataDir),
    logger: quiet,
    staticRoot: null,
    heartbeatMs: 50,
  })
  server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: config.listen.port }) as Server
  if (!server.listening) {
    await new Promise<void>((resolve) => {
      server.once('listening', resolve)
    })
  }
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  baseUrl = `http://127.0.0.1:${port}`
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'title-secret' }),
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

const resetTitle = (): void => {
  const runtime = createTitleRuntime(
    {
      path: '',
      listen: { host: '127.0.0.1', port: 0 },
      dataDir: workDir,
      staticDir: null,
      providers: [],
      search: null,
      fetch: { provider: 'deepseek' },
      sandbox: { image: 'x', pidsLimit: 1, idleMs: 1 },
      limits: {},
      title: { model: modelName },
    },
    registry,
    { timeoutMs: 200, log: () => undefined }
  )
  assert.ok(runtime)
  titleImpl = runtime.generate
  titleRequests = 0
  titleBodies = []
  titleMode = 'ok'
  titleDelayMs = 0
  titleGate = null
}

test('首轮：临时标题后生成正式标题，正式标题先落盘再在 done 前发出', async () => {
  resetTitle()
  const command = sendCommand('第一问')
  const session = await openChat(command)
  const events = await drain(session)
  const types = events.map((event) => event.type)
  assert.equal(types[0], 'start')
  assert.equal(types[1], 'title')
  assert.equal(events.at(-1)?.type, 'done')
  assert.equal(events.at(-2)?.type, 'title')
  assert.deepEqual(events[1], { type: 'title', title: '第一问' })
  assert.deepEqual(events.at(-2), { type: 'title', title: '正式标题' })
  assert.equal(types.filter((type) => type === 'title').length, 2)
  assert.equal(titleRequests, 1)

  const stored = await getSession(command.sessionId)
  assert.equal(stored.title, '正式标题')
  const body = titleBodies[0]
  assert.match(systemText(body), /会话生成标题/)
  assert.match(lastUserText(body), /第一问/)
  assert.match(lastUserText(body), /回答：第一问/)
  const thinking = body.thinking as { type?: string; budget_tokens?: number } | undefined
  assert.equal(thinking?.type, 'enabled')
  assert.ok((thinking?.budget_tokens ?? 0) > 0)
  assert.equal(body.max_tokens, 1024 + 2048)

  // 第二轮不再生成，也不再发 title。
  const before = titleRequests
  const second = await openChat(sendCommand('第二问', command.sessionId))
  const secondEvents = await drain(second)
  assert.equal(secondEvents.at(-1)?.type, 'done')
  assert.equal(
    secondEvents.some((event) => event.type === 'title'),
    false
  )
  assert.equal(titleRequests, before)
})

test('标题请求失败：主回答仍是 done，保留临时标题，之后不重试', async () => {
  resetTitle()
  titleMode = 'error'
  const command = sendCommand('失败标题')
  const events = await drain(await openChat(command))
  assert.equal(events.at(-1)?.type, 'done')
  assert.equal(
    events.some((event) => event.type === 'title' && event.title === '正式标题'),
    false
  )
  assert.equal((await getSession(command.sessionId)).title, '失败标题')
  assert.equal(titleRequests, 1)

  const second = await drain(await openChat(sendCommand('再问', command.sessionId)))
  assert.equal(second.at(-1)?.type, 'done')
  assert.equal(titleRequests, 1)
  assert.equal((await getSession(command.sessionId)).title, '失败标题')
})

test('标题超时：短超时后保留临时标题，done 照常结束', async () => {
  resetTitle()
  const titleModel = registry.providers[0].models[0]
  titleImpl = (input, signal) =>
    generateTitleWithModel(
      titleModel,
      [],
      (_model, _context, options) =>
        new Promise<AssistantMessage>((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        }),
      input,
      signal,
      { timeoutMs: 30, log: () => undefined }
    )
  const started = Date.now()
  const command = sendCommand('超时标题')
  const events = await drain(await openChat(command))
  assert.ok(Date.now() - started < 1000)
  assert.equal(events.at(-1)?.type, 'done')
  assert.equal(
    events.some((event) => event.type === 'title' && event.title === '正式标题'),
    false
  )
  assert.equal((await getSession(command.sessionId)).title, '超时标题')
})

test('标题请求等待时，手动改名不会被正式标题覆盖，也不发正式事件', async () => {
  resetTitle()
  let startedResolve: () => void = () => undefined
  const started = new Promise<void>((resolve) => {
    startedResolve = resolve
  })
  let releaseResolve: () => void = () => undefined
  const release = new Promise<void>((resolve) => {
    releaseResolve = resolve
  })
  titleImpl = async (_input, signal) => {
    startedResolve()
    await Promise.race([
      release,
      new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true })
      }),
    ])
    if (signal.aborted) {
      return null
    }
    return '正式标题'
  }

  const command = sendCommand('改名前')
  const session = await openChat(command)
  await started
  const patch = await fetch(`${baseUrl}/api/sessions/${command.sessionId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ title: '手动标题' }),
  })
  assert.equal(patch.status, 204)
  releaseResolve()
  const events = await drain(session)
  assert.equal(events.at(-1)?.type, 'done')
  assert.equal(
    events.some((event) => event.type === 'title' && event.title === '正式标题'),
    false
  )
  assert.equal((await getSession(command.sessionId)).title, '手动标题')
})

test('首轮停止：临时标题仍然落盘，不发正式标题', async () => {
  resetTitle()
  const command = sendCommand('slow 停止')
  const session = await openChat(command)
  let start: ChatEvent | null = null
  while (start === null || start.type !== 'start') {
    start = await session.next()
    assert.ok(start)
  }
  const turnId = start.turnId
  assert.equal((await session.next())?.type, 'title')
  assert.equal((await session.next())?.type, 'text_start')
  assert.equal((await session.next())?.type, 'text_delta')
  const stop = await fetch(`${baseUrl}/api/chat/${turnId}/stop`, {
    method: 'POST',
    headers: { cookie },
  })
  assert.equal(stop.status, 204)
  const rest = await drain(session)
  assert.equal(
    rest.some((event) => event.type === 'done' || event.type === 'error'),
    false
  )
  await waitFor(() => turns.size() === 0)
  assert.equal((await getSession(command.sessionId)).title, 'slow 停止')
  assert.equal(titleRequests, 0)
})

test('主回答出错：临时标题仍然落盘，不发正式标题', async () => {
  resetTitle()
  const command = sendCommand('err500 主回答出错')
  const events = await drain(await openChat(command))
  assert.equal(events.at(-1)?.type, 'error')
  assert.equal(
    events.some((event) => event.type === 'title' && event.title === '正式标题'),
    false
  )
  assert.equal((await getSession(command.sessionId)).title, 'err500 主回答出错')
  assert.equal(titleRequests, 0)
})

test('编辑和重新生成不生成标题', async () => {
  resetTitle()
  const command = sendCommand('第一问')
  await drain(await openChat(command))
  const question = command.op === 'send' ? command.question : assert.fail('send')
  assert.equal((await getSession(command.sessionId)).title, '正式标题')
  titleRequests = 0

  const regenerate: ChatCommand = {
    op: 'regenerate',
    sessionId: command.sessionId,
    replyId: newId('reply'),
    ...settings,
  }
  const regenerated = await drain(await openChat(regenerate))
  assert.equal(regenerated.at(-1)?.type, 'done')
  assert.equal(
    regenerated.some((event) => event.type === 'title'),
    false
  )
  assert.equal(titleRequests, 0)

  const edit: ChatCommand = {
    op: 'edit',
    sessionId: command.sessionId,
    messageId: question.id,
    question: userMessage('改后的第一问'),
    replyId: newId('reply'),
    ...settings,
  }
  const edited = await drain(await openChat(edit))
  assert.equal(edited.at(-1)?.type, 'done')
  assert.equal(
    edited.some((event) => event.type === 'title'),
    false
  )
  assert.equal(titleRequests, 0)
  assert.equal((await getSession(command.sessionId)).title, '正式标题')
})

test('标题请求带成本上限 1024，并保持最低推理档', async () => {
  resetTitle()
  await drain(await openChat(sendCommand('成本检查')))
  const body = titleBodies[0] as Record<string, unknown>
  // 1024 的输出上限加上 lowest（low）档 2048 的思考预算，pi-ai 发出 3072。
  assert.equal(body.max_tokens, 1024 + 2048)
  const thinking = body.thinking as { type?: string } | undefined
  assert.equal(thinking?.type, 'enabled')
  assert.equal(titleRequests, 1)
})

test('标题请求等待期间停止：不发 done，临时标题落盘', async () => {
  resetTitle()
  let startedResolve: () => void = () => undefined
  const started = new Promise<void>((resolve) => {
    startedResolve = resolve
  })
  titleImpl = async (_input, signal) => {
    startedResolve()
    if (signal.aborted) {
      return null
    }
    await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => resolve(), { once: true })
    })
    return null
  }

  const command = sendCommand('标题等待停止')
  const session = await openChat(command)
  let start: ChatEvent | null = null
  while (start === null || start.type !== 'start') {
    start = await session.next()
    assert.ok(start)
  }
  await started
  const stop = await fetch(`${baseUrl}/api/chat/${start.turnId}/stop`, {
    method: 'POST',
    headers: { cookie },
  })
  assert.equal(stop.status, 204)
  const events = await drain(session)
  assert.equal(
    events.some((event) => event.type === 'done' || event.type === 'error'),
    false
  )
  await waitFor(() => turns.size() === 0)

  const stored = await getSession(command.sessionId)
  assert.equal(stored.title, '标题等待停止')
  const reply = stored.messages.find((message) => message.id === command.replyId)
  assert.ok(reply)
  assert.equal(reply.role, 'assistant')
  if (reply.role === 'assistant') {
    assert.equal(reply.status, 'stopped')
  }
})
