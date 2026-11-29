import type { OutputFile } from '../../../shared/protocol.js'
import { workspaceFileHref } from '../../services/workspace.js'
import { FileCard } from '../files/FileCard.js'
import styles from './AssistantMessage.module.css'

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
            href: workspaceFileHref(sessionId, file.path),
            target: '_blank',
            rel: 'noreferrer',
          }}
        />
      ))}
    </div>
  )
}
