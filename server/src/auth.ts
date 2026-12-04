import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/** 口令比对、无状态会话令牌、Cookie 属性、登录限速。 */

export const SESSION_COOKIE = 'chatbot_session'
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000

/** 令牌里的身份：登录用户的 id，或者管理员的 admin。 */
export const ADMIN_SUBJECT = 'admin'

/** 身份在令牌的第一段里；用户 id 都在这个字符集里，管理员是 admin。 */
const SUBJECT_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest()

/** 两边都先取 SHA-256，长度固定后再比，避免长度泄露。 */
export const verifyPassword = (input: string, password: string): boolean =>
  timingSafeEqual(digest(input), digest(password))

const sign = (secret: string, payload: string): string =>
  createHmac('sha256', Buffer.from(secret, 'utf8')).update(payload, 'utf8').digest('base64url')

const encodePart = (value: string): string => Buffer.from(value, 'utf8').toString('base64url')

/** base64url 解码；不是合法 UTF-8 时照样可能得到字节，交给后面的格式检查。 */
const decodePart = (value: string): string => Buffer.from(value, 'base64url').toString('utf8')

const signatureMatches = (expected: string, actual: string): boolean => {
  const expectedBuffer = Buffer.from(expected, 'utf8')
  const actualBuffer = Buffer.from(actual, 'utf8')
  return (
    expectedBuffer.length === actualBuffer.length && timingSafeEqual(expectedBuffer, actualBuffer)
  )
}

/**
 * 身份.过期时间戳.随机串.HMAC-SHA256(密钥, "身份.过期时间戳.随机串")，四段都 base64url。
 * 无状态，后端重启后旧 Cookie 仍然有效；验签成功后返回的身份必须和调用方预期的一致。
 */
export const createSessionToken = (
  secret: string,
  subject: string,
  now: number = Date.now()
): string => {
  const expires = String(now + SESSION_TTL_MS)
  const nonce = randomBytes(18).toString('base64url')
  const signature = sign(secret, `${subject}.${expires}.${nonce}`)
  return [encodePart(subject), encodePart(expires), encodePart(nonce), signature].join('.')
}

/** 只解析不验签的身份，用来按用户挑选密钥；没通过格式检查时返回 null。 */
export const readSessionSubject = (token: string | undefined): string | null => {
  if (!token) {
    return null
  }
  const parts = token.split('.')
  if (parts.length !== 4 || parts[0] === '') {
    return null
  }
  const subject = decodePart(parts[0])
  return SUBJECT_PATTERN.test(subject) ? subject : null
}

export const verifySessionToken = (
  token: string | undefined,
  secret: string,
  now: number = Date.now()
): string | null => {
  if (!token) {
    return null
  }
  const parts = token.split('.')
  if (parts.length !== 4) {
    return null
  }
  const subject = decodePart(parts[0])
  const expiresText = decodePart(parts[1])
  const nonce = decodePart(parts[2])
  if (!SUBJECT_PATTERN.test(subject) || !/^\d+$/.test(expiresText) || nonce === '') {
    return null
  }
  if (!signatureMatches(sign(secret, `${subject}.${expiresText}.${nonce}`), parts[3])) {
    return null
  }
  return Number(expiresText) > now ? subject : null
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
