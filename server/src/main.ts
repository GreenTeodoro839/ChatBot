import { statSync } from 'node:fs'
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
import { createModelRegistry } from './providers/registry.ts'

/** 读配置、注册模型、启动 HTTP 服务。 */

const logger = createLogger()

const exampleConfigPath = path.resolve(import.meta.dirname, '../config.example.yaml')

const isDirectory = (dir: string): boolean => {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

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

  const registry = await createModelRegistry(config)
  const turns = createTurnRegistry()
  const app = createApp({ config, registry, turns, logger, staticRoot: staticDir })

  const server = serve(
    { fetch: app.fetch, hostname: config.listen.host, port: config.listen.port },
    (info) => {
      logger.info(`chatbot server listening on http://${info.address}:${info.port}`)
    }
  )

  let stopping = false
  const shutdown = (signal: string): void => {
    if (stopping) {
      return
    }
    stopping = true
    logger.info(`收到 ${signal}，中止进行中的轮次并退出`)
    turns.abortAll()
    server.close(() => process.exit(0))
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
