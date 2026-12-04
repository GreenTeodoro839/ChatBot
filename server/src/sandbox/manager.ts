import { chmod, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import {
  buildKillArgs,
  buildRunArgs,
  buildShellArgs,
  buildToolsArgs,
  containerName,
  createOutputCapture,
  isDockerFailure,
  runDocker,
  spawnDocker,
} from './docker.ts'
import type { DockerResult, RunDockerOptions } from './docker.ts'
import { isSessionId, SandboxError, workspaceDir } from './types.ts'
import type {
  ExecOptions,
  ExecResult,
  ListOptions,
  ReadOptions,
  SandboxAvailability,
  SandboxController,
  SandboxDynamicConfig,
  SandboxOptions,
  SandboxState,
  WorkspaceEntry,
} from './types.ts'

/**
 * 沙箱的生命周期：每个对话一个容器，第一次用到时创建，闲置太久停掉，下次用时再启动。
 * 宿主机不解析工作区里的路径，读写文件都交给容器里的 tools.py。
 * 容器里的主进程是 root 的 sleep infinity，但没有能力；命令以宿主机的后端 uid 执行。
 */

/** 配置里没有的字段用的默认值 */
export const DEFAULT_SANDBOX_OPTIONS = {
  image: 'chatbot-sandbox:local',
  /** 根控制器的容器前缀；每个用户的实例换成 chatbot-sb-<用户id>- */
  containerPrefix: 'chatbot-sb-',
  network: 'chatbot-sandbox-net',
  label: 'chatbot.sandbox=1',
  pidsLimit: 1024,
  idleMs: 30 * 60_000,
  maxOutputBytes: 64 * 1024,
} as const

/** docker 自身命令（inspect/start/stop 等）的超时 */
const DOCKER_TIMEOUT_MS = 30_000
/** 启动容器的超时，镜像已经拉过时很快 */
const DOCKER_RUN_TIMEOUT_MS = 60_000
/** 文件操作的超时；读取一次最多 1 MiB */
const FILE_OPERATION_TIMEOUT_MS = 60_000
/** 杀掉容器里的进程后，宿主机上的 docker exec 还没退出就再等这么久，然后 SIGKILL 它 */
const KILL_GRACE_MS = 2_000
/** tools.py 的输出上限；list 是 JSON，不能截断，所以放得比较宽 */
const TOOL_OUTPUT_LIMIT = 16 * 1024 * 1024

type SessionState = {
  timer: NodeJS.Timeout | undefined
  /** timer 到期的时间，暂停计时时用它算还剩多少 */
  deadline: number | undefined
  /** 一轮生成开始时暂停的剩余毫秒，结束时接着计 */
  pausedRemaining: number | undefined
  /** 正在进行的操作数；闲置计时只在 0 时生效 */
  busy: number
  /** 正在进行的轮次数；进行中不触发闲置回收 */
  turns: number
  /** 这一轮里有没有用过容器。用过的话计时从满格重新开始 */
  usedDuringTurn: boolean
  /** 创建或启动容器的进行中任务，避免并发执行 docker run */
  starting: Promise<'created' | 'reused'> | undefined
  /** 正在进行的 docker stop；新的操作先等它结束，免得被它顺手杀掉 */
  stopping: Promise<void> | undefined
  /** 这个会话有没有过容器。没有过的不安排闲置计时，纯聊天不碰 Docker */
  hasContainer: boolean
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const firstLine = (text: string): string => {
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed !== '') {
      return trimmed
    }
  }
  return ''
}

const isMissingContainer = (result: DockerResult): boolean =>
  /no such (object|container)/i.test(result.stderr.toString('utf8'))

const isMissingNetwork = (result: DockerResult): boolean =>
  /no such network|network .* not found/i.test(result.stderr.toString('utf8'))

const assertSession = (sessionId: string): void => {
  if (!isSessionId(sessionId)) {
    throw new SandboxError('invalid_session', sessionId, '会话 id 不合法')
  }
}

const assertPath = (target: string): void => {
  if (target === '' || target.includes('\0')) {
    throw new SandboxError('invalid_path', target, '路径不合法')
  }
}

/**
 * tools.py 的退出码转成 SandboxError：2 路径不合法、3 不存在、4 没有权限，
 * 其余非 0 是失败。docker 自己的问题（125-127、守护进程报错）算沙箱不可用。
 */
