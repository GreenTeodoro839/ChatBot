/**
 * 自动记忆的数据结构，见 doc/plan/25-auto-memory.md。
 * 这里只有类型，不引任何模块，避免 auto-store 和 extractor 互相引用。
 */

/** 一个会话消费到哪里的水位。 */
export type SessionWatermark = {
  /** 上次消费到的最后一条消息 id；用于定位增量起点 */
  lastMessageId: string | null
  /** 兜底计数（仅计入有效纯文本消息） */
  consumedCount: number
  /** 上次消费时该会话的 updatedAt */
  updatedAt: number
}

/** 一条月度摘要。text 以 `[YYYY-MM]` 开头，month 是同一份年月。 */
export type Digest = {
  month: string
  text: string
}

/** 一次蒸馏消费了哪个会话的哪些轮次，只用于审计。 */
export type MemorySource = {
  sessionId: string
  fromTurn: number
  toTurn: number
}

/** 事件和 state.json 共有的可变字段快照。 */
export type MemorySnapshot = {
  enabled: boolean
  profile: string
  digests: Digest[]
  watermarks: Record<string, SessionWatermark>
  lastDistilledAt: number | null
  batchesSinceReanchor: number
  lastReanchorAt: number | null
}

/** 物化视图 state.json：快照加上当前 rev 和最近一次事件的时间。 */
export type MemoryState = MemorySnapshot & {
  rev: number
  /** 最近一次记忆事件的时间；还没有任何事件时为 null */
  updatedAt: number | null
}

export const MEMORY_EVENT_TYPES = [
  'distill',
  'reanchor',
  'manual_edit',
  'toggle',
  'clear',
  'revert',
] as const

export type MemoryEventType = (typeof MEMORY_EVENT_TYPES)[number]

/**
 * events.jsonl 里的一行。每条事件都存完整快照，重放时取 rev 最大的那条即可重建 state.json，
 * 不做行级 diff，见 doc/plan/25-auto-memory.md。
 */
export type MemoryEvent = MemorySnapshot & {
  rev: number
  parentRev: number
  at: number
  type: MemoryEventType
  /** distill、reanchor 用的模型名 */
  model?: string
  /** distill 消费的会话切片范围 */
  sources?: MemorySource[]
  /** distill 本次新产出的月度摘要 */
  digest?: Digest
  /** revert 恢复到的 rev */
  revertedTo?: number
  /** clear 事件的清除范围，只用于审计 */
  scope?: 'auto' | 'all'
}
