import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import type { HttpBindings } from '@hono/node-server'
import type { ProviderStreams } from '@earendil-works/pi-ai'
import { SESSION_TTL_MS } from '../src/auth.ts'
import type { Config } from '../src/config.ts'
import { createTurnRegistry } from '../src/chat/turns.ts'
import { createApp } from '../src/http/app.ts'
import { createLogger } from '../src/log.ts'
import { createModelRegistry } from '../src/providers/registry.ts'
import { workspaceDir } from '../src/sandbox/types.ts'
import { userDir } from '../src/storage/files.ts'
import { ANONYMOUS_USER_ID } from '../src/users/ids.ts'
import { createUserStore, type UserStore } from '../src/users/store.ts'
import { createSessionStore, type SessionStore } from '../src/storage/sessions.ts'
import { FakeSandboxManager } from './fake-sandbox.ts'

const fakeApi = {} as unknown as ProviderStreams
const logger = createLogger(() => undefined)

const fakeEnv = {
  incoming: { socket: { remoteAddress: '10.0.0.1', encrypted: false } },
  outgoing: {},
} as unknown as HttpBindings

const staticDir = mkdtempSync(path.join(tmpdir(), 'chatbot-http-static-'))
writeFileSync(
  path.join(staticDir, 'index.html'),
  '<!doctype html><html><head><title>test</title></head></html>'
)
writeFileSync(path.join(staticDir, 'static-hash.js'), 'export {}')
writeFileSync(path.join(staticDir, 'plain.js'), 'export {}')

/** 每个 app 用自己的临时数据目录，关掉数据库之后才能删干净。 */
const tempDirs: string[] = []
const openStores: SessionStore[] = []

after(() => {
  for (const store of openStores) {
    store.close()
  }
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
  rmSync(staticDir, { recursive: true, force: true })
})

const makeDataDir = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chatbot-http-'))
  tempDirs.push(dir)
  return dir
}

const makeStore = (config: Config): SessionStore => {
  const store = createSessionStore(userDir(config.dataDir, ANONYMOUS_USER_ID))
  openStores.push(store)
  return store
}

const makeConfig = (overrides: Partial<Config> = {}): Config => ({
  path: '/tmp/config.yaml',
  listen: { host: '127.0.0.1', port: 0 },
  dataDir: makeDataDir(),
  staticDir: null,
  providers: [
    {
      id: 'test',
      name: 'Test',
      api: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:1',
      apiKey: 'test-key',
      models: [{ id: 'test-model' }],
    },
  ],
  search: null,
  fetch: { provider: 'deepseek' },
  sandbox: { image: 'chatbot-sandbox:local', pidsLimit: 1024, idleMs: 1_800_000 },
  limits: {},
  ...overrides,
})

/** 建一个只有「甲」的登录用户表，口令默认是 secret。 */
const makeAuthUsers = async (config: Config, password = 'secret'): Promise<UserStore> => {
  const users = createUserStore({ dataDir: config.dataDir })
  const result = await users.add({ name: '甲', password })
  assert.equal(result.ok, true)
  return users
}

const makeApp = async (
  overrides: Partial<Config> = {},
  options: {
    bodyLimit?: number
    sandbox?: FakeSandboxManager | null
    now?: () => number
    /** 建一个口令为 secret 的登录用户 */
    login?: boolean
    users?: UserStore
  } = {}
) => {
  const config = makeConfig(overrides)
  const users = options.users ?? (options.login === true ? await makeAuthUsers(config) : undefined)
  const registry = await createModelRegistry(config, {
    loadApi: async () => fakeApi,
    lookupBuiltin: () => undefined,
  })
  return createApp({
    config,
    registry,
    turns: createTurnRegistry(),
    sessions: makeStore(config),
    ...(users === undefined ? {} : { users }),
    logger,
    staticRoot: null,
    bodyLimit: options.bodyLimit,
    ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
    ...(options.now === undefined ? {} : { now: options.now }),
  })
}

