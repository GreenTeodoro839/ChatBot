import { stringify } from 'yaml'
import {
  ConfigError,
  DEFAULT_ANTHROPIC_SEARCH_BASE_URL,
  DEFAULT_ANTHROPIC_SEARCH_MAX_USES,
  DEFAULT_ANTHROPIC_SEARCH_MODEL,
  DEFAULT_MEMORY_BATCH_MAX_CHARS,
  DEFAULT_MEMORY_BATCH_MAX_SESSIONS,
  DEFAULT_MEMORY_BATCH_MIN_CHARS,
  DEFAULT_MEMORY_BATCH_MIN_SESSIONS,
  DEFAULT_MEMORY_COOLDOWN_HOURS,
  DEFAULT_MEMORY_MAX_INTERVAL_DAYS,
  DEFAULT_SANDBOX_IDLE_MS,
  DEFAULT_SANDBOX_PIDS_LIMIT,
  parseConfigObject,
  type AnthropicSearchConfig,
  type Config,
  type FetchProviderKind,
  type ModelConfig,
  type ModelCost,
  type ModelInput,
  type ParseConfigDefaults,
  type ProviderConfig,
  type SearchProviderKind,
  type ThinkingLevelMap,
} from '../config.ts'
import type { RuntimeHolder, RuntimeSnapshot } from '../runtime.ts'
import { isRecord } from '../values.ts'
import {
  applySecretInput,
  secretViewFromRaw,
  type SecretInput,
  type SecretKeys,
  type SecretView,
} from './secrets.ts'

/** 管理后台配置的 DTO：读出来是带掩码的视图，写回去是下一份 YAML 原始对象。 */

export type AdminModelDto = {
  id: string
  name?: string
  resolvedName: string
  contextWindow?: number
  maxTokens?: number
  input?: ModelInput[]
  cost?: ModelCost
  reasoning?: boolean
  thinkingLevelMap?: ThinkingLevelMap
  compat?: Record<string, unknown>
}

export type AdminProviderDto = {
  id: string
  name: string
  api: string
  baseUrl: string
  apiKey: SecretView
  compat?: Record<string, unknown>
  models: AdminModelDto[]
}

export type AdminSearchDto = {
  enabled: boolean
  provider: SearchProviderKind
  apiKey: SecretView
  anthropic: AnthropicSearchConfig
}

export type AdminFetchDto = {
  provider: FetchProviderKind
  apiKey: SecretView
  inheritedFromSearch: boolean
}

export type AdminSandboxDto = {
  image: string
  memoryMb?: number
  cpus?: number
  pidsLimit: number
  idleMs: number
}

export type AdminMemoryDto = {
  enabled: boolean
  model: string
  cooldownHours: number
  batchMinSessions: number
  batchMinChars: number
  batchMaxSessions: number
  batchMaxChars: number
  maxIntervalDays: number
}

export type AdminTitleDto = {
  enabled: boolean
  model: string
}

export type AdminLimitsDto = {
  maxTokens?: number
  idleMs?: number
  maxSteps?: number
}

export type AdminConfigDto = {
  auth: { enabled: boolean; password: SecretView }
  providers: AdminProviderDto[]
  search: AdminSearchDto
  fetch: AdminFetchDto
  sandbox: AdminSandboxDto
  memory: AdminMemoryDto
  title: AdminTitleDto
  limits: AdminLimitsDto
}

export type AdminResolvedModelDto = {
  providerId: string
  providerName: string
  modelId: string
  modelName: string
}

export type AdminInfraDto = {
  configPath: string
  dataDir: string
  hostDataDir: string | null
  staticDir: string | null
  listen: string
  nodeVersion: string
  envOverrides: RuntimeHolder['envOverrides']
}

export type AdminConfigResponse = {
  config: AdminConfigDto
  resolvedModels: AdminResolvedModelDto[]
  infra: AdminInfraDto
}

/** 保存配置时可以提交的模型字段，和 ProviderConfig 的模型配置同形。 */
export type AdminModelInput = ModelConfig

