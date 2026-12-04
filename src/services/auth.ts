import { create } from 'zustand'
import type { LoginRequest, StatusResponse } from '../../shared/protocol.js'
import { postJson, request, setUnauthorizedHandler } from './api/client.js'
import { resetChatForSignOut } from './chat/store.js'

/** unknown 阶段由 App 展示加载状态，不在 status 里区分 */
type AuthState = {
  status: 'loading' | 'ready' | 'error'
  /** 后端配置了登录口令 */
  authRequired: boolean
  loggedIn: boolean
}

export const useAuth = create<AuthState>(() => ({
  status: 'loading',
  authRequired: false,
  loggedIn: false,
}))

let statusTask: Promise<void> | undefined

const readStatus = async (): Promise<void> => {
  const response = await request('/api/status', {
    method: 'GET',
    headers: { Accept: 'application/json' },
  })
  const body = (await response.json()) as StatusResponse
  useAuth.setState({ status: 'ready', authRequired: body.authRequired, loggedIn: body.loggedIn })
}

/** 打开页面时读取是否需要登录；后端连不上时保持 error，由界面提供重试。 */
export const initializeAuth = (): Promise<void> => {
  if (statusTask) {
    return statusTask
  }
  useAuth.setState({ status: 'loading' })
  statusTask = (async () => {
    try {
      await readStatus()
    } catch {
      useAuth.setState({ status: 'error' })
    } finally {
      statusTask = undefined
    }
  })()
  return statusTask
}

/** 重新读取登录状态，用于后端连不上时的重试 */
export const refreshAuth = (): Promise<void> => {
  statusTask = undefined
  return initializeAuth()
}

/** 口令错误（401）和限流（429）由登录页区分；其余错误原样抛给调用方。 */
export const login = async (password: string): Promise<void> => {
  const body: LoginRequest = { password }
  await postJson('/api/auth/login', body, { allowUnauthorized: true })
  useAuth.setState({ status: 'ready', authRequired: true, loggedIn: true })
}

/** 退出后由 App 切回登录页；请求失败时保留当前登录状态，让用户重试。 */
export const logout = async (): Promise<void> => {
  await request('/api/auth/logout', { method: 'POST' })
  // 下一次登录可能是另一个人：上一个人的会话、草稿和地址都不能留着。
  resetChatForSignOut()
  useAuth.setState({ loggedIn: false })
}

/** Cookie 过期或口令被换掉时，后续任意接口的 401 都会切回登录页。 */
const markSignedOut = () => {
  resetChatForSignOut()
  useAuth.setState({ authRequired: true, loggedIn: false })
}

setUnauthorizedHandler(markSignedOut)
