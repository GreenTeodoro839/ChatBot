import { strict as assert } from 'node:assert'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'
import type { AssistantMessage, Session, UserMessage } from '../../shared/session.ts'
import { createFileStore, userDir, type FileStore } from '../src/storage/files.ts'
import {
  applyImportTypes,
  collectFileIds,
  createSessionStore,
  readSessionEnvelope,
  sessionDbPath,
  type SessionStore,
} from '../src/storage/sessions.ts'

/** 会话库：外壳读取、附件引用、写入、删除、导入提交和重新打开。 */

const tempDirs: string[] = []

const makeRoot = (): string => {
  const root = mkdtempSync(path.join(tmpdir(), 'chatbot-sessions-'))
  tempDirs.push(root)
  return root
}

after(() => {
  for (const root of tempDirs) {
    rmSync(root, { recursive: true, force: true })
  }
})

type FileSpec = { id: string; mimeType?: string }

const makeSession = (
  id: string,
  options: {
    title?: string
    updatedAt?: number
    createdAt?: number
    messages?: UserMessage[]
    files?: FileSpec[][]
  } = {}
): Session => {
  const messages: UserMessage[] =
    options.messages ??
    (options.files ?? []).map((files, index) => ({
      id: `${id}-m${index}`,
      role: 'user',
      content: `问题 ${index}`,
      createdAt: index,
      files: files.map((file) => ({
        id: file.id,
        name: `${file.id}.txt`,
        size: 1,
        isImage: false,
        mimeType: file.mimeType ?? '',
      })),
    }))
  return {
    id,
    title: options.title ?? id,
    createdAt: options.createdAt ?? 1000,
    updatedAt: options.updatedAt ?? 2000,
    messages,
  }
}

const withStore = async (
  fn: (store: SessionStore, root: string) => Promise<void> | void
): Promise<void> => {
  const root = makeRoot()
  const store = createSessionStore(userDir(root))
  try {
    await fn(store, root)
  } finally {
    store.close()
  }
}

test('readSessionEnvelope：读 id、标题、时间和全部消息，附件跨分支收集', () => {
  const value = {
    id: 's1',
    title: '标题',
    createdAt: 10,
    updatedAt: 20,
    messages: [
      { id: 'u1', role: 'user', files: [{ id: 'f1' }, { id: 'f2' }] },
      { id: 'a1', role: 'assistant', blocks: [] },
      { id: 'u2', role: 'user', files: [{ id: 'f2' }, { id: 'f3' }] },
    ],
  }
  const result = readSessionEnvelope(value, 's1')
  assert.equal(result.ok, true)
  if (!result.ok) {
    return
  }
  assert.equal(result.envelope.id, 's1')
  assert.equal(result.envelope.title, '标题')
  assert.equal(result.envelope.createdAt, 10)
  assert.equal(result.envelope.updatedAt, 20)
  assert.equal(result.envelope.messages.length, 3)
  assert.deepEqual(collectFileIds(value), ['f1', 'f2', 'f3'])
  // 不属于提问的附件字段不参与引用
  assert.deepEqual(collectFileIds({ messages: [{ role: 'assistant', files: [{ id: 'x' }] }] }), [])
})

test('readSessionEnvelope：id 对不上或字段不合格时给出说明', () => {
  const valid = makeSession('s1')
  const cases: { value: unknown; pathId?: string; message: RegExp }[] = [
    { value: null, message: /对象/ },
    { value: [], message: /对象/ },
    { value: { ...valid, id: undefined }, message: /缺少 id/ },
    { value: { ...valid, id: 'a:b' }, message: /会话 id 不合法/ },
    { value: { ...valid, id: 'other' }, pathId: 's1', message: /路径不一致/ },
    { value: { ...valid, title: 1 }, message: /title/ },
    { value: { ...valid, createdAt: 'x' }, message: /createdAt/ },
    { value: { ...valid, updatedAt: Infinity }, message: /updatedAt/ },
    { value: { ...valid, messages: {} }, message: /messages/ },
    { value: { ...valid, messages: [1] }, message: /第 1 条消息/ },
    {
      value: { ...valid, messages: [{ role: 'user', files: undefined }] },
      message: /files/,
    },
    {
      value: { ...valid, messages: [{ role: 'user', files: [{ name: 'a' }] }] },
      message: /附件缺少 id/,
    },
  ]
  for (const item of cases) {
    const result = readSessionEnvelope(item.value, item.pathId)
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.match(result.message, item.message)
    }
  }
  assert.equal(readSessionEnvelope(valid).ok, true)
})

