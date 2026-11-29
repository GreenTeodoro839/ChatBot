import { strict as assert } from 'node:assert'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import type { HttpBindings } from '@hono/node-server'
import type { ChatCommand, ChatEvent } from '../../shared/protocol.ts'
import type { FileAttachment, UserMessage } from '../../shared/session.ts'
import { createTurnRegistry } from '../src/chat/turns.ts'
import type { Config } from '../src/config.ts'
import { createApp } from '../src/http/app.ts'
import { createLogger } from '../src/log.ts'
import { createModelRegistry } from '../src/providers/registry.ts'
import { SandboxError, workspaceDir } from '../src/sandbox/types.ts'
import { createFileStore, userDir } from '../src/storage/files.ts'
import { SANDBOX_PROMPT } from '../src/tools/sandbox.ts'
import { FakeSandboxManager } from './fake-sandbox.ts'
import {
  lastToolName,
  lastUserText,
  replyWithText,
  replyWithToolUse,
  startFakeUpstream,
  type FakeUpstream,
} from './fake-upstream.ts'

/** 聊天流程里的沙箱：可用性检查、完整模式的准备、done.files、致命错误。 */

const fakeEnv = {
  incoming: { socket: { remoteAddress: '10.0.0.1', encrypted: false } },
  outgoing: {},
} as unknown as HttpBindings

const quiet = createLogger(() => undefined)

let upstream: FakeUpstream
let dataDir: string

before(async () => {
  upstream = await startFakeUpstream(async ({ request, res }) => {
    const body = request.body
    const model = typeof body.model === 'string' ? body.model : 'deepseek-flash'
    const text = lastUserText(body)
    const tool = lastToolName(body)
    if (tool === 'bash') {
      await replyWithText(res, { model, text: '命令跑完了。' })
      return
    }
    if (tool === 'create_sandbox') {
      await replyWithText(res, { model, text: '沙箱建好了。' })
      return
    }
    if (text.startsWith('跑命令')) {
      await replyWithToolUse(res, {
        model,
        toolCalls: [{ id: 'toolu_sb_1', name: 'bash', input: { command: 'echo hi' } }],
        text: '跑一下。',
      })
      return
    }
    if (text.startsWith('建沙箱')) {
      await replyWithToolUse(res, {
        model,
        toolCalls: [{ id: 'toolu_cs_1', name: 'create_sandbox', input: {} }],
        text: '建一个。',
      })
      return
    }
    await replyWithText(res, { model, text: '你好。' })
  })
  dataDir = mkdtempSync(path.join(tmpdir(), 'chatbot-chat-sandbox-'))
})

after(async () => {
  await upstream.close()
  rmSync(dataDir, { recursive: true, force: true })
})

const makeConfig = (): Config => ({
  path: '/tmp/config.yaml',
  listen: { host: '127.0.0.1', port: 0 },
  dataDir,
  staticDir: null,
  auth: null,
  providers: [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      api: 'anthropic-messages',
      baseUrl: upstream.url,
      apiKey: 'test-key',
      models: [{ id: 'deepseek-flash' }],
    },
  ],
  search: null,
  fetch: { provider: 'deepseek' },
  sandbox: { image: 'chatbot-sandbox:local', pidsLimit: 1024, idleMs: 1_800_000 },
  limits: {},
})

const makeApp = async (sandbox: FakeSandboxManager | null) => {
  const config = makeConfig()
  const registry = await createModelRegistry(config)
  return createApp({
    config,
    registry,
    turns: createTurnRegistry(),
    logger: quiet,
    staticRoot: null,
    ...(sandbox === null ? {} : { sandbox }),
  })
}

let sessionSequence = 0
const nextSessionId = (): string => `session-sandbox-${process.pid}-${++sessionSequence}`

const userMessage = (text: string, files: FileAttachment[] = []): UserMessage => ({
  id: `question-${Math.random().toString(36).slice(2)}`,
  role: 'user',
  content: text,
  files,
  createdAt: Date.now(),
})

type CommandOverrides = {
  sessionId?: string
  replyId?: string
  tools?: { web: boolean; sandbox: boolean }
  question?: UserMessage
}

const chatCommand = (text: string, overrides: CommandOverrides = {}): ChatCommand => ({
  op: 'send',
  sessionId: overrides.sessionId ?? nextSessionId(),
  replyId: overrides.replyId ?? `reply-${Math.random().toString(36).slice(2)}`,
  model: { provider: 'deepseek', id: 'deepseek-flash' },
  reasoning: 'off',
  tools: overrides.tools ?? { web: false, sandbox: false },
  client: { timeZone: 'Asia/Shanghai', locale: 'zh-CN', reminder: '今天是 2026-11-28' },
  question: overrides.question ?? userMessage(text),
})

