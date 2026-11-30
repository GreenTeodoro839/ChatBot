/**
 * conformance/session_fsm.qnt 的可执行对照模型。
 *
 * 只保留影响正确性的状态：服务端持久化回复与进行中的轮次、客户端的当前会话、
 * 展示内容、草稿、流状态、乐观写入和前后台。server/test/conformance.test.ts
 * 用 fsm-traces.json 里的动作序列驱动它，在每一步之后检查 5 条不变量。
 *
 * 这里不做网络与 UI 细节，动作本身就是协议文档里那些边界事件。
 */

export type StreamState = 'Idle' | 'Sending' | 'Streaming' | 'Reconnecting'
export type Lifecycle = 'Foreground' | 'Background'
export type ReplyStatus = 'pending' | 'streaming' | 'done' | 'stopped' | 'error'
export type FinalStatus = Extract<ReplyStatus, 'done' | 'stopped' | 'error'>

export type VisibleReply = {
  id: string
  status: ReplyStatus
  text: string
}

export type ServerTurn = {
  turnId: string
  replyId: string
  /** 已经发出的增量事件种类，重连时从头重发 */
  buffered: string[]
  started: boolean
  terminal: boolean
}

export type ServerSession = {
  replies: VisibleReply[]
  turn: ServerTurn | null
  /** 影响展示内容的服务端变更计数；客户端用 syncedRevision 判断自己是否已经跟上 */
  revision: number
}

export type ServerState = {
  sessions: Record<string, ServerSession>
}

export type Optimistic = {
  pending: boolean
  sessionId: string
  replyId: string
  text: string
}

export type ClientState = {
  activeSessionId: string | null
  displayedSession: string | null
  draftText: string
  streamState: StreamState
  optimistic: Optimistic | null
  lifecycle: Lifecycle
  /** 同一时刻至多一条活跃 SSE，元素是会话 id */
  streams: string[]
  visible: VisibleReply[]
  /** 每个会话最近一次展示过的内容，切回来时先用它顶上 */
  cache: Record<string, VisibleReply[]>
  /** 被丢弃的迟到事件数量，用来证明切会话后旧流没有写进当前视图 */
  droppedEvents: number
  /** 最近一次接 /stream 的结果：200 接上，404 没有进行中的一轮；与重读会话的 200 分开记 */
  reconnectStatus: number | null
  /** 已观察到的展示相关服务端版本；-1 表示缓存可能过期 */
  syncedRevision: number
}

export type ModelState = {
  server: ServerState
  client: ClientState
  lastResponse: number | null
}

export type Action =
  | { type: 'clientSend'; sessionId: string; replyId: string; text: string }
  | { type: 'clientNetworkDrop'; sessionId: string }
  | { type: 'clientReconnectStream'; sessionId: string }
  | { type: 'clientReloadSession'; sessionId: string }
  | { type: 'clientReceiveStart'; sessionId: string }
  | { type: 'clientReceiveDelta'; sessionId: string; replyId: string; text: string }
  | { type: 'clientReceiveDone'; sessionId: string; replyId: string; status: FinalStatus }
  | { type: 'clientDropLateEvent'; sessionId: string }
  | { type: 'clientSwitchSession'; sessionId: string }
  | { type: 'clientRollbackOptimistic'; sessionId: string; reason: 'reconnect404' | 'conflict409' }
  | { type: 'clientBackground' }
  | { type: 'clientForeground' }
  | { type: 'clientProcessKill' }
  | { type: 'clientReopen'; sessionId: string }
  | { type: 'serverAccept'; sessionId: string; replyId: string; turnId?: string }
  | { type: 'serverAcceptConflict'; sessionId: string }
  | { type: 'serverStart'; sessionId: string }
  | { type: 'serverDelta'; sessionId: string; text: string }
  | { type: 'serverDone'; sessionId: string }
  | { type: 'serverError'; sessionId: string }
  | { type: 'serverStop'; sessionId: string }
  | { type: 'serverFinish'; sessionId: string }

export const INVARIANTS = [
  'noStuckStreaming',
  'sessionIsolation',
  'safeOptimisticRollback',
  'eventualConvergence',
  'singleActiveStream',
] as const

export type InvariantName = (typeof INVARIANTS)[number]

const clone = <T>(value: T): T => structuredClone(value)

function requireTrue(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message)
  }
}

const sessionOf = (state: ModelState, sessionId: string): ServerSession => {
  const session = state.server.sessions[sessionId]
  requireTrue(session !== undefined, `服务端没有会话 ${sessionId}`)
  return session
}

const replyOf = (session: ServerSession, replyId: string): VisibleReply => {
  const reply = session.replies.find((item) => item.id === replyId)
  requireTrue(reply !== undefined, `服务端没有回复 ${replyId}`)
  return reply
}

