import path from 'node:path'

/**
 * 沙箱模块的接口。manager.ts 实现它；工具、存储和 HTTP 路由只通过这里的类型使用沙箱。
 *
 * 每个对话一个容器，第一次用到时才启动，闲置后停掉，下次用时再启动。
 * 宿主机不解析工作区里的路径：读写文件一律把路径交给容器里的 tools.py，
 * 相对路径在容器里按 /workspace 解析。
 */

/** 沙箱不可用的原因 */
export type SandboxUnavailableReason =
  /** docker 命令跑不起来 */
  | 'docker'
  /** 镜像不存在，先执行 pnpm sandbox:pull 拉取，或用 pnpm sandbox:build 本地构建 */
  | 'image'

export type SandboxAvailability =
  | { available: true }
  | { available: false; reason: SandboxUnavailableReason }

export type SandboxOptions = {
  /** 镜像名 */
  image: string
  /** 用户数据目录（data/users/<用户id>）。工作区在它下面的 workspaces/<会话id>/ */
  userDir: string
  /**
   * 宿主机上的用户数据目录。后端跑在容器里（Docker-out-of-Docker）时，
   * bind mount 的源路径必须写成宿主机看到的路径，工作区仍按 userDir 在本地创建。
   */
  hostUserDir?: string
  /** 容器名前缀：每个用户是 chatbot-sb-<用户id>-，根控制器是 chatbot-sb- */
  containerPrefix: string
  /** 命令以宿主机上运行后端的这个 uid 和 gid 执行 */
  uid: number
  gid: number
  /** 容器接入的 bridge 网络，不存在时由 startup 建出来 */
  network: string
  /** 容器的标签，startup 按它找出上次留下的容器。测试时换成别的值，免得互相干扰 */
  label: string
  /** 内存上限（MB）和 CPU 上限，不写时不限 */
  memoryMb?: number
  cpus?: number
  /** 进程数上限 */
  pidsLimit: number
  /** 这么久没有使用就 docker stop。一轮生成进行中暂停计时 */
  idleMs: number
  /** 收集命令输出的上限（字节），超过时保留开头和结尾 */
  maxOutputBytes: number
  /** 启动、回收这类事情的日志 */
  log?: (message: string) => void
}

/** 管理后台可以在运行中修改的沙箱参数；其余字段是启动级的，改配置后重启才生效。 */
export type SandboxDynamicConfig = Pick<
  SandboxOptions,
  'image' | 'memoryMb' | 'cpus' | 'pidsLimit' | 'idleMs'
>

/** 会话 id 的规则放在 shared/route.ts，地址栏、容器名和目录名用同一份。 */
export { SESSION_ID_PATTERN, isSessionId } from '../../../shared/route.ts'

/**
 * 工作区根目录：<用户数据目录>/workspaces/<会话id>。
 * files/ 沙箱可写，挂成容器里的 /workspace；uploads/ 由宿主机放入附件，在沙箱里只读。
 */
export const workspaceDir = (userDir: string, sessionId: string): string =>
  path.join(userDir, 'workspaces', sessionId)

export type SandboxErrorCode =
  /** Docker 不可用：守护进程连不上、镜像不存在、容器起不来 */
  | 'unavailable'
  /** 会话 id 不符合 SESSION_ID_PATTERN */
  | 'invalid_session'
  /** 路径不合法：空串，或者含 NUL */
  | 'invalid_path'
  /** 文件或目录不存在 */
  | 'not_found'
  /** 没有权限，包括往只读的 uploads/ 里写 */
  | 'denied'
  /** 其他失败，message 带容器里的报错 */
  | 'failed'

/** 沙箱操作失败。message 不含密钥，可以直接给模型或写进日志。 */
export class SandboxError extends Error {
  override name = 'SandboxError'
  readonly code: SandboxErrorCode
  /** 出问题的会话 id 或路径 */
  readonly target: string

  constructor(code: SandboxErrorCode, target: string, message: string) {
    super(message)
    this.code = code
    this.target = target
  }
}

/** done：退出码 0；error：退出码不是 0；timeout：超过 timeoutMs；killed：被 signal 中止 */
export type ExecStatus = 'done' | 'error' | 'timeout' | 'killed'

export type ExecResult = {
  status: ExecStatus
  /** 超时和被杀时为 null */
  exitCode: number | null
  /** stdout 和 stderr 按到达的先后合并，已按 maxOutputBytes 截断 */
  output: string
  /** 截断前的字节数 */
  outputBytes: number
  durationMs: number
}

