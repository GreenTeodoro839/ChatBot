import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  Model,
  SimpleStreamOptions,
  StopReason,
  Usage,
} from '@earendil-works/pi-ai'
import type { ChatEvent, ReplayItem } from '../../../shared/protocol.ts'

/** 流式循环：调用模型、换算块序号、把 pi-ai 事件转成协议事件。 */

export type ModelStream = AsyncIterable<AssistantMessageEvent> & {
  result: () => Promise<AssistantMessage>
}

export type StreamCall = (
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions
) => ModelStream

export type Emit = (event: ChatEvent) => Promise<void> | void

export type TurnOutcome =
  | { type: 'done'; message: AssistantMessage }
  | { type: 'error'; message: AssistantMessage }
  | { type: 'aborted' }

export const streamTurn = async (
  call: StreamCall,
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions,
  emit: Emit
): Promise<TurnOutcome> => {
  const stream = call(model, context, options)
  /** pi-ai 的 contentIndex 每次调模型都从 0 开始，换算成一轮之内连续的序号。 */
  const indexes = new Map<number, number>()
  let nextIndex = 0
  const indexOf = (contentIndex: number): number => {
    const existing = indexes.get(contentIndex)
    if (existing !== undefined) {
      return existing
    }
    const assigned = nextIndex
    nextIndex += 1
    indexes.set(contentIndex, assigned)
    return assigned
  }

  for await (const event of stream) {
    switch (event.type) {
      case 'thinking_start':
        await emit({ type: 'thinking_start', index: indexOf(event.contentIndex) })
        break
      case 'thinking_delta':
        await emit({
          type: 'thinking_delta',
          index: indexOf(event.contentIndex),
          delta: event.delta,
        })
        break
      case 'thinking_end':
        await emit({ type: 'thinking_end', index: indexOf(event.contentIndex) })
        break
      case 'text_start':
        await emit({ type: 'text_start', index: indexOf(event.contentIndex) })
        break
      case 'text_delta':
        await emit({ type: 'text_delta', index: indexOf(event.contentIndex), delta: event.delta })
        break
      case 'text_end':
        await emit({ type: 'text_end', index: indexOf(event.contentIndex) })
        break
      default:
        // start / done / toolcall_*：M1 只出文字和思考，工具事件留给 M2
        break
    }
  }

  const message = await stream.result()
  if (message.stopReason === 'aborted') {
    return { type: 'aborted' }
  }
  if (message.stopReason === 'error') {
    return { type: 'error', message }
  }
  return { type: 'done', message }
}

export const usageEvent = (usage: Usage): ChatEvent => ({
  type: 'usage',
  input: usage.input,
  output: usage.output,
  cacheRead: usage.cacheRead,
  cacheWrite: usage.cacheWrite,
  cost: usage.cost.total,
})

/** done.replay：这次调模型得到的 AssistantMessage 原样，去掉 diagnostics。 */
export const toReplay = (message: AssistantMessage): ReplayItem[] => {
  const rest: Record<string, unknown> = { ...message }
  delete rest.diagnostics
  return [rest]
}

/** pi-ai 的 stop → end_turn，length → max_tokens。 */
export const doneStopReason = (reason: StopReason): 'end_turn' | 'max_tokens' =>
  reason === 'length' ? 'max_tokens' : 'end_turn'
