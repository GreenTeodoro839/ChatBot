import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import type { HttpBindings } from '@hono/node-server'
import type { ProviderStreams } from '@earendil-works/pi-ai'
import type { ChatCommand, MemoryEntry, MemoryResponse } from '../../shared/protocol.ts'
import { buildSystemPrompt, formatMemoryDate, type PromptMemory } from '../src/chat/context.ts'
import { createTurnRegistry } from '../src/chat/turns.ts'
import type { Config } from '../src/config.ts'
import { createApp } from '../src/http/app.ts'
import { createLogger } from '../src/log.ts'
import {
  createMemoryStore,
  MAX_MEMORY_ENTRIES,
  MAX_MEMORY_TEXT,
  MEMORY_FILE,
  type MemoryStore,
} from '../src/memory/store.ts'
import { createModelRegistry } from '../src/providers/registry.ts'
import { userDir } from '../src/storage/files.ts'
import { ANONYMOUS_USER_ID } from '../src/users/ids.ts'
import { createSessionStore } from '../src/storage/sessions.ts'
import { SANDBOX_HINT } from '../src/tools/sandbox.ts'
import { replyWithText, startFakeUpstream } from './fake-upstream.ts'

/** 用户级记忆：存储、接口、系统提示词里的注入，以及一条端到端。 */

const fakeApi = {} as unknown as ProviderStreams
const logger = createLogger(() => undefined)

const fakeEnv = {
  incoming: { socket: { remoteAddress: '10.0.0.1', encrypted: false } },
  outgoing: {},
} as unknown as HttpBindings

const tempDirs: string[] = []
const makeTempDir = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chatbot-memory-'))
  tempDirs.push(dir)
  return dir
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const memoryDirOf = (root: string): string => path.join(root, 'memory')
const memoryFileOf = (root: string): string => path.join(memoryDirOf(root), MEMORY_FILE)

const jsonRequest = (method: string, body: unknown) => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

const entry = (text: string, updatedAt: number, id = 'a1'): MemoryEntry => ({
  id,
  text,
  createdAt: updatedAt,
  updatedAt,
})

/* ---------- 存储 ---------- */

test('记忆存储：添加放在最后，更新保持位置，删除只删那一条', async () => {
  const root = makeTempDir()
  let clock = 1000
  const store = createMemoryStore(root, { now: () => (clock += 1) })

  const first = await store.add('  在做 STM32F429 的项目  ')
  assert.equal(first.ok, true)
  if (!first.ok) {
    return
  }
  assert.equal(first.entries.length, 1)
  const firstEntry = first.entries[0]
  assert.match(firstEntry.id, /^[0-9a-f]+$/)
  assert.equal(firstEntry.text, '在做 STM32F429 的项目')
  assert.equal(firstEntry.createdAt, 1001)
  assert.equal(firstEntry.updatedAt, 1001)

  const second = await store.add('偏好简短的回答')
  assert.equal(second.ok, true)
  if (!second.ok) {
    return
  }
  assert.deepEqual(
    second.entries.map((item) => item.text),
    ['在做 STM32F429 的项目', '偏好简短的回答']
  )

  // 改了文本：位置不变，createdAt 不变，updatedAt 前进
  const changed = await store.update(firstEntry.id, '  在做 STM32F429 的项目，用 Keil  ')
  assert.equal(changed.ok, true)
  if (!changed.ok) {
    return
  }
  assert.equal(changed.entries[0].id, firstEntry.id)
  assert.equal(changed.entries[0].text, '在做 STM32F429 的项目，用 Keil')
  assert.equal(changed.entries[0].createdAt, firstEntry.createdAt)
  assert.ok(changed.entries[0].updatedAt > firstEntry.updatedAt)

  // 文本（去掉空白后）没变：updatedAt 不动
  const unchanged = await store.update(firstEntry.id, '在做 STM32F429 的项目，用 Keil ')
  assert.equal(unchanged.ok, true)
  if (!unchanged.ok) {
    return
  }
  assert.equal(unchanged.entries[0].updatedAt, changed.entries[0].updatedAt)
  assert.deepEqual(
    unchanged.entries.map((item) => item.text),
    ['在做 STM32F429 的项目，用 Keil', '偏好简短的回答']
  )

  await store.remove(firstEntry.id)
  assert.deepEqual(
    (await store.list()).map((item) => item.text),
    ['偏好简短的回答']
  )
  // 删不存在的 id 什么也不做
  await store.remove('nope')
  assert.equal((await store.list()).length, 1)

  // 写下去的是 { entries: [...] }，顺序和上面一致
  const stored = JSON.parse(readFileSync(memoryFileOf(root), 'utf8')) as {
    entries: MemoryEntry[]
  }
  assert.deepEqual(
    stored.entries.map((item) => item.text),
    ['偏好简短的回答']
  )
})