test('applyImportTypes：按 types 回填 mimeType，没有的改成空字符串，入参不变', () => {
  const value = makeSession('s1', {
    files: [
      [
        { id: 'f1', mimeType: 'text/plain' },
        { id: 'f2', mimeType: 'image/png' },
      ],
    ],
  })
  const updated = applyImportTypes(value, { f1: 'image/jpeg' }) as Record<string, unknown>
  const messages = updated.messages as {
    files: { id: string; mimeType: string; isImage: boolean }[]
  }[]
  assert.deepEqual(
    messages[0].files.map((file) => file.mimeType),
    ['image/jpeg', '']
  )
  // 其余字段保留
  assert.equal(messages[0].files[0].isImage, false)
  // 原会话没有被改
  const original = value.messages as { files: { mimeType: string }[] }[]
  assert.equal(original[0].files[0].mimeType, 'text/plain')
})

test('关掉再打开 chat.db，数据还在；库是 WAL、版本号 1、没有 rev 列', async () => {
  const root = makeRoot()
  const sessionValue = makeSession('s1', { title: '你好', updatedAt: 3000 })
  const first = createSessionStore(userDir(root))
  first.save(sessionValue)
  first.close()

  const second = createSessionStore(userDir(root))
  try {
    assert.deepEqual(second.list(), [{ id: 's1', title: '你好', createdAt: 1000, updatedAt: 3000 }])
    assert.deepEqual(second.get('s1'), sessionValue)
  } finally {
    second.close()
  }

  const db = new DatabaseSync(sessionDbPath(userDir(root)))
  try {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 1)
    assert.equal(db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal')
    const columns = db
      .prepare('PRAGMA table_info(sessions)')
      .all()
      .map((row) => row.name)
    assert.deepEqual(columns, ['id', 'title', 'created_at', 'updated_at', 'data'])
  } finally {
    db.close()
  }
})

test('保存是 upsert：同 id 覆盖内容和摘要，改标题只动标题', async () => {
  await withStore(async (store) => {
    store.save(makeSession('s1', { title: '第一版' }))
    const second = makeSession('s1', { title: '第二版', updatedAt: 5000 })
    store.save(second)
    assert.deepEqual(store.get('s1'), second)
    assert.deepEqual(store.list(), [
      { id: 's1', title: '第二版', createdAt: 1000, updatedAt: 5000 },
    ])

    assert.equal(store.rename('s1', '改名'), true)
    const renamed = store.get('s1')
    assert.ok(renamed)
    assert.equal(renamed.title, '改名')
    assert.equal(renamed.updatedAt, 5000)
    assert.deepEqual(store.list()[0], {
      id: 's1',
      title: '改名',
      createdAt: 1000,
      updatedAt: 5000,
    })
    assert.equal(store.rename('missing', 'x'), false)
  })
})

test('删除会话：不存在的再删是空操作，删掉之后同 id 可以直接再保存', async () => {
  await withStore((store) => {
    store.save(makeSession('s1', { files: [[{ id: 'f1' }]] }))
    assert.deepEqual(store.remove('s1'), { existed: true, orphanFileIds: ['f1'] })
    assert.equal(store.get('s1'), null)
    assert.deepEqual(store.remove('missing'), { existed: false, orphanFileIds: [] })

    // 没有删除保护期，后端是唯一的写入者
    store.save(makeSession('s1', { title: '新的' }))
    assert.equal(store.get('s1')?.title, '新的')
  })
})

test('附件引用：共用的附件留着，最后一个引用删掉才跟着删', async () => {
  await withStore(async (store) => {
    store.save(makeSession('a', { files: [[{ id: 'f1' }]] }))
    store.save(makeSession('b', { files: [[{ id: 'f1' }, { id: 'f2' }]] }))
    assert.deepEqual(store.remove('a'), { existed: true, orphanFileIds: [] })
    assert.deepEqual(store.remove('b'), { existed: true, orphanFileIds: ['f1', 'f2'] })
    assert.deepEqual(store.list(), [])
  })
})

