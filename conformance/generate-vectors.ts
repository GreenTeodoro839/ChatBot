/**
 * 跨语言一致性向量的生成器。TypeScript 实现是参考真值：
 * 直接调用 shared/reply.ts 与 shared/session.ts，把输入、每一步的输出和最终结果
 * 写进 conformance/vectors.json，供 Kotlin 端逐字段比对。
 *
 *   node conformance/generate-vectors.ts          生成/更新 vectors.json
 *   node conformance/generate-vectors.ts --check  校验已提交文件与生成结果逐字节一致
 *
 * 输出必须是确定性的：伪随机用例用固定种子的 Mulberry32，时间戳也都是固定值。
 */

import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ChatEvent } from '../shared/protocol.ts'
import {
  applyEvent,
  settleReply,
  stripCitationMentions,
  stripCitations,
  stripPartialCitation,
} from '../shared/reply.ts'
import {
  appendBranch,
  getVisibleMessages,
  normalizeSession,
  selectVersion,
  type AssistantMessage,
  type Message,
  type Session,
  type UserMessage,
} from '../shared/session.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OUTPUT = path.join(ROOT, 'conformance', 'vectors.json')
const MODEL = { provider: 'DeepSeek', name: 'DeepSeek V4.1 Flash' }

// ---------------------------------------------------------------------------
// applyEvent
// ---------------------------------------------------------------------------

type EventStep = { event: ChatEvent; now: number }
type ApplyEventStep = EventStep & { expected: AssistantMessage }
type ApplyEventCase = {
  name: string
  note: string
  seed?: number
  initial: AssistantMessage
  blockIndexes: [number, number][]
  events: EventStep[]
  steps: ApplyEventStep[]
  expected: AssistantMessage
  expectedBlockIndexes: [number, number][]
}

const baseReply = (id = 'reply-1'): AssistantMessage => ({
  id,
  role: 'assistant',
  createdAt: 1000,
  model: MODEL,
  status: 'pending',
  blocks: [],
  replay: null,
})

const sortedIndexes = (indexes: Map<number, number>): [number, number][] =>
  [...indexes.entries()].sort((left, right) => left[0] - right[0])

const applyEventCase = (
  name: string,
  note: string,
  events: EventStep[],
  options: { initial?: AssistantMessage; blockIndexes?: [number, number][]; seed?: number } = {}
): ApplyEventCase => {
  const initial = options.initial ?? baseReply()
  const indexes = new Map(options.blockIndexes ?? [])
  const steps: ApplyEventStep[] = []
  let current = initial
  for (const step of events) {
    current = applyEvent(current, step.event, step.now, indexes)
    steps.push({ ...step, expected: current })
  }
  return {
    name,
    note,
    ...(options.seed === undefined ? {} : { seed: options.seed }),
    initial,
    blockIndexes: options.blockIndexes ?? [],
    events,
    steps,
    expected: current,
    expectedBlockIndexes: sortedIndexes(indexes),
  }
}

const fullStream = (): EventStep[] => [
  { event: { type: 'start', turnId: 'turn-1', model: MODEL }, now: 1001 },
  { event: { type: 'thinking_start', index: 0 }, now: 1002 },
  { event: { type: 'thinking_delta', index: 0, delta: 'Let me think' }, now: 1003 },
  { event: { type: 'thinking_delta', index: 0, delta: ' about it.' }, now: 1004 },
  { event: { type: 'thinking_end', index: 0 }, now: 1005 },
  {
    event: {
      type: 'tool_start',
      index: 1,
      toolCallId: 'call-1',
      tool: 'web_search',
      input: { query: 'sin x 图像' },
    },
    now: 1006,
  },
  { event: { type: 'tool_update', index: 1, output: '正在搜索……\n' }, now: 1007 },
  {
    event: {
      type: 'tool_end',
      index: 1,
      status: 'done',
      exitCode: 0,
      durationMs: 12,
      output: '搜索完成，找到 2 条结果。',
      sources: [
        {
          url: 'https://example.com/sin',
          title: '正弦曲线',
          snippet: 'y=sin x 的图像',
          siteName: 'Example',
          siteIcon: null,
          publishedAt: null,
        },
      ],
      pages: null,
    },
    now: 1008,
  },
  { event: { type: 'text_start', index: 2 }, now: 1009 },
  { event: { type: 'text_delta', index: 2, delta: 'The answer ' }, now: 1010 },
  { event: { type: 'text_delta', index: 2, delta: 'is 42.' }, now: 1011 },
  { event: { type: 'text_end', index: 2 }, now: 1012 },
  {
    event: { type: 'usage', input: 120, output: 30, cacheRead: 10, cacheWrite: 5, cost: 0.002 },
    now: 1013,
  },
  { event: { type: 'title', title: '正弦曲线' }, now: 1014 },
  {
    event: { type: 'done', stopReason: 'end_turn', replay: [{ role: 'assistant' }], files: [] },
    now: 1015,
  },
]

