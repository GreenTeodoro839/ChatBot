import type { Image, Link as LinkNode } from 'mdast'
import { memo, useState, type ReactNode } from 'react'
import { workspaceImagePath } from '../../../shared/workspaceImage.js'
import { workspaceFileHref } from '../../services/workspace.js'
import { openImagePreview } from '../files/ImagePreview.js'
import styles from './MarkdownImage.module.css'
import { useMarkdownImage } from './markdownImageContext.js'

const sanitizeUrl = (url: string) => {
  // 如果URL没有协议，添加默认的https协议
  if (url && !url.match(/^[a-zA-Z]+:\/\//) && !url.startsWith('mailto:')) {
    url = `https://${url}`
  }

  try {
    const parsedUrl = new URL(url)
    if (['http:', 'https:', 'mailto:'].includes(parsedUrl.protocol)) {
      return parsedUrl.toString()
    }
    return undefined
  } catch {
    return undefined
  }
}

export const Link = memo(function Link({
  node,
  children,
}: {
  node: LinkNode
  children: ReactNode
}) {
  // 页内锚点显示链接文字。
  if (node.url.startsWith('#')) {
    return children
  }

  // 邮件地址显示链接文字。
  if (node.url.startsWith('mailto:')) {
    return children
  }

  // URL 解析失败时 href 为空，链接文字仍可显示。
  const href = sanitizeUrl(node.url)

  return (
    <a href={href} title={node.title || undefined} target="_blank" rel="noreferrer">
      {children}
    </a>
  )
})

/** 原来的图片显示方式：指向图片地址的链接；也用作工作区图片加载失败时的回退 */
function ImageUrlLink({
  url,
  title,
}: {
  url: string | undefined
  title: string | null | undefined
}) {
  return (
    <a href={url} title={title ?? ''} target="_blank" rel="noreferrer">
      {url}
    </a>
  )
}

/**
 * 工作区里的图片直接显示，点击在页内预览；URL、data: 和别的路径保持原来的链接。
 * 流式生成时先不解析，等这一段正文生成完再加载。
 */
export function ImageAsLink({ node }: { node: Image }) {
  const { sessionId, streaming } = useMarkdownImage()
  const [failed, setFailed] = useState(false)
  const url = sanitizeUrl(node.url)
  const path = sessionId && !streaming ? workspaceImagePath(node.url) : null
  if (path === null || !sessionId) {
    return <ImageUrlLink url={url} title={node.title} />
  }
  if (failed) {
    return <ImageUrlLink url={url} title={node.title} />
  }
  const src = workspaceFileHref(sessionId, path)
  return (
    <button
      type="button"
      className={styles.imageButton}
      title={node.title || undefined}
      onClick={(event) => openImagePreview(src, node.alt ?? '', event.currentTarget)}
    >
      <img
        className={styles.image}
        src={src}
        alt={node.alt ?? ''}
        onError={() => setFailed(true)}
      />
    </button>
  )
}
