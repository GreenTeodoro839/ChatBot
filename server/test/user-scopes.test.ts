import { strict as assert } from 'node:assert'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import type { Session } from '../../shared/session.ts'
import { containerName } from '../src/sandbox/docker.ts'
import type { SandboxDynamicConfig, SandboxManager } from '../src/sandbox/types.ts'
import { userDir } from '../src/storage/files.ts'
import { ANONYMOUS_USER_ID } from '../src/users/ids.ts'
import { createUserSandboxFactory, userSandboxOptions } from '../src/users/sandbox.ts'
import { createUserScopes, type UserScopes } from '../src/users/scope.ts'
import { createUserStore, type UserStore } from '../src/users/store.ts'
import { FakeSandboxManager } from './fake-sandbox.ts'

/** 每个用户一组存储：目录、库、记忆、轮次和沙箱互不相干。 */

const tempDirs: string[] = []

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const makeDir = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chatbot-scopes-'))
  tempDirs.push(dir)
  return dir
}

const sandboxConfig: SandboxDynamicConfig = {
  image: 'chatbot-sandbox:local',
  pidsLimit: 256,
  idleMs: 1_000,
}

type Harness = {
  dataDir: string
  users: UserStore
  scopes: UserScopes
  sandboxes: Map<string, FakeSandboxManager>
  ids: { first: string; second: string }
}

const addUser = async (users: UserStore, name: string, password: string): Promise<string> => {
  const result = await users.add({ name, password })
  assert.equal(result.ok, true)
  if (!result.ok) {
    throw new Error('添加用户失败')
  }
  const user = result.users.find((item) => item.name === name)
  assert.ok(user)
  return user.id
}

const makeHarness = async (options: { twoUsers?: boolean } = {}): Promise<Harness> => {
  const dataDir = makeDir()
  const users = createUserStore({ dataDir })
  const first = await addUser(users, '甲', 'password-a')
  const second = options.twoUsers === false ? '' : await addUser(users, '乙', 'password-b')
  const sandboxes = new Map<string, FakeSandboxManager>()
  const createSandbox = (userId: string): SandboxManager => {
    const manager = new FakeSandboxManager({ userDir: userDir(dataDir, userId) })
    sandboxes.set(userId, manager)
    return manager
  }
  const scopes = createUserScopes({
    users,
    dataDir,
    createSandbox,
    sandboxConfig,
  })
  return { dataDir, users, scopes, sandboxes, ids: { first, second } }
}

const sessionOf = (id: string, title: string): Session => ({
  id,
  title,
  createdAt: 1,
  updatedAt: 2,
  messages: [],
  rootMessageId: null,
})

/** 当前进程里打开的、指向这个目录 chat.db 的文件描述符。 */
const openDbHandles = (dir: string): number => {
  if (!existsSync('/proc/self/fd')) {
    return -1
  }
  let count = 0
  for (const entry of readdirSync('/proc/self/fd')) {
    let target: string
    try {
      target = readlinkSync(path.join('/proc/self/fd', entry))
    } catch {
      continue
    }
    if (target.includes(dir) && target.includes('chat.db')) {
      count += 1
    }
  }
  return count
}

/** 模拟出真实后端在收尾时做的动作。 */
const claimTurn = (
  scope: ReturnType<UserScopes['get']>,
  turnId: string,
  sessionId: string
): { aborted: () => boolean } => {
  const controller = new AbortController()
  assert.equal(scope.turns.claim(turnId, sessionId, controller), true)
  controller.signal.addEventListener('abort', () => {
    scope.turns.remove(turnId)
  })
  return { aborted: () => controller.signal.aborted }
}

