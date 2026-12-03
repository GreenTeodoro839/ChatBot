import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { parse } from 'yaml'
import { isRecord } from './values.ts'

/** 配置文件的读取和校验。配置只描述，不碰 pi-ai。 */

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

export type ModelConfig = {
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

export type ProviderConfig = {
  id: string
  name: string
  api: string
  baseUrl: string
  /** 密钥：直接写的 apiKey，或从 apiKeyFile、apiKeyEnv 读到的；没配时为 undefined */
  apiKey?: string
  compat?: Record<string, unknown>
  models: ModelConfig[]
}

export type AuthConfig = {
  password: string
}

/** 搜索后端：DeepSeek 的 /v1/tools/search，或者 Anthropic 兼容 Messages 接口里的服务端搜索。 */
export type SearchProviderKind = 'deepseek' | 'anthropic'

/** 读网页后端：DeepSeek 的 /v1/tools/fetch，或者后端自己抓取。 */
export type FetchProviderKind = 'deepseek' | 'local'

export type AnthropicSearchConfig = {
  /** 代码在后面拼 /messages */
  baseUrl: string
  model: string
  /** 一次搜索最多让模型搜几次 */
  maxUses: number
}

/** 联网搜索。没有这一节或没读到搜索密钥时，联网不可用。 */
export type SearchConfig = {
  provider: SearchProviderKind
  /** 搜索密钥，写法与供应商的密钥一致；没配时为 undefined */
  apiKey?: string
  anthropic: AnthropicSearchConfig
}

/** 读网页。整节可以不写，默认沿用 DeepSeek 的 /v1/tools/fetch。 */
export type FetchConfig = {
  provider: FetchProviderKind
  /** 密钥，写法与供应商的密钥一致；provider 为 deepseek 时没配则沿用 search 的密钥 */
  apiKey?: string
}

export const DEFAULT_ANTHROPIC_SEARCH_BASE_URL = 'https://api.deepseek.com/anthropic/v1'
export const DEFAULT_ANTHROPIC_SEARCH_MODEL = 'deepseek-v4-flash'
export const DEFAULT_ANTHROPIC_SEARCH_MAX_USES = 1

export type LimitsConfig = {
  maxTokens?: number
  idleMs?: number
  /** 单轮最多调用多少次模型，不写时用 32 */
  maxSteps?: number
}

/** 沙箱容器。整节可以不写，用下面的默认值。 */
export type SandboxConfig = {
  /** 沙箱镜像，先用 pnpm sandbox:pull 拉取，或者用 pnpm sandbox:build 本地构建 */
  image: string
  /** 内存上限（MB），不写时不限 */
  memoryMb?: number
  /** CPU 上限，不写时不限 */
  cpus?: number
  /** 进程数上限 */
  pidsLimit: number
  /** 这么久没用就停掉容器，单位毫秒 */
  idleMs: number
}

export const DEFAULT_SANDBOX_IMAGE = 'chatbot-sandbox:local'
export const DEFAULT_SANDBOX_PIDS_LIMIT = 1024
export const DEFAULT_SANDBOX_IDLE_MS = 30 * 60_000

/**
 * 自动记忆蒸馏。整节可以不写；不写时自动蒸馏关闭，只保留 M5 手动记忆和本地检索。
 * 见 doc/plan/25-auto-memory.md 的「配置」。
 */
export type MemoryConfig = {
  /** providers 里已配好的模型名，低频调用，建议选推理与抽象强的模型 */
  model: string
  cooldownHours: number
  batchMinSessions: number
  batchMinChars: number
  batchMaxSessions: number
  batchMaxChars: number
  maxIntervalDays: number
}

/** 自动会话标题。不写这一节时只用首条提问的第一行作临时标题。 */
export type TitleConfig = {
  /** providers 里已配好的模型名，低频调用，建议选便宜、快的模型 */
  model: string
}

export const DEFAULT_MEMORY_COOLDOWN_HOURS = 24
export const DEFAULT_MEMORY_BATCH_MIN_SESSIONS = 8
export const DEFAULT_MEMORY_BATCH_MIN_CHARS = 6000
export const DEFAULT_MEMORY_BATCH_MAX_SESSIONS = 12
export const DEFAULT_MEMORY_BATCH_MAX_CHARS = 12000
export const DEFAULT_MEMORY_MAX_INTERVAL_DAYS = 7

export type Config = {
  /** 配置文件自身的绝对路径 */
  path: string
  listen: { host: string; port: number }
  dataDir: string
  /** 前端构建产物目录；没配或不存在时为 null */
  staticDir: string | null
  /** null 表示不需要登录 */
  auth: AuthConfig | null
  providers: ProviderConfig[]
  /** null 表示没有配置联网搜索 */
  search: SearchConfig | null
  fetch: FetchConfig
  sandbox: SandboxConfig
  limits: LimitsConfig
  /** 自动记忆；不配置时为 null（手写的 Config 字面量可以省略这个字段） */
  memory?: MemoryConfig | null
  /** 自动会话标题；不配置时为 null（手写的 Config 字面量可以省略这个字段） */
  title?: TitleConfig | null
}

export class ConfigError extends Error {
  override name = 'ConfigError'
}

/** 配置文件不存在，由调用方打印复制模板的提示。 */
export class ConfigMissingError extends ConfigError {
  override name = 'ConfigMissingError'
}

export const DEFAULT_CONFIG_PATH = path.resolve(import.meta.dirname, '../config.local.yaml')

/** 没有配置文件和环境变量时用的启动默认值，见 doc 里的部署说明。 */
export const DEFAULT_LISTEN = { host: '127.0.0.1', port: 8790 }
/** server/data，和 server/config.local.yaml 里 ./data 的默认位置一致 */
export const DEFAULT_DATA_DIR = path.resolve(import.meta.dirname, '../data')
/** 仓库根目录的 dist */
export const DEFAULT_STATIC_DIR = path.resolve(import.meta.dirname, '../../dist')

/** 命令行 `--config <路径>` 优先，其次环境变量 CHATBOT_CONFIG，最后是 server/config.local.yaml。 */
export const resolveConfigPath = (args: string[], env: NodeJS.ProcessEnv): string => {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--config') {
      const value = args[index + 1]
      if (!value) {
        throw new ConfigError('--config 后面要跟配置文件路径')
      }
      return path.resolve(value)
    }
    if (arg.startsWith('--config=')) {
      const value = arg.slice('--config='.length)
      if (!value) {
        throw new ConfigError('--config 后面要跟配置文件路径')
      }
      return path.resolve(value)
    }
  }
  const fromEnv = env.CHATBOT_CONFIG
  if (fromEnv) {
    return path.resolve(fromEnv)
  }
  return DEFAULT_CONFIG_PATH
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