const postJson = (init: { body: string; headers?: Record<string, string> }) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...init.headers },
  body: init.body,
})

const cookieFrom = (response: Response): string => {
  const raw = response.headers.getSetCookie()[0]
  return raw.split(';')[0]
}

type TestApp = Awaited<ReturnType<typeof makeApp>>

/** 用 bearer 模式登录，返回拿到的令牌。 */
const loginToken = async (app: TestApp): Promise<string> => {
  const response = await app.request(
    '/api/auth/login',
    postJson({ body: JSON.stringify({ password: 'secret', mode: 'bearer' }) }),
    fakeEnv
  )
  assert.equal(response.status, 200)
  const body = (await response.json()) as { token: string | null }
  if (typeof body.token !== 'string') {
    throw new Error('登录没有返回令牌')
  }
  return body.token
}

test('不需要登录时 status、models、login 都直接可用', async () => {
  const app = await makeApp()
  const status = await app.request('/api/status', {}, fakeEnv)
  assert.equal(status.status, 200)
  assert.deepEqual(await status.json(), { authRequired: false, loggedIn: true })

  const models = await app.request('/api/models', {}, fakeEnv)
  assert.equal(models.status, 200)
  const body = (await models.json()) as { providers: { models: unknown[] }[] }
  assert.equal(body.providers.length, 1)

  const login = await app.request(
    '/api/auth/login',
    postJson({ body: JSON.stringify({ password: 'anything' }) }),
    fakeEnv
  )
  assert.equal(login.status, 204)
  assert.equal(login.headers.getSetCookie().length, 0)
})

test('需要登录时：401、登录、Cookie、登出', async () => {
  const app = await makeApp({}, { login: true })

  const status = await app.request('/api/status', {}, fakeEnv)
  assert.deepEqual(await status.json(), { authRequired: true, loggedIn: false })

  const denied = await app.request('/api/models', {}, fakeEnv)
  assert.equal(denied.status, 401)
  assert.deepEqual(await denied.json(), { error: { message: '需要登录' } })

  const wrong = await app.request(
    '/api/auth/login',
    postJson({ body: JSON.stringify({ password: 'nope' }) }),
    fakeEnv
  )
  assert.equal(wrong.status, 401)

  const login = await app.request(
    '/api/auth/login',
    postJson({ body: JSON.stringify({ password: 'secret' }) }),
    fakeEnv
  )
  assert.equal(login.status, 204)
  const cookie = cookieFrom(login)
  assert.match(cookie, /^chatbot_session=/)
  assert.doesNotMatch(login.headers.getSetCookie()[0], /Secure/)

  const models = await app.request('/api/models', { headers: { cookie } }, fakeEnv)
  assert.equal(models.status, 200)

  const loggedIn = await app.request('/api/status', { headers: { cookie } }, fakeEnv)
  assert.deepEqual(await loggedIn.json(), { authRequired: true, loggedIn: true })

  const logout = await app.request(
    '/api/auth/logout',
    { method: 'POST', headers: { cookie } },
    fakeEnv
  )
  assert.equal(logout.status, 204)
  assert.match(logout.headers.getSetCookie()[0], /Max-Age=0/)
})

test('HTTPS 请求（X-Forwarded-Proto）下发 Secure Cookie', async () => {
  const app = await makeApp({}, { login: true })
  const login = await app.request(
    '/api/auth/login',
    postJson({
      body: JSON.stringify({ password: 'secret' }),
      headers: { 'x-forwarded-proto': 'https' },
    }),
    fakeEnv
  )
  assert.equal(login.status, 204)
  assert.match(login.headers.getSetCookie()[0], /; Secure/)
})

test('登录失败 10 次后返回 429，正确口令也被挡住', async () => {
  const app = await makeApp({}, { login: true })
  for (let index = 0; index < 10; index += 1) {
    const response = await app.request(
      '/api/auth/login',
      postJson({ body: JSON.stringify({ password: 'nope' }) }),
      fakeEnv
    )
    assert.equal(response.status, 401)
  }
  const limited = await app.request(
    '/api/auth/login',
    postJson({ body: JSON.stringify({ password: 'secret' }) }),
    fakeEnv
  )
  assert.equal(limited.status, 429)
  assert.deepEqual(await limited.json(), { error: { message: '尝试太多次，请稍后再试' } })
})

