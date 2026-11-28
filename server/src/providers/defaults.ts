import type {
  Api,
  Model,
  ModelCost,
  ModelInputModality,
  ThinkingLevelMap,
} from '@earendil-works/pi-ai'
import type { ReasoningLevel } from '../../../shared/protocol.ts'
import type { ModelConfig, ProviderConfig } from '../config.ts'

/** 配置里的模型补全成 pi-ai 的 Model。纯函数，方便测试。 */

export type BuiltinModelLookup = (providerId: string, modelId: string) => Model<Api> | undefined

const ZERO_COST: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

const copyCost = (cost: ModelCost): ModelCost => ({
  input: cost.input,
  output: cost.output,
  cacheRead: cost.cacheRead,
  cacheWrite: cost.cacheWrite,
})

export const completeModel = (
  provider: ProviderConfig,
  model: ModelConfig,
  lookup: BuiltinModelLookup
): Model<Api> => {
  const builtin = lookup(provider.id, model.id)
  const compat =
    provider.compat || model.compat ? { ...provider.compat, ...model.compat } : undefined
  const thinkingLevelMap: ThinkingLevelMap | undefined =
    model.thinkingLevelMap ?? builtin?.thinkingLevelMap
  const input = (model.input ?? builtin?.input ?? ['text']) as ModelInputModality[]
  return {
    id: model.id,
    name: model.name ?? builtin?.name ?? model.id,
    api: provider.api as Api,
    provider: provider.id,
    baseUrl: provider.baseUrl,
    reasoning: model.reasoning ?? builtin?.reasoning ?? true,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input,
    cost: copyCost(model.cost ?? builtin?.cost ?? ZERO_COST),
    contextWindow: model.contextWindow ?? builtin?.contextWindow ?? 128_000,
    maxTokens: model.maxTokens ?? builtin?.maxTokens ?? 8192,
    ...(compat ? { compat } : {}),
  } as Model<Api>
}

const CANONICAL_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const PREFERRED_LEVELS = ['high', 'medium', 'low'] as const

/** 去掉 "off" 并按界面偏好排序：high、medium、low 在前，其余按 pi-ai 的顺序。 */
export const sortThinkingLevels = (levels: readonly string[]): Exclude<ReasoningLevel, 'off'>[] => {
  const order: readonly string[] = [
    ...PREFERRED_LEVELS,
    ...CANONICAL_LEVELS.filter((level) => !(PREFERRED_LEVELS as readonly string[]).includes(level)),
  ]
  const seen = new Set(levels.filter((level) => level !== 'off'))
  return order.filter((level) => seen.has(level)) as Exclude<ReasoningLevel, 'off'>[]
}
