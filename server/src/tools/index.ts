import type { Tool, ToolCall } from '@earendil-works/pi-ai'
import type { FetchedPage, SearchSource, ToolStatus } from '../../../shared/protocol.ts'
import type { SearchAdapter } from '../search/types.ts'
import { webFetchTool, webSearchTool } from './web.ts'

/** 工具注册：模型看到的定义和真正执行的函数放在一起。 */

export type ToolContext = {
  /** 这一轮的中止信号，工具要把它传给网络请求 */
  signal: AbortSignal
  search: SearchAdapter | null
  /** 分配来源编号，同一个网址返回同一个编号；一轮之内全局递增 */
  cite: (url: string) => number
  /** 从要发给前端和模型的文字里抹掉配置的密钥 */
  redact: (text: string) => string
}

/** 输出增量。现有的两个工具都不产生增量，保留给以后带输出的工具。 */
export type ToolUpdate = (output: string) => void

/** 工具层面的致命错误：这一轮要直接结束，不再把结果交给模型。 */
export type ToolFatalError = {
  kind: 'search_unavailable'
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
  /** 搜索密钥无效或余额不足时，收尾当前工具后结束这一轮 */
  fatal?: ToolFatalError
}

export type ChatTool = {
  name: string
  description: string
  /** 普通 JSON Schema */
  parameters: Record<string, unknown>
  execute: (call: ToolCall, ctx: ToolContext, onUpdate: ToolUpdate) => Promise<ToolOutcome>
}

/** 转成 pi-ai 的 Tool 定义；执行函数不发给模型。 */
export const toToolDefinition = (tool: ChatTool): Tool => ({
  name: tool.name,
  description: tool.description,
  parameters: tool.parameters,
})

export const createTools = (): ChatTool[] => [webSearchTool, webFetchTool]

export type { FetchedPage, SearchSource, ToolStatus }
