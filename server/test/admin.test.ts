import { strict as assert } from 'node:assert'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Server } from 'node:http'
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
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import type { HttpBindings } from '@hono/node-server'
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type ProviderStreams,
} from '@earendil-works/pi-ai'
import {
  applySecretInput,
  collectSubmittedSecrets,
  createAdminApp,
  createAdminAuth,
  maskSecret,
  secretViewFromRaw,
  type AdminAuth,
} from '../src/admin/index.ts'
import { createTurnRegistry } from '../src/chat/turns.ts'
import {
  ConfigError,
  loadStartupConfig,
  parseListen,
  type ParseConfigDefaults,
} from '../src/config.ts'
import { createApp } from '../src/http/app.ts'
import { createLogger } from '../src/log.ts'
import type { RegistryDeps } from '../src/providers/registry.ts'
import { buildRuntimeSnapshot, createRuntimeHolder, type RuntimeHolder } from '../src/runtime.ts'
import type { SandboxAvailability, SandboxManager } from '../src/sandbox/types.ts'
import { userDir } from '../src/storage/files.ts'
import { createSessionStore, type SessionStore } from '../src/storage/sessions.ts'
import { FakeSandboxManager } from './fake-sandbox.ts'

/** 管理后台：独立登录、配置读写与热更新、上游发现、系统状态、静态文件。 */

const logger = createLogger(() => undefined)
const fakeApi = {} as unknown as ProviderStreams
const defaultRegistryDeps: RegistryDeps = {
  loadApi: async () => fakeApi,
  lookupBuiltin: () => undefined,
}

const fakeEnv = {
  incoming: { socket: { remoteAddress: '10.0.0.1', encrypted: false } },
  outgoing: {},
} as unknown as HttpBindings

const otherFakeEnv = {
  incoming: { socket: { remoteAddress: '10.0.0.2', encrypted: false } },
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

const jsonInit = (method: string, body: unknown, headers: Record<string, string> = {}) => ({
  method,
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
})

const postJson = (body: unknown, headers: Record<string, string> = {}) =>
  jsonInit('POST', body, headers)
const putJson = (body: unknown, headers: Record<string, string> = {}) =>
  jsonInit('PUT', body, headers)

const cookieFrom = (response: Response): string => {
  const raw = response.headers.getSetCookie()[0]
  assert.ok(raw, '响应没有 Set-Cookie')
  return raw.split(';')[0] ?? ''
}

const setupAdmin = async (app: ReturnType<typeof createApp>): Promise<string> => {
  const response = await app.request(
    '/admin/api/auth/setup',
    postJson({ password: 'admin-secret' }),
    fakeEnv
  )
  assert.equal(response.status, 204)
  return cookieFrom(response)
}

type HarnessOptions = {
  yaml?: string
  files?: Record<string, string>
  env?: NodeJS.ProcessEnv
  sandbox?: SandboxManager | null
  adminStaticRoot?: string | null
  registryDeps?: RegistryDeps
  fetchImpl?: typeof fetch
  auth?: AdminAuth
  now?: () => number
  sandboxAvailability?: SandboxAvailability
  onSandboxAvailabilityChanged?: () => void
}

type Harness = {
  app: ReturnType<typeof createApp>
  runtime: RuntimeHolder
  auth: AdminAuth
  dataDir: string
  root: string
  startup: Awaited<ReturnType<typeof loadStartupConfig>>
  close: () => void
}

const startupDefaultsOf = (
  startup: Awaited<ReturnType<typeof loadStartupConfig>>
): ParseConfigDefaults => {
  const envOverrides: NonNullable<ParseConfigDefaults['envOverrides']> = {}
  if (startup.envOverrides.listen !== undefined) {
    envOverrides.listen = parseListen(startup.envOverrides.listen)
  }
  if (startup.envOverrides.dataDir !== undefined) {
    envOverrides.dataDir = path.resolve(startup.envOverrides.dataDir)
  }
  if (startup.envOverrides.staticDir !== undefined) {
    envOverrides.staticDir =
      startup.envOverrides.staticDir === '' ? null : path.resolve(startup.envOverrides.staticDir)
  }
  return {
    listen: startup.config.listen,
    dataDir: startup.config.dataDir,
    staticDir: startup.config.staticDir,
    defaultSandboxImage: startup.config.sandbox.image,
    envOverrides,
  }
}

const makeHarness = async (options: HarnessOptions = {}): Promise<Harness> => {
  const root = makeTempDir('chatbot-admin-')
  const dataDir = path.join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  if (options.yaml !== undefined) {
    writeFileSync(path.join(dataDir, 'config.yaml'), options.yaml)
  }
  for (const [name, content] of Object.entries(options.files ?? {})) {
    writeFileSync(path.join(dataDir, name), content)
  }
  const env: NodeJS.ProcessEnv = {
    CHATBOT_DATA_DIR: dataDir,
    CHATBOT_STATIC_DIR: '',
    ...options.env,
  }
  const startup = await loadStartupConfig([], env)
  const registryDeps = options.registryDeps ?? defaultRegistryDeps
  const initial = await buildRuntimeSnapshot(startup.config, startup.rawDoc, { registryDeps })
  const runtime = createRuntimeHolder(initial, {
    configPath: startup.configPath,
    hostDataDir: startup.hostDataDir,
    envOverrides: startup.envOverrides,
    registryDeps,
  })
  const auth = options.auth ?? createAdminAuth({ dataDir, env })
  await auth.init()
  const turns = createTurnRegistry()
  const sandbox = options.sandbox === undefined ? null : options.sandbox
  const adminApp = createAdminApp({
    auth,
    runtime,
    sandbox,
    turns,
    adminStaticRoot: options.adminStaticRoot ?? null,
    env,
    startupDefaults: startupDefaultsOf(startup),
    registryDeps,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.now === undefined ? {} : { now: options.now }),
    logger,
    ...(options.onSandboxAvailabilityChanged === undefined
      ? {}
      : { onSandboxAvailabilityChanged: options.onSandboxAvailabilityChanged }),
  })
  const sessions = createSessionStore(userDir(startup.config.dataDir))
  openStores.push(sessions)
  const app = createApp({
    runtime,
    turns,
    sandbox,
    sessions,
    logger,
    staticRoot: null,
    admin: adminApp,
    ...(options.sandboxAvailability === undefined
      ? {}
      : { sandboxAvailability: options.sandboxAvailability }),
  })
  return {
    app,
    runtime,
    auth,
    dataDir,
    root,
    startup,
    close: () => sessions.close(),
  }
}

const statusOf = (
  response: Response
): Promise<{ setupRequired: boolean; loggedIn: boolean; passwordSource: string }> =>
  response.json() as Promise<{
    setupRequired: boolean
    loggedIn: boolean
    passwordSource: string
  }>

// ---------------------------------------------------------------------------
// 登录与口令
// ---------------------------------------------------------------------------

