import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { runDocker } from '../src/sandbox/docker.ts'
import { createSandboxManager } from '../src/sandbox/manager.ts'
import type { SandboxManager, SandboxOptions } from '../src/sandbox/types.ts'

/**
 * 真实 Docker + 镜像的集成测试。Docker 不可用或镜像没建时整组跳过。
 * 网络和标签每次都不一样，不会碰到默认标签 chatbot.sandbox=1 的容器。
 */

const image = 'chatbot-sandbox:local'
const runId = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
const network = `chatbot-sandbox-test-${runId}`
const label = `chatbot.sandbox.test=${runId}`
const containerPrefix = `chatbot-sb-${runId}-`
const session = 'it'

const dockerReady =
  spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { stdio: 'ignore' })
    .status === 0
const imageReady =
  dockerReady && spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status === 0
const skip: false | string = !dockerReady
  ? 'Docker 不可用，跳过沙箱集成测试'
  : !imageReady
    ? '镜像 chatbot-sandbox:local 不存在，先执行 pnpm sandbox:build'
    : false

let userDir = ''
let manager: SandboxManager
const logs: string[] = []
const uid = process.getuid?.() ?? 1000
const gid = process.getgid?.() ?? 1000

const options = (): SandboxOptions => ({
  image,
  userDir,
  containerPrefix,
  uid,
  gid,
  network,
  label,
  pidsLimit: 256,
  idleMs: 800,
  maxOutputBytes: 4096,
  log: (message) => logs.push(message),
})

const inspectRunning = async (name: string): Promise<boolean | null> => {
  const result = await runDocker(['inspect', '--format', '{{.State.Running}}', name])
  if (result.exitCode !== 0) {
    return null
  }
  return result.stdout.toString('utf8').trim() === 'true'
}

const containerOf = (id: string): string => `${containerPrefix}${id}`

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

/** 用独立标签和 idleMs 建一个管理器，跑完删掉它的容器。 */
const withManager = async (
  name: string,
  idleMs: number,
  body: (scoped: SandboxManager, session: string) => Promise<void>
): Promise<void> => {
  const session = name
  const scoped = createSandboxManager({ ...options(), idleMs, label: `${label}-${name}` })
  await scoped.startup()
  try {
    await body(scoped, session)
  } finally {
    try {
      await scoped.remove(session)
    } catch {
      // 没建过或已经删掉
    }
    scoped.dispose()
  }
}

const waitUntilStopped = async (session: string, timeoutMs: number): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if ((await inspectRunning(containerOf(session))) === false) {
      return
    }
    await sleep(100)
  }
  assert.equal(await inspectRunning(containerOf(session)), false, '闲置回收没有把容器停掉')
}

before(async () => {
  if (skip !== false) {
    return
  }
  userDir = await mkdtemp(path.join(tmpdir(), 'sb-integration-'))
  manager = createSandboxManager(options())
  await manager.startup()
})

after(async () => {
  if (skip !== false) {
    return
  }
  try {
    await manager.remove(session)
  } catch {
    // 已经删掉了，或者从没建过。
  }
  await runDocker(['network', 'rm', network])
  manager.dispose()
  if (userDir !== '') {
    await rm(userDir, { recursive: true, force: true })
  }
})

test('startup 建网络，重复调用也没问题', { skip }, async () => {
  const inspected = await runDocker(['network', 'inspect', network])
  assert.equal(inspected.exitCode, 0, inspected.stderr.toString('utf8'))
  await manager.startup()
  await manager.startup()
  const again = await runDocker(['network', 'inspect', network])
  assert.equal(again.exitCode, 0)
})

test('startup 只停还在运行的容器，重启时不再重复记日志', { skip }, async () => {
  await manager.ensure(session)
  logs.length = 0
  await manager.startup()
  assert.equal(logs.filter((line) => line.includes('已停掉')).length, 1, logs.join('\n'))
  logs.length = 0
  await manager.startup()
  assert.deepEqual(logs, [])
})