const expectPositiveInt = (value: unknown, label: string): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new ConfigError(`配置项 ${label} 必须是正整数`)
  }
  return value
}

const expectNumber = (value: unknown, label: string): number => {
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

const resolvePath = (configDir: string, value: unknown, label: string): string =>
  path.resolve(configDir, expectString(value, label))

const readTextFile = async (file: string, label: string): Promise<string> => {
  try {
    return await readFile(file, 'utf8')
  } catch {
    throw new ConfigError(`无法读取 ${label} 指向的文件 ${file}`)
  }
}

/** 「主机:端口」形式的监听地址；0 表示由系统分配端口，测试里会用到。 */
export const parseListen = (value: unknown): { host: string; port: number } => {
  const text = expectString(value, 'listen')
  const index = text.lastIndexOf(':')
  if (index <= 0 || index === text.length - 1) {
    throw new ConfigError('配置项 listen 必须是「主机:端口」形式的字符串，例如 127.0.0.1:8790')
  }
  let host = text.slice(0, index)
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1)
  }
  const portText = text.slice(index + 1)
  if (!/^\d+$/.test(portText)) {
    throw new ConfigError(`配置项 listen 的端口 ${portText} 不是数字`)
  }
  const port = Number(portText)
  // 0 表示由系统分配端口，测试里会用到
  if (port < 0 || port > 65535) {
    throw new ConfigError(`配置项 listen 的端口 ${port} 超出范围`)
  }
  return { host, port }
}

