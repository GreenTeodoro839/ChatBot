import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { Hono } from 'hono'
import type { Context } from 'hono'
import { createLoginLimiter } from '../auth.ts'
import { redactSecrets } from '../chat/errors.ts'
import { ConfigError } from '../config.ts'
import { DEFAULT_BODY_LIMIT, readJsonBody } from '../http/body.ts'
import type { AppEnv } from '../http/origin.ts'
import { clientAddress, isSameOrigin, isSecureRequest } from '../http/origin.ts'
import { jsonError } from '../http/responses.ts'
import { contentTypeFor, resolveStaticPath, staticCacheControl } from '../http/static.ts'
import { createLogger, type Logger } from '../log.ts'
import type { RegistryDeps } from '../providers/registry.ts'
import type { RuntimeHolder } from '../runtime.ts'
import type { SandboxAvailability, SandboxManager } from '../sandbox/types.ts'
import type { UserStore } from '../users/store.ts'
import { isRecord } from '../values.ts'
import { adminSessionCookie, clearAdminSessionCookie, type AdminAuth } from './auth.ts'
import {
  applyAdminConfigUpdate,
  buildAdminConfigResponse,
  providerConfigFromInput,
  readProviderInput,
  readSecretInput,
  type StartupParseDefaults,
} from './config-dto.ts'
import { buildCatalog, discoverUpstreamModels, testProviderConnection } from './presets.ts'
import { collectSubmittedSecrets, type SecretInput } from './secrets.ts'
import { registerAdminUserRoutes, type AdminUserScopes } from './users.ts'

/** 管理后台的 HTTP 接口。挂在 /admin 下，和聊天用的 /api 完全分开。 */

export type AdminAppDeps = {
  auth: AdminAuth
  runtime: RuntimeHolder
  sandbox: SandboxManager | null
  /** 登录用户；「安全」页的用户卡片读写这个 */
  users: UserStore
  /** 用户作用域里管理后台用到的几项：进行中的轮次数、删除用户、关掉匿名数据 */
  scopes: AdminUserScopes
  adminStaticRoot: string | null
  env?: NodeJS.ProcessEnv
  startupDefaults: StartupParseDefaults
  registryDeps?: RegistryDeps
  fetchImpl?: typeof fetch
  now?: () => number
  logger?: Logger
  onSandboxAvailabilityChanged?: () => void
}

const ADMIN_MOUNT = '/admin'
const BODY_LIMIT = DEFAULT_BODY_LIMIT

/** 请求可能挂在 /admin 下，也可能被测试直接发给子应用；两种路径都归一化。 */
const stripAdminPrefix = (path: string): string => {
  if (path === ADMIN_MOUNT) {
    return '/'
  }
  if (path.startsWith(`${ADMIN_MOUNT}/`)) {
    return path.slice(ADMIN_MOUNT.length)
  }
  return path
}

const AUTH_EXEMPT_PATHS = new Set([
  '/api/status',
  '/api/auth/setup',
  '/api/auth/login',
  '/api/auth/logout',
])

const notFound = (): Response =>
  new Response('Not Found', {
    status: 404,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  })

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** 出错时把提交的 inline 密钥一起抹掉；密钥永远不回显。 */
const configErrorResponse = (c: Context<AppEnv>, error: ConfigError, body: unknown): Response =>
  jsonError(c, 400, redactSecrets(error.message, collectSubmittedSecrets(body)))

const readOptionalJson = async (
  c: Context<AppEnv>
): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 413; message: string }> => {
  if (c.req.raw.body === null) {
    return { ok: true, value: undefined }
  }
  if (c.req.header('content-length') === '0') {
    return { ok: true, value: undefined }
  }
  return readJsonBody(c.req.raw, BODY_LIMIT)
}

const availabilityOf = async (sandbox: SandboxManager | null): Promise<SandboxAvailability> => {
  if (sandbox === null) {
    return { available: false, reason: 'docker' }
  }
  try {
    return await sandbox.availability()
  } catch {
    return { available: false, reason: 'docker' }
  }
}

