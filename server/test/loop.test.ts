import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type {
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  Model,
  ToolCall,
} from '@earendil-works/pi-ai'
import type { ChatEvent, ReplayItem } from '../../shared/protocol.ts'
import type { ExecOptions, ExecResult, SandboxManager } from '../src/sandbox/types.ts'
import { SandboxError } from '../src/sandbox/types.ts'
import {
  MAX_STEPS_NOTE,
  runChatLoop,
  type LoopOptions,
  type LoopSandbox,
} from '../src/chat/loop.ts'
import type { ModelStream, StreamCall } from '../src/chat/stream.ts'
import type { SearchAdapter, SearchItem } from '../src/search/types.ts'
import { SearchRequestError, SearchTimeoutError } from '../src/search/types.ts'
import { createTools } from '../src/tools/index.ts'
import { SANDBOX_PROMPT } from '../src/tools/sandbox.ts'

/** 带工具调用的一轮：事件顺序、编号、回放、错误路径。 */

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

const usage = (input: number, output: number) => ({
  input,
  output,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: input + output,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
})

const message = (overrides: Partial<AssistantMessage> = {}): AssistantMessage => ({
  role: 'assistant',
  content: [],
  api: 'anthropic-messages',
  provider: 'deepseek',
  model: 'deepseek-flash',
  usage: usage(1, 2),
  stopReason: 'stop',
  timestamp: 1,
  ...overrides,
})

const event = (value: Record<string, unknown>): AssistantMessageEvent =>
  value as unknown as AssistantMessageEvent

const toolCall = (name: string, args: Record<string, string>, id = 'call-1'): ToolCall => ({
  type: 'toolCall',
  id,
  name,
  arguments: args,
})

const textEvents = (contentIndex: number, text: string): AssistantMessageEvent[] => [
  event({ type: 'text_start', contentIndex, partial: message() }),
  event({ type: 'text_delta', contentIndex, delta: text, partial: message() }),
  event({ type: 'text_end', contentIndex, content: text, partial: message() }),
]

const toolEvents = (contentIndex: number, call: ToolCall): AssistantMessageEvent[] => [
  event({ type: 'toolcall_start', contentIndex, partial: message() }),
  event({
    type: 'toolcall_delta',
    contentIndex,
    delta: JSON.stringify(call.arguments),
    partial: message(),
  }),
  event({ type: 'toolcall_end', contentIndex, toolCall: call, partial: message() }),
]

type Step = {
  message: AssistantMessage
  events: AssistantMessageEvent[]
  /** 覆盖展开成流的方式，用来模拟停滞 */
  stream?: ModelStream
}

const fakeStream = (step: Step): ModelStream => ({
  async *[Symbol.asyncIterator]() {
    for (const item of step.events) {
      yield item
    }
  },
  result: async () => step.message,
})

const item = (overrides: Partial<SearchItem> = {}): SearchItem => ({
  url: 'https://example.com/a',
  title: '结果 A',
  snippet: '片段 A',
  summary: '摘要 A',
  siteName: 'Example',
  siteIcon: null,
  publishedAt: null,
  ...overrides,
})

const searchAdapter = (overrides: Partial<SearchAdapter> = {}): SearchAdapter => ({
  search: async () => [item()],
  fetch: async () => ({ title: '页面标题', content: '正文' }),
  ...overrides,
})

const baseOptions = (overrides: Partial<LoopOptions> = {}): LoopOptions => {
  const controller = new AbortController()
  return {
    call: () => {
      throw new Error('没有准备假的模型调用')
    },
    model,
    context: { messages: [{ role: 'user', content: '问题', timestamp: 1 }] },
    options: { signal: controller.signal },
    tools: createTools(),
    toolsEnabled: true,
    search: searchAdapter(),
    emit: () => undefined,
    signal: controller.signal,
    now: () => 100,
    ...overrides,
  }
}

/** 按顺序回放每个步骤，并记下每次调模型拿到的上下文。 */
const scripted = (steps: Step[]) => {
  const contexts: Context[] = []
  let index = 0
  const call: StreamCall = (_model, context) => {
    contexts.push({ ...context, messages: [...context.messages] })
    const step = steps[Math.min(index, steps.length - 1)]
    index += 1
    return step.stream ?? fakeStream(step)
  }
  return { call, contexts, calls: () => index }
}

const collect = () => {
  const events: ChatEvent[] = []
  return { events, emit: (event_: ChatEvent) => void events.push(event_) }
}

