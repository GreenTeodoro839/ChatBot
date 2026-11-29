import { create } from 'zustand'
import type { ChatRequest, ReasoningLevel } from '../../../shared/protocol.js'
import { createId } from '../../utils/id.js'
import { ApiError, stopChat, streamChat } from '../api/client.js'
import { useUploads } from '../attachments.js'
import {
  findModelInfo,
  getSelectedModelInfo,
  getThinkingState,
  useCapabilities,
} from '../capabilities.js'
import { useSettings } from '../settings.js'
import { getAbortReason } from '../../utils/abort.js'
import {
  appendBranch,
  getVisibleMessages,
  normalizeSession,
  selectVersion,
} from '../../../shared/session.js'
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
} from './drafts.js'
import { createLatestReminder } from './latestReminder.js'
import { applyEvent, settleReply } from '../../../shared/reply.js'
import { toRequestMessages } from './reply.js'
import {
  toSessionSummary,
  type AssistantMessage,
  type Message,
  type Session,
  type SessionSummary,
  type UserMessage,
} from '../../../shared/session.js'

/** 保留最近打开的详情；当前会话、生成中及尚未成功保存的会话不淘汰。 */
const SESSION_CACHE_LIMIT = 5

/** 允许自动补标题的请求；手动重命名后取消本轮标题写入，包含主动清空标题的情况。 */
const titleRequests = new Set<AbortController>()
/** 正在生成的一轮对应的后端 turnId，停止时用它调用停止接口 */
const streamTurns = new Map<string, string>()

type ChatState = {
  ready: boolean
  initError: boolean
  /** 历史导入或全部删除期间锁定交互，提交成功前仍展示原有记录。 */
  importingHistory: boolean
  /** 仅列表元数据，按 updatedAt 降序；流式消息更新不会改变此数组。 */
  sessions: SessionSummary[]
  sessionCache: Record<string, Session>
  sessionLoadErrors: Record<string, boolean>
  sessionSaveErrors: Record<string, boolean>
  /** null 表示新对话（欢迎页） */
  activeId: string | null
  /** 正在生成回复的会话 */
  streaming: Record<string, AbortController>
}

export const useChatStore = create<ChatState>(() => ({
  ready: false,
  initError: false,
  importingHistory: false,
  sessions: [],
  sessionCache: {},
  sessionLoadErrors: {},
  sessionSaveErrors: {},
  activeId: null,
  streaming: {},
}))

const { getState: get, setState: set } = useChatStore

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

const sessionAccess = new Map<string, number>()
const unsavedSessions = new Set<string>()
/** 保存失败时保留原件，重试成功后才释放。 */
const pendingFiles = new Map<string, db.StoredFile[]>()
const deletingSessions = new Set<string>()
const deletionTasks = new Set<Promise<boolean>>()
const streamFlushes = new Map<string, () => void>()
/** 每个会话同一时间只有一个保存在进行中；期间又来的保存用 pending 标记，结束后再存最新内容。 */
const saveStates = new Map<string, { pending: boolean; promise: Promise<void> }>()
/** 收到 412 但会话仍在生成：等生成结束后先重读版本号，再强制保存。 */
const forceRevRefresh = new Set<string>()
/** POST /api/chat 被同一会话正在进行的轮次挡住时的重试间隔和次数。 */
const BUSY_RETRY_DELAY = 500
const BUSY_RETRY_LIMIT = 6
/** 页面正在隐藏或关闭；此时流被浏览器掐断按用户停止处理。 */
let pageLeaving = false
let accessSequence = 0
let historyEpoch = 0
let initTask: Promise<void> | undefined
const sessionLoads = new Map<string, { promise: Promise<void> }>()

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
        id !== state.activeId &&
        !Object.hasOwn(state.streaming, id) &&
        !unsavedSessions.has(id) &&
        !deletingSessions.has(id)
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

const clearSaveError = (sessionId: string) =>
  set((state) =>
    Object.hasOwn(state.sessionSaveErrors, sessionId)
      ? {
          sessionSaveErrors: Object.fromEntries(
            Object.entries(state.sessionSaveErrors).filter(([id]) => id !== sessionId)
          ),
        }
      : state
  )

