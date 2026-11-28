import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { Api, Model } from '@earendil-works/pi-ai'
import type { ChatRequest } from '../../shared/protocol.ts'
import { buildContext, buildSystemPrompt } from '../src/chat/context.ts'
import { doneStopReason, toReplay, usageEvent } from '../src/chat/stream.ts'
import { generateTitle } from '../src/chat/title.ts'
import { validateChatRequest } from '../src/chat/validate.ts'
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

const validRequest = (): ChatRequest => ({
  sessionId: 'session-1',
  replyId: 'reply-1',
  model: { provider: 'deepseek', id: 'deepseek-flash' },
  reasoning: 'high',
  tools: { web: false, sandbox: false },
  client: { timeZone: 'Asia/Shanghai', locale: 'zh-CN', reminder: '今天是 2026-11-28' },
  history: [],
  question: question('你好'),
})

test('合法的聊天请求通过校验', () => {
  const result = validateChatRequest(validRequest())
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.request.question.text, '你好')
  }
})

test('请求体校验：缺字段和类型不对都报具体项', () => {
  const cases: Array<[unknown, RegExp]> = [
    [null, /请求体/],
    [{ ...validRequest(), sessionId: '' }, /sessionId/],
    [{ ...validRequest(), reasoning: 'offf' }, /reasoning/],
    [{ ...validRequest(), tools: { web: 'no', sandbox: false } }, /tools\.web/],
    [{ ...validRequest(), client: { timeZone: 1, locale: '', reminder: '' } }, /client\.timeZone/],
    [{ ...validRequest(), history: 'x' }, /history/],
    [
      { ...validRequest(), history: [{ user: question('a'), assistant: null }, {}] },
      /history\[1\]\.user/,
    ],
    [
      {
        ...validRequest(),
        history: [{ user: question('a'), assistant: { replay: [{ role: 'user' }], text: '' } }],
      },
      /history\[0\]\.assistant\.replay\[0\]\.role/,
    ],
    [
      {
        ...validRequest(),
        history: [
          { user: question('a'), assistant: { replay: [{ role: 'assistant' }], text: '' } },
        ],
      },
      /content 必须是数组/,
    ],
    [{ ...validRequest(), question: { text: 1, images: [], files: [] } }, /question\.text/],
    [{ ...validRequest(), question: { text: '', images: [{}], files: [] } }, /images\[0\]\.fileId/],
    [
      {
        ...validRequest(),
        question: { text: '', images: [], files: [{ fileId: 'f', name: 'n', size: 'x' }] },
      },
      /files\[0\]\.size/,
    ],
  ]
  for (const [value, pattern] of cases) {
    const result = validateChatRequest(value)
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.match(result.message, pattern)
    }
  }
})

test('replay 里可以有 toolResult，不假设只有 assistant 一项', () => {
  const request = validRequest()
  request.history = [
    {
      user: question('a'),
      assistant: {
        replay: [
          { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
          { role: 'toolResult', toolCallId: 't', toolName: 'bash', content: [], isError: false },
        ],
        text: 'hi',
      },
    },
  ]
  assert.equal(validateChatRequest(request).ok, true)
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

test('历史转换：replay 原样带上，不做改动', () => {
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
  const context = buildContext({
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

test('历史转换：replay 为 null 时用正文重建 assistant 消息', () => {
  const context = buildContext({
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

test('历史转换：联网关着时，用过工具的轮次只用正文重建', () => {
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

  const off = buildContext({ ...input, web: false })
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
  const on = buildContext({ ...input, web: true })
  assert.equal(on.messages.length, 7)
  assert.equal(on.messages[2], toolReplay[1])
})

test('历史转换：assistant 为 null 时只留提问，空提问跳过', () => {
  const context = buildContext({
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
    ['没有回答的问题', '现在的问题']
  )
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