const visibleReplyOf = (state: ModelState, replyId: string): VisibleReply => {
  const reply = state.client.visible.find((item) => item.id === replyId)
  requireTrue(reply !== undefined, `当前展示里没有回复 ${replyId}`)
  return reply
}

const serverHasReply = (state: ModelState, sessionId: string, replyId: string): boolean => {
  const session = state.server.sessions[sessionId]
  if (session === undefined) {
    return false
  }
  return session.replies.some((item) => item.id === replyId)
}

const writeCache = (state: ModelState): void => {
  const displayed = state.client.displayedSession
  if (displayed !== null) {
    state.client.cache[displayed] = clone(state.client.visible)
  }
}

const showServerSession = (state: ModelState, sessionId: string): void => {
  state.client.visible = clone(sessionOf(state, sessionId).replies)
  writeCache(state)
}

export const applyAction = (previous: ModelState, action: Action): ModelState => {
  const state = clone(previous)
  const client = state.client
  switch (action.type) {
    case 'serverAccept': {
      const session = sessionOf(state, action.sessionId)
      requireTrue(session.turn === null, '这个会话已经有一轮在生成')
      requireTrue(!serverHasReply(state, action.sessionId, action.replyId), '回复 id 已经存在')
      session.replies.push({ id: action.replyId, status: 'pending', text: '' })
      session.revision += 1
      session.turn = {
        turnId: action.turnId ?? `turn-${action.replyId}`,
        replyId: action.replyId,
        buffered: [],
        started: false,
        terminal: false,
      }
      state.lastResponse = 200
      return state
    }
    case 'serverAcceptConflict': {
      const session = sessionOf(state, action.sessionId)
      requireTrue(session.turn !== null, '没有进行中的一轮，不该返回 409')
      state.lastResponse = 409
      return state
    }
    case 'serverStart': {
      const session = sessionOf(state, action.sessionId)
      requireTrue(session.turn !== null, '没有进行中的一轮')
      requireTrue(!session.turn.started && !session.turn.terminal, '这一轮已经发过 start 或已结束')
      session.turn.started = true
      session.turn.buffered.push('start')
      replyOf(session, session.turn.replyId).status = 'streaming'
      session.revision += 1
      return state
    }
    case 'serverDelta': {
      const session = sessionOf(state, action.sessionId)
      const turn = session.turn
      requireTrue(turn !== null && turn.started && !turn.terminal, '这一轮没有在输出')
      turn.buffered.push('text_delta')
      const reply = replyOf(session, turn.replyId)
      reply.text += action.text
      reply.status = 'streaming'
      session.revision += 1
      return state
    }
    case 'serverDone':
    case 'serverError': {
      const session = sessionOf(state, action.sessionId)
      const turn = session.turn
      requireTrue(turn !== null && turn.started && !turn.terminal, '这一轮没有在输出')
      turn.terminal = true
      turn.buffered.push(action.type === 'serverDone' ? 'done' : 'error')
      replyOf(session, turn.replyId).status = action.type === 'serverDone' ? 'done' : 'error'
      session.revision += 1
      return state
    }
    case 'serverStop': {
      const session = sessionOf(state, action.sessionId)
      const turn = session.turn
      requireTrue(turn !== null && !turn.terminal, '没有可以停止的一轮')
      turn.terminal = true
      turn.buffered.push('done')
      replyOf(session, turn.replyId).status = 'stopped'
      session.revision += 1
      return state
    }
    case 'serverFinish': {
      const session = sessionOf(state, action.sessionId)
      requireTrue(session.turn !== null && session.turn.terminal, '这一轮还没有收尾')
      session.turn = null
      return state
    }
    case 'clientSend': {
      requireTrue(client.displayedSession === action.sessionId, '只能往当前展示的会话发送')
      requireTrue(client.streamState === 'Idle', '上一条流还没有结束')
      requireTrue(client.optimistic === null || !client.optimistic.pending, '还有乐观写入没有落定')
      requireTrue(client.lifecycle === 'Foreground', '后台不发起新请求')
      requireTrue(
        !client.visible.some((reply) => reply.id === action.replyId),
        '回复 id 已经在展示里'
      )
      client.visible.push({ id: action.replyId, status: 'pending', text: '' })
      client.draftText = ''
      client.optimistic = {
        pending: true,
        sessionId: action.sessionId,
        replyId: action.replyId,
        text: action.text,
      }
      client.streamState = 'Sending'
      state.lastResponse = null
      writeCache(state)
      return state
    }
    case 'clientNetworkDrop': {
      requireTrue(client.streamState !== 'Idle', '没有流可以断')
      client.streams = []
      client.streamState = 'Reconnecting'
      client.reconnectStatus = null
      state.lastResponse = null
      return state
    }
    case 'clientReconnectStream': {
      requireTrue(client.displayedSession === action.sessionId, '只能接当前展示的会话')
      requireTrue(
        client.streamState === 'Sending' || client.streamState === 'Reconnecting',
        '当前不在等待重连'
      )
      const session = sessionOf(state, action.sessionId)
      const turn = session.turn
      if (turn !== null && !turn.terminal) {
        if (client.optimistic?.pending) {
          requireTrue(
            client.optimistic.replyId === turn.replyId,
            '重连接到的是另一轮，乐观写入需要先回滚'
          )
          client.optimistic.pending = false
        }
        client.streams = [action.sessionId]
        client.streamState = 'Streaming'
        client.reconnectStatus = 200
        state.lastResponse = 200
        client.syncedRevision = session.revision
        showServerSession(state, action.sessionId)
        return state
      }
      // 没有进行中的一轮：404，或者刚结束、只发一条空流就关掉
      client.streams = []
      client.streamState = 'Reconnecting'
      client.reconnectStatus = 404
      state.lastResponse = 404
      return state
    }
    case 'clientReloadSession': {
      requireTrue(client.displayedSession === action.sessionId, '只能重读当前展示的会话')
      const session = sessionOf(state, action.sessionId)
      showServerSession(state, action.sessionId)
      client.syncedRevision = session.revision
      const turn = session.turn
      client.streamState = turn !== null && !turn.terminal ? 'Reconnecting' : 'Idle'
      state.lastResponse = 200
      if (
        client.optimistic?.pending &&
        serverHasReply(state, action.sessionId, client.optimistic.replyId)
      ) {
        client.optimistic.pending = false
      }
      return state
    }
    case 'clientReceiveStart': {
      requireTrue(client.displayedSession === action.sessionId, '旧会话的 start 不能写进当前视图')
      const session = sessionOf(state, action.sessionId)
      const turn = session.turn
      requireTrue(turn !== null && turn.started, '服务端还没有发 start')
      if (client.optimistic?.pending && client.optimistic.replyId === turn.replyId) {
        client.optimistic.pending = false
      }
      client.streams = [action.sessionId]
      client.streamState = 'Streaming'
      state.lastResponse = 200
      client.syncedRevision = session.revision
      showServerSession(state, action.sessionId)
      return state
    }
    case 'clientReceiveDelta': {
      requireTrue(client.streams.includes(action.sessionId), '没有这条流，事件应该被丢弃')
      requireTrue(client.displayedSession === action.sessionId, '旧会话的增量不能写进当前视图')
      const turn = sessionOf(state, action.sessionId).turn
      requireTrue(turn !== null, '服务端没有进行中的一轮')
      requireTrue(turn.replyId === action.replyId, '事件属于另一条回复')
      const reply = visibleReplyOf(state, action.replyId)
      reply.text += action.text
      reply.status = 'streaming'
      client.syncedRevision = sessionOf(state, action.sessionId).revision
      writeCache(state)
      return state
    }
    case 'clientReceiveDone': {
      requireTrue(client.streams.includes(action.sessionId), '没有这条流，终止事件应该被丢弃')
      const session = sessionOf(state, action.sessionId)
      requireTrue(session.turn !== null && session.turn.terminal, '服务端这一轮还没有结束')
      const serverReply = replyOf(session, action.replyId)
      requireTrue(serverReply.status === action.status, '终止状态与服务端不一致')
      const reply = visibleReplyOf(state, action.replyId)
      reply.status = action.status
      client.streams = []
      client.streamState = 'Idle'
      client.syncedRevision = session.revision
      writeCache(state)
      return state
    }
    case 'clientDropLateEvent': {
      requireTrue(!client.streams.includes(action.sessionId), '这条流还活着，事件不该被丢弃')
      client.droppedEvents += 1
      return state
    }
    case 'clientSwitchSession': {
      requireTrue(
        client.optimistic === null || !client.optimistic.pending,
        '乐观写入未落定时不切会话'
      )
      sessionOf(state, action.sessionId)
      client.streams = []
      client.activeSessionId = action.sessionId
      client.displayedSession = action.sessionId
      client.visible = clone(client.cache[action.sessionId] ?? [])
      client.streamState = 'Reconnecting'
      client.reconnectStatus = null
      client.syncedRevision = -1
      state.lastResponse = null
      return state
    }
    case 'clientRollbackOptimistic': {
      const optimistic = client.optimistic
      requireTrue(optimistic !== null && optimistic.pending, '没有待回滚的乐观写入')
      requireTrue(
        !serverHasReply(state, optimistic.sessionId, optimistic.replyId),
        '服务端已经有这条回复，不能回滚'
      )
      const session = sessionOf(state, optimistic.sessionId)
      if (action.reason === 'reconnect404') {
        requireTrue(client.reconnectStatus === 404, '回滚草稿只发生在重接与重读都找不到之后')
        client.streamState = 'Idle'
      } else {
        requireTrue(state.lastResponse === 409, '409 回滚要求先收到 409')
        requireTrue(session.turn !== null, '409 时服务端应有一轮在生成')
        requireTrue(session.turn.replyId !== optimistic.replyId, '409 的冲突轮次不能是这条回复')
        client.streamState = 'Reconnecting'
      }
      client.visible = client.visible.filter((reply) => reply.id !== optimistic.replyId)
      client.draftText = optimistic.text
      optimistic.pending = false
      client.streams = []
      writeCache(state)
      return state
    }
    case 'clientBackground': {
      client.lifecycle = 'Background'
      return state
    }
    case 'clientForeground': {
      client.lifecycle = 'Foreground'
      // 回前台时只要不是正在看流，就重新核对一次会话
      if (client.streamState !== 'Streaming') {
        client.streams = []
        client.streamState = 'Reconnecting'
        client.reconnectStatus = null
      }
      return state
    }
    case 'clientProcessKill': {
      client.streams = []
      client.visible = []
      // 进程被杀后本地缓存里可能留着未落定的乐观消息；重开时清掉，等服务端重读
      client.cache = {}
      client.optimistic = null
      client.streamState = 'Reconnecting'
      client.syncedRevision = -1
      return state
    }
    case 'clientReopen': {
      requireTrue(client.lifecycle === 'Foreground', '冷启动时就在前台')
      const session = sessionOf(state, action.sessionId)
      client.activeSessionId = action.sessionId
      client.displayedSession = action.sessionId
      showServerSession(state, action.sessionId)
      client.syncedRevision = session.revision
      client.streamState = session.turn !== null && !session.turn.terminal ? 'Reconnecting' : 'Idle'
      state.lastResponse = 200
      return state
    }
  }
}

