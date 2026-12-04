import { strict as assert } from 'node:assert'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import type { HttpBindings } from '@hono/node-server'
import { Hono } from 'hono'
import type { UsersResponse } from '../../shared/users.ts'
import { createAdminApp, createAdminAuth, type AdminUserScopes } from '../src/admin/index.ts'
import type { Config } from '../src/config.ts'
import type { AppEnv } from '../src/http/origin.ts'
import { createLogger } from '../src/log.ts'
import { buildRuntimeSnapshot, createStaticRuntimeHolder } from '../src/runtime.ts'
import { userDir } from '../src/storage/files.ts'
import { ANONYMOUS_USER_ID } from '../src/users/ids.ts'
import { createUserScopes, type UserScopes } from '../src/users/scope.ts'
import { createUserStore, type UserStore } from '../src/users/store.ts'
import { FakeSandboxManager } from './fake-sandbox.ts'

/** 管理后台的登录用户接口：鉴权、状态码、返回和不泄露口令。 */

const fakeEnv = {
  incoming: { socket: { remoteAddress: '10.0.0.1', encrypted: false } },
  outgoing: {},
} as unknown as HttpBindings

const quiet = createLogger(() => undefined)

const tempDirs: string[] = []

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const makeDir = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chatbot-admin-users-'))
  tempDirs.push(dir)
  return dir
}

const postJson = (body: unknown, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
})

const jsonInit = (method: string, body: unknown, headers: Record<string, string> = {}) => ({
  method,
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
})

const cookieFrom = (response: Response): string => {
  const raw = response.headers.getSetCookie()[0]
  assert.ok(raw, '响应没有 Set-Cookie')
  return raw.split(';')[0] ?? ''
}

type HarnessOptions = {
  /** 用一个总是失败的 purge 验证删除用户的 500 分支 */
  failingPurge?: boolean
}

type Harness = {
  app: Hono<AppEnv>
  cookie: string
  users: UserStore
  scopes: UserScopes
  dataDir: string
  managers: Map<string, FakeSandboxManager>
  close: () => void
}

const makeHarness = async (options: HarnessOptions = {}): Promise<Harness> => {
  const dataDir = makeDir()
  const users = createUserStore({ dataDir })
  const managers = new Map<string, FakeSandboxManager>()
  const scopes = createUserScopes({
    users,
    dataDir,
    createSandbox: (userId) => {
      const manager = new FakeSandboxManager({ userDir: userDir(dataDir, userId) })
      managers.set(userId, manager)
      return manager
    },
    sandboxConfig: { image: 'chatbot-sandbox:local', pidsLimit: 256, idleMs: 1_800_000 },
  })
  scopes.openExisting()
  const config: Config = {
    path: path.join(dataDir, 'config.yaml'),
    listen: { host: '127.0.0.1', port: 8790 },
    dataDir,
    staticDir: null,
    providers: [],
    search: null,
    fetch: { provider: 'deepseek' },
    sandbox: { image: 'chatbot-sandbox:local', pidsLimit: 256, idleMs: 1_800_000 },
    limits: {},
  }
  const runtime = createStaticRuntimeHolder(await buildRuntimeSnapshot(config, {}), {
    configPath: config.path,
  })
  const auth = createAdminAuth({ dataDir, env: {} })
  await auth.init()
  const adminScopes: AdminUserScopes = options.failingPurge
    ? {
        activeTurns: scopes.activeTurns,
        purge: async (userId) => {
          throw new Error(`删除用户 ${userId} 的沙箱容器失败：docker 出错`)
        },
        closeAnonymous: scopes.closeAnonymous,
      }
    : scopes
  const adminApp = createAdminApp({
    auth,
    runtime,
    sandbox: null,
    users,
    scopes: adminScopes,
    adminStaticRoot: null,
    env: {},
    startupDefaults: {
      listen: config.listen,
      dataDir,
      staticDir: null,
      defaultSandboxImage: config.sandbox.image,
    },
    logger: quiet,
  })
  const app = new Hono<AppEnv>()
  app.route('/admin', adminApp)

  const setup = await app.request(
    '/admin/api/auth/setup',
    postJson({ password: 'admin-secret' }),
    fakeEnv
  )
  assert.equal(setup.status, 204)
  return {
    app,
    cookie: cookieFrom(setup),
    users,
    scopes,
    dataDir,
    managers,
    close: () => scopes.closeStores(),
  }
}

const usersOf = async (harness: Harness): Promise<UsersResponse> => {
  const response = await harness.app.request(
    '/admin/api/users',
    { headers: { cookie: harness.cookie } },
    fakeEnv
  )
  assert.equal(response.status, 200)
  return (await response.json()) as UsersResponse
}

test('用户接口需要管理员登录', async () => {
  const harness = await makeHarness()
  const denied = await harness.app.request('/admin/api/users', {}, fakeEnv)
  assert.equal(denied.status, 401)
  await harness.close()
})