test('管理员首次设置：密码长度、admin.json 权限、Cookie 属性，第二次设置返回 409', async () => {
  const harness = await makeHarness()

  const before = await statusOf(await harness.app.request('/admin/api/status', {}, fakeEnv))
  assert.deepEqual(before, {
    setupRequired: true,
    loggedIn: false,
    passwordSource: 'uninitialized',
  })

  const tooShort = await harness.app.request(
    '/admin/api/auth/setup',
    postJson({ password: '12345' }),
    fakeEnv
  )
  assert.equal(tooShort.status, 400)

  const setup = await harness.app.request(
    '/admin/api/auth/setup',
    postJson({ password: 'admin-secret' }),
    fakeEnv
  )
  assert.equal(setup.status, 204)
  const setCookie = setup.headers.getSetCookie()[0] ?? ''
  assert.match(setCookie, /chatbot_admin=/)
  assert.match(setCookie, /Path=\/admin/)
  assert.match(setCookie, /HttpOnly/)
  assert.match(setCookie, /SameSite=Strict/)
  assert.doesNotMatch(setCookie, /Secure/)
  const cookie = cookieFrom(setup)

  const adminFile = path.join(harness.dataDir, 'admin.json')
  assert.equal(existsSync(adminFile), true)
  assert.equal(statSync(adminFile).mode & 0o777, 0o600)
  const stored = JSON.parse(readFileSync(adminFile, 'utf8')) as {
    version: number
    salt: string
    hash: string
  }
  assert.equal(stored.version, 1)
  assert.match(stored.salt, /^[0-9a-f]{32}$/)
  assert.match(stored.hash, /^[0-9a-f]{64}$/)
  assert.equal(JSON.stringify(stored).includes('admin-secret'), false)
  assert.deepEqual(
    readdirSync(harness.dataDir).filter((name) => name.includes('.tmp.')),
    []
  )

  const after = await statusOf(
    await harness.app.request('/admin/api/status', { headers: { cookie } }, fakeEnv)
  )
  assert.deepEqual(after, {
    setupRequired: false,
    loggedIn: true,
    passwordSource: 'file',
  })

  const again = await harness.app.request(
    '/admin/api/auth/setup',
    postJson({ password: 'another-secret' }),
    fakeEnv
  )
  assert.equal(again.status, 409)
})

test('管理员登录：错误口令 401，连续 10 次失败后 429，换来源地址可以登录，退出清 Cookie', async () => {
  const harness = await makeHarness()
  await setupAdmin(harness.app)

  for (let index = 0; index < 10; index += 1) {
    const wrong = await harness.app.request(
      '/admin/api/auth/login',
      postJson({ password: 'wrong-secret' }),
      fakeEnv
    )
    assert.equal(wrong.status, 401)
  }
  const limited = await harness.app.request(
    '/admin/api/auth/login',
    postJson({ password: 'admin-secret' }),
    fakeEnv
  )
  assert.equal(limited.status, 429)

  const login = await harness.app.request(
    '/admin/api/auth/login',
    postJson({ password: 'admin-secret' }),
    otherFakeEnv
  )
  assert.equal(login.status, 204)
  const cookie = cookieFrom(login)
  assert.match(cookie, /^chatbot_admin=/)

  const logout = await harness.app.request(
    '/admin/api/auth/logout',
    postJson({}, { cookie }),
    fakeEnv
  )
  assert.equal(logout.status, 204)
  const cleared = logout.headers.getSetCookie()[0] ?? ''
  assert.match(cleared, /^chatbot_admin=;/)
  assert.match(cleared, /Max-Age=0/)
  assert.match(cleared, /Path=\/admin/)
})

test('修改管理员口令：错误的当前口令 401，成功后旧 Cookie 立即失效并换发新 Cookie', async () => {
  const harness = await makeHarness()
  const oldCookie = await setupAdmin(harness.app)

  const wrong = await harness.app.request(
    '/admin/api/auth/password',
    postJson(
      { currentPassword: 'not-the-password', newPassword: 'new-admin-secret' },
      { cookie: oldCookie }
    ),
    fakeEnv
  )
  assert.equal(wrong.status, 401)

  const short = await harness.app.request(
    '/admin/api/auth/password',
    postJson({ currentPassword: 'admin-secret', newPassword: '123' }, { cookie: oldCookie }),
    fakeEnv
  )
  assert.equal(short.status, 400)

  const change = await harness.app.request(
    '/admin/api/auth/password',
    postJson(
      { currentPassword: 'admin-secret', newPassword: 'new-admin-secret' },
      { cookie: oldCookie }
    ),
    fakeEnv
  )
  assert.equal(change.status, 204)
  const newCookie = cookieFrom(change)
  assert.notEqual(newCookie, oldCookie)

  const oldConfig = await harness.app.request(
    '/admin/api/config',
    { headers: { cookie: oldCookie } },
    fakeEnv
  )
  assert.equal(oldConfig.status, 401)
  const newConfig = await harness.app.request(
    '/admin/api/config',
    { headers: { cookie: newCookie } },
    fakeEnv
  )
  assert.equal(newConfig.status, 200)

  const oldLogin = await harness.app.request(
    '/admin/api/auth/login',
    postJson({ password: 'admin-secret' }),
    fakeEnv
  )
  assert.equal(oldLogin.status, 401)
  const newLogin = await harness.app.request(
    '/admin/api/auth/login',
    postJson({ password: 'new-admin-secret' }),
    fakeEnv
  )
  assert.equal(newLogin.status, 204)
})

test('环境变量口令：ADMIN_PASSWORD 覆盖 admin.json，且不能通过后台修改', async () => {
  const root = makeTempDir('chatbot-admin-env-')
  const dataDir = path.join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const fileAuth = createAdminAuth({ dataDir })
  await fileAuth.init()
  const written = await fileAuth.setup('file-secret')
  assert.equal(written.ok, true)

  const env = { ADMIN_PASSWORD: 'env-secret' }
  const auth = createAdminAuth({ dataDir, env })
  await auth.init()
  const harness = await makeHarness({ auth, env })
  assert.deepEqual(auth.status(undefined), {
    setupRequired: false,
    loggedIn: false,
    passwordSource: 'env',
  })

  const fileLogin = await harness.app.request(
    '/admin/api/auth/login',
    postJson({ password: 'file-secret' }),
    fakeEnv
  )
  assert.equal(fileLogin.status, 401)

  const envLogin = await harness.app.request(
    '/admin/api/auth/login',
    postJson({ password: 'env-secret' }),
    fakeEnv
  )
  assert.equal(envLogin.status, 204)
  const cookie = cookieFrom(envLogin)

  const change = await harness.app.request(
    '/admin/api/auth/password',
    postJson({ currentPassword: 'env-secret', newPassword: 'another-secret' }, { cookie }),
    fakeEnv
  )
  assert.equal(change.status, 400)
  const body = (await change.json()) as { error: { message: string } }
  assert.match(body.error.message, /环境变量/)
})

test('ADMIN_PASSWORD_FILE：读文件里的口令；文件读不到或为空时启动抛 ConfigError', async () => {
  const root = makeTempDir('chatbot-admin-env-file-')
  const dataDir = path.join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const passwordFile = path.join(root, 'admin-password.txt')
  writeFileSync(passwordFile, '  file-env-secret  \n')

  const env = { ADMIN_PASSWORD_FILE: passwordFile }
  const auth = createAdminAuth({ dataDir, env })
  await auth.init()
  const harness = await makeHarness({ auth, env })
  const login = await harness.app.request(
    '/admin/api/auth/login',
    postJson({ password: 'file-env-secret' }),
    fakeEnv
  )
  assert.equal(login.status, 204)

  const emptyFile = path.join(root, 'empty.txt')
  writeFileSync(emptyFile, '   \n')
  const emptyAuth = createAdminAuth({
    dataDir: path.join(root, 'empty-data'),
    env: { ADMIN_PASSWORD_FILE: emptyFile },
  })
  await assert.rejects(emptyAuth.init(), ConfigError)

  const missingAuth = createAdminAuth({
    dataDir: path.join(root, 'missing-data'),
    env: { ADMIN_PASSWORD_FILE: path.join(root, 'missing.txt') },
  })
  await assert.rejects(missingAuth.init(), ConfigError)
})