const parseAuth = async (
  value: unknown,
  configDir: string,
  env: NodeJS.ProcessEnv
): Promise<AuthConfig | null> => {
  if (value === undefined || value === null) {
    return null
  }
  const auth = expectRecord(value, 'auth')
  const ways = (['password', 'passwordFile', 'passwordEnv'] as const).filter(
    (key) => auth[key] !== undefined
  )
  if (ways.length === 0) {
    return null
  }
  if (ways.length > 1) {
    throw new ConfigError('配置项 auth 的 password、passwordFile、passwordEnv 只能写一个')
  }
  if (auth.password !== undefined) {
    return { password: expectString(auth.password, 'auth.password') }
  }
  if (auth.passwordFile !== undefined) {
    const file = resolvePath(configDir, auth.passwordFile, 'auth.passwordFile')
    const text = (await readTextFile(file, 'auth.passwordFile')).trim()
    if (!text) {
      throw new ConfigError(`口令文件 ${file} 是空的`)
    }
    return { password: text }
  }
  const name = expectString(auth.passwordEnv, 'auth.passwordEnv')
  const text = env[name]?.trim()
  if (!text) {
    throw new ConfigError(`配置项 auth.passwordEnv 指向的环境变量 ${name} 没有设置`)
  }
  return { password: text }
}

/** 供应商、搜索和读网页共用的密钥读取：apiKey、apiKeyFile、apiKeyEnv 三选一。 */
const parseApiKey = async (
  record: Record<string, unknown>,
  label: string,
  configDir: string,
  env: NodeJS.ProcessEnv
): Promise<string | undefined> => {
  const ways = (['apiKey', 'apiKeyFile', 'apiKeyEnv'] as const).filter(
    (key) => record[key] !== undefined
  )
  if (ways.length > 1) {
    throw new ConfigError(`配置项 ${label} 的 apiKey、apiKeyFile、apiKeyEnv 只能写一个`)
  }
  if (record.apiKey !== undefined) {
    const text = expectString(record.apiKey, `${label}.apiKey`).trim()
    if (!text) {
      throw new ConfigError(`配置项 ${label}.apiKey 必须是非空字符串`)
    }
    return text
  }
  if (record.apiKeyFile !== undefined) {
    const file = resolvePath(configDir, record.apiKeyFile, `${label}.apiKeyFile`)
    return (await readTextFile(file, `${label}.apiKeyFile`)).trim() || undefined
  }
  if (record.apiKeyEnv !== undefined) {
    const name = expectString(record.apiKeyEnv, `${label}.apiKeyEnv`)
    return env[name]?.trim() || undefined
  }
  return undefined
}

/** 枚举配置项：不写时用默认值，写错直接报错。 */
const parseProviderKind = <T extends string>(
  value: unknown,
  label: string,
  allowed: readonly T[],
  fallback: T
): T => {
  if (value === undefined) {
    return fallback
  }
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new ConfigError(`配置项 ${label} 只能是 ${allowed.join(' 或 ')}`)
  }
  return value as T
}

const parseAnthropicSearch = (value: unknown): AnthropicSearchConfig => {
  if (value === undefined || value === null) {
    return {
      baseUrl: DEFAULT_ANTHROPIC_SEARCH_BASE_URL,
      model: DEFAULT_ANTHROPIC_SEARCH_MODEL,
      maxUses: DEFAULT_ANTHROPIC_SEARCH_MAX_USES,
    }
  }
  const anthropic = expectRecord(value, 'search.anthropic')
  return {
    baseUrl:
      anthropic.baseUrl === undefined
        ? DEFAULT_ANTHROPIC_SEARCH_BASE_URL
        : expectString(anthropic.baseUrl, 'search.anthropic.baseUrl'),
    model:
      anthropic.model === undefined
        ? DEFAULT_ANTHROPIC_SEARCH_MODEL
        : expectString(anthropic.model, 'search.anthropic.model'),
    maxUses:
      anthropic.maxUses === undefined
        ? DEFAULT_ANTHROPIC_SEARCH_MAX_USES
        : expectPositiveInt(anthropic.maxUses, 'search.anthropic.maxUses'),
  }
}