export type AdminProviderInput = {
  id: string
  name: string
  api: string
  baseUrl: string
  apiKey?: SecretInput
  compat?: Record<string, unknown>
  models: AdminModelInput[]
  /** 改名时指向前一个 id，用来把旧供应商的密钥原样搬过来 */
  previousId?: string
}

export type AdminAuthInput = {
  enabled: boolean
  password?: SecretInput
}

export type AdminSearchInput = {
  enabled: boolean
  provider: SearchProviderKind
  apiKey?: SecretInput
  anthropic: AnthropicSearchConfig
}

export type AdminFetchInput = {
  provider: FetchProviderKind
  apiKey?: SecretInput
}

export type AdminSandboxInput = AdminSandboxDto

export type AdminMemoryInput = AdminMemoryDto

export type AdminTitleInput = AdminTitleDto

export type AdminLimitsInput = AdminLimitsDto

export type AdminConfigInput = {
  auth?: AdminAuthInput | null
  providers: AdminProviderInput[]
  search?: AdminSearchInput | null
  fetch?: AdminFetchInput | null
  sandbox?: AdminSandboxInput
  memory?: AdminMemoryInput | null
  title?: AdminTitleInput | null
  limits?: AdminLimitsInput | null
}

export type StartupParseDefaults = ParseConfigDefaults

const PROVIDER_KEY_KEYS: SecretKeys = {
  inline: 'apiKey',
  file: 'apiKeyFile',
  env: 'apiKeyEnv',
}
const AUTH_KEY_KEYS: SecretKeys = {
  inline: 'password',
  file: 'passwordFile',
  env: 'passwordEnv',
}

const expectRecord = (value: unknown, label: string): Record<string, unknown> => {
  if (!isRecord(value)) {
    throw new ConfigError(`配置项 ${label} 必须是对象`)
  }
  return value
}

const expectString = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || value === '') {
    throw new ConfigError(`配置项 ${label} 必须是非空字符串`)
  }
  return value
}

const optionalString = (value: unknown, label: string): string | undefined =>
  value === undefined ? undefined : expectString(value, label)

const expectBoolean = (value: unknown, label: string): boolean => {
  if (typeof value !== 'boolean') {
    throw new ConfigError(`配置项 ${label} 必须是布尔值`)
  }
  return value
}

const expectPositiveInt = (value: unknown, label: string): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new ConfigError(`配置项 ${label} 必须是正整数`)
  }
  return value
}

const expectNonNegativeNumber = (value: unknown, label: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new ConfigError(`配置项 ${label} 必须是非负数`)
  }
  return value
}

const expectPositiveNumber = (value: unknown, label: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new ConfigError(`配置项 ${label} 必须是正数`)
  }
  return value
}

/** 解析密钥输入；undefined 表示保持原样。 */
export const readSecretInput = (value: unknown, label: string): SecretInput | undefined => {
  if (value === undefined) {
    return undefined
  }
  const record = expectRecord(value, label)
  const mode = record.mode
  if (mode === 'keep' || mode === 'clear') {
    return { mode }
  }
  if (mode === 'inline') {
    return { mode, value: expectString(record.value, `${label}.value`) }
  }
  if (mode === 'file') {
    return { mode, path: expectString(record.path, `${label}.path`) }
  }
  if (mode === 'env') {
    return { mode, name: expectString(record.name, `${label}.name`) }
  }
  throw new ConfigError(`配置项 ${label}.mode 只能是 keep、clear、inline、file 或 env`)
}

const MODEL_INPUT_VALUES = ['text', 'image'] as const
const THINKING_LEVEL_KEYS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

const readInput = (value: unknown, label: string): ModelInput[] => {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ConfigError(`配置项 ${label} 必须是非空数组`)
  }
  return value.map((item, index) => {
    if (typeof item !== 'string' || !(MODEL_INPUT_VALUES as readonly string[]).includes(item)) {
      throw new ConfigError(`配置项 ${label}[${index}] 只能是 text 或 image`)
    }
    return item as ModelInput
  })
}

