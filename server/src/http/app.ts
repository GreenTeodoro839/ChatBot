import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import type { SimpleStreamOptions } from '@earendil-works/pi-ai'
import type { ApiErrorBody, ChatEvent, StatusResponse } from '../../../shared/protocol.ts'
import {
  clearSessionCookie,
  createLoginLimiter,
  createSessionToken,
  readCookie,
  SESSION_COOKIE,
  sessionCookie,
  verifyPassword,
  verifySessionToken,
} from '../auth.ts'
import type { Config } from '../config.ts'
import { buildContext } from '../chat/context.ts'
import { classifyChatError, redactSecrets, sanitizeMessage } from '../chat/errors.ts'
import { DEFAULT_MAX_STEPS, runChatLoop } from '../chat/loop.ts'
import { usageEvent } from '../chat/stream.ts'
import { generateTitle } from '../chat/title.ts'
import type { TurnRegistry } from '../chat/turns.ts'
import { validateChatRequest } from '../chat/validate.ts'
import { createLogger, type Logger } from '../log.ts'
import type { ModelRegistry } from '../providers/registry.ts'
import { createDeepSeekSearch } from '../search/deepseek.ts'
import type { SearchAdapter } from '../search/types.ts'
import { createTools } from '../tools/index.ts'
import { isRecord } from '../values.ts'
import { DEFAULT_BODY_LIMIT, readJsonBody } from './body.ts'
import type { AppEnv } from './origin.ts'
import { clientAddress, isSameOrigin, isSecureRequest } from './origin.ts'
import { jsonError } from './responses.ts'
import { createSseWriter } from './sse.ts'
import { contentTypeFor, resolveStaticPath, staticCacheControl } from './static.ts'

/** Hono 应用和全部路由。纯逻辑在 config/providers/chat 里，这里只做 HTTP。 */

export type AppDeps = {
  config: Config
  registry: ModelRegistry
  turns: TurnRegistry
  /** 联网搜索适配器；不传时按配置里的搜索密钥新建，null 表示联网不可用 */
  search?: SearchAdapter | null
  logger?: Logger
  /** 前端构建产物目录；null 表示只提供 /api */
  staticRoot?: string | null
  bodyLimit?: number
  heartbeatMs?: number
  timeoutMs?: number
  idleMs?: number
  now?: () => number
}

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  'X-Accel-Buffering': 'no',
}