/** anthropic 搜索端点如果还是 DeepSeek 的，密钥就是 DeepSeek 的，读网页可以直接沿用。 */
const isDeepSeekEndpoint = (baseUrl: string): boolean => {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return host === 'api.deepseek.com' || host.endsWith('.deepseek.com')
  } catch {
    return false
  }
}

const parseSearch = async (
  value: unknown,
  configDir: string,
  env: NodeJS.ProcessEnv
): Promise<SearchConfig | null> => {
  if (value === undefined || value === null) {
    return null
  }
  const search = expectRecord(value, 'search')
  return {
    provider: parseProviderKind(
      search.provider,
      'search.provider',
      ['deepseek', 'anthropic'] as const,
      'deepseek'
    ),
    apiKey: await parseApiKey(search, 'search', configDir, env),
    anthropic: parseAnthropicSearch(search.anthropic),
  }
}

const parseFetch = async (
  value: unknown,
  configDir: string,
  env: NodeJS.ProcessEnv
): Promise<FetchConfig> => {
  if (value === undefined || value === null) {
    return { provider: 'deepseek' }
  }
  const fetch = expectRecord(value, 'fetch')
  return {
    provider: parseProviderKind(
      fetch.provider,
      'fetch.provider',
      ['deepseek', 'local'] as const,
      'deepseek'
    ),
    apiKey: await parseApiKey(fetch, 'fetch', configDir, env),
  }
}

const defaultSandbox = (image: string = DEFAULT_SANDBOX_IMAGE): SandboxConfig => ({
  image,
  pidsLimit: DEFAULT_SANDBOX_PIDS_LIMIT,
  idleMs: DEFAULT_SANDBOX_IDLE_MS,
})

const parseSandbox = (
  value: unknown,
  defaultImage: string = DEFAULT_SANDBOX_IMAGE
): SandboxConfig => {
  if (value === undefined || value === null) {
    return defaultSandbox(defaultImage)
  }
  const sandbox = expectRecord(value, 'sandbox')
  const result: SandboxConfig = {
    image:
      sandbox.image === undefined ? defaultImage : expectString(sandbox.image, 'sandbox.image'),
    pidsLimit:
      sandbox.pidsLimit === undefined
        ? DEFAULT_SANDBOX_PIDS_LIMIT
        : expectPositiveInt(sandbox.pidsLimit, 'sandbox.pidsLimit'),
    idleMs:
      sandbox.idleMs === undefined
        ? DEFAULT_SANDBOX_IDLE_MS
        : expectPositiveInt(sandbox.idleMs, 'sandbox.idleMs'),
  }
  if (sandbox.memoryMb !== undefined) {
    result.memoryMb = expectPositiveInt(sandbox.memoryMb, 'sandbox.memoryMb')
  }
  if (sandbox.cpus !== undefined) {
    result.cpus = expectPositiveNumber(sandbox.cpus, 'sandbox.cpus')
  }
  return result
}

const parseMemory = (value: unknown): MemoryConfig | null => {
  if (value === undefined || value === null) {
    return null
  }
  const memory = expectRecord(value, 'memory')
  return {
    model: expectString(memory.model, 'memory.model'),
    cooldownHours:
      memory.cooldownHours === undefined
        ? DEFAULT_MEMORY_COOLDOWN_HOURS
        : expectPositiveNumber(memory.cooldownHours, 'memory.cooldownHours'),
    batchMinSessions:
      memory.batchMinSessions === undefined
        ? DEFAULT_MEMORY_BATCH_MIN_SESSIONS
        : expectPositiveInt(memory.batchMinSessions, 'memory.batchMinSessions'),
    batchMinChars:
      memory.batchMinChars === undefined
        ? DEFAULT_MEMORY_BATCH_MIN_CHARS
        : expectPositiveInt(memory.batchMinChars, 'memory.batchMinChars'),
    batchMaxSessions:
      memory.batchMaxSessions === undefined
        ? DEFAULT_MEMORY_BATCH_MAX_SESSIONS
        : expectPositiveInt(memory.batchMaxSessions, 'memory.batchMaxSessions'),
    batchMaxChars:
      memory.batchMaxChars === undefined
        ? DEFAULT_MEMORY_BATCH_MAX_CHARS
        : expectPositiveInt(memory.batchMaxChars, 'memory.batchMaxChars'),
    maxIntervalDays:
      memory.maxIntervalDays === undefined
        ? DEFAULT_MEMORY_MAX_INTERVAL_DAYS
        : expectPositiveNumber(memory.maxIntervalDays, 'memory.maxIntervalDays'),
  }
}

