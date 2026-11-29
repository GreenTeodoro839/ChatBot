import { statSync } from 'node:fs'
import path from 'node:path'
import { parseSessionPath } from '../../../shared/route.ts'

/** 静态文件常见 Content-Type，未列出的按二进制发送 */
const CONTENT_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

export const contentTypeFor = (file: string): string =>
  CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream'

/** index.html 和普通文件不缓存，/static/ 下带内容哈希的文件长缓存。 */
export const staticCacheControl = (urlPath: string): string => {
  if (urlPath === '/' || urlPath === '/index.html') {
    return 'no-cache'
  }
  if (urlPath.startsWith('/static/') && /[.-][0-9a-f]{8,}[.-]/i.test(urlPath)) {
    return 'public, max-age=31536000, immutable'
  }
  return 'no-cache'
}

/** `/s/<合法会话 id>` 由前端处理，返回 index.html；其他路径照旧去找文件。 */
export const isSessionPagePath = (urlPath: string): boolean =>
  parseSessionPath(urlPath).kind === 'session'

/**
 * 在 /s/<id> 下打开首页时，相对资源（`static/js/...`）会以 /s/ 为基准，
 * 补一个 `<base href="/">` 让它们仍从根目录加载；`/` 和 file:// 下的首页保持原样。
 */
export const withRootBase = (html: string): string =>
  html.replace('<head>', '<head><base href="/">')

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
