import { strict as assert } from 'node:assert'
import { chmod, mkdir, readFile, symlink, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { existsSync } from 'node:fs'
import {
  buildKillArgs,
  buildRunArgs,
  buildShellArgs,
  buildToolsArgs,
  containerName,
  createOutputCapture,
} from '../src/sandbox/docker.ts'
import { createSandboxManager } from '../src/sandbox/manager.ts'
import { isSessionId, SandboxError } from '../src/sandbox/types.ts'
import type { SandboxOptions } from '../src/sandbox/types.ts'
import {
  findPython,
  makeWorkspace,
  removeWorkspace,
  runTools,
  toolsScript,
} from './sandbox-test-helpers.ts'

/** 不碰 Docker 的单元测试：参数拼装、会话 id、输出截断、tools.py 本身的行为。 */

const options = (overrides: Partial<SandboxOptions> = {}): SandboxOptions => ({
  image: 'chatbot-sandbox:local',
  userDir: '/data/users/u1',
  containerPrefix: 'chatbot-sb-',
  uid: 1000,
  gid: 1000,
  network: 'chatbot-sandbox-net',
  label: 'chatbot.sandbox=1',
  pidsLimit: 1024,
  idleMs: 1_000,
  maxOutputBytes: 64 * 1024,
  ...overrides,
})

test('docker 参数：docker run 的拼装', () => {
  const args = buildRunArgs('abc', options())
  assert.deepEqual(args, [
    'run',
    '-d',
    '--init',
    '--name',
    'chatbot-sb-abc',
    '--label',
    'chatbot.sandbox=1',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--pids-limit',
    '1024',
    '--network',
    'chatbot-sandbox-net',
    '--env',
    'HOME=/tmp/home',
    '--env',
    'LANG=C.UTF-8',
    '--env',
    'PYTHONUNBUFFERED=1',
    '--env',
    'MPLBACKEND=Agg',
    '--workdir',
    '/workspace',
    '--mount',
    'type=bind,src=/data/users/u1/workspaces/abc/files,dst=/workspace',
    '--mount',
    'type=bind,src=/data/users/u1/workspaces/abc/uploads,dst=/workspace/uploads,readonly',
    '--log-driver',
    'none',
    'chatbot-sandbox:local',
    'sleep',
    'infinity',
  ])
})

test('docker 参数：内存和 CPU 只在配置时加', () => {
  const args = buildRunArgs('abc', options({ memoryMb: 256, cpus: 0.5 }))
  const memory = args.indexOf('--memory')
  assert.equal(args[memory + 1], '256m')
  const cpus = args.indexOf('--cpus')
  assert.equal(args[cpus + 1], '0.5')
  assert.ok(memory < args.indexOf('chatbot-sandbox:local'))
  assert.ok(cpus < args.indexOf('chatbot-sandbox:local'))
  assert.equal(buildRunArgs('abc', options()).includes('--memory'), false)
})

test('docker 参数：配置 hostUserDir 时 bind mount 用宿主机路径', () => {
  const args = buildRunArgs(
    'abc',
    options({ userDir: '/data/users/u1', hostUserDir: '/host/data/users/u1' })
  )
  assert.equal(
    args.includes('type=bind,src=/host/data/users/u1/workspaces/abc/files,dst=/workspace'),
    true
  )
  assert.equal(
    args.includes(
      'type=bind,src=/host/data/users/u1/workspaces/abc/uploads,dst=/workspace/uploads,readonly'
    ),
    true
  )
  assert.equal(
    args.some((arg) => arg.startsWith('type=bind,src=/data/users/u1/')),
    false
  )
})

test('docker 参数：docker exec、tools.py 和 kill', () => {
  assert.equal(containerName('chatbot-sb-', 's-1'), 'chatbot-sb-s-1')
  assert.equal(containerName('chatbot-sb-u_7f3a9c21-', 's-1'), 'chatbot-sb-u_7f3a9c21-s-1')
  assert.deepEqual(buildShellArgs('chatbot-sb-abc', 1000, 1001), [
    'exec',
    '-i',
    '--user',
    '1000:1001',
    '--workdir',
    '/workspace',
    'chatbot-sb-abc',
    '/bin/bash',
    '--noprofile',
    '--norc',
    '-s',
  ])
  assert.deepEqual(buildToolsArgs('chatbot-sb-abc', 1000, 1001, ['cat', '--path=-x']), [
    'exec',
    '-i',
    '--user',
    '1000:1001',
    '--workdir',
    '/workspace',
    'chatbot-sb-abc',
    '/opt/chatbot/tools.py',
    'cat',
    '--path=-x',
  ])
  assert.deepEqual(buildKillArgs('chatbot-sb-abc', 1000, 1001), [
    'exec',
    '--user',
    '1000:1001',
    'chatbot-sb-abc',
    '/usr/bin/kill',
    '-KILL',
    '--',
    '-1',
  ])
})

test('会话 id 的规则和校验', async () => {
  assert.equal(isSessionId('a'), true)
  assert.equal(isSessionId('Abc-1_2.3'), true)
  assert.equal(isSessionId('a'.repeat(128)), true)
  assert.equal(isSessionId('a'.repeat(129)), false)
  assert.equal(isSessionId('-a'), false)
  assert.equal(isSessionId('.a'), false)
  assert.equal(isSessionId('a/b'), false)
  assert.equal(isSessionId(''), false)
  assert.equal(isSessionId('会话'), false)

  const manager = createSandboxManager(options({ userDir: '/nonexistent' }))
  const calls = [
    () => manager.ensure('bad/id'),
    () => manager.exec('bad/id', 'true', { timeoutMs: 100 }),
    () => manager.readFile('bad/id', 'x'),
    () => manager.writeFile('bad/id', 'x', 'y'),
    () => manager.list('bad/id'),
    () => manager.openFile('bad/id', 'x'),
    () => manager.stop('bad/id'),
    () => manager.remove('bad/id'),
    () => manager.kill('bad/id'),
  ]
  for (const call of calls) {
    await assert.rejects(call(), (error: unknown) => {
      assert.ok(error instanceof SandboxError)
      assert.equal(error.code, 'invalid_session')
      return true
    })
  }
  manager.dispose()
})

test('SandboxManager.configure 更新当前参数，下次启动容器时生效', () => {
  const manager = createSandboxManager(options({ memoryMb: 256, cpus: 1 }))
  assert.deepEqual(manager.currentOptions(), {
    image: 'chatbot-sandbox:local',
    memoryMb: 256,
    cpus: 1,
    pidsLimit: 1024,
    idleMs: 1_000,
  })
  manager.configure({
    image: 'new-image:latest',
    memoryMb: 512,
    cpus: 2,
    pidsLimit: 64,
    idleMs: 2_000,
  })
  assert.deepEqual(manager.currentOptions(), {
    image: 'new-image:latest',
    memoryMb: 512,
    cpus: 2,
    pidsLimit: 64,
    idleMs: 2_000,
  })
  // 不写内存和 CPU 时回到不限
  manager.configure({ image: 'new-image:latest', pidsLimit: 64, idleMs: 2_000 })
  assert.deepEqual(manager.currentOptions(), {
    image: 'new-image:latest',
    pidsLimit: 64,
    idleMs: 2_000,
  })
  manager.dispose()
})

test('输出截断：没超上限时原样返回', () => {
  const capture = createOutputCapture(100)
  capture.push('中文abc')
  capture.push('def')
  const result = capture.result()
  assert.equal(result.output, '中文abcdef')
  assert.equal(result.outputBytes, Buffer.byteLength('中文abcdef'))
})

test('输出截断：保留开头和结尾，中间给出省略的字节数', () => {
  const capture = createOutputCapture(100)
  capture.push('A'.repeat(300))
  const result = capture.result()
  assert.equal(result.outputBytes, 300)
  const match = /^A+\n\[省略 (\d+) 字节\]\nA+$/.exec(result.output)
  assert.ok(match, result.output)
  const omitted = Number(match[1])
  assert.equal(omitted, 300 - 50 - 50)
  assert.equal(result.output.length, 50 + `\n[省略 ${omitted} 字节]\n`.length + 50)
})

test('输出截断：多字节字符不会被劈开', () => {
  const capture = createOutputCapture(10)
  capture.push('中文中文中文中文')
  const result = capture.result()
  assert.equal(result.outputBytes, 24)
  assert.equal(result.output.includes('�'), false)
  // 头 5 字节只放得下一个 3 字节的字，尾同理。
  assert.ok(result.output.startsWith('中\n['))
  assert.ok(result.output.endsWith(']\n文'))
  assert.match(result.output, /\[省略 18 字节\]/)
})

test('输出截断：跨块的 emoji 和汉字按整字符切', () => {
  const capture = createOutputCapture(4)
  capture.push('😀') // 4 字节
  capture.push('中文')
  const result = capture.result()
  assert.equal(result.output.includes('�'), false)
  // 头 2 字节放不下 emoji，尾 2 字节也放不下，只剩标记。
  assert.equal(result.outputBytes, 10)
  assert.match(result.output, /\[省略 10 字节\]/)
})

test('输出截断：256 MiB 的输出在 1 秒内收完', () => {
  const chunk = 'a'.repeat(64 * 1024)
  const total = 256 * 1024 * 1024
  const capture = createOutputCapture(65536)
  const started = performance.now()
  for (let pushed = 0; pushed < total; pushed += chunk.length) {
    capture.push(chunk)
  }
  const elapsed = performance.now() - started
  const result = capture.result()
  assert.equal(result.outputBytes, total)
  const half = 'a'.repeat(32 * 1024)
  const omitted = total - 64 * 1024
  assert.equal(result.output, `${half}\n[省略 ${omitted} 字节]\n${half}`)
  assert.ok(elapsed < 1000, `收了 ${Math.round(elapsed)}ms`)
})

test('输出回调：按顺序、合计不超过上限', () => {
  const chunks: string[] = []
  const capture = createOutputCapture(100, (chunk) => chunks.push(chunk))
  capture.push('甲'.repeat(40)) // 120 字节
  capture.push('乙'.repeat(40))
  capture.push('丙'.repeat(40))
  const delivered = chunks.join('')
  assert.equal(Buffer.byteLength(delivered), 99) // 100 字节内放得下 33 个汉字
  assert.equal(delivered, '甲'.repeat(33))
  assert.equal(delivered.includes('�'), false)
  const result = capture.result()
  assert.equal(result.outputBytes, 360)
})

test('输出回调：只调一次也遵守上限', () => {
  const chunks: string[] = []
  const capture = createOutputCapture(8, (chunk) => chunks.push(chunk))
  capture.push('中'.repeat(10))
  assert.deepEqual(chunks, ['中中'])
})

// tools.py 的测试：在宿主机上用临时目录当工作区。
const python = findPython()
const skipPython = python === null ? '找不到 python3，跳过 tools.py 测试' : false
let root = ''

before(async () => {
  if (python !== null) {
    root = await makeWorkspace()
  }
})

after(async () => {
  if (root !== '') {
    await removeWorkspace(root)
  }
})

const toolPath = (relative: string): string => path.join(root, relative)

test('tools.py 存在且带 python3 shebang', { skip: skipPython }, async () => {
  assert.equal(existsSync(toolsScript), true)
  const first = (await readFile(toolsScript, 'utf8')).split('\n')[0]
  assert.equal(first, '#!/usr/bin/env python3')
})

test('tools.py cat：原样输出字节', { skip: skipPython }, async () => {
  assert.ok(python !== null)
  const binary = Buffer.from([0x00, 0xff, 0xe4, 0xb8, 0xad, 0x0a])
  await writeFile(toolPath('binary.bin'), binary)
  const result = await runTools(python, root, ['cat', '--path=binary.bin'])
  assert.equal(result.code, 0)
  assert.deepEqual(result.stdout, binary)
})

test('tools.py read：按行取，offset 从 1 开始', { skip: skipPython }, async () => {
  assert.ok(python !== null)
  await writeFile(toolPath('lines.txt'), '一\n二\n三\n四\n五\n')
  const all = await runTools(python, root, ['read', '--path=lines.txt'])
  assert.equal(all.code, 0)
  assert.equal(all.stdout.toString('utf8'), '一\n二\n三\n四\n五\n')

  const middle = await runTools(python, root, [
    'read',
    '--path=lines.txt',
    '--offset=2',
    '--limit=2',
  ])
  assert.equal(middle.stdout.toString('utf8'), '二\n三\n')

  const past = await runTools(python, root, [
    'read',
    '--path=lines.txt',
    '--offset=99',
    '--limit=2',
  ])
  assert.equal(past.code, 0)
  assert.equal(past.stdout.length, 0)

  const bad = await runTools(python, root, ['read', '--path=lines.txt', '--offset=0'])
  assert.equal(bad.code, 2)
})

test('tools.py read：一次最多 1 MiB', { skip: skipPython }, async () => {
  assert.ok(python !== null)
  const line = `${'x'.repeat(1023)}\n`
  await writeFile(toolPath('big.txt'), line.repeat(1500))
  const result = await runTools(python, root, ['read', '--path=big.txt'])
  assert.equal(result.code, 0)
  assert.equal(result.stdout.length, 1024 * 1024)
})

test('tools.py write：从 stdin 写，父目录自动创建', { skip: skipPython }, async () => {
  assert.ok(python !== null)
  const payload = '新内容\n第二行\n'
  const result = await runTools(python, root, ['write', '--path=deep/er/file.txt'], payload)
  assert.equal(result.code, 0)
  assert.equal(result.stdout.length, 0)
  assert.equal(await readFile(toolPath('deep/er/file.txt'), 'utf8'), payload)

  const overwrite = await runTools(python, root, ['write', '--path=deep/er/file.txt'], 'short')
  assert.equal(overwrite.code, 0)
  assert.equal(await readFile(toolPath('deep/er/file.txt'), 'utf8'), 'short')
})

test('tools.py write：路径以 - 开头也能用', { skip: skipPython }, async () => {
  assert.ok(python !== null)
  const written = await runTools(python, root, ['write', '--path=-dash.txt'], 'dash')
  assert.equal(written.code, 0)
  const cat = await runTools(python, root, ['cat', '--path=-dash.txt'])
  assert.equal(cat.stdout.toString('utf8'), 'dash')
  const listed = await runTools(python, root, ['list', '--path=-dash.txt'])
  assert.deepEqual(
    JSON.parse(listed.stdout.toString('utf8')).map((entry: { path: string }) => entry.path),
    ['-dash.txt']
  )
})

test('tools.py list：depth 的层数', { skip: skipPython }, async () => {
  assert.ok(python !== null)
  const nested = await makeWorkspace()
  try {
    await mkdir(path.join(nested, 'a/b/c/d'), { recursive: true })
    for (const file of [
      'root.txt',
      'a/one.txt',
      'a/b/two.txt',
      'a/b/c/three.txt',
      'a/b/c/d/four.txt',
    ]) {
      await writeFile(path.join(nested, file), 'x')
    }
    const paths = async (args: string[]): Promise<string[]> => {
      const result = await runTools(python, nested, ['list', ...args])
      assert.equal(result.code, 0, result.stderr)
      return JSON.parse(result.stdout.toString('utf8')).map((entry: { path: string }) => entry.path)
    }
    assert.deepEqual(await paths(['--depth=0']), ['root.txt'])
    assert.deepEqual(await paths(['--depth=1']), ['a/one.txt', 'root.txt'])
    assert.deepEqual(await paths([]), ['a/b/c/three.txt', 'a/b/two.txt', 'a/one.txt', 'root.txt'])
    assert.deepEqual(await paths(['--depth=3']), await paths([]))
    assert.equal((await paths(['--depth=4'])).includes('a/b/c/d/four.txt'), true)
    assert.deepEqual(await paths(['--path=a', '--depth=1']), ['a/b/two.txt', 'a/one.txt'])
  } finally {
    await removeWorkspace(nested)
  }
})

test('tools.py list：since 不限层数，也不列 uploads', { skip: skipPython }, async () => {
  assert.ok(python !== null)
  const workspace = await makeWorkspace()
  try {
    await mkdir(path.join(workspace, 'a/b/c'), { recursive: true })
    const old = path.join(workspace, 'a/b/c/old.txt')
    const fresh = path.join(workspace, 'a/b/c/fresh.txt')
    const upload = path.join(workspace, 'uploads/new.txt')
    await writeFile(old, 'old')
    await writeFile(fresh, 'new')
    await writeFile(upload, 'upload')
    await utimes(old, new Date(1_700_000_000_000), new Date(1_700_000_000_000))
    await utimes(fresh, new Date(1_700_000_005_000), new Date(1_700_000_005_000))
    await utimes(upload, new Date(1_700_000_005_000), new Date(1_700_000_005_000))

    const since = await runTools(python, workspace, ['list', '--since=1700000002000'])
    assert.equal(since.code, 0, since.stderr)
    const entries = JSON.parse(since.stdout.toString('utf8')) as { path: string; mtime: number }[]
    assert.deepEqual(
      entries.map((entry) => entry.path),
      ['a/b/c/fresh.txt']
    )
    assert.equal(entries[0]?.mtime, 1_700_000_005_000)

    const everything = await runTools(python, workspace, ['list', '--since=0'])
    assert.deepEqual(
      JSON.parse(everything.stdout.toString('utf8')).map((entry: { path: string }) => entry.path),
      ['a/b/c/fresh.txt', 'a/b/c/old.txt']
    )

    const withoutSince = await runTools(python, workspace, ['list'])
    assert.equal(
      JSON.parse(withoutSince.stdout.toString('utf8')).some(
        (entry: { path: string }) => entry.path === 'uploads/new.txt'
      ),
      true
    )
  } finally {
    await removeWorkspace(workspace)
  }
})

test('tools.py list：不列符号链接，也不进符号链接目录', { skip: skipPython }, async () => {
  assert.ok(python !== null)
  const workspace = await makeWorkspace()
  try {
    await mkdir(path.join(workspace, 'real/sub'), { recursive: true })
    await writeFile(path.join(workspace, 'real/sub/inside.txt'), 'x')
    await symlink(path.join(workspace, 'real'), path.join(workspace, 'linkdir'))
    await symlink(path.join(workspace, 'real/sub/inside.txt'), path.join(workspace, 'linkfile.txt'))
    const result = await runTools(python, workspace, ['list', '--depth=5'])
    assert.equal(result.code, 0, result.stderr)
    const paths = JSON.parse(result.stdout.toString('utf8')).map(
      (entry: { path: string }) => entry.path
    )
    assert.deepEqual(paths, ['real/sub/inside.txt'])

    const linked = await runTools(python, workspace, ['list', '--path=linkdir'])
    assert.equal(linked.code, 0)
    assert.deepEqual(JSON.parse(linked.stdout.toString('utf8')), [])
  } finally {
    await removeWorkspace(workspace)
  }
})

test('tools.py：工作区里的绝对路径按工作区解析', { skip: skipPython }, async () => {
  assert.ok(python !== null)
  const workspace = await makeWorkspace()
  try {
    await mkdir(path.join(workspace, 'output'))
    const absolute = path.join(workspace, 'output/ok.txt')
    await writeFile(absolute, 'hello')
    const cat = await runTools(python, workspace, ['cat', `--path=${absolute}`])
    assert.equal(cat.code, 0, cat.stderr)
    assert.equal(cat.stdout.toString('utf8'), 'hello')

    const read = await runTools(python, workspace, ['read', `--path=${absolute}`])
    assert.equal(read.code, 0)
    assert.equal(read.stdout.toString('utf8'), 'hello')

    const written = await runTools(python, workspace, ['write', `--path=${absolute}`], 'new')
    assert.equal(written.code, 0)
    assert.equal(await readFile(absolute, 'utf8'), 'new')

    const rootList = await runTools(python, workspace, ['list', `--path=${workspace}`])
    assert.equal(rootList.code, 0, rootList.stderr)
    assert.deepEqual(
      JSON.parse(rootList.stdout.toString('utf8')).map((entry: { path: string }) => entry.path),
      ['output/ok.txt']
    )
    const dirList = await runTools(python, workspace, ['list', `--path=${workspace}/output`])
    assert.equal(dirList.code, 0)
    assert.deepEqual(
      JSON.parse(dirList.stdout.toString('utf8')).map((entry: { path: string }) => entry.path),
      ['output/ok.txt']
    )

    // 工作区外面的绝对路径仍按相对工作区根目录处理。
    const outside = await runTools(python, workspace, ['cat', '--path=/etc/passwd'])
    assert.equal(outside.code, 3)
  } finally {
    await removeWorkspace(workspace)
  }
})

test('tools.py list：文件名不是 UTF-8 时跳过它，其余照列', { skip: skipPython }, async () => {
  assert.ok(python !== null)
  const workspace = await makeWorkspace()
  try {
    await mkdir(path.join(workspace, 'output'))
    await writeFile(path.join(workspace, 'output/ok.txt'), 'ok')
    const badName = Buffer.concat([
      Buffer.from(`${workspace}/output/`),
      Buffer.from([0x67, 0x62, 0x6b, 0x2d, 0xd6, 0xd0, 0xce, 0xc4, 0x2e, 0x63, 0x73, 0x76]),
    ])
    await writeFile(badName, 'x')
    const result = await runTools(python, workspace, ['list'])
    assert.equal(result.code, 0, result.stderr)
    const entries = JSON.parse(result.stdout.toString('utf8')) as { path: string }[]
    assert.deepEqual(
      entries.map((entry) => entry.path),
      ['output/ok.txt']
    )
  } finally {
    await removeWorkspace(workspace)
  }
})

test('tools.py：退出码和一行 stderr', { skip: skipPython }, async () => {
  assert.ok(python !== null)
  const missing = await runTools(python, root, ['cat', '--path=does-not-exist'])
  assert.equal(missing.code, 3)
  assert.equal(missing.stderr.trim().split('\n').length, 1)

  const empty = await runTools(python, root, ['cat', '--path='])
  assert.equal(empty.code, 2)

  const escape = await runTools(python, root, ['list', '--path=../../..'])
  assert.equal(escape.code, 2)

  const usage = await runTools(python, root, ['bogus'])
  assert.equal(usage.code, 2)

  const directory = await runTools(python, root, ['cat', '--path=.'])
  assert.equal(directory.code, 1)
})

test('tools.py：往只读的 uploads 写是退出码 4', { skip: skipPython }, async (t) => {
  assert.ok(python !== null)
  if ((process.getuid?.() ?? 0) === 0) {
    t.skip('root 不受目录权限限制')
    return
  }
  const uploads = toolPath('uploads')
  await chmod(uploads, 0o555)
  try {
    const result = await runTools(python, root, ['write', '--path=uploads/x.txt'], 'x')
    assert.equal(result.code, 4)
    assert.equal(result.stderr.trim().split('\n').length, 1)
    assert.equal(existsSync(toolPath('uploads/x.txt')), false)
  } finally {
    await chmod(uploads, 0o755)
  }
})