test('removeAll 按标签和名字前缀删掉这个管理器的全部容器', { skip }, async () => {
  const scoped = createSandboxManager({
    ...options(),
    label: `${label}-remove-all`,
    containerPrefix: `${containerPrefix}remove-all-`,
  })
  const containerOfScoped = (id: string): string => `${containerPrefix}remove-all-${id}`
  try {
    await scoped.ensure('rm-a')
    await scoped.ensure('rm-b')
    assert.equal(await inspectRunning(containerOfScoped('rm-a')), true)
    assert.equal(await inspectRunning(containerOfScoped('rm-b')), true)
    assert.ok(scoped.removeAll)
    await scoped.removeAll()
    assert.equal(await inspectRunning(containerOfScoped('rm-a')), null)
    assert.equal(await inspectRunning(containerOfScoped('rm-b')), null)
  } finally {
    for (const id of ['rm-a', 'rm-b']) {
      try {
        await scoped.remove(id)
      } catch {
        // 已经删掉了
      }
    }
    scoped.dispose()
  }
})

test('exec：流式回调、退出码、stdout 和 stderr 合并', { skip }, async () => {
  const chunks: string[] = []
  const result = await manager.exec(
    session,
    'echo 标准输出; echo 标准错误 >&2; echo 第二行; exit 3',
    { timeoutMs: 10_000, onOutput: (chunk) => chunks.push(chunk) }
  )
  assert.equal(result.status, 'error')
  assert.equal(result.exitCode, 3)
  assert.ok(result.output.includes('标准输出'))
  assert.ok(result.output.includes('标准错误'))
  assert.ok(result.output.includes('第二行'))
  assert.equal(chunks.join(''), result.output)
  assert.equal(result.outputBytes, Buffer.byteLength(result.output))
})

test('exec：超时后杀掉进程，2 秒内返回', { skip }, async () => {
  const started = Date.now()
  const result = await manager.exec(session, 'sleep 60', { timeoutMs: 500 })
  const elapsed = Date.now() - started
  assert.equal(result.status, 'timeout')
  assert.equal(result.exitCode, null)
  assert.ok(elapsed < 2_500, `超时后 ${elapsed}ms 才返回`)
  const ps = await manager.exec(session, 'ps -u $(id -u) -o pid=,comm= || true', {
    timeoutMs: 5_000,
  })
  assert.equal(/\bsleep\b/.test(ps.output), false, ps.output)
})

test('exec：中止后沙箱进程被杀，状态是 killed', { skip }, async () => {
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 300)
  const started = Date.now()
  const result = await manager.exec(session, 'sleep 60', {
    timeoutMs: 60_000,
    signal: controller.signal,
  })
  const elapsed = Date.now() - started
  assert.equal(result.status, 'killed')
  assert.equal(result.exitCode, null)
  assert.ok(elapsed < 2_500, `中止后 ${elapsed}ms 才返回`)
  const ps = await manager.exec(session, 'ps -u $(id -u) -o pid=,comm= || true', {
    timeoutMs: 5_000,
  })
  assert.equal(/\bsleep\b/.test(ps.output), false, ps.output)
})

test('容器里能联网', { skip }, async () => {
  const result = await manager.exec(
    session,
    "curl -sS -o /dev/null -w '%{http_code}' --max-time 15 https://example.com",
    { timeoutMs: 30_000 }
  )
  assert.equal(result.status, 'done', result.output)
  assert.equal(result.output.trim(), '200')
})

test('pip install --user 的东西在停掉再启动后还在', { skip }, async () => {
  const installed = await manager.exec(session, 'pip install --user --quiet six', {
    timeoutMs: 60_000,
  })
  assert.equal(installed.status, 'done', installed.output)

  await manager.stop(session)
  assert.equal(await inspectRunning(containerOf(session)), false)

  const imported = await manager.exec(session, 'python3 -c "import six; print(six.__version__)"', {
    timeoutMs: 10_000,
  })
  assert.equal(imported.status, 'done', imported.output)
  assert.match(imported.output, /^\d+\.\d+/)
  assert.equal(await inspectRunning(containerOf(session)), true)
})

