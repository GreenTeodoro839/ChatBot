import { createReadStream } from 'node:fs'
import { lstat, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import {
  SandboxError,
  workspaceDir,
  type ExecOptions,
  type ExecResult,
  type ListOptions,
  type ReadOptions,
  type SandboxAvailability,
  type SandboxDynamicConfig,
  type SandboxManager,
  type SandboxState,
  type WorkspaceEntry,
} from '../src/sandbox/types.ts'

/**
 * 测试用的沙箱管理器：在工作区目录上模拟容器里的文件系统。
 * files/ 对应容器里的 /workspace，uploads/ 在容器里只读，这里写进去会被拒绝。
 * exec 由测试给一个函数决定结果；不给时什么也不做，退出码 0。
 */

export type FakeExec = (
  sessionId: string,
  command: string,
  options: ExecOptions
) => Promise<ExecResult>

export type FakeSandboxOptions = {
  /** 用户数据目录，和 storage/files.ts 的 userDir 相同 */
  userDir: string
  availability?: SandboxAvailability
  exec?: FakeExec
}

export type FakeExecCall = {
  sessionId: string
  command: string
  options: ExecOptions
}

const doneResult = (output = ''): ExecResult => ({
  status: 'done',
  exitCode: 0,
  output,
  outputBytes: Buffer.byteLength(output),
  durationMs: 0,
})

export class FakeSandboxManager implements SandboxManager {
  readonly opts: FakeSandboxOptions
  readonly ensured: string[] = []
  readonly removed: string[] = []
  readonly stopped: string[] = []
  readonly killed: string[] = []
  readonly execCalls: FakeExecCall[] = []
  /** beginTurn / endTurn 的调用记录，顺序和传入的一致 */
  readonly beganTurns: string[] = []
  readonly endedTurns: string[] = []
  /** 见过的会话（有容器）和正在运行的会话 */
  private readonly known = new Set<string>()
  private readonly running = new Set<string>()
  /** configure 收到的参数，按调用顺序 */
  readonly configured: SandboxDynamicConfig[] = []
  /** removeAll 的调用次数（删除用户时用） */
  removeAllCalls = 0
  started = 0
  disposed = 0

  constructor(options: FakeSandboxOptions) {
    this.opts = options
  }

  private filesRoot(sessionId: string): string {
    return path.join(workspaceDir(this.opts.userDir, sessionId), 'files')
  }

  private resolveInside(sessionId: string, input: string): string {
    if (input === '' || input.includes('\u0000')) {
      throw new SandboxError('invalid_path', input, `路径不合法：${JSON.stringify(input)}`)
    }
    const root = this.filesRoot(sessionId)
    const resolved = path.resolve(root, input)
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
      throw new SandboxError('denied', input, `路径不在工作区里：${input}`)
    }
    return resolved
  }

  async availability(): Promise<SandboxAvailability> {
    return this.opts.availability ?? { available: true }
  }

  async startup(): Promise<void> {
    this.started += 1
  }

  dispose(): void {
    this.disposed += 1
  }

  async ensure(sessionId: string): Promise<'created' | 'reused'> {
    this.ensured.push(sessionId)
    const created = this.known.has(sessionId) ? 'reused' : 'created'
    this.known.add(sessionId)
    this.running.add(sessionId)
    const dir = workspaceDir(this.opts.userDir, sessionId)
    await mkdir(path.join(dir, 'files'), { recursive: true })
    await mkdir(path.join(dir, 'uploads'), { recursive: true })
    return created
  }

  async state(sessionId: string): Promise<SandboxState> {
    if (!this.known.has(sessionId)) {
      return 'missing'
    }
    return this.running.has(sessionId) ? 'running' : 'stopped'
  }

  beginTurn(sessionId: string): void {
    this.beganTurns.push(sessionId)
  }

  endTurn(sessionId: string): void {
    this.endedTurns.push(sessionId)
  }

  async exec(sessionId: string, command: string, options: ExecOptions): Promise<ExecResult> {
    this.execCalls.push({ sessionId, command, options })
    if (this.opts.exec) {
      return this.opts.exec(sessionId, command, options)
    }
    return doneResult()
  }

  async kill(sessionId: string): Promise<void> {
    this.killed.push(sessionId)
  }

  async readFile(sessionId: string, input: string, options?: ReadOptions): Promise<Buffer> {
    const file = this.resolveInside(sessionId, input)
    let data: Buffer
    try {
      data = await readFile(file)
    } catch {
      throw new SandboxError('not_found', input, `文件不存在：${input}`)
    }
    // 按字节切行，保留非法 UTF-8，和容器里的 tools.py 返回原始字节一致
    const lines: Buffer[] = []
    let start = 0
    for (let index = 0; index < data.length; index += 1) {
      if (data[index] === 0x0a) {
        lines.push(data.subarray(start, index))
        start = index + 1
      }
    }
    if (start < data.length) {
      lines.push(data.subarray(start))
    }
    const from = Math.max(0, (options?.offset ?? 1) - 1)
    const limit = options?.limit ?? 2000
    const selected = lines.slice(from, from + limit)
    const output: Buffer[] = []
    selected.forEach((line, index) => {
      if (index > 0) {
        output.push(Buffer.from('\n'))
      }
      output.push(line)
    })
    return Buffer.concat(output)
  }

  async writeFile(sessionId: string, input: string, content: string | Uint8Array): Promise<void> {
    const uploads = path.join(workspaceDir(this.opts.userDir, sessionId), 'uploads')
    const resolved = this.resolveInside(sessionId, input)
    if (resolved === uploads || resolved.startsWith(`${uploads}${path.sep}`)) {
      throw new SandboxError('denied', input, `uploads/ 是只读的：${input}`)
    }
    await mkdir(path.dirname(resolved), { recursive: true })
    await writeFile(resolved, content)
  }

  private async walk(
    dir: string,
    root: string,
    remaining: number,
    output: WorkspaceEntry[]
  ): Promise<void> {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name)
      const info = await lstat(full)
      if (item.isSymbolicLink()) {
        continue
      }
      const relative = path.relative(root, full).split(path.sep).join('/')
      if (item.isDirectory()) {
        if (remaining > 1) {
          await this.walk(full, root, remaining - 1, output)
        }
      } else if (item.isFile()) {
        output.push({ path: relative, size: info.size, mtime: info.mtimeMs })
      }
    }
  }

  async list(sessionId: string, options?: ListOptions): Promise<WorkspaceEntry[]> {
    const root = this.filesRoot(sessionId)
    const start = options?.path ? this.resolveInside(sessionId, options.path) : root
    let info
    try {
      info = await lstat(start)
    } catch {
      throw new SandboxError(
        'not_found',
        options?.path ?? '.',
        `文件不存在：${options?.path ?? '.'}`
      )
    }
    if (info.isSymbolicLink()) {
      return []
    }
    if (info.isFile()) {
      return [
        {
          path: path.relative(root, start).split(path.sep).join('/'),
          size: info.size,
          mtime: info.mtimeMs,
        },
      ]
    }
    const output: WorkspaceEntry[] = []
    await this.walk(start, root, options?.depth ?? 3, output)
    const since = options?.since
    return output
      .filter((entry) => since === undefined || entry.mtime >= since)
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  }

  async openFile(sessionId: string, input: string): Promise<ReadableStream<Uint8Array>> {
    const file = this.resolveInside(sessionId, input)
    try {
      const info = await stat(file)
      if (!info.isFile()) {
        throw new Error('not a regular file')
      }
    } catch {
      throw new SandboxError('not_found', input, `文件不存在：${input}`)
    }
    return Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>
  }

  async stop(sessionId: string): Promise<void> {
    this.stopped.push(sessionId)
    this.running.delete(sessionId)
  }

  async remove(sessionId: string): Promise<void> {
    this.removed.push(sessionId)
    this.known.delete(sessionId)
    this.running.delete(sessionId)
  }

  async removeAll(): Promise<void> {
    this.removeAllCalls += 1
    this.known.clear()
    this.running.clear()
  }

  configure(next: SandboxDynamicConfig): void {
    this.configured.push(next)
  }
}
