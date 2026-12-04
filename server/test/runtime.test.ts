import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { serve } from '@hono/node-server'
import type { HttpBindings } from '@hono/node-server'
import type { ProviderStreams } from '@earendil-works/pi-ai'
import type { ChatCommand, ChatEvent } from '../../shared/protocol.ts'
import type { UserMessage } from '../../shared/session.ts'
import { createTurnRegistry, type TurnRegistry } from '../src/chat/turns.ts'
import {
  ConfigError,
  ConfigMissingError,
  DEFAULT_DATA_DIR,
  DEFAULT_LISTEN,
  DEFAULT_STATIC_DIR,
  loadStartupConfig,
  type Config,
  type ProviderConfig,
} from '../src/config.ts'
import { createApp } from '../src/http/app.ts'
import { createLogger } from '../src/log.ts'
import type { RegistryDeps } from '../src/providers/registry.ts'
import { buildRuntimeSnapshot, createRuntimeHolder } from '../src/runtime.ts'
import { userDir } from '../src/storage/files.ts'
import { ANONYMOUS_USER_ID } from '../src/users/ids.ts'
import { createUserStore } from '../src/users/store.ts'
import { createSessionStore, type SessionStore } from '../src/storage/sessions.ts'
import { disabledAutoMemory } from './disabled-memory.ts'
import {
  lastUserText,
  replyWithText,
  sleep,
  startFakeUpstream,
  startMessage,
  writeEvent,
  type FakeUpstream,
} from './fake-upstream.ts'

/** 启动分层、配置热更新和 /api 接口的热更新行为。 */

const fakeApi = {} as unknown as ProviderStreams
const registryDeps: RegistryDeps = {
  loadApi: async () => fakeApi,
  lookupBuiltin: () => undefined,
}
const logger = createLogger(() => undefined)

const fakeEnv = {
  incoming: { socket: { remoteAddress: '10.0.0.1', encrypted: false } },
  outgoing: {},
} as unknown as HttpBindings

const tempDirs: string[] = []
const openStores: SessionStore[] = []