test('闲置后自动停掉，下一次使用时自动启动', { skip }, async () => {
  await manager.exec(session, 'true', { timeoutMs: 5_000 })
  const deadline = Date.now() + 4_000
  let running: boolean | null = true
  while (Date.now() < deadline && running !== false) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    running = await inspectRunning(containerOf(session))
  }
  assert.equal(running, false, '闲置后容器没有被停掉')

  const revived = await manager.exec(session, 'echo 回来了', { timeoutMs: 5_000 })
  assert.equal(revived.status, 'done')
  assert.equal(revived.output.trim(), '回来了')
  assert.equal(await inspectRunning(containerOf(session)), true)
})

test('文件：uploads 只读，宿主机上的文件归后端 uid', { skip }, async () => {
  // 新建的工作区里先有空的 output/，模型直接往里面写就行
  const outputDir = path.join(userDir, 'workspaces', session, 'files', 'output')
  const outputInfo = await stat(outputDir)
  assert.equal(outputInfo.isDirectory(), true)
  assert.equal(outputInfo.mode & 0o777, 0o755)
  assert.deepEqual(await readdir(outputDir), [])

  const denied = await manager.exec(session, 'echo x > uploads/from-sandbox.txt; echo code=$?', {
    timeoutMs: 5_000,
  })
  assert.ok(denied.output.includes('Read-only file system'), denied.output)
  assert.equal(denied.output.includes('code=0'), false)

  await manager.writeFile(session, 'owned.txt', '写进去的内容')
  assert.equal((await manager.readFile(session, 'owned.txt')).toString('utf8'), '写进去的内容')
  const hostFile = path.join(userDir, 'workspaces', session, 'files', 'owned.txt')
  assert.equal((await stat(hostFile)).uid, uid)

  const direct = await manager.exec(session, 'echo hi > direct.txt', { timeoutMs: 5_000 })
  assert.equal(direct.status, 'done')
  const directHost = path.join(userDir, 'workspaces', session, 'files', 'direct.txt')
  assert.equal((await stat(directHost)).uid, uid)

  const entries = await manager.list(session, { path: '.', depth: 1 })
  assert.ok(entries.some((entry) => entry.path === 'owned.txt'))
  const stream = await manager.openFile(session, 'owned.txt')
  assert.equal(await new Response(stream).text(), '写进去的内容')

  await assert.rejects(manager.openFile(session, 'missing.txt'), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'not_found')
    return true
  })
  await assert.rejects(manager.readFile(session, 'uploads/nope.txt'), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'not_found')
    return true
  })
})

test('工作目录是 /workspace：pwd、uploads、output 和 tools.py 的相对路径', { skip }, async () => {
  await manager.ensure(session)

  const pwd = await manager.exec(session, 'pwd', { timeoutMs: 5_000 })
  assert.equal(pwd.status, 'done', pwd.output)
  assert.equal(pwd.output.trim(), '/workspace')

  // uploads/ 就在工作目录下，从相对路径读得到
  const uploads = path.join(userDir, 'workspaces', session, 'uploads')
  await mkdir(uploads, { recursive: true })
  await writeFile(path.join(uploads, 'visible.txt'), 'upload-visible')
  const cat = await manager.exec(session, 'cat uploads/visible.txt', { timeoutMs: 5_000 })
  assert.equal(cat.status, 'done', cat.output)
  assert.equal(cat.output.trim(), 'upload-visible')

  // 写进 output/ 的文件出现在宿主机的工作区里
  const produced = await manager.exec(session, 'echo produced > output/from-exec.txt', {
    timeoutMs: 5_000,
  })
  assert.equal(produced.status, 'done', produced.output)
  assert.equal(
    await readFile(
      path.join(userDir, 'workspaces', session, 'files', 'output', 'from-exec.txt'),
      'utf8'
    ),
    'produced\n'
  )

  // tools.py 收到相对路径时按 /workspace 解析：写进 files/，也能用 /workspace/... 读回来
  await manager.writeFile(session, 'relative.txt', 'tools-content')
  assert.equal(
    await readFile(path.join(userDir, 'workspaces', session, 'files', 'relative.txt'), 'utf8'),
    'tools-content'
  )
  assert.equal(
    (await manager.readFile(session, '/workspace/relative.txt')).toString('utf8'),
    'tools-content'
  )
})

