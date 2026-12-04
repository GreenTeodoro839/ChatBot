import { statSync } from 'node:fs'
import path from 'node:path'
import { serve } from '@hono/node-server'
import { createAdminApp, createAdminAuth, type StartupParseDefaults } from './admin/index.ts'
import {
  ConfigError,
  ConfigMissingError,
  DEFAULT_SANDBOX_IMAGE,
  loadStartupConfig,
  parseListen,
  type Config,
  type SandboxConfig,
  type StartupConfigResult,
} from './config.ts'
import { createApp, type SandboxAvailabilityCache } from './http/app.ts'
import { createLogger } from './log.ts'
import { runScheduledDistill } from './memory/scheduler.ts'
import { createSandboxManager, DEFAULT_SANDBOX_OPTIONS } from './sandbox/manager.ts'
import type {
  SandboxAvailability,
  SandboxController,
  SandboxDynamicConfig,
} from './sandbox/types.ts'
import { buildRuntimeSnapshot, createRuntimeHolder } from './runtime.ts'
import { loadAllSessions } from './storage/sessions.ts'
import { userDir } from './storage/files.ts'
import { ANONYMOUS_USER_ID } from './users/ids.ts'
import { createUserSandboxFactory } from './users/sandbox.ts'
import { createUserScopes } from './users/scope.ts'
import { createUserStore } from './users/store.ts'

/** 读配置、注册模型、启动 HTTP 服务。 */

const logger = createLogger()

const exampleConfigPath = path.resolve(import.meta.dirname, '../config.example.yaml')

/** 自动记忆巡检间隔，见 doc/plan/25-auto-memory.md 的「触发调度与内容抽取」。 */
const MEMORY_TICK_MS = 30 * 60_000

const isDirectory = (dir: string): boolean => {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** 把启动结果里的环境变量覆盖还原成 parseConfigObject 需要的形状，保存配置时复用。 */
const startupParseDefaults = (startup: StartupConfigResult): StartupParseDefaults => {
  const envOverrides: NonNullable<StartupParseDefaults['envOverrides']> = {}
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
    defaultSandboxImage: process.env.CHATBOT_SANDBOX_IMAGE || DEFAULT_SANDBOX_IMAGE,
    envOverrides,
  }
}

/** 配置里的沙箱字段转成运行中可以推送的那几项。 */
const dynamicSandbox = (sandbox: SandboxConfig): SandboxDynamicConfig => ({
  image: sandbox.image,
  pidsLimit: sandbox.pidsLimit,
  idleMs: sandbox.idleMs,
  ...(sandbox.memoryMb === undefined ? {} : { memoryMb: sandbox.memoryMb }),
  ...(sandbox.cpus === undefined ? {} : { cpus: sandbox.cpus }),
})

/**
 * 建根沙箱控制器：只查可用性、拉镜像、启动时清理旧容器，不替任何用户建容器。
 * 运行时还没合并或初始化失败时只记一行，服务照常启动。
 */
const createRootSandbox = (
  config: Config,
  hostDataDir: string | null
): SandboxController | null => {
  try {
    return createSandboxManager({
      ...DEFAULT_SANDBOX_OPTIONS,
      userDir: userDir(config.dataDir, ANONYMOUS_USER_ID),
      ...(hostDataDir === null ? {} : { hostUserDir: userDir(hostDataDir, ANONYMOUS_USER_ID) }),
      uid: process.getuid?.() ?? 0,
      gid: process.getgid?.() ?? 0,
      image: config.sandbox.image,
      pidsLimit: config.sandbox.pidsLimit,
      idleMs: config.sandbox.idleMs,
      ...(config.sandbox.memoryMb === undefined ? {} : { memoryMb: config.sandbox.memoryMb }),
      ...(config.sandbox.cpus === undefined ? {} : { cpus: config.sandbox.cpus }),
      log: (message) => logger.info(message),
    })
  } catch (error) {
    logger.info(`沙箱不可用：${describe(error)}`)
    return null
  }
}