const execResult = (overrides: Partial<ExecResult> = {}): ExecResult => ({
  status: 'done',
  exitCode: 0,
  output: '',
  outputBytes: 0,
  durationMs: 1,
  ...overrides,
})

/** 沙箱循环用的最小管理器：只实现 bash/create_sandbox 会碰到的几个方法。 */
const sandboxLoop = (
  exec: (command: string, options: ExecOptions) => Promise<ExecResult> = async () => execResult(),
  mode: 'hint' | 'full' = 'hint'
): LoopSandbox => ({
  mode,
  context: {
    sessionId: 'session',
    manager: {
      ensure: async () => undefined,
      exec: async (_session: string, command: string, options: ExecOptions) =>
        exec(command, options),
      list: async () => [],
    } as unknown as SandboxManager,
    attachments: [],
    syncUploads: async () => [],
  },
})

const toolNames = (context: Context): string[] => (context.tools ?? []).map((tool) => tool.name)

test('完整多步：事件顺序正确，index 在一轮之内连续', async () => {
  const call = toolCall('web_search', { query: '最新消息' })
  const first = message({
    content: [{ type: 'text', text: '我查一下' }, call],
    stopReason: 'toolUse',
    usage: usage(10, 5),
  })
  const second = message({
    content: [{ type: 'text', text: '答案 [citation:1]' }],
    usage: usage(20, 7),
  })
  const script = scripted([
    { message: first, events: [...textEvents(0, '我查一下'), ...toolEvents(1, call)] },
    { message: second, events: textEvents(0, '答案 [citation:1]') },
  ])
  const { events, emit } = collect()
  const outcome = await runChatLoop(baseOptions({ call: script.call, emit }))

  assert.deepEqual(
    events.map((event_) => event_.type),
    [
      'text_start',
      'text_delta',
      'text_end',
      'tool_start',
      'tool_end',
      'text_start',
      'text_delta',
      'text_end',
    ]
  )
  assert.deepEqual(
    events.slice(0, 3).map((event_) => (event_ as { index: number }).index),
    [0, 0, 0]
  )
  const start = events[3]
  assert.equal(start.type, 'tool_start')
  if (start.type === 'tool_start') {
    assert.equal(start.index, 1)
    assert.equal(start.toolCallId, 'call-1')
    assert.equal(start.tool, 'web_search')
    assert.deepEqual(start.input, { query: '最新消息' })
  }
  const end = events[4]
  assert.equal(end.type, 'tool_end')
  if (end.type === 'tool_end') {
    assert.equal(end.index, 1)
    assert.equal(end.status, 'done')
    assert.equal(end.exitCode, null)
    assert.equal(end.output, '')
    assert.deepEqual(end.pages, null)
    assert.equal(end.sources?.length, 1)
    assert.equal(end.sources?.[0].url, 'https://example.com/a')
    assert.equal(typeof end.durationMs, 'number')
  }
  assert.deepEqual(
    events.slice(5).map((event_) => (event_ as { index: number }).index),
    [2, 2, 2]
  )

  assert.equal(outcome.type, 'done')
  if (outcome.type === 'done') {
    assert.equal(outcome.stopReason, 'end_turn')
    assert.equal(outcome.usage.input, 30)
    assert.equal(outcome.usage.output, 12)
    assert.equal(outcome.replay.length, 3)
  }
})