test('remove 删掉容器', { skip }, async () => {
  await manager.ensure(session)
  assert.equal(await inspectRunning(containerOf(session)), true)
  await manager.remove(session)
  assert.equal(await inspectRunning(containerOf(session)), null)
})

test('一轮进行中暂停闲置回收，结束后按剩余时间停掉', { skip }, async () => {
  await withManager('lease-a', 800, async (scoped, leaseSession) => {
    await scoped.ensure(leaseSession)
    scoped.beginTurn(leaseSession)
    await sleep(1500)
    assert.equal(await inspectRunning(containerOf(leaseSession)), true, '轮次进行中容器被停掉了')
    scoped.endTurn(leaseSession)
    await sleep(200)
    assert.equal(
      await inspectRunning(containerOf(leaseSession)),
      true,
      'endTurn 后还有剩余时间，不应该马上停'
    )
    await waitUntilStopped(leaseSession, 4000)
  })
})

test('正在执行的命令不会被闲置回收打断', { skip }, async () => {
  await withManager('lease-b', 600, async (scoped, execSession) => {
    await scoped.ensure(execSession)
    const pending = scoped.exec(execSession, 'sleep 1.5; echo 跑完了', { timeoutMs: 10_000 })
    await sleep(1100)
    assert.equal(await inspectRunning(containerOf(execSession)), true, '命令跑着时容器被停掉了')
    const result = await pending
    assert.equal(result.status, 'done', result.output)
    assert.match(result.output, /跑完了/)
  })
})

test('stop 还没结束时开始的操作会等它结束，再在启动的容器里成功执行', { skip }, async () => {
  await withManager('lease-c', 60_000, async (scoped, raceSession) => {
    await scoped.ensure(raceSession)
    const stopping = scoped.stop(raceSession)
    const pending = scoped.exec(raceSession, 'echo 停完再跑', { timeoutMs: 10_000 })
    await stopping
    const result = await pending
    assert.equal(result.status, 'done', result.output)
    assert.equal(result.output.trim(), '停完再跑')
    assert.equal(await inspectRunning(containerOf(raceSession)), true)
  })
})

test('闲置计时暂停而不是清零：endTurn 后按剩下的时间停', { skip }, async () => {
  await withManager('lease-d', 3000, async (scoped, pauseSession) => {
    await scoped.ensure(pauseSession)
    await sleep(1000)
    scoped.beginTurn(pauseSession)
    await sleep(3000)
    assert.equal(await inspectRunning(containerOf(pauseSession)), true)
    scoped.endTurn(pauseSession)
    const endedAt = Date.now()
    await sleep(1200)
    assert.equal(await inspectRunning(containerOf(pauseSession)), true, '剩余时间没到，容器就停了')
    let running: boolean | null = true
    while (Date.now() - endedAt < 2800 && running !== false) {
      await sleep(50)
      running = await inspectRunning(containerOf(pauseSession))
    }
    // 剩余约 2 秒；如果实现成了「清零重计」，这里 3 秒的计时还没到，会仍然是 running
    assert.equal(running, false, `endTurn 后 ${Date.now() - endedAt}ms 容器还没停`)
  })
})
