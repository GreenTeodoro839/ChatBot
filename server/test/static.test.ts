import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import {
  isSessionPagePath,
  resolveStaticPath,
  staticCacheControl,
  withRootBase,
} from '../src/http/static.ts'

const root = mkdtempSync(path.join(tmpdir(), 'chatbot-static-'))
mkdirSync(path.join(root, 'static/js'), { recursive: true })
mkdirSync(path.join(root, 'empty'), { recursive: true })
writeFileSync(path.join(root, 'index.html'), '<!doctype html>')
writeFileSync(path.join(root, 'static/js/app.js'), 'export {}')

after(() => {
  rmSync(root, { recursive: true, force: true })
})

test('/ 映射到 index.html', () => {
  assert.equal(resolveStaticPath(root, '/'), path.join(root, 'index.html'))
})

test('/ 开头的路径映射到 root 内的文件', () => {
  assert.equal(resolveStaticPath(root, '/static/js/app.js'), path.join(root, 'static/js/app.js'))
})

test('文件不存在时返回 null', () => {
  assert.equal(resolveStaticPath(root, '/missing.js'), null)
})

test('目录返回 null', () => {
  assert.equal(resolveStaticPath(root, '/empty'), null)
})

test('越出 root 的路径返回 null', () => {
  assert.equal(resolveStaticPath(root, '/../secret'), null)
  assert.equal(resolveStaticPath(root, '/%2e%2e/secret'), null)
})

test('编码非法的路径返回 null', () => {
  assert.equal(resolveStaticPath(root, '/%'), null)
})

test('/s/<合法会话 id> 是前端路由', () => {
  assert.equal(isSessionPagePath('/s/mx1quw03-byt48o5vsjo'), true)
  assert.equal(isSessionPagePath('/s/a'), true)
  assert.equal(isSessionPagePath('/s/-abc'), false)
  assert.equal(isSessionPagePath('/s/'), false)
  assert.equal(isSessionPagePath('/s/a/b'), false)
  assert.equal(isSessionPagePath('/static/js/missing.js'), false)
  assert.equal(isSessionPagePath('/'), false)
})

test('/s/<id> 的首页补上根目录 base，/ 的原样', () => {
  assert.equal(
    withRootBase('<html><head><meta></head></html>'),
    '<html><head><base href="/"><meta></head></html>'
  )
  assert.equal(withRootBase('<html><body></body></html>'), '<html><body></body></html>')
})

test('index.html 不缓存', () => {
  assert.equal(staticCacheControl('/'), 'no-cache')
  assert.equal(staticCacheControl('/index.html'), 'no-cache')
})

test('/static/ 下带哈希的文件长缓存', () => {
  assert.equal(
    staticCacheControl('/static/js/app.3f9a1c2b.js'),
    'public, max-age=31536000, immutable'
  )
})

test('其余静态文件不缓存', () => {
  assert.equal(staticCacheControl('/static/logo.png'), 'no-cache')
  assert.equal(staticCacheControl('/favicon.ico'), 'no-cache')
})
