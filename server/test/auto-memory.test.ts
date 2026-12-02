import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import type { AssistantMessage, ReplyBlock, Session, UserMessage } from '../../shared/session.ts'
import {
  AUTO_MEMORY_DIR,
  createAutoMemoryStore,
  emptyState,
  EVENTS_FILE,
  STATE_FILE,
} from '../src/memory/auto-store.ts'
import {
  compressProfile,
  distillOnce,
  mergeDigest,
  parseDistillOutput,
  PROFILE_COMPRESS_THRESHOLD,
  reanchorOnce,
} from '../src/memory/distiller.ts'
import {
  ASSISTANT_SUMMARY_LIMIT,
  extractSessionSlice,
  sessionWatermark,
  SLICE_MAX_USER_CHARS,
  truncateHeadTail,
  USER_MESSAGE_LIMIT,
  type SessionSlice,
} from '../src/memory/extractor.ts'
import { buildDistillUserPrompt, buildMemorySection, formatSlice } from '../src/memory/prompts.ts'
import {
  DEFAULT_SCHEDULER_SETTINGS,
  filterCooled,
  nextBatchesSinceReanchor,
  runScheduledDistill,
  shouldDistill,
  shouldReanchor,
  takeBatch,
} from '../src/memory/scheduler.ts'
import { DAY_MS, HOUR_MS } from '../src/memory/time.ts'
import { ConfigError, loadConfig } from '../src/config.ts'

/** 自动记忆：Event Sourcing、水位、抽取、调度、蒸馏、配置。 */

const tempDirs: string[] = []
const makeTempDir = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chatbot-auto-memory-'))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
})

/* ---------- 造数据 ---------- */

const user = (id: string, content: string, files: UserMessage['files'] = []): UserMessage => ({
  id,
  role: 'user',
  content,
  files,
  createdAt: 1,
})

const assistant = (id: string, ...blocks: ReplyBlock[]): AssistantMessage => ({
  id,
  role: 'assistant',
  createdAt: 1,
  model: null,
  status: 'done',
  blocks,
  replay: null,
})

const text = (value: string): ReplyBlock => ({ type: 'text', text: value })
const thinking = (value: string): ReplyBlock => ({ type: 'thinking', thinking: value })
const tool = (output: string): ReplyBlock => ({
  type: 'tool',
  toolCallId: 'call-1',
  tool: 'bash',
  input: { command: 'ls' },
  status: 'done',
  output,
  exitCode: 0,
  durationMs: 1,
  sources: null,
  pages: null,
})

const session = (
  id: string,
  messages: Session['messages'],
  updatedAt: number,
  title = id
): Session => ({ id, title, createdAt: 1, updatedAt, messages })

const makeSlice = (sessionId: string, updatedAt: number, chars: number): SessionSlice => ({
  sessionId,
  title: sessionId,
  date: '2026-11-30',
  isResumed: false,
  bridgeLine: null,
  userMessages: ['片段'],
  assistantSummary: '',
  watermark: { lastMessageId: 'm', consumedCount: 1, updatedAt },
  updatedAt,
  chars,
})

/* ---------- Event Sourcing ---------- */

