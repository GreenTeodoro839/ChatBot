import { isTranslationKey, translate } from '../../i18n/index.js'
import type { AssistantMessage, ReplyErrorKind } from '../../../shared/session.js'

export type Notice = {
  text: string
  /** 模板答复使用正文样式；其余统一为红色错误提示。 */
  presentation?: 'response'
}

const getTemplateText = (reply: AssistantMessage) =>
  reply.blocks
    .map((block) => (block.type === 'text' && block.isTemplate ? block.text : ''))
    .join('')

/** 每种错误给出下一步能做什么；这个站的用户就是管理员，可以直接提示检查服务器配置。 */
const errorText = (kind: ReplyErrorKind, status: number | undefined): string | null => {
  switch (kind) {
    case 'model_not_found':
      return translate('errorModelNotFound')
    case 'provider_unconfigured':
      return translate('errorProviderUnconfigured')
    case 'provider_auth':
      return translate('errorProviderAuth')
    case 'rate_limited':
      return translate('errorRateLimited')
    case 'provider_error':
      return translate('errorProviderError')
    case 'network':
      return translate('errorNetwork')
    case 'context_overflow':
      return translate('errorContextOverflow')
    case 'bad_request':
      return translate('errorBadRequest')
    case 'sandbox_unavailable':
      return translate('errorSandboxUnavailable')
    case 'search_unavailable':
      return translate('errorSearchUnavailable')
    case 'internal':
      return translate('errorInternal')
    case 'disconnected':
      return translate('errorDisconnected')
    case 'protocol':
      return translate('errorProtocol')
    case 'http':
      if (status === 401) {
        return translate('errorUnauthorized')
      }
      if (status === 413) {
        return translate('errorTooLarge')
      }
      if (status === 429) {
        return translate('errorRateLimited')
      }
      return translate('errorHttp')
    default:
      return null
  }
}

/** 回复出错或未正常结束时展示的提示 */
export const describeReply = (reply: AssistantMessage): Notice | null => {
  if (reply.status === 'error' && reply.error) {
    const { kind, status, localMessage, message } = reply.error
    // 旧版本保存的错误优先沿用当时的文案，避免升级后丢失具体原因。
    if (localMessage && isTranslationKey(localMessage.key)) {
      return { text: translate(localMessage.key, localMessage.params) }
    }
    const text = errorText(kind, status)
    if (text) {
      return { text }
    }
    return message ? { text: message } : null
  }
  const template = getTemplateText(reply)
  // 导入的历史不带结构化错误，错误文案保存在模板中，仍按错误提示展示。
  if (reply.status === 'error' && template) {
    return { text: template }
  }
  if (reply.stopReason === 'refusal') {
    // 导入的拒绝回复优先展示归档中的模板，普通正文仍不可展示。
    return { text: template || translate('replyRefused'), presentation: 'response' }
  }
  if (template) {
    return { text: template, presentation: 'response' }
  }
  return null
}
