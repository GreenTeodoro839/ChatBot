import type { AdminTranslate } from './i18n.js'
import type {
  AdminAuthInput,
  AdminConfigDto,
  AdminConfigDraft,
  AdminConfigUpdateInput,
  AdminFetchInput,
  AdminLimitsInput,
  AdminProviderInput,
  AdminSearchInput,
  CatalogResponse,
  CuratedPreset,
  DiscoveredModel,
  ModelConfigInput,
  ModelDraft,
  ModelInput,
  ProviderDraft,
  ResolvedModelOption,
  SecretInput,
  ThinkingLevelMap,
} from './types.js'
import { formatJson, isRecord, messageOf, stableStringify } from './utils.js'

/** DTO 与本地草稿之间的转换、校验和模型名解析。 */

let keyCounter = 0

const nextKey = (prefix: string): string => {
  keyCounter += 1
  return `${prefix}-${keyCounter}`
}

const emptyCost = (): ModelDraft['cost'] => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
})

const canonicalInput = (input: ModelInput[] | undefined): ModelInput[] => {
  const present = new Set(input ?? [])
  return (['text', 'image'] as const).filter((item) => present.has(item))
}

const modelDraftFromDto = (
  model: AdminConfigDto['providers'][number]['models'][number]
): ModelDraft => ({
  key: nextKey('m'),
  id: model.id,
  name: model.name ?? '',
  resolvedName: model.resolvedName,
  contextWindow: model.contextWindow,
  maxTokens: model.maxTokens,
  input: canonicalInput(model.input),
  costEnabled: model.cost !== undefined,
  cost: model.cost ?? emptyCost(),
  reasoning: model.reasoning === undefined ? null : model.reasoning,
  thinkingLevelMapText: formatJson(model.thinkingLevelMap),
  compatText: formatJson(model.compat),
})

export const createDraft = (config: AdminConfigDto): AdminConfigDraft => ({
  auth: {
    enabled: config.auth.enabled,
    password: config.auth.password,
  },
  providers: config.providers.map((provider) => ({
    key: nextKey('p'),
    previousId: provider.id,
    id: provider.id,
    name: provider.name,
    api: provider.api,
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    compatText: formatJson(provider.compat),
    models: provider.models.map(modelDraftFromDto),
  })),
  search: {
    enabled: config.search.enabled,
    provider: config.search.provider,
    apiKey: config.search.apiKey,
    anthropic: { ...config.search.anthropic },
  },
  fetch: {
    provider: config.fetch.provider,
    apiKey: config.fetch.apiKey,
    inheritedFromSearch: config.fetch.inheritedFromSearch,
  },
  sandbox: { ...config.sandbox },
  memory: { ...config.memory },
  title: { ...config.title },
  limits: { ...config.limits },
})

export const draftSignature = (draft: AdminConfigDraft): string => stableStringify(draft)

const uniqueId = (base: string, existing: readonly string[]): string => {
  const wanted = base.trim() === '' ? 'custom' : base
  const taken = new Set(existing)
  if (!taken.has(wanted)) {
    return wanted
  }
  let index = 2
  while (taken.has(`${wanted}-${index}`)) {
    index += 1
  }
  return `${wanted}-${index}`
}

export const emptyModelDraft = (id = '', name = ''): ModelDraft => ({
  key: nextKey('m'),
  id,
  name,
  resolvedName: name,
  input: [],
  costEnabled: false,
  cost: emptyCost(),
  reasoning: null,
  thinkingLevelMapText: '',
  compatText: '',
})

export const createProviderFromPreset = (
  preset: CuratedPreset,
  existingIds: readonly string[]
): ProviderDraft => {
  const id = uniqueId(preset.id, existingIds)
  return {
    key: nextKey('p'),
    previousId: id,
    id,
    name: preset.name,
    api: preset.api,
    baseUrl: preset.baseUrl,
    apiKey: { configured: false, source: 'none' },
    compatText: '',
    models: preset.recommendedModels.map((model) => emptyModelDraft(model.id, model.name ?? '')),
  }
}

