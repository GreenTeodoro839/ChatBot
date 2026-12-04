import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { lstat, readFile, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { SandboxError, workspaceDir } from '../src/sandbox/types.ts'
import { createFileStore, userDir } from '../src/storage/files.ts'
import { ANONYMOUS_USER_ID } from '../src/users/ids.ts'
import {
  createTurnSync,
  removeSessionWorkspace,
  syncUploads,
  uploadPaths,
} from '../src/storage/workspace.ts'
import { FakeSandboxManager } from './fake-sandbox.ts'

const root = mkdtempSync(path.join(tmpdir(), 'chatbot-workspace-'))
const user = userDir(root, ANONYMOUS_USER_ID)

after(() => {
  rmSync(root, { recursive: true, force: true })
})

test('syncUploads：硬链接到 uploads/，文件名清洗过，内容是附件原样', async () => {
  const store = createFileStore(user)
  await store.save('file-1', Buffer.from('a,b\n1,2\n'), '报告.csv', 'text/csv')
  const names = await syncUploads({ userDir: user, store }, 'session-1', [
    { fileId: 'file-1', name: '../../evil/报告.csv', isImage: false },
    { fileId: 'missing', name: 'x.txt', isImage: false },
    { fileId: '../bad', name: 'y.txt', isImage: false },
  ])
  assert.deepEqual(names, ['报告.csv'])
  const upload = path.join(workspaceDir(user, 'session-1'), 'uploads', '报告.csv')
  assert.equal(await readFile(upload, 'utf8'), 'a,b\n1,2\n')
  // 是硬链接，不是复制
  assert.equal((await stat(upload)).ino, (await stat(store.dataPath('file-1'))).ino)
  assert.deepEqual(await readdir(path.join(workspaceDir(user, 'session-1'), 'uploads')), [
    '报告.csv',
  ])
})

test('syncUploads：同名文件先删掉旧的链接再连新的，名字只返回一次', async () => {
  const store = createFileStore(user)
  await store.save('file-2', Buffer.from('新的'), 'a.txt', 'text/plain')
  const uploads = path.join(workspaceDir(user, 'session-2'), 'uploads')
  mkdirSync(uploads, { recursive: true })
  writeFileSync(path.join(uploads, 'a.txt'), '旧的')

  const names = await syncUploads({ userDir: user, store }, 'session-2', [
    { fileId: 'file-2', name: 'a.txt', isImage: false },
    { fileId: 'file-2', name: 'a.txt', isImage: false },
  ])
  assert.deepEqual(names, ['a.txt'])
  assert.equal(await readFile(path.join(uploads, 'a.txt'), 'utf8'), '新的')
  assert.equal((await lstat(path.join(uploads, 'a.txt'))).isSymbolicLink(), false)
})

test('syncUploads 只读 meta.json，不读附件内容', async () => {
  const store = createFileStore(user)
  await store.save('file-meta', Buffer.from('内容'), 'a.txt', 'text/plain')
  let contentReads = 0
  const guarded = {
    ...store,
    get: async (id: string) => {
      contentReads += 1
      return store.get(id)
    },
  }
  const names = await syncUploads({ userDir: user, store: guarded }, 'session-meta', [
    { fileId: 'file-meta', name: 'a.txt', isImage: false },
  ])
  assert.deepEqual(names, ['a.txt'])
  assert.equal(contentReads, 0)
})

test('syncUploads：图片放进 uploads/image/，名单写成 image/<名字>，其余直接放在 uploads/', async () => {
  const store = createFileStore(user)
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
  await store.save('file-img', bytes, '照片.png', 'image/png')
  await store.save('file-doc', Buffer.from('x'), 'a.txt', 'text/plain')
  const names = await syncUploads({ userDir: user, store }, 'session-image', [
    { fileId: 'file-img', name: '', isImage: true },
    { fileId: 'file-doc', name: 'a.txt', isImage: false },
  ])
  assert.deepEqual(names, ['image/照片.png', 'a.txt'])
  const uploads = path.join(workspaceDir(user, 'session-image'), 'uploads')
  const image = path.join(uploads, 'image', '照片.png')
  assert.deepEqual(await readFile(image), bytes)
  // 图片是硬链接，不是复制；同一张图不会同时出现在 uploads/ 根下
  assert.equal((await stat(image)).ino, (await stat(store.dataPath('file-img'))).ino)
  assert.equal(await readFile(path.join(uploads, 'a.txt'), 'utf8'), 'x')
  assert.equal(existsSync(path.join(uploads, '照片.png')), false)
})

test('syncUploads：没有图片时不建 uploads/image/', async () => {
  const store = createFileStore(user)
  await store.save('file-plain', Buffer.from('x'), 'a.txt', 'text/plain')
  await syncUploads({ userDir: user, store }, 'session-no-image', [
    { fileId: 'file-plain', name: 'a.txt', isImage: false },
  ])
  assert.equal(
    existsSync(path.join(workspaceDir(user, 'session-no-image'), 'uploads', 'image')),
    false
  )
})

test('uploadPaths：同名第一个保留原名，后面加 -2、-3，同一个 fileId 只算一次', () => {
  const paths = uploadPaths([
    { fileId: 'a', name: 'image.png', isImage: true },
    { fileId: 'b', name: 'image.png', isImage: true },
    { fileId: 'a', name: 'image.png', isImage: true },
    { fileId: 'c', name: 'image.png', isImage: true },
  ])
  assert.equal(paths.get('a'), 'image/image.png')
  assert.equal(paths.get('b'), 'image/image-2.png')
  assert.equal(paths.get('c'), 'image/image-3.png')
  assert.equal(paths.size, 3)
})

test('uploadPaths：图片和其余文件各自计数', () => {
  const paths = uploadPaths([
    { fileId: 'img', name: 'image.png', isImage: true },
    { fileId: 'doc', name: 'image.png', isImage: false },
    { fileId: 'img2', name: 'image.png', isImage: true },
    { fileId: 'doc2', name: 'image.png', isImage: false },
  ])
  assert.equal(paths.get('img'), 'image/image.png')
  assert.equal(paths.get('doc'), 'image.png')
  assert.equal(paths.get('img2'), 'image/image-2.png')
  assert.equal(paths.get('doc2'), 'image-2.png')
})

test('uploadPaths：加后缀的长名字仍然不超过 safeUploadName 的长度上限', () => {
  const long = `${'a'.repeat(195)}.txt`
  const paths = uploadPaths([
    { fileId: 'a', name: long, isImage: false },
    { fileId: 'b', name: long, isImage: false },
  ])
  const first = paths.get('a') ?? ''
  const second = paths.get('b') ?? ''
  assert.notEqual(first, second)
  assert.equal(Buffer.byteLength(first, 'utf8') <= 200, true)
  assert.equal(Buffer.byteLength(second, 'utf8') <= 200, true)
  assert.match(second, /-2\.txt$/)
})

test('syncUploads：两个同名图片写进两个路径，都列出来', async () => {
  const store = createFileStore(user)
  const first = Buffer.from([0x89, 0x50, 0x4e, 0x47])
  const second = Buffer.from([1, 2, 3, 4])
  await store.save('dup-img-a', first, 'image.png', 'image/png')
  await store.save('dup-img-b', second, 'image.png', 'image/png')
  const names = await syncUploads({ userDir: user, store }, 'session-dup-image', [
    { fileId: 'dup-img-a', name: 'image.png', isImage: true },
    { fileId: 'dup-img-b', name: 'image.png', isImage: true },
  ])
  assert.deepEqual(names, ['image/image.png', 'image/image-2.png'])
  const dir = path.join(workspaceDir(user, 'session-dup-image'), 'uploads', 'image')
  assert.deepEqual(await readFile(path.join(dir, 'image.png')), first)
  assert.deepEqual(await readFile(path.join(dir, 'image-2.png')), second)
})

test('syncUploads：两个同名普通文件写进两个路径', async () => {
  const store = createFileStore(user)
  await store.save('dup-doc-a', Buffer.from('一'), 'a.txt', 'text/plain')
  await store.save('dup-doc-b', Buffer.from('二'), 'a.txt', 'text/plain')
  const names = await syncUploads({ userDir: user, store }, 'session-dup-doc', [
    { fileId: 'dup-doc-a', name: 'a.txt', isImage: false },
    { fileId: 'dup-doc-b', name: 'a.txt', isImage: false },
  ])
  assert.deepEqual(names, ['a.txt', 'a-2.txt'])
  const uploads = path.join(workspaceDir(user, 'session-dup-doc'), 'uploads')
  assert.equal(await readFile(path.join(uploads, 'a.txt'), 'utf8'), '一')
  assert.equal(await readFile(path.join(uploads, 'a-2.txt'), 'utf8'), '二')
})

test('createTurnSync 一轮里只同步一次', async () => {
  const store = createFileStore(user)
  await store.save('file-once', Buffer.from('内容'), 'a.txt', 'text/plain')
  let metaReads = 0
  const counting = {
    ...store,
    getMeta: async (id: string) => {
      metaReads += 1
      return store.getMeta(id)
    },
  }
  const sync = createTurnSync({ userDir: user, store: counting }, 'session-once')
  const first = await sync([{ fileId: 'file-once', name: 'a.txt', isImage: false }])
  const second = await sync([{ fileId: 'file-once', name: 'a.txt', isImage: false }])
  assert.deepEqual(first, ['a.txt'])
  assert.deepEqual(second, first)
  assert.equal(metaReads, 1)
})

test('removeSessionWorkspace：先删容器，再删工作区；符号链接指向的目录不动', async () => {
  const session = 'session-remove'
  const outside = path.join(root, 'outside')
  mkdirSync(outside, { recursive: true })
  writeFileSync(path.join(outside, 'sentinel.txt'), 'keep me')

  const workspace = workspaceDir(user, session)
  mkdirSync(path.join(workspace, 'files'), { recursive: true })
  writeFileSync(path.join(workspace, 'files', 'output.txt'), 'x')
  symlinkSync(outside, path.join(workspace, 'files', 'link'), 'dir')

  const manager = new FakeSandboxManager({ userDir: user })
  await removeSessionWorkspace(session, { userDir: user, manager })

  assert.deepEqual(manager.removed, [session])
  assert.equal(existsSync(workspace), false)
  assert.equal(existsSync(path.join(outside, 'sentinel.txt')), true)
  assert.equal(await readFile(path.join(outside, 'sentinel.txt'), 'utf8'), 'keep me')
})

test('removeSessionWorkspace：会话 id 不合法时抛错，不碰容器和目录', async () => {
  const manager = new FakeSandboxManager({ userDir: user })
  await assert.rejects(
    removeSessionWorkspace('../escape', { userDir: user, manager }),
    (error: unknown) => error instanceof SandboxError && error.code === 'invalid_session'
  )
  assert.deepEqual(manager.removed, [])
})
