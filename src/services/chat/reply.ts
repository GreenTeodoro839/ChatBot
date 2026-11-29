import type { ChatEvent, ChatQuestion, ChatRequest, ChatTurn } from '../../../shared/protocol.js'
import { stripCitations, stripPartialCitation } from './citations.js'
import type { AssistantMessage, Message, ReplyBlock, ReplyStatus, UserMessage } from './types.js'

/**
 * 工具输出的界面保存上限；tool_update 只追加到这个长度，tool_end 的 output 会整体替换。
 * 与后端 64 KB 的截断上限一致。
 */
export const MAX_TOOL_OUTPUT = 64 * 1024

const updateBlock = (
  reply: AssistantMessage,
  index: number,
  update: (block: ReplyBlock) => ReplyBlock
): AssistantMessage => {
  const block = reply.blocks[index]
  if (!block) {
    return reply
  }
  const blocks = [...reply.blocks]
  blocks[index] = update(block)
  return { ...reply, blocks }
}

/**
 * 把一条流式事件合并进回复。index 是块在一轮里的序号，用 blockIndexes 映射到 blocks 的位置；
 * 思考块的用时由 thinking_start / thinking_end 的时间算出来。
 * tool_start 新建工具块，tool_update 只追加输出，tool_end 补上结束状态和结果；
 * index 对不上的工具事件跳过。未知事件和 memory 也跳过。
 */
export const applyEvent = (
  reply: AssistantMessage,
  event: ChatEvent,
  now: number,
  blockIndexes: Map<number, number>
): AssistantMessage => {
  const next: AssistantMessage =
    reply.status === 'streaming' ? reply : { ...reply, status: 'streaming' }
  switch (event.type) {
    case 'start':
      return next
    case 'thinking_start': {
      blockIndexes.set(event.index, next.blocks.length)
      return {
        ...next,
        blocks: [...next.blocks, { type: 'thinking', thinking: '', startedAt: now }],
      }
    }
    case 'text_start': {
      blockIndexes.set(event.index, next.blocks.length)
      return { ...next, blocks: [...next.blocks, { type: 'text', text: '' }] }
    }
    case 'thinking_delta': {
      const index = blockIndexes.get(event.index)
      if (index === undefined) {
        return next
      }
      return updateBlock(next, index, (block) =>
        block.type === 'thinking' ? { ...block, thinking: block.thinking + event.delta } : block
      )
    }
    case 'text_delta': {
      const index = blockIndexes.get(event.index)
      if (index === undefined) {
        return next
      }
      return updateBlock(next, index, (block) =>
        block.type === 'text' ? { ...block, text: block.text + event.delta } : block
      )
    }
    case 'thinking_end': {
      const index = blockIndexes.get(event.index)
      if (index === undefined) {
        return next
      }
      blockIndexes.delete(event.index)
      return updateBlock(next, index, (block) =>
        block.type === 'thinking' && block.endedAt === undefined
          ? { ...block, endedAt: now }
          : block
      )
    }
    case 'text_end': {
      blockIndexes.delete(event.index)
      return next
    }
    case 'tool_start': {
      blockIndexes.set(event.index, next.blocks.length)
      return {
        ...next,
        blocks: [
          ...next.blocks,
          {
            type: 'tool',
            toolCallId: event.toolCallId,
            tool: event.tool,
            input: event.input,
            status: 'running',
            output: '',
            exitCode: null,
            durationMs: null,
            sources: null,
            pages: null,
          },
        ],
      }
    }
    case 'tool_update': {
      const index = blockIndexes.get(event.index)
      if (index === undefined) {
        return next
      }
      return updateBlock(next, index, (block) => {
        if (block.type !== 'tool' || block.status !== 'running') {
          return block
        }
        if (block.output.length >= MAX_TOOL_OUTPUT) {
          return block
        }
        return {
          ...block,
          output: (block.output + event.output).slice(0, MAX_TOOL_OUTPUT),
        }
      })
    }
    case 'tool_end': {
      const index = blockIndexes.get(event.index)
      if (index === undefined) {
        return next
      }
      blockIndexes.delete(event.index)
      return updateBlock(next, index, (block) =>
        block.type === 'tool'
          ? {
              ...block,
              status: event.status,
              output: event.output,
              exitCode: event.exitCode,
              durationMs: event.durationMs,
              sources: event.sources,
              pages: event.pages,
            }
          : block
      )
    }
    case 'usage':
      return {
        ...next,
        usage: {
          input: event.input,
          output: event.output,
          cacheRead: event.cacheRead,
          cacheWrite: event.cacheWrite,
          cost: event.cost,
        },
      }
    case 'done':
      return {
        ...next,
        stopReason: event.stopReason,
        replay: event.replay,
        files: event.files,
      }
    default:
      // memory 留给 M5 处理。
      return next
  }
}