const parseTitle = (value: unknown): TitleConfig | null => {
  if (value === undefined || value === null) {
    return null
  }
  const title = expectRecord(value, 'title')
  return {
    model: expectString(title.model, 'title.model'),
  }
}

const parseCost = (value: unknown, label: string): ModelCost => {
  const cost = expectRecord(value, label)
  return {
    input: expectNumber(cost.input, `${label}.input`),
    output: expectNumber(cost.output, `${label}.output`),
    cacheRead: expectNumber(cost.cacheRead, `${label}.cacheRead`),
    cacheWrite: expectNumber(cost.cacheWrite, `${label}.cacheWrite`),
  }
}

const THINKING_LEVEL_KEYS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

const parseThinkingLevelMap = (value: unknown, label: string): ThinkingLevelMap => {
  const map = expectRecord(value, label)
  const result: ThinkingLevelMap = {}
  for (const key of Object.keys(map)) {
    if (!THINKING_LEVEL_KEYS.includes(key as (typeof THINKING_LEVEL_KEYS)[number])) {
      throw new ConfigError(`配置项 ${label} 里的档位 ${key} 不认识`)
    }
    const entry = map[key]
    if (entry !== null && typeof entry !== 'string') {
      throw new ConfigError(`配置项 ${label}.${key} 必须是字符串或 null`)
    }
    result[key as keyof ThinkingLevelMap] = entry
  }
  return result
}

const parseModel = (value: unknown, label: string): ModelConfig => {
  const model = expectRecord(value, label)
  const result: ModelConfig = { id: expectString(model.id, `${label}.id`) }
  if (model.name !== undefined) {
    result.name = expectString(model.name, `${label}.name`)
  }
  if (model.contextWindow !== undefined) {
    result.contextWindow = expectPositiveInt(model.contextWindow, `${label}.contextWindow`)
  }
  if (model.maxTokens !== undefined) {
    result.maxTokens = expectPositiveInt(model.maxTokens, `${label}.maxTokens`)
  }
  if (model.input !== undefined) {
    if (!Array.isArray(model.input) || model.input.length === 0) {
      throw new ConfigError(`配置项 ${label}.input 必须是非空数组`)
    }
    result.input = model.input.map((item, index) => {
      if (item !== 'text' && item !== 'image') {
        throw new ConfigError(`配置项 ${label}.input[${index}] 只能是 text 或 image`)
      }
      return item
    })
  }
  if (model.cost !== undefined) {
    result.cost = parseCost(model.cost, `${label}.cost`)
  }
  if (model.reasoning !== undefined) {
    if (typeof model.reasoning !== 'boolean') {
      throw new ConfigError(`配置项 ${label}.reasoning 必须是布尔值`)
    }
    result.reasoning = model.reasoning
  }
  if (model.thinkingLevelMap !== undefined) {
    result.thinkingLevelMap = parseThinkingLevelMap(
      model.thinkingLevelMap,
      `${label}.thinkingLevelMap`
    )
  }
  if (model.compat !== undefined) {
    result.compat = expectRecord(model.compat, `${label}.compat`)
  }
  return result
}