export const createModelFromBuiltin = (id: string): ModelDraft => emptyModelDraft(id)

export const createModelFromDiscovered = (model: DiscoveredModel): ModelDraft =>
  emptyModelDraft(model.id, model.name ?? '')

export const normalizeSecretInput = (input: SecretInput | undefined): SecretInput | undefined => {
  if (input === undefined || input.mode === 'keep') {
    return undefined
  }
  if (input.mode === 'clear') {
    return { mode: 'clear' }
  }
  if (input.mode === 'inline') {
    const value = input.value.trim()
    return value === '' ? undefined : { mode: 'inline', value }
  }
  if (input.mode === 'env') {
    const name = input.name.trim()
    return name === '' ? undefined : { mode: 'env', name }
  }
  const file = input.path.trim()
  return file === '' ? undefined : { mode: 'file', path: file }
}

/** 输入框里真的有值（清除不算），用于判断会不会提供密钥。 */
export const providesSecret = (input: SecretInput | undefined): boolean => {
  const normalized = normalizeSecretInput(input)
  return normalized !== undefined && normalized.mode !== 'clear'
}

const THINKING_KEYS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

type ThinkingKey = (typeof THINKING_KEYS)[number]

const isThinkingKey = (value: string): value is ThinkingKey =>
  (THINKING_KEYS as readonly string[]).includes(value)

export type JsonRecordResult = {
  value?: Record<string, unknown>
  error?: string
}

/** 解析 JSON 对象文本框；空文本表示未配置。 */
export const parseJsonRecordText = (
  text: string,
  label: string,
  t: AdminTranslate
): JsonRecordResult => {
  const trimmed = text.trim()
  if (trimmed === '') {
    return {}
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed) as unknown
  } catch (error) {
    return { error: t('error.json', { field: label, message: messageOf(error) }) }
  }
  if (!isRecord(parsed)) {
    return { error: t('error.jsonObject', { field: label }) }
  }
  return { value: parsed }
}

export type ThinkingMapResult = {
  value?: ThinkingLevelMap
  error?: string
}

export const parseThinkingMapText = (
  text: string,
  label: string,
  t: AdminTranslate
): ThinkingMapResult => {
  const parsed = parseJsonRecordText(text, label, t)
  if (parsed.error !== undefined) {
    return { error: parsed.error }
  }
  if (parsed.value === undefined) {
    return {}
  }
  const result: ThinkingLevelMap = {}
  for (const [key, value] of Object.entries(parsed.value)) {
    if (!isThinkingKey(key)) {
      return { error: t('error.thinkingKey', { field: label, key }) }
    }
    if (value !== null && typeof value !== 'string') {
      return { error: t('error.thinkingValue', { field: label, key }) }
    }
    result[key] = value
  }
  return { value: result }
}

const jsonRecordForInput = (text: string, label: string): Record<string, unknown> | undefined => {
  const trimmed = text.trim()
  if (trimmed === '') {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed) as unknown
  } catch (error) {
    throw new Error(`${label} JSON: ${messageOf(error)}`)
  }
  if (!isRecord(parsed)) {
    throw new Error(`${label} JSON must be an object`)
  }
  return parsed
}

const thinkingMapForInput = (text: string): ThinkingLevelMap | undefined => {
  const record = jsonRecordForInput(text, 'thinkingLevelMap')
  if (record === undefined) {
    return undefined
  }
  const result: ThinkingLevelMap = {}
  for (const [key, value] of Object.entries(record)) {
    if (!isThinkingKey(key) || (value !== null && typeof value !== 'string')) {
      throw new Error(`Invalid thinkingLevelMap entry ${key}`)
    }
    result[key] = value
  }
  return result
}

