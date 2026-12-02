import type { Api, Model, Models } from '@earendil-works/pi-ai'
import type { SessionSlice } from './extractor.ts'
import { formatDate, monthOf } from './time.ts'
import {
  buildCompressUserPrompt,
  buildDistillUserPrompt,
  buildReanchorUserPrompt,
  COMPRESS_SYSTEM_PROMPT,
  currentMonthDigestText,
  DISTILL_SYSTEM_PROMPT,
  REANCHOR_SYSTEM_PROMPT,
} from './prompts.ts'
import type { Digest } from './types.ts'

/**
 * 调用模型的滚动蒸馏和季度重锚定。模型调用通过 CompleteFn 注入，单元测试可以换成假实现。
 * 提示词见 doc/plan/26-memory-prompts.md；触发条件见 doc/plan/25-auto-memory.md。
 */

/**
 * 画像超过这么多字符（含英文技术词和 Markdown 标记）时，自动补跑一次独立精简压缩。
 * 与 600 字软目标留出 ~250 字滞回空间，避免中英混排画像在 680–780 字稳态区间反复触发压缩。
 */
export const PROFILE_COMPRESS_THRESHOLD = 850

/** 一次模型调用的抽象：给系统提示词和 user prompt，返回纯文本回复。 */
export type CompleteFn = (input: { system: string; user: string }) => Promise<string>

const textLength = (text: string): number => [...text].length

const stripFences = (text: string): string => {
  const match = text.match(/^```[^\n]*\n([\s\S]*?)\n```\s*$/)
  return match === null ? text : match[1]
}

/** 取 <tag>...</tag> 里的内容；没有这个标签时返回 null。 */
export const parseTagged = (text: string, tag: string): string | null => {
  const match = text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))
  return match === null ? null : match[1].trim()
}

/** 模型可能带 <profile> 标签或代码块，去掉后得到正文。 */
export const cleanProfile = (raw: string): string => {
  const tagged = parseTagged(raw, 'profile')
  return (tagged ?? stripFences(raw)).trim()
}

export type ParsedDistill = {
  profile: string
  digestText: string | null
}

/** 解析蒸馏输出里的 <profile> 和 <digest>。 */
export const parseDistillOutput = (raw: string): ParsedDistill => {
  const profile = parseTagged(raw, 'profile')
  const digest = parseTagged(raw, 'digest')
  return {
    profile: (profile ?? stripFences(raw)).trim(),
    digestText: digest !== null && digest !== '' ? digest : null,
  }
}

/** 同月的摘要用新内容替换，其余按月份升序排列。 */
export const mergeDigest = (digests: readonly Digest[], digest: Digest): Digest[] => {
  const next = digests.filter((item) => item.month !== digest.month)
  next.push(digest)
  return next.sort((left, right) => left.month.localeCompare(right.month))
}

export type DistillInput = {
  slices: readonly SessionSlice[]
  currentProfile: string
  digests: readonly Digest[]
  now: number
}

export type DistillOutput = {
  profile: string
  digest: Digest | null
  digests: Digest[]
}

/** 单次滚动蒸馏：产出新画像和当月摘要；画像超长时自动压缩一次。 */
export const distillOnce = async (
  input: DistillInput,
  complete: CompleteFn
): Promise<DistillOutput> => {
  const month = monthOf(input.now)
  const currentMonthDigest = currentMonthDigestText(input.digests, input.now)
  const user = buildDistillUserPrompt({
    date: formatDate(input.now),
    currentProfile: input.currentProfile,
    currentMonthDigest,
    slices: input.slices,
  })
  const raw = await complete({ system: DISTILL_SYSTEM_PROMPT, user })
  const parsed = parseDistillOutput(raw)
  const digestText = parsed.digestText?.trim() ?? ''
  const digest = digestText === '' ? null : { month, text: digestText }
  const digests = digest === null ? [...input.digests] : mergeDigest(input.digests, digest)
  let profile = parsed.profile
  if (textLength(profile) > PROFILE_COMPRESS_THRESHOLD) {
    profile = await compressProfile(profile, complete)
  }
  return { profile, digest, digests }
}

/**
 * 把超长画像压回 600 字以内，使用独立的纯精简提示词（不传历史 digest，避免边补细节边压缩）。
 * 若模型返回空串或反而比原画像更长，保留原画像。
 */
export const compressProfile = async (profile: string, complete: CompleteFn): Promise<string> => {
  const currentChars = textLength(profile)
  const user = buildCompressUserPrompt({ profile, currentChars })
  const raw = await complete({ system: COMPRESS_SYSTEM_PROMPT, user })
  const compressed = cleanProfile(raw)
  if (compressed === '' || textLength(compressed) >= currentChars) {
    return profile
  }
  return compressed
}

export type ReanchorInput = {
  currentProfile: string
  digests: readonly Digest[]
  now: number
}

/** 季度重锚定：只回画像，不动月度账本；重锚定后若仍超长同样压缩一次。 */
export const reanchorOnce = async (
  input: ReanchorInput,
  complete: CompleteFn
): Promise<{ profile: string }> => {
  const user = buildReanchorUserPrompt({
    date: formatDate(input.now),
    currentProfile: input.currentProfile,
    digests: input.digests,
  })
  const raw = await complete({ system: REANCHOR_SYSTEM_PROMPT, user })
  let profile = cleanProfile(raw)
  if (textLength(profile) > PROFILE_COMPRESS_THRESHOLD) {
    profile = await compressProfile(profile, complete)
  }
  return { profile }
}

export type CompleterOptions = {
  maxTokens?: number
  timeoutMs?: number
  signal?: AbortSignal
}

/**
 * 把 pi-ai 的一次性调用包装成 CompleteFn。provider 的错误以 message.stopReason === 'error'
 * 返回，这里统一抛错，交给调度器记日志后下一轮重试。
 */
export const createModelCompleter = (
  models: Models,
  model: Model<Api>,
  options: CompleterOptions = {}
): CompleteFn => {
  return async ({ system, user }) => {
    const message = await models.completeSimple(
      model,
      {
        systemPrompt: system,
        messages: [{ role: 'user', content: user, timestamp: Date.now() }],
      },
      {
        maxRetries: 0,
        ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      }
    )
    if (message.stopReason === 'error') {
      throw new Error(message.errorMessage ?? '蒸馏模型调用失败')
    }
    return message.content.map((block) => (block.type === 'text' ? block.text : '')).join('')
  }
}
