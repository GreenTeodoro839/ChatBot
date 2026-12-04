import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { SESSION_TTL_MS } from '../src/auth.ts'
import { ConfigError } from '../src/config.ts'
import { ANONYMOUS_USER_ID, isUserId, newUserId, USER_ID_PATTERN } from '../src/users/ids.ts'
import { createUserStore, type UserStore } from '../src/users/store.ts'

/** 登录用户存储：users.json 的读取、校验、写盘和令牌。 */

const tempDirs: string[] = []

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const makeDir = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), 'chatbot-users-'))
  tempDirs.push(dir)
  return dir
}

const makeStore = (): UserStore => createUserStore({ dataDir: makeDir() })

const add = async (users: UserStore, name: string, password: string) => {
  const result = await users.add({ name, password })
  assert.equal(result.ok, true)
  return result.ok ? result.users.at(-1) : undefined
}

test('id 的规则和生成：u_ 加 12 位十六进制，default 保留', () => {
  for (let index = 0; index < 200; index += 1) {
    const id = newUserId()
    assert.match(id, /^u_[0-9a-f]{12}$/)
    assert.equal(USER_ID_PATTERN.test(id), true)
    assert.equal(isUserId(id), true)
  }
  assert.equal(isUserId('u_7f3a9c21'), true)
  assert.equal(isUserId('a'), true)
  assert.equal(isUserId('a-b_c9'), true)
  assert.equal(isUserId(ANONYMOUS_USER_ID), false)
  assert.equal(isUserId('U_ABC'), false)
  assert.equal(isUserId('_abc'), false)
  assert.equal(isUserId(''), false)
  assert.equal(isUserId(`a${'b'.repeat(64)}`), false)
  assert.equal(isUserId('a.b'), false)
  // 撞上已有的 id 时换一个
  const taken = new Set([newUserId()])
  assert.equal(taken.has(newUserId(taken)), false)
})

test('文件不存在就是没有用户，也不建文件', () => {
  const dir = makeDir()
  const users = createUserStore({ dataDir: dir })
  assert.equal(users.count(), 0)
  assert.deepEqual(users.list(), [])
  assert.equal(users.authenticate('anything'), null)
  assert.throws(() => readFileSync(path.join(dir, 'users.json')), /ENOENT/)
})

test('添加用户：users.json 权限 0600，列表不含盐和哈希，按添加先后排列', async () => {
  const dir = makeDir()
  const users = createUserStore({ dataDir: dir })
  await add(users, '甲', 'password-a')
  await add(users, '乙', 'password-b')

  const file = path.join(dir, 'users.json')
  assert.equal(statSync(file).mode & 0o777, 0o600)
  const text = readFileSync(file, 'utf8')
  assert.doesNotMatch(text, /password-a|password-b/)
  const document = JSON.parse(text) as {
    version: number
    users: { id: string; name: string; createdAt: number; salt: string; hash: string }[]
  }
  assert.equal(document.version, 1)
  assert.equal(document.users.length, 2)
  assert.match(document.users[0]?.salt ?? '', /^[0-9a-f]{32}$/)
  assert.match(document.users[0]?.hash ?? '', /^[0-9a-f]{64}$/)

  const list = users.list()
  assert.deepEqual(
    list.map((user) => user.name),
    ['甲', '乙']
  )
  for (const summary of list) {
    assert.deepEqual(Object.keys(summary).sort(), ['createdAt', 'id', 'name'])
    assert.match(summary.id, /^u_[0-9a-f]{12}$/)
    assert.equal(typeof summary.createdAt, 'number')
  }
  assert.equal(JSON.stringify(list).includes(document.users[0]?.salt ?? 'x'), false)
  assert.equal(JSON.stringify(list).includes(document.users[0]?.hash ?? 'x'), false)
})

test('口令比对：去掉首尾空白，空口令不匹配；名称和口令也去掉首尾空白', async () => {
  const users = makeStore()
  const added = await add(users, '  甲  ', '  secret-a  ')
  assert.equal(added?.name, '甲')
  assert.equal(users.authenticate('secret-a')?.name, '甲')
  assert.equal(users.authenticate('  secret-a  ')?.name, '甲')
  assert.equal(users.authenticate('secret-a ')?.name, '甲')
  assert.equal(users.authenticate('wrong'), null)
  assert.equal(users.authenticate('   '), null)
  assert.equal(users.authenticate(''), null)

  assert.deepEqual(await users.add({ name: '   ', password: 'x' }), {
    ok: false,
    status: 400,
    message: '名称不能为空',
  })
  assert.deepEqual(await users.add({ name: '乙', password: '   ' }), {
    ok: false,
    status: 400,
    message: '登录口令不能为空',
  })
})

