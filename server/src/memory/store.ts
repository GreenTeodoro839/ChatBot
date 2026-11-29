import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { MemoryEntry } from '../../../shared/protocol.ts'
import { isRecord } from '../values.ts'

/**
 * 用户级记忆，存在 <用户目录>/memory/memory.json，格式是 { entries: [] }。
 * 单用户、几十条，一个文件就够；读写都收在这里，以后换地方只动这一处。
 * 规则见 doc/plan/16-m5-memory.md。
 */

export const MEMORY_DIR = 'memory'
export const MEMORY_FILE = 'memory.json'
/** 最多保存多少条 */
export const MAX_MEMORY_ENTRIES = 50
/** 每条最多多少个字符（按 Unicode 码点计，去掉首尾空白之后） */
export const MAX_MEMORY_TEXT = 500

export type MemoryFailure = 'empty' | 'too_long' | 'too_many' | 'not_found'

export type MemoryResult =
  | { ok: true; entries: MemoryEntry[] }
  | { ok: false; reason: MemoryFailure }

export type MemoryStore = {
  /** 按存储顺序返回全部记忆；文件不存在或读不出来时是空数组 */
  list: () => Promise<MemoryEntry[]>
  /** 新加一条，放在最后；超出上限或文本不合法时返回失败 */
  add: (text: string) => Promise<MemoryResult>
  /** 改一条的文本，位置不变；文本没变时不动 updatedAt。id 不存在时 not_found */
  update: (id: string, text: string) => Promise<MemoryResult>
  /** 删一条；id 不存在时什么也不做 */
  remove: (id: string) => Promise<void>
}

export type MemoryStoreOptions = {
  /** 文件不合法时记一行；默认不记 */
  log?: (message: string) => void
  now?: () => number
}

const isTimestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

/** 从文件里读出来的一条是否完整；文件可能被手动改过，不完整的跳过。 */
const isMemoryEntry = (value: unknown): value is MemoryEntry =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  value.id !== '' &&
  typeof value.text === 'string' &&
  value.text.trim() !== '' &&
  isTimestamp(value.createdAt) &&
  isTimestamp(value.updatedAt)

/** 去掉首尾空白后按 Unicode 码点计数。 */
export const memoryTextLength = (text: string): number => [...text.trim()].length

const shortId = (used: ReadonlySet<string>): string => {
  for (;;) {
    const id = randomBytes(4).toString('hex')
    if (!used.has(id)) {
      return id
    }
  }
}

export const createMemoryStore = (
  userDir: string,
  options: MemoryStoreOptions = {}
): MemoryStore => {
  const log = options.log ?? (() => undefined)
  const now = options.now ?? Date.now
  const dir = path.join(userDir, MEMORY_DIR)
  const file = path.join(dir, MEMORY_FILE)

  /** 文件不存在、读不出来或内容不合法时当作没有记忆，记一行日志。 */
  const readEntries = async (): Promise<MemoryEntry[]> => {
    let text: string
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      // 不存在是正常情况，不记日志
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        log(`读取记忆失败：${error instanceof Error ? error.message : String(error)}`)
      }
      return []
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      log('记忆文件不是合法的 JSON，按没有记忆处理')
      return []
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.entries)) {
      log('记忆文件不是 { entries: [] } 的形状，按没有记忆处理')
      return []
    }
    return parsed.entries.filter(isMemoryEntry)
  }

  /** 先写同目录下的临时文件再改名，进程里只有这一个写入者。 */
  const writeEntries = async (entries: readonly MemoryEntry[]): Promise<void> => {
    await mkdir(dir, { recursive: true })
    const temporary = path.join(dir, `${MEMORY_FILE}.tmp-${randomBytes(4).toString('hex')}`)
    try {
      await writeFile(temporary, `${JSON.stringify({ entries }, null, 2)}\n`)
      await rename(temporary, file)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
  }

  // 写操作串行执行：读、改、写不会和另一次写入交错。
  let chain: Promise<void> = Promise.resolve()
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const result = chain.then(work)
    chain = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  const checkedText = (
    text: string
  ): { ok: true; text: string } | { ok: false; reason: MemoryFailure } => {
    const trimmed = text.trim()
    if (trimmed === '') {
      return { ok: false, reason: 'empty' }
    }
    if (memoryTextLength(trimmed) > MAX_MEMORY_TEXT) {
      return { ok: false, reason: 'too_long' }
    }
    return { ok: true, text: trimmed }
  }

  return {
    list: () => readEntries(),
    add: (text) =>
      serialized(async () => {
        const checked = checkedText(text)
        if (!checked.ok) {
          return checked
        }
        const entries = await readEntries()
        if (entries.length >= MAX_MEMORY_ENTRIES) {
          return { ok: false, reason: 'too_many' }
        }
        const at = now()
        const entry: MemoryEntry = {
          id: shortId(new Set(entries.map((item) => item.id))),
          text: checked.text,
          createdAt: at,
          updatedAt: at,
        }
        const next = [...entries, entry]
        await writeEntries(next)
        return { ok: true, entries: next }
      }),
    update: (id, text) =>
      serialized(async () => {
        const entries = await readEntries()
        const index = entries.findIndex((entry) => entry.id === id)
        if (index === -1) {
          return { ok: false, reason: 'not_found' }
        }
        const checked = checkedText(text)
        if (!checked.ok) {
          return checked
        }
        if (entries[index].text === checked.text) {
          // 文本没变，位置和 updatedAt 都不动，也不用写盘
          return { ok: true, entries }
        }
        const next = entries.map((entry, position) =>
          position === index ? { ...entry, text: checked.text, updatedAt: now() } : entry
        )
        await writeEntries(next)
        return { ok: true, entries: next }
      }),
    remove: (id) =>
      serialized(async () => {
        const entries = await readEntries()
        const next = entries.filter((entry) => entry.id !== id)
        if (next.length !== entries.length) {
          await writeEntries(next)
        }
      }),
  }
}