const modelInputOf = (model: ModelDraft): ModelConfigInput => {
  const input: ModelConfigInput = { id: model.id.trim() }
  const name = model.name.trim()
  if (name !== '') {
    input.name = name
  }
  if (model.contextWindow !== undefined) {
    input.contextWindow = model.contextWindow
  }
  if (model.maxTokens !== undefined) {
    input.maxTokens = model.maxTokens
  }
  if (model.input.length > 0) {
    input.input = [...model.input]
  }
  if (model.costEnabled) {
    input.cost = { ...model.cost }
  }
  if (model.reasoning !== null) {
    input.reasoning = model.reasoning
  }
  const thinkingLevelMap = thinkingMapForInput(model.thinkingLevelMapText)
  if (thinkingLevelMap !== undefined) {
    input.thinkingLevelMap = thinkingLevelMap
  }
  const compat = jsonRecordForInput(model.compatText, 'compat')
  if (compat !== undefined) {
    input.compat = compat
  }
  return input
}

const providerBaseInput = (provider: ProviderDraft): AdminProviderInput => {
  const id = provider.id.trim()
  const input: AdminProviderInput = {
    id,
    name: provider.name.trim() === '' ? id : provider.name.trim(),
    api: provider.api.trim(),
    baseUrl: provider.baseUrl.trim(),
    models: provider.models.map(modelInputOf),
    previousId: provider.previousId.trim() === '' ? id : provider.previousId.trim(),
  }
  const compat = jsonRecordForInput(provider.compatText, 'provider compat')
  if (compat !== undefined) {
    input.compat = compat
  }
  const apiKey = normalizeSecretInput(provider.apiKeyInput)
  if (apiKey !== undefined) {
    input.apiKey = apiKey
  }
  return input
}

export const providerInputOf = (provider: ProviderDraft): AdminProviderInput =>
  providerBaseInput(provider)

/** 测试连接只带目标模型，避免同供应商里没填完的模型挡住测试。 */
export const providerTestInput = (
  provider: ProviderDraft,
  model: ModelDraft
): AdminProviderInput => {
  const input = providerBaseInput(provider)
  input.models = [modelInputOf(model)]
  return input
}

export const draftToUpdateInput = (draft: AdminConfigDraft): AdminConfigUpdateInput => {
  const auth: AdminAuthInput = { enabled: draft.auth.enabled }
  const authSecret = normalizeSecretInput(draft.auth.passwordInput)
  if (authSecret !== undefined) {
    auth.password = authSecret
  }

  const search: AdminSearchInput = {
    enabled: draft.search.enabled,
    provider: draft.search.provider,
    anthropic: { ...draft.search.anthropic },
  }
  const searchSecret = normalizeSecretInput(draft.search.apiKeyInput)
  if (searchSecret !== undefined) {
    search.apiKey = searchSecret
  }

  const fetchInput: AdminFetchInput = { provider: draft.fetch.provider }
  const fetchSecret = normalizeSecretInput(draft.fetch.apiKeyInput)
  if (fetchSecret !== undefined) {
    fetchInput.apiKey = fetchSecret
  }

  const limits: AdminLimitsInput = {}
  if (draft.limits.maxTokens !== undefined) {
    limits.maxTokens = draft.limits.maxTokens
  }
  if (draft.limits.idleMs !== undefined) {
    limits.idleMs = draft.limits.idleMs
  }
  if (draft.limits.maxSteps !== undefined) {
    limits.maxSteps = draft.limits.maxSteps
  }

  return {
    auth: draft.auth.enabled ? auth : null,
    providers: draft.providers.map(providerInputOf),
    search: draft.search.enabled ? search : null,
    fetch: fetchInput,
    sandbox: { ...draft.sandbox },
    memory: draft.memory.enabled ? { ...draft.memory } : null,
    title: draft.title.enabled ? { ...draft.title } : null,
    limits,
  }
}

const contextLabel = (context: string, field: string): string => `${context} · ${field}`