const truncationStream = (): EventStep[] => [
  {
    event: {
      type: 'tool_start',
      index: 0,
      toolCallId: 'call-big',
      tool: 'bash',
      input: { command: 'cat big.log' },
    },
    now: 2001,
  },
  { event: { type: 'tool_update', index: 0, output: 'a'.repeat(64 * 1024 + 4) }, now: 2002 },
  { event: { type: 'tool_update', index: 0, output: 'b'.repeat(16) }, now: 2003 },
  {
    event: {
      type: 'tool_end',
      index: 0,
      status: 'done',
      exitCode: 0,
      durationMs: 40,
      output: 'final',
      sources: null,
      pages: null,
    },
    now: 2004,
  },
]

const outOfOrderStream = (): EventStep[] => [
  { event: { type: 'text_start', index: 5 }, now: 3001 },
  { event: { type: 'text_delta', index: 3, delta: '丢弃' }, now: 3002 },
  { event: { type: 'thinking_delta', index: 5, delta: '不是思考块' }, now: 3003 },
  { event: { type: 'tool_update', index: 5, output: '不是工具块' }, now: 3004 },
  { event: { type: 'text_start', index: 2 }, now: 3005 },
  { event: { type: 'text_delta', index: 5, delta: '保留' }, now: 3006 },
  { event: { type: 'text_end', index: 2 }, now: 3007 },
  { event: { type: 'text_delta', index: 2, delta: '已结束' }, now: 3008 },
  { event: { type: 'thinking_end', index: 99 }, now: 3009 },
]

const duplicateThinkingEnd = (): EventStep[] => [
  { event: { type: 'thinking_start', index: 0 }, now: 4001 },
  { event: { type: 'thinking_delta', index: 0, delta: '想一下' }, now: 4002 },
  { event: { type: 'thinking_end', index: 0 }, now: 4003 },
  { event: { type: 'thinking_end', index: 0 }, now: 4004 },
]

const unknownEventStream = (): EventStep[] => [
  { event: { type: 'start', turnId: 'turn-2', model: MODEL }, now: 5001 },
  {
    event: { type: 'future_event', index: 0, delta: '未来协议' } as unknown as ChatEvent,
    now: 5002,
  },
  { event: { type: 'text_start', index: 1 }, now: 5003 },
  { event: { type: 'text_delta', index: 1, delta: '照常输出' }, now: 5004 },
]

const mulberry32 = (seed: number): (() => number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296
  }
}