const markSaveError = (sessionId: string) => {
  if (getSession(sessionId)) {
    set((state) => ({
      sessionSaveErrors: { ...state.sessionSaveErrors, [sessionId]: true },
    }))
  }
}

/** 会话已在别处删除：从列表和缓存里去掉，正在生成就中止。 */
const dropSession = (sessionId: string) => {
  getStreamController(sessionId)?.abort()
  sessionLoads.delete(sessionId)
  sessionAccess.delete(sessionId)
  unsavedSessions.delete(sessionId)
  pendingFiles.delete(sessionId)
  forceRevRefresh.delete(sessionId)
  clearDraft(sessionId)
  set((state) => ({
    sessions: state.sessions.filter((session) => session.id !== sessionId),
    sessionCache: Object.fromEntries(
      Object.entries(state.sessionCache).filter(([id]) => id !== sessionId)
    ),
    sessionLoadErrors: Object.fromEntries(
      Object.entries(state.sessionLoadErrors).filter(([id]) => id !== sessionId)
    ),
    sessionSaveErrors: Object.fromEntries(
      Object.entries(state.sessionSaveErrors).filter(([id]) => id !== sessionId)
    ),
    activeId: state.activeId === sessionId ? null : state.activeId,
  }))
}

/** 412 且没有在生成：以服务器上的版本重新加载这份会话，丢弃本地的旧副本。 */
const reloadSession = async (sessionId: string): Promise<void> => {
  const epoch = historyEpoch
  const loaded = await db.loadSession(sessionId)
  if (epoch !== historyEpoch) {
    return
  }
  if (!loaded) {
    dropSession(sessionId)
    return
  }
  const settled = settleInterrupted(normalizeSession(loaded))
  touchSession(sessionId)
  set((state) => ({
    sessionCache: { ...state.sessionCache, [sessionId]: settled },
    sessions: state.sessions.some((session) => session.id === sessionId)
      ? sortSessions(
          state.sessions.map((summary) =>
            summary.id === sessionId ? toSessionSummary(settled) : summary
          )
        )
      : sortSessions([...state.sessions, toSessionSummary(settled)]),
    sessionLoadErrors: Object.fromEntries(
      Object.entries(state.sessionLoadErrors).filter(([id]) => id !== sessionId)
    ),
  }))
  unsavedSessions.delete(sessionId)
  pendingFiles.delete(sessionId)
  forceRevRefresh.delete(sessionId)
  clearSaveError(sessionId)
  trimSessionCache()
}

const handleSaveError = (sessionId: string, error: unknown) => {
  const status = error instanceof ApiError ? error.status : undefined
  if (status === 410) {
    dropSession(sessionId)
    return
  }
  if (status === 412) {
    if (getStreamController(sessionId)) {
      // 生成期间不重载，等这一轮结束再读服务器版本号并强制保存。
      forceRevRefresh.add(sessionId)
      void waitForIdle(sessionId).then(() => persist(sessionId))
      return
    }
    void reloadSession(sessionId).catch((cause: unknown) => {
      db.reportStorageError('reload session')(cause)
      markSaveError(sessionId)
    })
    return
  }
  db.reportStorageError('save session')(error)
  markSaveError(sessionId)
}

/** 保存循环：成功后若期间又来了保存，用最新内容再存一次。 */
const runSave = async (sessionId: string, state: { pending: boolean; promise: Promise<void> }) => {
  for (;;) {
    state.pending = false
    const session = getSession(sessionId)
    if (!session) {
      unsavedSessions.delete(sessionId)
      return
    }
    const epoch = historyEpoch
    const files = pendingFiles.get(sessionId)
    try {
      if (forceRevRefresh.has(sessionId) && !getStreamController(sessionId)) {
        forceRevRefresh.delete(sessionId)
        // 先读服务器上的版本号；会话已经不在时 loadSession 把版本号归零。
        await db.loadSession(sessionId)
      }
      await db.saveSession(session, files)
    } catch (error) {
      handleSaveError(sessionId, error)
      return
    }
    if (epoch !== historyEpoch || !getSession(sessionId)) {
      return
    }
    if (pendingFiles.get(sessionId) === files) {
      pendingFiles.delete(sessionId)
    }
    if (!state.pending && getSession(sessionId) === session) {
      unsavedSessions.delete(sessionId)
      clearSaveError(sessionId)
      trimSessionCache()
    }
    if (!state.pending) {
      return
    }
  }
}

