import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import {
  ConfigError,
  ConfigMissingError,
  DEFAULT_CONFIG_PATH,
  loadConfig,
  resolveConfigPath,
} from '../src/config.ts'

const dir = mkdtempSync(path.join(tmpdir(), 'chatbot-config-'))

after(() => {
  rmSync(dir, { recursive: true, force: true })
})

const writeConfig = (text: string): string => {
  const file = path.join(dir, 'config.yaml')
  writeFileSync(file, text)
  return file
}

/** 在 providers[0]、search 或 fetch 下写几行密钥配置，其余配置从简。 */
const keyConfig = (section: 'providers' | 'search' | 'fetch', lines: string[]): string => {
  if (section === 'providers') {
    return `
listen: 127.0.0.1:8790
dataDir: ./data
providers:
  - id: deepseek
    api: anthropic-messages
    baseUrl: https://example.com
${lines.map((line) => `    ${line}`).join('\n')}
    models: []
`
  }
  return `
listen: 127.0.0.1:8790
dataDir: ./data
${section}:
${lines.map((line) => `  ${line}`).join('\n')}
providers: []
`
}

const baseConfig = `
listen: 127.0.0.1:8790
dataDir: ./data
staticDir: ../dist
auth:
  password: secret
providers:
  - id: deepseek
    name: DeepSeek
    api: anthropic-messages
    baseUrl: https://api.deepseek.com/anthropic
    apiKeyFile: ./api.key
    models:
      - id: deepseek-flash
`

test('读取配置并把相对路径解析到配置文件所在目录', async () => {
  writeFileSync(path.join(dir, 'api.key'), 'file-key\n')
  const config = await loadConfig(writeConfig(baseConfig))
  assert.deepEqual(config.listen, { host: '127.0.0.1', port: 8790 })
  assert.equal(config.dataDir, path.join(dir, 'data'))
  assert.equal(config.staticDir, path.join(dir, '../dist'))
  assert.equal(config.auth?.password, 'secret')
  assert.equal(config.providers.length, 1)
  assert.equal(config.providers[0].id, 'deepseek')
  assert.equal(config.providers[0].name, 'DeepSeek')
  assert.equal(config.providers[0].api, 'anthropic-messages')
  assert.equal(config.providers[0].apiKey, 'file-key')
  assert.deepEqual(config.providers[0].models, [{ id: 'deepseek-flash' }])
  assert.equal(statSync(config.dataDir).isDirectory(), true)
})

test('没有 auth、staticDir、limits 时给出默认值', async () => {
  const file = writeConfig(`
listen: 0.0.0.0:1234
dataDir: ./data2
providers: []
`)
  const config = await loadConfig(file)
  assert.equal(config.auth, null)
  assert.equal(config.staticDir, null)
  assert.equal(config.search, null)
  assert.deepEqual(config.fetch, { provider: 'deepseek' })
  assert.deepEqual(config.sandbox, {
    image: 'chatbot-sandbox:local',
    pidsLimit: 1024,
    idleMs: 1_800_000,
  })
  assert.deepEqual(config.limits, {})
  assert.deepEqual(config.listen, { host: '0.0.0.0', port: 1234 })
})

test('口令和供应商密钥可以从环境变量读取', async () => {
  const file = writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
auth:
  passwordEnv: CHATBOT_PASSWORD
providers:
  - id: deepseek
    api: anthropic-messages
    baseUrl: https://example.com
    apiKeyEnv: DEEPSEEK_API_KEY
    models: []
`)
  const config = await loadConfig(file, {
    CHATBOT_PASSWORD: 'env-secret',
    DEEPSEEK_API_KEY: 'env-key',
  })
  assert.equal(config.auth?.password, 'env-secret')
  assert.equal(config.providers[0].apiKey, 'env-key')
})

test('口令可以从文件读取，末尾换行会去掉', async () => {
  writeFileSync(path.join(dir, 'password.txt'), 'file-secret\n')
  const file = writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
auth:
  passwordFile: ./password.txt
providers: []
`)
  const config = await loadConfig(file)
  assert.equal(config.auth?.password, 'file-secret')
})