const randomEvent = (next: () => number, step: number): ChatEvent => {
  const index = Math.floor(next() * 4)
  const choice = Math.floor(next() * 11)
  switch (choice) {
    case 0:
      return { type: 'thinking_start', index }
    case 1:
      return { type: 'thinking_delta', index, delta: `thought-${step} ` }
    case 2:
      return { type: 'thinking_end', index }
    case 3:
      return { type: 'text_start', index }
    case 4:
      return { type: 'text_delta', index, delta: `text-${step} ` }
    case 5:
      return { type: 'text_end', index }
    case 6:
      return {
        type: 'tool_start',
        index,
        toolCallId: `call-${step}`,
        tool: choice % 2 === 0 ? 'bash' : 'read_file',
        input: { path: `file-${step}.txt` },
      }
    case 7:
      return { type: 'tool_update', index, output: `output-${step}\n` }
    case 8: {
      const status = (['done', 'error', 'timeout'] as const)[Math.floor(next() * 3)]
      return {
        type: 'tool_end',
        index,
        status,
        exitCode: status === 'done' ? 0 : null,
        durationMs: step,
        output: `end-${step}`,
        sources: null,
        pages: null,
      }
    }
    case 9:
      return {
        type: 'usage',
        input: step,
        output: step * 2,
        cacheRead: 1,
        cacheWrite: 2,
        cost: 0,
      }
    default:
      return { type: `future_event_${step}`, index } as unknown as ChatEvent
  }
}

const fuzzCases = (): ApplyEventCase[] =>
  Array.from({ length: 30 }, (_, index) => {
    const seed = index + 1
    const next = mulberry32(seed)
    const length = 8 + Math.floor(next() * 7)
    const events = Array.from({ length }, (_, step) => ({
      event: randomEvent(next, step),
      now: 10_000 + seed * 100 + step,
    }))
    return applyEventCase(
      `fuzz-${String(seed).padStart(2, '0')}`,
      '固定种子的伪随机事件流',
      events,
      {
        seed,
      }
    )
  })

const applyEventCases = (): ApplyEventCase[] => [
  applyEventCase('full-stream', '完整一轮：思考、工具、正文、用量和 done', fullStream()),
  applyEventCase(
    'tool-output-truncation',
    'tool_update 累加到 64KB 后不再追加，tool_end 整体替换',
    truncationStream()
  ),
  applyEventCase(
    'out-of-order-and-unknown-index',
    '未知 index、块类型不匹配和已结束块的事件都跳过',
    outOfOrderStream()
  ),
  applyEventCase(
    'duplicate-thinking-end',
    '重复 thinking_end 不覆盖第一次的 endedAt',
    duplicateThinkingEnd()
  ),
  applyEventCase(
    'unknown-event-type',
    '未知事件类型只把回复推进到 streaming，不改内容',
    unknownEventStream()
  ),
  ...fuzzCases(),
]

// ---------------------------------------------------------------------------
// settleReply
// ---------------------------------------------------------------------------

type SettleCase = {
  name: string
  note: string
  reply: AssistantMessage
  status: 'done' | 'stopped' | 'error'
  now: number
  error?: AssistantMessage['error']
  expected: AssistantMessage
}

const unsettledReply = (): AssistantMessage => ({
  id: 'reply-2',
  role: 'assistant',
  createdAt: 2000,
  model: MODEL,
  status: 'streaming',
  blocks: [
    { type: 'thinking', thinking: '先想一下', startedAt: 2100 },
    { type: 'text', text: '已经有正文' },
    {
      type: 'tool',
      toolCallId: 'call-9',
      tool: 'bash',
      input: { command: 'ls' },
      status: 'running',
      output: '部分输出',
      exitCode: null,
      durationMs: null,
      sources: null,
      pages: null,
    },
    { type: 'thinking', thinking: '已经结束', startedAt: 2050, endedAt: 2060 },
    { type: 'text', text: '第二段正文' },
  ],
  replay: null,
})

const refusalReply = (): AssistantMessage => ({
  id: 'reply-3',
  role: 'assistant',
  createdAt: 2500,
  model: MODEL,
  status: 'streaming',
  stopReason: 'refusal',
  blocks: [
    { type: 'thinking', thinking: '不展示', startedAt: 2510 },
    { type: 'text', text: '不展示的正文' },
    {
      type: 'tool',
      toolCallId: 'call-refusal',
      tool: 'bash',
      input: { command: 'true' },
      status: 'running',
      output: '',
      exitCode: null,
      durationMs: null,
      sources: null,
      pages: null,
    },
  ],
  replay: null,
})