const persist = (sessionId: string) => {
  const session = getSession(sessionId)
  if (session) {
    unsavedSessions.add(sessionId)
    if (deletingSessions.has(sessionId) || get().importingHistory) {
      return
    }
    const active = saveStates.get(sessionId)
    if (active) {
      active.pending = true
      return
    }
    const state = { pending: false, promise: Promise.resolve() }
    saveStates.set(sessionId, state)
    state.promise = runSave(sessionId, state).finally(() => {
      if (saveStates.get(sessionId) === state) {
        saveStates.delete(sessionId)
      }
    })
  }
}

/** 等所有在途的保存请求结束；历史替换前调用，免得旧的保存盖住刚导入的会话。 */
const waitForSaves = async () => {
  while (saveStates.size > 0) {
    await Promise.allSettled([...saveStates.values()].map((state) => state.promise))
  }
}

export const retrySaveSessions = () => {
  if (!get().importingHistory) {
    unsavedSessions.forEach(persist)
  }
}

/** 离开前先合并尚未绘制的增量；隐藏期间浏览器可能暂停动画帧。 */
export const bindChatPersistence = () => {
  const save = () => {
    if (get().importingHistory) {
      return
    }
    // 浏览器把同时进行的 keepalive 请求体合计限制在 64 KB 以内，按剩余额度依次发送。
    let budget = db.KEEPALIVE_BODY_LIMIT
    const saveOnLeave = (sessionId: string) => {
      const session = getSession(sessionId)
      if (session) {
        budget -= db.saveSessionOnLeave(session, budget)
      }
    }
    for (const [id, flush] of streamFlushes) {
      flush()
      saveOnLeave(id)
    }
    for (const id of unsavedSessions) {
      if (!streamFlushes.has(id)) {
        saveOnLeave(id)
      }
    }
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      pageLeaving = true
      save()
    } else {
      pageLeaving = false
    }
  }
  const onPageHide = () => {
    pageLeaving = true
    save()
  }
  // 导航开始时就置位：刷新或离开时浏览器随后才会掐断流，赶在断开之前。
  const navigation = (window as Window & { navigation?: EventTarget }).navigation
  const onNavigate = () => {
    pageLeaving = true
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pagehide', onPageHide)
  navigation?.addEventListener('navigate', onNavigate)
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('pagehide', onPageHide)
    navigation?.removeEventListener('navigate', onNavigate)
  }
}

/** 按当前模型和开关创建回复：思考能不能关、打开时用哪个档位由模型能力决定。 */
const createReply = (): AssistantMessage => {
  const { thinking, thinkingLevel, search, sandbox } = useSettings.getState()
  const model = getSelectedModelInfo()
  return {
    id: createId(),
    role: 'assistant',
    createdAt: Date.now(),
    model: model ? { provider: model.provider, id: model.id } : null,
    thinking: getThinkingState(model, thinking, thinkingLevel).on,
    search,
    sandbox,
    replay: null,
    status: 'pending',
    blocks: [],
  }
}

