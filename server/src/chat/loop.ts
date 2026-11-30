import {
  validateToolCall,
  type Api,
  type AssistantMessage,
  type Context,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type Tool,
  type ToolCall,
  type ToolResultMessage,
  type Usage,
} from '@earendil-works/pi-ai'
import type { JsonValue, ReplayItem, ToolStatus } from '../../../shared/protocol.ts'
import { SearchTimeoutError, type SearchAdapter } from '../search/types.ts'
import {
  isSandboxTool,
  SANDBOX_TOOL_NAMES,
  toToolDefinition,
  type ChatTool,
  type SandboxContext,
  type ToolOutcome,
} from '../tools/index.ts'
import { MEMORY_TOOL_NAMES } from '../tools/memory.ts'
import { SANDBOX_PROMPT } from '../tools/sandbox.ts'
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

/** 这一轮沙箱的模式和会话信息。沙箱不可用的轮次不传。 */
export type LoopSandbox = {
  /** hint 只声明 create_sandbox；full 声明四个工具。用过一个沙箱工具后都切到 full */
  mode: 'hint' | 'full'
  context: Omit<SandboxContext, 'activate'>
}

export type LoopOptions = {
  call: StreamCall
  model: Model<Api>
  context: Context
  options: SimpleStreamOptions
  /** 工具定义。联网开着、沙箱开着，或者消息里已经引用过工具时，才声明给模型 */
  tools: ChatTool[]
  /** 这一轮的联网开关。关着时模型调用联网工具只回一条错误结果，不发事件 */
  toolsEnabled: boolean
  /** 记忆开关打开时声明三个只读历史检索工具 */
  memoryTools?: boolean
  /** 这一轮的沙箱。不传表示沙箱不可用 */
  sandbox?: LoopSandbox
  search: SearchAdapter | null
  emit: Emit
  idle?: IdleGuard
  /** 每次调模型结束后调用一次，成功、失败、中止都算；用来把这一轮写到盘上 */
  afterModelRequest?: () => Promise<void> | void
  signal: AbortSignal
  /** 单轮最多调几次模型，不写时 32 */
  maxSteps?: number
  /** 把密钥从工具错误里抹掉 */
  redact?: (text: string) => string
  now?: () => number
}

export type LoopOutcome =
  | {
      type: 'done'
      stopReason: LoopStopReason
      replay: ReplayItem[]
      usage: Usage
      /** 这一轮执行过沙箱工具，上层据此去列本轮产出的文件 */
      sandboxUsed: boolean
    }
  | { type: 'error'; message: AssistantMessage }
  /** 搜索密钥无效或余额不足，这一轮直接结束 */
  | { type: 'search_unavailable'; message: string }
  /** 沙箱不可用，这一轮直接结束 */
  | { type: 'sandbox_unavailable'; message: string }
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
  exitCode: null,
})

/** 达到步数上限的那一步，工具结果末尾带上这句，让模型下一步直接给结论。 */
export const MAX_STEPS_NOTE = '已达到单轮步数上限，请根据已有的信息直接回答，不要再调用工具。'

const TOOLS_OFF_TEXT = '用户关闭了联网搜索，这个工具没有执行。'
const SANDBOX_OFF_TEXT = '沙箱不可用，这个工具没有执行。'

const WEB_TOOL_NAMES = ['web_search', 'web_fetch'] as const
const WEB_TOOL_SET: ReadonlySet<string> = new Set(WEB_TOOL_NAMES)

/** 消息里出现过的工具名：模型的工具调用块和工具结果里的 toolName。 */
export const referencedToolNames = (messages: Message[]): Set<string> => {
  const names = new Set<string>()
  for (const message of messages) {
    if (message.role === 'toolResult') {
      names.add(message.toolName)
    } else if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type === 'toolCall') {
          names.add(block.name)
        }
      }
    }
  }
  return names
}

/**
 * 每个工具输出增量的节流：距上次转发至少 100 毫秒，或者攒够 4 KB 才发。
 * 事件按顺序串成一条链，收尾前等它跑完。
 */
