import type {
  CreateImportResponse,
  RenameSessionRequest,
  SelectVersionRequest,
  SessionsResponse,
  UpdateImportTypesRequest,
} from '../../../shared/protocol.js'
import { ApiError, getJson, postJson, request } from '../api/client.js'
import type { Session, SessionSummary } from '../../../shared/session.js'

/** 附件原件按 id 存储；同一 id 的所有引用共用一份。 */
export type StoredFile = {
  id: string
  blob: Blob
}

const sessionPath = (id: string) => `/api/sessions/${encodeURIComponent(id)}`
const filePath = (id: string) => `/api/files/${encodeURIComponent(id)}`
const importPath = (id: string, suffix: string) => `/api/imports/${encodeURIComponent(id)}${suffix}`
const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' }

const isNotFound = (error: unknown) => error instanceof ApiError && error.status === 404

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

/** 读取整份会话；不存在时当作不存在。会话由后端掌管，读取不会写入。 */
export const loadSession = async (id: string): Promise<Session | undefined> => {
  try {
    return await getJson<Session>(sessionPath(id))
  } catch (error) {
    if (isNotFound(error)) {
      return undefined
    }
    throw error
  }
}

/** 切换消息版本：后端改完存着的会话后返回整份会话。 */
export const selectVersion = async (id: string, messageId: string): Promise<Session> => {
  const body: SelectVersionRequest = { messageId }
  const response = await postJson(`${sessionPath(id)}/select`, body)
  return (await response.json()) as Session
}

/** 未打开的会话也可重命名；只改标题。 */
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

/** 删除会话；后端会先中止进行中的一轮，附件、沙箱容器和工作区由后端一并清理。 */
export const deleteSession = async (sessionId: string): Promise<void> => {
  await request(sessionPath(sessionId), { method: 'DELETE' })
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

/** 退出登录时丢弃进行中的导入，下一个人不会接着上一个人的暂存往下写。 */
export const resetImportState = () => {
  importId = null
  stagedNames.clear()
}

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

/** 提交导入，替换掉全部旧会话，返回提交后的摘要列表。 */
export const commitStaging = async (): Promise<SessionSummary[]> => {
  const response = await request(importPath(requireImport(), '/commit'), {
    method: 'POST',
    headers: { Accept: 'application/json' },
  })
  const { sessions } = (await response.json()) as SessionsResponse
  importId = null
  stagedNames.clear()
  return sessions
}

/** 存储失败不打断对话，只在控制台留痕 */
export const reportStorageError = (action: string) => (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error(`[storage] ${action} failed`, error)
}
