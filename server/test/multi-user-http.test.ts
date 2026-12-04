import { strict as assert } from 'node:assert'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import type { HttpBindings } from '@hono/node-server'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import type { ChatEvent } from '../../shared/protocol.ts'
import type { Session } from '../../shared/session.ts'
import type { Config } from '../src/config.ts'
import { createApp } from '../src/http/app.ts'
import { createLogger } from '../src/log.ts'
import { createModelRegistry } from '../src/providers/registry.ts'
import { userDir } from '../src/storage/files.ts'
import { syncUploads } from '../src/storage/workspace.ts'
import { ANONYMOUS_USER_ID } from '../src/users/ids.ts'
import { createUserScopes, type UserScope, type UserScopes } from '../src/users/scope.ts'
import { createUserStore, type UserStore } from '../src/users/store.ts'
import {
  lastUserText,
  replyWithText,
  sleep,
  startFakeUpstream,
  type FakeUpstream,
} from './fake-upstream.ts'
import { FakeSandboxManager } from './fake-sandbox.ts'

/**
 * 多用户 HTTP 隔离：会话、附件、记忆、工作区、轮次和导入都只碰登录用户自己的那一份。
 * 模型一侧由假上游驱动；沙箱用假的，不碰 Docker。
 */

const fakeEnv = {
  incoming: { socket: { remoteAddress: '10.0.0.1', encrypted: false } },
  outgoing: {},
} as unknown as HttpBindings

const quiet = createLogger(() => undefined)

const tempDirs: string[] = []
const openHarnesses: Harness[] = []

after(async () => {
  for (const harness of openHarnesses) {
    // 断言失败时也要把假上游关掉，否则测试进程会一直等监听中的端口
    harness.releaseAll()
    harness.scopes.closeStores()
    await harness.upstream.close()
  }
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const makeDir = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chatbot-multi-http-'))
  tempDirs.push(dir)
  return dir
}

type HarnessOptions = {
  /** 建几个用户，默认甲和乙；0 表示没有用户 */
  users?: number
}

type Harness = {
  app: ReturnType<typeof createApp>
  upstream: FakeUpstream
  users: UserStore
  scopes: UserScopes
  dataDir: string
  ids: { first: string; second: string }
  cookies: { first: string; second: string }
  sandboxes: Map<string, FakeSandboxManager>
  /** 放行第 n 个慢请求（从 0 开始） */
  releaseSlow: (index: number) => void
  releaseAll: () => void
  slowCount: () => number
  managerOf: (userId: string) => FakeSandboxManager
  scopeOf: (userId: string) => UserScope
  close: () => Promise<void>
}

const postJson = (body: unknown, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
})

const cookieFrom = (response: Response): string => {
  const raw = response.headers.getSetCookie()[0]
  assert.ok(raw, '响应没有 Set-Cookie')
  return raw.split(';')[0] ?? ''
}

