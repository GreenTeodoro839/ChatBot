import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import type { ProviderStreams } from '@earendil-works/pi-ai'
import type { HttpBindings } from '@hono/node-server'
import type { ChatCommand, MemoryResponse } from '../../shared/protocol.ts'
import type { AssistantMessage, Session, UserMessage } from '../../shared/session.ts'
import { createTurnRegistry } from '../src/chat/turns.ts'
import type { Config, MemoryConfig } from '../src/config.ts'
import { createApp } from '../src/http/app.ts'
import { createLogger } from '../src/log.ts'
import { createAutoMemoryStore, type AutoMemoryStore } from '../src/memory/auto-store.ts'
import { createMemoryRuntime, type MemoryRuntime } from '../src/memory/runtime.ts'
import { DEFAULT_SCHEDULER_SETTINGS } from '../src/memory/scheduler.ts'
import { createMemoryStore, type MemoryStore } from '../src/memory/store.ts'
import { DAY_MS } from '../src/memory/time.ts'
import { createModelRegistry } from '../src/providers/registry.ts'
import { userDir } from '../src/storage/files.ts'
import { ANONYMOUS_USER_ID } from '../src/users/ids.ts'
import { createSessionStore, type SessionStore } from '../src/storage/sessions.ts'
import { MEMORY_TOOL_NAMES } from '../src/tools/memory.ts'
import { replyWithText, startFakeUpstream } from './fake-upstream.ts'

/**
 * Wave 2 的全链路接线：记忆开关对系统提示词和工具列表的影响，
 * 以及 /api/memory 上新增的设置、画像、清除和手动蒸馏接口。
 */

const fakeApi = {} as unknown as ProviderStreams
const logger = createLogger(() => undefined)

const fakeEnv = {
  incoming: { socket: { remoteAddress: '10.0.0.1', encrypted: false } },
  outgoing: {},
} as unknown as HttpBindings

const NOW = Date.UTC(2026, 10, 30, 12)

const tempDirs: string[] = []
const makeTempDir = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chatbot-memory-api-'))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const jsonRequest = (method: string, body: unknown) => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

const makeConfig = (
  dataDir: string,
  baseUrl = 'http://127.0.0.1:1',
  memory: MemoryConfig | null = null
): Config => ({
  path: '/tmp/config.yaml',
  listen: { host: '127.0.0.1', port: 0 },
  dataDir,
  staticDir: null,
  providers: [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      api: 'anthropic-messages',
      baseUrl,
      apiKey: 'test-key',
      models: [{ id: 'deepseek-flash' }],
    },
  ],
  search: null,
  fetch: { provider: 'deepseek' },
  sandbox: { image: 'chatbot-sandbox:local', pidsLimit: 1024, idleMs: 1_800_000 },
  limits: {},
  memory,
})

const user = (id: string, content: string): UserMessage => ({
  id,
  role: 'user',
  content,
  files: [],
  createdAt: 1,
})

const assistant = (id: string, text: string): AssistantMessage => ({
  id,
  role: 'assistant',
  createdAt: 1,
  model: null,
  status: 'done',
  blocks: [{ type: 'text', text }],
  replay: null,
})

const makeSession = (
  id: string,
  messages: Session['messages'],
  updatedAt: number,
  title = id
): Session => ({ id, title, createdAt: 1, updatedAt, messages })

type Harness = {
  app: ReturnType<typeof createApp>
  config: Config
  sessions: SessionStore
  memory: MemoryStore
  autoMemory: AutoMemoryStore
  close: () => void
}

type HarnessOptions = {
  baseUrl?: string
  realApi?: boolean
  memoryConfig?: MemoryConfig | null
  runtime?: MemoryRuntime | null
  autoMemory?: AutoMemoryStore
}