test('Event Sourcing：追加事件、物化 state.json、从事件重建', async () => {
  const dir = makeTempDir()
  let clock = 1000
  const store = createAutoMemoryStore(dir, { now: () => (clock += 1) })
  const initial = await store.state()
  assert.equal(initial.rev, 0)
  assert.equal(initial.enabled, true)
  assert.equal(initial.profile, '')
  assert.deepEqual(initial.digests, [])

  const first = await store.distill(
    {
      profile: '## 画像 v1',
      digests: [{ month: '2026-11', text: '[2026-11] 第一条' }],
      watermarks: { s1: { lastMessageId: 'a1', consumedCount: 2, updatedAt: 500 } },
      lastDistilledAt: 500,
      batchesSinceReanchor: 1,
      digest: { month: '2026-11', text: '[2026-11] 第一条' },
      model: 'gpt-6.2-sol',
    },
    0
  )
  assert.equal(first.ok, true)
  if (!first.ok) {
    return
  }
  assert.equal(first.state.rev, 1)
  assert.equal(first.state.profile, '## 画像 v1')

  const second = await store.manualEdit('## 画像 v2')
  assert.equal(second.ok, true)
  if (!second.ok) {
    return
  }
  assert.equal(second.state.rev, 2)

  const dirPath = path.join(dir, AUTO_MEMORY_DIR)
  const statePath = path.join(dirPath, STATE_FILE)
  const eventsPath = path.join(dirPath, EVENTS_FILE)
  assert.equal(existsSync(statePath), true)
  const materialized = JSON.parse(readFileSync(statePath, 'utf8')) as {
    rev: number
    profile: string
  }
  assert.equal(materialized.rev, 2)
  assert.equal(materialized.profile, '## 画像 v2')

  const lines = readFileSync(eventsPath, 'utf8').trim().split('\n')
  assert.equal(lines.length, 2)
  const firstEvent = JSON.parse(lines[0]) as {
    rev: number
    parentRev: number
    type: string
    profile: string
    sources?: unknown
    model?: string
  }
  assert.equal(firstEvent.rev, 1)
  assert.equal(firstEvent.parentRev, 0)
  assert.equal(firstEvent.type, 'distill')
  assert.equal(firstEvent.model, 'gpt-6.2-sol')
  const secondEvent = JSON.parse(lines[1]) as { rev: number; parentRev: number; type: string }
  assert.equal(secondEvent.rev, 2)
  assert.equal(secondEvent.parentRev, 1)
  assert.equal(secondEvent.type, 'manual_edit')

  // 删掉物化视图，从事件重放
  rmSync(statePath)
  const rebuilt = await store.rebuild()
  assert.equal(rebuilt.rev, 2)
  assert.equal(rebuilt.profile, '## 画像 v2')
  assert.deepEqual(rebuilt.digests, [{ month: '2026-11', text: '[2026-11] 第一条' }])
  assert.equal(existsSync(statePath), true)

  // 另一个实例读同一个目录，拿到一样的状态
  const reopened = await createAutoMemoryStore(dir).state()
  assert.equal(reopened.rev, 2)
  assert.equal(reopened.profile, '## 画像 v2')
})

test('Event Sourcing：按 rev 回滚是追加一条 revert，不截断历史', async () => {
  const store = createAutoMemoryStore(makeTempDir())
  await store.distill(
    {
      profile: '## v1',
      digests: [{ month: '2026-11', text: 'a' }],
      watermarks: {},
      lastDistilledAt: 1,
      batchesSinceReanchor: 1,
    },
    0
  )
  await store.manualEdit('## v2')

  const reverted = await store.revert(1)
  assert.equal(reverted.ok, true)
  if (!reverted.ok) {
    return
  }
  assert.equal(reverted.state.rev, 3)
  assert.equal(reverted.state.profile, '## v1')
  assert.deepEqual(reverted.state.digests, [{ month: '2026-11', text: 'a' }])

  const events = await store.readEvents()
  assert.equal(events.length, 3)
  assert.equal(events.at(-1)?.type, 'revert')
  assert.equal(events.at(-1)?.revertedTo, 1)

  // 回滚到 0 是清空后的默认快照
  const toZero = await store.revert(0)
  assert.equal(toZero.ok, true)
  if (!toZero.ok) {
    return
  }
  assert.equal(toZero.state.profile, '')
  assert.deepEqual(toZero.state.digests, [])

  assert.deepEqual(await store.revert(99), { ok: false, reason: 'invalid_rev' })
})

test('Event Sourcing：baseRev 过期时丢弃后台蒸馏，不覆盖用户操作', async () => {
  const store = createAutoMemoryStore(makeTempDir())
  const baseRev = (await store.state()).rev
  const first = await store.distill(
    {
      profile: '后台画像',
      digests: [],
      watermarks: {},
      lastDistilledAt: 1,
      batchesSinceReanchor: 0,
    },
    baseRev
  )
  assert.equal(first.ok, true)

  // 第二次蒸馏拿着同样的 baseRev：已经过期
  const stale = await store.distill(
    {
      profile: '过期的后台画像',
      digests: [],
      watermarks: {},
      lastDistilledAt: 2,
      batchesSinceReanchor: 0,
    },
    baseRev
  )
  assert.deepEqual(stale, { ok: false, reason: 'stale' })
  assert.equal((await store.state()).profile, '后台画像')

  // 用户手动改了画像，之后再用旧 rev 提交也被拒绝
  const edited = await store.manualEdit('用户自己写的画像')
  assert.equal(edited.ok, true)
  if (!edited.ok) {
    return
  }
  const staleAfterEdit = await store.distill(
    {
      profile: '还要覆盖',
      digests: [],
      watermarks: {},
      lastDistilledAt: 3,
      batchesSinceReanchor: 0,
    },
    edited.state.rev - 1
  )
  assert.deepEqual(staleAfterEdit, { ok: false, reason: 'stale' })
  assert.equal((await store.state()).profile, '用户自己写的画像')
})

