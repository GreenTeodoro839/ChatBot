import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync, type Dirent } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import type { Message, Session, SessionSummary } from '../../../shared/session.ts'
import { isSessionId } from '../sandbox/types.ts'
import { isRecord } from '../values.ts'
import { createFileStore, isFileId, type FileStore } from './files.ts'
import {
  backfillChatsFtsIfEmpty,
  clearChats,
  deleteChatIndex,
  ensureChatsFts,
  indexChat,
  readChat as readChatFromDb,
  searchChats as searchChatsInDb,
  updateChatTitle,
  type ChatSearchOptions,
  type ChatSearchResult,
  type ChatTranscript,
  type ReadChatOptions,
} from './fts.ts'

/**
 * 会话和导入暂存区，存在 <用户目录>/chat.db。
 *
 * 会话正文还是整份 JSON，占一行；后端只解读 id、title、createdAt、updatedAt
 * 和提问里的 files[].id，其余原样保存。导入的暂存会话放在 import_sessions，
 * 暂存附件放在 imports/<导入id>/files/，格式和 files/ 相同。
 *
 * 后端是唯一的写入者，所以没有版本号。node:sqlite 是同步接口，这里每个方法都会
 * 阻塞事件循环；事务只包住几条语句，不跨 await。
 */

/** 建表结构版本，存在 PRAGMA user_version 里。 */
export const SESSION_SCHEMA_VERSION = 1

/** chat.db 的路径。 */
export const sessionDbPath = (userDir: string): string => path.join(userDir, 'chat.db')

/** 从一份会话里读出来的字段；value 是原样保存的整份会话。 */
export type SessionEnvelope = {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  /** 所有分支里的提问消息，按原顺序 */
  messages: Record<string, unknown>[]
  value: Record<string, unknown>
}

export type EnvelopeResult =
  | { ok: true; envelope: SessionEnvelope }
  | { ok: false; message: string }

const isTimestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

/** 读会话外壳。expectedId 用在 PUT 的路径上，要求和 session.id 一致。 */
export const readSessionEnvelope = (value: unknown, expectedId?: string): EnvelopeResult => {
  if (!isRecord(value)) {
    return { ok: false, message: '会话必须是对象' }
  }
  if (typeof value.id !== 'string' || value.id === '') {
    return { ok: false, message: '会话缺少 id' }
  }
  if (expectedId !== undefined && value.id !== expectedId) {
    return { ok: false, message: 'session.id 和路径不一致' }
  }
  // 导入的会话 id 也要能当工作区目录名，否则导入后打不开、删不掉
  if (!isSessionId(value.id)) {
    return { ok: false, message: '会话 id 不合法' }
  }
  if (typeof value.title !== 'string') {
    return { ok: false, message: '会话缺少 title 字符串' }
  }
  if (!isTimestamp(value.createdAt)) {
    return { ok: false, message: '会话缺少 createdAt 数字' }
  }
  if (!isTimestamp(value.updatedAt)) {
    return { ok: false, message: '会话缺少 updatedAt 数字' }
  }
  if (!Array.isArray(value.messages)) {
    return { ok: false, message: '会话缺少 messages 数组' }
  }
  const messages: Record<string, unknown>[] = []
  for (let index = 0; index < value.messages.length; index += 1) {
    const message = value.messages[index] as unknown
    if (!isRecord(message)) {
      return { ok: false, message: `第 ${index + 1} 条消息不是对象` }
    }
    if (message.role === 'user') {
      if (!Array.isArray(message.files)) {
        return { ok: false, message: `第 ${index + 1} 条提问缺少 files 数组` }
      }
      for (const file of message.files) {
        if (!isRecord(file) || typeof file.id !== 'string' || file.id === '') {
          return { ok: false, message: `第 ${index + 1} 条提问里有附件缺少 id` }
        }
      }
    }
    messages.push(message)
  }
  return {
    ok: true,
    envelope: {
      id: value.id,
      title: value.title,
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
      messages,
      value,
    },
  }
}