test('添加用户：返回最新列表，口令和哈希不出现在响应里；第一个用户关掉匿名数据', async () => {
  const harness = await makeHarness()
  const before = await usersOf(harness)
  assert.deepEqual(before, { loginRequired: false, users: [] })
  // 没有用户时匿名的 default 已经打开
  assert.equal(harness.scopes.get(ANONYMOUS_USER_ID).id, ANONYMOUS_USER_ID)

  const added = await harness.app.request(
    '/admin/api/users',
    postJson({ name: '甲', password: 'secret-123' }, { cookie: harness.cookie }),
    fakeEnv
  )
  assert.equal(added.status, 200)
  const body = (await added.json()) as UsersResponse
  assert.equal(body.loginRequired, true)
  assert.deepEqual(
    body.users.map((user) => user.name),
    ['甲']
  )
  const text = JSON.stringify(body)
  assert.equal(text.includes('secret-123'), false)
  assert.equal(text.includes('"salt"'), false)
  assert.equal(text.includes('"hash"'), false)
  assert.match(body.users[0]?.id ?? '', /^u_[0-9a-f]{12}$/)

  // 第一个用户创建后匿名的 default 不再打开，目录保留
  assert.deepEqual(harness.scopes.all(), [])
  assert.throws(() => harness.scopes.get(ANONYMOUS_USER_ID), /匿名/)
  assert.equal(existsSync(userDir(harness.dataDir, ANONYMOUS_USER_ID)), true)

  // 列表按添加先后
  const second = await harness.app.request(
    '/admin/api/users',
    postJson({ name: '乙', password: 'secret-456' }, { cookie: harness.cookie }),
    fakeEnv
  )
  assert.equal(second.status, 200)
  assert.deepEqual(
    ((await second.json()) as UsersResponse).users.map((user) => user.name),
    ['甲', '乙']
  )
  await harness.close()
})

test('添加用户的错误：空名称、空口令、重复口令、请求体不合法都是 400', async () => {
  const harness = await makeHarness()
  const first = await harness.app.request(
    '/admin/api/users',
    postJson({ name: '甲', password: 'secret-123' }, { cookie: harness.cookie }),
    fakeEnv
  )
  assert.equal(first.status, 200)

  const cases: unknown[] = [
    {},
    { name: '乙' },
    { name: 1, password: 'x' },
    { name: '  ', password: 'x' },
    { name: '乙', password: '  ' },
    { name: '乙', password: 'secret-123' },
  ]
  for (const body of cases) {
    const response = await harness.app.request(
      '/admin/api/users',
      postJson(body, { cookie: harness.cookie }),
      fakeEnv
    )
    assert.equal(response.status, 400, JSON.stringify(body))
    const text = await response.text()
    assert.equal(text.includes('secret-123'), false, JSON.stringify(body))
  }

  // 重复口令的报错提名字
  const duplicate = await harness.app.request(
    '/admin/api/users',
    postJson({ name: '乙', password: 'secret-123' }, { cookie: harness.cookie }),
    fakeEnv
  )
  assert.match(await duplicate.text(), /甲/)

  // 请求体不是对象
  const arrayBody = await harness.app.request(
    '/admin/api/users',
    postJson([], { cookie: harness.cookie }),
    fakeEnv
  )
  assert.equal(arrayBody.status, 400)

  // 失败的添加没有留下用户
  assert.deepEqual(
    harness.users.list().map((user) => user.name),
    ['甲']
  )
  await harness.close()
})

