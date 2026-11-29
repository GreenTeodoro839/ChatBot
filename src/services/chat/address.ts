import { parseSessionPath, sessionPath, type SessionRoute } from '../../../shared/route.js'

/**
 * 地址栏和当前会话的唯一通道：切换会话的入口只调这里的函数写历史，
 * 地址和 store 的 activeId 才不会各走各的。
 */

/** 当前地址对应的路由；只读，不写历史。 */
export const readRoute = (): SessionRoute => parseSessionPath(window.location.pathname)

/** 会话 id 对应的地址；null 是欢迎页。 */
export const addressFor = (sessionId: string | null): string =>
  sessionId === null ? '/' : sessionPath(sessionId)

const write = (method: 'pushState' | 'replaceState', sessionId: string | null): boolean => {
  const path = addressFor(sessionId)
  if (window.location.pathname === path) {
    return false
  }
  window.history[method](null, '', path)
  return true
}

/** 用户主动打开一份会话或新对话：新增一条历史。地址已经是它时什么也不做。 */
export const pushSessionAddress = (sessionId: string | null): boolean =>
  write('pushState', sessionId)

/** 地址跟着状态改，不多留一条历史：新建会话、删除、替换历史、回到欢迎页时用。 */
export const replaceSessionAddress = (sessionId: string | null): void => {
  write('replaceState', sessionId)
}