test('写请求的 Origin 必须和请求自己的源一致', async () => {
  const app = await makeApp()
  const mismatched = await app.request(
    '/api/auth/login',
    postJson({
      body: JSON.stringify({ password: 'x' }),
      headers: { origin: 'http://evil.test', 'x-forwarded-host': 'chatbot.test' },
    }),
    fakeEnv
  )
  assert.equal(mismatched.status, 403)
  assert.deepEqual(await mismatched.json(), { error: { message: 'Origin 不一致' } })

  const matched = await app.request(
    '/api/auth/login',
    postJson({
      body: JSON.stringify({ password: 'x' }),
      headers: { origin: 'http://chatbot.test', 'x-forwarded-host': 'chatbot.test' },
    }),
    fakeEnv
  )
  assert.equal(matched.status, 204)

  const noOrigin = await app.request(
    '/api/auth/login',
    postJson({ body: JSON.stringify({ password: 'x' }) }),
    fakeEnv
  )
  assert.equal(noOrigin.status, 204)
})

test('响应 204 没有响应体', async () => {
  const app = await makeApp()
  const login = await app.request(
    '/api/auth/login',
    postJson({ body: JSON.stringify({ password: 'x' }) }),
    fakeEnv
  )
  assert.equal(login.status, 204)
  assert.equal(await login.text(), '')
})

test('bearer 登录：请求体或请求头指定，返回令牌且不设 Cookie', async () => {
  const now = 1_000_000
  const config = makeConfig()
  const users = await makeAuthUsers(config)
  const app = await makeApp({ dataDir: config.dataDir }, { users, now: () => now })
  const userId = users.list()[0]?.id
  assert.ok(userId)

  const viaBody = await app.request(
    '/api/auth/login',
    postJson({ body: JSON.stringify({ password: 'secret', mode: 'bearer' }) }),
    fakeEnv
  )
  assert.equal(viaBody.status, 200)
  assert.equal(viaBody.headers.getSetCookie().length, 0)
  const body = (await viaBody.json()) as { token: string | null; expiresAt: number | null }
  assert.equal(body.expiresAt, now + SESSION_TTL_MS)
  assert.equal(typeof body.token, 'string')
  assert.equal(users.userIdFromToken(body.token ?? undefined, now), userId)

  const viaHeader = await app.request(
    '/api/auth/login',
    postJson({
      body: JSON.stringify({ password: 'secret' }),
      headers: { 'x-auth-mode': 'bearer' },
    }),
    fakeEnv
  )
  assert.equal(viaHeader.status, 200)
  assert.equal(viaHeader.headers.getSetCookie().length, 0)
  const headerBody = (await viaHeader.json()) as { token: string | null; expiresAt: number | null }
  assert.equal(headerBody.expiresAt, now + SESSION_TTL_MS)
  assert.equal(typeof headerBody.token, 'string')
  assert.equal(users.userIdFromToken(headerBody.token ?? undefined, now), userId)
})

test('登录模式：请求头优先于请求体，缺省保持 Cookie', async () => {
  const app = await makeApp({}, { login: true })

  const headerCookie = await app.request(
    '/api/auth/login',
    postJson({
      body: JSON.stringify({ password: 'secret', mode: 'bearer' }),
      headers: { 'x-auth-mode': 'cookie' },
    }),
    fakeEnv
  )
  assert.equal(headerCookie.status, 204)
  assert.match(cookieFrom(headerCookie), /^chatbot_session=/)
  assert.equal(await headerCookie.text(), '')

  const headerBearer = await app.request(
    '/api/auth/login',
    postJson({
      body: JSON.stringify({ password: 'secret', mode: 'cookie' }),
      headers: { 'x-auth-mode': 'bearer' },
    }),
    fakeEnv
  )
  assert.equal(headerBearer.status, 200)
  assert.equal(headerBearer.headers.getSetCookie().length, 0)
  const body = (await headerBearer.json()) as { token: string | null }
  assert.equal(typeof body.token, 'string')

  const byDefault = await app.request(
    '/api/auth/login',
    postJson({ body: JSON.stringify({ password: 'secret' }) }),
    fakeEnv
  )
  assert.equal(byDefault.status, 204)
  assert.match(cookieFrom(byDefault), /^chatbot_session=/)
})