test('两个用户用同一个会话 id 和附件 id，落在不同的目录和库', async () => {
  const harness = await makeHarness()
  const first = harness.scopes.get(harness.ids.first)
  const second = harness.scopes.get(harness.ids.second)
  assert.notEqual(first, second)
  assert.equal(first.userDir, userDir(harness.dataDir, harness.ids.first))
  assert.equal(second.userDir, userDir(harness.dataDir, harness.ids.second))
  assert.notEqual(first.sessions, second.sessions)
  assert.notEqual(first.turns, second.turns)
  assert.notEqual(first.memory, second.memory)
  assert.notEqual(first.autoMemory, second.autoMemory)

  await first.files.save('same-file', Buffer.from('甲的附件'), 'a.txt', 'text/plain')
  await second.files.save('same-file', Buffer.from('乙的附件'), 'a.txt', 'text/plain')
  assert.equal((await first.files.get('same-file'))?.data.toString(), '甲的附件')
  assert.equal((await second.files.get('same-file'))?.data.toString(), '乙的附件')

  first.sessions.save(sessionOf('same-session', '甲的会话'))
  second.sessions.save(sessionOf('same-session', '乙的会话'))
  assert.equal(first.sessions.get('same-session')?.title, '甲的会话')
  assert.equal(second.sessions.get('same-session')?.title, '乙的会话')

  await first.memory.add('甲的记忆')
  await second.memory.add('乙的记忆')
  assert.deepEqual(
    (await first.memory.list()).map((entry) => entry.text),
    ['甲的记忆']
  )
  assert.deepEqual(
    (await second.memory.list()).map((entry) => entry.text),
    ['乙的记忆']
  )

  await first.autoMemory.manualEdit('甲的画像')
  await second.autoMemory.manualEdit('乙的画像')
  assert.equal((await first.autoMemory.state()).profile, '甲的画像')
  assert.equal((await second.autoMemory.state()).profile, '乙的画像')

  // 两个用户的库文件各自在自己的目录里
  assert.equal(existsSync(path.join(first.userDir, 'chat.db')), true)
  assert.equal(existsSync(path.join(second.userDir, 'chat.db')), true)
  assert.notEqual(path.join(first.userDir, 'chat.db'), path.join(second.userDir, 'chat.db'))

  harness.scopes.closeStores()
})

test('有用户时 get(default) 报错；openExisting 不打开也不创建 users/default', async () => {
  const harness = await makeHarness()
  harness.scopes.openExisting()
  assert.deepEqual(harness.scopes.all(), [])
  assert.throws(() => harness.scopes.get(ANONYMOUS_USER_ID), /匿名/)
  assert.equal(existsSync(userDir(harness.dataDir, ANONYMOUS_USER_ID)), false)
  // 未知 id 也报错，不会顺手建目录
  assert.throws(() => harness.scopes.get('u_ffffffffffff'), /不存在/)
  assert.equal(existsSync(userDir(harness.dataDir, 'u_ffffffffffff')), false)
  harness.scopes.closeStores()
})

test('没有用户时 openExisting 打开匿名的 default，closeAnonymous 不删目录', async () => {
  const dataDir = makeDir()
  const users = createUserStore({ dataDir })
  const scopes = createUserScopes({
    users,
    dataDir,
    createSandbox: (userId) => new FakeSandboxManager({ userDir: userDir(dataDir, userId) }),
    sandboxConfig,
  })
  scopes.openExisting()
  const anonymous = scopes.get(ANONYMOUS_USER_ID)
  assert.equal(existsSync(anonymous.userDir), true)
  anonymous.sessions.save(sessionOf('old-session', '旧的匿名对话'))
  const turn = claimTurn(anonymous, 'turn-a', 'old-session')

  await addUser(users, '甲', 'password-a')
  await scopes.closeAnonymous()
  assert.equal(turn.aborted(), true)
  assert.deepEqual(scopes.all(), [])
  // 目录原样保留，方便手动把旧对话改名过去
  assert.equal(existsSync(userDir(dataDir, ANONYMOUS_USER_ID)), true)
  assert.equal(existsSync(path.join(anonymous.userDir, 'chat.db')), true)
  assert.throws(() => anonymous.sessions.list(), /not open|closed/i)
  assert.throws(() => scopes.get(ANONYMOUS_USER_ID), /匿名/)
  scopes.closeStores()
})

