import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { ChatCommand, ChatQuestion } from '../../shared/protocol.ts'
import type { UserMessage } from '../../shared/session.ts'
import { buildContext, buildSystemPrompt, sandboxModeFor } from '../src/chat/context.ts'
import { doneStopReason, toReplay, usageEvent } from '../src/chat/stream.ts'
import { SANDBOX_DELIVERABLE_HINT } from '../src/tools/sandbox.ts'
import { generateTitle } from '../src/chat/title.ts'
import { validateChatCommand } from '../src/chat/validate.ts'
import { encodeSseData, SSE_PING } from '../src/http/sse.ts'

const model: Model<Api> = {
  id: 'deepseek-flash',
  name: 'DeepSeek V4.1 Flash',
  api: 'anthropic-messages',
  provider: 'deepseek',
  baseUrl: 'https://api.deepseek.com/anthropic',
  reasoning: true,
  input: ['text'],
  cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 384_000,
}

const question = (text: string) => ({ text, images: [], files: [] })

const userMessage = (text: string): UserMessage => ({
  id: 'question-1',
  role: 'user',
  content: text,
  files: [],
  createdAt: 1,
})

const validCommand = (): ChatCommand => ({
  op: 'send',
  sessionId: 'session-1',
  replyId: 'reply-1',
  model: { provider: 'DeepSeek', name: 'DeepSeek V4.1 Flash' },
  reasoning: 'high',
  tools: { web: false },
  client: { timeZone: 'Asia/Shanghai', locale: 'zh-CN', reminder: '今天是 2026-11-28' },
  question: userMessage('你好'),
})

test('合法的聊天操作通过校验', () => {
  const result = validateChatCommand(validCommand())
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.command.op, 'send')
    if (result.command.op === 'send') {
      assert.equal(result.command.question.content, '你好')
    }
  }
  const regenerate = validateChatCommand({
    ...validCommand(),
    op: 'regenerate',
    question: undefined,
  })
  assert.equal(regenerate.ok, true)
  const edit = validateChatCommand({
    ...validCommand(),
    op: 'edit',
    messageId: 'question-0',
  })
  assert.equal(edit.ok, true)
})

test('请求体校验：缺字段和类型不对都报具体项', () => {
  const cases: Array<[unknown, RegExp]> = [
    [null, /请求体/],
    [{ ...validCommand(), sessionId: '' }, /sessionId/],
    [{ ...validCommand(), sessionId: 'a:b' }, /sessionId/],
    [{ ...validCommand(), op: 'delete' }, /op/],
    [{ ...validCommand(), reasoning: 'offf' }, /reasoning/],
    [{ ...validCommand(), tools: { web: 'no' } }, /tools\.web/],
    [{ ...validCommand(), tools: {} }, /tools\.web/],
    [{ ...validCommand(), client: { timeZone: 1, locale: '', reminder: '' } }, /client\.timeZone/],
    [{ ...validCommand(), replyId: '' }, /replyId/],
    [{ ...validCommand(), question: undefined }, /question/],
    [{ ...validCommand(), question: { ...userMessage('a'), role: 'assistant' } }, /question\.role/],
    [{ ...validCommand(), question: { ...userMessage('a'), content: 1 } }, /question\.content/],
    [
      { ...validCommand(), question: { ...userMessage('a'), createdAt: 'x' } },
      /question\.createdAt/,
    ],
    [
      {
        ...validCommand(),
        question: {
          ...userMessage('a'),
          files: [{ id: 'f', name: 'n', size: 'x', isImage: false, mimeType: '' }],
        },
      },
      /files\[0\]\.size/,
    ],
    [{ ...validCommand(), op: 'regenerate', messageId: 1 }, /messageId/],
    [{ ...validCommand(), op: 'edit', messageId: undefined }, /messageId/],
  ]
  for (const [value, pattern] of cases) {
    const result = validateChatCommand(value)
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.match(result.message, pattern)
    }
  }
})