test('登录模式不合法返回 400 bad_request', async () => {
  const app = await makeApp({}, { login: true })

  const badHeader = await app.request(
    '/api/auth/login',
    postJson({
      body: JSON.stringify({ password: 'secret' }),
      headers: { 'x-auth-mode': 'nope' },
    }),
    fakeEnv
  )
  assert.equal(badHeader.status, 400)
  assert.deepEqual(await badHeader.json(), {
    error: { message: 'X-Auth-Mode 只能是 cookie 或 bearer', kind: 'bad_request' },
  })

  const badBody = await app.request(
    '/api/auth/login',
    postJson({ body: JSON.stringify({ password: 'secret', mode: 'nope' }) }),
    fakeEnv
  )
  assert.equal(badBody.status, 400)
  assert.deepEqual(await badBody.json(), {
    error: { message: 'mode 只能是 cookie 或 bearer', kind: 'bad_request' },
  })
})

test('未配置口令时 bearer 登录返回空令牌，其他接口照旧放行', async () => {
  const app = await makeApp()
  const login = await app.request(
    '/api/auth/login',
    postJson({ body: JSON.stringify({ password: 'anything', mode: 'bearer' }) }),
    fakeEnv
  )
  assert.equal(login.status, 200)
  assert.equal(login.headers.getSetCookie().length, 0)
  assert.deepEqual(await login.json(), { token: null, expiresAt: null })

  const models = await app.request('/api/models', {}, fakeEnv)
  assert.equal(models.status, 200)
  const sessions = await app.request('/api/sessions', {}, fakeEnv)
  assert.equal(sessions.status, 200)
})

test('有效 Bearer 令牌可以访问 status、models、sessions 和附件', async () => {
  const app = await makeApp({}, { login: true })
  const token = await loginToken(app)
  const headers = { authorization: `Bearer ${token}` }

  const status = await app.request('/api/status', { headers }, fakeEnv)
  assert.deepEqual(await status.json(), { authRequired: true, loggedIn: true })

  const models = await app.request('/api/models', { headers }, fakeEnv)
  assert.equal(models.status, 200)

  const sessions = await app.request('/api/sessions', { headers }, fakeEnv)
  assert.equal(sessions.status, 200)
  assert.deepEqual(await sessions.json(), { sessions: [] })

  const put = await app.request(
    '/api/files/f1',
    {
      method: 'PUT',
      headers: {
        ...headers,
        'x-file-name': encodeURIComponent('a.txt'),
        'content-type': 'text/plain',
      },
      body: 'hello',
    },
    fakeEnv
  )
  assert.equal(put.status, 204)

  const file = await app.request('/api/files/f1', { headers }, fakeEnv)
  assert.equal(file.status, 200)
  assert.equal(await file.text(), 'hello')
})

