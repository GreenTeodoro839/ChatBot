import type { OutputFile } from '../../../shared/protocol.js'
import { FileCard } from '../files/FileCard.js'
import styles from './AssistantMessage.module.css'

/** 下载地址：路径相对工作区根目录，交给后端通过沙箱读取。 */
const fileHref = (sessionId: string, path: string) =>
  `/api/workspaces/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(path)}`

/** 回答下方展示本轮产出的工作区文件；没有文件时不渲染。 */
export const WorkspaceFiles = ({
  sessionId,
  files,
}: {
  sessionId: string
  files: OutputFile[]
}) => {
  if (files.length === 0) {
    return null
  }
  return (
    <div className={styles.files}>
      {files.map((file) => (
        <FileCard
          key={file.path}
          name={file.path}
          size={file.size}
          link={{
            href: fileHref(sessionId, file.path),
            target: '_blank',
            rel: 'noreferrer',
          }}
        />
      ))}
    </div>
  )
}
