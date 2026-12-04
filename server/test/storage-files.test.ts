import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { readFile, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { createFileStore, isFileId, safeUploadName, userDir } from '../src/storage/files.ts'
import { ANONYMOUS_USER_ID } from '../src/users/ids.ts'
import { syncUploads } from '../src/storage/workspace.ts'

const dir = mkdtempSync(path.join(tmpdir(), 'chatbot-files-'))

after(() => {
  rmSync(dir, { recursive: true, force: true })
})

test('附件 id：字母或数字开头，之后是字母、数字和 _ . : -，最长 128', () => {
  for (const id of ['a', 'A1', '0abc', 'file-1_2.3:4', 'a'.repeat(128)]) {
    assert.equal(isFileId(id), true, id)
  }
  for (const id of [
    '',
    '.hidden',
    '_x',
    '-x',
    ':x',
    'a b',
    'a/b',
    'a\\b',
    'a'.repeat(129),
    '报告',
    'a\u0000b',
  ]) {
    assert.equal(isFileId(id), false, JSON.stringify(id))
  }
})

test('保存、读取和覆盖附件', async () => {
  const store = createFileStore(dir)
  await store.save('file-1', Buffer.from('第一版'), '报告.csv', 'text/csv')
  const first = await store.get('file-1')
  assert.ok(first)
  assert.equal(first.data.toString('utf8'), '第一版')
  assert.equal(first.name, '报告.csv')
  assert.equal(first.type, 'text/csv')

  await store.save('file-1', Buffer.from('第二版'), 'another.txt', 'text/plain')
  const second = await store.get('file-1')
  assert.ok(second)
  assert.equal(second.data.toString('utf8'), '第二版')
  assert.equal(second.name, 'another.txt')
  assert.equal(second.type, 'text/plain')
})

test('重新保存同一个 id 不会改动已经放进 uploads/ 的硬链接', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'chatbot-files-hardlink-'))
  try {
    const store = createFileStore(root)
    await store.save('shared-1', Buffer.from('第一版'), 'a.txt', 'text/plain')
    await syncUploads({ userDir: userDir(root, ANONYMOUS_USER_ID), store }, 'session-h', [
      { fileId: 'shared-1', name: 'a.txt', isImage: false },
    ])
    const uploadsFile = path.join(
      userDir(root, ANONYMOUS_USER_ID),
      'workspaces',
      'session-h',
      'uploads',
      'a.txt'
    )
    assert.equal(await readFile(uploadsFile, 'utf8'), '第一版')

    await store.save('shared-1', Buffer.from('第二版'), 'a.txt', 'text/plain')
    assert.equal((await store.get('shared-1'))?.data.toString('utf8'), '第二版')
    // 覆盖产生新的 inode；uploads/ 里的硬链接还是旧内容，沙箱看到的文件不会半路变化
    assert.equal(await readFile(uploadsFile, 'utf8'), '第一版')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('getMeta 只读 meta.json，不需要文件内容', async () => {
  const store = createFileStore(dir)
  await store.save('meta-1', Buffer.from('内容'), 'a.txt', 'text/plain')
  assert.deepEqual(await store.getMeta('meta-1'), { name: 'a.txt', type: 'text/plain' })
  assert.equal(await store.getMeta('missing'), null)
  assert.equal(await store.getMeta('../bad'), null)

  // 把 data 删掉，getMeta 仍然能拿到名字，get 拿不到
  await unlink(path.join(dir, 'files', 'meta-1', 'data'))
  assert.deepEqual(await store.getMeta('meta-1'), { name: 'a.txt', type: 'text/plain' })
  assert.equal(await store.get('meta-1'), null)
})

test('没存过的 id 返回 null，非法 id 既不保存也不读取', async () => {
  const store = createFileStore(dir)
  assert.equal(await store.get('missing'), null)
  assert.equal(await store.get('../escape'), null)
  await assert.rejects(store.save('../escape', Buffer.from('x'), 'x', 'text/plain'))
  assert.equal(await store.get('../escape'), null)
})

test('用户目录在 data/users/default 下面', () => {
  assert.equal(userDir('/data', ANONYMOUS_USER_ID), path.join('/data', 'users', 'default'))
})

test('上传文件名只留最后一段，两种分隔符都认', () => {
  assert.equal(safeUploadName('../../etc/passwd'), 'passwd')
  assert.equal(safeUploadName('..\\..\\Windows\\System32\\a.txt'), 'a.txt')
  assert.equal(safeUploadName('/tmp/dir/报告.csv'), '报告.csv')
  assert.equal(safeUploadName('报告.csv'), '报告.csv')
})

test('上传文件名去掉控制字符，替换 Windows 不允许的字符', () => {
  assert.equal(safeUploadName('a\u0000b\u001fc.txt'), 'abc.txt')
  assert.equal(safeUploadName('a<b>c:d"e|f?g*h.txt'), 'a_b_c_d_e_f_g_h.txt')
})

test('上传文件名为空或只剩点时用 file', () => {
  for (const name of ['', '   ', '.', '..', '...']) {
    assert.equal(safeUploadName(name), 'file', JSON.stringify(name))
  }
})

test('上传文件名去掉结尾的点和空格', () => {
  assert.equal(safeUploadName('name.'), 'name')
  assert.equal(safeUploadName('name. . '), 'name')
  assert.equal(safeUploadName('name   '), 'name')
})

test('Windows 设备名前面加下划线', () => {
  assert.equal(safeUploadName('CON'), '_CON')
  assert.equal(safeUploadName('con.txt'), '_con.txt')
  assert.equal(safeUploadName('LPT1.log'), '_LPT1.log')
  assert.equal(safeUploadName('console.txt'), 'console.txt')
})

test('过长的名字截断到 200 字节并保留扩展名，中文字符不被切开', () => {
  const long = `${'字'.repeat(300)}.txt`
  const result = safeUploadName(long)
  assert.ok(Buffer.byteLength(result, 'utf8') <= 200)
  assert.ok(result.endsWith('.txt'))
  assert.equal(result.includes('�'), false)

  const noExtension = safeUploadName('a'.repeat(500))
  assert.equal(Buffer.byteLength(noExtension, 'utf8'), 200)
})

test('没有扩展名、只有扩展名或扩展名过长时也能截断', () => {
  const onlyExtension = safeUploadName(`.${'x'.repeat(300)}`)
  assert.ok(Buffer.byteLength(onlyExtension, 'utf8') <= 200)

  const longExtension = safeUploadName(`a.${'x'.repeat(300)}`)
  assert.ok(Buffer.byteLength(longExtension, 'utf8') <= 200)
})