test('Event Sourcing：损坏的行和过期的 state.json 都能跳过重放', async () => {
  const dir = makeTempDir()
  const store = createAutoMemoryStore(dir)
  await store.manualEdit('第一版')
  await store.manualEdit('第二版')

  const dirPath = path.join(dir, AUTO_MEMORY_DIR)
  // 追加一行坏数据，不影响已有事件
  writeFileSync(
    path.join(dirPath, EVENTS_FILE),
    `${readFileSync(path.join(dirPath, EVENTS_FILE), 'utf8')}{oops\n`
  )
  // 把 state.json 写坏，重放时应当忽略它
  writeFileSync(path.join(dirPath, STATE_FILE), '{oops')

  const reopened = await createAutoMemoryStore(dir).state()
  assert.equal(reopened.rev, 2)
  assert.equal(reopened.profile, '第二版')
})

/* ---------- 水位与防追溯 ---------- */

test('开关从关到开推进所有会话水位，关闭期间的内容不会被追溯', async () => {
  const store = createAutoMemoryStore(makeTempDir())
  await store.setEnabled(false, [])
  const disabled = await store.state()
  assert.equal(disabled.enabled, false)

  const resumed = session(
    's1',
    [
      user('u1', '旧问题'),
      assistant('a1', text('旧回答')),
      user('u2', '关闭期间聊的问题'),
      assistant('a2', text('新回答')),
    ],
    2000
  )
  const enabled = await store.setEnabled(true, [resumed])
  assert.equal(enabled.ok, true)
  if (!enabled.ok) {
    return
  }
  assert.equal(enabled.state.enabled, true)
  assert.deepEqual(enabled.state.watermarks.s1, {
    lastMessageId: 'a2',
    consumedCount: 4,
    updatedAt: 2000,
  })
  // 水位已经在末尾，抽不出增量，也就不会补蒸馏
  assert.equal(extractSessionSlice(resumed, { watermark: enabled.state.watermarks.s1 }), null)
})

test('清除自动记忆清空画像和账本，并推进水位防止重新蒸馏', async () => {
  const store = createAutoMemoryStore(makeTempDir())
  await store.distill(
    {
      profile: '## 画像',
      digests: [{ month: '2026-11', text: 'a' }],
      watermarks: {},
      lastDistilledAt: 1,
      batchesSinceReanchor: 2,
    },
    0
  )
  const current = session('s1', [user('u1', '问题'), assistant('a1', text('回答'))], 3000)
  const cleared = await store.clear('auto', [current])
  assert.equal(cleared.ok, true)
  if (!cleared.ok) {
    return
  }
  assert.equal(cleared.state.profile, '')
  assert.deepEqual(cleared.state.digests, [])
  assert.equal(cleared.state.batchesSinceReanchor, 0)
  assert.equal(cleared.state.lastReanchorAt, null)
  assert.deepEqual(cleared.state.watermarks.s1, {
    lastMessageId: 'a1',
    consumedCount: 2,
    updatedAt: 3000,
  })
  assert.equal(extractSessionSlice(current, { watermark: cleared.state.watermarks.s1 }), null)
})

test('sessionWatermark 只统计纯文本消息', () => {
  const current = session(
    's1',
    [
      user('u1', '有正文'),
      user('u2', '   '),
      assistant('a1', thinking('只有思考'), tool('只有工具结果')),
      assistant('a2', text('有结论')),
    ],
    1000
  )
  assert.deepEqual(sessionWatermark(current), {
    lastMessageId: 'a2',
    consumedCount: 2,
    updatedAt: 1000,
  })
})

/* ---------- 抽取 ---------- */

test('抽取器剔除思考和工具输出，助手回复截断到 180 字，附件只留占位', () => {
  const long = '结'.repeat(ASSISTANT_SUMMARY_LIMIT + 50)
  const current = session(
    's1',
    [
      user('u1', '看看这个文件', [
        { id: 'f1', name: 'spec.pdf', size: 10, isImage: false, mimeType: 'application/pdf' },
      ]),
      assistant('a1', thinking('思考过程：secret'), text(long), tool('工具输出：secret')),
    ],
    1000
  )
  const slice = extractSessionSlice(current)
  if (slice === null) {
    assert.fail('应当抽出切片')
    return
  }
  assert.deepEqual(slice.userMessages, ['看看这个文件\n[附件: spec.pdf]'])
  assert.equal(slice.assistantSummary, '结'.repeat(ASSISTANT_SUMMARY_LIMIT))
  assert.equal(slice.assistantSummary.includes('secret'), false)
  // chars 按实际送给蒸馏器的内容计：用户原话 + 截断后的助手摘要，不算未截断的长回复
  assert.equal(slice.chars, [...'看看这个文件\n[附件: spec.pdf]'].length + ASSISTANT_SUMMARY_LIMIT)
})

