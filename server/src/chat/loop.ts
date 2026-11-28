import {
  validateToolCall,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
  type SimpleStreamOptions,
  type Tool,
  type ToolCall,
  type ToolResultMessage,
  type Usage,
} from '@earendil-works/pi-ai'
import type { JsonValue, ReplayItem, ToolStatus } from '../../../shared/protocol.ts'
import { SearchTimeoutError, type SearchAdapter } from '../search/types.ts'
import { toToolDefinition, type ChatTool, type ToolOutcome } from '../tools/index.ts'
import {
  createIndexAllocator,
  doneStopReason,
  streamTurn,
  toReplay,
  type Emit,
  type IdleGuard,
  type StreamCall,
} from './stream.ts'

/** 带工具调用的一轮：调模型、执行工具、把结果追加回上下文，直到模型给出回答。 */

export const DEFAULT_MAX_STEPS = 32

export type LoopStopReason = 'end_turn' | 'max_tokens' | 'max_steps'

export type LoopOptions = {
  call: StreamCall
  model: Model<Api>
  context: Context
  options: SimpleStreamOptions
  /** 这一轮可用的工具；null 表示不给模型任何工具 */
  tools: ChatTool[] | null
  search: SearchAdapter | null
  emit: Emit
  idle?: IdleGuard
  signal: AbortSignal
  /** 单轮最多调几次模型，不写时 32 */
  maxSteps?: number
  /** 把密钥从工具错误里抹掉 */
  redact?: (text: string) => string
  now?: () => number
}

export type LoopOutcome =
  | { type: 'done'; stopReason: LoopStopReason; replay: ReplayItem[]; usage: Usage }
  | { type: 'error'; message: AssistantMessage }
  /** 搜索密钥无效或余额不足，这一轮直接结束 */
  | { type: 'search_unavailable'; message: string }
  | { type: 'aborted' }
  | { type: 'idle' }

const emptyUsage = (): Usage => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
})

const addUsage = (total: Usage, usage: Usage): Usage => ({
  input: total.input + usage.input,
  output: total.output + usage.output,
  cacheRead: total.cacheRead + usage.cacheRead,
  cacheWrite: total.cacheWrite + usage.cacheWrite,
  totalTokens: total.totalTokens + usage.totalTokens,
  cost: {
    input: total.cost.input + usage.cost.input,
    output: total.cost.output + usage.cost.output,
    cacheRead: total.cost.cacheRead + usage.cost.cacheRead,
    cacheWrite: total.cost.cacheWrite + usage.cost.cacheWrite,
    total: total.cost.total + usage.cost.total,
  },
})

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** 没真正执行工具时补的结果，形状跟工具自己的失败结果一致。 */
const emptyOutcome = (toolName: string, status: ToolStatus, text: string): ToolOutcome => ({
  status,
  content: text,
  output: text,
  sources: toolName === 'web_search' ? [] : null,
  pages: toolName === 'web_fetch' ? [] : null,
})

