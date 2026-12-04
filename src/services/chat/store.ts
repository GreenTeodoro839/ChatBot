import { create } from 'zustand'
import type {
  ChatCommand,
  ChatEvent,
  ReasoningLevel,
  TurnSettings,
} from '../../../shared/protocol.js'
import { createId } from '../../utils/id.js'
import { ApiError, stopChat, streamChat, streamSession } from '../api/client.js'
import { useUploads } from '../attachments.js'
import {
  findModelInfo,
  getSelectedModelInfo,
  getThinkingState,
  useCapabilities,
} from '../capabilities.js'
import { useSettings } from '../settings.js'
import { showToast } from '../../components/base/toastState.js'
import { closeSettings } from '../../components/settings/settingsDialogState.js'
import {
  appendBranch,
  getVisibleMessages,
  normalizeSession,
  selectVersion,
  toSessionSummary,
  type AssistantMessage,
  type Session,
  type SessionSummary,
  type UserMessage,
} from '../../../shared/session.js'
import { applyEvent, settleReply } from '../../../shared/reply.js'
import { acceptAutoTitle } from '../../../shared/autoTitle.js'
import { pushSessionAddress, readRoute, replaceSessionAddress } from './address.js'
import * as db from './db.js'
import {
  clearAllDrafts,
  clearDraft,
  clearSentDraft,
  getDraft,
  prepareDraftMessage,
  restoreDraft,
} from './drafts.js'
import { createLatestReminder } from './latestReminder.js'

/** 保留最近打开的详情；当前会话、生成中及尚未成功保存的会话不淘汰。 */
const SESSION_CACHE_LIMIT = 5
/** 流被掐断后重新接上的等待时间和次数。 */
const RETRY_DELAY = 1000
const RETRY_LIMIT = 5

type ChatState = {
  ready: boolean
  initError: boolean
  /** 历史导入或全部删除期间锁定交互，提交成功前仍展示原有记录。 */
  importingHistory: boolean
  /** 仅列表元数据，按 updatedAt 降序；流式消息更新不会改变此数组。 */
  sessions: SessionSummary[]
  sessionCache: Record<string, Session>
  sessionLoadErrors: Record<string, boolean>
  /** null 表示新对话（欢迎页） */
  activeId: string | null
  /** 正在观看的生成；停止按钮和输入框据此切换 */
  streaming: Record<string, AbortController>
}

export const useChatStore = create<ChatState>(() => ({
  ready: false,
  initError: false,
  importingHistory: false,
  sessions: [],
  sessionCache: {},
  sessionLoadErrors: {},
  activeId: null,
  streaming: {},
}))

const { getState: get, setState: set } = useChatStore

/** 一轮生成的观看状态；turnId 到了才能调停止接口。 */
type ActiveStream = {
  turnId?: string
  /** 用户已经点了停止 */
  stopping: boolean
  /** 停止请求发不出去，本地显示自行收尾 */
  stopFailed: boolean
}

const sessionAccess = new Map<string, number>()
/** 正在删除的会话及这次删除的标记；退出登录后下一个人可能用同一个 id 开始新的删除。 */
const deletingSessions = new Map<string, number>()
let deletionSequence = 0
const deletionTasks = new Set<Promise<boolean>>()
/** 每个会话同一时间只有一个观看中的流；一份 AbortController 覆盖断线重连。 */
const activeStreams = new Map<string, ActiveStream>()
/**
 * 这一轮里手动改过名的会话。锁定后，即使之后又改回临时标题，正式标题也不会再被接受；
 * 只在开始新的用户操作时清掉，断线重连沿用同一个锁定。
 */
const autoTitleLocked = new Set<string>()
let historyEpoch = 0
let accessSequence = 0
let initTask: Promise<void> | undefined
const sessionLoads = new Map<string, { promise: Promise<void> }>()

const sortSessions = (sessions: SessionSummary[]) =>
  [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)

const getSession = (id: string) => {
  const cache = get().sessionCache
  return Object.hasOwn(cache, id) ? cache[id] : undefined
}

const getStreamController = (id: string) => {
  const streams = get().streaming
  return Object.hasOwn(streams, id) ? streams[id] : undefined
}

const sameSummary = (a: SessionSummary, b: SessionSummary) =>
  a.title === b.title && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt

const omitKey = <T>(record: Record<string, T>, key: string): Record<string, T> =>
  Object.hasOwn(record, key)
    ? Object.fromEntries(Object.entries(record).filter(([id]) => id !== key))
    : record

const touchSession = (id: string) => sessionAccess.set(id, ++accessSequence)

