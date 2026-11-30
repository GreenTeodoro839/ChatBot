import { randomBytes } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Session } from '../../../shared/session.ts'
import { isRecord } from '../values.ts'
import { advanceWatermarks } from './extractor.ts'
import {
  MEMORY_EVENT_TYPES,
  type Digest,
  type MemoryEvent,
  type MemoryEventType,
  type MemorySnapshot,
  type MemorySource,
  type MemoryState,
  type SessionWatermark,
} from './types.ts'

/**
 * 自动记忆的 Event Sourcing 存储，见 doc/plan/25-auto-memory.md。
 *
 * 目录是 <用户目录>/memory/：
 * - events.jsonl：只追加的事实源，每条带单调递增的 rev 和 parentRev，存完整快照；
 * - state.json：物化视图，先写临时文件再 rename。
 *
 * 只有后端一个写入者。所有写操作走同一条串行队列；后台蒸馏带 baseRev，落盘前发现
 * rev 变了（用户改了画像、关了开关或清了记忆）就丢弃这次过期的结果。state.json
 * 缺失或损坏时重放 events.jsonl 即可重建。
 */

export const AUTO_MEMORY_DIR = 'memory'
export const EVENTS_FILE = 'events.jsonl'
export const STATE_FILE = 'state.json'

export type CommitFailure =
  /** baseRev 和当前 rev 不一致，后台结果已过期 */
  | 'stale'
  /** revert 指定的 rev 不存在 */
  | 'invalid_rev'
  /** 追加事件失败 */
  | 'write_failed'

export type CommitResult = { ok: true; state: MemoryState } | { ok: false; reason: CommitFailure }

export type DistillCommit = {
  profile: string
  digests: readonly Digest[]
  /** 本批消费到的会话水位，合并进现有的 watermarks */
  watermarks: Readonly<Record<string, SessionWatermark>>
  lastDistilledAt: number
  batchesSinceReanchor: number
  /** 本次新产出的当月摘要，只写进事件供审计 */
  digest?: Digest | null
  model?: string
  sources?: readonly MemorySource[]
}

export type ReanchorCommit = {
  profile: string
  lastReanchorAt: number
  model?: string
}

export type AutoMemoryStore = {
  /** 当前状态；文件不存在时是默认状态（enabled 为 true、画像为空）。 */
  state: () => Promise<MemoryState>
  /** 落盘一次蒸馏；baseRev 和当前 rev 不一致时返回 stale，不覆盖用户操作。 */
  distill: (commit: DistillCommit, baseRev: number) => Promise<CommitResult>
  /** 落盘一次季度重锚定并清零批次计数；同样带 baseRev 乐观锁。 */
  reanchor: (commit: ReanchorCommit, baseRev: number) => Promise<CommitResult>
  /** 用户手动编辑画像。 */
  manualEdit: (profile: string) => Promise<CommitResult>
  /**
   * 切换总开关。从关到开时把所有传入会话的水位推进到当前最新位置，
   * 关闭期间聊的对话不会被追溯补蒸馏。
   */
  setEnabled: (enabled: boolean, sessions: readonly Session[]) => Promise<CommitResult>
  /**
   * 清除自动记忆：清空画像和月度账本，并把所有传入会话的水位推进到最新位置，
   * 防止下一次定时任务把历史对话重新蒸馏回来。enabled 不变。
   */
  clear: (scope: 'auto' | 'all', sessions: readonly Session[]) => Promise<CommitResult>
  /** 按 rev 回滚：追加一条 revert 事件，内容恢复成目标 rev 的快照。 */
  revert: (rev: number) => Promise<CommitResult>
  /** 丢弃 state.json，从 events.jsonl 重放并重写。 */
  rebuild: () => Promise<MemoryState>
  /** 读全部合法事件，按 rev 升序；主要给测试和审计用。 */
  readEvents: () => Promise<MemoryEvent[]>
}

export type AutoMemoryStoreOptions = {
  /** 记一行日志；默认不记 */
  log?: (message: string) => void
  now?: () => number
}

export const emptySnapshot = (): MemorySnapshot => ({
  enabled: true,
  profile: '',
  digests: [],
  watermarks: {},
  lastDistilledAt: null,
  batchesSinceReanchor: 0,
  lastReanchorAt: null,
})

