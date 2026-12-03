import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  createSessionToken,
  readCookie,
  SESSION_TTL_MS,
  verifyPassword,
  verifySessionToken,
} from '../auth.ts'
import { ConfigError } from '../config.ts'

/**
 * 管理后台自己的鉴权，和聊天用的 chatbot_session 完全隔离：
 * 独立的 Cookie、独立的签名密钥、独立的登录限速在路由层。
 */

export const ADMIN_COOKIE = 'chatbot_admin'
export const ADMIN_COOKIE_PATH = '/admin'
export const ADMIN_MIN_PASSWORD_LENGTH = 6

/** 管理员口令的来源：环境变量、dataDir/admin.json，或者还没设置。 */
export type AdminPasswordSource = 'env' | 'file' | 'uninitialized'

export type AdminAuthStatus = {
  setupRequired: boolean
  loggedIn: boolean
  passwordSource: AdminPasswordSource
}

export type AdminAuthSuccess = { ok: true; token: string }
export type AdminAuthFailure = { ok: false; status: 400 | 401 | 409; message: string }
export type AdminAuthResult = AdminAuthSuccess | AdminAuthFailure

export type AdminAuth = {
  init: () => Promise<void>
  status: (cookieHeader: string | undefined) => AdminAuthStatus
  isLoggedIn: (cookieHeader: string | undefined) => boolean
  setup: (password: string) => Promise<AdminAuthResult>
  login: (password: string) => AdminAuthResult
  changePassword: (currentPassword: string, newPassword: string) => Promise<AdminAuthResult>
}

export type AdminAuthOptions = {
  dataDir: string
  env?: NodeJS.ProcessEnv
  now?: () => number
}

type StoredPassword = {
  version: 1
  /** 16 字节盐的十六进制 */
  salt: string
  /** scrypt 派生出的 32 字节哈希的十六进制 */
  hash: string
}

type AdminState =
  | { source: 'uninitialized' }
  | { source: 'env'; password: string; secret: string }
  | { source: 'file'; salt: Buffer; hash: Buffer; hashHex: string; secret: string }

const ADMIN_FILE = 'admin.json'
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 } as const
const SCRYPT_KEY_LENGTH = 32
const SALT_BYTES = 16

const stateOfUninitialized = (): AdminState => ({ source: 'uninitialized' })

const envSecret = (password: string): string => `admin-env:${password}`
const fileSecret = (hashHex: string): string => `admin-file:${hashHex}`

const hexPattern = (bytes: number): RegExp => new RegExp(`^[0-9a-fA-F]{${bytes * 2}}$`)

const isStoredPassword = (value: unknown): value is StoredPassword => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const record = value as Record<string, unknown>
  return (
    record.version === 1 &&
    typeof record.salt === 'string' &&
    hexPattern(SALT_BYTES).test(record.salt) &&
    typeof record.hash === 'string' &&
    hexPattern(SCRYPT_KEY_LENGTH).test(record.hash)
  )
}

const derive = (password: string, salt: Buffer): Buffer =>
  scryptSync(password, salt, SCRYPT_KEY_LENGTH, SCRYPT_OPTIONS)

const matchesStoredPassword = (password: string, salt: Buffer, hash: Buffer): boolean => {
  try {
    return timingSafeEqual(derive(password, salt), hash)
  } catch {
    return false
  }
}

const normalizePassword = (value: string): string => value.trim()

/** 临时文件写在目标旁边，chmod 之后再 rename，避免留下宽权限的文件。 */
const writeAdminFileAtomic = async (filePath: string, content: string): Promise<void> => {
  await mkdir(path.dirname(filePath), { recursive: true })
  const temporary = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
  await writeFile(temporary, content, { mode: 0o600 })
  await chmod(temporary, 0o600)
  await rename(temporary, filePath)
}

const validateNewPassword = (password: string): AdminAuthFailure | null => {
  if (password === '') {
    return { ok: false, status: 400, message: '管理员密码不能为空' }
  }
  if (password.length < ADMIN_MIN_PASSWORD_LENGTH) {
    return {
      ok: false,
      status: 400,
      message: `管理员密码至少 ${ADMIN_MIN_PASSWORD_LENGTH} 个字符`,
    }
  }
  return null
}

export const adminSessionCookie = (token: string, secure: boolean): string =>
  [
    `${ADMIN_COOKIE}=${token}`,
    `Path=${ADMIN_COOKIE_PATH}`,
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    ...(secure ? ['Secure'] : []),
  ].join('; ')

export const clearAdminSessionCookie = (secure: boolean): string =>
  [
    `${ADMIN_COOKIE}=`,
    `Path=${ADMIN_COOKIE_PATH}`,
    'HttpOnly',
    'SameSite=Strict',
    'Max-Age=0',
    ...(secure ? ['Secure'] : []),
  ].join('; ')

