import { statSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createTurnRegistry, type TurnRegistry } from '../chat/turns.ts'
import { createAutoMemoryStore, type AutoMemoryStore } from '../memory/auto-store.ts'
import { createMemoryStore, type MemoryStore } from '../memory/store.ts'
import type { SandboxDynamicConfig, SandboxManager } from '../sandbox/types.ts'
import { createFileStore, userDir, type FileStore } from '../storage/files.ts'
import { createSessionStore, type SessionStore } from '../storage/sessions.ts'
import { ANONYMOUS_USER_ID, isUserId } from './ids.ts'
import type { UserStore } from './store.ts'

/**
 * 每个登录用户一组存储对象：会话库、附件、记忆、进行中的轮次和沙箱管理器，
 * 第一次用到时建目录、打开 chat.db，之后复用。没有用户时只有匿名的 default，
 * 和以前单用户一样；一旦有用户，default 就不再打开。见 doc/plan/29-multi-user.md。
 */

export type UserScope = {
  id: string
  /** data/users/<id>；工作区在它下面的 workspaces/ */
  userDir: string
  sessions: SessionStore
  files: FileStore
  memory: MemoryStore
  autoMemory: AutoMemoryStore
  turns: TurnRegistry
  sandbox: SandboxManager | null
}

export type UserScopes = {
  /** 已经打开的直接返回，否则建目录、开库；匿名、已删除或不存在的用户抛错 */
  get: (userId: string) => UserScope
  /** 已经打开的那些 */
  all: () => UserScope[]
  activeTurns: () => number
  /** 配置热更新：把沙箱参数推给每个已打开的用户的沙箱管理器 */
  configureSandbox: (next: SandboxDynamicConfig) => void
  /** 启动时：没有用户就打开匿名的 default；有用户时只打开目录已经存在的 */
  openExisting: () => void
  /** 第一个用户创建后关掉匿名的 default：中止轮次、关库，目录保留 */
  closeAnonymous: () => Promise<void>
  /** 删除用户：中止轮次、清容器、关库、删目录；失败时说明是哪一步 */
  purge: (userId: string) => Promise<void>
  abortAll: () => void
  disposeSandboxes: () => void
  closeStores: () => void
}