test('环境变量没有设置时供应商算作未配置', async () => {
  const file = writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
providers:
  - id: deepseek
    api: anthropic-messages
    baseUrl: https://example.com
    apiKeyEnv: MISSING_KEY
    models: []
`)
  const config = await loadConfig(file, {})
  assert.equal(config.providers[0].apiKey, undefined)
})

test('配置文件不存在时抛 ConfigMissingError', async () => {
  await assert.rejects(
    loadConfig(path.join(dir, 'missing.yaml')),
    (error: unknown) => error instanceof ConfigMissingError
  )
})

test('listen 格式不对时报错', async () => {
  const file = writeConfig(`
listen: 8790
dataDir: ./data
providers: []
`)
  await assert.rejects(loadConfig(file), (error: unknown) => {
    assert.ok(error instanceof ConfigError)
    assert.match(error.message, /listen/)
    return true
  })
})

test('maxTokens 类型不对时报出具体项', async () => {
  const file = writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
providers:
  - id: deepseek
    api: anthropic-messages
    baseUrl: https://example.com
    models:
      - id: deepseek-flash
        maxTokens: abc
`)
  await assert.rejects(loadConfig(file), (error: unknown) => {
    assert.ok(error instanceof ConfigError)
    assert.match(error.message, /providers\[0\]\.models\[0\]\.maxTokens/)
    return true
  })
})

test('auth 同时写多个来源时报错', async () => {
  const file = writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
auth:
  password: a
  passwordEnv: B
providers: []
`)
  await assert.rejects(loadConfig(file), /只能写一个/)
})

test('供应商、search、fetch 都可以直接写 apiKey，两侧空白会去掉', async () => {
  const provider = await loadConfig(
    writeConfig(keyConfig('providers', ['apiKey: "  direct-key  "']))
  )
  assert.equal(provider.providers[0].apiKey, 'direct-key')

  const search = await loadConfig(writeConfig(keyConfig('search', ['apiKey: "  search-key  "'])))
  assert.equal(search.search?.apiKey, 'search-key')

  // fetch 自己写了密钥就不需要 search 的密钥
  const fetch = await loadConfig(writeConfig(keyConfig('fetch', ['apiKey: fetch-key'])))
  assert.equal(fetch.search, null)
  assert.deepEqual(fetch.fetch, { provider: 'deepseek', apiKey: 'fetch-key' })
})

test('密钥的 apiKey、apiKeyFile、apiKeyEnv 只能写一个', async () => {
  writeFileSync(path.join(dir, 'api.key'), 'file-key\n')
  const pairs = [
    ['apiKey: direct', 'apiKeyFile: ./api.key'],
    ['apiKey: direct', 'apiKeyEnv: SOME_KEY'],
    ['apiKeyFile: ./api.key', 'apiKeyEnv: SOME_KEY'],
  ] as const
  for (const section of ['providers', 'search', 'fetch'] as const) {
    const label = section === 'providers' ? 'providers[0]' : section
    for (const pair of pairs) {
      const file = writeConfig(keyConfig(section, [...pair]))
      await assert.rejects(loadConfig(file), (error: unknown) => {
        assert.ok(error instanceof ConfigError)
        assert.equal(error.message, `配置项 ${label} 的 apiKey、apiKeyFile、apiKeyEnv 只能写一个`)
        return true
      })
    }
  }
})

test('apiKey 必须是非空字符串，数字、空串和纯空白都不行', async () => {
  for (const section of ['providers', 'search', 'fetch'] as const) {
    const label = section === 'providers' ? 'providers[0]' : section
    for (const value of ['123', '""', '"   "']) {
      const file = writeConfig(keyConfig(section, [`apiKey: ${value}`]))
      await assert.rejects(loadConfig(file), (error: unknown) => {
        assert.ok(error instanceof ConfigError)
        assert.equal(error.message, `配置项 ${label}.apiKey 必须是非空字符串`)
        return true
      })
    }
  }
})

test('密钥文件读不到时报错', async () => {
  const file = writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
providers:
  - id: deepseek
    api: anthropic-messages
    baseUrl: https://example.com
    apiKeyFile: ./missing.key
    models: []
`)
  await assert.rejects(loadConfig(file), /missing\.key/)
})

