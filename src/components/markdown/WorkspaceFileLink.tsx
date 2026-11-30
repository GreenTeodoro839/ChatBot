import type { ReactNode } from 'react'
import { getExtension } from '../../services/attachments.js'
import { workspaceFileHref } from '../../services/workspace.js'
import { FileIcon } from '../files/FileIcon.js'
import styles from './WorkspaceFileLink.module.css'

/**
 * 回答里的工作区文件链接：文件类型图标加链接文字，点一下下载。
 * 和 dsh 的 file mention 一样是行内小控件；下载时建议的文件名是路径的最后一段。
 * ds-a 是 markdown.css 里通用链接样式的例外类，这里用它摆脱那套下划线和描边。
 */
export const WorkspaceFileLink = ({
  sessionId,
  path,
  name,
  title,
  children,
}: {
  sessionId: string
  /** 相对工作区根目录的路径 */
  path: string
  /** 路径的最后一段：下载时建议的文件名 */
  name: string
  title: string | undefined
  children: ReactNode
}) => (
  <a
    className={`ds-a ${styles.fileChip}`}
    href={workspaceFileHref(sessionId, path)}
    download={name}
    title={title ?? path}
  >
    <span className={styles.icon}>
      <FileIcon ext={getExtension(name)} />
    </span>
    <span className={styles.label}>{children}</span>
  </a>
)