test('purge：中止轮次、清容器、关库、删目录，之后不能再打开', async () => {
  const harness = await makeHarness()
  const first = harness.scopes.get(harness.ids.first)
  const second = harness.scopes.get(harness.ids.second)
  first.sessions.save(sessionOf('session-a', '甲'))
  await first.sandbox?.ensure('session-a')
  const manager = harness.sandboxes.get(harness.ids.first)
  assert.ok(manager)
  const turn = claimTurn(first, 'turn-a', 'session-a')

  // 后台先把它从 users.json 去掉，再删数据
  assert.equal((await harness.users.remove(harness.ids.first)).ok, true)
  await harness.scopes.purge(harness.ids.first)

  assert.equal(turn.aborted(), true)
  assert.equal(manager.removeAllCalls, 1)
  assert.ok(manager.disposed >= 1)
  assert.throws(() => first.sessions.list(), /not open|closed/i)
  assert.equal(existsSync(first.userDir), false)
  assert.throws(() => harness.scopes.get(harness.ids.first), /已删除/)
  // 另一个用户照常
  second.sessions.save(sessionOf('session-b', '乙'))
  assert.equal(second.sessions.get('session-b')?.title, '乙')
  assert.equal(existsSync(second.userDir), true)
  harness.scopes.closeStores()
})

test('purge 没打开过的用户也会清容器和目录', async () => {
  const harness = await makeHarness()
  const third = await addUser(harness.users, '丙', 'password-c')
  const created: FakeSandboxManager[] = []
  // 用一个专门记录创建次数的工厂替换不了已经建好的 scopes；重新建一组
  const scopes = createUserScopes({
    users: harness.users,
    dataDir: harness.dataDir,
    createSandbox: (userId) => {
      const manager = new FakeSandboxManager({ userDir: userDir(harness.dataDir, userId) })
      created.push(manager)
      return manager
    },
    sandboxConfig,
  })
  await harness.users.remove(third)
  await scopes.purge(third)
  assert.equal(created.length, 1)
  assert.equal(created[0]?.removeAllCalls, 1)
  assert.equal(existsSync(userDir(harness.dataDir, third)), false)
  scopes.closeStores()
  harness.scopes.closeStores()
})

test('purge 失败时说明是哪一步，别的用户不受影响', async () => {
  const dataDir = makeDir()
  const users = createUserStore({ dataDir })
  const first = await addUser(users, '甲', 'password-a')
  const second = await addUser(users, '乙', 'password-b')
  const scopes = createUserScopes({
    users,
    dataDir,
    createSandbox: (userId) => {
      const manager = new FakeSandboxManager({ userDir: userDir(dataDir, userId) })
      manager.removeAll = async () => {
        throw new Error('docker 出错')
      }
      return manager
    },
    sandboxConfig,
  })
  const firstScope = scopes.get(first)
  firstScope.sessions.save(sessionOf('still-first', '甲'))
  const secondScope = scopes.get(second)
  await users.remove(first)
  await assert.rejects(scopes.purge(first), /删除用户 u_[0-9a-f]{12} 的沙箱容器失败：docker 出错/)
  assert.equal(existsSync(userDir(dataDir, first)), true)
  assert.equal(existsSync(secondScope.userDir), true)
  secondScope.sessions.save(sessionOf('still-here', '乙照常'))
  assert.equal(secondScope.sessions.get('still-here')?.title, '乙照常')
  // 失败的用户也不能留在 openScopes 里，库已经关掉
  assert.deepEqual(
    scopes.all().map((scope) => scope.id),
    [second]
  )
  assert.throws(() => firstScope.sessions.list(), /not open|closed/i)
  scopes.closeStores()
})

