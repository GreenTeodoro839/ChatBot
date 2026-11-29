import { rm } from 'node:fs/promises'
import path from 'node:path'
import type { Context, Hono } from 'hono'
import type { CreateImportResponse, SessionsResponse } from '../../../shared/protocol.ts'
import { settleReply } from '../../../shared/reply.ts'
import { normalizeSession, selectVersion, type Session } from '../../../shared/session.ts'
import type { TurnRegistry } from '../chat/turns.ts'
import type { Logger } from '../log.ts'
import { isSessionId, workspaceDir, type SandboxManager } from '../sandbox/types.ts'
import { createFileStore, isFileId, safeUploadName, type FileStore } from '../storage/files.ts'
import { readSessionEnvelope, type SessionStore } from '../storage/sessions.ts'
import { removeSessionWorkspace } from '../storage/workspace.ts'
import { isRecord } from '../values.ts'
import { DEFAULT_BODY_LIMIT, readJsonBody, readRawBody } from './body.ts'
import type { AppEnv } from './origin.ts'
import { jsonError } from './responses.ts'

/** 会话、附件删除和导入的 HTTP 路由。存储规则见 storage/sessions.ts 和 doc/plan/14-m4-storage.md。 */

export type SessionRoutesDeps = {
  sessions: SessionStore
  /** 正式附件目录 files/ */
  files: FileStore
  /** 用户数据目录，删除会话时用它清理工作区 */
  userDir: string
  turns: TurnRegistry
  manager: SandboxManager | null
  logger: Logger
  bodyLimit?: number
  now?: () => number
}

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const notFound = (c: Context<AppEnv>): Response => jsonError(c, 404, '导入不存在')

/** 没走完的回复：进程在模型请求中途退出时留下的 pending 或 streaming。 */
const isUnfinished = (session: Session): boolean =>
  session.messages.some(
    (message) =>
      message.role === 'assistant' &&
      (message.status === 'pending' || message.status === 'streaming')
  )

/** 没有进行中的一轮时，把没收尾的回复标成 stopped。没有要改的就返回原对象。 */
const settleUnfinished = (session: Session, at: number): Session => {
  if (!isUnfinished(session)) {
    return session
  }
  return {
    ...session,
    messages: session.messages.map((message) =>
      message.role === 'assistant' &&
      (message.status === 'pending' || message.status === 'streaming')
        ? settleReply(message, 'stopped', at)
        : message
    ),
  }
}

/** 可选的 JSON 对象请求体：没有请求体时当作空对象。 */
const readOptionalObjectBody = async (
  c: Context<AppEnv>,
  limit: number
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; response: Response }> => {
  const raw = await readRawBody(c.req.raw, limit)
  if (!raw.ok) {
    return {
      ok: false,
      response: jsonError(
        c,
        raw.status,
        raw.message,
        raw.status === 400 ? 'bad_request' : undefined
      ),
    }
  }
  if (raw.data.length === 0) {
    return { ok: true, value: {} }
  }
  let value: unknown
  try {
    value = JSON.parse(raw.data.toString('utf8')) as unknown
  } catch {
    return { ok: false, response: jsonError(c, 400, '请求体不是合法的 JSON', 'bad_request') }
  }
  if (!isRecord(value)) {
    return { ok: false, response: jsonError(c, 400, '请求体必须是对象', 'bad_request') }
  }
  return { ok: true, value }
}

/** JSON 请求体必须是对象。 */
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

/** PUT /api/files/:id 和暂存附件共用的上传处理：请求头和返回码一样。 */
export const handleFileUpload = async (
  c: Context<AppEnv>,
  store: FileStore,
  fileId: string,
  bodyLimit: number,
  logger: Logger
): Promise<Response> => {
  if (!isFileId(fileId)) {
    return jsonError(c, 400, '文件 id 不合法', 'bad_request')
  }
  const rawName = c.req.header('x-file-name')
  if (rawName === undefined || rawName === '') {
    return jsonError(c, 400, '缺少 X-File-Name', 'bad_request')
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(rawName)
  } catch {
    return jsonError(c, 400, 'X-File-Name 不是合法的编码', 'bad_request')
  }
  const body = await readRawBody(c.req.raw, bodyLimit)
  if (!body.ok) {
    return jsonError(c, body.status, body.message, body.status === 400 ? 'bad_request' : undefined)
  }
  const type = c.req.header('content-type') ?? 'application/octet-stream'
  try {
    await store.save(fileId, body.data, safeUploadName(decoded), type)
  } catch (error) {
    logger.error(`保存附件失败：${describe(error)}`)
    return jsonError(c, 500, '保存附件失败')
  }
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('Content-Security-Policy', 'sandbox')
  return c.body(null, 204)
}

