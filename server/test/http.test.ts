import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import type { HttpBindings } from '@hono/node-server'
import type { ProviderStreams } from '@earendil-works/pi-ai'
import type { Config } from '../src/config.ts'
import { createTurnRegistry } from '../src/chat/turns.ts'
import { createApp } from '../src/http/app.ts'
import { createLogger } from '../src/log.ts'
import { createModelRegistry } from '../src/providers/registry.ts'

const fakeApi = {} as unknown as ProviderStreams
const logger = createLogger(() => undefined)

const fakeEnv = {
  incoming: { socket: { remoteAddress: '10.0.0.1', encrypted: false } },
  outgoing: {},
} as unknown as HttpBindings

const staticDir = mkdtempSync(path.join(tmpdir(), 'chatbot-http-static-'))
writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><title>test</title>')
writeFileSync(path.join(staticDir, 'static-hash.js'), 'export {}')
writeFileSync(path.join(staticDir, 'plain.js'), 'export {}')

after(() => {
  rmSync(staticDir, { recursive: true, force: true })
})

const makeConfig = (overrides: Partial<Config> = {}): Config => ({
  path: '/tmp/config.yaml',
  listen: { host: '127.0.0.1', port: 0 },
  dataDir: '/tmp',
  staticDir: null,
  auth: null,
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

const makeApp = async (overrides: Partial<Config> = {}, options: { bodyLimit?: number } = {}) => {
  const config = makeConfig(overrides)
  const registry = await createModelRegistry(config, {
    loadApi: async () => fakeApi,
    lookupBuiltin: () => undefined,
  })
  return createApp({
    config,
    registry,
    turns: createTurnRegistry(),
    logger,
    staticRoot: null,
    bodyLimit: options.bodyLimit,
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
  const app = await makeApp({ auth: { password: 'secret' } })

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
  const app = await makeApp({ auth: { password: 'secret' } })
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
  const app = await makeApp({ auth: { password: 'secret' } })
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
    logger,
    staticRoot: staticDir,
  })
  const index = await staticApp.request('/', {}, fakeEnv)
  assert.equal(index.status, 200)
  assert.equal(index.headers.get('cache-control'), 'no-cache')
  assert.match(index.headers.get('content-type') ?? '', /text\/html/)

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