/** 仍在生成中的回复（页面关闭或导出时未结束）按「已停止」处理 */
const settleInterrupted = (session: Session): Session => {
  if (
    !session.messages.some(
      (m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
    )
  ) {
    return session
  }
  return {
    ...session,
    messages: session.messages.map((m) =>
      m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
        ? settleReply(m, 'stopped', session.updatedAt)
        : m
    ),
  }
}

/** 服务器明确拒绝的旧会话（多半是旧格式不合法），跳过它继续传后面的。 */
const LOCAL_SKIP_STATUSES = new Set([400, 404, 410, 412])
const isRejectedLocalSession = (error: unknown) =>
  error instanceof ApiError && error.status !== undefined && LOCAL_SKIP_STATUSES.has(error.status)

/** 把旧版存在浏览器 IndexedDB 里的会话一次性传到服务器，不挡界面。 */
const uploadLocalSessions = async () => {
  if (hasLocalSessionsMarker()) {
    return
  }
  const epoch = historyEpoch
  try {
    const known = new Set(get().sessions.map((session) => session.id))
    await forEachLocalSession(async (session, files) => {
      if (epoch !== historyEpoch) {
        throw new Error('History was replaced during the local session upload')
      }
      // 服务器上已有同 id 的会话时跳过。
      if (known.has(session.id)) {
        return
      }
      try {
        await db.saveSession(session, files)
      } catch (error) {
        // 单份旧会话被拒不影响其余会话；网络错误和 5xx 仍然中止，下次启动接着传。
        if (isRejectedLocalSession(error)) {
          db.reportStorageError(`upload local session ${session.id}`)(error)
          return
        }
        throw error
      }
      known.add(session.id)
      const summary = toSessionSummary(session)
      set((state) =>
        state.sessions.some((item) => item.id === summary.id)
          ? state
          : { sessions: sortSessions([...state.sessions, summary]) }
      )
    })
    if (epoch === historyEpoch) {
      markLocalSessionsUploaded()
    }
  } catch (error) {
    // 中途出错不记标记，下次启动接着传；已传过的会话按 id 跳过。
    db.reportStorageError('upload local sessions')(error)
  }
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
        void uploadLocalSessions()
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
        return
      }
      const summary = get().sessions.find((session) => session.id === id)
      if (!summary) {
        return
      }
      if (!stored) {
        throw new Error(`Session ${id} is missing from the server`)
      }
      // 旧版本保存的会话在这里转换成新结构，展示和落盘都用新字段。
      const settled = settleInterrupted(normalizeSession(stored))
      // 读取期间可能已在列表重命名，保留最新元数据，不能让旧读取覆盖它。
      const session = sameSummary(settled, summary) ? settled : { ...settled, ...summary }
      touchSession(id)
      set((state) => ({ sessionCache: { ...state.sessionCache, [id]: session } }))
      if (session !== stored) {
        persist(id)
      }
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

/** 等所有回复的收尾（落盘）完成 */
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

/**
 * 替换历史对话：先写入暂存，成功后原子替换旧记录；写入为空即删除全部会话与附件。
 * 期间停止生成并禁止修改会话；失败时清除暂存，保留原有记录。
 */
export const replaceHistory = async (write: () => Promise<void>): Promise<number> => {
  if (get().importingHistory) {
    throw new Error('History replacement is already in progress')
  }
  set({ importingHistory: true })
  try {
    for (const controller of Object.values(get().streaming)) {
      controller.abort()
    }
    // 已开始的单条删除先同步到内存，避免本次替换失败后列表残留已被删除的记录。
    await Promise.all(deletionTasks)
    historyEpoch += 1
    initTask = undefined
    sessionLoads.clear()
    await waitForIdle()
    // 等在途的保存结束，免得旧会话的保存盖住刚导入的内容。
    await waitForSaves()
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
    unsavedSessions.clear()
    pendingFiles.clear()
    forceRevRefresh.clear()
    clearAllDrafts()
    set({
      ready: true,
      initError: false,
      sessions: sortSessions(summaries),
      sessionCache: {},
      sessionLoadErrors: {},
      sessionSaveErrors: {},
      activeId: null,
    })
    return summaries.length
  } finally {
    set({ importingHistory: false })
    retrySaveSessions()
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
    void ensureSessionLoaded(id)
    trimSessionCache()
  }
}

export const renameSession = (id: string, title: string) => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return
  }
  const controller = getStreamController(id)
  if (controller) {
    titleRequests.delete(controller)
  }
  if (getSession(id)) {
    updateSession(id, (session) => ({ ...session, title }))
    persist(id)
  } else {
    set((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === id ? { ...session, title } : session
      ),
    }))
    void db.renameSession(id, title).catch(db.reportStorageError('rename session'))
  }
}

