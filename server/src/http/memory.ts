import type { Context, Hono } from 'hono'
import type { MemoryResponse } from '../../../shared/protocol.ts'
import {
  MAX_MEMORY_ENTRIES,
  MAX_MEMORY_TEXT,
  type MemoryFailure,
  type MemoryStore,
} from '../memory/store.ts'
import { isRecord } from '../values.ts'
import { DEFAULT_BODY_LIMIT, readJsonBody } from './body.ts'
import type { AppEnv } from './origin.ts'
import { jsonError } from './responses.ts'

/** 用户级记忆的 HTTP 路由，规则见 doc/plan/16-m5-memory.md。 */

export type MemoryRoutesDeps = {
  memory: MemoryStore
  bodyLimit?: number
}

const BAD_REQUEST_MESSAGES: Record<'empty' | 'too_long' | 'too_many', string> = {
  empty: '记忆不能为空',
  too_long: `一条记忆最多 ${MAX_MEMORY_TEXT} 个字符`,
  too_many: `最多保存 ${MAX_MEMORY_ENTRIES} 条记忆`,
}

const failureResponse = (c: Context<AppEnv>, reason: MemoryFailure): Response => {
  if (reason === 'not_found') {
    return jsonError(c, 404, '记忆不存在')
  }
  if (reason === 'broken') {
    return jsonError(c, 500, '记忆文件读不出来，没有写入', 'internal')
  }
  if (reason === 'write_failed') {
    return jsonError(c, 500, '保存记忆失败', 'internal')
  }
  return jsonError(c, 400, BAD_REQUEST_MESSAGES[reason], 'bad_request')
}

/** 请求体必须是 { text: string }，空白的文字留给存储按去掉空白后的结果判断。 */
const readTextBody = async (
  c: Context<AppEnv>,
  limit: number
): Promise<{ ok: true; text: string } | { ok: false; response: Response }> => {
  const body = await readJsonBody(c.req.raw, limit)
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
  if (!isRecord(body.value) || typeof body.value.text !== 'string') {
    return { ok: false, response: jsonError(c, 400, '请求体必须包含 text 字符串', 'bad_request') }
  }
  return { ok: true, text: body.value.text }
}

export const registerMemoryRoutes = (app: Hono<AppEnv>, deps: MemoryRoutesDeps): void => {
  const { memory } = deps
  const bodyLimit = deps.bodyLimit ?? DEFAULT_BODY_LIMIT

  app.get('/api/memory', async (c) => {
    const response: MemoryResponse = { entries: await memory.list() }
    return c.json(response)
  })

  app.post('/api/memory', async (c) => {
    const body = await readTextBody(c, bodyLimit)
    if (!body.ok) {
      return body.response
    }
    const result = await memory.add(body.text)
    if (!result.ok) {
      return failureResponse(c, result.reason)
    }
    const response: MemoryResponse = { entries: result.entries }
    return c.json(response)
  })

  app.patch('/api/memory/:id', async (c) => {
    const body = await readTextBody(c, bodyLimit)
    if (!body.ok) {
      return body.response
    }
    const result = await memory.update(c.req.param('id'), body.text)
    if (!result.ok) {
      return failureResponse(c, result.reason)
    }
    const response: MemoryResponse = { entries: result.entries }
    return c.json(response)
  })

  // 这条记忆已经不在时也返回 204；文件坏了或写不进去时 500
  app.delete('/api/memory/:id', async (c) => {
    const result = await memory.remove(c.req.param('id'))
    if (!result.ok) {
      return failureResponse(c, result.reason)
    }
    return c.body(null, 204)
  })
}