test('Cookie 隔离：聊天 Cookie 进不了后台，后台 Cookie 进不了聊天接口', async () => {
  const harness = await makeHarness({
    yaml: [
      'auth:',
      '  password: chat-secret',
      'providers:',
      '  - id: test',
      '    name: Test',
      '    api: anthropic-messages',
      '    baseUrl: http://127.0.0.1:1',
      '    apiKey: chat-provider-key',
      '    models:',
      '      - id: test-model',
      '',
    ].join('\n'),
  })
  const adminCookie = await setupAdmin(harness.app)

  const chatLogin = await harness.app.request(
    '/api/auth/login',
    postJson({ password: 'chat-secret' }),
    fakeEnv
  )
  assert.equal(chatLogin.status, 204)
  const chatCookie = cookieFrom(chatLogin)

  const withChatCookie = await harness.app.request(
    '/admin/api/config',
    { headers: { cookie: chatCookie } },
    fakeEnv
  )
  assert.equal(withChatCookie.status, 401)

  const withAdminCookie = await harness.app.request(
    '/api/models',
    { headers: { cookie: adminCookie } },
    fakeEnv
  )
  assert.equal(withAdminCookie.status, 401)

  const chatConfig = await harness.app.request(
    '/admin/api/config',
    { headers: { cookie: adminCookie } },
    fakeEnv
  )
  assert.equal(chatConfig.status, 200)
})

test('后台写接口校验 Origin：跨源 POST/PUT 返回 403，同源和没有 Origin 的请求放行', async () => {
  const harness = await makeHarness()
  const cookie = await setupAdmin(harness.app)

  const forged = await harness.app.request(
    '/admin/api/auth/login',
    postJson({ password: 'admin-secret' }, { origin: 'https://evil.example' }),
    fakeEnv
  )
  assert.equal(forged.status, 403)

  const sameOrigin = await harness.app.request(
    '/admin/api/auth/login',
    postJson({ password: 'admin-secret' }, { origin: 'http://example.test', host: 'example.test' }),
    fakeEnv
  )
  assert.equal(sameOrigin.status, 204)

  const forgedPut = await harness.app.request(
    '/admin/api/config',
    putJson({ providers: [] }, { cookie, origin: 'https://evil.example' }),
    fakeEnv
  )
  assert.equal(forgedPut.status, 403)

  const noOrigin = await harness.app.request('/admin/api/config', { headers: { cookie } }, fakeEnv)
  assert.equal(noOrigin.status, 200)
})

// ---------------------------------------------------------------------------
// 配置读取与保存
// ---------------------------------------------------------------------------

test('GET 配置：不出现任何完整密钥或口令，inline 只给掩码，file/env 给来源和引用', async () => {
  const fileKey = 'file-provider-key-value'
  const envProviderKey = 'env-provider-key-value'
  const envSearchKey = 'env-search-key-value'
  const harness = await makeHarness({
    yaml: [
      'auth:',
      '  password: chat-password-123456',
      'providers:',
      '  - id: inline',
      '    name: Inline',
      '    api: anthropic-messages',
      '    baseUrl: http://127.0.0.1:1',
      '    apiKey: sk-inline-abcdefghijklmnop',
      '    models:',
      '      - id: m1',
      '  - id: file',
      '    name: File',
      '    api: anthropic-messages',
      '    baseUrl: http://127.0.0.1:1',
      '    apiKeyFile: ./file-key.txt',
      '    models:',
      '      - id: m2',
      '  - id: env',
      '    name: Env',
      '    api: anthropic-messages',
      '    baseUrl: http://127.0.0.1:1',
      '    apiKeyEnv: ADMIN_TEST_KEY',
      '    models:',
      '      - id: m3',
      'search:',
      '  provider: deepseek',
      '  apiKeyEnv: ADMIN_SEARCH_KEY',
      'fetch:',
      '  provider: deepseek',
      '',
    ].join('\n'),
    env: { ADMIN_TEST_KEY: envProviderKey, ADMIN_SEARCH_KEY: envSearchKey },
    files: { 'file-key.txt': `${fileKey}\n` },
  })
  const cookie = await setupAdmin(harness.app)

  const response = await harness.app.request('/admin/api/config', { headers: { cookie } }, fakeEnv)
  assert.equal(response.status, 200)
  const text = await response.text()
  for (const secret of [
    'sk-inline-abcdefghijklmnop',
    'chat-password-123456',
    fileKey,
    envProviderKey,
    envSearchKey,
  ]) {
    assert.equal(text.includes(secret), false)
  }

  const body = JSON.parse(text) as {
    config: {
      auth: {
        enabled: boolean
        password: { configured: boolean; source: string; preview?: string }
      }
      providers: {
        id: string
        apiKey: { configured: boolean; source: string; preview?: string; ref?: string }
      }[]
      search: { apiKey: { configured: boolean; source: string; ref?: string } }
      fetch: {
        provider: string
        apiKey: { configured: boolean; source: string }
        inheritedFromSearch: boolean
      }
      sandbox: { image: string; pidsLimit: number; idleMs: number }
      title: { enabled: boolean; model: string }
      memory: { enabled: boolean; model: string }
    }
    resolvedModels: { providerId: string; modelId: string; modelName: string }[]
    infra: { configPath: string; dataDir: string; listen: string; nodeVersion: string }
  }
  assert.equal(body.config.auth.enabled, true)
  assert.equal(body.config.auth.password.source, 'inline')
  assert.equal(body.config.auth.password.preview, 'chat…3456')

  const inline = body.config.providers.find((provider) => provider.id === 'inline')
  assert.ok(inline)
  assert.equal(inline.apiKey.source, 'inline')
  assert.equal(inline.apiKey.preview, 'sk-i…mnop')
  assert.equal(inline.apiKey.configured, true)

  const file = body.config.providers.find((provider) => provider.id === 'file')
  assert.ok(file)
  assert.deepEqual(file.apiKey, {
    configured: true,
    source: 'file',
    ref: './file-key.txt',
  })

  const envProvider = body.config.providers.find((provider) => provider.id === 'env')
  assert.ok(envProvider)
  assert.deepEqual(envProvider.apiKey, {
    configured: true,
    source: 'env',
    ref: 'ADMIN_TEST_KEY',
  })

  assert.equal(body.config.search.apiKey.source, 'env')
  assert.equal(body.config.search.apiKey.ref, 'ADMIN_SEARCH_KEY')
  assert.equal(body.config.search.apiKey.configured, true)
  assert.equal(body.config.fetch.provider, 'deepseek')
  assert.equal(body.config.fetch.inheritedFromSearch, true)
  assert.equal(body.config.fetch.apiKey.configured, true)
  assert.equal(body.config.sandbox.image, 'chatbot-sandbox:local')
  assert.equal(body.config.title.enabled, false)
  assert.equal(body.config.memory.enabled, false)
  assert.equal(body.config.memory.model, '')

  assert.deepEqual(body.resolvedModels.map((model) => model.modelId).sort(), ['m1', 'm2', 'm3'])
  assert.equal(body.infra.configPath, path.join(harness.dataDir, 'config.yaml'))
  assert.equal(body.infra.dataDir, harness.dataDir)
  assert.equal(body.infra.listen, '127.0.0.1:8790')
  assert.match(body.infra.nodeVersion, /^v\d+/)
})

