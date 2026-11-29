import { createContext, useContext, type ReactNode } from 'react'

type MarkdownImageContextValue = {
  /** 这段正文所属的会话；没有时会话外的图片地址按原样显示 */
  sessionId: string | undefined
  /** 正文还在流式生成：工作区图片等这一段生成完再加载，避免请求半个地址 */
  streaming: boolean
}

const MarkdownImageContext = createContext<MarkdownImageContextValue>({
  sessionId: undefined,
  streaming: false,
})

/** 给整个 Markdown 渲染树提供会话 id 和流式状态，图片节点据此加载工作区文件。 */
export const MarkdownImageProvider = ({
  value,
  children,
}: {
  value: MarkdownImageContextValue
  children: ReactNode
}) => <MarkdownImageContext.Provider value={value}>{children}</MarkdownImageContext.Provider>

export const useMarkdownImage = () => useContext(MarkdownImageContext)
