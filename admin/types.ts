/** 和 server/src/admin/* 的 DTO 一一对应的类型，字段名、可选性都保持一致。 */

export type AdminPasswordSource = 'env' | 'file' | 'uninitialized'

export type AdminStatus = {
  setupRequired: boolean
  loggedIn: boolean
  passwordSource: AdminPasswordSource
}

export type SecretSource = 'inline' | 'file' | 'env' | 'none'

export type SecretView = {
  configured: boolean
  source: SecretSource
  /** 只在 inline 时给出，已经掩码 */
  preview?: string
  /** file 的文件路径或 env 的变量名 */
  ref?: string
}

export type SecretInput =
  | { mode: 'keep' }
  | { mode: 'clear' }
  | { mode: 'inline'; value: string }
  | { mode: 'file'; path: string }
  | { mode: 'env'; name: string }

export type ModelCost = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export type ModelInput = 'text' | 'image'

export type ThinkingLevelMap = {
  off?: string | null
  minimal?: string | null
  low?: string | null
  medium?: string | null
  high?: string | null
  xhigh?: string | null
  max?: string | null
}

export type SearchProviderKind = 'deepseek' | 'anthropic'
export type FetchProviderKind = 'deepseek' | 'local'

export type AnthropicSearchConfig = {
  baseUrl: string
  model: string
  maxUses: number
}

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
  envOverrides: {
    listen?: string
    dataDir?: string
    staticDir?: string
    hostDataDir?: string
    sandboxImage?: string
  }
}

export type AdminConfigResponse = {
  config: AdminConfigDto
  resolvedModels: AdminResolvedModelDto[]
  infra: AdminInfraDto
}

/** 保存配置时可以提交的模型字段，和 ProviderConfig 的模型配置同形。 */
export type ModelConfigInput = {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  input?: ModelInput[]
  cost?: ModelCost
  reasoning?: boolean
  thinkingLevelMap?: ThinkingLevelMap
  compat?: Record<string, unknown>
}

export type AdminProviderInput = {
  id: string
  name: string
  api: string
  baseUrl: string
  apiKey?: SecretInput
  compat?: Record<string, unknown>
  models: ModelConfigInput[]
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

export type AdminConfigUpdateInput = {
  auth?: AdminAuthInput | null
  providers: AdminProviderInput[]
  search?: AdminSearchInput | null
  fetch?: AdminFetchInput | null
  sandbox?: AdminSandboxInput
  memory?: AdminMemoryInput | null
  title?: AdminTitleInput | null
  limits?: AdminLimitsInput | null
}

export type CuratedPreset = {
  key: string
  label: string
  id: string
  name: string
  api: string
  baseUrl: string
  recommendedModels: { id: string; name?: string }[]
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
    input: ModelInput[]
  }[]
}

export type CatalogResponse = {
  supportedApis: string[]
  curatedPresets: CuratedPreset[]
  builtinProviders: BuiltinProviderDto[]
}

export type SandboxAvailability =
  | { available: true }
  | { available: false; reason: 'docker' | 'image' }

export type SystemStatusResponse = {
  sandbox: SandboxAvailability
  sandboxImage: string
  search: {
    enabled: boolean
    available: boolean
    provider: SearchProviderKind | null
  }
  fetch: {
    provider: FetchProviderKind
    available: boolean
  }
  title: {
    enabled: boolean
    activeModel: string | null
    configuredModel: string | null
  }
  memory: {
    enabled: boolean
    active: boolean
    configuredModel: string | null
  }
  activeTurns: number
  uptimeSec: number
}

export type DiscoveredModel = { id: string; name?: string }

export type DiscoverResponse = {
  models: DiscoveredModel[]
}

export type TestConnectionResponse =
  | { ok: true; latencyMs: number; replyPreview: string }
  | { ok: false; latencyMs: number; error: string }

export type SandboxPullResponse = {
  ok: boolean
  image: string
  error?: string
  availability: SandboxAvailability
}

/** 下面是从 API DTO 派生出的本地草稿类型，只在本前端里使用。 */

export type ModelDraft = {
  key: string
  id: string
  name: string
  resolvedName: string
  contextWindow?: number
  maxTokens?: number
  input: ModelInput[]
  costEnabled: boolean
  cost: ModelCost
  /** null 表示配置里没写，跟随内置默认值 */
  reasoning: boolean | null
  thinkingLevelMapText: string
  compatText: string
}

export type ProviderDraft = {
  /** 本地稳定键，改名或调序时不丢密钥草稿 */
  key: string
  /** 上一次保存时的 id，用来沿用旧密钥 */
  previousId: string
  id: string
  name: string
  api: string
  baseUrl: string
  apiKey: SecretView
  apiKeyInput?: SecretInput
  compatText: string
  models: ModelDraft[]
}

export type AuthDraft = {
  enabled: boolean
  password: SecretView
  passwordInput?: SecretInput
}

export type SearchDraft = {
  enabled: boolean
  provider: SearchProviderKind
  apiKey: SecretView
  apiKeyInput?: SecretInput
  anthropic: AnthropicSearchConfig
}

export type FetchDraft = {
  provider: FetchProviderKind
  apiKey: SecretView
  inheritedFromSearch: boolean
  apiKeyInput?: SecretInput
}

export type SandboxDraft = AdminSandboxDto

export type MemoryDraft = AdminMemoryDto

export type TitleDraft = AdminTitleDto

export type LimitsDraft = AdminLimitsDto

export type AdminConfigDraft = {
  auth: AuthDraft
  providers: ProviderDraft[]
  search: SearchDraft
  fetch: FetchDraft
  sandbox: SandboxDraft
  memory: MemoryDraft
  title: TitleDraft
  limits: LimitsDraft
}

export type ResolvedModelOption = {
  value: string
  label: string
  providerId: string
  providerName: string
  modelId: string
}

export type AdminSection = 'overview' | 'providers' | 'features' | 'sandbox' | 'security'