test('短密钥只显示圆点，不泄露任何字符', async () => {
  const harness = await makeHarness({
    yaml: [
      'providers:',
      '  - id: short',
      '    name: Short',
      '    api: anthropic-messages',
      '    baseUrl: http://127.0.0.1:1',
      '    apiKey: zq',
      '    models:',
      '      - id: m1',
      '',
    ].join('\n'),
  })
  const cookie = await setupAdmin(harness.app)
  const response = await harness.app.request('/admin/api/config', { headers: { cookie } }, fakeEnv)
  const text = await response.text()
  assert.equal(text.includes('"zq"'), false)
  const body = JSON.parse(text) as {
    config: { providers: { apiKey: { preview?: string } }[] }
  }
  assert.equal(body.config.providers[0]?.apiKey.preview, '••••')
})

test('PUT 配置：新增供应商、聊天口令、搜索、标题和记忆，立即写盘且不用重启就生效', async () => {
  const harness = await makeHarness()
  const adminCookie = await setupAdmin(harness.app)

  const update = {
    auth: { enabled: true, password: { mode: 'inline', value: 'new-chat-password' } },
    providers: [
      {
        id: 'deepseek',
        name: 'DeepSeek',
        api: 'anthropic-messages',
        baseUrl: 'https://api.deepseek.com/anthropic',
        apiKey: { mode: 'inline', value: 'sk-provider-1234567890' },
        models: [
          {
            id: 'deepseek-flash',
            name: 'DeepSeek V4.1 Flash',
            contextWindow: 1_000_000,
            maxTokens: 384_000,
          },
        ],
      },
    ],
    search: {
      enabled: true,
      provider: 'deepseek',
      apiKey: { mode: 'inline', value: 'sk-search-1234567890' },
      anthropic: {
        baseUrl: 'https://api.deepseek.com/anthropic/v1',
        model: 'deepseek-v4-flash',
        maxUses: 2,
      },
    },
    fetch: { provider: 'deepseek', apiKey: { mode: 'keep' } },
    sandbox: {
      image: 'chatbot-sandbox:test',
      memoryMb: 2048,
      cpus: 2,
      pidsLimit: 512,
      idleMs: 60_000,
    },
    memory: {
      enabled: true,
      model: 'deepseek-flash',
      cooldownHours: 12,
      batchMinSessions: 2,
      batchMinChars: 100,
      batchMaxSessions: 4,
      batchMaxChars: 500,
      maxIntervalDays: 3,
    },
    title: { enabled: true, model: 'deepseek-flash' },
    limits: { maxTokens: 1234, maxSteps: 8 },
  }

  const saved = await harness.app.request(
    '/admin/api/config',
    putJson(update, { cookie: adminCookie }),
    fakeEnv
  )
  assert.equal(saved.status, 200)
  const savedBody = (await saved.json()) as {
    config: {
      auth: { enabled: boolean; password: { source: string } }
      providers: { id: string; apiKey: { configured: boolean; source: string } }[]
      search: { enabled: boolean }
      title: { enabled: boolean }
      memory: { enabled: boolean }
      limits: { maxTokens?: number; maxSteps?: number }
    }
  }
  assert.equal(savedBody.config.auth.enabled, true)
  assert.equal(savedBody.config.auth.password.source, 'inline')
  assert.equal(savedBody.config.providers[0]?.apiKey.source, 'inline')
  assert.equal(savedBody.config.providers[0]?.apiKey.configured, true)
  assert.equal(savedBody.config.search.enabled, true)
  assert.equal(savedBody.config.title.enabled, true)
  assert.equal(savedBody.config.memory.enabled, true)
  assert.deepEqual(savedBody.config.limits, { maxTokens: 1234, maxSteps: 8 })

  const configFile = path.join(harness.dataDir, 'config.yaml')
  assert.equal(existsSync(configFile), true)
  assert.equal(statSync(configFile).mode & 0o777, 0o600)
  const yaml = readFileSync(configFile, 'utf8')
  assert.match(yaml, /providers:/)
  assert.match(yaml, /apiKey: sk-provider-1234567890/)
  assert.doesNotMatch(yaml, /^listen:/m)
  assert.doesNotMatch(yaml, /^dataDir:/m)
  assert.doesNotMatch(yaml, /^staticDir:/m)

  // 聊天接口立即按新配置工作：未登录时要求登录
  const chatStatus = await harness.app.request('/api/status', {}, fakeEnv)
  const statusBody = (await chatStatus.json()) as {
    authRequired: boolean
    loggedIn: boolean
  }
  assert.deepEqual(statusBody, { authRequired: true, loggedIn: false })

  const chatLogin = await harness.app.request(
    '/api/auth/login',
    postJson({ password: 'new-chat-password', mode: 'bearer' }),
    fakeEnv
  )
  assert.equal(chatLogin.status, 200)
  const tokenBody = (await chatLogin.json()) as { token: string | null }
  assert.ok(typeof tokenBody.token === 'string')
  const models = await harness.app.request(
    '/api/models',
    { headers: { authorization: `Bearer ${tokenBody.token}` } },
    fakeEnv
  )
  assert.equal(models.status, 200)
  const modelsBody = (await models.json()) as {
    providers: { name: string; models: { name: string }[] }[]
    web: { available: boolean }
  }
  assert.equal(modelsBody.providers[0]?.name, 'DeepSeek')
  assert.equal(modelsBody.providers[0]?.models[0]?.name, 'DeepSeek V4.1 Flash')
  assert.equal(modelsBody.web.available, true)
})

test('保存无关改动时保留 apiKeyFile/apiKeyEnv，改名时用 previousId 保留旧密钥', async () => {
  const harness = await makeHarness({
    yaml: [
      'providers:',
      '  - id: inline',
      '    name: Inline',
      '    api: anthropic-messages',
      '    baseUrl: http://127.0.0.1:1',
      '    apiKey: sk-rename-secret-123456',
      '    models:',
      '      - id: m1',
      '  - id: file',
      '    name: File',
      '    api: anthropic-messages',
      '    baseUrl: http://127.0.0.1:1',
      '    apiKeyFile: ./file-key.txt',
      '    models:',
      '      - id: m2',
      '  - id: env',
      '    name: Env',
      '    api: anthropic-messages',
      '    baseUrl: http://127.0.0.1:1',
      '    apiKeyEnv: ADMIN_TEST_KEY',
      '    models:',
      '      - id: m3',
      '',
    ].join('\n'),
    env: { ADMIN_TEST_KEY: 'env-key-value' },
    files: { 'file-key.txt': 'file-key-value\n' },
  })
  const cookie = await setupAdmin(harness.app)

  const keepBody = {
    providers: [
      {
        id: 'inline',
        name: 'Inline',
        api: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:1',
        apiKey: { mode: 'keep' },
        models: [{ id: 'm1' }],
      },
      {
        id: 'file',
        name: 'File',
        api: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:1',
        apiKey: { mode: 'keep' },
        models: [{ id: 'm2' }],
      },
      {
        id: 'env',
        name: 'Env',
        api: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:1',
        apiKey: { mode: 'keep' },
        models: [{ id: 'm3' }],
      },
    ],
    limits: { maxTokens: 999 },
  }
  const kept = await harness.app.request(
    '/admin/api/config',
    putJson(keepBody, { cookie }),
    fakeEnv
  )
  assert.equal(kept.status, 200)
  const beforeEach = readFileSync(path.join(harness.dataDir, 'config.yaml'), 'utf8')
  assert.match(beforeEach, /apiKeyFile: \.\/file-key\.txt/)
  assert.match(beforeEach, /apiKeyEnv: ADMIN_TEST_KEY/)
  assert.match(beforeEach, /apiKey: sk-rename-secret-123456/)

  const renamedBody = {
    providers: [
      {
        id: 'renamed',
        previousId: 'inline',
        name: 'Renamed',
        api: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:1',
        apiKey: { mode: 'keep' },
        models: [{ id: 'm1' }],
      },
    ],
    limits: { maxTokens: 999 },
  }
  const renamed = await harness.app.request(
    '/admin/api/config',
    putJson(renamedBody, { cookie }),
    fakeEnv
  )
  assert.equal(renamed.status, 200)
  const yaml = readFileSync(path.join(harness.dataDir, 'config.yaml'), 'utf8')
  assert.match(yaml, /id: renamed/)
  assert.match(yaml, /apiKey: sk-rename-secret-123456/)
  assert.doesNotMatch(yaml, /id: inline/)
  assert.equal(harness.runtime.current().config.providers[0]?.apiKey, 'sk-rename-secret-123456')
})