const trimSessionCache = () => {
  const state = get()
  const ids = Object.keys(state.sessionCache)
  if (ids.length <= SESSION_CACHE_LIMIT) {
    return
  }
  const removable = ids
    .filter(
      (id) =>
        id !== state.activeId && !Object.hasOwn(state.streaming, id) && !deletingSessions.has(id)
    )
    .sort((a, b) => (sessionAccess.get(a) ?? 0) - (sessionAccess.get(b) ?? 0))
  const evicted = new Set(removable.slice(0, ids.length - SESSION_CACHE_LIMIT))
  for (const id of evicted) {
    sessionAccess.delete(id)
  }
  if (evicted.size > 0) {
    set({
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([id]) => !evicted.has(id))
      ),
    })
  }
}

const updateSession = (id: string, update: (session: Session) => Session) =>
  set((state) => {
    const previous = Object.hasOwn(state.sessionCache, id) ? state.sessionCache[id] : undefined
    if (!previous) {
      return state
    }
    const session = update(previous)
    if (session === previous) {
      return state
    }
    return {
      sessionCache: { ...state.sessionCache, [id]: session },
      sessions: sameSummary(previous, session)
        ? state.sessions
        : sortSessions(
            state.sessions.map((summary) =>
              summary.id === id ? toSessionSummary(session) : summary
            )
          ),
    }
  })

const updateReply = (sessionId: string, reply: AssistantMessage) =>
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.id === reply.id
        ? { ...reply, parentId: message.parentId, selectedChildId: message.selectedChildId }
        : message
    ),
  }))

/** 会话已在别处删除：从列表和缓存里去掉，正在观看就断开。 */
const dropSession = (sessionId: string) => {
  getStreamController(sessionId)?.abort()
  sessionLoads.delete(sessionId)
  sessionAccess.delete(sessionId)
  activeStreams.delete(sessionId)
  clearDraft(sessionId)
  const wasActive = get().activeId === sessionId
  set((state) => ({
    sessions: state.sessions.filter((session) => session.id !== sessionId),
    sessionCache: Object.fromEntries(
      Object.entries(state.sessionCache).filter(([id]) => id !== sessionId)
    ),
    sessionLoadErrors: omitKey(state.sessionLoadErrors, sessionId),
    streaming: omitKey(state.streaming, sessionId),
    activeId: state.activeId === sessionId ? null : state.activeId,
  }))
  if (wasActive) {
    replaceSessionAddress(null)
  }
}

/**
 * 退出登录或登录态失效时清空上一个人的本地状态：中止观看中的流、丢掉会话列表和
 * 详情、草稿及其上传、进行中的导入，把地址退回 `/`。设备设置和模型列表不属于账号，保留。
 * 异步读取带回的结果靠 historyEpoch 判断是否已经换了人，换人后一律不再写 store。
 */
export const resetChatForSignOut = () => {
  for (const controller of Object.values(get().streaming)) {
    controller.abort()
  }
  historyEpoch += 1
  initTask = undefined
  sessionLoads.clear()
  sessionAccess.clear()
  deletingSessions.clear()
  deletionTasks.clear()
  activeStreams.clear()
  autoTitleLocked.clear()
  set({
    ready: false,
    initError: false,
    importingHistory: false,
    sessions: [],
    sessionCache: {},
    sessionLoadErrors: {},
    activeId: null,
    streaming: {},
  })
  clearAllDrafts()
  db.resetImportState()
  closeSettings()
  replaceSessionAddress(null)
}

/** 服务器上的摘要为准，但保留正在生成的本地会话（新会话可能刚建好还没到服务器）。 */
const mergeSummaries = (server: SessionSummary[], state: ChatState): SessionSummary[] => {
  const ids = new Set(server.map((session) => session.id))
  const pending = state.sessions.filter(
    (session) => !ids.has(session.id) && Object.hasOwn(state.streaming, session.id)
  )
  return sortSessions([...server, ...pending])
}

const refreshSessionSummaries = async () => {
  const epoch = historyEpoch
  try {
    const summaries = await db.loadSessionSummaries()
    if (epoch === historyEpoch) {
      // 读取期间退出登录：这份列表属于上一个人，不能写回来。
      set((state) => ({ sessions: mergeSummaries(summaries, state) }))
    }
  } catch (error) {
    db.reportStorageError('read session summaries')(error)
  }
}

/**
 * 从后端重新读一份会话；这是流的最终结果，也是切换版本后的权威状态。
 * 返回 null 表示服务器上没有这份会话（404，已经在别处删除或从未建立）；
 * 返回 undefined 表示这次读取失败，调用方沿用原来的兜底。
 */
