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

/** uploadPaths 的输入：和 WorkspaceAttachment 一样，只是名字已经解析过。 */
export type NamedUpload = { fileId: string; name: string; isImage: boolean }

/** 和 safeUploadName 一样的上限（UTF-8 字节）。 */
const MAX_UPLOAD_NAME_BYTES = 200

const takeBytes = (text: string, maxBytes: number): string => {
  let used = 0
  const parts: string[] = []
  for (const character of text) {
    const size = Buffer.byteLength(character, 'utf8')
    if (used + size > maxBytes) {
      break
    }
    used += size
    parts.push(character)
  }
  return parts.join('')
}

/** 在扩展名前加 -N，主干按需截短，结果不超过 safeUploadName 的长度上限。 */
const withSuffix = (name: string, index: number): string => {
  const suffix = `-${index}`
  const dot = name.lastIndexOf('.')
  const extension = dot > 0 ? name.slice(dot) : ''
  const stem = dot > 0 ? name.slice(0, dot) : name
  // 扩展名加后缀本身放不下时丢掉扩展名，和 safeUploadName 的截断规则一致
  const tail =
    Buffer.byteLength(extension, 'utf8') + Buffer.byteLength(suffix, 'utf8') < MAX_UPLOAD_NAME_BYTES
      ? `${suffix}${extension}`
      : suffix
  const room = MAX_UPLOAD_NAME_BYTES - Buffer.byteLength(tail, 'utf8')
  const trimmed = takeBytes(stem, room)
  if (trimmed !== '') {
    return `${trimmed}${tail}`
  }
  // 主干被截没了：退回不带扩展名的短名，仍然保证在上限内
  const short = takeBytes('file', Math.max(0, MAX_UPLOAD_NAME_BYTES - Buffer.byteLength(suffix)))
  return `${short === '' ? 'file' : short}${suffix}`
}

/**
 * 每个附件在 uploads/ 之下的相对路径。同一个 fileId 总是同一个路径；清洗后同名的不同附件，
 * 第一个保留原名，后面的在扩展名前加 -2、-3。图片（image/ 下）和其余文件（uploads/ 下）各自计数。
 */
export const uploadPaths = (uploads: readonly NamedUpload[]): Map<string, string> => {
  const paths = new Map<string, string>()
  const usedImages = new Set<string>()
  const usedFiles = new Set<string>()
  for (const upload of uploads) {
    if (paths.has(upload.fileId)) {
      continue
    }
    const used = upload.isImage ? usedImages : usedFiles
    const dir = upload.isImage ? 'image/' : ''
    const base = safeUploadName(upload.name)
    let relative = `${dir}${base}`
    if (used.has(relative)) {
      let index = 2
      while (used.has(`${dir}${withSuffix(base, index)}`)) {
        index += 1
      }
      relative = `${dir}${withSuffix(base, index)}`
    }
    used.add(relative)
    paths.set(upload.fileId, relative)
  }
  return paths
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
 * 目标路径由 uploadPaths 算，清洗后同名但 fileId 不同的附件不会互相覆盖。
 * 跨文件系统（EXDEV）或不允许硬链接（EPERM）时退回复制。没存过的 id 跳过。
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
  // 先筛出存过的附件，路径计算的范围和 context.ts 里给模型看的路径一致
  const ready: { fileId: string; name: string; isImage: boolean }[] = []
  for (const attachment of attachments) {
    if (!isFileId(attachment.fileId)) {
      continue
    }
    // 只需要文件名，不读附件内容
    const meta = await deps.store.getMeta(attachment.fileId)
    if (meta === null) {
      continue
    }
    ready.push({
      fileId: attachment.fileId,
      name: attachment.name || meta.name,
      isImage: attachment.isImage,
    })
  }
  const paths = uploadPaths(ready)
  const names: string[] = []
  for (const attachment of ready) {
    const relative = paths.get(attachment.fileId)
    if (relative === undefined) {
      continue
    }
    // 有图片才建 uploads/image/，没有图片时不留空目录
    if (attachment.isImage) {
      await mkdir(imageDir, { recursive: true })
    }
    const target = path.join(dir, relative)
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
    if (!names.includes(relative)) {
      names.push(relative)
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