test('回放按顺序包含模型消息和工具结果，思考签名保留，下一次请求原样带回', async () => {
  const call = toolCall('web_fetch', { url: 'https://example.com/page' })
  const first = message({
    content: [
      { type: 'thinking', thinking: '想一想', thinkingSignature: 'sig-1' },
      { type: 'text', text: '读一下' },
      call,
    ],
    stopReason: 'toolUse',
    diagnostics: [{ type: 'test', timestamp: 1 }] as unknown as AssistantMessage['diagnostics'],
  })
  const second = message({ content: [{ type: 'text', text: '好了' }] })
  const script = scripted([
    {
      message: first,
      events: [
        event({ type: 'thinking_start', contentIndex: 0, partial: message() }),
        event({ type: 'thinking_delta', contentIndex: 0, delta: '想一想', partial: message() }),
        event({ type: 'thinking_end', contentIndex: 0, content: '想一想', partial: message() }),
        ...textEvents(1, '读一下'),
        ...toolEvents(2, call),
      ],
    },
    { message: second, events: textEvents(0, '好了') },
  ])
  const outcome = await runChatLoop(baseOptions({ call: script.call }))
  assert.equal(outcome.type, 'done')
  if (outcome.type !== 'done') {
    return
  }
  assert.equal(outcome.replay.length, 3)
  const [assistant, toolResult, answer] = outcome.replay as Record<string, unknown>[]
  assert.equal(assistant.role, 'assistant')
  assert.equal('diagnostics' in assistant, false)
  const content = assistant.content as Record<string, unknown>[]
  assert.equal(content[0].thinkingSignature, 'sig-1')
  assert.equal(content[2].type, 'toolCall')
  assert.equal(toolResult.role, 'toolResult')
  assert.equal(toolResult.toolCallId, 'call-1')
  assert.equal(toolResult.toolName, 'web_fetch')
  assert.equal(toolResult.isError, false)
  assert.equal(answer.role, 'assistant')

  // 第二次调模型时上下文里已经有 assistant + toolResult
  assert.equal(script.contexts.length, 2)
  const secondContext = script.contexts[1]
  assert.equal(secondContext.messages.length, 3)
  assert.equal(secondContext.messages[1].role, 'assistant')
  assert.equal(secondContext.messages[2].role, 'toolResult')
})

test('参数校验失败：不发 tool_start，追加错误结果后让模型继续', async () => {
  const bad = toolCall('web_search', { query: '' }, 'call-bad')
  const first = message({
    content: [{ type: 'text', text: '搜索' }, bad],
    stopReason: 'toolUse',
  })
  const second = message({ content: [{ type: 'text', text: '换个说法' }] })
  const script = scripted([
    { message: first, events: [...textEvents(0, '搜索'), ...toolEvents(1, bad)] },
    { message: second, events: textEvents(0, '换个说法') },
  ])
  const { events, emit } = collect()
  const outcome = await runChatLoop(baseOptions({ call: script.call, emit }))

  assert.equal(
    events.some((event_) => event_.type === 'tool_start' || event_.type === 'tool_end'),
    false
  )
  assert.equal(outcome.type, 'done')
  if (outcome.type === 'done') {
    const toolResult = outcome.replay[1] as Record<string, unknown>
    assert.equal(toolResult.role, 'toolResult')
    assert.equal(toolResult.isError, true)
    const content = toolResult.content as { text: string }[]
    assert.match(content[0].text, /Validation failed|验证|query/i)
  }
  const toolResultMessage = script.contexts[1].messages[2]
  assert.equal(toolResultMessage.role, 'toolResult')
  if (toolResultMessage.role === 'toolResult') {
    assert.equal(toolResultMessage.isError, true)
  }
})

test('未知工具同样不发事件，只给模型一条错误结果', async () => {
  const unknown = toolCall('delete_everything', {}, 'call-unknown')
  const first = message({ content: [unknown], stopReason: 'toolUse' })
  const second = message({ content: [{ type: 'text', text: '好的' }] })
  const script = scripted([
    { message: first, events: toolEvents(0, unknown) },
    { message: second, events: textEvents(0, '好的') },
  ])
  const { events, emit } = collect()
  const outcome = await runChatLoop(baseOptions({ call: script.call, emit }))
  assert.equal(
    events.some((event_) => event_.type === 'tool_start'),
    false
  )
  assert.equal(outcome.type, 'done')
  if (outcome.type === 'done') {
    const toolResult = outcome.replay[1] as Record<string, unknown>
    assert.equal(toolResult.isError, true)
    const content = toolResult.content as { text: string }[]
    assert.match(content[0].text, /delete_everything/)
  }
})

test('length 结束却带着工具调用：不执行，补错误结果后再调一次', async () => {
  const call = toolCall('web_search', { query: '被截断的' })
  const first = message({
    content: [{ type: 'text', text: '搜' }, call],
    stopReason: 'length',
  })
  const second = message({ content: [{ type: 'text', text: '直接给结论' }] })
  const script = scripted([
    { message: first, events: [...textEvents(0, '搜'), ...toolEvents(1, call)] },
    { message: second, events: textEvents(0, '直接给结论') },
  ])
  let searched = 0
  const { events, emit } = collect()
  const outcome = await runChatLoop(
    baseOptions({
      call: script.call,
      emit,
      search: searchAdapter({
        search: async () => {
          searched += 1
          return [item()]
        },
      }),
    })
  )
  assert.equal(searched, 0)
  assert.equal(
    events.some((event_) => event_.type === 'tool_start'),
    false
  )
  assert.equal(script.calls(), 2)
  // 消息里已经有了工具调用，两次请求都照旧声明工具
  assert.ok(Array.isArray(script.contexts[0].tools))
  assert.ok(Array.isArray(script.contexts[1].tools))
  // 错误结果紧跟在被截断的消息后面
  assert.equal(script.contexts[1].messages.length, 3)
  assert.equal((script.contexts[1].messages[2] as Record<string, unknown>).isError, true)
  assert.equal(outcome.type, 'done')
  if (outcome.type === 'done') {
    assert.equal(outcome.stopReason, 'end_turn')
    assert.equal(outcome.replay.length, 3)
    assert.equal((outcome.replay[1] as Record<string, unknown>).isError, true)
    assert.match((outcome.replay[1] as { content: { text: string }[] }).content[0].text, /长度上限/)
  }
})

