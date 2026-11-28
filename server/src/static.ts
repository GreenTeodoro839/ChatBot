import { statSync } from 'node:fs'
import path from 'node:path'

/**
 * 把请求路径映射到 rootDir 里的文件。
 * 路径越界、指向目录、文件不存在或编码非法时返回 null。
 */
export const resolveStaticPath = (rootDir: string, urlPath: string): string | null => {
  let decoded: string
  try {
    decoded = decodeURIComponent(urlPath)
  } catch {
    return null
  }
  const relative = decoded.replace(/^\/+/, '') || 'index.html'
  const root = path.resolve(rootDir)
  const file = path.resolve(root, relative)
  if (!file.startsWith(root + path.sep)) {
    return null
  }
  try {
    const stat = statSync(file)
    return stat.isFile() ? file : null
  } catch {
    return null
  }
}
