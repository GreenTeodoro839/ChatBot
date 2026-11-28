/** 进行中的轮次：停止接口和浏览器断连都通过这里的 AbortController 中止上游请求。 */

export type TurnRegistry = {
  register: (turnId: string, controller: AbortController) => void
  remove: (turnId: string) => void
  /** 中止这一轮；没有这一轮时返回 false */
  stop: (turnId: string) => boolean
  abortAll: () => void
  size: () => number
}

export const createTurnRegistry = (): TurnRegistry => {
  const turns = new Map<string, AbortController>()
  return {
    register: (turnId, controller) => {
      turns.set(turnId, controller)
    },
    remove: (turnId) => {
      turns.delete(turnId)
    },
    stop: (turnId) => {
      const controller = turns.get(turnId)
      if (!controller) {
        return false
      }
      controller.abort()
      return true
    },
    abortAll: () => {
      for (const controller of turns.values()) {
        controller.abort()
      }
    },
    size: () => turns.size,
  }
}
