import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { Api, Model, ProviderStreams } from '@earendil-works/pi-ai'
import { ConfigError, type Config, type ProviderConfig } from '../src/config.ts'
import { completeModel, sortThinkingLevels } from '../src/providers/defaults.ts'
import { createModelRegistry } from '../src/providers/registry.ts'

const fakeApi = {} as unknown as ProviderStreams
const loadApi = async (): Promise<ProviderStreams> => fakeApi

const provider = (overrides: Partial<ProviderConfig> = {}): ProviderConfig => ({
  id: 'deepseek',
  name: 'DeepSeek',
  api: 'anthropic-messages',
  baseUrl: 'https://api.deepseek.com/anthropic',
  models: [],
  ...overrides,
})

const config = (
  providers: ProviderConfig[],
  maxTokens?: number,
  search: Config['search'] = null,
  fetch: Config['fetch'] = { provider: 'deepseek' }
): Config => ({
  path: '/tmp/config.yaml',
  listen: { host: '127.0.0.1', port: 8790 },
  dataDir: '/tmp',
  staticDir: null,
  auth: null,
  providers,
  search,
  fetch,
  sandbox: { image: 'chatbot-sandbox:local', pidsLimit: 1024, idleMs: 1_800_000 },
  limits: maxTokens === undefined ? {} : { maxTokens },
})

const deepseekFlash: Model<Api> = {
  id: 'deepseek-flash',
  name: 'DeepSeek V4.1 Flash',
  api: 'openai-completions',
  provider: 'deepseek',
  baseUrl: 'https://api.deepseek.com',
  reasoning: true,
  thinkingLevelMap: { minimal: null, low: 'low', medium: null, high: 'high', max: 'max' },
  input: ['text', 'image'],
  cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 384_000,
}

test('配置里的 api、baseUrl、provider 覆盖内置目录', () => {
  const model = completeModel(provider(), { id: 'deepseek-flash' }, () => deepseekFlash)
  assert.equal(model.api, 'anthropic-messages')
  assert.equal(model.baseUrl, 'https://api.deepseek.com/anthropic')
  assert.equal(model.provider, 'deepseek')
})

test('可选字段缺省时抄内置目录里的数值', () => {
  const model = completeModel(
    provider({ id: 'deepseek' }),
    { id: 'deepseek-flash' },
    () => deepseekFlash
  )
  assert.equal(model.name, 'DeepSeek V4.1 Flash')
  assert.equal(model.reasoning, true)
  assert.deepEqual(model.input, ['text', 'image'])
  assert.deepEqual(model.cost, { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 })
  assert.equal(model.contextWindow, 1_000_000)
  assert.equal(model.maxTokens, 384_000)
  assert.deepEqual(model.thinkingLevelMap, deepseekFlash.thinkingLevelMap)
})

test('抄不到的字段用保守默认值', () => {
  const model = completeModel(provider({ id: 'gateway' }), { id: 'unknown' }, () => undefined)
  assert.equal(model.name, 'unknown')
  assert.equal(model.reasoning, true)
  assert.deepEqual(model.input, ['text'])
  assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
  assert.equal(model.contextWindow, 128_000)
  assert.equal(model.maxTokens, 8192)
  assert.equal(model.thinkingLevelMap, undefined)
  assert.equal(model.compat, undefined)
})

test('配置里的字段优先于内置目录', () => {
  const model = completeModel(
    provider(),
    {
      id: 'deepseek-flash',
      name: '自定义名字',
      reasoning: false,
      input: ['text'],
      contextWindow: 1000,
      maxTokens: 100,
      cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
      thinkingLevelMap: { low: 'low' },
    },
    () => deepseekFlash
  )
  assert.equal(model.name, '自定义名字')
  assert.equal(model.reasoning, false)
  assert.deepEqual(model.input, ['text'])
  assert.equal(model.contextWindow, 1000)
  assert.equal(model.maxTokens, 100)
  assert.deepEqual(model.cost, { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 })
  assert.deepEqual(model.thinkingLevelMap, { low: 'low' })
})

