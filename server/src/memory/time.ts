/** 自动记忆用到的时间换算。日期统一按 UTC，测试里结果稳定。 */

export const HOUR_MS = 3_600_000
export const DAY_MS = 86_400_000

/** YYYY-MM-DD */
export const formatDate = (at: number): string => new Date(at).toISOString().slice(0, 10)

/** YYYY-MM */
export const monthOf = (at: number): string => new Date(at).toISOString().slice(0, 7)