/**
 * 回复结束：未结束的思考块以当前时间收尾。
 * 停止或出错时还在运行的工具块标成失败，刷新页面后不会再显示成进行中。
 * 旧版本保存的拒绝回复（stop_reason: refusal）仍按原规则丢弃思考与正文。
 */
export const settleReply = (
  reply: AssistantMessage,
  status: Extract<ReplyStatus, 'done' | 'stopped' | 'error'>,
  now: number,
  error?: AssistantMessage['error']
): AssistantMessage => ({
  ...reply,
  status,
  error,
  blocks: reply.blocks.flatMap((block): ReplyBlock[] => {
    if (reply.stopReason === 'refusal' && (block.type === 'thinking' || block.type === 'text')) {
      return []
    }
    if (block.type === 'thinking' && block.startedAt !== undefined && block.endedAt === undefined) {
      return [{ ...block, endedAt: now }]
    }
    if (status !== 'done' && block.type === 'tool' && block.status === 'running') {
      return [{ ...block, status: 'error' }]
    }
    return [block]
  }),
})

/** 回复里所有文本块拼起来，用于复制与判断是否有回答 */
export const getReplyText = (reply: AssistantMessage) =>
  reply.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')

/**
 * 已结束或停止且有回答文本的回复才放进上下文；被安全拒绝的轮次不回传。
 * 服务端模板提示不进入上下文。
 */
const isUsableReply = (message: Message): message is AssistantMessage =>
  message.role === 'assistant' &&
  (message.status === 'done' || message.status === 'stopped') &&
  message.stopReason !== 'refusal' &&
  !message.blocks.some((block) => block.type === 'text' && block.isTemplate) &&
  getReplyText(message) !== ''

/**
 * 历史回答的正文按现在的规则拼接：相邻文本直接相连，被思考或工具隔开的文本用空行连接。
 * 模型写在正文里的 [citation:N] 和停止时留下的半截标记不进入请求。
 */
const getRequestText = (reply: AssistantMessage) => {
  const parts: string[] = []
  /** 正在拼接的文本段；遇到非文本块就结束，下一段文本另起并加空行 */
  let current: number | null = null
  for (const block of reply.blocks) {
    if (block.type === 'text') {
      const text = stripPartialCitation(stripCitations(block.text))
      if (current === null) {
        parts.push((parts.length > 0 ? '\n\n' : '') + text)
        current = parts.length - 1
      } else {
        parts[current] += text
      }
      continue
    }
    current = null
  }
  return parts.filter((text) => text !== '').join('')
}

const toQuestion = (message: UserMessage): ChatQuestion => ({
  text: message.content,
  images: message.files
    .filter((file) => file.isImage)
    .map((file) => ({
      fileId: file.id,
      mimeType: file.mimeType || 'application/octet-stream',
    })),
  files: message.files
    .filter((file) => !file.isImage)
    .map((file) => ({ fileId: file.id, name: file.name, size: file.size })),
})

/**
 * 当前路径上的历史：本次提问之前的每一轮都带上，顺序不变。
 * 回答有可用正文时带 replay 和正文；没有时 assistant 传 null。没有文字也没有附件的轮次整个跳过。
 */
const toHistory = (messages: Message[]): ChatTurn[] => {
  const turns: ChatTurn[] = []
  for (let index = 0; index < messages.length; index += 1) {
    const user = messages[index]
    if (user.role !== 'user') {
      continue
    }
    const reply = messages[index + 1]
    if (reply?.role === 'assistant') {
      index += 1
    }
    if (!user.content && user.files.length === 0) {
      continue
    }
    turns.push({
      user: toQuestion(user),
      assistant:
        reply?.role === 'assistant' && isUsableReply(reply)
          ? { replay: reply.replay ?? null, text: getRequestText(reply) }
          : null,
    })
  }
  return turns
}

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