test('Docker 不可用时删用户照样成功：跳过容器清理、关库、删目录', async () => {
  const dataDir = makeDir()
  const users = createUserStore({ dataDir })
  const id = await addUser(users, '甲', 'password-a')
  const logs: string[] = []
  const scopes = createUserScopes({
    users,
    dataDir,
    createSandbox: (userId) => {
      const manager = new FakeSandboxManager({
        userDir: userDir(dataDir, userId),
        availability: { available: false, reason: 'docker' },
      })
      manager.removeAll = async () => {
        throw new Error('docker: command not found')
      }
      return manager
    },
    sandboxConfig,
    log: (message) => logs.push(message),
  })
  const scope = scopes.get(id)
  scope.sessions.save(sessionOf('dockerless', '甲'))
  await users.remove(id)
  await scopes.purge(id)
  assert.deepEqual(scopes.all(), [])
  assert.throws(() => scope.sessions.list(), /not open|closed/i)
  assert.equal(existsSync(userDir(dataDir, id)), false)
  assert.equal(
    logs.some((line) => line.includes('Docker 不可用')),
    true
  )
  scopes.closeStores()
})

test('Docker 正常时清容器失败：仍关库、退出 openScopes，报错指名这一步', async () => {
  const dataDir = makeDir()
  const users = createUserStore({ dataDir })
  const id = await addUser(users, '甲', 'password-a')
  const scopes = createUserScopes({
    users,
    dataDir,
    createSandbox: (userId) => {
      const manager = new FakeSandboxManager({ userDir: userDir(dataDir, userId) })
      manager.removeAll = async () => {
        throw new Error('docker rm 出错')
      }
      return manager
    },
    sandboxConfig,
  })
  const scope = scopes.get(id)
  scope.sessions.save(sessionOf('kept', '甲'))
  await users.remove(id)
  await assert.rejects(scopes.purge(id), /删除用户 u_[0-9a-f]{12} 的沙箱容器失败：docker rm 出错/)
  assert.deepEqual(scopes.all(), [])
  assert.throws(() => scope.sessions.list(), /not open|closed/i)
  // 清理失败时数据目录保留，交给管理员处理
  assert.equal(existsSync(userDir(dataDir, id)), true)
  scopes.closeStores()
})

test('打开到一半失败时关掉已经打开的会话库', async () => {
  const dataDir = makeDir()
  const users = createUserStore({ dataDir })
  const id = await addUser(users, '甲', 'password-a')
  let failing = true
  const scopes = createUserScopes({
    users,
    dataDir,
    createSandbox: (userId) => {
      if (failing) {
        throw new Error('沙箱初始化失败')
      }
      return new FakeSandboxManager({ userDir: userDir(dataDir, userId) })
    },
    sandboxConfig,
  })
  assert.throws(() => scopes.get(id), /沙箱初始化失败/)
  const handles = openDbHandles(dataDir)
  if (handles >= 0) {
    assert.equal(handles, 0)
  }
  // 修好之后可以重新打开，说明没有留下锁或半个作用域
  failing = false
  const scope = scopes.get(id)
  assert.equal(scope.id, id)
  scope.sessions.save(sessionOf('after-failure', '修好之后'))
  assert.equal(scope.sessions.get('after-failure')?.title, '修好之后')
  scopes.closeStores()
})

test('openExisting：只打开目录已经存在的用户，坏库失败并指名用户', async () => {
  const dataDir = makeDir()
  const users = createUserStore({ dataDir })
  const first = await addUser(users, '甲', 'password-a')
  const second = await addUser(users, '乙', 'password-b')
  // 甲有目录但是坏的，乙没有目录
  mkdirSync(userDir(dataDir, first), { recursive: true })
  writeFileSync(path.join(userDir(dataDir, first), 'chat.db'), '不是 SQLite')
  const scopes = createUserScopes({
    users,
    dataDir,
    createSandbox: (userId) => new FakeSandboxManager({ userDir: userDir(dataDir, userId) }),
    sandboxConfig,
  })
  assert.throws(
    () => scopes.openExisting(),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /甲/)
      assert.match(error.message, new RegExp(first))
      assert.match(error.message, /chat\.db/)
      return true
    }
  )
  assert.equal(existsSync(userDir(dataDir, second)), false)
  scopes.closeStores()
})

