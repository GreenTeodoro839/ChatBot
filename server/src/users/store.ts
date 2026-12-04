import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { UserSummary } from '../../../shared/users.ts'
import { createSessionToken, readSessionSubject, verifySessionToken } from '../auth.ts'
import { ConfigError } from '../config.ts'
import {
  derivePassword,
  HASH_BYTES,
  isHexBytes,
  normalizePassword,
  passwordMatches,
  SALT_BYTES,
} from '../passwords.ts'
import { isRecord } from '../values.ts'
import { isUserId, newUserId } from './ids.ts'

/**
 * 登录用户。<dataDir>/users.json 是唯一的来源，启动时同步读一次：
 * 文件不存在就是没有用户；读不出来、格式不对或 id 非法时抛 ConfigError，
 * 后端不启动，也不写盘。口令只存 scrypt 的盐和哈希，任何接口都不返回它们。
 * 规则见 doc/plan/29-multi-user.md。
 */

const USERS_FILE = 'users.json'
const USERS_VERSION = 1

export type UserStoreResult =
  | { ok: true; users: UserSummary[] }
  | { ok: false; status: 400 | 404; message: string }

export type UserStore = {
  /** 按添加先后排列；不含盐和哈希 */
  list: () => UserSummary[]
  count: () => number
  /** 逐个用 scrypt 比对，第一个匹配的用户；口令为空或没有用户时返回 null */
  authenticate: (password: string) => UserSummary | null
  /** 给这个用户签一个 30 天的令牌；用户不存在时抛错 */
  createToken: (userId: string, now?: number) => string
  /** 令牌有效且用户还在时返回用户 id；其他情况返回 null */
  userIdFromToken: (token: string | undefined, now?: number) => string | null
  add: (input: { name: string; password: string }) => Promise<UserStoreResult>
  rename: (id: string, name: string) => Promise<UserStoreResult>
  setPassword: (id: string, password: string) => Promise<UserStoreResult>
  remove: (id: string) => Promise<UserStoreResult>
}

export type UserStoreOptions = {
  dataDir: string
  now?: () => number
}

type UserEntry = {
  id: string
  name: string
  createdAt: number
  salt: Buffer
  hash: Buffer
  /** 令牌密钥用的小写十六进制；改口令和删除用户后旧令牌自然失效 */
  hashHex: string
}

const summaryOf = (user: UserEntry): UserSummary => ({
  id: user.id,
  name: user.name,
  createdAt: user.createdAt,
})

/** 每个用户的令牌密钥；口令变了哈希就变，旧令牌全部失效。 */
const userSecret = (user: UserEntry): string => `chat-user:${user.id}:${user.hashHex}`

const isTimestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const usersFileError = (file: string, reason: string): ConfigError =>
  new ConfigError(`用户文件 ${file} ${reason}`)

/** 读出并校验文件；文件不存在时返回空列表。 */
const readUsersFile = (file: string): UserEntry[] => {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return []
    }
    throw usersFileError(file, '读不出来')
  }

  let document: unknown
  try {
    document = JSON.parse(text) as unknown
  } catch {
    throw usersFileError(file, '不是合法的 JSON')
  }
  if (!isRecord(document)) {
    throw usersFileError(file, '的格式不对，需要 { version, users }')
  }
  if (document.version !== USERS_VERSION) {
    throw usersFileError(
      file,
      `的版本 ${String(document.version)} 不支持，需要 version: ${USERS_VERSION}`
    )
  }
  if (!Array.isArray(document.users)) {
    throw usersFileError(file, '的 users 必须是数组')
  }

  const users: UserEntry[] = []
  const seen = new Set<string>()
  for (let index = 0; index < document.users.length; index += 1) {
    const value: unknown = document.users[index]
    const label = `的第 ${index + 1} 个用户`
    if (!isRecord(value)) {
      throw usersFileError(file, `${label}不是对象`)
    }
    if (typeof value.id !== 'string' || !isUserId(value.id)) {
      throw usersFileError(file, `${label}的 id 不合法`)
    }
    if (seen.has(value.id)) {
      throw usersFileError(file, `里的用户 id ${value.id} 重复`)
    }
    seen.add(value.id)
    if (typeof value.name !== 'string' || value.name.trim() === '') {
      throw usersFileError(file, `里的用户 ${value.id} 缺少名称`)
    }
    if (!isTimestamp(value.createdAt)) {
      throw usersFileError(file, `里的用户 ${value.id} 的 createdAt 不是数字`)
    }
    if (
      typeof value.salt !== 'string' ||
      !isHexBytes(value.salt, SALT_BYTES) ||
      typeof value.hash !== 'string' ||
      !isHexBytes(value.hash, HASH_BYTES)
    ) {
      throw usersFileError(file, `里的用户 ${value.id} 的盐或哈希不对`)
    }
    const hashHex = value.hash.toLowerCase()
    users.push({
      id: value.id,
      name: value.name.trim(),
      createdAt: value.createdAt,
      salt: Buffer.from(value.salt, 'hex'),
      hash: Buffer.from(hashHex, 'hex'),
      hashHex,
    })
  }
  return users
}

