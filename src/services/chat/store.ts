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
import * as db from './db.js'
import {
  forEachLocalSession,
  hasLocalSessionsMarker,
  markLocalSessionsUploaded,
} from './localSessions.js'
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
const deletingSessions = new Set<string>()
const deletionTasks = new Set<Promise<boolean>>()
/** 每个会话同一时间只有一个观看中的流；一份 AbortController 覆盖断线重连。 */
const activeStreams = new Map<string, ActiveStream>()
let historyEpoch = 0
let accessSequence = 0
let initTask: Promise<void> | undefined
let localUploadTask: Promise<void> | undefined
/** 替换历史后不再上传旧数据；旧库读不出来时也不该让替换一直等下去。 */
let localUploadCancelled = false
/** 等旧数据上传让出暂存区的最长时间；卡住的 IndexedDB 不能挡住用户发起的替换。 */
const LOCAL_UPLOAD_STOP_LIMIT = 3000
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
  set((state) => ({
    sessions: state.sessions.filter((session) => session.id !== sessionId),
    sessionCache: Object.fromEntries(
      Object.entries(state.sessionCache).filter(([id]) => id !== sessionId)
    ),
    sessionLoadErrors: omitKey(state.sessionLoadErrors, sessionId),
    streaming: omitKey(state.streaming, sessionId),
    activeId: state.activeId === sessionId ? null : state.activeId,
  }))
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
  const { thinking, thinkingLevel, search, sandbox } = useSettings.getState()
  const models = useCapabilities.getState().models
  const model = getSelectedModelInfo()
  const thinkingState = getThinkingState(model, thinking, thinkingLevel)
  return {
    id: createId(),
    role: 'assistant',
    createdAt: Date.now(),
    model: model ? { provider: model.provider, id: model.id } : null,
    thinking: thinkingState.reasoning !== 'off',
    search: search && models?.web.available === true,
    sandbox: sandbox && models?.sandbox.available === true,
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
      sandbox: reply.sandbox === true && models?.sandbox.available === true,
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
  const controller = new AbortController()
  const stream: ActiveStream = { stopping: false, stopFailed: false }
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
  const flush = () => {
    cancelAnimationFrame(frame)
    frame = 0
    updateReply(sessionId, reply)
  }
  const schedule = () => {
    frame ||= requestAnimationFrame(flush)
  }
  const reset = () => {
    reply = replyPlaceholder(baseReply)
    blockIndexes = new Map()
    cancelAnimationFrame(frame)
    frame = 0
    updateReply(sessionId, reply)
  }

  const consume = async (events: AsyncIterable<ChatEvent>): Promise<'finished' | 'cut'> => {
    for await (const event of events) {
      if (event.type === 'start') {
        started = true
        everStarted = true
        stream.turnId = event.turnId
      } else if (event.type === 'title') {
        const title = event.title.trim()
        if (title && !get().importingHistory) {
          updateSession(sessionId, (session) => (session.title ? session : { ...session, title }))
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
    if (activeStreams.get(sessionId) === stream) {
      activeStreams.delete(sessionId)
    }
    set((state) => ({ streaming: omitKey(state.streaming, sessionId) }))
    trimSessionCache()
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
    set((state) => ({
      sessions: state.sessions.filter((session) => session.id !== sessionId),
      sessionCache: omitKey(state.sessionCache, sessionId),
      sessionLoadErrors: omitKey(state.sessionLoadErrors, sessionId),
      activeId: state.activeId === sessionId ? null : state.activeId,
    }))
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
        set({ ready: true, sessions: sortSessions(summaries) })
        localUploadTask = uploadLocalSessions().finally(() => {
          localUploadTask = undefined
        })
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

/** 服务器明确拒绝的旧会话（多半是旧格式不合法），跳过它继续传后面的。 */
const LOCAL_SKIP_STATUSES = new Set([400, 404, 409, 410, 412])
const isRejectedLocalSession = (error: unknown) =>
  error instanceof ApiError && error.status !== undefined && LOCAL_SKIP_STATUSES.has(error.status)

/**
 * 把旧版存在浏览器 IndexedDB 里的会话一次性传到服务器，不挡界面。
 * 每份会话走导入暂存区，提交时 replace 为 false，只补后端没有的会话。
 */
const uploadLocalSessions = async (): Promise<void> => {
  if (hasLocalSessionsMarker() || localUploadCancelled) {
    return
  }
  const epoch = historyEpoch
  /** 替换历史开始后立刻停手，避免 new 的暂存导入把用户正在使用的导入挤掉。 */
  const assertActive = () => {
    if (localUploadCancelled || epoch !== historyEpoch || get().importingHistory) {
      throw new Error('History was replaced during the local session upload')
    }
  }
  try {
    const known = new Set(get().sessions.map((session) => session.id))
    await forEachLocalSession(async (session, files) => {
      assertActive()
      if (known.has(session.id)) {
        return
      }
      try {
        assertActive()
        await db.clearStaging()
        assertActive()
        await db.addStagingSessions([normalizeSession(session)])
        assertActive()
        await db.saveStagingFiles(files)
        assertActive()
        const summaries = await db.commitStaging(false)
        if (epoch !== historyEpoch) {
          return
        }
        set((state) => ({ sessions: mergeSummaries(summaries, state) }))
      } catch (error) {
        // 单份旧会话被拒不影响其余会话；网络错误和 5xx 仍然中止，下次启动接着传。
        if (isRejectedLocalSession(error)) {
          db.reportStorageError(`upload local session ${session.id}`)(error)
          known.add(session.id)
          return
        }
        throw error
      }
      known.add(session.id)
    })
    if (epoch === historyEpoch && !get().importingHistory) {
      markLocalSessionsUploaded()
    }
  } catch (error) {
    // 中途出错不记标记，下次启动接着传；已传过的会话按 id 跳过。
    if (!localUploadCancelled) {
      db.reportStorageError('upload local sessions')(error)
    }
  }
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
  // 旧数据上传让出暂存区后不再继续；它可能卡在读不出来的 IndexedDB 上，不能一直等。
  localUploadCancelled = true
  set({ importingHistory: true })
  try {
    for (const sessionId of Object.keys(get().streaming)) {
      await haltTurn(sessionId)
    }
    // 已开始的单条删除先同步到内存，避免本次替换失败后列表残留已被删除的记录。
    await Promise.all(deletionTasks)
    historyEpoch += 1
    initTask = undefined
    sessionLoads.clear()
    await waitForIdle()
    // 旧数据上传也写暂存区，等它让出（最多几秒）再开始新的导入。
    await Promise.race([
      localUploadTask?.catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, LOCAL_UPLOAD_STOP_LIMIT)),
    ])
    await db.clearStaging()
    let summaries: SessionSummary[]
    try {
      await write()
      summaries = await db.commitStaging()
    } catch (error) {
      await db.clearStaging().catch(db.reportStorageError('clear unfinished history replacement'))
      throw error
    }
    sessionAccess.clear()
    clearAllDrafts()
    set({
      ready: true,
      initError: false,
      sessions: sortSessions(summaries),
      sessionCache: {},
      sessionLoadErrors: {},
      activeId: null,
      streaming: {},
    })
    return summaries.length
  } finally {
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

export const newChat = () => {
  if (!get().importingHistory) {
    set({ activeId: null })
    trimSessionCache()
  }
}

export const selectSession = (id: string) => {
  if (!get().importingHistory && get().sessions.some((session) => session.id === id)) {
    touchSession(id)
    set({ activeId: id })
    void ensureSessionLoaded(id).then(() => maybeAttachStream(id))
    trimSessionCache()
  }
}

export const renameSession = (id: string, title: string) => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return
  }
  const session = getSession(id)
  const previousTitle = session?.title ?? get().sessions.find((item) => item.id === id)?.title ?? ''
  if (session) {
    updateSession(id, (current) => ({ ...current, title }))
  } else {
    set((state) => ({
      sessions: state.sessions.map((item) => (item.id === id ? { ...item, title } : item)),
    }))
  }
  void db.renameSession(id, title).catch((error: unknown) => {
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
  deletingSessions.add(id)
  try {
    // 先断开这一轮的观看，后端删除时会中止并等它收尾。
    await haltTurn(id)
    await waitForIdle(id)
    if (epoch !== historyEpoch) {
      return false
    }
    await db.deleteSession(id)
    if (epoch !== historyEpoch) {
      return true
    }
    sessionLoads.delete(id)
    sessionAccess.delete(id)
    clearDraft(id)
    set((state) => ({
      sessions: state.sessions.filter((session) => session.id !== id),
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([key]) => key !== id)
      ),
      sessionLoadErrors: omitKey(state.sessionLoadErrors, id),
      streaming: omitKey(state.streaming, id),
      activeId: state.activeId === id ? null : state.activeId,
    }))
    return true
  } catch (error) {
    db.reportStorageError('delete session')(error)
    return false
  } finally {
    deletingSessions.delete(id)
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
