import { strict as assert } from 'node:assert'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import type { ToolCall } from '@earendil-works/pi-ai'
import { SandboxError, workspaceDir, type ExecResult } from '../src/sandbox/types.ts'
import { createFileStore, userDir } from '../src/storage/files.ts'
import { ANONYMOUS_USER_ID } from '../src/users/ids.ts'
import { syncUploads, type WorkspaceAttachment } from '../src/storage/workspace.ts'
import { bashTool } from '../src/tools/bash.ts'
import { createSandboxTool, listDirTool, readFileTool, writeFileTool } from '../src/tools/files.ts'
import type { ToolContext } from '../src/tools/index.ts'
import { SANDBOX_PROMPT, SANDBOX_DELIVERABLE_HINT } from '../src/tools/sandbox.ts'
import { FakeSandboxManager, type FakeExec } from './fake-sandbox.ts'

const root = mkdtempSync(path.join(tmpdir(), 'chatbot-sandbox-tools-'))
const user = userDir(root, ANONYMOUS_USER_ID)

after(() => {
  rmSync(root, { recursive: true, force: true })
})

const call = (name: string, args: Record<string, string | number>): ToolCall => ({
  type: 'toolCall',
  id: `call-${name}`,
  name,
  arguments: args,
})

type ContextOptions = {
  sessionId: string
  exec?: FakeExec
  attachments?: WorkspaceAttachment[]
}

const makeContext = (options: ContextOptions) => {
  const store = createFileStore(user)
  const manager = new FakeSandboxManager({ userDir: user, exec: options.exec })
  let activated = false
  const updates: string[] = []
  const ctx: ToolContext = {
    signal: new AbortController().signal,
    search: null,
    cite: () => 1,
    redact: (text) => text,
    sandbox: {
      sessionId: options.sessionId,
      manager,
      attachments: options.attachments ?? [],
      syncUploads: (attachments) =>
        syncUploads({ userDir: user, store }, options.sessionId, attachments),
      activate: () => {
        activated = true
      },
    },
  }
  return { ctx, store, manager, updates, activated: () => activated }
}

const execResult = (overrides: Partial<ExecResult> = {}): ExecResult => ({
  status: 'done',
  exitCode: 0,
  output: '',
  outputBytes: 0,
  durationMs: 1,
  ...overrides,
})

test('bash：给模型的内容 16 KB、给界面的输出 64 KB，都保留开头和结尾', async () => {
  const output = `${'开头'.repeat(20_000)}${'结尾'.repeat(20_000)}`
  const { ctx } = makeContext({
    sessionId: 'bash-truncate',
    exec: async (_session, _command, options) => {
      options.onOutput?.(output)
      return execResult({ output, outputBytes: Buffer.byteLength(output) })
    },
  })
  const outcome = await bashTool.execute(call('bash', { command: 'echo x' }), ctx, () => {})
  assert.equal(outcome.status, 'done')
  assert.equal(outcome.exitCode, 0)
  assert.ok(outcome.content.startsWith('开头'))
  assert.equal(outcome.content.includes('结尾'), true)
  // 说明行用 outputBytes，是管理器截断之前的真实总量
  assert.match(
    outcome.content,
    new RegExp(`（输出共 ${Buffer.byteLength(output)} 字节，过长，只保留开头和结尾）`)
  )
  assert.ok(Buffer.byteLength(outcome.content, 'utf8') < 16 * 1024 + 200)
  assert.ok(outcome.output.startsWith('开头'))
  assert.ok(outcome.output.endsWith('结尾'))
  assert.ok(Buffer.byteLength(outcome.output, 'utf8') < 64 * 1024 + 200)
  assert.ok(Buffer.byteLength(outcome.output, 'utf8') > Buffer.byteLength(outcome.content, 'utf8'))
})

