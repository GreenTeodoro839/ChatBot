import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { workspaceDir } from './types.ts'
import type { SandboxOptions } from './types.ts'

/**
 * 跑 docker 命令的一层薄封装：负责 spawn、stdin、中止和超时，收集 stdout 和 stderr。
 * 另外放着纯函数形式的参数拼装（docker run / docker exec），方便单元测试。
 * 这里不判断 docker 的退出码含义，那是 manager 的事。
 */

export const SANDBOX_WORKDIR = '/workspace'
export const TOOLS_PATH = '/opt/chatbot/tools.py'
export const UPLOADS_PATH = `${SANDBOX_WORKDIR}/uploads`

/** 容器名：<前缀><会话id>。前缀是 chatbot-sb-<用户id>- 或根控制器的 chatbot-sb- */
export const containerName = (prefix: string, sessionId: string): string => `${prefix}${sessionId}`

/**
 * docker run 的参数。容器的主进程是 root 的 sleep infinity，但没有任何能力；
 * 命令另用 docker exec 以沙箱 uid 执行。
 */
export const buildRunArgs = (sessionId: string, options: SandboxOptions): string[] => {
  // 后端跑在容器里时，bind mount 的源路径要用宿主机看到的路径；没配置时就是本地 userDir。
  const mountWorkspace = workspaceDir(options.hostUserDir ?? options.userDir, sessionId)
  const args = [
    'run',
    '-d',
    '--init',
    '--name',
    containerName(options.containerPrefix, sessionId),
    '--label',
    options.label,
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--pids-limit',
    String(options.pidsLimit),
    '--network',
    options.network,
    '--env',
    'HOME=/tmp/home',
    '--env',
    'LANG=C.UTF-8',
    '--env',
    'PYTHONUNBUFFERED=1',
    '--env',
    'MPLBACKEND=Agg',
    '--workdir',
    SANDBOX_WORKDIR,
    '--mount',
    `type=bind,src=${path.join(mountWorkspace, 'files')},dst=${SANDBOX_WORKDIR}`,
    '--mount',
    `type=bind,src=${path.join(mountWorkspace, 'uploads')},dst=${UPLOADS_PATH},readonly`,
    '--log-driver',
    'none',
  ]
  if (options.memoryMb !== undefined) {
    args.push('--memory', `${options.memoryMb}m`)
  }
  if (options.cpus !== undefined) {
    args.push('--cpus', String(options.cpus))
  }
  args.push(options.image, 'sleep', 'infinity')
  return args
}

/** docker exec 的公共部分：不分配终端，命令可走 stdin。 */
const execPrefix = (name: string, uid: number, gid: number): string[] => [
  'exec',
  '-i',
  '--user',
  `${uid}:${gid}`,
  '--workdir',
  SANDBOX_WORKDIR,
  name,
]

/** 执行 shell 命令：命令内容写到 stdin，避免参数长度上限。 */
export const buildShellArgs = (name: string, uid: number, gid: number): string[] => [
  ...execPrefix(name, uid, gid),
  '/bin/bash',
  '--noprofile',
  '--norc',
  '-s',
]

/** 执行 tools.py：参数一律用 --name=value 形式，路径以 - 开头也不会被当成选项。 */
export const buildToolsArgs = (
  name: string,
  uid: number,
  gid: number,
  toolArgs: readonly string[]
): string[] => [...execPrefix(name, uid, gid), TOOLS_PATH, ...toolArgs]

/** 以沙箱 uid 杀掉容器里这个 uid 的全部进程；PID 1 是 root 的 docker-init，不受影响。 */
export const buildKillArgs = (name: string, uid: number, gid: number): string[] => [
  'exec',
  '--user',
  `${uid}:${gid}`,
  name,
  '/usr/bin/kill',
  '-KILL',
  '--',
  '-1',
]

export const spawnDocker = (args: readonly string[]): ChildProcess =>
  spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] })

export type RunDockerOptions = {
  /** 写到 docker 进程的 stdin，写完关闭 */
  input?: string | Uint8Array
  /** 中止时直接 SIGKILL docker 进程；命令里的进程由调用方负责 */
  signal?: AbortSignal
  /** 超时直接 SIGKILL docker 进程 */
  timeoutMs?: number
  /** 收集 stdout/stderr 的上限，超过时保留开头和结尾 */
  maxOutputBytes?: number
}

export type DockerResult = {
  stdout: Buffer
  stderr: Buffer
  /** 退出码；被信号杀掉或没起来时为 null */
  exitCode: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  aborted: boolean
}

const DEFAULT_MAX_OUTPUT = 1024 * 1024

/** 跑一条 docker 命令并等它结束。只有 docker 进程起不来时才 reject。 */
export const runDocker = (
  args: readonly string[],
  options: RunDockerOptions = {}
): Promise<DockerResult> =>
  new Promise((resolve, reject) => {
    const child = spawnDocker(args)
    const stdout = createOutputCapture(options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT)
    const stderr = createOutputCapture(options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT)
    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')
    let timedOut = false
    let aborted = false
    let settled = false
    let timer: NodeJS.Timeout | undefined

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      options.signal?.removeEventListener('abort', onAbort)
    }

    const kill = (): void => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
      }
    }

    const onAbort = (): void => {
      aborted = true
      kill()
    }

    if (options.timeoutMs !== undefined && options.timeoutMs >= 0) {
      timer = setTimeout(() => {
        timedOut = true
        kill()
      }, options.timeoutMs)
    }
    if (options.signal !== undefined) {
      if (options.signal.aborted) {
        aborted = true
        kill()
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
    }

    // 被杀了之后继续写 stdin 会 EPIPE，不处理会变成未捕获异常。
    child.stdin?.on('error', () => {})
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(stdoutDecoder.write(chunk)))
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(stderrDecoder.write(chunk)))

    child.on('error', (error) => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      reject(error)
    })

    child.on('close', (code, signal) => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      stdout.push(stdoutDecoder.end())
      stderr.push(stderrDecoder.end())
      resolve({
        stdout: Buffer.from(stdout.result().output),
        stderr: Buffer.from(stderr.result().output),
        exitCode: aborted || timedOut ? null : code,
        signal,
        timedOut,
        aborted,
      })
    })

    if (options.input !== undefined) {
      child.stdin?.end(options.input)
    } else {
      child.stdin?.end()
    }
  })