test('GET 出来的配置原样改成输入再 PUT 回去可以通过（密钥用 keep）', async () => {
  const harness = await makeHarness({
    yaml: [
      'auth:',
      '  password: chat-secret',
      'providers:',
      '  - id: deepseek',
      '    name: DeepSeek',
      '    api: anthropic-messages',
      '    baseUrl: https://api.deepseek.com/anthropic',
      '    apiKeyEnv: ADMIN_TEST_KEY',
      '    models:',
      '      - id: deepseek-flash',
      'search:',
      '  provider: deepseek',
      '  apiKeyEnv: ADMIN_SEARCH_KEY',
      'title:',
      '  model: deepseek-flash',
      '',
    ].join('\n'),
    env: { ADMIN_TEST_KEY: 'roundtrip-provider-key', ADMIN_SEARCH_KEY: 'roundtrip-search-key' },
  })
  const cookie = await setupAdmin(harness.app)
  const read = await harness.app.request('/admin/api/config', { headers: { cookie } }, fakeEnv)
  assert.equal(read.status, 200)
  const dto = (await read.json()) as {
    config: {
      auth: { enabled: boolean }
      providers: {
        id: string
        name: string
        api: string
        baseUrl: string
        compat?: Record<string, unknown>
        models: {
          id: string
          name?: string
          contextWindow?: number
          maxTokens?: number
          input?: string[]
          cost?: Record<string, number>
          reasoning?: boolean
          thinkingLevelMap?: Record<string, string | null>
          compat?: Record<string, unknown>
        }[]
      }[]
      search: {
        enabled: boolean
        provider: string
        anthropic: { baseUrl: string; model: string; maxUses: number }
      }
      fetch: { provider: string }
      sandbox: {
        image: string
        memoryMb?: number
        cpus?: number
        pidsLimit: number
        idleMs: number
      }
      memory: {
        enabled: boolean
        model: string
        cooldownHours: number
        batchMinSessions: number
        batchMinChars: number
        batchMaxSessions: number
        batchMaxChars: number
        maxIntervalDays: number
      }
      title: { enabled: boolean; model: string }
      limits: { maxTokens?: number; idleMs?: number; maxSteps?: number }
    }
  }
  const input = {
    auth: { enabled: dto.config.auth.enabled, password: { mode: 'keep' } },
    providers: dto.config.providers.map((provider) => ({
      id: provider.id,
      name: provider.name,
      api: provider.api,
      baseUrl: provider.baseUrl,
      apiKey: { mode: 'keep' },
      compat: provider.compat,
      models: provider.models.map((model) => ({
        id: model.id,
        name: model.name,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        input: model.input,
        cost: model.cost,
        reasoning: model.reasoning,
        thinkingLevelMap: model.thinkingLevelMap,
        compat: model.compat,
      })),
    })),
    search: {
      enabled: dto.config.search.enabled,
      provider: dto.config.search.provider,
      apiKey: { mode: 'keep' },
      anthropic: dto.config.search.anthropic,
    },
    fetch: { provider: dto.config.fetch.provider, apiKey: { mode: 'keep' } },
    sandbox: dto.config.sandbox,
    memory: dto.config.memory,
    title: dto.config.title,
    limits: dto.config.limits,
  }
  const saved = await harness.app.request('/admin/api/config', putJson(input, { cookie }), fakeEnv)
  assert.equal(saved.status, 200)
  const yaml = readFileSync(path.join(harness.dataDir, 'config.yaml'), 'utf8')
  assert.match(yaml, /apiKeyEnv: ADMIN_TEST_KEY/)
  assert.match(yaml, /apiKeyEnv: ADMIN_SEARCH_KEY/)
  assert.match(yaml, /^auth:/m)
})

test('保存默认的 DeepSeek 读网页时不写空的 fetch 段，避免要求一个并不存在的密钥', async () => {
  const harness = await makeHarness()
  const cookie = await setupAdmin(harness.app)
  const response = await harness.app.request(
    '/admin/api/config',
    putJson(
      {
        providers: [],
        fetch: { provider: 'deepseek', apiKey: { mode: 'keep' } },
      },
      { cookie }
    ),
    fakeEnv
  )
  assert.equal(response.status, 200)
  const yaml = readFileSync(path.join(harness.dataDir, 'config.yaml'), 'utf8')
  assert.doesNotMatch(yaml, /^fetch:/m)

  const body = (await response.json()) as {
    config: { fetch: { provider: string; apiKey: { configured: boolean } } }
  }
  assert.equal(body.config.fetch.provider, 'deepseek')
  assert.equal(body.config.fetch.apiKey.configured, false)
})

test('无效配置返回 400：磁盘和运行时不改变，报错不回显提交的 inline 密钥', async () => {
  const original = 'providers: []\n'
  const harness = await makeHarness({ yaml: original })
  const cookie = await setupAdmin(harness.app)
  const configFile = path.join(harness.dataDir, 'config.yaml')

  const duplicateSecret = 'sk-never-echo-duplicate-name'
  const duplicate = {
    providers: [
      {
        id: 'a',
        name: 'Same',
        api: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:1',
        apiKey: { mode: 'inline', value: duplicateSecret },
        models: [{ id: 'm1' }],
      },
      {
        id: 'b',
        name: 'Same',
        api: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:1',
        apiKey: { mode: 'inline', value: duplicateSecret },
        models: [{ id: 'm2' }],
      },
    ],
  }
  const duplicateResponse = await harness.app.request(
    '/admin/api/config',
    putJson(duplicate, { cookie }),
    fakeEnv
  )
  assert.equal(duplicateResponse.status, 400)
  const duplicateText = await duplicateResponse.text()
  assert.match(duplicateText, /供应商名重复/)
  assert.equal(duplicateText.includes(duplicateSecret), false)
  assert.equal(readFileSync(configFile, 'utf8'), original)
  assert.equal(harness.runtime.current().config.providers.length, 0)

  const unknownSecret = 'sk-never-echo-unknown-api'
  const unknownApi = {
    providers: [
      {
        id: 'a',
        name: 'A',
        api: 'not-a-real-api',
        baseUrl: 'http://127.0.0.1:1',
        apiKey: { mode: 'inline', value: unknownSecret },
        models: [{ id: 'm1' }],
      },
    ],
  }
  const unknownResponse = await harness.app.request(
    '/admin/api/config',
    putJson(unknownApi, { cookie }),
    fakeEnv
  )
  assert.equal(unknownResponse.status, 400)
  const unknownText = await unknownResponse.text()
  assert.match(unknownText, /not-a-real-api/)
  assert.equal(unknownText.includes(unknownSecret), false)
  assert.equal(readFileSync(configFile, 'utf8'), original)
  assert.equal(harness.runtime.current().config.providers.length, 0)

  const duplicateModel = {
    providers: [
      {
        id: 'a',
        name: 'A',
        api: 'anthropic-messages',
        baseUrl: 'http://127.0.0.1:1',
        models: [{ id: 'same-id' }, { id: 'same-id' }],
      },
    ],
  }
  const duplicateModelResponse = await harness.app.request(
    '/admin/api/config',
    putJson(duplicateModel, { cookie }),
    fakeEnv
  )
  assert.equal(duplicateModelResponse.status, 400)
  assert.equal(readFileSync(configFile, 'utf8'), original)
})

