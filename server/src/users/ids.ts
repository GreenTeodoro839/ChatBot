import { randomBytes } from 'node:crypto'

/**
 * 登录用户的 id 规则。id 同时是目录名 users/<id>/、令牌里的身份和容器名前缀的一部分，
 * 所以只允许小写字母、数字、下划线和连字符。default 保留给没有用户时的匿名数据，见
 * doc/plan/29-multi-user.md。
 */

export const ANONYMOUS_USER_ID = 'default'

export const USER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/

export const isUserId = (value: string): boolean =>
  value !== ANONYMOUS_USER_ID && USER_ID_PATTERN.test(value)

/** u_ 加 12 位十六进制；撞上已有的 id 时一直换到没有为止。 */
export const newUserId = (taken: ReadonlySet<string> = new Set()): string => {
  for (;;) {
    const id = `u_${randomBytes(6).toString('hex')}`
    if (!taken.has(id)) {
      return id
    }
  }
}