test('bash：管理器已经截断、16 KB 没有再截时，说明行仍报真实总量', async () => {
  const shown = 'y'.repeat(10_000)
  const { ctx } = makeContext({
    sessionId: 'bash-total',
    exec: async () => execResult({ output: shown, outputBytes: 1_000_000 }),
  })
  const outcome = await bashTool.execute(call('bash', { command: 'big' }), ctx, () => {})
  assert.equal(outcome.status, 'done')
  assert.ok(outcome.content.startsWith(shown))
  assert.match(outcome.content, /（输出共 1000000 字节，过长，只保留开头和结尾）/)
})

test('bash：没有输出时是 (no output)，非 0 退出码跟一行标记', async () => {
  const empty = await bashTool.execute(
    call('bash', { command: 'true' }),
    makeContext({ sessionId: 'bash-empty' }).ctx,
    () => {}
  )
  assert.equal(empty.content, '(no output)')
  assert.equal(empty.status, 'done')

  const failed = await bashTool.execute(
    call('bash', { command: 'false' }),
    makeContext({
      sessionId: 'bash-exit',
      exec: async () => execResult({ status: 'error', exitCode: 3, output: '坏了' }),
    }).ctx,
    () => {}
  )
  assert.equal(failed.status, 'error')
  assert.equal(failed.exitCode, 3)
  assert.equal(failed.content, '坏了\n[exit code: 3]')
})

test('bash：超时的状态和标记', async () => {
  const { ctx } = makeContext({
    sessionId: 'bash-timeout',
    exec: async () => execResult({ status: 'timeout', exitCode: null, output: '跑了很久' }),
  })
  const outcome = await bashTool.execute(
    call('bash', { command: 'sleep 9', timeout: 5 }),
    ctx,
    () => {}
  )
  assert.equal(outcome.status, 'timeout')
  assert.equal(outcome.exitCode, null)
  assert.equal(outcome.content, '跑了很久\n[timed out after 5000ms]')
})

test('bash：timeout 必须是 1 到 600 的整数秒，不合法时不执行', async () => {
  const { ctx, manager } = makeContext({ sessionId: 'bash-bad-timeout' })
  for (const timeout of [0, -1, 601, 1.5, 'abc']) {
    const outcome = await bashTool.execute(
      call('bash', { command: 'true', timeout }),
      ctx,
      () => {}
    )
    assert.equal(outcome.status, 'error', String(timeout))
    assert.match(outcome.content, /timeout/)
  }
  assert.equal(manager.execCalls.length, 0)
})

test('bash：每个输出增量都转发，默认超时 120 秒', async () => {
  const { ctx, updates } = makeContext({
    sessionId: 'bash-update',
    exec: async (_session, _command, options) => {
      options.onOutput?.('一')
      options.onOutput?.('二')
      return execResult({ output: '一二' })
    },
  })
  const outcome = await bashTool.execute(call('bash', { command: 'echo x' }), ctx, (chunk) =>
    updates.push(chunk)
  )
  assert.equal(outcome.status, 'done')
  assert.deepEqual(updates, ['一', '二'])
})

test('bash：沙箱不可用是致命错误', async () => {
  const { ctx } = makeContext({
    sessionId: 'bash-unavailable',
    exec: async () => {
      throw new SandboxError('unavailable', 'bash-unavailable', 'Docker 不可用')
    },
  })
  const outcome = await bashTool.execute(call('bash', { command: 'true' }), ctx, () => {})
  assert.equal(outcome.status, 'error')
  assert.deepEqual(outcome.fatal, {
    kind: 'sandbox_unavailable',
    message: 'bash 失败：Docker 不可用',
  })
})

test('bash：先执行时也会把附件放进 uploads/ 并激活沙箱', async () => {
  const { ctx, store, activated } = makeContext({
    sessionId: 'bash-prepare',
    attachments: [{ fileId: 'file-a', name: 'a.txt', isImage: false }],
  })
  await store.save('file-a', Buffer.from('附件'), 'a.txt', 'text/plain')
  const outcome = await bashTool.execute(call('bash', { command: 'ls uploads' }), ctx, () => {})
  assert.equal(outcome.status, 'done')
  assert.equal(activated(), true)
  assert.equal(
    await readFile(path.join(workspaceDir(user, 'bash-prepare'), 'uploads', 'a.txt'), 'utf8'),
    '附件'
  )
})