export const emptyState = (): MemoryState => ({ rev: 0, updatedAt: null, ...emptySnapshot() })

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const isTimestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const isTimestampOrNull = (value: unknown): value is number | null =>
  value === null || isTimestamp(value)

const isDigest = (value: unknown): value is Digest =>
  isRecord(value) &&
  typeof value.month === 'string' &&
  /^\d{4}-\d{2}$/.test(value.month) &&
  typeof value.text === 'string'

const isWatermark = (value: unknown): value is SessionWatermark =>
  isRecord(value) &&
  (value.lastMessageId === null || typeof value.lastMessageId === 'string') &&
  typeof value.consumedCount === 'number' &&
  Number.isInteger(value.consumedCount) &&
  value.consumedCount >= 0 &&
  isTimestamp(value.updatedAt)

const isSource = (value: unknown): value is MemorySource =>
  isRecord(value) &&
  typeof value.sessionId === 'string' &&
  isTimestamp(value.fromTurn) &&
  isTimestamp(value.toTurn)

/** 从事件或 state.json 读出共有字段；形状不对时返回 null。 */
const readSnapshot = (value: Record<string, unknown>): MemorySnapshot | null => {
  if (typeof value.enabled !== 'boolean' || typeof value.profile !== 'string') {
    return null
  }
  if (!Array.isArray(value.digests) || !value.digests.every(isDigest)) {
    return null
  }
  if (!isRecord(value.watermarks)) {
    return null
  }
  const watermarks: Record<string, SessionWatermark> = {}
  for (const [id, watermark] of Object.entries(value.watermarks)) {
    if (!isWatermark(watermark)) {
      return null
    }
    watermarks[id] = watermark
  }
  if (!isTimestampOrNull(value.lastDistilledAt)) {
    return null
  }
  if (!isTimestamp(value.batchesSinceReanchor)) {
    return null
  }
  const lastReanchorAt = value.lastReanchorAt === undefined ? null : value.lastReanchorAt
  if (!isTimestampOrNull(lastReanchorAt)) {
    return null
  }
  return {
    enabled: value.enabled,
    profile: value.profile,
    digests: value.digests,
    watermarks,
    lastDistilledAt: value.lastDistilledAt,
    batchesSinceReanchor: value.batchesSinceReanchor,
    lastReanchorAt,
  }
}

const parseState = (value: unknown): MemoryState | null => {
  if (!isRecord(value)) {
    return null
  }
  if (typeof value.rev !== 'number' || !Number.isInteger(value.rev) || value.rev < 0) {
    return null
  }
  const snapshot = readSnapshot(value)
  if (snapshot === null) {
    return null
  }
  const updatedAt = value.updatedAt === undefined ? null : value.updatedAt
  if (!isTimestampOrNull(updatedAt)) {
    return null
  }
  return { rev: value.rev, updatedAt, ...snapshot }
}

const parseEvent = (value: unknown): MemoryEvent | null => {
  if (!isRecord(value)) {
    return null
  }
  if (typeof value.rev !== 'number' || !Number.isInteger(value.rev) || value.rev < 1) {
    return null
  }
  if (
    typeof value.parentRev !== 'number' ||
    !Number.isInteger(value.parentRev) ||
    value.parentRev < 0
  ) {
    return null
  }
  if (!isTimestamp(value.at)) {
    return null
  }
  if (
    typeof value.type !== 'string' ||
    !(MEMORY_EVENT_TYPES as readonly string[]).includes(value.type)
  ) {
    return null
  }
  const snapshot = readSnapshot(value)
  if (snapshot === null) {
    return null
  }
  const event: MemoryEvent = {
    rev: value.rev,
    parentRev: value.parentRev,
    at: value.at,
    type: value.type as MemoryEventType,
    ...snapshot,
  }
  if (typeof value.model === 'string') {
    event.model = value.model
  }
  if (Array.isArray(value.sources)) {
    event.sources = value.sources.filter(isSource)
  }
  if (isDigest(value.digest)) {
    event.digest = value.digest
  }
  if (typeof value.revertedTo === 'number' && Number.isInteger(value.revertedTo)) {
    event.revertedTo = value.revertedTo
  }
  if (value.scope === 'auto' || value.scope === 'all') {
    event.scope = value.scope
  }
  return event
}

