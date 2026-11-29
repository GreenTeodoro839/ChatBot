import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { serve } from '@hono/node-server'
import type { HttpBindings } from '@hono/node-server'
import type { ChatCommand, ChatEvent } from '../../shared/protocol.ts'
import type {
  AssistantMessage,
  FileAttachment,
  Session,
  UserMessage,
} from '../../shared/session.ts'
import { createTurnRegistry, type TurnRegistry } from '../src/chat/turns.ts'
import { applyChatCommand } from '../src/chat/operations.ts'
import type { Config } from '../src/config.ts'
import { createApp } from '../src/http/app.ts'
import { createLogger } from '../src/log.ts'
import { createModelRegistry } from '../src/providers/registry.ts'
import { userDir } from '../src/storage/files.ts'
import { createSessionStore, type SessionStore } from '../src/storage/sessions.ts'
import { replyWithText, startFakeUpstream } from './fake-upstream.ts'

/** 用户操作改出来的消息树、只发操作的聊天请求，以及接上实时输出的流。 */

const NOW = 50_000
const MODEL = { provider: 'deepseek', id: 'deepseek-flash' }
const CLIENT = { timeZone: 'Asia/Shanghai', locale: 'zh-CN', reminder: '今天是 2026-11-29' }
const quiet = createLogger(() => undefined)

const fakeEnv = {
  incoming: { socket: { remoteAddress: '10.0.0.1', encrypted: false } },
  outgoing: {},
} as unknown as HttpBindings

const file = (id: string): FileAttachment => ({
  id,
  name: `${id}.txt`,
  size: 1,
  isImage: false,
  mimeType: 'text/plain',
})

const userMessage = (id: string, content: string, files: FileAttachment[] = []): UserMessage => ({
  id,
  role: 'user',
  content,
  files,
  createdAt: 1,
})

const assistantMessage = (
  id: string,
  parentId: string,
  text: string,
  extra: Partial<AssistantMessage> = {}
): AssistantMessage => ({
  id,
  role: 'assistant',
  createdAt: 2,
  model: MODEL,
  thinking: false,
  search: false,
  sandbox: false,
  replay: [{ role: 'assistant', content: [{ type: 'text', text }] }],
  status: 'done',
  stopReason: 'end_turn',
  blocks: [{ type: 'text', text }],
  parentId,
  ...extra,
})

const settings = {
  model: MODEL,
  reasoning: 'off' as const,
  tools: { web: false, sandbox: false },
  client: CLIENT,
}