const sameReplies = (left: VisibleReply[], right: VisibleReply[]): boolean =>
  left.length === right.length &&
  left.every(
    (reply, index) =>
      reply.id === right[index].id &&
      reply.status === right[index].status &&
      reply.text === right[index].text
  )

export const checkInvariants = (state: ModelState): Record<InvariantName, boolean> => {
  const client = state.client
  const displayed = client.displayedSession
  const session = displayed === null ? undefined : state.server.sessions[displayed]
  const turn = session?.turn ?? null
  const stable = client.lifecycle === 'Foreground' && client.streamState === 'Idle'

  const noStuckStreaming =
    !stable ||
    turn !== null ||
    !client.visible.some((reply) => reply.status === 'pending' || reply.status === 'streaming')

  const sessionIsolation =
    displayed !== null &&
    client.visible.every((reply) => {
      const optimistic =
        client.optimistic?.pending === true &&
        client.optimistic.sessionId === displayed &&
        client.optimistic.replyId === reply.id
      return optimistic || (session?.replies.some((item) => item.id === reply.id) ?? false)
    })

  const optimistic = client.optimistic
  const safeOptimisticRollback =
    optimistic === null ||
    optimistic.pending ||
    serverHasReply(state, optimistic.sessionId, optimistic.replyId) ||
    client.draftText === optimistic.text

  const eventualConvergence =
    !stable ||
    displayed === null ||
    turn !== null ||
    client.syncedRevision !== (session?.revision ?? -1) ||
    sameReplies(client.visible, session?.replies ?? [])

  const singleActiveStream =
    client.streams.length <= 1 &&
    (client.streams.length === 0 || client.streams[0] === client.displayedSession)

  return {
    noStuckStreaming,
    sessionIsolation,
    safeOptimisticRollback,
    eventualConvergence,
    singleActiveStream,
  }
}

type ServerSessionInput = Omit<ServerSession, 'revision'> & { revision?: number }

/** traces 里只写用到的字段，其余用这里的默认值补齐。 */
export type InitialState = {
  server: { sessions: Record<string, ServerSessionInput> }
  client?: Partial<ClientState>
  lastResponse?: number | null
}

export const loadInitial = (initial: InitialState): ModelState => ({
  server: {
    sessions: Object.fromEntries(
      Object.entries(clone(initial.server.sessions)).map(([id, session]) => [
        id,
        { ...session, revision: session.revision ?? 0 },
      ])
    ),
  },
  client: {
    activeSessionId: null,
    displayedSession: null,
    draftText: '',
    streamState: 'Idle',
    optimistic: null,
    lifecycle: 'Foreground',
    streams: [],
    visible: [],
    cache: {},
    droppedEvents: 0,
    reconnectStatus: null,
    syncedRevision: 0,
    ...clone(initial.client ?? {}),
  } as ClientState,
  lastResponse: initial.lastResponse ?? null,
})