test('旧对话续聊只抽增量，附续聊锚点和续聊前最后一条用户发言', () => {
  const current = session(
    's025',
    [
      user('u1', '半年前在调 STM32'),
      assistant('a1', text('当时给的建议')),
      user('u2', '我又把板子翻出来了'),
      assistant('a2', text('这次先检查供电')),
    ],
    Date.UTC(2026, 10, 30),
    'STM32 项目'
  )
  // 半年前蒸馏到 a1 为止
  const watermark = { lastMessageId: 'a1', consumedCount: 2, updatedAt: Date.UTC(2026, 4, 1) }
  const slice = extractSessionSlice(current, { watermark })
  if (slice === null) {
    assert.fail('应当抽出增量切片')
    return
  }
  assert.equal(slice.isResumed, true)
  assert.deepEqual(slice.userMessages, ['我又把板子翻出来了'])
  assert.equal(slice.assistantSummary, '这次先检查供电')
  assert.equal(slice.bridgeLine, '半年前在调 STM32')
  assert.equal(
    slice.chars,
    [...'我又把板子翻出来了'].length + [...'这次先检查供电'].length + [...'半年前在调 STM32'].length
  )
  assert.equal(slice.date, '2026-11-30')
  assert.deepEqual(slice.watermark, {
    lastMessageId: 'a2',
    consumedCount: 4,
    updatedAt: Date.UTC(2026, 10, 30),
  })

  const formatted = formatSlice(slice)
  assert.match(formatted, /\[续聊旧会话\]/)
  assert.match(formatted, /- 续聊前语境：半年前在调 STM32/)
  assert.match(formatted, /- U1: 我又把板子翻出来了/)
  assert.match(formatted, /- 助手结论摘要：这次先检查供电/)

  // 已经消费到末尾，再抽没有增量
  assert.equal(extractSessionSlice(current, { watermark: slice.watermark }), null)
})

test('lastMessageId 因分支或编辑找不到时按 consumedCount 取尾部兜底', () => {
  const current = session(
    's1',
    [
      user('u1', '第一'),
      assistant('a1', text('答一')),
      user('u2', '第二'),
      assistant('a2', text('答二')),
    ],
    1000
  )
  const watermark = { lastMessageId: '已经被编辑掉的 id', consumedCount: 2, updatedAt: 1 }
  const slice = extractSessionSlice(current, { watermark })
  if (slice === null) {
    assert.fail('应当按兜底抽出尾部')
    return
  }
  assert.equal(slice.isResumed, true)
  assert.deepEqual(slice.userMessages, ['第二'])
  assert.equal(slice.assistantSummary, '答二')
  assert.equal(slice.bridgeLine, '第一')
})

/* ---------- 调度 ---------- */

test('24 小时冷却只纳入足够旧的会话', () => {
  const now = Date.UTC(2026, 10, 30)
  const slices = [
    makeSlice('recent', now - HOUR_MS, 10),
    makeSlice('old', now - 25 * HOUR_MS, 10),
    makeSlice('edge', now - 24 * HOUR_MS, 10),
  ]
  assert.deepEqual(
    filterCooled(slices, now, 24 * HOUR_MS).map((slice) => slice.sessionId),
    ['old', 'edge']
  )
})

test('双轨触发：会话数、字数、定时兜底', () => {
  const now = 10 * DAY_MS
  const settings = DEFAULT_SCHEDULER_SETTINGS
  const state = (overrides: Partial<ReturnType<typeof emptyState>>) => ({
    ...emptyState(),
    ...overrides,
  })

  const eight = Array.from({ length: 8 }, (_, index) => makeSlice(`s${index}`, 1, 1))
  assert.equal(shouldDistill(eight, state({ lastDistilledAt: now - HOUR_MS }), now, settings), true)

  const byChars = [makeSlice('a', 1, 6000)]
  assert.equal(
    shouldDistill(byChars, state({ lastDistilledAt: now - HOUR_MS }), now, settings),
    true
  )

  const one = [makeSlice('a', 1, 10)]
  assert.equal(shouldDistill(one, state({ lastDistilledAt: now - HOUR_MS }), now, settings), false)
  // 距上次蒸馏满 7 天，哪怕只有一条也触发
  assert.equal(
    shouldDistill(one, state({ lastDistilledAt: now - 7 * DAY_MS }), now, settings),
    true
  )
  // 从未蒸馏过也算到期
  assert.equal(shouldDistill(one, state({ lastDistilledAt: null }), now, settings), true)
  assert.equal(shouldDistill([], state({}), now, settings), false)
})