/**
 * 删除会话；本地原件仅在没有其他会话引用时清理。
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
    getStreamController(id)?.abort()
    // 等本会话的流收尾，避免删除之后又被收尾保存写回来。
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
    unsavedSessions.delete(id)
    pendingFiles.delete(id)
    forceRevRefresh.delete(id)
    clearDraft(id)
    set((state) => ({
      sessions: state.sessions.filter((session) => session.id !== id),
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([key]) => key !== id)
      ),
      sessionLoadErrors: Object.fromEntries(
        Object.entries(state.sessionLoadErrors).filter(([key]) => key !== id)
      ),
      sessionSaveErrors: Object.fromEntries(
        Object.entries(state.sessionSaveErrors).filter(([key]) => key !== id)
      ),
      activeId: state.activeId === id ? null : state.activeId,
    }))
    return true
  } catch (error) {
    db.reportStorageError('delete session')(error)
    return false
  } finally {
    deletingSessions.delete(id)
    // 删除失败时保留会话，并保存停止生成后的最新状态。
    if (getSession(id)) {
      if (get().importingHistory) {
        unsavedSessions.add(id)
      } else {
        persist(id)
      }
    }
  }
}

/**
 * 停止生成：立即中止本地请求，同时调用后端的停止接口。
 * 反向代理不一定把浏览器断开及时传给后端，所以两边都要通知。
 */
export const stopReply = (sessionId: string) => {
  const controller = getStreamController(sessionId)
  if (!controller) {
    return
  }
  const turnId = streamTurns.get(sessionId)
  controller.abort()
  if (turnId) {
    void stopChat(turnId).catch(() => {})
  }
}

/**
 * 提交指定会话的最新草稿；null 表示新建会话。
 * 同步接收成功才清空草稿，附件原件由会话接管；保存失败仍通过保存入口重试。
 */
export const sendMessage = (targetSessionId: string | null) => {
  if (get().importingHistory || !get().ready) {
    return false
  }
  const prepared = prepareDraftMessage(getDraft(targetSessionId), useUploads.getState().tasks)
  if (!prepared) {
    return false
  }
  const { text, files } = prepared
  const now = Date.now()
  let sessionId = targetSessionId
  if (
    sessionId !== null &&
    (deletingSessions.has(sessionId) || getStreamController(sessionId) || !getSession(sessionId))
  ) {
    return false
  }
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
    touchSession(session.id)
    set((state) => ({
      sessions: [toSessionSummary(session), ...state.sessions],
      sessionCache: { ...state.sessionCache, [session.id]: session },
      activeId: session.id,
    }))
  }
  const current = getSession(sessionId)
  if (!current) {
    return false
  }
  const history = getVisibleMessages(current)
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
  const reply = createReply()
  updateSession(sessionId, (session) => ({
    ...appendBranch(session, history.at(-1)?.id ?? null, [question, reply]),
    updatedAt: now,
  }))
  if (files.length > 0) {
    pendingFiles.set(sessionId, [
      ...(pendingFiles.get(sessionId) ?? []),
      ...files.map(({ id, blob }) => ({ id, blob })),
    ])
  }
  persist(sessionId)
  clearSentDraft(targetSessionId)
  void streamReply(sessionId, reply, { history, question })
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
    messageId === undefined ? path.length - 1 : path.findIndex((m) => m.id === messageId)
  const question = path[index - 1]
  if (question?.role !== 'user' || path[index]?.role !== 'assistant') {
    return
  }
  const history = path.slice(0, index - 1)
  const reply = createReply()
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, question.id, [reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history, question })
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
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, path[index - 1]?.id ?? null, [question, reply]),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, index), question })
  return true
}

export const selectMessageVersion = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  if (getStreamController(sessionId)) {
    return
  }
  updateSession(sessionId, (session) => selectVersion(session, messageId))
  persist(sessionId)
}

type Request = { history: Message[]; question: UserMessage }

const replyError = (error: unknown): AssistantMessage['error'] => {
  if (error instanceof ApiError) {
    if (error.kind === 'http') {
      return {
        kind: error.serverKind ?? 'http',
        message: error.message,
        status: error.status,
      }
    }
    if (error.kind === 'network') {
      return { kind: 'network', message: error.message }
    }
    if (error.kind === 'disconnected') {
      return { kind: 'disconnected', message: error.message }
    }
    return { kind: 'protocol', message: error.message }
  }
  return {
    kind: 'protocol',
    message: error instanceof Error ? error.message : String(error),
  }
}