test('有效 Bearer 令牌可以下载工作区文件', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'chatbot-files-http-'))
  try {
    const manager = new FakeSandboxManager({ userDir: userDir(dataDir, ANONYMOUS_USER_ID) })
    await manager.ensure('session-1')
    await manager.writeFile('session-1', 'output/a.txt', 'hello')
    const app = await makeApp({ dataDir }, { login: true, sandbox: manager })
    const token = await loginToken(app)

    const response = await app.request(
      `/api/workspaces/session-1/file?path=${encodeURIComponent('output/a.txt')}`,
      { headers: { authorization: `Bearer ${token}` } },
      fakeEnv
    )
    assert.equal(response.status, 200)
    assert.equal(await response.text(), 'hello')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('有效 Bearer 令牌可以发起聊天流', async () => {
  const app = await makeApp({}, { login: true })
  const token = await loginToken(app)
  const command = {
    op: 'send',
    sessionId: 'session-1',
    replyId: 'reply-1',
    model: { provider: 'Missing', name: 'missing' },
    reasoning: 'off',
    tools: { web: false },
    client: { timeZone: 'UTC', locale: 'zh', reminder: '' },
    question: {
      id: 'question-1',
      role: 'user',
      content: '你好',
      files: [],
      createdAt: 1,
    },
  }
  const response = await app.request(
    '/api/chat',
    postJson({ body: JSON.stringify(command), headers: { authorization: `Bearer ${token}` } }),
    fakeEnv
  )
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/)
  const text = await response.text()
  assert.match(text, /"kind":"model_not_found"/)
})

test('伪造、篡改和过期的 Bearer 令牌都返回 401，Bearer 优先于 Cookie', async () => {
  const now = 1_000_000
  const config = makeConfig()
  const users = await makeAuthUsers(config)
  const userId = users.list()[0]?.id
  assert.ok(userId)
  const app = await makeApp({ dataDir: config.dataDir }, { users, now: () => now })
  const token = await loginToken(app)
  const parts = token.split('.')
  const tampered = `${parts[0]}.${parts[1]}.${parts[2]}.${parts[3].startsWith('A') ? 'B' : 'A'}${parts[3].slice(1)}`
  const expired = users.createToken(userId, now - SESSION_TTL_MS - 1)

  for (const value of ['not-a-token', tampered, expired]) {
    const response = await app.request(
      '/api/models',
      { headers: { authorization: `Bearer ${value}` } },
      fakeEnv
    )
    assert.equal(response.status, 401)
  }

  const login = await app.request(
    '/api/auth/login',
    postJson({ body: JSON.stringify({ password: 'secret' }) }),
    fakeEnv
  )
  const cookie = cookieFrom(login)
  // 无效的 Bearer 不会回退到有效的 Cookie
  const both = await app.request(
    '/api/models',
    { headers: { cookie, authorization: 'Bearer not-a-token' } },
    fakeEnv
  )
  assert.equal(both.status, 401)
  // 有效的 Bearer 优先于无效的 Cookie
  const bearerWins = await app.request(
    '/api/models',
    { headers: { cookie: 'chatbot_session=bad', authorization: `Bearer ${token}` } },
    fakeEnv
  )
  assert.equal(bearerWins.status, 200)
})

test('bearer 登录口令错误照样触发限速', async () => {
  const app = await makeApp({}, { login: true })
  for (let index = 0; index < 10; index += 1) {
    const response = await app.request(
      '/api/auth/login',
      postJson({
        body: JSON.stringify({ password: 'nope' }),
        headers: { 'x-auth-mode': 'bearer' },
      }),
      fakeEnv
    )
    assert.equal(response.status, 401)
    assert.equal(response.headers.getSetCookie().length, 0)
  }
  const limited = await app.request(
    '/api/auth/login',
    postJson({
      body: JSON.stringify({ password: 'secret' }),
      headers: { 'x-auth-mode': 'bearer' },
    }),
    fakeEnv
  )
  assert.equal(limited.status, 429)
})

test('Web Cookie 登录保持原样', async () => {
  const app = await makeApp({}, { login: true })
  const login = await app.request(
    '/api/auth/login',
    postJson({ body: JSON.stringify({ password: 'secret' }) }),
    fakeEnv
  )
  assert.equal(login.status, 204)
  assert.equal(await login.text(), '')
  assert.match(login.headers.getSetCookie()[0], /^chatbot_session=/)

  const cookie = cookieFrom(login)
  const status = await app.request('/api/status', { headers: { cookie } }, fakeEnv)
  assert.deepEqual(await status.json(), { authRequired: true, loggedIn: true })
  const models = await app.request('/api/models', { headers: { cookie } }, fakeEnv)
  assert.equal(models.status, 200)
})