const parseProvider = async (
  value: unknown,
  label: string,
  configDir: string,
  env: NodeJS.ProcessEnv
): Promise<ProviderConfig> => {
  const provider = expectRecord(value, label)
  const result: ProviderConfig = {
    id: expectString(provider.id, `${label}.id`),
    name: provider.name === undefined ? '' : expectString(provider.name, `${label}.name`),
    api: expectString(provider.api, `${label}.api`),
    baseUrl: expectString(provider.baseUrl, `${label}.baseUrl`),
    models: [],
  }
  if (!result.name) {
    result.name = result.id
  }
  result.apiKey = await parseApiKey(provider, label, configDir, env)
  if (provider.compat !== undefined) {
    result.compat = expectRecord(provider.compat, `${label}.compat`)
  }
  if (!Array.isArray(provider.models)) {
    throw new ConfigError(`配置项 ${label}.models 必须是数组`)
  }
  const seen = new Set<string>()
  result.models = provider.models.map((item, index) => {
    const model = parseModel(item, `${label}.models[${index}]`)
    if (seen.has(model.id)) {
      throw new ConfigError(`配置项 ${label}.models 里模型 ${model.id} 重复`)
    }
    seen.add(model.id)
    return model
  })
  return result
}

/** 读取配置文件并解析成 YAML 根对象。 */
const readConfigDocument = async (filePath: string): Promise<{ raw: Record<string, unknown> }> => {
  let text: string
  try {
    text = await readFile(filePath, 'utf8')
  } catch {
    throw new ConfigMissingError(`找不到配置文件 ${filePath}`)
  }

  let raw: unknown
  try {
    raw = parse(text)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new ConfigError(`配置文件 ${filePath} 不是合法的 YAML：${reason}`)
  }
  return { raw: expectRecord(raw, '根') }
}

/**
 * 启动时的兜底值。管理后台保存配置时复用同一个解析函数，所以这里可以分别给出
 * listen、dataDir、staticDir 的默认值；envOverrides 是环境变量显式设置的值，
 * 优先级高于 YAML，容器里用环境变量覆盖配置文件时靠它。
 */
export type ParseConfigDefaults = {
  listen?: { host: string; port: number }
  dataDir?: string
  staticDir?: string | null
  defaultSandboxImage?: string
  envOverrides?: {
    listen?: { host: string; port: number }
    dataDir?: string
    staticDir?: string | null
  }
  /** 是否顺便建好 dataDir，默认 true；只校验配置时传 false。 */
  ensureDataDir?: boolean
}

/**
 * 校验并组装 Config，是配置文件、启动兜底值和后台保存共用的唯一实现。
 * raw 是 YAML 解析出的根对象，filePath 决定相对路径的基准目录。
 */
