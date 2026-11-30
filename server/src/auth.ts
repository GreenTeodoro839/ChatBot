import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/** 口令比对、无状态会话令牌、Cookie 属性、登录限速。 */

export const SESSION_COOKIE = 'chatbot_session'
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000

const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest()

/** 两边都先取 SHA-256，长度固定后再比，避免长度泄露。 */
export const verifyPassword = (input: string, password: string): boolean =>
  timingSafeEqual(digest(input), digest(password))

export const sessionKey = (password: string): Buffer => digest(password)

const sign = (key: Buffer, payload: string): string =>
  createHmac('sha256', key).update(payload, 'utf8').digest('base64url')

/**
 * 过期时间戳.随机串.HMAC-SHA256(口令的 SHA-256, "过期时间戳.随机串")，三段都 base64url。
 * 无状态，后端重启后旧 Cookie 仍然有效。
 */
export const createSessionToken = (password: string, now: number = Date.now()): string => {
  const expires = String(now + SESSION_TTL_MS)
  const nonce = randomBytes(18).toString('base64url')
  const payload = `${expires}.${nonce}`
  const signature = sign(sessionKey(password), payload)
  return [
    Buffer.from(expires, 'utf8').toString('base64url'),
    Buffer.from(nonce, 'utf8').toString('base64url'),
    signature,
  ].join('.')
}

export const verifySessionToken = (
  token: string | undefined,
  password: string,
  now: number = Date.now()
): boolean => {
  if (!token) {
    return false
  }
  const parts = token.split('.')
  if (parts.length !== 3) {
    return false
  }
  const expiresText = Buffer.from(parts[0], 'base64url').toString('utf8')
  const nonce = Buffer.from(parts[1], 'base64url').toString('utf8')
  if (!/^\d+$/.test(expiresText) || nonce === '') {
    return false
  }
  const expected = sign(sessionKey(password), `${expiresText}.${nonce}`)
  const actual = parts[2]
  const expectedBuffer = Buffer.from(expected, 'utf8')
  const actualBuffer = Buffer.from(actual, 'utf8')
  if (expectedBuffer.length !== actualBuffer.length) {
    return false
  }
  if (!timingSafeEqual(expectedBuffer, actualBuffer)) {
    return false
  }
  return Number(expiresText) > now
}

export const sessionCookie = (token: string, secure: boolean): string =>
  [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    ...(secure ? ['Secure'] : []),
  ].join('; ')

export const clearSessionCookie = (secure: boolean): string =>
  [
    `${SESSION_COOKIE}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    'Max-Age=0',
    ...(secure ? ['Secure'] : []),
  ].join('; ')

/** 从 Cookie 头里取一个值。 */
export const readCookie = (header: string | undefined, name: string): string | undefined => {
  if (!header) {
    return undefined
  }
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index === -1) {
      continue
    }
    if (part.slice(0, index).trim() === name) {
      return part.slice(index + 1).trim()
    }
  }
  return undefined
}

/** 从 Authorization 头里取 Bearer 令牌；scheme 大小写不敏感，允许前后空白。 */
export const readBearerToken = (header: string | undefined): string | undefined => {
  if (!header) {
    return undefined
  }
  const match = /^\s*bearer\s+(\S+)\s*$/i.exec(header)
  return match?.[1]
}

export type LoginLimiter = {
  isLimited: (address: string) => boolean
  recordFailure: (address: string) => void
  reset: (address: string) => void
}

/** 每个来源地址在时间窗口内最多失败 max 次，记在内存里。 */
export const createLoginLimiter = (
  options: { max?: number; windowMs?: number; now?: () => number } = {}
): LoginLimiter => {
  const max = options.max ?? 10
  const windowMs = options.windowMs ?? 10 * 60 * 1000
  const now = options.now ?? Date.now
  const entries = new Map<string, { count: number; since: number }>()

  const current = (address: string): { count: number; since: number } | undefined => {
    const entry = entries.get(address)
    if (!entry) {
      return undefined
    }
    if (now() - entry.since >= windowMs) {
      entries.delete(address)
      return undefined
    }
    return entry
  }

  return {
    isLimited: (address) => (current(address)?.count ?? 0) >= max,
    recordFailure: (address) => {
      const entry = current(address)
      if (entry) {
        entry.count += 1
      } else {
        entries.set(address, { count: 1, since: now() })
      }
    },
    reset: (address) => {
      entries.delete(address)
    },
  }
}