const readCost = (value: unknown, label: string): ModelCost => {
  const record = expectRecord(value, label)
  return {
    input: expectNonNegativeNumber(record.input, `${label}.input`),
    output: expectNonNegativeNumber(record.output, `${label}.output`),
    cacheRead: expectNonNegativeNumber(record.cacheRead, `${label}.cacheRead`),
    cacheWrite: expectNonNegativeNumber(record.cacheWrite, `${label}.cacheWrite`),
  }
}

const readThinkingLevelMap = (value: unknown, label: string): ThinkingLevelMap => {
  const record = expectRecord(value, label)
  const result: ThinkingLevelMap = {}
  for (const [key, item] of Object.entries(record)) {
    if (!(THINKING_LEVEL_KEYS as readonly string[]).includes(key)) {
      throw new ConfigError(`配置项 ${label} 里的档位 ${key} 不认识`)
    }
    if (item !== null && typeof item !== 'string') {
      throw new ConfigError(`配置项 ${label}.${key} 必须是字符串或 null`)
    }
    result[key as keyof ThinkingLevelMap] = item
  }
  return result
}

export const readModelInput = (value: unknown, label: string): AdminModelInput => {
  const record = expectRecord(value, label)
  const result: AdminModelInput = { id: expectString(record.id, `${label}.id`) }
  const name = optionalString(record.name, `${label}.name`)
  if (name !== undefined) {
    result.name = name
  }
  if (record.contextWindow !== undefined) {
    result.contextWindow = expectPositiveInt(record.contextWindow, `${label}.contextWindow`)
  }
  if (record.maxTokens !== undefined) {
    result.maxTokens = expectPositiveInt(record.maxTokens, `${label}.maxTokens`)
  }
  if (record.input !== undefined) {
    result.input = readInput(record.input, `${label}.input`)
  }
  if (record.cost !== undefined) {
    result.cost = readCost(record.cost, `${label}.cost`)
  }
  if (record.reasoning !== undefined) {
    result.reasoning = expectBoolean(record.reasoning, `${label}.reasoning`)
  }
  if (record.thinkingLevelMap !== undefined) {
    result.thinkingLevelMap = readThinkingLevelMap(
      record.thinkingLevelMap,
      `${label}.thinkingLevelMap`
    )
  }
  if (record.compat !== undefined) {
    result.compat = expectRecord(record.compat, `${label}.compat`)
  }
  return result
}

export const readProviderInput = (value: unknown, label: string): AdminProviderInput => {
  const record = expectRecord(value, label)
  const id = expectString(record.id, `${label}.id`)
  const models = record.models
  if (!Array.isArray(models)) {
    throw new ConfigError(`配置项 ${label}.models 必须是数组`)
  }
  const result: AdminProviderInput = {
    id,
    name: optionalString(record.name, `${label}.name`) ?? id,
    api: expectString(record.api, `${label}.api`),
    baseUrl: expectString(record.baseUrl, `${label}.baseUrl`),
    models: models.map((item, index) => readModelInput(item, `${label}.models[${index}]`)),
  }
  const apiKey = readSecretInput(record.apiKey, `${label}.apiKey`)
  if (apiKey !== undefined) {
    result.apiKey = apiKey
  }
  if (record.compat !== undefined) {
    result.compat = expectRecord(record.compat, `${label}.compat`)
  }
  const previousId = optionalString(record.previousId, `${label}.previousId`)
  if (previousId !== undefined) {
    result.previousId = previousId
  }
  return result
}

