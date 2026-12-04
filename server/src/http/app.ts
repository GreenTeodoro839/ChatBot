import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { Hono } from 'hono'
import type { Context } from 'hono'
import { streamSSE } from 'hono/streaming'
import type { SimpleStreamOptions } from '@earendil-works/pi-ai'
import type {
  ApiErrorBody,
  ChatEvent,
  ChatQuestion,
  ChatTurn,
  LoginTokenResponse,
  OutputFile,
  StatusResponse,
} from '../../../shared/protocol.ts'
import { applyEvent, getReplyText, settleReply } from '../../../shared/reply.ts'
import type { AssistantMessage } from '../../../shared/session.ts'
import {
  clearSessionCookie,
  createLoginLimiter,
  readBearerToken,
  readCookie,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  sessionCookie,
} from '../auth.ts'
import type { Config } from '../config.ts'
import { buildContext, historyUsesSandbox, isInlineText, sandboxModeFor } from '../chat/context.ts'
import { classifyChatError, redactSecrets, sanitizeMessage } from '../chat/errors.ts'
import { DEFAULT_MAX_STEPS, runChatLoop, type LoopSandbox } from '../chat/loop.ts'
import { applyChatCommand, placeholderReply } from '../chat/operations.ts'
import { usageEvent } from '../chat/stream.ts'
import { createTitleRuntime, generateTitle, type TitleRuntime } from '../chat/title.ts'
import type { TurnRegistry, TurnViewer } from '../chat/turns.ts'
import { validateChatCommand } from '../chat/validate.ts'
import { createLogger, type Logger } from '../log.ts'
import { createAutoMemoryStore, type AutoMemoryStore } from '../memory/auto-store.ts'
import { createMemoryRuntime, type MemoryRuntime } from '../memory/runtime.ts'
import { createMemoryStore, type MemoryStore } from '../memory/store.ts'
import type { ModelRegistry } from '../providers/registry.ts'
import type { RuntimeHolder, RuntimeSnapshot } from '../runtime.ts'
import {
  isSessionId,
  SandboxError,
  workspaceDir,
  type SandboxAvailability,
  type SandboxManager,
} from '../sandbox/types.ts'
import { createSearchAdapter } from '../search/index.ts'
import type { SearchAdapter } from '../search/types.ts'
import { createFileStore, isFileId, userDir, type FileStore } from '../storage/files.ts'
import { createSessionStore, type SessionStore } from '../storage/sessions.ts'
import { createTurnSync, type WorkspaceAttachment } from '../storage/workspace.ts'
import { createTools } from '../tools/index.ts'
import { createMemoryTools } from '../tools/memory.ts'
import { ANONYMOUS_USER_ID } from '../users/ids.ts'
import type { UserScope, UserScopes } from '../users/scope.ts'
import { createUserStore, type UserStore } from '../users/store.ts'
import { isRecord } from '../values.ts'
import { DEFAULT_BODY_LIMIT, readJsonBody } from './body.ts'
import { registerMemoryRoutes } from './memory.ts'
import type { AppEnv } from './origin.ts'
import { clientAddress, isSameOrigin, isSecureRequest } from './origin.ts'
import { jsonError } from './responses.ts'
import { handleFileUpload, registerSessionRoutes } from './sessions.ts'
import { createSseWriter } from './sse.ts'
import {
  contentTypeFor,
  isSessionPagePath,
  resolveStaticPath,
  staticCacheControl,
  withRootBase,
} from './static.ts'

/** Hono 应用和全部路由。纯逻辑在 config/providers/chat 里，这里只做 HTTP。 */

/** 启动时查好的沙箱可用性缓存。管理后台拉取镜像后通过 invalidate 让它失效。 */
export type SandboxAvailabilityCache = {
  invalidate: () => void
}

