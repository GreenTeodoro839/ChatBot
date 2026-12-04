import type { Context, Hono } from 'hono'
import type { UsersResponse } from '../../../shared/users.ts'
import { DEFAULT_BODY_LIMIT, readJsonBody } from '../http/body.ts'
import type { AppEnv } from '../http/origin.ts'
import { jsonError } from '../http/responses.ts'
import type { UserStore } from '../users/store.ts'
import { isRecord } from '../values.ts'

/**
 * 管理后台的登录用户接口。挂在 /admin/api 下，走已有的管理员鉴权中间件；
 * 类型见 shared/users.ts，规则见 doc/plan/29-multi-user.md。
 * 口令只在请求体里出现，响应和日志都不带它。
 */

export type AdminUserScopes = {
  activeTurns: () => number
  purge: (userId: string) => Promise<void>
  closeAnonymous: () => Promise<void>
}

export type AdminUserRoutesDeps = {
  users: UserStore
  scopes: AdminUserScopes
}

const BODY_LIMIT = DEFAULT_BODY_LIMIT

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const readObjectBody = async (
  c: Context<AppEnv>
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> => {
  const body = await readJsonBody(c.req.raw, BODY_LIMIT)
  if (!body.ok) {
    return {
      ok: false,
      response: jsonError(
        c,
        body.status,
        body.message,
        body.status === 400 ? 'bad_request' : undefined
      ),
    }
  }
  if (!isRecord(body.value)) {
    return { ok: false, response: jsonError(c, 400, '请求体必须是对象', 'bad_request') }
  }
  return { ok: true, value: body.value }
}

export const registerAdminUserRoutes = (app: Hono<AppEnv>, deps: AdminUserRoutesDeps): void => {
  const { users, scopes } = deps

  const response = (): UsersResponse => ({
    loginRequired: users.count() > 0,
    users: users.list(),
  })

  app.get('/api/users', (c) => c.json(response()))

  app.post('/api/users', async (c) => {
    const body = await readObjectBody(c)
    if (!body.ok) {
      return body.response
    }
    if (typeof body.value.name !== 'string' || typeof body.value.password !== 'string') {
      return jsonError(c, 400, '请求体必须包含 name 和 password 字符串', 'bad_request')
    }
    const first = users.count() === 0
    const result = await users.add({ name: body.value.name, password: body.value.password })
    if (!result.ok) {
      return jsonError(
        c,
        result.status,
        result.message,
        result.status === 400 ? 'bad_request' : undefined
      )
    }
    // 第一个用户创建后，匿名的 default 不再打开；目录保留，方便手动接旧对话
    if (first) {
      try {
        await scopes.closeAnonymous()
      } catch (error) {
        return jsonError(c, 500, `用户已添加，但关闭匿名用户失败：${messageOf(error)}`)
      }
    }
    return c.json(response())
  })

  app.patch('/api/users/:id', async (c) => {
    const body = await readObjectBody(c)
    if (!body.ok) {
      return body.response
    }
    if (typeof body.value.name !== 'string') {
      return jsonError(c, 400, '请求体必须包含 name 字符串', 'bad_request')
    }
    const result = await users.rename(c.req.param('id'), body.value.name)
    if (!result.ok) {
      return jsonError(
        c,
        result.status,
        result.message,
        result.status === 400 ? 'bad_request' : undefined
      )
    }
    return c.json(response())
  })

  app.put('/api/users/:id/password', async (c) => {
    const body = await readObjectBody(c)
    if (!body.ok) {
      return body.response
    }
    if (typeof body.value.password !== 'string') {
      return jsonError(c, 400, '请求体必须包含 password 字符串', 'bad_request')
    }
    // 进行中的生成不受影响；下一次请求会用新令牌的哈希重新验签
    const result = await users.setPassword(c.req.param('id'), body.value.password)
    if (!result.ok) {
      return jsonError(
        c,
        result.status,
        result.message,
        result.status === 400 ? 'bad_request' : undefined
      )
    }
    return c.json(response())
  })

  app.delete('/api/users/:id', async (c) => {
    const id = c.req.param('id')
    // 先从 users.json 里去掉：这一步成功后，这个用户的 Cookie 和 Bearer 立刻失效
    const result = await users.remove(id)
    if (!result.ok) {
      return jsonError(
        c,
        result.status,
        result.message,
        result.status === 400 ? 'bad_request' : undefined
      )
    }
    try {
      await scopes.purge(id)
    } catch (error) {
      return jsonError(c, 500, `用户已删除，但${messageOf(error)}`)
    }
    return c.json(response())
  })
}
