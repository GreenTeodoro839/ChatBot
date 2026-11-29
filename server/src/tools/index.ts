import type { Tool, ToolCall } from '@earendil-works/pi-ai'
import type { FetchedPage, SearchSource, ToolStatus } from '../../../shared/protocol.ts'
import type { SandboxManager } from '../sandbox/types.ts'
import type { WorkspaceAttachment } from '../storage/workspace.ts'
import type { SearchAdapter } from '../search/types.ts'
import { bashTool } from './bash.ts'
import { createSandboxTool, listDirTool, readFileTool, writeFileTool } from './files.ts'
import { webFetchTool, webSearchTool } from './web.ts'

/** 工具注册：模型看到的定义和真正执行的函数放在一起。 */

/** 沙箱工具需要的本轮信息。沙箱不可用的轮次为 null。 */
export type SandboxContext = {
  sessionId: string
  manager: SandboxManager
  /** 本次请求的全部附件（历史轮次和本次提问） */
  attachments: WorkspaceAttachment[]
  /** 放进 uploads/，返回文件名 */
  syncUploads: (attachments: readonly WorkspaceAttachment[]) => Promise<string[]>
  /** 有沙箱工具跑过之后调用，这一轮后面都按完整模式处理 */
  activate: () => void
}

export type ToolContext = {
  /** 这一轮的中止信号，工具要把它传给网络请求 */
  signal: AbortSignal
  search: SearchAdapter | null
  /** 分配来源编号，同一个网址返回同一个编号；一轮之内全局递增 */
  cite: (url: string) => number
  /** 从要发给前端和模型的文字里抹掉配置的密钥 */
  redact: (text: string) => string
  /** 沙箱工具用的会话和附件；这一轮没有沙箱时为 null */
  sandbox: SandboxContext | null
}

/** 输出增量。联网工具不产生增量，沙箱的 bash 用它流式转发。 */
export type ToolUpdate = (output: string) => void

/** 工具层面的致命错误：这一轮要直接结束，不再把结果交给模型。 */
export type ToolFatalError = {
  kind: 'search_unavailable' | 'sandbox_unavailable'
  message: string
}

export type ToolOutcome = {
  status: ToolStatus
  /** 追加到上下文、给模型看的文本 */
  content: string
  /** tool_end 的 output，成功时是空字符串 */
  output: string
  /** 只有 web_search 带 */
  sources: SearchSource[] | null
  /** 只有 web_fetch 带 */
  pages: FetchedPage[] | null
  /** 只有 bash 带，其余工具为 null */
  exitCode: number | null
  /** 搜索密钥无效或余额不足、沙箱不可用时，收尾当前工具后结束这一轮 */
  fatal?: ToolFatalError
}

export type ChatTool = {
  name: string
  description: string
  /** 普通 JSON Schema */
  parameters: Record<string, unknown>
  execute: (call: ToolCall, ctx: ToolContext, onUpdate: ToolUpdate) => Promise<ToolOutcome>
}

/** 沙箱工具。create_sandbox 也是其中之一，提示模式只声明它一个。 */
export const SANDBOX_TOOL_NAMES = [
  'bash',
  'list_dir',
  'read_file',
  'write_file',
  'create_sandbox',
] as const

export const isSandboxTool = (name: string): boolean =>
  (SANDBOX_TOOL_NAMES as readonly string[]).includes(name)

/** 转成 pi-ai 的 Tool 定义；执行函数不发给模型。 */
export const toToolDefinition = (tool: ChatTool): Tool => ({
  name: tool.name,
  description: tool.description,
  parameters: tool.parameters,
})

export const createTools = (): ChatTool[] => [
  webSearchTool,
  webFetchTool,
  bashTool,
  listDirTool,
  readFileTool,
  writeFileTool,
  createSandboxTool,
]

export type { FetchedPage, SearchSource, ToolStatus }
