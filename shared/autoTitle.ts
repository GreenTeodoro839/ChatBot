/**
 * 自动标题的接受规则，Web 端使用。正式标题到达时，只有当前标题为空、
 * 等于本次流最近一个自动标题，或者就是同一条重放事件时才替换。
 * 手动改名会另外设置 locked，一旦锁定，本次轮次后面的自动标题一律不接受。
 */
export type AutoTitleDecision = {
  accepted: boolean
  /** 接受后要记住的自动标题；不接受时保持原值 */
  lastAuto: string | null
}

export const acceptAutoTitle = (
  incoming: string,
  current: string,
  lastAuto: string | null,
  locked: boolean
): AutoTitleDecision => {
  const title = incoming.trim()
  if (title === '' || locked) {
    return { accepted: false, lastAuto }
  }
  if (current === '' || current === lastAuto || current === title) {
    return { accepted: true, lastAuto: title }
  }
  return { accepted: false, lastAuto }
}