export const collectDraftErrors = (draft: AdminConfigDraft, t: AdminTranslate): string[] => {
  const errors: string[] = []

  const requireText = (value: string, field: string): void => {
    if (value.trim() === '') {
      errors.push(t('error.required', { field }))
    }
  }
  const requirePositiveInt = (value: number | undefined, field: string): void => {
    if (value === undefined) {
      errors.push(t('error.required', { field }))
      return
    }
    if (!Number.isInteger(value) || value <= 0) {
      errors.push(t('error.positiveInt', { field }))
    }
  }
  const checkPositiveInt = (value: number | undefined, field: string): void => {
    if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
      errors.push(t('error.positiveInt', { field }))
    }
  }
  const checkPositiveNumber = (value: number | undefined, field: string): void => {
    if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
      errors.push(t('error.positiveNumber', { field }))
    }
  }
  const checkNonNegative = (value: number, field: string): void => {
    if (!Number.isFinite(value) || value < 0) {
      errors.push(t('error.nonNegative', { field }))
    }
  }

  const providerIds = new Set<string>()
  draft.providers.forEach((provider, providerIndex) => {
    const id = provider.id.trim()
    const context = id === '' ? `#${providerIndex + 1}` : id
    if (id === '') {
      errors.push(t('error.required', { field: t('providers.id') }))
    } else if (providerIds.has(id)) {
      errors.push(t('error.duplicateProvider', { id }))
    } else {
      providerIds.add(id)
    }
    requireText(provider.api, contextLabel(context, t('providers.api')))
    requireText(provider.baseUrl, contextLabel(context, t('providers.baseUrl')))
    const compat = parseJsonRecordText(
      provider.compatText,
      contextLabel(context, t('providers.compat')),
      t
    )
    if (compat.error !== undefined) {
      errors.push(compat.error)
    }

    const modelIds = new Set<string>()
    provider.models.forEach((model, modelIndex) => {
      const modelId = model.id.trim()
      const modelContext =
        modelId === '' ? `${context} · #${modelIndex + 1}` : `${context} · ${modelId}`
      if (modelId === '') {
        errors.push(
          t('error.required', { field: contextLabel(modelContext, t('providers.modelId')) })
        )
      } else if (modelIds.has(modelId)) {
        errors.push(t('error.duplicateModel', { field: context, id: modelId }))
      } else {
        modelIds.add(modelId)
      }
      checkPositiveInt(
        model.contextWindow,
        contextLabel(modelContext, t('providers.contextWindow'))
      )
      checkPositiveInt(model.maxTokens, contextLabel(modelContext, t('providers.maxTokens')))
      if (model.costEnabled) {
        checkNonNegative(model.cost.input, contextLabel(modelContext, t('providers.costInput')))
        checkNonNegative(model.cost.output, contextLabel(modelContext, t('providers.costOutput')))
        checkNonNegative(
          model.cost.cacheRead,
          contextLabel(modelContext, t('providers.costCacheRead'))
        )
        checkNonNegative(
          model.cost.cacheWrite,
          contextLabel(modelContext, t('providers.costCacheWrite'))
        )
      }
      const thinking = parseThinkingMapText(
        model.thinkingLevelMapText,
        contextLabel(modelContext, t('providers.thinkingMap')),
        t
      )
      if (thinking.error !== undefined) {
        errors.push(thinking.error)
      }
      const modelCompat = parseJsonRecordText(
        model.compatText,
        contextLabel(modelContext, t('providers.compat')),
        t
      )
      if (modelCompat.error !== undefined) {
        errors.push(modelCompat.error)
      }
    })
  })

  if (draft.auth.enabled) {
    const hasSecret = draft.auth.password.configured || providesSecret(draft.auth.passwordInput)
    if (!hasSecret) {
      errors.push(t('error.authPasswordRequired'))
    }
  }

  if (draft.search.enabled) {
    requireText(
      draft.search.anthropic.baseUrl,
      contextLabel(t('features.searchTitle'), t('features.anthropicBaseUrl'))
    )
    requireText(
      draft.search.anthropic.model,
      contextLabel(t('features.searchTitle'), t('features.anthropicModel'))
    )
    requirePositiveInt(
      draft.search.anthropic.maxUses,
      contextLabel(t('features.searchTitle'), t('features.anthropicMaxUses'))
    )
  }

  requireText(draft.sandbox.image, t('sandbox.image'))
  requirePositiveInt(draft.sandbox.pidsLimit, t('sandbox.pidsLimit'))
  requirePositiveInt(draft.sandbox.idleMs, t('sandbox.idleMs'))
  checkPositiveInt(draft.sandbox.memoryMb, t('sandbox.memoryMb'))
  checkPositiveNumber(draft.sandbox.cpus, t('sandbox.cpus'))

  if (draft.memory.enabled) {
    checkPositiveNumber(draft.memory.cooldownHours, t('features.memoryCooldown'))
    requirePositiveInt(draft.memory.batchMinSessions, t('features.memoryBatchMinSessions'))
    requirePositiveInt(draft.memory.batchMinChars, t('features.memoryBatchMinChars'))
    requirePositiveInt(draft.memory.batchMaxSessions, t('features.memoryBatchMaxSessions'))
    requirePositiveInt(draft.memory.batchMaxChars, t('features.memoryBatchMaxChars'))
    checkPositiveNumber(draft.memory.maxIntervalDays, t('features.memoryMaxInterval'))
    if (draft.memory.model === '') {
      errors.push(t('error.memoryModelRequired'))
    }
  }
  if (draft.title.enabled && draft.title.model === '') {
    errors.push(t('error.titleModelRequired'))
  }

  checkPositiveInt(draft.limits.maxTokens, t('features.limitsMaxTokens'))
  checkPositiveInt(draft.limits.idleMs, t('features.limitsIdleMs'))
  checkPositiveInt(draft.limits.maxSteps, t('features.limitsMaxSteps'))

  return errors
}