const readAnthropicSearch = (value: unknown, label: string): AnthropicSearchConfig => {
  if (value === undefined) {
    return {
      baseUrl: DEFAULT_ANTHROPIC_SEARCH_BASE_URL,
      model: DEFAULT_ANTHROPIC_SEARCH_MODEL,
      maxUses: DEFAULT_ANTHROPIC_SEARCH_MAX_USES,
    }
  }
  const record = expectRecord(value, label)
  return {
    baseUrl:
      record.baseUrl === undefined
        ? DEFAULT_ANTHROPIC_SEARCH_BASE_URL
        : expectString(record.baseUrl, `${label}.baseUrl`),
    model:
      record.model === undefined
        ? DEFAULT_ANTHROPIC_SEARCH_MODEL
        : expectString(record.model, `${label}.model`),
    maxUses:
      record.maxUses === undefined
        ? DEFAULT_ANTHROPIC_SEARCH_MAX_USES
        : expectPositiveInt(record.maxUses, `${label}.maxUses`),
  }
}

const providerKind = <T extends string>(
  value: unknown,
  label: string,
  allowed: readonly T[]
): T => {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new ConfigError(`配置项 ${label} 只能是 ${allowed.join(' 或 ')}`)
  }
  return value as T
}

const readSandbox = (value: unknown, label: string): AdminSandboxInput => {
  const record = expectRecord(value, label)
  const result: AdminSandboxInput = {
    image: expectString(record.image, `${label}.image`),
    pidsLimit:
      record.pidsLimit === undefined
        ? DEFAULT_SANDBOX_PIDS_LIMIT
        : expectPositiveInt(record.pidsLimit, `${label}.pidsLimit`),
    idleMs:
      record.idleMs === undefined
        ? DEFAULT_SANDBOX_IDLE_MS
        : expectPositiveInt(record.idleMs, `${label}.idleMs`),
  }
  if (record.memoryMb !== undefined) {
    result.memoryMb = expectPositiveInt(record.memoryMb, `${label}.memoryMb`)
  }
  if (record.cpus !== undefined) {
    result.cpus = expectPositiveNumber(record.cpus, `${label}.cpus`)
  }
  return result
}

const readMemory = (value: unknown, label: string): AdminMemoryInput => {
  const record = expectRecord(value, label)
  const enabled = expectBoolean(record.enabled, `${label}.enabled`)
  return {
    enabled,
    model: enabled
      ? expectString(record.model, `${label}.model`)
      : typeof record.model === 'string'
        ? record.model
        : '',
    cooldownHours:
      record.cooldownHours === undefined
        ? DEFAULT_MEMORY_COOLDOWN_HOURS
        : expectPositiveNumber(record.cooldownHours, `${label}.cooldownHours`),
    batchMinSessions:
      record.batchMinSessions === undefined
        ? DEFAULT_MEMORY_BATCH_MIN_SESSIONS
        : expectPositiveInt(record.batchMinSessions, `${label}.batchMinSessions`),
    batchMinChars:
      record.batchMinChars === undefined
        ? DEFAULT_MEMORY_BATCH_MIN_CHARS
        : expectPositiveInt(record.batchMinChars, `${label}.batchMinChars`),
    batchMaxSessions:
      record.batchMaxSessions === undefined
        ? DEFAULT_MEMORY_BATCH_MAX_SESSIONS
        : expectPositiveInt(record.batchMaxSessions, `${label}.batchMaxSessions`),
    batchMaxChars:
      record.batchMaxChars === undefined
        ? DEFAULT_MEMORY_BATCH_MAX_CHARS
        : expectPositiveInt(record.batchMaxChars, `${label}.batchMaxChars`),
    maxIntervalDays:
      record.maxIntervalDays === undefined
        ? DEFAULT_MEMORY_MAX_INTERVAL_DAYS
        : expectPositiveNumber(record.maxIntervalDays, `${label}.maxIntervalDays`),
  }
}

const readTitle = (value: unknown, label: string): AdminTitleInput => {
  const record = expectRecord(value, label)
  const enabled = expectBoolean(record.enabled, `${label}.enabled`)
  return {
    enabled,
    model: enabled
      ? expectString(record.model, `${label}.model`)
      : typeof record.model === 'string'
        ? record.model
        : '',
  }
}

