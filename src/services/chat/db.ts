import type {
  CreateImportResponse,
  RenameSessionRequest,
  SaveSessionResponse,
  SessionSummary,
  SessionsResponse,
  StoredSession,
  UpdateImportTypesRequest,
} from '../../../shared/protocol.js'
import { ApiError, getJson, request } from '../api/client.js'
import type { Session } from '../../../shared/session.js'

/** 附件原件按 id 存储；同一 id 的所有引用共用一份。 */
export type StoredFile = {
  id: string
  blob: Blob
}

/** 页面隐藏或关闭时的保存请求体上限；超过时不发，靠流式生成期间的定期保存兜底。 */
export const KEEPALIVE_BODY_LIMIT = 64 * 1024

const sessionPath = (id: string) => `/api/sessions/${encodeURIComponent(id)}`
const filePath = (id: string) => `/api/files/${encodeURIComponent(id)}`
const importPath = (id: string, suffix: string) => `/api/imports/${encodeURIComponent(id)}${suffix}`
const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' }

const isNotFound = (error: unknown) => error instanceof ApiError && error.status === 404

/**
 * 版本号跟着会话走：读取时记下服务器上的值，保存成功后换成新的；
 * 没读过也没存过的会话从 0 开始。
 */
const revs = new Map<string, number>()

export const sessionRev = (id: string): number => revs.get(id) ?? 0

/** 会话里附件 id 到文件名的对应，上传原件时放在 X-File-Name 里。 */
const fileNames = (session: Session): Map<string, string> => {
  const names = new Map<string, string>()
  for (const message of session.messages) {
    if (message.role !== 'user') {
      continue
    }
    for (const file of message.files) {
      if (!names.has(file.id)) {
        names.set(file.id, file.name)
      }
    }
  }
  return names
}

const putFile = async (path: string, blob: Blob, name: string) => {
  await request(path, {
    method: 'PUT',
    headers: {
      'Content-Type': blob.type || 'application/octet-stream',
      'X-File-Name': encodeURIComponent(name),
    },
    body: blob,
  })
}

export const loadSessionSummaries = async (): Promise<SessionSummary[]> =>
  (await getJson<SessionsResponse>('/api/sessions')).sessions

/** 读取整份会话和版本号；不存在时当作不存在，版本号归零。 */
export const loadSession = async (id: string): Promise<Session | undefined> => {
  try {
    const stored = await getJson<StoredSession>(sessionPath(id))
    revs.set(id, stored.rev)
    return stored.session as Session
  } catch (error) {
    if (isNotFound(error)) {
      revs.set(id, 0)
      return undefined
    }
    throw error
  }
}

/**
 * 先传新附件，再整份保存会话；成功后把版本号换成服务器给的新值。
 * 版本号对不上时抛出 412 的 ApiError，调用方决定重读还是强制保存。
 */
export const saveSession = async (session: Session, files: StoredFile[] = []): Promise<void> => {
  const names = files.length > 0 ? fileNames(session) : undefined
  for (const file of files) {
    await putFile(filePath(file.id), file.blob, names?.get(file.id) ?? file.id)
  }
  const response = await request(sessionPath(session.id), {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ rev: sessionRev(session.id), session } satisfies StoredSession),
  })
  const { rev } = (await response.json()) as SaveSessionResponse
  revs.set(session.id, rev)
}

/**
 * 页面隐藏或关闭时用 keepalive 发一次保存。浏览器把同时进行的 keepalive 请求体合计
 * 限制在 64 KB 以内（实测 65535 字节可以，65536 字节被拒绝），所以按剩余额度判断；
 * 发出去后返回消耗的字节数，超出额度的会话不发，靠流式生成期间的定期保存兜底。
 */