test('记忆存储：clearAll 清空全部条目，文件坏了时拒绝并保持原样', async () => {
  const root = makeTempDir()
  const store = createMemoryStore(root)
  await store.add('第一条')
  await store.add('第二条')
  const cleared = await store.clearAll()
  assert.equal(cleared.ok, true)
  if (!cleared.ok) {
    return
  }
  assert.deepEqual(cleared.entries, [])
  assert.deepEqual(await store.list(), [])
  assert.deepEqual(JSON.parse(readFileSync(memoryFileOf(root), 'utf8')), { entries: [] })

  const brokenRoot = makeTempDir()
  mkdirSync(memoryDirOf(brokenRoot), { recursive: true })
  writeFileSync(memoryFileOf(brokenRoot), '{oops')
  const broken = createMemoryStore(brokenRoot, { log: () => undefined })
  assert.deepEqual(await broken.clearAll(), { ok: false, reason: 'broken' })
  assert.equal(readFileSync(memoryFileOf(brokenRoot), 'utf8'), '{oops')
})

test('记忆存储：并发的两次添加都保留', async () => {
  const store = createMemoryStore(makeTempDir())
  const results = await Promise.all([store.add('第一条'), store.add('第二条')])
  assert.equal(
    results.every((result) => result.ok),
    true
  )
  const texts = (await store.list()).map((item) => item.text)
  assert.deepEqual(texts.sort(), ['第一条', '第二条'].sort())
})

test('记忆存储：按去掉空白后的 Unicode 码点计数，最多 500 个字符', async () => {
  const store = createMemoryStore(makeTempDir())

  // 500 个 emoji 是 500 个码点，但 UTF-16 里是 1000 个单元，按码点算应当通过
  const longest = await store.add(`  ${'😀'.repeat(MAX_MEMORY_TEXT)}  `)
  assert.equal(longest.ok, true)
  if (!longest.ok) {
    return
  }
  assert.equal([...longest.entries[0].text].length, MAX_MEMORY_TEXT)

  const tooLong = await store.add('😀'.repeat(MAX_MEMORY_TEXT + 1))
  assert.deepEqual(tooLong, { ok: false, reason: 'too_long' })

  const empty = await store.add('  \n  ')
  assert.deepEqual(empty, { ok: false, reason: 'empty' })

  const id = longest.entries[0].id
  assert.deepEqual(await store.update(id, '   '), { ok: false, reason: 'empty' })
  assert.deepEqual(await store.update(id, 'x'.repeat(MAX_MEMORY_TEXT + 1)), {
    ok: false,
    reason: 'too_long',
  })
  // 更新不存在的 id 是 not_found
  assert.deepEqual(await store.update('nope', '文本'), { ok: false, reason: 'not_found' })
})

test('记忆存储：最多 50 条', async () => {
  const store = createMemoryStore(makeTempDir())
  for (let index = 0; index < MAX_MEMORY_ENTRIES; index += 1) {
    const result = await store.add(`第 ${index + 1} 条`)
    assert.equal(result.ok, true)
  }
  assert.deepEqual(await store.add('第 51 条'), { ok: false, reason: 'too_many' })
  assert.equal((await store.list()).length, MAX_MEMORY_ENTRIES)
})