const readLimits = (value: unknown, label: string): AdminLimitsInput => {
  const record = expectRecord(value, label)
  const result: AdminLimitsInput = {}
  if (record.maxTokens !== undefined) {
    result.maxTokens = expectPositiveInt(record.maxTokens, `${label}.maxTokens`)
  }
  if (record.idleMs !== undefined) {
    result.idleMs = expectPositiveInt(record.idleMs, `${label}.idleMs`)
  }
  if (record.maxSteps !== undefined) {
    result.maxSteps = expectPositiveInt(record.maxSteps, `${label}.maxSteps`)
  }
  return result
}

export const readAdminConfigInput = (body: unknown): AdminConfigInput => {
  const record = expectRecord(body, '请求体')
  if (!Array.isArray(record.providers)) {
    throw new ConfigError('配置项 providers 必须是数组')
  }
  const result: AdminConfigInput = {
    providers: record.providers.map((item, index) =>
      readProviderInput(item, `providers[${index}]`)
    ),
  }
  if (record.auth !== undefined) {
    if (record.auth === null) {
      result.auth = null
    } else {
      const auth = expectRecord(record.auth, 'auth')
      result.auth = {
        enabled: expectBoolean(auth.enabled, 'auth.enabled'),
        password: readSecretInput(auth.password, 'auth.password'),
      }
    }
  }
  if (record.search !== undefined) {
    if (record.search === null) {
      result.search = null
    } else {
      const search = expectRecord(record.search, 'search')
      result.search = {
        enabled: expectBoolean(search.enabled, 'search.enabled'),
        provider: providerKind(search.provider, 'search.provider', [
          'deepseek',
          'anthropic',
        ] as const),
        apiKey: readSecretInput(search.apiKey, 'search.apiKey'),
        anthropic: readAnthropicSearch(search.anthropic, 'search.anthropic'),
      }
    }
  }
  if (record.fetch !== undefined) {
    if (record.fetch === null) {
      result.fetch = null
    } else {
      const fetch = expectRecord(record.fetch, 'fetch')
      result.fetch = {
        provider: providerKind(fetch.provider, 'fetch.provider', ['deepseek', 'local'] as const),
        apiKey: readSecretInput(fetch.apiKey, 'fetch.apiKey'),
      }
    }
  }
  if (record.sandbox !== undefined) {
    result.sandbox = readSandbox(record.sandbox, 'sandbox')
  }
  if (record.memory !== undefined) {
    result.memory = record.memory === null ? null : readMemory(record.memory, 'memory')
  }
  if (record.title !== undefined) {
    result.title = record.title === null ? null : readTitle(record.title, 'title')
  }
  if (record.limits !== undefined) {
    result.limits = record.limits === null ? null : readLimits(record.limits, 'limits')
  }
  return result
}

const rawRecordOf = (value: unknown): Record<string, unknown> | undefined =>
  isRecord(value) ? value : undefined

const rawProviderOf = (
  rawDoc: Record<string, unknown>,
  id: string
): Record<string, unknown> | undefined => {
  const providers = rawDoc.providers
  if (!Array.isArray(providers)) {
    return undefined
  }
  return providers.map(rawRecordOf).find((item) => item?.id === id)
}

const rawProvidersOf = (rawDoc: Record<string, unknown>): Record<string, unknown>[] => {
  const providers = rawDoc.providers
  return Array.isArray(providers)
    ? providers
        .map(rawRecordOf)
        .filter((item): item is Record<string, unknown> => item !== undefined)
    : []
}

const modelFromConfig = (
  model: Config['providers'][number]['models'][number],
  resolvedName: string
): AdminModelDto => ({
  id: model.id,
  ...(model.name === undefined ? {} : { name: model.name }),
  resolvedName,
  ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
  ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
  ...(model.input === undefined ? {} : { input: model.input }),
  ...(model.cost === undefined ? {} : { cost: model.cost }),
  ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
  ...(model.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: model.thinkingLevelMap }),
  ...(model.compat === undefined ? {} : { compat: model.compat }),
})