export const parseConfigObject = async (
  raw: unknown,
  filePath: string,
  env: NodeJS.ProcessEnv = process.env,
  defaults: ParseConfigDefaults = {}
): Promise<Config> => {
  const root = expectRecord(raw, '根')
  const configDir = path.dirname(filePath)
  const envOverrides = defaults.envOverrides ?? {}

  const listen =
    envOverrides.listen ??
    (root.listen === undefined
      ? (defaults.listen ?? parseListen(root.listen))
      : parseListen(root.listen))
  const dataDir =
    envOverrides.dataDir ??
    (root.dataDir === undefined
      ? (defaults.dataDir ?? resolvePath(configDir, root.dataDir, 'dataDir'))
      : resolvePath(configDir, root.dataDir, 'dataDir'))
  const staticDir =
    envOverrides.staticDir !== undefined
      ? envOverrides.staticDir
      : root.staticDir === undefined
        ? (defaults.staticDir ?? null)
        : resolvePath(configDir, root.staticDir, 'staticDir')
  const auth = await parseAuth(root.auth, configDir, env)
  const search = await parseSearch(root.search, configDir, env)
  const sandbox = parseSandbox(root.sandbox, defaults.defaultSandboxImage)
  const fetchSectionPresent = root.fetch !== undefined && root.fetch !== null
  let fetch = await parseFetch(root.fetch, configDir, env)
  // 读网页沿用搜索密钥的条件：fetch 自己没写，且搜索用的也是 DeepSeek 的密钥
  // （provider 是 deepseek，或者 anthropic 端点仍指向 DeepSeek）。
  if (fetch.provider === 'deepseek' && fetch.apiKey === undefined) {
    if (
      search !== null &&
      (search.provider === 'deepseek' ||
        (search.provider === 'anthropic' && isDeepSeekEndpoint(search.anthropic.baseUrl)))
    ) {
      fetch = { ...fetch, apiKey: search.apiKey }
    } else if (search !== null || fetchSectionPresent) {
      // 写明了要用 DeepSeek 读网页，却没有任何密钥可用。
      throw new ConfigError(
        '配置项 fetch.provider 为 deepseek，但没有可用的密钥：请在 fetch 下写 apiKey、apiKeyFile 或 apiKeyEnv，或者把搜索改用 DeepSeek 密钥'
      )
    }
  }

  if (!Array.isArray(root.providers)) {
    throw new ConfigError('配置项 providers 必须是数组')
  }
  const providerIds = new Set<string>()
  const providers: ProviderConfig[] = []
  for (let index = 0; index < root.providers.length; index += 1) {
    const provider = await parseProvider(
      root.providers[index],
      `providers[${index}]`,
      configDir,
      env
    )
    if (providerIds.has(provider.id)) {
      throw new ConfigError(`供应商 id ${provider.id} 重复`)
    }
    providerIds.add(provider.id)
    providers.push(provider)
  }

  const limits: LimitsConfig = {}
  if (root.limits !== undefined) {
    const value = expectRecord(root.limits, 'limits')
    if (value.maxTokens !== undefined) {
      limits.maxTokens = expectPositiveInt(value.maxTokens, 'limits.maxTokens')
    }
    if (value.idleMs !== undefined) {
      limits.idleMs = expectPositiveInt(value.idleMs, 'limits.idleMs')
    }
    if (value.maxSteps !== undefined) {
      limits.maxSteps = expectPositiveInt(value.maxSteps, 'limits.maxSteps')
    }
  }

  const memory = parseMemory(root.memory)
  const title = parseTitle(root.title)

  if (defaults.ensureDataDir !== false) {
    try {
      await mkdir(dataDir, { recursive: true })
    } catch {
      throw new ConfigError(`无法创建 dataDir ${dataDir}`)
    }
  }

  return {
    path: filePath,
    listen,
    dataDir,
    staticDir,
    auth,
    providers,
    search,
    fetch,
    sandbox,
    limits,
    memory,
    title,
  }
}

