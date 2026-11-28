import type {
  ChatQuestion,
  ChatRequest,
  ChatTurn,
  ReasoningLevel,
  ReplayItem,
} from '../../../shared/protocol.ts'
import { isRecord } from '../values.ts'

/** 手写校验 POST /api/chat 的请求体，不加依赖。 */

export type ChatValidation = { ok: true; request: ChatRequest } | { ok: false; message: string }

class ValidationError extends Error {
  override name = 'ValidationError'
}

const fail = (message: string): never => {
  throw new ValidationError(message)
}

const check = (condition: boolean, message: string): void => {
  if (!condition) {
    fail(message)
  }
}

const REASONING_LEVELS: readonly string[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

const expectRecord = (value: unknown, label: string): Record<string, unknown> => {
  check(isRecord(value), `${label} 必须是对象`)
  return value as Record<string, unknown>
}

const expectString = (value: unknown, label: string): string => {
  check(typeof value === 'string', `${label} 必须是字符串`)
  return value as string
}

const expectNonEmptyString = (value: unknown, label: string): string => {
  check(typeof value === 'string' && value !== '', `${label} 必须是非空字符串`)
  return value as string
}

const expectBoolean = (value: unknown, label: string): boolean => {
  check(typeof value === 'boolean', `${label} 必须是布尔值`)
  return value as boolean
}

const validateQuestion = (value: unknown, label: string): ChatQuestion => {
  const question = expectRecord(value, label)
  const text = expectString(question.text, `${label}.text`)
  check(Array.isArray(question.images), `${label}.images 必须是数组`)
  const images = (question.images as unknown[]).map((item, index) => {
    const image = expectRecord(item, `${label}.images[${index}]`)
    return {
      fileId: expectNonEmptyString(image.fileId, `${label}.images[${index}].fileId`),
      mimeType: expectNonEmptyString(image.mimeType, `${label}.images[${index}].mimeType`),
    }
  })
  check(Array.isArray(question.files), `${label}.files 必须是数组`)
  const files = (question.files as unknown[]).map((item, index) => {
    const file = expectRecord(item, `${label}.files[${index}]`)
    check(
      typeof file.size === 'number' && Number.isFinite(file.size),
      `${label}.files[${index}].size 必须是数字`
    )
    return {
      fileId: expectNonEmptyString(file.fileId, `${label}.files[${index}].fileId`),
      name: expectNonEmptyString(file.name, `${label}.files[${index}].name`),
      size: file.size as number,
    }
  })
  return { text, images, files }
}

/** 每项要么是带数组 content 的 assistant 消息，要么是 toolResult；其余原样不动。 */
const validateReplay = (value: unknown, label: string): ReplayItem[] => {
  check(Array.isArray(value), `${label} 必须是数组`)
  return (value as unknown[]).map((item, index) => {
    const record = expectRecord(item, `${label}[${index}]`)
    if (record.role === 'assistant') {
      check(Array.isArray(record.content), `${label}[${index}].content 必须是数组`)
    } else {
      check(record.role === 'toolResult', `${label}[${index}].role 只能是 assistant 或 toolResult`)
    }
    return record
  })
}

const validateTurn = (value: unknown, label: string): ChatTurn => {
  const turn = expectRecord(value, label)
  const user = validateQuestion(turn.user, `${label}.user`)
  if (turn.assistant === null) {
    return { user, assistant: null }
  }
  const assistant = expectRecord(turn.assistant, `${label}.assistant`)
  const text = expectString(assistant.text, `${label}.assistant.text`)
  const replay =
    assistant.replay === null ? null : validateReplay(assistant.replay, `${label}.assistant.replay`)
  return { user, assistant: { replay, text } }
}

export const validateChatRequest = (value: unknown): ChatValidation => {
  try {
    const body = expectRecord(value, '请求体')
    const model = expectRecord(body.model, 'model')
    const tools = expectRecord(body.tools, 'tools')
    const client = expectRecord(body.client, 'client')
    check(
      typeof body.reasoning === 'string' && REASONING_LEVELS.includes(body.reasoning),
      'reasoning 不是合法档位'
    )
    check(Array.isArray(body.history), 'history 必须是数组')
    const history = (body.history as unknown[]).map((turn, index) =>
      validateTurn(turn, `history[${index}]`)
    )
    return {
      ok: true,
      request: {
        sessionId: expectNonEmptyString(body.sessionId, 'sessionId'),
        replyId: expectNonEmptyString(body.replyId, 'replyId'),
        model: {
          provider: expectNonEmptyString(model.provider, 'model.provider'),
          id: expectNonEmptyString(model.id, 'model.id'),
        },
        reasoning: body.reasoning as ReasoningLevel,
        tools: {
          web: expectBoolean(tools.web, 'tools.web'),
          sandbox: expectBoolean(tools.sandbox, 'tools.sandbox'),
        },
        client: {
          timeZone: expectString(client.timeZone, 'client.timeZone'),
          locale: expectString(client.locale, 'client.locale'),
          reminder: expectString(client.reminder, 'client.reminder'),
        },
        history,
        question: validateQuestion(body.question, 'question'),
      },
    }
  } catch (error) {
    if (error instanceof ValidationError) {
      return { ok: false, message: error.message }
    }
    throw error
  }
}