test('单批上限：会话数和字数双重切块，超大切片也能单独成批', () => {
  const settings = DEFAULT_SCHEDULER_SETTINGS
  const many = Array.from({ length: 15 }, (_, index) =>
    makeSlice(`s${String(index).padStart(2, '0')}`, index, 1000)
  )
  const batch = takeBatch(many, settings)
  assert.equal(batch.length, settings.batchMaxSessions)
  assert.equal(batch[0].sessionId, 's00')

  const big = [makeSlice('a', 0, 5000), makeSlice('b', 1, 5000), makeSlice('c', 2, 5000)]
  assert.deepEqual(
    takeBatch(big, settings).map((slice) => slice.sessionId),
    ['a', 'b']
  )

  const huge = [makeSlice('a', 0, 99999), makeSlice('b', 1, 1)]
  assert.deepEqual(
    takeBatch(huge, settings).map((slice) => slice.sessionId),
    ['a']
  )
})

test('季度重锚定：累计 3 个新月份或距上次满 90 天且有新摘要', () => {
  const now = 1000 * DAY_MS
  const digests = [{ month: '2026-11', text: 'x' }]

  assert.equal(shouldReanchor({ ...emptyState(), digests, batchesSinceReanchor: 3 }, now), true)
  assert.equal(shouldReanchor({ ...emptyState(), digests, batchesSinceReanchor: 2 }, now), false)
  assert.equal(
    shouldReanchor(
      {
        ...emptyState(),
        digests,
        lastReanchorAt: now - 91 * DAY_MS,
        lastDistilledAt: now - DAY_MS,
      },
      now
    ),
    true
  )
  assert.equal(
    shouldReanchor(
      {
        ...emptyState(),
        digests,
        lastReanchorAt: now - 10 * DAY_MS,
        lastDistilledAt: now - DAY_MS,
      },
      now
    ),
    false
  )
  // 没有 digest 时不重锚定
  assert.equal(shouldReanchor({ ...emptyState(), batchesSinceReanchor: 5 }, now), false)

  // 新月份才加计数，同月替换不算
  assert.equal(
    nextBatchesSinceReanchor(
      { ...emptyState(), digests: [{ month: '2026-11', text: 'a' }] },
      { month: '2026-12', text: 'b' }
    ),
    1
  )
  assert.equal(
    nextBatchesSinceReanchor(
      { ...emptyState(), digests: [{ month: '2026-11', text: 'a' }], batchesSinceReanchor: 1 },
      { month: '2026-11', text: 'b' }
    ),
    1
  )
})

/* ---------- 蒸馏 ---------- */

test('蒸馏输出解析：profile 与 digest 标签，支持代码块兜底', () => {
  const parsed = parseDistillOutput(
    '<profile>\n## 画像\n</profile>\n<digest>[2026-11] 换了城市</digest>'
  )
  assert.equal(parsed.profile, '## 画像')
  assert.equal(parsed.digestText, '[2026-11] 换了城市')

  const fenced = parseDistillOutput('```markdown\n## 只有画像\n```')
  assert.equal(fenced.profile, '## 只有画像')
  assert.equal(fenced.digestText, null)

  const empty = parseDistillOutput('<profile></profile><digest></digest>')
  assert.deepEqual(empty, { profile: '', digestText: null })

  assert.deepEqual(
    mergeDigest(
      [
        { month: '2026-10', text: 'a' },
        { month: '2026-11', text: '旧' },
      ],
      { month: '2026-11', text: '新' }
    ),
    [
      { month: '2026-10', text: 'a' },
      { month: '2026-11', text: '新' },
    ]
  )
})

test('蒸馏 user prompt 带上现有画像、当月旧摘要和切片数量', () => {
  const prompt = buildDistillUserPrompt({
    date: '2026-11-30',
    currentProfile: '旧画像',
    currentMonthDigest: '[2026-11] 已有一条',
    slices: [makeSlice('s1', 1, 4)],
  })
  assert.match(prompt, /当前日期：2026-11-30/)
  assert.match(prompt, /旧画像/)
  assert.match(prompt, /\[2026-11\] 已有一条/)
  assert.match(prompt, /共 1 条/)
})

