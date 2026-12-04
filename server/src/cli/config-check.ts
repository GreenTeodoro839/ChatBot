import { redactSecrets } from '../chat/errors.ts'
import {
  ConfigError,
  DEFAULT_STATIC_DIR,
  loadStartupConfig,
  type Config,
  type StartupConfigResult,
} from '../config.ts'
import { buildRuntimeSnapshot, type RuntimeSnapshot } from '../runtime.ts'
import { createUserStore } from '../users/store.ts'

/**
 * 检查配置并打印一份人能读的摘要。只显示「已配置 / 未配置」，绝不输出密钥和口令。
 * 登录用户数从 users.json 读，不打印盐和哈希。
 * 配置合法时退出码 0，ConfigError / ConfigMissingError 时退出码 1。
 */

const write = (line: string): void => {
  process.stdout.write(`${line}\n`)
}

const keyState = (key: string | undefined): string =>
  key === undefined || key === '' ? '未配置' : '已配置'

const limitState = (value: number | undefined, unit: string): string =>
  value === undefined ? '不限' : `${value}${unit}`

const secretsOf = (config: Config): string[] => {
  const secrets: string[] = []
  for (const provider of config.providers) {
    if (provider.apiKey !== undefined) {
      secrets.push(provider.apiKey)
    }
  }
  if (config.search?.apiKey !== undefined) {
    secrets.push(config.search.apiKey)
  }
  if (config.fetch.apiKey !== undefined) {
    secrets.push(config.fetch.apiKey)
  }
  return secrets
}

const describe = (
  startup: StartupConfigResult,
  snapshot: RuntimeSnapshot,
  loginUsers: number
): string[] => {
  const config = startup.config
  const lines: string[] = []
  lines.push(
    `配置文件：${startup.configPath}（${startup.configExists ? '已存在' : '不存在，以默认空配置启动'}）`
  )
  const overrides = Object.entries(startup.envOverrides)
  if (overrides.length > 0) {
    lines.push(
      `环境变量覆盖：${overrides.map(([name, value]) => `${name}=${value === '' ? '（空）' : value}`).join('，')}`
    )
  }
  lines.push(`监听地址：${config.listen.host}:${config.listen.port}`)
  lines.push(`数据目录：${config.dataDir}`)
  if (startup.hostDataDir !== null) {
    lines.push(`宿主机数据目录：${startup.hostDataDir}`)
  }
  lines.push(
    `静态目录：${config.staticDir === null ? '不提供' : config.staticDir === DEFAULT_STATIC_DIR ? `${config.staticDir}（默认）` : config.staticDir}`
  )
  lines.push(loginUsers === 0 ? '登录用户：没有，前台接口不需要登录' : `登录用户：${loginUsers} 个`)

  if (config.providers.length === 0) {
    lines.push('供应商：没有配置')
  } else {
    lines.push(`供应商：${config.providers.length} 个`)
    for (const resolved of snapshot.registry.providers) {
      const configured = config.providers.find((provider) => provider.id === resolved.id)
      const names = resolved.models.map((model) => model.name).join('、')
      lines.push(
        `  - ${resolved.name}（${resolved.id}）：模型 ${names === '' ? '无' : names}，密钥${keyState(configured?.apiKey)}`
      )
    }
  }

  if (config.search === null) {
    lines.push('联网搜索：未配置')
  } else {
    lines.push(`联网搜索：${config.search.provider}，密钥${keyState(config.search.apiKey)}`)
  }
  if (config.fetch.provider === 'local') {
    lines.push('读网页：local（不需要密钥）')
  } else {
    lines.push(`读网页：${config.fetch.provider}，密钥${keyState(config.fetch.apiKey)}`)
  }

  if (snapshot.titleRuntime !== null) {
    lines.push(`自动标题：${snapshot.titleRuntime.modelName}`)
  } else if (config.title === undefined || config.title === null) {
    lines.push('自动标题：未启用（使用第一条提问的临时标题）')
  } else {
    lines.push(`自动标题：配置的模型 ${config.title.model} 不在模型列表里，不会生成正式标题`)
  }

  if (snapshot.memoryRuntime !== null) {
    lines.push(`自动记忆：${config.memory?.model ?? '已配置'}`)
  } else if (config.memory === undefined || config.memory === null) {
    lines.push('自动记忆：未启用')
  } else {
    lines.push(`自动记忆：配置的模型 ${config.memory.model} 不在模型列表里，不会自动蒸馏`)
  }

  lines.push(
    `沙箱：镜像 ${config.sandbox.image}，内存 ${limitState(config.sandbox.memoryMb, ' MB')}，CPU ${limitState(config.sandbox.cpus, ' 核')}，进程数 ${config.sandbox.pidsLimit}，闲置 ${config.sandbox.idleMs} ms`
  )
  return lines
}

const configError = (error: ConfigError, secrets: readonly string[]): number => {
  process.stderr.write(`配置错误：${redactSecrets(error.message, secrets)}\n`)
  return 1
}

const main = async (): Promise<number> => {
  let startup: StartupConfigResult
  try {
    startup = await loadStartupConfig(process.argv.slice(2), process.env)
  } catch (error) {
    if (error instanceof ConfigError) {
      return configError(error, [])
    }
    throw error
  }

  let users: ReturnType<typeof createUserStore>
  try {
    users = createUserStore({ dataDir: startup.config.dataDir })
  } catch (error) {
    if (error instanceof ConfigError) {
      return configError(error, [])
    }
    throw error
  }

  let snapshot: RuntimeSnapshot
  try {
    snapshot = await buildRuntimeSnapshot(startup.config, startup.rawDoc)
  } catch (error) {
    if (error instanceof ConfigError) {
      return configError(error, secretsOf(startup.config))
    }
    throw error
  }

  for (const line of describe(startup, snapshot, users.count())) {
    write(line)
  }
  return 0
}

main().then(
  (code) => {
    process.exitCode = code
  },
  (error: unknown) => {
    process.stderr.write(`错误：${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
)