const makeHarness = async (options: HarnessOptions = {}): Promise<Harness> => {
  const wanted = options.users ?? 2
  const releases: (() => void)[] = []
  const upstream = await startFakeUpstream(async ({ request, res }) => {
    const text = lastUserText(request.body)
    if (text.startsWith('慢')) {
      await new Promise<void>((resolve) => {
        releases.push(resolve)
      })
    }
    await replyWithText(res, { model: 'deepseek-flash', text: `回答：${text}`, parts: 1 })
  })
  const dataDir = makeDir()
  const config: Config = {
    path: '/tmp/config.yaml',
    listen: { host: '127.0.0.1', port: 0 },
    dataDir,
    staticDir: null,
    providers: [
      {
        id: 'deepseek',
        name: 'DeepSeek',
        api: 'anthropic-messages',
        baseUrl: upstream.url,
        apiKey: 'test-key',
        models: [{ id: 'deepseek-flash', name: 'deepseek-flash' }],
      },
    ],
    search: null,
    fetch: { provider: 'deepseek' },
    sandbox: { image: 'chatbot-sandbox:local', pidsLimit: 256, idleMs: 1_800_000 },
    limits: { idleMs: 60_000 },
  }
  const registry = await createModelRegistry(config)
  const users = createUserStore({ dataDir })
  const ids = { first: '', second: '' }
  for (let index = 0; index < wanted; index += 1) {
    const name = index === 0 ? '甲' : '乙'
    const password = index === 0 ? 'password-a' : 'password-b'
    const result = await users.add({ name, password })
    assert.equal(result.ok, true)
    const user = users.list().find((item) => item.name === name)
    assert.ok(user)
    if (index === 0) {
      ids.first = user.id
    } else if (index === 1) {
      ids.second = user.id
    }
  }

  const sandboxes = new Map<string, FakeSandboxManager>()
  const scopes = createUserScopes({
    users,
    dataDir,
    createSandbox: (userId) => {
      const manager = new FakeSandboxManager({ userDir: userDir(dataDir, userId) })
      sandboxes.set(userId, manager)
      return manager
    },
    sandboxConfig: { image: 'chatbot-sandbox:local', pidsLimit: 256, idleMs: 1_800_000 },
  })
  scopes.openExisting()
  // 根控制器只回答 Docker 和镜像可不可用
  const rootSandbox = new FakeSandboxManager({
    userDir: userDir(dataDir, ANONYMOUS_USER_ID),
  })
  const app = createApp({
    config,
    registry,
    users,
    scopes,
    sandbox: rootSandbox,
    logger: quiet,
    staticRoot: null,
    heartbeatMs: 50,
  })

  const login = async (password: string): Promise<string> => {
    const response = await app.request('/api/auth/login', postJson({ password }), fakeEnv)
    assert.equal(response.status, 204)
    return cookieFrom(response)
  }
  const cookies = {
    first: wanted >= 1 ? await login('password-a') : '',
    second: wanted >= 2 ? await login('password-b') : '',
  }

  const harness: Harness = {
    app,
    upstream,
    users,
    scopes,
    dataDir,
    ids,
    cookies,
    sandboxes,
    releaseSlow: (index) => {
      releases[index]?.()
    },
    releaseAll: () => {
      for (const release of releases) {
        release()
      }
    },
    slowCount: () => releases.length,
    managerOf: (userId) => {
      const manager = sandboxes.get(userId)
      assert.ok(manager, `没有创建 ${userId} 的沙箱管理器`)
      return manager
    },
    scopeOf: (userId) => scopes.get(userId),
    close: async () => {
      scopes.closeStores()
      await upstream.close()
    },
  }
  openHarnesses.push(harness)
  return harness
}

let sequence = 0
const chatCommand = (sessionId: string, content: string) => {
  sequence += 1
  return {
    op: 'send',
    sessionId,
    replyId: `reply-${sequence}`,
    model: { provider: 'DeepSeek', name: 'deepseek-flash' },
    reasoning: 'off',
    tools: { web: false },
    client: { timeZone: 'UTC', locale: 'zh', reminder: '' },
    question: {
      id: `question-${sequence}`,
      role: 'user',
      content,
      files: [],
      createdAt: Date.now(),
    },
  }
}

type SseReader = {
  next: () => Promise<ChatEvent | null>
  drain: () => Promise<ChatEvent[]>
}

const sseReader = (response: Response): SseReader => {
  assert.ok(response.body)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const next = async (): Promise<ChatEvent | null> => {
    for (;;) {
      const index = buffer.indexOf('\n\n')
      if (index >= 0) {
        const chunk = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        const data = chunk.split('\n').find((line) => line.startsWith('data: '))
        if (data !== undefined) {
          return JSON.parse(data.slice('data: '.length)) as ChatEvent
        }
        continue
      }
      const { done, value } = await reader.read()
      if (done) {
        return null
      }
      buffer += decoder.decode(value, { stream: true })
    }
  }
  return {
    next,
    drain: async () => {
      const events: ChatEvent[] = []
      for (;;) {
        const event = await next()
        if (event === null) {
          return events
        }
        events.push(event)
      }
    },
  }
}

