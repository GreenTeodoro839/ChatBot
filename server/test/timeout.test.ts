import { strict as assert } from 'node:assert'
import { after, before, test } from 'node:test'
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai'
import type { Config } from '../src/config.ts'
import { createModelRegistry, type ModelRegistry } from '../src/providers/registry.ts'
import {
  replyWithText,
  sleep,
  startFakeUpstream,
  startMessage,
  writeEvent,
  type FakeUpstream,
} from './fake-upstream.ts'

/**
 * 核对 timeoutMs 的语义：pi-ai 把它交给 Anthropic SDK 的 requestOptions.timeout，
 * SDK 只在等响应头时计时，拿到响应头后清掉定时器。这里用假上游实测三种情况。
 */

let upstream: FakeUpstream
let registry: ModelRegistry

before(async () => {
  upstream = await startFakeUpstream(async ({ request, res }) => {
    const body = request.body
    const model = typeof body.model === 'string' ? body.model : ''
    if (model === 'slow-headers') {
      await sleep(400)
      await replyWithText(res, { model, text: '迟到的回答', parts: 1 })
      return
    }
    if (model === 'stalled-after-headers') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.flushHeaders()
      startMessage(res, model)
      writeEvent(res, 'content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      })
      await sleep(400)
      writeEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: '后面的内容' },
      })
      writeEvent(res, 'content_block_stop', { type: 'content_block_stop', index: 0 })
      writeEvent(res, 'message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 4 },
      })
      writeEvent(res, 'message_stop', { type: 'message_stop' })
      res.end()
      return
    }
    // 慢速但持续有增量：每 30 毫秒一段，总共 450 毫秒，超过下面设置的 timeoutMs
    await replyWithText(res, {
      model,
      text: '一二三四五六七八九十一二三四五',
      parts: 15,
      delayMs: 30,
    })
  })

  const config: Config = {
    path: '/tmp/timeout.yaml',
    listen: { host: '127.0.0.1', port: 0 },
    dataDir: '/tmp',
    staticDir: null,
    auth: null,
    providers: [
      {
        id: 'fake',
        name: 'Fake',
        api: 'anthropic-messages',
        baseUrl: upstream.url,
        apiKey: 'test-key',
        models: [
          { id: 'long-stream', maxTokens: 100 },
          { id: 'slow-headers' },
          { id: 'stalled-after-headers' },
        ],
      },
    ],
    search: null,
    fetch: { provider: 'deepseek' },
    sandbox: { image: 'chatbot-sandbox:local', pidsLimit: 1024, idleMs: 1_800_000 },
    limits: {},
  }
  registry = await createModelRegistry(config)
})

after(async () => {
  await upstream.close()
})

const consume = async (
  modelId: string,
  timeoutMs: number
): Promise<{ final: AssistantMessage; text: string }> => {
  const model = registry.getModel('fake', modelId) as Model<Api>
  assert.ok(model)
  const stream = registry.models.streamSimple(
    model,
    { messages: [{ role: 'user', content: '你好', timestamp: 1 }] },
    { timeoutMs, maxRetries: 0, sessionId: 'timeout-test' }
  )
  let text = ''
  for await (const event of stream) {
    if (event.type === 'text_delta') {
      text += event.delta
    }
  }
  return { final: await stream.result(), text }
}

test('持续有增量的长回答不会被 timeoutMs 掐断', async (t) => {
  const started = Date.now()
  const { final, text } = await consume('long-stream', 150)
  const elapsed = Date.now() - started
  t.diagnostic(`timeoutMs=150，流持续 ${elapsed}ms，stopReason=${final.stopReason}`)
  assert.equal(final.stopReason, 'stop')
  assert.equal(text, '一二三四五六七八九十一二三四五')
  assert.ok(elapsed > 400, `流应该比 timeoutMs 长，实际 ${elapsed}ms`)
})

test('响应头迟迟不来时 timeoutMs 会中断请求', async (t) => {
  const started = Date.now()
  const { final } = await consume('slow-headers', 150)
  const elapsed = Date.now() - started
  t.diagnostic(`timeoutMs=150，等响应头 ${elapsed}ms，stopReason=${final.stopReason}`)
  assert.equal(final.stopReason, 'error')
  assert.match(final.errorMessage ?? '', /timed? ?out|timeout|ETIMEDOUT|aborted/i)
})

test('拿到响应头后中途停顿超过 timeoutMs 也不会被掐断', async (t) => {
  const started = Date.now()
  const { final, text } = await consume('stalled-after-headers', 150)
  const elapsed = Date.now() - started
  t.diagnostic(
    `timeoutMs=150，响应头后停顿 400ms，总耗时 ${elapsed}ms，stopReason=${final.stopReason}`
  )
  assert.equal(final.stopReason, 'stop')
  assert.equal(text, '后面的内容')
})

test('不传 maxTokens 时请求里发的是模型自己的 maxTokens，思考显式关闭', () => {
  const request = upstream.requests.find((item) => item.body.model === 'long-stream')
  assert.ok(request)
  assert.equal(request.body.max_tokens, 100)
  assert.deepEqual(request.body.thinking, { type: 'disabled' })
  assert.equal(request.body.stream, true)
})