const settledReply = (): AssistantMessage => ({
  id: 'reply-4',
  role: 'assistant',
  createdAt: 2600,
  model: MODEL,
  status: 'streaming',
  blocks: [
    { type: 'thinking', thinking: '缺 startedAt', elapsedSeconds: 1.5 },
    { type: 'text', text: '正文' },
  ],
  replay: null,
})

const settleCases = (): SettleCase[] => {
  const cases: SettleCase[] = [
    {
      name: 'done',
      note: 'done 收尾：未闭合思考块补 endedAt，运行中的工具保持 running',
      reply: unsettledReply(),
      status: 'done',
      now: 3000,
      expected: settleReply(unsettledReply(), 'done', 3000),
    },
    {
      name: 'stopped',
      note: '用户停止：未闭合思考块补 endedAt，运行中的工具标成 error',
      reply: unsettledReply(),
      status: 'stopped',
      now: 3001,
      expected: settleReply(unsettledReply(), 'stopped', 3001),
    },
    {
      name: 'error',
      note: '出错收尾：错误写入回复，工具标成 error',
      reply: unsettledReply(),
      status: 'error',
      now: 3002,
      error: { kind: 'provider_error', message: '上游返回 500' },
      expected: settleReply(unsettledReply(), 'error', 3002, {
        kind: 'provider_error',
        message: '上游返回 500',
      }),
    },
    {
      name: 'legacy-refusal',
      note: "旧版 stopReason: 'refusal' 丢弃思考和正文，工具保留并按非 done 标 error",
      reply: refusalReply(),
      status: 'stopped',
      now: 3003,
      expected: settleReply(refusalReply(), 'stopped', 3003),
    },
    {
      name: 'already-settled-blocks',
      note: '没有 startedAt 的思考块和已结束的思考块都不再改动',
      reply: settledReply(),
      status: 'done',
      now: 3004,
      expected: settleReply(settledReply(), 'done', 3004),
    },
  ]
  return cases
}

// ---------------------------------------------------------------------------
// SessionTree
// ---------------------------------------------------------------------------

const userMessage = (
  id: string,
  content: string,
  extra: Partial<UserMessage> = {}
): UserMessage => ({
  id,
  role: 'user',
  content,
  files: [],
  createdAt: 10,
  ...extra,
})

const assistantMessage = (
  id: string,
  text: string,
  extra: Partial<AssistantMessage> = {}
): AssistantMessage => ({
  id,
  role: 'assistant',
  createdAt: 11,
  model: MODEL,
  status: 'done',
  blocks: [{ type: 'text', text }],
  replay: null,
  ...extra,
})

const legacyLinearSession = () =>
  ({
    id: 's-legacy',
    title: '旧会话',
    createdAt: 1,
    updatedAt: 2,
    messages: [
      {
        id: 'u1',
        role: 'user',
        content: '看看这张图',
        files: [
          {
            id: 'f1',
            name: 'shot.png',
            size: 12,
            isImage: true,
            mimeType: 'image/png',
            serverId: 'srv-old',
            imageSizeChecked: true,
          },
        ],
        createdAt: 10,
      },
      {
        id: 'a1',
        role: 'assistant',
        createdAt: 11,
        model: { provider: 'DeepSeek' },
        status: 'done',
        blocks: [{ type: 'text', text: '看到了' }],
        stopReason: 'end_turn',
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 2,
          cache_creation_input_tokens: 1,
        },
        prefix: '旧字段',
        latestReminder: '旧提醒',
        stopDetails: { reason: 'end_turn' },
        error: { kind: 'interrupted', message: '连接中断' },
      },
    ],
  }) as unknown as Session