const makeHarness = async (options: HarnessOptions = {}): Promise<Harness> => {
  const dataDir = makeTempDir()
  const config = makeConfig(dataDir, options.baseUrl, options.memoryConfig ?? null)
  const registry =
    options.realApi === true
      ? await createModelRegistry(config)
      : await createModelRegistry(config, {
          loadApi: async () => fakeApi,
          lookupBuiltin: () => undefined,
        })
  const sessions = createSessionStore(userDir(dataDir, ANONYMOUS_USER_ID))
  let clock = NOW - 10_000
  const now = (): number => (clock += 1000)
  const memory = createMemoryStore(userDir(dataDir, ANONYMOUS_USER_ID), {
    now,
    log: () => undefined,
  })
  const autoMemory =
    options.autoMemory ??
    createAutoMemoryStore(userDir(dataDir, ANONYMOUS_USER_ID), { now, log: () => undefined })
  const app = createApp({
    config,
    registry,
    turns: createTurnRegistry(),
    sessions,
    memory,
    autoMemory,
    memoryRuntime: options.runtime ?? null,
    logger,
    staticRoot: null,
    now,
  })
  return {
    app,
    config,
    sessions,
    memory,
    autoMemory,
    close: () => sessions.close(),
  }
}

const withHarness = async (
  options: HarnessOptions,
  fn: (harness: Harness) => Promise<void>
): Promise<void> => {
  const harness = await makeHarness(options)
  try {
    await fn(harness)
  } finally {
    harness.close()
  }
}

const chatCommand = (text: string, sessionId: string, replyId: string): ChatCommand => ({
  op: 'send',
  sessionId,
  replyId,
  model: { provider: 'DeepSeek', name: 'DeepSeek V4.1 Flash' },
  reasoning: 'off',
  tools: { web: false },
  client: { timeZone: 'Asia/Shanghai', locale: 'zh-CN', reminder: '今天是 2026-11-30' },
  question: { id: `question-${replyId}`, role: 'user', content: text, files: [], createdAt: 1 },
})

const systemText = (body: Record<string, unknown>): string => {
  const system = body.system
  if (typeof system === 'string') {
    return system
  }
  if (Array.isArray(system)) {
    return system
      .map((part) =>
        typeof part === 'object' &&
        part !== null &&
        typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : ''
      )
      .join('')
  }
  return ''
}

const toolNames = (body: Record<string, unknown>): string[] => {
  const tools = body.tools
  if (!Array.isArray(tools)) {
    return []
  }
  return tools
    .map((tool) =>
      typeof tool === 'object' &&
      tool !== null &&
      typeof (tool as { name?: unknown }).name === 'string'
        ? (tool as { name: string }).name
        : ''
    )
    .filter((name) => name !== '')
}

const getMemory = async (harness: Harness): Promise<MemoryResponse> => {
  const response = await harness.app.request('/api/memory', {}, fakeEnv)
  assert.equal(response.status, 200)
  return (await response.json()) as MemoryResponse
}

/* ---------- 系统提示词和工具列表 ---------- */

test('记忆关闭：手动设定和画像都不注入，工具列表与无记忆时逐字节一致', async () => {
  const upstream = await startFakeUpstream(async ({ res }) => {
    await replyWithText(res, { model: 'deepseek-flash', text: '好。', parts: 1 })
  })
  try {
    // 基线：从来没有内容的关闭状态
    const baseline = await makeHarness({ baseUrl: upstream.url, realApi: true })
    await baseline.autoMemory.setEnabled(false, [])
    const baselineResponse = await baseline.app.request(
      '/api/chat',
      jsonRequest('POST', chatCommand('你好', 'baseline-session', 'baseline-reply')),
      fakeEnv
    )
    assert.equal(baselineResponse.status, 200)
    await baselineResponse.text()
    const baselineBody = upstream.requests.at(-1)?.body
    assert.ok(baselineBody)
    const baselineSystem = systemText(baselineBody)
    const baselineTools = toolNames(baselineBody)
    baseline.close()

    // 有一堆记忆，但总开关关着：请求里不能留下任何痕迹
    const withData = await makeHarness({ baseUrl: upstream.url, realApi: true })
    await withData.memory.add('在做 STM32F429 的项目')
    await withData.autoMemory.manualEdit('## 长期稳定事实与背景\n- 在上海')
    await withData.autoMemory.setEnabled(false, [])
    const response = await withData.app.request(
      '/api/chat',
      jsonRequest('POST', chatCommand('你好', 'disabled-session', 'disabled-reply')),
      fakeEnv
    )
    assert.equal(response.status, 200)
    await response.text()
    const body = upstream.requests.at(-1)?.body
    assert.ok(body)
    const system = systemText(body)
    assert.equal(system, baselineSystem)
    assert.equal(system.includes('关于用户'), false)
    assert.equal(system.includes('STM32F429'), false)
    assert.equal(system.includes('在上海'), false)
    // 联网关着、沙箱不可用、记忆也关着：一个工具都不声明
    assert.deepEqual(toolNames(body), baselineTools)
    assert.deepEqual(toolNames(body), [])
    for (const name of MEMORY_TOOL_NAMES) {
      assert.equal(toolNames(body).includes(name), false)
    }
    withData.close()
  } finally {
    await upstream.close()
  }
})