test('口令和别的用户重复时拒绝，报错只提名字不提口令；改回自己的口令可以', async () => {
  const users = makeStore()
  const first = await add(users, '甲', 'same-password')
  assert.ok(first)

  const duplicate = await users.add({ name: '乙', password: 'same-password' })
  assert.equal(duplicate.ok, false)
  if (!duplicate.ok) {
    assert.equal(duplicate.status, 400)
    assert.match(duplicate.message, /甲/)
    assert.equal(duplicate.message.includes('same-password'), false)
  }

  // 给自己设回原来的口令不算重复
  const unchanged = await users.setPassword(first.id, 'same-password')
  assert.equal(unchanged.ok, true)
  // 改成和别人一样才被拒绝
  const second = await add(users, '乙', 'other-password')
  assert.ok(second)
  const clash = await users.setPassword(second.id, 'same-password')
  assert.equal(clash.ok, false)
  if (!clash.ok) {
    assert.match(clash.message, /甲/)
    assert.equal(clash.message.includes('same-password'), false)
  }
})

test('添加和改口令排队执行，同时来的两个请求不会互相覆盖', async () => {
  const users = makeStore()
  const results = await Promise.all([
    users.add({ name: '甲', password: 'password-a' }),
    users.add({ name: '乙', password: 'password-b' }),
  ])
  assert.deepEqual(
    results.map((result) => result.ok),
    [true, true]
  )
  assert.deepEqual(
    users.list().map((user) => user.name),
    ['甲', '乙']
  )

  // 同一个口令同时提交时只有一个成功
  const clash = await Promise.all([
    users.add({ name: '丙', password: 'same' }),
    users.add({ name: '丁', password: 'same' }),
  ])
  assert.equal(clash.filter((result) => result.ok).length, 1)
  assert.equal(clash.filter((result) => !result.ok).length, 1)
  assert.equal(users.count(), 3)
})

test('改名、改口令、删除：未知 id 是 404，空名称是 400', async () => {
  const users = makeStore()
  const user = await add(users, '甲', 'password-a')
  assert.ok(user)
  assert.deepEqual(await users.rename(user.id, '  '), {
    ok: false,
    status: 400,
    message: '名称不能为空',
  })
  assert.deepEqual(await users.rename('u_ffffffffffff', '新名字'), {
    ok: false,
    status: 404,
    message: '用户不存在',
  })
  const renamed = await users.rename(user.id, '  新名字  ')
  assert.equal(renamed.ok, true)
  assert.equal(users.list()[0]?.name, '新名字')

  assert.equal((await users.setPassword('u_ffffffffffff', 'x')).ok, false)
  assert.equal((await users.remove('u_ffffffffffff')).ok, false)
  const removed = await users.remove(user.id)
  assert.equal(removed.ok, true)
  assert.equal(users.count(), 0)
  assert.equal(users.authenticate('password-a'), null)
})

test('坏文件都以 ConfigError 退出并指名文件，不写盘', async () => {
  const cases: { label: string; content: string; pattern: RegExp }[] = [
    { label: '不是 JSON', content: '{', pattern: /不是合法的 JSON/ },
    { label: '不是对象', content: '[]', pattern: /格式不对/ },
    { label: '版本不对', content: JSON.stringify({ version: 2, users: [] }), pattern: /版本 2/ },
    {
      label: 'users 不是数组',
      content: JSON.stringify({ version: 1, users: {} }),
      pattern: /users 必须是数组/,
    },
    {
      label: 'id 非法',
      content: JSON.stringify({
        version: 1,
        users: [
          { id: 'UPPER', name: '甲', createdAt: 1, salt: '00'.repeat(16), hash: '00'.repeat(32) },
        ],
      }),
      pattern: /id 不合法/,
    },
    {
      label: '用了 default',
      content: JSON.stringify({
        version: 1,
        users: [
          { id: 'default', name: '甲', createdAt: 1, salt: '00'.repeat(16), hash: '00'.repeat(32) },
        ],
      }),
      pattern: /id 不合法/,
    },
    {
      label: 'id 重复',
      content: JSON.stringify({
        version: 1,
        users: [
          {
            id: 'u_aaaaaaaaaaaa',
            name: '甲',
            createdAt: 1,
            salt: '00'.repeat(16),
            hash: '00'.repeat(32),
          },
          {
            id: 'u_aaaaaaaaaaaa',
            name: '乙',
            createdAt: 2,
            salt: '00'.repeat(16),
            hash: '00'.repeat(32),
          },
        ],
      }),
      pattern: /id u_aaaaaaaaaaaa 重复/,
    },
    {
      label: '盐不对',
      content: JSON.stringify({
        version: 1,
        users: [
          { id: 'u_aaaaaaaaaaaa', name: '甲', createdAt: 1, salt: '00', hash: '00'.repeat(32) },
        ],
      }),
      pattern: /盐或哈希不对/,
    },
    {
      label: '哈希不对',
      content: JSON.stringify({
        version: 1,
        users: [
          { id: 'u_aaaaaaaaaaaa', name: '甲', createdAt: 1, salt: '00'.repeat(16), hash: 'zz' },
        ],
      }),
      pattern: /盐或哈希不对/,
    },
    {
      label: '名称为空',
      content: JSON.stringify({
        version: 1,
        users: [
          {
            id: 'u_aaaaaaaaaaaa',
            name: ' ',
            createdAt: 1,
            salt: '00'.repeat(16),
            hash: '00'.repeat(32),
          },
        ],
      }),
      pattern: /缺少名称/,
    },
  ]
  for (const item of cases) {
    const dir = makeDir()
    const file = path.join(dir, 'users.json')
    writeFileSync(file, item.content)
    assert.throws(
      () => createUserStore({ dataDir: dir }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError, item.label)
        assert.match(error.message, /users\.json/, item.label)
        assert.match(error.message, item.pattern, item.label)
        return true
      },
      item.label
    )
    assert.equal(readFileSync(file, 'utf8'), item.content, `${item.label}：文件被改写了`)
  }
})

