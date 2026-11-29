import type { ToolStatus } from '../../../shared/protocol.ts'
import type { ChatTool, ToolContext, ToolOutcome } from './index.ts'
import {
  headTail,
  prepareSandbox,
  sandboxFailure,
  truncateHeadTail,
  truncateMessage,
} from './sandbox.ts'

/** bash：在沙箱里执行命令，输出实时转发给界面。 */

const DEFAULT_TIMEOUT_SECONDS = 120
const MAX_TIMEOUT_SECONDS = 600
// 给模型看的内容约 16 KB，界面保存的上限是 64 KB，都保留开头和结尾。
const MODEL_OUTPUT_BYTES = 16 * 1024
const UI_OUTPUT_BYTES = 64 * 1024

const failure = (message: string, ctx: ToolContext): ToolOutcome => {
  const text = truncateMessage(ctx.redact(`bash 失败：${message}`))
  return {
    status: 'error',
    content: text,
    output: text,
    sources: null,
    pages: null,
    exitCode: null,
  }
}

/** 超时是秒，默认 120，最大 600；不是 1 到 600 的整数时报错。 */
const parseTimeout = (value: unknown): number | null => {
  if (value === undefined) {
    return DEFAULT_TIMEOUT_SECONDS
  }
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_TIMEOUT_SECONDS
  ) {
    return null
  }
  return value
}

export const bashTool: ChatTool = {
  name: 'bash',
  description: '在沙箱里运行 bash 命令，输出会实时显示给用户。每次调用都是新的 shell。',
  parameters: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: '要执行的 bash 命令',
        minLength: 1,
      },
      timeout: {
        type: 'integer',
        description: `超时秒数，默认 ${DEFAULT_TIMEOUT_SECONDS}，最大 ${MAX_TIMEOUT_SECONDS}`,
        minimum: 1,
        maximum: MAX_TIMEOUT_SECONDS,
      },
    },
    required: ['command'],
    additionalProperties: false,
  },
  execute: async (call, ctx, onUpdate): Promise<ToolOutcome> => {
    const command = typeof call.arguments.command === 'string' ? call.arguments.command : ''
    if (command.trim() === '') {
      return failure('command 不能为空', ctx)
    }
    const timeout = parseTimeout(call.arguments.timeout)
    if (timeout === null) {
      return failure(`timeout 必须是 1 到 ${MAX_TIMEOUT_SECONDS} 的整数秒`, ctx)
    }

    try {
      const sandbox = await prepareSandbox(ctx)
      if (sandbox === null) {
        throw new Error('这一轮没有启用沙箱')
      }
      const result = await sandbox.manager.exec(sandbox.sessionId, command, {
        timeoutMs: timeout * 1000,
        signal: ctx.signal,
        onOutput: (chunk) => onUpdate(ctx.redact(chunk)),
      })
      const raw = ctx.redact(result.output)
      // 给模型的文本保留开头和结尾，末尾补一行结束标记。
      // 说明行用 outputBytes：管理器可能已经截断过一次，截断后的长度不是真实总量。
      const totalBytes = Math.max(result.outputBytes, Buffer.byteLength(raw, 'utf8'))
      let content = headTail(raw, MODEL_OUTPUT_BYTES)
      const shownBytes = Buffer.byteLength(content, 'utf8')
      if (content === '') {
        content = '(no output)'
      }
      if (totalBytes > shownBytes) {
        content += `\n\n（输出共 ${totalBytes} 字节，过长，只保留开头和结尾）`
      }
      if (result.status === 'timeout') {
        content += `\n[timed out after ${timeout * 1000}ms]`
      } else if (result.status === 'killed') {
        content += '\n[stopped]'
      } else if (result.exitCode !== null && result.exitCode !== 0) {
        content += `\n[exit code: ${result.exitCode}]`
      }

      const status: ToolStatus =
        result.status === 'timeout' ? 'timeout' : result.status === 'done' ? 'done' : 'error'
      return {
        status,
        content,
        output: truncateHeadTail(raw, UI_OUTPUT_BYTES),
        sources: null,
        pages: null,
        exitCode:
          result.status === 'timeout' || result.status === 'killed' ? null : result.exitCode,
      }
    } catch (error) {
      if (ctx.signal.aborted) {
        throw error
      }
      return sandboxFailure('bash', error, ctx)
    }
  },
}