const waitFor = async (check: () => boolean, label: string): Promise<void> => {
  const deadline = Date.now() + 3000
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`等待超时：${label}`)
    }
    await sleep(10)
  }
}

const upload = (app: ReturnType<typeof createApp>, cookie: string, id: string, text: string) =>
  app.request(
    `/api/files/${id}`,
    {
      method: 'PUT',
      headers: {
        cookie,
        'x-file-name': encodeURIComponent('a.txt'),
        'content-type': 'text/plain',
      },
      body: text,
    },
    fakeEnv
  )

test('两个用户的会话、附件、记忆和工作区互看不到', async () => {
  const harness = await makeHarness()
  const { app, cookies, ids } = harness
  assert.notEqual(ids.first, ids.second)
  // 有用户时不会打开匿名的 default
  assert.equal(existsSync(userDir(harness.dataDir, ANONYMOUS_USER_ID)), false)
  assert.throws(() => harness.scopes.get(ANONYMOUS_USER_ID), /匿名/)

  // 同一个附件 id，两边各存各的
  assert.equal((await upload(app, cookies.first, 'shared-file', '甲的内容')).status, 204)
  assert.equal((await upload(app, cookies.second, 'shared-file', '乙的内容')).status, 204)
  const firstFile = await app.request(
    '/api/files/shared-file',
    { headers: { cookie: cookies.first } },
    fakeEnv
  )
  const secondFile = await app.request(
    '/api/files/shared-file',
    { headers: { cookie: cookies.second } },
    fakeEnv
  )
  assert.equal(await firstFile.text(), '甲的内容')
  assert.equal(await secondFile.text(), '乙的内容')

  // 同一个会话 id，只有建它的用户能看到
  const created = await app.request(
    '/api/chat',
    postJson(chatCommand('shared-session', '甲的问题'), { cookie: cookies.first }),
    fakeEnv
  )
  assert.equal(created.status, 200)
  const events = await sseReader(created).drain()
  assert.equal(events.at(-1)?.type, 'done')
  const firstView = await app.request(
    '/api/sessions/shared-session',
    { headers: { cookie: cookies.first } },
    fakeEnv
  )
  assert.equal(firstView.status, 200)
  const secondView = await app.request(
    '/api/sessions/shared-session',
    { headers: { cookie: cookies.second } },
    fakeEnv
  )
  assert.equal(secondView.status, 404)
  const secondList = (await (
    await app.request('/api/sessions', { headers: { cookie: cookies.second } }, fakeEnv)
  ).json()) as { sessions: { id: string }[] }
  assert.deepEqual(secondList.sessions, [])
  const firstList = (await (
    await app.request('/api/sessions', { headers: { cookie: cookies.first } }, fakeEnv)
  ).json()) as { sessions: { id: string }[] }
  assert.deepEqual(
    firstList.sessions.map((session) => session.id),
    ['shared-session']
  )

  // 记忆也是各存各的
  const added = await app.request(
    '/api/memory',
    postJson({ text: '甲的记忆' }, { cookie: cookies.first }),
    fakeEnv
  )
  assert.equal(added.status, 200)
  const firstMemory = (await (
    await app.request('/api/memory', { headers: { cookie: cookies.first } }, fakeEnv)
  ).json()) as { entries: { text: string }[] }
  const secondMemory = (await (
    await app.request('/api/memory', { headers: { cookie: cookies.second } }, fakeEnv)
  ).json()) as { entries: { text: string }[] }
  assert.deepEqual(
    firstMemory.entries.map((entry) => entry.text),
    ['甲的记忆']
  )
  assert.deepEqual(secondMemory.entries, [])

  // 同一个会话 id 的工作区也是分开的
  const firstScope = harness.scopeOf(ids.first)
  const secondScope = harness.scopeOf(ids.second)
  await firstScope.sandbox?.ensure('shared-session')
  await secondScope.sandbox?.ensure('shared-session')
  await firstScope.sandbox?.writeFile('shared-session', 'output/甲.txt', '甲的图')
  await secondScope.sandbox?.writeFile('shared-session', 'output/乙.txt', '乙的图')

  const readWorkspace = (cookie: string, name: string) =>
    app.request(
      `/api/workspaces/shared-session/file?path=${encodeURIComponent(`output/${name}`)}`,
      { headers: { cookie } },
      fakeEnv
    )
  assert.equal(await (await readWorkspace(cookies.first, '甲.txt')).text(), '甲的图')
  assert.equal((await readWorkspace(cookies.first, '乙.txt')).status, 404)
  const secondWorkspace = await readWorkspace(cookies.second, '乙.txt')
  assert.equal(secondWorkspace.status, 200)
  assert.equal(await secondWorkspace.text(), '乙的图')
  assert.equal((await readWorkspace(cookies.second, '甲.txt')).status, 404)

  await harness.close()
})

