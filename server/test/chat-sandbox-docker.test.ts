import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { serve } from '@hono/node-server'
import type { ChatCommand, ChatEvent } from '../../shared/protocol.ts'
import type { FileAttachment, UserMessage } from '../../shared/session.ts'
import { createTurnRegistry } from '../src/chat/turns.ts'
import type { Config } from '../src/config.ts'
import { createApp } from '../src/http/app.ts'
import { createLogger } from '../src/log.ts'
import { createModelRegistry } from '../src/providers/registry.ts'
import { runDocker } from '../src/sandbox/docker.ts'
import { createSandboxManager, DEFAULT_SANDBOX_OPTIONS } from '../src/sandbox/manager.ts'
import type { SandboxManager } from '../src/sandbox/types.ts'
import { userDir } from '../src/storage/files.ts'
import { ANONYMOUS_USER_ID } from '../src/users/ids.ts'
import { sleep } from './fake-upstream.ts'
import {
  lastToolName,
  lastUserText,
  replyWithText,
  replyWithToolUse,
  startFakeUpstream,
  type FakeUpstream,
} from './fake-upstream.ts'
import { disabledAutoMemory } from './disabled-memory.ts'

/**
 * 用真实 Docker、真实沙箱管理器和 createApp 走一遍聊天。
 * 模型一侧由假上游驱动；Docker 或镜像不可用时整组跳过。
 * 网络和标签每次都不一样，不碰默认标签的容器。
 */

const image = 'chatbot-sandbox:local'
const runId = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
const network = `chatbot-sandbox-e2e-${runId}`
const label = `chatbot.sandbox.e2e=${runId}`
const uid = process.getuid?.() ?? 1000
const gid = process.getgid?.() ?? 1000

const dockerReady =
  spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { stdio: 'ignore' })
    .status === 0
const imageReady =
  dockerReady && spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status === 0
const skip: false | string = !dockerReady
  ? 'Docker 不可用，跳过沙箱端到端测试'
  : !imageReady
    ? '镜像 chatbot-sandbox:local 不存在，先执行 pnpm sandbox:build'
    : false

const quiet = createLogger(() => undefined)
let upstream: FakeUpstream
let manager: SandboxManager
let server: Server
let baseUrl = ''
let dataDir = ''

const usedSessions = new Set<string>()
let sessionSequence = 0
/** 每个用例用新的会话，免得上一个用例的历史左右这一轮的工具模式。 */
const newSession = (): string => {
  const id = `e2e-${process.pid}-${++sessionSequence}`
  usedSessions.add(id)
  return id
}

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
  tools?: { web: boolean }
  question?: UserMessage
}

const chatCommand = (text: string, overrides: CommandOverrides = {}): ChatCommand => ({
  op: 'send',
  sessionId: overrides.sessionId ?? newSession(),
  replyId: overrides.replyId ?? `reply-${Math.random().toString(36).slice(2)}`,
  model: { provider: 'DeepSeek', name: 'DeepSeek V4.1 Flash' },
  reasoning: 'off',
  tools: overrides.tools ?? { web: false },
  client: { timeZone: 'Asia/Shanghai', locale: 'zh-CN', reminder: '今天是 2026-11-28' },
  question: overrides.question ?? userMessage(text),
})

const toolsOf = (body: Record<string, unknown>): string[] => {
  const tools = Array.isArray(body.tools) ? body.tools : []
  return tools.map((tool) => {
    const record = tool as Record<string, unknown>
    return typeof record.name === 'string' ? record.name : ''
  })
}

const requestWith = (text: string): Record<string, unknown> | undefined =>
  upstream.requests.find((request) => lastUserText(request.body).startsWith(text))?.body

type SseSession = {
  events: ChatEvent[]
  next: () => Promise<ChatEvent | null>
}