test('标题取第一行、去空白、最多 30 个字', () => {
  assert.equal(generateTitle('  你好  '), '你好')
  assert.equal(generateTitle('第一行\n第二行'), '第一行')
  assert.equal(generateTitle('第一行\r\n第二行'), '第一行')
  assert.equal(generateTitle(''), null)
  assert.equal(generateTitle('   \n第二行'), null)
  assert.equal(
    generateTitle('一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十'),
    '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十'
  )
  assert.equal(
    generateTitle('一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一'),
    '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十'
  )
})

test('SSE 帧只有 data，没有 event 字段', () => {
  const frame = encodeSseData({ type: 'text_delta', index: 0, delta: '你好\n世界' })
  assert.equal(frame.startsWith('data: '), true)
  assert.equal(frame.endsWith('\n\n'), true)
  assert.equal(frame.includes('\nevent:'), false)
  const payload = JSON.parse(frame.slice('data: '.length).trimEnd()) as { delta: string }
  assert.equal(payload.delta, '你好\n世界')
  assert.equal(SSE_PING, ': ping\n\n')
})

test('系统提示词包含身份和 reminder', () => {
  const prompt = buildSystemPrompt('DeepSeek V4.1 Flash', 'DeepSeek', '今天是 2026-11-28')
  assert.match(prompt, /^你是 DeepSeek V4\.1 Flash，由 DeepSeek 提供，是一个乐于助人的 AI 助手。/)
  assert.match(prompt, /\n今天是 2026-11-28$/)
  assert.equal(buildSystemPrompt('M', 'P', '   ').includes('今天是'), false)
})

test('联网工具打开时系统提示词带工具说明和引用格式', () => {
  const prompt = buildSystemPrompt('M', 'P', '今天是 2026-11-28', true)
  assert.match(prompt, /web_search/)
  assert.match(prompt, /web_fetch/)
  assert.match(prompt, /\[citation:N\]/)
  assert.match(prompt, /\n今天是 2026-11-28$/)
  assert.equal(buildSystemPrompt('M', 'P', '', false).includes('web_search'), false)
})

test('联网关着时系统提示词写明不能联网', () => {
  const prompt = buildSystemPrompt('M', 'P', '今天是 2026-11-28', false)
  assert.match(prompt, /用户没有开启联网搜索/)
  assert.match(prompt, /不要假装搜索/)
  assert.equal(prompt.includes('web_search'), false)
  assert.match(prompt, /\n今天是 2026-11-28$/)
  // 这个对话之前搜过时，再说明之前的回答来自当时的搜索
  const afterSearch = buildSystemPrompt('M', 'P', '今天是 2026-11-28', false, true)
  assert.match(afterSearch, /之前的回答来自当时开启的联网搜索/)
  assert.match(prompt, /\n今天是 2026-11-28$/)
})

test('历史转换：replay 原样带上，不做改动', async () => {
  const replay = [
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '想', thinkingSignature: 'sig' },
        { type: 'text', text: '答', textSignature: 'ts' },
      ],
      api: 'anthropic-messages',
      provider: 'deepseek',
      model: 'deepseek-flash',
      stopReason: 'stop',
      usage: {
        input: 1,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 3,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      timestamp: 1,
    },
  ]
  const context = await buildContext({
    history: [{ user: question('旧问题'), assistant: { replay, text: '答' } }],
    question: question('新问题'),
    model,
    reminder: '',
    now: () => 42,
  })
  assert.equal(context.messages.length, 3)
  assert.equal(context.messages[1], replay[0])
  assert.equal(context.messages[0].role, 'user')
  assert.deepEqual(context.messages[2], { role: 'user', content: '新问题', timestamp: 42 })
})

