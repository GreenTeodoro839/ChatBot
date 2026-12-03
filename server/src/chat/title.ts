import { getSupportedThinkingLevels } from '@earendil-works/pi-ai'
import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  SimpleStreamOptions,
  ThinkingLevel,
} from '@earendil-works/pi-ai'
import { stripCitations } from '../../../shared/reply.ts'
import type { Config, TitleConfig } from '../config.ts'
import type { ModelRegistry } from '../providers/registry.ts'
import { sanitizeMessage } from './errors.ts'

/** 会话标题：临时标题取提问第一行，配置了模型时首轮结束后再生成一次正式标题。 */

/** 首条提问和首轮回答分别最多送这么多字进标题请求；提示词里会写明。 */
export const TITLE_QUESTION_LIMIT = 2000
export const TITLE_ANSWER_LIMIT = 4000

/** 正式标题最多保留这么多字。 */
export const MAX_TITLE_CHARS = 30

/** 标题请求的总超时，包含连接和生成。 */
export const DEFAULT_TITLE_TIMEOUT_MS = 10_000

/** 标题请求的输出上限；这是成本上限，开启思考时 pi-ai 会另外加上思考预算。 */
export const TITLE_MAX_TOKENS = 1024

/** 请求正文里的标记，测试和提示词共用。 */
export const TITLE_SYSTEM_PROMPT = [
  '你负责给会话生成标题。',
  '根据用户的第一条提问和第一轮回答，只输出一个简洁的标题。',
  '标题使用和提问相同的语言；提问没有文字时使用和回答相同的语言。',
  '只输出标题本身，不要引号、代码块、标点包装或解释，不要换行。',
  `标题不超过 ${MAX_TITLE_CHARS} 个字。`,
].join('')

/** 会话标题：提问的第一行，去掉首尾空白，最多 30 个字；为空时返回 null。 */
export const generateTitle = (question: string): string | null => {
  const firstLine = (question.split(/\r\n|\r|\n/)[0] ?? '').trim()
  if (firstLine === '') {
    return null
  }
  const characters = [...firstLine]
  return characters.length > MAX_TITLE_CHARS
    ? characters.slice(0, MAX_TITLE_CHARS).join('')
    : firstLine
}

const QUOTE_PAIRS = [
  ['"', '"'],
  ["'", "'"],
  ['“', '”'],
  ['‘', '’'],
  ['「', '」'],
  ['『', '』'],
] as const

/** 正式标题清理：去代码围栏、取第一行、去首尾引号、trim、最多 30 个字。 */
export const cleanGeneratedTitle = (raw: string): string | null => {
  let text = raw.trim()
  const fenced = /^```[^\n]*\n([\s\S]*?)\n```\s*$/.exec(text)
  if (fenced !== null) {
    text = fenced[1].trim()
  }
  let title = (text.split(/\r\n|\r|\n/)[0] ?? '').trim()
  let changed = true
  while (changed && [...title].length >= 2) {
    changed = false
    for (const [open, close] of QUOTE_PAIRS) {
      if (title.startsWith(open) && title.endsWith(close)) {
        title = title.slice(open.length, title.length - close.length).trim()
        changed = true
      }
    }
  }
  if (title === '') {
    return null
  }
  const characters = [...title]
  return characters.length > MAX_TITLE_CHARS ? characters.slice(0, MAX_TITLE_CHARS).join('') : title
}

const clipCharacters = (text: string, limit: number): string => {
  const characters = [...text]
  return characters.length > limit ? characters.slice(0, limit).join('') : text
}

/** 标题请求的 user 消息；提问和回答各自截断，不包含思考块或工具输出。 */
export const buildTitleUserPrompt = (question: string, answer: string): string => {
  const questionText = clipCharacters(question.trim(), TITLE_QUESTION_LIMIT) || '（没有文字）'
  const answerText = clipCharacters(stripCitations(answer).trim(), TITLE_ANSWER_LIMIT)
  return [
    `用户的第一条提问（最多 ${TITLE_QUESTION_LIMIT} 字）：`,
    questionText,
    '',
    `第一轮回答（最多 ${TITLE_ANSWER_LIMIT} 字）：`,
    answerText,
    '',
    '只输出标题。',
  ].join('\n')
}

