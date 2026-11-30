import { SandboxError, type SandboxUnavailableReason } from '../sandbox/types.ts'
import type { ToolContext, ToolOutcome } from './index.ts'

/** 沙箱工具共用：系统提示词、输出截断、错误结果。 */

/** 完整模式才给的一句：把为用户产出的图片和文件放进回答（照 dsh 的 file references）。 */
export const SANDBOX_DELIVERABLE_HINT =
  '优先把主要结果放在最终回答里，为用户生成的图片要用 ![说明](</workspace/文件路径>) 展示，并配一句简短说明；图片以外的文件（比如 CSV、Excel、PDF）要用 [说明](</workspace/文件路径>) 给出链接，用户点一下就能下载，不要写成图片；同一个文件已经用图片展示过，就不要再给下载链接。'

/** 完整模式的系统提示词，也是 create_sandbox 的工具结果。 */
export const SANDBOX_PROMPT = [
  '你可以用 bash 在沙箱里运行命令，用 list_dir、read_file、write_file 读写文件。你的工作目录是 /workspace，相对路径都从这里算。',
  '用户上传的文件在 uploads/ 目录里（只读），图片在 uploads/image/ 里，就是已经加载进你上下文的那几张；产出的文件写到 output/ 目录，并在回答里告诉用户文件名。',
  SANDBOX_DELIVERABLE_HINT,
  // 照 dsh 的 bash guidance：模型看到非 0 退出码时要先查清原因
  '每次 bash 结果末尾的 [exit code: N] 要检查，失败先查清原因再继续。',
].join('\n')

/** 提示模式的一句话。只说要先创建沙箱，不描述其余工具。 */
export const SANDBOX_HINT =
  '只有必须实际运行代码才能完成时（精确统计或计算、画图、转换或拼接图片、处理 PDF、Office、压缩包这类不能用文字读取的文件），先调用 create_sandbox 创建沙箱，它会返回工作区说明，上传的附件也已经放进工作区。阅读、总结、解释、翻译、改写，以及凭消息里已有的文件内容回答问题，都直接回答，不要创建沙箱。'

/** 「无」模式的系统提示词：写明沙箱不可用及原因，由模型转告用户，不要假装运行过。 */
export const sandboxUnavailablePrompt = (reason: SandboxUnavailableReason): string =>
  `代码沙箱现在用不了，因为${
    reason === 'docker'
      ? '这台机器上 Docker 没有运行'
      : '沙箱镜像还没构建，需要执行 pnpm sandbox:build'
  }。需要运行代码才能完成的请求，直接告诉用户这个原因，不要假装运行过；别的问题照常回答。`

const takeHead = (text: string, maxBytes: number): string => {
  let used = 0
  const parts: string[] = []
  for (const character of text) {
    const size = Buffer.byteLength(character, 'utf8')
    if (used + size > maxBytes) {
      break
    }
    used += size
    parts.push(character)
  }
  return parts.join('')
}

const takeTail = (text: string, maxBytes: number): string => {
  let used = 0
  const parts: string[] = []
  for (const character of [...text].reverse()) {
    const size = Buffer.byteLength(character, 'utf8')
    if (used + size > maxBytes) {
      break
    }
    used += size
    parts.push(character)
  }
  return parts.reverse().join('')
}

/** 只保留开头和结尾，不加说明，按 UTF-8 字节计。 */
export const headTail = (text: string, maxBytes: number): string => {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text
  }
  const headBudget = Math.floor(maxBytes / 2)
  // 给中间可能加的说明留一点位置
  const tailBudget = Math.max(0, maxBytes - headBudget - 64)
  return `${takeHead(text, headBudget)}${takeTail(text, tailBudget)}`
}

/** 保留开头和结尾，中间换成一行说明，按 UTF-8 字节计。 */
export const truncateHeadTail = (text: string, maxBytes: number): string => {
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes <= maxBytes) {
    return text
  }
  const headBudget = Math.floor(maxBytes / 2)
  // 给中间的说明行留一点位置
  const tailBudget = Math.max(0, maxBytes - headBudget - 64)
  const head = takeHead(text, headBudget)
  const tail = takeTail(text, tailBudget)
  const omitted = bytes - Buffer.byteLength(head) - Buffer.byteLength(tail)
  return `${head}\n\n（输出过长，省略了 ${omitted} 字节）\n\n${tail}`
}

/** 错误消息只留一小段，避免把容器的长报错整段带进上下文。 */
export const truncateMessage = (text: string, maxChars = 300): string => {
  const characters = [...text]
  return characters.length > maxChars ? characters.slice(0, maxChars).join('') : text
}

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** 沙箱操作的失败结果。unavailable 是致命错误，这一轮直接结束。 */
export const sandboxFailure = (tool: string, error: unknown, ctx: ToolContext): ToolOutcome => {
  const text = truncateMessage(ctx.redact(`${tool} 失败：${reasonOf(error)}`))
  const outcome: ToolOutcome = {
    status: 'error',
    content: text,
    output: text,
    sources: null,
    pages: null,
    exitCode: null,
  }
  if (error instanceof SandboxError && error.code === 'unavailable') {
    return { ...outcome, fatal: { kind: 'sandbox_unavailable', message: text } }
  }
  return outcome
}

/**
 * 沙箱工具的公共准备工作：算作一次使用（启动容器），并把本次请求的附件
 * 放进 uploads/。模型没先调用 create_sandbox 也照常执行。
 */
export const prepareSandbox = async (ctx: ToolContext): Promise<ToolContext['sandbox']> => {
  const sandbox = ctx.sandbox
  if (sandbox === null) {
    throw new Error('这一轮没有启用沙箱')
  }
  sandbox.activate()
  await sandbox.manager.ensure(sandbox.sessionId)
  await sandbox.syncUploads(sandbox.attachments)
  return sandbox
}
