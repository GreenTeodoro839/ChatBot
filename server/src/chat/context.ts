import type { Api, AssistantMessage, Context, Message, Model, Usage } from '@earendil-works/pi-ai'
import type { ChatQuestion, ChatTurn } from '../../../shared/protocol.ts'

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

/** 从简：一句身份（模型名和提供方），联网时加工具说明，再加上前端算好的 reminder。 */
export const buildSystemPrompt = (
  model: string,
  provider: string,
  reminder: string,
  webTools = false
): string => {
  const identity = `你是 ${model}，由 ${provider} 提供，是一个乐于助人的 AI 助手。`
  const lines = [identity]
  if (webTools) {
    lines.push(WEB_TOOLS_PROMPT)
  }
  const extra = reminder.trim()
  if (extra) {
    lines.push(extra)
  }
  return lines.join('\n')
}

export type ContextInput = {
  history: ChatTurn[]
  question: ChatQuestion
  model: Model<Api>
  /** 提供方在配置里的名字，缺省时用它的 id */
  providerName?: string
  reminder: string
  /** 这一轮打开联网工具时，系统提示词里加工具说明 */
  web?: boolean
  now?: () => number
}

export const buildContext = (input: ContextInput): Context => {
  const now = input.now ?? Date.now
  const messages: Message[] = []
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
    if (assistant.replay !== null) {
      for (const item of assistant.replay) {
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
      input.web ?? false
    ),
    messages,
  }
}