test('请求体不合法：不是 JSON、不是对象、太大', async () => {
  const app = await makeApp(undefined, { bodyLimit: 100 })
  const badJson = await app.request('/api/auth/login', postJson({ body: '{' }), fakeEnv)
  assert.equal(badJson.status, 400)
  assert.deepEqual(await badJson.json(), {
    error: { message: '请求体不是合法的 JSON', kind: 'bad_request' },
  })

  const notObject = await app.request('/api/auth/login', postJson({ body: '[]' }), fakeEnv)
  assert.equal(notObject.status, 400)

  const tooLarge = await app.request(
    '/api/auth/login',
    postJson({ body: JSON.stringify({ password: 'x'.repeat(200) }) }),
    fakeEnv
  )
  assert.equal(tooLarge.status, 413)
  assert.deepEqual(await tooLarge.json(), { error: { message: '请求体太大' } })
})

test('聊天请求体不合法时在开流之前回 400', async () => {
  const app = await makeApp()
  const response = await app.request(
    '/api/chat',
    postJson({ body: JSON.stringify({ sessionId: 's' }) }),
    fakeEnv
  )
  assert.equal(response.status, 400)
  const body = (await response.json()) as { error: { kind: string; message: string } }
  assert.equal(body.error.kind, 'bad_request')
  assert.match(body.error.message, /replyId|model|reasoning|history/)
})

test('停止不存在的轮次返回 404', async () => {
  const app = await makeApp()
  const response = await app.request('/api/chat/nope/stop', { method: 'POST' }, fakeEnv)
  assert.equal(response.status, 404)
  assert.deepEqual(await response.json(), { error: { message: '没有这一轮生成' } })
})

test('未知的 /api 路径返回 JSON 404，其他路径走静态文件', async () => {
  const app = await makeApp({}, {})
  // makeApp 的 staticRoot 固定为 null，只提供 /api
  const api = await app.request('/api/unknown', {}, fakeEnv)
  assert.equal(api.status, 404)
  assert.deepEqual(await api.json(), { error: { message: 'Not Found' } })

  const root = await app.request('/', {}, fakeEnv)
  assert.equal(root.status, 404)
  assert.equal(await root.text(), 'Not Found')
})

test('静态文件：index.html 不缓存，带哈希的资源长缓存', async () => {
  const config = makeConfig({ staticDir })
  const registry = await createModelRegistry(config, {
    loadApi: async () => fakeApi,
    lookupBuiltin: () => undefined,
  })
  const staticApp = createApp({
    config,
    registry,
    turns: createTurnRegistry(),
    sessions: makeStore(config),
    logger,
    staticRoot: staticDir,
  })
  const index = await staticApp.request('/', {}, fakeEnv)
  assert.equal(index.status, 200)
  assert.equal(index.headers.get('cache-control'), 'no-cache')
  assert.match(index.headers.get('content-type') ?? '', /text\/html/)

  // 会话地址和 / 一样返回首页，Cache-Control 也相同
  const sessionPage = await staticApp.request('/s/mx1quw03-byt48o5vsjo', {}, fakeEnv)
  assert.equal(sessionPage.status, 200)
  assert.equal(sessionPage.headers.get('cache-control'), 'no-cache')
  assert.match(sessionPage.headers.get('content-type') ?? '', /text\/html/)
  // 相对资源靠补上的 <base href="/"> 仍从根目录加载
  assert.equal(
    await sessionPage.text(),
    '<!doctype html><html><head><base href="/"><title>test</title></head></html>'
  )

  // 会话地址下的子路径、不合法的 id、缺失的静态文件都还是 404
  const sessionSubpath = await staticApp.request('/s/mx1quw03-byt48o5vsjo/x', {}, fakeEnv)
  assert.equal(sessionSubpath.status, 404)
  const invalidSession = await staticApp.request('/s/-bad', {}, fakeEnv)
  assert.equal(invalidSession.status, 404)
  const missingAsset = await staticApp.request('/static/js/missing.js', {}, fakeEnv)
  assert.equal(missingAsset.status, 404)

  const plain = await staticApp.request('/plain.js', {}, fakeEnv)
  assert.equal(plain.status, 200)
  assert.equal(plain.headers.get('cache-control'), 'no-cache')

  const hashedDir = path.join(staticDir, 'static', 'js')
  mkdirSync(hashedDir, { recursive: true })
  writeFileSync(path.join(hashedDir, 'app.0123abcd.js'), 'export {}')
  const hashed = await staticApp.request('/static/js/app.0123abcd.js', {}, fakeEnv)
  assert.equal(hashed.status, 200)
  assert.equal(hashed.headers.get('cache-control'), 'public, max-age=31536000, immutable')

  const missing = await staticApp.request('/missing.js', {}, fakeEnv)
  assert.equal(missing.status, 404)
  const traversal = await staticApp.request('/%2e%2e/secret', {}, fakeEnv)
  assert.equal(traversal.status, 404)
})

