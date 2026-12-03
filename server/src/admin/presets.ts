import { getBuiltinModels, getBuiltinProviders } from '@earendil-works/pi-ai/providers/all'
import type { ModelInputModality } from '@earendil-works/pi-ai'
import { redactSecrets } from '../chat/errors.ts'
import type { Config, ProviderConfig } from '../config.ts'
import { createModelRegistry, SUPPORTED_APIS, type RegistryDeps } from '../providers/registry.ts'
import { isRecord } from '../values.ts'

/** 管理后台的新建供应商向导：内置目录、精选预设和上游模型发现。 */

export type PresetModel = { id: string; name?: string }

export type CuratedPreset = {
  key: string
  label: string
  id: string
  name: string
  api: string
  baseUrl: string
  recommendedModels: PresetModel[]
  note?: string
}

export type BuiltinProviderDto = {
  id: string
  api: string
  baseUrl: string
  models: {
    id: string
    name: string
    reasoning: boolean
    contextWindow: number
    maxTokens: number
    input: ModelInputModality[]
  }[]
}

export type AdminCatalog = {
  supportedApis: string[]
  curatedPresets: CuratedPreset[]
  builtinProviders: BuiltinProviderDto[]
}

const CURATED_PRESETS: CuratedPreset[] = [
  {
    key: 'deepseek-anthropic',
    label: 'DeepSeek（Anthropic 接口）',
    id: 'deepseek',
    name: 'DeepSeek',
    api: 'anthropic-messages',
    baseUrl: 'https://api.deepseek.com/anthropic',
    recommendedModels: [
      { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
    ],
    note: 'Anthropic 兼容接口，联网搜索选 anthropic 后端时也指向这里。',
  },
  {
    key: 'deepseek-openai',
    label: 'DeepSeek（OpenAI 接口）',
    id: 'deepseek',
    name: 'DeepSeek',
    api: 'openai-completions',
    baseUrl: 'https://api.deepseek.com',
    recommendedModels: [
      { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
    ],
  },
  {
    key: 'anthropic',
    label: 'Anthropic',
    id: 'anthropic',
    name: 'Anthropic',
    api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    recommendedModels: [
      { id: 'claude-fable-5', name: 'Claude Fable 5' },
      { id: 'claude-opus-5', name: 'Claude Opus 5' },
    ],
  },
  {
    key: 'openai',
    label: 'OpenAI',
    id: 'openai',
    name: 'OpenAI',
    api: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    recommendedModels: [
      { id: 'gpt-5.5', name: 'GPT-5.5' },
      { id: 'gpt-5.4', name: 'GPT-5.4' },
    ],
  },
  {
    key: 'google',
    label: 'Google Gemini',
    id: 'google',
    name: 'Google Gemini',
    api: 'google-generative-ai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    recommendedModels: [
      { id: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash' },
      { id: 'gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro Preview' },
    ],
  },
  {
    key: 'openrouter',
    label: 'OpenRouter',
    id: 'openrouter',
    name: 'OpenRouter',
    api: 'openai-completions',
    baseUrl: 'https://openrouter.ai/api/v1',
    recommendedModels: [
      { id: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
      { id: 'anthropic/claude-fable-5', name: 'Claude Fable 5' },
    ],
  },
  {
    key: 'custom',
    label: '自定义',
    id: 'custom',
    name: '自定义供应商',
    api: 'openai-completions',
    baseUrl: '',
    recommendedModels: [],
    note: '自己填写供应商 id、协议和接口地址。',
  },
]

export const buildCatalog = (): AdminCatalog => {
  const builtinProviders: BuiltinProviderDto[] = []
  for (const providerId of getBuiltinProviders()) {
    const models = getBuiltinModels(providerId)
    const supported = models.filter((model) => SUPPORTED_APIS.includes(model.api))
    const first = supported[0]
    if (first === undefined) {
      continue
    }
    builtinProviders.push({
      id: providerId,
      api: first.api,
      baseUrl: first.baseUrl,
      models: supported.map((model) => ({
        id: model.id,
        name: model.name,
        reasoning: model.reasoning,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        input: model.input,
      })),
    })
  }
  builtinProviders.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  return {
    supportedApis: [...SUPPORTED_APIS],
    curatedPresets: CURATED_PRESETS,
    builtinProviders,
  }
}

export type DiscoverOptions = {
  api: string
  baseUrl: string
  apiKey: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export type DiscoveredModel = { id: string; name?: string }

export type DiscoverResult = { models: DiscoveredModel[] }

const DEFAULT_DISCOVER_TIMEOUT_MS = 10_000

const trimTrailingSlashes = (value: string): string => value.replace(/\/+$/, '')

type RequestPlan = { url: string; headers: Record<string, string> }

const requestPlan = (api: string, baseUrl: string, apiKey: string): RequestPlan => {
  const base = trimTrailingSlashes(baseUrl)
  if (api === 'google-generative-ai') {
    return {
      url: `${base}/models`,
      headers: { 'x-goog-api-key': apiKey },
    }
  }
  if (api === 'anthropic-messages') {
    return {
      url: `${base.endsWith('/v1') ? base : `${base}/v1`}/models`,
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    }
  }
  return {
    url: `${base}/models`,
    headers: { authorization: `Bearer ${apiKey}` },
  }
}

const textOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined

const modelFromGoogle = (value: unknown): DiscoveredModel | null => {
  if (!isRecord(value)) {
    return null
  }
  const rawName = textOf(value.name)
  if (rawName === undefined) {
    return null
  }
  const id = rawName.replace(/^models\//, '')
  const name = textOf(value.displayName)
  return name === undefined ? { id } : { id, name }
}

const modelFromAnthropic = (value: unknown): DiscoveredModel | null => {
  if (!isRecord(value)) {
    return null
  }
  const id = textOf(value.id)
  if (id === undefined) {
    return null
  }
  const name = textOf(value.display_name)
  return name === undefined ? { id } : { id, name }
}

const modelFromOpenAi = (value: unknown): DiscoveredModel | null => {
  if (!isRecord(value)) {
    return null
  }
  const id = textOf(value.id)
  return id === undefined ? null : { id }
}

const modelsFromBody = (api: string, body: unknown): DiscoveredModel[] => {
  if (!isRecord(body)) {
    return []
  }
  if (api === 'google-generative-ai') {
    return Array.isArray(body.models)
      ? body.models.map(modelFromGoogle).filter((item): item is DiscoveredModel => item !== null)
      : []
  }
  if (api === 'anthropic-messages') {
    return Array.isArray(body.data)
      ? body.data.map(modelFromAnthropic).filter((item): item is DiscoveredModel => item !== null)
      : []
  }
  return Array.isArray(body.data)
    ? body.data.map(modelFromOpenAi).filter((item): item is DiscoveredModel => item !== null)
    : []
}

const dedupeAndSort = (models: readonly DiscoveredModel[]): DiscoveredModel[] => {
  const byId = new Map<string, DiscoveredModel>()
  for (const model of models) {
    const existing = byId.get(model.id)
    if (existing === undefined || (existing.name === undefined && model.name !== undefined)) {
      byId.set(model.id, model)
    }
  }
  return [...byId.values()].sort((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  )
}

export const discoverUpstreamModels = async (options: DiscoverOptions): Promise<DiscoverResult> => {
  const apiKey = options.apiKey
  const plan = requestPlan(options.api, options.baseUrl, apiKey)
  const controller = new AbortController()
  const timeoutMs = options.timeoutMs ?? DEFAULT_DISCOVER_TIMEOUT_MS
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref()
  const impl = options.fetchImpl ?? fetch
  try {
    let response: Response
    try {
      response = await impl(plan.url, { headers: plan.headers, signal: controller.signal })
    } catch (error) {
      const reason = controller.signal.aborted
        ? `请求超时（${Math.round(timeoutMs / 1000)} 秒）`
        : error instanceof Error
          ? error.message
          : String(error)
      throw new Error(redactSecrets(reason, [apiKey]))
    }
    if (!response.ok) {
      let detail = ''
      try {
        detail = (await response.text()).trim().slice(0, 300)
      } catch {
        detail = ''
      }
      const suffix = detail === '' ? '' : `：${detail}`
      throw new Error(redactSecrets(`上游返回 HTTP ${response.status}${suffix}`, [apiKey]))
    }
    let body: unknown
    try {
      body = (await response.json()) as unknown
    } catch {
      throw new Error('上游返回的不是合法 JSON')
    }
    return { models: dedupeAndSort(modelsFromBody(options.api, body)) }
  } finally {
    clearTimeout(timer)
  }
}

export type ProviderTestOptions = {
  provider: ProviderConfig
  modelId: string
  registryDeps?: RegistryDeps
  timeoutMs?: number
}

export type ProviderTestResult =
  | { ok: true; latencyMs: number; replyPreview: string }
  | { ok: false; latencyMs: number; error: string }

const DEFAULT_TEST_TIMEOUT_MS = 15_000

const minimalConfig = (provider: ProviderConfig): Config => ({
  path: '',
  listen: { host: '127.0.0.1', port: 0 },
  dataDir: '',
  staticDir: null,
  auth: null,
  providers: [provider],
  search: null,
  fetch: { provider: 'local' },
  sandbox: { image: 'unused', pidsLimit: 1, idleMs: 1 },
  limits: {},
  memory: null,
  title: null,
})

const previewOf = (content: readonly unknown[]): string => {
  const parts: string[] = []
  for (const part of content) {
    if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') {
      parts.push(part.text)
    }
  }
  const text = parts.join('').trim()
  return [...text].slice(0, 200).join('')
}

export const testProviderConnection = async (
  options: ProviderTestOptions
): Promise<ProviderTestResult> => {
  const apiKey = options.provider.apiKey
  if (apiKey === undefined || apiKey === '') {
    return { ok: false, latencyMs: 0, error: '请先填写 API Key' }
  }
  const started = Date.now()
  let registry
  try {
    registry = await createModelRegistry(minimalConfig(options.provider), options.registryDeps)
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: redactSecrets(error instanceof Error ? error.message : String(error), [apiKey]),
    }
  }
  const resolvedProvider = registry.providers.find((item) => item.id === options.provider.id)
  const model = resolvedProvider?.models.find((item) => item.id === options.modelId)
  if (model === undefined) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: `模型 ${options.modelId} 不在供应商的模型列表里`,
    }
  }
  const controller = new AbortController()
  const timeoutMs = options.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref()
  try {
    const message = await registry.models.completeSimple(
      model,
      {
        messages: [{ role: 'user', content: 'Reply with OK.', timestamp: Date.now() }],
      },
      { maxTokens: 16, signal: controller.signal }
    )
    const latencyMs = Date.now() - started
    if (message.stopReason === 'error' || message.stopReason === 'aborted') {
      const fallback = controller.signal.aborted
        ? `请求超时（${Math.round(timeoutMs / 1000)} 秒）`
        : '模型调用失败'
      const error = message.errorMessage ?? fallback
      return { ok: false, latencyMs, error: redactSecrets(error, [apiKey]) }
    }
    return { ok: true, latencyMs, replyPreview: previewOf(message.content) }
  } catch (error) {
    const reason = controller.signal.aborted
      ? `请求超时（${Math.round(timeoutMs / 1000)} 秒）`
      : error instanceof Error
        ? error.message
        : String(error)
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: redactSecrets(reason, [apiKey]),
    }
  } finally {
    clearTimeout(timer)
  }
}