test('供应商和模型 id 不允许重复', async () => {
  const file = writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
providers:
  - id: deepseek
    api: anthropic-messages
    baseUrl: https://example.com
    models:
      - id: same
      - id: same
`)
  await assert.rejects(loadConfig(file), /重复/)
})

test('推理档位的键和值都要校验', async () => {
  const file = writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
providers:
  - id: deepseek
    api: anthropic-messages
    baseUrl: https://example.com
    models:
      - id: deepseek-flash
        thinkingLevelMap:
          ultra: high
`)
  await assert.rejects(loadConfig(file), /档位 ultra 不认识/)
})

test('limits 可以配置 idleMs，类型不对时报错', async () => {
  const ok = writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
limits:
  idleMs: 1234
  maxSteps: 8
providers: []
`)
  const config = await loadConfig(ok)
  assert.equal(config.limits.idleMs, 1234)
  assert.equal(config.limits.maxSteps, 8)

  const bad = writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
limits:
  idleMs: 0
providers: []
`)
  await assert.rejects(loadConfig(bad), /limits\.idleMs/)

  const badSteps = writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
limits:
  maxSteps: 0
providers: []
`)
  await assert.rejects(loadConfig(badSteps), /limits\.maxSteps/)
})

test('sandbox 一节缺省时用默认值，写了的项覆盖默认值', async () => {
  const defaults = await loadConfig(
    writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
providers: []
`)
  )
  assert.deepEqual(defaults.sandbox, {
    image: 'chatbot-sandbox:local',
    pidsLimit: 1024,
    idleMs: 1_800_000,
  })

  const custom = await loadConfig(
    writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
sandbox:
  image: my-sandbox:latest
  memoryMb: 2048
  cpus: 1.5
  pidsLimit: 256
  idleMs: 60000
providers: []
`)
  )
  assert.deepEqual(custom.sandbox, {
    image: 'my-sandbox:latest',
    memoryMb: 2048,
    cpus: 1.5,
    pidsLimit: 256,
    idleMs: 60000,
  })
})

test('sandbox 的数值项校验类型和范围', async () => {
  for (const [section, label] of [
    ['image: ""', /sandbox\.image/],
    ['memoryMb: 0', /sandbox\.memoryMb/],
    ['cpus: 0', /sandbox\.cpus/],
    ['cpus: abc', /sandbox\.cpus/],
    ['pidsLimit: -1', /sandbox\.pidsLimit/],
    ['idleMs: 1.5', /sandbox\.idleMs/],
  ] as const) {
    const file = writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
sandbox:
  ${section}
providers: []
`)
    await assert.rejects(loadConfig(file), label)
  }
})