test('抽取器截断超长单条用户发言并保留首尾，超长会话也受单切片预算约束', () => {
  const head = '开头意图说明：'
  const tail = '：结尾排查结论'
  const oversized = `${head}${'日'.repeat(USER_MESSAGE_LIMIT + 500)}${tail}`
  const shortened = truncateHeadTail(oversized, USER_MESSAGE_LIMIT)
  assert.equal([...shortened].length, USER_MESSAGE_LIMIT)
  assert.equal(shortened.startsWith(head), true)
  assert.equal(shortened.endsWith(tail), true)
  assert.match(shortened, /中间内容过长已省略/)

  const single = extractSessionSlice(
    session('s-huge', [user('u1', oversized), assistant('a1', text('收到'))], 1000)
  )
  assert.ok(single)
  assert.equal([...single.userMessages[0]].length, USER_MESSAGE_LIMIT)
  assert.equal(single.chars, USER_MESSAGE_LIMIT + [...'收到'].length)

  // 多轮超大用户发言：保留第一条和末尾若干条，总用户字数不超过 SLICE_MAX_USER_CHARS
  const manyMessages: (UserMessage | AssistantMessage)[] = []
  for (let index = 0; index < 8; index += 1) {
    manyMessages.push(user(`u${index}`, `第${index}条-${'料'.repeat(1800)}`))
    manyMessages.push(assistant(`a${index}`, text(`回复${index}`)))
  }
  const mega = extractSessionSlice(session('s-mega', manyMessages, 2000))
  assert.ok(mega)
  const totalUserChars = mega.userMessages.reduce((sum, item) => sum + [...item].length, 0)
  assert.ok(totalUserChars <= SLICE_MAX_USER_CHARS)
  assert.match(mega.userMessages[0], /^第0条-/)
  assert.match(mega.userMessages.at(-1) ?? '', /^第7条-/)
  assert.ok(mega.userMessages.some((item) => item.includes('中间省略')))
})

test('蒸馏画像超过压缩阈值时用独立精简提示词补跑一次压缩，不重新喂历史摘要', async () => {
  const calls: { system: string; user: string }[] = []
  const complete = async (input: { system: string; user: string }): Promise<string> => {
    calls.push(input)
    if (calls.length === 1) {
      const tooLong = '长'.repeat(PROFILE_COMPRESS_THRESHOLD + 50)
      return `<profile>${tooLong}</profile><digest>[2026-11] 本月摘要</digest>`
    }
    return '压缩后的画像'
  }
  const now = Date.UTC(2026, 10, 30)
  const output = await distillOnce(
    {
      slices: [makeSlice('s1', now - 2 * DAY_MS, 10)],
      currentProfile: '',
      digests: [{ month: '2026-10', text: '[2026-10] 早期旧摘要' }],
      now,
    },
    complete
  )
  assert.equal(calls.length, 2)
  assert.match(calls[0].system, /分层长期用户画像蒸馏器/)
  assert.match(calls[1].system, /用户画像精简器/)
  assert.doesNotMatch(calls[1].system, /重锚定/)
  assert.match(calls[1].user, new RegExp(`当前画像共 ${PROFILE_COMPRESS_THRESHOLD + 50} 字`))
  assert.equal(calls[1].user.includes('早期旧摘要'), false)
  assert.equal(output.profile, '压缩后的画像')
  assert.deepEqual(output.digest, { month: '2026-11', text: '[2026-11] 本月摘要' })
  assert.deepEqual(
    output.digests.map((digest) => digest.month),
    ['2026-10', '2026-11']
  )
})

test('compressProfile 不会把画像压空或压得更长；reanchorOnce 超长时也会自动压缩', async () => {
  const original = '原'.repeat(PROFILE_COMPRESS_THRESHOLD + 20)
  assert.equal(await compressProfile(original, async () => ''), original)
  assert.equal(
    await compressProfile(original, async () => '更'.repeat(PROFILE_COMPRESS_THRESHOLD + 40)),
    original
  )

  const calls: string[] = []
  const reanchored = await reanchorOnce(
    {
      currentProfile: '旧画像',
      digests: [{ month: '2026-10', text: '[2026-10] 摘要' }],
      now: Date.UTC(2026, 10, 30),
    },
    async ({ system }) => {
      calls.push(system)
      return calls.length === 1 ? '膨'.repeat(PROFILE_COMPRESS_THRESHOLD + 30) : '重锚后压短的画像'
    }
  )
  assert.equal(calls.length, 2)
  assert.match(calls[0], /重锚定/)
  assert.match(calls[1], /用户画像精简器/)
  assert.equal(reanchored.profile, '重锚后压短的画像')
})