test('记忆开启：分层注入手动设定和画像，并注册三个检索工具', async () => {
  const upstream = await startFakeUpstream(async ({ res }) => {
    await replyWithText(res, { model: 'deepseek-flash', text: '好。', parts: 1 })
  })
  try {
    await withHarness({ baseUrl: upstream.url, realApi: true }, async (harness) => {
      const created = await harness.app.request(
        '/api/memory',
        jsonRequest('POST', { text: '  在做 STM32F429 的项目  ' }),
        fakeEnv
      )
      assert.equal(created.status, 200)
      const profile = await harness.app.request(
        '/api/memory/profile',
        jsonRequest('PUT', { profile: '## 长期稳定事实与背景\n- 在上海' }),
        fakeEnv
      )
      assert.equal(profile.status, 200)

      const response = await harness.app.request(
        '/api/chat',
        jsonRequest('POST', chatCommand('你好', 'enabled-session', 'enabled-reply')),
        fakeEnv
      )
      assert.equal(response.status, 200)
      await response.text()
      const body = upstream.requests.at(-1)?.body
      assert.ok(body)
      const system = systemText(body)
      const identity = '你是 DeepSeek V4.1 Flash，由 DeepSeek 提供，是一个乐于助人的 AI 助手。'
      assert.equal(system.startsWith(`${identity}\n关于用户：\n`), true)
      assert.equal(
        system.includes(
          '### 用户手动设定（最高优先级，严格遵守）\n- 2026-11-30 在做 STM32F429 的项目'
        ),
        true
      )
      assert.equal(
        system.includes('### 从历史对话整理的背景画像\n## 长期稳定事实与背景\n- 在上海'),
        true
      )
      // 身份之后、联网和 reminder 之前
      assert.ok(system.indexOf('关于用户：') > system.indexOf(identity))
      assert.ok(system.indexOf('关于用户：') < system.indexOf('用户没有开启联网搜索'))
      assert.ok(
        system.indexOf('### 从历史对话整理的背景画像') < system.indexOf('今天是 2026-11-30')
      )

      // 联网关着、沙箱不可用，只声明三个记忆检索工具
      assert.deepEqual(toolNames(body), [...MEMORY_TOOL_NAMES])
    })
  } finally {
    await upstream.close()
  }
})

test('记忆开启但没有内容：系统提示词与关闭时逐字节一致，工具仍然注册', async () => {
  const upstream = await startFakeUpstream(async ({ res }) => {
    await replyWithText(res, { model: 'deepseek-flash', text: '好。', parts: 1 })
  })
  try {
    const first = await makeHarness({ baseUrl: upstream.url, realApi: true })
    await first.autoMemory.setEnabled(false, [])
    const closedResponse = await first.app.request(
      '/api/chat',
      jsonRequest('POST', chatCommand('第一问', 'empty-a', 'reply-a')),
      fakeEnv
    )
    assert.equal(closedResponse.status, 200)
    await closedResponse.text()
    const closed = upstream.requests.at(-1)?.body

    const second = await makeHarness({ baseUrl: upstream.url, realApi: true })
    const enabledResponse = await second.app.request(
      '/api/chat',
      jsonRequest('POST', chatCommand('第一问', 'empty-b', 'reply-b')),
      fakeEnv
    )
    assert.equal(enabledResponse.status, 200)
    await enabledResponse.text()
    const opened = upstream.requests.at(-1)?.body
    assert.ok(closed)
    assert.ok(opened)
    assert.equal(systemText(opened), systemText(closed))
    assert.equal(systemText(opened).includes('关于用户'), false)
    assert.deepEqual(toolNames(opened), [...MEMORY_TOOL_NAMES])
    first.close()
    second.close()
  } finally {
    await upstream.close()
  }
})

