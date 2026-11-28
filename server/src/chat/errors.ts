import { isContextOverflow } from '@earendil-works/pi-ai'
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai'
import type { ChatErrorKind } from '../../../shared/protocol.ts'

/** 把 pi-ai 最终消息里的 errorMessage 归类成协议里的 error.kind。 */

export type ChatError = {
  kind: ChatErrorKind
  message: string
}

const MAX_MESSAGE_LENGTH = 500

/** 从要发给前端的文字里抹掉配置的密钥。 */
export const redactSecrets = (text: string, secrets: readonly string[]): string => {
  let result = text
  for (const secret of secrets) {
    if (secret) {
      result = result.split(secret).join('***')
    }
  }
  return result
}

export const sanitizeMessage = (text: string | undefined, secrets: readonly string[]): string => {
  const characters = [...redactSecrets(text ?? '', secrets)]
  return characters.length > MAX_MESSAGE_LENGTH
    ? characters.slice(0, MAX_MESSAGE_LENGTH).join('')
    : characters.join('')
}

export const errorStatus = (message: AssistantMessage): number | undefined => {
  if (message.stopReason !== 'error' || !message.errorMessage) {
    return undefined
  }
  const match = /^\s*(\d{3})\b/.exec(message.errorMessage)
  return match ? Number(match[1]) : undefined
}

const NETWORK_PATTERN =
  /connection error|fetch failed|timed? ?out|timeout|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|socket hang up|network/i

export const classifyChatError = (
  message: AssistantMessage,
  model: Model<Api>,
  secrets: readonly string[] = []
): ChatError => {
  const raw = message.errorMessage ?? ''
  const text = sanitizeMessage(raw, secrets) || '模型调用失败'
  if (isContextOverflow(message, model.contextWindow)) {
    return { kind: 'context_overflow', message: text }
  }
  const status = errorStatus(message)
  if (status !== undefined) {
    if (status === 401 || status === 403) {
      return { kind: 'provider_auth', message: text }
    }
    if (status === 429) {
      return { kind: 'rate_limited', message: text }
    }
    if (status === 400 || status === 413 || status === 422) {
      return { kind: 'bad_request', message: text }
    }
    if (status === 408 || (status >= 500 && status <= 599)) {
      return { kind: 'provider_error', message: text }
    }
    if (status === 404) {
      return { kind: /model/i.test(raw) ? 'model_not_found' : 'provider_error', message: text }
    }
    return { kind: 'provider_error', message: text }
  }
  if (/Provider is not configured/i.test(raw)) {
    return { kind: 'provider_unconfigured', message: text }
  }
  if (NETWORK_PATTERN.test(raw)) {
    return { kind: 'network', message: text }
  }
  return { kind: 'internal', message: text }
}