test('一个用户的附件不会被内联进另一个用户的上下文，也不会硬链接进他的 uploads', async () => {
  const harness = await makeHarness()
  const { app, cookies, ids } = harness
  assert.equal((await upload(app, cookies.first, 'private-file', '只属于甲的内容')).status, 204)

  // 乙建一个会话，历史里引用甲的附件 id
  const created = await app.request(
    '/api/chat',
    postJson(chatCommand('shared-session', '第一问'), { cookie: cookies.second }),
    fakeEnv
  )
  assert.equal(created.status, 200)
  assert.equal((await sseReader(created).drain()).at(-1)?.type, 'done')

  const secondScope = harness.scopeOf(ids.second)
  const stored = secondScope.sessions.get('shared-session')
  assert.ok(stored)
  const firstQuestion = stored.messages.find((message) => message.role === 'user')
  assert.ok(firstQuestion)
  const modified: Session = {
    ...stored,
    messages: stored.messages.map((message) =>
      message.id === firstQuestion.id
        ? {
            ...message,
            files: [
              {
                id: 'private-file',
                name: 'a.txt',
                size: 1,
                isImage: false,
                mimeType: 'text/plain',
              },
            ],
          }
        : message
    ) as Session['messages'],
  }
  secondScope.sessions.save(modified)

  const before = harness.upstream.requests.length
  const second = await app.request(
    '/api/chat',
    postJson(chatCommand('shared-session', '第二问'), { cookie: cookies.second }),
    fakeEnv
  )
  assert.equal(second.status, 200)
  assert.equal((await sseReader(second).drain()).at(-1)?.type, 'done')
  const requests = harness.upstream.requests.slice(before)
  assert.equal(requests.length, 1)
  assert.equal(JSON.stringify(requests[0]?.body).includes('只属于甲的内容'), false)

  // 拿乙的附件目录同步甲的附件 id：乙的库里有，甲的库里没有，不会读出内容
  const secondUploads = await syncUploads(
    { userDir: secondScope.userDir, store: secondScope.files },
    'shared-session',
    [{ fileId: 'private-file', name: 'a.txt', isImage: false }]
  )
  assert.deepEqual(secondUploads, [])
  assert.equal(
    existsSync(path.join(secondScope.userDir, 'workspaces', 'shared-session', 'uploads', 'a.txt')),
    false
  )
  // 甲自己的同步照常
  const firstScope = harness.scopeOf(ids.first)
  const firstUploads = await syncUploads(
    { userDir: firstScope.userDir, store: firstScope.files },
    'shared-session',
    [{ fileId: 'private-file', name: 'a.txt', isImage: false }]
  )
  assert.deepEqual(firstUploads, ['a.txt'])
  assert.equal(
    existsSync(path.join(firstScope.userDir, 'workspaces', 'shared-session', 'uploads', 'a.txt')),
    true
  )

  await harness.close()
})