test('记忆存储：先写临时文件再改名，写完不留下临时文件', async () => {
  const root = makeTempDir()
  const store = createMemoryStore(root)
  await store.add('一条记忆')
  await store.add('另一条')
  assert.deepEqual(readdirSync(memoryDirOf(root)), [MEMORY_FILE])
  const stored = JSON.parse(readFileSync(memoryFileOf(root), 'utf8')) as {
    entries: MemoryEntry[]
  }
  assert.equal(stored.entries.length, 2)
})

test('记忆存储：文件不存在时当作没有记忆，不记日志', async () => {
  const logs: string[] = []
  const store = createMemoryStore(makeTempDir(), { log: (message) => logs.push(message) })
  assert.deepEqual(await store.list(), [])
  assert.deepEqual(logs, [])
})

test('记忆存储：文件读不出来或内容不合法时当作没有记忆，只记一行日志', async () => {
  const cases: Array<[string, (root: string) => void]> = [
    ['不是 JSON', (root) => writeFileSync(memoryFileOf(root), '{oops')],
    ['不是对象', (root) => writeFileSync(memoryFileOf(root), '[]')],
    ['entries 不是数组', (root) => writeFileSync(memoryFileOf(root), '{"entries":{}}')],
    ['读不出来', (root) => mkdirSync(memoryFileOf(root), { recursive: true })],
  ]
  for (const [label, setup] of cases) {
    const root = makeTempDir()
    mkdirSync(memoryDirOf(root), { recursive: true })
    setup(root)
    const logs: string[] = []
    const store = createMemoryStore(root, { log: (message) => logs.push(message) })
    assert.deepEqual(await store.list(), [], label)
    assert.equal(logs.length, 1, label)
  }
})

test('记忆存储：文件坏了时写接口拒绝写入，原文件逐字节不变', async () => {
  for (const content of ['{oops', '{"entries":{}}']) {
    const root = makeTempDir()
    mkdirSync(memoryDirOf(root), { recursive: true })
    writeFileSync(memoryFileOf(root), content)
    const logs: string[] = []
    const store = createMemoryStore(root, { log: (message) => logs.push(message) })

    assert.deepEqual(await store.list(), [])
    assert.equal(logs.length, 1)
    assert.deepEqual(await store.add('新记忆'), { ok: false, reason: 'broken' })
    assert.deepEqual(await store.update('abc', '改'), { ok: false, reason: 'broken' })
    assert.deepEqual(await store.remove('abc'), { ok: false, reason: 'broken' })
    // 写接口不能拿空内容把用户的文件盖掉
    assert.equal(readFileSync(memoryFileOf(root), 'utf8'), content)
  }
})

/* ---------- 接口 ---------- */

const makeConfig = (dataDir: string, baseUrl = 'http://127.0.0.1:1'): Config => ({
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
})

const withMemoryApp = async (
  baseUrl: string,
  fn: (context: {
    app: ReturnType<typeof createApp>
    dataDir: string
    store: ReturnType<typeof createMemoryStore>
  }) => Promise<void>,
  options: { realApi?: boolean; memory?: MemoryStore } = {}
): Promise<void> => {
  const dataDir = makeTempDir()
  const config = makeConfig(dataDir, baseUrl)
  const registry =
    options.realApi === true
      ? await createModelRegistry(config)
      : await createModelRegistry(config, {
          loadApi: async () => fakeApi,
          lookupBuiltin: () => undefined,
        })
  const sessions = createSessionStore(userDir(dataDir, ANONYMOUS_USER_ID))
  let clock = 1_700_000_000_000
  const store =
    options.memory ??
    createMemoryStore(userDir(dataDir, ANONYMOUS_USER_ID), {
      now: () => (clock += 1000),
      log: () => undefined,
    })
  const app = createApp({
    config,
    registry,
    turns: createTurnRegistry(),
    sessions,
    memory: store,
    logger,
    staticRoot: null,
  })
  try {
    await fn({ app, dataDir, store })
  } finally {
    sessions.close()
  }
}

