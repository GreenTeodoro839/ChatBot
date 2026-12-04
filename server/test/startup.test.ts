import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { userDir } from '../src/storage/files.ts'
import { createUserStore } from '../src/users/store.ts'

/** 进程级：配置或用户数据有问题时后端报错退出，不开始监听。 */

const serverDir = path.resolve(import.meta.dirname, '..')

const runServer = (configPath: string): { status: number | null; output: string } => {
  const result = spawnSync(process.execPath, ['src/main.ts', '--config', configPath], {
    cwd: serverDir,
    encoding: 'utf8',
    timeout: 20_000,
  })
  return {
    status: result.status,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  }
}

test('配置里的供应商重名：node src/main.ts 非零退出，输出重名信息，不开始监听', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chatbot-startup-'))
  try {
    const configPath = path.join(dir, 'config.yaml')
    writeFileSync(
      configPath,
      `
listen: 127.0.0.1:0
dataDir: ./data
providers:
  - id: a
    name: Same
    api: anthropic-messages
    baseUrl: http://127.0.0.1:1
    models:
      - id: m1
  - id: b
    name: Same
    api: anthropic-messages
    baseUrl: http://127.0.0.1:1
    models:
      - id: m2
`
    )
    const { status, output } = runServer(configPath)
    assert.notEqual(status, null)
    assert.notEqual(status, 0)
    assert.match(output, /供应商名重复/)
    assert.match(output, /Same（providers\[0\]、providers\[1\]）/)
    assert.doesNotMatch(output, /listening/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('配置里还有 auth：非零退出，指名这一节，不回显口令', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chatbot-startup-auth-'))
  try {
    const configPath = path.join(dir, 'config.yaml')
    writeFileSync(
      configPath,
      `
listen: 127.0.0.1:0
dataDir: ./data
auth:
  password: startup-secret-123
providers: []
`
    )
    const { status, output } = runServer(configPath)
    assert.notEqual(status, null)
    assert.notEqual(status, 0)
    assert.match(output, /auth/)
    assert.match(output, /管理后台/)
    assert.doesNotMatch(output, /startup-secret-123/)
    assert.doesNotMatch(output, /listening/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('users.json 损坏：非零退出，指名文件，不改写它', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chatbot-startup-users-'))
  try {
    const configPath = path.join(dir, 'config.yaml')
    writeFileSync(
      configPath,
      `
listen: 127.0.0.1:0
dataDir: ./data
providers: []
`
    )
    const dataDir = path.join(dir, 'data')
    mkdirSync(dataDir, { recursive: true })
    const file = path.join(dataDir, 'users.json')
    writeFileSync(file, '{"version":2,"users":[]}')
    const { status, output } = runServer(configPath)
    assert.notEqual(status, null)
    assert.notEqual(status, 0)
    assert.match(output, /users\.json/)
    assert.match(output, /版本 2/)
    assert.equal(readFileSync(file, 'utf8'), '{"version":2,"users":[]}')
    assert.doesNotMatch(output, /listening/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('已有用户的 chat.db 损坏：非零退出，报错指名用户，不带口令和哈希', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chatbot-startup-db-'))
  try {
    const configPath = path.join(dir, 'config.yaml')
    writeFileSync(
      configPath,
      `
listen: 127.0.0.1:0
dataDir: ./data
providers: []
`
    )
    const dataDir = path.join(dir, 'data')
    const users = createUserStore({ dataDir })
    const added = await users.add({ name: '甲', password: 'db-secret-123' })
    assert.equal(added.ok, true)
    const id = users.list()[0]?.id
    assert.ok(id)
    mkdirSync(userDir(dataDir, id), { recursive: true })
    writeFileSync(path.join(userDir(dataDir, id), 'chat.db'), '不是 SQLite')
    const { status, output } = runServer(configPath)
    assert.notEqual(status, null)
    assert.notEqual(status, 0)
    assert.match(output, /甲/)
    assert.match(output, new RegExp(id))
    assert.match(output, /chat\.db/)
    assert.doesNotMatch(output, /db-secret-123/)
    assert.doesNotMatch(output, /listening/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
