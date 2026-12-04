import type { SandboxConfig } from '../config.ts'
import { createSandboxManager, DEFAULT_SANDBOX_OPTIONS } from '../sandbox/manager.ts'
import type { SandboxManager, SandboxOptions } from '../sandbox/types.ts'
import { userDir } from '../storage/files.ts'

/**
 * 每个用户的沙箱管理器。工作区、宿主机路径和容器名前缀都按用户拼，
 * 两个用户导入同一份历史、会话 id 相同时容器和工作区互不相干。
 * 根控制器仍用 chatbot-sb- 前缀，只负责可用性、拉镜像和启动清理。
 */

export const containerPrefixFor = (userId: string): string => `chatbot-sb-${userId}-`

export type UserSandboxOptions = {
  dataDir: string
  /** Docker-out-of-Docker 时宿主机上的数据目录；null 表示本机运行 */
  hostDataDir: string | null
  sandbox: SandboxConfig
  uid: number
  gid: number
  log?: (message: string) => void
}

export const userSandboxOptions = (
  options: UserSandboxOptions,
  userId: string
): SandboxOptions => ({
  ...DEFAULT_SANDBOX_OPTIONS,
  userDir: userDir(options.dataDir, userId),
  ...(options.hostDataDir === null
    ? {}
    : { hostUserDir: userDir(options.hostDataDir, userId) }),
  containerPrefix: containerPrefixFor(userId),
  uid: options.uid,
  gid: options.gid,
  image: options.sandbox.image,
  pidsLimit: options.sandbox.pidsLimit,
  idleMs: options.sandbox.idleMs,
  ...(options.sandbox.memoryMb === undefined ? {} : { memoryMb: options.sandbox.memoryMb }),
  ...(options.sandbox.cpus === undefined ? {} : { cpus: options.sandbox.cpus }),
  ...(options.log === undefined ? {} : { log: options.log }),
})

/** 给 createUserScopes 用的工厂：每个用户一个管理器，不调用 startup。 */
export const createUserSandboxFactory = (
  options: UserSandboxOptions
): ((userId: string) => SandboxManager) => {
  return (userId) => createSandboxManager(userSandboxOptions(options, userId))
}
