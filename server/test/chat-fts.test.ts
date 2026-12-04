import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test } from 'node:test'
import type { ToolCall } from '@earendil-works/pi-ai'
import type { AssistantMessage, ReplyBlock, Session, UserMessage } from '../../shared/session.ts'
import { createFileStore, userDir } from '../src/storage/files.ts'
import { ANONYMOUS_USER_ID } from '../src/users/ids.ts'
import {
  buildFtsMatchQuery,
  DEFAULT_SEARCH_LIMIT,
  extractChatMessages,
  formatChatDate,
  MAX_SEARCH_LIMIT,
  READ_CHAT_MAX_CHARS,
  segmentForFts,
  sessionPlainText,
  SNIPPET_CHARS,
} from '../src/storage/fts.ts'
import { createSessionStore, sessionDbPath, type SessionStore } from '../src/storage/sessions.ts'
import type { ChatTool, ToolContext } from '../src/tools/index.ts'
import {
  createMemoryTools,
  MEMORY_TOOL_NAMES,
  type MemoryToolDeps,
  type MonthlyDigest,
} from '../src/tools/memory.ts'

/** 历史会话的 FTS5 索引、纯文本抽取和三个只读记忆检索工具。 */

const tempDirs: string[] = []

const makeRoot = (): string => {
  const root = mkdtempSync(path.join(tmpdir(), 'chatbot-chat-fts-'))
  tempDirs.push(root)
  return root
}

after(() => {
  for (const root of tempDirs) {
    rmSync(root, { recursive: true, force: true })
  }
})

/** 用本地中午的时间戳，避免时区把日期推到前一天或后一天。 */
const localNoon = (year: number, month: number, day: number): number =>
  new Date(year, month - 1, day, 12, 0, 0).getTime()

const userMessage = (id: string, content: string, createdAt = 1): UserMessage => ({
  id,
  role: 'user',
  content,
  files: [],
  createdAt,
})

const textBlock = (text: string): ReplyBlock => ({ type: 'text', text })

const thinkingBlock = (thinking: string): ReplyBlock => ({ type: 'thinking', thinking })

const toolBlock = (output: string): ReplyBlock => ({
  type: 'tool',
  toolCallId: 'call-1',
  tool: 'web_search',
  input: {},
  status: 'done',
  output,
  exitCode: null,
  durationMs: null,
  sources: null,
  pages: null,
})

const assistantMessage = (id: string, blocks: ReplyBlock[], createdAt = 2): AssistantMessage => ({
  id,
  role: 'assistant',
  createdAt,
  model: null,
  replay: null,
  status: 'done',
  blocks,
})

const makeSession = (
  id: string,
  options: {
    title?: string
    updatedAt?: number
    messages?: Session['messages']
    rootMessageId?: string | null
  } = {}
): Session => ({
  id,
  title: options.title ?? id,
  createdAt: (options.updatedAt ?? 2000) - 1000,
  updatedAt: options.updatedAt ?? 2000,
  messages: options.messages ?? [],
  ...(options.rootMessageId === undefined ? {} : { rootMessageId: options.rootMessageId }),
})

const withStore = async (fn: (store: SessionStore) => Promise<void> | void): Promise<void> => {
  const root = makeRoot()
  const store = createSessionStore(userDir(root, ANONYMOUS_USER_ID))
  try {
    await fn(store)
  } finally {
    store.close()
  }
}

const LEGACY_SCHEMA = `
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX sessions_updated_at ON sessions(updated_at DESC);
CREATE TABLE session_files (
  session_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  PRIMARY KEY (session_id, file_id)
);
CREATE INDEX session_files_file_id ON session_files(file_id);
CREATE TABLE import_sessions (
  id TEXT PRIMARY KEY,
  data TEXT NOT NULL
);
PRAGMA user_version = 1;
`

/** 造一个升级前版本的 chat.db；可选地先建一张空的 chats_fts。 */
const createLegacyDb = (user: string, sessions: readonly Session[], withFtsTable = false): void => {
  mkdirSync(user, { recursive: true })
  const db = new DatabaseSync(sessionDbPath(user))
  try {
    db.exec(LEGACY_SCHEMA)
    if (withFtsTable) {
      db.exec(`CREATE VIRTUAL TABLE chats_fts USING fts5(
        session_id UNINDEXED,
        updated_at UNINDEXED,
        title,
        body,
        tokenize='unicode61'
      );`)
    }
    const insert = db.prepare(
      'INSERT INTO sessions (id, title, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?)'
    )
    for (const session of sessions) {
      insert.run(
        session.id,
        session.title,
        session.createdAt,
        session.updatedAt,
        JSON.stringify(session)
      )
    }
  } finally {
    db.close()
  }
}

