import type { Session } from '../../../shared/session.ts'
import type { AutoMemoryStore } from './auto-store.ts'
import { distillOnce, reanchorOnce, type CompleteFn, type DistillOutput } from './distiller.ts'
import { extractSessionSlice, type SessionSlice } from './extractor.ts'
import { DAY_MS, HOUR_MS } from './time.ts'
import type { Digest, MemoryState, SessionWatermark } from './types.ts'

/**
 * 自动蒸馏的调度，见 doc/plan/25-auto-memory.md 的「触发调度与内容抽取」。
 *
 * 纯逻辑函数（冷却过滤、双轨触发、单批切块、季度重锚定）和真正跑一轮的
 * runScheduledDistill 放在一起。模型调用由调用方注入，测试里换成假实现。
 */

export type SchedulerSettings = {
  /** 24 小时冷却窗口 */
  cooldownMs: number
  /** 待处理会话数达到这个值就触发 */
  batchMinSessions: number
  /** 新增纯文本累计到这个字数就触发 */
  batchMinChars: number
  /** 单批最多几个会话 */
  batchMaxSessions: number
  /** 单批最多多少字 */
  batchMaxChars: number
  /** 距上次蒸馏这么久且有冷却切片就兜底触发 */
  maxIntervalMs: number
}

/** 累计 3 个新月份触发重锚定。 */
export const REANCHOR_AFTER_MONTHS = 3
/** 距上次重锚定满 90 天且有新 digest 也触发。 */
export const REANCHOR_AFTER_MS = 90 * DAY_MS

export const DEFAULT_SCHEDULER_SETTINGS: SchedulerSettings = {
  cooldownMs: 24 * HOUR_MS,
  batchMinSessions: 8,
  batchMinChars: 6000,
  batchMaxSessions: 12,
  batchMaxChars: 12000,
  maxIntervalMs: 7 * DAY_MS,
}

/** 把 config 里的 memory 一节换算成调度设置。 */
export const schedulerSettings = (memory: {
  cooldownHours: number
  batchMinSessions: number
  batchMinChars: number
  batchMaxSessions: number
  batchMaxChars: number
  maxIntervalDays: number
}): SchedulerSettings => ({
  cooldownMs: memory.cooldownHours * HOUR_MS,
  batchMinSessions: memory.batchMinSessions,
  batchMinChars: memory.batchMinChars,
  batchMaxSessions: memory.batchMaxSessions,
  batchMaxChars: memory.batchMaxChars,
  maxIntervalMs: memory.maxIntervalDays * DAY_MS,
})

/** 按每个会话的水位抽出还有新增内容的切片。 */
export const extractPendingSlices = (
  sessions: readonly Session[],
  state: MemoryState
): SessionSlice[] => {
  const slices: SessionSlice[] = []
  for (const session of sessions) {
    const slice = extractSessionSlice(session, { watermark: state.watermarks[session.id] })
    if (slice !== null) {
      slices.push(slice)
    }
  }
  return slices
}

/** 只保留已过 24 小时冷却的切片。 */
export const filterCooled = (
  slices: readonly SessionSlice[],
  now: number,
  cooldownMs: number
): SessionSlice[] => slices.filter((slice) => slice.updatedAt <= now - cooldownMs)

/** 按会话更新时间从早到晚排，同一时刻按 id 排，保证批次可复现。 */
export const sortChronological = (slices: readonly SessionSlice[]): SessionSlice[] =>
  [...slices].sort(
    (left, right) =>
      left.updatedAt - right.updatedAt || left.sessionId.localeCompare(right.sessionId)
  )

export const pendingChars = (slices: readonly SessionSlice[]): number =>
  slices.reduce((sum, slice) => sum + slice.chars, 0)

/**
 * 定量或定时触发：
 * - 待处理会话数 ≥ batchMinSessions；
 * - 或新增纯文本累计 ≥ batchMinChars；
 * - 或距上次蒸馏 ≥ maxIntervalMs，且至少有 1 条已冷却切片（从未蒸馏过也算到期）。
 */
export const shouldDistill = (
  pending: readonly SessionSlice[],
  state: MemoryState,
  now: number,
  settings: SchedulerSettings
): boolean => {
  if (pending.length === 0) {
    return false
  }
  if (pending.length >= settings.batchMinSessions) {
    return true
  }
  if (pendingChars(pending) >= settings.batchMinChars) {
    return true
  }
  if (state.lastDistilledAt === null) {
    return true
  }
  return now - state.lastDistilledAt >= settings.maxIntervalMs
}

/**
 * 单批上限切块：按时间先后取，最多 batchMaxSessions 个、batchMaxChars 字。
 * 第一条无论多大都收下，否则超大切片永远卡住队列；剩下的留给后续批次。
 */