export type AppDeps = {
  /** 启动时的配置；提供 runtime 时可以省略 */
  config?: Config
  /** 启动时的模型注册表；提供 runtime 时可以省略 */
  registry?: ModelRegistry
  /** 热更新的运行时；提供后接口每次从它取当前配置、模型和搜索 */
  runtime?: RuntimeHolder
  /** 单用户测试的轮次表；提供 scopes 时可以省略 */
  turns?: TurnRegistry
  /** 登录用户；不传时从启动 dataDir 的 users.json 读 */
  users?: UserStore
  /** 每个用户的一组存储；提供后不再建默认的单用户存储，turns 也可以省略 */
  scopes?: UserScopes
  /** 联网搜索适配器；不传时按配置里的搜索密钥新建，null 表示联网不可用 */
  search?: SearchAdapter | null
  /** 沙箱管理器；提供 scopes 时只作为根控制器查询可用性（测试里注入假的） */
  sandbox?: SandboxManager | null
  /** 启动时查好的沙箱可用性，之后由这里缓存 */
  sandboxAvailability?: SandboxAvailability
  /** 管理后台拉取镜像成功后用来清掉这里的沙箱可用性缓存 */
  sandboxAvailabilityCache?: SandboxAvailabilityCache
  /** 会话存储；不传时按用户数据目录打开 chat.db（测试里注入自己的实例以便关闭） */
  sessions?: SessionStore
  /** 用户记忆存储；不传时用用户数据目录下的 memory/memory.json */
  memory?: MemoryStore
  /** 自动记忆存储；不传时用用户数据目录下的 memory/state.json */
  autoMemory?: AutoMemoryStore
  /** 手动触发蒸馏用的模型和调度设置；不传时按 config.memory 找模型，找不到为 null */
  memoryRuntime?: MemoryRuntime | null
  /** 自动标题；不传时按 config.title 找模型，找不到为 null */
  title?: TitleRuntime | null
  logger?: Logger
  /** 前端构建产物目录；null 表示只提供 /api */
  staticRoot?: string | null
  /** 管理后台路由，挂在 /admin 下、静态文件兜底之前 */
  admin?: Hono<AppEnv>
  bodyLimit?: number
  heartbeatMs?: number
  timeoutMs?: number
  idleMs?: number
  now?: () => number
}

/** 登录成功后发放凭据的方式。请求头优先于请求体，缺省是 Web 用的 cookie。 */
const isAuthMode = (value: unknown): value is 'cookie' | 'bearer' =>
  value === 'cookie' || value === 'bearer'

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  'X-Accel-Buffering': 'no',
}

/** SSE 响应头，POST /api/chat 和接上来的流共用。 */
const setSseHeaders = (response: Response): void => {
  response.headers.set('Content-Type', SSE_HEADERS['Content-Type'])
  response.headers.set('Cache-Control', SSE_HEADERS['Cache-Control'])
  response.headers.set('X-Accel-Buffering', SSE_HEADERS['X-Accel-Buffering'])
}

/**
 * 一个观看者的写入队列：同一个浏览器的 send、ping、close 按调用顺序执行，
 * 一个写不完的连接不拖住生成，也不影响别的观看者。
 */
const createViewer = (writer: ReturnType<typeof createSseWriter>): TurnViewer => {
  let chain: Promise<void> = Promise.resolve()
  const enqueue = (work: () => Promise<void> | void): Promise<void> => {
    const next = chain.then(() => work()).catch(() => undefined)
    chain = next
    return next
  }
  return {
    send: (event) => enqueue(() => writer.send(event)),
    ping: () => enqueue(() => writer.ping()),
    close: () => enqueue(() => writer.close()),
  }
}

/** done.files 里跳过的常见目录，避免把依赖、缓存和版本库列出来。 */
const OUTPUT_SKIP_DIRS = new Set([
  '.git',
  '.venv',
  'venv',
  'node_modules',
  '__pycache__',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
  '.tox',
  '.cache',
  '.ipynb_checkpoints',
])

/** 下载工作区文件时按扩展名取 Content-Type，不看文件内容。 */
const DOWNLOAD_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
  pdf: 'application/pdf',
}

const contentTypeForFile = (fileName: string): string => {
  const name = fileName.split('/').pop() ?? ''
  const dot = name.lastIndexOf('.')
  const extension = dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
  return DOWNLOAD_TYPES[extension] ?? 'application/octet-stream'
}

/** Content-Disposition 里的 ASCII 兜底名，非 ASCII 字符换成下划线。 */
const asciiFileName = (name: string): string => {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return ascii === '' ? 'file' : ascii
}

