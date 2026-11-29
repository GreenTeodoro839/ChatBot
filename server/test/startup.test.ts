import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

/** 进程级：配置里有重名时后端报错退出，不开始监听。 */

const serverDir = path.resolve(import.meta.dirname, '..')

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
    const result = spawnSync(process.execPath, ['src/main.ts', '--config', configPath], {
      cwd: serverDir,
      encoding: 'utf8',
      timeout: 20_000,
    })
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
    assert.equal(result.error, undefined, `进程没有正常退出：${String(result.error)}`)
    assert.notEqual(result.status, null)
    assert.notEqual(result.status, 0)
    assert.match(output, /供应商名重复/)
    assert.match(output, /Same（providers\[0\]、providers\[1\]）/)
    assert.doesNotMatch(output, /listening/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
