import type { Context, Hono } from 'hono'
import type { MemoryClearScope, MemoryEntry, MemoryResponse } from '../../../shared/protocol.ts'
import type { CommitFailure } from '../memory/auto-store.ts'
import type { MemoryRuntime } from '../memory/runtime.ts'
import { runScheduledDistill } from '../memory/scheduler.ts'
import { MAX_MEMORY_ENTRIES, MAX_MEMORY_TEXT, type MemoryFailure } from '../memory/store.ts'
import type { MemoryState } from '../memory/types.ts'
import { loadAllSessions } from '../storage/sessions.ts'
import type { UserScope } from '../users/scope.ts'
import { isRecord } from '../values.ts'
import { DEFAULT_BODY_LIMIT, readJsonBody } from './body.ts'
import type { AppEnv } from './origin.ts'
import { jsonError } from './responses.ts'

/**
 * 用户级记忆的 HTTP 路由，规则见 doc/plan/16-m5-memory.md 和 doc/plan/25-auto-memory.md。
 * entries 是 M5 手动设定，profile 是自动整理出的动态画像，两者共用 /api/memory。
 * 每个登录用户只读自己的 memory/ 和自己的会话。
 */

/** 手动编辑动态画像最多多少个字符（按 Unicode 码点）。 */
export const MAX_MEMORY_PROFILE = 2000