const treeSession = (): Session => ({
  id: 's-tree',
  title: '分支会话',
  createdAt: 20,
  updatedAt: 21,
  rootMessageId: 'u1',
  messages: [
    userMessage('u1', '第一个问题', { parentId: null, selectedChildId: 'a1' }),
    assistantMessage('a1', '第一个回答', { parentId: 'u1', selectedChildId: 'u2' }),
    userMessage('u2', '追问', { parentId: 'a1', selectedChildId: 'a3' }),
    assistantMessage('a3', '追问的回答', { parentId: 'u2', selectedChildId: 't1' }),
    userMessage('t1', '再问', { parentId: 'a3' }),
    assistantMessage('a4', '另一个回答', { parentId: 'u2' }),
    assistantMessage('a2', '另一个首答', { parentId: 'u1' }),
    userMessage('t2', '另一条追问', { parentId: 'a2' }),
  ],
})

const nestedTreeSession = (): Session => ({
  id: 's-nested',
  title: '多层分支',
  createdAt: 30,
  updatedAt: 31,
  rootMessageId: 'u1',
  messages: [
    userMessage('u1', '问题', { parentId: null, selectedChildId: 'a1' }),
    assistantMessage('a1', '回答一', { parentId: 'u1', selectedChildId: 'u2' }),
    userMessage('u2', '追问', { parentId: 'a1', selectedChildId: 'a3' }),
    assistantMessage('a3', '分支 A', { parentId: 'u2', selectedChildId: 't1b' }),
    userMessage('t1', '版本一', { parentId: 'a3' }),
    userMessage('t1b', '版本二', { parentId: 'a3' }),
    assistantMessage('a4', '分支 B', { parentId: 'u2' }),
    assistantMessage('a2', '首答分支', { parentId: 'u1', selectedChildId: 't2' }),
    userMessage('t2', '首答分支的追问', { parentId: 'a2' }),
  ],
})

type NormalizeCase = { name: string; note: string; input: Session; expected: Session }
type VisibleCase = { name: string; note: string; input: Session; expected: Message[] }
type AppendCase = {
  name: string
  note: string
  input: Session
  parentId: string | null
  messages: Message[]
  expected: Session
}
type SelectCase = {
  name: string
  note: string
  input: Session
  messageId: string
  expected: Session
}

const normalizeCases = (): NormalizeCase[] => {
  const empty = { id: 's-empty', title: '', createdAt: 0, updatedAt: 0, messages: [] } as Session
  return [
    {
      name: 'linear-legacy-fields',
      note: '线性消息补 parentId/selectedChildId，旧版回复字段、用量、错误类型和附件字段归一化',
      input: legacyLinearSession(),
      expected: normalizeSession(legacyLinearSession()),
    },
    {
      name: 'empty-session',
      note: '空会话的根消息为 null',
      input: empty,
      expected: normalizeSession(empty),
    },
    {
      name: 'already-normalized-tree',
      note: '已经是树结构且字段干净的会话原样返回',
      input: treeSession(),
      expected: normalizeSession(treeSession()),
    },
  ]
}

const visibleCases = (): VisibleCase[] => {
  const linear = legacyLinearSession()
  const broken = treeSession()
  broken.rootMessageId = 'missing'
  const emptyRoot = treeSession()
  emptyRoot.rootMessageId = null
  return [
    {
      name: 'linear',
      note: '没有 rootMessageId 时按线性列表全部返回',
      input: linear,
      expected: getVisibleMessages(linear),
    },
    {
      name: 'tree-selected-path',
      note: '沿 selectedChildId 走出当前路径',
      input: treeSession(),
      expected: getVisibleMessages(treeSession()),
    },
    {
      name: 'broken-root',
      note: '根节点不存在时返回空路径',
      input: broken,
      expected: getVisibleMessages(broken),
    },
    {
      name: 'empty-root',
      note: 'rootMessageId 为 null 时返回空路径',
      input: emptyRoot,
      expected: getVisibleMessages(emptyRoot),
    },
  ]
}