after(() => {
  for (const store of openStores) {
    store.close()
  }
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const provider = (overrides: Partial<ProviderConfig> = {}): ProviderConfig => ({
  id: 'test',
  name: 'Test',
  api: 'anthropic-messages',
  baseUrl: 'http://127.0.0.1:1',
  apiKey: 'test-key',
  models: [{ id: 'test-model', name: 'Test Model' }],
  ...overrides,
})

const makeConfig = (overrides: Partial<Config> = {}): Config => ({
  path: '/tmp/config.yaml',
  listen: { host: '127.0.0.1', port: 0 },
  dataDir: makeTempDir('chatbot-runtime-data-'),
  staticDir: null,
  providers: [provider()],
  search: null,
  fetch: { provider: 'deepseek' },
  sandbox: { image: 'chatbot-sandbox:local', pidsLimit: 1024, idleMs: 1_800_000 },
  limits: {},
  ...overrides,
})

// ---------------------------------------------------------------------------
// loadStartupConfig
// ---------------------------------------------------------------------------

test('启动配置：没有配置文件时用默认空配置启动并建好 dataDir', async () => {
  const dataDir = path.join(makeTempDir('chatbot-startup-empty-'), 'data')
  const startup = await loadStartupConfig([], { CHATBOT_DATA_DIR: dataDir })
  assert.equal(startup.configExists, false)
  assert.equal(startup.configPath, path.join(dataDir, 'config.yaml'))
  assert.deepEqual(startup.rawDoc, {})
  assert.equal(startup.hostDataDir, null)
  assert.deepEqual(startup.config.listen, DEFAULT_LISTEN)
  assert.equal(startup.config.dataDir, dataDir)
  assert.equal(startup.config.staticDir, DEFAULT_STATIC_DIR)
  assert.deepEqual(startup.config.providers, [])
  assert.equal(startup.config.search, null)
  assert.deepEqual(startup.config.fetch, { provider: 'deepseek' })
  assert.deepEqual(startup.config.limits, {})
  assert.equal(startup.config.memory, null)
  assert.equal(startup.config.title, null)
  assert.equal(startup.config.sandbox.image, 'chatbot-sandbox:local')
  assert.equal(startup.config.sandbox.pidsLimit, 1024)
  assert.equal(startup.config.sandbox.idleMs, 1_800_000)
  assert.equal(existsSync(dataDir), true)
  assert.deepEqual(startup.envOverrides, { dataDir })
})

test('启动配置：环境变量覆盖配置文件里的 listen、dataDir、staticDir、镜像和宿主机数据目录', async () => {
  const root = makeTempDir('chatbot-startup-env-')
  const dataDir = path.join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(
    path.join(dataDir, 'config.yaml'),
    [
      'listen: 127.0.0.1:1111',
      'dataDir: ./from-yaml',
      'staticDir: ./from-yaml-static',
      'sandbox:',
      '  image: yaml-image',
      'providers: []',
      '',
    ].join('\n')
  )
  const staticDir = path.join(root, 'web')
  const hostDataDir = path.join(root, 'host-data')
  const startup = await loadStartupConfig([], {
    CHATBOT_DATA_DIR: dataDir,
    CHATBOT_LISTEN: '0.0.0.0:2222',
    CHATBOT_STATIC_DIR: staticDir,
    CHATBOT_HOST_DATA_DIR: hostDataDir,
    CHATBOT_SANDBOX_IMAGE: 'env-image:latest',
  })
  assert.equal(startup.configExists, true)
  assert.deepEqual(startup.config.listen, { host: '0.0.0.0', port: 2222 })
  assert.equal(startup.config.dataDir, dataDir)
  assert.equal(startup.config.staticDir, staticDir)
  // CHATBOT_SANDBOX_IMAGE 只补 YAML 里没写的 sandbox.image，写了 YAML 就以 YAML 为准
  assert.equal(startup.config.sandbox.image, 'yaml-image')
  assert.equal(startup.hostDataDir, hostDataDir)
  assert.deepEqual(startup.envOverrides, {
    dataDir,
    listen: '0.0.0.0:2222',
    staticDir,
    hostDataDir,
    sandboxImage: 'env-image:latest',
  })
})

test('启动配置：YAML 没写 sandbox.image 时用 CHATBOT_SANDBOX_IMAGE', async () => {
  const dataDir = path.join(makeTempDir('chatbot-startup-image-'), 'data')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(path.join(dataDir, 'config.yaml'), 'providers: []\n')
  const startup = await loadStartupConfig([], {
    CHATBOT_DATA_DIR: dataDir,
    CHATBOT_SANDBOX_IMAGE: 'env-image:latest',
  })
  assert.equal(startup.config.sandbox.image, 'env-image:latest')
  assert.equal(startup.envOverrides.sandboxImage, 'env-image:latest')
})

test('启动配置：dataDir 下的 config.yaml 可以省略 listen 和 dataDir', async () => {
  const dataDir = path.join(makeTempDir('chatbot-startup-omit-'), 'data')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(path.join(dataDir, 'config.yaml'), 'providers: []\n')
  const startup = await loadStartupConfig([], { CHATBOT_DATA_DIR: dataDir })
  assert.equal(startup.configExists, true)
  assert.deepEqual(startup.config.listen, DEFAULT_LISTEN)
  assert.equal(startup.config.dataDir, dataDir)
  assert.equal(startup.config.staticDir, DEFAULT_STATIC_DIR)
  assert.equal(startup.config.path, path.join(dataDir, 'config.yaml'))
})

test('启动配置：CHATBOT_STATIC_DIR 为空表示不提供静态文件', async () => {
  const dataDir = path.join(makeTempDir('chatbot-startup-static-'), 'data')
  const startup = await loadStartupConfig([], {
    CHATBOT_DATA_DIR: dataDir,
    CHATBOT_STATIC_DIR: '',
  })
  assert.equal(startup.config.staticDir, null)
  assert.equal(startup.envOverrides.staticDir, '')
})

test('启动配置：显式 --config 不存在时仍然抛 ConfigMissingError', async () => {
  await assert.rejects(
    loadStartupConfig(
      ['--config', path.join(makeTempDir('chatbot-startup-missing-'), 'no.yaml')],
      {}
    ),
    (error: unknown) => error instanceof ConfigMissingError
  )
})

test('启动配置：显式配置只应用宿主机数据目录，环境变量不改监听地址', async () => {
  const root = makeTempDir('chatbot-startup-explicit-')
  const configPath = path.join(root, 'config.yaml')
  writeFileSync(
    configPath,
    ['listen: 127.0.0.1:3333', 'dataDir: ./data', 'providers: []', ''].join('\n')
  )
  const hostDataDir = path.join(root, 'host')
  const startup = await loadStartupConfig(['--config', configPath], {
    CHATBOT_LISTEN: '0.0.0.0:9999',
    CHATBOT_HOST_DATA_DIR: hostDataDir,
  })
  assert.deepEqual(startup.config.listen, { host: '127.0.0.1', port: 3333 })
  assert.equal(startup.config.dataDir, path.join(root, 'data'))
  assert.equal(startup.hostDataDir, hostDataDir)
  assert.equal(startup.rawDoc.listen, '127.0.0.1:3333')
  assert.deepEqual(startup.envOverrides, { hostDataDir })
})

// ---------------------------------------------------------------------------
// RuntimeHolder
// ---------------------------------------------------------------------------

const holderOf = async (
  configPath: string,
  config: Config = makeConfig()
): Promise<{
  runtime: ReturnType<typeof createRuntimeHolder>
  initial: Awaited<ReturnType<typeof buildRuntimeSnapshot>>
}> => {
  const initial = await buildRuntimeSnapshot(config, {}, { registryDeps })
  return {
    runtime: createRuntimeHolder(initial, { registryDeps, configPath }),
    initial,
  }
}

test('热更新：先校验再原子写回配置文件，权限是 0600', async () => {
  const root = makeTempDir('chatbot-runtime-write-')
  const configPath = path.join(root, 'nested', 'config.yaml')
  const { runtime } = await holderOf(configPath)
  const next = makeConfig({
    providers: [provider({ models: [{ id: 'next-model', name: 'Next Model' }] })],
    limits: { maxTokens: 1234 },
  })
  const serialized = 'providers: []\n'
  const snapshot = await runtime.reload(next, { providers: [] }, serialized)
  assert.equal(snapshot.config.limits.maxTokens, 1234)
  assert.equal(readFileSync(configPath, 'utf8'), serialized)
  assert.equal(statSync(configPath).mode & 0o777, 0o600)
  assert.deepEqual(
    readdirSync(path.dirname(configPath)).filter((name) => name.includes('.tmp.')),
    []
  )
})

test('热更新：校验失败时磁盘和当前快照都不动', async () => {
  const root = makeTempDir('chatbot-runtime-invalid-')
  const configPath = path.join(root, 'config.yaml')
  writeFileSync(configPath, 'original: true\n')
  const { runtime, initial } = await holderOf(configPath)

  const duplicateNames = makeConfig({
    providers: [
      provider({ id: 'a', name: 'Same', models: [{ id: 'm1' }] }),
      provider({ id: 'b', name: 'Same', models: [{ id: 'm2' }] }),
    ],
  })
  await assert.rejects(runtime.reload(duplicateNames, {}, 'changed: true\n'), (error: unknown) => {
    assert.ok(error instanceof ConfigError)
    assert.match(error.message, /供应商名重复/)
    return true
  })
  assert.equal(runtime.current(), initial)
  assert.equal(readFileSync(configPath, 'utf8'), 'original: true\n')

  const unknownApi = makeConfig({
    providers: [provider({ api: 'unknown-api' })],
  })
  await assert.rejects(runtime.reload(unknownApi, {}, 'changed: true\n'), (error: unknown) => {
    assert.ok(error instanceof ConfigError)
    assert.match(error.message, /unknown-api/)
    return true
  })
  assert.equal(runtime.current(), initial)
  assert.equal(readFileSync(configPath, 'utf8'), 'original: true\n')
})

test('热更新：并发调用按顺序执行，失败不会卡住后面的重载', async () => {
  const root = makeTempDir('chatbot-runtime-queue-')
  const configPath = path.join(root, 'config.yaml')
  const { runtime } = await holderOf(configPath)
  const seen: number[] = []
  runtime.subscribe((snapshot) => {
    seen.push(snapshot.config.limits.maxTokens ?? 0)
  })

  const failed = makeConfig({
    providers: [
      provider({ id: 'a', name: 'Same', models: [{ id: 'm1' }] }),
      provider({ id: 'b', name: 'Same', models: [{ id: 'm2' }] }),
    ],
  })
  const first = runtime.reload(makeConfig({ limits: { maxTokens: 111 } }), {}, 'first: true\n')
  await assert.rejects(runtime.reload(failed, {}, 'failed: true\n'))
  const second = runtime.reload(makeConfig({ limits: { maxTokens: 222 } }), {}, 'second: true\n')
  await Promise.all([first, second])

  assert.equal(runtime.current().config.limits.maxTokens, 222)
  assert.equal(readFileSync(configPath, 'utf8'), 'second: true\n')
  assert.deepEqual(seen, [111, 222])
})

test('热更新：订阅者收到新快照，退订后不再通知', async () => {
  const root = makeTempDir('chatbot-runtime-subscribe-')
  const configPath = path.join(root, 'config.yaml')
  const { runtime } = await holderOf(configPath)
  const received: string[] = []
  const unsubscribe = runtime.subscribe((snapshot) => {
    received.push(snapshot.config.providers[0]?.id ?? '')
  })
  const next = makeConfig({
    providers: [provider({ id: 'second', name: 'Second' })],
  })
  const snapshot = await runtime.reload(next, {})
  assert.equal(runtime.current(), snapshot)
  assert.deepEqual(received, ['second'])
  unsubscribe()
  await runtime.reload(makeConfig({ providers: [provider({ id: 'third' })] }), {})
  assert.deepEqual(received, ['second'])
})

// ---------------------------------------------------------------------------
// HTTP 热更新
// ---------------------------------------------------------------------------

const postJson = (body: unknown, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
})

const cookieFrom = (response: Response): string => {
  const raw = response.headers.getSetCookie()[0]
  assert.ok(raw)
  return raw.split(';')[0] ?? ''
}

test('热更新后 /api/models 立即反映新供应商和模型', async () => {
  const config = makeConfig()
  const initial = await buildRuntimeSnapshot(config, {}, { registryDeps })
  const runtime = createRuntimeHolder(initial, { registryDeps })
  const sessions = createSessionStore(userDir(config.dataDir, ANONYMOUS_USER_ID))
  openStores.push(sessions)
  const app = createApp({
    runtime,
    turns: createTurnRegistry(),
    sessions,
    logger,
    staticRoot: null,
  })

  const before = (await (await app.request('/api/models', {}, fakeEnv)).json()) as {
    providers: { name: string; models: { name: string }[] }[]
  }
  assert.deepEqual(
    before.providers.map((item) => item.name),
    ['Test']
  )

  const next = makeConfig({
    dataDir: config.dataDir,
    providers: [
      provider(),
      provider({
        id: 'second',
        name: 'Second',
        models: [{ id: 'second-model', name: 'Second Model' }],
      }),
    ],
  })
  await runtime.reload(next, {})
  const afterReload = (await (await app.request('/api/models', {}, fakeEnv)).json()) as {
    providers: { name: string; models: { name: string }[] }[]
  }
  assert.deepEqual(
    afterReload.providers.map((item) => item.name),
    ['Test', 'Second']
  )
  assert.equal(afterReload.providers[1]?.models[0]?.name, 'Second Model')
})

test('改用户口令后旧 Cookie 立即失效，新口令可以登录，别的用户不受影响', async () => {
  const config = makeConfig()
  const users = createUserStore({ dataDir: config.dataDir })
  const first = await users.add({ name: '甲', password: 'old-secret' })
  const second = await users.add({ name: '乙', password: 'other-secret' })
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  const initial = await buildRuntimeSnapshot(config, {}, { registryDeps })
  const runtime = createRuntimeHolder(initial, { registryDeps })
  const sessions = createSessionStore(userDir(config.dataDir, ANONYMOUS_USER_ID))
  openStores.push(sessions)
  const app = createApp({
    runtime,
    turns: createTurnRegistry(),
    sessions,
    users,
    logger,
    staticRoot: null,
  })

  const login = await app.request('/api/auth/login', postJson({ password: 'old-secret' }), fakeEnv)
  assert.equal(login.status, 204)
  const oldCookie = cookieFrom(login)
  const otherLogin = await app.request(
    '/api/auth/login',
    postJson({ password: 'other-secret' }),
    fakeEnv
  )
  assert.equal(otherLogin.status, 204)
  const otherCookie = cookieFrom(otherLogin)

  const statusBefore = (await (
    await app.request('/api/status', { headers: { cookie: oldCookie } }, fakeEnv)
  ).json()) as { authRequired: boolean; loggedIn: boolean }
  assert.deepEqual(statusBefore, { authRequired: true, loggedIn: true })

  const target = users.list().find((user) => user.name === '甲')
  assert.ok(target)
  await users.setPassword(target.id, 'new-secret')

  const statusAfter = (await (
    await app.request('/api/status', { headers: { cookie: oldCookie } }, fakeEnv)
  ).json()) as { authRequired: boolean; loggedIn: boolean }
  assert.deepEqual(statusAfter, { authRequired: true, loggedIn: false })
  const models = await app.request('/api/models', { headers: { cookie: oldCookie } }, fakeEnv)
  assert.equal(models.status, 401)
  // 另一个用户的 Cookie 照旧可用
  const otherModels = await app.request(
    '/api/models',
    { headers: { cookie: otherCookie } },
    fakeEnv
  )
  assert.equal(otherModels.status, 200)

  const newLogin = await app.request(
    '/api/auth/login',
    postJson({ password: 'new-secret' }),
    fakeEnv
  )
  assert.equal(newLogin.status, 204)
  const newCookie = cookieFrom(newLogin)
  const modelsWithNewCookie = await app.request(
    '/api/models',
    { headers: { cookie: newCookie } },
    fakeEnv
  )
  assert.equal(modelsWithNewCookie.status, 200)
})

// ---------------------------------------------------------------------------
// 进行中的一轮不受热更新影响
// ---------------------------------------------------------------------------

type SseSession = {
  events: ChatEvent[]
  next: () => Promise<ChatEvent | null>
  drain: () => Promise<ChatEvent[]>
}

const openChat = async (
  baseUrl: string,
  cookie: string,
  command: ChatCommand
): Promise<SseSession> => {
  const response = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(command),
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
  return {
    events,
    next,
    drain: async () => {
      while ((await next()) !== null) {
        // 读完为止
      }
      return events
    },
  }
}

const waitForListening = async (server: Server): Promise<number> => {
  if (!server.listening) {
    await new Promise<void>((resolve) => {
      server.once('listening', resolve)
    })
  }
  const address = server.address()
  return typeof address === 'object' && address !== null ? address.port : 0
}

const userMessage = (text: string): UserMessage => ({
  id: `question-${Math.random().toString(16).slice(2)}`,
  role: 'user',
  content: text,
  files: [],
  createdAt: Date.now(),
})

const chatCommand = (sessionId: string, modelName: string, text: string): ChatCommand => ({
  op: 'send',
  sessionId,
  question: userMessage(text),
  replyId: `reply-${Math.random().toString(16).slice(2)}`,
  model: { provider: 'DeepSeek', name: modelName },
  reasoning: 'off',
  tools: { web: false },
  client: { timeZone: 'Asia/Shanghai', locale: 'zh-CN', reminder: '' },
})

const textOf = (events: ChatEvent[]): string =>
  events.map((event) => (event.type === 'text_delta' ? event.delta : '')).join('')

/** 手动控制的 Promise，用来卡住假上游的流，测试期间再放行。 */
const deferred = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return {
    promise,
    resolve: () => {
      resolve()
    },
  }
}