/**
 * 会话引用的附件：全部消息里的提问附件都算，不跟着分支选择走。
 * 同一个附件被多轮引用只返回一次；不合法的 id 跳过。
 */
export const collectFileIds = (session: unknown): string[] => {
  if (!isRecord(session) || !Array.isArray(session.messages)) {
    return []
  }
  const ids = new Set<string>()
  for (const message of session.messages) {
    if (!isRecord(message) || message.role !== 'user' || !Array.isArray(message.files)) {
      continue
    }
    for (const file of message.files) {
      if (isRecord(file) && typeof file.id === 'string' && file.id !== '') {
        ids.add(file.id)
      }
    }
  }
  return [...ids]
}

/**
 * 按 types 回填暂存会话里附件的 mimeType：types 里没有的附件改成空字符串。
 * 只复制被改动的几层，入参保持不变。isImage 等其余字段原样保留。
 */
export const applyImportTypes = (
  session: unknown,
  types: Readonly<Record<string, string>>
): unknown => {
  if (!isRecord(session) || !Array.isArray(session.messages)) {
    return session
  }
  const messages = session.messages.map((message) => {
    if (!isRecord(message) || message.role !== 'user' || !Array.isArray(message.files)) {
      return message
    }
    const files = message.files.map((file) => {
      if (!isRecord(file) || typeof file.id !== 'string') {
        return file
      }
      return { ...file, mimeType: types[file.id] ?? '' }
    })
    return { ...message, files }
  })
  return { ...session, messages }
}

/** 读出全部会话的完整内容；列表和读取之间被删掉的跳过。 */
export const loadAllSessions = (store: SessionStore): Session[] => {
  const sessions: Session[] = []
  for (const summary of store.list()) {
    const session = store.get(summary.id)
    if (session !== null) {
      sessions.push(session)
    }
  }
  return sessions
}

export type RemoveSessionResult = {
  /** 会话原来在不在 */
  existed: boolean
  /** 只被这个会话引用、删完之后没人引用的附件 id */
  orphanFileIds: string[]
}

export type CommitImportOptions = {
  /** 删附件、删会话工作区这类不影响响应的失败 */
  log?: (message: string) => void
  /**
   * 提交后不再存在的会话。调用方在这里删容器和工作区，必须在删暂存目录之前调用，
   * 见 doc/plan/14-m4-storage.md 的提交顺序。实现方自己吞掉失败，不要抛错。
   */
  removeWorkspaces?: (sessionIds: readonly string[]) => Promise<void> | void
}

export type StageSessionsResult =
  | { type: 'ok' }
  | { type: 'not_current' }
  | { type: 'duplicate'; id: string }
  | { type: 'invalid'; message: string }

