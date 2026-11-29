import { create } from 'zustand'
import type { ModelRef, ReasoningLevel } from '../../shared/protocol.js'
import type { TtsVoice } from './api/speech.js'
import { normalizeLocation, type UserLocation } from './location.js'

export type Locale = 'zh-CN' | 'en-US'

/** 主题偏好；默认跟随系统 */
export type ThemePreference = 'light' | 'dark' | 'system'

/** 可保存的思考档位；off 只表示关闭，不作为偏好保存 */
export type ThinkingLevel = Exclude<ReasoningLevel, 'off'>

/** 存储里的档位都要在这个列表内，用来丢弃损坏的值 */
const THINKING_LEVELS: readonly ThinkingLevel[] = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

/** 本机设置，存 localStorage：默认模型、语言、主题、位置、朗读音色、深度思考档位、智能搜索与运行代码开关、侧边栏收起状态 */
type Settings = {
  /** 上次选择的模型；不在模型列表里时回退到第一个可用模型 */
  defaultModel: ModelRef | null
  locale: Locale
  themePreference: ThemePreference
  location: UserLocation | null
  ttsVoice: TtsVoice
  thinking: boolean
  /** 深度思考的档位偏好；当前模型不支持时回退到它的默认档位 */
  thinkingLevel: ThinkingLevel
  search: boolean
  /** 运行代码：请求里声明沙箱工具，模型可以直接在对话沙箱里执行命令 */
  sandbox: boolean
  siderCollapsed: boolean
}

const KEYS = {
  defaultModel: 'chat-demo:default-model',
  locale: 'chat-demo:locale',
  location: 'chat-demo:location',
  themePreference: 'chat-demo:theme-preference',
  ttsVoice: 'chat-demo:tts-voice',
  thinking: 'chat-demo:thinking',
  thinkingLevel: 'chat-demo:thinking-level',
  search: 'chat-demo:search',
  sandbox: 'chat-demo:sandbox',
  siderCollapsed: 'chat-demo:sider-collapsed',
} as const

/** 旧版本把 API Key 存在浏览器里，现在密钥只留在服务器；打开页面时顺手清掉。 */
const LEGACY_API_KEY = 'chat-demo:api-key'
try {
  localStorage.removeItem(LEGACY_API_KEY)
} catch {
  // 存储不可用时无需迁移
}

const read = (key: string) => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

const write = (key: string, value: string | null) => {
  try {
    if (value === null) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, value)
    }
  } catch {
    // 存储不可用时只在内存中生效
  }
}

/** 位置选择模式跟随浏览器语言，与应用内选择的界面语言无关。 */
export const isChineseBrowser = (): boolean =>
  (typeof navigator === 'undefined' ? 'zh' : navigator.language).toLowerCase().startsWith('zh')

const initialLocale = (): Locale => {
  const saved = read(KEYS.locale)
  if (saved === 'zh-CN' || saved === 'en-US') {
    return saved
  }
  return isChineseBrowser() ? 'zh-CN' : 'en-US'
}

const initialLocation = (): UserLocation | null => {
  try {
    const location = normalizeLocation(JSON.parse(read(KEYS.location) ?? 'null'))
    if (!location) {
      return null
    }
    return isChineseBrowser()
      ? location.region === 'CN' && location.province
        ? location
        : null
      : { region: location.region }
  } catch {
    return null
  }
}

/** 未保存过时跟随系统 */
const initialThemePreference = (): ThemePreference => {
  const saved = read(KEYS.themePreference)
  return saved === 'light' || saved === 'dark' ? saved : 'system'
}

/** 未保存过时使用服务端默认音色 stella（海星） */
const initialTtsVoice = (): TtsVoice => (read(KEYS.ttsVoice) === 'tide' ? 'tide' : 'stella')

/** 未保存过或值不认识时用 high，和大多数模型的默认档位一致 */
const readThinkingLevel = (): ThinkingLevel => {
  const saved = read(KEYS.thinkingLevel)
  return THINKING_LEVELS.find((level) => level === saved) ?? 'high'
}

/** 只接受结构完整的 { provider, id }，损坏的内容按未选择处理。 */
const readDefaultModel = (): ModelRef | null => {
  try {
    const value: unknown = JSON.parse(read(KEYS.defaultModel) ?? 'null')
    if (
      typeof value === 'object' &&
      value !== null &&
      typeof (value as ModelRef).provider === 'string' &&
      typeof (value as ModelRef).id === 'string'
    ) {
      return { provider: (value as ModelRef).provider, id: (value as ModelRef).id }
    }
  } catch {
    // 非 JSON 的旧数据忽略
  }
  return null
}

export const useSettings = create<Settings>(() => ({
  defaultModel: readDefaultModel(),
  locale: initialLocale(),
  location: initialLocation(),
  themePreference: initialThemePreference(),
  ttsVoice: initialTtsVoice(),
  thinking: read(KEYS.thinking) === 'true',
  thinkingLevel: readThinkingLevel(),
  search: read(KEYS.search) === 'true',
  sandbox: read(KEYS.sandbox) === 'true',
  siderCollapsed: read(KEYS.siderCollapsed) === 'true',
}))

export const setLocale = (locale: Locale) => {
  write(KEYS.locale, locale)
  useSettings.setState({ locale })
}

export const setLocation = (value: UserLocation | null) => {
  const location = normalizeLocation(value)
  write(KEYS.location, location ? JSON.stringify(location) : null)
  useSettings.setState({ location })
}

export const setThemePreference = (themePreference: ThemePreference) => {
  write(KEYS.themePreference, themePreference)
  useSettings.setState({ themePreference })
}

export const setTtsVoice = (ttsVoice: TtsVoice) => {
  write(KEYS.ttsVoice, ttsVoice)
  useSettings.setState({ ttsVoice })
}

export const setDefaultModel = (defaultModel: ModelRef | null) => {
  write(KEYS.defaultModel, defaultModel ? JSON.stringify(defaultModel) : null)
  useSettings.setState({ defaultModel })
}

export const setThinking = (thinking: boolean) => {
  write(KEYS.thinking, String(thinking))
  useSettings.setState({ thinking })
}

/** 选择档位：具体档位同时打开思考，off 只关闭、保留原来的偏好 */
export const chooseThinkingLevel = (level: ReasoningLevel) => {
  if (level === 'off') {
    setThinking(false)
    return
  }
  write(KEYS.thinking, 'true')
  write(KEYS.thinkingLevel, level)
  useSettings.setState({ thinking: true, thinkingLevel: level })
}

export const setSearch = (search: boolean) => {
  write(KEYS.search, String(search))
  useSettings.setState({ search })
}

export const setSandbox = (sandbox: boolean) => {
  write(KEYS.sandbox, String(sandbox))
  useSettings.setState({ sandbox })
}

export const setSiderCollapsed = (siderCollapsed: boolean) => {
  write(KEYS.siderCollapsed, String(siderCollapsed))
  useSettings.setState({ siderCollapsed })
}
