import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { ChatEvent, ModelRef } from '../../shared/protocol.ts'
import { MAX_TOOL_OUTPUT, applyEvent, settleReply, toHistory } from '../../shared/reply.ts'
import {
  appendBranch,
  convertSessionModelRefs,
  getVisibleMessages,
  normalizeSession,
  selectVersion,
  type AssistantMessage,
  type FileAttachment,
  type Message,
  type Session,
  type UserMessage,
} from '../../shared/session.ts'

/**
 * 前后端共用的会话与回复逻辑：这些测试从 server/ 以 `.ts` 后缀导入 shared/ 下的两个模块，
 * 顺带证明后端运行时能直接加载它们。期望值按当前实现写死。
 */

const user = (id: string, content: string, files: FileAttachment[] = []): UserMessage => ({
  id,
  role: 'user',
  content,
  files,
  createdAt: 0,
})

const assistant = (id: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage => ({
  id,
  role: 'assistant',
  createdAt: 0,
  model: null,
  status: 'done',
  blocks: [],
  replay: [],
  ...overrides,
})

const makeSession = (messages: Message[], rootMessageId?: string | null): Session => {
  const base: Session = { id: 's', title: '', createdAt: 0, updatedAt: 0, messages }
  return rootMessageId === undefined ? base : { ...base, rootMessageId }
}

const ids = (messages: Message[]) => messages.map((message) => message.id)

const firstToolStatus = (reply: AssistantMessage) => {
  const [block] = reply.blocks
  return block?.type === 'tool' ? block.status : undefined
}

test('appendBranch 把线性消息规范化为分支后接上新消息', () => {
  const original = makeSession([user('u1', 'a'), assistant('a1')])
  const result = appendBranch(original, 'a1', [user('u2', 'b')])

  assert.equal(result.rootMessageId, 'u1')
  assert.deepEqual(ids(result.messages), ['u1', 'a1', 'u2'])
  assert.equal(result.messages[0].parentId, null)
  assert.equal(result.messages[0].selectedChildId, 'a1')
  assert.equal(result.messages[1].parentId, 'u1')
  assert.equal(result.messages[1].selectedChildId, 'u2')
  assert.equal(result.messages[2].parentId, 'a1')
  assert.equal(result.messages[2].selectedChildId, undefined)
})

test('appendBranch 在根节点下追加时把新消息设为根', () => {
  const original = makeSession([], null)
  const result = appendBranch(original, null, [user('u1', 'a')])

  assert.equal(result.rootMessageId, 'u1')
  assert.deepEqual(ids(result.messages), ['u1'])
  assert.equal(result.messages[0].parentId, null)
  assert.equal(result.messages[0].selectedChildId, undefined)
})

test('appendBranch 没有新消息时只返回规范化后的会话', () => {
  const original = makeSession([user('u1', 'a')])
  const result = appendBranch(original, null, [])

  assert.equal(result.rootMessageId, 'u1')
  assert.deepEqual(ids(result.messages), ['u1'])
})

test('getVisibleMessages 线性会话原样返回消息数组', () => {
  const messages = [user('u1', 'a'), assistant('a1')]
  const session = makeSession(messages)

  assert.equal(getVisibleMessages(session), messages)
})

test('getVisibleMessages 按 selectedChildId 跟随当前路径', () => {
  const session = makeSession(
    [
      { ...user('u1', 'a'), parentId: null, selectedChildId: 'a1' },
      { ...assistant('a1'), parentId: 'u1', selectedChildId: 'u2' },
      { ...assistant('a2'), parentId: 'u1', selectedChildId: undefined },
      { ...user('u2', 'b'), parentId: 'a1', selectedChildId: undefined },
    ],
    'u1'
  )

  assert.deepEqual(ids(getVisibleMessages(session)), ['u1', 'a1', 'u2'])
})

test('getVisibleMessages 遇到不存在的子节点就停下', () => {
  const session = makeSession(
    [{ ...user('u1', 'a'), parentId: null, selectedChildId: 'missing' }],
    'u1'
  )

  assert.deepEqual(ids(getVisibleMessages(session)), ['u1'])
})

test('selectVersion 切换当前路径上的兄弟版本', () => {
  const session = makeSession(
    [
      { ...user('u1', 'a'), parentId: null, selectedChildId: 'a1' },
      { ...assistant('a1'), parentId: 'u1', selectedChildId: undefined },
      { ...assistant('a2'), parentId: 'u1', selectedChildId: undefined },
    ],
    'u1'
  )

  const result = selectVersion(session, 'a2')

  assert.equal(result.rootMessageId, 'u1')
  assert.equal(result.messages[0].selectedChildId, 'a2')
  assert.deepEqual(ids(getVisibleMessages(result)), ['u1', 'a2'])
})

test('selectVersion 切换根节点的兄弟版本时同时换根', () => {
  const session = makeSession(
    [
      { ...user('u1', 'a'), parentId: null, selectedChildId: undefined },
      { ...user('u2', 'b'), parentId: null, selectedChildId: undefined },
    ],
    'u1'
  )

  const result = selectVersion(session, 'u2')

  assert.equal(result.rootMessageId, 'u2')
  assert.deepEqual(ids(getVisibleMessages(result)), ['u2'])
})

test('selectVersion 不认识的消息返回原会话', () => {
  const session = makeSession([user('u1', 'a'), assistant('a1')])

  assert.equal(selectVersion(session, 'nope'), session)
})

test('applyEvent 累积思考与正文，并在结束事件里补时间', () => {
  const blockIndexes = new Map<number, number>()
  let reply = assistant('a1', { status: 'pending', blocks: [] })

  reply = applyEvent(reply, { type: 'thinking_start', index: 0 }, 100, blockIndexes)
  reply = applyEvent(reply, { type: 'thinking_delta', index: 0, delta: '想' }, 110, blockIndexes)
  reply = applyEvent(reply, { type: 'text_start', index: 1 }, 120, blockIndexes)
  reply = applyEvent(reply, { type: 'text_delta', index: 1, delta: '答' }, 130, blockIndexes)
  reply = applyEvent(reply, { type: 'thinking_end', index: 0 }, 140, blockIndexes)
  reply = applyEvent(reply, { type: 'text_end', index: 1 }, 150, blockIndexes)

  assert.equal(reply.status, 'streaming')
  assert.deepEqual(reply.blocks, [
    { type: 'thinking', thinking: '想', startedAt: 100, endedAt: 140 },
    { type: 'text', text: '答' },
  ])
  assert.equal(blockIndexes.size, 0)
})

test('applyEvent 处理工具块的开始、追加和结束', () => {
  const blockIndexes = new Map<number, number>()
  let reply = assistant('a1', { status: 'streaming', blocks: [] })

  reply = applyEvent(
    reply,
    { type: 'tool_start', index: 0, toolCallId: 'tc', tool: 'web_search', input: { query: 'q' } },
    0,
    blockIndexes
  )
  reply = applyEvent(reply, { type: 'tool_update', index: 0, output: 'ab' }, 0, blockIndexes)
  reply = applyEvent(reply, { type: 'tool_update', index: 0, output: 'cd' }, 0, blockIndexes)
  reply = applyEvent(
    reply,
    {
      type: 'tool_end',
      index: 0,
      status: 'done',
      exitCode: 0,
      durationMs: 5,
      output: 'full',
      sources: null,
      pages: null,
    },
    0,
    blockIndexes
  )

  assert.deepEqual(reply.blocks, [
    {
      type: 'tool',
      toolCallId: 'tc',
      tool: 'web_search',
      input: { query: 'q' },
      status: 'done',
      output: 'full',
      exitCode: 0,
      durationMs: 5,
      sources: null,
      pages: null,
    },
  ])
})

test('applyEvent 丢弃 index 对不上的事件', () => {
  const reply = assistant('a1', { status: 'streaming', blocks: [] })

  const result = applyEvent(
    reply,
    { type: 'text_delta', index: 3, delta: 'x' },
    0,
    new Map<number, number>()
  )

  assert.equal(result, reply)
})

test('applyEvent 把工具输出截到 MAX_TOOL_OUTPUT', () => {
  const blockIndexes = new Map<number, number>()
  let reply = assistant('a1', { status: 'streaming', blocks: [] })
  reply = applyEvent(
    reply,
    { type: 'tool_start', index: 0, toolCallId: 'tc', tool: 'bash', input: null },
    0,
    blockIndexes
  )
  reply = applyEvent(
    reply,
    { type: 'tool_update', index: 0, output: 'x'.repeat(MAX_TOOL_OUTPUT + 10) },
    0,
    blockIndexes
  )

  const block = reply.blocks[0]
  assert.equal(block.type, 'tool')
  if (block.type === 'tool') {
    assert.equal(block.output.length, MAX_TOOL_OUTPUT)
  }
})

test('applyEvent 写入用量与 done 的结果', () => {
  const blockIndexes = new Map<number, number>()
  let reply = assistant('a1', { status: 'streaming', blocks: [] })

  reply = applyEvent(
    reply,
    { type: 'usage', input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 5 },
    0,
    blockIndexes
  )
  reply = applyEvent(
    reply,
    { type: 'done', stopReason: 'end_turn', replay: [{ role: 'assistant' }], files: [] },
    0,
    blockIndexes
  )

  assert.deepEqual(reply.usage, { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 5 })
  assert.equal(reply.stopReason, 'end_turn')
  assert.deepEqual(reply.replay, [{ role: 'assistant' }])
  assert.deepEqual(reply.files, [])
})

test('applyEvent 忽略未知事件但把回复标成 streaming', () => {
  const reply = assistant('a1', { status: 'pending', blocks: [] })

  const result = applyEvent(
    reply,
    { type: 'title', title: 't' } as ChatEvent,
    0,
    new Map<number, number>()
  )

  assert.equal(result.status, 'streaming')
  assert.equal(result.blocks, reply.blocks)
})

test('settleReply 用当前时间收尾未完的思考块', () => {
  const reply = assistant('a1', {
    status: 'streaming',
    blocks: [{ type: 'thinking', thinking: '想', startedAt: 100 }],
  })

  const result = settleReply(reply, 'done', 500)

  assert.equal(result.status, 'done')
  assert.deepEqual(result.blocks, [
    { type: 'thinking', thinking: '想', startedAt: 100, endedAt: 500 },
  ])
})

test('settleReply 在停止或出错时把运行中的工具块标成失败', () => {
  const makeReply = () =>
    assistant('a1', {
      status: 'streaming',
      blocks: [
        {
          type: 'tool',
          toolCallId: 'tc',
          tool: 'bash',
          input: null,
          status: 'running',
          output: '',
          exitCode: null,
          durationMs: null,
          sources: null,
          pages: null,
        },
      ],
    })

  assert.equal(firstToolStatus(settleReply(makeReply(), 'stopped', 0)), 'error')
  assert.equal(firstToolStatus(settleReply(makeReply(), 'error', 0)), 'error')
  assert.equal(firstToolStatus(settleReply(makeReply(), 'done', 0)), 'running')
})

test('settleReply 丢掉拒绝回复的思考与正文，保留工具块', () => {
  const tool = {
    type: 'tool' as const,
    toolCallId: 'tc',
    tool: 'bash',
    input: null,
    status: 'done' as const,
    output: '',
    exitCode: 0,
    durationMs: null,
    sources: null,
    pages: null,
  }
  const reply = assistant('a1', {
    status: 'streaming',
    stopReason: 'refusal',
    blocks: [{ type: 'thinking', thinking: '想' }, { type: 'text', text: '正文' }, tool],
  })

  const result = settleReply(reply, 'done', 0)

  assert.deepEqual(result.blocks, [tool])
})

test('toHistory 拼出提问与可用回答，并去掉引用标记', () => {
  const image: FileAttachment = {
    id: 'f-img',
    name: 'a.png',
    size: 10,
    isImage: true,
    mimeType: 'image/png',
  }
  const file: FileAttachment = {
    id: 'f-doc',
    name: 'a.txt',
    size: 20,
    isImage: false,
    mimeType: 'text/plain',
  }
  const messages: Message[] = [
    user('u1', '你好', [image, file]),
    assistant('a1', {
      replay: [{ role: 'assistant' }],
      blocks: [
        { type: 'text', text: '回答 [citation:1]' },
        { type: 'thinking', thinking: '想' },
        { type: 'text', text: '补充' },
      ],
    }),
  ]

  assert.deepEqual(toHistory(messages), [
    {
      user: {
        text: '你好',
        images: [{ fileId: 'f-img', mimeType: 'image/png' }],
        files: [{ fileId: 'f-doc', name: 'a.txt', size: 20 }],
      },
      assistant: { replay: [{ role: 'assistant' }], text: '回答 \n\n补充' },
    },
  ])
})

test('toHistory 跳过没有文字也没有附件的提问', () => {
  const messages: Message[] = [
    user('u0', ''),
    assistant('a0', { blocks: [{ type: 'text', text: 'x' }] }),
  ]

  assert.deepEqual(toHistory(messages), [])
})

test('toHistory 对不可用的回答传 null', () => {
  const cases: AssistantMessage[] = [
    assistant('a1', { status: 'error', blocks: [{ type: 'text', text: '出错' }] }),
    assistant('a1', { stopReason: 'refusal', blocks: [{ type: 'text', text: '拒绝' }] }),
    assistant('a1', { blocks: [{ type: 'text', text: '模板', isTemplate: true }] }),
    assistant('a1', {
      blocks: [
        { type: 'thinking', thinking: '想' },
        { type: 'text', text: '' },
      ],
    }),
  ]

  for (const reply of cases) {
    assert.deepEqual(toHistory([user('u1', 'hi'), reply]), [
      { user: { text: 'hi', images: [], files: [] }, assistant: null },
    ])
  }
})

test('toHistory 保留停止但有正文的回答，replay 缺省为 null', () => {
  const messages: Message[] = [
    user('u1', 'hi'),
    assistant('a1', {
      status: 'stopped',
      replay: null,
      blocks: [{ type: 'text', text: '半截' }],
    }),
  ]

  assert.deepEqual(toHistory(messages), [
    {
      user: { text: 'hi', images: [], files: [] },
      assistant: { replay: null, text: '半截' },
    },
  ])
})

test('toHistory 保留最后一条没有回答的提问', () => {
  const messages: Message[] = [user('u1', 'hi')]

  assert.deepEqual(toHistory(messages), [
    { user: { text: 'hi', images: [], files: [] }, assistant: null },
  ])
})

const LEGACY_MODEL = { provider: 'deepseek', id: 'deepseek-flash' } as unknown as ModelRef

const resolveLegacyModel = (provider: string, id: string): string | null =>
  provider === 'deepseek' && id === 'deepseek-flash' ? 'DeepSeek V4.1 Flash' : null

const modelOf = (message: Message): unknown =>
  message.role === 'assistant' ? message.model : undefined

test('normalizeModel：不传解析函数时旧形状读成 null，新形状原样保留', () => {
  const legacy = makeSession([user('u1', 'a'), assistant('a1', { model: LEGACY_MODEL })])
  const normalized = normalizeSession(legacy)
  assert.equal(modelOf(normalized.messages[1]), null)

  const fresh = makeSession([user('u1', 'a'), assistant('a1', { model: { name: 'm' } })])
  const freshNormalized = normalizeSession(fresh)
  assert.deepEqual(modelOf(freshNormalized.messages[1]), { name: 'm' })
})

test('normalizeSession：传了解析函数时，旧 model 换成名字，解析不到的是 null', () => {
  const session = makeSession([
    user('u1', 'a'),
    assistant('a1', { model: LEGACY_MODEL }),
    assistant('a2', { model: { provider: 'gone', id: 'nope' } as unknown as ModelRef }),
    assistant('a3', { model: 'deepseek/deepseek-flash' as unknown as ModelRef }),
  ])
  const normalized = normalizeSession(session, resolveLegacyModel)
  assert.deepEqual(normalized.messages.slice(1).map(modelOf), [
    { name: 'DeepSeek V4.1 Flash' },
    null,
    { name: 'DeepSeek V4.1 Flash' },
  ])
})

test('convertSessionModelRefs：只换各个分支上的 model，不改分支结构，也不改原对象', () => {
  const session = makeSession([
    user('u1', 'a'),
    assistant('a1', { model: LEGACY_MODEL }),
    assistant('a2', { model: { provider: 'gone', id: 'nope' } as unknown as ModelRef }),
  ])
  const converted = convertSessionModelRefs(session, resolveLegacyModel)
  assert.deepEqual(converted.messages.slice(1).map(modelOf), [
    { name: 'DeepSeek V4.1 Flash' },
    null,
  ])
  // 不补 rootMessageId 之类的字段，GET 的返回和存着的一样，只是换了 model
  assert.equal(converted.rootMessageId, undefined)
  assert.equal(session.messages[1].role === 'assistant' && session.messages[1].model, LEGACY_MODEL)

  // 新形状没有要换的，返回原对象
  const fresh = makeSession([user('u1', 'a'), assistant('a1', { model: { name: 'm' } })])
  assert.equal(convertSessionModelRefs(fresh), fresh)
  // 不传解析函数时旧形状读成 null
  assert.equal(modelOf(convertSessionModelRefs(session).messages[1]), null)
})