const toolCall = (name: string, args: Record<string, string | number>): ToolCall => ({
  type: 'toolCall',
  id: `call-${name}`,
  name,
  arguments: args,
})

const toolContext = (): ToolContext => ({
  signal: new AbortController().signal,
  search: null,
  sandbox: null,
  cite: () => 0,
  redact: (text) => text,
})

const fakeDeps = (overrides: Partial<MemoryToolDeps> = {}): MemoryToolDeps => ({
  searchChats: () => [],
  readChat: () => null,
  readMonthlyDigests: () => [],
  ...overrides,
})

const toolNamed = (deps: MemoryToolDeps, name: string): ChatTool => {
  const found = createMemoryTools(deps).find((tool) => tool.name === name)
  assert.ok(found, `没有找到工具 ${name}`)
  return found
}

test('segmentForFts：ASCII 词元与 CJK 2-gram 混排', () => {
  assert.deepEqual(segmentForFts('STM32F429 开发板 y=sin x 图像'), [
    'stm32f429',
    '开发',
    '发板',
    'y',
    'sin',
    'x',
    '图像',
  ])
  assert.deepEqual(segmentForFts('我爱北京'), ['我爱', '爱北', '北京'])
  assert.deepEqual(segmentForFts('租'), ['租'])
  assert.deepEqual(segmentForFts('C++ 与 C#'), ['c', '与', 'c'])
  assert.deepEqual(segmentForFts('，。！？'), [])
  assert.deepEqual(segmentForFts(''), [])
})

test('buildFtsMatchQuery：去重、过滤停用双字词、引号安全', () => {
  assert.equal(buildFtsMatchQuery('我们 租房 租房'), '"租房"')
  // 整条查询都是停用词时不过滤，否则什么都搜不到
  assert.equal(buildFtsMatchQuery('什么'), '"什么"')
  assert.equal(buildFtsMatchQuery('STM32 GPIO'), '"stm32" OR "gpio"')
  // 引号和 FTS 语法都被切词挡在外面
  assert.equal(buildFtsMatchQuery('" OR 1=1 --'), '"or" OR "1"')
  assert.equal(buildFtsMatchQuery('   '), null)
  assert.equal(buildFtsMatchQuery('，。'), null)
})

test('formatChatDate：按本地时区给出 YYYY-MM-DD', () => {
  assert.equal(formatChatDate(localNoon(2026, 11, 29)), '2026-11-29')
  assert.equal(formatChatDate(localNoon(2026, 1, 2)), '2026-01-02')
})

test('只索引纯对话文本：思考、工具返回和模板提示都不进索引', async () => {
  const session = makeSession('s1', {
    title: '排障记录',
    messages: [
      userMessage('u1', 'STM32 的引脚怎么接'),
      assistantMessage('a1', [
        thinkingBlock('思考里的秘密关键词甲'),
        toolBlock('工具返回的秘密关键词乙'),
        textBlock('引脚接 PA9，最终答案丙'),
        { type: 'text', text: '模板提示丁', isTemplate: true },
      ]),
    ],
  })
  assert.equal(sessionPlainText(session), 'STM32 的引脚怎么接\n\n引脚接 PA9，最终答案丙')
  assert.deepEqual(extractChatMessages(session), [
    { role: 'user', text: 'STM32 的引脚怎么接' },
    { role: 'assistant', text: '引脚接 PA9，最终答案丙' },
  ])

  await withStore((store) => {
    store.save(session)
    assert.equal(store.searchChats('秘密关键词甲').length, 0)
    assert.equal(store.searchChats('秘密关键词乙').length, 0)
    assert.equal(store.searchChats('模板提示丁').length, 0)
    assert.equal(store.searchChats('最终答案').length, 1)
    assert.equal(store.searchChats('引脚').length, 1)
  })
})

test('检索按 bm25 排序，标题命中权重是正文的 3 倍', async () => {
  await withStore((store) => {
    store.save(
      makeSession('title-hit', {
        title: '租房合同注意事项',
        updatedAt: 1000,
        messages: [userMessage('u1', '今天讨论合同细节')],
      })
    )
    store.save(
      makeSession('body-hit', {
        title: '日常记录',
        updatedAt: 2000,
        messages: [userMessage('u1', '租房')],
      })
    )
    const results = store.searchChats('租房')
    assert.deepEqual(
      results.map((result) => result.sessionId),
      ['title-hit', 'body-hit']
    )
    assert.ok(results[0].score > results[1].score)
  })
})