test('导入：提交后旧会话和旧附件被替换，暂存清空', async () => {
  const root = makeRoot()
  const user = userDir(root)
  const store = createSessionStore(user)
  const files = createFileStore(user)
  try {
    await files.save('old-file', Buffer.from('旧'), 'old.txt', 'text/plain')
    await files.save('shared', Buffer.from('共用'), 'shared.txt', 'text/plain')
    store.save(makeSession('old', { files: [[{ id: 'shared' }, { id: 'old-file' }]] }))

    const importId = store.beginImport()
    assert.equal(store.isCurrentImport(importId), true)
    const staged = createFileStore(path.join(user, 'imports', importId))
    await staged.save('new-file', Buffer.from('新'), 'new.txt', 'text/plain')
    const newSession = makeSession('new', {
      files: [[{ id: 'shared' }, { id: 'new-file' }]],
    })
    assert.deepEqual(store.stageSessions(importId, [newSession]), { type: 'ok' })

    const summaries = await store.commitImport(importId, files, true)
    assert.deepEqual(summaries, [{ id: 'new', title: 'new', createdAt: 1000, updatedAt: 2000 }])
    assert.deepEqual(store.list(), summaries)
    assert.deepEqual(store.get('new'), newSession)
    assert.equal(store.get('old'), null)
    assert.equal(await files.get('old-file'), null, '提交后没人引用的旧附件要删掉')
    // 导入的会话也引用它，导入后仍然有人引用
    assert.equal((await files.get('shared'))?.data.toString('utf8'), '共用')
    assert.equal((await files.get('new-file'))?.data.toString('utf8'), '新')
    // 导入时写进了 session_files，删这份会话时才知道哪些附件没人用了
    assert.deepEqual(new Set(store.remove('new').orphanFileIds), new Set(['shared', 'new-file']))
    assert.equal(existsSync(path.join(user, 'imports', importId)), false)
    assert.equal(store.isCurrentImport(importId), false)
    assert.equal(await store.commitImport(importId, files, true), null)
  } finally {
    store.close()
  }
})

test('导入只补不替换：已有的会话和附件不动，只写后端没有的', async () => {
  const root = makeRoot()
  const user = userDir(root)
  const store = createSessionStore(user)
  const files = createFileStore(user)
  try {
    await files.save('old-file', Buffer.from('旧'), 'old.txt', 'text/plain')
    store.save(makeSession('old', { title: '原来的', files: [[{ id: 'old-file' }]] }))

    const importId = store.beginImport()
    const staged = createFileStore(path.join(user, 'imports', importId))
    await staged.save('new-file', Buffer.from('新'), 'new.txt', 'text/plain')
    store.stageSessions(importId, [
      makeSession('old', { title: '导入的', files: [[{ id: 'new-file' }]] }),
      makeSession('added', { files: [[{ id: 'new-file' }]] }),
    ])

    const summaries = await store.commitImport(importId, files, false)
    assert.ok(summaries)
    assert.deepEqual(summaries.map((summary) => summary.id).sort(), ['added', 'old'])
    // 同 id 的会话保留原来的内容和标题
    assert.equal(store.get('old')?.title, '原来的')
    assert.equal((await files.get('old-file'))?.data.toString('utf8'), '旧')
    assert.equal((await files.get('new-file'))?.data.toString('utf8'), '新')
    // 旧会话的引用还在，删除时只清它自己的附件
    assert.deepEqual(store.remove('old').orphanFileIds, ['old-file'])
    assert.deepEqual(new Set(store.remove('added').orphanFileIds), new Set(['new-file']))
  } finally {
    store.close()
  }
})

test('导入：提交中途写附件失败时，旧会话和旧附件都还在', async () => {
  const root = makeRoot()
  const user = userDir(root)
  const store = createSessionStore(user)
  const files = createFileStore(user)
  try {
    await files.save('old-file', Buffer.from('旧'), 'old.txt', 'text/plain')
    store.save(makeSession('old', { files: [[{ id: 'old-file' }]] }))

    const importId = store.beginImport()
    const staged = createFileStore(path.join(user, 'imports', importId))
    await staged.save('first', Buffer.from('一'), 'a.txt', 'text/plain')
    await staged.save('second', Buffer.from('二'), 'b.txt', 'text/plain')
    store.stageSessions(importId, [makeSession('new', { files: [[{ id: 'first' }]] })])

    let copies = 0
    const failing: FileStore = {
      ...files,
      save: async (id, data, name, type) => {
        copies += 1
        if (id === 'second') {
          throw new Error('磁盘满了')
        }
        await files.save(id, data, name, type)
      },
    }
    await assert.rejects(store.commitImport(importId, failing, true), /磁盘满了/)
    assert.equal(copies >= 1, true)
    assert.deepEqual(
      store.list().map((summary) => summary.id),
      ['old']
    )
    assert.equal((await files.get('old-file'))?.data.toString('utf8'), '旧')
    assert.equal(store.isCurrentImport(importId), true)
  } finally {
    store.close()
  }
})