export type SessionStore = {
  /** 摘要列表，按 updatedAt 降序 */
  list: () => SessionSummary[]
  /** 整份会话；不存在时返回 null */
  get: (id: string) => Session | null
  /** 按关键词检索历史会话，按相关度排序 */
  searchChats: (query: string, limit?: number, options?: ChatSearchOptions) => ChatSearchResult[]
  /** 读取会话的日期、标题和纯文本消息；不存在时返回 null，支持 offset 翻页或负数看末尾 */
  readChat: (sessionId: string, options?: ReadChatOptions) => ChatTranscript | null
  /** 写入整份会话：摘要列和附件引用在同一个事务里更新 */
  save: (session: Session) => void
  /**
   * 一轮生成中间的写入：在一个事务里读当前行，只替换 id 为 reply.id 的消息；
   * 标题只在存着的标题为空且这一轮产生了标题时写入。
   * 行已经没了（例如被导入替换）或者不再有这条消息时什么也不做，
   * 不会把别的标签页的改名或整份替换盖回去。
   */
  saveReply: (sessionId: string, reply: Message, title: string | null) => void
  /** 只改标题；会话不存在时返回 false */
  rename: (id: string, title: string) => boolean
  /** 删除行和引用，返回需要跟着删的附件 */
  remove: (id: string) => RemoveSessionResult
  /** 开始一次导入，丢弃上一次没完成的，返回新的导入 id */
  beginImport: () => string
  /** 是不是当前这次导入；后四个导入接口据此返回 404 */
  isCurrentImport: (id: string) => boolean
  /** 把一批会话写进暂存区；同一批里 id 重复时整批不写 */
  stageSessions: (importId: string, sessions: readonly unknown[]) => StageSessionsResult
  /** 照 types 回填暂存会话的附件 MIME；id 不是当前的返回 false */
  updateImportTypes: (
    importId: string,
    types: Readonly<Record<string, string>>,
    sessionIds: readonly string[]
  ) => boolean
  /**
   * 提交导入：先把暂存附件写进 files/，再在一个事务里用暂存的会话替换全部会话和引用，
   * 提交后删掉没人引用的附件，再删掉不再存在的会话的容器和工作区，最后删掉 imports/<导入id>/。
   * 没有暂存会话时就是删除全部会话。id 不是当前的返回 null。
   */
  commitImport: (
    importId: string,
    files: FileStore,
    options?: CommitImportOptions
  ) => Promise<SessionSummary[] | null>
  close: () => void
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_updated_at ON sessions(updated_at DESC);
CREATE TABLE IF NOT EXISTS session_files (
  session_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  PRIMARY KEY (session_id, file_id)
);
CREATE INDEX IF NOT EXISTS session_files_file_id ON session_files(file_id);
CREATE TABLE IF NOT EXISTS import_sessions (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL
);
`

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const stringColumn = (row: Record<string, SQLOutputValue>, name: string): string => {
  const value = row[name]
  if (typeof value !== 'string') {
    throw new Error(`数据库列 ${name} 不是字符串`)
  }
  return value
}

const numberColumn = (row: Record<string, SQLOutputValue>, name: string): number => {
  const value = row[name]
  if (typeof value !== 'number') {
    throw new Error(`数据库列 ${name} 不是数字`)
  }
  return value
}

export const createSessionStore = (userDir: string): SessionStore => {
  const file = sessionDbPath(userDir)
  const importsRoot = path.join(userDir, 'imports')

  try {
    mkdirSync(userDir, { recursive: true })
  } catch (error) {
    throw new Error(
      `无法创建用户数据目录 ${userDir}：${describe(error)}。请检查目录权限，修好后重启；后端不会清空已有的数据。`
    )
  }

  let db: DatabaseSync
  try {
    db = new DatabaseSync(file)
  } catch (error) {
    throw new Error(
      `无法打开会话数据库 ${file}：${describe(error)}。请检查文件和所在目录的权限，修好后重启；后端不会清空它。`
    )
  }

  const transaction = <T>(work: () => T): T => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const value = work()
      db.exec('COMMIT')
      return value
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // 事务已经被 SQLite 自己回滚
      }
      throw error
    }
  }

  try {
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = FULL')
    // 默认的 busy timeout 是 0，读到别的连接正在写的库会直接报 SQLITE_BUSY
    db.exec('PRAGMA busy_timeout = 5000')
    const versionRow = db.prepare('PRAGMA user_version').get()
    const version = versionRow === undefined ? 0 : numberColumn(versionRow, 'user_version')
    if (version > SESSION_SCHEMA_VERSION) {
      throw new Error(
        `会话数据库的版本是 ${version}，比程序支持的 ${SESSION_SCHEMA_VERSION} 新。请升级后端，不要用旧版本打开它。`
      )
    }
    if (version < SESSION_SCHEMA_VERSION) {
      transaction(() => {
        db.exec(SCHEMA_SQL)
      })
      db.exec(`PRAGMA user_version = ${SESSION_SCHEMA_VERSION}`)
    }
    // 上次没完成的导入留下的是没人引用的暂存数据，开库时清掉
    if (version >= SESSION_SCHEMA_VERSION) {
      transaction(() => {
        db.prepare('DELETE FROM import_sessions').run()
      })
    }
    // 全文索引是派生表：新库建表，老库第一次打开时补建一次
    transaction(() => {
      ensureChatsFts(db)
      backfillChatsFtsIfEmpty(db)
    })
    rmSync(importsRoot, { recursive: true, force: true })
  } catch (error) {
    db.close()
    throw new Error(
      `无法初始化会话数据库 ${file}：${describe(error)}。请检查文件和所在目录的权限或版本，修好后重启；后端不会清空它。`
    )
  }

  let currentImportId: string | null = null
  let open = true

  const referencedFileIds = (): string[] =>
    db
      .prepare('SELECT DISTINCT file_id FROM session_files')
      .all()
      .map((row) => stringColumn(row, 'file_id'))

  const list = (): SessionSummary[] =>
    db
      .prepare(
        'SELECT id, title, created_at, updated_at FROM sessions ORDER BY updated_at DESC, id ASC'
      )
      .all()
      .map((row) => ({
        id: stringColumn(row, 'id'),
        title: stringColumn(row, 'title'),
        createdAt: numberColumn(row, 'created_at'),
        updatedAt: numberColumn(row, 'updated_at'),
      }))

  const save = (session: Session): void => {
    const envelope = readSessionEnvelope(session)
    if (!envelope.ok) {
      throw new Error(`会话不合法：${envelope.message}`)
    }
    const value = envelope.envelope
    const data = JSON.stringify(value.value)
    transaction(() => {
      db.prepare(
        `INSERT INTO sessions (id, title, created_at, updated_at, data)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at,
           data = excluded.data`
      ).run(value.id, value.title, value.createdAt, value.updatedAt, data)
      db.prepare('DELETE FROM session_files WHERE session_id = ?').run(value.id)
      const insertFile = db.prepare(
        'INSERT OR IGNORE INTO session_files (session_id, file_id) VALUES (?, ?)'
      )
      for (const fileId of collectFileIds(value.value)) {
        insertFile.run(value.id, fileId)
      }
      indexChat(db, value.value)
    })
  }

  const saveReply = (sessionId: string, reply: Message, title: string | null): void => {
    transaction(() => {
      const row = db.prepare('SELECT title, data FROM sessions WHERE id = ?').get(sessionId)
      if (row === undefined) {
        return
      }
      const value = JSON.parse(stringColumn(row, 'data')) as unknown
      if (!isRecord(value) || !Array.isArray(value.messages)) {
        return
      }
      const index = value.messages.findIndex(
        (message) => isRecord(message) && message.id === reply.id
      )
      if (index === -1) {
        return
      }
      // 分支关系以存着的那条为准，别的操作可能在这期间改过路径选择
      const current = value.messages[index] as unknown
      const messages = [...value.messages]
      messages[index] = {
        ...reply,
        ...(isRecord(current)
          ? { parentId: current.parentId, selectedChildId: current.selectedChildId }
          : {}),
      }
      const storedTitle = stringColumn(row, 'title')
      const nextTitle = title !== null && storedTitle === '' ? title : storedTitle
      db.prepare('UPDATE sessions SET title = ?, data = ? WHERE id = ?').run(
        nextTitle,
        JSON.stringify({ ...value, title: nextTitle, messages }),
        sessionId
      )
      indexChat(db, { ...value, title: nextTitle, messages })
    })
  }

  const get = (id: string): Session | null => {
    const row = db.prepare('SELECT data FROM sessions WHERE id = ?').get(id)
    if (row === undefined) {
      return null
    }
    return JSON.parse(stringColumn(row, 'data')) as Session
  }

  const rename = (id: string, title: string): boolean => {
    const row = db.prepare('SELECT data FROM sessions WHERE id = ?').get(id)
    if (row === undefined) {
      return false
    }
    const session = JSON.parse(stringColumn(row, 'data')) as unknown
    const updated = isRecord(session) ? { ...session, title } : session
    transaction(() => {
      db.prepare('UPDATE sessions SET title = ?, data = ? WHERE id = ?').run(
        title,
        JSON.stringify(updated),
        id
      )
      updateChatTitle(db, id, title)
    })
    return true
  }

  const remove = (id: string): RemoveSessionResult =>
    transaction(() => {
      const fileIds = db
        .prepare('SELECT file_id FROM session_files WHERE session_id = ?')
        .all(id)
        .map((row) => stringColumn(row, 'file_id'))
      const existed =
        db.prepare('SELECT 1 AS present FROM sessions WHERE id = ?').get(id) !== undefined
      db.prepare('DELETE FROM session_files WHERE session_id = ?').run(id)
      db.prepare('DELETE FROM sessions WHERE id = ?').run(id)
      deleteChatIndex(db, id)
      const stillUsed = db.prepare(
        'SELECT 1 AS present FROM session_files WHERE file_id = ? LIMIT 1'
      )
      const orphanFileIds = existed
        ? fileIds.filter((fileId) => stillUsed.get(fileId) === undefined)
        : []
      return { existed, orphanFileIds }
    })

  const beginImport = (): string => {
    transaction(() => {
      db.prepare('DELETE FROM import_sessions').run()
    })
    rmSync(importsRoot, { recursive: true, force: true })
    currentImportId = randomUUID()
    return currentImportId
  }

  const isCurrentImport = (id: string): boolean => id !== '' && id === currentImportId

  const stageSessions = (importId: string, sessions: readonly unknown[]): StageSessionsResult => {
    if (!isCurrentImport(importId)) {
      return { type: 'not_current' }
    }
    const seen = new Set<string>()
    const envelopes: SessionEnvelope[] = []
    for (const session of sessions) {
      const envelope = readSessionEnvelope(session)
      if (!envelope.ok) {
        return { type: 'invalid', message: envelope.message }
      }
      if (seen.has(envelope.envelope.id)) {
        return { type: 'duplicate', id: envelope.envelope.id }
      }
      seen.add(envelope.envelope.id)
      envelopes.push(envelope.envelope)
    }
    transaction(() => {
      const insert = db.prepare('INSERT OR REPLACE INTO import_sessions (id, data) VALUES (?, ?)')
      for (const envelope of envelopes) {
        insert.run(envelope.id, JSON.stringify(envelope.value))
      }
    })
    return { type: 'ok' }
  }

  const updateImportTypes = (
    importId: string,
    types: Readonly<Record<string, string>>,
    sessionIds: readonly string[]
  ): boolean => {
    if (!isCurrentImport(importId)) {
      return false
    }
    const ids = [...new Set(sessionIds)]
    if (ids.length === 0) {
      return true
    }
    transaction(() => {
      const select = db.prepare('SELECT data FROM import_sessions WHERE id = ?')
      const update = db.prepare('UPDATE import_sessions SET data = ? WHERE id = ?')
      for (const sessionId of ids) {
        const row = select.get(sessionId)
        if (row === undefined) {
          continue
        }
        const updated = applyImportTypes(JSON.parse(stringColumn(row, 'data')) as unknown, types)
        update.run(JSON.stringify(updated), sessionId)
      }
    })
    return true
  }

  const commitImport = async (
    importId: string,
    files: FileStore,
    options: CommitImportOptions = {}
  ): Promise<SessionSummary[] | null> => {
    const log = options.log
    if (!isCurrentImport(importId)) {
      return null
    }
    const stagedRoot = path.join(importsRoot, importId)
    const staged = createFileStore(stagedRoot)

    // 1. 暂存的附件逐个写进 files/，和普通上传走同一个入口。
    // 崩在这里只会多出没人引用的附件，不影响原有数据。
    let entries: Dirent[] = []
    try {
      entries = await readdir(path.join(stagedRoot, 'files'), { withFileTypes: true })
    } catch {
      entries = []
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !isFileId(entry.name)) {
        continue
      }
      const stored = await staged.get(entry.name)
      if (stored !== null) {
        await files.save(entry.name, stored.data, stored.name, stored.type)
      }
    }

    // 写附件期间可能有人开始了新的导入，暂存区已经不是这次的了；
    // 这时停下，别用空暂存把正式会话全删掉。
    if (!isCurrentImport(importId)) {
      throw new Error('导入已经被新的导入替换')
    }

    // 2. 一个事务：删掉全部会话和引用，把暂存的会话写成正式的。事务失败时 SQLite 回滚，原有数据不变。
    const existingIds = db
      .prepare('SELECT id FROM sessions')
      .all()
      .map((row) => stringColumn(row, 'id'))
    const stagedRows = db.prepare('SELECT id, data FROM import_sessions').all()
    const sessions: { envelope: SessionEnvelope; data: string }[] = []
    for (const row of stagedRows) {
      const data = stringColumn(row, 'data')
      const envelope = readSessionEnvelope(JSON.parse(data) as unknown)
      if (!envelope.ok) {
        throw new Error(`导入的会话 ${stringColumn(row, 'id')} 不合法：${envelope.message}`)
      }
      sessions.push({ envelope: envelope.envelope, data })
    }
    const referencedBefore = new Set(referencedFileIds())
    transaction(() => {
      db.prepare('DELETE FROM session_files').run()
      db.prepare('DELETE FROM sessions').run()
      clearChats(db)
      const insert = db.prepare(
        'INSERT INTO sessions (id, title, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?)'
      )
      const insertFile = db.prepare(
        'INSERT OR IGNORE INTO session_files (session_id, file_id) VALUES (?, ?)'
      )
      for (const { envelope, data } of sessions) {
        insert.run(envelope.id, envelope.title, envelope.createdAt, envelope.updatedAt, data)
        for (const fileId of collectFileIds(envelope.value)) {
          insertFile.run(envelope.id, fileId)
        }
        indexChat(db, envelope.value)
      }
      db.prepare('DELETE FROM import_sessions').run()
    })

    // 3. 删掉提交前有人引用、提交后没人引用的附件。
    const referencedAfter = new Set(referencedFileIds())
    for (const fileId of referencedBefore) {
      if (referencedAfter.has(fileId)) {
        continue
      }
      try {
        await files.remove(fileId)
      } catch (error) {
        log?.(`删除附件 ${fileId} 失败：${describe(error)}`)
      }
    }

    // 4. 清掉提交后不再存在的会话的容器和工作区。同一 id 仍在归档里的会话保留。
    // 失败只记日志，不影响提交结果。
    const presentAfter = new Set(sessions.map(({ envelope }) => envelope.id))
    const removedSessionIds = existingIds.filter((id) => !presentAfter.has(id))
    if (options.removeWorkspaces !== undefined && removedSessionIds.length > 0) {
      try {
        await options.removeWorkspaces(removedSessionIds)
      } catch (error) {
        log?.(`删除会话工作区失败：${describe(error)}`)
      }
    }

    // 5. 暂存目录
    await rm(stagedRoot, { recursive: true, force: true })
    // 删除附件期间也可能已经开始了新的导入，不要把它的 id 一起清掉
    if (isCurrentImport(importId)) {
      currentImportId = null
    }
    return list()
  }

  return {
    list,
    get,
    searchChats: (query, limit, options) => searchChatsInDb(db, query, limit, options),
    readChat: (sessionId, options) => readChatFromDb(db, sessionId, options),
    save,
    saveReply,
    rename,
    remove,
    beginImport,
    isCurrentImport,
    stageSessions,
    updateImportTypes,
    commitImport,
    close: () => {
      if (!open) {
        return
      }
      open = false
      db.close()
    },
  }
}