export const runChatLoop = async (loop: LoopOptions): Promise<LoopOutcome> => {
  const maxSteps = loop.maxSteps ?? DEFAULT_MAX_STEPS
  const now = loop.now ?? Date.now
  const redact = loop.redact ?? ((text: string) => text)
  const allocator = createIndexAllocator()
  const definitions: Tool[] = loop.tools === null ? [] : loop.tools.map(toToolDefinition)
  const messages = [...loop.context.messages]
  const replay: ReplayItem[] = []

  // 来源编号：一轮之内全局递增，同一个网址只编一次
  const citations = new Map<string, number>()
  let nextCitation = 1
  const cite = (url: string): number => {
    const existing = citations.get(url)
    if (existing !== undefined) {
      return existing
    }
    const number = nextCitation
    nextCitation += 1
    citations.set(url, number)
    return number
  }

  let usage = emptyUsage()
  let steps = 0
  /** 模型以 length 结束却带着工具调用之后，下一步不带工具，让它直接给出结论 */
  let conclude = false

  const appendToolResult = (call: ToolCall, outcome: ToolOutcome): void => {
    const result: ToolResultMessage = {
      role: 'toolResult',
      toolCallId: call.id,
      toolName: call.name,
      content: [{ type: 'text', text: outcome.content }],
      isError: outcome.status !== 'done',
      timestamp: now(),
    }
    messages.push(result)
    replay.push(result as unknown as ReplayItem)
  }

  for (;;) {
    if (loop.signal.aborted) {
      return { type: 'aborted' }
    }
    const finalStep = steps >= maxSteps || conclude
    // 达到步数上限的最后一步、被输出上限截断后的下一步、关着联网时，都不带工具
    const context: Context = {
      ...(loop.context.systemPrompt === undefined
        ? {}
        : { systemPrompt: loop.context.systemPrompt }),
      messages,
      ...(finalStep || loop.tools === null ? {} : { tools: definitions }),
    }

    const outcome = await streamTurn(
      loop.call,
      loop.model,
      context,
      loop.options,
      loop.emit,
      loop.idle,
      allocator
    )
    if (outcome.type !== 'done') {
      return outcome
    }
    if (loop.signal.aborted) {
      return { type: 'aborted' }
    }

    const message = outcome.message
    usage = addUsage(usage, message.usage)
    replay.push(...toReplay(message))
    messages.push(message)

    const calls: { call: ToolCall; contentIndex: number }[] = []
    message.content.forEach((block, contentIndex) => {
      if (block.type === 'toolCall') {
        calls.push({ call: block, contentIndex })
      }
    })

    const limitReached = steps >= maxSteps
    if (finalStep) {
      for (const { call } of calls) {
        appendToolResult(
          call,
          emptyOutcome(
            call.name,
            'error',
            limitReached
              ? '达到单轮步数上限，没有执行这个工具。'
              : '这一步不带工具，没有执行这个调用。'
          )
        )
      }
      return {
        type: 'done',
        stopReason: limitReached ? 'max_steps' : doneStopReason(message.stopReason),
        replay,
        usage,
      }
    }
    if (calls.length === 0) {
      return { type: 'done', stopReason: doneStopReason(message.stopReason), replay, usage }
    }
    if (message.stopReason === 'length') {
      // 参数可能被截断，不执行。给每个调用返回一条错误结果，下一步不带工具，让模型直接给出结论。
      for (const { call } of calls) {
        appendToolResult(
          call,
          emptyOutcome(call.name, 'error', '模型输出达到长度上限，工具参数可能不完整，没有执行。')
        )
      }
      conclude = true
      steps += 1
      continue
    }

    for (const { call, contentIndex } of calls) {
      if (loop.signal.aborted) {
        return { type: 'aborted' }
      }
      const index = allocator.indexOf(contentIndex)

      let input: JsonValue
      if (loop.tools === null) {
        appendToolResult(call, emptyOutcome(call.name, 'error', '这一轮没有启用工具。'))
        continue
      }
      try {
        input = validateToolCall(definitions, call) as JsonValue
      } catch (error) {
        appendToolResult(call, emptyOutcome(call.name, 'error', redact(reasonOf(error))))
        continue
      }
      const tool = loop.tools.find((item) => item.name === call.name)
      if (!tool) {
        appendToolResult(call, emptyOutcome(call.name, 'error', `没有工具 ${call.name}。`))
        continue
      }

      await loop.emit({
        type: 'tool_start',
        index,
        toolCallId: call.id,
        tool: call.name,
        input,
      })
      if (loop.signal.aborted) {
        return { type: 'aborted' }
      }

      const started = performance.now()
      let result: ToolOutcome
      try {
        result = await tool.execute(
          call,
          { signal: loop.signal, search: loop.search, cite, redact },
          () => undefined
        )
      } catch (error) {
        // 用户停止或看门狗中止：不补 tool_end，直接结束
        if (loop.signal.aborted) {
          return { type: 'aborted' }
        }
        const text = redact(reasonOf(error)) || '工具执行失败'
        result = emptyOutcome(
          call.name,
          error instanceof SearchTimeoutError ? 'timeout' : 'error',
          text
        )
      }
      if (loop.signal.aborted) {
        return { type: 'aborted' }
      }

      await loop.emit({
        type: 'tool_end',
        index,
        status: result.status,
        exitCode: null,
        durationMs: Math.round(performance.now() - started),
        output: result.output,
        sources: result.sources,
        pages: result.pages,
      })
      if (loop.signal.aborted) {
        return { type: 'aborted' }
      }
      // 密钥层面的问题交给上层发 error，不再把结果交给模型
      if (result.fatal) {
        return { type: 'search_unavailable', message: result.fatal.message }
      }
      appendToolResult(call, result)
    }
    steps += 1
  }
}