/* ---------- 系统注入 ---------- */

test('系统提示词注入：关闭或全空时为空串，开启时含手动设定和画像', () => {
  const entries = [
    {
      id: 'a',
      text: '在做 STM32F429 的项目',
      createdAt: 1,
      updatedAt: Date.UTC(2026, 10, 29, 1),
    },
  ]
  assert.equal(buildMemorySection({ enabled: false, entries, profile: '画像' }), '')
  assert.equal(buildMemorySection({ enabled: true, entries: [], profile: '' }), '')
  assert.equal(buildMemorySection({ enabled: true, entries: [], profile: '   ' }), '')

  const section = buildMemorySection({
    enabled: true,
    entries,
    profile: '## 长期稳定事实\n- 在上海',
    timeZone: 'Asia/Shanghai',
  })
  assert.match(section, /^关于用户：/)
  assert.match(section, /### 用户手动设定（最高优先级，严格遵守）/)
  assert.match(section, /- 2026-11-29 在做 STM32F429 的项目/)
  assert.match(section, /### 从历史对话整理的背景画像/)
  assert.match(section, /- 在上海/)
})

/* ---------- 调度器跑一轮 ---------- */

test('调度器跑一轮：蒸馏落盘、推进水位、产出当月摘要', async () => {
  const store = createAutoMemoryStore(makeTempDir())
  const now = Date.UTC(2026, 10, 30, 12)
  const current = session(
    's1',
    [user('u1', '我在做 STM32F429 的项目'), assistant('a1', text('好的'))],
    now - 2 * DAY_MS
  )
  const complete = async (): Promise<string> =>
    '<profile>## 近期在做与关注\n- STM32F429 项目（2026-11）</profile><digest>[2026-11] 重启 STM32F429 项目</digest>'

  const outcome = await runScheduledDistill({
    store,
    sessions: () => [current],
    complete,
    settings: DEFAULT_SCHEDULER_SETTINGS,
    now: () => now,
  })
  assert.equal(outcome.type, 'distilled')

  const state = await store.state()
  assert.match(state.profile, /STM32F429/)
  assert.deepEqual(state.watermarks.s1, {
    lastMessageId: 'a1',
    consumedCount: 2,
    updatedAt: now - 2 * DAY_MS,
  })
  assert.deepEqual(state.digests, [{ month: '2026-11', text: '[2026-11] 重启 STM32F429 项目' }])
  assert.equal(state.batchesSinceReanchor, 1)
  assert.equal(state.lastDistilledAt, now)

  // 水位已推进，同一份内容不会再处理
  const again = await runScheduledDistill({
    store,
    sessions: () => [current],
    complete,
    settings: DEFAULT_SCHEDULER_SETTINGS,
    now: () => now,
  })
  assert.equal(again.type, 'no_pending')
})

test('调度器：蒸馏期间用户改了画像，过期结果被丢弃', async () => {
  const store = createAutoMemoryStore(makeTempDir())
  const now = Date.UTC(2026, 10, 30, 12)
  const current = session(
    's1',
    [user('u1', '问题'), assistant('a1', text('回答'))],
    now - 2 * DAY_MS
  )
  const complete = async (): Promise<string> => {
    await store.manualEdit('用户自己写的画像')
    return '<profile>后台画像</profile><digest>[2026-11] x</digest>'
  }
  const outcome = await runScheduledDistill({
    store,
    sessions: () => [current],
    complete,
    settings: DEFAULT_SCHEDULER_SETTINGS,
    now: () => now,
  })
  assert.equal(outcome.type, 'stale')
  assert.equal((await store.state()).profile, '用户自己写的画像')
})

test('调度器：累计到第 3 个新月份后自动重锚定', async () => {
  const store = createAutoMemoryStore(makeTempDir())
  const now = Date.UTC(2026, 10, 30, 12)
  const seedRev = (await store.state()).rev
  await store.distill(
    {
      profile: '旧画像',
      digests: [
        { month: '2026-08', text: '[2026-08] a' },
        { month: '2026-09', text: '[2026-09] b' },
      ],
      watermarks: {},
      lastDistilledAt: now - 10 * DAY_MS,
      batchesSinceReanchor: 2,
    },
    seedRev
  )
  const current = session(
    's1',
    [user('u1', '十一月的新内容'), assistant('a1', text('好'))],
    now - 2 * DAY_MS
  )
  const systems: string[] = []
  const complete = async ({ system }: { system: string; user: string }): Promise<string> => {
    systems.push(system)
    if (system.includes('重锚定专家')) {
      return '重锚定后的画像'
    }
    return '<profile>滚动画像</profile><digest>[2026-11] c</digest>'
  }
  const outcome = await runScheduledDistill({
    store,
    sessions: () => [current],
    complete,
    settings: DEFAULT_SCHEDULER_SETTINGS,
    now: () => now,
  })
  assert.equal(outcome.type, 'distilled')
  if (outcome.type !== 'distilled') {
    return
  }
  assert.equal(outcome.reanchored, true)
  assert.equal(systems.length, 2)

  const state = await store.state()
  assert.equal(state.profile, '重锚定后的画像')
  assert.equal(state.batchesSinceReanchor, 0)
  assert.equal(state.lastReanchorAt, now)
})

test('调度器：开关关着时直接跳过', async () => {
  const store = createAutoMemoryStore(makeTempDir())
  await store.setEnabled(false, [])
  const outcome = await runScheduledDistill({
    store,
    sessions: () => [],
    complete: async () => '',
    settings: DEFAULT_SCHEDULER_SETTINGS,
  })
  assert.equal(outcome.type, 'disabled')
})

/* ---------- 配置 ---------- */

const configDir = makeTempDir()
let configSequence = 0
const writeConfig = (body: string): string => {
  configSequence += 1
  const file = path.join(configDir, `config-${configSequence}.yaml`)
  mkdirSync(configDir, { recursive: true })
  writeFileSync(file, body)
  return file
}

const baseConfig = (extra: string): string =>
  `listen: 127.0.0.1:8790\ndataDir: ./data\n${extra}\nproviders: []\n`

test('配置：memory 一节可选，不写时为 null，写了缺省项用默认值', async () => {
  const none = await loadConfig(writeConfig(baseConfig('')))
  assert.equal(none.memory, null)

  const full = await loadConfig(
    writeConfig(
      baseConfig(
        [
          'memory:',
          '  model: gpt-6.2-sol',
          '  cooldownHours: 12',
          '  batchMinSessions: 4',
          '  batchMinChars: 3000',
          '  batchMaxSessions: 6',
          '  batchMaxChars: 8000',
          '  maxIntervalDays: 3',
        ].join('\n')
      )
    )
  )
  assert.deepEqual(full.memory, {
    model: 'gpt-6.2-sol',
    cooldownHours: 12,
    batchMinSessions: 4,
    batchMinChars: 3000,
    batchMaxSessions: 6,
    batchMaxChars: 8000,
    maxIntervalDays: 3,
  })

  const defaults = await loadConfig(writeConfig(baseConfig('memory:\n  model: my-model')))
  assert.deepEqual(defaults.memory, {
    model: 'my-model',
    cooldownHours: 24,
    batchMinSessions: 8,
    batchMinChars: 6000,
    batchMaxSessions: 12,
    batchMaxChars: 12000,
    maxIntervalDays: 7,
  })
})

test('配置：memory 的字段类型和范围都会校验', async () => {
  const cases: Array<[string, RegExp]> = [
    ['memory:\n  batchMinSessions: 4', /memory\.model/],
    ['memory:\n  model: ""', /memory\.model/],
    ['memory:\n  model: m\n  cooldownHours: 0', /memory\.cooldownHours/],
    ['memory:\n  model: m\n  batchMinSessions: 1.5', /memory\.batchMinSessions/],
    ['memory:\n  model: m\n  batchMinChars: -1', /memory\.batchMinChars/],
    ['memory:\n  model: m\n  batchMaxSessions: 0', /memory\.batchMaxSessions/],
    ['memory:\n  model: m\n  batchMaxChars: abc', /memory\.batchMaxChars/],
    ['memory:\n  model: m\n  maxIntervalDays: 0', /memory\.maxIntervalDays/],
  ]
  for (const [snippet, pattern] of cases) {
    await assert.rejects(loadConfig(writeConfig(baseConfig(snippet))), (error: unknown) => {
      assert.ok(error instanceof ConfigError)
      assert.match(error.message, pattern)
      return true
    })
  }
})