test('同名异时会话：检索能区分日期，相关度相同时按更新时间倒序', async () => {
  await withStore((store) => {
    const older = localNoon(2026, 10, 1)
    const newer = localNoon(2026, 11, 20)
    store.save(
      makeSession('deposit', {
        title: '租房记录',
        updatedAt: older,
        messages: [userMessage('u1', '押金退不退')],
      })
    )
    store.save(
      makeSession('agent', {
        title: '租房记录',
        updatedAt: newer,
        messages: [userMessage('u1', '中介费多少')],
      })
    )
    assert.deepEqual(
      store.searchChats('押金').map((result) => result.sessionId),
      ['deposit']
    )
    assert.deepEqual(
      store.searchChats('中介费').map((result) => result.sessionId),
      ['agent']
    )

    // 标题和正文都相同时 bm25 同分，按 updated_at 倒序
    store.save(
      makeSession('older-same', {
        title: '同名记录',
        updatedAt: older,
        messages: [userMessage('u1', '看了两套房子')],
      })
    )
    store.save(
      makeSession('newer-same', {
        title: '同名记录',
        updatedAt: newer,
        messages: [userMessage('u1', '看了两套房子')],
      })
    )
    const results = store.searchChats('看了两套')
    assert.deepEqual(
      results.map((result) => result.sessionId),
      ['newer-same', 'older-same']
    )
    assert.equal(results[0].date, '2026-11-20')
    assert.equal(results[1].date, '2026-10-01')
  })
})

test('searchChats：片段约 200 字，命中词尽量居中', async () => {
  await withStore((store) => {
    const body = `${'前'.repeat(300)}租房合同${'后'.repeat(300)}`
    store.save(makeSession('s1', { title: '长文', messages: [userMessage('u1', body)] }))
    const results = store.searchChats('租房')
    assert.equal(results.length, 1)
    const snippet = results[0].snippet
    assert.equal(snippet.includes('租房合同'), true)
    assert.equal(snippet.startsWith('…'), true)
    assert.equal(snippet.endsWith('…'), true)
    assert.ok([...snippet].length <= SNIPPET_CHARS + 2)
    const hit = snippet.indexOf('租房合同')
    assert.ok(hit > 50 && hit < 150, `命中词应大致居中，实际位置 ${hit}`)
  })
})

test('searchChats：默认 5 条，最多 15 条', async () => {
  await withStore((store) => {
    for (let index = 0; index < 20; index += 1) {
      store.save(
        makeSession(`s${index}`, {
          updatedAt: 1000 + index,
          messages: [userMessage('u1', '租房')],
        })
      )
    }
    assert.equal(store.searchChats('租房').length, DEFAULT_SEARCH_LIMIT)
    assert.equal(store.searchChats('租房', 2).length, 2)
    assert.equal(store.searchChats('租房', 100).length, MAX_SEARCH_LIMIT)
    assert.equal(store.searchChats('租房', 0).length, 1)
    assert.equal(store.searchChats('').length, 0)
    assert.equal(store.searchChats('   ').length, 0)
  })
})

test('保存、改名、删除会话时索引跟着同步', async () => {
  await withStore((store) => {
    // 用没有共同双字词的词，避免 bigram 交叉命中掩盖索引没删干净的问题
    store.save(
      makeSession('s1', {
        title: '苹果',
        messages: [userMessage('u1', '香蕉牛奶')],
      })
    )
    assert.equal(store.searchChats('苹果').length, 1)
    assert.equal(store.searchChats('香蕉').length, 1)

    store.save(
      makeSession('s1', {
        title: '西瓜',
        updatedAt: 3000,
        messages: [userMessage('u1', '葡萄果汁')],
      })
    )
    assert.equal(store.searchChats('苹果').length, 0)
    assert.equal(store.searchChats('香蕉').length, 0)
    assert.equal(store.searchChats('西瓜').length, 1)
    assert.equal(store.searchChats('葡萄').length, 1)

    assert.equal(store.rename('s1', '柠檬'), true)
    assert.equal(store.searchChats('西瓜').length, 0)
    assert.equal(store.searchChats('柠檬').length, 1)
    assert.equal(store.searchChats('葡萄').length, 1)

    store.remove('s1')
    assert.equal(store.searchChats('葡萄').length, 0)
    assert.equal(store.searchChats('柠檬').length, 0)
  })
})

