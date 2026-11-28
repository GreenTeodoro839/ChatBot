import type { Api, AssistantMessage, Context, Message, Model, Usage } from '@earendil-works/pi-ai'
import type { ChatQuestion, ChatTurn, ReplayItem } from '../../../shared/protocol.ts'
import { isRecord } from '../values.ts'

/** 把前端的 history 和本次提问转换成 pi-ai 的 Context。 */

const emptyUsage = (): Usage => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
})

/** 联网工具打开时追加的系统提示词。 */
export const WEB_TOOLS_PROMPT = [
  '你可以调用 web_search 搜索互联网，用 web_fetch 读取网页正文。',
  '需要最新信息或不确定的事实时，先搜索再回答。',
  // 编号每轮从 1 重新开始，前一轮的引用在这一轮的界面上没有对应的来源
  '回答里用 [citation:N] 标注引用，N 是本轮工具结果里给出的编号；这一轮没有调用工具时不要标注引用。',
].join('\n')

/**
 * 联网关着时追加的系统提示词。不写明的话，DeepSeek 的模型会按自己内置的搜索习惯行事：
 * 在正文里假装搜索并编造结果，或者把内部的搜索标记、安全检查块原样写出来。
 */
export const WEB_TOOLS_OFF_PROMPT =
  '用户没有开启联网搜索，你不能搜索或读取网页。需要最新信息时，直接说明自己无法联网，不要假装搜索，也不要编造搜索结果。'

/**
 * 联网关着、而这个对话之前搜过时用这一段。不多说一句的话，模型会以为之前那些回答
 * 也是它凭记忆编的，反过来叫用户别信上一轮的真实搜索结果。
 */
export const WEB_TOOLS_OFF_AFTER_SEARCH_PROMPT =
  '用户没有开启联网搜索，你不能搜索或读取网页。需要最新信息时，直接说明自己无法联网，请用户打开联网搜索；不要假装搜索或声称刚搜索过，也不要编造搜索结果。之前的回答来自当时开启的联网搜索，可以引用其中的内容，但要说明这次没有新的搜索。'

/** 从简：一句身份（模型名和提供方），加一句联网开或关的说明，再加上前端算好的 reminder。 */
export const buildSystemPrompt = (
  model: string,
  provider: string,
  reminder: string,
  webTools?: boolean,
  searchedBefore = false
): string => {
  const identity = `你是 ${model}，由 ${provider} 提供，是一个乐于助人的 AI 助手。`
  const lines = [identity]
  if (webTools === true) {
    lines.push(WEB_TOOLS_PROMPT)
  } else if (webTools === false) {
    lines.push(searchedBefore ? WEB_TOOLS_OFF_AFTER_SEARCH_PROMPT : WEB_TOOLS_OFF_PROMPT)
  }
  const extra = reminder.trim()
  if (extra) {
    lines.push(extra)
  }
  return lines.join('\n')
}

/** replay 里有没有工具调用或工具结果。 */
export const replayHasTools = (replay: ReplayItem[]): boolean =>
  replay.some((item) => {
    if (item.role === 'toolResult') {
      return true
    }
    if (item.role !== 'assistant' || !Array.isArray(item.content)) {
      return false
    }
    return (item.content as unknown[]).some((block) => isRecord(block) && block.type === 'toolCall')
  })

export type ContextInput = {
  history: ChatTurn[]
  question: ChatQuestion
  model: Model<Api>
  /** 提供方在配置里的名字，缺省时用它的 id */
  providerName?: string
  reminder: string
  /**
   * 这一轮的联网开关。打开时系统提示词里加工具说明；
   * 关着时写明不能联网，用过工具的历史轮次只用正文重建。
   */
  web?: boolean
  now?: () => number
}

export const buildContext = (input: ContextInput): Context => {
  const now = input.now ?? Date.now
  const messages: Message[] = []
  /** 这个对话之前有没有用过工具 */
  let usedToolsBefore = false
  for (const turn of input.history) {
    const assistant = turn.assistant
    const text = turn.user.text
    if (assistant === null && text.trim() === '') {
      continue
    }
    messages.push({ role: 'user', content: text, timestamp: now() })
    if (assistant === null) {
      continue
    }
    // 联网关着时不回放工具块。模型看到工具调用的样例、请求里却没有声明工具，
    // 就会照着格式把调用写成正文。原版 chat-demo 也不回传历史里的搜索工具块。
    const replay = assistant.replay
    const usedTools = replay !== null && replayHasTools(replay)
    usedToolsBefore ||= usedTools
    if (replay !== null && (input.web !== false || !usedTools)) {
      for (const item of replay) {
        messages.push(item as unknown as Message)
      }
    } else if (assistant.text !== '') {
      const rebuilt: AssistantMessage = {
        role: 'assistant',
        content: [{ type: 'text', text: assistant.text }],
        api: input.model.api,
        provider: input.model.provider,
        model: input.model.id,
        usage: emptyUsage(),
        stopReason: 'stop',
        timestamp: now(),
      }
      messages.push(rebuilt)
    }
  }
  messages.push({ role: 'user', content: input.question.text, timestamp: now() })
  return {
    systemPrompt: buildSystemPrompt(
      input.model.name,
      input.providerName ?? input.model.provider,
      input.reminder,
      input.web,
      usedToolsBefore
    ),
    messages,
  }
}
