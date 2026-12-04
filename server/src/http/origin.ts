import type { Context } from 'hono'
import type { HttpBindings } from '@hono/node-server'

/** 这些请求处理只跑在 Node 适配器上，绑定里有原始请求和响应。 */
export type AppEnv = {
  Bindings: HttpBindings
  /** 鉴权中间件放进去的登录用户 id；没有用户时是匿名的 default */
  Variables: { userId: string }
}

const firstHeader = (value: string | undefined): string | undefined =>
  value?.split(',')[0]?.trim() || undefined

/** 请求是否走的 HTTPS：优先看反向代理给的 X-Forwarded-Proto，其次看 TLS 套接字。 */
export const isSecureRequest = (c: Context<AppEnv>): boolean => {
  const proto = firstHeader(c.req.header('x-forwarded-proto'))
  if (proto) {
    return proto === 'https'
  }
  const socket = c.env.incoming.socket as { encrypted?: boolean }
  return socket.encrypted === true
}

/** 请求自己的源。用于和 Origin 比对。 */
export const requestOrigin = (c: Context<AppEnv>): string | null => {
  const host = firstHeader(c.req.header('x-forwarded-host')) ?? c.req.header('host')
  if (!host) {
    return null
  }
  return `${isSecureRequest(c) ? 'https' : 'http'}://${host}`
}

/** 没带 Origin 的请求（curl 这类）放行；带了就必须和请求自己的源一致。 */
export const isSameOrigin = (c: Context<AppEnv>): boolean => {
  const origin = c.req.header('origin')
  if (!origin) {
    return true
  }
  return origin === requestOrigin(c)
}

/** 登录限速用的来源地址。 */
export const clientAddress = (c: Context<AppEnv>): string =>
  c.env.incoming.socket.remoteAddress ?? 'unknown'