test('供应商的 compat 是默认值，模型自己的覆盖同名项', () => {
  const model = completeModel(
    provider({ compat: { supportsStore: false, maxTokensField: 'max_tokens' } }),
    { id: 'deepseek-flash', compat: { supportsStore: true, thinkingFormat: 'deepseek' } },
    () => undefined
  )
  assert.deepEqual(model.compat, {
    supportsStore: true,
    maxTokensField: 'max_tokens',
    thinkingFormat: 'deepseek',
  })
})

test('levels 去掉 off，按 high、medium、low、其余的顺序排', () => {
  assert.deepEqual(
    sortThinkingLevels(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
    ['high', 'medium', 'low', 'minimal', 'xhigh', 'max']
  )
  assert.deepEqual(sortThinkingLevels(['off', 'low', 'high', 'max']), ['high', 'low', 'max'])
  assert.deepEqual(sortThinkingLevels(['off']), [])
  assert.deepEqual(sortThinkingLevels([]), [])
  assert.deepEqual(sortThinkingLevels(['high', 'high']), ['high'])
})

test('/api/models 的档位、canDisable 和 available', async () => {
  const registry = await createModelRegistry(
    config([
      provider({
        apiKey: 'key',
        models: [
          { id: 'deepseek-flash' },
          {
            id: 'no-off',
            thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: 'high' },
          },
          { id: 'plain', reasoning: false },
        ],
      }),
      provider({ id: 'gateway', name: 'Gateway', apiKey: undefined, models: [{ id: 'unknown' }] }),
    ]),
    {
      loadApi,
      lookupBuiltin: (providerId, modelId) =>
        providerId === 'deepseek' && modelId === 'deepseek-flash' ? deepseekFlash : undefined,
    }
  )
  const response = await registry.modelsResponse()
  assert.equal(response.providers.length, 2)
  const [deepseek, gateway] = response.providers
  assert.deepEqual(deepseek.models[0], {
    name: 'DeepSeek V4.1 Flash',
    levels: ['high', 'low', 'max'],
    canDisable: true,
    available: true,
  })
  assert.deepEqual(deepseek.models[1].levels, ['high'])
  assert.equal(deepseek.models[1].canDisable, false)
  assert.equal(deepseek.models[1].available, true)
  assert.deepEqual(deepseek.models[2].levels, [])
  assert.equal(deepseek.models[2].canDisable, true)
  assert.equal(gateway.models[0].available, false)
  assert.deepEqual(response.web, { available: false })
  assert.equal('sandbox' in response, false)
  assert.deepEqual(response.speech, { available: false })
})

test('配了搜索密钥时 web.available 为 true，搜索和读网页的密钥都进抹除名单', async () => {
  const registry = await createModelRegistry(
    config(
      [provider({ models: [{ id: 'deepseek-flash' }] })],
      undefined,
      {
        provider: 'deepseek',
        apiKey: 'search-key',
        anthropic: {
          baseUrl: 'https://api.deepseek.com/anthropic/v1',
          model: 'deepseek-v4-flash',
          maxUses: 1,
        },
      },
      { provider: 'deepseek', apiKey: 'fetch-key' }
    ),
    { loadApi, lookupBuiltin: () => deepseekFlash }
  )
  const response = await registry.modelsResponse()
  assert.deepEqual(response.web, { available: true })
  assert.ok(registry.apiKeys.includes('search-key'))
  assert.ok(registry.apiKeys.includes('fetch-key'))
})

test('注册表按供应商名和模型名找到模型', async () => {
  const registry = await createModelRegistry(
    config([provider({ models: [{ id: 'deepseek-flash' }] })]),
    { loadApi, lookupBuiltin: () => deepseekFlash }
  )
  assert.equal(registry.getModel('DeepSeek', 'DeepSeek V4.1 Flash')?.id, 'deepseek-flash')
  assert.equal(registry.getModel('DeepSeek', 'nope'), undefined)
  assert.equal(registry.getModel('Nope', 'DeepSeek V4.1 Flash'), undefined)
  assert.equal(registry.getProvider('deepseek')?.name, 'DeepSeek')
})

