import type { ChatEvent } from '../../../shared/protocol.ts'

/**
 * 进行中的轮次：停止接口和删除会话通过这里的 AbortController 中止上游请求。
 * 同一会话同一时间只允许一轮；这一轮的事件缓冲在内存里，供接上来的浏览器从头重发，
 * 轮次结束时释放。浏览器断开不影响这一轮，只有停止接口、删除会话和超时上限才中止。
 */

/** 观看一轮的浏览器。send / ping / close 由调用方排队，保证同一个浏览器的顺序。 */
export type TurnViewer = {
  send: (event: ChatEvent) => Promise<void>
  ping: () => Promise<void>
  close: () => Promise<void>
}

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
  /** 等所有进行中的轮次收尾；没有时立即返回 */
  waitForAll: () => Promise<void>
  /** 这个会话有没有进行中的轮次 */
  isRunning: (sessionId: string) => boolean
  /** 这个会话进行中的轮次 id；没有时返回 null */
  currentTurn: (sessionId: string) => string | null
  /** 把一条事件放进这一轮的缓冲，不发给观看者 */
  append: (turnId: string, event: ChatEvent) => void
  /** 把一条事件发给所有观看者；不等待写入，慢的浏览器不拖住生成 */
  broadcast: (turnId: string, event: ChatEvent) => void
  /** 加一个观看者；turnId 已经结束或不存在时返回 false */
  addViewer: (turnId: string, viewer: TurnViewer) => boolean
  removeViewer: (turnId: string, viewer: TurnViewer) => void
  /**
   * 把缓冲的事件从头重发给一个观看者并登记它。快照和登记同步完成，
   * 之后广播的事件排在重发之后。turnId 不存在时返回 false。
   */
  attach: (turnId: string, viewer: TurnViewer) => boolean
  /** 等这一轮结束；没有这一轮时立即返回 */
  wait: (turnId: string) => Promise<void>
  /** 结束这一轮：先发终止事件，再关掉所有观看者 */
  finish: (turnId: string, terminal: ChatEvent | null) => Promise<void>
  abortAll: () => void
  size: () => number
}

type Turn = {
  sessionId: string
  controller: AbortController
  done: Promise<void>
  finish: () => void
  /** 已经发出的事件，终止事件在最后单独发，不重复放进缓冲 */
  events: ChatEvent[]
  viewers: Set<TurnViewer>
  /** 正在收尾：不再接受新的观看者，免得它收不到终止事件 */
  ending: boolean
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
    turn.viewers.clear()
    turn.events.length = 0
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
      turns.set(turnId, {
        sessionId,
        controller,
        done,
        finish,
        events: [],
        viewers: new Set(),
        ending: false,
      })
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
    waitForAll: async () => {
      await Promise.all([...turns.values()].map((turn) => turn.done))
    },
    isRunning: (sessionId) => (bySession.get(sessionId)?.size ?? 0) > 0,
    currentTurn: (sessionId) => {
      const ids = bySession.get(sessionId)
      if (ids === undefined) {
        return null
      }
      for (const turnId of ids) {
        const turn = turns.get(turnId)
        if (turn !== undefined && !turn.ending) {
          return turnId
        }
      }
      return null
    },
    append: (turnId, event) => {
      turns.get(turnId)?.events.push(event)
    },
    broadcast: (turnId, event) => {
      const turn = turns.get(turnId)
      if (!turn) {
        return
      }
      for (const viewer of turn.viewers) {
        void viewer.send(event)
      }
    },
    addViewer: (turnId, viewer) => {
      const turn = turns.get(turnId)
      if (!turn) {
        return false
      }
      turn.viewers.add(viewer)
      return true
    },
    removeViewer: (turnId, viewer) => {
      turns.get(turnId)?.viewers.delete(viewer)
    },
    attach: (turnId, viewer) => {
      const turn = turns.get(turnId)
      if (!turn || turn.ending) {
        return false
      }
      const snapshot = [...turn.events]
      turn.viewers.add(viewer)
      // send 同步入队，先进重发的，后进广播的
      for (const event of snapshot) {
        void viewer.send(event)
      }
      return true
    },
    wait: async (turnId) => {
      await turns.get(turnId)?.done
    },
    finish: async (turnId, terminal) => {
      const turn = turns.get(turnId)
      if (!turn) {
        return
      }
      turn.ending = true
      const pending: Promise<void>[] = []
      if (terminal !== null) {
        for (const viewer of turn.viewers) {
          pending.push(viewer.send(terminal))
        }
      }
      // close 排在各自的 send 之后，浏览器收到终止事件再断流
      for (const viewer of turn.viewers) {
        pending.push(viewer.close())
      }
      // 一个停住不读的浏览器不能永远拖住收尾，等一小会儿就放行；会话已经写好盘了。
      const timeout = new Promise<void>((resolve) => {
        setTimeout(resolve, 5000).unref()
      })
      await Promise.race([Promise.all(pending), timeout])
    },
    abortAll: () => {
      for (const turn of turns.values()) {
        turn.controller.abort()
      }
    },
    size: () => turns.size,
  }
}