const createUpdateThrottle = (index: number, emit: Emit, now: () => number) => {
  let buffer = ''
  let lastForward = Number.NEGATIVE_INFINITY
  let chain: Promise<void> = Promise.resolve()
  const forward = (): void => {
    if (buffer === '') {
      return
    }
    const chunk = buffer
    buffer = ''
    lastForward = now()
    chain = chain.then(async () => emit({ type: 'tool_update', index, output: chunk }))
  }
  return {
    push: (chunk: string): void => {
      if (chunk === '') {
        return
      }
      buffer += chunk
      if (now() - lastForward >= 100 || Buffer.byteLength(buffer, 'utf8') >= 4096) {
        forward()
      }
    },
    settle: async (): Promise<void> => {
      await chain
    },
  }
}

export const runChatLoop = async (loop: LoopOptions): Promise<LoopOutcome> => {
  const maxSteps = loop.maxSteps ?? DEFAULT_MAX_STEPS
  const now = loop.now ?? Date.now
  const redact = loop.redact ?? ((text: string) => text)
  const allocator = createIndexAllocator()
  const definitions: Tool[] = loop.tools.map(toToolDefinition)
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
  /** 模型以 length 结束却带着工具调用之后，下一步是最后一步，让它直接给出结论 */
  let conclude = false
  /** 这一步的工具结果末尾要不要带一句说明 */
  let note = ''
  /** 沙箱模式。用过一个沙箱工具后就切到 full，这一轮剩下的步骤都声明四个工具 */
  let sandboxMode: 'off' | 'hint' | 'full' = loop.sandbox?.mode ?? 'off'
  const sandbox: SandboxContext | null = loop.sandbox
    ? {
        ...loop.sandbox.context,
        activate: () => {
          sandboxMode = 'full'
        },
      }
    : null
  let sandboxUsed = false
  /** 工作区说明有没有交给模型。完整模式的系统提示词里本来就有。 */
  let sandboxDescriptionDelivered = loop.sandbox?.mode === 'full'

  /** 这一轮允许声明的工具：联网按开关，沙箱按模式。 */
  const enabledToolNames = (): Set<string> => {
    const names = new Set<string>()
    if (loop.toolsEnabled) {
      for (const name of WEB_TOOL_NAMES) {
        names.add(name)
      }
    }
    if (sandboxMode === 'hint') {
      names.add('create_sandbox')
    } else if (sandboxMode === 'full') {
      for (const name of SANDBOX_TOOL_NAMES) {
        // 完整模式里沙箱已经可用，create_sandbox 只在提示模式声明
        if (name !== 'create_sandbox') {
          names.add(name)
        }
      }
    }
    if (loop.memoryTools === true) {
      for (const name of MEMORY_TOOL_NAMES) {
        names.add(name)
      }
    }
    return names
  }

  const appendToolResult = (call: ToolCall, outcome: ToolOutcome): void => {
    const result: ToolResultMessage = {
      role: 'toolResult',
      toolCallId: call.id,
      toolName: call.name,
      content: [{ type: 'text', text: outcome.content + note }],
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
    const limitReached = steps >= maxSteps
    const finalStep = limitReached || conclude
    note = ''
    // 声明这一轮启用的工具，加上消息里已经引用过的工具。模型看到过工具调用、请求里却没有声明，
    // 就会照着格式把调用写成正文，所以到最后一步也不撤掉工具定义，改为在工具结果里写明直接回答。
    const enabled = enabledToolNames()
    const referenced = referencedToolNames(messages)
    const declared = definitions.filter(
      (definition) => enabled.has(definition.name) || referenced.has(definition.name)
    )
    const context: Context = {
      ...(loop.context.systemPrompt === undefined
        ? {}
        : { systemPrompt: loop.context.systemPrompt }),
      messages,
      ...(declared.length > 0 ? { tools: declared } : {}),
    }

    // 每次调模型结束都写一次盘，正文输出的过程中不写。finally 保证抛错时也写。
    const outcome = await (async () => {
      try {
        return await streamTurn(
          loop.call,
          loop.model,
          context,
          loop.options,
          loop.emit,
          loop.idle,
          allocator
        )
      } finally {
        await loop.afterModelRequest?.()
      }
    })()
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

    if (finalStep) {
      for (const { call } of calls) {
        appendToolResult(
          call,
          emptyOutcome(
            call.name,
            'error',
            limitReached ? '达到单轮步数上限，没有执行这个工具。' : '这一步不再执行工具调用。'
          )
        )
      }
      return {
        type: 'done',
        stopReason: limitReached ? 'max_steps' : doneStopReason(message.stopReason),
        replay,
        usage,
        sandboxUsed,
      }
    }
    if (calls.length === 0) {
      return {
        type: 'done',
        stopReason: doneStopReason(message.stopReason),
        replay,
        usage,
        sandboxUsed,
      }
    }
    if (message.stopReason === 'length') {
      // 参数可能被截断，不执行。给每个调用返回一条错误结果，下一步是最后一步，让模型直接给出结论。
      for (const { call } of calls) {
        appendToolResult(
          call,
          emptyOutcome(
            call.name,
            'error',
            '模型输出达到长度上限，工具参数可能不完整，没有执行。请根据已有的信息直接回答。'
          )
        )
      }
      conclude = true
      steps += 1
      continue
    }

    // 这一步执行完就到步数上限：在工具结果里写明，下一步是最后一步
    note = steps + 1 >= maxSteps ? `\n\n${MAX_STEPS_NOTE}` : ''

    for (const { call, contentIndex } of calls) {
      if (loop.signal.aborted) {
        return { type: 'aborted' }
      }
      const index = allocator.indexOf(contentIndex)

      // 没声明的工具被模型调用时，不发事件，只回一条错误结果。
      // 沙箱不可用和联网关着分开说，模型才知道是什么原因。
      if (isSandboxTool(call.name)) {
        if (sandbox === null) {
          appendToolResult(call, emptyOutcome(call.name, 'error', SANDBOX_OFF_TEXT))
          continue
        }
      } else if (WEB_TOOL_SET.has(call.name) && !loop.toolsEnabled) {
        appendToolResult(call, emptyOutcome(call.name, 'error', TOOLS_OFF_TEXT))
        continue
      }
      let input: JsonValue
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

      if (isSandboxTool(call.name)) {
        sandboxUsed = true
      }
      const throttle = createUpdateThrottle(index, loop.emit, now)
      const started = performance.now()
      let result: ToolOutcome
      try {
        result = await tool.execute(
          call,
          { signal: loop.signal, search: loop.search, cite, redact, sandbox },
          throttle.push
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
      // 先等节流链里的 tool_update 发完，再发 tool_end
      await throttle.settle()

      await loop.emit({
        type: 'tool_end',
        index,
        status: result.status,
        exitCode: result.exitCode,
        durationMs: Math.round(performance.now() - started),
        output: result.output,
        sources: result.sources,
        pages: result.pages,
      })
      if (loop.signal.aborted) {
        return { type: 'aborted' }
      }
      // 密钥或沙箱层面的问题交给上层发 error，不再把结果交给模型
      if (result.fatal) {
        return result.fatal.kind === 'sandbox_unavailable'
          ? { type: 'sandbox_unavailable', message: result.fatal.message }
          : { type: 'search_unavailable', message: result.fatal.message }
      }
      // 提示模式下，模型没先创建沙箱、直接用了别的沙箱工具时，系统提示词里只有那一句提示。
      // 在第一个完成的沙箱工具结果前面补上工作区说明，这一轮后面就不用再补。
      // create_sandbox 的结果本身带着说明；它失败时留着，等下一个沙箱工具补。
      if (call.name === 'create_sandbox') {
        if (result.status === 'done') {
          sandboxDescriptionDelivered = true
        }
      } else if (isSandboxTool(call.name) && !sandboxDescriptionDelivered) {
        result = { ...result, content: `${SANDBOX_PROMPT}\n\n${result.content}` }
        sandboxDescriptionDelivered = true
      }
      appendToolResult(call, result)
    }
    steps += 1
  }
}