test('saveReply：最终回复和自动标题写进索引，思考和工具输出不写', async () => {
  await withStore((store) => {
    const question = userMessage('u1', '问题')
    const pending: AssistantMessage = {
      id: 'a1',
      role: 'assistant',
      createdAt: 2,
      model: null,
      replay: null,
      status: 'pending',
      blocks: [],
    }
    store.save({
      id: 's1',
      title: '',
      createdAt: 1,
      updatedAt: 2,
      messages: [question, pending],
    })
    const done: AssistantMessage = {
      ...pending,
      status: 'done',
      stopReason: 'end_turn',
      blocks: [thinkingBlock('思考内容甲'), toolBlock('工具输出乙'), textBlock('最终回复丙')],
    }
    store.saveReply('s1', done, '自动标题')
    assert.equal(store.searchChats('最终回复').length, 1)
    assert.equal(store.searchChats('思考内容').length, 0)
    assert.equal(store.searchChats('工具输出').length, 0)
    assert.equal(store.searchChats('自动标题').length, 1)
    const transcript = store.readChat('s1')
    assert.ok(transcript)
    assert.deepEqual(transcript.messages, [
      { role: 'user', text: '问题' },
      { role: 'assistant', text: '最终回复丙' },
    ])
  })
})

test('readChat：返回日期、标题和纯文本消息，超长安全截断', async () => {
  await withStore((store) => {
    const at = localNoon(2026, 11, 29)
    store.save(
      makeSession('s1', {
        title: '租房记录',
        updatedAt: at,
        messages: [
          userMessage('u1', '你好'),
          assistantMessage('a1', [thinkingBlock('想'), toolBlock('工具'), textBlock('回答正文')]),
        ],
      })
    )
    const transcript = store.readChat('s1')
    assert.ok(transcript)
    assert.equal(transcript.sessionId, 's1')
    assert.equal(transcript.title, '租房记录')
    assert.equal(transcript.date, '2026-11-29')
    assert.deepEqual(transcript.messages, [
      { role: 'user', text: '你好' },
      { role: 'assistant', text: '回答正文' },
    ])
    assert.equal(transcript.truncated, false)
    assert.equal(store.readChat('missing'), null)

    const long = '字'.repeat(READ_CHAT_MAX_CHARS + 500)
    store.save(makeSession('long', { messages: [userMessage('u1', long)] }))
    const truncated = store.readChat('long')
    assert.ok(truncated)
    assert.equal(truncated.truncated, true)
    const first = truncated.messages[0]
    assert.ok(first)
    assert.equal([...first.text].length, READ_CHAT_MAX_CHARS)
  })
})

test('只索引当前选中的分支', async () => {
  await withStore((store) => {
    const root: UserMessage = {
      ...userMessage('u1', '主线问题'),
      parentId: null,
      selectedChildId: 'a1',
    }
    const selected: AssistantMessage = {
      ...assistantMessage('a1', [textBlock('选中的回答甲')]),
      parentId: 'u1',
    }
    const alternative: AssistantMessage = {
      ...assistantMessage('a2', [textBlock('放弃的答案乙')]),
      parentId: 'u1',
    }
    store.save({
      id: 's1',
      title: '分支',
      createdAt: 1,
      updatedAt: 3,
      rootMessageId: 'u1',
      messages: [root, selected, alternative],
    })
    assert.equal(store.searchChats('回答甲').length, 1)
    assert.equal(store.searchChats('答案乙').length, 0)
    const transcript = store.readChat('s1')
    assert.ok(transcript)
    assert.deepEqual(
      transcript.messages.map((message) => message.text),
      ['主线问题', '选中的回答甲']
    )
  })
})

