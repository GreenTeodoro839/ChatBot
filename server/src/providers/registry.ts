import {
  createModels,
  createProvider,
  getSupportedThinkingLevels,
  InMemoryCredentialStore,
} from '@earendil-works/pi-ai'
import type { Api, Model, Models, ProviderStreams } from '@earendil-works/pi-ai'
import { getBuiltinModel } from '@earendil-works/pi-ai/providers/all'
import type { ModelInfo, ModelsResponse } from '../../../shared/protocol.ts'
import { ConfigError, type Config, type ProviderConfig } from '../config.ts'
import { completeModel, sortThinkingLevels, type BuiltinModelLookup } from './defaults.ts'

/** 把配置里的供应商注册进 pi-ai，并提供 /api/models 需要的数据。 */

export type ResolvedProvider = {
  id: string
  name: string
  models: Model<Api>[]
}

export type ModelRegistry = {
  models: Models
  providers: ResolvedProvider[]
  /** 配置里出现过的密钥，用来从报错和日志里抹掉 */
  apiKeys: string[]
  /** 按模型名找模型；名字在全部供应商里唯一 */
  getModel: (name: string) => Model<Api> | undefined
  getProvider: (provider: string) => ResolvedProvider | undefined
  /** 旧会话里的 `{ provider, id }` 换成模型现在的名字，不在配置里时返回 null */
  resolveModelName: (provider: string, id: string) => string | null
  modelsResponse: () => Promise<ModelsResponse>
}

export type RegistryDeps = {
  lookupBuiltin?: BuiltinModelLookup
  loadApi?: (api: string) => Promise<ProviderStreams>
}

const apiLoaders: Record<string, () => Promise<ProviderStreams>> = {
  'anthropic-messages': async () =>
    (await import('@earendil-works/pi-ai/api/anthropic-messages.lazy')).anthropicMessagesApi(),
  'openai-completions': async () =>
    (await import('@earendil-works/pi-ai/api/openai-completions.lazy')).openAICompletionsApi(),
  'openai-responses': async () =>
    (await import('@earendil-works/pi-ai/api/openai-responses.lazy')).openAIResponsesApi(),
  'azure-openai-responses': async () =>
    (
      await import('@earendil-works/pi-ai/api/azure-openai-responses.lazy')
    ).azureOpenAIResponsesApi(),
  'openai-codex-responses': async () =>
    (
      await import('@earendil-works/pi-ai/api/openai-codex-responses.lazy')
    ).openAICodexResponsesApi(),
  'google-generative-ai': async () =>
    (await import('@earendil-works/pi-ai/api/google-generative-ai.lazy')).googleGenerativeAIApi(),
  'google-vertex': async () =>
    (await import('@earendil-works/pi-ai/api/google-vertex.lazy')).googleVertexApi(),
  'mistral-conversations': async () =>
    (
      await import('@earendil-works/pi-ai/api/mistral-conversations.lazy')
    ).mistralConversationsApi(),
  'bedrock-converse-stream': async () =>
    (
      await import('@earendil-works/pi-ai/api/bedrock-converse-stream.lazy')
    ).bedrockConverseStreamApi(),
  'pi-messages': async () =>
    (await import('@earendil-works/pi-ai/api/pi-messages.lazy')).piMessagesApi(),
}

export const SUPPORTED_APIS = Object.keys(apiLoaders)

const builtinLookup: BuiltinModelLookup = getBuiltinModel as unknown as BuiltinModelLookup

const defaultLoadApi = (api: string): Promise<ProviderStreams> => {
  const loader = apiLoaders[api]
  if (!loader) {
    throw new ConfigError(`api ${api} 不认识，可用的有：${SUPPORTED_APIS.join('、')}`)
  }
  return loader()
}

const buildModelInfo = (model: Model<Api>, available: boolean): ModelInfo => {
  const supported = getSupportedThinkingLevels(model)
  return {
    name: model.name,
    levels: sortThinkingLevels(supported),
    canDisable: supported.includes('off'),
    available,
  }
}

type NamedPosition = { name: string; position: string }

/** 每个重复的名字和它出现的位置，例如 `DeepSeek（providers[0]、providers[1]）`。 */
const duplicateNames = (entries: readonly NamedPosition[]): string[] => {
  const positions = new Map<string, string[]>()
  for (const { name, position } of entries) {
    const list = positions.get(name)
    if (list === undefined) {
      positions.set(name, [position])
    } else {
      list.push(position)
    }
  }
  return [...positions.entries()]
    .filter(([, list]) => list.length > 1)
    .map(([name, list]) => `${name}（${list.join('、')}）`)
}

/**
 * 名字是前端识别模型的唯一标识，所以供应商名和模型名都要在全部供应商里唯一。
 * 检查在加载协议适配器、注册供应商之前做完，有重名就抛 ConfigError，后端不启动。
 */
