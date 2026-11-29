import { spawn, spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

/** 单元测试和集成测试共用的辅助函数。 */

/** sandbox/tools.py 的位置（server/test 往上两级是仓库根目录） */
export const toolsScript = path.resolve(import.meta.dirname, '../../sandbox/tools.py')

/** 宿主机上能跑 Python 3 时返回命令，否则返回 null（测试跳过用） */
export const findPython = (): string | null => {
  for (const candidate of ['python3', '/home/zcec/.venv/bin/python3']) {
    const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8' })
    if (probe.status === 0) {
      return candidate
    }
  }
  return null
}

export type ToolRun = {
  code: number | null
  stdout: Buffer
  stderr: string
}

/** 在宿主机上按 CHATBOT_SANDBOX_WORKSPACE=root 跑 tools.py */
export const runTools = (
  python: string,
  root: string,
  args: readonly string[],
  input?: string | Uint8Array
): Promise<ToolRun> =>
  new Promise((resolve, reject) => {
    const child = spawn(python, [toolsScript, ...args], {
      env: { ...process.env, CHATBOT_SANDBOX_WORKSPACE: root },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk))
    child.on('error', reject)
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr).toString('utf8'),
      })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })

/** 建一个临时工作区，uploads 一并建好 */
export const makeWorkspace = async (): Promise<string> => {
  const root = await mkdtemp(path.join(tmpdir(), 'sb-tools-'))
  await mkdir(path.join(root, 'uploads'), { recursive: true })
  return root
}

export const removeWorkspace = async (root: string): Promise<void> => {
  // 权限测试会把目录改成只读，删之前先放开。
  try {
    await chmod(root, 0o755)
  } catch {
    // 目录已经没了
  }
  await rm(root, { recursive: true, force: true })
}