export type OutputCaptureResult = {
  output: string
  /** 截断前的字节数 */
  outputBytes: number
}

export type OutputCapture = {
  /** 按到达顺序喂解码后的文本；onOutput 回调与截断都在这里处理 */
  push: (text: string) => void
  result: () => OutputCaptureResult
}

/** 按字节截取开头的整字符 */
const clipStart = (text: string, limit: number): string => {
  if (Buffer.byteLength(text) <= limit) {
    return text
  }
  let used = 0
  let index = 0
  for (const char of text) {
    const size = Buffer.byteLength(char)
    if (used + size > limit) {
      break
    }
    used += size
    index += char.length
  }
  return text.slice(0, index)
}

/** 按字节截取结尾的整字符 */
const clipEnd = (text: string, limit: number): string => {
  if (Buffer.byteLength(text) <= limit) {
    return text
  }
  const chars = Array.from(text)
  let used = 0
  let index = chars.length
  while (index > 0) {
    const size = Buffer.byteLength(chars[index - 1] ?? '')
    if (used + size > limit) {
      break
    }
    used += size
    index -= 1
  }
  return chars.slice(index).join('')
}

/**
 * 命令输出的收集器：总量不超过 maxBytes，保留开头和结尾两半，中间换成一行
 * 「省略 N 字节」的标记。outputBytes 是截断前的总字节数。
 * onOutput 按到达顺序收到最多 maxBytes 字节（超出预算的尾巴截掉），之后不再回调。
 */
export const createOutputCapture = (
  maxBytes: number,
  onOutput?: (chunk: string) => void
): OutputCapture => {
  const limit = Math.max(0, Math.floor(maxBytes))
  const headLimit = Math.floor(limit / 2)
  const tailLimit = limit - headLimit
  let totalBytes = 0
  let head = ''
  let headBytes = 0
  // 尾部按整块保存，超出预算时从前面整块丢掉；只在 result() 里裁一次字符边界。
  let tailChunks: string[] = []
  let tailStart = 0
  let tailBytes = 0
  let deliveredBytes = 0

  const push = (text: string): void => {
    if (text === '') {
      return
    }
    const size = Buffer.byteLength(text)
    totalBytes += size

    if (onOutput !== undefined && deliveredBytes < limit) {
      const room = limit - deliveredBytes
      const chunk = size <= room ? text : clipStart(text, room)
      if (chunk !== '') {
        deliveredBytes += Buffer.byteLength(chunk)
        onOutput(chunk)
      }
    }

    let rest = text
    if (headBytes < headLimit) {
      const room = headLimit - headBytes
      const part = size <= room ? text : clipStart(text, room)
      head += part
      headBytes += Buffer.byteLength(part)
      rest = text.slice(part.length)
    }
    if (rest === '') {
      return
    }
    tailChunks.push(rest)
    tailBytes += Buffer.byteLength(rest)
    // 丢掉前面的整块，但至少留下 tailLimit 字节（加一块的余数），避免每次 push 都裁字符串。
    while (tailStart < tailChunks.length) {
      const front = tailChunks[tailStart] ?? ''
      const frontBytes = Buffer.byteLength(front)
      if (tailBytes - frontBytes < tailLimit) {
        break
      }
      tailBytes -= frontBytes
      tailStart += 1
    }
    if (tailStart > 1024 && tailStart * 2 > tailChunks.length) {
      tailChunks = tailChunks.slice(tailStart)
      tailStart = 0
    }
  }

  const result = (): OutputCaptureResult => {
    const tailText = tailStart < tailChunks.length ? tailChunks.slice(tailStart).join('') : ''
    const tail = tailLimit > 0 ? clipEnd(tailText, tailLimit) : ''
    const tailBytesOut = Buffer.byteLength(tail)
    const omitted = totalBytes - headBytes - tailBytesOut
    if (omitted <= 0) {
      return { output: head + tail, outputBytes: totalBytes }
    }
    return {
      output: `${head}\n[省略 ${omitted} 字节]\n${tail}`,
      outputBytes: totalBytes,
    }
  }

  return { push, result }
}

/** docker 自己报的错（守护进程连不上、容器不存在等），和容器里命令的退出码区分开。 */
const DOCKER_ERROR_PATTERN =
  /^(?:docker:|Error response from daemon:|Cannot connect to the Docker daemon|error during connect|permission denied while trying to connect to the Docker daemon)/

export const isDockerFailure = (result: DockerResult): boolean => {
  if (result.exitCode === 0) {
    return false
  }
  const message = result.stderr.toString('utf8').trimStart()
  return DOCKER_ERROR_PATTERN.test(message)
}