test('记忆接口：GET、POST、PATCH、DELETE 的响应形状和状态码', async () => {
  await withMemoryApp('http://127.0.0.1:1', async ({ app }) => {
    const empty = await app.request('/api/memory', {}, fakeEnv)
    assert.equal(empty.status, 200)
    assert.deepEqual(await empty.json(), {
      enabled: true,
      entries: [],
      profile: '',
      updatedAt: null,
    })

    const created = await app.request(
      '/api/memory',
      jsonRequest('POST', { text: '  在做 STM32F429 的项目  ' }),
      fakeEnv
    )
    assert.equal(created.status, 200)
    const first = (await created.json()) as MemoryResponse
    assert.equal(first.entries.length, 1)
    const firstEntry = first.entries[0]
    assert.match(firstEntry.id, /^[0-9a-f]+$/)
    assert.equal(firstEntry.text, '在做 STM32F429 的项目')
    assert.equal(firstEntry.createdAt, firstEntry.updatedAt)

    const second = await app.request(
      '/api/memory',
      jsonRequest('POST', { text: '偏好简短的回答' }),
      fakeEnv
    )
    assert.deepEqual(
      ((await second.json()) as MemoryResponse).entries.map((item) => item.text),
      ['在做 STM32F429 的项目', '偏好简短的回答']
    )

    const patched = await app.request(
      `/api/memory/${firstEntry.id}`,
      jsonRequest('PATCH', { text: '在做 STM32 项目' }),
      fakeEnv
    )
    assert.equal(patched.status, 200)
    const afterPatch = (await patched.json()) as MemoryResponse
    assert.equal(afterPatch.entries[0].id, firstEntry.id)
    assert.equal(afterPatch.entries[0].text, '在做 STM32 项目')
    assert.ok(afterPatch.entries[0].updatedAt > firstEntry.updatedAt)

    // 去掉空白后没变：updatedAt 不动
    const same = await app.request(
      `/api/memory/${firstEntry.id}`,
      jsonRequest('PATCH', { text: ' 在做 STM32 项目 ' }),
      fakeEnv
    )
    const afterSame = (await same.json()) as MemoryResponse
    assert.equal(afterSame.entries[0].updatedAt, afterPatch.entries[0].updatedAt)

    const deleted = await app.request(`/api/memory/${firstEntry.id}`, { method: 'DELETE' }, fakeEnv)
    assert.equal(deleted.status, 204)
    assert.equal(await deleted.text(), '')
    // 这条已经不在时再删一次也是 204
    const again = await app.request(`/api/memory/${firstEntry.id}`, { method: 'DELETE' }, fakeEnv)
    assert.equal(again.status, 204)

    const listed = await app.request('/api/memory', {}, fakeEnv)
    assert.deepEqual(
      ((await listed.json()) as MemoryResponse).entries.map((item) => item.text),
      ['偏好简短的回答']
    )
  })
})

