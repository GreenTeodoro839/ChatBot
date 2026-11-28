import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

/** 按 Anthropic Messages 的 SSE 格式回放的假上游，供端到端测试用。 */

export type UpstreamRequest = {
  path: string
  headers: IncomingMessage['headers']
  body: Record<string, unknown>
}

export type UpstreamContext = {
  request: UpstreamRequest
  res: ServerResponse
  /** 客户端断开（响应 close）时 resolve */
  closed: Promise<void>
}

export type UpstreamHandler = (context: UpstreamContext) => Promise<void> | void

export type FakeUpstream = {
  url: string
  requests: UpstreamRequest[]
  close: () => Promise<void>
}

export const startFakeUpstream = async (handler: UpstreamHandler): Promise<FakeUpstream> => {
  const requests: UpstreamRequest[] = []
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        chunks.push(Buffer.from(chunk as Uint8Array))
      }
      const raw = Buffer.concat(chunks).toString('utf8')
      let body: Record<string, unknown> = {}
      try {
        body = JSON.parse(raw) as Record<string, unknown>
      } catch {
        body = {}
      }
      const request: UpstreamRequest = { path: req.url ?? '/', headers: req.headers, body }
      requests.push(request)
      const closed = new Promise<void>((resolve) => {
        res.once('close', () => resolve())
      })
      await handler({ request, res, closed })
    })().catch((error: unknown) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end(error instanceof Error ? error.message : String(error))
      } else {
        res.end()
      }
    })
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}

const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache',
  connection: 'keep-alive',
}

export const writeEvent = (res: ServerResponse, event: string, data: unknown): void => {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

export const startMessage = (
  res: ServerResponse,
  model: string,
  inputTokens = 10,
  outputTokens = 1
): void => {
  writeEvent(res, 'message_start', {
    type: 'message_start',
    message: {
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    },
  })
}

const splitText = (text: string, parts = 2): string[] => {
  if (parts <= 1) {
    return [text]
  }
  const characters = [...text]
  const size = Math.max(1, Math.ceil(characters.length / parts))
  const result: string[] = []
  for (let index = 0; index < characters.length; index += size) {
    result.push(characters.slice(index, index + size).join(''))
  }
  return result
}

export type TextReplyOptions = {
  model: string
  text: string
  thinking?: string
  signature?: string
  inputTokens?: number
  outputTokens?: number
  stopReason?: 'end_turn' | 'max_tokens'
  /** 每段之间的间隔，用来模拟慢速流 */
  delayMs?: number
  parts?: number
  onChunk?: () => void
}

/** 回放一条带正文（可选思考块）的完整回复。 */
export const replyWithText = async (
  res: ServerResponse,
  options: TextReplyOptions
): Promise<void> => {
  res.writeHead(200, SSE_HEADERS)
  res.flushHeaders()
  startMessage(res, options.model, options.inputTokens, options.outputTokens)
  let index = 0
  const emitChunks = async (kind: 'thinking' | 'text', content: string): Promise<void> => {
    const chunks = splitText(content, options.parts)
    for (const chunk of chunks) {
      if (options.delayMs) {
        await sleep(options.delayMs)
      }
      if (kind === 'thinking') {
        writeEvent(res, 'content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'thinking_delta', thinking: chunk },
        })
      } else {
        writeEvent(res, 'content_block_delta', {
          type: 'content_block_delta',
          index,
          delta: { type: 'text_delta', text: chunk },
        })
      }
      options.onChunk?.()
    }
  }
  if (options.thinking !== undefined) {
    writeEvent(res, 'content_block_start', {
      type: 'content_block_start',
      index,
      content_block: { type: 'thinking', thinking: '', signature: '' },
    })
    await emitChunks('thinking', options.thinking)
    if (options.signature) {
      writeEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'signature_delta', signature: options.signature },
      })
    }
    writeEvent(res, 'content_block_stop', { type: 'content_block_stop', index })
    index += 1
  }
  writeEvent(res, 'content_block_start', {
    type: 'content_block_start',
    index,
    content_block: { type: 'text', text: '' },
  })
  await emitChunks('text', options.text)
  writeEvent(res, 'content_block_stop', { type: 'content_block_stop', index })
  writeEvent(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: options.stopReason ?? 'end_turn', stop_sequence: null },
    usage: { output_tokens: options.outputTokens ?? 5 },
  })
  writeEvent(res, 'message_stop', { type: 'message_stop' })
  res.end()
}