export const takeBatch = (
  pending: readonly SessionSlice[],
  settings: SchedulerSettings
): SessionSlice[] => {
  const sorted = sortChronological(pending)
  const batch: SessionSlice[] = []
  let chars = 0
  for (const slice of sorted) {
    if (batch.length > 0) {
      if (batch.length >= settings.batchMaxSessions) {
        break
      }
      if (chars + slice.chars > settings.batchMaxChars) {
        break
      }
    }
    batch.push(slice)
    chars += slice.chars
  }
  return batch
}

/**
 * 季度重锚定：累计 3 个新月份，或者距上次重锚满 90 天且之后产出了新 digest。
 * 从未重锚定时只按月份数触发。
 */
export const shouldReanchor = (state: MemoryState, now: number): boolean => {
  if (state.digests.length === 0) {
    return false
  }
  if (state.batchesSinceReanchor >= REANCHOR_AFTER_MONTHS) {
    return true
  }
  if (state.lastReanchorAt === null) {
    return false
  }
  if (now - state.lastReanchorAt < REANCHOR_AFTER_MS) {
    return false
  }
  return state.lastDistilledAt !== null && state.lastDistilledAt > state.lastReanchorAt
}

/** 产出了新月份的 digest 时计数加一；同月替换不算新月份。 */
export const nextBatchesSinceReanchor = (state: MemoryState, digest: Digest | null): number => {
  if (digest === null) {
    return state.batchesSinceReanchor
  }
  const isNewMonth = !state.digests.some((item) => item.month === digest.month)
  return isNewMonth ? state.batchesSinceReanchor + 1 : state.batchesSinceReanchor
}

export type SchedulerDeps = {
  store: AutoMemoryStore
  /** 每次巡检时读全部会话；调用方负责从会话存储里取 */
  sessions: () => readonly Session[]
  complete: CompleteFn
  settings: SchedulerSettings
  /** 手动触发时跳过定量/定时条件，有已冷却的待处理切片就直接蒸馏 */
  force?: boolean
  now?: () => number
  log?: (message: string) => void
}

export type SchedulerOutcome =
  | { type: 'disabled' }
  | { type: 'no_pending' }
  | { type: 'not_due'; pending: number; chars: number }
  | { type: 'stale' }
  | { type: 'distilled'; sessions: number; chars: number; reanchored: boolean }
  | { type: 'error'; message: string }

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/**
 * 跑一轮巡检：过滤冷却、判断触发、切一批、蒸馏、带 baseRev 落盘，必要时再重锚定。
 * 全程不抛错；模型或写盘失败时返回 outcome，由调用方记日志、下一轮重试。
 */
export const runScheduledDistill = async (deps: SchedulerDeps): Promise<SchedulerOutcome> => {
  const now = deps.now ?? Date.now
  const at = now()
  const state = await deps.store.state()
  if (!state.enabled) {
    return { type: 'disabled' }
  }
  const pending = sortChronological(
    filterCooled(extractPendingSlices(deps.sessions(), state), at, deps.settings.cooldownMs)
  )
  if (pending.length === 0) {
    return { type: 'no_pending' }
  }
  const chars = pendingChars(pending)
  if (deps.force !== true && !shouldDistill(pending, state, at, deps.settings)) {
    return { type: 'not_due', pending: pending.length, chars }
  }
  const batch = takeBatch(pending, deps.settings)
  let output: DistillOutput
  try {
    output = await distillOnce(
      { slices: batch, currentProfile: state.profile, digests: state.digests, now: at },
      deps.complete
    )
  } catch (error) {
    deps.log?.(`自动记忆蒸馏失败：${describe(error)}`)
    return { type: 'error', message: describe(error) }
  }

  const watermarks: Record<string, SessionWatermark> = {}
  for (const slice of batch) {
    watermarks[slice.sessionId] = slice.watermark
  }
  const committed = await deps.store.distill(
    {
      profile: output.profile,
      digests: output.digests,
      watermarks,
      lastDistilledAt: at,
      batchesSinceReanchor: nextBatchesSinceReanchor(state, output.digest),
      digest: output.digest,
      sources: batch.map((slice) => ({
        sessionId: slice.sessionId,
        fromTurn: 0,
        toTurn: slice.userMessages.length,
      })),
    },
    state.rev
  )
  if (!committed.ok) {
    deps.log?.('自动记忆蒸馏结果已过期，丢弃')
    return { type: 'stale' }
  }

  let reanchored = false
  const after = committed.state
  if (shouldReanchor(after, at)) {
    try {
      const result = await reanchorOnce(
        { currentProfile: after.profile, digests: after.digests, now: at },
        deps.complete
      )
      const re = await deps.store.reanchor(
        { profile: result.profile, lastReanchorAt: at },
        after.rev
      )
      reanchored = re.ok
      if (!re.ok) {
        deps.log?.('季度重锚定结果已过期，丢弃')
      }
    } catch (error) {
      deps.log?.(`季度重锚定失败：${describe(error)}`)
    }
  }
  return { type: 'distilled', sessions: batch.length, chars: pendingChars(batch), reanchored }
}