test('被截断之后的那次仍带着工具调用：不执行，报 max_tokens', async () => {
  const firstCall = toolCall('web_search', { query: 'q' }, 'call-a')
  const lastCall = toolCall('web_fetch', { url: 'https://example.com/x' }, 'call-b')
  const first = message({ content: [firstCall], stopReason: 'length' })
  const last = message({ content: [lastCall], stopReason: 'length' })
  const script = scripted([
    { message: first, events: toolEvents(0, firstCall) },
    { message: last, events: toolEvents(0, lastCall) },
  ])
  const outcome = await runChatLoop(baseOptions({ call: script.call }))
  assert.equal(script.calls(), 2)
  assert.equal(outcome.type, 'done')
  if (outcome.type === 'done') {
    assert.equal(outcome.stopReason, 'max_tokens')
    assert.equal(outcome.replay.length, 4)
    const lastResult = outcome.replay.at(-1) as Record<string, unknown>
    assert.equal(lastResult.toolCallId, 'call-b')
    assert.equal(lastResult.isError, true)
  }
})

test('达到 maxSteps 后最后再调一次模型：工具照旧声明，结果里写明直接回答，报 max_steps', async () => {
  const call = toolCall('web_search', { query: 'q' })
  const first = message({ content: [call], stopReason: 'toolUse' })
  const second = message({ content: [{ type: 'text', text: '结论' }] })
  const script = scripted([
    { message: first, events: toolEvents(0, call) },
    { message: second, events: textEvents(0, '结论') },
  ])
  const outcome = await runChatLoop(baseOptions({ call: script.call, maxSteps: 1 }))
  assert.equal(script.calls(), 2)
  // 两次请求都声明工具：撤掉的话模型会把工具调用写成正文
  assert.ok(Array.isArray(script.contexts[0].tools))
  assert.ok(Array.isArray(script.contexts[1].tools))
  // 最后一步的工具结果末尾带一句说明
  const result = script.contexts[1].messages[2] as { content: { text: string }[] }
  assert.ok(result.content[0].text.endsWith(`\n\n${MAX_STEPS_NOTE}`))
  assert.equal(outcome.type, 'done')
  if (outcome.type === 'done') {
    assert.equal(outcome.stopReason, 'max_steps')
  }
})

test('最后一次调用如果仍带着工具调用：不执行，补错误结果', async () => {
  const firstCall = toolCall('web_search', { query: 'q' }, 'call-a')
  const lastCall = toolCall('web_fetch', { url: 'https://example.com/x' }, 'call-b')
  const first = message({ content: [firstCall], stopReason: 'toolUse' })
  const last = message({ content: [lastCall], stopReason: 'toolUse' })
  const script = scripted([
    { message: first, events: toolEvents(0, firstCall) },
    { message: last, events: toolEvents(0, lastCall) },
  ])
  const { events, emit } = collect()
  const outcome = await runChatLoop(baseOptions({ call: script.call, emit, maxSteps: 1 }))
  assert.equal(events.filter((event_) => event_.type === 'tool_start').length, 1)
  assert.equal(outcome.type, 'done')
  if (outcome.type === 'done') {
    assert.equal(outcome.stopReason, 'max_steps')
    assert.equal(outcome.replay.length, 4)
    const lastResult = outcome.replay.at(-1) as Record<string, unknown>
    assert.equal(lastResult.toolCallId, 'call-b')
    assert.equal(lastResult.isError, true)
  }
})

