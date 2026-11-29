import { copyFile, link, mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { isSessionId, SandboxError, workspaceDir, type SandboxManager } from '../sandbox/types.ts'
import { isFileId, safeUploadName, type FileStore } from './files.ts'

/**
 * 会话工作区。目录布局在 sandbox/types.ts：workspaces/<会话id>/ 下面
 * files/ 给沙箱写，uploads/ 由宿主机放进附件、在沙箱里只读。
 * 这里只写 uploads/，files/ 里的路径一律交给沙箱去解析。
 */

export type WorkspaceAttachment = {
  fileId: string
  name: string
  /** 图片附件放进 uploads/image/，其余直接放在 uploads/ */
  isImage: boolean
}

export type WorkspaceDeps = {
  /** 用户数据目录，见 storage/files.ts 的 userDir */
  userDir: string
  store: FileStore
}

export type WorkspaceRemoveDeps = {
  userDir: string
  manager: SandboxManager
}

const isErrorCode = (error: unknown, code: string): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error as { code?: unknown }).code === code

/**
 * 把附件硬链接到 uploads/：图片放进 uploads/image/<清洗后的名字>，其余直接放在 uploads/。
 * 同名的旧链接先删掉；跨文件系统（EXDEV）或不允许硬链接（EPERM）时退回复制。没存过的 id 跳过。
 * 返回最终放进 uploads/ 的路径（图片写成 image/<名字>），按传入顺序去重。
 */
export const syncUploads = async (
  deps: WorkspaceDeps,
  sessionId: string,
  attachments: readonly WorkspaceAttachment[]
): Promise<string[]> => {
  const dir = path.join(workspaceDir(deps.userDir, sessionId), 'uploads')
  await mkdir(dir, { recursive: true })
  const imageDir = path.join(dir, 'image')
  const names: string[] = []
  for (const attachment of attachments) {
    if (!isFileId(attachment.fileId)) {
      continue
    }
    // 只需要文件名，不读附件内容
    const meta = await deps.store.getMeta(attachment.fileId)
    if (meta === null) {
      continue
    }
    const name = safeUploadName(attachment.name || meta.name)
    const targetDir = attachment.isImage ? imageDir : dir
    // 有图片才建 uploads/image/，没有图片时不留空目录
    if (attachment.isImage) {
      await mkdir(imageDir, { recursive: true })
    }
    const target = path.join(targetDir, name)
    await rm(target, { recursive: true, force: true })
    const source = deps.store.dataPath(attachment.fileId)
    try {
      await link(source, target)
    } catch (error) {
      if (isErrorCode(error, 'EXDEV') || isErrorCode(error, 'EPERM')) {
        await copyFile(source, target)
      } else {
        throw error
      }
    }
    const listed = attachment.isImage ? `image/${name}` : name
    if (!names.includes(listed)) {
      names.push(listed)
    }
  }
  return names
}

/**
 * 一轮里的附件同步。第一次调用真正同步，之后返回同一个 promise，
 * 这样 create_sandbox 和每个沙箱工具共用一次同步。
 */
export const createTurnSync = (
  deps: WorkspaceDeps,
  sessionId: string
): ((attachments: readonly WorkspaceAttachment[]) => Promise<string[]>) => {
  let pending: Promise<string[]> | null = null
  return (attachments) => {
    pending ??= syncUploads(deps, sessionId, attachments)
    return pending
  }
}

/**
 * 删除会话：先让沙箱删容器，再删工作区目录。递归删除不跟随符号链接，
 * 沙箱里建出来的链接不会把宿主机上的其他目录带走。
 */
export const removeSessionWorkspace = async (
  sessionId: string,
  deps: WorkspaceRemoveDeps
): Promise<void> => {
  if (!isSessionId(sessionId)) {
    throw new SandboxError('invalid_session', sessionId, `会话 id 不合法：${sessionId}`)
  }
  await deps.manager.remove(sessionId)
  await rm(workspaceDir(deps.userDir, sessionId), { recursive: true, force: true })
}
