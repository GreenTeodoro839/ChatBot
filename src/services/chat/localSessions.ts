import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import type { StoredFile } from './db.js'
import type { Session } from '../../../shared/session.js'

/**
 * 升级到服务器存储前，浏览器 IndexedDB 里的会话一次性上传到这里。
 * 只读旧库，成功后只记一个 localStorage 标记；旧数据本身不删。
 */

const DB_NAME = 'chat-demo'
/** 与旧版 db.ts 相同的存储结构版本；旧数据已按这个格式保存。 */
const DB_VERSION = 11
/** 全部会话上传完成后写入，之后不再读 IndexedDB。 */
export const LOCAL_SESSIONS_MARKER = 'chat-demo:local-sessions-uploaded'

interface ChatDB extends DBSchema {
  sessions: { key: string; value: Session }
  sessionSummaries: {
    key: string
    value: Session & { fileIds: string[] }
    indexes: { fileIds: string }
  }
  files: { key: string; value: StoredFile }
  sessionsStaging: { key: string; value: Session }
  filesStaging: { key: string; value: StoredFile }
}

let dbPromise: Promise<IDBPDatabase<ChatDB>> | null = null

/** 照旧版 db.ts 的 upgrade 回调打开数据库，行为和升级前一致。 */
const getDB = () =>
  (dbPromise ??= openDB<ChatDB>(DB_NAME, DB_VERSION, {
    upgrade(db, _oldVersion, _newVersion, tx) {
      for (const name of ['sessions', 'files', 'sessionsStaging', 'filesStaging'] as const) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name, { keyPath: 'id' })
        }
      }
      const summaries = db.objectStoreNames.contains('sessionSummaries')
        ? tx.objectStore('sessionSummaries')
        : db.createObjectStore('sessionSummaries', { keyPath: 'id' })
      if (!summaries.indexNames.contains('fileIds')) {
        summaries.createIndex('fileIds', 'fileIds', { multiEntry: true })
      }
    },
  }).catch((error: unknown) => {
    dbPromise = null
    throw error
  }))

export const hasLocalSessionsMarker = (): boolean => {
  try {
    return localStorage.getItem(LOCAL_SESSIONS_MARKER) !== null
  } catch {
    // 存储不可用时当作已迁移，避免每次启动重复读取。
    return true
  }
}

export const markLocalSessionsUploaded = () => {
  try {
    localStorage.setItem(LOCAL_SESSIONS_MARKER, '1')
  } catch {
    // 存储不可用时下次启动会再传一次，服务器按 id 跳过。
  }
}

const referencedFileIds = (session: Session): string[] => [
  ...new Set(
    session.messages.flatMap((message) =>
      message.role === 'user' ? message.files.map((file) => file.id) : []
    )
  ),
]

/**
 * 按 id 逐个读出旧会话和它引用的原件；每份都等 visit 完成后再读下一份。
 * 旧库被浏览器拒绝打开时抛出，调用方不写标记，下次启动重试。
 */
export const forEachLocalSession = async (
  visit: (session: Session, files: StoredFile[]) => Promise<void>
): Promise<void> => {
  const db = await getDB()
  const ids = await db.getAllKeys('sessions')
  for (const id of ids) {
    const session = await db.get('sessions', id)
    if (!session) {
      continue
    }
    const files: StoredFile[] = []
    for (const fileId of referencedFileIds(session)) {
      const file = await db.get('files', fileId)
      if (file) {
        files.push(file)
      }
    }
    await visit(session, files)
  }
}
