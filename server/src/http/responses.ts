import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { ApiErrorBody, ChatErrorKind } from '../../../shared/protocol.ts'

/** 普通接口出错时的响应体，形状见 ApiErrorBody。 */
export const jsonError = (
  c: Context,
  status: ContentfulStatusCode,
  message: string,
  kind?: ChatErrorKind
): Response => {
  const body: ApiErrorBody = kind ? { error: { message, kind } } : { error: { message } }
  return c.json(body, status)
}