const appendCases = (): AppendCase[] => {
  const empty = { id: 's-empty', title: '', createdAt: 0, updatedAt: 0, messages: [] } as Session
  const linear = {
    id: 's-linear',
    title: '线性',
    createdAt: 0,
    updatedAt: 0,
    messages: [userMessage('u1', '问题'), assistantMessage('a1', '回答')],
  } as Session
  const pairs: AppendCase[] = [
    {
      name: 'empty-session-root',
      note: '往空会话追加一问一答，第一条成为根',
      input: empty,
      parentId: null,
      messages: [userMessage('u1', '问题'), assistantMessage('a1', '回答')],
      expected: appendBranch(empty, null, [
        userMessage('u1', '问题'),
        assistantMessage('a1', '回答'),
      ]),
    },
    {
      name: 'regenerate-under-user',
      note: '在线性会话的提问下追加另一个回答，原回答保留但不再被选中',
      input: linear,
      parentId: 'u1',
      messages: [assistantMessage('a2', '重新生成')],
      expected: appendBranch(linear, 'u1', [assistantMessage('a2', '重新生成')]),
    },
    {
      name: 'append-two-messages',
      note: '一次追加多条消息时按顺序串成链',
      input: treeSession(),
      parentId: 'a3',
      messages: [userMessage('u9', '新追问'), assistantMessage('a9', '新回答')],
      expected: appendBranch(treeSession(), 'a3', [
        userMessage('u9', '新追问'),
        assistantMessage('a9', '新回答'),
      ]),
    },
    {
      name: 'append-nothing',
      note: '消息为空时只做归一化，不改结构',
      input: linear,
      parentId: 'u1',
      messages: [],
      expected: appendBranch(linear, 'u1', []),
    },
  ]
  return pairs
}

const selectCases = (): SelectCase[] => {
  const nested = nestedTreeSession()
  const afterSelectA2 = selectVersion(nested, 'a2')
  const selectA1Again = selectVersion(afterSelectA2, 'a1')
  return [
    {
      name: 'select-sibling',
      note: '切到兄弟版本，父节点只改 selectedChildId',
      input: treeSession(),
      messageId: 'a4',
      expected: selectVersion(treeSession(), 'a4'),
    },
    {
      name: 'select-root-child',
      note: '首轮回答换版本，另一条分支保留自己的选择',
      input: treeSession(),
      messageId: 'a2',
      expected: selectVersion(treeSession(), 'a2'),
    },
    {
      name: 'restore-nested-selection',
      note: '先切走再切回，多层嵌套分支各自原有的选择都恢复',
      input: nested,
      messageId: 'a1',
      expected: selectVersion(afterSelectA2, 'a1'),
    },
    {
      name: 'invalid-node-not-on-path',
      note: '节点不在当前路径上时原样返回，没有副作用',
      input: treeSession(),
      messageId: 'a3',
      expected: selectVersion(treeSession(), 'a3'),
    },
    {
      name: 'unknown-node',
      note: '节点不存在时原样返回',
      input: treeSession(),
      messageId: 'missing',
      expected: selectVersion(treeSession(), 'missing'),
    },
    {
      name: 'restore-second-level',
      note: '切到首答另一条分支再切回，第二层回答的选择保持不变',
      input: selectA1Again,
      messageId: 'a1',
      expected: selectVersion(selectA1Again, 'a1'),
    },
  ]
}

// ---------------------------------------------------------------------------
// 文本裁剪
// ---------------------------------------------------------------------------

type TextCase = {
  name: string
  operation: 'stripCitations' | 'stripCitationMentions' | 'stripPartialCitation'
  input: string
  expected: string
}