/** 打开聊天，按 SSE 帧逐条读事件。 */
const openChat = async (request: ChatCommand): Promise<SseSession> => {
  const controller = new AbortController()
  const response = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
    signal: controller.signal,
  })
  assert.equal(response.status, 200)
  const reader = response.body?.getReader()
  assert.ok(reader)
  const decoder = new TextDecoder()
  const events: ChatEvent[] = []
  let buffer = ''

  const pump = async (): Promise<string | null> => {
    for (;;) {
      const boundary = buffer.indexOf('\n\n')
      if (boundary !== -1) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        return frame
      }
      try {
        const { done, value } = await reader.read()
        if (done) {
          return null
        }
        buffer += decoder.decode(value, { stream: true })
      } catch {
        return null
      }
    }
  }

  const next = async (): Promise<ChatEvent | null> => {
    for (;;) {
      const frame = await pump()
      if (frame === null) {
        return null
      }
      const data = frame
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => line.slice('data: '.length))
        .join('\n')
      if (data === '') {
        continue
      }
      const event = JSON.parse(data) as ChatEvent
      events.push(event)
      return event
    }
  }

  return { events, next }
}

const drain = async (session_: SseSession): Promise<ChatEvent[]> => {
  for (;;) {
    const event = await session_.next()
    if (event === null) {
      return session_.events
    }
  }
}

const waitFor = async (condition: () => Promise<boolean>, timeoutMs = 5000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error('等待条件超时')
    }
    await sleep(100)
  }
}

before(async () => {
  if (skip !== false) {
    return
  }

  upstream = await startFakeUpstream(async ({ request, res }) => {
    const body = request.body
    const model = 'deepseek-flash'
    const tool = lastToolName(body)
    // 工具结果那一步 lastUserText 是空的，用整段对话判断是哪个提问
    const conversation = JSON.stringify(body.messages ?? [])
    const hasToolResult = conversation.includes('tool_result')

    if (conversation.includes('模式切换') || conversation.includes('完整模式')) {
      // 第二轮（完整模式）直接回答；第一轮先建沙箱
      if (lastUserText(body).startsWith('完整模式')) {
        await replyWithText(res, { model, text: '好的。' })
        return
      }
      if (tool === 'create_sandbox') {
        await replyWithText(res, { model, text: '建好了。' })
        return
      }
      await replyWithToolUse(res, {
        model,
        text: '建沙箱。',
        toolCalls: [{ id: 'mode-1', name: 'create_sandbox', input: {} }],
      })
      return
    }

    if (conversation.includes('创建并命令')) {
      if (tool === 'bash') {
        await replyWithText(res, { model, text: '文件写好了。' })
        return
      }
      if (tool === 'create_sandbox') {
        await replyWithToolUse(res, {
          model,
          text: '写文件。',
          toolCalls: [
            {
              id: 'write-1',
              name: 'bash',
              input: { command: "printf 'a,b\\n1,2\\n' > output/t.csv" },
            },
          ],
        })
        return
      }
      await replyWithToolUse(res, {
        model,
        text: '建沙箱。',
        toolCalls: [{ id: 'create-1', name: 'create_sandbox', input: {} }],
      })
      return
    }

    if (conversation.includes('读取上传')) {
      if (hasToolResult) {
        await replyWithText(res, { model, text: '看完了。' })
        return
      }
      await replyWithToolUse(res, {
        model,
        text: '读上传。',
        toolCalls: [
          { id: 'cat-1', name: 'bash', input: { command: 'cat uploads/big.txt' } },
          { id: 'hack-1', name: 'bash', input: { command: 'echo x > uploads/hack.txt' } },
        ],
      })
      return
    }

    if (conversation.includes('停止')) {
      if (tool === 'bash' || hasToolResult) {
        await replyWithText(res, { model, text: '跑完了。' })
        return
      }
      await replyWithToolUse(res, {
        model,
        text: '跑起来。',
        toolCalls: [{ id: 'sleep-1', name: 'bash', input: { command: 'sleep 30' } }],
      })
      return
    }

    await replyWithText(res, { model, text: '你好。' })
  })

  dataDir = await mkdtemp(path.join(tmpdir(), 'chatbot-sandbox-e2e-'))
  manager = createSandboxManager({
    ...DEFAULT_SANDBOX_OPTIONS,
    containerPrefix: `chatbot-sb-${runId}-`,
    userDir: userDir(dataDir, ANONYMOUS_USER_ID),
    uid,
    gid,
    network,
    label,
    image,
    pidsLimit: 256,
    idleMs: 30 * 60_000,
  })
  await manager.startup()

  const config: Config = {
    path: '/tmp/config.yaml',
    listen: { host: '127.0.0.1', port: 0 },
    dataDir,
    staticDir: null,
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
    sandbox: { image, pidsLimit: 256, idleMs: 1_800_000 },
    limits: {},
  }
  const registry = await createModelRegistry(config)
  const app = createApp({
    config,
    registry,
    turns: createTurnRegistry(),
    sandbox: manager,
    // 只测沙箱，关掉默认为开的自动记忆，工具列表保持和加入记忆之前一致
    autoMemory: await disabledAutoMemory(config.dataDir),
    logger: quiet,
    staticRoot: null,
  })
  server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }) as Server
  if (!server.listening) {
    await new Promise<void>((resolve) => {
      server.once('listening', () => resolve())
    })
  }
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  baseUrl = `http://127.0.0.1:${port}`
})