test('附件：PUT 保存、GET 读取，同名 id 覆盖', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'chatbot-files-http-'))
  try {
    const app = await makeApp({ dataDir })
    const name = encodeURIComponent('报告.csv')
    const put = await app.request(
      '/api/files/f1',
      {
        method: 'PUT',
        headers: { 'x-file-name': name, 'content-type': 'text/csv' },
        body: 'a,b\n1,2\n',
      },
      fakeEnv
    )
    assert.equal(put.status, 204)
    assert.equal(put.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(put.headers.get('content-security-policy'), 'sandbox')

    const get = await app.request('/api/files/f1', {}, fakeEnv)
    assert.equal(get.status, 200)
    assert.equal(get.headers.get('content-type'), 'text/csv')
    assert.equal(get.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(get.headers.get('content-security-policy'), 'sandbox')
    assert.equal(await get.text(), 'a,b\n1,2\n')

    await app.request(
      '/api/files/f1',
      {
        method: 'PUT',
        headers: { 'x-file-name': encodeURIComponent('新.txt'), 'content-type': 'text/plain' },
        body: '新的',
      },
      fakeEnv
    )
    const overwritten = await app.request('/api/files/f1', {}, fakeEnv)
    assert.equal(await overwritten.text(), '新的')
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('附件：id 不合法、缺文件名、太大和不存在时的状态码', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'chatbot-files-http-'))
  try {
    const app = await makeApp({ dataDir })
    const badId = await app.request(
      '/api/files/_bad',
      { method: 'PUT', headers: { 'x-file-name': 'a.txt' }, body: 'x' },
      fakeEnv
    )
    assert.equal(badId.status, 400)

    const noName = await app.request('/api/files/f1', { method: 'PUT', body: 'x' }, fakeEnv)
    assert.equal(noName.status, 400)

    const missing = await app.request('/api/files/nope', {}, fakeEnv)
    assert.equal(missing.status, 404)

    const small = await makeApp({ dataDir }, { bodyLimit: 4 })
    const tooLarge = await small.request(
      '/api/files/f1',
      { method: 'PUT', headers: { 'x-file-name': 'a.txt' }, body: '12345' },
      fakeEnv
    )
    assert.equal(tooLarge.status, 413)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('工作区下载：图片内联显示，其他类型作为附件，带安全响应头', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'chatbot-files-http-'))
  try {
    const manager = new FakeSandboxManager({ userDir: userDir(dataDir, ANONYMOUS_USER_ID) })
    await manager.ensure('session-1')
    await manager.writeFile('session-1', 'output/图表.png', Buffer.from([1, 2, 3]))
    await manager.writeFile('session-1', 'output/报告.txt', '报告内容')
    const app = await makeApp({ dataDir }, { sandbox: manager })

    const png = await app.request(
      `/api/workspaces/session-1/file?path=${encodeURIComponent('output/图表.png')}`,
      {},
      fakeEnv
    )
    assert.equal(png.status, 200)
    assert.equal(png.headers.get('content-type'), 'image/png')
    assert.match(png.headers.get('content-disposition') ?? '', /^inline;/)
    assert.equal(png.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(png.headers.get('content-security-policy'), 'sandbox')
    assert.equal(png.headers.get('cache-control'), 'no-store')
    assert.deepEqual([...new Uint8Array(await png.arrayBuffer())], [1, 2, 3])

    const text = await app.request(
      `/api/workspaces/session-1/file?path=${encodeURIComponent('output/报告.txt')}`,
      {},
      fakeEnv
    )
    assert.equal(text.status, 200)
    assert.equal(text.headers.get('content-type'), 'application/octet-stream')
    assert.match(text.headers.get('content-disposition') ?? '', /^attachment;/)
    assert.match(text.headers.get('content-disposition') ?? '', /filename\*=UTF-8''/)
    assert.equal(await text.text(), '报告内容')

    const missing = await app.request(
      `/api/workspaces/session-1/file?path=output/nope.txt`,
      {},
      fakeEnv
    )
    assert.equal(missing.status, 404)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('工作区下载：会话 id 不合法 400，工作区不存在 404 且不碰 Docker，沙箱不可用 503', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'chatbot-files-http-'))
  try {
    const user = userDir(dataDir, ANONYMOUS_USER_ID)
    let listed = false
    const manager = new FakeSandboxManager({ userDir: user })
    manager.list = async () => {
      listed = true
      return []
    }
    const app = await makeApp({ dataDir }, { sandbox: manager })

    const badSession = await app.request(
      '/api/workspaces/bad%20session/file?path=a.txt',
      {},
      fakeEnv
    )
    assert.equal(badSession.status, 400)

    const noWorkspace = await app.request(
      '/api/workspaces/no-workspace/file?path=a.txt',
      {},
      fakeEnv
    )
    assert.equal(noWorkspace.status, 404)
    assert.equal(listed, false)

    mkdirSync(workspaceDir(user, 'session-2'), { recursive: true })
    const unavailable = new FakeSandboxManager({
      userDir: user,
      availability: { available: false, reason: 'image' },
    })
    const unavailableApp = await makeApp({ dataDir }, { sandbox: unavailable })
    const response = await unavailableApp.request(
      '/api/workspaces/session-2/file?path=a.txt',
      {},
      fakeEnv
    )
    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), {
      error: {
        message:
          '沙箱镜像不存在，请先执行 pnpm sandbox:pull 拉取镜像，或者执行 pnpm sandbox:build 本地构建',
        kind: 'sandbox_unavailable',
      },
    })
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('GET /api/models 任何深度都没有 provider 或 id 这样的键', async () => {
  const app = await makeApp()
  const body = await (await app.request('/api/models', {}, fakeEnv)).json()
  const keys = new Set<string>()
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item)
      }
      return
    }
    if (value === null || typeof value !== 'object') {
      return
    }
    for (const [key, item] of Object.entries(value)) {
      keys.add(key)
      walk(item)
    }
  }
  walk(body)
  assert.equal(keys.has('provider'), false)
  assert.equal(keys.has('id'), false)
  const response = body as {
    providers: { name: string; models: { name: string }[] }[]
  }
  assert.deepEqual(response.providers[0].name, 'Test')
  assert.deepEqual(response.providers[0].models[0].name, 'test-model')
})

test('/api/models 不带沙箱可用性，也不去查 Docker', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'chatbot-files-http-'))
  try {
    let checks = 0
    const manager = new FakeSandboxManager({ userDir: userDir(dataDir, ANONYMOUS_USER_ID) })
    manager.availability = async () => {
      checks += 1
      return { available: true as const }
    }
    const app = await makeApp({ dataDir }, { sandbox: manager })

    const body = (await (await app.request('/api/models', {}, fakeEnv)).json()) as Record<
      string,
      unknown
    >
    assert.equal('sandbox' in body, false)
    assert.deepEqual(body.web, { available: false })
    assert.equal(checks, 0)
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})
