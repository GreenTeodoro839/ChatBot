import { scryptSync, timingSafeEqual } from 'node:crypto'

/** 管理员密码和登录用户口令共用的 scrypt 参数与哈希比对。 */

export const SALT_BYTES = 16
export const HASH_BYTES = 32
export const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 } as const

/** 口令去掉首尾空白；管理员密码和用户口令都按这个规则。 */
export const normalizePassword = (value: string): string => value.trim()

export const derivePassword = (password: string, salt: Buffer): Buffer =>
  scryptSync(password, salt, HASH_BYTES, SCRYPT_OPTIONS)

/** 以固定长度比较推导出的哈希；参数坏了当作不匹配。 */
export const passwordMatches = (password: string, salt: Buffer, hash: Buffer): boolean => {
  try {
    return timingSafeEqual(derivePassword(password, salt), hash)
  } catch {
    return false
  }
}

/** 十六进制表示的字节串，长度必须正好是 bytes。 */
export const isHexBytes = (value: string, bytes: number): boolean =>
  new RegExp(`^[0-9a-fA-F]{${bytes * 2}}$`).test(value)