test('搜索失败：tool_end 是 error，结果是 isError，模型继续', async () => {
  const call = toolCall('web_search', { query: 'q' })
  const first = message({ content: [call], stopReason: 'toolUse' })
  const second = message({ content: [{ type: 'text', text: '没搜到' }] })
  const script = scripted([
    { message: first, events: toolEvents(0, call) },
    { message: second, events: textEvents(0, '没搜到') },
  ])
  const { events, emit } = collect()
  const outcome = await runChatLoop(
    baseOptions({
      call: script.call,
      emit,
      search: searchAdapter({
        search: async () => Promise.reject(new Error('搜索服务返回 500（服务端错误）：boom')),
      }),
    })
  )
  const end = events.find((event_) => event_.type === 'tool_end')
  assert.ok(end)
  if (end.type === 'tool_end') {
    assert.equal(end.status, 'error')
    assert.deepEqual(end.sources, [])
    assert.equal(end.output, 'web_search 失败：搜索服务返回 500（服务端错误）：boom')
  }
  assert.equal(script.calls(), 2)
  assert.equal(outcome.type, 'done')
  if (outcome.type === 'done') {
    assert.equal((outcome.replay[1] as Record<string, unknown>).isError, true)
  }
})

test('搜索超时：tool_end 是 timeout', async () => {
  const call = toolCall('web_search', { query: 'q' })
  const first = message({ content: [call], stopReason: 'toolUse' })
  const second = message({ content: [{ type: 'text', text: '超时了' }] })
  const script = scripted([
    { message: first, events: toolEvents(0, call) },
    { message: second, events: textEvents(0, '超时了') },
  ])
  const { events, emit } = collect()
  const outcome = await runChatLoop(
    baseOptions({
      call: script.call,
      emit,
      search: searchAdapter({
        search: async () => Promise.reject(new SearchTimeoutError('搜索服务超时：60 秒内没有响应')),
      }),
    })
  )
  const end = events.find((event_) => event_.type === 'tool_end')
  assert.ok(end)
  if (end.type === 'tool_end') {
    assert.equal(end.status, 'timeout')
    assert.match(end.output, /web_search 失败：搜索服务超时/)
  }
  assert.equal(outcome.type, 'done')
})

test('搜索密钥无效：收尾 tool_end 后结束这一轮，不再调模型', async () => {
  const call = toolCall('web_search', { query: 'q' })
  const first = message({ content: [call], stopReason: 'toolUse' })
  const script = scripted([{ message: first, events: toolEvents(0, call) }])
  const { events, emit } = collect()
  const outcome = await runChatLoop(
    baseOptions({
      call: script.call,
      emit,
      search: searchAdapter({
        search: async () =>
          Promise.reject(new SearchRequestError('搜索服务返回 401（密钥无效）：invalid key', 401)),
      }),
    })
  )
  assert.equal(outcome.type, 'search_unavailable')
  if (outcome.type === 'search_unavailable') {
    assert.match(outcome.message, /web_search 失败：.*invalid key/)
  }
  assert.equal(script.calls(), 1)
  const end = events.at(-1)
  assert.equal(end?.type, 'tool_end')
  if (end?.type === 'tool_end') {
    assert.equal(end.status, 'error')
    assert.match(end.output, /密钥无效/)
  }
  assert.equal(
    events.some((event_) => ['done', 'error', 'text_start'].includes(event_.type)),
    false
  )
})

test('工具执行途中停止：流直接结束，不补 tool_end，没有 done', async () => {
  const call = toolCall('web_search', { query: 'q' })
  const first = message({ content: [call], stopReason: 'toolUse' })
  const script = scripted([{ message: first, events: toolEvents(0, call) }])
  const controller = new AbortController()
  const { events, emit } = collect()
  const outcome = await runChatLoop(
    baseOptions({
      call: script.call,
      signal: controller.signal,
      options: { signal: controller.signal },
      emit: (event_) => {
        emit(event_)
        if (event_.type === 'tool_start') {
          setTimeout(() => controller.abort(), 10)
        }
      },
      search: searchAdapter({
        search: async (_query, options) => {
          await new Promise((resolve) => setTimeout(resolve, 50))
          if (options?.signal?.aborted) {
            throw new Error('This operation was aborted')
          }
          return [item()]
        },
      }),
    })
  )
  assert.equal(outcome.type, 'aborted')
  assert.equal(
    events.some((event_) => event_.type === 'tool_end'),
    false
  )
  assert.equal(script.calls(), 1)
})

