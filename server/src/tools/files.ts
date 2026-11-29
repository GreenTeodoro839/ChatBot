import type { SandboxManager } from '../sandbox/types.ts'
import type { ChatTool, ToolContext, ToolOutcome } from './index.ts'
import {
  prepareSandbox,
  SANDBOX_PROMPT,
  sandboxFailure,
  truncateHeadTail,
  truncateMessage,
} from './sandbox.ts'

/** 沙箱里的文件工具：list_dir、read_file、write_file、create_sandbox。 */

const MAX_LIST_BYTES = 16 * 1024
const MAX_READ_LINES = 2000
const MAX_READ_BYTES = 256 * 1024
// 单行太长时截断，照 dsh 的说法注明。否则一行就能把整个字节预算用光。
const MAX_LINE_CHARS = 2000
/** create_sandbox 结果里最多列出多少个 output/ 里的文件 */
const MAX_OUTPUT_NAMES = 40

const failure = (tool: string, message: string, ctx: ToolContext): ToolOutcome => {
  const text = truncateMessage(ctx.redact(`${tool} 失败：${message}`))
  return {
    status: 'error',
    content: text,
    output: text,
    sources: null,
    pages: null,
    exitCode: null,
  }
}

const success = (content: string): ToolOutcome => ({
  status: 'done',
  content,
  output: '',
  sources: null,
  pages: null,
  exitCode: null,
})

type Directory = {
  dirs: Map<string, Directory>
  files: Set<string>
}

const emptyDirectory = (): Directory => ({ dirs: new Map(), files: new Set() })

const renderDirectory = (dir: Directory, depth: number): string[] => {
  const lines: string[] = []
  const indent = '  '.repeat(depth)
  for (const name of [...dir.dirs.keys()].sort()) {
    lines.push(`${indent}${name}/`)
    lines.push(...renderDirectory(dir.dirs.get(name) as Directory, depth + 1))
  }
  for (const name of [...dir.files].sort()) {
    lines.push(`${indent}${name}`)
  }
  return lines
}

/** 把扁平的路径列表拼成一棵缩进的树。 */
const renderTree = (paths: readonly string[]): string => {
  const root = emptyDirectory()
  for (const file of paths) {
    const parts = file.split('/')
    let current = root
    for (const part of parts.slice(0, -1)) {
      let next = current.dirs.get(part)
      if (next === undefined) {
        next = emptyDirectory()
        current.dirs.set(part, next)
      }
      current = next
    }
    const leaf = parts.at(-1)
    if (leaf !== undefined) {
      current.files.add(leaf)
    }
  }
  return renderDirectory(root, 0).join('\n')
}

const parsePositiveInt = (
  value: unknown,
  fallback: number,
  max: number | undefined
): number | null => {
  if (value === undefined) {
    return fallback
  }
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    (max !== undefined && value > max)
  ) {
    return null
  }
  return value
}

/** 有 NUL 或者不是合法 UTF-8 的文件按二进制处理。 */
const isBinary = (data: Buffer): boolean => {
  if (data.includes(0)) {
    return true
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(data)
    return false
  } catch {
    return true
  }
}

export const listDirTool: ChatTool = {
  name: 'list_dir',
  description: '列出沙箱工作区里的文件，三层以内。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '目录，默认工作区根目录' },
    },
    additionalProperties: false,
  },
  execute: async (call, ctx): Promise<ToolOutcome> => {
    const input = call.arguments.path
    const target = input === undefined ? '.' : input
    if (typeof target !== 'string' || target === '') {
      return failure('list_dir', 'path 必须是非空字符串', ctx)
    }
    try {
      const sandbox = await prepareSandbox(ctx)
      if (sandbox === null) {
        throw new Error('这一轮没有启用沙箱')
      }
      const entries = await sandbox.manager.list(sandbox.sessionId, { path: target, depth: 3 })
      if (entries.length === 0) {
        return success(`工作区 ${target} 里没有文件。`)
      }
      const body = `工作区 ${target} 里三层以内的文件：\n${renderTree(
        entries.map((entry) => entry.path)
      )}`
      return success(truncateHeadTail(body, MAX_LIST_BYTES))
    } catch (error) {
      if (ctx.signal.aborted) {
        throw error
      }
      return sandboxFailure('list_dir', error, ctx)
    }
  },
}