test('停止、接上另一个用户的生成返回 404；自己的照常', async () => {
  const harness = await makeHarness()
  const { app, cookies } = harness

  const slow = await app.request(
    '/api/chat',
    postJson(chatCommand('session-a', '慢问题'), { cookie: cookies.first }),
    fakeEnv
  )
  assert.equal(slow.status, 200)
  const reader = sseReader(slow)
  const start = await reader.next()
  assert.equal(start?.type, 'start')
  const turnId = start?.type === 'start' ? start.turnId : ''
  assert.ok(turnId)
  await waitFor(() => harness.slowCount() >= 1, '第一个慢请求到达上游')

  // 乙既停不了甲的轮次，也接不上甲的生成
  const deniedStop = await app.request(
    `/api/chat/${turnId}/stop`,
    { method: 'POST', headers: { cookie: cookies.second } },
    fakeEnv
  )
  assert.equal(deniedStop.status, 404)
  const deniedStream = await app.request(
    '/api/sessions/session-a/stream',
    { headers: { cookie: cookies.second } },
    fakeEnv
  )
  assert.equal(deniedStream.status, 404)

  // 甲自己可以停；收尾后发 stopped 的那一轮结束
  const ownStop = await app.request(
    `/api/chat/${turnId}/stop`,
    { method: 'POST', headers: { cookie: cookies.first } },
    fakeEnv
  )
  assert.equal(ownStop.status, 204)
  const events = await reader.drain()
  assert.equal(
    events.some((event) => event.type === 'done'),
    false
  )

  harness.releaseSlow(0)
  await harness.close()
})

test('甲导入历史不影响乙的会话和进行中的生成；同一个会话 id 两人可以同时生成', async () => {
  const harness = await makeHarness()
  const { app, cookies } = harness

  // 乙先跑一轮慢的
  const slow = await app.request(
    '/api/chat',
    postJson(chatCommand('session-b', '慢问题'), { cookie: cookies.second }),
    fakeEnv
  )
  assert.equal(slow.status, 200)
  const slowReader = sseReader(slow)
  assert.equal((await slowReader.next())?.type, 'start')
  await waitFor(() => harness.slowCount() >= 1, '乙的慢请求到达上游')

  // 甲提交一份新的归档
  const begun = (await (
    await app.request(
      '/api/imports',
      { method: 'POST', headers: { cookie: cookies.first } },
      fakeEnv
    )
  ).json()) as { id: string }
  const imported: Session = {
    id: 'imported-a',
    title: '导入的',
    createdAt: 1,
    updatedAt: 2,
    messages: [],
    rootMessageId: null,
  }
  assert.equal(
    (
      await app.request(
        `/api/imports/${begun.id}/sessions`,
        postJson([imported], { cookie: cookies.first }),
        fakeEnv
      )
    ).status,
    204
  )
  const committed = await app.request(
    `/api/imports/${begun.id}/commit`,
    { method: 'POST', headers: { cookie: cookies.first } },
    fakeEnv
  )
  assert.equal(committed.status, 200)
  assert.deepEqual(
    ((await committed.json()) as { sessions: { id: string }[] }).sessions.map(
      (session) => session.id
    ),
    ['imported-a']
  )
  // 乙的会话还在，慢请求也没被中止
  const secondView = await app.request(
    '/api/sessions/session-b',
    { headers: { cookie: cookies.second } },
    fakeEnv
  )
  assert.equal(secondView.status, 200)
  harness.releaseSlow(0)
  const slowEvents = await slowReader.drain()
  assert.equal(slowEvents.at(-1)?.type, 'done')

  // 同一个会话 id，两人各跑一轮，都能开始
  const concurrent = await Promise.all([
    app.request(
      '/api/chat',
      postJson(chatCommand('same-concurrent', '甲并发'), { cookie: cookies.first }),
      fakeEnv
    ),
    app.request(
      '/api/chat',
      postJson(chatCommand('same-concurrent', '乙并发'), { cookie: cookies.second }),
      fakeEnv
    ),
  ])
  for (const response of concurrent) {
    assert.equal(response.status, 200)
  }
  const results = await Promise.all(concurrent.map((response) => sseReader(response).drain()))
  for (const events of results) {
    assert.equal(events.at(-1)?.type, 'done')
  }
  // 两个用户各自看到自己在同一个 id 下的会话
  for (const cookie of [cookies.first, cookies.second]) {
    const view = await app.request(
      '/api/sessions/same-concurrent',
      { headers: { cookie } },
      fakeEnv
    )
    assert.equal(view.status, 200)
  }

  await harness.close()
})