export type UserScopesOptions = {
  users: UserStore
  dataDir: string
  /** 每个用户一个沙箱管理器；返回 null 表示这个用户没有沙箱 */
  createSandbox: (userId: string) => SandboxManager | null
  /** 新建的沙箱管理器一建好就推入当前配置 */
  sandboxConfig: SandboxDynamicConfig
  now?: () => number
  log?: (message: string) => void
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const isDirectory = (dir: string): boolean => {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

export const createUserScopes = (options: UserScopesOptions): UserScopes => {
  const now = options.now ?? Date.now
  const log = options.log ?? (() => undefined)
  const openScopes = new Map<string, UserScope>()
  /** 已经删掉的用户 id；即使令牌还能验签也不再打开它的目录 */
  const purged = new Set<string>()
  let sandboxConfig: SandboxDynamicConfig = options.sandboxConfig

  /**
   * 打开一个用户的全部存储。会话库先开；后面的构造抛错时先关掉它，
   * 不留下一个悬着的 SQLite 句柄。
   */
  const open = (userId: string): UserScope => {
    const dir = userDir(options.dataDir, userId)
    let sessions: SessionStore | null = null
    try {
      sessions = createSessionStore(dir)
      const files = createFileStore(dir)
      const memory = createMemoryStore(dir, { log, now })
      const autoMemory = createAutoMemoryStore(dir, { log, now })
      const sandbox = options.createSandbox(userId)
      sandbox?.configure?.(sandboxConfig)
      const scope: UserScope = {
        id: userId,
        userDir: dir,
        sessions,
        files,
        memory,
        autoMemory,
        turns: createTurnRegistry(),
        sandbox,
      }
      openScopes.set(userId, scope)
      return scope
    } catch (error) {
      sessions?.close()
      throw error
    }
  }

  const get = (userId: string): UserScope => {
    if (userId === ANONYMOUS_USER_ID) {
      if (options.users.count() > 0) {
        throw new Error('有登录用户时不能打开匿名用户')
      }
    } else if (purged.has(userId)) {
      throw new Error(`用户 ${userId} 已删除`)
    } else if (!options.users.list().some((user) => user.id === userId)) {
      throw new Error(`不存在的用户 ${userId}`)
    }
    const existing = openScopes.get(userId)
    return existing ?? open(userId)
  }

  const openExisting = (): void => {
    if (options.users.count() === 0) {
      // 和以前单用户一样，启动时就把匿名的目录建出来
      get(ANONYMOUS_USER_ID)
      return
    }
    for (const user of options.users.list()) {
      if (!isDirectory(userDir(options.dataDir, user.id))) {
        // 没聊过天的新用户不预先建目录，方便手动把旧对话 mv 过来
        continue
      }
      try {
        open(user.id)
      } catch (error) {
        throw new Error(`用户 ${user.name}（${user.id}）的数据打不开：${messageOf(error)}`)
      }
    }
  }

  const closeAnonymous = async (): Promise<void> => {
    const scope = openScopes.get(ANONYMOUS_USER_ID)
    if (scope === undefined) {
      return
    }
    scope.turns.abortAll()
    await scope.turns.waitForAll()
    scope.sandbox?.dispose()
    scope.sessions.close()
    openScopes.delete(ANONYMOUS_USER_ID)
  }

  const purge = async (userId: string): Promise<void> => {
    if (!isUserId(userId)) {
      throw new Error(`不能删除用户 ${userId}`)
    }
    // 先记下来：即使后面的步骤失败，这个 id 也不会再被打开
    purged.add(userId)
    const scope = openScopes.get(userId)
    if (scope !== undefined) {
      scope.turns.abortAll()
      try {
        await scope.turns.waitForAll()
      } catch (error) {
        throw new Error(`等待用户 ${userId} 进行中的生成结束失败：${messageOf(error)}`)
      }
    }

    let sandbox = scope?.sandbox ?? null
    if (sandbox === null) {
      try {
        sandbox = options.createSandbox(userId)
      } catch (error) {
        throw new Error(`创建用户 ${userId} 的沙箱管理器失败：${messageOf(error)}`)
      }
    }

    let sandboxFailure: Error | null = null
    if (sandbox !== null) {
      sandbox.dispose()
      if (sandbox.removeAll !== undefined) {
        try {
          await sandbox.removeAll()
        } catch (error) {
          // Docker 是可选的：守护进程本身不可用时容器本来也起不来，跳过清理，
          // 删用户照常成功。镜像缺失或别的 docker 报错仍然算这一步失败。
          let dockerUnavailable = false
          try {
            const availability = await sandbox.availability()
            dockerUnavailable = !availability.available && availability.reason === 'docker'
          } catch {
            dockerUnavailable = true
          }
          if (dockerUnavailable) {
            log(`删除用户 ${userId} 时 Docker 不可用，跳过沙箱容器清理：${messageOf(error)}`)
          } else {
            sandboxFailure = new Error(`删除用户 ${userId} 的沙箱容器失败：${messageOf(error)}`)
          }
        }
      }
    }

    // 不管容器清没清掉，已经删掉的用户都不能再留在 openScopes 里，也不能占着 chat.db；
    // 否则 30 分钟的自动记忆巡检会一直带着它，库句柄也永远不释放。
    let closeFailure: Error | null = null
    if (scope !== undefined) {
      try {
        scope.sessions.close()
      } catch (error) {
        closeFailure = new Error(`关闭用户 ${userId} 的会话数据库失败：${messageOf(error)}`)
      }
      openScopes.delete(userId)
    }

    if (sandboxFailure !== null) {
      throw sandboxFailure
    }
    if (closeFailure !== null) {
      throw closeFailure
    }

    try {
      await rm(userDir(options.dataDir, userId), { recursive: true, force: true })
    } catch (error) {
      throw new Error(`删除用户 ${userId} 的数据目录失败：${messageOf(error)}`)
    }
  }

  return {
    get,
    all: () => [...openScopes.values()],
    activeTurns: () => {
      let total = 0
      for (const scope of openScopes.values()) {
        total += scope.turns.size()
      }
      return total
    },
    configureSandbox: (next) => {
      sandboxConfig = next
      for (const scope of openScopes.values()) {
        scope.sandbox?.configure?.(next)
      }
    },
    openExisting,
    closeAnonymous,
    purge,
    abortAll: () => {
      for (const scope of openScopes.values()) {
        scope.turns.abortAll()
      }
    },
    disposeSandboxes: () => {
      for (const scope of openScopes.values()) {
        scope.sandbox?.dispose()
      }
    },
    closeStores: () => {
      for (const scope of openScopes.values()) {
        scope.sessions.close()
      }
      openScopes.clear()
    },
  }
}