test('改名、改口令、删除：状态码和返回列表', async () => {
  const harness = await makeHarness()
  const add = async (name: string, password: string) => {
    const response = await harness.app.request(
      '/admin/api/users',
      postJson({ name, password }, { cookie: harness.cookie }),
      fakeEnv
    )
    assert.equal(response.status, 200)
  }
  await add('甲', 'password-a')
  await add('乙', 'password-b')
  const ids = harness.users.list()
  const first = ids[0]
  const second = ids[1]
  assert.ok(first)
  assert.ok(second)

  const renamed = await harness.app.request(
    '/admin/api/users/' + first.id,
    jsonInit('PATCH', { name: '新甲' }, { cookie: harness.cookie }),
    fakeEnv
  )
  assert.equal(renamed.status, 200)
  assert.deepEqual(
    ((await renamed.json()) as UsersResponse).users.map((user) => user.name),
    ['新甲', '乙']
  )

  const unknownRename = await harness.app.request(
    '/admin/api/users/u_ffffffffffff',
    jsonInit('PATCH', { name: 'x' }, { cookie: harness.cookie }),
    fakeEnv
  )
  assert.equal(unknownRename.status, 404)

  const emptyName = await harness.app.request(
    '/admin/api/users/' + first.id,
    jsonInit('PATCH', { name: ' ' }, { cookie: harness.cookie }),
    fakeEnv
  )
  assert.equal(emptyName.status, 400)

  const tokenBefore = harness.users.createToken(first.id)
  const changed = await harness.app.request(
    `/admin/api/users/${first.id}/password`,
    jsonInit('PUT', { password: 'password-a2' }, { cookie: harness.cookie }),
    fakeEnv
  )
  assert.equal(changed.status, 200)
  // 改口令后旧令牌立刻失效，新口令能登录；别人的令牌不受影响
  assert.equal(harness.users.userIdFromToken(tokenBefore), null)
  assert.equal(harness.users.authenticate('password-a2')?.id, first.id)
  assert.equal(harness.users.authenticate('password-b')?.id, second.id)

  const unknownPassword = await harness.app.request(
    '/admin/api/users/u_ffffffffffff/password',
    jsonInit('PUT', { password: 'x' }, { cookie: harness.cookie }),
    fakeEnv
  )
  assert.equal(unknownPassword.status, 404)

  const duplicatePassword = await harness.app.request(
    `/admin/api/users/${first.id}/password`,
    jsonInit('PUT', { password: 'password-b' }, { cookie: harness.cookie }),
    fakeEnv
  )
  assert.equal(duplicatePassword.status, 400)
  assert.match(await duplicatePassword.text(), /乙/)

  const emptyPassword = await harness.app.request(
    `/admin/api/users/${first.id}/password`,
    jsonInit('PUT', { password: '' }, { cookie: harness.cookie }),
    fakeEnv
  )
  assert.equal(emptyPassword.status, 400)

  const unknownDelete = await harness.app.request(
    '/admin/api/users/u_ffffffffffff',
    { method: 'DELETE', headers: { cookie: harness.cookie } },
    fakeEnv
  )
  assert.equal(unknownDelete.status, 404)

  // 删除乙：目录、容器和令牌都跟着走
  await harness.scopes.get(second.id)
  const secondToken = harness.users.createToken(second.id)
  const deleted = await harness.app.request(
    '/admin/api/users/' + second.id,
    { method: 'DELETE', headers: { cookie: harness.cookie } },
    fakeEnv
  )
  assert.equal(deleted.status, 200)
  const afterDelete = (await deleted.json()) as UsersResponse
  assert.deepEqual(
    afterDelete.users.map((user) => user.name),
    ['新甲']
  )
  assert.equal(harness.users.userIdFromToken(secondToken), null)
  assert.equal(existsSync(userDir(harness.dataDir, second.id)), false)
  assert.equal(harness.managers.get(second.id)?.removeAllCalls, 1)

  // 删掉最后一个用户，前台回到不需要登录
  const last = await harness.app.request(
    '/admin/api/users/' + first.id,
    { method: 'DELETE', headers: { cookie: harness.cookie } },
    fakeEnv
  )
  assert.equal(last.status, 200)
  assert.deepEqual(await last.json(), { loginRequired: false, users: [] })
  await harness.close()
})

test('删除用户时 purge 失败返回 500，说明用户已经删了和是哪一步', async () => {
  const harness = await makeHarness({ failingPurge: true })
  const added = await harness.app.request(
    '/admin/api/users',
    postJson({ name: '甲', password: 'password-a' }, { cookie: harness.cookie }),
    fakeEnv
  )
  assert.equal(added.status, 200)
  const id = harness.users.list()[0]?.id
  assert.ok(id)
  const token = harness.users.createToken(id)

  const response = await harness.app.request(
    '/admin/api/users/' + id,
    { method: 'DELETE', headers: { cookie: harness.cookie } },
    fakeEnv
  )
  assert.equal(response.status, 500)
  const body = (await response.json()) as { error: { message: string } }
  assert.match(body.error.message, /用户已删除，但/)
  assert.match(body.error.message, /沙箱容器失败/)
  // 用户确实已经从列表里去掉，令牌也不再有效
  assert.deepEqual(harness.users.list(), [])
  assert.equal(harness.users.userIdFromToken(token), null)
  await harness.close()
})

test('PUT /admin/api/config 带 auth 返回 400，不写盘', async () => {
  const harness = await makeHarness()
  const configFile = path.join(harness.dataDir, 'config.yaml')
  const response = await harness.app.request(
    '/admin/api/config',
    jsonInit('PUT', { providers: [], auth: null }, { cookie: harness.cookie }),
    fakeEnv
  )
  assert.equal(response.status, 400)
  assert.match(await response.text(), /auth/)
  assert.equal(existsSync(configFile), false)

  const withPassword = await harness.app.request(
    '/admin/api/config',
    jsonInit(
      'PUT',
      { providers: [], auth: { enabled: true, password: { mode: 'inline', value: 'leak-me' } } },
      { cookie: harness.cookie }
    ),
    fakeEnv
  )
  assert.equal(withPassword.status, 400)
  const text = await withPassword.text()
  assert.equal(text.includes('leak-me'), false)
  await harness.close()
})
