import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { HttpBindings } from '@hono/node-server'
import type { ProviderStreams } from '@earendil-works/pi-ai'
import type { ChatCommand, ModelRef, SessionSummary } from '../../shared/protocol.ts'
import type { AssistantMessage, Session, UserMessage } from '../../shared/session.ts'
import { createTurnRegistry, type TurnRegistry } from '../src/chat/turns.ts'
import type { Config } from '../src/config.ts'
import { createApp } from '../src/http/app.ts'
import { createLogger } from '../src/log.ts'
import { createModelRegistry } from '../src/providers/registry.ts'
import { workspaceDir } from '../src/sandbox/types.ts'
import { userDir } from '../src/storage/files.ts'
import { createSessionStore, type SessionStore } from '../src/storage/sessions.ts'
import { FakeSandboxManager } from './fake-sandbox.ts'
import { replyWithText, sleep, startFakeUpstream, writeEvent } from './fake-upstream.ts'

/** 会话、附件删除和导入的 HTTP 路由，以及 /api/chat 的 409。 */

const fakeApi = {} as unknown as ProviderStreams
const logger = createLogger(() => undefined)

const fakeEnv = {
  incoming: { socket: { remoteAddress: '10.0.0.1', encrypted: false } },
  outgoing: {},
} as unknown as HttpBindings

const makeConfig = (dataDir: string, baseUrl: string): Config => ({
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
      baseUrl,
      apiKey: 'test-key',
      models: [{ id: 'deepseek-flash' }],
    },
  ],
  search: null,
  fetch: { provider: 'deepseek' },
  sandbox: { image: 'chatbot-sandbox:local', pidsLimit: 1024, idleMs: 1_800_000 },
  limits: {},
})

type Context = {
  app: ReturnType<typeof createApp>
  sessions: SessionStore
  turns: TurnRegistry
  dataDir: string
  manager: FakeSandboxManager | null
}

type ContextOptions = {
  baseUrl?: string
  /** 聊天要走真实的 provider 适配器时设为 false */
  fakeApi?: boolean
  now?: () => number
  /** 注入假的沙箱管理器，测试提交导入时清理工作区 */
  sandbox?: boolean
}

