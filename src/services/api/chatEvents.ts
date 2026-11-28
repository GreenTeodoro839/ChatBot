import type { ChatErrorKind, ChatEvent, JsonValue } from '../../../shared/protocol.js'

/** 后端错误类型的全集；流里的 error 事件和普通接口的 error.kind 共用。 */
const CHAT_ERROR_KINDS: readonly ChatErrorKind[] = [
  'model_not_found',
  'provider_unconfigured',
  'provider_auth',
  'rate_limited',
  'provider_error',
  'network',
  'context_overflow',
  'bad_request',
  'sandbox_unavailable',
  'search_unavailable',
  'internal',
]

export const isChatErrorKind = (value: unknown): value is ChatErrorKind =>
  typeof value === 'string' && (CHAT_ERROR_KINDS as readonly string[]).includes(value)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const fail = (event: string): never => {
  throw new Error(`Chat event "${event}" does not match the protocol`)
}

const asRecord = (value: unknown, event: string): Record<string, unknown> =>
  isRecord(value) ? value : fail(event)

const asString = (value: unknown, event: string): string =>
  typeof value === 'string' ? value : fail(event)

const asIndex = (value: unknown, event: string): number =>
  Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : fail(event)

const asNumber = (value: unknown, event: string): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fail(event)

const asNullableNumber = (value: unknown, event: string): number | null =>
  value === null ? null : asNumber(value, event)

const asArray = (value: unknown, event: string): unknown[] =>
  Array.isArray(value) ? value : fail(event)

const asStopReason = (value: unknown): 'end_turn' | 'max_tokens' | 'max_steps' =>
  value === 'end_turn' || value === 'max_tokens' || value === 'max_steps' ? value : fail('done')

const readModel = (value: unknown) => {
  const model = asRecord(value, 'model')
  return { provider: asString(model.provider, 'model'), id: asString(model.id, 'model') }
}

const readUsage = (value: Record<string, unknown>) => ({
  type: 'usage' as const,
  input: asNumber(value.input, 'usage'),
  output: asNumber(value.output, 'usage'),
  cacheRead: asNumber(value.cacheRead, 'usage'),
  cacheWrite: asNumber(value.cacheWrite, 'usage'),
  cost: asNumber(value.cost, 'usage'),
})

/**
 * 校验一条 SSE 的 data。未知事件类型返回 null，由调用方跳过；
 * 已知类型字段不正确时抛错，说明响应没有按协议返回。
 */
export const readChatEvent = (value: unknown): ChatEvent | null => {
  const event = asRecord(value, 'unknown')
  const type = asString(event.type, 'unknown')
  switch (type) {
    case 'start':
      return {
        type,
        turnId: asString(event.turnId, type),
        model: readModel(event.model),
      }
    case 'thinking_start':
    case 'thinking_end':
    case 'text_start':
    case 'text_end':
      return { type, index: asIndex(event.index, type) }
    case 'thinking_delta':
    case 'text_delta':
      return {
        type,
        index: asIndex(event.index, type),
        delta: asString(event.delta, type),
      }
    case 'tool_start':
      asRecord(event.input, type)
      return {
        type,
        index: asIndex(event.index, type),
        toolCallId: asString(event.toolCallId, type),
        tool: asString(event.tool, type),
        input: event.input as JsonValue,
      }
    case 'tool_update':
      return {
        type,
        index: asIndex(event.index, type),
        output: asString(event.output, type),
      }
    case 'tool_end': {
      const status = event.status
      if (status !== 'done' && status !== 'error' && status !== 'timeout') {
        fail(type)
      }
      return {
        type,
        index: asIndex(event.index, type),
        status: status as 'done' | 'error' | 'timeout',
        exitCode: asNullableNumber(event.exitCode, type),
        durationMs: asNumber(event.durationMs, type),
        output: asString(event.output, type),
        sources: (event.sources === null ? null : asArray(event.sources, type)) as never,
        pages: (event.pages === null ? null : asArray(event.pages, type)) as never,
      }
    }
    case 'usage':
      return readUsage(event)
    case 'title':
      return { type, title: asString(event.title, type) }
    case 'done':
      return {
        type,
        stopReason: asStopReason(event.stopReason),
        replay: asArray(event.replay, type) as Record<string, unknown>[],
        files: asArray(event.files, type) as { path: string; size: number; mtime: number }[],
      }
    case 'memory':
      return {
        type,
        added: asArray(event.added, type) as never,
        updated: asArray(event.updated, type) as never,
        deleted: asArray(event.deleted, type) as never,
      }
    case 'error': {
      if (!isChatErrorKind(event.kind)) {
        fail(type)
      }
      return { type, kind: event.kind as ChatErrorKind, message: asString(event.message, type) }
    }
    default:
      // 不认识的事件直接跳过，允许后端先加新事件。
      return null
  }
}