test('关着联网时模型仍调用工具：不发事件，给一条错误结果', async () => {
  const call = toolCall('web_search', { query: 'q' })
  const first = message({ content: [call], stopReason: 'toolUse' })
  const second = message({ content: [{ type: 'text', text: '好的' }] })
  const script = scripted([
    { message: first, events: toolEvents(0, call) },
    { message: second, events: textEvents(0, '好的') },
  ])
  const { events, emit } = collect()
  const outcome = await runChatLoop(
    baseOptions({ call: script.call, emit, toolsEnabled: false, search: null })
  )
  assert.equal(
    events.some((event_) => event_.type === 'tool_start'),
    false
  )
  // 第一次请求不声明工具；模型仍然调用后，消息里有了工具调用，后面的请求照旧声明
  assert.equal('tools' in script.contexts[0], false)
  assert.ok(Array.isArray(script.contexts[1].tools))
  assert.equal(outcome.type, 'done')
  if (outcome.type === 'done') {
    const toolResult = outcome.replay[1] as Record<string, unknown>
    assert.equal(toolResult.isError, true)
    const content = toolResult.content as { text: string }[]
    assert.match(content[0].text, /关闭了联网搜索/)
  }
})

test('空闲看门狗对每一步都生效', async () => {
  const call = toolCall('web_search', { query: 'q' })
  const first = message({ content: [call], stopReason: 'toolUse' })
  let release: () => void = () => undefined
  const stuck: ModelStream = {
    async *[Symbol.asyncIterator]() {
      yield event({ type: 'text_delta', contentIndex: 0, delta: '半', partial: message() })
      await new Promise<void>((resolve) => {
        release = resolve
      })
    },
    result: async () => message({ stopReason: 'aborted' }),
  }
  const script = scripted([
    { message: first, events: toolEvents(0, call) },
    { message: message(), events: [], stream: stuck },
  ])
  const controller = new AbortController()
  const outcome = await runChatLoop(
    baseOptions({
      call: script.call,
      signal: controller.signal,
      options: { signal: controller.signal },
      idle: {
        idleMs: 20,
        abort: () => {
          controller.abort()
          release()
        },
      },
    })
  )
  assert.equal(outcome.type, 'idle')
})

test('工具结果里的密钥会被抹掉', async () => {
  const call = toolCall('web_search', { query: 'q' })
  const first = message({ content: [call], stopReason: 'toolUse' })
  const second = message({ content: [{ type: 'text', text: '好' }] })
  const script = scripted([
    { message: first, events: toolEvents(0, call) },
    { message: second, events: textEvents(0, '好') },
  ])
  const { events, emit } = collect()
  await runChatLoop(
    baseOptions({
      call: script.call,
      emit,
      redact: (text) => text.split('secret-key').join('***'),
      search: searchAdapter({
        search: async () => Promise.reject(new Error('失败 secret-key')),
      }),
    })
  )
  const end = events.find((event_) => event_.type === 'tool_end')
  assert.ok(end)
  if (end.type === 'tool_end') {
    assert.equal(end.output, 'web_search 失败：失败 ***')
  }
})

test('replay 的每一项都能原样 JSON 往返', async () => {
  const call = toolCall('web_search', { query: 'q' })
  const first = message({ content: [call], stopReason: 'toolUse' })
  const second = message({ content: [{ type: 'text', text: '答' }] })
  const script = scripted([
    { message: first, events: toolEvents(0, call) },
    { message: second, events: textEvents(0, '答') },
  ])
  const outcome = await runChatLoop(baseOptions({ call: script.call }))
  assert.equal(outcome.type, 'done')
  if (outcome.type === 'done') {
    const roundTrip = JSON.parse(JSON.stringify(outcome.replay)) as ReplayItem[]
    assert.deepEqual(roundTrip, outcome.replay)
  }
})

test('提示模式只声明 create_sandbox；模型直接调 bash 也照常执行，之后切到完整模式', async () => {
  const call = toolCall('bash', { command: 'echo hi' })
  const first = message({ content: [call], stopReason: 'toolUse' })
  const second = message({ content: [{ type: 'text', text: '好了' }] })
  const script = scripted([
    { message: first, events: toolEvents(0, call) },
    { message: second, events: textEvents(0, '好了') },
  ])
  const { events, emit } = collect()
  const outcome = await runChatLoop(
    baseOptions({
      call: script.call,
      emit,
      toolsEnabled: false,
      sandbox: sandboxLoop(),
    })
  )

  assert.deepEqual(toolNames(script.contexts[0]), ['create_sandbox'])
  // 没先创建也能执行
  assert.equal(
    events.some((event_) => event_.type === 'tool_start'),
    true
  )
  // 用过沙箱工具之后，后面的步骤声明四个沙箱工具
  assert.deepEqual(toolNames(script.contexts[1]), [
    'bash',
    'list_dir',
    'read_file',
    'write_file',
    'create_sandbox',
  ])
  assert.equal(outcome.type, 'done')
  if (outcome.type === 'done') {
    assert.equal(outcome.sandboxUsed, true)
  }
})