const buildConfigDto = (snap: RuntimeSnapshot): AdminConfigDto => {
  const rawDoc = snap.rawDoc
  const rawAuth = rawRecordOf(rawDoc.auth)
  const rawSearch = rawRecordOf(rawDoc.search)
  const rawFetch = rawRecordOf(rawDoc.fetch)

  const providers: AdminProviderDto[] = snap.config.providers.map((provider) => {
    const rawProvider = rawProviderOf(rawDoc, provider.id)
    const resolvedProvider = snap.registry.providers.find((item) => item.id === provider.id)
    return {
      id: provider.id,
      name: provider.name,
      api: provider.api,
      baseUrl: provider.baseUrl,
      apiKey: secretViewFromRaw(rawProvider, provider.apiKey, PROVIDER_KEY_KEYS),
      ...(provider.compat === undefined ? {} : { compat: provider.compat }),
      models: provider.models.map((model) => {
        const resolved = resolvedProvider?.models.find((item) => item.id === model.id)
        return modelFromConfig(model, resolved?.name ?? model.name ?? model.id)
      }),
    }
  })

  const fetchInherited =
    snap.config.fetch.provider === 'deepseek' &&
    (!rawFetch ||
      (rawFetch.apiKey === undefined &&
        rawFetch.apiKeyFile === undefined &&
        rawFetch.apiKeyEnv === undefined)) &&
    snap.config.fetch.apiKey !== undefined

  return {
    auth: {
      enabled: snap.config.auth !== null,
      password: secretViewFromRaw(rawAuth, snap.config.auth?.password, AUTH_KEY_KEYS),
    },
    providers,
    search: {
      enabled: snap.config.search !== null,
      provider: snap.config.search?.provider ?? 'deepseek',
      apiKey: secretViewFromRaw(rawSearch, snap.config.search?.apiKey, PROVIDER_KEY_KEYS),
      anthropic: snap.config.search?.anthropic ?? {
        baseUrl: DEFAULT_ANTHROPIC_SEARCH_BASE_URL,
        model: DEFAULT_ANTHROPIC_SEARCH_MODEL,
        maxUses: DEFAULT_ANTHROPIC_SEARCH_MAX_USES,
      },
    },
    fetch: {
      provider: snap.config.fetch.provider,
      apiKey: secretViewFromRaw(rawFetch, snap.config.fetch.apiKey, PROVIDER_KEY_KEYS),
      inheritedFromSearch: fetchInherited,
    },
    sandbox: {
      image: snap.config.sandbox.image,
      ...(snap.config.sandbox.memoryMb === undefined
        ? {}
        : { memoryMb: snap.config.sandbox.memoryMb }),
      ...(snap.config.sandbox.cpus === undefined ? {} : { cpus: snap.config.sandbox.cpus }),
      pidsLimit: snap.config.sandbox.pidsLimit,
      idleMs: snap.config.sandbox.idleMs,
    },
    memory: {
      enabled: snap.config.memory !== null && snap.config.memory !== undefined,
      model: snap.config.memory?.model ?? '',
      cooldownHours: snap.config.memory?.cooldownHours ?? DEFAULT_MEMORY_COOLDOWN_HOURS,
      batchMinSessions: snap.config.memory?.batchMinSessions ?? DEFAULT_MEMORY_BATCH_MIN_SESSIONS,
      batchMinChars: snap.config.memory?.batchMinChars ?? DEFAULT_MEMORY_BATCH_MIN_CHARS,
      batchMaxSessions: snap.config.memory?.batchMaxSessions ?? DEFAULT_MEMORY_BATCH_MAX_SESSIONS,
      batchMaxChars: snap.config.memory?.batchMaxChars ?? DEFAULT_MEMORY_BATCH_MAX_CHARS,
      maxIntervalDays: snap.config.memory?.maxIntervalDays ?? DEFAULT_MEMORY_MAX_INTERVAL_DAYS,
    },
    title: {
      enabled: snap.config.title !== null && snap.config.title !== undefined,
      model: snap.config.title?.model ?? '',
    },
    limits: { ...snap.config.limits },
  }
}