/* ---------- 设置、画像 ---------- */

test('GET /api/memory 返回完整形状；PATCH settings 校验并在关到开时推进水位', async () => {
  await withHarness({}, async (harness) => {
    const empty = await getMemory(harness)
    assert.deepEqual(empty, { enabled: true, entries: [], profile: '', updatedAt: null })

    for (const body of [{}, { enabled: 'yes' }, { enabled: 1 }]) {
      const response = await harness.app.request(
        '/api/memory/settings',
        jsonRequest('PATCH', body),
        fakeEnv
      )
      assert.equal(response.status, 400)
      const parsed = (await response.json()) as { error: { kind?: string } }
      assert.equal(parsed.error.kind, 'bad_request')
    }

    await harness.memory.add('一条手动设定')
    const profile = await harness.app.request(
      '/api/memory/profile',
      jsonRequest('PUT', { profile: '## 画像' }),
      fakeEnv
    )
    assert.equal(profile.status, 200)

    const session = makeSession(
      'toggle-session',
      [user('u1', '关闭前的问题'), assistant('a1', '关闭前的回答')],
      NOW - 3 * DAY_MS
    )
    harness.sessions.save(session)

    const off = await harness.app.request(
      '/api/memory/settings',
      jsonRequest('PATCH', { enabled: false }),
      fakeEnv
    )
    assert.equal(off.status, 200)
    const offBody = (await off.json()) as MemoryResponse
    assert.equal(offBody.enabled, false)
    assert.equal(offBody.profile, '## 画像')
    assert.equal(offBody.entries.length, 1)
    assert.notEqual(offBody.updatedAt, null)

    // 关闭期间又聊了几句：打开时静默推进水位
    const resumed = makeSession(
      'toggle-session',
      [
        user('u1', '关闭前的问题'),
        assistant('a1', '关闭前的回答'),
        user('u2', '关闭期间的问题'),
        assistant('a2', '关闭期间的回答'),
      ],
      NOW - DAY_MS
    )
    harness.sessions.save(resumed)
    const eventsBefore = (await harness.autoMemory.readEvents()).length
    const same = await harness.app.request(
      '/api/memory/settings',
      jsonRequest('PATCH', { enabled: false }),
      fakeEnv
    )
    assert.equal(same.status, 200)
    // 值没变时不追加事件
    assert.equal((await harness.autoMemory.readEvents()).length, eventsBefore)

    const on = await harness.app.request(
      '/api/memory/settings',
      jsonRequest('PATCH', { enabled: true }),
      fakeEnv
    )
    assert.equal(on.status, 200)
    const onBody = (await on.json()) as MemoryResponse
    assert.equal(onBody.enabled, true)
    const state = await harness.autoMemory.state()
    assert.deepEqual(state.watermarks['toggle-session'], {
      lastMessageId: 'a2',
      consumedCount: 4,
      updatedAt: NOW - DAY_MS,
    })
    const events = await harness.autoMemory.readEvents()
    assert.equal(events.at(-1)?.type, 'toggle')
    assert.equal(events.at(-2)?.type, 'toggle')
  })
})