test('不认识的 api 报配置错误', async () => {
  await assert.rejects(
    createModelRegistry(config([provider({ api: 'not-an-api', models: [{ id: 'x' }] })]), {
      loadApi,
      lookupBuiltin: () => undefined,
    }),
    /api 不认识/
  )
})

/** 重名检查要在加载协议适配器之前失败。 */
const expectDuplicate = async (
  providers: ProviderConfig[],
  pattern: RegExp,
  lookupBuiltin: (providerId: string, modelId: string) => Model<Api> | undefined = () => undefined,
  absent?: RegExp
): Promise<void> => {
  let loaded = 0
  await assert.rejects(
    createModelRegistry(config(providers), {
      loadApi: async () => {
        loaded += 1
        return fakeApi
      },
      lookupBuiltin,
    }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError)
      assert.match(error.message, pattern)
      if (absent !== undefined) {
        assert.doesNotMatch(error.message, absent)
      }
      return true
    }
  )
  assert.equal(loaded, 0)
}

test('两个供应商显式写了同一个 name：报配置错误', async () => {
  await expectDuplicate(
    [
      provider({ id: 'a', name: 'Same', models: [{ id: 'm1' }] }),
      provider({ id: 'b', name: 'Same', models: [{ id: 'm2' }] }),
    ],
    /供应商名重复：Same（providers\[0\]、providers\[1\]）/,
    undefined,
    /模型名/
  )
})

test('一个供应商写 name，另一个不写、用 id 补出来撞上：报配置错误', async () => {
  await expectDuplicate(
    [
      provider({ id: 'a', name: 'shared', models: [{ id: 'm1' }] }),
      provider({ id: 'shared', name: '', models: [{ id: 'm2' }] }),
    ],
    /供应商名重复：shared（providers\[0\]、providers\[1\]）/,
    undefined,
    /模型名/
  )
})

test('同一个供应商里两个模型同名：报配置错误', async () => {
  await expectDuplicate(
    [
      provider({
        models: [
          { id: 'm1', name: 'Same' },
          { id: 'm2', name: 'Same' },
        ],
      }),
    ],
    /模型名重复：Same（providers\[0\]\.models\[0\]、providers\[0\]\.models\[1\]）/
  )
})

test('一个模型写 name，另一个不写、名字从 id 补出来撞上：报配置错误', async () => {
  await expectDuplicate(
    [
      provider({
        models: [{ id: 'm1', name: 'Same' }, { id: 'Same' }],
      }),
    ],
    /模型名重复：Same（providers\[0\]\.models\[0\]、providers\[0\]\.models\[1\]）/
  )
})

test('两个供应商之间模型同名是合法的，按供应商名分别找到', async () => {
  const registry = await createModelRegistry(
    config([
      provider({ id: 'a', name: 'Alpha', models: [{ id: 'm1', name: 'Same' }] }),
      provider({ id: 'b', name: 'Beta', models: [{ id: 'm2', name: 'Same' }] }),
    ]),
    { loadApi, lookupBuiltin: () => undefined }
  )
  assert.equal(registry.getModel('Alpha', 'Same')?.id, 'm1')
  assert.equal(registry.getModel('Beta', 'Same')?.id, 'm2')
  assert.equal(registry.getModel('Alpha', 'm2'), undefined)

  const response = await registry.modelsResponse()
  assert.deepEqual(
    response.providers.map((item) => ({
      name: item.name,
      models: item.models.map((model) => model.name),
    })),
    [
      { name: 'Alpha', models: ['Same'] },
      { name: 'Beta', models: ['Same'] },
    ]
  )
})

test('同一个供应商里套用内置目录的缺省名字之后才撞名：报配置错误', async () => {
  // 同一个供应商里两个不同的配置 id 都从内置目录抄到同一个名字
  await expectDuplicate(
    [provider({ id: 'deepseek', models: [{ id: 'deepseek-flash' }, { id: 'alias' }] })],
    /模型名重复：DeepSeek V4\.1 Flash（providers\[0\]\.models\[0\]、providers\[0\]\.models\[1\]）/,
    (providerId, modelId) =>
      providerId === 'deepseek' && (modelId === 'deepseek-flash' || modelId === 'alias')
        ? deepseekFlash
        : undefined
  )
})
