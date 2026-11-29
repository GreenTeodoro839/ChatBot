import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { serve } from '@hono/node-server'
import type { ChatEvent, ChatRequest } from '../../shared/protocol.ts'
import { createTurnRegistry } from '../src/chat/turns.ts'
import type { Config } from '../src/config.ts'
import { createApp } from '../src/http/app.ts'
import { createLogger } from '../src/log.ts'
import { createModelRegistry } from '../src/providers/registry.ts'
import { runDocker } from '../src/sandbox/docker.ts'
import { createSandboxManager, DEFAULT_SANDBOX_OPTIONS } from '../src/sandbox/manager.ts'
import type { SandboxManager } from '../src/sandbox/types.ts'
import { userDir } from '../src/storage/files.ts'
import {
  lastUserText,
  replyWithText,
  sleep,
  startFakeUpstream,
  type FakeUpstream,
} from './fake-upstream.ts'

/**
 * 闲置回收的端到端测试：真实 Docker 和真实管理器，模型一侧由假上游驱动。
 * 覆盖轮次租约（进行中不回收、done 之后才回收），以及下载中途取消不会拖垮后端。
 * Docker 或镜像不可用时整组跳过。
 * 网络和标签每次都不一样，不碰默认标签的容器和其他测试的容器。
 */

const image = 'chatbot-sandbox:local'
const runId = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
const network = `chatbot-sandbox-reclaim-${runId}`
const label = `chatbot.sandbox.reclaim=${runId}`
const idleMs = 600
const uid = process.getuid?.() ?? 1000
const gid = process.getgid?.() ?? 1000

const SESSIONS = ['lease', 'download'] as const
const sessionOf = (name: (typeof SESSIONS)[number]): string => `${name}-e2e`

const dockerReady =
  spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { stdio: 'ignore' })
    .status === 0
const imageReady =
  dockerReady && spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status === 0
const skip: false | string = !dockerReady
  ? 'Docker 不可用，跳过闲置回收的端到端测试'
  : !imageReady
    ? '镜像 chatbot-sandbox:local 不存在，先执行 pnpm sandbox:build'
    : false

const quiet = createLogger(() => undefined)
let upstream: FakeUpstream
let manager: SandboxManager
let server: Server
let baseUrl = ''
let dataDir = ''

const chatRequest = (text: string, overrides: Partial<ChatRequest> = {}): ChatRequest => ({
  sessionId: sessionOf('lease'),
  replyId: `reply-${Math.random().toString(36).slice(2)}`,
  model: { provider: 'deepseek', id: 'deepseek-flash' },
  reasoning: 'off',
  tools: { web: false, sandbox: false },
  client: { timeZone: 'Asia/Shanghai', locale: 'zh-CN', reminder: '今天是 2026-11-28' },
  history: [],
  question: { text, images: [], files: [] },
  ...overrides,
})

type SseSession = { events: ChatEvent[]; next: () => Promise<ChatEvent | null> }

/** 打开聊天，按 SSE 帧逐条读事件。 */
const openChat = async (request: ChatRequest): Promise<SseSession> => {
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

const drain = async (session: SseSession): Promise<ChatEvent[]> => {
  for (;;) {
    const event = await session.next()
    if (event === null) {
      return session.events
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
    const text = lastUserText(body)

    if (text.startsWith('保持')) {
      // 把这一轮拖得比 idleMs 长：租约期间容器不该被回收
      await sleep(2500)
      await replyWithText(res, { model, text: '保持住了。' })
      return
    }

    await replyWithText(res, { model, text: '你好。' })
  })

  dataDir = await mkdtemp(path.join(tmpdir(), 'chatbot-sandbox-reclaim-'))
  manager = createSandboxManager({
    ...DEFAULT_SANDBOX_OPTIONS,
    userDir: userDir(dataDir),
    uid,
    gid,
    network,
    label,
    image,
    pidsLimit: 256,
    idleMs,
  })
  await manager.startup()

  const config: Config = {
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
    sandbox: { image, pidsLimit: 256, idleMs: 1_800_000 },
    limits: { idleMs: 60_000 },
  }
  const registry = await createModelRegistry(config)
  const app = createApp({
    config,
    registry,
    turns: createTurnRegistry(),
    sandbox: manager,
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

  for (const name of SESSIONS) {
    try {
      await manager.remove(sessionOf(name))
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

test('一轮生成进行中超过 idleMs 也不回收，done 之后才停掉', { skip }, async () => {
  const session = sessionOf('lease')
  const chat = await openChat(
    chatRequest('保持运行', { sessionId: session, tools: { web: false, sandbox: true } })
  )
  await waitFor(async () => (await manager.state(session)) === 'running')
  // 假上游把这一轮拖 2.5 秒；检查时还远没结束
  await sleep(idleMs + 500)
  assert.equal(await manager.state(session), 'running', '轮次进行中容器被闲置回收了')

  const events = await drain(chat)
  assert.equal(events.at(-1)?.type, 'done')
  await waitFor(async () => (await manager.state(session)) !== 'running')
})

test('下载中途用 AbortController 取消，后端不会崩溃，之后还能响应', { skip }, async () => {
  const session = sessionOf('download')
  const size = 16 * 1024 * 1024
  await manager.writeFile(session, 'output/big.bin', Buffer.alloc(size, 0x61))

  const url = `${baseUrl}/api/workspaces/${session}/file?path=${encodeURIComponent('output/big.bin')}`
  const controller = new AbortController()
  const response = await fetch(url, { signal: controller.signal })
  assert.equal(response.status, 200)
  const reader = response.body?.getReader()
  assert.ok(reader)
  const firstChunk = await reader.read()
  assert.equal(firstChunk.done, false)
  controller.abort()
  try {
    await reader.read()
  } catch {
    // 取消之后读会失败，这是预期的
  }

  await sleep(500)
  // 后端还在：没被 ERR_INVALID_STATE 拖垮
  const status = await fetch(`${baseUrl}/api/status`)
  assert.equal(status.status, 200)
  assert.deepEqual(await status.json(), { authRequired: false, loggedIn: true })

  // 下载接口也还能用
  const again = await fetch(url)
  assert.equal(again.status, 200)
  assert.equal((await again.arrayBuffer()).byteLength, size)
})