export const readFileTool: ChatTool = {
  name: 'read_file',
  description: '读取沙箱里的 UTF-8 文本文件，返回带行号的内容。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '文件路径，相对工作区根目录', minLength: 1 },
      offset: { type: 'integer', description: '从第几行开始，默认 1', minimum: 1 },
      limit: {
        type: 'integer',
        description: `最多返回多少行，默认 ${MAX_READ_LINES}，最大 ${MAX_READ_LINES}`,
        minimum: 1,
        maximum: MAX_READ_LINES,
      },
    },
    required: ['path'],
    additionalProperties: false,
  },
  execute: async (call, ctx): Promise<ToolOutcome> => {
    const input = typeof call.arguments.path === 'string' ? call.arguments.path : ''
    if (input === '') {
      return failure('read_file', 'path 必须是非空字符串', ctx)
    }
    const offset = parsePositiveInt(call.arguments.offset, 1, undefined)
    if (offset === null) {
      return failure('read_file', 'offset 必须是大于等于 1 的整数', ctx)
    }
    const limit = parsePositiveInt(call.arguments.limit, MAX_READ_LINES, MAX_READ_LINES)
    if (limit === null) {
      return failure('read_file', `limit 必须是 1 到 ${MAX_READ_LINES} 的整数`, ctx)
    }
    try {
      const sandbox = await prepareSandbox(ctx)
      if (sandbox === null) {
        throw new Error('这一轮没有启用沙箱')
      }
      const data = await sandbox.manager.readFile(sandbox.sessionId, input, { offset, limit })
      if (isBinary(data)) {
        return failure(
          'read_file',
          `cannot read "${input}": binary file。请用 bash 命令处理这个文件。`,
          ctx
        )
      }
      const text = data.toString('utf8')
      const body = text.endsWith('\n') ? text.slice(0, -1) : text
      const lines = body === '' ? [] : body.split('\n')
      if (lines.length === 0 && offset > 1) {
        return failure('read_file', `offset ${offset} is out of range`, ctx)
      }

      const numbered: string[] = []
      let used = 0
      let truncatedByBytes = false
      for (const [index, line] of lines.entries()) {
        const characters = [...line]
        const display =
          characters.length > MAX_LINE_CHARS
            ? `${characters.slice(0, MAX_LINE_CHARS).join('')}... (line truncated to ${MAX_LINE_CHARS} chars)`
            : line
        const entry = `${offset + index}: ${display}`
        const size = Buffer.byteLength(entry, 'utf8') + (numbered.length === 0 ? 0 : 1)
        if (used + size > MAX_READ_BYTES) {
          truncatedByBytes = true
          break
        }
        used += size
        numbered.push(entry)
      }

      const endLine = offset + numbered.length - 1
      let footer: string
      if (truncatedByBytes) {
        footer = `(Output capped. Showing lines ${offset}-${endLine}. Use offset=${endLine + 1} to continue.)`
      } else if (numbered.length < limit) {
        footer = `(End of file - total ${endLine} lines)`
      } else {
        footer = `(Showing lines ${offset}-${endLine}. Use offset=${endLine + 1} to continue.)`
      }
      const content = `<path>${input}</path>\n<type>file</type>\n<content>\n${
        numbered.length > 0 ? `${numbered.join('\n')}\n\n` : ''
      }${footer}\n</content>`
      return success(content)
    } catch (error) {
      if (ctx.signal.aborted) {
        throw error
      }
      return sandboxFailure('read_file', error, ctx)
    }
  },
}

