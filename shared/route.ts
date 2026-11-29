/**
 * 地址栏里的前端路由。纯逻辑，前后端共用：
 * - 前端据此把地址解析成当前会话，也据此生成要写进历史的地址；
 * - 后端据此判断哪些路径返回 index.html；
 * - 开发服务器按 SESSION_PAGE_PATTERN 决定回退范围。
 */

/** 能进地址、容器名和目录名的会话 id：字母或数字开头，之后是字母、数字、`_` `.` `-`，最长 128。 */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/

export const isSessionId = (value: string): boolean => SESSION_ID_PATTERN.test(value)

/** `/s/<任意不含斜杠的段>`，用来把「/s/ 下不合法」和「别的路径」分开。 */
const SESSION_PATH_PATTERN = /^\/s\/([^/]*)$/

/** 开发服务器把哪些路径回退到 index.html：只有合法的 `/s/<会话 id>`。 */
export const SESSION_PAGE_PATTERN = /^\/s\/[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/

/** 地址栏路径对应的页面。`invalid` 是 `/s/` 下不合法，`other` 是别的路径。 */
export type SessionRoute =
  | { kind: 'new' }
  | { kind: 'session'; id: string }
  | { kind: 'invalid' }
  | { kind: 'other' }

/** 一份会话的地址。 */
export const sessionPath = (id: string): string => `/s/${id}`

export const parseSessionPath = (pathname: string): SessionRoute => {
  if (pathname === '/') {
    return { kind: 'new' }
  }
  const match = SESSION_PATH_PATTERN.exec(pathname)
  if (match === null) {
    return { kind: 'other' }
  }
  return isSessionId(match[1]) ? { kind: 'session', id: match[1] } : { kind: 'invalid' }
}

type RewriteContext = { parsedUrl: { pathname?: string | null } }

/**
 * connect-history-api-fallback 的规则：合法的会话地址回退到 index.html，
 * 其余路径原样还回去，找不到文件就还是 404，不会变成页面。
 */
export const HISTORY_FALLBACK_REWRITES: readonly {
  readonly from: RegExp
  readonly to: string | ((context: RewriteContext) => string)
}[] = [
  { from: SESSION_PAGE_PATTERN, to: '/index.html' },
  { from: /^.*$/, to: (context) => context.parsedUrl.pathname || '/' },
]