const refreshSession = async (sessionId: string): Promise<Session | null | undefined> => {
  const epoch = historyEpoch
  let loaded: Session | undefined
  try {
    loaded = await db.loadSession(sessionId)
  } catch (error) {
    db.reportStorageError('reload session')(error)
    return undefined
  }
  if (epoch !== historyEpoch) {
    // 读取期间退出登录：这份会话属于上一个人，丢掉。
    return undefined
  }
  if (!loaded) {
    dropSession(sessionId)
    return null
  }
  const session = normalizeSession(loaded)
  touchSession(sessionId)
  set((state) => {
    const known = state.sessions.some((summary) => summary.id === sessionId)
    const sessions = known
      ? sortSessions(
          state.sessions.map((summary) =>
            summary.id === sessionId ? toSessionSummary(session) : summary
          )
        )
      : sortSessions([...state.sessions, toSessionSummary(session)])
    return {
      sessionCache: { ...state.sessionCache, [sessionId]: session },
      sessions,
      sessionLoadErrors: omitKey(state.sessionLoadErrors, sessionId),
    }
  })
  void refreshSessionSummaries()
  trimSessionCache()
  return session
}

/** 等所有回复的收尾完成 */
const waitForIdle = (sessionId?: string) =>
  new Promise<void>((resolve) => {
    const isIdle = (state: ChatState) =>
      sessionId === undefined
        ? Object.keys(state.streaming).length === 0
        : !Object.hasOwn(state.streaming, sessionId)
    if (isIdle(get())) {
      resolve()
      return
    }
    const unsubscribe = useChatStore.subscribe((state) => {
      if (isIdle(state)) {
        unsubscribe()
        resolve()
      }
    })
  })

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })

/** 按当前模型和开关创建回复占位；形状和后端存下的一致。 */
const createReply = (): AssistantMessage => {
  const { thinking, thinkingLevel, search } = useSettings.getState()
  const models = useCapabilities.getState().models
  const model = getSelectedModelInfo()
  const thinkingState = getThinkingState(model, thinking, thinkingLevel)
  return {
    id: createId(),
    role: 'assistant',
    createdAt: Date.now(),
    model: model ? { provider: model.provider, name: model.name } : null,
    thinking: thinkingState.reasoning !== 'off',
    search: search && models?.web.available === true,
    replay: null,
    status: 'pending',
    blocks: [],
  }
}

/** 每次操作都带上的这一轮设置；模型已不可用时返回 null。 */
const buildTurnSettings = (reply: AssistantMessage): TurnSettings | null => {
  const models = useCapabilities.getState().models
  const model = findModelInfo(models, reply.model)
  if (!reply.model || !model) {
    return null
  }
  const settings = useSettings.getState()
  const reasoning: ReasoningLevel = getThinkingState(
    model,
    reply.thinking ?? false,
    settings.thinkingLevel
  ).reasoning
  return {
    model: reply.model,
    reasoning,
    tools: {
      web: reply.search === true && models?.web.available === true,
    },
    client: {
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      locale: settings.locale,
      reminder: createLatestReminder(settings),
    },
  }
}

/** 重新接上时从空回复合并，后端会把这一轮到目前为止的事件从头重发。 */
const replyPlaceholder = (reply: AssistantMessage): AssistantMessage => ({
  ...reply,
  status: 'pending',
  blocks: [],
  replay: null,
  usage: undefined,
  stopReason: undefined,
  files: undefined,
  error: undefined,
})

const isPreAcceptError = (error: unknown) =>
  error instanceof ApiError && (error.kind === 'http' || error.kind === 'network')

const isMissing = (error: unknown) => error instanceof ApiError && error.status === 404

/** 请求在开流之前就失败了：撤掉本地改动。 */
type RejectHandler = () => void

/**
 * 观看一轮生成：先显示后端的流，断线时每秒重接一次，最多五次，再重新读会话。
 * 停止只调停止接口；操作在开流前失败时撤掉乐观更新。
 */