export const createAdminApp = (deps: AdminAppDeps): Hono<AppEnv> => {
  const { auth, runtime, sandbox, users, scopes } = deps
  const env = deps.env ?? process.env
  const logger = deps.logger ?? createLogger()
  const now = deps.now ?? Date.now
  const limiter = createLoginLimiter({ now })
  const app = new Hono<AppEnv>()
  let pulling = false

  app.use('/api/*', async (c, next) => {
    if (c.req.method !== 'GET' && !isSameOrigin(c)) {
      return jsonError(c, 403, 'Origin 不一致')
    }
    if (AUTH_EXEMPT_PATHS.has(stripAdminPrefix(c.req.path))) {
      await next()
      return
    }
    if (!auth.isLoggedIn(c.req.header('cookie'))) {
      return jsonError(c, 401, '需要管理员登录')
    }
    await next()
    return
  })

  app.get('/api/status', (c) => c.json(auth.status(c.req.header('cookie'))))

  app.post('/api/auth/setup', async (c) => {
    const body = await readJsonBody(c.req.raw, BODY_LIMIT)
    if (!body.ok) {
      return jsonError(
        c,
        body.status,
        body.message,
        body.status === 400 ? 'bad_request' : undefined
      )
    }
    if (!isRecord(body.value) || typeof body.value.password !== 'string') {
      return jsonError(c, 400, '请求体必须包含 password 字符串', 'bad_request')
    }
    const result = await auth.setup(body.value.password)
    if (!result.ok) {
      return jsonError(c, result.status, result.message)
    }
    c.header('Set-Cookie', adminSessionCookie(result.token, isSecureRequest(c)))
    return c.body(null, 204)
  })

  app.post('/api/auth/login', async (c) => {
    const address = clientAddress(c)
    if (limiter.isLimited(address)) {
      return jsonError(c, 429, '尝试太多次，请稍后再试')
    }
    const body = await readJsonBody(c.req.raw, BODY_LIMIT)
    if (!body.ok) {
      return jsonError(
        c,
        body.status,
        body.message,
        body.status === 400 ? 'bad_request' : undefined
      )
    }
    if (!isRecord(body.value) || typeof body.value.password !== 'string') {
      return jsonError(c, 400, '请求体必须包含 password 字符串', 'bad_request')
    }
    const result = auth.login(body.value.password)
    if (!result.ok) {
      if (result.status === 401) {
        limiter.recordFailure(address)
      }
      return jsonError(c, result.status, result.message)
    }
    limiter.reset(address)
    c.header('Set-Cookie', adminSessionCookie(result.token, isSecureRequest(c)))
    return c.body(null, 204)
  })

  app.post('/api/auth/logout', (c) => {
    c.header('Set-Cookie', clearAdminSessionCookie(isSecureRequest(c)))
    return c.body(null, 204)
  })

  app.post('/api/auth/password', async (c) => {
    const body = await readJsonBody(c.req.raw, BODY_LIMIT)
    if (!body.ok) {
      return jsonError(
        c,
        body.status,
        body.message,
        body.status === 400 ? 'bad_request' : undefined
      )
    }
    if (
      !isRecord(body.value) ||
      typeof body.value.currentPassword !== 'string' ||
      typeof body.value.newPassword !== 'string'
    ) {
      return jsonError(
        c,
        400,
        '请求体必须包含 currentPassword 和 newPassword 字符串',
        'bad_request'
      )
    }
    const result = await auth.changePassword(body.value.currentPassword, body.value.newPassword)
    if (!result.ok) {
      return jsonError(c, result.status, result.message)
    }
    c.header('Set-Cookie', adminSessionCookie(result.token, isSecureRequest(c)))
    return c.body(null, 204)
  })

  app.get('/api/config', (c) => c.json(buildAdminConfigResponse(runtime)))

  app.put('/api/config', async (c) => {
    const body = await readJsonBody(c.req.raw, BODY_LIMIT)
    if (!body.ok) {
      return jsonError(
        c,
        body.status,
        body.message,
        body.status === 400 ? 'bad_request' : undefined
      )
    }
    try {
      const updated = await applyAdminConfigUpdate(body.value, runtime, env, deps.startupDefaults)
      return c.json(updated)
    } catch (error) {
      if (error instanceof ConfigError) {
        return configErrorResponse(c, error, body.value)
      }
      throw error
    }
  })

  app.get('/api/catalog', (c) => c.json(buildCatalog()))

  /** 把 keep 解析成现有供应商的密钥；file/env 也读出来，方便还没保存就测试。 */
  const resolveSecret = async (
    input: SecretInput | undefined,
    fallbackProviderId: string | undefined
  ): Promise<string | null> => {
    const snap = runtime.current()
    const existing =
      fallbackProviderId === undefined
        ? undefined
        : snap.config.providers.find((provider) => provider.id === fallbackProviderId)?.apiKey
    if (input === undefined || input.mode === 'keep') {
      return existing === undefined || existing === '' ? null : existing
    }
    if (input.mode === 'clear') {
      return null
    }
    if (input.mode === 'inline') {
      const value = input.value.trim()
      return value === '' ? null : value
    }
    if (input.mode === 'env') {
      const value = env[input.name]?.trim()
      return value === undefined || value === '' ? null : value
    }
    const file = path.resolve(path.dirname(runtime.configPath), input.path)
    try {
      const value = (await readFile(file, 'utf8')).trim()
      return value === '' ? null : value
    } catch {
      throw new ConfigError(`无法读取密钥文件 ${file}`)
    }
  }

  app.post('/api/providers/discover', async (c) => {
    const body = await readJsonBody(c.req.raw, BODY_LIMIT)
    if (!body.ok) {
      return jsonError(
        c,
        body.status,
        body.message,
        body.status === 400 ? 'bad_request' : undefined
      )
    }
    if (!isRecord(body.value)) {
      return jsonError(c, 400, '请求体必须是对象', 'bad_request')
    }
    const record = body.value
    if (typeof record.api !== 'string' || record.api === '') {
      return jsonError(c, 400, '请求体必须包含 api 字符串', 'bad_request')
    }
    if (typeof record.baseUrl !== 'string' || record.baseUrl === '') {
      return jsonError(c, 400, '请求体必须包含 baseUrl 字符串', 'bad_request')
    }
    let apiKey: string | null
    try {
      const input = readSecretInput(record.apiKey, 'apiKey')
      const providerId = typeof record.providerId === 'string' ? record.providerId : undefined
      apiKey = await resolveSecret(input, providerId)
    } catch (error) {
      if (error instanceof ConfigError) {
        return configErrorResponse(c, error, body.value)
      }
      throw error
    }
    if (apiKey === null) {
      return jsonError(c, 400, '请先填写 API Key', 'bad_request')
    }
    try {
      const result = await discoverUpstreamModels({
        api: record.api,
        baseUrl: record.baseUrl,
        apiKey,
        ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
      })
      return c.json(result)
    } catch (error) {
      return jsonError(c, 400, redactSecrets(messageOf(error), [apiKey]))
    }
  })

  app.post('/api/providers/test', async (c) => {
    const body = await readJsonBody(c.req.raw, BODY_LIMIT)
    if (!body.ok) {
      return jsonError(
        c,
        body.status,
        body.message,
        body.status === 400 ? 'bad_request' : undefined
      )
    }
    if (!isRecord(body.value) || !isRecord(body.value.provider)) {
      return jsonError(c, 400, '请求体必须包含 provider 对象', 'bad_request')
    }
    const record = body.value
    try {
      const input = readProviderInput(record.provider, 'provider')
      const secretInput =
        record.apiKey === undefined ? input.apiKey : readSecretInput(record.apiKey, 'apiKey')
      const previousId =
        typeof record.previousId === 'string' ? record.previousId : (input.previousId ?? input.id)
      const requestedModel =
        typeof record.modelId === 'string' && record.modelId !== ''
          ? record.modelId
          : input.models[0]?.id
      if (requestedModel === undefined) {
        return jsonError(c, 400, '请求体必须包含 modelId', 'bad_request')
      }
      const models = input.models.some((model) => model.id === requestedModel)
        ? input.models
        : [...input.models, { id: requestedModel }]
      const apiKey = await resolveSecret(secretInput, previousId)
      if (apiKey === null) {
        const result = { ok: false, latencyMs: 0, error: '请先填写 API Key' }
        return c.json(result)
      }
      const result = await testProviderConnection({
        provider: providerConfigFromInput({ ...input, models }, apiKey),
        modelId: requestedModel,
        ...(deps.registryDeps === undefined ? {} : { registryDeps: deps.registryDeps }),
      })
      return c.json(result)
    } catch (error) {
      if (error instanceof ConfigError) {
        return configErrorResponse(c, error, body.value)
      }
      const secrets = collectSubmittedSecrets(body.value)
      return jsonError(c, 400, redactSecrets(messageOf(error), secrets))
    }
  })

  app.get('/api/system/status', async (c) => {
    const snap = runtime.current()
    const availability = await availabilityOf(sandbox)
    const sandboxImage = sandbox?.currentOptions?.().image ?? snap.config.sandbox.image
    return c.json({
      sandbox: availability,
      sandboxImage,
      search: {
        enabled: snap.config.search !== null,
        available: snap.search !== null,
        provider: snap.config.search?.provider ?? null,
      },
      fetch: {
        provider: snap.config.fetch.provider,
        available: snap.config.fetch.provider === 'local' || snap.config.fetch.apiKey !== undefined,
      },
      title: {
        enabled: snap.config.title !== null,
        activeModel: snap.titleRuntime?.modelName ?? null,
        configuredModel: snap.config.title?.model ?? null,
      },
      memory: {
        enabled: snap.config.memory !== null,
        active: snap.memoryRuntime !== null,
        configuredModel: snap.config.memory?.model ?? null,
      },
      activeTurns: scopes.activeTurns(),
      uptimeSec: Math.floor(process.uptime()),
    })
  })

  app.post('/api/sandbox/pull', async (c) => {
    if (pulling) {
      return jsonError(c, 409, '正在拉取镜像，请稍候')
    }
    if (sandbox === null || sandbox.pullImage === undefined) {
      return jsonError(c, 400, '沙箱不可用，无法拉取镜像', 'sandbox_unavailable')
    }
    const body = await readOptionalJson(c)
    if (!body.ok) {
      return jsonError(
        c,
        body.status,
        body.message,
        body.status === 400 ? 'bad_request' : undefined
      )
    }
    const snap = runtime.current()
    let image = sandbox.currentOptions?.().image ?? snap.config.sandbox.image
    if (body.value !== undefined) {
      if (!isRecord(body.value)) {
        return jsonError(c, 400, '请求体必须是对象', 'bad_request')
      }
      if (body.value.image !== undefined) {
        if (typeof body.value.image !== 'string' || body.value.image.trim() === '') {
          return jsonError(c, 400, 'image 必须是非空字符串', 'bad_request')
        }
        image = body.value.image.trim()
      }
    }
    pulling = true
    try {
      await sandbox.pullImage(image)
      deps.onSandboxAvailabilityChanged?.()
      const availability = await availabilityOf(sandbox)
      return c.json({ ok: true, image, availability })
    } catch (error) {
      const message = redactSecrets(messageOf(error), snap.registry.apiKeys)
      logger.error(`拉取沙箱镜像失败：${message}`)
      const availability = await availabilityOf(sandbox)
      return c.json({ ok: false, image, error: message, availability })
    } finally {
      pulling = false
    }
  })

  registerAdminUserRoutes(app, { users, scopes })

  app.all('/api', (c) => jsonError(c, 404, 'Not Found'))
  app.all('/api/*', (c) => jsonError(c, 404, 'Not Found'))

  const serveStatic = async (relativePath: string): Promise<Response> => {
    if (deps.adminStaticRoot === null) {
      return notFound()
    }
    const file = resolveStaticPath(deps.adminStaticRoot, relativePath)
    if (file === null) {
      return notFound()
    }
    try {
      const data = await readFile(file)
      return new Response(data, {
        status: 200,
        headers: {
          'Content-Type': contentTypeFor(file),
          'Cache-Control': staticCacheControl(relativePath),
        },
      })
    } catch {
      return notFound()
    }
  }

  app.get('/', async (c) => {
    if (c.req.path === ADMIN_MOUNT) {
      return c.redirect(`${ADMIN_MOUNT}/`, 302)
    }
    return serveStatic('/')
  })

  app.get('/*', async (c) => serveStatic(stripAdminPrefix(c.req.path)))

  return app
}