const sendChat = async (app: ReturnType<typeof createApp>, request: ChatCommand) => {
  const response = await app.request(
    '/api/chat',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    },
    fakeEnv
  )
  assert.equal(response.status, 200)
  const raw = await response.text()
  const events: ChatEvent[] = []
  for (const frame of raw.split('\n\n')) {
    const data = frame
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => line.slice('data: '.length))
      .join('\n')
    if (data !== '') {
      events.push(JSON.parse(data) as ChatEvent)
    }
  }
  return events
}

const toolsOf = (body: Record<string, unknown>): string[] => {
  const tools = Array.isArray(body.tools) ? body.tools : []
  return tools.map((tool) => {
    const record = tool as Record<string, unknown>
    return typeof record.name === 'string' ? record.name : ''
  })
}

const requestWith = (text: string): Record<string, unknown> | undefined =>
  upstream.requests.find((request) => lastUserText(request.body).startsWith(text))?.body

test('沙箱不可用而开关打开：开流后报 sandbox_unavailable，不请求上游', async () => {
  const app = await makeApp(null)
  const before = upstream.requests.length
  const events = await sendChat(
    app,
    chatCommand('跑命令', { tools: { web: false, sandbox: true } })
  )
  assert.deepEqual(
    events.map((event) => event.type),
    ['start', 'title', 'error']
  )
  const error = events.at(-1)
  if (error?.type === 'error') {
    assert.equal(error.kind, 'sandbox_unavailable')
    assert.match(error.message, /Docker/)
  }
  assert.equal(upstream.requests.length, before)
})

test('沙箱不可用而有读不进上下文的附件：报 sandbox_unavailable；读得进的照常聊天', async () => {
  const store = createFileStore(userDir(dataDir))
  await store.save('bin-1', Buffer.from([0, 1, 2]), 'a.bin', 'application/octet-stream')
  await store.save('text-1', Buffer.from('附件内容'), 'a.txt', 'text/plain')
  const app = await makeApp(null)

  const events = await sendChat(
    app,
    chatCommand('看看附件', {
      question: userMessage('看看附件', [
        {
          id: 'bin-1',
          name: 'a.bin',
          size: 3,
          isImage: false,
          mimeType: 'application/octet-stream',
        },
      ]),
    })
  )
  const error = events.find((event) => event.type === 'error')
  assert.ok(error)
  if (error.type === 'error') {
    assert.equal(error.kind, 'sandbox_unavailable')
  }
  assert.equal(
    events.some((event) => event.type === 'done'),
    false
  )

  const before = upstream.requests.length
  const ok = await sendChat(
    app,
    chatCommand('读文本附件', {
      question: userMessage('读文本附件', [
        { id: 'text-1', name: 'a.txt', size: 4, isImage: false, mimeType: 'text/plain' },
      ]),
    })
  )
  assert.equal(ok.at(-1)?.type, 'done')
  assert.equal(upstream.requests.length, before + 1)
  assert.match(JSON.stringify(requestWith('读文本附件')?.messages), /附件内容/)
})