const followTurn = async (
  sessionId: string,
  baseReply: AssistantMessage,
  command?: ChatCommand,
  onRejected?: RejectHandler
): Promise<void> => {
  /** 开流时属于哪一位用户；退出登录会把它加一，之后这一轮的收尾不能再写 store。 */
  const epoch = historyEpoch
  const controller = new AbortController()
  const stream: ActiveStream = { stopping: false, stopFailed: false }
  if (command !== undefined) {
    // 新的用户操作开始，上一轮的手动改名锁定不再适用。
    autoTitleLocked.delete(sessionId)
  }
  activeStreams.set(sessionId, stream)
  set((state) => ({ streaming: { ...state.streaming, [sessionId]: controller } }))

  let reply = baseReply
  let blockIndexes = new Map<number, number>()
  let frame = 0
  let terminal: 'done' | 'error' | null = null
  /** 这次连接有没有收到 start；附加的流在收到 start 之前关掉时直接重读会话。 */
  let started = false
  /** 这一轮所有连接里有没有收到过 start；没收到说明后端可能根本没受理操作。 */
  let everStarted = false
  /** 这次连接是不是接上的一轮（而不是发操作的那条流）。 */
  let attached = false
  /** 这次连接里最近接受过的自动标题；手动改名后它和当前标题对不上，后面的自动标题就不再接受。 */
  let autoTitle: string | null = null
  const flush = () => {
    cancelAnimationFrame(frame)
    frame = 0
    if (epoch === historyEpoch) {
      updateReply(sessionId, reply)
    }
  }
  const schedule = () => {
    frame ||= requestAnimationFrame(flush)
  }
  const reset = () => {
    reply = replyPlaceholder(baseReply)
    blockIndexes = new Map()
    cancelAnimationFrame(frame)
    frame = 0
    if (epoch === historyEpoch) {
      updateReply(sessionId, reply)
    }
  }

  const consume = async (events: AsyncIterable<ChatEvent>): Promise<'finished' | 'cut'> => {
    autoTitle = null
    for await (const event of events) {
      if (epoch !== historyEpoch) {
        // 退出登录后才到的事件不能再写 store：两个人可能有相同的会话 id。
        return 'cut'
      }
      if (event.type === 'start') {
        started = true
        everStarted = true
        stream.turnId = event.turnId
      } else if (event.type === 'title') {
        const title = event.title.trim()
        const current = getSession(sessionId)?.title ?? ''
        const decision = acceptAutoTitle(title, current, autoTitle, autoTitleLocked.has(sessionId))
        if (decision.accepted && !get().importingHistory) {
          autoTitle = decision.lastAuto
          if (current !== title) {
            updateSession(sessionId, (session) => ({ ...session, title }))
          }
        }
      }
      if (event.type === 'error') {
        reply = settleReply(reply, 'error', Date.now(), {
          kind: event.kind,
          message: event.message,
        })
        terminal = 'error'
      } else {
        reply = applyEvent(reply, event, Date.now(), blockIndexes)
        if (event.type === 'done') {
          terminal = 'done'
        }
      }
      schedule()
      if (event.type === 'done' || event.type === 'error') {
        return 'finished'
      }
    }
    return 'cut'
  }

  /** 开流请求本身抛出的错误归类；已断开和协议错误都按流断了处理。 */
  const classify = (
    error: unknown,
    fromOperation: boolean
  ): 'rejected' | 'missing' | 'aborted' | 'cut' => {
    if (controller.signal.aborted) {
      return 'aborted'
    }
    if (isMissing(error)) {
      return 'missing'
    }
    if (fromOperation && isPreAcceptError(error)) {
      return 'rejected'
    }
    return 'cut'
  }

  let outcome: 'finished' | 'rejected' | 'missing' | 'aborted' | 'cut' = 'cut'
  try {
    if (command) {
      try {
        outcome = await consume(streamChat(command, controller.signal))
      } catch (error) {
        outcome = classify(error, true)
      }
    } else {
      // 接上的一轮由后端从头重发，从空回复合并起。
      attached = true
      reset()
      try {
        outcome = await consume(streamSession(sessionId, controller.signal))
      } catch (error) {
        outcome = classify(error, false)
      }
    }

    let retries = 0
    while (
      outcome === 'cut' &&
      retries < RETRY_LIMIT &&
      !stream.stopping &&
      !controller.signal.aborted
    ) {
      if (attached && !started) {
        // 附加的流没有发出 start 就关掉：没有可重试的一轮，直接重读会话。
        break
      }
      retries += 1
      await sleep(RETRY_DELAY, controller.signal)
      if (stream.stopping || controller.signal.aborted) {
        break
      }
      attached = true
      started = false
      reset()
      try {
        outcome = await consume(streamSession(sessionId, controller.signal))
      } catch (error) {
        outcome = classify(error, false)
      }
    }
  } finally {
    cancelAnimationFrame(frame)
    // 退出登录后才收尾的这一轮不能再写 store：两个人可能有相同的会话 id。
    if (epoch === historyEpoch) {
      if (outcome === 'rejected') {
        if (!controller.signal.aborted) {
          onRejected?.()
        }
      } else if (outcome === 'aborted') {
        updateReply(sessionId, settleReply(reply, 'stopped', Date.now()))
      } else {
        // 流结束以后以服务器上的会话为准。
        // refreshSession 在 404 时会 dropSession 并中止控制器，先记下此刻是不是用户中止的。
        const wasAborted = controller.signal.aborted
        const loaded = await refreshSession(sessionId)
        // 操作刚开始就被切断、所有连接都没收到 start，重读后又找不到那条占位回复：
        // 后端没有受理这次操作，撤掉本地改动并给出提示。
        const replyId = command?.replyId
        const unapplied =
          replyId !== undefined &&
          !everStarted &&
          (outcome === 'missing' || outcome === 'cut') &&
          !stream.stopping &&
          !wasAborted
        if (
          unapplied &&
          (loaded === null ||
            (loaded !== undefined && !loaded.messages.some((message) => message.id === replyId)))
        ) {
          onRejected?.()
        } else if (!loaded && getSession(sessionId)) {
          if (terminal === 'error') {
            // consume 已经写入了错误类型和文案，重读失败时保留它。
            updateReply(sessionId, reply)
          } else if (outcome === 'finished') {
            updateReply(sessionId, settleReply(reply, 'done', Date.now()))
          } else if (stream.stopping) {
            updateReply(sessionId, settleReply(reply, 'stopped', Date.now()))
          } else {
            updateReply(
              sessionId,
              settleReply(reply, 'error', Date.now(), {
                kind: 'disconnected',
                message: 'The stream ended before the turn finished',
              })
            )
          }
        }
      }
    }
    // 只摘掉自己登记的那一条；退出登录后下一个人可能已经用同一个会话 id 开了新流。
    if (activeStreams.get(sessionId) === stream) {
      activeStreams.delete(sessionId)
      set((state) => ({ streaming: omitKey(state.streaming, sessionId) }))
      trimSessionCache()
    }
  }
}

