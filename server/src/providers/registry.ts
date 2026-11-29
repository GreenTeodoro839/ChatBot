import {
  createModels,
  createProvider,
  getSupportedThinkingLevels,
  InMemoryCredentialStore,
} from '@earendil-works/pi-ai'
import type { Api, Model, Models, ProviderStreams } from '@earendil-works/pi-ai'
import { getBuiltinModel } from '@earendil-works/pi-ai/providers/all'
import type { ModelInfo, ModelsResponse } from '../../../shared/protocol.ts'
import { ConfigError, type Config } from '../config.ts'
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
  getModel: (provider: string, model: string) => Model<Api> | undefined
  getProvider: (provider: string) => ResolvedProvider | undefined
  /** 沙箱状态由调用方查好传进来，注册表不碰 Docker */
  modelsResponse: (sandbox?: ModelsResponse['sandbox']) => Promise<ModelsResponse>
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
    provider: model.provider,
    id: model.id,
    name: model.name,
    levels: sortThinkingLevels(supported),
    canDisable: supported.includes('off'),
    available,
  }
}

export const createModelRegistry = async (
  config: Config,
  deps: RegistryDeps = {}
): Promise<ModelRegistry> => {
  const lookupBuiltin = deps.lookupBuiltin ?? builtinLookup
  const loadApi = deps.loadApi ?? defaultLoadApi
  const credentials = new InMemoryCredentialStore()
  const registry = createModels({ credentials })
  const providers: ResolvedProvider[] = []
  const index = new Map<string, Model<Api>>()
  const apiKeys: string[] = []

  for (let index_ = 0; index_ < config.providers.length; index_ += 1) {
    const providerConfig = config.providers[index_]
    const models = providerConfig.models.map((model) =>
      completeModel(providerConfig, model, lookupBuiltin)
    )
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
        name: providerConfig.name,
        baseUrl: providerConfig.baseUrl,
        auth: {
          apiKey: {
            name: `${providerConfig.name} API key`,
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
      name: providerConfig.name,
      models,
    }
    providers.push(resolved)
    for (const model of models) {
      index.set(`${providerConfig.id}\u0000${model.id}`, model)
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
    getModel: (provider, model) => index.get(`${provider}\u0000${model}`),
    getProvider: (provider) => providers.find((item) => item.id === provider),
    modelsResponse: async (sandbox = { available: false, reason: null }) => {
      const result: ModelsResponse = {
        providers: [],
        web: { available: config.search?.apiKey !== undefined },
        sandbox,
        speech: { available: false },
      }
      for (const provider of providers) {
        const auth = await registry.checkAuth(provider.id)
        const available = auth !== undefined
        result.providers.push({
          id: provider.id,
          name: provider.name,
          models: provider.models.map((model) => buildModelInfo(model, available)),
        })
      }
      return result
    },
  }
}