test('search 从文件或环境变量读密钥，缺失时算作未配置', async () => {
  writeFileSync(path.join(dir, 'search.key'), 'search-file-key\n')
  const fromFile = await loadConfig(
    writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
search:
  apiKeyFile: ./search.key
providers: []
`)
  )
  assert.deepEqual(fromFile.search, {
    provider: 'deepseek',
    apiKey: 'search-file-key',
    anthropic: {
      baseUrl: 'https://api.deepseek.com/anthropic/v1',
      model: 'deepseek-v4-flash',
      maxUses: 1,
    },
  })

  const fromEnv = await loadConfig(
    writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
search:
  apiKeyEnv: SEARCH_KEY
providers: []
`),
    { SEARCH_KEY: 'env-search-key' }
  )
  assert.deepEqual(fromEnv.search, {
    provider: 'deepseek',
    apiKey: 'env-search-key',
    anthropic: {
      baseUrl: 'https://api.deepseek.com/anthropic/v1',
      model: 'deepseek-v4-flash',
      maxUses: 1,
    },
  })

  const missing = await loadConfig(
    writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
search:
  apiKeyEnv: MISSING_SEARCH_KEY
providers: []
`),
    {}
  )
  assert.deepEqual(missing.search, {
    provider: 'deepseek',
    apiKey: undefined,
    anthropic: {
      baseUrl: 'https://api.deepseek.com/anthropic/v1',
      model: 'deepseek-v4-flash',
      maxUses: 1,
    },
  })
})

test('search 的密钥文件读不到时报错', async () => {
  const missingFile = writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
search:
  apiKeyFile: ./no-such.key
providers: []
`)
  await assert.rejects(loadConfig(missingFile), /no-such\.key/)
})

test('provider 枚举和默认值：写错直接报错，anthropic 一节有默认值', async () => {
  writeFileSync(path.join(dir, 'search.key'), 'search-file-key\n')
  const config = await loadConfig(
    writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
search:
  provider: anthropic
  apiKeyFile: ./search.key
fetch:
  provider: local
providers: []
`)
  )
  assert.equal(config.search?.provider, 'anthropic')
  assert.deepEqual(config.search?.anthropic, {
    baseUrl: 'https://api.deepseek.com/anthropic/v1',
    model: 'deepseek-v4-flash',
    maxUses: 1,
  })
  assert.deepEqual(config.fetch, { provider: 'local', apiKey: undefined })

  const custom = await loadConfig(
    writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
search:
  provider: anthropic
  apiKeyFile: ./search.key
  anthropic:
    baseUrl: https://api.anthropic.com/v1
    model: claude-haiku-4-5
    maxUses: 3
fetch:
  provider: local
providers: []
`)
  )
  assert.deepEqual(custom.search?.anthropic, {
    baseUrl: 'https://api.anthropic.com/v1',
    model: 'claude-haiku-4-5',
    maxUses: 3,
  })

  for (const [section, label] of [
    ['search:\n  provider: bing\n  apiKeyFile: ./search.key', /search\.provider/],
    ['fetch:\n  provider: browser', /fetch\.provider/],
  ] as const) {
    const file = writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
${section}
providers: []
`)
    await assert.rejects(loadConfig(file), (error: unknown) => {
      assert.ok(error instanceof ConfigError)
      assert.match(error.message, label)
      return true
    })
  }

  const badMaxUses = writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
search:
  provider: anthropic
  apiKeyFile: ./search.key
  anthropic:
    maxUses: 0
providers: []
`)
  await assert.rejects(loadConfig(badMaxUses), /search\.anthropic\.maxUses/)
})