test('文件读不出来时也报 ConfigError', () => {
  const dir = makeDir()
  mkdirSync(path.join(dir, 'users.json'))
  assert.throws(
    () => createUserStore({ dataDir: dir }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError)
      assert.match(error.message, /users\.json 读不出来/)
      return true
    }
  )
})

test('令牌只对签发它的用户有效，过期、篡改都失效', async () => {
  const users = makeStore()
  const first = await add(users, '甲', 'password-a')
  const second = await add(users, '乙', 'password-b')
  assert.ok(first)
  assert.ok(second)

  const now = 1_000_000
  const token = users.createToken(first.id, now)
  assert.equal(users.userIdFromToken(token, now), first.id)
  assert.equal(users.userIdFromToken(token, now + SESSION_TTL_MS - 1), first.id)
  assert.equal(users.userIdFromToken(token, now + SESSION_TTL_MS + 1), null)
  assert.equal(users.userIdFromToken(undefined, now), null)
  assert.equal(users.userIdFromToken('not-a-token', now), null)

  const parts = token.split('.')
  const tampered = `${parts[0]}.${parts[1]}.${parts[2]}.${parts[3].slice(0, -2)}xx`
  assert.equal(users.userIdFromToken(tampered, now), null)
  // 把身份换成乙，签名还是甲的
  const forged = `${Buffer.from(second.id, 'utf8').toString('base64url')}.${parts[1]}.${parts[2]}.${parts[3]}`
  assert.equal(users.userIdFromToken(forged, now), null)

  // 另一个用户的令牌不受影响
  const other = users.createToken(second.id, now)
  assert.equal(users.userIdFromToken(other, now), second.id)
})

test('改口令、删除用户后只有这个用户的令牌失效', async () => {
  const users = makeStore()
  const first = await add(users, '甲', 'password-a')
  const second = await add(users, '乙', 'password-b')
  assert.ok(first)
  assert.ok(second)
  const firstToken = users.createToken(first.id)
  const secondToken = users.createToken(second.id)

  await users.setPassword(first.id, 'password-a2')
  assert.equal(users.userIdFromToken(firstToken), null)
  assert.equal(users.userIdFromToken(secondToken), second.id)
  assert.equal(users.authenticate('password-a'), null)
  assert.equal(users.authenticate('password-a2')?.id, first.id)

  await users.remove(second.id)
  assert.equal(users.userIdFromToken(secondToken), null)
  // 已经被删掉的用户不能再签发令牌
  assert.throws(() => users.createToken(second.id), /不存在/)
})

test('重新打开文件后用户、口令和令牌都还在', async () => {
  const dir = makeDir()
  const users = createUserStore({ dataDir: dir })
  const user = await add(users, '甲', 'password-a')
  assert.ok(user)
  const token = users.createToken(user.id)

  const reopened = createUserStore({ dataDir: dir })
  assert.deepEqual(reopened.list(), users.list())
  assert.equal(reopened.authenticate('password-a')?.id, user.id)
  assert.equal(reopened.userIdFromToken(token), user.id)
})