export const createUserStore = (options: UserStoreOptions): UserStore => {
  const now = options.now ?? Date.now
  const file = path.join(options.dataDir, USERS_FILE)
  let users = readUsersFile(file)

  /** 先写临时文件再改名；0600 权限，中途失败不会留下半个 users.json。 */
  const writeUsers = async (next: readonly UserEntry[]): Promise<void> => {
    const document = {
      version: USERS_VERSION,
      users: next.map((user) => ({
        id: user.id,
        name: user.name,
        createdAt: user.createdAt,
        salt: user.salt.toString('hex'),
        hash: user.hashHex,
      })),
    }
    await mkdir(options.dataDir, { recursive: true })
    const temporary = `${file}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
    try {
      await writeFile(temporary, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 })
      await chmod(temporary, 0o600)
      await rename(temporary, file)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
  }

  // 写操作排队执行：两个请求同时到达时也按顺序读、改、写，不会互相覆盖。
  let chain: Promise<void> = Promise.resolve()
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const result = chain.then(work)
    chain = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  /** 在队列里执行一次修改：先写盘，成功后才换内存里的列表。 */
  const mutate = (
    build: (
      current: readonly UserEntry[]
    ) => { ok: false; status: 400 | 404; message: string } | { ok: true; next: UserEntry[] }
  ): Promise<UserStoreResult> =>
    serialized(async () => {
      const outcome = build(users)
      if (!outcome.ok) {
        return outcome
      }
      await writeUsers(outcome.next)
      users = outcome.next
      return { ok: true, users: users.map(summaryOf) }
    })

  const find = (id: string): UserEntry | undefined => users.find((user) => user.id === id)

  /** 别的用户用了同一个口令时返回那个人；exceptId 是自己时跳过。 */
  const passwordOwner = (
    list: readonly UserEntry[],
    password: string,
    exceptId?: string
  ): UserEntry | undefined =>
    list.find((user) => user.id !== exceptId && passwordMatches(password, user.salt, user.hash))

  return {
    list: () => users.map(summaryOf),
    count: () => users.length,
    authenticate: (password) => {
      const value = normalizePassword(password)
      if (value === '' || users.length === 0) {
        return null
      }
      for (const user of users) {
        if (passwordMatches(value, user.salt, user.hash)) {
          return summaryOf(user)
        }
      }
      return null
    },
    createToken: (userId, at = now()) => {
      const user = find(userId)
      if (user === undefined) {
        throw new Error(`用户 ${userId} 不存在`)
      }
      return createSessionToken(userSecret(user), user.id, at)
    },
    userIdFromToken: (token, at = now()) => {
      const subject = readSessionSubject(token)
      if (subject === null) {
        return null
      }
      const user = find(subject)
      if (user === undefined) {
        return null
      }
      return verifySessionToken(token, userSecret(user), at) === subject ? subject : null
    },
    add: (input) =>
      mutate((current) => {
        const name = input.name.trim()
        if (name === '') {
          return { ok: false, status: 400, message: '名称不能为空' }
        }
        const password = normalizePassword(input.password)
        if (password === '') {
          return { ok: false, status: 400, message: '登录口令不能为空' }
        }
        const owner = passwordOwner(current, password)
        if (owner !== undefined) {
          return {
            ok: false,
            status: 400,
            message: `口令和用户「${owner.name}」的相同，请换一个`,
          }
        }
        const salt = randomBytes(SALT_BYTES)
        const hash = derivePassword(password, salt)
        const id = newUserId(new Set(current.map((user) => user.id)))
        return {
          ok: true,
          next: [
            ...current,
            { id, name, createdAt: now(), salt, hash, hashHex: hash.toString('hex') },
          ],
        }
      }),
    rename: (id, nextName) =>
      mutate((current) => {
        const name = nextName.trim()
        if (name === '') {
          return { ok: false, status: 400, message: '名称不能为空' }
        }
        if (!current.some((user) => user.id === id)) {
          return { ok: false, status: 404, message: '用户不存在' }
        }
        return {
          ok: true,
          next: current.map((user) => (user.id === id ? { ...user, name } : user)),
        }
      }),
    setPassword: (id, nextPassword) =>
      mutate((current) => {
        if (!current.some((user) => user.id === id)) {
          return { ok: false, status: 404, message: '用户不存在' }
        }
        const password = normalizePassword(nextPassword)
        if (password === '') {
          return { ok: false, status: 400, message: '登录口令不能为空' }
        }
        const owner = passwordOwner(current, password, id)
        if (owner !== undefined) {
          return {
            ok: false,
            status: 400,
            message: `口令和用户「${owner.name}」的相同，请换一个`,
          }
        }
        const salt = randomBytes(SALT_BYTES)
        const hash = derivePassword(password, salt)
        return {
          ok: true,
          next: current.map((user) =>
            user.id === id ? { ...user, salt, hash, hashHex: hash.toString('hex') } : user
          ),
        }
      }),
    remove: (id) =>
      mutate((current) =>
        current.some((user) => user.id === id)
          ? { ok: true, next: current.filter((user) => user.id !== id) }
          : { ok: false, status: 404, message: '用户不存在' }
      ),
  }
}