const withStore = async (fn: (store: SessionStore) => void): Promise<void> => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chatbot-operations-'))
  const store = createSessionStore(userDir(dir))
  try {
    fn(store)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

test('发送：新会话的提问和占位回复逐字段正确', () => {
  withStore((store) => {
    const question = userMessage('q1', '你好')
    const command: ChatCommand = {
      ...settings,
      op: 'send',
      sessionId: 's1',
      replyId: 'r1',
      question,
    }
    const result = applyChatCommand(store, command, NOW)
    assert.equal(result.ok, true)
    if (!result.ok) {
      return
    }
    assert.deepEqual(result.value.history, [])
    assert.deepEqual(result.value.question, { text: '你好', images: [], files: [] })
    assert.deepEqual(store.get('s1'), {
      id: 's1',
      title: '',
      createdAt: NOW,
      updatedAt: NOW,
      rootMessageId: 'q1',
      messages: [
        {
          id: 'q1',
          role: 'user',
          content: '你好',
          files: [],
          createdAt: 1,
          parentId: null,
          selectedChildId: 'r1',
        },
        {
          id: 'r1',
          role: 'assistant',
          createdAt: NOW,
          model: MODEL,
          thinking: false,
          search: false,
          sandbox: false,
          replay: null,
          status: 'pending',
          blocks: [],
          parentId: 'q1',
        },
      ],
    })
  })
})

test('重新生成：在两轮会话的最后一条回答下新增占位，旧分支保留', () => {
  withStore((store) => {
    const seed: Session = {
      id: 's2',
      title: '两轮',
      createdAt: 1,
      updatedAt: 2,
      rootMessageId: 'q1',
      messages: [
        {
          ...userMessage('q1', '第一问'),
          parentId: null,
          selectedChildId: 'a1',
        },
        assistantMessage('a1', 'q1', '第一答', { selectedChildId: 'q2' }),
        { ...userMessage('q2', '第二问'), createdAt: 3, parentId: 'a1', selectedChildId: 'a2' },
        assistantMessage('a2', 'q2', '第二答'),
      ],
    }
    store.save(seed)

    const command: ChatCommand = {
      ...settings,
      op: 'regenerate',
      sessionId: 's2',
      replyId: 'r-new',
    }
    const result = applyChatCommand(store, command, NOW)
    assert.equal(result.ok, true)
    if (!result.ok) {
      return
    }
    assert.deepEqual(result.value.history, [
      {
        user: { text: '第一问', images: [], files: [] },
        assistant: {
          replay: seed.messages[1].role === 'assistant' ? seed.messages[1].replay : null,
          text: '第一答',
        },
      },
    ])
    assert.deepEqual(result.value.question, { text: '第二问', images: [], files: [] })

    assert.deepEqual(store.get('s2'), {
      ...seed,
      updatedAt: NOW,
      messages: [
        { ...userMessage('q1', '第一问'), parentId: null, selectedChildId: 'a1' },
        assistantMessage('a1', 'q1', '第一答', { selectedChildId: 'q2' }),
        {
          ...userMessage('q2', '第二问'),
          createdAt: 3,
          parentId: 'a1',
          selectedChildId: 'r-new',
        },
        assistantMessage('a2', 'q2', '第二答'),
        {
          id: 'r-new',
          role: 'assistant',
          createdAt: NOW,
          model: MODEL,
          thinking: false,
          search: false,
          sandbox: false,
          replay: null,
          status: 'pending',
          blocks: [],
          parentId: 'q2',
        },
      ],
    })
  })
})

test('编辑提问：同一父消息下新增提问版本和占位，沿用原提问的附件', () => {
  withStore((store) => {
    const seed: Session = {
      id: 's3',
      title: '两轮',
      createdAt: 1,
      updatedAt: 2,
      rootMessageId: 'q1',
      messages: [
        { ...userMessage('q1', '第一问', [file('f1')]), parentId: null, selectedChildId: 'a1' },
        assistantMessage('a1', 'q1', '第一答', { selectedChildId: 'q2' }),
        { ...userMessage('q2', '第二问'), createdAt: 3, parentId: 'a1', selectedChildId: 'a2' },
        assistantMessage('a2', 'q2', '第二答'),
      ],
    }
    store.save(seed)

    const command: ChatCommand = {
      ...settings,
      op: 'edit',
      sessionId: 's3',
      messageId: 'q1',
      replyId: 'r-new',
      // 请求里的附件会被原提问的附件替换
      question: userMessage('q-new', '改过的第一问', [file('other')]),
    }
    const result = applyChatCommand(store, command, NOW)
    assert.equal(result.ok, true)
    if (!result.ok) {
      return
    }
    assert.deepEqual(result.value.history, [])
    assert.deepEqual(result.value.question, {
      text: '改过的第一问',
      images: [],
      files: [{ fileId: 'f1', name: 'f1.txt', size: 1 }],
    })

    assert.deepEqual(store.get('s3'), {
      ...seed,
      updatedAt: NOW,
      rootMessageId: 'q-new',
      messages: [
        { ...userMessage('q1', '第一问', [file('f1')]), parentId: null, selectedChildId: 'a1' },
        assistantMessage('a1', 'q1', '第一答', { selectedChildId: 'q2' }),
        { ...userMessage('q2', '第二问'), createdAt: 3, parentId: 'a1', selectedChildId: 'a2' },
        assistantMessage('a2', 'q2', '第二答'),
        {
          id: 'q-new',
          role: 'user',
          content: '改过的第一问',
          files: [file('f1')],
          createdAt: 1,
          parentId: null,
          selectedChildId: 'r-new',
        },
        {
          id: 'r-new',
          role: 'assistant',
          createdAt: NOW,
          model: MODEL,
          thinking: false,
          search: false,
          sandbox: false,
          replay: null,
          status: 'pending',
          blocks: [],
          parentId: 'q-new',
        },
      ],
    })
  })
})

test('操作校验：会话不存在 404，消息不在当前路径上 400', () => {
  withStore((store) => {
    const regenerate: ChatCommand = {
      ...settings,
      op: 'regenerate',
      sessionId: 'missing',
      replyId: 'r',
    }
    assert.deepEqual(applyChatCommand(store, regenerate, NOW), {
      ok: false,
      status: 404,
      message: '会话不存在',
    })
    const edit: ChatCommand = {
      ...settings,
      op: 'edit',
      sessionId: 'missing',
      messageId: 'q1',
      replyId: 'r',
      question: userMessage('q2', '改'),
    }
    assert.equal(applyChatCommand(store, edit, NOW).ok, false)

    const seed: Session = {
      id: 's4',
      title: '',
      createdAt: 1,
      updatedAt: 2,
      rootMessageId: 'q1',
      messages: [
        { ...userMessage('q1', '问'), parentId: null, selectedChildId: 'a1' },
        assistantMessage('a1', 'q1', '答', { selectedChildId: 'q2' }),
        // 另一个版本，没被选中，不在当前路径上
        assistantMessage('a-other', 'q1', '别的答'),
        { ...userMessage('q2', '再问'), createdAt: 3, parentId: 'a1', selectedChildId: 'a2' },
        assistantMessage('a2', 'q2', '再答'),
      ],
    }
    store.save(seed)

    const sibling: ChatCommand = {
      ...settings,
      op: 'regenerate',
      sessionId: 's4',
      messageId: 'a-other',
      replyId: 'r',
    }
    assert.deepEqual(applyChatCommand(store, sibling, NOW), {
      ok: false,
      status: 400,
      message: '消息不在当前路径上',
    })

    const notUser: ChatCommand = {
      ...settings,
      op: 'edit',
      sessionId: 's4',
      messageId: 'a1',
      replyId: 'r',
      question: userMessage('q3', '改'),
    }
    assert.equal(applyChatCommand(store, notUser, NOW).ok, false)
    // 失败的请求没有改会话
    assert.deepEqual(store.get('s4'), seed)
  })
})

type Context = {
  app: ReturnType<typeof createApp>
  sessions: SessionStore
  turns: TurnRegistry
  server: Server
  baseUrl: string
  dataDir: string
}

const withApp = async (
  upstreamUrl: string,
  fn: (context: Context) => Promise<void>
): Promise<void> => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'chatbot-operations-http-'))
  const config: Config = {
    path: '/tmp/config.yaml',
    listen: { host: '127.0.0.1', port: 0 },
    dataDir,
    staticDir: null,
    auth: null,
    providers: [
      {
        id: 'deepseek',
        name: 'DeepSeek',
        api: 'anthropic-messages',
        baseUrl: upstreamUrl,
        apiKey: 'test-key',
        models: [{ id: 'deepseek-flash' }],
      },
    ],
    search: null,
    fetch: { provider: 'deepseek' },
    sandbox: { image: 'chatbot-sandbox:local', pidsLimit: 1024, idleMs: 1_800_000 },
    limits: {},
  }
  const registry = await createModelRegistry(config)
  const sessions = createSessionStore(userDir(dataDir))
  const turns = createTurnRegistry()
  const app = createApp({
    config,
    registry,
    turns,
    sessions,
    logger: quiet,
    staticRoot: null,
    now: () => NOW,
  })
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }) as Server
  if (!server.listening) {
    await new Promise<void>((resolve) => {
      server.once('listening', () => resolve())
    })
  }
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  try {
    await fn({ app, sessions, turns, server, baseUrl: `http://127.0.0.1:${port}`, dataDir })
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
    sessions.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

const command = (sessionId: string, text: string): ChatCommand => ({
  ...settings,
  op: 'send',
  sessionId,
  replyId: `reply-${Math.random().toString(36).slice(2)}`,
  question: userMessage(`question-${Math.random().toString(36).slice(2)}`, text),
})

type Sse = {
  events: ChatEvent[]
  next: () => Promise<ChatEvent | null>
  cancel: () => void
}

const openSse = async (response: Response): Promise<Sse> => {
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
  return {
    events,
    next,
    cancel: () => {
      void reader.cancel()
    },
  }
}

const drain = async (sse: Sse): Promise<ChatEvent[]> => {
  for (;;) {
    const event = await sse.next()
    if (event === null) {
      return sse.events
    }
  }
}

test('接上实时输出：从头重发再接着发，两个观看者都收到完整的一轮', async () => {
  const upstream = await startFakeUpstream(async ({ res }) => {
    await replyWithText(res, {
      model: 'deepseek-flash',
      text: '第一段第二段第三段',
      parts: 3,
      delayMs: 120,
    })
  })
  try {
    await withApp(upstream.url, async ({ app, sessions }) => {
      const request = command('stream-s1', '慢慢回答')
      const response = await app.request(
        '/api/chat',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(request),
        },
        fakeEnv
      )
      assert.equal(response.status, 200)
      const first = await openSse(response)
      const start = await first.next()
      assert.equal(start?.type, 'start')
      assert.equal((await first.next())?.type, 'title')
      assert.equal((await first.next())?.type, 'text_start')
      const delta = await first.next()
      assert.equal(delta?.type, 'text_delta')
      const turnId = start?.type === 'start' ? start.turnId : ''
      assert.notEqual(turnId, '')

      // 另一个观看者接上来：先收到已经发出的 start / title / text_start / text_delta
      const attachResponse = await app.request(
        '/api/sessions/stream-s1/stream',
        { headers: { accept: 'text/event-stream' } },
        fakeEnv
      )
      assert.equal(attachResponse.status, 200)
      assert.equal(attachResponse.headers.get('content-type'), 'text/event-stream; charset=utf-8')
      assert.equal(attachResponse.headers.get('x-accel-buffering'), 'no')
      const second = await openSse(attachResponse)
      const replay = await second.next()
      assert.equal(replay?.type, 'start')
      if (replay?.type === 'start') {
        assert.equal(replay.turnId, turnId)
      }
      assert.equal((await second.next())?.type, 'title')
      assert.equal((await second.next())?.type, 'text_start')
      assert.equal((await second.next())?.type, 'text_delta')

      // 两个观看者都收到 done，正文完整
      const [firstEvents, secondEvents] = await Promise.all([drain(first), drain(second)])
      assert.equal(firstEvents.at(-1)?.type, 'done')
      assert.equal(secondEvents.at(-1)?.type, 'done')
      const textOf = (events: ChatEvent[]): string =>
        events.flatMap((event) => (event.type === 'text_delta' ? [event.delta] : [])).join('')
      assert.equal(textOf(secondEvents), '第一段第二段第三段')
      assert.equal(textOf(firstEvents), '第一段第二段第三段')

      // 流结束后回复已经写好
      const stored = sessions.get('stream-s1')
      assert.ok(stored)
      const reply = stored.messages.find((message) => message.id === request.replyId)
      assert.equal(reply?.role, 'assistant')
      if (reply?.role === 'assistant') {
        assert.equal(reply.status, 'done')
      }
    })
  } finally {
    await upstream.close()
  }
})