test('create_sandbox 调过之后，这一轮后面的步骤都按完整模式声明工具', async () => {
  const call = toolCall('create_sandbox', {})
  const first = message({ content: [call], stopReason: 'toolUse' })
  const second = message({ content: [{ type: 'text', text: '建好了' }] })
  const script = scripted([
    { message: first, events: toolEvents(0, call) },
    { message: second, events: textEvents(0, '建好了') },
  ])
  const outcome = await runChatLoop(
    baseOptions({
      call: script.call,
      toolsEnabled: false,
      sandbox: sandboxLoop(),
    })
  )
  assert.deepEqual(toolNames(script.contexts[0]), ['create_sandbox'])
  assert.deepEqual(toolNames(script.contexts[1]), [
    'bash',
    'list_dir',
    'read_file',
    'write_file',
    'create_sandbox',
  ])
  assert.equal(outcome.type, 'done')
  if (outcome.type === 'done') {
    assert.equal(outcome.sandboxUsed, true)
    const result = outcome.replay[1] as Record<string, unknown>
    const text = (result.content as { text: string }[])[0].text
    assert.match(text, /bash 在沙箱里/)
  }
})

test('沙箱不可用时调用沙箱工具：不发事件，只回一条错误结果', async () => {
  const call = toolCall('bash', { command: 'true' })
  const first = message({ content: [call], stopReason: 'toolUse' })
  const second = message({ content: [{ type: 'text', text: '好吧' }] })
  const script = scripted([
    { message: first, events: toolEvents(0, call) },
    { message: second, events: textEvents(0, '好吧') },
  ])
  const { events, emit } = collect()
  const outcome = await runChatLoop(baseOptions({ call: script.call, emit, toolsEnabled: false }))
  assert.deepEqual(toolNames(script.contexts[0]), [])
  assert.equal(
    events.some((event_) => event_.type === 'tool_start' || event_.type === 'tool_end'),
    false
  )
  assert.equal(outcome.type, 'done')
  if (outcome.type === 'done') {
    assert.equal(outcome.sandboxUsed, false)
    const result = outcome.replay[1] as Record<string, unknown>
    assert.equal(result.toolName, 'bash')
    assert.equal(result.isError, true)
    const text = (result.content as { text: string }[])[0].text
    assert.match(text, /沙箱不可用/)
    // 消息里出现过工具调用之后，后面的步骤仍然声明它
    assert.deepEqual(toolNames(script.contexts[1]), ['bash'])
  }
})

test('消息里引用过的工具即使没启用也保持声明', async () => {
  const history: Context['messages'] = [
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'old', name: 'web_search', arguments: { query: 'q' } }],
      api: 'anthropic-messages',
      provider: 'deepseek',
      model: 'deepseek-flash',
      usage: usage(1, 1),
      stopReason: 'toolUse',
      timestamp: 1,
    },
    {
      role: 'toolResult',
      toolCallId: 'old',
      toolName: 'web_search',
      content: [{ type: 'text', text: '结果' }],
      isError: false,
      timestamp: 1,
    },
  ]
  const script = scripted([
    { message: message({ content: [{ type: 'text', text: '好' }] }), events: [] },
  ])
  await runChatLoop(
    baseOptions({
      call: script.call,
      toolsEnabled: false,
      context: { messages: history },
    })
  )
  assert.deepEqual(toolNames(script.contexts[0]), ['web_search'])
})

test('tool_update 按 100 毫秒或 4 KB 节流', async () => {
  let time = 0
  const call = toolCall('bash', { command: 'yes' })
  const first = message({ content: [call], stopReason: 'toolUse' })
  const second = message({ content: [{ type: 'text', text: '完' }] })
  const script = scripted([
    { message: first, events: toolEvents(0, call) },
    { message: second, events: textEvents(0, '完') },
  ])
  const { events, emit } = collect()
  await runChatLoop(
    baseOptions({
      call: script.call,
      emit,
      toolsEnabled: false,
      now: () => time,
      sandbox: sandboxLoop(async (_command, options) => {
        options.onOutput?.('a')
        time = 50
        options.onOutput?.('b')
        time = 100
        options.onOutput?.('c')
        options.onOutput?.('x'.repeat(4096))
        return execResult({ output: `abc${'x'.repeat(4096)}` })
      }),
    })
  )
  const updates = events.flatMap((event_) => (event_.type === 'tool_update' ? [event_.output] : []))
  assert.equal(updates.length, 3)
  assert.equal(updates[0], 'a')
  assert.equal(updates[1], 'bc')
  assert.equal(updates[2], 'x'.repeat(4096))
})