test('历史转换：replay 为 null 时用正文重建 assistant 消息', async () => {
  const context = await buildContext({
    history: [{ user: question('旧问题'), assistant: { replay: null, text: '旧回答' } }],
    question: question('新问题'),
    model,
    reminder: '',
    now: () => 7,
  })
  assert.equal(context.messages.length, 3)
  const assistant = context.messages[1]
  assert.equal(assistant.role, 'assistant')
  if (assistant.role === 'assistant') {
    assert.deepEqual(assistant.content, [{ type: 'text', text: '旧回答' }])
    assert.equal(assistant.api, 'anthropic-messages')
    assert.equal(assistant.provider, 'deepseek')
    assert.equal(assistant.model, 'deepseek-flash')
    assert.equal(assistant.stopReason, 'stop')
    assert.equal(assistant.timestamp, 7)
  }
})

test('历史转换：联网关着时，用过工具的轮次只用正文重建', async () => {
  const toolReplay = [
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'c1', name: 'web_search', arguments: { query: 'q' } }],
    },
    {
      role: 'toolResult',
      toolCallId: 'c1',
      toolName: 'web_search',
      content: [{ type: 'text', text: '[1] 结果' }],
      isError: false,
      timestamp: 1,
    },
    { role: 'assistant', content: [{ type: 'text', text: '答案 [citation:1]' }] },
  ]
  const plain = [{ role: 'assistant', content: [{ type: 'text', text: '普通回答' }] }]
  const history = [
    { user: question('搜过的问题'), assistant: { replay: toolReplay, text: '答案' } },
    { user: question('普通问题'), assistant: { replay: plain, text: '普通回答' } },
  ]
  const input = { history, question: question('新问题'), model, reminder: '' }

  const off = await buildContext({ ...input, web: false })
  // 用过工具的那一轮变成一条纯文本，没用过工具的轮次照旧回放
  assert.equal(off.messages.length, 5)
  assert.deepEqual(off.messages[1].content, [{ type: 'text', text: '答案' }])
  assert.equal(off.messages[3], plain[0])
  assert.equal(
    off.messages.some((message) => message.role === 'toolResult'),
    false
  )
  assert.match(off.systemPrompt ?? '', /之前的回答来自当时开启的联网搜索/)

  // 联网开着时工具块原样回放
  const on = await buildContext({ ...input, web: true })
  assert.equal(on.messages.length, 7)
  assert.equal(on.messages[2], toolReplay[1])
})

test('历史转换：assistant 为 null 时保留提问并标记，空提问跳过', async () => {
  const context = await buildContext({
    history: [
      { user: question('没有回答的问题'), assistant: null },
      { user: question('   '), assistant: null },
      { user: question(''), assistant: null },
    ],
    question: question('现在的问题'),
    model,
    reminder: '',
    now: () => 1,
  })
  assert.deepEqual(
    context.messages.map((message) => (message.role === 'user' ? message.content : '')),
    [
      '没有回答的问题\n\n[这条请求没有得到回答（已停止或出错），不要主动重做，除非用户要求]',
      '现在的问题',
    ]
  )
})

test('历史里被停止的请求不会被当成待办，当前提问不标记', async () => {
  const context = await buildContext({
    history: [{ user: question('运行 sleep 60'), assistant: null }],
    question: question('现在的问题'),
    model,
    reminder: '',
    now: () => 1,
  })
  const users = context.messages
    .filter((message) => message.role === 'user')
    .map((message) => String(message.content))
  assert.equal(
    users[0],
    '运行 sleep 60\n\n[这条请求没有得到回答（已停止或出错），不要主动重做，除非用户要求]'
  )
  assert.equal(users[1], '现在的问题')
})

test('usage 事件取本轮累计值，cost 用 total', () => {
  const event = usageEvent({
    input: 10,
    output: 20,
    cacheRead: 3,
    cacheWrite: 4,
    totalTokens: 33,
    reasoning: 5,
    cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 9 },
  })
  assert.deepEqual(event, {
    type: 'usage',
    input: 10,
    output: 20,
    cacheRead: 3,
    cacheWrite: 4,
    cost: 9,
  })
})