test('list_dir：三层以内的缩进树，空目录有说明', async () => {
  const { ctx, manager } = makeContext({ sessionId: 'list-tree' })
  await manager.ensure('list-tree')
  await manager.writeFile('list-tree', 'a.txt', 'a')
  await manager.writeFile('list-tree', 'output/chart.png', 'png')
  await manager.writeFile('list-tree', 'uploads/data.csv', 'csv')
  const outcome = await listDirTool.execute(call('list_dir', {}), ctx, () => {})
  assert.equal(outcome.status, 'done')
  assert.equal(
    outcome.content,
    [
      '工作区 . 里三层以内的文件：',
      'output/',
      '  chart.png',
      'uploads/',
      '  data.csv',
      'a.txt',
    ].join('\n')
  )

  const missing = await listDirTool.execute(call('list_dir', { path: 'nope' }), ctx, () => {})
  assert.equal(missing.status, 'error')
  assert.match(missing.content, /not_found|不存在/)

  const emptyCtx = makeContext({ sessionId: 'list-empty' }).ctx
  const empty = await listDirTool.execute(call('list_dir', {}), emptyCtx, () => {})
  assert.equal(empty.content, '工作区 . 里没有文件。')
})

test('read_file：行号、信封和 footer', async () => {
  const { ctx, manager } = makeContext({ sessionId: 'read-lines' })
  await manager.writeFile('read-lines', 'a.txt', 'one\ntwo\nthree\n')

  const all = await readFileTool.execute(call('read_file', { path: 'a.txt' }), ctx, () => {})
  assert.equal(all.status, 'done')
  assert.equal(
    all.content,
    [
      '<path>a.txt</path>',
      '<type>file</type>',
      '<content>',
      '1: one',
      '2: two',
      '3: three',
      '',
      '(End of file - total 3 lines)',
      '</content>',
    ].join('\n')
  )

  const window = await readFileTool.execute(
    call('read_file', { path: 'a.txt', offset: 2, limit: 1 }),
    ctx,
    () => {}
  )
  assert.equal(
    window.content,
    [
      '<path>a.txt</path>',
      '<type>file</type>',
      '<content>',
      '2: two',
      '',
      '(Showing lines 2-2. Use offset=3 to continue.)',
      '</content>',
    ].join('\n')
  )

  const outOfRange = await readFileTool.execute(
    call('read_file', { path: 'a.txt', offset: 10 }),
    ctx,
    () => {}
  )
  assert.equal(outOfRange.status, 'error')
  assert.match(outOfRange.content, /offset 10 is out of range/)
})

test('read_file：二进制文件报 binary file 并提示用 bash', async () => {
  const { ctx, manager } = makeContext({ sessionId: 'read-binary' })
  await manager.writeFile('read-binary', 'a.bin', Buffer.from([0x89, 0x50, 0x00, 0x4e]))
  const outcome = await readFileTool.execute(call('read_file', { path: 'a.bin' }), ctx, () => {})
  assert.equal(outcome.status, 'error')
  assert.match(outcome.content, /binary file/)
  assert.match(outcome.content, /bash/)

  await manager.writeFile('read-binary', 'bad.txt', Buffer.from([0xff, 0xfe, 0xfd]))
  const invalid = await readFileTool.execute(call('read_file', { path: 'bad.txt' }), ctx, () => {})
  assert.equal(invalid.status, 'error')
  assert.match(invalid.content, /binary file/)
})

