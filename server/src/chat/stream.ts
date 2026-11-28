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

/**
 * 把 pi-ai 的 contentIndex 换算成一轮之内的块序号。
 * 每次调模型 contentIndex 都从 0 开始，所以一轮里的多步共用同一个分配器。
 */
export type IndexAllocator = {
  /** 每次调模型前清掉上一步的 contentIndex 映射，编号继续往下发 */
  startStep: () => void
  indexOf: (contentIndex: number) => number
}

export const createIndexAllocator = (): IndexAllocator => {
  let indexes = new Map<number, number>()
  let nextIndex = 0
  return {
    startStep: () => {
      indexes = new Map()
    },
    indexOf: (contentIndex) => {
      const existing = indexes.get(contentIndex)
      if (existing !== undefined) {
        return existing
      }
      const assigned = nextIndex
      nextIndex += 1
      indexes.set(contentIndex, assigned)
      return assigned
    },
  }
}

/** 空闲看门狗：超过 idleMs 没有收到任何 pi-ai 事件时调用 abort。 */
export type IdleGuard = {
  idleMs: number
  abort: () => void
}

export type TurnOutcome =
  | { type: 'done'; message: AssistantMessage }
  | { type: 'error'; message: AssistantMessage }
  | { type: 'aborted' }
  | { type: 'idle' }

export const streamTurn = async (
  call: StreamCall,
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions,
  emit: Emit,
  idle?: IdleGuard,
  allocator?: IndexAllocator
): Promise<TurnOutcome> => {
  const stream = call(model, context, options)
  let idleFired = false
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  const touch = (): void => {
    if (!idle) {
      return
    }
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
    }
    idleTimer = setTimeout(() => {
      idleFired = true
      idle.abort()
    }, idle.idleMs)
  }
  touch()
  /** pi-ai 的 contentIndex 每次调模型都从 0 开始，换算成一轮之内连续的序号。 */
  const shared = allocator ?? createIndexAllocator()
  shared.startStep()
  const indexOf = shared.indexOf

  try {
    for await (const event of stream) {
      // start、done 这些被 switch 跳过的事件也算活动
      touch()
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
        case 'toolcall_start':
        case 'toolcall_delta':
        case 'toolcall_end':
          // 工具调用块在这里首次出现时分配 index，tool_start、tool_end 沿用同一个。
          // 真正的事件由循环在参数校验通过后发出。
          indexOf(event.contentIndex)
          break
        default:
          // start / done 不产生协议事件
          break
      }
    }

    const message = await stream.result()
    if (idleFired) {
      return { type: 'idle' }
    }
    if (message.stopReason === 'aborted') {
      return { type: 'aborted' }
    }
    if (message.stopReason === 'error') {
      return { type: 'error', message }
    }
    return { type: 'done', message }
  } finally {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer)
    }
  }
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