test('完整模式：先准备容器和附件，bash 跑完把新增文件放进 done.files', async () => {
  const session = 'session-full'
  const user = userDir(dataDir)
  const store = createFileStore(user)
  await store.save('notes-1', Buffer.from('笔记'), 'notes.txt', 'text/plain')
  const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  await store.save('pic-1', imageBytes, 'pic.png', 'image/png')
  const manager = new FakeSandboxManager({
    userDir: user,
    exec: async (sessionId) => {
      const files = path.join(workspaceDir(user, sessionId), 'files')
      await mkdir(path.join(files, 'output'), { recursive: true })
      await mkdir(path.join(files, 'node_modules'), { recursive: true })
      await writeFile(path.join(files, 'output', 'result.txt'), '结果')
      await writeFile(path.join(files, 'node_modules', 'x.js'), '依赖')
      return {
        status: 'done',
        exitCode: 0,
        output: 'hi\n',
        outputBytes: 3,
        durationMs: 1,
      }
    },
  })
  const app = await makeApp(manager)
  const events = await sendChat(
    app,
    chatCommand('跑命令', {
      sessionId: session,
      tools: { web: false, sandbox: true },
      question: userMessage('跑命令', [
        { id: 'notes-1', name: 'notes.txt', size: 6, isImage: false, mimeType: 'text/plain' },
        { id: 'pic-1', name: 'pic.png', size: 8, isImage: true, mimeType: 'image/png' },
      ]),
    })
  )

  // 完整模式声明四个沙箱工具，create_sandbox 只在提示模式出现
  const request = requestWith('跑命令')
  assert.ok(request)
  assert.deepEqual(toolsOf(request).sort(), ['bash', 'list_dir', 'read_file', 'write_file'])
  assert.match(JSON.stringify(request.system), /uploads\//)
  assert.match(JSON.stringify(request.system), /output\//)

  const start = events.find((event) => event.type === 'tool_start')
  assert.ok(start)
  if (start.type === 'tool_start') {
    assert.equal(start.tool, 'bash')
    assert.equal(start.index, 1)
  }
  const end = events.find((event) => event.type === 'tool_end')
  assert.ok(end)
  if (end.type === 'tool_end') {
    assert.equal(end.status, 'done')
    assert.equal(end.exitCode, 0)
    assert.equal(end.output, 'hi\n')
  }

  const done = events.at(-1)
  assert.ok(done)
  if (done.type === 'done') {
    assert.deepEqual(
      done.files.map((file) => file.path),
      ['output/result.txt']
    )
    assert.equal(done.files[0].size, Buffer.byteLength('结果'))
  }
  // 调模型之前就启动容器并放进 uploads/；bash 执行时 prepareSandbox 会再 ensure 一次
  assert.equal(manager.ensured[0], session)
  assert.equal(
    await readFile(path.join(workspaceDir(user, session), 'uploads', 'notes.txt'), 'utf8'),
    '笔记'
  )
  // 图片也是附件，虽然内联给模型，也要照常放进 uploads/
  assert.deepEqual(
    await readFile(path.join(workspaceDir(user, session), 'uploads', 'pic.png')),
    imageBytes
  )
})

test('bash 的长输出原样交给模型，不被错误消息的 500 字上限截掉', async () => {
  const output = `BEGIN-LONG-${'x'.repeat(10_000)}-END-LONG`
  const manager = new FakeSandboxManager({
    userDir: userDir(dataDir),
    exec: async () => ({
      status: 'done',
      exitCode: 0,
      output,
      outputBytes: Buffer.byteLength(output),
      durationMs: 1,
    }),
  })
  const app = await makeApp(manager)
  const before = upstream.requests.length
  const events = await sendChat(
    app,
    chatCommand('跑命令', {
      sessionId: 'session-long-output',
      tools: { web: false, sandbox: true },
    })
  )
  assert.equal(events.at(-1)?.type, 'done')
  const forwarded = upstream.requests
    .slice(before)
    .some((request) => JSON.stringify(request.body).includes(output))
  assert.equal(forwarded, true)
})

test('提示模式只声明 create_sandbox，调过之后后面的步骤切到完整模式', async () => {
  const manager = new FakeSandboxManager({ userDir: userDir(dataDir) })
  const app = await makeApp(manager)
  const before = upstream.requests.length
  const events = await sendChat(
    app,
    chatCommand('建沙箱', { tools: { web: false, sandbox: false } })
  )

  assert.deepEqual(toolsOf(upstream.requests[before].body), ['create_sandbox'])
  assert.deepEqual(toolsOf(upstream.requests[before + 1].body).sort(), [
    'bash',
    'create_sandbox',
    'list_dir',
    'read_file',
    'write_file',
  ])
  const start = events.find((event) => event.type === 'tool_start')
  assert.ok(start)
  if (start.type === 'tool_start') {
    assert.equal(start.tool, 'create_sandbox')
  }
  const done = events.at(-1)
  assert.ok(done)
  if (done.type === 'done') {
    const result = done.replay.find(
      (item) => (item as Record<string, unknown>).role === 'toolResult'
    ) as Record<string, unknown>
    const content = (result.content as { text: string }[])[0].text
    assert.ok(content.startsWith(SANDBOX_PROMPT))
  }
})

test('沙箱中途不可用：收尾当前工具后以 sandbox_unavailable 结束', async () => {
  const manager = new FakeSandboxManager({ userDir: userDir(dataDir) })
  manager.ensure = async () => {
    throw new SandboxError('unavailable', 'session', '镜像不见了')
  }
  const app = await makeApp(manager)
  const events = await sendChat(
    app,
    chatCommand('建沙箱', { tools: { web: false, sandbox: false } })
  )
  const end = events.find((event) => event.type === 'tool_end')
  assert.ok(end)
  if (end.type === 'tool_end') {
    assert.equal(end.status, 'error')
  }
  const error = events.at(-1)
  assert.equal(error?.type, 'error')
  if (error?.type === 'error') {
    assert.equal(error.kind, 'sandbox_unavailable')
    assert.match(error.message, /镜像不见了/)
  }
  assert.equal(
    events.some((event) => event.type === 'done'),
    false
  )
})