test('进行中的一轮用开始时的快照跑完，下一轮才用热更新后的配置', async () => {
  const slowRelease = deferred()
  const slowStarted = deferred()

  const upstream: FakeUpstream = await startFakeUpstream(async ({ request, res }) => {
    const body = request.body
    const model = typeof body.model === 'string' ? body.model : ''
    const text = lastUserText(body)
    if (text.startsWith('slow')) {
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
        delta: { type: 'text_delta', text: '先写一段' },
      })
      slowStarted.resolve()
      await slowRelease.promise
      writeEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: '再写一段' },
      })
      writeEvent(res, 'content_block_stop', { type: 'content_block_stop', index: 0 })
      writeEvent(res, 'message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 5 },
      })
      writeEvent(res, 'message_stop', { type: 'message_stop' })
      res.end()
      return
    }
    await replyWithText(res, { model, text: `回答：${text}`, parts: 1 })
  })

  let server: Server | null = null
  try {
    const config = makeConfig({
      providers: [
        {
          id: 'deepseek',
          name: 'DeepSeek',
          api: 'anthropic-messages',
          baseUrl: upstream.url,
          apiKey: 'integration-key',
          models: [{ id: 'slow-model', name: 'Slow Model' }],
        },
      ],
    })
    const users = createUserStore({ dataDir: config.dataDir })
    await users.add({ name: '甲', password: 'secret' })
    const initial = await buildRuntimeSnapshot(config, {})
    const runtime = createRuntimeHolder(initial, {})
    const turns: TurnRegistry = createTurnRegistry()
    const sessions = createSessionStore(userDir(config.dataDir, ANONYMOUS_USER_ID))
    openStores.push(sessions)
    const app = createApp({
      runtime,
      turns,
      sessions,
      users,
      autoMemory: await disabledAutoMemory(config.dataDir),
      logger,
      staticRoot: null,
      heartbeatMs: 50,
    })
    server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }) as Server
    const port = await waitForListening(server)
    const baseUrl = `http://127.0.0.1:${port}`

    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'secret' }),
    })
    assert.equal(login.status, 204)
    const oldCookie = cookieFrom(login)

    const command = chatCommand('session-slow', 'Slow Model', 'slow 问题')
    const session = await openChat(baseUrl, oldCookie, command)
    await slowStarted.promise
    // 确认第一段已经到客户端，再在流进行中换配置
    let sawText = false
    while (!sawText) {
      const event = await session.next()
      assert.ok(event, '流提前结束')
      if (event.type === 'text_delta') {
        sawText = true
        assert.equal(event.delta, '先写一段')
      }
    }

    const nextConfig = makeConfig({
      dataDir: config.dataDir,
      providers: [
        {
          id: 'deepseek',
          name: 'DeepSeek',
          api: 'anthropic-messages',
          baseUrl: upstream.url,
          apiKey: 'integration-key',
          models: [{ id: 'fast-model', name: 'Fast Model' }],
        },
      ],
      limits: { maxTokens: 4321 },
    })
    const reloaded = await runtime.reload(nextConfig, {})
    assert.equal(reloaded.config.limits.maxTokens, 4321)
    slowRelease.resolve()

    const events = await session.drain()
    const done = events.at(-1)
    assert.equal(done?.type, 'done')
    assert.equal(
      events.some((event) => event.type === 'error'),
      false
    )
    assert.equal(textOf(events), '先写一段再写一段')
    // 这一轮的 start 事件仍是原来的模型
    const start = events.find((event) => event.type === 'start')
    assert.deepEqual(start?.type === 'start' ? start.model : null, {
      provider: 'DeepSeek',
      name: 'Slow Model',
    })

    // 配置热更新不影响登录用户：旧 Cookie 照旧可用
    const oldStatus = (await (
      await fetch(`${baseUrl}/api/status`, { headers: { cookie: oldCookie } })
    ).json()) as { loggedIn: boolean }
    assert.equal(oldStatus.loggedIn, true)
    const newCookie = oldCookie

    // 下一轮用热更新后的模型
    const nextSession = await openChat(
      baseUrl,
      newCookie,
      chatCommand('session-fast', 'Fast Model', 'fast 问题')
    )
    const nextEvents = await nextSession.drain()
    assert.equal(nextEvents.at(-1)?.type, 'done')
    assert.equal(textOf(nextEvents), '回答：fast 问题')

    // 旧模型已经不在新配置里
    const stale = await openChat(
      baseUrl,
      newCookie,
      chatCommand('session-stale', 'Slow Model', '旧模型')
    )
    const staleEvents = await stale.drain()
    const staleError = staleEvents.find((event) => event.type === 'error')
    assert.equal(staleError?.type === 'error' ? staleError.kind : null, 'model_not_found')

    // 等后台收尾，避免关闭服务器时还有进行中的轮次
    const deadline = Date.now() + 3000
    while (turns.size() > 0 && Date.now() < deadline) {
      await sleep(10)
    }
  } finally {
    if (server !== null) {
      const active = server
      active.closeAllConnections()
      await new Promise<void>((resolve) => {
        active.close(() => resolve())
      })
    }
    await upstream.close()
  }
})

