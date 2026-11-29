import type { SandboxManager, SandboxOptions } from './types.ts'

/**
 * 沙箱运行时的占位：M3 的实现在分支 m3-sandbox 上，合并后由它替换这个文件。
 * 在那之前留着一个能通过类型检查的工厂函数，后端的其余部分先照着接口写。
 */

/** 配置里没有的字段用的默认值 */
export const DEFAULT_SANDBOX_OPTIONS = {
  image: 'chatbot-sandbox:local',
  network: 'chatbot-sandbox-net',
  label: 'chatbot.sandbox=1',
  pidsLimit: 1024,
  idleMs: 30 * 60_000,
  maxOutputBytes: 64 * 1024,
} as const

export const createSandboxManager = (options: SandboxOptions): SandboxManager => {
  void options
  throw new Error('沙箱运行时尚未合并')
}
