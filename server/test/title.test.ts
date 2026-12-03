import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { Api, AssistantMessage, Model, SimpleStreamOptions } from '@earendil-works/pi-ai'
import {
  buildTitleUserPrompt,
  cleanGeneratedTitle,
  createTitleRuntime,
  DEFAULT_TITLE_TIMEOUT_MS,
  generateTitle,
  generateTitleWithModel,
  lowestThinkingLevel,
  MAX_TITLE_CHARS,
  TITLE_ANSWER_LIMIT,
  TITLE_MAX_TOKENS,
  TITLE_QUESTION_LIMIT,
  TITLE_SYSTEM_PROMPT,
} from '../src/chat/title.ts'
import type { Config } from '../src/config.ts'
import type { ModelRegistry } from '../src/providers/registry.ts'

const model = (thinkingLevelMap?: Record<string, string | null>): Model<Api> =>
  ({
    id: 'title-model',
    name: 'Title Model',
    api: 'anthropic-messages',
    provider: 'test',
    baseUrl: 'http://127.0.0.1:1',
    reasoning: true,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1000,
    maxTokens: 100,
    ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
  }) as unknown as Model<Api>

const assistant = (text: string, stopReason = 'stop'): AssistantMessage =>
  ({
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'anthropic-messages',
    provider: 'test',
    model: 'title-model',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: 0,
  }) as unknown as AssistantMessage

test('临时标题取第一行并截到 30 字', () => {
  assert.equal(generateTitle('  第一行  \n第二行'), '第一行')
  assert.equal(generateTitle('a'.repeat(40)), 'a'.repeat(MAX_TITLE_CHARS))
  assert.equal(generateTitle(' \n第二行'), null)
})

test('正式标题清理：围栏、首行、引号、长度和空文本', () => {
  assert.equal(cleanGeneratedTitle('```\n租房记录\n```'), '租房记录')
  assert.equal(cleanGeneratedTitle('“租房记录”'), '租房记录')
  assert.equal(cleanGeneratedTitle('「租房记录」'), '租房记录')
  assert.equal(cleanGeneratedTitle('" 租房记录 "'), '租房记录')
  assert.equal(cleanGeneratedTitle('第一行\n第二行'), '第一行')
  assert.equal(cleanGeneratedTitle('x'.repeat(40)), 'x'.repeat(MAX_TITLE_CHARS))
  assert.equal(cleanGeneratedTitle('   \n '), null)
})

test('标题 user 提示词包含提问和回答，各自截断并去掉引用标记', () => {
  const question = '问'.repeat(TITLE_QUESTION_LIMIT + 10)
  const answer = `${'答'.repeat(TITLE_ANSWER_LIMIT + 10)}[citation:1]`
  const prompt = buildTitleUserPrompt(question, answer)
  assert.match(prompt, /用户的第一条提问/)
  assert.match(prompt, /第一轮回答/)
  assert.match(prompt, new RegExp(`问{${TITLE_QUESTION_LIMIT}}`))
  assert.match(prompt, new RegExp(`答{${TITLE_ANSWER_LIMIT}}`))
  assert.equal(prompt.includes('[citation:1]'), false)
  assert.equal(prompt.includes('问'.repeat(TITLE_QUESTION_LIMIT + 1)), false)
  assert.equal(prompt.includes('答'.repeat(TITLE_ANSWER_LIMIT + 1)), false)
})

test('最低推理档用 getSupportedThinkingLevels 的第一个非 off', () => {
  assert.equal(
    lowestThinkingLevel(
      model({ minimal: null, low: 'low', medium: null, high: 'high', max: 'max' })
    ),
    'low'
  )
  assert.equal(
    lowestThinkingLevel(
      model({ minimal: null, low: null, medium: null, high: 'high', max: 'max' })
    ),
    'high'
  )
  assert.equal(lowestThinkingLevel({ ...model(), reasoning: false }), undefined)
})

test('标题请求传最低推理档、maxRetries 0，并清理返回文本', async () => {
  let seenOptions: SimpleStreamOptions | undefined
  let seenSystem = ''
  const result = await generateTitleWithModel(
    model({ minimal: null, low: 'low', high: 'high', max: 'max' }),
    [],
    async (_model, context, options) => {
      seenSystem = context.systemPrompt ?? ''
      seenOptions = options
      return assistant('```\n 租房记录 \n```')
    },
    { question: '找房', answer: '看这里[citation:1]' },
    new AbortController().signal,
    { timeoutMs: 1000 }
  )
  assert.equal(result, '租房记录')
  assert.equal(seenSystem, TITLE_SYSTEM_PROMPT)
  assert.equal(seenOptions?.reasoning, 'low')
  assert.equal(seenOptions?.maxRetries, 0)
  assert.equal(seenOptions?.maxTokens, TITLE_MAX_TOKENS)
})

test('标题请求 error、aborted、空文本和超时都返回 null', async () => {
  const signal = new AbortController().signal
  const input = { question: '问', answer: '答' }

  assert.equal(
    await generateTitleWithModel(model(), [], async () => assistant('', 'error'), input, signal),
    null
  )
  assert.equal(
    await generateTitleWithModel(model(), [], async () => assistant('', 'aborted'), input, signal),
    null
  )
  assert.equal(
    await generateTitleWithModel(model(), [], async () => assistant('   '), input, signal),
    null
  )

  const logs: string[] = []
  const started = Date.now()
  const timedOut = await generateTitleWithModel(
    model(),
    [],
    (_model, _context, options) =>
      new Promise<AssistantMessage>((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      }),
    input,
    signal,
    { timeoutMs: 20, log: (message) => logs.push(message) }
  )
  assert.equal(timedOut, null)
  assert.ok(Date.now() - started < 1000)
  assert.ok(logs.some((message) => message.includes('超时')))
})

test('标题请求已经中止时不发请求', async () => {
  const controller = new AbortController()
  controller.abort()
  let called = false
  const result = await generateTitleWithModel(
    model(),
    [],
    async () => {
      called = true
      return assistant('标题')
    },
    { question: '问', answer: '答' },
    controller.signal
  )
  assert.equal(result, null)
  assert.equal(called, false)
})

test('createTitleRuntime 没有配置或模型找不到时为 null', () => {
  const registry = {
    providers: [{ id: 'test', name: 'Test', models: [model()] }],
    models: {},
    apiKeys: [],
  } as unknown as ModelRegistry
  const base = {
    path: '/tmp/config.yaml',
    listen: { host: '127.0.0.1', port: 0 },
    dataDir: '/tmp',
    staticDir: null,
    auth: null,
    providers: [],
    search: null,
    fetch: { provider: 'deepseek' as const },
    sandbox: { image: 'x', pidsLimit: 1, idleMs: 1 },
    limits: {},
    title: null,
  } satisfies Config
  assert.equal(createTitleRuntime(base, registry), null)

  const logs: string[] = []
  assert.equal(
    createTitleRuntime({ ...base, title: { model: 'missing' } }, registry, {
      log: (message) => logs.push(message),
    }),
    null
  )
  assert.ok(logs.some((message) => message.includes('没有找到标题模型')))
  const runtime = createTitleRuntime({ ...base, title: { model: 'Title Model' } }, registry)
  assert.equal(runtime?.modelName, 'Title Model')
  assert.equal(DEFAULT_TITLE_TIMEOUT_MS, 10_000)
})