export const buildAdminConfigResponse = (runtime: RuntimeHolder): AdminConfigResponse => {
  const snap = runtime.current()
  return {
    config: buildConfigDto(snap),
    resolvedModels: snap.registry.providers.flatMap((provider) =>
      provider.models.map((model) => ({
        providerId: provider.id,
        providerName: provider.name,
        modelId: model.id,
        modelName: model.name,
      }))
    ),
    infra: {
      configPath: runtime.configPath,
      dataDir: snap.config.dataDir,
      hostDataDir: runtime.hostDataDir,
      staticDir: snap.config.staticDir,
      listen: `${snap.config.listen.host}:${snap.config.listen.port}`,
      nodeVersion: process.version,
      envOverrides: runtime.envOverrides,
    },
  }
}

const copyRawSection = (
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  key: string
): void => {
  if (source[key] !== undefined) {
    target[key] = source[key]
  }
}

const modelToRaw = (model: AdminModelInput): Record<string, unknown> => ({
  id: model.id,
  ...(model.name === undefined ? {} : { name: model.name }),
  ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
  ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
  ...(model.input === undefined ? {} : { input: model.input }),
  ...(model.cost === undefined ? {} : { cost: model.cost }),
  ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
  ...(model.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: model.thinkingLevelMap }),
  ...(model.compat === undefined ? {} : { compat: model.compat }),
})

const providerToRaw = (
  input: AdminProviderInput,
  previousRaw: Record<string, unknown> | undefined
): Record<string, unknown> => {
  const raw: Record<string, unknown> = {
    id: input.id,
    ...(input.name === '' || input.name === input.id ? {} : { name: input.name }),
    api: input.api,
    baseUrl: input.baseUrl,
  }
  if (input.compat !== undefined) {
    raw.compat = input.compat
  }
  applySecretInput(raw, input.apiKey, previousRaw, PROVIDER_KEY_KEYS)
  raw.models = input.models.map(modelToRaw)
  return raw
}

const inputToProviderConfig = (
  input: AdminProviderInput,
  apiKey: string | undefined
): ProviderConfig => ({
  id: input.id,
  name: input.name || input.id,
  api: input.api,
  baseUrl: input.baseUrl,
  ...(apiKey === undefined || apiKey === '' ? {} : { apiKey }),
  ...(input.compat === undefined ? {} : { compat: input.compat }),
  models: input.models,
})