export const saveSessionOnLeave = (session: Session, budget = KEEPALIVE_BODY_LIMIT): number => {
  const body = JSON.stringify({ rev: sessionRev(session.id), session } satisfies StoredSession)
  const size = new Blob([body]).size
  if (size >= Math.min(budget, KEEPALIVE_BODY_LIMIT)) {
    return 0
  }
  void request(sessionPath(session.id), {
    method: 'PUT',
    headers: JSON_HEADERS,
    body,
    keepalive: true,
  })
    .then(async (response) => {
      const { rev } = (await response.json()) as SaveSessionResponse
      revs.set(session.id, rev)
    })
    .catch(reportStorageError('save session on leave'))
  return size
}

/** 未打开的会话也可重命名；只改标题，不动版本号。 */
export const renameSession = async (id: string, title: string): Promise<void> => {
  const body: RenameSessionRequest = { title }
  try {
    await request(sessionPath(id), {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify(body),
    })
  } catch (error) {
    // 会话已在别处删除时没有可改的标题，按已处理对待。
    if (!isNotFound(error)) {
      throw error
    }
  }
}

/** 删除会话；附件、沙箱容器和工作区由后端一并清理。 */
export const deleteSession = async (sessionId: string): Promise<void> => {
  await request(sessionPath(sessionId), { method: 'DELETE' })
  revs.delete(sessionId)
}

export const loadFile = async (id: string): Promise<Blob | undefined> => {
  try {
    return await (await request(filePath(id), { method: 'GET' })).blob()
  } catch (error) {
    if (isNotFound(error)) {
      return undefined
    }
    throw error
  }
}

/** 当前导入的 id；暂存的会话和附件都写在它下面。 */
let importId: string | null = null
/** 已暂存会话里附件 id 到文件名的对应，暂存附件上传时查。 */
const stagedNames = new Map<string, string>()

const requireImport = (): string => {
  if (!importId) {
    throw new Error('No active history import')
  }
  return importId
}

/** 开始一次导入，返回导入 id；上一次没完成的导入被后端丢弃。 */
export const clearStaging = async (): Promise<string> => {
  const response = await request('/api/imports', {
    method: 'POST',
    headers: { Accept: 'application/json' },
  })
  const { id } = (await response.json()) as CreateImportResponse
  importId = id
  stagedNames.clear()
  return id
}

export const addStagingSessions = async (sessions: Session[]): Promise<void> => {
  if (!sessions.length) {
    return
  }
  await request(importPath(requireImport(), '/sessions'), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(sessions),
  })
  // 暂存成功后再记文件名，供随后上传的附件使用。
  for (const session of sessions) {
    for (const [id, name] of fileNames(session)) {
      if (!stagedNames.has(id)) {
        stagedNames.set(id, name)
      }
    }
  }
}

export const saveStagingFiles = async (files: StoredFile[]): Promise<void> => {
  if (!files.length) {
    return
  }
  const id = requireImport()
  for (const file of files) {
    await putFile(
      importPath(id, `/files/${encodeURIComponent(file.id)}`),
      file.blob,
      stagedNames.get(file.id) ?? file.id
    )
  }
}

/** 回填 MIME，保留归档中的 isImage 标识。 */
export const updateStagingFileTypes = async (
  types: ReadonlyMap<string, string>,
  sessionIds: ReadonlySet<string>
): Promise<void> => {
  if (sessionIds.size === 0) {
    return
  }
  const body: UpdateImportTypesRequest = {
    types: Object.fromEntries(types),
    sessionIds: [...sessionIds],
  }
  await request(importPath(requireImport(), '/sessions'), {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  })
}

/** 提交导入：后端替换全部会话和附件，返回新的摘要列表。 */
export const commitStaging = async (): Promise<SessionSummary[]> => {
  const response = await request(importPath(requireImport(), '/commit'), {
    method: 'POST',
    headers: { Accept: 'application/json' },
  })
  const { sessions } = (await response.json()) as SessionsResponse
  importId = null
  stagedNames.clear()
  // 提交后所有会话的版本号都从 1 开始，旧的记录不再适用。
  revs.clear()
  return sessions
}

/** 存储失败不打断对话，只在控制台留痕 */
export const reportStorageError = (action: string) => (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error(`[storage] ${action} failed`, error)
}