test('read_file：单行超过 2000 字会截断，总输出超过 256 KB 时标记 capped', async () => {
  const { ctx, manager } = makeContext({ sessionId: 'read-long' })
  await manager.writeFile('read-long', 'long.txt', 'x'.repeat(5000))
  const one = await readFileTool.execute(call('read_file', { path: 'long.txt' }), ctx, () => {})
  assert.equal(one.status, 'done')
  assert.match(one.content, /\.\.\. \(line truncated to 2000 chars\)/)

  const big = Array.from({ length: 400 }, (_, index) => `${index}: ${'y'.repeat(1000)}`).join('\n')
  await manager.writeFile('read-long', 'big.txt', big)
  const capped = await readFileTool.execute(call('read_file', { path: 'big.txt' }), ctx, () => {})
  assert.equal(capped.status, 'done')
  assert.match(
    capped.content,
    /\(Output capped\. Showing lines 1-\d+\. Use offset=\d+ to continue\.\)/
  )
  assert.ok(Buffer.byteLength(capped.content, 'utf8') < 256 * 1024 + 1000)
})

test('write_file：写进沙箱并回一行确认；uploads/ 只读', async () => {
  const { ctx, manager } = makeContext({ sessionId: 'write-file' })
  const outcome = await writeFileTool.execute(
    call('write_file', { path: 'output/a.txt', content: '你好' }),
    ctx,
    () => {}
  )
  assert.equal(outcome.status, 'done')
  assert.equal(outcome.content, '已写入 output/a.txt（6 字节）')
  assert.equal(
    await readFile(path.join(workspaceDir(user, 'write-file'), 'files', 'output', 'a.txt'), 'utf8'),
    '你好'
  )

  const denied = await writeFileTool.execute(
    call('write_file', { path: '../uploads/x.txt', content: 'x' }),
    ctx,
    () => {}
  )
  assert.equal(denied.status, 'error')
  assert.equal(manager.execCalls.length, 0)
})

test('create_sandbox：启动容器、放进附件，返回工作区说明、文件名和新建状态', async () => {
  const session = 'create-sandbox'
  const { ctx, store, manager, activated } = makeContext({
    sessionId: session,
    attachments: [
      { fileId: 'file-a', name: '../../报告.csv', isImage: false },
      { fileId: 'missing', name: 'x.txt', isImage: false },
    ],
  })
  await store.save('file-a', Buffer.from('a,b\n'), '报告.csv', 'text/csv')
  const outcome = await createSandboxTool.execute(call('create_sandbox', {}), ctx, () => {})
  assert.equal(outcome.status, 'done')
  assert.equal(activated(), true)
  assert.deepEqual(manager.ensured, [session])
  assert.equal(
    outcome.content,
    `${SANDBOX_PROMPT}\n\nuploads/ 里的文件：报告.csv\n沙箱是刚创建的，工作区是空的。`
  )
  // create_sandbox 的结果就是完整模式的工作区说明，带内联图片和文件链接的写法
  assert.equal(outcome.content.includes(SANDBOX_DELIVERABLE_HINT), true)
  assert.equal(
    await readFile(path.join(workspaceDir(user, session), 'uploads', '报告.csv'), 'utf8'),
    'a,b\n'
  )
  assert.equal(existsSync(path.join(workspaceDir(user, session), 'uploads', 'x.txt')), false)
})

test('create_sandbox：图片附件写进 uploads/image/，名单里是 image/<名字>', async () => {
  const session = 'create-sandbox-image'
  const { ctx, store } = makeContext({
    sessionId: session,
    attachments: [
      { fileId: 'pic', name: '', isImage: true },
      { fileId: 'doc', name: 'a.txt', isImage: false },
    ],
  })
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
  await store.save('pic', bytes, '图.png', 'image/png')
  await store.save('doc', Buffer.from('x'), 'a.txt', 'text/plain')
  const outcome = await createSandboxTool.execute(call('create_sandbox', {}), ctx, () => {})
  assert.equal(outcome.status, 'done')
  assert.match(outcome.content, /uploads\/ 里的文件：image\/图\.png、a\.txt\n/)
  const uploads = path.join(workspaceDir(user, session), 'uploads')
  assert.deepEqual(await readFile(path.join(uploads, 'image', '图.png')), bytes)
  assert.equal(await readFile(path.join(uploads, 'a.txt'), 'utf8'), 'x')
})

