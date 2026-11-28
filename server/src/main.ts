import { readFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ApiErrorBody } from '../../shared/protocol.ts'
import { resolveStaticPath } from './static.ts'

/** 临时占位服务，M1 会整体替换为 Hono 应用。 */

const host = '127.0.0.1'
const port = Number(process.env.PORT ?? 8790)
const distDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist')

/** 静态文件常见的 Content-Type，未列出的按二进制发送 */
const contentTypes: Record<string, string> = {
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

const send = (res: ServerResponse, status: number, body: string | Buffer, type: string) => {
  res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

const server = createServer(async (req, res) => {
  const pathname = new URL(req.url ?? '/', `http://${host}:${port}`).pathname

  // 接口还没实现，统一按协议里的错误形状返回 404
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    const body: ApiErrorBody = { error: { message: 'Not Found' } }
    send(res, 404, JSON.stringify(body), 'application/json; charset=utf-8')
    return
  }

  const file = resolveStaticPath(distDir, pathname)
  if (file === null) {
    send(res, 404, 'Not Found', 'text/plain; charset=utf-8')
    return
  }
  try {
    const body = await readFile(file)
    const type = contentTypes[path.extname(file).toLowerCase()] ?? 'application/octet-stream'
    send(res, 200, body, type)
  } catch {
    send(res, 404, 'Not Found', 'text/plain; charset=utf-8')
  }
})

server.listen(port, host, () => {
  process.stdout.write(`chatbot server listening on http://${host}:${port}\n`)
})