export const registerSessionRoutes = (app: Hono<AppEnv>, deps: SessionRoutesDeps): void => {
  const { sessions, files, userDir, turns, manager, logger } = deps
  const bodyLimit = deps.bodyLimit ?? DEFAULT_BODY_LIMIT
  const now = deps.now ?? Date.now

  app.get('/api/sessions', (c) => {
    const response: SessionsResponse = { sessions: sessions.list() }
    return c.json(response)
  })

  app.get('/api/sessions/:id', (c) => {
    const id = c.req.param('id')
    if (!isSessionId(id)) {
      return jsonError(c, 400, '会话 id 不合法', 'bad_request')
    }
    const stored = sessions.get(id)
    if (stored === null) {
      return jsonError(c, 404, '会话不存在')
    }
    // 这个会话没有进行中的一轮，却留着没收尾的回复：进程在模型请求中途退出过。
    // 标成 stopped 写一次盘再返回，前端不用自己收尾。
    const settled = turns.isRunning(id) ? stored : settleUnfinished(stored, now())
    if (settled !== stored) {
      sessions.save(settled)
    }
    return c.json(settled)
  })

  app.post('/api/sessions/:id/select', async (c) => {
    const id = c.req.param('id')
    if (!isSessionId(id)) {
      return jsonError(c, 400, '会话 id 不合法', 'bad_request')
    }
    const body = await readObjectBody(c, bodyLimit)
    if (!body.ok) {
      return body.response
    }
    if (typeof body.value.messageId !== 'string' || body.value.messageId === '') {
      return jsonError(c, 400, 'messageId 必须是非空字符串', 'bad_request')
    }
    const stored = sessions.get(id)
    if (stored === null) {
      return jsonError(c, 404, '会话不存在')
    }
    const session = normalizeSession(stored)
    const selected = selectVersion(session, body.value.messageId)
    if (selected === session) {
      return jsonError(c, 400, '消息不在当前路径上', 'bad_request')
    }
    sessions.save(selected)
    return c.json(selected)
  })

  app.patch('/api/sessions/:id', async (c) => {
    const id = c.req.param('id')
    if (!isSessionId(id)) {
      return jsonError(c, 400, '会话 id 不合法', 'bad_request')
    }
    const body = await readObjectBody(c, bodyLimit)
    if (!body.ok) {
      return body.response
    }
    if (typeof body.value.title !== 'string') {
      return jsonError(c, 400, 'title 必须是字符串', 'bad_request')
    }
    if (!sessions.rename(id, body.value.title)) {
      return jsonError(c, 404, '会话不存在')
    }
    return c.body(null, 204)
  })

  app.delete('/api/sessions/:id', async (c) => {
    const id = c.req.param('id')
    if (!isSessionId(id)) {
      return jsonError(c, 400, '会话 id 不合法', 'bad_request')
    }
    // 先中止这一轮并等它收尾，避免流里继续引用马上要删掉的会话
    turns.abortSession(id)
    await turns.waitForSession(id)
    const removed = sessions.remove(id)
    for (const fileId of removed.orphanFileIds) {
      try {
        await files.remove(fileId)
      } catch (error) {
        logger.error(`删除附件 ${fileId} 失败：${describe(error)}`)
      }
    }
    try {
      if (manager === null) {
        await rm(workspaceDir(userDir, id), { recursive: true, force: true })
      } else {
        await removeSessionWorkspace(id, { userDir, manager })
      }
    } catch (error) {
      // 容器或工作区删不掉只记日志，会话已经删了，响应照旧成功
      logger.error(`删除会话工作区失败：${describe(error)}`)
    }
    return c.body(null, 204)
  })

  app.post('/api/imports', (c) => {
    const response: CreateImportResponse = { id: sessions.beginImport() }
    return c.json(response)
  })

  app.post('/api/imports/:id/sessions', async (c) => {
    const importId = c.req.param('id')
    if (!sessions.isCurrentImport(importId)) {
      return notFound(c)
    }
    const body = await readJsonBody(c.req.raw, bodyLimit)
    if (!body.ok) {
      return jsonError(
        c,
        body.status,
        body.message,
        body.status === 400 ? 'bad_request' : undefined
      )
    }
    if (!Array.isArray(body.value)) {
      return jsonError(c, 400, '请求体必须是会话数组', 'bad_request')
    }
    const staged: unknown[] = []
    for (const value of body.value) {
      const envelope = readSessionEnvelope(value)
      if (!envelope.ok) {
        return jsonError(c, 400, envelope.message, 'bad_request')
      }
      staged.push(envelope.envelope.value)
    }
    const result = sessions.stageSessions(importId, staged)
    if (result.type === 'not_current') {
      return notFound(c)
    }
    if (result.type === 'duplicate') {
      return jsonError(c, 409, `同一批导入里有重复的会话 id：${result.id}`)
    }
    if (result.type === 'invalid') {
      return jsonError(c, 400, result.message, 'bad_request')
    }
    return c.body(null, 204)
  })

  app.put('/api/imports/:id/files/:fileId', async (c) => {
    const importId = c.req.param('id')
    if (!sessions.isCurrentImport(importId)) {
      return notFound(c)
    }
    const staged = createFileStore(path.join(userDir, 'imports', importId))
    return handleFileUpload(c, staged, c.req.param('fileId'), bodyLimit, logger)
  })

  app.patch('/api/imports/:id/sessions', async (c) => {
    const importId = c.req.param('id')
    if (!sessions.isCurrentImport(importId)) {
      return notFound(c)
    }
    const body = await readObjectBody(c, bodyLimit)
    if (!body.ok) {
      return body.response
    }
    const rawTypes = body.value.types
    if (
      !isRecord(rawTypes) ||
      !Object.values(rawTypes).every((value) => typeof value === 'string')
    ) {
      return jsonError(c, 400, 'types 必须是字符串到字符串的对象', 'bad_request')
    }
    const sessionIds = body.value.sessionIds
    if (!Array.isArray(sessionIds) || !sessionIds.every((value) => typeof value === 'string')) {
      return jsonError(c, 400, 'sessionIds 必须是字符串数组', 'bad_request')
    }
    const types: Record<string, string> = {}
    for (const [key, value] of Object.entries(rawTypes)) {
      types[key] = value as string
    }
    if (!sessions.updateImportTypes(importId, types, sessionIds as string[])) {
      return notFound(c)
    }
    return c.body(null, 204)
  })

  app.post('/api/imports/:id/commit', async (c) => {
    const importId = c.req.param('id')
    if (!sessions.isCurrentImport(importId)) {
      return notFound(c)
    }
    const body = await readOptionalObjectBody(c, bodyLimit)
    if (!body.ok) {
      return body.response
    }
    if (body.value.replace !== undefined && typeof body.value.replace !== 'boolean') {
      return jsonError(c, 400, 'replace 必须是布尔值', 'bad_request')
    }
    // 不写 replace 时替换全部会话；replace 为 false 时只补后端没有的。
    const replace = body.value.replace !== false
    if (replace) {
      // 替换全部会话前中止所有进行中的一轮并等它们收尾。前端只能停自己这个标签页的，
      // 别的标签页正在跑的轮次会继续写一份马上要被替换掉的回复。
      turns.abortAll()
      await turns.waitForAll()
    }
    try {
      const summaries = await sessions.commitImport(importId, files, replace, (message) =>
        logger.error(message)
      )
      if (summaries === null) {
        return notFound(c)
      }
      const response: SessionsResponse = { sessions: summaries }
      return c.json(response)
    } catch (error) {
      logger.error(`提交导入失败：${describe(error)}`)
      return jsonError(c, 500, '提交导入失败')
    }
  })
}
