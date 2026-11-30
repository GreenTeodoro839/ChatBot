/**
 * 工作区路径的最后一段，用作下载时建议的文件名，也是文件链接没有文字时的标签。
 * path 是 workspaceImagePath 的返回值（相对工作区根目录），这里只做取名字。
 */
export const workspaceFileName = (path: string): string => {
  const segments = path.split('/').filter((segment) => segment !== '')
  return segments[segments.length - 1] ?? path
}
