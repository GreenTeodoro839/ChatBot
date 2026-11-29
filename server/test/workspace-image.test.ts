import assert from 'node:assert/strict'
import test from 'node:test'
import { workspaceImagePath } from '../../shared/workspaceImage.ts'

test('工作区图片地址：/workspace/ 前缀换成相对路径', () => {
  assert.equal(workspaceImagePath('/workspace/output/chart.png'), 'output/chart.png')
  assert.equal(workspaceImagePath('/workspace/chart.png'), 'chart.png')
  assert.equal(workspaceImagePath('/workspace/uploads/image/图.png'), 'uploads/image/图.png')
})

test('工作区图片地址：相对工作区根目录的路径照用', () => {
  assert.equal(workspaceImagePath('output/chart.png'), 'output/chart.png')
  assert.equal(workspaceImagePath('./output/chart.png'), 'output/chart.png')
  assert.equal(workspaceImagePath('chart.png'), 'chart.png')
})

test('工作区图片地址：去掉尖括号、查询串、片段，并解码', () => {
  assert.equal(workspaceImagePath('</workspace/output/a b.png>'), 'output/a b.png')
  assert.equal(workspaceImagePath('/workspace/output/a%20b.png'), 'output/a b.png')
  assert.equal(workspaceImagePath('/workspace/output/a.png?raw=1'), 'output/a.png')
  assert.equal(workspaceImagePath('/workspace/output/a.png#part'), 'output/a.png')
})

test('工作区图片地址：收拢 . 和 ..，越出根目录的不认', () => {
  assert.equal(workspaceImagePath('/workspace/output/../a.png'), 'a.png')
  assert.equal(workspaceImagePath('/workspace/a/./b.png'), 'a/b.png')
  assert.equal(workspaceImagePath('/workspace/../etc/passwd'), null)
  assert.equal(workspaceImagePath('../a.png'), null)
})

test('工作区图片地址：URL、data:、别的绝对路径都不是工作区文件', () => {
  for (const value of [
    'https://example.com/a.png',
    'http://example.com/a.png',
    'data:image/png;base64,AAAA',
    'mailto:a@example.com',
    '/tmp/a.png',
    '/home/agent/a.png',
    '/workspacex/a.png',
    '//example.com/a.png',
    'C:\\a.png',
  ]) {
    assert.equal(workspaceImagePath(value), null, value)
  }
})

test('工作区图片地址：空地址、工作区根目录本身、控制字符和坏转义都不认', () => {
  for (const value of ['', '   ', '/workspace', '/workspace/', '?x', '#x', '%ZZ', 'a\u0000b']) {
    assert.equal(workspaceImagePath(value), null, JSON.stringify(value))
  }
})
