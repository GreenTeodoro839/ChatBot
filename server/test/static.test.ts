import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { resolveStaticPath } from '../src/static.ts'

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