const withContext = async (
  options: ContextOptions,
  fn: (context: Context) => Promise<void>
): Promise<void> => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'chatbot-http-sessions-'))
  const config = makeConfig(dataDir, options.baseUrl ?? 'http://127.0.0.1:1')
  const registry =
    options.fakeApi === false
      ? await createModelRegistry(config)
      : await createModelRegistry(config, {
          loadApi: async () => fakeApi,
          lookupBuiltin: () => undefined,
        })
  const sessions = createSessionStore(userDir(dataDir))
  const turns = createTurnRegistry()
  const manager =
    options.sandbox === true ? new FakeSandboxManager({ userDir: userDir(dataDir) }) : null
  const app = createApp({
    config,
    registry,
    turns,
    sessions,
    logger,
    staticRoot: null,
    ...(manager === null ? {} : { sandbox: manager }),
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  try {
    await fn({ app, sessions, turns, dataDir, manager })
  } finally {
    sessions.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

type FileSpec = { id: string }

const userMessage = (id: string, content = id, files: FileSpec[] = []): UserMessage => ({
  id,
  role: 'user',
  content,
  createdAt: 1,
  files: files.map((file) => ({
    id: file.id,
    name: `${file.id}.txt`,
    size: 1,
    isImage: false,
    mimeType: 'text/plain',
  })),
})

const assistantMessage = (id: string, status: AssistantMessage['status']): AssistantMessage => ({
  id,
  role: 'assistant',
  createdAt: 2,
  model: { name: 'deepseek-flash' },
  thinking: false,
  search: false,
  replay: null,
  status,
  blocks: [],
})

const makeSession = (id: string, title = id, files: FileSpec[][] = []): Session => ({
  id,
  title,
  createdAt: 1000,
  updatedAt: 2000,
  messages: files.map((list, index) => userMessage(`${id}-m${index}`, `问题 ${index}`, list)),
})

const jsonRequest = (method: string, body: unknown) => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

const uploadFile = (data: string) => ({
  method: 'PUT',
  headers: { 'x-file-name': encodeURIComponent('x.txt'), 'content-type': 'text/plain' },
  body: data,
})

const summaryOf = (id: string, title = id): SessionSummary => ({
  id,
  title,
  createdAt: 1000,
  updatedAt: 2000,
})

const waitFor = async (predicate: () => boolean, timeoutMs = 5000): Promise<void> => {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('等待超时')
    }
    await sleep(10)
  }
}

const chatCommand = (sessionId: string): ChatCommand => ({
  op: 'send',
  sessionId,
  replyId: 'reply-1',
  model: { name: 'DeepSeek V4.1 Flash' },
  reasoning: 'off',
  tools: { web: false },
  client: { timeZone: 'Asia/Shanghai', locale: 'zh-CN', reminder: '今天是 2026-11-29' },
  question: userMessage('question-1', '你好'),
})

test('会话：写入、读取、列表、改标题、删除', async () => {
  await withContext({}, async ({ app, sessions }) => {
    const session = makeSession('s1', '标题')
    sessions.save(session)

    const get = await app.request('/api/sessions/s1', {}, fakeEnv)
    assert.equal(get.status, 200)
    assert.deepEqual(await get.json(), session)

    const list = await app.request('/api/sessions', {}, fakeEnv)
    assert.deepEqual(await list.json(), { sessions: [summaryOf('s1', '标题')] })

    const patch = await app.request(
      '/api/sessions/s1',
      jsonRequest('PATCH', { title: '改名' }),
      fakeEnv
    )
    assert.equal(patch.status, 204)
    const renamed = (await (await app.request('/api/sessions/s1', {}, fakeEnv)).json()) as {
      title: string
    }
    assert.equal(renamed.title, '改名')

    const del = await app.request('/api/sessions/s1', { method: 'DELETE' }, fakeEnv)
    assert.equal(del.status, 204)
    assert.equal((await app.request('/api/sessions/s1', {}, fakeEnv)).status, 404)
    // 已经不存在的会话再删一次也是 204
    const again = await app.request('/api/sessions/s1', { method: 'DELETE' }, fakeEnv)
    assert.equal(again.status, 204)
    assert.deepEqual(await (await app.request('/api/sessions', {}, fakeEnv)).json(), {
      sessions: [],
    })
  })
})

test('PUT 已经移除', async () => {
  await withContext({}, async ({ app }) => {
    const put = await app.request(
      '/api/sessions/s1',
      jsonRequest('PUT', { rev: 0, session: makeSession('s1') }),
      fakeEnv
    )
    assert.equal(put.status, 404)
  })
})

test('GET：没有进行中的一轮时把没收尾的回复标成 stopped 并写回', async () => {
  await withContext({ now: () => 9000 }, async ({ app, sessions }) => {
    const session: Session = {
      id: 's1',
      title: '半截',
      createdAt: 1000,
      updatedAt: 2000,
      messages: [userMessage('u1'), assistantMessage('a1', 'streaming')],
      rootMessageId: 'u1',
    }
    session.messages[0].selectedChildId = 'a1'
    session.messages[1].parentId = 'u1'
    sessions.save(session)

    const get = await app.request('/api/sessions/s1', {}, fakeEnv)
    assert.equal(get.status, 200)
    const body = (await get.json()) as Session
    const reply = body.messages[1]
    assert.equal(reply.role, 'assistant')
    if (reply.role === 'assistant') {
      assert.equal(reply.status, 'stopped')
    }
    // 写回之后库里也是 stopped
    const stored = sessions.get('s1')
    assert.ok(stored)
    const storedReply = stored.messages[1]
    assert.equal(storedReply.role, 'assistant')
    if (storedReply.role === 'assistant') {
      assert.equal(storedReply.status, 'stopped')
    }
  })
})

test('GET：有进行中的一轮时不收尾', async () => {
  await withContext({}, async ({ app, sessions, turns }) => {
    const session: Session = {
      id: 's1',
      title: '',
      createdAt: 1000,
      updatedAt: 2000,
      messages: [userMessage('u1'), assistantMessage('a1', 'streaming')],
      rootMessageId: 'u1',
    }
    sessions.save(session)
    const turnId = 'turn-1'
    assert.equal(turns.claim(turnId, 's1', new AbortController()), true)

    const get = await app.request('/api/sessions/s1', {}, fakeEnv)
    const body = (await get.json()) as Session
    const reply = body.messages[1]
    assert.equal(reply.role, 'assistant')
    if (reply.role === 'assistant') {
      assert.equal(reply.status, 'streaming')
    }
    turns.remove(turnId)
  })
})

const legacySession = (id: string): Session => ({
  id,
  title: '旧会话',
  createdAt: 1000,
  updatedAt: 2000,
  rootMessageId: 'u1',
  messages: [
    { ...userMessage('u1', '问题'), parentId: null, selectedChildId: 'a1' },
    {
      ...assistantMessage('a1', 'done'),
      parentId: 'u1',
      model: { provider: 'deepseek', id: 'deepseek-flash' } as unknown as ModelRef,
    },
    {
      ...assistantMessage('a2', 'done'),
      parentId: 'u1',
      model: { provider: 'gone', id: 'nope' } as unknown as ModelRef,
    },
    { ...assistantMessage('a3', 'done'), parentId: 'u1', model: null },
  ],
})

const modelsOf = (session: Session): unknown[] =>
  ['a1', 'a2', 'a3'].map((id) => {
    const message = session.messages.find((item) => item.id === id)
    return message?.role === 'assistant' ? message.model : undefined
  })

test('GET：旧会话的 model 换成名字，不在配置里的是 null，各个分支都换、库不变', async () => {
  await withContext({}, async ({ app, sessions }) => {
    sessions.save(legacySession('legacy'))
    const before = JSON.parse(JSON.stringify(sessions.get('legacy'))) as unknown

    const get = await app.request('/api/sessions/legacy', {}, fakeEnv)
    assert.equal(get.status, 200)
    const body = (await get.json()) as Session
    assert.deepEqual(modelsOf(body), [{ name: 'deepseek-flash' }, null, null])
    // 读完之后数据库里那一行没变，还是旧形状
    assert.deepEqual(sessions.get('legacy'), before)
  })
})

test('select：旧会话的 model 也换成名字', async () => {
  await withContext({}, async ({ app, sessions }) => {
    sessions.save(legacySession('legacy'))

    const select = await app.request(
      '/api/sessions/legacy/select',
      jsonRequest('POST', { messageId: 'a2' }),
      fakeEnv
    )
    assert.equal(select.status, 200)
    const body = (await select.json()) as Session
    assert.deepEqual(modelsOf(body), [{ name: 'deepseek-flash' }, null, null])
  })
})

test('POST /api/sessions/:id/select：切换版本返回改完的会话，不在路径上 400', async () => {
  await withContext({}, async ({ app, sessions }) => {
    const session: Session = {
      id: 's1',
      title: '版本',
      createdAt: 1000,
      updatedAt: 2000,
      messages: [
        { ...userMessage('u1', '问题'), parentId: null, selectedChildId: 'a1' },
        { ...assistantMessage('a1', 'done'), parentId: 'u1' },
        { ...assistantMessage('a2', 'done'), parentId: 'u1' },
      ],
      rootMessageId: 'u1',
    }
    sessions.save(session)

    const select = await app.request(
      '/api/sessions/s1/select',
      jsonRequest('POST', { messageId: 'a2' }),
      fakeEnv
    )
    assert.equal(select.status, 200)
    // 逐字段和原来前端 selectVersion 的结果一致：只改父消息的 selectedChildId
    assert.deepEqual(await select.json(), {
      ...session,
      messages: [
        { ...userMessage('u1', '问题'), parentId: null, selectedChildId: 'a2' },
        { ...assistantMessage('a1', 'done'), parentId: 'u1' },
        { ...assistantMessage('a2', 'done'), parentId: 'u1' },
      ],
    })
    assert.deepEqual(sessions.get('s1'), {
      ...session,
      messages: [
        { ...userMessage('u1', '问题'), parentId: null, selectedChildId: 'a2' },
        { ...assistantMessage('a1', 'done'), parentId: 'u1' },
        { ...assistantMessage('a2', 'done'), parentId: 'u1' },
      ],
    })

    const missing = await app.request(
      '/api/sessions/s1/select',
      jsonRequest('POST', { messageId: 'nope' }),
      fakeEnv
    )
    assert.equal(missing.status, 400)
    assert.deepEqual(await missing.json(), {
      error: { message: '消息不在当前路径上', kind: 'bad_request' },
    })

    const notFound = await app.request(
      '/api/sessions/missing/select',
      jsonRequest('POST', { messageId: 'a2' }),
      fakeEnv
    )
    assert.equal(notFound.status, 404)

    const badBody = await app.request(
      '/api/sessions/s1/select',
      jsonRequest('POST', { messageId: 1 }),
      fakeEnv
    )
    assert.equal(badBody.status, 400)
  })
})

test('删除会话只删没人引用的附件，共用的那份还在', async () => {
  await withContext({}, async ({ app, sessions }) => {
    assert.equal((await app.request('/api/files/f1', uploadFile('一'), fakeEnv)).status, 204)
    assert.equal((await app.request('/api/files/f2', uploadFile('二'), fakeEnv)).status, 204)
    sessions.save(makeSession('a', 'a', [[{ id: 'f1' }]]))
    sessions.save(makeSession('b', 'b', [[{ id: 'f1' }, { id: 'f2' }]]))

    await app.request('/api/sessions/a', { method: 'DELETE' }, fakeEnv)
    assert.equal((await app.request('/api/files/f1', {}, fakeEnv)).status, 200)

    await app.request('/api/sessions/b', { method: 'DELETE' }, fakeEnv)
    assert.equal((await app.request('/api/files/f1', {}, fakeEnv)).status, 404)
    assert.equal((await app.request('/api/files/f2', {}, fakeEnv)).status, 404)
  })
})

test('导入：暂存会话和附件、回填 MIME、提交替换旧数据', async () => {
  await withContext({}, async ({ app, sessions }) => {
    // 提交前的旧会话和旧附件；shared 在导入后仍被新会话引用
    await app.request('/api/files/old', uploadFile('旧'), fakeEnv)
    await app.request('/api/files/shared', uploadFile('共用'), fakeEnv)
    sessions.save(makeSession('old', '旧会话', [[{ id: 'shared' }, { id: 'old' }]]))

    const created = await app.request('/api/imports', { method: 'POST' }, fakeEnv)
    assert.equal(created.status, 200)
    const { id: importId } = (await created.json()) as { id: string }
    assert.match(importId, /^[0-9a-f-]+$/)

    const staged = await app.request(
      `/api/imports/${importId}/sessions`,
      jsonRequest('POST', [makeSession('i1', '导入的会话', [[{ id: 'shared' }, { id: 'new' }]])]),
      fakeEnv
    )
    assert.equal(staged.status, 204)

    const uploaded = await app.request(
      `/api/imports/${importId}/files/new`,
      uploadFile('新'),
      fakeEnv
    )
    assert.equal(uploaded.status, 204)

    const patched = await app.request(
      `/api/imports/${importId}/sessions`,
      jsonRequest('PATCH', {
        types: { shared: 'image/png', new: 'image/png' },
        sessionIds: ['i1'],
      }),
      fakeEnv
    )
    assert.equal(patched.status, 204)

    const committed = await app.request(
      `/api/imports/${importId}/commit`,
      { method: 'POST' },
      fakeEnv
    )
    assert.equal(committed.status, 200)
    assert.deepEqual(await committed.json(), {
      sessions: [summaryOf('i1', '导入的会话')],
    })

    const list = (await (await app.request('/api/sessions', {}, fakeEnv)).json()) as {
      sessions: SessionSummary[]
    }
    assert.deepEqual(
      list.sessions.map((summary) => summary.id),
      ['i1']
    )
    assert.equal((await app.request('/api/sessions/old', {}, fakeEnv)).status, 404)
    assert.equal((await app.request('/api/files/old', {}, fakeEnv)).status, 404)
    // 导入后没人引用的才删；新会话还引用 shared
    assert.equal((await app.request('/api/files/shared', {}, fakeEnv)).status, 200)
    assert.equal((await app.request('/api/files/new', {}, fakeEnv)).status, 200)

    const stored = (await (await app.request('/api/sessions/i1', {}, fakeEnv)).json()) as Session
    const first = stored.messages[0]
    assert.equal(first.role, 'user')
    if (first.role === 'user') {
      assert.deepEqual(
        first.files.map((file) => file.mimeType),
        ['image/png', 'image/png']
      )
    }

    // 导入时写了引用，删除这份会话时附件跟着删掉
    await app.request('/api/sessions/i1', { method: 'DELETE' }, fakeEnv)
    assert.equal((await app.request('/api/files/shared', {}, fakeEnv)).status, 404)
    assert.equal((await app.request('/api/files/new', {}, fakeEnv)).status, 404)
  })
})

test('导入提交替换全部：删掉不再存在的会话的容器和工作区，空暂存就是删除全部对话', async () => {
  await withContext({ sandbox: true }, async ({ app, sessions, dataDir, manager }) => {
    assert.ok(manager)
    const user = userDir(dataDir)
    sessions.save(makeSession('gone', '要删的'))
    const goneDir = path.join(workspaceDir(user, 'gone'), 'files')
    mkdirSync(goneDir, { recursive: true })
    writeFileSync(path.join(goneDir, 'note.txt'), 'x')

    // 提交一份新的归档，gone 不在里面
    const first = (await (
      await app.request('/api/imports', { method: 'POST' }, fakeEnv)
    ).json()) as { id: string }
    await app.request(
      `/api/imports/${first.id}/sessions`,
      jsonRequest('POST', [makeSession('kept', '留下的')]),
      fakeEnv
    )
    const committed = await app.request(
      `/api/imports/${first.id}/commit`,
      { method: 'POST' },
      fakeEnv
    )
    assert.equal(committed.status, 200)
    assert.deepEqual(manager.removed, ['gone'])
    assert.equal(existsSync(path.join(workspaceDir(user, 'gone'))), false)
    // 归档里有的 kept 不算删除
    assert.equal(manager.removed.includes('kept'), false)

    // 没有暂存会话的提交就是删除全部对话
    const second = (await (
      await app.request('/api/imports', { method: 'POST' }, fakeEnv)
    ).json()) as { id: string }
    const cleared = await app.request(
      `/api/imports/${second.id}/commit`,
      { method: 'POST' },
      fakeEnv
    )
    assert.equal(cleared.status, 200)
    assert.deepEqual((await cleared.json()) as { sessions: SessionSummary[] }, { sessions: [] })
    assert.deepEqual([...manager.removed].sort(), ['gone', 'kept'])
  })
})

test('导入提交时归档里同 id 的会话保留容器和工作区', async () => {
  await withContext({ sandbox: true }, async ({ app, sessions, dataDir, manager }) => {
    assert.ok(manager)
    const user = userDir(dataDir)
    sessions.save(makeSession('keep', '原来的'))
    const keepDir = path.join(workspaceDir(user, 'keep'), 'files')
    mkdirSync(keepDir, { recursive: true })
    writeFileSync(path.join(keepDir, 'installed.txt'), 'pip 装过的东西')

    const created = (await (
      await app.request('/api/imports', { method: 'POST' }, fakeEnv)
    ).json()) as { id: string }
    await app.request(
      `/api/imports/${created.id}/sessions`,
      jsonRequest('POST', [makeSession('keep', '导入的')]),
      fakeEnv
    )
    const committed = await app.request(
      `/api/imports/${created.id}/commit`,
      { method: 'POST' },
      fakeEnv
    )
    assert.equal(committed.status, 200)
    assert.deepEqual(manager.removed, [])
    assert.equal(sessions.get('keep')?.title, '导入的')
    assert.equal(existsSync(path.join(keepDir, 'installed.txt')), true)
  })
})

test('导入：id 不是当前的返回 404，同一批重复 id 返回 409', async () => {
  await withContext({}, async ({ app }) => {
    const first = (await (
      await app.request('/api/imports', { method: 'POST' }, fakeEnv)
    ).json()) as { id: string }
    const second = (await (
      await app.request('/api/imports', { method: 'POST' }, fakeEnv)
    ).json()) as { id: string }
    assert.notEqual(first.id, second.id)

    const old = await app.request(
      `/api/imports/${first.id}/sessions`,
      jsonRequest('POST', [makeSession('s1')]),
      fakeEnv
    )
    assert.equal(old.status, 404)

    const duplicate = await app.request(
      `/api/imports/${second.id}/sessions`,
      jsonRequest('POST', [makeSession('s1'), makeSession('s1')]),
      fakeEnv
    )
    assert.equal(duplicate.status, 409)

    const notArray = await app.request(
      `/api/imports/${second.id}/sessions`,
      jsonRequest('POST', { sessions: [] }),
      fakeEnv
    )
    assert.equal(notArray.status, 400)

    // id 要能当工作区目录名
    const badId = await app.request(
      `/api/imports/${second.id}/sessions`,
      jsonRequest('POST', [makeSession('a:b')]),
      fakeEnv
    )
    assert.equal(badId.status, 400)
    assert.deepEqual(await badId.json(), {
      error: { message: '会话 id 不合法', kind: 'bad_request' },
    })

    const commitOld = await app.request(
      `/api/imports/${first.id}/commit`,
      { method: 'POST' },
      fakeEnv
    )
    assert.equal(commitOld.status, 404)
  })
})

test(
  'POST /api/chat：同一个会话第二次返回 409，DELETE 中止并等这一轮收尾',
  { timeout: 15_000 },
  async () => {
    const upstream = await startFakeUpstream(async ({ res, closed }) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.flushHeaders()
      writeEvent(res, 'message_start', {
        type: 'message_start',
        message: {
          id: 'msg_slow',
          type: 'message',
          role: 'assistant',
          model: 'deepseek-flash',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      })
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
      res.end()
    })
    try {
      await withContext({ baseUrl: upstream.url, fakeApi: false }, async ({ app, turns }) => {
        const first = await app.request(
          '/api/chat',
          jsonRequest('POST', chatCommand('s1')),
          fakeEnv
        )
        assert.equal(first.status, 200)
        const drained = first.text()
        await waitFor(() => turns.isRunning('s1'))

        const second = await app.request(
          '/api/chat',
          jsonRequest('POST', chatCommand('s1')),
          fakeEnv
        )
        assert.equal(second.status, 409)
        assert.deepEqual(await second.json(), {
          error: { message: '这个会话正在生成回复' },
        })

        const del = await app.request('/api/sessions/s1', { method: 'DELETE' }, fakeEnv)
        assert.equal(del.status, 204)
        // 路由等这一轮在 finally 里释放之后才返回
        assert.equal(turns.isRunning('s1'), false)
        await drained
      })
    } finally {
      await upstream.close()
    }
  }
)

test('POST /api/chat：会话不存在 404，消息不在当前路径上 400，都不开流', async () => {
  await withContext({}, async ({ app, sessions, turns }) => {
    const base = {
      model: { name: 'deepseek-flash' },
      reasoning: 'off',
      tools: { web: false },
      client: { timeZone: 'Asia/Shanghai', locale: 'zh-CN', reminder: '今天是 2026-11-29' },
      replyId: 'reply-x',
    }
    const missing = await app.request(
      '/api/chat',
      jsonRequest('POST', { ...base, op: 'regenerate', sessionId: 'missing' }),
      fakeEnv
    )
    assert.equal(missing.status, 404)
    assert.deepEqual(await missing.json(), { error: { message: '会话不存在' } })

    sessions.save({
      id: 's1',
      title: '',
      createdAt: 1,
      updatedAt: 2,
      rootMessageId: 'q1',
      messages: [
        { ...userMessage('q1'), parentId: null, selectedChildId: 'a1' },
        { ...assistantMessage('a1', 'done'), parentId: 'q1' },
      ],
    })
    const bad = await app.request(
      '/api/chat',
      jsonRequest('POST', {
        ...base,
        op: 'edit',
        sessionId: 's1',
        messageId: 'nope',
        question: userMessage('q2', '改'),
      }),
      fakeEnv
    )
    assert.equal(bad.status, 400)
    assert.deepEqual(await bad.json(), {
      error: { message: '消息不在当前路径上', kind: 'bad_request' },
    })
    // 失败的请求释放了会话
    assert.equal(turns.size(), 0)
  })
})

test('POST /api/chat：停止之后能马上开始下一轮', async () => {
  const upstream = await startFakeUpstream(async ({ res }) => {
    await replyWithText(res, { model: 'deepseek-flash', text: '你好。' })
  })
  try {
    await withContext({ baseUrl: upstream.url, fakeApi: false }, async ({ app }) => {
      const first = await app.request('/api/chat', jsonRequest('POST', chatCommand('s1')), fakeEnv)
      assert.equal(first.status, 200)
      await first.text()

      const second = await app.request('/api/chat', jsonRequest('POST', chatCommand('s1')), fakeEnv)
      assert.equal(second.status, 200)
      await second.text()
    })
  } finally {
    await upstream.close()
  }
})
