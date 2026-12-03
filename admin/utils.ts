import type { AdminTranslate } from './i18n.js'

/** 通用的小工具：稳定序列化、错误信息、时间格式化。 */

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** 键排序后的 JSON，用来比较草稿是否改动，不受对象插入顺序和显式 undefined 影响。 */
export const stableStringify = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`
  }
  if (isRecord(value)) {
    const fields = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    return `{${fields.join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** 把配置里的对象原样放进 JSON 文本框；没有值时留空。 */
export const formatJson = (value: unknown): string =>
  value === undefined ? '' : (JSON.stringify(value, null, 2) ?? '')

const trimNumber = (value: number): string =>
  Number.isInteger(value) ? String(value) : String(Number(value.toFixed(1)))

/** 把毫秒数说成人话：10 分钟、2 小时、1.5 天。 */
export const formatDuration = (ms: number, t: AdminTranslate): string => {
  if (ms >= 86_400_000) {
    return t('duration.days', { value: trimNumber(ms / 86_400_000) })
  }
  if (ms >= 3_600_000) {
    return t('duration.hours', { value: trimNumber(ms / 3_600_000) })
  }
  if (ms >= 60_000) {
    return t('duration.minutes', { value: trimNumber(ms / 60_000) })
  }
  if (ms >= 1_000) {
    return t('duration.seconds', { value: trimNumber(ms / 1_000) })
  }
  return t('duration.ms', { value: ms })
}

/** 运行时间用两个最大的单位就够了。 */
export const formatUptime = (seconds: number, t: AdminTranslate): string => {
  if (seconds < 60) {
    return t('duration.seconds', { value: seconds })
  }
  const days = Math.floor(seconds / 86_400)
  const hours = Math.floor((seconds % 86_400) / 3_600)
  const minutes = Math.floor((seconds % 3_600) / 60)
  if (days > 0) {
    return `${t('duration.days', { value: days })} ${t('duration.hours', { value: hours })}`
  }
  if (hours > 0) {
    return `${t('duration.hours', { value: hours })} ${t('duration.minutes', { value: minutes })}`
  }
  return t('duration.minutes', { value: minutes })
}