test('导入提交和清空导入时索引跟着换', async () => {
  const root = makeRoot()
  const user = userDir(root, ANONYMOUS_USER_ID)
  const store = createSessionStore(user)
  const files = createFileStore(user)
  try {
    store.save(makeSession('old', { title: '苹果', messages: [userMessage('u1', '香蕉牛奶')] }))
    assert.equal(store.searchChats('苹果').length, 1)
    assert.equal(store.searchChats('香蕉').length, 1)

    const importId = store.beginImport()
    assert.deepEqual(
      store.stageSessions(importId, [
        makeSession('new', { title: '西瓜', messages: [userMessage('u1', '葡萄果汁')] }),
      ]),
      { type: 'ok' }
    )
    await store.commitImport(importId, files)
    assert.equal(store.searchChats('苹果').length, 0)
    assert.equal(store.searchChats('香蕉').length, 0)
    assert.equal(store.searchChats('西瓜').length, 1)
    assert.equal(store.searchChats('葡萄').length, 1)

    const emptyImport = store.beginImport()
    await store.commitImport(emptyImport, files)
    assert.equal(store.list().length, 0)
    assert.equal(store.searchChats('西瓜').length, 0)
    assert.equal(store.searchChats('葡萄').length, 0)
  } finally {
    store.close()
  }
})

test('老库没有 chats_fts 时，打开后自动回填一次索引', () => {
  const root = makeRoot()
  const user = userDir(root, ANONYMOUS_USER_ID)
  const at = localNoon(2026, 11, 29)
  createLegacyDb(user, [
    makeSession('old', {
      title: '租房记录',
      updatedAt: at,
      messages: [userMessage('u1', '押金和中介费')],
    }),
  ])

  const store = createSessionStore(user)
  try {
    const results = store.searchChats('押金')
    assert.equal(results.length, 1)
    assert.equal(results[0].sessionId, 'old')
    assert.equal(results[0].date, '2026-11-29')
    assert.equal(store.searchChats('租房').length, 1)
  } finally {
    store.close()
  }

  const db = new DatabaseSync(sessionDbPath(user))
  try {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 1)
    assert.equal(db.prepare('SELECT count(*) AS count FROM chats_fts').get()?.count, 1)
  } finally {
    db.close()
  }
})

test('老库已有空的 chats_fts 表时也会回填', () => {
  const root = makeRoot()
  const user = userDir(root, ANONYMOUS_USER_ID)
  createLegacyDb(
    user,
    [makeSession('old', { title: '旧会话', messages: [userMessage('u1', '旧内容甲')] })],
    true
  )
  const store = createSessionStore(user)
  try {
    assert.equal(store.searchChats('旧内容').length, 1)
  } finally {
    store.close()
  }
})

test('重新打开已有索引的库不会重复回填', () => {
  const root = makeRoot()
  const user = userDir(root, ANONYMOUS_USER_ID)
  const first = createSessionStore(user)
  first.save(makeSession('s1', { messages: [userMessage('u1', '租房')] }))
  first.close()

  const second = createSessionStore(user)
  try {
    assert.equal(second.searchChats('租房').length, 1)
  } finally {
    second.close()
  }

  const db = new DatabaseSync(sessionDbPath(user))
  try {
    assert.equal(db.prepare('SELECT count(*) AS count FROM chats_fts').get()?.count, 1)
  } finally {
    db.close()
  }
})

test('createMemoryTools：返回三个只读工具，描述按文档', () => {
  const tools = createMemoryTools(fakeDeps())
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [...MEMORY_TOOL_NAMES]
  )
  assert.equal(tools[0].description.startsWith('按关键词检索用户历史对话'), true)
  assert.equal(tools[1].description.startsWith('根据 search_chats 返回的 session_id'), true)
  assert.equal(tools[2].description.startsWith('读取按月整理的极简历史摘要账本'), true)
})

test('search_chats：格式化结果，默认 limit 5，参数不合法时报错', async () => {
  const received = { query: '', limit: undefined as number | undefined }
  const tool = toolNamed(
    fakeDeps({
      searchChats: (query, limit) => {
        received.query = query
        received.limit = limit
        return [
          {
            sessionId: 's1',
            date: '2026-11-29',
            title: '租房记录',
            score: 1,
            snippet: '看了两套房子，押金…',
          },
        ]
      },
    }),
    'search_chats'
  )
  const outcome = await tool.execute(
    toolCall('search_chats', { query: '租房' }),
    toolContext(),
    () => {}
  )
  assert.equal(outcome.status, 'done')
  assert.deepEqual(received, { query: '租房', limit: DEFAULT_SEARCH_LIMIT })
  assert.equal(outcome.content.includes('2026-11-29'), true)
  assert.equal(outcome.content.includes('租房记录'), true)
  assert.equal(outcome.content.includes('session_id: s1'), true)
  assert.equal(outcome.content.includes('看了两套房子'), true)
  assert.equal(outcome.output, '')

  await tool.execute(toolCall('search_chats', { query: '租房', limit: 3 }), toolContext(), () => {})
  assert.equal(received.limit, 3)

  const invalidArgs: Record<string, string | number>[] = [
    {},
    { query: '' },
    { query: '   ' },
    { query: 'x', limit: 0 },
    { query: 'x', limit: MAX_SEARCH_LIMIT + 1 },
    { query: 'x', limit: 1.5 },
  ]
  for (const args of invalidArgs) {
    const failed = await tool.execute(toolCall('search_chats', args), toolContext(), () => {})
    assert.equal(failed.status, 'error', JSON.stringify(args))
  }
})