/** 打开会话时如果有一条还没收尾的回复，试接上正在进行的生成。 */
const maybeAttachStream = (sessionId: string) => {
  if (getStreamController(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session) {
    return
  }
  const path = getVisibleMessages(session)
  for (let index = path.length - 1; index >= 0; index -= 1) {
    const message = path[index]
    if (
      message.role === 'assistant' &&
      (message.status === 'pending' || message.status === 'streaming')
    ) {
      void followTurn(sessionId, message)
      return
    }
  }
}

/** 把操作在开流前失败的消息放回输入框并提示。 */
const rejectOperation = (
  sessionId: string,
  previous: Session | undefined,
  created: boolean,
  draftKey: string | null,
  draft: ReturnType<typeof getDraft> | null
) => {
  if (created) {
    sessionAccess.delete(sessionId)
    sessionLoads.delete(sessionId)
    const wasActive = get().activeId === sessionId
    set((state) => ({
      sessions: state.sessions.filter((session) => session.id !== sessionId),
      sessionCache: omitKey(state.sessionCache, sessionId),
      sessionLoadErrors: omitKey(state.sessionLoadErrors, sessionId),
      activeId: state.activeId === sessionId ? null : state.activeId,
    }))
    if (wasActive) {
      replaceSessionAddress(null)
    }
  } else if (previous) {
    set((state) => ({
      sessionCache: { ...state.sessionCache, [sessionId]: previous },
      sessions: sortSessions(
        state.sessions.map((summary) =>
          summary.id === sessionId ? toSessionSummary(previous) : summary
        )
      ),
    }))
  }
  if (draft) {
    restoreDraft(draftKey, draft)
  }
  showToast({ key: 'operationFailed', type: 'error' })
}

export const initChat = (): Promise<void> => {
  if (get().ready) {
    return Promise.resolve()
  }
  if (initTask) {
    return initTask
  }
  const epoch = historyEpoch
  set({ initError: false })
  initTask = (async () => {
    try {
      const summaries = await db.loadSessionSummaries()
      if (epoch === historyEpoch) {
        // 读取期间退出登录：不能把上一个人的列表标成就绪。
        set({ ready: true, sessions: sortSessions(summaries) })
      }
    } catch (error) {
      if (epoch === historyEpoch) {
        set({ initError: true })
        db.reportStorageError('read sessions')(error)
      }
    } finally {
      if (epoch === historyEpoch) {
        initTask = undefined
      }
    }
  })()
  return initTask
}

/** 同一会话合并并发读取；切换只改变 activeId，旧请求不会把界面切回去。 */
const ensureSessionLoaded = (id: string): Promise<void> => {
  if (getSession(id)) {
    return Promise.resolve()
  }
  const pending = sessionLoads.get(id)
  if (pending) {
    return pending.promise
  }
  const epoch = historyEpoch
  set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: false } }))
  const load = { promise: Promise.resolve() }
  sessionLoads.set(id, load)
  load.promise = (async () => {
    try {
      const stored = await db.loadSession(id)
      if (epoch !== historyEpoch || sessionLoads.get(id) !== load) {
        // 读取期间退出登录（或已换了读取）：不能把上一个人的会话塞进缓存。
        return
      }
      const summary = get().sessions.find((session) => session.id === id)
      if (!summary) {
        return
      }
      if (!stored) {
        throw new Error(`Session ${id} is missing from the server`)
      }
      const session = normalizeSession(stored)
      touchSession(id)
      set((state) => ({ sessionCache: { ...state.sessionCache, [id]: session } }))
      maybeAttachStream(id)
      trimSessionCache()
    } catch (error) {
      if (epoch === historyEpoch && sessionLoads.get(id) === load) {
        set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: true } }))
        db.reportStorageError('read session')(error)
      }
    } finally {
      if (sessionLoads.get(id) === load) {
        sessionLoads.delete(id)
      }
    }
  })()
  return load.promise
}