test('记忆接口：不合法输入 400，未知 id 404，超过上限 400', async () => {
  await withMemoryApp('http://127.0.0.1:1', async ({ app }) => {
    const cases: Array<[string, unknown]> = [
      ['缺 text', {}],
      ['text 不是字符串', { text: 1 }],
      ['空文本', { text: '   ' }],
      ['太长', { text: '字'.repeat(MAX_MEMORY_TEXT + 1) }],
    ]
    for (const [label, body] of cases) {
      const response = await app.request('/api/memory', jsonRequest('POST', body), fakeEnv)
      assert.equal(response.status, 400, label)
      const parsed = (await response.json()) as { error: { kind?: string; message: string } }
      assert.equal(parsed.error.kind, 'bad_request', label)
      assert.ok(parsed.error.message.length > 0, label)
    }

    const missing = await app.request(
      '/api/memory/nope',
      jsonRequest('PATCH', { text: '文本' }),
      fakeEnv
    )
    assert.equal(missing.status, 404)
    assert.deepEqual(await missing.json(), { error: { message: '记忆不存在' } })

    const first = (
      (await (
        await app.request('/api/memory', jsonRequest('POST', { text: '一条' }), fakeEnv)
      ).json()) as MemoryResponse
    ).entries[0]
    const emptyPatch = await app.request(
      `/api/memory/${first.id}`,
      jsonRequest('PATCH', { text: '  ' }),
      fakeEnv
    )
    assert.equal(emptyPatch.status, 400)

    for (let index = 1; index < MAX_MEMORY_ENTRIES; index += 1) {
      const response = await app.request(
        '/api/memory',
        jsonRequest('POST', { text: `第 ${index + 1} 条` }),
        fakeEnv
      )
      assert.equal(response.status, 200)
    }
    const tooMany = await app.request(
      '/api/memory',
      jsonRequest('POST', { text: '第 51 条' }),
      fakeEnv
    )
    assert.equal(tooMany.status, 400)
    const tooManyBody = (await tooMany.json()) as { error: { kind?: string; message: string } }
    assert.equal(tooManyBody.error.kind, 'bad_request')
    assert.match(tooManyBody.error.message, /50/)
  })
})

test('记忆接口：文件坏了时写接口 500 且不覆盖，GET 仍然是空列表', async () => {
  await withMemoryApp('http://127.0.0.1:1', async ({ app, dataDir }) => {
    const dir = path.join(userDir(dataDir, ANONYMOUS_USER_ID), 'memory')
    const file = path.join(dir, 'memory.json')
    for (const content of ['{oops', '{"entries":{}}']) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(file, content)

      const listed = await app.request('/api/memory', {}, fakeEnv)
      assert.equal(listed.status, 200)
      assert.deepEqual(await listed.json(), {
        enabled: true,
        entries: [],
        profile: '',
        updatedAt: null,
      })

      const responses = [
        await app.request('/api/memory', jsonRequest('POST', { text: '新记忆' }), fakeEnv),
        await app.request('/api/memory/abc', jsonRequest('PATCH', { text: '改' }), fakeEnv),
        await app.request('/api/memory/abc', { method: 'DELETE' }, fakeEnv),
      ]
      for (const response of responses) {
        assert.equal(response.status, 500)
        assert.deepEqual(await response.json(), {
          error: { kind: 'internal', message: '记忆文件读不出来，没有写入' },
        })
      }
      assert.equal(readFileSync(file, 'utf8'), content)
    }
  })
})

test('记忆接口：写盘失败时 500「保存记忆失败」', async () => {
  const failing: MemoryStore = {
    list: async () => [],
    add: async () => ({ ok: false, reason: 'write_failed' }),
    update: async () => ({ ok: false, reason: 'write_failed' }),
    remove: async () => ({ ok: false, reason: 'write_failed' }),
    clearAll: async () => ({ ok: false, reason: 'write_failed' }),
  }
  await withMemoryApp(
    'http://127.0.0.1:1',
    async ({ app }) => {
      const responses = [
        await app.request('/api/memory', jsonRequest('POST', { text: '一条' }), fakeEnv),
        await app.request('/api/memory/a', jsonRequest('PATCH', { text: '改' }), fakeEnv),
        await app.request('/api/memory/a', { method: 'DELETE' }, fakeEnv),
      ]
      for (const response of responses) {
        assert.equal(response.status, 500)
        assert.deepEqual(await response.json(), {
          error: { kind: 'internal', message: '保存记忆失败' },
        })
      }
    },
    { memory: failing }
  )
})

/* ---------- 注入 ---------- */

