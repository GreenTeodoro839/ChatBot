import type { ChatRequest } from '../../../shared/protocol.js'
import { toHistory, toQuestion } from '../../../shared/reply.js'
import type { Message, UserMessage } from '../../../shared/session.js'

/** 生成 POST /api/chat 的请求体；history 和 question 由本地消息转换而来。 */
export const toRequestMessages = (
  history: Message[],
  question: UserMessage,
  context: Pick<ChatRequest, 'sessionId' | 'replyId' | 'model' | 'reasoning' | 'tools' | 'client'>
): ChatRequest => ({
  ...context,
  history: toHistory(history),
  question: toQuestion(question),
})

/** 思考用时（秒），至少 1 秒 */
export const getThinkingSeconds = (startedAt: number, endedAt: number) =>
  Math.max(1, Math.round((endedAt - startedAt) / 1000))