/**
 * 替换历史对话：先写入暂存，成功后原子替换旧记录；写入为空即删除全部会话与附件。
 * 期间停止所有进行中的一轮并禁止修改会话；失败时清除暂存，保留原有记录。
 */
export const replaceHistory = async (write: () => Promise<void>): Promise<number> => {
  if (get().importingHistory) {
    throw new Error('History replacement is already in progress')
  }
  set({ importingHistory: true })
  // 开始时属于哪一位用户；中途退出登录就放弃这次替换，结果不能交给下一个人。
  let epoch = historyEpoch
  try {
    for (const sessionId of Object.keys(get().streaming)) {
      await haltTurn(sessionId)
    }
    if (epoch !== historyEpoch) {
      // 停止生成期间退出登录：这次导入不再继续。
      return 0
    }
    // 已开始的单条删除先同步到内存，避免本次替换失败后列表残留已被删除的记录。
    await Promise.all(deletionTasks)
    if (epoch !== historyEpoch) {
      return 0
    }
    historyEpoch += 1
    initTask = undefined
    sessionLoads.clear()
    epoch = historyEpoch
    await waitForIdle()
    if (epoch !== historyEpoch) {
      return 0
    }
    await db.clearStaging()
    if (epoch !== historyEpoch) {
      return 0
    }
    let summaries: SessionSummary[]
    try {
      await write()
      if (epoch !== historyEpoch) {
        // 写入暂存期间退出登录：不提交，也不展示上一个人的导入结果。
        return 0
      }
      summaries = await db.commitStaging()
      if (epoch !== historyEpoch) {
        return 0
      }
    } catch (error) {
      // 已经换了人就不要再用旧身份开一次暂存。
      if (epoch === historyEpoch) {
        await db.clearStaging().catch(db.reportStorageError('clear unfinished history replacement'))
      }
      throw error
    }
    sessionAccess.clear()
    clearAllDrafts()
    const hadActive = get().activeId !== null
    set({
      ready: true,
      initError: false,
      sessions: sortSessions(summaries),
      sessionCache: {},
      sessionLoadErrors: {},
      activeId: null,
      streaming: {},
    })
    if (hadActive) {
      replaceSessionAddress(null)
    }
    return summaries.length
  } finally {
    // 退出登录时 resetChatForSignOut 已经解锁并清空状态，这里不能再碰下一个人的状态。
    if (epoch === historyEpoch) {
      set({ importingHistory: false })
      const { activeId, ready } = get()
      // 替换失败时恢复被取消的详情读取，原有记录继续可用。
      if (activeId !== null) {
        void ensureSessionLoaded(activeId)
      } else if (!ready) {
        void initChat()
      }
    }
  }
}

/** 只改界面上的当前会话，不写地址；地址由下面的入口统一写。 */
const showNewChat = () => {
  set({ activeId: null })
  trimSessionCache()
}

const showSession = (id: string) => {
  touchSession(id)
  set({ activeId: id })
  void ensureSessionLoaded(id).then(() => maybeAttachStream(id))
  trimSessionCache()
}

/** 新对话：地址先回到 `/`，再显示欢迎页；已经在 `/` 时不多压一条历史。 */
export const newChat = () => {
  if (!get().importingHistory) {
    pushSessionAddress(null)
    showNewChat()
  }
}

/** 侧边栏选中会话：地址先变成 `/s/<id>`，再打开它。 */
export const selectSession = (id: string) => {
  if (!get().importingHistory && get().sessions.some((session) => session.id === id)) {
    pushSessionAddress(id)
    showSession(id)
  }
}

/**
 * 按当前地址显示页面：页面加载、登录完成和返回/前进都走这里，只读地址、不写历史。
 * 地址里的会话不在了或者不合法时回到欢迎页，把地址换成 `/` 并提示。
 */
export const applyAddress = () => {
  if (!get().ready || get().importingHistory) {
    return
  }
  const route = readRoute()
  if (route.kind === 'session') {
    if (get().sessions.some((session) => session.id === route.id)) {
      showSession(route.id)
    } else {
      showNewChat()
      replaceSessionAddress(null)
      showToast({ key: 'sessionNotFound', type: 'error' })
    }
    return
  }
  if (route.kind === 'invalid') {
    showNewChat()
    replaceSessionAddress(null)
    showToast({ key: 'sessionNotFound', type: 'error' })
    return
  }
  if (route.kind === 'other') {
    replaceSessionAddress(null)
  }
  showNewChat()
}

