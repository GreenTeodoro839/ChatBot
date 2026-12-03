import { randomBytes } from 'node:crypto'
import { chmod, mkdir, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createTitleRuntime, type TitleRuntime } from './chat/title.ts'
import type { Config, StartupConfigResult } from './config.ts'
import { createMemoryRuntime, type MemoryRuntime } from './memory/runtime.ts'
import { createModelRegistry, type ModelRegistry, type RegistryDeps } from './providers/registry.ts'
import { createSearchAdapter } from './search/index.ts'
import type { SearchAdapter } from './search/types.ts'

/**
 * 一次配置对应的全部运行时对象。热更新时整份替换，进行中的请求继续用开始时抓到的那份，
 * 新请求从 holder 取新的快照，两边不共享可变状态。
 */
export type RuntimeSnapshot = {
  config: Config
  rawDoc: Record<string, unknown>
  registry: ModelRegistry
  search: SearchAdapter | null
  memoryRuntime: MemoryRuntime | null
  titleRuntime: TitleRuntime | null
}

export type RuntimeDeps = {
  registryDeps?: RegistryDeps
  /** 测试里注入假实现；undefined 表示按配置新建 */
  search?: SearchAdapter | null
  memoryRuntime?: MemoryRuntime | null
  titleRuntime?: TitleRuntime | null
  log?: (message: string) => void
}

/**
 * 按一份配置建好运行时。先建 registry（里面有重名和 api 的校验），
 * 校验失败时抛 ConfigError，调用方据此保持原来的配置不变。
 */
export const buildRuntimeSnapshot = async (
  config: Config,
  rawDoc: Record<string, unknown>,
  deps: RuntimeDeps = {}
): Promise<RuntimeSnapshot> => {
  const registry = await createModelRegistry(config, deps.registryDeps)
  const search =
    deps.search !== undefined
      ? deps.search
      : config.search?.apiKey !== undefined
        ? createSearchAdapter(config)
        : null
  const memoryRuntime =
    deps.memoryRuntime !== undefined
      ? deps.memoryRuntime
      : createMemoryRuntime(config, registry, { log: deps.log })
  const titleRuntime =
    deps.titleRuntime !== undefined
      ? deps.titleRuntime
      : createTitleRuntime(config, registry, { log: deps.log })
  return { config, rawDoc, registry, search, memoryRuntime, titleRuntime }
}

export type RuntimeReloadListener = (snapshot: RuntimeSnapshot) => void

export type RuntimeHolder = {
  current: () => RuntimeSnapshot
  configPath: string
  hostDataDir: string | null
  envOverrides: StartupConfigResult['envOverrides']
  /**
   * 校验并切换到新配置；serializedYaml 有值时先原子写回配置文件。
   * 校验失败时不写盘、不切换，抛出的错误和原配置保持原样。
   */
  reload: (
    nextConfig: Config,
    nextRawDoc: Record<string, unknown>,
    serializedYaml?: string
  ) => Promise<RuntimeSnapshot>
  /** 配置切换成功后通知；返回取消订阅的函数 */
  subscribe: (listener: RuntimeReloadListener) => () => void
}

export type RuntimeHolderOptions = RuntimeDeps & {
  configPath?: string
  hostDataDir?: string | null
  envOverrides?: StartupConfigResult['envOverrides']
  /** 每次切换成功后调用，main.ts 用来把沙箱参数推给管理器 */
  onReload?: RuntimeReloadListener
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** 临时文件写在配置旁边，chmod 之后再 rename，避免留下宽权限的配置文件。 */
const writeConfigFileAtomic = async (filePath: string, content: string): Promise<void> => {
  await mkdir(path.dirname(filePath), { recursive: true })
  const temporary = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
  await writeFile(temporary, content, { mode: 0o600 })
  await chmod(temporary, 0o600)
  await rename(temporary, filePath)
}

export const createRuntimeHolder = (
  initial: RuntimeSnapshot,
  options: RuntimeHolderOptions = {}
): RuntimeHolder => {
  let snapshot = initial
  // 重载排队执行：两次保存同时到达时也按顺序校验、写盘、切换，不会交错。
  let chain: Promise<void> = Promise.resolve()
  const listeners = new Set<RuntimeReloadListener>()
  const configPath = options.configPath ?? initial.config.path

  const notify = (next: RuntimeSnapshot): void => {
    try {
      options.onReload?.(next)
    } catch (error) {
      options.log?.(`配置重载回调失败：${messageOf(error)}`)
    }
    for (const listener of listeners) {
      try {
        listener(next)
      } catch (error) {
        options.log?.(`配置重载订阅者失败：${messageOf(error)}`)
      }
    }
  }

  const reload = (
    nextConfig: Config,
    nextRawDoc: Record<string, unknown>,
    serializedYaml?: string
  ): Promise<RuntimeSnapshot> => {
    const task = chain.then(async (): Promise<RuntimeSnapshot> => {
      const next = await buildRuntimeSnapshot(nextConfig, nextRawDoc, options)
      if (serializedYaml !== undefined) {
        await writeConfigFileAtomic(configPath, serializedYaml)
      }
      snapshot = next
      notify(next)
      return next
    })
    // 某一次失败不能让后面的重载永远等在前面那次上。
    chain = task.then(
      () => undefined,
      () => undefined
    )
    return task
  }

  const subscribe = (listener: RuntimeReloadListener): (() => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  return {
    current: () => snapshot,
    configPath,
    hostDataDir: options.hostDataDir ?? null,
    envOverrides: options.envOverrides ?? {},
    reload,
    subscribe,
  }
}

export type StaticRuntimeHolderMeta = {
  configPath?: string
  hostDataDir?: string | null
  envOverrides?: StartupConfigResult['envOverrides']
}

/** 给测试和旧调用方用的固定快照；不支持热更新。 */
export const createStaticRuntimeHolder = (
  snapshot: RuntimeSnapshot,
  meta: StaticRuntimeHolderMeta = {}
): RuntimeHolder => ({
  current: () => snapshot,
  configPath: meta.configPath ?? snapshot.config.path,
  hostDataDir: meta.hostDataDir ?? null,
  envOverrides: meta.envOverrides ?? {},
  reload: async () => {
    throw new Error('静态运行时不能热更新配置')
  },
  subscribe: () => () => undefined,
})