test('search_chats：没有结果时给出换词提示', async () => {
  const outcome = await toolNamed(fakeDeps(), 'search_chats').execute(
    toolCall('search_chats', { query: '不存在' }),
    toolContext(),
    () => {}
  )
  assert.equal(outcome.status, 'done')
  assert.equal(outcome.content, '没有找到匹配的历史对话。可以换一个关键词再试。')
})

test('search_chats：数据源出错时返回错误', async () => {
  const outcome = await toolNamed(
    fakeDeps({
      searchChats: () => {
        throw new Error('数据库坏了')
      },
    }),
    'search_chats'
  ).execute(toolCall('search_chats', { query: '租房' }), toolContext(), () => {})
  assert.equal(outcome.status, 'error')
  assert.equal(outcome.content, 'search_chats 失败：数据库坏了')
})

test('read_chat：格式化纯文本，找不到和空参数时报错', async () => {
  const tool = toolNamed(
    fakeDeps({
      readChat: (sessionId) =>
        sessionId === 's1'
          ? {
              sessionId: 's1',
              date: '2026-11-29',
              title: '租房记录',
              messages: [
                { role: 'user', text: '押金多少' },
                { role: 'assistant', text: '一个月押金' },
              ],
              truncated: false,
            }
          : null,
    }),
    'read_chat'
  )
  const outcome = await tool.execute(
    toolCall('read_chat', { session_id: 's1' }),
    toolContext(),
    () => {}
  )
  assert.equal(outcome.status, 'done')
  assert.equal(outcome.content.includes('会话：租房记录'), true)
  assert.equal(outcome.content.includes('日期：2026-11-29'), true)
  assert.equal(outcome.content.includes('用户：\n押金多少'), true)
  assert.equal(outcome.content.includes('助手：\n一个月押金'), true)

  const missing = await tool.execute(
    toolCall('read_chat', { session_id: 'missing' }),
    toolContext(),
    () => {}
  )
  assert.equal(missing.status, 'error')
  assert.equal(missing.content, 'read_chat 失败：没有找到会话 missing')

  const empty = await tool.execute(toolCall('read_chat', {}), toolContext(), () => {})
  assert.equal(empty.status, 'error')
})

test('read_chat：截断和没有纯文本时都有说明', async () => {
  const truncatedTool = toolNamed(
    fakeDeps({
      readChat: () => ({
        sessionId: 's1',
        date: '2026-11-29',
        title: '长会话',
        messages: [{ role: 'user', text: '前半段' }],
        truncated: true,
      }),
    }),
    'read_chat'
  )
  const truncated = await truncatedTool.execute(
    toolCall('read_chat', { session_id: 's1' }),
    toolContext(),
    () => {}
  )
  assert.equal(truncated.content.includes('（会话内容过长，已截断）'), true)

  const emptyTool = toolNamed(
    fakeDeps({
      readChat: () => ({
        sessionId: 's1',
        date: '2026-11-29',
        title: '空会话',
        messages: [],
        truncated: false,
      }),
    }),
    'read_chat'
  )
  const empty = await emptyTool.execute(
    toolCall('read_chat', { session_id: 's1' }),
    toolContext(),
    () => {}
  )
  assert.equal(empty.content.includes('这个会话里没有可读的纯文本内容。'), true)
})

test('read_monthly_digests：按月份排序并格式化', async () => {
  const digests: MonthlyDigest[] = [
    { month: '2026-11', text: '[2026-11] 十一月在弄 STM32' },
    { month: '2026-10', text: '十月开始学 Rust' },
  ]
  const outcome = await toolNamed(
    fakeDeps({ readMonthlyDigests: async () => digests }),
    'read_monthly_digests'
  ).execute(toolCall('read_monthly_digests', {}), toolContext(), () => {})
  assert.equal(outcome.status, 'done')
  assert.equal(outcome.content.includes('历史月度摘要（共 2 个月）'), true)
  const october = outcome.content.indexOf('十月开始学 Rust')
  const november = outcome.content.indexOf('十一月在弄 STM32')
  assert.ok(october !== -1 && november !== -1 && october < november)
  assert.equal(outcome.content.includes('[2026-10] 十月开始学 Rust'), true)
})