export const renameSession = (id: string, title: string) => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return
  }
  // 手动改名取消本轮待接收的自动标题，之后又改回临时标题也不会再接受。
  autoTitleLocked.add(id)
  const session = getSession(id)
  const previousTitle = session?.title ?? get().sessions.find((item) => item.id === id)?.title ?? ''
  if (session) {
    updateSession(id, (current) => ({ ...current, title }))
  } else {
    set((state) => ({
      sessions: state.sessions.map((item) => (item.id === id ? { ...item, title } : item)),
    }))
  }
  const epoch = historyEpoch
  void db.renameSession(id, title).catch((error: unknown) => {
    if (epoch !== historyEpoch) {
      // 改名失败回来时已经退出登录：不能改写下一个人同名会话的标题。
      return
    }
    const current = getSession(id)
    if (current && current.title === title) {
      updateSession(id, (item) => ({ ...item, title: previousTitle }))
    } else if (!current) {
      set((state) => ({
        sessions: state.sessions.map((item) =>
          item.id === id && item.title === title ? { ...item, title: previousTitle } : item
        ),
      }))
    }
    showToast({ key: 'operationFailed', type: 'error' })
    db.reportStorageError('rename session')(error)
  })
}

/**
 * 删除会话；后端会先中止进行中的一轮并清理附件、容器和工作区。
 */
export const removeSession = (id: string): Promise<boolean> => {
  const task = removeSessionData(id).finally(() => deletionTasks.delete(task))
  deletionTasks.add(task)
  return task
}

const removeSessionData = async (id: string): Promise<boolean> => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return false
  }
  const epoch = historyEpoch
  const token = ++deletionSequence
  deletingSessions.set(id, token)
  try {
    // 先断开这一轮的观看，后端删除时会中止并等它收尾。
    await haltTurn(id)
    await waitForIdle(id)
    if (epoch !== historyEpoch) {
      // 等待停止期间退出登录：不再删除下一个人可能复用的同名会话。
      return false
    }
    await db.deleteSession(id)
    if (epoch !== historyEpoch) {
      // 删除请求期间退出登录：服务器上的结果不能改写下一个人的列表。
      return true
    }
    sessionLoads.delete(id)
    sessionAccess.delete(id)
    clearDraft(id)
    const wasActive = get().activeId === id
    set((state) => ({
      sessions: state.sessions.filter((session) => session.id !== id),
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([key]) => key !== id)
      ),
      sessionLoadErrors: omitKey(state.sessionLoadErrors, id),
      streaming: omitKey(state.streaming, id),
      activeId: state.activeId === id ? null : state.activeId,
    }))
    if (wasActive) {
      replaceSessionAddress(null)
    }
    return true
  } catch (error) {
    db.reportStorageError('delete session')(error)
    return false
  } finally {
    // 只摘掉自己这一条；退出登录后下一个人可能已经用同一个 id 开始新的删除。
    if (deletingSessions.get(id) === token) {
      deletingSessions.delete(id)
    }
  }
}

/** 停止这一轮的后端生成；停止请求发不出去时断开本地显示。 */
const haltTurn = async (sessionId: string) => {
  const controller = getStreamController(sessionId)
  const stream = activeStreams.get(sessionId)
  if (!controller || !stream) {
    return
  }
  stream.stopping = true
  if (!stream.turnId) {
    controller.abort()
    return
  }
  try {
    await stopChat(stream.turnId)
  } catch {
    stream.stopFailed = true
    controller.abort()
  }
}

/**
 * 停止生成：只调停止接口，后端收尾后流结束。
 * 停止请求发不出去时才中止本地的显示，后端那一轮照旧跑到自己的上限为止。
 */
export const stopReply = (sessionId: string) => {
  void haltTurn(sessionId)
}

/**
 * 提交指定会话的最新草稿；null 表示新建会话。
 * 先按同样的操作在本地做出改动，再只把这次操作发给后端。
 */
