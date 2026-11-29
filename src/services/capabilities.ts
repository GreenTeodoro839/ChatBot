import { create } from 'zustand'
import type { ModelInfo, ModelRef, ModelsResponse, ReasoningLevel } from '../../shared/protocol.js'
import { getJson } from './api/client.js'
import { setDefaultModel, useSettings } from './settings.js'

type CapabilitiesState = {
  status: 'idle' | 'loading' | 'ready' | 'error'
  /** GET /api/models 的结果；加载失败时可能保留上一次成功的内容 */
  models: ModelsResponse | null
}

export const useCapabilities = create<CapabilitiesState>(() => ({
  status: 'idle',
  models: null,
}))

const availableModels = (models: ModelsResponse): ModelInfo[] =>
  models.providers.flatMap((provider) => provider.models.filter((model) => model.available))

export const findModelInfo = (
  models: ModelsResponse | null,
  ref: ModelRef | null
): ModelInfo | null => {
  if (!models || !ref) {
    return null
  }
  for (const provider of models.providers) {
    const model = provider.models.find((item) => item.id === ref.id)
    if (model && model.provider === ref.provider) {
      return model
    }
  }
  return null
}

/** 保存的默认模型不在列表里或不可用时，回退到第一个可用模型。 */
export const resolveSelectedModel = (
  models: ModelsResponse | null,
  ref: ModelRef | null
): ModelInfo | null => {
  if (!models) {
    return null
  }
  const saved = findModelInfo(models, ref)
  if (saved?.available) {
    return saved
  }
  return availableModels(models)[0] ?? null
}

/** 当前模型；加载完成后 App 会先把默认模型回退到第一个可用的。 */
export const useSelectedModel = () =>
  resolveSelectedModel(
    useCapabilities((state) => state.models),
    useSettings((state) => state.defaultModel)
  )

export const getSelectedModelInfo = (): ModelInfo | null =>
  resolveSelectedModel(useCapabilities.getState().models, useSettings.getState().defaultModel)

export const useSpeechAvailable = () =>
  useCapabilities((state) => state.models?.speech.available ?? false)

/** 联网搜索是否可用；M1 后端没有工具，false 时开关禁用 */
export const useWebSearchAvailable = () =>
  useCapabilities((state) => state.models?.web.available ?? false)

/** 沙箱是否可用；不可用时 reason 说明是 Docker 没运行还是镜像没构建 */
export type SandboxAvailability = ModelsResponse['sandbox']

const SANDBOX_UNAVAILABLE: SandboxAvailability = { available: false, reason: null }

export const useSandboxAvailability = (): SandboxAvailability =>
  useCapabilities((state) => state.models?.sandbox ?? SANDBOX_UNAVAILABLE)

const reconcileDefaultModel = (models: ModelsResponse) => {
  const current = useSettings.getState().defaultModel
  const selected = resolveSelectedModel(models, current)
  if (!selected) {
    if (current) {
      setDefaultModel(null)
    }
    return
  }
  if (current?.provider === selected.provider && current.id === selected.id) {
    return
  }
  setDefaultModel({ provider: selected.provider, id: selected.id })
}

let loadTask: Promise<void> | undefined

/** 拉取供应商、模型和工具能力；重复调用复用同一次请求。 */
export const loadCapabilities = (force = false): Promise<void> => {
  if (loadTask) {
    return loadTask
  }
  if (!force && useCapabilities.getState().status === 'ready') {
    return Promise.resolve()
  }
  useCapabilities.setState({ status: 'loading' })
  loadTask = (async () => {
    try {
      const models = await getJson<ModelsResponse>('/api/models')
      useCapabilities.setState({ status: 'ready', models })
      reconcileDefaultModel(models)
    } catch {
      // 401 已由 auth 切回登录页，其余失败由 App 展示加载失败和重试
      useCapabilities.setState({ status: 'error' })
    } finally {
      loadTask = undefined
    }
  })()
  return loadTask
}

/** 深度思考开关的实际状态：不思考的模型强制为关，关不掉思考的模型强制为开。 */
export type ThinkingLock = 'unsupported' | 'forced' | 'noModel' | null

export type ThinkingState = {
  on: boolean
  locked: ThinkingLock
  /** 生效的档位；关着时为 null */
  level: Exclude<ReasoningLevel, 'off'> | null
  /** 请求里的 reasoning；关着时为 off */
  reasoning: ReasoningLevel
}

/**
 * 深度思考的实际状态。preferredLevel 是保存的偏好，当前模型不支持时
 * 回退到 levels[0]（后端按 high、medium、low 的优先顺序排好）。
 */
export const getThinkingState = (
  model: ModelInfo | null,
  preference: boolean,
  preferredLevel?: Exclude<ReasoningLevel, 'off'>
): ThinkingState => {
  if (!model) {
    return { on: false, locked: 'noModel', level: null, reasoning: 'off' }
  }
  if (model.levels.length === 0) {
    return { on: false, locked: 'unsupported', level: null, reasoning: 'off' }
  }
  const level =
    preferredLevel && model.levels.includes(preferredLevel) ? preferredLevel : model.levels[0]
  if (!model.canDisable) {
    return { on: true, locked: 'forced', level, reasoning: level }
  }
  return {
    on: preference,
    locked: null,
    level: preference ? level : null,
    reasoning: preference ? level : 'off',
  }
}
