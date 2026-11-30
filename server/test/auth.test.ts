import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  clearSessionCookie,
  createLoginLimiter,
  createSessionToken,
  readBearerToken,
  readCookie,
  SESSION_COOKIE,
  sessionCookie,
  SESSION_TTL_MS,
  verifyPassword,
  verifySessionToken,
} from '../src/auth.ts'

test('口令比对：正确通过，错误不通过', () => {
  assert.equal(verifyPassword('secret', 'secret'), true)
  assert.equal(verifyPassword('secret', 'secreT'), false)
  assert.equal(verifyPassword('', 'secret'), false)
  assert.equal(verifyPassword('secret', ''), false)
})

test('会话令牌无状态有效：不需要共享内存，重启后照样能用', () => {
  const token = createSessionToken('secret', 1000)
  assert.equal(verifySessionToken(token, 'secret', 2000), true)
  // 另一个进程只知道口令，也能验证
  assert.equal(verifySessionToken(token, 'secret', SESSION_TTL_MS + 500), true)
})

test('会话令牌 30 天后过期', () => {
  const now = 1_000_000
  const token = createSessionToken('secret', now)
  assert.equal(verifySessionToken(token, 'secret', now + SESSION_TTL_MS - 1), true)
  assert.equal(verifySessionToken(token, 'secret', now + SESSION_TTL_MS + 1), false)
})

test('换口令、改令牌都验证不过', () => {
  const token = createSessionToken('secret', 1000)
  assert.equal(verifySessionToken(token, 'other', 2000), false)
  const parts = token.split('.')
  const tampered = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -2)}xx`
  assert.equal(verifySessionToken(tampered, 'secret', 2000), false)
  assert.equal(verifySessionToken(parts[0], 'secret', 2000), false)
  assert.equal(verifySessionToken('', 'secret', 2000), false)
  assert.equal(verifySessionToken(undefined, 'secret', 2000), false)
})

test('令牌三段都是 base64url', () => {
  const token = createSessionToken('secret', 1000)
  const parts = token.split('.')
  assert.equal(parts.length, 3)
  for (const part of parts) {
    assert.match(part, /^[A-Za-z0-9_-]+$/)
  }
})

test('HTTP 下的 Cookie 没有 Secure', () => {
  const cookie = sessionCookie('token', false)
  assert.match(cookie, new RegExp(`^${SESSION_COOKIE}=token`))
  assert.match(cookie, /HttpOnly/)
  assert.match(cookie, /SameSite=Strict/)
  assert.match(cookie, /Path=\//)
  assert.match(cookie, /Max-Age=2592000/)
  assert.doesNotMatch(cookie, /Secure/)
})

test('HTTPS 下的 Cookie 带 Secure', () => {
  const cookie = sessionCookie('token', true)
  assert.match(cookie, /; Secure/)
  assert.equal(clearSessionCookie(true).endsWith('; Secure'), true)
  assert.equal(clearSessionCookie(false).includes('Secure'), false)
  assert.match(clearSessionCookie(false), /Max-Age=0/)
})

test('从 Cookie 头里取值', () => {
  assert.equal(readCookie(`a=1; ${SESSION_COOKIE}=xyz; b=2`, SESSION_COOKIE), 'xyz')
  assert.equal(readCookie(`${SESSION_COOKIE}=xyz`, SESSION_COOKIE), 'xyz')
  assert.equal(readCookie('a=1', SESSION_COOKIE), undefined)
  assert.equal(readCookie(undefined, SESSION_COOKIE), undefined)
})

test('从 Authorization 头里取 Bearer 令牌', () => {
  assert.equal(readBearerToken('Bearer abc.def.ghi'), 'abc.def.ghi')
  assert.equal(readBearerToken('bearer abc'), 'abc')
  assert.equal(readBearerToken('BeArEr abc'), 'abc')
  assert.equal(readBearerToken('  Bearer   abc  '), 'abc')
  assert.equal(readBearerToken('Bearer\tabc'), 'abc')
  assert.equal(readBearerToken(undefined), undefined)
  assert.equal(readBearerToken(''), undefined)
  assert.equal(readBearerToken('Bearer'), undefined)
  assert.equal(readBearerToken('Bearer   '), undefined)
  assert.equal(readBearerToken('Basic abc'), undefined)
  assert.equal(readBearerToken('Bearer a b'), undefined)
  assert.equal(readBearerToken('abc'), undefined)
})

test('登录限速：10 分钟内 10 次失败后拒绝，窗口过去后恢复', () => {
  let now = 0
  const limiter = createLoginLimiter({ now: () => now })
  for (let index = 0; index < 10; index += 1) {
    assert.equal(limiter.isLimited('1.2.3.4'), false)
    limiter.recordFailure('1.2.3.4')
  }
  assert.equal(limiter.isLimited('1.2.3.4'), true)
  assert.equal(limiter.isLimited('5.6.7.8'), false)
  now = 10 * 60 * 1000
  assert.equal(limiter.isLimited('1.2.3.4'), false)
})

test('登录限速：登录成功后清零', () => {
  const limiter = createLoginLimiter()
  limiter.recordFailure('1.2.3.4')
  limiter.reset('1.2.3.4')
  assert.equal(limiter.isLimited('1.2.3.4'), false)
})