after(async () => {
  if (skip !== false) {
    return
  }
  server.closeAllConnections()
  await new Promise<void>((resolve) => {
    server.close(() => resolve())
  })
  await upstream.close()

  // 容器和网络都清掉，包括测试失败时留下的
  for (const id of usedSessions) {
    try {
      await manager.remove(id)
    } catch {
      // 没建过或已经删掉
    }
  }
  const listed = await runDocker(['ps', '-aq', '--filter', `label=${label}`])
  const ids = listed.stdout
    .toString('utf8')
    .split(/\s+/)
    .filter((id) => id !== '')
  if (ids.length > 0) {
    await runDocker(['rm', '-f', ...ids])
  }
  await runDocker(['network', 'rm', network])
  manager.dispose()
  await rm(dataDir, { recursive: true, force: true })
})

const uploadFile = async (id: string, name: string, body: string | Uint8Array, type: string) => {
  const response = await fetch(`${baseUrl}/api/files/${id}`, {
    method: 'PUT',
    headers: {
      'x-file-name': encodeURIComponent(name),
      'content-type': type,
    },
    body,
  })
  assert.equal(response.status, 204)
}

test(
  '按需加载：附件直接内联，提示模式只声明 create_sandbox，建过沙箱的下一轮声明四个工具',
  { skip },
  async () => {
    await uploadFile('small-1', 'notes.txt', '这是附件内容\n', 'text/plain')
    const hint = await openChat(
      chatCommand('懒加载附件', {
        question: userMessage('懒加载附件', [
          { id: 'small-1', name: 'notes.txt', size: 21, isImage: false, mimeType: 'text/plain' },
        ]),
      })
    )
    await drain(hint)

    const hintRequest = requestWith('懒加载附件')
    assert.ok(hintRequest)
    assert.deepEqual(toolsOf(hintRequest), ['create_sandbox'])
    const hintMessages = JSON.stringify(hintRequest.messages)
    assert.match(hintMessages, /<file name=\\"notes\.txt\\">/)
    assert.match(hintMessages, /这是附件内容/)

    // 完整模式只能由模型的 create_sandbox 进入：先在同一会话里建一次沙箱
    const session = newSession()
    const created = await openChat(chatCommand('模式切换', { sessionId: session }))
    await drain(created)
    const full = await openChat(chatCommand('完整模式', { sessionId: session }))
    await drain(full)
    const fullRequest = requestWith('完整模式')
    assert.ok(fullRequest)
    // 历史里调用过的 create_sandbox 照旧声明，其余是完整模式的四个工具
    assert.deepEqual(toolsOf(fullRequest).sort(), [
      'bash',
      'create_sandbox',
      'list_dir',
      'read_file',
      'write_file',
    ])
  }
)