const snapshotOf = (state: MemoryState): MemorySnapshot => ({
  enabled: state.enabled,
  profile: state.profile,
  digests: state.digests,
  watermarks: state.watermarks,
  lastDistilledAt: state.lastDistilledAt,
  batchesSinceReanchor: state.batchesSinceReanchor,
  lastReanchorAt: state.lastReanchorAt,
})

const stateFromEvent = (event: MemoryEvent): MemoryState => ({
  rev: event.rev,
  updatedAt: event.at,
  enabled: event.enabled,
  profile: event.profile,
  digests: event.digests,
  watermarks: event.watermarks,
  lastDistilledAt: event.lastDistilledAt,
  batchesSinceReanchor: event.batchesSinceReanchor,
  lastReanchorAt: event.lastReanchorAt,
})

export const createAutoMemoryStore = (
  userDir: string,
  options: AutoMemoryStoreOptions = {}
): AutoMemoryStore => {
  const log = options.log ?? (() => undefined)
  const now = options.now ?? Date.now
  const dir = path.join(userDir, AUTO_MEMORY_DIR)
  const eventsFile = path.join(dir, EVENTS_FILE)
  const stateFile = path.join(dir, STATE_FILE)

  let cached: MemoryState | null = null
  let loading: Promise<MemoryState> | null = null

  const readEvents = async (): Promise<MemoryEvent[]> => {
    let text: string
    try {
      text = await readFile(eventsFile, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return []
      }
      log(`读取记忆事件失败：${describe(error)}`)
      return []
    }
    const events: MemoryEvent[] = []
    for (const line of text.split('\n')) {
      if (line.trim() === '') {
        continue
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        log('记忆事件里有一行不是合法的 JSON，跳过')
        continue
      }
      const event = parseEvent(parsed)
      if (event === null) {
        log('记忆事件里有一行的形状不对，跳过')
        continue
      }
      events.push(event)
    }
    return events.sort((left, right) => left.rev - right.rev)
  }

  const readStateFile = async (): Promise<MemoryState | null> => {
    let text: string
    try {
      text = await readFile(stateFile, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        log(`读取记忆状态失败：${describe(error)}`)
      }
      return null
    }
    try {
      return parseState(JSON.parse(text))
    } catch {
      log('记忆状态不是合法的 JSON，将从事件重放')
      return null
    }
  }

  /** 先写同目录下的临时文件再改名。 */
  const writeStateFile = async (state: MemoryState): Promise<void> => {
    await mkdir(dir, { recursive: true })
    const temporary = path.join(dir, `${STATE_FILE}.tmp-${randomBytes(4).toString('hex')}`)
    try {
      await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`)
      await rename(temporary, stateFile)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
  }

  const load = async (): Promise<MemoryState> => {
    if (cached !== null) {
      return cached
    }
    if (loading !== null) {
      return loading
    }
    loading = (async () => {
      const events = await readEvents()
      const lastEvent = events.at(-1)
      const fromFile = await readStateFile()
      // state.json 只有和最后一条事件同 rev 时才算可信，否则重放。
      // 最近一次事件的时间以事件为准，旧版 state.json 里没有这个字段也能补上。
      if (fromFile !== null && fromFile.rev === (lastEvent?.rev ?? 0)) {
        cached = lastEvent === undefined ? fromFile : { ...fromFile, updatedAt: lastEvent.at }
        return cached
      }
      if (lastEvent !== undefined) {
        cached = stateFromEvent(lastEvent)
        try {
          await writeStateFile(cached)
        } catch (error) {
          log(`重写记忆状态失败：${describe(error)}`)
        }
        return cached
      }
      cached = emptyState()
      return cached
    })()
    try {
      return await loading
    } finally {
      loading = null
    }
  }

  const appendEvent = async (event: MemoryEvent): Promise<void> => {
    await mkdir(dir, { recursive: true })
    await appendFile(eventsFile, `${JSON.stringify(event)}\n`)
  }

  // 写操作串行执行：读、追加、改缓存不会和另一次写入交错。
  let chain: Promise<void> = Promise.resolve()
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const result = chain.then(work)
    chain = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  /** 在队列里调用：current 已经加载，直接追加事件并刷新缓存。 */
  const appendLocked = async (
    type: MemoryEventType,
    snapshot: MemorySnapshot,
    extras: Partial<Pick<MemoryEvent, 'model' | 'sources' | 'digest' | 'revertedTo' | 'scope'>> = {}
  ): Promise<CommitResult> => {
    const current = cached ?? (await load())
    const event: MemoryEvent = {
      rev: current.rev + 1,
      parentRev: current.rev,
      at: now(),
      type,
      ...snapshot,
      ...extras,
    }
    try {
      await appendEvent(event)
    } catch (error) {
      log(`追加记忆事件失败：${describe(error)}`)
      return { ok: false, reason: 'write_failed' }
    }
    cached = stateFromEvent(event)
    try {
      await writeStateFile(cached)
    } catch (error) {
      // 事件已经落盘，state.json 只是物化视图，下次启动会重放出来
      log(`写入记忆状态失败：${describe(error)}`)
    }
    return { ok: true, state: cached }
  }

  const commit = (
    type: MemoryEventType,
    baseRev: number | undefined,
    build: (current: MemoryState) => MemorySnapshot,
    extras: Partial<Pick<MemoryEvent, 'model' | 'sources' | 'digest' | 'revertedTo' | 'scope'>> = {}
  ): Promise<CommitResult> =>
    serialized(async () => {
      const current = await load()
      if (baseRev !== undefined && current.rev !== baseRev) {
        return { ok: false, reason: 'stale' }
      }
      return appendLocked(type, build(current), extras)
    })

  return {
    state: load,
    distill: (distill, baseRev) =>
      commit(
        'distill',
        baseRev,
        (current) => ({
          ...snapshotOf(current),
          profile: distill.profile,
          digests: [...distill.digests],
          watermarks: { ...current.watermarks, ...distill.watermarks },
          lastDistilledAt: distill.lastDistilledAt,
          batchesSinceReanchor: distill.batchesSinceReanchor,
        }),
        {
          ...(distill.model !== undefined ? { model: distill.model } : {}),
          ...(distill.sources !== undefined ? { sources: [...distill.sources] } : {}),
          ...(distill.digest ? { digest: distill.digest } : {}),
        }
      ),
    reanchor: (reanchor, baseRev) =>
      commit(
        'reanchor',
        baseRev,
        (current) => ({
          ...snapshotOf(current),
          profile: reanchor.profile,
          lastReanchorAt: reanchor.lastReanchorAt,
          batchesSinceReanchor: 0,
        }),
        reanchor.model === undefined ? {} : { model: reanchor.model }
      ),
    manualEdit: (profile) =>
      commit('manual_edit', undefined, (current) => ({ ...snapshotOf(current), profile })),
    setEnabled: (enabled, sessions) =>
      commit('toggle', undefined, (current) => {
        const snapshot = snapshotOf(current)
        if (enabled && !current.enabled) {
          // 关到开：静默推进所有现有会话的水位，关闭期间聊的内容绝不追溯
          return { ...snapshot, enabled, watermarks: advanceWatermarks(sessions) }
        }
        return { ...snapshot, enabled }
      }),
    clear: (scope, sessions) =>
      commit(
        'clear',
        undefined,
        (current) => ({
          ...snapshotOf(current),
          profile: '',
          digests: [],
          watermarks: advanceWatermarks(sessions),
          batchesSinceReanchor: 0,
          lastReanchorAt: null,
        }),
        { scope }
      ),
    revert: (rev) =>
      serialized(async () => {
        let snapshot: MemorySnapshot
        if (rev === 0) {
          snapshot = emptySnapshot()
        } else {
          const events = await readEvents()
          const target = events.find((event) => event.rev === rev)
          if (target === undefined) {
            return { ok: false, reason: 'invalid_rev' }
          }
          snapshot = snapshotOf(stateFromEvent(target))
        }
        return appendLocked('revert', snapshot, { revertedTo: rev })
      }),
    rebuild: () =>
      serialized(async () => {
        const events = await readEvents()
        const lastEvent = events.at(-1)
        const state = lastEvent === undefined ? emptyState() : stateFromEvent(lastEvent)
        cached = state
        try {
          await writeStateFile(state)
        } catch (error) {
          log(`重写记忆状态失败：${describe(error)}`)
        }
        return state
      }),
    readEvents,
  }
}