/** 读取并校验配置文件，顺带建好 dataDir。显式指定配置时仍然要求文件存在。 */
export const loadConfig = async (
  filePath: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<Config> => {
  const { raw } = await readConfigDocument(filePath)
  return parseConfigObject(raw, filePath, env)
}

export type StartupConfigResult = {
  config: Config
  /** Actual config file path (may not exist yet on zero-file boot) */
  configPath: string
  /** Whether the config file existed on disk at startup */
  configExists: boolean
  /** Raw parsed YAML root object (empty object {} on zero-file boot), used later by admin to preserve apiKeyFile/apiKeyEnv */
  rawDoc: Record<string, unknown>
  /** Optional host data dir for Docker-out-of-Docker sandbox bind mounts (from CHATBOT_HOST_DATA_DIR) */
  hostDataDir: string | null
  /** Effective startup env overrides for read-only display in admin */
  envOverrides: {
    listen?: string
    dataDir?: string
    staticDir?: string
    hostDataDir?: string
    sandboxImage?: string
  }
}

/** 命令行或环境变量是否显式指定了配置文件。 */
const hasExplicitConfig = (args: readonly string[], env: NodeJS.ProcessEnv): boolean =>
  args.some((arg) => arg === '--config' || arg.startsWith('--config=')) ||
  (env.CHATBOT_CONFIG !== undefined && env.CHATBOT_CONFIG !== '')

/**
 * 启动时的配置装载。顺序是显式 --config / CHATBOT_CONFIG、环境变量覆盖、默认值；
 * 没有配置文件时用空配置启动（dataDir 下的 config.yaml 供管理后台写入）。
 */
export const loadStartupConfig = async (
  args: string[],
  env: NodeJS.ProcessEnv = process.env
): Promise<StartupConfigResult> => {
  const hostDataDir = env.CHATBOT_HOST_DATA_DIR ? path.resolve(env.CHATBOT_HOST_DATA_DIR) : null
  const envOverrides: StartupConfigResult['envOverrides'] = {}
  if (hostDataDir !== null && env.CHATBOT_HOST_DATA_DIR !== undefined) {
    envOverrides.hostDataDir = env.CHATBOT_HOST_DATA_DIR
  }

  if (hasExplicitConfig(args, env)) {
    const configPath = resolveConfigPath(args, env)
    const config = await loadConfig(configPath, env)
    const { raw } = await readConfigDocument(configPath)
    return {
      config,
      configPath,
      configExists: true,
      rawDoc: raw,
      hostDataDir,
      envOverrides,
    }
  }

  const listenOverride = env.CHATBOT_LISTEN ? parseListen(env.CHATBOT_LISTEN) : undefined
  const dataDirOverride = env.CHATBOT_DATA_DIR ? path.resolve(env.CHATBOT_DATA_DIR) : undefined
  const staticDirOverride =
    env.CHATBOT_STATIC_DIR === undefined
      ? undefined
      : env.CHATBOT_STATIC_DIR === ''
        ? null
        : path.resolve(env.CHATBOT_STATIC_DIR)
  const listen = listenOverride ?? DEFAULT_LISTEN
  const dataDir = dataDirOverride ?? DEFAULT_DATA_DIR
  const staticDir = staticDirOverride === undefined ? DEFAULT_STATIC_DIR : staticDirOverride
  const defaultSandboxImage = env.CHATBOT_SANDBOX_IMAGE || DEFAULT_SANDBOX_IMAGE

  if (env.CHATBOT_LISTEN) {
    envOverrides.listen = env.CHATBOT_LISTEN
  }
  if (env.CHATBOT_DATA_DIR) {
    envOverrides.dataDir = env.CHATBOT_DATA_DIR
  }
  if (env.CHATBOT_STATIC_DIR !== undefined) {
    envOverrides.staticDir = env.CHATBOT_STATIC_DIR
  }
  if (env.CHATBOT_SANDBOX_IMAGE) {
    envOverrides.sandboxImage = env.CHATBOT_SANDBOX_IMAGE
  }

  // 老的本机开发方式：没设 CHATBOT_DATA_DIR 时沿用 server/config.local.yaml。
  const configPath =
    dataDirOverride === undefined && existsSync(DEFAULT_CONFIG_PATH)
      ? DEFAULT_CONFIG_PATH
      : path.join(dataDir, 'config.yaml')
  const configExists = existsSync(configPath)

  if (configExists) {
    const { raw } = await readConfigDocument(configPath)
    const config = await parseConfigObject(raw, configPath, env, {
      listen,
      dataDir,
      staticDir,
      defaultSandboxImage,
      envOverrides: {
        ...(listenOverride === undefined ? {} : { listen: listenOverride }),
        ...(dataDirOverride === undefined ? {} : { dataDir: dataDirOverride }),
        ...(staticDirOverride === undefined ? {} : { staticDir: staticDirOverride }),
      },
    })
    return { config, configPath, configExists: true, rawDoc: raw, hostDataDir, envOverrides }
  }

  try {
    await mkdir(dataDir, { recursive: true })
  } catch {
    throw new ConfigError(`无法创建 dataDir ${dataDir}`)
  }
  const config: Config = {
    path: configPath,
    listen,
    dataDir,
    staticDir,
    auth: null,
    providers: [],
    search: null,
    fetch: { provider: 'deepseek' },
    sandbox: {
      image: defaultSandboxImage,
      pidsLimit: DEFAULT_SANDBOX_PIDS_LIMIT,
      idleMs: DEFAULT_SANDBOX_IDLE_MS,
    },
    limits: {},
    memory: null,
    title: null,
  }
  return {
    config,
    configPath,
    configExists: false,
    rawDoc: {},
    hostDataDir,
    envOverrides,
  }
}