test('PUT profile：校验类型和长度，空串清空，写入 manual_edit 事件', async () => {
  await withHarness({}, async (harness) => {
    for (const body of [{}, { profile: 1 }, { profile: '字'.repeat(2001) }]) {
      const response = await harness.app.request(
        '/api/memory/profile',
        jsonRequest('PUT', body),
        fakeEnv
      )
      assert.equal(response.status, 400)
      const parsed = (await response.json()) as { error: { kind?: string } }
      assert.equal(parsed.error.kind, 'bad_request')
    }

    const longest = await harness.app.request(
      '/api/memory/profile',
      jsonRequest('PUT', { profile: '字'.repeat(2000) }),
      fakeEnv
    )
    assert.equal(longest.status, 200)

    const saved = await harness.app.request(
      '/api/memory/profile',
      jsonRequest('PUT', { profile: '  ## 沟通偏好\n- 回答简短  ' }),
      fakeEnv
    )
    assert.equal(saved.status, 200)
    const body = (await saved.json()) as MemoryResponse
    assert.equal(body.profile, '## 沟通偏好\n- 回答简短')
    assert.notEqual(body.updatedAt, null)
    const events = await harness.autoMemory.readEvents()
    assert.equal(events.at(-1)?.type, 'manual_edit')
    assert.equal(events.at(-1)?.profile, '## 沟通偏好\n- 回答简短')

    const cleared = await harness.app.request(
      '/api/memory/profile',
      jsonRequest('PUT', { profile: '' }),
      fakeEnv
    )
    assert.equal(cleared.status, 200)
    assert.equal(((await cleared.json()) as MemoryResponse).profile, '')
  })
})

/* ---------- 清除 ---------- */

test('POST clear：auto 只清自动记忆并推进水位，all 连手动设定一起清', async () => {
  await withHarness({}, async (harness) => {
    const invalid = await harness.app.request(
      '/api/memory/clear',
      jsonRequest('POST', { scope: 'everything' }),
      fakeEnv
    )
    assert.equal(invalid.status, 400)

    const session = makeSession(
      'clear-session',
      [user('u1', '问题'), assistant('a1', '回答')],
      NOW - 2 * DAY_MS
    )
    harness.sessions.save(session)
    await harness.memory.add('手动设定一')
    await harness.app.request(
      '/api/memory/profile',
      jsonRequest('PUT', { profile: '## 画像' }),
      fakeEnv
    )
    const baseRev = (await harness.autoMemory.state()).rev
    await harness.autoMemory.distill(
      {
        profile: '## 画像',
        digests: [{ month: '2026-11', text: '[2026-11] 摘要' }],
        watermarks: {},
        lastDistilledAt: NOW - DAY_MS,
        batchesSinceReanchor: 1,
      },
      baseRev
    )

    const auto = await harness.app.request(
      '/api/memory/clear',
      jsonRequest('POST', { scope: 'auto' }),
      fakeEnv
    )
    assert.equal(auto.status, 200)
    const autoBody = (await auto.json()) as MemoryResponse
    assert.equal(autoBody.profile, '')
    assert.deepEqual(
      autoBody.entries.map((entry) => entry.text),
      ['手动设定一']
    )
    const afterAuto = await harness.autoMemory.state()
    assert.deepEqual(afterAuto.digests, [])
    assert.equal(afterAuto.batchesSinceReanchor, 0)
    assert.deepEqual(afterAuto.watermarks['clear-session'], {
      lastMessageId: 'a1',
      consumedCount: 2,
      updatedAt: NOW - 2 * DAY_MS,
    })

    const all = await harness.app.request(
      '/api/memory/clear',
      jsonRequest('POST', { scope: 'all' }),
      fakeEnv
    )
    assert.equal(all.status, 200)
    const allBody = (await all.json()) as MemoryResponse
    assert.deepEqual(allBody.entries, [])
    assert.equal(allBody.profile, '')
    assert.deepEqual(await harness.memory.list(), [])
    const events = await harness.autoMemory.readEvents()
    assert.equal(events.at(-1)?.type, 'clear')
    assert.equal(events.at(-1)?.scope, 'all')
  })
})

/* ---------- 手动蒸馏 ---------- */

const distillRuntime = (replies: string[], systems: string[] = []): MemoryRuntime => ({
  settings: DEFAULT_SCHEDULER_SETTINGS,
  complete: async ({ system }) => {
    systems.push(system)
    return replies.shift() ?? '<profile></profile>'
  },
})

