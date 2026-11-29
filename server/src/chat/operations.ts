import type { ChatCommand, ChatQuestion, ChatTurn } from '../../../shared/protocol.ts'
import { toHistory, toQuestion } from '../../../shared/reply.ts'
import {
  appendBranch,
  getVisibleMessages,
  normalizeSession,
  type AssistantMessage,
  type LegacyModelResolver,
  type Message,
  type Session,
  type UserMessage,
} from '../../../shared/session.ts'
import type { SessionStore } from '../storage/sessions.ts'

/**
 * 把用户的一次操作应用到存着的会话上。结果和原来前端自己改消息树时逐字段相同：
 * 提问和占位回复的 id、内容、附件和时间都由请求带上或在这里生成，分支选择交给 shared/session.ts。
 */

export type AppliedCommand = {
  /** 写完盘之后的会话 */
  session: Session
  /** 当前路径上、本次提问之前的轮次 */
  history: ChatTurn[]
  question: ChatQuestion
}

export type ApplyCommandResult =
  | { ok: true; value: AppliedCommand }
  | { ok: false; status: 400 | 404; message: string }

/** 占位回复的形状，前端本地也照这个生成，见 doc/plan/02-protocol.md。 */
export const placeholderReply = (command: ChatCommand, at: number): AssistantMessage => ({
  id: command.replyId,
  role: 'assistant',
  createdAt: at,
  model: command.model,
  thinking: command.reasoning !== 'off',
  search: command.tools.web,
  replay: null,
  status: 'pending',
  blocks: [],
})

/** 只保留提问本身，分支字段由 appendBranch 重新填。 */
const copyQuestion = (question: UserMessage, files = question.files): UserMessage => ({
  id: question.id,
  role: 'user',
  content: question.content,
  files,
  createdAt: question.createdAt,
})

const invalid = (message: string): ApplyCommandResult => ({
  ok: false,
  status: 400,
  message,
})

export const applyChatCommand = (
  store: SessionStore,
  command: ChatCommand,
  at: number,
  resolveModel?: LegacyModelResolver
): ApplyCommandResult => {
  const stored = store.get(command.sessionId)
  if (stored === null && command.op !== 'send') {
    return { ok: false, status: 404, message: '会话不存在' }
  }
  const session: Session =
    stored === null
      ? {
          id: command.sessionId,
          title: '',
          createdAt: at,
          updatedAt: at,
          messages: [],
          rootMessageId: null,
        }
      : normalizeSession(stored, resolveModel)
  const path = getVisibleMessages(session)
  let next: Session
  let history: Message[]
  let question: UserMessage

  if (command.op === 'send') {
    question = copyQuestion(command.question)
    next = appendBranch(session, path.at(-1)?.id ?? null, [question, placeholderReply(command, at)])
    history = path
  } else if (command.op === 'regenerate') {
    const index =
      command.messageId === undefined
        ? path.length - 1
        : path.findIndex((message) => message.id === command.messageId)
    const original = path[index - 1]
    const answer = path[index]
    if (original?.role !== 'user' || answer?.role !== 'assistant') {
      return invalid('消息不在当前路径上')
    }
    question = original
    next = appendBranch(session, original.id, [placeholderReply(command, at)])
    history = path.slice(0, index - 1)
  } else {
    const index = path.findIndex((message) => message.id === command.messageId)
    const original = path[index]
    if (original?.role !== 'user') {
      return invalid('消息不在当前路径上')
    }
    // 编辑后的提问沿用原来的附件，其余字段用前端带来的。
    question = copyQuestion(command.question, original.files)
    next = appendBranch(session, path[index - 1]?.id ?? null, [
      question,
      placeholderReply(command, at),
    ])
    history = path.slice(0, index)
  }

  const updated: Session = { ...next, updatedAt: at }
  store.save(updated)
  return {
    ok: true,
    value: {
      session: updated,
      history: toHistory(history),
      question: toQuestion(question),
    },
  }
}
