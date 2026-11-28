import type { SSEStreamingApi } from 'hono/streaming'
import type { ChatEvent } from '../../../shared/protocol.ts'

/** SSE 帧的编码。每条 data 是一个 ChatEvent，没有 event 字段。 */
export const encodeSseData = (event: ChatEvent): string => `data: ${JSON.stringify(event)}\n\n`

/** 心跳是不带 data 的注释行。 */
export const SSE_PING = ': ping\n\n'

export type SseWriter = {
  readonly closed: boolean
  send: (event: ChatEvent) => Promise<void>
  ping: () => Promise<void>
  close: () => void
}

export const createSseWriter = (stream: SSEStreamingApi): SseWriter => {
  let closed = false
  const write = async (text: string): Promise<void> => {
    if (closed) {
      return
    }
    try {
      await stream.write(text)
    } catch {
      closed = true
    }
  }
  return {
    get closed() {
      return closed
    },
    send: (event) => write(encodeSseData(event)),
    ping: () => write(SSE_PING),
    close: () => {
      if (closed) {
        return
      }
      closed = true
      try {
        stream.close()
      } catch {
        // 连接已经断了，忽略
      }
    },
  }
}