test('POST distill：关闭、未配置模型、无待处理分别返回 400/400/204', async () => {
  const runtime = distillRuntime([])
  await withHarness({ runtime }, async (harness) => {
    await harness.autoMemory.setEnabled(false, [])
    const closed = await harness.app.request('/api/memory/distill', { method: 'POST' }, fakeEnv)
    assert.equal(closed.status, 400)

    await harness.autoMemory.setEnabled(true, [])
    const noPending = await harness.app.request('/api/memory/distill', { method: 'POST' }, fakeEnv)
    assert.equal(noPending.status, 204)
    assert.equal(await noPending.text(), '')
  })

  await withHarness({ runtime: null }, async (harness) => {
    const response = await harness.app.request('/api/memory/distill', { method: 'POST' }, fakeEnv)
    assert.equal(response.status, 400)
    const parsed = (await response.json()) as { error: { kind?: string; message: string } }
    assert.equal(parsed.error.kind, 'bad_request')
    assert.match(parsed.error.message, /蒸馏模型/)
  })
})

test('POST distill：用 mock 模型消费已冷却的待处理池并推进水位', async () => {
  const systems: string[] = []
  const runtime = distillRuntime(
    [
      '<profile>## 近期在做与关注\n- STM32F429 项目（2026-11）</profile><digest>[2026-11] 重启 STM32F429</digest>',
    ],
    systems
  )
  await withHarness({ runtime }, async (harness) => {
    const cooled = makeSession(
      'distill-session',
      [user('u1', '我在做 STM32F429 的项目'), assistant('a1', '好的')],
      NOW - 2 * DAY_MS,
      'STM32 项目'
    )
    const fresh = makeSession(
      'fresh-session',
      [user('u2', '刚刚聊的内容'), assistant('a2', '好')],
      NOW - 60_000,
      '刚聊的'
    )
    harness.sessions.save(cooled)
    harness.sessions.save(fresh)

    const response = await harness.app.request('/api/memory/distill', { method: 'POST' }, fakeEnv)
    assert.equal(response.status, 200)
    const body = (await response.json()) as MemoryResponse
    assert.match(body.profile, /STM32F429/)
    assert.notEqual(body.updatedAt, null)
    assert.equal(systems.length, 1)
    assert.match(systems[0], /分层长期用户画像蒸馏器/)

    const state = await harness.autoMemory.state()
    assert.deepEqual(state.digests, [{ month: '2026-11', text: '[2026-11] 重启 STM32F429' }])
    assert.deepEqual(state.watermarks['distill-session'], {
      lastMessageId: 'a1',
      consumedCount: 2,
      updatedAt: NOW - 2 * DAY_MS,
    })
    // 24 小时冷却内的会话不进来
    assert.equal(state.watermarks['fresh-session'], undefined)

    // 水位已推进，再触发没有待处理内容
    const again = await harness.app.request('/api/memory/distill', { method: 'POST' }, fakeEnv)
    assert.equal(again.status, 204)
  })
})

/* ---------- 运行时 ---------- */

test('createMemoryRuntime：没配置或模型名找不到时返回 null 并记一行日志', async () => {
  const dataDir = makeTempDir()
  const config = makeConfig(dataDir)
  const registry = await createModelRegistry(config, {
    loadApi: async () => fakeApi,
    lookupBuiltin: () => undefined,
  })
  assert.equal(createMemoryRuntime(config, registry), null)

  const missingConfig = makeConfig(dataDir, undefined, {
    model: '不存在的模型',
    cooldownHours: 24,
    batchMinSessions: 8,
    batchMinChars: 6000,
    batchMaxSessions: 12,
    batchMaxChars: 12000,
    maxIntervalDays: 7,
  })
  const logs: string[] = []
  assert.equal(createMemoryRuntime(missingConfig, registry, { log: (m) => logs.push(m) }), null)
  assert.equal(logs.length, 1)
  assert.match(logs[0], /不存在的模型/)

  const foundConfig = makeConfig(dataDir, undefined, {
    model: 'deepseek-flash',
    cooldownHours: 12,
    batchMinSessions: 4,
    batchMinChars: 3000,
    batchMaxSessions: 6,
    batchMaxChars: 8000,
    maxIntervalDays: 3,
  })
  const runtime = createMemoryRuntime(foundConfig, registry)
  assert.ok(runtime)
  assert.deepEqual(runtime.settings, {
    cooldownMs: 12 * 3_600_000,
    batchMinSessions: 4,
    batchMinChars: 3000,
    batchMaxSessions: 6,
    batchMaxChars: 8000,
    maxIntervalMs: 3 * DAY_MS,
  })
})