export const createAdminAuth = (options: AdminAuthOptions): AdminAuth => {
  const env = options.env ?? process.env
  const now = options.now ?? Date.now
  const filePath = path.join(options.dataDir, ADMIN_FILE)
  let state: AdminState = stateOfUninitialized()
  // 写入串行化：两个保存请求同时到达时按顺序落盘，测试和后台按钮都更省心。
  let chain: Promise<void> = Promise.resolve()

  const readEnvPassword = async (): Promise<string | null> => {
    const direct = env.ADMIN_PASSWORD?.trim() ?? ''
    if (direct !== '') {
      return direct
    }
    const fileName = env.ADMIN_PASSWORD_FILE
    if (fileName === undefined || fileName.trim() === '') {
      return null
    }
    let text: string
    try {
      text = await readFile(path.resolve(fileName), 'utf8')
    } catch {
      throw new ConfigError(`无法读取 ADMIN_PASSWORD_FILE 指向的文件 ${path.resolve(fileName)}`)
    }
    const password = text.trim()
    if (password === '') {
      throw new ConfigError(`ADMIN_PASSWORD_FILE 指向的文件 ${path.resolve(fileName)} 是空的`)
    }
    return password
  }

  const readStoredPassword = async (): Promise<StoredPassword | null> => {
    let text: string
    try {
      text = await readFile(filePath, 'utf8')
    } catch {
      return null
    }
    let value: unknown
    try {
      value = JSON.parse(text) as unknown
    } catch {
      return null
    }
    return isStoredPassword(value) ? value : null
  }

  const init = async (): Promise<void> => {
    const password = await readEnvPassword()
    if (password !== null) {
      state = { source: 'env', password, secret: envSecret(password) }
      return
    }
    const stored = await readStoredPassword()
    if (stored !== null) {
      const salt = Buffer.from(stored.salt, 'hex')
      const hash = Buffer.from(stored.hash, 'hex')
      state = {
        source: 'file',
        salt,
        hash,
        hashHex: stored.hash.toLowerCase(),
        secret: fileSecret(stored.hash.toLowerCase()),
      }
      return
    }
    state = stateOfUninitialized()
  }

  const verify = (password: string): boolean => {
    if (state.source === 'env') {
      return verifyPassword(password, state.password)
    }
    if (state.source === 'file') {
      return matchesStoredPassword(password, state.salt, state.hash)
    }
    return false
  }

  const tokenOf = (): string | null => {
    if (state.source === 'uninitialized') {
      return null
    }
    return createSessionToken(state.secret, now())
  }

  const isLoggedIn = (cookieHeader: string | undefined): boolean => {
    if (state.source === 'uninitialized') {
      return false
    }
    const token = readCookie(cookieHeader, ADMIN_COOKIE)
    return verifySessionToken(token, state.secret, now())
  }

  /** 写一份新的 admin.json 并切换状态，返回新令牌。调用方已经串行化过。 */
  const writePassword = async (password: string): Promise<AdminAuthSuccess> => {
    const salt = randomBytes(SALT_BYTES)
    const hash = derive(password, salt)
    const hashHex = hash.toString('hex')
    const stored: StoredPassword = {
      version: 1,
      salt: salt.toString('hex'),
      hash: hashHex,
    }
    await writeAdminFileAtomic(filePath, `${JSON.stringify(stored)}\n`)
    state = { source: 'file', salt, hash, hashHex, secret: fileSecret(hashHex) }
    const token = tokenOf()
    if (token === null) {
      throw new Error('写入管理员密码后状态异常')
    }
    return { ok: true, token }
  }

  return {
    init,
    status: (cookieHeader) => ({
      setupRequired: state.source === 'uninitialized',
      loggedIn: isLoggedIn(cookieHeader),
      passwordSource: state.source,
    }),
    isLoggedIn,
    setup: async (password) => {
      if (state.source !== 'uninitialized') {
        return { ok: false, status: 409, message: '管理员密码已经设置过' }
      }
      const value = normalizePassword(password)
      const problem = validateNewPassword(value)
      if (problem !== null) {
        return problem
      }
      const task = chain.then(async (): Promise<AdminAuthResult> => {
        if (state.source !== 'uninitialized') {
          return { ok: false, status: 409, message: '管理员密码已经设置过' }
        }
        return writePassword(value)
      })
      chain = task.then(
        () => undefined,
        () => undefined
      )
      return task
    },
    login: (password) => {
      if (state.source === 'uninitialized') {
        return { ok: false, status: 409, message: '管理员密码还没有设置，请先完成初始化' }
      }
      if (!verify(normalizePassword(password))) {
        return { ok: false, status: 401, message: '管理员密码错误' }
      }
      const token = tokenOf()
      return token === null
        ? { ok: false, status: 409, message: '管理员密码还没有设置，请先完成初始化' }
        : { ok: true, token }
    },
    changePassword: async (currentPassword, newPassword) => {
      if (state.source === 'env') {
        return {
          ok: false,
          status: 400,
          message: '管理员密码由环境变量提供，不能在这里修改',
        }
      }
      if (state.source === 'uninitialized') {
        return { ok: false, status: 409, message: '管理员密码还没有设置，请先完成初始化' }
      }
      if (!verify(normalizePassword(currentPassword))) {
        return { ok: false, status: 401, message: '当前管理员密码错误' }
      }
      const value = normalizePassword(newPassword)
      const problem = validateNewPassword(value)
      if (problem !== null) {
        return problem
      }
      const task = chain.then(async (): Promise<AdminAuthResult> => {
        if (state.source === 'env') {
          return {
            ok: false,
            status: 400,
            message: '管理员密码由环境变量提供，不能在这里修改',
          }
        }
        if (state.source === 'uninitialized') {
          return { ok: false, status: 409, message: '管理员密码还没有设置，请先完成初始化' }
        }
        return writePassword(value)
      })
      chain = task.then(
        () => undefined,
        () => undefined
      )
      return task
    },
  }
}
