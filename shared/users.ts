/**
 * 管理后台的登录用户接口。只有管理后台的前后端用，和聊天协议分开：
 * 聊天客户端不知道用户的存在，登录仍然只传口令。见 doc/plan/29-multi-user.md。
 */

export type UserSummary = {
  /** 数据目录名：users/<id>/ */
  id: string
  name: string
  /** 添加时间，毫秒时间戳 */
  createdAt: number
}

export type UsersResponse = {
  /** 有用户时前台需要登录 */
  loginRequired: boolean
  /** 按添加的先后排列 */
  users: UserSummary[]
}

export type AddUserRequest = {
  name: string
  password: string
}

export type RenameUserRequest = {
  name: string
}

export type SetUserPasswordRequest = {
  password: string
}