/** 模型支持的最低推理档；只有 off 的模型返回 undefined，请求里就不传 reasoning。 */
export const lowestThinkingLevel = (model: Model<Api>): ThinkingLevel | undefined => {
  const level = getSupportedThinkingLevels(model).find((item) => item !== 'off')
  return level as ThinkingLevel | undefined
}

export type TitleInput = {
  question: string
  answer: string
}

export type TitleGenerator = (input: TitleInput, signal: AbortSignal) => Promise<string | null>

export type TitleRuntime = {
  /** 配置里写的模型名（实际找到的模型） */
  modelName: string
  generate: TitleGenerator
}

export type CompleteSimple = (
  model: Model<Api>,
  context: Context,
  options: SimpleStreamOptions
) => Promise<AssistantMessage>

export type TitleRuntimeOptions = {
  /** 标题失败时的日志；传进来的文字已经抹掉密钥 */
  log?: (message: string) => void
  /** 测试里可以改短，默认 10 秒 */
  timeoutMs?: number
  /** 测试里可以换成假实现 */
  complete?: CompleteSimple
}

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** 按模型名在全部供应商里找；和 memory.model 的约定一致，取第一个匹配。 */
export const findTitleModel = (registry: ModelRegistry, name: string): Model<Api> | undefined => {
  for (const provider of registry.providers) {
    for (const model of provider.models) {
      if (model.name === name) {
        return model
      }
    }
  }
  return undefined
}

/** 一次正式标题生成；任何失败都返回 null，交给调用方保留临时标题。 */
export const generateTitleWithModel = async (
  model: Model<Api>,
  apiKeys: readonly string[],
  complete: CompleteSimple,
  input: TitleInput,
  signal: AbortSignal,
  options: Pick<TitleRuntimeOptions, 'log' | 'timeoutMs'> = {}
): Promise<string | null> => {
  if (signal.aborted) {
    return null
  }
  const log = options.log ?? (() => undefined)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TITLE_TIMEOUT_MS
  const controller = new AbortController()
  let timedOut = false
  const forwardAbort = (): void => controller.abort()
  signal.addEventListener('abort', forwardAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  timer.unref()

  try {
    const reasoning = lowestThinkingLevel(model)
    const message = await complete(
      model,
      {
        systemPrompt: TITLE_SYSTEM_PROMPT,
        messages: [
          {
            role: 'user',
            content: buildTitleUserPrompt(input.question, input.answer),
            timestamp: Date.now(),
          },
        ],
      },
      {
        maxRetries: 0,
        maxTokens: TITLE_MAX_TOKENS,
        signal: controller.signal,
        ...(reasoning === undefined ? {} : { reasoning }),
      }
    )
    if (message.stopReason === 'error' || message.stopReason === 'aborted') {
      if (!signal.aborted) {
        const detail = sanitizeMessage(message.errorMessage, apiKeys)
        log(
          timedOut
            ? `标题生成超时（${timeoutMs}ms）`
            : `标题生成失败：${detail || message.stopReason}`
        )
      }
      return null
    }
    const text = message.content.map((block) => (block.type === 'text' ? block.text : '')).join('')
    const title = cleanGeneratedTitle(text)
    if (title === null && !signal.aborted) {
      log('标题生成失败：模型返回了空标题')
    }
    return title
  } catch (error) {
    if (!signal.aborted) {
      const detail = sanitizeMessage(reasonOf(error), apiKeys)
      log(timedOut ? `标题生成超时（${timeoutMs}ms）` : `标题生成失败：${detail || '未知错误'}`)
    }
    return null
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', forwardAbort)
  }
}

/**
 * 按配置建标题运行时。没有 title 配置、或者模型名不在 providers 里时返回 null，
 * 只记一行日志，保留临时标题。
 */
export const createTitleRuntime = (
  config: Config,
  registry: ModelRegistry,
  options: TitleRuntimeOptions = {}
): TitleRuntime | null => {
  const section: TitleConfig | null | undefined = config.title
  if (section === undefined || section === null) {
    return null
  }
  const model = findTitleModel(registry, section.model)
  if (model === undefined) {
    options.log?.(`没有找到标题模型 ${section.model}，自动标题不会运行`)
    return null
  }
  const complete: CompleteSimple =
    options.complete ??
    ((requestModel, context, streamOptions) =>
      registry.models.completeSimple(requestModel, context, streamOptions))
  return {
    modelName: model.name,
    generate: (input, signal) =>
      generateTitleWithModel(model, registry.apiKeys, complete, input, signal, options),
  }
}