// ---------------------------------------------------------------------------
// 内置目录与上游
// ---------------------------------------------------------------------------

test('GET catalog：精选预设、pi-ai 内置目录和可用协议', async () => {
  const harness = await makeHarness()
  const cookie = await setupAdmin(harness.app)
  const response = await harness.app.request('/admin/api/catalog', { headers: { cookie } }, fakeEnv)
  assert.equal(response.status, 200)
  const body = (await response.json()) as {
    supportedApis: string[]
    curatedPresets: { key: string; baseUrl: string; recommendedModels: { id: string }[] }[]
    builtinProviders: {
      id: string
      api: string
      baseUrl: string
      models: { id: string; name: string; contextWindow: number; maxTokens: number }[]
    }[]
  }
  assert.ok(body.supportedApis.includes('anthropic-messages'))
  assert.ok(body.supportedApis.includes('openai-completions'))
  assert.deepEqual(
    body.curatedPresets.map((preset) => preset.key),
    [
      'deepseek-anthropic',
      'deepseek-openai',
      'anthropic',
      'openai',
      'google',
      'openrouter',
      'custom',
    ]
  )
  const deepseek = body.curatedPresets.find((preset) => preset.key === 'deepseek-anthropic')
  assert.equal(deepseek?.baseUrl, 'https://api.deepseek.com/anthropic')
  assert.ok((deepseek?.recommendedModels.length ?? 0) > 0)

  const anthropic = body.builtinProviders.find((provider) => provider.id === 'anthropic')
  assert.ok(anthropic)
  assert.equal(anthropic.api, 'anthropic-messages')
  assert.ok(anthropic.models.length > 0)
  assert.ok(anthropic.models.every((model) => model.id !== '' && model.maxTokens > 0))
})

type RecordedRequest = { url: string; headers: IncomingMessage['headers'] }