test('创建沙箱和执行命令：事件顺序、退出码、宿主文件、done.files 和下载', { skip }, async () => {
  const session = newSession()
  const chat = await openChat(
    chatCommand('创建并命令', { sessionId: session, tools: { web: false } })
  )
  const events = await drain(chat)

  const toolSequence = events.flatMap((event) => {
    if (event.type === 'tool_start') {
      return [`start:${event.tool}`]
    }
    if (event.type === 'tool_end') {
      return [`end:${event.status}:${event.exitCode}`]
    }
    return []
  })
  assert.deepEqual(toolSequence, [
    'start:create_sandbox',
    'end:done:null',
    'start:bash',
    'end:done:0',
  ])

  const hostFile = path.join(
    userDir(dataDir, ANONYMOUS_USER_ID),
    'workspaces',
    session,
    'files',
    'output',
    't.csv'
  )
  assert.equal(await readFile(hostFile, 'utf8'), 'a,b\n1,2\n')

  const done = events.at(-1)
  assert.equal(done?.type, 'done')
  if (done?.type === 'done') {
    assert.deepEqual(
      done.files.map((file) => file.path),
      ['output/t.csv']
    )
  }

  const download = await fetch(
    `${baseUrl}/api/workspaces/${session}/file?path=${encodeURIComponent('output/t.csv')}`
  )
  assert.equal(download.status, 200)
  assert.equal(download.headers.get('content-security-policy'), 'sandbox')
  assert.equal(download.headers.get('cache-control'), 'no-store')
  assert.equal(await download.text(), 'a,b\n1,2\n')

  const missing = await fetch(
    `${baseUrl}/api/workspaces/${session}/file?path=${encodeURIComponent('output/nope.csv')}`
  )
  assert.equal(missing.status, 404)
})

test('从容器里读 uploads：硬链接可见，内容能回到模型，往 uploads/ 写会失败', { skip }, async () => {
  const marker = 'UPLOAD-MARKER'
  const content = `${marker}\n${'x'.repeat(70 * 1024)}`
  await uploadFile('big-1', 'big.txt', content, 'text/plain')

  const chat = await openChat(
    chatCommand('读取上传', {
      tools: { web: false },
      question: userMessage('读取上传', [
        {
          id: 'big-1',
          name: 'big.txt',
          size: content.length,
          isImage: false,
          mimeType: 'text/plain',
        },
      ]),
    })
  )
  const events = await drain(chat)

  const ends = events.filter((event) => event.type === 'tool_end')
  assert.equal(ends.length, 2)
  const readEnd = ends[0]
  const hackEnd = ends[1]
  if (readEnd.type === 'tool_end') {
    assert.equal(readEnd.status, 'done')
    assert.equal(readEnd.exitCode, 0)
    assert.match(readEnd.output, /UPLOAD-MARKER/)
  }
  if (hackEnd.type === 'tool_end') {
    assert.equal(hackEnd.status, 'error')
    assert.notEqual(hackEnd.exitCode, 0)
  }

  // 下一步上游请求里带着 bash 读出来的内容
  const nextRequest = upstream.requests.at(-1)?.body
  assert.ok(nextRequest)
  assert.match(JSON.stringify(nextRequest.messages), /UPLOAD-MARKER/)
  assert.equal(events.at(-1)?.type, 'done')
})

test('停止：sleep 正在跑时停掉这一轮，流里没有 done，沙箱里的进程被杀掉', { skip }, async () => {
  const session = newSession()
  const chat = await openChat(chatCommand('停止', { sessionId: session, tools: { web: false } }))
  let turnId = ''
  for (;;) {
    const event = await chat.next()
    assert.ok(event)
    if (event.type === 'start') {
      turnId = event.turnId
    }
    if (event.type === 'tool_start') {
      break
    }
  }
  assert.notEqual(turnId, '')

  // 等 docker exec 把 sleep 跑起来
  await sleep(800)
  const running = await manager.exec(session, 'ps -u $(id -u) -o comm= | grep -x sleep || true', {
    timeoutMs: 5000,
  })
  assert.notEqual(running.output.trim(), '', 'sleep 没有在容器里跑起来')

  const stop = await fetch(`${baseUrl}/api/chat/${turnId}/stop`, { method: 'POST' })
  assert.equal(stop.status, 204)
  for (;;) {
    const event = await chat.next()
    if (event === null) {
      break
    }
  }
  assert.equal(
    chat.events.some((event) => event.type === 'done' || event.type === 'error'),
    false
  )

  await waitFor(async () => {
    const ps = await manager.exec(session, 'ps -u $(id -u) -o comm= | grep -x sleep || true', {
      timeoutMs: 5000,
    })
    return ps.output.trim() === ''
  })
})