test('read_monthly_digests：没有摘要和读取失败时', async () => {
  const empty = await toolNamed(fakeDeps(), 'read_monthly_digests').execute(
    toolCall('read_monthly_digests', {}),
    toolContext(),
    () => {}
  )
  assert.equal(empty.status, 'done')
  assert.equal(empty.content, '还没有月度摘要。')

  const failed = await toolNamed(
    fakeDeps({
      readMonthlyDigests: () => {
        throw new Error('账本读不出来')
      },
    }),
    'read_monthly_digests'
  ).execute(toolCall('read_monthly_digests', {}), toolContext(), () => {})
  assert.equal(failed.status, 'error')
  assert.equal(failed.content, 'read_monthly_digests 失败：账本读不出来')
})

test('三个工具接到真实会话库：先搜索再读正文和月度摘要', async () => {
  const root = makeRoot()
  const store = createSessionStore(userDir(root, ANONYMOUS_USER_ID))
  try {
    const at = localNoon(2026, 11, 29)
    store.save(
      makeSession('s1', {
        title: 'STM32 排障',
        updatedAt: at,
        messages: [
          userMessage('u1', 'PA9 引脚接什么'),
          assistantMessage('a1', [thinkingBlock('思考过程'), textBlock('接 LED 的阳极')]),
        ],
      })
    )
    const tools = createMemoryTools({
      searchChats: store.searchChats,
      readChat: store.readChat,
      readMonthlyDigests: () => [{ month: '2026-11', text: '[2026-11] 在做 STM32' }],
    })
    const search = tools.find((tool) => tool.name === 'search_chats')
    const read = tools.find((tool) => tool.name === 'read_chat')
    const digests = tools.find((tool) => tool.name === 'read_monthly_digests')
    assert.ok(search)
    assert.ok(read)
    assert.ok(digests)

    const found = await search.execute(
      toolCall('search_chats', { query: 'PA9 引脚' }),
      toolContext(),
      () => {}
    )
    assert.equal(found.status, 'done')
    assert.equal(found.content.includes('session_id: s1'), true)

    const transcript = await read.execute(
      toolCall('read_chat', { session_id: 's1' }),
      toolContext(),
      () => {}
    )
    assert.equal(transcript.status, 'done')
    assert.equal(transcript.content.includes('PA9 引脚接什么'), true)
    assert.equal(transcript.content.includes('接 LED 的阳极'), true)
    assert.equal(transcript.content.includes('思考过程'), false)

    const ledger = await digests.execute(
      toolCall('read_monthly_digests', {}),
      toolContext(),
      () => {}
    )
    assert.equal(ledger.status, 'done')
    assert.equal(ledger.content.includes('在做 STM32'), true)
  } finally {
    store.close()
  }
})

test('历史检索工具自动排除当前进行中的会话，read_chat 也不重复读取当前会话', async () => {
  const root = makeRoot()
  const store = createSessionStore(userDir(root, ANONYMOUS_USER_ID))
  try {
    const at = localNoon(2026, 11, 29)
    store.save(
      makeSession('old-session', {
        title: '旧的 STM32 讨论',
        updatedAt: at - 10_000,
        messages: [userMessage('u1', 'STM32 PA9 接哪里')],
      })
    )
    store.save(
      makeSession('current-session', {
        title: 'STM32 选型提问',
        updatedAt: at,
        messages: [userMessage('u1', 'STM32 之前讨论的 PA9 接哪里')],
      })
    )
    // limit=1 且排除当前会话时，应把额度留给历史会话，不浪费名额
    const direct = store.searchChats('STM32 PA9', 1, { excludeSessionId: 'current-session' })
    assert.deepEqual(
      direct.map((item) => item.sessionId),
      ['old-session']
    )

    const tools = createMemoryTools({
      currentSessionId: 'current-session',
      searchChats: store.searchChats,
      readChat: store.readChat,
      readMonthlyDigests: () => [],
    })
    const search = tools.find((tool) => tool.name === 'search_chats')
    const read = tools.find((tool) => tool.name === 'read_chat')
    assert.ok(search)
    assert.ok(read)

    const found = await search.execute(
      toolCall('search_chats', { query: 'STM32 PA9' }),
      toolContext(),
      () => {}
    )
    assert.equal(found.status, 'done')
    assert.equal(found.content.includes('session_id: old-session'), true)
    assert.equal(found.content.includes('session_id: current-session'), false)

    const selfRead = await read.execute(
      toolCall('read_chat', { session_id: 'current-session' }),
      toolContext(),
      () => {}
    )
    assert.equal(selfRead.status, 'done')
    assert.match(selfRead.content, /当前正在进行的对话/)
  } finally {
    store.close()
  }
})

