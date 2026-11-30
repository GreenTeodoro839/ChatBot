import { statSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { serve } from '@hono/node-server'
import { createTurnRegistry } from './chat/turns.ts'
import {
  ConfigError,
  ConfigMissingError,
  loadConfig,
  resolveConfigPath,
  type Config,
} from './config.ts'
import { createApp } from './http/app.ts'
import { createLogger } from './log.ts'
import { createAutoMemoryStore } from './memory/auto-store.ts'
import { createMemoryRuntime } from './memory/runtime.ts'
import { runScheduledDistill } from './memory/scheduler.ts'
import { createModelRegistry } from './providers/registry.ts'
import { createSandboxManager, DEFAULT_SANDBOX_OPTIONS } from './sandbox/manager.ts'
import type { SandboxAvailability, SandboxManager } from './sandbox/types.ts'
import { userDir } from './storage/files.ts'
import { createSessionStore, loadAllSessions } from './storage/sessions.ts'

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

/** 建沙箱管理器。运行时还没合并或初始化失败时只记一行，服务照常启动。 */
const createSandbox = (config: Config): SandboxManager | null => {
  try {
    return createSandboxManager({
      ...DEFAULT_SANDBOX_OPTIONS,
      userDir: userDir(config.dataDir),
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
  let config: Config
  try {
    const configPath = resolveConfigPath(process.argv.slice(2), process.env)
    config = await loadConfig(configPath)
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

  if (!config.auth) {
    logger.info('没有配置登录口令，所有接口直接可用')
  }
  const staticDir = config.staticDir && isDirectory(config.staticDir) ? config.staticDir : null
  if (config.staticDir && !staticDir) {
    logger.info(`静态文件目录 ${config.staticDir} 不存在，只提供 /api`)
  }

  // 名字重名在这里就报错退出，早于建目录、打开会话数据库和清理沙箱容器
  const registry = await createModelRegistry(config)

  // 目前只有一个默认用户，先把它的目录建出来
  try {
    await mkdir(userDir(config.dataDir), { recursive: true })
  } catch (error) {
    logger.info(`无法创建用户数据目录：${describe(error)}`)
  }

  const turns = createTurnRegistry()
  const sandbox = createSandbox(config)
  try {
    await sandbox?.startup()
  } catch (error) {
    logger.info(`沙箱启动失败：${describe(error)}`)
  }
  let sandboxAvailability: SandboxAvailability | undefined
  if (sandbox !== null) {
    try {
      sandboxAvailability = await sandbox.availability()
    } catch (error) {
      logger.info(`沙箱不可用：${describe(error)}`)
      sandboxAvailability = { available: false, reason: 'docker' }
    }
  }
  // 会话库和自动记忆在 HTTP 服务与后台巡检之间共用一份；配置的模型找不到时只记一行日志
  const user = userDir(config.dataDir)
  const sessions = createSessionStore(user)
  const autoMemory = createAutoMemoryStore(user, { log: (message) => logger.error(message) })
  const memoryRuntime = createMemoryRuntime(config, registry, {
    log: (message) => logger.info(message),
  })

  const app = createApp({
    config,
    registry,
    turns,
    sandbox,
    ...(sandboxAvailability === undefined ? {} : { sandboxAvailability }),
    sessions,
    autoMemory,
    memoryRuntime,
    logger,
    staticRoot: staticDir,
  })

  const server = serve(
    { fetch: app.fetch, hostname: config.listen.host, port: config.listen.port },
    (info) => {
      logger.info(`chatbot server listening on http://${info.address}:${info.port}`)
    }
  )

  // 后台每 30 分钟做一次纯本地巡检；定时器 unref，退出信号时清掉。
  let memoryTimer: NodeJS.Timeout | null = null
  let memoryTicking = false
  const runMemoryTick = async (): Promise<void> => {
    if (memoryRuntime === null || memoryTicking) {
      return
    }
    memoryTicking = true
    try {
      const outcome = await runScheduledDistill({
        store: autoMemory,
        sessions: () => loadAllSessions(sessions),
        complete: memoryRuntime.complete,
        settings: memoryRuntime.settings,
        log: (message) => logger.info(message),
      })
      if (outcome.type === 'distilled') {
        logger.info(
          `自动记忆蒸馏完成：${outcome.sessions} 个会话，${outcome.chars} 字${
            outcome.reanchored ? '，已重锚定' : ''
          }`
        )
      } else if (outcome.type === 'error') {
        logger.info(`自动记忆蒸馏失败：${outcome.message}`)
      }
    } catch (error) {
      logger.info(`自动记忆巡检失败：${describe(error)}`)
    } finally {
      memoryTicking = false
    }
  }
  if (memoryRuntime !== null) {
    memoryTimer = setInterval(() => {
      void runMemoryTick()
    }, MEMORY_TICK_MS)
    memoryTimer.unref()
  }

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
    turns.abortAll()
    sandbox?.dispose()
    server.close(() => {
      sessions.close()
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