const textCases = (): TextCase[] => {
  const operations = {
    stripCitations,
    stripCitationMentions,
    stripPartialCitation,
  }
  const inputs: { name: string; operation: TextCase['operation']; input: string }[] = [
    {
      name: 'complete-markers',
      operation: 'stripCitations',
      input: '前[citation:1]中[citation:12]后',
    },
    { name: 'no-markers', operation: 'stripCitations', input: '普通正文，没有引用' },
    {
      name: 'non-numeric-marker',
      operation: 'stripCitations',
      input: '保留[citation:]和[citation:abc]',
    },
    { name: 'link-tag', operation: 'stripCitations', input: '普通[link]不误伤' },
    {
      name: 'mentions-numeric',
      operation: 'stripCitationMentions',
      input: '思考[citation:3]内容[citation:12]',
    },
    {
      name: 'mentions-non-numeric',
      operation: 'stripCitationMentions',
      input: '思考[citation:abc]和[citation:]',
    },
    { name: 'mentions-link', operation: 'stripCitationMentions', input: '普通[link]不误伤' },
    ...[
      '[',
      '[c',
      '[ci',
      '[cit',
      '[cita',
      '[citat',
      '[citatio',
      '[citation',
      '[citation:',
      '[citation:1',
      '[citation:12',
    ].map((prefix) => ({
      name: `partial-${prefix.replace(/[^a-z0-9]/gi, '_')}`,
      operation: 'stripPartialCitation' as const,
      input: `正文末尾 ${prefix}`,
    })),
    {
      name: 'partial-complete-marker-kept',
      operation: 'stripPartialCitation',
      input: '正文 [citation:12]',
    },
    { name: 'partial-link-tag', operation: 'stripPartialCitation', input: '正文 [link]' },
    { name: 'partial-bare-bracket', operation: 'stripPartialCitation', input: '正文 [' },
  ]
  return inputs.map((item) => ({
    ...item,
    expected: operations[item.operation](item.input),
  }))
}

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------

const buildVectors = () => {
  const apply = applyEventCases()
  const settle = settleCases()
  const normalize = normalizeCases()
  const visible = visibleCases()
  const append = appendCases()
  const select = selectCases()
  const text = textCases()
  return {
    version: 1,
    generator: 'conformance/generate-vectors.ts',
    note: '由 TypeScript 参考实现生成；Kotlin 端逐字段比对，不要手改。',
    counts: {
      applyEvent: apply.length,
      applyEventFuzz: apply.filter((item) => item.seed !== undefined).length,
      settleReply: settle.length,
      normalizeSession: normalize.length,
      getVisibleMessages: visible.length,
      appendBranch: append.length,
      selectVersion: select.length,
      textTrimming: text.length,
    },
    applyEvent: { cases: apply },
    settleReply: { cases: settle },
    sessionTree: {
      normalizeSession: { cases: normalize },
      getVisibleMessages: { cases: visible },
      appendBranch: { cases: append },
      selectVersion: { cases: select },
    },
    textTrimming: { cases: text },
  }
}

const render = () => `${JSON.stringify(buildVectors(), null, 2)}\n`

const main = () => {
  const check = process.argv.includes('--check')
  const rendered = render()
  if (!check) {
    writeFileSync(OUTPUT, rendered)
    const counts = buildVectors().counts
    console.log(
      `已写入 conformance/vectors.json：applyEvent ${counts.applyEvent} 组（fuzz ${counts.applyEventFuzz}），settleReply ${counts.settleReply} 组，SessionTree ${counts.normalizeSession + counts.getVisibleMessages + counts.appendBranch + counts.selectVersion} 组，文本裁剪 ${counts.textTrimming} 组`
    )
    return
  }
  let current
  try {
    current = readFileSync(OUTPUT, 'utf8')
  } catch (error) {
    console.error(
      `读不出 conformance/vectors.json：${error instanceof Error ? error.message : String(error)}`
    )
    console.error('先运行 node conformance/generate-vectors.ts')
    process.exit(1)
  }
  if (current === rendered) {
    console.log('conformance/vectors.json 与参考实现一致')
    return
  }
  const currentLines = current.split('\n')
  const renderedLines = rendered.split('\n')
  let line = 0
  while (
    line < currentLines.length &&
    line < renderedLines.length &&
    currentLines[line] === renderedLines[line]
  ) {
    line += 1
  }
  console.error('conformance/vectors.json 与参考实现生成的向量不一致：')
  console.error(`  第一处差异在第 ${line + 1} 行`)
  console.error(`  已提交: ${(currentLines[line] ?? '<文件结束>').slice(0, 160)}`)
  console.error(`  重新生成: ${(renderedLines[line] ?? '<文件结束>').slice(0, 160)}`)
  console.error('运行 node conformance/generate-vectors.ts 更新向量')
  process.exit(1)
}

main()
