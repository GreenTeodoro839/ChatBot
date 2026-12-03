import { ConfigError } from '../config.ts'
import { isRecord } from '../values.ts'

/**
 * 后台配置里的密钥处理：读取时只给掩码和来源，保存时可以保留、清除或换一种写法。
 * 任何时候都不把完整的短密钥或口令回给前端。
 */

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

export type SecretKeys = {
  inline: string
  file: string
  env: string
}

/** 长密钥只露头尾，短密钥整体打码。 */
export const maskSecret = (secret: string): string => {
  if (secret === '') {
    return ''
  }
  const characters = [...secret]
  if (characters.length >= 10) {
    return `${characters.slice(0, 4).join('')}…${characters.slice(-4).join('')}`
  }
  return '••••'
}

const stringValue = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined

/** 从原始 YAML 对象里认出密钥用的是哪种写法；预览永远不包含完整 inline 密钥。 */
export const secretViewFromRaw = (
  rawRecord: Record<string, unknown> | undefined,
  resolvedValue: string | undefined,
  keys: SecretKeys
): SecretView => {
  const rawInline = stringValue(rawRecord?.[keys.inline])
  const rawFile = stringValue(rawRecord?.[keys.file])
  const rawEnv = stringValue(rawRecord?.[keys.env])
  const configured = Boolean(resolvedValue)
  if (rawInline !== undefined) {
    const previewSource = resolvedValue ?? rawInline
    return {
      configured,
      source: 'inline',
      ...(previewSource === '' ? {} : { preview: maskSecret(previewSource) }),
    }
  }
  if (rawFile !== undefined) {
    return { configured, source: 'file', ref: rawFile }
  }
  if (rawEnv !== undefined) {
    return { configured, source: 'env', ref: rawEnv }
  }
  return { configured, source: 'none' }
}

const requireNonEmpty = (value: string, label: string): string => {
  const text = value.trim()
  if (text === '') {
    throw new ConfigError(`配置项 ${label} 不能为空`)
  }
  return text
}

/**
 * 把前端的密钥输入写进下一份原始 YAML 对象。
 * keep/undefined 从上一份原始对象里原样搬回，所以 apiKeyFile、apiKeyEnv 不会被解析后的值覆盖。
 */
export const applySecretInput = (
  target: Record<string, unknown>,
  input: SecretInput | undefined,
  previousRaw: Record<string, unknown> | undefined,
  keys: SecretKeys
): void => {
  Reflect.deleteProperty(target, keys.inline)
  Reflect.deleteProperty(target, keys.file)
  Reflect.deleteProperty(target, keys.env)
  if (input === undefined || input.mode === 'keep') {
    for (const key of [keys.inline, keys.file, keys.env]) {
      if (previousRaw?.[key] !== undefined) {
        target[key] = previousRaw[key]
      }
    }
    return
  }
  if (input.mode === 'clear') {
    return
  }
  if (input.mode === 'inline') {
    target[keys.inline] = requireNonEmpty(input.value, keys.inline)
    return
  }
  if (input.mode === 'file') {
    target[keys.file] = requireNonEmpty(input.path, keys.file)
    return
  }
  target[keys.env] = requireNonEmpty(input.name, keys.env)
}

/** 把提交的 inline 密钥都找出来，出错时统一抹掉，避免报错把密钥带回前端或日志。 */
export const collectSubmittedSecrets = (payload: unknown): string[] => {
  const secrets = new Set<string>()
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item)
      }
      return
    }
    if (!isRecord(value)) {
      return
    }
    if (value.mode === 'inline' && typeof value.value === 'string' && value.value !== '') {
      secrets.add(value.value)
    }
    for (const item of Object.values(value)) {
      walk(item)
    }
  }
  walk(payload)
  return [...secrets]
}