export type ExecOptions = {
  timeoutMs: number
  /** 中止时杀掉沙箱里的全部进程，exec 以 status 为 killed 结束，不抛错 */
  signal?: AbortSignal
  /**
   * 每到一段新输出调用一次，顺序和产生的一致。
   * 合计最多回调 maxOutputBytes 字节，之后不再回调；结尾的部分由结果的 output 给出。
   */
  onOutput?: (chunk: string) => void
}

export type WorkspaceEntry = {
  /** 相对工作区根目录的路径，用 / 分隔，例如 output/chart.png */
  path: string
  size: number
  /** 修改时间，毫秒时间戳 */
  mtime: number
}

export type ListOptions = {
  /** 起点，默认工作区根目录。path 是文件时只列出它自己 */
  path?: string
  /** 往下列几层，默认 3 */
  depth?: number
  /** 只列这之后修改过的文件；给了就不列 uploads/ 下的 */
  since?: number
}

export type ReadOptions = {
  /** 从第几行开始，默认 1 */
  offset?: number
  /** 最多多少行，默认 2000 */
  limit?: number
}

/** 容器现在的状态 */
export type SandboxState = 'running' | 'stopped' | 'missing'

export type SandboxManager = {
  /** Docker 能不能用、镜像在不在。调用方负责缓存，不要每次请求都查 */
  availability: () => Promise<SandboxAvailability>
  /** 后端启动时调用：建网络，停掉带标签的容器。Docker 不可用时记一条日志，不抛错 */
  startup: () => Promise<void>
  /** 进程退出前调用：清掉闲置计时器。不停容器，下次启动时 startup 会停 */
  dispose: () => void
  /**
   * 现在就启动容器（没创建就创建，停了就启动），并算作一次使用。其余操作用到时也会自己启动。
   * created：这次是新建的，工作区里只有 uploads/。
   * reused：启动了停着的容器，或者它本来就在运行，里面的文件都还在。
   */
  ensure: (sessionId: string) => Promise<'created' | 'reused'>
  /** 容器现在的状态。只查看，不启动 */
  state: (sessionId: string) => Promise<SandboxState>
  /** 一轮生成开始。这一轮可能用到沙箱：进行中不触发闲置回收，闲置计时暂停，结束后接着计 */
  beginTurn: (sessionId: string) => void
  /** 一轮生成结束，正常结束、出错、中止都算 */
  endTurn: (sessionId: string) => void
  /** 容器没启动时先启动。Docker 层面的问题抛 SandboxError（unavailable），命令自己退出码不是 0 不算 */
  exec: (sessionId: string, command: string, options: ExecOptions) => Promise<ExecResult>
  /** 杀掉这个对话沙箱里的全部进程。容器没在运行时什么也不做 */
  kill: (sessionId: string) => Promise<void>
  /** 文本文件里一段行的原始字节，一次最多 limit 行、1 MB */
  readFile: (sessionId: string, path: string, options?: ReadOptions) => Promise<Buffer>
  /** 新建或覆盖 */
  writeFile: (sessionId: string, path: string, content: string | Uint8Array) => Promise<void>
  /** 目录树里的文件（不含目录本身和符号链接），按 path 排序 */
  list: (sessionId: string, options?: ListOptions) => Promise<WorkspaceEntry[]>
  /** 按字节流出整个文件，用于下载。读不到时在流出任何数据之前抛 SandboxError */
  openFile: (sessionId: string, path: string) => Promise<ReadableStream<Uint8Array>>
  /** 闲置回收：docker stop。容器不存在时什么也不做 */
  stop: (sessionId: string) => Promise<void>
  /** 删除会话：docker rm -f。容器不存在时什么也不做 */
  remove: (sessionId: string) => Promise<void>
  /**
   * 按标签和容器名前缀删掉这个管理器的全部容器，包括停着的和上次留下的。
   * 删除用户时用，见 doc/plan/29-multi-user.md。
   */
  removeAll?: () => Promise<void>
  /** 运行中修改镜像、内存、CPU、进程数和闲置时间；不影响已经在运行的容器 */
  configure?: (next: SandboxDynamicConfig) => void
  /** 拉取镜像，不传时用当前配置的镜像。失败抛 SandboxError（unavailable） */
  pullImage?: (image?: string) => Promise<void>
  /** 当前生效的沙箱参数，管理后台的系统状态用它显示正在用的镜像 */
  currentOptions?: () => SandboxDynamicConfig
}

/** createSandboxManager 一定实现管理方法；接口上保持可选，测试里的假管理器不用改。 */
export type SandboxController = SandboxManager &
  Required<Pick<SandboxManager, 'configure' | 'pullImage' | 'currentOptions'>>
