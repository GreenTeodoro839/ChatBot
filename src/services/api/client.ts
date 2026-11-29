import type {
  ApiErrorBody,
  ChatCommand,
  ChatErrorKind,
  ChatEvent,
} from '../../../shared/protocol.js'
import { isChatErrorKind, readChatEvent } from './chatEvents.js'
import { readServerSentEvents } from './sse.js'

/** 请求失败的类型：受理前的 HTTP 错误、网络不通、响应不符合协议、流在 done 之前断开。 */
export type ApiErrorKind = 'http' | 'network' | 'protocol' | 'disconnected'

export class ApiError extends Error {
  constructor(
    readonly kind: ApiErrorKind,
    message: string,
    /** HTTP 错误的状态码 */
    readonly status?: number,
    /** 响应体里的 error.kind，只有后端给出时才带 */
    readonly serverKind?: ChatErrorKind
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/** 任何接口返回 401 时由 auth 模块把界面切回登录页；登录接口本身不触发。 */
let unauthorizedHandler: (() => void) | null = null

export const setUnauthorizedHandler = (handler: () => void) => {
  unauthorizedHandler = handler
}

const isErrorBody = (value: unknown): value is ApiErrorBody =>
  typeof value === 'object' &&
  value !== null &&
  'error' in value &&
  typeof (value as ApiErrorBody).error?.message === 'string'

const readErrorResponse = async (response: Response): Promise<ApiError> => {
  const text = await response.text().catch(() => '')
  let message = text || response.statusText || `HTTP ${response.status}`
  let serverKind: ChatErrorKind | undefined
  try {
    const body: unknown = JSON.parse(text)
    if (isErrorBody(body)) {
      message = body.error.message
      if (isChatErrorKind(body.error.kind)) {
        serverKind = body.error.kind
      }
    }
  } catch {
    // 非 JSON 响应体直接展示原文
  }
  return new ApiError('http', message, response.status, serverKind)
}

/**
 * 同源 /api 请求，带 Cookie。非 2xx 转成 ApiError；401 同时通知 auth 切回登录页，
 * 登录接口用 allowUnauthorized 关掉这个通知，把口令错误留给登录页展示。
 */
export const request = async (
  path: string,
  init: RequestInit = {},
  { allowUnauthorized = false }: { allowUnauthorized?: boolean } = {}
): Promise<Response> => {
  let response: Response
  try {
    response = await fetch(path, { credentials: 'same-origin', ...init })
  } catch (error) {
    if (init.signal?.aborted) {
      throw error
    }
    throw new ApiError('network', error instanceof Error ? error.message : String(error))
  }
  if (!response.ok) {
    const failure = await readErrorResponse(response)
    if (response.status === 401 && !allowUnauthorized) {
      unauthorizedHandler?.()
    }
    throw failure
  }
  return response
}

export const getJson = async <T>(path: string, signal?: AbortSignal): Promise<T> => {
  const response = await request(path, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  })
  return (await response.json()) as T
}

export const postJson = (
  path: string,
  body: unknown,
  { signal, allowUnauthorized = false }: { signal?: AbortSignal; allowUnauthorized?: boolean } = {}
): Promise<Response> =>
  request(
    path,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal,
    },
    { allowUnauthorized }
  )

/**
 * 读取一条聊天 SSE 响应，逐个产出校验过的 ChatEvent。收到 done 或 error 后结束；
 * 流在没有 done 的情况下结束说明连接被提前断开，报告为 disconnected。
 */
async function* readChatStream(response: Response, signal: AbortSignal): AsyncGenerator<ChatEvent> {
  const contentType = response.headers.get('Content-Type') ?? ''
  if (!response.body || !contentType.includes('text/event-stream')) {
    throw new ApiError('protocol', `Unexpected response type: ${contentType || 'unknown'}`)
  }
  try {
    for await (const { data } of readServerSentEvents(response.body, signal)) {
      let payload: unknown
      try {
        payload = JSON.parse(data)
      } catch {
        throw new ApiError('protocol', 'Malformed SSE data')
      }
      let event: ChatEvent | null
      try {
        event = readChatEvent(payload)
      } catch (error) {
        throw new ApiError('protocol', error instanceof Error ? error.message : String(error))
      }
      if (!event) {
        continue
      }
      yield event
      if (event.type === 'done' || event.type === 'error') {
        return
      }
    }
  } catch (error) {
    if (signal.aborted || error instanceof ApiError) {
      throw error
    }
    // 连接在读完之前被重置或掐断：readServerSentEvents 的读取会抛出网络错误
    throw new ApiError('disconnected', error instanceof Error ? error.message : String(error))
  }
  throw new ApiError('disconnected', 'The stream ended before the turn finished')
}

/** POST /api/chat：把用户的一次操作交给后端，边收边产出这一轮的事件。 */
export async function* streamChat(
  body: ChatCommand,
  signal: AbortSignal
): AsyncGenerator<ChatEvent> {
  const response = await request('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(body),
    signal,
  })
  yield* readChatStream(response, signal)
}

/**
 * GET /api/sessions/:id/stream：接上这个会话正在进行的生成。
 * 没有进行中的一轮时后端返回 404，由调用方决定重新读取会话。
 */
export async function* streamSession(
  sessionId: string,
  signal: AbortSignal
): AsyncGenerator<ChatEvent> {
  const response = await request(`/api/sessions/${encodeURIComponent(sessionId)}/stream`, {
    method: 'GET',
    headers: { Accept: 'text/event-stream' },
    signal,
  })
  yield* readChatStream(response, signal)
}

/** POST /api/chat/:turnId/stop；没有这一轮时后端返回 404，调用方按已停止处理 */
export const stopChat = async (turnId: string): Promise<void> => {
  await request(`/api/chat/${encodeURIComponent(turnId)}/stop`, {
    method: 'POST',
    keepalive: true,
  }).catch((error: unknown) => {
    // 这一轮已经结束或流已关闭时不需要提示
    if (error instanceof ApiError && error.status === 404) {
      return
    }
    throw error
  })
}