test('系统提示词：有记忆时在身份后面加「关于用户」，一条一行，排在联网和沙箱之前', () => {
  const prompt = buildSystemPrompt('M', 'P', '今天是 2026-11-29', true, false, 'hint', undefined, {
    enabled: true,
    entries: [
      entry('在做 STM32F429 的项目', Date.UTC(2026, 10, 28, 16, 30), 'a'),
      entry('偏好简短的回答', Date.UTC(2026, 10, 29, 1, 0), 'b'),
    ],
    profile: '',
    timeZone: 'Asia/Shanghai',
  })

  const identity = '你是 M，由 P 提供，是一个乐于助人的 AI 助手。'
  assert.equal(prompt.startsWith(`${identity}\n关于用户：\n`), true)
  assert.equal(
    prompt.includes(
      '### 用户手动设定（最高优先级，严格遵守）\n- 2026-11-29 在做 STM32F429 的项目\n- 2026-11-29 偏好简短的回答'
    ),
    true
  )
  // 没有动态画像时省略这一小节
  assert.equal(prompt.includes('### 从历史对话整理的背景画像'), false)
  // 身份之后、联网说明之前、沙箱说明之前
  assert.ok(prompt.indexOf('关于用户：') > prompt.indexOf(identity))
  assert.ok(prompt.indexOf('关于用户：') < prompt.indexOf('你可以调用 web_search'))
  assert.ok(prompt.indexOf('关于用户：') < prompt.indexOf(SANDBOX_HINT))
  // reminder 仍然在最后
  assert.ok(prompt.endsWith('\n今天是 2026-11-29'))
})

test('系统提示词：记忆的日期按客户端时区，缺省或不合法时按 UTC', () => {
  // 2026-11-29 00:30（Asia/Shanghai），同一时刻在 UTC 还是 11-28
  const at = Date.UTC(2026, 10, 28, 16, 30)
  assert.equal(formatMemoryDate(at, 'Asia/Shanghai'), '2026-11-29')
  assert.equal(formatMemoryDate(at), '2026-11-28')
  assert.equal(formatMemoryDate(at, ''), '2026-11-28')
  assert.equal(formatMemoryDate(at, 'Not/AZone'), '2026-11-28')

  const prompt = buildSystemPrompt('M', 'P', '', undefined, false, 'off', undefined, {
    enabled: true,
    entries: [entry('在做 STM32F429 的项目', at)],
    profile: '',
  })
  assert.equal(prompt.includes('- 2026-11-28 在做 STM32F429 的项目'), true)
})

test('系统提示词：记忆正文里的换行和制表符换成空格，一条仍占一行', () => {
  const at = Date.UTC(2026, 10, 28, 16, 30)
  const prompt = buildSystemPrompt('M', 'P', '', false, false, 'off', undefined, {
    enabled: true,
    entries: [entry('第一行\n第二行\r\n第三行\t结束\u2028最后', at)],
    profile: '',
    timeZone: 'Asia/Shanghai',
  })
  // 这一条仍占一行，正文里的换行没有把这一节拆开
  assert.equal(
    prompt.includes(
      '### 用户手动设定（最高优先级，严格遵守）\n- 2026-11-29 第一行 第二行 第三行 结束 最后'
    ),
    true
  )
})

test('系统提示词：没有记忆时和改动前逐字节相同', () => {
  const variants: Array<(memory?: PromptMemory) => string> = [
    (memory) =>
      buildSystemPrompt('M', 'P', '今天是 2026-11-29', undefined, false, 'off', undefined, memory),
    (memory) =>
      buildSystemPrompt('M', 'P', '今天是 2026-11-29', true, false, 'off', undefined, memory),
    (memory) =>
      buildSystemPrompt('M', 'P', '今天是 2026-11-29', false, false, 'off', undefined, memory),
    (memory) => buildSystemPrompt('M', 'P', '', true, false, 'hint', undefined, memory),
    (memory) =>
      buildSystemPrompt('M', 'P', '今天是 2026-11-29', false, true, 'off', 'docker', memory),
  ]
  for (const make of variants) {
    const before = make()
    assert.equal(before.includes('关于用户'), false)
    // 开关开着但手动设定和画像都为空时也走同一条路径，输出逐字节相同
    assert.equal(
      make({ enabled: true, entries: [], profile: '', timeZone: 'Asia/Shanghai' }),
      before
    )
    // 开关关着时即使有内容也不注入
    assert.equal(
      make({
        enabled: false,
        entries: [entry('一条记忆', 1)],
        profile: '## 画像',
        timeZone: 'Asia/Shanghai',
      }),
      before
    )
  }
})