const ensureUniqueNames = (
  providers: readonly ProviderConfig[],
  modelsByProvider: readonly (readonly Model<Api>[])[]
): void => {
  const providerDuplicates = duplicateNames(
    providers.map((provider, index) => ({
      name: provider.name || provider.id,
      position: `providers[${index}]`,
    }))
  )
  const modelDuplicates = duplicateNames(
    modelsByProvider.flatMap((models, providerIndex) =>
      models.map((model, modelIndex) => ({
        name: model.name,
        position: `providers[${providerIndex}].models[${modelIndex}]`,
      }))
    )
  )
  const problems: string[] = []
  if (providerDuplicates.length > 0) {
    problems.push(`供应商名重复：${providerDuplicates.join('，')}`)
  }
  if (modelDuplicates.length > 0) {
    problems.push(`模型名重复：${modelDuplicates.join('，')}`)
  }
  if (problems.length === 0) {
    return
  }
  // 只有模型名重名时，才提示模型名要唯一、怎么给两家供应商接同一个模型改名
  const hint =
    modelDuplicates.length > 0
      ? '。模型名要在全部供应商里唯一；同一个模型从两家供应商接入时，给其中一个写 name'
      : ''
  throw new ConfigError(`${problems.join('；')}${hint}`)
}

export const createModelRegistry = async (
  config: Config,
  deps: RegistryDeps = {}
): Promise<ModelRegistry> => {
  const lookupBuiltin = deps.lookupBuiltin ?? builtinLookup
  const loadApi = deps.loadApi ?? defaultLoadApi

  // 先补全所有模型的名字并检查唯一。这一步是纯计算，通过了才加载协议适配器、注册供应商。
  const modelsByProvider = config.providers.map((providerConfig) =>
    providerConfig.models.map((model) => completeModel(providerConfig, model, lookupBuiltin))
  )
  ensureUniqueNames(config.providers, modelsByProvider)

  const credentials = new InMemoryCredentialStore()
  const registry = createModels({ credentials })
  const providers: ResolvedProvider[] = []
  const byName = new Map<string, Model<Api>>()
  const byLegacyId = new Map<string, Model<Api>>()
  const apiKeys: string[] = []

  for (let index_ = 0; index_ < config.providers.length; index_ += 1) {
    const providerConfig = config.providers[index_]
    const models = modelsByProvider[index_]
    const providerName = providerConfig.name || providerConfig.id
    const apiMap: Partial<Record<string, ProviderStreams>> = {}
    for (const api of new Set(models.map((model) => model.api))) {
      if (!apiLoaders[api]) {
        throw new ConfigError(
          `配置项 providers[${index_}].api 不认识：${String(api)}，可用的有：${SUPPORTED_APIS.join('、')}`
        )
      }
      apiMap[api] = await loadApi(api)
    }
    registry.setProvider(
      createProvider({
        id: providerConfig.id,
        name: providerName,
        baseUrl: providerConfig.baseUrl,
        auth: {
          apiKey: {
            name: `${providerName} API key`,
            resolve: async ({ credential }) =>
              credential?.key
                ? { auth: { apiKey: credential.key }, source: 'config' as const }
                : undefined,
          },
        },
        models,
        api: apiMap,
      })
    )
    if (providerConfig.apiKey) {
      const key = providerConfig.apiKey
      await credentials.modify(providerConfig.id, async () => ({ type: 'api_key', key }))
      apiKeys.push(key)
    }
    const resolved: ResolvedProvider = {
      id: providerConfig.id,
      name: providerName,
      models,
    }
    providers.push(resolved)
    for (const model of models) {
      byName.set(model.name, model)
      byLegacyId.set(`${providerConfig.id}\u0000${model.id}`, model)
    }
  }

  // 搜索和读网页的密钥也要从报错和日志里抹掉
  for (const key of [config.search?.apiKey, config.fetch.apiKey]) {
    if (key !== undefined && !apiKeys.includes(key)) {
      apiKeys.push(key)
    }
  }

  return {
    models: registry,
    providers,
    apiKeys,
    getModel: (name) => byName.get(name),
    getProvider: (provider) => providers.find((item) => item.id === provider),
    resolveModelName: (provider, id) => byLegacyId.get(`${provider}\u0000${id}`)?.name ?? null,
    modelsResponse: async () => {
      const result: ModelsResponse = {
        providers: [],
        web: { available: config.search?.apiKey !== undefined },
        speech: { available: false },
      }
      for (const provider of providers) {
        const auth = await registry.checkAuth(provider.id)
        const available = auth !== undefined
        result.providers.push({
          name: provider.name,
          models: provider.models.map((model) => buildModelInfo(model, available)),
        })
      }
      return result
    },
  }
}
