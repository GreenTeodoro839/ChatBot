/** 工作区文件的下载地址：path 相对工作区根目录，交给后端通过沙箱读取。 */
export const workspaceFileHref = (sessionId: string, path: string) =>
  `/api/workspaces/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(path)}`
