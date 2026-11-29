import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { HttpBindings } from '@hono/node-server'
import type { ProviderStreams } from '@earendil-works/pi-ai'
import type { ChatRequest, SessionSummary } from '../../shared/protocol.ts'
import { createTurnRegistry, type TurnRegistry } from '../src/chat/turns.ts'
import type { Config } from '../src/config.ts'
import { createApp } from '../src/http/app.ts'
import { createLogger } from '../src/log.ts'
import { createModelRegistry } from '../src/providers/registry.ts'
import { userDir } from '../src/storage/files.ts'
import {
  createSessionStore,
  DELETED_SESSION_TTL_MS,
  type SessionStore,
} from '../src/storage/sessions.ts'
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
}

type ContextOptions = {
  baseUrl?: string
  /** 聊天要走真实的 provider 适配器时设为 false */
  fakeApi?: boolean
  now?: () => number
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
  const sessions = createSessionStore(
    userDir(dataDir),
    options.now === undefined ? {} : { now: options.now }
  )
  const turns = createTurnRegistry()
  const app = createApp({
    config,
    registry,
    turns,
    sessions,
    logger,
    staticRoot: null,
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  try {
    await fn({ app, sessions, turns, dataDir })
  } finally {
    sessions.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

type FileSpec = { id: string }

const makeSession = (
  id: string,
  title = id,
  files: FileSpec[][] = []
): Record<string, unknown> => ({
  id,
  title,
  createdAt: 1000,
  updatedAt: 2000,
  messages: files.map((list, index) => ({
    id: `${id}-m${index}`,
    role: 'user',
    content: `问题 ${index}`,
    createdAt: index,
    files: list.map((file) => ({
      id: file.id,
      name: `${file.id}.txt`,
      size: 1,
      isImage: false,
      mimeType: 'text/plain',
    })),
  })),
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

const chatRequest = (sessionId: string): ChatRequest => ({
  sessionId,
  replyId: 'reply-1',
  model: { provider: 'deepseek', id: 'deepseek-flash' },
  reasoning: 'off',
  tools: { web: false, sandbox: false },
  client: { timeZone: 'Asia/Shanghai', locale: 'zh-CN', reminder: '今天是 2026-11-29' },
  history: [],
  question: { text: '你好', images: [], files: [] },
})

test('会话：保存、读取、列表、改标题、删除', async () => {
  await withContext({}, async ({ app }) => {
    const session = makeSession('s1', '标题')
    const put = await app.request(
      '/api/sessions/s1',
      jsonRequest('PUT', { rev: 0, session }),
      fakeEnv
    )
    assert.equal(put.status, 200)
    assert.deepEqual(await put.json(), { rev: 1 })

    const get = await app.request('/api/sessions/s1', {}, fakeEnv)
    assert.equal(get.status, 200)
    assert.deepEqual(await get.json(), { rev: 1, session })

    const list = await app.request('/api/sessions', {}, fakeEnv)
    assert.deepEqual(await list.json(), { sessions: [summaryOf('s1', '标题')] })

    const patch = await app.request(
      '/api/sessions/s1',
      jsonRequest('PATCH', { title: '改名' }),
      fakeEnv
    )
    assert.equal(patch.status, 204)
    const renamed = (await (await app.request('/api/sessions/s1', {}, fakeEnv)).json()) as {
      rev: number
      session: { title: string }
    }
    assert.equal(renamed.rev, 1)
    assert.equal(renamed.session.title, '改名')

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

test('PUT：rev 对不上返回 412 且不覆盖；id 或字段不对返回 400', async () => {
  await withContext({}, async ({ app }) => {
    const first = makeSession('s1', '第一版')
    await app.request('/api/sessions/s1', jsonRequest('PUT', { rev: 0, session: first }), fakeEnv)
    const stale = await app.request(
      '/api/sessions/s1',
      jsonRequest('PUT', { rev: 0, session: makeSession('s1', '第二版') }),
      fakeEnv
    )
    assert.equal(stale.status, 412)
    const stored = (await (await app.request('/api/sessions/s1', {}, fakeEnv)).json()) as {
      rev: number
      session: { title: string }
    }
    assert.equal(stored.rev, 1)
    assert.equal(stored.session.title, '第一版')

    const mismatched = await app.request(
      '/api/sessions/s1',
      jsonRequest('PUT', { rev: 0, session: makeSession('other') }),
      fakeEnv
    )
    assert.equal(mismatched.status, 400)

    const badTitle = await app.request(
      '/api/sessions/s1',
      jsonRequest('PUT', { rev: 1, session: { ...first, title: 1 } }),
      fakeEnv
    )
    assert.equal(badTitle.status, 400)

    const badRev = await app.request(
      '/api/sessions/s1',
      jsonRequest('PUT', { rev: -1, session: first }),
      fakeEnv
    )
    assert.equal(badRev.status, 400)

    const badId = await app.request(
      '/api/sessions/_bad',
      jsonRequest('PUT', { rev: 0, session: makeSession('_bad') }),
      fakeEnv
    )
    assert.equal(badId.status, 400)
  })
})

test('删除后的 10 分钟内 PUT 返回 410，过了保护期可以重新保存', async () => {
  let clock = 10_000
  await withContext({ now: () => clock }, async ({ app }) => {
    await app.request(
      '/api/sessions/s1',
      jsonRequest('PUT', { rev: 0, session: makeSession('s1') }),
      fakeEnv
    )
    await app.request('/api/sessions/s1', { method: 'DELETE' }, fakeEnv)
    const blocked = await app.request(
      '/api/sessions/s1',
      jsonRequest('PUT', { rev: 0, session: makeSession('s1') }),
      fakeEnv
    )
    assert.equal(blocked.status, 410)
    clock += DELETED_SESSION_TTL_MS
    const accepted = await app.request(
      '/api/sessions/s1',
      jsonRequest('PUT', { rev: 0, session: makeSession('s1') }),
      fakeEnv
    )
    assert.equal(accepted.status, 200)
    assert.deepEqual(await accepted.json(), { rev: 1 })
  })
})

test('删除会话只删没人引用的附件，共用的那份还在', async () => {
  await withContext({}, async ({ app }) => {
    assert.equal((await app.request('/api/files/f1', uploadFile('一'), fakeEnv)).status, 204)
    assert.equal((await app.request('/api/files/f2', uploadFile('二'), fakeEnv)).status, 204)
    await app.request(
      '/api/sessions/a',
      jsonRequest('PUT', { rev: 0, session: makeSession('a', 'a', [[{ id: 'f1' }]]) }),
      fakeEnv
    )
    await app.request(
      '/api/sessions/b',
      jsonRequest('PUT', {
        rev: 0,
        session: makeSession('b', 'b', [[{ id: 'f1' }, { id: 'f2' }]]),
      }),
      fakeEnv
    )

    await app.request('/api/sessions/a', { method: 'DELETE' }, fakeEnv)
    assert.equal((await app.request('/api/files/f1', {}, fakeEnv)).status, 200)

    await app.request('/api/sessions/b', { method: 'DELETE' }, fakeEnv)
    assert.equal((await app.request('/api/files/f1', {}, fakeEnv)).status, 404)
    assert.equal((await app.request('/api/files/f2', {}, fakeEnv)).status, 404)
  })
})

test('导入：暂存会话和附件、回填 MIME、提交替换旧数据', async () => {
  await withContext({}, async ({ app }) => {
    // 提交前的旧会话和旧附件；shared 在导入后仍被新会话引用
    await app.request('/api/files/old', uploadFile('旧'), fakeEnv)
    await app.request('/api/files/shared', uploadFile('共用'), fakeEnv)
    await app.request(
      '/api/sessions/old',
      jsonRequest('PUT', {
        rev: 0,
        session: makeSession('old', '旧会话', [[{ id: 'shared' }, { id: 'old' }]]),
      }),
      fakeEnv
    )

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

    const stored = (await (await app.request('/api/sessions/i1', {}, fakeEnv)).json()) as {
      rev: number
      session: { messages: { files: { id: string; mimeType: string }[] }[] }
    }
    assert.equal(stored.rev, 1)
    assert.deepEqual(
      stored.session.messages[0].files.map((file) => file.mimeType),
      ['image/png', 'image/png']
    )

    // 导入时写了引用，删除这份会话时附件跟着删掉
    await app.request('/api/sessions/i1', { method: 'DELETE' }, fakeEnv)
    assert.equal((await app.request('/api/files/shared', {}, fakeEnv)).status, 404)
    assert.equal((await app.request('/api/files/new', {}, fakeEnv)).status, 404)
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

    // id 要能当工作区目录名，和 PUT 的路径校验一致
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
          jsonRequest('POST', chatRequest('s1')),
          fakeEnv
        )
        assert.equal(first.status, 200)
        const drained = first.text()
        await waitFor(() => turns.isRunning('s1'))

        const second = await app.request(
          '/api/chat',
          jsonRequest('POST', chatRequest('s1')),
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

test('POST /api/chat：停止之后能马上开始下一轮', async () => {
  const upstream = await startFakeUpstream(async ({ res }) => {
    await replyWithText(res, { model: 'deepseek-flash', text: '你好。' })
  })
  try {
    await withContext({ baseUrl: upstream.url, fakeApi: false }, async ({ app }) => {
      const first = await app.request('/api/chat', jsonRequest('POST', chatRequest('s1')), fakeEnv)
      assert.equal(first.status, 200)
      await first.text()

      const second = await app.request('/api/chat', jsonRequest('POST', chatRequest('s1')), fakeEnv)
      assert.equal(second.status, 200)
      await second.text()
    })
  } finally {
    await upstream.close()
  }
})
