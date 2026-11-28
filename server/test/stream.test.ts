import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type {
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  Model,
  SimpleStreamOptions,
  ThinkingLevel,
} from '@earendil-works/pi-ai'
import type { ChatEvent } from '../../shared/protocol.ts'
import { streamTurn, type ModelStream } from '../src/chat/stream.ts'

const model = {
  id: 'deepseek-flash',
  name: 'DeepSeek V4.1 Flash',
  api: 'anthropic-messages',
  provider: 'deepseek',
  baseUrl: 'https://api.deepseek.com/anthropic',
  reasoning: true,
  input: ['text'],
  cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 384_000,
} as unknown as Model<'anthropic-messages'>

const message = (overrides: Partial<AssistantMessage> = {}): AssistantMessage => ({
  role: 'assistant',
  content: [],
  api: 'anthropic-messages',
  provider: 'deepseek',
  model: 'deepseek-flash',
  usage: {
    input: 1,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 3,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: 'stop',
  timestamp: 1,
  ...overrides,
})

const event = (value: Record<string, unknown>): AssistantMessageEvent =>
  value as unknown as AssistantMessageEvent

const fakeStream = (events: AssistantMessageEvent[], final: AssistantMessage): ModelStream => ({
  async *[Symbol.asyncIterator]() {
    for (const item of events) {
      yield item
    }
  },
  result: async () => final,
})

const collect = (): { events: ChatEvent[]; emit: (item: ChatEvent) => void } => {
  const events: ChatEvent[] = []
  return { events, emit: (item) => events.push(item) }
}

test('思考和正文事件换算成一轮之内连续的 index', async () => {
  const { events, emit } = collect()
  const final = message({
    content: [
      { type: 'thinking', thinking: '想' },
      { type: 'text', text: '答' },
    ],
  })
  const outcome = await streamTurn(
    () =>
      fakeStream(
        [
          event({ type: 'start', partial: message() }),
          event({ type: 'thinking_start', contentIndex: 2, partial: message() }),
          event({ type: 'thinking_delta', contentIndex: 2, delta: '想', partial: message() }),
          event({ type: 'thinking_end', contentIndex: 2, content: '想', partial: message() }),
          event({ type: 'text_start', contentIndex: 5, partial: message() }),
          event({ type: 'text_delta', contentIndex: 5, delta: '答', partial: message() }),
          event({ type: 'text_end', contentIndex: 5, content: '答', partial: message() }),
          event({ type: 'done', reason: 'stop', message: final }),
        ],
        final
      ),
    model,
    { messages: [] },
    {},
    emit
  )
  assert.deepEqual(events, [
    { type: 'thinking_start', index: 0 },
    { type: 'thinking_delta', index: 0, delta: '想' },
    { type: 'thinking_end', index: 0 },
    { type: 'text_start', index: 1 },
    { type: 'text_delta', index: 1, delta: '答' },
    { type: 'text_end', index: 1 },
  ])
  assert.equal(outcome.type, 'done')
})

test('同一个 contentIndex 的重启事件沿用同一个 index', async () => {
  const { events, emit } = collect()
  const final = message()
  await streamTurn(
    () =>
      fakeStream(
        [
          event({ type: 'text_start', contentIndex: 0, partial: message() }),
          event({ type: 'text_end', contentIndex: 0, content: 'a', partial: message() }),
          event({ type: 'text_start', contentIndex: 0, partial: message() }),
          event({ type: 'text_delta', contentIndex: 0, delta: 'b', partial: message() }),
        ],
        final
      ),
    model,
    { messages: [] },
    {},
    emit
  )
  assert.deepEqual(
    events.map((item) => ('index' in item ? item.index : -1)),
    [0, 0, 0, 0]
  )
})

test('停止原因 length 映射为 max_tokens', async () => {
  const final = message({ stopReason: 'length' })
  const outcome = await streamTurn(
    () => fakeStream([event({ type: 'done', reason: 'length', message: final })], final),
    model,
    { messages: [] },
    {},
    () => undefined
  )
  assert.equal(outcome.type, 'done')
  if (outcome.type === 'done') {
    assert.equal(outcome.message.stopReason, 'length')
  }
})

test('中止时不产生错误，返回 aborted', async () => {
  const { events, emit } = collect()
  const final = message({ stopReason: 'aborted' })
  const outcome = await streamTurn(
    () =>
      fakeStream(
        [
          event({ type: 'text_start', contentIndex: 0, partial: message() }),
          event({ type: 'text_delta', contentIndex: 0, delta: '半', partial: message() }),
          event({ type: 'error', reason: 'aborted', error: final }),
        ],
        final
      ),
    model,
    { messages: [] },
    {},
    emit
  )
  assert.equal(outcome.type, 'aborted')
  assert.deepEqual(events, [
    { type: 'text_start', index: 0 },
    { type: 'text_delta', index: 0, delta: '半' },
  ])
})

test('出错时返回最终消息，交给上层归类', async () => {
  const final = message({ stopReason: 'error', errorMessage: '429 rate limited' })
  const outcome = await streamTurn(
    () => fakeStream([event({ type: 'error', reason: 'error', error: final })], final),
    model,
    { messages: [] },
    {},
    () => undefined
  )
  assert.equal(outcome.type, 'error')
  if (outcome.type === 'error') {
    assert.equal(outcome.message.errorMessage, '429 rate limited')
  }
})

test('上游长时间没有事件时触发空闲看门狗', async () => {
  let release: () => void = () => undefined
  const final = message({ stopReason: 'aborted' })
  const stuck: ModelStream = {
    async *[Symbol.asyncIterator]() {
      yield event({ type: 'text_delta', contentIndex: 0, delta: '半', partial: message() })
      await new Promise<void>((resolve) => {
        release = resolve
      })
    },
    result: async () => final,
  }
  const outcome = await streamTurn(
    () => stuck,
    model,
    { messages: [] },
    {},
    () => undefined,
    { idleMs: 20, abort: () => release() }
  )
  assert.equal(outcome.type, 'idle')
})

test('每隔一段时间有事件时看门狗不会触发', async () => {
  const final = message()
  const slow: ModelStream = {
    async *[Symbol.asyncIterator]() {
      yield event({ type: 'text_start', contentIndex: 0, partial: message() })
      await new Promise((resolve) => {
        setTimeout(resolve, 15)
      })
      yield event({ type: 'text_delta', contentIndex: 0, delta: 'a', partial: message() })
      await new Promise((resolve) => {
        setTimeout(resolve, 15)
      })
      yield event({ type: 'text_end', contentIndex: 0, content: 'a', partial: message() })
    },
    result: async () => final,
  }
  const outcome = await streamTurn(
    () => slow,
    model,
    { messages: [] },
    {},
    () => undefined,
    { idleMs: 50, abort: () => assert.fail('不应触发看门狗') }
  )
  assert.equal(outcome.type, 'done')
})

test('调用参数原样传给模型流', async () => {
  let received:
    | { model: unknown; context: Context; options: SimpleStreamOptions | undefined }
    | undefined
  const final = message()
  await streamTurn(
    (streamModel, context, options) => {
      received = { model: streamModel, context, options }
      return fakeStream([], final)
    },
    model,
    { messages: [] },
    { reasoning: 'high' as ThinkingLevel, sessionId: 's', maxRetries: 1 },
    () => undefined
  )
  assert.equal(received?.model, model)
  assert.deepEqual(received?.context, { messages: [] })
  assert.equal(received?.options?.reasoning, 'high')
})