test('会话在轮次中途被删掉后，这一轮结束不会把它写回来', async () => {
  const upstream = await startFakeUpstream(async ({ res }) => {
    await replyWithText(res, {
      model: 'deepseek-flash',
      text: '一二三',
      parts: 3,
      delayMs: 120,
    })
  })
  try {
    await withApp(upstream.url, async ({ app, sessions, turns }) => {
      const request = command('gone-s1', '慢慢答')
      const response = await app.request(
        '/api/chat',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(request),
        },
        fakeEnv
      )
      const sse = await openSse(response)
      for (;;) {
        const event = await sse.next()
        if (event?.type === 'text_delta') {
          break
        }
      }
      // 模拟导入替换掉这一行；不经过 DELETE，所以这一轮不会被中止
      sessions.remove('gone-s1')
      const events = await drain(sse)
      assert.equal(events.at(-1)?.type, 'done')
      const deadline = Date.now() + 3000
      while (turns.isRunning('gone-s1') && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      assert.equal(turns.isRunning('gone-s1'), false)
      // 这一轮照常跑完，但不会把删掉的会话写回来
      assert.equal(sessions.get('gone-s1'), null)
    })
  } finally {
    await upstream.close()
  }
})

test('接上实时输出：没有进行中的一轮时 404，观看者离开只丢掉他自己', async () => {
  const upstream = await startFakeUpstream(async ({ res }) => {
    await replyWithText(res, {
      model: 'deepseek-flash',
      text: '一二三四',
      parts: 4,
      delayMs: 120,
    })
  })
  try {
    await withApp(upstream.url, async ({ app, turns }) => {
      const idle = await app.request('/api/sessions/nothing/stream', {}, fakeEnv)
      assert.equal(idle.status, 404)

      const request = command('stream-s2', '再回答一次')
      const response = await app.request(
        '/api/chat',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(request),
        },
        fakeEnv
      )
      const first = await openSse(response)
      // 等到有多余的事件可重发
      for (;;) {
        const event = await first.next()
        if (event?.type === 'text_delta') {
          break
        }
      }
      const attachResponse = await app.request('/api/sessions/stream-s2/stream', {}, fakeEnv)
      assert.equal(attachResponse.status, 200)
      const second = await openSse(attachResponse)
      // 第二个观看者看了一条就断开
      assert.equal((await second.next())?.type, 'start')
      second.cancel()

      const events = await drain(first)
      assert.equal(events.at(-1)?.type, 'done')
      // 这一轮照常结束，观众离开不影响
      const deadline = Date.now() + 3000
      while (turns.isRunning('stream-s2') && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      assert.equal(turns.isRunning('stream-s2'), false)
    })
  } finally {
    await upstream.close()
  }
})