const startDiscoveryServer = async (
  handler: (request: RecordedRequest, response: ServerResponse) => void
): Promise<{ url: string; requests: RecordedRequest[]; close: () => Promise<void> }> => {
  const requests: RecordedRequest[] = []
  const server: Server = createServer((request, response) => {
    const recorded: RecordedRequest = {
      url: request.url ?? '/',
      headers: request.headers,
    }
    requests.push(recorded)
    handler(recorded, response)
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}

const jsonResponse = (response: ServerResponse, status: number, body: unknown): void => {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(body))
}

test('上游模型发现：OpenAI、Anthropic、Gemini 的 URL 和鉴权头正确，Gemini 密钥不进查询串，错误抹掉密钥', async () => {
  const server = await startDiscoveryServer((request, response) => {
    if (request.url === '/openai/models') {
      jsonResponse(response, 200, {
        data: [{ id: 'openai-b' }, { id: 'openai-a' }],
      })
      return
    }
    if (request.url === '/anthropic/v1/models') {
      jsonResponse(response, 200, {
        data: [{ id: 'claude-b', display_name: 'Claude B' }, { id: 'claude-a' }],
      })
      return
    }
    if (request.url === '/gemini/v1beta/models') {
      jsonResponse(response, 200, {
        models: [{ name: 'models/gemini-b', displayName: 'Gemini B' }, { name: 'models/gemini-a' }],
      })
      return
    }
    if (request.url === '/bad/models') {
      response.writeHead(401, { 'content-type': 'text/plain' })
      response.end('invalid key sk-bad-discover-key')
      return
    }
    response.writeHead(404)
    response.end()
  })
  try {
    const harness = await makeHarness()
    const cookie = await setupAdmin(harness.app)

    const openai = await harness.app.request(
      '/admin/api/providers/discover',
      postJson(
        {
          api: 'openai-completions',
          baseUrl: `${server.url}/openai`,
          apiKey: { mode: 'inline', value: 'sk-openai-discover' },
        },
        { cookie }
      ),
      fakeEnv
    )
    assert.equal(openai.status, 200)
    const openaiBody = (await openai.json()) as { models: { id: string }[] }
    assert.deepEqual(
      openaiBody.models.map((model) => model.id),
      ['openai-a', 'openai-b']
    )
    const openaiRequest = server.requests.at(-1)
    assert.equal(openaiRequest?.url, '/openai/models')
    assert.equal(openaiRequest?.headers.authorization, 'Bearer sk-openai-discover')

    const anthropic = await harness.app.request(
      '/admin/api/providers/discover',
      postJson(
        {
          api: 'anthropic-messages',
          baseUrl: `${server.url}/anthropic`,
          apiKey: { mode: 'inline', value: 'sk-anthropic-discover' },
        },
        { cookie }
      ),
      fakeEnv
    )
    assert.equal(anthropic.status, 200)
    const anthropicBody = (await anthropic.json()) as {
      models: { id: string; name?: string }[]
    }
    assert.deepEqual(anthropicBody.models, [
      { id: 'claude-a' },
      { id: 'claude-b', name: 'Claude B' },
    ])
    const anthropicRequest = server.requests.at(-1)
    assert.equal(anthropicRequest?.url, '/anthropic/v1/models')
    assert.equal(anthropicRequest?.headers['x-api-key'], 'sk-anthropic-discover')
    assert.equal(anthropicRequest?.headers['anthropic-version'], '2023-06-01')

    const gemini = await harness.app.request(
      '/admin/api/providers/discover',
      postJson(
        {
          api: 'google-generative-ai',
          baseUrl: `${server.url}/gemini/v1beta`,
          apiKey: { mode: 'inline', value: 'sk-gemini-discover' },
        },
        { cookie }
      ),
      fakeEnv
    )
    assert.equal(gemini.status, 200)
    const geminiBody = (await gemini.json()) as {
      models: { id: string; name?: string }[]
    }
    assert.deepEqual(geminiBody.models, [{ id: 'gemini-a' }, { id: 'gemini-b', name: 'Gemini B' }])
    const geminiRequest = server.requests.at(-1)
    assert.equal(geminiRequest?.url, '/gemini/v1beta/models')
    assert.equal(geminiRequest?.headers['x-goog-api-key'], 'sk-gemini-discover')
    assert.equal(geminiRequest?.url.includes('sk-gemini-discover'), false)

    const bad = await harness.app.request(
      '/admin/api/providers/discover',
      postJson(
        {
          api: 'openai-completions',
          baseUrl: `${server.url}/bad`,
          apiKey: { mode: 'inline', value: 'sk-bad-discover-key' },
        },
        { cookie }
      ),
      fakeEnv
    )
    assert.equal(bad.status, 400)
    const badText = await bad.text()
    assert.equal(badText.includes('sk-bad-discover-key'), false)
    assert.match(badText, /\*\*\*/)

    const noKey = await harness.app.request(
      '/admin/api/providers/discover',
      postJson(
        {
          api: 'openai-completions',
          baseUrl: `${server.url}/openai`,
          apiKey: { mode: 'clear' },
        },
        { cookie }
      ),
      fakeEnv
    )
    assert.equal(noKey.status, 400)
  } finally {
    await server.close()
  }
})

const assistantMessage = (overrides: Partial<AssistantMessage> = {}): AssistantMessage => ({
  role: 'assistant',
  content: [{ type: 'text', text: 'OK' }],
  api: 'anthropic-messages',
  provider: 'test',
  model: 'test-model',
  usage: {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: 'stop',
  timestamp: Date.now(),
  ...overrides,
})

const successStreams: ProviderStreams = {
  stream: () => {
    throw new Error('测试不调用 stream')
  },
  streamSimple: () => {
    const message = assistantMessage()
    const stream = createAssistantMessageEventStream()
    queueMicrotask(() => {
      stream.push({ type: 'done', reason: 'stop', message })
      stream.end(message)
    })
    return stream
  },
}

const streamForMessage = (message: AssistantMessage): ProviderStreams => ({
  stream: () => {
    throw new Error('测试不调用 stream')
  },
  streamSimple: () => {
    const stream = createAssistantMessageEventStream()
    queueMicrotask(() => {
      if (message.stopReason === 'error') {
        stream.push({ type: 'error', reason: 'error', error: message })
      } else {
        stream.push({ type: 'done', reason: 'stop', message })
      }
      stream.end(message)
    })
    return stream
  },
})

test('供应商连接测试：成功返回延迟和回复预览，失败时错误里的密钥被抹掉，缺密钥直接提示', async () => {
  const harness = await makeHarness({
    registryDeps: {
      loadApi: async () => successStreams,
      lookupBuiltin: () => undefined,
    },
  })
  const cookie = await setupAdmin(harness.app)
  const providerBody = {
    provider: {
      id: 'test',
      name: 'Test',
      api: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:1',
      models: [{ id: 'test-model' }],
    },
    modelId: 'test-model',
    apiKey: { mode: 'inline', value: 'sk-test-provider-key' },
  }
  const ok = await harness.app.request(
    '/admin/api/providers/test',
    postJson(providerBody, { cookie }),
    fakeEnv
  )
  assert.equal(ok.status, 200)
  const okBody = (await ok.json()) as {
    ok: boolean
    latencyMs: number
    replyPreview: string
  }
  assert.equal(okBody.ok, true)
  assert.equal(typeof okBody.latencyMs, 'number')
  assert.equal(okBody.replyPreview, 'OK')

  const errorText = '401 invalid key sk-test-provider-key'
  const failedHarness = await makeHarness({
    registryDeps: {
      loadApi: async () =>
        streamForMessage(assistantMessage({ stopReason: 'error', errorMessage: errorText })),
      lookupBuiltin: () => undefined,
    },
  })
  const failedCookie = await setupAdmin(failedHarness.app)
  const failed = await failedHarness.app.request(
    '/admin/api/providers/test',
    postJson(providerBody, { cookie: failedCookie }),
    fakeEnv
  )
  assert.equal(failed.status, 200)
  const failedText = await failed.text()
  assert.equal(failedText.includes('sk-test-provider-key'), false)
  const failedBody = JSON.parse(failedText) as {
    ok: boolean
    error: string
  }
  assert.equal(failedBody.ok, false)
  assert.match(failedBody.error, /\*\*\*/)

  const missing = await harness.app.request(
    '/admin/api/providers/test',
    postJson(
      {
        ...providerBody,
        apiKey: { mode: 'clear' },
      },
      { cookie }
    ),
    fakeEnv
  )
  assert.equal(missing.status, 200)
  const missingBody = (await missing.json()) as { ok: boolean; error: string }
  assert.deepEqual(missingBody, { ok: false, latencyMs: 0, error: '请先填写 API Key' })
})

// ---------------------------------------------------------------------------
// 系统状态与沙箱
// ---------------------------------------------------------------------------

class PullSandbox extends FakeSandboxManager {
  availabilityNow: SandboxAvailability
  readonly pulled: string[] = []
  gate: Promise<void> | null = null
  failPull = false

  constructor(userDataDir: string) {
    super({ userDir: userDataDir })
    this.availabilityNow = { available: false, reason: 'image' }
  }

  override async availability(): Promise<SandboxAvailability> {
    return this.availabilityNow
  }

  currentOptions() {
    return {
      image: 'chatbot-sandbox:test',
      pidsLimit: 512,
      idleMs: 60_000,
    }
  }

  async pullImage(image?: string): Promise<void> {
    this.pulled.push(image ?? '')
    if (this.gate !== null) {
      await this.gate
    }
    if (this.failPull) {
      throw new Error('pull failed')
    }
    this.availabilityNow = { available: true }
  }
}

const deferred = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

test('系统状态和拉取镜像：缓存更新、并发 409、失败返回 ok:false、镜像名校验', async () => {
  const root = makeTempDir('chatbot-admin-sandbox-')
  const dataDir = path.join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const sandbox = new PullSandbox(path.join(dataDir, 'users', 'default'))
  let resets = 0
  const harness = await makeHarness({
    sandbox,
    onSandboxAvailabilityChanged: () => {
      resets += 1
    },
  })
  const cookie = await setupAdmin(harness.app)

  const status = await harness.app.request(
    '/admin/api/system/status',
    { headers: { cookie } },
    fakeEnv
  )
  assert.equal(status.status, 200)
  const statusBody = (await status.json()) as {
    sandbox: SandboxAvailability
    sandboxImage: string
    search: { enabled: boolean; available: boolean; provider: string | null }
    fetch: { provider: string; available: boolean }
    title: { enabled: boolean; activeModel: string | null; configuredModel: string | null }
    memory: { enabled: boolean; active: boolean; configuredModel: string | null }
    activeTurns: number
    uptimeSec: number
  }
  assert.deepEqual(statusBody.sandbox, { available: false, reason: 'image' })
  assert.equal(statusBody.sandboxImage, 'chatbot-sandbox:test')
  assert.deepEqual(statusBody.search, {
    enabled: false,
    available: false,
    provider: null,
  })
  assert.deepEqual(statusBody.fetch, { provider: 'deepseek', available: false })
  assert.deepEqual(statusBody.title, {
    enabled: false,
    activeModel: null,
    configuredModel: null,
  })
  assert.deepEqual(statusBody.memory, {
    enabled: false,
    active: false,
    configuredModel: null,
  })
  assert.equal(statusBody.activeTurns, 0)
  assert.ok(statusBody.uptimeSec >= 0)

  const pulled = await harness.app.request(
    '/admin/api/sandbox/pull',
    { method: 'POST', headers: { cookie } },
    fakeEnv
  )
  assert.equal(pulled.status, 200)
  const pulledBody = (await pulled.json()) as {
    ok: boolean
    image: string
    availability: SandboxAvailability
  }
  assert.deepEqual(pulledBody, {
    ok: true,
    image: 'chatbot-sandbox:test',
    availability: { available: true },
  })
  assert.deepEqual(sandbox.pulled, ['chatbot-sandbox:test'])
  assert.equal(resets, 1)

  const gate = deferred()
  sandbox.gate = gate.promise
  sandbox.availabilityNow = { available: false, reason: 'image' }
  const first = harness.app.request(
    '/admin/api/sandbox/pull',
    { method: 'POST', headers: { cookie } },
    fakeEnv
  )
  while (sandbox.pulled.length < 2) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  const second = await harness.app.request(
    '/admin/api/sandbox/pull',
    postJson({ image: 'chatbot-sandbox:next' }, { cookie }),
    fakeEnv
  )
  assert.equal(second.status, 409)
  gate.resolve()
  const firstResponse = await first
  assert.equal(firstResponse.status, 200)
  sandbox.gate = null

  const invalid = await harness.app.request(
    '/admin/api/sandbox/pull',
    postJson({ image: '   ' }, { cookie }),
    fakeEnv
  )
  assert.equal(invalid.status, 400)

  const custom = await harness.app.request(
    '/admin/api/sandbox/pull',
    postJson({ image: 'custom:tag' }, { cookie }),
    fakeEnv
  )
  assert.equal(custom.status, 200)
  const customBody = (await custom.json()) as { image: string }
  assert.equal(customBody.image, 'custom:tag')

  sandbox.failPull = true
  sandbox.availabilityNow = { available: false, reason: 'image' }
  const failed = await harness.app.request(
    '/admin/api/sandbox/pull',
    { method: 'POST', headers: { cookie } },
    fakeEnv
  )
  assert.equal(failed.status, 200)
  const failedBody = (await failed.json()) as {
    ok: boolean
    error: string
    availability: SandboxAvailability
  }
  assert.equal(failedBody.ok, false)
  assert.match(failedBody.error, /pull failed/)
  assert.deepEqual(failedBody.availability, { available: false, reason: 'image' })
})

test('没有沙箱管理器时系统状态和拉取镜像给出不可用', async () => {
  const harness = await makeHarness()
  const cookie = await setupAdmin(harness.app)
  const status = (await (
    await harness.app.request('/admin/api/system/status', { headers: { cookie } }, fakeEnv)
  ).json()) as { sandbox: SandboxAvailability }
  assert.deepEqual(status.sandbox, { available: false, reason: 'docker' })

  const pull = await harness.app.request(
    '/admin/api/sandbox/pull',
    { method: 'POST', headers: { cookie } },
    fakeEnv
  )
  assert.equal(pull.status, 400)
})

// ---------------------------------------------------------------------------
// 管理后台静态文件
// ---------------------------------------------------------------------------

test('后台静态文件：/admin 跳到 /admin/，首页和带哈希资源可访问，越界路径 404', async () => {
  const root = makeTempDir('chatbot-admin-static-')
  const adminRoot = path.join(root, 'admin')
  mkdirSync(path.join(adminRoot, 'static'), { recursive: true })
  writeFileSync(
    path.join(adminRoot, 'index.html'),
    '<!doctype html><html><head><title>admin</title></head></html>'
  )
  writeFileSync(path.join(adminRoot, 'static', 'app.12345678.js'), 'export const ok = 1\n')
  writeFileSync(path.join(root, 'secret.txt'), 'secret\n')

  const harness = await makeHarness({ adminStaticRoot: adminRoot })

  const redirect = await harness.app.request('/admin', {}, fakeEnv)
  assert.equal(redirect.status, 302)
  assert.equal(redirect.headers.get('location'), '/admin/')

  const index = await harness.app.request('/admin/', {}, fakeEnv)
  assert.equal(index.status, 200)
  assert.match(await index.text(), /<title>admin<\/title>/)
  assert.equal(index.headers.get('cache-control'), 'no-cache')

  const asset = await harness.app.request('/admin/static/app.12345678.js', {}, fakeEnv)
  assert.equal(asset.status, 200)
  assert.match(await asset.text(), /export const ok = 1/)
  assert.match(asset.headers.get('cache-control') ?? '', /immutable/)

  const missing = await harness.app.request('/admin/static/missing.js', {}, fakeEnv)
  assert.equal(missing.status, 404)

  const traversal = await harness.app.request('/admin/%2e%2e/secret.txt', {}, fakeEnv)
  assert.equal(traversal.status, 404)
  const plainTraversal = await harness.app.request('/admin/../secret.txt', {}, fakeEnv)
  assert.equal(plainTraversal.status, 404)
})

test('没有后台构建产物时 /admin/ 返回 404', async () => {
  const harness = await makeHarness()
  const response = await harness.app.request('/admin/', {}, fakeEnv)
  assert.equal(response.status, 404)
})

// ---------------------------------------------------------------------------
// 纯函数
// ---------------------------------------------------------------------------

test('密钥工具：掩码、来源识别、保留/清除/替换和无密钥时收集', () => {
  assert.equal(maskSecret(''), '')
  assert.equal(maskSecret('abc'), '••••')
  assert.equal(maskSecret('abcdefghij'), 'abcd…ghij')
  assert.equal(maskSecret('sk-1234567890'), 'sk-1…7890')

  assert.deepEqual(
    secretViewFromRaw({ apiKey: 'secret-inline' }, 'secret-inline', {
      inline: 'apiKey',
      file: 'apiKeyFile',
      env: 'apiKeyEnv',
    }),
    { configured: true, source: 'inline', preview: 'secr…line' }
  )
  assert.deepEqual(
    secretViewFromRaw({ apiKeyFile: './key.txt' }, 'resolved', {
      inline: 'apiKey',
      file: 'apiKeyFile',
      env: 'apiKeyEnv',
    }),
    { configured: true, source: 'file', ref: './key.txt' }
  )
  assert.deepEqual(
    secretViewFromRaw({ apiKeyEnv: 'KEY' }, undefined, {
      inline: 'apiKey',
      file: 'apiKeyFile',
      env: 'apiKeyEnv',
    }),
    { configured: false, source: 'env', ref: 'KEY' }
  )

  const keys = { inline: 'apiKey', file: 'apiKeyFile', env: 'apiKeyEnv' }
  const kept: Record<string, unknown> = {}
  applySecretInput(kept, { mode: 'keep' }, { apiKeyFile: './key.txt' }, keys)
  assert.deepEqual(kept, { apiKeyFile: './key.txt' })

  const cleared: Record<string, unknown> = { apiKey: 'old' }
  applySecretInput(cleared, { mode: 'clear' }, { apiKey: 'old' }, keys)
  assert.deepEqual(cleared, {})

  const replaced: Record<string, unknown> = { apiKeyFile: './old.txt' }
  applySecretInput(replaced, { mode: 'env', name: ' NEW_KEY ' }, { apiKeyFile: './old.txt' }, keys)
  assert.deepEqual(replaced, { apiKeyEnv: 'NEW_KEY' })

  assert.throws(
    () => applySecretInput({}, { mode: 'inline', value: '   ' }, undefined, keys),
    ConfigError
  )

  assert.deepEqual(
    collectSubmittedSecrets({
      providers: [{ apiKey: { mode: 'inline', value: 'one' } }],
      search: { apiKey: { mode: 'inline', value: 'two' } },
      auth: { password: { mode: 'inline', value: 'one' } },
      note: { mode: 'inline', value: '' },
    }).sort(),
    ['one', 'two']
  )
})