const start = async (): Promise<void> => {
  let startup: StartupConfigResult
  try {
    startup = await loadStartupConfig(process.argv.slice(2), process.env)
  } catch (error) {
    if (error instanceof ConfigMissingError) {
      logger.info(error.message)
      logger.info(`请照着 ${exampleConfigPath} 复制一份，例如：cp ${exampleConfigPath} <目标路径>`)
    } else if (error instanceof ConfigError) {
      logger.error(error.message)
    } else {
      throw error
    }
    process.exitCode = 1
    return
  }

  const config = startup.config
  if (!startup.configExists) {
    logger.info(`未找到配置文件 ${startup.configPath}，以默认空配置启动，可通过管理后台进行配置`)
  }

  // 登录用户不在配置文件里：users.json 读不出来、格式不对时启动失败，不当作没有用户
  let users: ReturnType<typeof createUserStore>
  try {
    users = createUserStore({ dataDir: config.dataDir })
  } catch (error) {
    if (error instanceof ConfigError) {
      logger.error(error.message)
      process.exitCode = 1
      return
    }
    throw error
  }
  if (users.count() === 0) {
    logger.info('没有登录用户，所有接口直接可用')
  } else {
    logger.info(`登录用户：${users.count()} 个`)
  }

  const staticDir = config.staticDir && isDirectory(config.staticDir) ? config.staticDir : null
  if (config.staticDir && !staticDir) {
    logger.info(`静态文件目录 ${config.staticDir} 不存在，只提供 /api`)
  }

  // 管理后台的登录口令独立于聊天口令：优先环境变量，其次 dataDir/admin.json，最后等待首次设置。
  const adminAuth = createAdminAuth({ dataDir: config.dataDir, env: process.env })
  try {
    await adminAuth.init()
  } catch (error) {
    if (error instanceof ConfigError) {
      logger.error(error.message)
      process.exitCode = 1
      return
    }
    throw error
  }
  const adminUrlHost =
    config.listen.host === '0.0.0.0' || config.listen.host === '::'
      ? '127.0.0.1'
      : config.listen.host
  logger.info(`管理后台地址：http://${adminUrlHost}:${config.listen.port}/admin`)
  if (adminAuth.status(undefined).setupRequired) {
    logger.info('首次访问管理后台请设置管理员密码')
  }

  // 名字重名、api 不认识在这里就报错退出，早于建目录、打开会话数据库和清理沙箱容器
  const initial = await buildRuntimeSnapshot(config, startup.rawDoc, {
    log: (message) => logger.info(message),
  })
  // 配置热更新只在内存里换快照；sandbox 的参数由下面订阅时推过去。
  const runtime = createRuntimeHolder(initial, {
    configPath: startup.configPath,
    hostDataDir: startup.hostDataDir,
    envOverrides: startup.envOverrides,
    log: (message) => logger.info(message),
  })

  const rootSandbox = createRootSandbox(config, startup.hostDataDir)
  const userSandboxes = createUserSandboxFactory({
    dataDir: config.dataDir,
    hostDataDir: startup.hostDataDir,
    sandbox: config.sandbox,
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
    log: (message) => logger.info(message),
  })
  const scopes = createUserScopes({
    users,
    dataDir: config.dataDir,
    createSandbox: userSandboxes,
    sandboxConfig: dynamicSandbox(config.sandbox),
    log: (message) => logger.error(message),
  })
  runtime.subscribe((snapshot) => {
    rootSandbox?.configure(snapshot.config.sandbox)
    scopes.configureSandbox(dynamicSandbox(snapshot.config.sandbox))
  })
  // 没有用户时打开匿名的 default；有用户时只打开目录已经存在的，坏库在这里失败并指名用户
  scopes.openExisting()

  try {
    await rootSandbox?.startup()
  } catch (error) {
    logger.info(`沙箱启动失败：${describe(error)}`)
  }
  let sandboxAvailability: SandboxAvailability | undefined
  if (rootSandbox !== null) {
    try {
      sandboxAvailability = await rootSandbox.availability()
    } catch (error) {
      logger.info(`沙箱不可用：${describe(error)}`)
      sandboxAvailability = { available: false, reason: 'docker' }
    }
  }

  // 管理后台路由挂在 /admin 下；它拉取镜像成功后清掉聊天侧的沙箱可用性缓存。
  const sandboxAvailabilityCache: SandboxAvailabilityCache = { invalidate: () => undefined }
  const adminApp = createAdminApp({
    auth: adminAuth,
    runtime,
    sandbox: rootSandbox,
    users,
    scopes,
    adminStaticRoot: staticDir === null ? null : path.join(staticDir, 'admin'),
    env: process.env,
    startupDefaults: startupParseDefaults(startup),
    logger,
    onSandboxAvailabilityChanged: () => sandboxAvailabilityCache.invalidate(),
  })

  const app = createApp({
    runtime,
    scopes,
    users,
    sandbox: rootSandbox,
    ...(sandboxAvailability === undefined ? {} : { sandboxAvailability }),
    logger,
    staticRoot: staticDir,
    admin: adminApp,
    sandboxAvailabilityCache,
  })

  const server = serve(
    { fetch: app.fetch, hostname: config.listen.host, port: config.listen.port },
    (info) => {
      logger.info(`chatbot server listening on http://${info.address}:${info.port}`)
    }
  )

  /** 日志里的用户称呼：匿名用户，或者名称（id）；用户已经删掉时退回 id。 */
  const labelOf = (scopeId: string): string => {
    if (scopeId === ANONYMOUS_USER_ID) {
      return '匿名用户'
    }
    const user = users.list().find((item) => item.id === scopeId)
    return user === undefined ? scopeId : `${user.name}（${user.id}）`
  }

  // 后台每 30 分钟做一次纯本地巡检，每个已打开的用户各跑一遍；定时器 unref，退出信号时清掉。
  // 无论启动时有没有记忆配置都挂上，之后在管理后台打开记忆也能直接生效。
  let memoryTimer: NodeJS.Timeout | null = null
  let memoryTicking = false
  const runMemoryTick = async (): Promise<void> => {
    const memoryRuntime = runtime.current().memoryRuntime
    if (memoryRuntime === null || memoryTicking) {
      return
    }
    memoryTicking = true
    try {
      for (const scope of scopes.all()) {
        const label = labelOf(scope.id)
        try {
          const outcome = await runScheduledDistill({
            store: scope.autoMemory,
            sessions: () => loadAllSessions(scope.sessions),
            complete: memoryRuntime.complete,
            settings: memoryRuntime.settings,
            log: (message) => logger.info(`${label}：${message}`),
          })
          if (outcome.type === 'distilled') {
            logger.info(
              `自动记忆蒸馏完成（${label}）：${outcome.sessions} 个会话，${outcome.chars} 字${
                outcome.reanchored ? '，已重锚定' : ''
              }`
            )
          } else if (outcome.type === 'error') {
            logger.info(`自动记忆蒸馏失败（${label}）：${outcome.message}`)
          }
        } catch (error) {
          logger.info(`自动记忆巡检失败（${label}）：${describe(error)}`)
        }
      }
    } finally {
      memoryTicking = false
    }
  }
  memoryTimer = setInterval(() => {
    void runMemoryTick()
  }, MEMORY_TICK_MS)
  memoryTimer.unref()
  let stopping = false
  const shutdown = (signal: string): void => {
    if (stopping) {
      return
    }
    stopping = true
    logger.info(`收到 ${signal}，中止进行中的轮次并退出`)
    if (memoryTimer !== null) {
      clearInterval(memoryTimer)
      memoryTimer = null
    }
    scopes.abortAll()
    scopes.disposeSandboxes()
    rootSandbox?.dispose()
    server.close(() => {
      scopes.closeStores()
      process.exit(0)
    })
    const timer = setTimeout(() => process.exit(0), 2000)
    timer.unref()
  }
  process.once('SIGINT', () => shutdown('SIGINT'))
  process.once('SIGTERM', () => shutdown('SIGTERM'))
}

start().catch((error: unknown) => {
  logger.error(describe(error))
  process.exitCode = 1
})