/** 用本地快照生成请求；模型在加载完成前被删掉时返回 null，由界面提示重新选择。 */
const buildRequest = (
  sessionId: string,
  reply: AssistantMessage,
  request: Request
): ChatRequest | null => {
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
  return toRequestMessages(request.history, request.question, {
    sessionId,
    replyId: reply.id,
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
  })
}

/** 可被停止打断的等待，用于同一会话上一轮还没收尾时的重试。 */
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(getAbortReason(signal))
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(getAbortReason(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })

/**
 * 请求并消费流：流式增量按动画帧刷新内存，完成、失败或停止后落盘。
 * 停止时先中止本地请求，stopReply 另发停止接口。
 */
const streamReply = async (sessionId: string, initial: AssistantMessage, request: Request) => {
  const controller = new AbortController()
  if (!getSession(sessionId)?.title) {
    titleRequests.add(controller)
  }
  set((state) => ({ streaming: { ...state.streaming, [sessionId]: controller } }))
  let reply = initial
  let frame = 0
  let lastPersist = 0
  const flush = () => {
    cancelAnimationFrame(frame)
    frame = 0
    updateReply(sessionId, reply)
  }
  streamFlushes.set(sessionId, flush)

  try {
    const chatRequest = buildRequest(sessionId, reply, request)
    if (!chatRequest) {
      reply = settleReply(reply, 'error', Date.now(), {
        kind: 'model_not_found',
        message: 'No model selected',
      })
    } else {
      const blockIndexes = new Map<number, number>()
      const consume = async () => {
        for await (const event of streamChat(chatRequest, controller.signal)) {
          if (event.type === 'start') {
            streamTurns.set(sessionId, event.turnId)
          } else if (event.type === 'title') {
            const title = event.title.trim()
            if (
              title &&
              titleRequests.has(controller) &&
              !controller.signal.aborted &&
              !get().importingHistory
            ) {
              updateSession(sessionId, (session) =>
                session.title ? session : { ...session, title }
              )
              titleRequests.delete(controller)
            }
          } else if (event.type === 'error') {
            reply = settleReply(reply, 'error', Date.now(), {
              kind: event.kind,
              message: event.message,
            })
            break
          }
          reply = applyEvent(reply, event, Date.now(), blockIndexes)
          if (document.visibilityState === 'hidden') {
            flush()
          } else {
            frame ||= requestAnimationFrame(flush)
          }
          // 每 5 秒落盘一次：刷新页面时 pagehide 里的异步写入来不及完成，已输出的内容会丢。
          const now = Date.now()
          if (now - lastPersist >= 5000) {
            lastPersist = now
            flush()
            persist(sessionId)
          }
        }
      }
      // 同一会话上一轮还在收尾时后端返回 409；每隔 500 毫秒重试，最多 6 次。
      for (let attempt = 0; ; attempt++) {
        try {
          await consume()
          break
        } catch (error) {
          if (
            error instanceof ApiError &&
            error.status === 409 &&
            attempt < BUSY_RETRY_LIMIT &&
            !controller.signal.aborted
          ) {
            await sleep(BUSY_RETRY_DELAY, controller.signal)
            continue
          }
          throw error
        }
      }
      if (reply.status !== 'error') {
        reply = settleReply(reply, 'done', Date.now())
      }
    }
  } catch (error) {
    // 页面隐藏或关闭时连接会被浏览器掐断，按用户停止处理，重载后显示为已停止。
    if (controller.signal.aborted || pageLeaving) {
      reply = settleReply(reply, 'stopped', Date.now())
    } else {
      reply = settleReply(reply, 'error', Date.now(), replyError(error))
    }
  } finally {
    titleRequests.delete(controller)
    streamTurns.delete(sessionId)
    streamFlushes.delete(sessionId)
    cancelAnimationFrame(frame)
    updateReply(sessionId, reply)
    set((state) => ({
      streaming: Object.fromEntries(
        Object.entries(state.streaming).filter(([id]) => id !== sessionId)
      ),
    }))
    persist(sessionId)
  }
}
