/**
 * 进行中的轮次：停止接口和浏览器断连都通过这里的 AbortController 中止上游请求。
 * 同一个会话同一时间只允许一轮；删除会话时按会话中止并等它收尾。
 */

export type TurnRegistry = {
  /** 占住会话并登记这一轮；这个会话已有进行中的轮次时返回 false */
  claim: (turnId: string, sessionId: string, controller: AbortController) => boolean
  remove: (turnId: string) => void
  /** 中止这一轮；没有这一轮时返回 false */
  stop: (turnId: string) => boolean
  /** 中止这个会话进行中的轮次；返回是否真的中止了 */
  abortSession: (sessionId: string) => boolean
  /** 等这个会话进行中的轮次收尾；没有时立即返回 */
  waitForSession: (sessionId: string) => Promise<void>
  /** 这个会话有没有进行中的轮次 */
  isRunning: (sessionId: string) => boolean
  abortAll: () => void
  size: () => number
}

type Turn = {
  sessionId: string
  controller: AbortController
  done: Promise<void>
  finish: () => void
}

export const createTurnRegistry = (): TurnRegistry => {
  const turns = new Map<string, Turn>()
  /** 会话 id 到它进行中的轮次 id；正常情况下只有一个 */
  const bySession = new Map<string, Set<string>>()

  const remove = (turnId: string): void => {
    const turn = turns.get(turnId)
    if (!turn) {
      return
    }
    turns.delete(turnId)
    const ids = bySession.get(turn.sessionId)
    ids?.delete(turnId)
    if (ids !== undefined && ids.size === 0) {
      bySession.delete(turn.sessionId)
    }
    turn.finish()
  }

  return {
    claim: (turnId, sessionId, controller) => {
      if ((bySession.get(sessionId)?.size ?? 0) > 0 || turns.has(turnId)) {
        return false
      }
      let finish: () => void = () => undefined
      const done = new Promise<void>((resolve) => {
        finish = resolve
      })
      turns.set(turnId, { sessionId, controller, done, finish })
      const ids = bySession.get(sessionId)
      if (ids === undefined) {
        bySession.set(sessionId, new Set([turnId]))
      } else {
        ids.add(turnId)
      }
      return true
    },
    remove,
    stop: (turnId) => {
      const turn = turns.get(turnId)
      if (!turn) {
        return false
      }
      turn.controller.abort()
      return true
    },
    abortSession: (sessionId) => {
      const ids = bySession.get(sessionId)
      if (ids === undefined) {
        return false
      }
      let aborted = false
      for (const turnId of ids) {
        const turn = turns.get(turnId)
        if (turn !== undefined) {
          turn.controller.abort()
          aborted = true
        }
      }
      return aborted
    },
    waitForSession: async (sessionId) => {
      const ids = bySession.get(sessionId)
      if (ids === undefined) {
        return
      }
      const pending: Promise<void>[] = []
      for (const turnId of ids) {
        const turn = turns.get(turnId)
        if (turn !== undefined) {
          pending.push(turn.done)
        }
      }
      await Promise.all(pending)
    },
    isRunning: (sessionId) => (bySession.get(sessionId)?.size ?? 0) > 0,
    abortAll: () => {
      for (const turn of turns.values()) {
        turn.controller.abort()
      }
    },
    size: () => turns.size,
  }
}