const toolFailure = (target: string, result: DockerResult): SandboxError => {
  const detail = firstLine(result.stderr.toString('utf8'))
  if (isDockerFailure(result) || result.timedOut) {
    return new SandboxError('unavailable', target, detail || 'docker 不可用')
  }
  if (result.exitCode === 125 || result.exitCode === 126 || result.exitCode === 127) {
    return new SandboxError('unavailable', target, detail || 'tools.py 无法执行')
  }
  const message = detail || `tools.py 退出码 ${result.exitCode ?? 'null'}`
  switch (result.exitCode) {
    case 2:
      return new SandboxError('invalid_path', target, message)
    case 3:
      return new SandboxError('not_found', target, message)
    case 4:
      return new SandboxError('denied', target, message)
    default:
      return new SandboxError('failed', target, message)
  }
}

/** 拉取镜像最多等这么久；大镜像在慢网络下要很久。 */
const PULL_TIMEOUT_MS = 15 * 60_000

export const createSandboxManager = (options: SandboxOptions): SandboxController => {
  const log = options.log ?? ((): void => {})
  const sessions = new Map<string, SessionState>()
  // 可以运行中修改的参数放在这里，其余字段是启动级的；已有容器不跟着变。
  const current: SandboxOptions = { ...options }
  let disposed = false
  const nameOf = (sessionId: string): string => containerName(options.containerPrefix, sessionId)

  const stateFor = (sessionId: string): SessionState => {
    const existing = sessions.get(sessionId)
    if (existing !== undefined) {
      return existing
    }
    const created: SessionState = {
      timer: undefined,
      deadline: undefined,
      pausedRemaining: undefined,
      busy: 0,
      turns: 0,
      usedDuringTurn: false,
      starting: undefined,
      stopping: undefined,
      hasContainer: false,
    }
    sessions.set(sessionId, created)
    return created
  }

  /** 跑一条 docker 管理命令，起不来的 docker 也算沙箱不可用 */
  const docker = async (
    args: readonly string[],
    runOptions: RunDockerOptions = {}
  ): Promise<DockerResult> => {
    try {
      return await runDocker(args, runOptions)
    } catch (error) {
      throw new SandboxError('unavailable', 'docker', `docker 执行失败：${messageOf(error)}`)
    }
  }

  const inspectState = async (sessionId: string): Promise<'running' | 'stopped' | 'missing'> => {
    const result = await docker(['inspect', '--format', '{{.State.Running}}', nameOf(sessionId)])
    if (result.exitCode === 0) {
      return result.stdout.toString('utf8').trim() === 'true' ? 'running' : 'stopped'
    }
    if (isMissingContainer(result)) {
      return 'missing'
    }
    throw new SandboxError('unavailable', sessionId, firstLine(result.stderr.toString('utf8')))
  }

  const createWorkspace = async (sessionId: string): Promise<void> => {
    const workspace = workspaceDir(options.userDir, sessionId)
    const files = path.join(workspace, 'files')
    const uploads = path.join(workspace, 'uploads')
    // 提示词让模型把产出写到 output/，先建好，模型不用自己 mkdir。
    const output = path.join(files, 'output')
    // Docker 会把缺失的 bind 源建成 root 的目录，沙箱 uid 就写不进去了；
    // 所以先由后端建好并给 0755。
    await mkdir(files, { recursive: true })
    await mkdir(uploads, { recursive: true })
    await mkdir(output, { recursive: true })
    await chmod(files, 0o755)
    await chmod(uploads, 0o755)
    await chmod(output, 0o755)
  }

  const startContainer = async (sessionId: string): Promise<'created' | 'reused'> => {
    const state = stateFor(sessionId)
    if (state.starting !== undefined) {
      await state.starting
      return 'reused'
    }
    const task = (async (): Promise<'created' | 'reused'> => {
      // 闲置回收可能正在 docker stop：先等它结束再 inspect，否则这个操作会撞上停下来的容器。
      if (state.stopping !== undefined) {
        await state.stopping
      }
      const name = nameOf(sessionId)
      const existing = await inspectState(sessionId)
      if (existing !== 'missing') {
        state.hasContainer = true
      }
      if (existing === 'running') {
        return 'reused'
      }
      if (existing === 'stopped') {
        const started = await docker(['start', name], { timeoutMs: DOCKER_TIMEOUT_MS })
        if (started.exitCode === 0) {
          return 'reused'
        }
        // 启动的时候容器被删掉了，下面按不存在处理，重建一次。
        if (!isMissingContainer(started)) {
          throw new SandboxError(
            'unavailable',
            sessionId,
            firstLine(started.stderr.toString('utf8'))
          )
        }
      }
      await createWorkspace(sessionId)
      const created = await docker(buildRunArgs(sessionId, current), {
        timeoutMs: DOCKER_RUN_TIMEOUT_MS,
      })
      if (created.exitCode !== 0) {
        throw new SandboxError(
          'unavailable',
          sessionId,
          firstLine(created.stderr.toString('utf8')) || '容器创建失败'
        )
      }
      state.hasContainer = true
      return 'created'
    })()
    state.starting = task
    try {
      return await task
    } finally {
      state.starting = undefined
    }
  }

  const clearTimer = (state: SessionState): void => {
    if (state.timer !== undefined) {
      clearTimeout(state.timer)
      state.timer = undefined
    }
    state.deadline = undefined
  }

  /** docker stop，同时记成这个会话的进行中任务：新的操作会先等它结束。 */
  const stopContainer = (sessionId: string): Promise<void> => {
    const state = stateFor(sessionId)
    const task = (async (): Promise<void> => {
      const result = await docker(['stop', nameOf(sessionId)], {
        timeoutMs: DOCKER_TIMEOUT_MS,
      })
      if (result.exitCode === 0 || isMissingContainer(result)) {
        return
      }
      throw new SandboxError('unavailable', sessionId, firstLine(result.stderr.toString('utf8')))
    })()
    state.stopping = task
    const done = (): void => {
      if (state.stopping === task) {
        state.stopping = undefined
      }
    }
    void task.then(done, done)
    return task
  }

  const scheduleIdle = (sessionId: string, delayMs = current.idleMs): void => {
    const state = stateFor(sessionId)
    clearTimer(state)
    // 从没用过容器的会话不安排回收，纯聊天不会因此调用 docker
    if (disposed || !state.hasContainer) {
      return
    }
    const delay = Math.max(0, delayMs)
    state.deadline = Date.now() + delay
    state.timer = setTimeout(() => {
      state.timer = undefined
      state.deadline = undefined
      // 一轮生成或一个操作正在进行时不动容器；endTurn / endUse 会重新安排
      if (disposed || state.busy > 0 || state.turns > 0) {
        return
      }
      void stopContainer(sessionId).catch((error: unknown) => {
        log(`沙箱闲置回收失败（${sessionId}）：${messageOf(error)}`)
      })
    }, delay)
    state.timer.unref()
  }

  const beginUse = (sessionId: string): void => {
    const state = stateFor(sessionId)
    state.busy += 1
    // 这一轮里用过容器：轮次结束时从满格重新计
    if (state.turns > 0) {
      state.usedDuringTurn = true
    }
    clearTimer(state)
  }

  const endUse = (sessionId: string): void => {
    const state = stateFor(sessionId)
    state.busy = Math.max(0, state.busy - 1)
    if (state.busy > 0) {
      return
    }
    if (state.turns > 0) {
      state.usedDuringTurn = true
      return
    }
    scheduleIdle(sessionId)
  }

  const beginTurn = (sessionId: string): void => {
    const state = stateFor(sessionId)
    if (state.turns === 0) {
      if (state.timer !== undefined) {
        // 暂停而不是清零：结束时接着用剩下的这段时间
        state.pausedRemaining = Math.max(0, (state.deadline ?? Date.now()) - Date.now())
        clearTimer(state)
      }
      state.usedDuringTurn = false
    }
    state.turns += 1
  }

  const endTurn = (sessionId: string): void => {
    const state = stateFor(sessionId)
    if (state.turns === 0) {
      return
    }
    state.turns -= 1
    if (state.turns > 0) {
      return
    }
    const used = state.usedDuringTurn
    const remaining = state.pausedRemaining
    state.usedDuringTurn = false
    state.pausedRemaining = undefined
    if (state.busy > 0) {
      // 操作比这一轮活得久，它结束时再安排
      return
    }
    if (used) {
      scheduleIdle(sessionId)
    } else if (remaining !== undefined) {
      scheduleIdle(sessionId, remaining)
    }
  }

  const killSandboxProcesses = async (name: string): Promise<void> => {
    await docker(buildKillArgs(name, options.uid, options.gid), { timeoutMs: 5_000 })
  }

  /** 停掉或启动容器并在这个范围内记一次使用 */
  const withContainer = async <T>(sessionId: string, action: () => Promise<T>): Promise<T> => {
    beginUse(sessionId)
    try {
      await startContainer(sessionId)
      return await action()
    } finally {
      endUse(sessionId)
    }
  }

  const runTool = async (
    sessionId: string,
    target: string,
    toolArgs: readonly string[],
    input?: string | Uint8Array
  ): Promise<DockerResult> => {
    const args = buildToolsArgs(nameOf(sessionId), options.uid, options.gid, toolArgs)
    let result: DockerResult
    try {
      result = await docker(args, {
        input,
        timeoutMs: FILE_OPERATION_TIMEOUT_MS,
        maxOutputBytes: TOOL_OUTPUT_LIMIT,
      })
    } catch (error) {
      throw new SandboxError('unavailable', target, messageOf(error))
    }
    if (result.exitCode !== 0) {
      throw toolFailure(target, result)
    }
    return result
  }

  const emptyDockerResult = (): DockerResult => ({
    stdout: Buffer.alloc(0),
    stderr: Buffer.alloc(0),
    exitCode: null,
    signal: null,
    timedOut: false,
    aborted: false,
  })

  const runExec = (
    sessionId: string,
    command: string,
    execOptions: ExecOptions
  ): Promise<ExecResult> =>
    new Promise((resolve, reject) => {
      const name = nameOf(sessionId)
      const startedAt = performance.now()
      const child = spawnDocker(buildShellArgs(name, options.uid, options.gid))
      const stdoutDecoder = new StringDecoder('utf8')
      const stderrDecoder = new StringDecoder('utf8')
      const capture = createOutputCapture(options.maxOutputBytes, execOptions.onOutput)
      let stderrSample = ''
      let reason: 'timeout' | 'killed' | undefined
      let settled = false
      let timeoutTimer: NodeJS.Timeout | undefined
      let graceTimer: NodeJS.Timeout | undefined

      const cleanup = (): void => {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer)
          timeoutTimer = undefined
        }
        if (graceTimer !== undefined) {
          clearTimeout(graceTimer)
          graceTimer = undefined
        }
        execOptions.signal?.removeEventListener('abort', onAbort)
      }

      const terminate = (kind: 'timeout' | 'killed'): void => {
        if (reason !== undefined) {
          return
        }
        reason = kind
        // 先以沙箱 uid 杀掉容器里的全部进程；docker exec 有时不会马上跟着退出。
        void killSandboxProcesses(name).catch(() => {})
        graceTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL')
          }
        }, KILL_GRACE_MS)
        graceTimer.unref()
      }

      const onAbort = (): void => {
        terminate('killed')
      }

      if (execOptions.signal !== undefined) {
        execOptions.signal.addEventListener('abort', onAbort, { once: true })
      }
      timeoutTimer = setTimeout(() => terminate('timeout'), Math.max(0, execOptions.timeoutMs))

      child.stdin?.on('error', () => {})
      child.stdout?.on('data', (chunk: Buffer) => {
        capture.push(stdoutDecoder.write(chunk))
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        const text = stderrDecoder.write(chunk)
        if (stderrSample.length < 8192) {
          stderrSample += text
        }
        capture.push(text)
      })

      child.on('error', (error) => {
        if (settled) {
          return
        }
        settled = true
        cleanup()
        reject(new SandboxError('unavailable', sessionId, `docker 执行失败：${messageOf(error)}`))
      })

      child.on('close', (code) => {
        if (settled) {
          return
        }
        settled = true
        cleanup()
        capture.push(stdoutDecoder.end())
        const tail = stderrDecoder.end()
        if (stderrSample.length < 8192) {
          stderrSample += tail
        }
        capture.push(tail)
        const result = capture.result()
        if (
          reason === undefined &&
          isDockerFailure({
            ...emptyDockerResult(),
            stderr: Buffer.from(stderrSample),
            exitCode: code,
          })
        ) {
          reject(
            new SandboxError('unavailable', sessionId, firstLine(stderrSample) || 'docker 不可用')
          )
          return
        }
        resolve({
          status: reason ?? (code === 0 ? 'done' : 'error'),
          exitCode: reason === undefined ? code : null,
          output: result.output,
          outputBytes: result.outputBytes,
          durationMs: performance.now() - startedAt,
        })
      })

      if (execOptions.signal?.aborted === true) {
        terminate('killed')
      }
      child.stdin?.end(command)
    })

  const availability = async (): Promise<SandboxAvailability> => {
    try {
      const version = await docker(['version', '--format', '{{.Server.Version}}'], {
        timeoutMs: 10_000,
      })
      if (version.exitCode !== 0 || version.stdout.toString('utf8').trim() === '') {
        return { available: false, reason: 'docker' }
      }
      const image = await docker(['image', 'inspect', current.image], { timeoutMs: 10_000 })
      if (image.exitCode !== 0) {
        return { available: false, reason: 'image' }
      }
      return { available: true }
    } catch {
      return { available: false, reason: 'docker' }
    }
  }

  const startup = async (): Promise<void> => {
    try {
      const network = await docker(['network', 'inspect', options.network], {
        timeoutMs: DOCKER_TIMEOUT_MS,
      })
      if (network.exitCode !== 0) {
        if (!isMissingNetwork(network)) {
          throw new SandboxError(
            'unavailable',
            options.network,
            firstLine(network.stderr.toString('utf8'))
          )
        }
        const created = await docker(['network', 'create', options.network], {
          timeoutMs: DOCKER_TIMEOUT_MS,
        })
        if (created.exitCode !== 0 && !/already exists/i.test(created.stderr.toString('utf8'))) {
          throw new SandboxError(
            'unavailable',
            options.network,
            firstLine(created.stderr.toString('utf8'))
          )
        }
        log(`已创建沙箱网络 ${options.network}`)
      }

      // 只找还在运行的容器；已经停掉的不再记日志，正常重启应该是安静的。
      const listed = await docker(
        ['ps', '-q', '--filter', `label=${options.label}`, '--filter', 'status=running'],
        { timeoutMs: DOCKER_TIMEOUT_MS }
      )
      if (listed.exitCode !== 0) {
        throw new SandboxError(
          'unavailable',
          options.label,
          firstLine(listed.stderr.toString('utf8'))
        )
      }
      const ids = listed.stdout
        .toString('utf8')
        .split(/\s+/)
        .filter((id) => id !== '')
      for (const id of ids) {
        const stopped = await docker(['stop', id], { timeoutMs: DOCKER_TIMEOUT_MS })
        if (stopped.exitCode !== 0 && !isMissingContainer(stopped)) {
          throw new SandboxError('unavailable', id, firstLine(stopped.stderr.toString('utf8')))
        }
        log(`已停掉上次留下的沙箱容器 ${id}`)
      }
    } catch (error) {
      log(`沙箱启动失败：${messageOf(error)}`)
    }
  }

  const dispose = (): void => {
    disposed = true
    for (const state of sessions.values()) {
      clearTimer(state)
    }
    sessions.clear()
  }

  const ensure = async (sessionId: string): Promise<'created' | 'reused'> => {
    assertSession(sessionId)
    beginUse(sessionId)
    try {
      return await startContainer(sessionId)
    } finally {
      endUse(sessionId)
    }
  }

  const state = async (sessionId: string): Promise<SandboxState> => {
    assertSession(sessionId)
    return inspectState(sessionId)
  }

  const exec = async (
    sessionId: string,
    command: string,
    execOptions: ExecOptions
  ): Promise<ExecResult> => {
    assertSession(sessionId)
    const startedAt = performance.now()
    beginUse(sessionId)
    try {
      await startContainer(sessionId)
      if (execOptions.signal?.aborted === true) {
        return {
          status: 'killed',
          exitCode: null,
          output: '',
          outputBytes: 0,
          durationMs: performance.now() - startedAt,
        }
      }
      return await runExec(sessionId, command, execOptions)
    } finally {
      endUse(sessionId)
    }
  }

  const kill = async (sessionId: string): Promise<void> => {
    assertSession(sessionId)
    beginUse(sessionId)
    try {
      const current = await inspectState(sessionId)
      if (current === 'running') {
        await killSandboxProcesses(nameOf(sessionId))
      }
    } finally {
      endUse(sessionId)
    }
  }

  const readFile = async (
    sessionId: string,
    target: string,
    readOptions: ReadOptions = {}
  ): Promise<Buffer> => {
    assertSession(sessionId)
    assertPath(target)
    return withContainer(sessionId, async () => {
      const result = await runTool(sessionId, target, [
        'read',
        `--path=${target}`,
        `--offset=${readOptions.offset ?? 1}`,
        `--limit=${readOptions.limit ?? 2000}`,
      ])
      return result.stdout
    })
  }

  const writeFile = async (
    sessionId: string,
    target: string,
    content: string | Uint8Array
  ): Promise<void> => {
    assertSession(sessionId)
    assertPath(target)
    const payload =
      typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content)
    await withContainer(sessionId, async () => {
      await runTool(sessionId, target, ['write', `--path=${target}`], payload)
    })
  }

  const list = async (
    sessionId: string,
    listOptions: ListOptions = {}
  ): Promise<WorkspaceEntry[]> => {
    assertSession(sessionId)
    if (listOptions.path !== undefined) {
      assertPath(listOptions.path)
    }
    return withContainer(sessionId, async () => {
      const args = ['list', `--path=${listOptions.path ?? '.'}`]
      if (listOptions.depth !== undefined) {
        args.push(`--depth=${listOptions.depth}`)
      }
      if (listOptions.since !== undefined) {
        args.push(`--since=${listOptions.since}`)
      }
      const result = await runTool(sessionId, listOptions.path ?? '.', args)
      let parsed: unknown
      try {
        parsed = JSON.parse(result.stdout.toString('utf8'))
      } catch {
        throw new SandboxError('failed', listOptions.path ?? '.', 'tools.py 返回的不是 JSON')
      }
      if (!Array.isArray(parsed)) {
        throw new SandboxError('failed', listOptions.path ?? '.', 'tools.py 返回的不是数组')
      }
      return parsed.map((entry: unknown): WorkspaceEntry => {
        const record = entry as { path?: unknown; size?: unknown; mtime?: unknown }
        if (
          typeof record.path !== 'string' ||
          typeof record.size !== 'number' ||
          typeof record.mtime !== 'number'
        ) {
          throw new SandboxError('failed', listOptions.path ?? '.', 'tools.py 返回的条目格式不对')
        }
        return { path: record.path, size: record.size, mtime: record.mtime }
      })
    })
  }

  const openFile = async (
    sessionId: string,
    target: string
  ): Promise<ReadableStream<Uint8Array>> => {
    assertSession(sessionId)
    assertPath(target)
    beginUse(sessionId)
    try {
      await startContainer(sessionId)
    } catch (error) {
      endUse(sessionId)
      throw error
    }

    const name = nameOf(sessionId)
    const child = spawnDocker(
      buildToolsArgs(name, options.uid, options.gid, ['cat', `--path=${target}`])
    )
    const decoder = new StringDecoder('utf8')
    let stderrSample = ''
    let finished = false
    let settled = false
    let cancelled = false
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined

    const finish = (): void => {
      if (!finished) {
        finished = true
        endUse(sessionId)
      }
    }

    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        controller = streamController
      },
      pull() {
        // 消费者跟上了，恢复读取，避免把整个大文件堆在内存里。
        child.stdout?.resume()
      },
      cancel() {
        // 取消之后不能再 enqueue 或 close，否则 controller 已关闭会抛 ERR_INVALID_STATE。
        cancelled = true
        controller = undefined
        child.kill('SIGKILL')
        finish()
      },
    })

    child.stdin?.on('error', () => {})
    child.stdin?.end()

    return await new Promise<ReadableStream<Uint8Array>>((resolve, reject) => {
      child.stdout?.on('data', (chunk: Buffer) => {
        if (cancelled) {
          return
        }
        if (!settled) {
          settled = true
          resolve(stream)
        }
        try {
          controller?.enqueue(new Uint8Array(chunk))
        } catch {
          // 流已经被取消或出错关闭，丢掉这段数据。
          return
        }
        if ((controller?.desiredSize ?? 1) <= 0) {
          child.stdout?.pause()
        }
      })

      child.stderr?.on('data', (chunk: Buffer) => {
        const text = decoder.write(chunk)
        if (stderrSample.length < 8192) {
          stderrSample += text
        }
      })

      child.on('error', (error) => {
        finish()
        if (!settled) {
          settled = true
          reject(new SandboxError('unavailable', target, `docker 执行失败：${messageOf(error)}`))
        }
      })

      child.on('close', (code) => {
        finish()
        if (!settled) {
          settled = true
          const failure = {
            ...emptyDockerResult(),
            stderr: Buffer.from(stderrSample + decoder.end()),
            exitCode: code,
          }
          if (code === 0) {
            resolve(stream)
          } else {
            reject(toolFailure(target, failure))
          }
        }
        if (cancelled) {
          return
        }
        try {
          controller?.close()
        } catch {
          // 已经出错关闭过，忽略。
        }
      })
    })
  }

  const stop = async (sessionId: string): Promise<void> => {
    assertSession(sessionId)
    clearTimer(stateFor(sessionId))
    await stopContainer(sessionId)
  }
  const remove = async (sessionId: string): Promise<void> => {
    assertSession(sessionId)
    clearTimer(stateFor(sessionId))
    sessions.delete(sessionId)
    const result = await docker(['rm', '-f', nameOf(sessionId)], {
      timeoutMs: DOCKER_TIMEOUT_MS,
    })
    if (result.exitCode !== 0 && !isMissingContainer(result)) {
      throw new SandboxError('unavailable', sessionId, firstLine(result.stderr.toString('utf8')))
    }
  }

  /** 按标签和容器名前缀找全部容器（包括停着的）一起删，删除用户时用。 */
  const removeAll = async (): Promise<void> => {
    const listed = await docker(
      [
        'ps',
        '-aq',
        '--filter',
        `label=${options.label}`,
        '--filter',
        `name=^${options.containerPrefix}`,
      ],
      { timeoutMs: DOCKER_TIMEOUT_MS }
    )
    if (listed.exitCode !== 0) {
      throw new SandboxError(
        'unavailable',
        options.containerPrefix,
        firstLine(listed.stderr.toString('utf8'))
      )
    }
    const ids = listed.stdout
      .toString('utf8')
      .split(/\s+/)
      .filter((id) => id !== '')
    for (const state of sessions.values()) {
      clearTimer(state)
    }
    sessions.clear()
    if (ids.length === 0) {
      return
    }
    const removed = await docker(['rm', '-f', ...ids], { timeoutMs: DOCKER_TIMEOUT_MS })
    if (removed.exitCode !== 0 && !isMissingContainer(removed)) {
      throw new SandboxError(
        'unavailable',
        options.containerPrefix,
        firstLine(removed.stderr.toString('utf8'))
      )
    }
  }

  // 运行中的配置只在下次启动容器时生效；已经跑着的容器保持原来的资源限制。
  const configure = (next: SandboxDynamicConfig): void => {
    current.image = next.image
    current.pidsLimit = next.pidsLimit
    current.idleMs = next.idleMs
    if (next.memoryMb === undefined) {
      delete current.memoryMb
    } else {
      current.memoryMb = next.memoryMb
    }
    if (next.cpus === undefined) {
      delete current.cpus
    } else {
      current.cpus = next.cpus
    }
  }

  const pullImage = async (image?: string): Promise<void> => {
    const target = image ?? current.image
    const result = await docker(['pull', target], { timeoutMs: PULL_TIMEOUT_MS })
    if (result.exitCode !== 0) {
      throw new SandboxError(
        'unavailable',
        target,
        firstLine(result.stderr.toString('utf8')) || '拉取镜像失败'
      )
    }
  }

  const currentOptions = (): SandboxDynamicConfig => ({
    image: current.image,
    pidsLimit: current.pidsLimit,
    idleMs: current.idleMs,
    ...(current.memoryMb === undefined ? {} : { memoryMb: current.memoryMb }),
    ...(current.cpus === undefined ? {} : { cpus: current.cpus }),
  })

  return {
    availability,
    startup,
    dispose,
    ensure,
    state,
    beginTurn,
    endTurn,
    exec,
    kill,
    readFile,
    writeFile,
    list,
    openFile,
    stop,
    remove,
    removeAll,
    configure,
    pullImage,
    currentOptions,
  }
}