const buildNextRawDoc = (
  input: AdminConfigInput,
  previousRawDoc: Record<string, unknown>
): Record<string, unknown> => {
  const next: Record<string, unknown> = {}
  // listen、dataDir、staticDir 只在原文件里本来就写了的才保留；
  // 零文件启动时继续靠环境变量和默认值，保存出来的 YAML 保持可移植。
  for (const key of ['listen', 'dataDir', 'staticDir']) {
    copyRawSection(next, previousRawDoc, key)
  }

  if (input.auth === undefined) {
    copyRawSection(next, previousRawDoc, 'auth')
  } else if (input.auth !== null && input.auth.enabled) {
    const raw: Record<string, unknown> = {}
    applySecretInput(raw, input.auth.password, rawRecordOf(previousRawDoc.auth), AUTH_KEY_KEYS)
    const hasSecret =
      AUTH_KEY_KEYS.inline in raw || AUTH_KEY_KEYS.file in raw || AUTH_KEY_KEYS.env in raw
    if (!hasSecret) {
      throw new ConfigError('启用登录口令时必须填写口令')
    }
    next.auth = raw
  }

  const previousProviders = rawProvidersOf(previousRawDoc)
  next.providers = input.providers.map((provider) => {
    const wanted = provider.previousId ?? provider.id
    const previous =
      previousProviders.find((item) => item.id === wanted) ??
      previousProviders.find((item) => item.id === provider.id)
    return providerToRaw(provider, previous)
  })

  if (input.search === undefined) {
    copyRawSection(next, previousRawDoc, 'search')
  } else if (input.search !== null && input.search.enabled) {
    const raw: Record<string, unknown> = { provider: input.search.provider }
    applySecretInput(
      raw,
      input.search.apiKey,
      rawRecordOf(previousRawDoc.search),
      PROVIDER_KEY_KEYS
    )
    if (input.search.provider === 'anthropic') {
      raw.anthropic = { ...input.search.anthropic }
    }
    next.search = raw
  }

  if (input.fetch === undefined) {
    copyRawSection(next, previousRawDoc, 'fetch')
  } else if (input.fetch !== null) {
    const raw: Record<string, unknown> = { provider: input.fetch.provider }
    applySecretInput(raw, input.fetch.apiKey, rawRecordOf(previousRawDoc.fetch), PROVIDER_KEY_KEYS)
    // 默认的 DeepSeek 读网页没有显式密钥时不写这一节：写了会让 parseConfigObject 要求密钥，
    // 而省略后搜索密钥仍会按既有规则自动沿用。
    const hasKey =
      PROVIDER_KEY_KEYS.inline in raw ||
      PROVIDER_KEY_KEYS.file in raw ||
      PROVIDER_KEY_KEYS.env in raw
    if (input.fetch.provider === 'local' || hasKey) {
      next.fetch = raw
    }
  }

  if (input.sandbox === undefined) {
    copyRawSection(next, previousRawDoc, 'sandbox')
  } else {
    next.sandbox = {
      image: input.sandbox.image,
      ...(input.sandbox.memoryMb === undefined ? {} : { memoryMb: input.sandbox.memoryMb }),
      ...(input.sandbox.cpus === undefined ? {} : { cpus: input.sandbox.cpus }),
      pidsLimit: input.sandbox.pidsLimit,
      idleMs: input.sandbox.idleMs,
    }
  }

  if (input.memory === undefined) {
    copyRawSection(next, previousRawDoc, 'memory')
  } else if (input.memory !== null && input.memory.enabled) {
    next.memory = {
      model: input.memory.model,
      cooldownHours: input.memory.cooldownHours,
      batchMinSessions: input.memory.batchMinSessions,
      batchMinChars: input.memory.batchMinChars,
      batchMaxSessions: input.memory.batchMaxSessions,
      batchMaxChars: input.memory.batchMaxChars,
      maxIntervalDays: input.memory.maxIntervalDays,
    }
  }

  if (input.title === undefined) {
    copyRawSection(next, previousRawDoc, 'title')
  } else if (input.title !== null && input.title.enabled) {
    next.title = { model: input.title.model }
  }

  if (input.limits === undefined) {
    copyRawSection(next, previousRawDoc, 'limits')
  } else if (input.limits !== null) {
    const limits: Record<string, unknown> = {}
    if (input.limits.maxTokens !== undefined) {
      limits.maxTokens = input.limits.maxTokens
    }
    if (input.limits.idleMs !== undefined) {
      limits.idleMs = input.limits.idleMs
    }
    if (input.limits.maxSteps !== undefined) {
      limits.maxSteps = input.limits.maxSteps
    }
    if (Object.keys(limits).length > 0) {
      next.limits = limits
    }
  }

  return next
}

export const applyAdminConfigUpdate = async (
  body: unknown,
  runtime: RuntimeHolder,
  env: NodeJS.ProcessEnv,
  startupDefaults: StartupParseDefaults
): Promise<AdminConfigResponse> => {
  const input = readAdminConfigInput(body)
  const snap = runtime.current()
  const nextRawDoc = buildNextRawDoc(input, snap.rawDoc)
  const nextConfig = await parseConfigObject(nextRawDoc, runtime.configPath, env, startupDefaults)
  const serialized = stringify(nextRawDoc, { lineWidth: 0 })
  await runtime.reload(nextConfig, nextRawDoc, serialized)
  return buildAdminConfigResponse(runtime)
}

/** 测试连接时从 DTO 造一份最小的供应商配置。 */
export const providerConfigFromInput = (
  input: AdminProviderInput,
  apiKey: string | undefined
): ProviderConfig => inputToProviderConfig(input, apiKey)