export const sendMessage = (targetSessionId: string | null) => {
  if (get().importingHistory || !get().ready) {
    return false
  }
  const current = targetSessionId === null ? undefined : getSession(targetSessionId)
  if (
    targetSessionId !== null &&
    (deletingSessions.has(targetSessionId) || getStreamController(targetSessionId) || !current)
  ) {
    return false
  }
  const draft = getDraft(targetSessionId)
  const prepared = prepareDraftMessage(draft, useUploads.getState().tasks)
  if (!prepared) {
    return false
  }
  const reply = createReply()
  const settings = buildTurnSettings(reply)
  if (!settings) {
    return false
  }
  const { text, files } = prepared
  const now = Date.now()
  let sessionId = targetSessionId
  let created = false
  if (sessionId === null) {
    const session: Session = {
      id: createId(),
      title: '',
      createdAt: now,
      updatedAt: now,
      messages: [],
      rootMessageId: null,
    }
    sessionId = session.id
    created = true
    touchSession(session.id)
    set((state) => ({
      sessions: [toSessionSummary(session), ...state.sessions],
      sessionCache: { ...state.sessionCache, [session.id]: session },
      activeId: session.id,
    }))
    // 第一条提问就把地址换成这份会话，返回时不落在空的新对话上。
    replaceSessionAddress(session.id)
  }
  const session = getSession(sessionId)
  if (!session) {
    return false
  }
  const previous = created ? undefined : session
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: files.map(({ id, name, size, isImage, mimeType }) => ({
      id,
      name,
      size,
      isImage,
      mimeType,
    })),
    createdAt: now,
  }
  updateSession(sessionId, (state) => ({
    ...appendBranch(state, getVisibleMessages(state).at(-1)?.id ?? null, [question, reply]),
    updatedAt: now,
  }))
  clearSentDraft(targetSessionId)
  const command: ChatCommand = {
    ...settings,
    op: 'send',
    sessionId,
    question,
    replyId: reply.id,
  }
  const rejectedSessionId = sessionId
  void followTurn(sessionId, reply, command, () =>
    rejectOperation(rejectedSessionId, previous, created, targetSessionId, draft)
  )
  return true
}

/** 重新生成当前路径上的回答：在原问题下新增版本，不覆盖旧回答和后续对话。 */
export const regenerateReply = (sessionId: string, messageId?: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index =
    messageId === undefined
      ? path.length - 1
      : path.findIndex((message) => message.id === messageId)
  const question = path[index - 1]
  if (question?.role !== 'user' || path[index]?.role !== 'assistant') {
    return
  }
  const reply = createReply()
  const settings = buildTurnSettings(reply)
  if (!settings) {
    return
  }
  updateSession(sessionId, (state) => ({
    ...appendBranch(state, question.id, [reply]),
    updatedAt: Date.now(),
  }))
  const command: ChatCommand = {
    ...settings,
    op: 'regenerate',
    sessionId,
    messageId,
    replyId: reply.id,
  }
  void followTurn(sessionId, reply, command, () =>
    rejectOperation(sessionId, session, false, null, null)
  )
}

/** 编辑提问后新增同父版本，保留原文件；旧问题的所有回答与后续对话仍可切回。 */
export const editMessage = (sessionId: string, messageId: string, content: string): boolean => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return false
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return false
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const previous = path[index]
  const text = content.trim()
  if (previous?.role !== 'user' || !text) {
    return false
  }
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: previous.files,
    createdAt: Date.now(),
  }
  const reply = createReply()
  const settings = buildTurnSettings(reply)
  if (!settings) {
    return false
  }
  updateSession(sessionId, (state) => ({
    ...appendBranch(state, path[index - 1]?.id ?? null, [question, reply]),
    updatedAt: Date.now(),
  }))
  const command: ChatCommand = {
    ...settings,
    op: 'edit',
    sessionId,
    messageId,
    question,
    replyId: reply.id,
  }
  void followTurn(sessionId, reply, command, () =>
    rejectOperation(sessionId, session, false, null, null)
  )
  return true
}

export const selectMessageVersion = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  if (getStreamController(sessionId)) {
    return
  }
  const previous = getSession(sessionId)
  if (!previous) {
    return
  }
  updateSession(sessionId, (session) => selectVersion(session, messageId))
  const epoch = historyEpoch
  void db.selectVersion(sessionId, messageId).then(
    (session) => {
      if (epoch !== historyEpoch) {
        // 切换版本期间退出登录：结果不能写进下一个人的同名会话。
        return
      }
      const next = normalizeSession(session)
      touchSession(sessionId)
      set((state) => ({
        sessionCache: { ...state.sessionCache, [sessionId]: next },
        sessions: sortSessions(
          state.sessions.map((summary) =>
            summary.id === sessionId ? toSessionSummary(next) : summary
          )
        ),
      }))
      trimSessionCache()
    },
    (error: unknown) => {
      if (epoch !== historyEpoch) {
        // 退出登录后失败回来：不能把上一个人的会话写回缓存。
        return
      }
      if (isMissing(error)) {
        dropSession(sessionId)
        return
      }
      set((state) => ({
        sessionCache: { ...state.sessionCache, [sessionId]: previous },
        sessions: sortSessions(
          state.sessions.map((summary) =>
            summary.id === sessionId ? toSessionSummary(previous) : summary
          )
        ),
      }))
      showToast({ key: 'operationFailed', type: 'error' })
      db.reportStorageError('select message version')(error)
    }
  )
}