export const replyWithError = (res: ServerResponse, status: number, message: string): void => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message } }))
}

export type ToolCallReply = {
  id: string
  name: string
  input: unknown
  /** input_json_delta 拆成几段，默认 2 */
  parts?: number
}

export type ToolReplyOptions = {
  model: string
  toolCalls: ToolCallReply[]
  text?: string
  thinking?: string
  signature?: string
  inputTokens?: number
  outputTokens?: number
  stopReason?: 'tool_use' | 'end_turn' | 'max_tokens'
}

/** 回放一条带工具调用的回复：思考块（可选）、正文（可选）、tool_use 块。 */
export const replyWithToolUse = async (
  res: ServerResponse,
  options: ToolReplyOptions
): Promise<void> => {
  res.writeHead(200, SSE_HEADERS)
  res.flushHeaders()
  startMessage(res, options.model, options.inputTokens, options.outputTokens)
  let index = 0
  if (options.thinking !== undefined) {
    writeEvent(res, 'content_block_start', {
      type: 'content_block_start',
      index,
      content_block: { type: 'thinking', thinking: '', signature: '' },
    })
    for (const chunk of splitText(options.thinking)) {
      writeEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'thinking_delta', thinking: chunk },
      })
    }
    if (options.signature) {
      writeEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'signature_delta', signature: options.signature },
      })
    }
    writeEvent(res, 'content_block_stop', { type: 'content_block_stop', index })
    index += 1
  }
  if (options.text !== undefined && options.text !== '') {
    writeEvent(res, 'content_block_start', {
      type: 'content_block_start',
      index,
      content_block: { type: 'text', text: '' },
    })
    for (const chunk of splitText(options.text)) {
      writeEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text: chunk },
      })
    }
    writeEvent(res, 'content_block_stop', { type: 'content_block_stop', index })
    index += 1
  }
  for (const call of options.toolCalls) {
    writeEvent(res, 'content_block_start', {
      type: 'content_block_start',
      index,
      content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} },
    })
    for (const chunk of splitText(JSON.stringify(call.input), call.parts)) {
      writeEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: chunk },
      })
    }
    writeEvent(res, 'content_block_stop', { type: 'content_block_stop', index })
    index += 1
  }
  writeEvent(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: options.stopReason ?? 'tool_use', stop_sequence: null },
    usage: { output_tokens: options.outputTokens ?? 5 },
  })
  writeEvent(res, 'message_stop', { type: 'message_stop' })
  res.end()
}

/** 请求体里最后一条 tool_use 的工具名，用来区分工具循环的第二步。 */
export const lastToolName = (body: Record<string, unknown>): string | undefined => {
  const messages = Array.isArray(body.messages) ? body.messages : []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as Record<string, unknown>
    if (!Array.isArray(message.content)) {
      continue
    }
    for (let blockIndex = message.content.length - 1; blockIndex >= 0; blockIndex -= 1) {
      const block = message.content[blockIndex] as Record<string, unknown>
      if (block.type === 'tool_use' && typeof block.name === 'string') {
        return block.name
      }
    }
  }
  return undefined
}

/** 从请求体里取最后一条用户消息的文字。 */
export const lastUserText = (body: Record<string, unknown>): string => {
  const messages = Array.isArray(body.messages) ? body.messages : []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as Record<string, unknown>
    if (message.role !== 'user') {
      continue
    }
    const content = message.content
    if (typeof content === 'string') {
      return content
    }
    if (Array.isArray(content)) {
      return content
        .map((part) => {
          const block = part as Record<string, unknown>
          return block.type === 'text' && typeof block.text === 'string' ? block.text : ''
        })
        .join('')
    }
  }
  return ''
}