test('fetch 在 search 用 DeepSeek 密钥时沿用搜索密钥', async () => {
  writeFileSync(path.join(dir, 'search.key'), 'search-file-key\n')
  writeFileSync(path.join(dir, 'fetch.key'), 'fetch-file-key\n')

  const inherited = await loadConfig(
    writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
search:
  apiKeyFile: ./search.key
providers: []
`)
  )
  assert.deepEqual(inherited.fetch, { provider: 'deepseek', apiKey: 'search-file-key' })

  // anthropic 搜索用默认的 DeepSeek 兼容端点，密钥也是 DeepSeek 的
  const anthropicDefault = await loadConfig(
    writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
search:
  provider: anthropic
  apiKeyFile: ./search.key
providers: []
`)
  )
  assert.deepEqual(anthropicDefault.fetch, {
    provider: 'deepseek',
    apiKey: 'search-file-key',
  })

  // DeepSeek 的子域名也算
  const anthropicSubdomain = await loadConfig(
    writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
search:
  provider: anthropic
  apiKeyFile: ./search.key
  anthropic:
    baseUrl: https://gateway.deepseek.com/anthropic/v1
providers: []
`)
  )
  assert.deepEqual(anthropicSubdomain.fetch, {
    provider: 'deepseek',
    apiKey: 'search-file-key',
  })

  const own = await loadConfig(
    writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
search:
  apiKeyFile: ./search.key
fetch:
  apiKeyFile: ./fetch.key
providers: []
`)
  )
  assert.deepEqual(own.fetch, { provider: 'deepseek', apiKey: 'fetch-file-key' })

  // 官方 Anthropic 端点不能沿用 DeepSeek 的密钥，自己写了就用自己写的
  const officialWithOwnKey = await loadConfig(
    writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
search:
  provider: anthropic
  apiKeyFile: ./search.key
  anthropic:
    baseUrl: https://api.anthropic.com/v1
fetch:
  apiKeyFile: ./fetch.key
providers: []
`)
  )
  assert.deepEqual(officialWithOwnKey.fetch, { provider: 'deepseek', apiKey: 'fetch-file-key' })

  const localNeedsNoKey = await loadConfig(
    writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
search:
  provider: anthropic
  apiKeyFile: ./search.key
fetch:
  provider: local
providers: []
`)
  )
  assert.deepEqual(localNeedsNoKey.fetch, { provider: 'local', apiKey: undefined })
})

test('fetch 用 deepseek 又拿不到密钥时启动就报错', async () => {
  writeFileSync(path.join(dir, 'search.key'), 'search-file-key\n')
  for (const text of [
    // search 用官方 Anthropic 端点，fetch 没写密钥
    `search:
  provider: anthropic
  apiKeyFile: ./search.key
  anthropic:
    baseUrl: https://api.anthropic.com/v1`,
    // 显式选了 deepseek，但 search 没配
    `fetch:
  provider: deepseek`,
  ]) {
    const file = writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
${text}
providers: []
`)
    await assert.rejects(loadConfig(file), (error: unknown) => {
      assert.ok(error instanceof ConfigError)
      assert.match(error.message, /fetch\.provider 为 deepseek，但没有可用的密钥/)
      assert.match(error.message, /apiKey、apiKeyFile 或 apiKeyEnv/)
      return true
    })
  }

  // 没有 search 也没有 fetch：联网不可用，但配置照常能读
  const none = await loadConfig(
    writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
providers: []
`)
  )
  assert.equal(none.search, null)
  assert.equal(none.fetch.apiKey, undefined)
})

test('配置路径：命令行优先于环境变量，环境变量优先于默认值', () => {
  assert.equal(
    resolveConfigPath(['--config', './a.yaml'], { CHATBOT_CONFIG: './b.yaml' }),
    path.resolve('./a.yaml')
  )
  assert.equal(resolveConfigPath(['--config=./c.yaml'], {}), path.resolve('./c.yaml'))
  assert.equal(resolveConfigPath([], { CHATBOT_CONFIG: './b.yaml' }), path.resolve('./b.yaml'))
  assert.equal(resolveConfigPath([], {}), DEFAULT_CONFIG_PATH)
})

test('title 可选：不写时为 null，写了要求 model 是非空字符串', async () => {
  const absent = await loadConfig(
    writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
providers: []
`)
  )
  assert.equal(absent.title, null)

  const configured = await loadConfig(
    writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
title:
  model: deepseek-flash
providers: []
`)
  )
  assert.deepEqual(configured.title, { model: 'deepseek-flash' })

  for (const line of ['missing', 'model: ""', 'model: 1']) {
    const body = line === 'missing' ? 'title: {}' : `title:\n  ${line}`
    const file = writeConfig(`
listen: 127.0.0.1:8790
dataDir: ./data
${body}
providers: []
`)
    await assert.rejects(loadConfig(file), (error: unknown) => {
      assert.ok(error instanceof ConfigError)
      assert.match(error.message, /title\.model/)
      return true
    })
  }
})