export const writeFileTool: ChatTool = {
  name: 'write_file',
  description: '在沙箱里新建或覆盖 UTF-8 文本文件。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '文件路径，相对工作区根目录', minLength: 1 },
      content: { type: 'string', description: '完整的 UTF-8 文本内容' },
    },
    required: ['path', 'content'],
    additionalProperties: false,
  },
  execute: async (call, ctx): Promise<ToolOutcome> => {
    const input = typeof call.arguments.path === 'string' ? call.arguments.path : ''
    if (input === '') {
      return failure('write_file', 'path 必须是非空字符串', ctx)
    }
    if (typeof call.arguments.content !== 'string') {
      return failure('write_file', 'content 必须是字符串', ctx)
    }
    const content = call.arguments.content
    try {
      const sandbox = await prepareSandbox(ctx)
      if (sandbox === null) {
        throw new Error('这一轮没有启用沙箱')
      }
      await sandbox.manager.writeFile(sandbox.sessionId, input, content)
      return success(`已写入 ${input}（${Buffer.byteLength(content, 'utf8')} 字节）`)
    } catch (error) {
      if (ctx.signal.aborted) {
        throw error
      }
      return sandboxFailure('write_file', error, ctx)
    }
  },
}

/** output/ 里的文件名（相对 output/，按路径排序）。没有 output/ 或列不到时返回空。 */
const outputNames = async (manager: SandboxManager, sessionId: string): Promise<string[]> => {
  try {
    const entries = await manager.list(sessionId, { path: 'output', depth: 2 })
    return entries.map((entry) =>
      entry.path.startsWith('output/') ? entry.path.slice('output/'.length) : entry.path
    )
  } catch {
    // 没有 output/ 或列目录失败都按空目录处理，不让它变成错误
    return []
  }
}

/**
 * create_sandbox 结果里的状态行：新建的说工作区是空的；复用的说文件都还在，
 * 并列出 output/ 里已有的文件，模型不用再猜闲置回收之后还剩什么。
 */
const sandboxStateLine = async (
  ctx: ToolContext,
  ensured: 'created' | 'reused'
): Promise<string> => {
  const sandbox = ctx.sandbox
  if (sandbox === null) {
    return ''
  }
  if (ensured === 'created') {
    return '沙箱是刚创建的，工作区是空的。'
  }
  const head = '沙箱是之前创建的，现在已启动，里面的文件都还在。'
  const names = await outputNames(sandbox.manager, sandbox.sessionId)
  if (names.length === 0) {
    return `${head}output/ 目录是空的。`
  }
  const list = names.slice(0, MAX_OUTPUT_NAMES).join('、')
  const more = names.length > MAX_OUTPUT_NAMES ? ` 等 ${names.length} 个文件` : ''
  return `${head}output/ 里已有：${list}${more}。`
}

export const createSandboxTool: ChatTool = {
  name: 'create_sandbox',
  description:
    '创建用来运行代码的沙箱。只在必须实际执行代码或命令时调用：精确统计或计算、画图、读取 PDF 或 Office 文件。阅读和总结文字内容用不到它。',
  parameters: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
  execute: async (_call, ctx): Promise<ToolOutcome> => {
    try {
      const sandbox = ctx.sandbox
      if (sandbox === null) {
        throw new Error('这一轮没有启用沙箱')
      }
      sandbox.activate()
      const ensured = await sandbox.manager.ensure(sandbox.sessionId)
      const names = await sandbox.syncUploads(sandbox.attachments)
      const uploads =
        names.length > 0 ? `uploads/ 里的文件：${names.join('、')}` : 'uploads/ 目录是空的。'
      const state = await sandboxStateLine(ctx, ensured)
      return success(`${SANDBOX_PROMPT}\n\n${uploads}\n${state}`)
    } catch (error) {
      if (ctx.signal.aborted) {
        throw error
      }
      return sandboxFailure('create_sandbox', error, ctx)
    }
  },
}