export const providerDisplayName = (provider: ProviderDraft, index: number): string =>
  provider.name.trim() !== ''
    ? provider.name.trim()
    : provider.id.trim() !== ''
      ? provider.id.trim()
      : `#${index + 1}`

export const resolvedModelName = (
  catalog: CatalogResponse,
  provider: ProviderDraft,
  model: ModelDraft
): string => {
  const name = model.name.trim()
  if (name !== '') {
    return name
  }
  const providerId = provider.id.trim()
  const modelId = model.id.trim()
  if (providerId !== '' && modelId !== '') {
    const builtin = catalog.builtinProviders
      .find((item) => item.id === providerId)
      ?.models.find((item) => item.id === modelId)
    if (builtin !== undefined) {
      return builtin.name
    }
  }
  return modelId
}

/** 当前草稿里所有能解析出名字的模型，按供应商和模型顺序，重名只留第一个。 */
export const liveModelOptions = (
  draft: AdminConfigDraft,
  catalog: CatalogResponse
): ResolvedModelOption[] => {
  const options: ResolvedModelOption[] = []
  const seen = new Set<string>()
  draft.providers.forEach((provider, providerIndex) => {
    const providerName = providerDisplayName(provider, providerIndex)
    for (const model of provider.models) {
      const value = resolvedModelName(catalog, provider, model)
      if (value === '' || seen.has(value)) {
        continue
      }
      seen.add(value)
      options.push({
        value,
        label: `${providerName} / ${value}`,
        providerId: provider.id,
        providerName,
        modelId: model.id,
      })
    }
  })
  return options
}

/** 读网页是否真的会自动沿用搜索的 DeepSeek 密钥。 */
export const fetchInheritsSearch = (draft: AdminConfigDraft): boolean => {
  if (draft.fetch.provider !== 'deepseek') {
    return false
  }
  const hasOwnKey = draft.fetch.apiKey.configured || providesSecret(draft.fetch.apiKeyInput)
  if (hasOwnKey) {
    return false
  }
  const searchHasKey =
    draft.search.enabled &&
    (draft.search.apiKey.configured || providesSecret(draft.search.apiKeyInput))
  if (!searchHasKey) {
    return false
  }
  if (draft.search.provider === 'deepseek') {
    return true
  }
  try {
    const host = new URL(draft.search.anthropic.baseUrl).hostname.toLowerCase()
    return host === 'api.deepseek.com' || host.endsWith('.deepseek.com')
  } catch {
    return false
  }
}