test('bash 的退出码和超时映射到 tool_end', async () => {
  const runBash = async (result: ExecResult) => {
    const call = toolCall('bash', { command: 'x' })
    const first = message({ content: [call], stopReason: 'toolUse' })
    const second = message({ content: [{ type: 'text', text: '好' }] })
    const script = scripted([
      { message: first, events: toolEvents(0, call) },
      { message: second, events: textEvents(0, '好') },
    ])
    const { events, emit } = collect()
    await runChatLoop(
      baseOptions({
        call: script.call,
        emit,
        toolsEnabled: false,
        sandbox: sandboxLoop(async () => result),
      })
    )
    return events.find((event_) => event_.type === 'tool_end')
  }

  const failed = await runBash(execResult({ status: 'error', exitCode: 2, output: '错' }))
  assert.ok(failed)
  if (failed.type === 'tool_end') {
    assert.equal(failed.status, 'error')
    assert.equal(failed.exitCode, 2)
    assert.equal(failed.output, '错')
  }

  const timedOut = await runBash(execResult({ status: 'timeout', exitCode: null, output: '慢' }))
  assert.ok(timedOut)
  if (timedOut.type === 'tool_end') {
    assert.equal(timedOut.status, 'timeout')
    assert.equal(timedOut.exitCode, null)
  }
})

test('沙箱不可用是致命错误：tool_end 收尾后以 sandbox_unavailable 结束', async () => {
  const call = toolCall('bash', { command: 'x' })
  const first = message({ content: [call], stopReason: 'toolUse' })
  const script = scripted([{ message: first, events: toolEvents(0, call) }])
  const { events, emit } = collect()
  const outcome = await runChatLoop(
    baseOptions({
      call: script.call,
      emit,
      toolsEnabled: false,
      sandbox: sandboxLoop(async () => {
        throw new SandboxError('unavailable', 'session', '镜像不存在')
      }),
    })
  )
  assert.equal(outcome.type, 'sandbox_unavailable')
  if (outcome.type === 'sandbox_unavailable') {
    assert.match(outcome.message, /镜像不存在/)
  }
  assert.equal(script.calls(), 1)
  const end = events.at(-1)
  assert.equal(end?.type, 'tool_end')
  if (end?.type === 'tool_end') {
    assert.equal(end.status, 'error')
    assert.equal(end.exitCode, null)
  }
})

test('提示模式下先调用别的沙箱工具：工具结果开头补一次工作区说明', async () => {
  const first = toolCall('bash', { command: 'echo 1' }, 'c1')
  const second = toolCall('bash', { command: 'echo 2' }, 'c2')
  const firstMessage = message({ content: [first, second], stopReason: 'toolUse' })
  const secondMessage = message({ content: [{ type: 'text', text: '好' }] })
  const script = scripted([
    { message: firstMessage, events: [...toolEvents(0, first), ...toolEvents(1, second)] },
    { message: secondMessage, events: textEvents(0, '好') },
  ])
  const { events, emit } = collect()
  const outcome = await runChatLoop(
    baseOptions({
      call: script.call,
      emit,
      toolsEnabled: false,
      sandbox: sandboxLoop(),
    })
  )

  const results = script.contexts[1].messages.filter((item) => item.role === 'toolResult')
  assert.equal(results.length, 2)
  const firstText = (results[0] as { content: { text: string }[] }).content[0].text
  const secondText = (results[1] as { content: { text: string }[] }).content[0].text
  assert.ok(firstText.startsWith(`${SANDBOX_PROMPT}\n\n`))
  assert.equal(secondText.startsWith(SANDBOX_PROMPT), false)

  // 只改给模型的文本，tool_end.output 不变
  const ends = events.filter((event_) => event_.type === 'tool_end')
  assert.equal(ends.length, 2)
  for (const end of ends) {
    if (end.type === 'tool_end') {
      assert.equal(end.output, '')
    }
  }
  assert.equal(outcome.type, 'done')
})
