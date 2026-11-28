import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { Api, AssistantMessage, Model } from '@earendil-works/pi-ai'
import { classifyChatError, errorStatus, sanitizeMessage } from '../src/chat/errors.ts'

const model: Model<Api> = {
  id: 'deepseek-flash',
  name: 'DeepSeek V4.1 Flash',
  api: 'anthropic-messages',
  provider: 'deepseek',
  baseUrl: 'https://api.deepseek.com/anthropic',
  reasoning: true,
  input: ['text'],
  cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
  contextWindow: 1000,
  maxTokens: 8192,
}

const failure = (errorMessage: string, usage = 100): AssistantMessage => ({
  role: 'assistant',
  content: [],
  api: 'anthropic-messages',
  provider: 'deepseek',
  model: 'deepseek-flash',
  usage: {
    input: usage,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: usage,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: 'error',
  errorMessage,
  timestamp: 1,
})

const kindOf = (message: AssistantMessage): string => classifyChatError(message, model).kind

test('各类状态码的归类', () => {
  assert.equal(kindOf(failure('401 {"type":"error"}')), 'provider_auth')
  assert.equal(kindOf(failure('403 forbidden')), 'provider_auth')
  assert.equal(kindOf(failure('429 slow down')), 'rate_limited')
  assert.equal(kindOf(failure('400 bad')), 'bad_request')
  assert.equal(kindOf(failure('422 invalid')), 'bad_request')
  assert.equal(kindOf(failure('408 timeout')), 'provider_error')
  assert.equal(kindOf(failure('500 boom')), 'provider_error')
  assert.equal(kindOf(failure('503 unavailable')), 'provider_error')
  assert.equal(kindOf(failure('404 model not found')), 'model_not_found')
  assert.equal(kindOf(failure('404 not found')), 'provider_error')
  assert.equal(kindOf(failure('402 payment required')), 'provider_error')
})

test('前置空白和状态码边界', () => {
  assert.equal(errorStatus(failure('  429 x')), 429)
  assert.equal(errorStatus(failure('4010 not a status')), undefined)
  assert.equal(kindOf(failure('  500 x')), 'provider_error')
})

test('没有状态码时按文字归类', () => {
  assert.equal(kindOf(failure('Provider is not configured: deepseek')), 'provider_unconfigured')
  assert.equal(kindOf(failure('Connection error.: getaddrinfo ENOTFOUND')), 'network')
  assert.equal(kindOf(failure('fetch failed')), 'network')
  assert.equal(kindOf(failure('Request timed out after 60000ms')), 'network')
  assert.equal(kindOf(failure('connect ECONNREFUSED 127.0.0.1:1')), 'network')
  assert.equal(kindOf(failure('socket hang up')), 'network')
  assert.equal(kindOf(failure('something unexpected')), 'internal')
})

test('上下文溢出优先于状态码', () => {
  const message = failure('prompt is too long: 213462 tokens > 200000 maximum')
  assert.equal(kindOf(message), 'context_overflow')
  // pi-ai 认为任何 413 都是请求体积超出上下文
  assert.equal(kindOf(failure('413 too large')), 'context_overflow')
})

test('密钥会被抹掉，消息截到 500 字以内', () => {
  assert.equal(sanitizeMessage('bad key sk-secret-123', ['sk-secret-123']), 'bad key ***')
  const long = sanitizeMessage(`500 ${'错'.repeat(600)}`, [])
  assert.equal([...long].length, 500)
  const message = failure('401 invalid key sk-secret-123')
  const classified = classifyChatError(message, model, ['sk-secret-123'])
  assert.equal(classified.kind, 'provider_auth')
  assert.equal(classified.message, '401 invalid key ***')
})

test('没有 errorMessage 时给出兜底文案', () => {
  const message = { ...failure(''), errorMessage: undefined }
  assert.equal(classifyChatError(message, model).message, '模型调用失败')
})