test('改口令、删用户只影响本人；删光用户回到不需要登录', async () => {
  const harness = await makeHarness()
  const { app, cookies, users, scopes, ids, dataDir } = harness

  await users.setPassword(ids.first, 'password-a2')
  assert.equal(
    (await app.request('/api/models', { headers: { cookie: cookies.first } }, fakeEnv)).status,
    401
  )
  assert.equal(
    (await app.request('/api/models', { headers: { cookie: cookies.second } }, fakeEnv)).status,
    200
  )
  const relogin = await app.request(
    '/api/auth/login',
    postJson({ password: 'password-a2' }),
    fakeEnv
  )
  assert.equal(relogin.status, 204)
  const newFirstCookie = cookieFrom(relogin)

  assert.equal((await users.remove(ids.second)).ok, true)
  await scopes.purge(ids.second)
  assert.equal(
    (await app.request('/api/models', { headers: { cookie: cookies.second } }, fakeEnv)).status,
    401
  )
  assert.equal(
    (await app.request('/api/models', { headers: { cookie: newFirstCookie } }, fakeEnv)).status,
    200
  )
  assert.equal(existsSync(userDir(dataDir, ids.second)), false)

  // 删掉最后一个用户，前台又不需要登录了；匿名数据重新打开
  assert.equal((await users.remove(ids.first)).ok, true)
  await scopes.purge(ids.first)
  const status = (await (await app.request('/api/status', {}, fakeEnv)).json()) as {
    authRequired: boolean
    loggedIn: boolean
  }
  assert.deepEqual(status, { authRequired: false, loggedIn: true })
  const sessions = await app.request('/api/sessions', {}, fakeEnv)
  assert.equal(sessions.status, 200)
  assert.equal(existsSync(userDir(dataDir, ANONYMOUS_USER_ID)), true)

  await harness.close()
})

test('没有用户时行为和改动前一致：不登录、共用匿名数据、登录返回空令牌', async () => {
  const harness = await makeHarness({ users: 0 })
  const { app } = harness

  const status = await app.request('/api/status', {}, fakeEnv)
  assert.deepEqual(await status.json(), { authRequired: false, loggedIn: true })

  const login = await app.request('/api/auth/login', postJson({ password: 'anything' }), fakeEnv)
  assert.equal(login.status, 204)
  assert.equal(login.headers.getSetCookie().length, 0)
  const bearer = await app.request(
    '/api/auth/login',
    postJson({ password: 'anything', mode: 'bearer' }),
    fakeEnv
  )
  assert.deepEqual(await bearer.json(), { token: null, expiresAt: null })

  // 不带 Cookie 也能建会话，数据落在 users/default
  const chat = await app.request(
    '/api/chat',
    postJson(chatCommand('anonymous-session', '匿名提问')),
    fakeEnv
  )
  assert.equal(chat.status, 200)
  assert.equal((await sseReader(chat).drain()).at(-1)?.type, 'done')
  assert.equal(existsSync(userDir(harness.dataDir, ANONYMOUS_USER_ID)), true)
  const view = await app.request('/api/sessions/anonymous-session', {}, fakeEnv)
  assert.equal(view.status, 200)

  await harness.close()
})

test('createApp 提供 scopes 时必须同时提供 users，不能另建一份只读的用户表', async () => {
  const dataDir = makeDir()
  const config: Config = {
    path: '/tmp/config.yaml',
    listen: { host: '127.0.0.1', port: 0 },
    dataDir,
    staticDir: null,
    providers: [],
    search: null,
    fetch: { provider: 'deepseek' },
    sandbox: { image: 'chatbot-sandbox:local', pidsLimit: 256, idleMs: 1_800_000 },
    limits: {},
  }
  const registry = await createModelRegistry(config)
  assert.throws(
    () => createApp({ config, registry, scopes: {} as UserScopes }),
    /createApp 提供 scopes 时必须同时提供 users/
  )
})