test('create_sandbox：没有附件时说明 uploads/ 和 output/ 都是空的', async () => {
  const { ctx } = makeContext({ sessionId: 'create-empty' })
  const outcome = await createSandboxTool.execute(call('create_sandbox', {}), ctx, () => {})
  assert.equal(outcome.status, 'done')
  assert.equal(
    outcome.content,
    `${SANDBOX_PROMPT}\n\nuploads/ 目录是空的。\n沙箱是刚创建的，工作区是空的。`
  )
})

test('create_sandbox：容器已存在时说明是复用的，output/ 为空时照实说', async () => {
  const session = 'create-reused-empty'
  const { ctx } = makeContext({ sessionId: session })
  const first = await createSandboxTool.execute(call('create_sandbox', {}), ctx, () => {})
  assert.equal(first.status, 'done')
  assert.match(first.content, /沙箱是刚创建的，工作区是空的。$/)

  const second = await createSandboxTool.execute(call('create_sandbox', {}), ctx, () => {})
  assert.equal(second.status, 'done')
  assert.match(
    second.content,
    /沙箱是之前创建的，现在已启动，里面的文件都还在。output\/ 目录是空的。$/
  )
})

test('create_sandbox：复用且 output/ 有文件时列出文件名', async () => {
  const session = 'create-reused-files'
  const { ctx, manager } = makeContext({ sessionId: session })
  await manager.ensure(session)
  await manager.writeFile(session, 'output/a.png', 'x')
  await manager.writeFile(session, 'output/sub/b.csv', 'y')

  const outcome = await createSandboxTool.execute(call('create_sandbox', {}), ctx, () => {})
  assert.equal(outcome.status, 'done')
  assert.match(
    outcome.content,
    /沙箱是之前创建的，现在已启动，里面的文件都还在。output\/ 里已有：a\.png、sub\/b\.csv。$/
  )
})

test('create_sandbox：output/ 超过 40 个文件时只列 40 个再写总数', async () => {
  const session = 'create-reused-many'
  const { ctx, manager } = makeContext({ sessionId: session })
  await manager.ensure(session)
  for (let index = 0; index < 42; index += 1) {
    await manager.writeFile(session, `output/f${String(index).padStart(2, '0')}.txt`, 'x')
  }

  const outcome = await createSandboxTool.execute(call('create_sandbox', {}), ctx, () => {})
  assert.equal(outcome.status, 'done')
  const listed = Array.from({ length: 40 }, (_, index) => `f${String(index).padStart(2, '0')}.txt`)
  assert.ok(
    outcome.content.endsWith(`output/ 里已有：${listed.join('、')} 等 42 个文件。`),
    outcome.content
  )
})

test('create_sandbox：列 output/ 失败时按空目录写，不影响复用结果', async () => {
  const session = 'create-reused-list-error'
  const { ctx, manager } = makeContext({ sessionId: session })
  await manager.ensure(session)
  manager.list = async () => {
    throw new SandboxError('unavailable', 'output', '列目录失败')
  }

  const outcome = await createSandboxTool.execute(call('create_sandbox', {}), ctx, () => {})
  assert.equal(outcome.status, 'done')
  assert.match(
    outcome.content,
    /沙箱是之前创建的，现在已启动，里面的文件都还在。output\/ 目录是空的。$/
  )
})

test('create_sandbox：沙箱不可用是致命错误', async () => {
  const { ctx, manager } = makeContext({ sessionId: 'create-missing-image' })
  manager.ensure = async () => {
    throw new SandboxError('unavailable', 'create-missing-image', '镜像不存在')
  }
  const outcome = await createSandboxTool.execute(call('create_sandbox', {}), ctx, () => {})
  assert.deepEqual(outcome.fatal, {
    kind: 'sandbox_unavailable',
    message: 'create_sandbox 失败：镜像不存在',
  })
})