test('openExisting：有用户时打开目录已经存在的那些，已经聊过的库照常可读', async () => {
  const dataDir = makeDir()
  const users = createUserStore({ dataDir })
  const first = await addUser(users, '甲', 'password-a')
  const second = await addUser(users, '乙', 'password-b')
  const sandboxes = new Map<string, FakeSandboxManager>()
  const scopes = createUserScopes({
    users,
    dataDir,
    createSandbox: (userId) => {
      const manager = new FakeSandboxManager({ userDir: userDir(dataDir, userId) })
      sandboxes.set(userId, manager)
      return manager
    },
    sandboxConfig,
  })
  // 先给甲建一个库，再重新建一组 scopes 模拟重启
  const created = scopes.get(first)
  created.sessions.save(sessionOf('kept', '重开也要在'))
  scopes.closeStores()

  const reopened = createUserScopes({
    users,
    dataDir,
    createSandbox: (userId) => new FakeSandboxManager({ userDir: userDir(dataDir, userId) }),
    sandboxConfig,
  })
  reopened.openExisting()
  assert.deepEqual(
    reopened.all().map((scope) => scope.id),
    [first]
  )
  assert.equal(reopened.get(first).sessions.get('kept')?.title, '重开也要在')
  assert.equal(existsSync(userDir(dataDir, second)), false)
  reopened.closeStores()
})

test('配置热更新推给每个已打开的沙箱，新打开的也拿到当前配置', async () => {
  const harness = await makeHarness()
  const first = harness.scopes.get(harness.ids.first)
  const firstManager = harness.sandboxes.get(harness.ids.first)
  assert.ok(firstManager)
  assert.deepEqual(firstManager.configured, [sandboxConfig])

  const next: SandboxDynamicConfig = { image: 'next-image', pidsLimit: 128, idleMs: 5_000 }
  harness.scopes.configureSandbox(next)
  assert.deepEqual(firstManager.configured.at(-1), next)

  const second = harness.scopes.get(harness.ids.second)
  const secondManager = harness.sandboxes.get(harness.ids.second)
  assert.ok(secondManager)
  assert.deepEqual(secondManager.configured, [next])

  // 进行中的轮次按用户合计
  claimTurn(first, 'turn-a', 'session-a')
  claimTurn(second, 'turn-b', 'session-b')
  assert.equal(harness.scopes.activeTurns(), 2)

  harness.scopes.abortAll()
  harness.scopes.disposeSandboxes()
  assert.ok(firstManager.disposed >= 1)
  assert.ok(secondManager.disposed >= 1)
  harness.scopes.closeStores()
})

test('每个用户的宿主机路径和容器名前缀按 id 拼', async () => {
  const options = {
    dataDir: '/data',
    hostDataDir: '/host',
    sandbox: { image: 'image', pidsLimit: 1, idleMs: 1 },
    uid: 1000,
    gid: 1001,
  }
  const remote = userSandboxOptions(options, 'u_7f3a9c21')
  assert.equal(remote.userDir, '/data/users/u_7f3a9c21')
  assert.equal(remote.hostUserDir, '/host/users/u_7f3a9c21')
  assert.equal(remote.containerPrefix, 'chatbot-sb-u_7f3a9c21-')
  assert.equal(containerName(remote.containerPrefix, 's-1'), 'chatbot-sb-u_7f3a9c21-s-1')

  const local = userSandboxOptions({ ...options, hostDataDir: null }, 'u_7f3a9c21')
  assert.equal(local.hostUserDir, undefined)
  assert.equal(local.containerPrefix, 'chatbot-sb-u_7f3a9c21-')

  // 工厂建出来的管理器用的就是这份参数
  const factory = createUserSandboxFactory({ ...options, hostDataDir: null })
  const manager = factory('u_7f3a9c21')
  assert.equal(manager.currentOptions?.().image, 'image')
})