/* ---------- 端到端 ---------- */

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

const chatCommand = (text: string, sessionId: string, replyId: string): ChatCommand => ({
  op: 'send',
  sessionId,
  replyId,
  model: { provider: 'DeepSeek', name: 'DeepSeek V4.1 Flash' },
  reasoning: 'off',
  tools: { web: false },
  client: { timeZone: 'Asia/Shanghai', locale: 'zh-CN', reminder: '今天是 2026-11-29' },
  question: { id: `question-${replyId}`, role: 'user', content: text, files: [], createdAt: 1 },
})

test('端到端：添加记忆后系统提示词带上这一节，删掉后和原来逐字节相同', async () => {
  const upstream = await startFakeUpstream(async ({ res }) => {
    await replyWithText(res, { model: 'deepseek-flash', text: '好。', parts: 1 })
  })
  try {
    await withMemoryApp(
      upstream.url,
      async ({ app }) => {
        const ask = async (text: string, sequence: number): Promise<string> => {
          const command = chatCommand(text, `memory-e2e-${sequence}`, `reply-${sequence}`)
          const response = await app.request('/api/chat', jsonRequest('POST', command), fakeEnv)
          assert.equal(response.status, 200)
          await response.text()
          const body = upstream.requests.at(-1)?.body
          assert.ok(body)
          return systemText(body)
        }

        const before = await ask('你好', 1)
        assert.equal(before.includes('关于用户'), false)

        const created = await app.request(
          '/api/memory',
          jsonRequest('POST', { text: '在做 STM32F429 的项目' }),
          fakeEnv
        )
        assert.equal(created.status, 200)
        const entries = ((await created.json()) as MemoryResponse).entries
        assert.equal(entries.length, 1)

        const withMemory = await ask('再问一次', 2)
        const date = formatMemoryDate(entries[0].updatedAt, 'Asia/Shanghai')
        assert.equal(withMemory.includes('关于用户：'), true)
        assert.equal(withMemory.includes(`- ${date} 在做 STM32F429 的项目`), true)
        // 排在联网说明之前
        assert.ok(withMemory.indexOf('关于用户：') < withMemory.indexOf('用户没有开启联网搜索'))

        const deleted = await app.request(
          `/api/memory/${entries[0].id}`,
          { method: 'DELETE' },
          fakeEnv
        )
        assert.equal(deleted.status, 204)

        const after = await ask('第三问', 3)
        assert.equal(after, before)
      },
      { realApi: true }
    )
  } finally {
    await upstream.close()
  }
})

test('端到端：文件坏了时聊天照常，系统提示词里没有「关于用户」', async () => {
  const upstream = await startFakeUpstream(async ({ res }) => {
    await replyWithText(res, { model: 'deepseek-flash', text: '好。', parts: 1 })
  })
  try {
    await withMemoryApp(
      upstream.url,
      async ({ app, dataDir }) => {
        const dir = path.join(userDir(dataDir, ANONYMOUS_USER_ID), 'memory')
        mkdirSync(dir, { recursive: true })
        writeFileSync(path.join(dir, 'memory.json'), '{oops')

        const response = await app.request(
          '/api/chat',
          jsonRequest('POST', chatCommand('你好', 'broken-e2e', 'broken-reply')),
          fakeEnv
        )
        assert.equal(response.status, 200)
        await response.text()
        const body = upstream.requests.at(-1)?.body
        assert.ok(body)
        assert.equal(systemText(body).includes('关于用户'), false)
        // 文件没被这一轮或别的读操作改掉
        assert.equal(readFileSync(path.join(dir, 'memory.json'), 'utf8'), '{oops')
      },
      { realApi: true }
    )
  } finally {
    await upstream.close()
  }
})