test('read_chat：超长会话按消息边界翻页，支持正数 offset 和负数直达末尾', async () => {
  const root = makeRoot()
  const store = createSessionStore(userDir(root, ANONYMOUS_USER_ID))
  try {
    const chunk = (label: string, size: number): string => `${label}-${'文'.repeat(size)}`
    store.save(
      makeSession('long-chat', {
        title: '超长排障会话',
        updatedAt: localNoon(2026, 11, 29),
        messages: [
          userMessage('u1', chunk('M1', 9000)),
          assistantMessage('a1', [textBlock(chunk('M2', 9000))]),
          userMessage('u2', chunk('M3', 9000)),
          assistantMessage('a2', [textBlock('M4-最终结论：确认接 PA9')]),
        ],
      })
    )

    // 第一页：M1 + M2 共 18,006 字，M3 放不下时不切半条消息，干净停在 offset=2
    const page1 = store.readChat('long-chat')
    assert.ok(page1)
    assert.equal(page1.truncated, true)
    assert.equal(page1.totalMessages, 4)
    assert.equal(page1.offset, 0)
    assert.equal(page1.nextOffset, 2)
    assert.equal(page1.messages.length, 2)
    assert.equal(page1.messages[0].text.startsWith('M1-'), true)
    assert.equal(page1.messages[1].text.startsWith('M2-'), true)

    // 第二页：传 offset=2，完整读到 M3 和 M4，不再截断
    const page2 = store.readChat('long-chat', { offset: 2 })
    assert.ok(page2)
    assert.equal(page2.truncated, false)
    assert.equal(page2.offset, 2)
    assert.equal(page2.nextOffset, null)
    assert.equal(page2.messages.length, 2)
    assert.equal(page2.messages[0].text.startsWith('M3-'), true)
    assert.equal(page2.messages[1].text, 'M4-最终结论：确认接 PA9')

    // 负数 offset：直接看最后 2 条（M3、M4）；极大负数夹紧到 0
    const tail = store.readChat('long-chat', { offset: -2 })
    assert.ok(tail)
    assert.equal(tail.offset, 2)
    assert.equal(tail.messages.at(-1)?.text, 'M4-最终结论：确认接 PA9')
    assert.equal(store.readChat('long-chat', { offset: -99 })?.offset, 0)

    // 工具端到端：首页给出翻页提示，传 offset=-1 直达最终结论，越界和非法 offset 都有明确反馈
    const read = toolNamed(
      {
        searchChats: store.searchChats,
        readChat: store.readChat,
        readMonthlyDigests: () => [],
      },
      'read_chat'
    )
    const firstOut = await read.execute(
      toolCall('read_chat', { session_id: 'long-chat' }),
      toolContext(),
      () => {}
    )
    assert.equal(firstOut.status, 'done')
    assert.match(firstOut.content, /消息范围：第 1–2 条（共 4 条）/)
    assert.match(firstOut.content, /可传 offset=2 继续往后读/)

    const tailOut = await read.execute(
      toolCall('read_chat', { session_id: 'long-chat', offset: -1 }),
      toolContext(),
      () => {}
    )
    assert.equal(tailOut.status, 'done')
    assert.match(tailOut.content, /消息范围：第 4–4 条（共 4 条）/)
    assert.match(tailOut.content, /M4-最终结论：确认接 PA9/)

    const oob = await read.execute(
      toolCall('read_chat', { session_id: 'long-chat', offset: 10 }),
      toolContext(),
      () => {}
    )
    assert.equal(oob.status, 'done')
    assert.match(oob.content, /offset 超出范围/)

    const bad = await read.execute(
      toolCall('read_chat', { session_id: 'long-chat', offset: 1.5 }),
      toolContext(),
      () => {}
    )
    assert.equal(bad.status, 'error')
    assert.match(bad.content, /offset 必须是整数/)
  } finally {
    store.close()
  }
})