// ---------------------------------------------------------------------------
// config-check CLI
// ---------------------------------------------------------------------------

const runConfigCheck = (args: string[]): ReturnType<typeof spawnSync> => {
  const serverDir = path.resolve(import.meta.dirname, '..')
  return spawnSync(process.execPath, ['src/cli/config-check.ts', ...args], {
    cwd: serverDir,
    encoding: 'utf8',
    timeout: 30_000,
  })
}

test('config:check 合法配置退出 0，且不打印密钥和口令', () => {
  const root = makeTempDir('chatbot-config-check-ok-')
  const configPath = path.join(root, 'config.yaml')
  writeFileSync(
    configPath,
    [
      'listen: 127.0.0.1:0',
      'dataDir: ./data',
      'providers:',
      '  - id: deepseek',
      '    name: DeepSeek',
      '    api: anthropic-messages',
      '    baseUrl: http://127.0.0.1:1',
      '    apiKey: check-key-123',
      '    models:',
      '      - id: deepseek-flash',
      'title:',
      '  model: DeepSeek V4.1 Flash',
      '',
    ].join('\n')
  )
  const result = runConfigCheck(['--config', configPath])
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, output)
  assert.match(output, /配置文件：/)
  assert.match(output, /登录用户：没有/)
  assert.match(output, /DeepSeek/)
  assert.match(output, /密钥已配置/)
  assert.doesNotMatch(output, /check-key-123/)
})