test('重新打开库会清掉没完成的导入', async () => {
  const root = makeRoot()
  const user = userDir(root)
  const first = createSessionStore(user)
  const importId = first.beginImport()
  first.stageSessions(importId, [makeSession('staged')])
  const staged = createFileStore(path.join(user, 'imports', importId))
  await staged.save('f1', Buffer.from('x'), 'x.txt', 'text/plain')
  first.close()

  const second = createSessionStore(user)
  try {
    assert.equal(existsSync(path.join(user, 'imports', importId)), false)
    assert.equal(second.isCurrentImport(importId), false)
    assert.deepEqual(second.stageSessions(importId, [makeSession('s')]), {
      type: 'not_current',
    })
    assert.deepEqual(second.list(), [])
  } finally {
    second.close()
  }

  const db = new DatabaseSync(sessionDbPath(user))
  try {
    assert.equal(db.prepare('SELECT count(*) AS count FROM import_sessions').get()?.count, 0)
  } finally {
    db.close()
  }
})

test('saveReply：只替换这一条消息，标题不覆盖，行或消息没了就什么也不做', async () => {
  await withStore((store) => {
    const user: UserMessage = {
      id: 'u1',
      role: 'user',
      content: '问',
      files: [],
      createdAt: 1,
      parentId: null,
      selectedChildId: 'a1',
    }
    const pending: AssistantMessage = {
      id: 'a1',
      role: 'assistant',
      createdAt: 2,
      model: { provider: 'deepseek', id: 'deepseek-flash' },
      thinking: false,
      search: false,
      sandbox: false,
      replay: null,
      status: 'pending',
      blocks: [],
      parentId: 'u1',
    }
    const session: Session = {
      id: 's1',
      title: '',
      createdAt: 1,
      updatedAt: 2,
      rootMessageId: 'u1',
      messages: [user, pending],
    }
    store.save(session)
    const done: AssistantMessage = {
      ...pending,
      status: 'done',
      stopReason: 'end_turn',
      blocks: [{ type: 'text', text: '答' }],
    }

    store.saveReply('s1', done, '标题')
    const stored = store.get('s1')
    assert.ok(stored)
    assert.equal(stored.title, '标题')
    // 摘要里的时间不动
    assert.equal(stored.updatedAt, 2)
    const reply = stored.messages[1]
    assert.equal(reply.role, 'assistant')
    if (reply.role === 'assistant') {
      assert.equal(reply.status, 'done')
      assert.deepEqual(reply.blocks, [{ type: 'text', text: '答' }])
      // 分支关系沿用存着的那条
      assert.equal(reply.parentId, 'u1')
    }

    // 标题已经不为空，后面的写入不覆盖
    store.saveReply('s1', { ...done, status: 'stopped' }, '别的标题')
    const renamed = store.get('s1')
    assert.ok(renamed)
    assert.equal(renamed.title, '标题')
    const stopped = renamed.messages[1]
    assert.equal(stopped.role, 'assistant')
    if (stopped.role === 'assistant') {
      assert.equal(stopped.status, 'stopped')
    }

    // 存着的会话里没有这条消息：什么都不改
    store.saveReply('s1', { ...done, id: 'missing' }, '再一个标题')
    assert.deepEqual(store.get('s1'), renamed)

    // 这一轮没产生标题时不补
    store.save({ ...session, title: '' })
    store.saveReply('s1', done, null)
    assert.equal(store.get('s1')?.title, '')

    // 行已经被删掉（例如导入替换了全部）：不写回来
    store.remove('s1')
    store.saveReply('s1', done, '标题')
    assert.equal(store.get('s1'), null)
  })
})

test('FileStore.remove：删掉附件，重复删和不合法 id 都什么也不做', async () => {
  await withStore(async (_store, root) => {
    const files = createFileStore(userDir(root))
    await files.save('f1', Buffer.from('x'), 'x.txt', 'text/plain')
    await files.save('f2', Buffer.from('y'), 'y.txt', 'text/plain')
    await files.remove('f1')
    assert.equal(await files.get('f1'), null)
    assert.equal((await files.get('f2'))?.data.toString('utf8'), 'y')
    await files.remove('f1')
    await files.remove('../escape')
    assert.equal((await files.get('f2'))?.data.toString('utf8'), 'y')
  })
})
