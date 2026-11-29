import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import {
  HISTORY_FALLBACK_REWRITES,
  SESSION_PAGE_PATTERN,
  isSessionId,
  parseSessionPath,
  sessionPath,
} from '../../shared/route.ts'

test('根路径是新对话', () => {
  assert.deepEqual(parseSessionPath('/'), { kind: 'new' })
})

test('合法的 /s/<会话 id> 打开这份会话', () => {
  assert.deepEqual(parseSessionPath('/s/mx1quw03-byt48o5vsjo'), {
    kind: 'session',
    id: 'mx1quw03-byt48o5vsjo',
  })
  assert.deepEqual(parseSessionPath('/s/a'), { kind: 'session', id: 'a' })
  assert.deepEqual(parseSessionPath('/s/A0_.-'), { kind: 'session', id: 'A0_.-' })
})

test('会话 id 最长 128 个字符，以字母或数字开头', () => {
  const longest = 'a'.repeat(128)
  assert.deepEqual(parseSessionPath(`/s/${longest}`), { kind: 'session', id: longest })
  assert.equal(isSessionId(longest), true)
  assert.equal(isSessionId('a'.repeat(129)), false)
  assert.deepEqual(parseSessionPath(`/s/${'a'.repeat(129)}`), { kind: 'invalid' })

  for (const id of ['', '-abc', '_abc', '.abc', 'abc$', '中文', 'a/b']) {
    assert.equal(isSessionId(id), false, id)
  }
})

test('/s/ 下不合法的 id 仍然算会话路由，解析成 invalid', () => {
  assert.deepEqual(parseSessionPath('/s/'), { kind: 'invalid' })
  assert.deepEqual(parseSessionPath('/s/-abc'), { kind: 'invalid' })
  assert.deepEqual(parseSessionPath('/s/%2e%2e'), { kind: 'invalid' })
})

test('其他路径不归前端管', () => {
  for (const pathname of ['/foo', '/s/a/b', '/s/a/', '/static/js/app.js', '/index.html']) {
    assert.deepEqual(parseSessionPath(pathname), { kind: 'other' }, pathname)
  }
})

test('会话地址按 id 生成', () => {
  assert.equal(sessionPath('mx1quw03-byt48o5vsjo'), '/s/mx1quw03-byt48o5vsjo')
})

test('开发服务器只把合法的会话地址回退到 index.html', () => {
  const [sessionRule, otherRule] = HISTORY_FALLBACK_REWRITES
  assert.equal(sessionRule.from.source, SESSION_PAGE_PATTERN.source)
  assert.equal(sessionRule.to, '/index.html')
  assert.equal(sessionRule.from.test('/s/abc'), true)
  assert.equal(sessionRule.from.test('/s/-abc'), false)
  assert.equal(sessionRule.from.test('/s/abc/x'), false)
  assert.equal(sessionRule.from.test('/foo'), false)

  // 其他路径原样还回去：开发服务器照常找文件，找不到就是 404
  assert.equal(otherRule.from.test('/foo'), true)
  assert.equal(typeof otherRule.to, 'function')
  if (typeof otherRule.to === 'function') {
    assert.equal(otherRule.to({ parsedUrl: { pathname: '/foo' } }), '/foo')
    assert.equal(otherRule.to({ parsedUrl: { pathname: null } }), '/')
  }
})
