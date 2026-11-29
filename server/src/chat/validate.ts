import type { ChatCommand, ReasoningLevel } from '../../../shared/protocol.ts'
import type { FileAttachment, UserMessage } from '../../../shared/session.ts'
import { isSessionId } from '../sandbox/types.ts'
import { isRecord } from '../values.ts'

/** 手写校验 POST /api/chat 的请求体，不加依赖。 */

export type ChatCommandValidation =
  | { ok: true; command: ChatCommand }
  | { ok: false; message: string }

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

const expectNumber = (value: unknown, label: string): number => {
  check(typeof value === 'number' && Number.isFinite(value), `${label} 必须是数字`)
  return value as number
}

const validateFile = (value: unknown, label: string): FileAttachment => {
  const file = expectRecord(value, label)
  return {
    id: expectNonEmptyString(file.id, `${label}.id`),
    name: expectString(file.name, `${label}.name`),
    size: expectNumber(file.size, `${label}.size`),
    isImage: expectBoolean(file.isImage, `${label}.isImage`),
    mimeType: expectString(file.mimeType, `${label}.mimeType`),
  }
}

const validateUserMessage = (value: unknown, label: string): UserMessage => {
  const message = expectRecord(value, label)
  check(message.role === 'user', `${label}.role 必须是 user`)
  const files = message.files
  check(Array.isArray(files), `${label}.files 必须是数组`)
  return {
    id: expectNonEmptyString(message.id, `${label}.id`),
    role: 'user',
    content: expectString(message.content, `${label}.content`),
    files: (files as unknown[]).map((file, index) =>
      validateFile(file, `${label}.files[${index}]`)
    ),
    createdAt: expectNumber(message.createdAt, `${label}.createdAt`),
  }
}

export const validateChatCommand = (value: unknown): ChatCommandValidation => {
  try {
    const body = expectRecord(value, '请求体')
    const model = expectRecord(body.model, 'model')
    const tools = expectRecord(body.tools, 'tools')
    const client = expectRecord(body.client, 'client')
    check(
      typeof body.reasoning === 'string' && REASONING_LEVELS.includes(body.reasoning),
      'reasoning 不是合法档位'
    )
    const sessionId = expectNonEmptyString(body.sessionId, 'sessionId')
    check(isSessionId(sessionId), 'sessionId 不合法')
    const replyId = expectNonEmptyString(body.replyId, 'replyId')
    const settings = {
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
    }
    if (body.op === 'send') {
      return {
        ok: true,
        command: {
          ...settings,
          op: 'send',
          sessionId,
          replyId,
          question: validateUserMessage(body.question, 'question'),
        },
      }
    }
    if (body.op === 'regenerate') {
      const messageId =
        body.messageId === undefined ? undefined : expectNonEmptyString(body.messageId, 'messageId')
      return {
        ok: true,
        command: { ...settings, op: 'regenerate', sessionId, replyId, messageId },
      }
    }
    if (body.op === 'edit') {
      return {
        ok: true,
        command: {
          ...settings,
          op: 'edit',
          sessionId,
          replyId,
          messageId: expectNonEmptyString(body.messageId, 'messageId'),
          question: validateUserMessage(body.question, 'question'),
        },
      }
    }
    return fail('op 只能是 send、regenerate 或 edit')
  } catch (error) {
    if (error instanceof ValidationError) {
      return { ok: false, message: error.message }
    }
    throw error
  }
}