export type MemoryRoutesDeps = {
  /** 每个请求的登录用户；记忆和会话都只碰这个用户的那一份 */
  scope: (c: Context<AppEnv>) => UserScope
  /** 蒸馏模型和调度设置；config.memory 没配置或模型找不到时为 null。传函数时每次请求取最新值。 */
  runtime?: MemoryRuntime | (() => MemoryRuntime | null) | null
  bodyLimit?: number
  now?: () => number
  log?: (message: string) => void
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

const commitFailure = (c: Context<AppEnv>, reason: CommitFailure): Response => {
  if (reason === 'stale') {
    return jsonError(c, 409, '记忆刚刚被修改，请重试', 'bad_request')
  }
  return jsonError(c, 500, '保存记忆失败', 'internal')
}

const responseOf = (state: MemoryState, entries: MemoryEntry[]): MemoryResponse => ({
  enabled: state.enabled,
  entries,
  profile: state.profile,
  updatedAt: state.updatedAt,
})

/** 请求体必须是一个 JSON 对象。 */
const readObjectBody = async (
  c: Context<AppEnv>,
  limit: number
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> => {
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
  if (!isRecord(body.value)) {
    return { ok: false, response: jsonError(c, 400, '请求体必须是对象', 'bad_request') }
  }
  return { ok: true, value: body.value }
}

/** 请求体必须是 { text: string }，空白的文字留给存储按去掉空白后的结果判断。 */
const readTextBody = async (
  c: Context<AppEnv>,
  limit: number
): Promise<{ ok: true; text: string } | { ok: false; response: Response }> => {
  const body = await readObjectBody(c, limit)
  if (!body.ok) {
    return body
  }
  if (typeof body.value.text !== 'string') {
    return { ok: false, response: jsonError(c, 400, '请求体必须包含 text 字符串', 'bad_request') }
  }
  return { ok: true, text: body.value.text }
}

export const registerMemoryRoutes = (app: Hono<AppEnv>, deps: MemoryRoutesDeps): void => {
  const { scope } = deps
  const resolveRuntime = (): MemoryRuntime | null =>
    typeof deps.runtime === 'function' ? deps.runtime() : (deps.runtime ?? null)
  const bodyLimit = deps.bodyLimit ?? DEFAULT_BODY_LIMIT
  const now = deps.now ?? Date.now
  const log = deps.log ?? (() => undefined)
  const allSessions = (userScope: UserScope) => loadAllSessions(userScope.sessions)

  app.get('/api/memory', async (c) => {
    const { memory, autoMemory } = scope(c)
    const state = await autoMemory.state()
    return c.json(responseOf(state, await memory.list()))
  })

  app.post('/api/memory', async (c) => {
    const body = await readTextBody(c, bodyLimit)
    if (!body.ok) {
      return body.response
    }
    const { memory, autoMemory } = scope(c)
    const result = await memory.add(body.text)
    if (!result.ok) {
      return failureResponse(c, result.reason)
    }
    return c.json(responseOf(await autoMemory.state(), result.entries))
  })

  // 这个静态路径必须排在 PATCH /api/memory/:id 前面；记忆 id 是十六进制，不会撞上。
  app.patch('/api/memory/settings', async (c) => {
    const body = await readObjectBody(c, bodyLimit)
    if (!body.ok) {
      return body.response
    }
    if (typeof body.value.enabled !== 'boolean') {
      return jsonError(c, 400, '请求体必须包含 enabled 布尔值', 'bad_request')
    }
    const enabled = body.value.enabled
    const userScope = scope(c)
    const { memory, autoMemory } = userScope
    const current = await autoMemory.state()
    if (current.enabled === enabled) {
      return c.json(responseOf(current, await memory.list()))
    }
    // 从关到开时把全部现有会话的水位推进到最新，关闭期间的内容不会被追溯蒸馏
    const result = await autoMemory.setEnabled(enabled, allSessions(userScope))
    if (!result.ok) {
      return commitFailure(c, result.reason)
    }
    return c.json(responseOf(result.state, await memory.list()))
  })

  app.put('/api/memory/profile', async (c) => {
    const body = await readObjectBody(c, bodyLimit)
    if (!body.ok) {
      return body.response
    }
    if (typeof body.value.profile !== 'string') {
      return jsonError(c, 400, '请求体必须包含 profile 字符串', 'bad_request')
    }
    const profile = body.value.profile.trim()
    if ([...profile].length > MAX_MEMORY_PROFILE) {
      return jsonError(c, 400, `画像最多 ${MAX_MEMORY_PROFILE} 个字符`, 'bad_request')
    }
    const { memory, autoMemory } = scope(c)
    const result = await autoMemory.manualEdit(profile)
    if (!result.ok) {
      return commitFailure(c, result.reason)
    }
    return c.json(responseOf(result.state, await memory.list()))
  })

  app.post('/api/memory/clear', async (c) => {
    const body = await readObjectBody(c, bodyLimit)
    if (!body.ok) {
      return body.response
    }
    const scopeValue = body.value.scope
    if (scopeValue !== 'auto' && scopeValue !== 'all') {
      return jsonError(c, 400, '请求体必须包含 scope，取值 auto 或 all', 'bad_request')
    }
    const userScope = scope(c)
    const { memory, autoMemory } = userScope
    let entries: MemoryEntry[]
    if (scopeValue === 'all') {
      const cleared = await memory.clearAll()
      if (!cleared.ok) {
        return failureResponse(c, cleared.reason)
      }
      entries = cleared.entries
    } else {
      entries = await memory.list()
    }
    const result = await autoMemory.clear(scopeValue as MemoryClearScope, allSessions(userScope))
    if (!result.ok) {
      return commitFailure(c, result.reason)
    }
    return c.json(responseOf(result.state, entries))
  })

  app.post('/api/memory/distill', async (c) => {
    const userScope = scope(c)
    const { memory, autoMemory } = userScope
    const state = await autoMemory.state()
    if (!state.enabled) {
      return jsonError(c, 400, '记忆已经关闭，先打开记忆再蒸馏', 'bad_request')
    }
    const runtime = resolveRuntime()
    if (runtime === null) {
      return jsonError(c, 400, '没有配置记忆蒸馏模型', 'bad_request')
    }
    const outcome = await runScheduledDistill({
      store: autoMemory,
      sessions: () => allSessions(userScope),
      complete: runtime.complete,
      settings: runtime.settings,
      force: true,
      now,
      log,
    })
    if (outcome.type === 'no_pending' || outcome.type === 'not_due') {
      return c.body(null, 204)
    }
    if (outcome.type === 'disabled') {
      return jsonError(c, 400, '记忆已经关闭，先打开记忆再蒸馏', 'bad_request')
    }
    if (outcome.type === 'stale') {
      return jsonError(c, 409, '记忆刚刚被修改，请重试', 'bad_request')
    }
    if (outcome.type === 'error') {
      return jsonError(c, 500, '蒸馏失败', 'internal')
    }
    return c.json(responseOf(await autoMemory.state(), await memory.list()))
  })

  app.patch('/api/memory/:id', async (c) => {
    const body = await readTextBody(c, bodyLimit)
    if (!body.ok) {
      return body.response
    }
    const { memory, autoMemory } = scope(c)
    const result = await memory.update(c.req.param('id'), body.text)
    if (!result.ok) {
      return failureResponse(c, result.reason)
    }
    return c.json(responseOf(await autoMemory.state(), result.entries))
  })

  // 这条记忆已经不在时也返回 204；文件坏了或写不进去时 500
  app.delete('/api/memory/:id', async (c) => {
    const result = await scope(c).memory.remove(c.req.param('id'))
    if (!result.ok) {
      return failureResponse(c, result.reason)
    }
    return c.body(null, 204)
  })
}