test('config:check 打印登录用户数，不打印哈希', async () => {
  const root = makeTempDir('chatbot-config-check-users-')
  const configPath = path.join(root, 'config.yaml')
  writeFileSync(
    configPath,
    ['listen: 127.0.0.1:0', 'dataDir: ./data', 'providers: []', ''].join('\n')
  )
  const users = createUserStore({ dataDir: path.join(root, 'data') })
  const added = await users.add({ name: '甲', password: 'check-user-secret' })
  assert.equal(added.ok, true)
  const result = runConfigCheck(['--config', configPath])
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, output)
  assert.match(output, /登录用户：1 个/)
  assert.doesNotMatch(output, /check-user-secret/)
  assert.doesNotMatch(output, /"salt"|"hash"/)
})

test('config:check 非法配置退出 1，错误信息也不带密钥', () => {
  const root = makeTempDir('chatbot-config-check-bad-')
  const configPath = path.join(root, 'config.yaml')
  writeFileSync(
    configPath,
    [
      'listen: 127.0.0.1:0',
      'dataDir: ./data',
      'providers:',
      '  - id: a',
      '    name: Same',
      '    api: anthropic-messages',
      '    baseUrl: http://127.0.0.1:1',
      '    apiKey: bad-key-123',
      '    models:',
      '      - id: m1',
      '  - id: b',
      '    name: Same',
      '    api: anthropic-messages',
      '    baseUrl: http://127.0.0.1:1',
      '    models:',
      '      - id: m2',
      '',
    ].join('\n')
  )
  const result = runConfigCheck(['--config', configPath])
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  assert.equal(result.error, undefined)
  assert.equal(result.status, 1, output)
  assert.match(output, /供应商名重复/)
  assert.doesNotMatch(output, /bad-key-123/)
})

test('config:check 配置文件不存在退出 1', () => {
  const missing = path.join(makeTempDir('chatbot-config-check-missing-'), 'no.yaml')
  const result = runConfigCheck(['--config', missing])
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  assert.equal(result.error, undefined)
  assert.equal(result.status, 1, output)
  assert.match(output, /找不到配置文件/)
})

// DEFAULT_DATA_DIR 只用于证明导出存在且指向 server/data，和其他默认值一起锁住。
test('默认数据目录指向 server/data', () => {
  const serverDir = path.resolve(import.meta.dirname, '..')
  assert.equal(DEFAULT_DATA_DIR, path.join(serverDir, 'data'))
})