export const createApp = (deps: AppDeps): Hono<AppEnv> => {
  const { config, registry, turns } = deps
  const logger = deps.logger ?? createLogger()
  const bodyLimit = deps.bodyLimit ?? DEFAULT_BODY_LIMIT
  const heartbeatMs = deps.heartbeatMs ?? 15_000
  const timeoutMs = deps.timeoutMs ?? 60_000
  const idleMs = deps.idleMs ?? config.limits.idleMs ?? 600_000
  const now = deps.now ?? Date.now
  const limiter = createLoginLimiter({ now })
  const staticRoot = deps.staticRoot === undefined ? config.staticDir : deps.staticRoot
  const search: SearchAdapter | null =
    deps.search === undefined
      ? config.search?.apiKey === undefined
        ? null
        : createDeepSeekSearch({ apiKey: config.search.apiKey })
      : deps.search

  const app = new Hono<AppEnv>()

  app.use('*', async (c, next) => {
    const start = performance.now()
    let status = 500
    try {
      await next()
      status = c.res.status
    } finally {
      logger.request(c.req.method, c.req.path, status, performance.now() - start)
    }
  })

  app.use('/api/*', async (c, next) => {
    if (c.req.method !== 'GET' && !isSameOrigin(c)) {
      return jsonError(c, 403, 'Origin 不一致')
    }
    if (!config.auth) {
      await next()
      return
    }
    if (c.req.path === '/api/status' || c.req.path === '/api/auth/login') {
      await next()
      return
    }
    const token = readCookie(c.req.header('cookie'), SESSION_COOKIE)
    if (!verifySessionToken(token, config.auth.password, now())) {
      return jsonError(c, 401, '需要登录')
    }
    await next()
    return
  })

  app.get('/api/status', (c) => {
    const response: StatusResponse = {
      authRequired: config.auth !== null,
      loggedIn:
        config.auth === null ||
        verifySessionToken(
          readCookie(c.req.header('cookie'), SESSION_COOKIE),
          config.auth.password,
          now()
        ),
    }
    return c.json(response)
  })

  app.post('/api/auth/login', async (c) => {
    const address = clientAddress(c)
    if (limiter.isLimited(address)) {
      return jsonError(c, 429, '尝试太多次，请稍后再试')
    }
    const body = await readJsonBody(c.req.raw, bodyLimit)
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
    if (!config.auth) {
      return c.body(null, 204)
    }
    if (!verifyPassword(body.value.password, config.auth.password)) {
      limiter.recordFailure(address)
      return jsonError(c, 401, '口令错误')
    }
    limiter.reset(address)
    c.header(
      'Set-Cookie',
      sessionCookie(createSessionToken(config.auth.password, now()), isSecureRequest(c))
    )
    return c.body(null, 204)
  })

  app.post('/api/auth/logout', (c) => {
    c.header('Set-Cookie', clearSessionCookie(isSecureRequest(c)))
    return c.body(null, 204)
  })

  app.get('/api/models', async (c) => c.json(await registry.modelsResponse()))

  app.post('/api/chat', async (c) => {
    const body = await readJsonBody(c.req.raw, bodyLimit)
    if (!body.ok) {
      return jsonError(
        c,
        body.status,
        body.message,
        body.status === 400 ? 'bad_request' : undefined
      )
    }
    const validation = validateChatRequest(body.value)
    if (!validation.ok) {
      return jsonError(c, 400, validation.message, 'bad_request')
    }
    const request = validation.request
    const model = registry.getModel(request.model.provider, request.model.id)
    const provider = registry.getProvider(request.model.provider)

    const response = streamSSE(c, async (stream) => {
      const writer = createSseWriter(stream)
      const controller = new AbortController()
      const onRequestAbort = (): void => controller.abort()
      if (c.req.raw.signal.aborted) {
        controller.abort()
      } else {
        c.req.raw.signal.addEventListener('abort', onRequestAbort, { once: true })
      }
      const turnId = randomUUID()
      turns.register(turnId, controller)
      const ping = setInterval(() => {
        void writer.ping()
      }, heartbeatMs)
      const emit = async (event: ChatEvent): Promise<void> => {
        if (writer.closed) {
          controller.abort()
          return
        }
        await writer.send(event)
      }

      try {
        await emit({ type: 'start', turnId, model: request.model })
        if (!request.history.some((turn) => turn.assistant !== null)) {
          const title = generateTitle(request.question.text)
          if (title !== null) {
            await emit({ type: 'title', title })
          }
        }
        if (!model || !provider) {
          await emit({
            type: 'error',
            kind: 'model_not_found',
            message: `模型 ${request.model.provider}/${request.model.id} 不在模型列表里`,
          })
          return
        }
        if (request.tools.web && search === null) {
          await emit({
            type: 'error',
            kind: 'search_unavailable',
            message: '没有配置联网搜索的密钥',
          })
          return
        }
        if ((await registry.models.checkAuth(provider.id)) === undefined) {
          await emit({
            type: 'error',
            kind: 'provider_unconfigured',
            message: `供应商 ${provider.name} 没有配置密钥`,
          })
          return
        }
        const context = buildContext({
          history: request.history,
          question: request.question,
          model,
          providerName: provider.name,
          reminder: request.client.reminder,
          web: request.tools.web,
          now,
        })
        const options: SimpleStreamOptions = {
          signal: controller.signal,
          sessionId: request.sessionId,
          maxRetries: 1,
          timeoutMs,
          ...(request.reasoning === 'off' ? {} : { reasoning: request.reasoning }),
          ...(config.limits.maxTokens === undefined ? {} : { maxTokens: config.limits.maxTokens }),
        }
        const outcome = await runChatLoop({
          call: (scoreModel, scoreContext, streamOptions) =>
            registry.models.streamSimple(scoreModel, scoreContext, streamOptions),
          model,
          context,
          options,
          tools: createTools(),
          toolsEnabled: request.tools.web,
          search,
          emit,
          idle: { idleMs, abort: () => controller.abort() },
          signal: controller.signal,
          maxSteps: config.limits.maxSteps ?? DEFAULT_MAX_STEPS,
          redact: (text) => sanitizeMessage(text, registry.apiKeys),
          now,
        })
        if (outcome.type === 'idle') {
          const seconds = idleMs / 1000
          const label = Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1)
          await emit({
            type: 'error',
            kind: 'provider_error',
            message: `上游已经 ${label} 秒没有任何输出`,
          })
          return
        }
        if (outcome.type === 'aborted' || controller.signal.aborted) {
          return
        }
        if (outcome.type === 'search_unavailable') {
          await emit({
            type: 'error',
            kind: 'search_unavailable',
            message: outcome.message,
          })
          return
        }
        if (outcome.type === 'error') {
          const classified = classifyChatError(outcome.message, model, registry.apiKeys)
          logger.error(`chat failed: ${classified.kind}: ${classified.message}`)
          await emit({ type: 'error', kind: classified.kind, message: classified.message })
          return
        }
        await emit(usageEvent(outcome.usage))
        await emit({
          type: 'done',
          stopReason: outcome.stopReason,
          replay: outcome.replay,
          files: [],
        })
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        const safe = sanitizeMessage(reason, registry.apiKeys)
        if (!controller.signal.aborted) {
          logger.error(`chat failed: ${safe}`)
          await emit({ type: 'error', kind: 'internal', message: safe })
        }
      } finally {
        clearInterval(ping)
        turns.remove(turnId)
        c.req.raw.signal.removeEventListener('abort', onRequestAbort)
        writer.close()
      }
    })
    response.headers.set('Content-Type', SSE_HEADERS['Content-Type'])
    response.headers.set('Cache-Control', SSE_HEADERS['Cache-Control'])
    response.headers.set('X-Accel-Buffering', SSE_HEADERS['X-Accel-Buffering'])
    return response
  })

  app.post('/api/chat/:turnId/stop', (c) => {
    if (!turns.stop(c.req.param('turnId'))) {
      return jsonError(c, 404, '没有这一轮生成')
    }
    return c.body(null, 204)
  })

  app.all('/api', (c) => jsonError(c, 404, 'Not Found'))
  app.all('/api/*', (c) => jsonError(c, 404, 'Not Found'))

  app.get('*', async (c) => {
    if (!staticRoot || !isDirectory(staticRoot)) {
      return new Response('Not Found', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      })
    }
    const file = resolveStaticPath(staticRoot, c.req.path)
    if (file === null) {
      return new Response('Not Found', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      })
    }
    try {
      const body = await readFile(file)
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': contentTypeFor(file),
          'Cache-Control': staticCacheControl(c.req.path),
        },
      })
    } catch {
      return new Response('Not Found', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      })
    }
  })

  app.onError((error, c) => {
    const reason = error instanceof Error ? error.message : String(error)
    logger.error(`unhandled: ${redactSecrets(reason, registry.apiKeys)}`)
    const body: ApiErrorBody = { error: { message: 'Internal Server Error' } }
    return c.json(body, 500)
  })

  return app
}

const isDirectory = (dir: string): boolean => {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}
