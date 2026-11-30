import { createContext, useContext, type ReactNode } from 'react'

type MarkdownWorkspaceContextValue = {
  /** 这段正文所属的会话；没有时工作区图片和文件链接按原样显示 */
  sessionId: string | undefined
  /** 正文还在流式生成：工作区图片和文件链接等这一段生成完再换掉，避免请求半个地址 */
  streaming: boolean
}

const MarkdownWorkspaceContext = createContext<MarkdownWorkspaceContextValue>({
  sessionId: undefined,
  streaming: false,
})

/** 给整个 Markdown 渲染树提供会话 id 和流式状态，图片和文件链接据此加载工作区文件。 */
export const MarkdownWorkspaceProvider = ({
  value,
  children,
}: {
  value: MarkdownWorkspaceContextValue
  children: ReactNode
}) => (
  <MarkdownWorkspaceContext.Provider value={value}>{children}</MarkdownWorkspaceContext.Provider>
)

export const useMarkdownWorkspace = () => useContext(MarkdownWorkspaceContext)