/** RFC 5987 的 filename*：单引号和括号也要转义，它们不参与 encodeURIComponent。 */
const rfc5987 = (name: string): string =>
  encodeURIComponent(name).replace(
    /['()*!]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  )

/** 没有 runtime 的旧调用方：用传进来的 config、registry 拼一份固定的快照。 */
const buildStaticSnapshot = (deps: AppDeps, logger: Logger): RuntimeSnapshot => {
  const { config, registry } = deps
  if (config === undefined || registry === undefined) {
    throw new Error('createApp 需要 config 和 registry，或者提供 runtime')
  }
  const search =
    deps.search === undefined
      ? config.search?.apiKey === undefined
        ? null
        : createSearchAdapter(config)
      : deps.search
  const memoryRuntime =
    deps.memoryRuntime === undefined
      ? createMemoryRuntime(config, registry, { log: (message) => logger.info(message) })
      : deps.memoryRuntime
  const titleRuntime =
    deps.title === undefined
      ? createTitleRuntime(config, registry, { log: (message) => logger.info(message) })
      : deps.title
  return { config, rawDoc: {}, registry, search, memoryRuntime, titleRuntime }
}

export const createApp = (deps: AppDeps): Hono<AppEnv> => {
  const logger = deps.logger ?? createLogger()
  const staticSnapshot = deps.runtime === undefined ? buildStaticSnapshot(deps, logger) : null
  const getRuntime = (): RuntimeSnapshot => {
    if (deps.runtime !== undefined) {
      return deps.runtime.current()
    }
    if (staticSnapshot !== null) {
      return staticSnapshot
    }
    throw new Error('createApp 没有可用的运行时配置')
  }
  // dataDir、staticDir、listen 都是启动级的，热更新只换模型、搜索、记忆和标题这些运行时对象。
  const startupConfig = getRuntime().config
  const bodyLimit = deps.bodyLimit ?? DEFAULT_BODY_LIMIT
  const heartbeatMs = deps.heartbeatMs ?? 15_000
  const timeoutMs = deps.timeoutMs ?? 60_000
  const now = deps.now ?? Date.now
  const limiter = createLoginLimiter({ now })
  const staticRoot = deps.staticRoot === undefined ? startupConfig.staticDir : deps.staticRoot
  // 用户存储必须和管理后台共用一份；不然这里会另读一次 users.json，新建的用户聊天侧看不到。
  if (deps.scopes !== undefined && deps.users === undefined) {
    throw new Error('createApp 提供 scopes 时必须同时提供 users')
  }
  // 根控制器只用来查 Docker 和镜像；每个用户的沙箱从 scopes 里取。
  const manager = deps.sandbox ?? null
  const users = deps.users ?? createUserStore({ dataDir: startupConfig.dataDir, now })
  const scopes = deps.scopes ?? null

  /**
   * 没提供 scopes 时保持旧的单用户构造：测试注入自己的存储，所有请求共用这一份。
   * 有多个登录用户时拒绝走这条路，免得一个进程里多人共用一份数据。
   */
  const fallbackScope: UserScope | null =
    scopes !== null
      ? null
      : (() => {
          const user = userDir(startupConfig.dataDir, ANONYMOUS_USER_ID)
          const sessions = deps.sessions ?? createSessionStore(user)
          const memory =
            deps.memory ??
            createMemoryStore(user, {
              log: (message) => logger.error(message),
              now,
            })
          const autoMemory =
            deps.autoMemory ??
            createAutoMemoryStore(user, {
              log: (message) => logger.error(message),
              now,
            })
          if (deps.turns === undefined) {
            throw new Error('createApp 需要 turns，或者提供 scopes')
          }
          return {
            id: ANONYMOUS_USER_ID,
            userDir: user,
            sessions,
            files: createFileStore(user),
            memory,
            autoMemory,
            turns: deps.turns,
            sandbox: deps.sandbox ?? null,
          }
        })()

  /** 本次请求的存储全部来自这个用户；同一个 handler 只取一次，整个请求用同一份。 */
  const scopeOf = (c: Context<AppEnv>): UserScope => {
    if (scopes !== null) {
      return scopes.get(c.get('userId'))
    }
    if (users.count() > 1) {
      throw new Error('有多个登录用户时必须提供 scopes，不能共用一份数据')
    }
    if (fallbackScope === null) {
      throw new Error('createApp 没有可用的用户作用域')
    }
    return fallbackScope
  }

  // Docker 和镜像的状态查一次就缓存；只有上次不可用时，聊天请求会再查一次，
  // 这样构建镜像之后不用重启服务。配置热更新后镜像可能变了，缓存一并清掉。
  let availability: SandboxAvailability | null = deps.sandboxAvailability ?? null
  deps.runtime?.subscribe(() => {
    availability = null
  })
  if (deps.sandboxAvailabilityCache !== undefined) {
    deps.sandboxAvailabilityCache.invalidate = () => {
      availability = null
    }
  }
  const sandboxStatus = async (refresh: boolean): Promise<SandboxAvailability> => {
    if (manager === null) {
      return { available: false, reason: 'docker' }
    }
    if (availability === null || (refresh && !availability.available)) {
      try {
        availability = await manager.availability()
      } catch {
        availability = { available: false, reason: 'docker' }
      }
    }
    return availability
  }

  const unavailableMessage = (status: SandboxAvailability): string =>
    !status.available && status.reason === 'image'
      ? '沙箱镜像不存在，请先执行 pnpm sandbox:pull 拉取镜像，或者执行 pnpm sandbox:build 本地构建'
      : 'Docker 不可用，无法启动沙箱'

  /** 本次请求的全部附件（历史轮次和本次提问），图片单独标出来放进 uploads/image/。 */
  const attachmentsOf = (history: ChatTurn[], question: ChatQuestion): WorkspaceAttachment[] => {
    const list: WorkspaceAttachment[] = []
    for (const turn of [...history.map((item) => item.user), question]) {
      for (const file of turn.files) {
        list.push({ fileId: file.fileId, name: file.name, isImage: false })
      }
      for (const image of turn.images) {
        // 图片在消息里没有单独的名字，syncUploads 用附件存着的文件名
        list.push({ fileId: image.fileId, name: '', isImage: true })
      }
    }
    return list
  }

  /** 有读不进上下文的文件时，这一轮需要沙箱。图片不算：它们直接内联。 */
  const hasNonInlinableFiles = async (
    files: FileStore,
    history: ChatTurn[],
    question: ChatQuestion
  ): Promise<boolean> => {
    for (const item of [...history.map((turn) => turn.user), question]) {
      for (const file of item.files) {
        const stored = await files.get(file.fileId)
        if (stored !== null && !isInlineText(stored.data)) {
          return true
        }
      }
    }
    return false
  }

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
    if (c.req.path === '/api/status' || c.req.path === '/api/auth/login') {
      await next()
      return
    }
    const token =
      readBearerToken(c.req.header('authorization')) ??
      readCookie(c.req.header('cookie'), SESSION_COOKIE)
    // 没有用户时所有人共用匿名的 default，和以前没配口令一样
    const userId = users.count() === 0 ? ANONYMOUS_USER_ID : users.userIdFromToken(token, now())
    if (userId === null) {
      return jsonError(c, 401, '需要登录')
    }
    c.set('userId', userId)
    await next()
    return
  })

  app.get('/api/status', (c) => {
    const token =
      readBearerToken(c.req.header('authorization')) ??
      readCookie(c.req.header('cookie'), SESSION_COOKIE)
    const response: StatusResponse = {
      authRequired: users.count() > 0,
      loggedIn: users.count() === 0 || users.userIdFromToken(token, now()) !== null,
    }
    return c.json(response)
  })

  app.post('/api/auth/login', async (c) => {
    const address = clientAddress(c)
    if (limiter.isLimited(address)) {
      return jsonError(c, 429, '尝试太多次，请稍后再试')
    }
    const headerMode = c.req.header('x-auth-mode')
    if (headerMode !== undefined && !isAuthMode(headerMode)) {
      return jsonError(c, 400, 'X-Auth-Mode 只能是 cookie 或 bearer', 'bad_request')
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
    const bodyMode = body.value.mode
    if (bodyMode !== undefined && !isAuthMode(bodyMode)) {
      return jsonError(c, 400, 'mode 只能是 cookie 或 bearer', 'bad_request')
    }
    const mode = headerMode ?? bodyMode ?? 'cookie'
    if (users.count() === 0) {
      if (mode === 'bearer') {
        const response: LoginTokenResponse = { token: null, expiresAt: null }
        return c.json(response)
      }
      return c.body(null, 204)
    }
    // 登录只填口令，第一个匹配的用户就是登录的人
    const user = users.authenticate(body.value.password)
    if (user === null) {
      limiter.recordFailure(address)
      return jsonError(c, 401, '口令错误')
    }
    limiter.reset(address)
    const at = now()
    const token = users.createToken(user.id, at)
    if (mode === 'bearer') {
      const response: LoginTokenResponse = {
        token,
        expiresAt: at + SESSION_TTL_MS,
      }
      return c.json(response)
    }
    c.header('Set-Cookie', sessionCookie(token, isSecureRequest(c)))
    return c.body(null, 204)
  })

  app.post('/api/auth/logout', (c) => {
    c.header('Set-Cookie', clearSessionCookie(isSecureRequest(c)))
    return c.body(null, 204)
  })

  app.get('/api/models', async (c) => {
    return c.json(await getRuntime().registry.modelsResponse())
  })

  app.post('/api/chat', async (c) => {
    // 这一轮从头到尾都用开始时抓到的快照：并发的配置热更新不影响进行中的生成。
    const snap = getRuntime()
    // 这一轮只碰这个用户的那一份：会话、附件、记忆、轮次和沙箱
    const scope = scopeOf(c)
    const turns = scope.turns
    const sessions = scope.sessions
    const store = scope.files
    const memory = scope.memory
    const autoMemory = scope.autoMemory
    const sandbox = scope.sandbox
    const idleMs = deps.idleMs ?? snap.config.limits.idleMs ?? 600_000
    const body = await readJsonBody(c.req.raw, bodyLimit)
    if (!body.ok) {
      return jsonError(
        c,
        body.status,
        body.message,
        body.status === 400 ? 'bad_request' : undefined
      )
    }
    const validation = validateChatCommand(body.value)
    if (!validation.ok) {
      return jsonError(c, 400, validation.message, 'bad_request')
    }
    const command = validation.command
    const model = snap.registry.getModel(command.model.provider, command.model.name)
    const provider = model === undefined ? undefined : snap.registry.getProvider(model.provider)

    // 先占住会话再开流：同一个会话已经有一轮在生成时，409 是普通的 HTTP 状态码
    const turnId = randomUUID()
    const controller = new AbortController()
    if (!turns.claim(turnId, command.sessionId, controller)) {
      return jsonError(c, 409, '这个会话正在生成回复')
    }
    // 操作在开流之前应用并写一次盘：提问在生成开始之前就已经存下。
    let applied: ReturnType<typeof applyChatCommand>
    try {
      applied = applyChatCommand(sessions, command, now())
    } catch (error) {
      turns.remove(turnId)
      throw error
    }
    if (!applied.ok) {
      turns.remove(turnId)
      return jsonError(
        c,
        applied.status,
        applied.message,
        applied.status === 400 ? 'bad_request' : undefined
      )
    }
    const { history, question } = applied.value
    const initialSession = applied.value.session
    // 只有第一条消息才有临时标题，也才有自动正式标题；开始时的标题非空说明是手动改名。
    const firstTurnTitle =
      command.op === 'send' && history.length === 0 && initialSession.title === ''
    const temporaryTitle = firstTurnTitle ? generateTitle(question.text) : null

    let response: Response
    try {
      response = streamSSE(c, async (stream) => {
        const writer = createSseWriter(stream)
        const viewer = createViewer(writer)
        turns.addViewer(turnId, viewer)
        // 这一轮的沙箱租约有没有拿到；finally 里据此释放
        let sandboxTurn = false
        const ping = setInterval(() => {
          void viewer.ping()
        }, heartbeatMs)
        // 回复从会话里的占位开始，每来一条事件合并一次；终止事件先压住，写完盘再发。
        const initial = initialSession.messages.find((message) => message.id === command.replyId)
        let reply: AssistantMessage =
          initial?.role === 'assistant' ? initial : placeholderReply(command, now())
        const blockIndexes = new Map<number, number>()
        // 终止事件在写盘之前先压在这里；用对象属性保存，闭包里赋值后外面读得到。
        const terminalRef: { event: ChatEvent | null } = { event: null }
        /** 这一轮生成的正式标题；没有生成成功时是 null */
        let generatedTitle: string | null = null
        /**
         * 写这一轮的回复。只替换存着的那一条消息，标题只在不覆盖时写入，
         * 所以别的标签页改的名字和导入的整份替换都不会被这一轮盖回去。
         * 生成过程中传 null，标题等到收尾时一次写入。
         */
        const persist = (title: string | null): void => {
          try {
            sessions.saveReply(command.sessionId, reply, title)
          } catch (error) {
            logger.error(`保存会话失败：${error instanceof Error ? error.message : String(error)}`)
          }
        }
        const emit = async (event: ChatEvent): Promise<void> => {
          reply = applyEvent(reply, event, now(), blockIndexes)
          if (event.type === 'done' || event.type === 'error') {
            terminalRef.event = event
            return
          }
          turns.append(turnId, event)
          turns.broadcast(turnId, event)
        }

        try {
          await emit({ type: 'start', turnId, model: command.model })
          // 第一条消息开始时先发临时标题；正式标题在收尾前生成并替换它。
          if (temporaryTitle !== null) {
            await emit({ type: 'title', title: temporaryTitle })
          }
          if (!model || !provider) {
            await emit({
              type: 'error',
              kind: 'model_not_found',
              message: `供应商 ${command.model.provider} 的模型 ${command.model.name} 不在模型列表里`,
            })
            return
          }
          if (command.tools.web && snap.search === null) {
            await emit({
              type: 'error',
              kind: 'search_unavailable',
              message: '没有配置联网搜索的密钥',
            })
            return
          }
          if ((await snap.registry.models.checkAuth(provider.id)) === undefined) {
            await emit({
              type: 'error',
              kind: 'provider_unconfigured',
              message: `供应商 ${provider.name} 没有配置密钥`,
            })
            return
          }
          const status = await sandboxStatus(true)
          // 历史里用过沙箱时，问一下容器还在不在运行。闲置回收之后是停着的，
          // 这一轮按提示模式走：模型重新 create_sandbox 才会启动它。
          let sandboxRunning = false
          if (sandbox !== null && status.available && historyUsesSandbox(history)) {
            try {
              sandboxRunning = (await sandbox.state(command.sessionId)) === 'running'
            } catch {
              sandboxRunning = false
            }
          }
          const sandboxMode = sandboxModeFor({
            available: status.available,
            history,
            sandboxRunning,
          })
          // 这一轮可能用到沙箱：整个轮次里暂停闲置回收，done、出错、中止、断开都在 finally 里释放
          if (sandbox !== null && sandboxMode !== 'off') {
            sandbox.beginTurn(command.sessionId)
            sandboxTurn = true
          }
          const attachments = attachmentsOf(history, question)
          if (!status.available && (await hasNonInlinableFiles(store, history, question))) {
            await emit({
              type: 'error',
              kind: 'sandbox_unavailable',
              message: unavailableMessage(status),
            })
            return
          }
          // 一轮只同步一次附件：完整模式在调模型前先同步，提示模式在第一次用到沙箱时同步。
          const syncForTurn = createTurnSync({ userDir: scope.userDir, store }, command.sessionId)
          // 完整模式在调模型之前就把容器和附件准备好；本轮产出的时间点也从这里算。
          let turnStartedAt = now()
          if (sandboxMode === 'full' && sandbox !== null) {
            try {
              await sandbox.ensure(command.sessionId)
              await syncForTurn(attachments)
            } catch (error) {
              const safe = sanitizeMessage(
                error instanceof Error ? error.message : String(error),
                snap.registry.apiKeys
              )
              if (error instanceof SandboxError && error.code === 'unavailable') {
                await emit({ type: 'error', kind: 'sandbox_unavailable', message: safe })
              } else {
                logger.error(`sandbox setup failed: ${safe}`)
                await emit({ type: 'error', kind: 'internal', message: safe })
              }
              return
            }
            turnStartedAt = now()
          }
          // 每轮开始时读一次最新的记忆，放进系统提示词；读不出来时当作没有记忆，不影响这一轮。
          // 总开关关着时既不读手动设定，也不注入画像和注册检索工具。
          const memoryState = await autoMemory.state()
          const memoryEnabled = memoryState.enabled
          const memoryEntries = memoryEnabled ? await memory.list() : []
          const context = await buildContext({
            history,
            question,
            model,
            providerName: provider.name,
            reminder: command.client.reminder,
            web: command.tools.web,
            sandbox: sandboxMode,
            // 沙箱不可用时系统提示词里写明原因，由模型转告用户；有沙箱在用时不提
            ...(status.available ? {} : { sandboxUnavailable: status.reason }),
            files: { get: (id) => store.get(id) },
            memory: {
              enabled: memoryEnabled,
              entries: memoryEntries,
              profile: memoryState.profile,
              timeZone: command.client.timeZone,
            },
            now,
          })
          const loopSandbox: LoopSandbox | undefined =
            sandbox !== null && sandboxMode !== 'off'
              ? {
                  mode: sandboxMode,
                  context: {
                    sessionId: command.sessionId,
                    manager: sandbox,
                    attachments,
                    syncUploads: syncForTurn,
                  },
                }
              : undefined
          const options: SimpleStreamOptions = {
            signal: controller.signal,
            sessionId: command.sessionId,
            maxRetries: 1,
            timeoutMs,
            ...(command.reasoning === 'off' ? {} : { reasoning: command.reasoning }),
            ...(snap.config.limits.maxTokens === undefined
              ? {}
              : { maxTokens: snap.config.limits.maxTokens }),
          }
          const outcome = await runChatLoop({
            call: (scoreModel, scoreContext, streamOptions) =>
              snap.registry.models.streamSimple(scoreModel, scoreContext, streamOptions),
            model,
            context,
            options,
            tools: memoryEnabled
              ? [
                  ...createTools(),
                  ...createMemoryTools({
                    currentSessionId: command.sessionId,
                    searchChats: (query, limit, options) =>
                      sessions.searchChats(query, limit, options),
                    readChat: (sessionId, options) => sessions.readChat(sessionId, options),
                    readMonthlyDigests: async () => (await autoMemory.state()).digests,
                  }),
                ]
              : createTools(),
            toolsEnabled: command.tools.web,
            memoryTools: memoryEnabled,
            sandbox: loopSandbox,
            search: snap.search,
            emit,
            idle: { idleMs, abort: () => controller.abort() },
            afterModelRequest: () => persist(null),
            signal: controller.signal,
            maxSteps: snap.config.limits.maxSteps ?? DEFAULT_MAX_STEPS,
            redact: (text) => redactSecrets(text, snap.registry.apiKeys),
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
          if (outcome.type === 'sandbox_unavailable') {
            await emit({
              type: 'error',
              kind: 'sandbox_unavailable',
              message: outcome.message,
            })
            return
          }
          if (outcome.type === 'error') {
            const classified = classifyChatError(outcome.message, model, snap.registry.apiKeys)
            logger.error(`chat failed: ${classified.kind}: ${classified.message}`)
            await emit({ type: 'error', kind: classified.kind, message: classified.message })
            return
          }
          // 正式标题只根据首条提问和首轮回答的正文生成，不经过思考块或工具输出。
          // 和文件列表并发，最多等 10 秒；失败时仍然用临时标题。
          let titlePromise: Promise<string | null> | null = null
          if (firstTurnTitle && snap.titleRuntime !== null) {
            const answer = getReplyText(reply).trim()
            if (answer !== '') {
              titlePromise = snap.titleRuntime.generate(
                { question: question.text, answer },
                controller.signal
              )
            }
          }
          // 这一轮跑过沙箱工具时，列出时间点之后新增或修改的文件；出错时只是空列表
          let files: OutputFile[] = []
          if (outcome.sandboxUsed && sandbox !== null) {
            try {
              const entries = await sandbox.list(command.sessionId, { since: turnStartedAt })
              files = entries
                .filter(
                  (entry) => !entry.path.split('/').some((segment) => OUTPUT_SKIP_DIRS.has(segment))
                )
                .sort((left, right) =>
                  left.path < right.path ? -1 : left.path > right.path ? 1 : 0
                )
                .slice(0, 200)
                .map((entry) => ({ path: entry.path, size: entry.size, mtime: entry.mtime }))
            } catch {
              files = []
            }
          }
          // 标题和文件列表都要等；停止请求可能落在这段窗口里。中止后按 stopped 收尾，
          // 不再发 usage/done，正式标题也忽略，收尾时写临时标题。
          if (controller.signal.aborted) {
            return
          }
          if (titlePromise !== null) {
            generatedTitle = await titlePromise
          }
          if (controller.signal.aborted) {
            return
          }
          await emit(usageEvent(outcome.usage))
          if (controller.signal.aborted) {
            return
          }
          await emit({
            type: 'done',
            stopReason: outcome.stopReason,
            replay: outcome.replay,
            files,
          })
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          const safe = sanitizeMessage(reason, snap.registry.apiKeys)
          if (!controller.signal.aborted) {
            logger.error(`chat failed: ${safe}`)
            await emit({ type: 'error', kind: 'internal', message: safe })
          }
        } finally {
          // done.files 已经列完；正常结束、出错、中止、断开都从这里收尾
          if (sandboxTurn && sandbox !== null) {
            sandbox.endTurn(command.sessionId)
          }
          clearInterval(ping)
          // 收尾：回复标成 done / error / stopped，写回会话，然后才发终止事件、关流。
          const at = now()
          const terminal = terminalRef.event
          if (terminal?.type === 'done') {
            reply = settleReply(reply, 'done', at)
          } else if (terminal?.type === 'error') {
            reply = settleReply(reply, 'error', at, {
              kind: terminal.kind,
              message: terminal.message,
            })
          } else {
            reply = settleReply(reply, 'stopped', at)
          }
          // 标题在一轮结束时才落盘：成功写完回复后，正式标题只在它仍然是空标题时写入；
          // 失败、超时、出错、停止都回退到临时标题。手动改名写进去的标题不会被覆盖。
          let finalTitle: string | null = null
          if (terminal?.type === 'done' && generatedTitle !== null) {
            finalTitle = generatedTitle
          } else if (firstTurnTitle) {
            finalTitle = temporaryTitle
          }
          persist(finalTitle)
          // 正式标题先确认已经落盘（没有被别的标签页的手动改名抢先），再发给客户端，最后才发 done。
          if (terminal?.type === 'done' && generatedTitle !== null) {
            const stored = sessions.get(command.sessionId)
            if (stored !== null && stored.title === generatedTitle) {
              const event: ChatEvent = { type: 'title', title: generatedTitle }
              turns.append(turnId, event)
              turns.broadcast(turnId, event)
            }
          }
          await turns.finish(turnId, terminal)
          turns.remove(turnId)
        }
      })
    } catch (error) {
      // streamSSE 自己抛错时回调不会跑，占住的轮次在这里释放
      turns.remove(turnId)
      throw error
    }
    setSseHeaders(response)
    return response
  })

  app.post('/api/chat/:turnId/stop', (c) => {
    if (!scopeOf(c).turns.stop(c.req.param('turnId'))) {
      return jsonError(c, 404, '没有这一轮生成')
    }
    return c.body(null, 204)
  })

  // 接上这个会话进行中的一轮：先把缓冲的事件从头重发，再接着发后面的，直到这一轮结束。
  app.get('/api/sessions/:id/stream', (c) => {
    const id = c.req.param('id')
    if (!isSessionId(id)) {
      return jsonError(c, 400, '会话 id 不合法', 'bad_request')
    }
    const turns = scopeOf(c).turns
    const turnId = turns.currentTurn(id)
    if (turnId === null) {
      return jsonError(c, 404, '这个会话没有进行中的一轮生成')
    }
    const response = streamSSE(c, async (stream) => {
      const writer = createSseWriter(stream)
      const viewer = createViewer(writer)
      // 快照和登记同步完成，之后的事件排在重发之后
      if (!turns.attach(turnId, viewer)) {
        await viewer.close()
        return
      }
      const ping = setInterval(() => {
        void viewer.ping()
      }, heartbeatMs)
      try {
        await turns.wait(turnId)
      } finally {
        clearInterval(ping)
        turns.removeViewer(turnId, viewer)
        await viewer.close()
      }
    })
    setSseHeaders(response)
    return response
  })

  app.put('/api/files/:id', (c) =>
    handleFileUpload(c, scopeOf(c).files, c.req.param('id'), bodyLimit, logger)
  )

  app.get('/api/files/:id', async (c) => {
    const id = c.req.param('id')
    const store = scopeOf(c).files
    const file = isFileId(id) ? await store.get(id) : null
    if (file === null) {
      return jsonError(c, 404, '文件不存在')
    }
    c.header('Content-Type', file.type || 'application/octet-stream')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Content-Security-Policy', 'sandbox')
    // 复制成独立的 ArrayBuffer，避免把 Buffer 池里的其他字节带上
    return c.body(new Uint8Array(file.data).buffer as ArrayBuffer)
  })

  app.get('/api/workspaces/:sessionId/file', async (c) => {
    const sessionId = c.req.param('sessionId')
    if (!isSessionId(sessionId)) {
      return jsonError(c, 400, '会话 id 不合法', 'bad_request')
    }
    const filePath = c.req.query('path')
    if (filePath === undefined || filePath === '') {
      return jsonError(c, 400, '缺少 path', 'bad_request')
    }
    if (filePath.includes('\u0000')) {
      return jsonError(c, 400, 'path 不合法', 'bad_request')
    }
    const scope = scopeOf(c)
    // 工作区目录不在就直接 404，不碰 Docker；每个用户的工作区在自己的数据目录下
    if (!isDirectory(workspaceDir(scope.userDir, sessionId))) {
      return jsonError(c, 404, '工作区不存在')
    }
    const status = await sandboxStatus(false)
    const sandbox = scope.sandbox
    if (!status.available || sandbox === null) {
      return jsonError(c, 503, unavailableMessage(status), 'sandbox_unavailable')
    }
    const fail = (error: unknown): Response => {
      const safe = sanitizeMessage(
        error instanceof Error ? error.message : String(error),
        getRuntime().registry.apiKeys
      )
      if (error instanceof SandboxError) {
        if (error.code === 'unavailable') {
          return jsonError(c, 503, safe, 'sandbox_unavailable')
        }
        if (error.code === 'invalid_path') {
          return jsonError(c, 400, safe, 'bad_request')
        }
        if (error.code === 'not_found' || error.code === 'denied') {
          return jsonError(c, 404, '文件不存在')
        }
      }
      logger.error(`workspace file failed: ${safe}`)
      return jsonError(c, 500, '读取文件失败')
    }

    try {
      const entries = await sandbox.list(sessionId, { path: filePath })
      if (entries.length === 0) {
        return jsonError(c, 404, '文件不存在')
      }
    } catch (error) {
      return fail(error)
    }

    let stream: ReadableStream<Uint8Array>
    try {
      stream = await sandbox.openFile(sessionId, filePath)
    } catch (error) {
      return fail(error)
    }
    const type = contentTypeForFile(filePath)
    const inline = type.startsWith('image/') || type === 'application/pdf'
    const name = filePath.split('/').pop() ?? 'file'
    const disposition = `${inline ? 'inline' : 'attachment'}; filename="${asciiFileName(
      name
    )}"; filename*=UTF-8''${rfc5987(name)}`
    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': type,
        'Content-Security-Policy': 'sandbox',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'Content-Disposition': disposition,
      },
    })
  })

  registerSessionRoutes(app, {
    scope: scopeOf,
    logger,
    bodyLimit,
    now,
  })

  registerMemoryRoutes(app, {
    scope: scopeOf,
    runtime: () => getRuntime().memoryRuntime,
    bodyLimit,
    now,
    log: (message) => logger.error(message),
  })

  app.all('/api', (c) => jsonError(c, 404, 'Not Found'))
  app.all('/api/*', (c) => jsonError(c, 404, 'Not Found'))

  if (deps.admin !== undefined) {
    app.route('/admin', deps.admin)
  }

  app.get('*', async (c) => {
    if (!staticRoot || !isDirectory(staticRoot)) {
      return new Response('Not Found', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      })
    }
    // `/s/<合法会话 id>` 是前端路由，返回首页；其他路径还是按文件找，
    // 所以 `/s/<id>/x`、`/static/` 下缺失的文件仍然是 404。
    const sessionPage = isSessionPagePath(c.req.path)
    const file = resolveStaticPath(staticRoot, sessionPage ? '/' : c.req.path)
    if (file === null) {
      return new Response('Not Found', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      })
    }
    try {
      const body = await readFile(file)
      const html = sessionPage ? withRootBase(body.toString('utf8')) : body
      return new Response(html, {
        status: 200,
        headers: {
          'Content-Type': contentTypeFor(file),
          'Cache-Control': staticCacheControl(sessionPage ? '/' : c.req.path),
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
    logger.error(`unhandled: ${redactSecrets(reason, getRuntime().registry.apiKeys)}`)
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
