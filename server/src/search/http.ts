import { isRecord } from '../values.ts'

/** 搜索后端共用的 HTTP 错误文案。 */

/** 联网请求统一用的 UA：写明自己是 ChatBot，不伪装成浏览器。 */
export const USER_AGENT = 'ChatBot/0.1.4 (+self-hosted)'

/** 服务返回了非 2xx，带上状态码，读网页的 403、404 据此给出更具体的说明。 */
export const statusLabel = (status: number): string => {
  if (status === 400) {
    return '请求不合法'
  }
  if (status === 401) {
    return '密钥无效'
  }
  if (status === 402) {
    return '余额不足'
  }
  if (status === 403 || status === 404) {
    return '读不到'
  }
  if (status === 429) {
    return '限流'
  }
  if (status >= 500) {
    return '服务端错误'
  }
  return '请求失败'
}

export const secondsOf = (ms: number): string => {
  const seconds = ms / 1000
  return Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1)
}

export const truncate = (text: string, max: number): string =>
  text.length > max ? text.slice(0, max) : text

export const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** 从错误响应体里取出能给人看的说明；401、402 不要调用，里面可能带着打码的密钥。 */
export const errorDetail = async (response: Response): Promise<string> => {
  let raw = ''
  try {
    raw = await response.text()
  } catch {
    return ''
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === 'string') {
      // 末尾的 (request_id: ...) 对模型和用户都没有用
      return parsed.error.message.replace(/\s*\(request_id:[^)]*\)\s*$/, '')
    }
  } catch {
    // 不是 JSON，按纯文本处理
  }
  return truncate(raw.trim(), 200)
}