test('done.replay 去掉 diagnostics，其余原样', () => {
  const replay = toReplay({
    role: 'assistant',
    content: [{ type: 'text', text: '答' }],
    api: 'anthropic-messages',
    provider: 'deepseek',
    model: 'deepseek-flash',
    usage: {
      input: 1,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 3,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: 1,
    diagnostics: [{ type: 'x', timestamp: 1 }],
  })
  assert.equal(replay.length, 1)
  assert.equal('diagnostics' in replay[0], false)
  assert.equal(replay[0].stopReason, 'stop')
})

test('结束原因换算', () => {
  assert.equal(doneStopReason('stop'), 'end_turn')
  assert.equal(doneStopReason('length'), 'max_tokens')
  assert.equal(doneStopReason('toolUse'), 'end_turn')
  assert.equal(doneStopReason('pending'), 'end_turn')
})

const storedFile = (
  text: string | Buffer,
  name = 'a.txt',
  type = 'text/plain'
): { data: Buffer; name: string; type: string } => ({
  data: Buffer.isBuffer(text) ? text : Buffer.from(text),
  name,
  type,
})

const fileReader = (entries: Record<string, { data: Buffer; name: string; type: string }>) => ({
  get: async (id: string) => entries[id] ?? null,
})

const questionWith = (
  text: string,
  files: ChatQuestion['files'] = [],
  images: ChatQuestion['images'] = []
): ChatQuestion => ({ text, files, images })

test('沙箱模式：不可用时 off，否则历史用过沙箱且容器在运行是 full，其余是 hint', () => {
  const sandboxReplay = [
    { role: 'assistant', content: [{ type: 'toolCall', id: 'c', name: 'bash', arguments: {} }] },
    {
      role: 'toolResult',
      toolCallId: 'c',
      toolName: 'bash',
      content: [{ type: 'text', text: '' }],
    },
  ]
  const sandboxHistory = [
    { user: question('旧问题'), assistant: { replay: sandboxReplay, text: '答' } },
  ]
  assert.equal(
    sandboxModeFor({ available: false, history: sandboxHistory, sandboxRunning: true }),
    'off'
  )
  // 历史里调用过沙箱工具、容器也还在运行才是完整模式
  assert.equal(
    sandboxModeFor({ available: true, history: sandboxHistory, sandboxRunning: true }),
    'full'
  )
  // 闲置回收之后容器停着：只用正文重建历史，回到提示模式
  assert.equal(
    sandboxModeFor({ available: true, history: sandboxHistory, sandboxRunning: false }),
    'hint'
  )
  assert.equal(sandboxModeFor({ available: true, history: [], sandboxRunning: false }), 'hint')
  // 容器在运行但历史没用过沙箱也不是完整模式
  assert.equal(sandboxModeFor({ available: true, history: [], sandboxRunning: true }), 'hint')
})

test('系统提示词：完整模式带工作区说明，提示模式只有一句，无模式不声明沙箱', () => {
  const off = buildSystemPrompt('M', 'P', '', true, false, 'off')
  assert.equal(off.includes('create_sandbox'), false)
  assert.equal(off.includes('代码沙箱现在用不了'), false)
  const hint = buildSystemPrompt('M', 'P', '', true, false, 'hint')
  assert.match(hint, /先调用 create_sandbox/)
  assert.equal(hint.includes('list_dir'), false)
  const full = buildSystemPrompt('M', 'P', '', true, false, 'full')
  assert.match(full, /uploads\//)
  assert.match(full, /output\//)
  assert.match(full, /list_dir、read_file、write_file/)
  // 在回答里展示图片、链接产出文件的那一句只在完整模式出现
  assert.equal(full.includes(SANDBOX_DELIVERABLE_HINT), true)
  assert.equal(hint.includes(SANDBOX_DELIVERABLE_HINT), false)
  assert.equal(off.includes(SANDBOX_DELIVERABLE_HINT), false)
})

test('沙箱不可用时系统提示词写明原因，提示模式和完整模式不出现这句', () => {
  const docker = buildSystemPrompt('M', 'P', '', false, false, 'off', 'docker')
  assert.match(docker, /代码沙箱现在用不了，因为这台机器上 Docker 没有运行。/)
  assert.match(docker, /直接告诉用户这个原因，不要假装运行过/)
  const image = buildSystemPrompt('M', 'P', '', false, false, 'off', 'image')
  assert.match(image, /因为沙箱镜像还没构建，需要执行 pnpm sandbox:build。/)
  for (const mode of ['hint', 'full'] as const) {
    assert.equal(
      buildSystemPrompt('M', 'P', '', false, false, mode, 'docker').includes('代码沙箱现在用不了'),
      false,
      mode
    )
  }
})

test('沙箱不可用：buildContext 带原因时加那一段，没带就不提', async () => {
  const build = (sandbox: 'off' | 'hint' | 'full', sandboxUnavailable?: 'docker' | 'image') =>
    buildContext({
      history: [],
      question: question('你好'),
      model,
      reminder: '',
      sandbox,
      ...(sandboxUnavailable === undefined ? {} : { sandboxUnavailable }),
    })
  // 调用方没有沙箱在用时，模式是 off 也不提这件事
  assert.equal(String((await build('off')).systemPrompt).includes('代码沙箱现在用不了'), false)
  assert.match(String((await build('off', 'docker')).systemPrompt), /Docker 没有运行/)
  assert.match(String((await build('off', 'image')).systemPrompt), /pnpm sandbox:build/)
  assert.equal(
    String((await build('hint', 'docker')).systemPrompt).includes('代码沙箱现在用不了'),
    false
  )
  assert.equal(
    String((await build('full', 'docker')).systemPrompt).includes('代码沙箱现在用不了'),
    false
  )
})

test('工具设置只有联网开关；还带着 tools.sandbox 的命令照常通过，多的字段被忽略', () => {
  const result = validateChatCommand({
    ...validCommand(),
    tools: { web: true, sandbox: true },
  })
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.deepEqual(result.command.tools, { web: true })
  }
})

test('附件：文本直接放进用户消息，前后用带文件名的包装', async () => {
  const context = await buildContext({
    history: [],
    question: questionWith('看看这个', [
      { fileId: 'f1', name: '报告.csv', size: 5 },
      { fileId: 'missing', name: 'x.txt', size: 1 },
    ]),
    model,
    reminder: '',
    sandbox: 'hint',
    files: fileReader({ f1: storedFile('a,b\n', '报告.csv', 'text/csv') }),
  })
  const user = context.messages[0]
  assert.equal(user.role, 'user')
  const text = user.role === 'user' ? String(user.content) : ''
  assert.match(text, /^看看这个\n\n<file name="报告\.csv">\na,b\n+<\/file>/)
  assert.match(text, /附件 x\.txt 的内容不可用/)
  assert.equal(
    text.match(/以上文件的内容已经完整给出，可以直接阅读；阅读、总结、解释时不要创建沙箱。/g)
      ?.length,
    1
  )
  assert.equal(text.includes('create_sandbox'), false)
})

test('附件：二进制、超限和超出总预算的只留一行说明', async () => {
  const big = 'x'.repeat(64 * 1024 + 1)
  const context = await buildContext({
    history: [],
    question: questionWith('', [
      { fileId: 'bin', name: 'a.bin', size: 1 },
      { fileId: 'big', name: 'big.txt', size: 1 },
      { fileId: 't1', name: 't1.txt', size: 1 },
      { fileId: 't2', name: 't2.txt', size: 1 },
      { fileId: 't3', name: 't3.txt', size: 1 },
      { fileId: 't4', name: 't4.txt', size: 1 },
    ]),
    model,
    reminder: '',
    sandbox: 'full',
    files: fileReader({
      bin: storedFile(Buffer.from([0, 1, 2]), 'a.bin', 'application/octet-stream'),
      big: storedFile(big, 'big.txt'),
      t1: storedFile('a'.repeat(64 * 1024), 't1.txt'),
      t2: storedFile('b'.repeat(64 * 1024), 't2.txt'),
      t3: storedFile('c'.repeat(64 * 1024), 't3.txt'),
      t4: storedFile('d', 't4.txt'),
    }),
  })
  const user = context.messages[0]
  const text = user.role === 'user' ? String(user.content) : ''
  assert.match(text, /文件 a\.bin 需要沙箱读取/)
  assert.match(text, /文件 big\.txt 需要沙箱读取/)
  assert.equal((text.match(/<file name=/g) ?? []).length, 3)
  assert.match(text, /文件 t4\.txt 需要沙箱读取/)
})

test('历史轮次里的附件也内联，按历史到本次提问的顺序用预算', async () => {
  const context = await buildContext({
    history: [
      {
        user: questionWith('旧问题', [{ fileId: 'f1', name: 'old.txt', size: 1 }]),
        assistant: { replay: null, text: '旧回答' },
      },
    ],
    question: questionWith('新问题', [{ fileId: 'f2', name: 'new.txt', size: 1 }]),
    model,
    reminder: '',
    files: fileReader({
      f1: storedFile('旧内容', 'old.txt'),
      f2: storedFile('新内容', 'new.txt'),
    }),
  })
  assert.equal(context.messages.length, 3)
  assert.match(String(context.messages[0].content), /旧内容/)
  assert.match(String(context.messages[2].content), /新内容/)
  // 历史轮次和本次提问的内联文件后面都带提醒
  assert.equal(
    [0, 2].filter((index) =>
      String(context.messages[index].content).includes('以上文件的内容已经完整给出，可以直接阅读')
    ).length,
    2
  )
})

test('图片：支持图片的模型拿到图片块，其余模型拿到占位说明', async () => {
  const image = { fileId: 'img', mimeType: 'image/png' }
  const files = fileReader({ img: storedFile(Buffer.from([1, 2, 3]), 'p.png', 'image/png') })
  const withImage = await buildContext({
    history: [],
    question: questionWith('看图', [], [image]),
    model: { ...model, input: ['text', 'image'] },
    reminder: '',
    files,
  })
  const content = withImage.messages[0].content
  assert.ok(Array.isArray(content))
  if (Array.isArray(content)) {
    const block = content.find((item) => item.type === 'image')
    assert.deepEqual(block, {
      type: 'image',
      data: Buffer.from([1, 2, 3]).toString('base64'),
      mimeType: 'image/png',
    })
  }

  const textOnly = await buildContext({
    history: [],
    question: questionWith('看图', [], [image]),
    model,
    reminder: '',
    files,
  })
  assert.match(
    String(textOnly.messages[0].content),
    /\[image omitted because this model accepts text only; attachment img\]/
  )

  const missing = await buildContext({
    history: [],
    question: questionWith('看图', [], [image]),
    model: { ...model, input: ['text', 'image'] },
    reminder: '',
    files: fileReader({}),
  })
  assert.match(String(missing.messages[0].content), /图片 img/)
})

test('图片：完整模式下每张内联图片前面写 uploads/image/ 路径，提示模式、关沙箱和没存过都不写', async () => {
  const image = { fileId: 'img', mimeType: 'image/png' }
  const imageModel: Model<Api> = { ...model, input: ['text', 'image'] }
  const files = fileReader({ img: storedFile(Buffer.from([1, 2, 3]), 'p.png', 'image/png') })
  const build = (sandbox: 'off' | 'hint' | 'full', reader = files) =>
    buildContext({
      history: [],
      question: questionWith('看图', [], [image]),
      model: imageModel,
      reminder: '',
      sandbox,
      files: reader,
    })

  const full = await build('full')
  const content = full.messages[0].content
  assert.ok(Array.isArray(content))
  if (Array.isArray(content)) {
    const index = content.findIndex((item) => item.type === 'image')
    assert.equal(index >= 1, true)
    assert.deepEqual(content[index - 1], {
      type: 'text',
      text: '图片 p.png：uploads/image/p.png（只读）。这张图已经加载进你的上下文，回答图片内容时直接看图，不要用工具去读取或检查它；只有需要用代码处理这张图时才读取这个文件。',
    })
    assert.equal(content[index].type, 'image')
  }

  // 提示模式、关沙箱时不写这句路径说明
  for (const mode of ['hint', 'off'] as const) {
    const other = await build(mode)
    const blocks = other.messages[0].content
    assert.ok(Array.isArray(blocks))
    if (Array.isArray(blocks)) {
      assert.equal(
        blocks.some((item) => item.type === 'text' && item.text.includes('uploads/image/')),
        false,
        mode
      )
    }
  }

  // 服务器上没有这张图片时不写路径
  const missing = await build('full', fileReader({}))
  assert.equal(String(missing.messages[0].content).includes('uploads/image/'), false)
})

test('图片：两张同名的 image.png 在完整模式下的路径是 image.png 和 image-2.png', async () => {
  const imageModel: Model<Api> = { ...model, input: ['text', 'image'] }
  const files = fileReader({
    one: storedFile(Buffer.from([1]), 'image.png', 'image/png'),
    two: storedFile(Buffer.from([2]), 'image.png', 'image/png'),
  })
  const context = await buildContext({
    history: [],
    question: questionWith(
      '把这两张图拼起来',
      [],
      [
        { fileId: 'one', mimeType: 'image/png' },
        { fileId: 'two', mimeType: 'image/png' },
      ]
    ),
    model: imageModel,
    reminder: '',
    sandbox: 'full',
    files,
  })
  const content = context.messages[0].content
  assert.ok(Array.isArray(content))
  if (Array.isArray(content)) {
    const handles = content
      .filter((item) => item.type === 'text' && item.text.startsWith('图片 '))
      .map((item) => (item.type === 'text' ? item.text : ''))
    assert.equal(handles.length, 2)
    assert.match(handles[0], /^图片 image\.png：uploads\/image\/image\.png（只读）/)
    assert.match(handles[1], /^图片 image\.png：uploads\/image\/image-2\.png（只读）/)
  }
})

test('历史回放：沙箱工具块只在完整模式下回放，提示模式只用正文重建', async () => {
  const sandboxReplay = [
    { role: 'assistant', content: [{ type: 'toolCall', id: 'c', name: 'bash', arguments: {} }] },
    {
      role: 'toolResult',
      toolCallId: 'c',
      toolName: 'bash',
      content: [{ type: 'text', text: '输出' }],
    },
    { role: 'assistant', content: [{ type: 'text', text: '答案' }] },
  ]
  const input = {
    history: [{ user: question('跑过命令'), assistant: { replay: sandboxReplay, text: '答案' } }],
    question: question('新问题'),
    model,
    reminder: '',
  }
  const hint = await buildContext({ ...input, sandbox: 'hint' })
  assert.equal(hint.messages.length, 3)
  assert.equal(
    hint.messages.some((message) => message.role === 'toolResult'),
    false
  )

  const full = await buildContext({ ...input, sandbox: 'full' })
  assert.equal(full.messages.length, 5)
  assert.equal(full.messages[2], sandboxReplay[1])

  // 两家的工具都用过时，两边都必须启用
  const mixed = [
    ...sandboxReplay,
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'w', name: 'web_search', arguments: {} }],
    },
  ]
  const mixedWebOff = await buildContext({
    ...input,
    history: [{ user: question('混合'), assistant: { replay: mixed, text: '答' } }],
    sandbox: 'full',
    web: false,
  })
  assert.equal(
    mixedWebOff.messages.some((message) => message.role === 'toolResult'),
    false
  )
})

test('附件：没存过的文件在任何模式都提示内容不可用、让用户重新上传', async () => {
  for (const sandbox of ['hint', 'full', 'off'] as const) {
    const context = await buildContext({
      history: [],
      question: questionWith('看看', [{ fileId: 'missing', name: 'x.txt', size: 1 }]),
      model,
      reminder: '',
      sandbox,
      files: fileReader({}),
    })
    const text = String(context.messages[0].content)
    assert.match(text, /附件 x\.txt 的内容不可用（没有上传到服务器）/)
    assert.match(text, /请让用户重新上传/)
    assert.equal(text.includes('create_sandbox'), false)
    assert.equal(text.includes('需要沙箱读取'), false)
  }
})
