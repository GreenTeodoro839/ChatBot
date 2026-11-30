import type { Api, Model } from '@earendil-works/pi-ai'
import type { Config } from '../config.ts'
import type { ModelRegistry } from '../providers/registry.ts'
import { createModelCompleter, type CompleteFn } from './distiller.ts'
import { schedulerSettings, type SchedulerSettings } from './scheduler.ts'

/**
 * 自动记忆需要的外部依赖：蒸馏模型和调度设置。
 * 手动触发和后台巡检共用同一份，配置见 doc/plan/25-auto-memory.md 的「配置」。
 */

export type MemoryRuntime = {
  complete: CompleteFn
  settings: SchedulerSettings
}

export type MemoryRuntimeOptions = {
  log?: (message: string) => void
}

/** 按模型名在全部供应商里找；模型名只在同一个供应商里唯一，取第一个匹配。 */
export const findMemoryModel = (registry: ModelRegistry, name: string): Model<Api> | undefined => {
  for (const provider of registry.providers) {
    for (const model of provider.models) {
      if (model.name === name) {
        return model
      }
    }
  }
  return undefined
}

/**
 * 按 config.memory 里的模型名找 model。没配置、或者模型名不在 providers 里时返回 null，
 * 只记一行日志，服务照常启动；自动蒸馏和手动触发都不运行。
 */
export const createMemoryRuntime = (
  config: Config,
  registry: ModelRegistry,
  options: MemoryRuntimeOptions = {}
): MemoryRuntime | null => {
  const memory = config.memory
  if (memory === undefined || memory === null) {
    return null
  }
  const model = findMemoryModel(registry, memory.model)
  if (model === undefined) {
    options.log?.(`没有找到记忆蒸馏模型 ${memory.model}，自动蒸馏不会运行`)
    return null
  }
  return {
    complete: createModelCompleter(registry.models, model),
    settings: schedulerSettings(memory),
  }
}
