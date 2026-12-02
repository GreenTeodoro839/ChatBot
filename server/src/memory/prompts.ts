import type { MemoryEntry } from '../../../shared/protocol.ts'
import type { SessionSlice } from './extractor.ts'
import { monthOf } from './time.ts'
import type { Digest } from './types.ts'

/**
 * 自动记忆的提示词模板，逐字取自 doc/plan/26-memory-prompts.md。
 * 这些文字经过实测，改动前先看那份文档里的设计要点。
 */

export const SHARED_PROFILE_RULES = `### 画像格式（严格遵守）
画像只包含且仅包含以下三个二级标题：
## 长期稳定事实与背景
## 近期在做与关注
## 沟通与回答偏好

### 核心原则
1. **篇幅上限**：整份画像控制在 **600 字以内**（不设下限，信息少就写短，绝不凑字数），无论滚动多少个月都不能膨胀。
2. **宁缺毋滥（严禁噪音与琐碎细节污染）**：
   - 一次性查询（做菜、科普、翻译、润色、算法题、电影/音乐推荐、常识问答等）**绝不写入**。
   - 用户明确表示“帮朋友/家人/同事/室友问”的事项**绝不写入**，绝不能把别人的情况当成用户本人。
   - 过于细碎的参数或数字（硬件引脚编号、频率、具体硬盘型号、具体房租金额等）**不写入**画像——这些细节由历史检索工具按需查阅。
3. **长期稳定事实与状态覆盖**：
   - 长期生活常量（宠物名称与禁忌、饮食禁忌/过敏、当前所在城市、职业与核心技术栈、主力设备分工）一旦明确就应稳妥保留。
   - **时间锚定**：涉及随时间变化的身份或节点（年级、毕业时间、入职时间等），优先写成**绝对时间锚点**（如 \`2025 级本科\`、\`2026-03 入职\`、\`预计 2027 年毕业\`），避免写“大一/今年/明年”这类会过期的相对表述；无法推算绝对时间时标注观测年月（如 \`（2025-12）\`）。**绝不凭常识臆测未在对话中确认的进展**（如假设考试已通过、项目已上线）。
   - 若发生重大人生/工作/居住地/设备变更，**必须用新状态覆盖旧状态**，彻底清除已过时的旧城市或旧工作描述，不留僵尸信息。
4. **近期项目时间衰减**：
   - 「近期在做与关注」**最多保留 4 条**，每条标注最近活跃年月（如 \`2026-11\`），按活跃度排序。
   - 已弃坑/烂尾、或已完工进入无需打理状态的旧项目，及时降权或移出，把空间留给当前主线。
5. **跨对话印证与偏好演进**：
   - 仅记录多次体现或明确表达的沟通偏好；每条偏好在末尾用括号标注最近印证年月（如 \`（2026-11）\`）。
   - 若偏好发生分层（例如日常排障要极简，架构选型要讲透利弊），准确更新体现；超过 6 个月未再触发的阶段性偏好（如求职面试要求）应移出。`

export const DISTILL_SYSTEM_PROMPT = `你是一个分层长期用户画像蒸馏器。
你的任务是结合「现有用户画像」与「本批次新增对话切片」，同时输出两份内容：
1. 更新后的 Markdown 用户画像（放在 <profile>...</profile> 标签内）；
2. 本批次对应的极简月度摘要账本（放在 <digest>...</digest> 标签内）。

${SHARED_PROFILE_RULES}

### 月度摘要账本（<digest>）规则
- 严格控制在 **180 字以内**（单段或极简短句，以 \`[YYYY-MM]\` 开头；若已有当月旧摘要，则合并精炼为一条不超过 180 字的当月摘要）。
- 记录内容：
  1. 本月发生的明确生活/工作/设备/城市变化、新确认的长期个人常量；
  2. 本月项目的启动、完成、稳定或弃坑状态变更；
  3. **弱信号捕捉**：哪怕本月只出现过 1 次、暂不足以写入长期画像，但可能是长期学习计划/考试备考/持续习惯/偏好演进的弱信号（标注“弱信号：...”），留待季度重锚定时跨月印证；
  4. **严格排除**：一次性常识/做菜/翻译/推荐噪音，以及明确“帮别人问”的事项，**绝不写入** digest。

请严格按以下 XML 标签格式输出，不要输出任何额外文字或代码块包裹：
<profile>
（Markdown 用户画像）
</profile>
<digest>
（≤ 180 字的月度摘要账本）
</digest>`

export const REANCHOR_SYSTEM_PROMPT = `你是一个长期用户画像重锚定专家。
你需要对照「当前滚动画像」与「历史全部月度摘要账本（Monthly Digests）」，对用户画像做一次全局校准与重锚定，修复长期滚动必然产生的三类退化：
1. **捕获跨月慢热信号**：检查历史各月 digest 中分散出现的弱信号（例如隔几个月反复出现的同一备考、学习计划或习惯），若跨月累计出现 ≥ 2 次，将其提升写入画像并准确体现其持续时间，不要只写最近一次的月份。
2. **防止传话筒漂移与早期常量遗忘**：核对早期 digest 中的长期个人常量（宠物及禁忌、饮食禁忌/过敏、最新城市/职业/设备分工、沟通偏好演进），若在多轮滚动中丢失或表述变形，立即恢复。
3. **清理僵尸事实与过期项**：对照最新月份 digest，彻底清除已过时的旧城市、旧工作、已弃坑或长期吃灰的旧项目，以及超过 6 个月未再触发的阶段性偏好（如求职面试要求）。

${SHARED_PROFILE_RULES}

请直接输出重锚定校准后的 Markdown 用户画像（≤ 600 字，不要代码块或额外解释）：`

/**
 * 专门用于超长画像的纯精简提示词：不喂历史 digest 账本，严禁补充新事实，
 * 避免像重锚定那样一边补细节一边要求压缩导致字数反复压不下去。
 */
export const COMPRESS_SYSTEM_PROMPT = `你是一个用户画像精简器。
你的唯一任务是把一份超出篇幅上限的 Markdown 用户画像压缩到 **550 字以内（严格不超过 600 字）**。

### 严格要求
1. **只删改、绝不新增**：严禁补充原文里没有的新信息或细节。
2. **保留结构**：严格保留以下三个二级标题：
## 长期稳定事实与背景
## 近期在做与关注
## 沟通与回答偏好
3. **压缩手法**：合并重复或相近条目，删去琐碎细节与次要修饰语，用紧凑短句保留核心事实及时间锚点、当前主力设备、核心技术栈、近期主线（最多 4 条，保留年月）和关键沟通偏好（保留年月）。
4. **字数硬目标**：输出总字数必须 **≤ 550 字**（绝不超过 600 字）。

请直接输出压缩后的 Markdown 用户画像，不要代码块或任何额外解释：`

/** 一条切片按 26-memory-prompts.md 的模板排版。 */
export const formatSlice = (slice: SessionSlice): string => {
  const lines = [
    `### [${slice.date}] ${slice.title} (${slice.sessionId})${
      slice.isResumed ? ' [续聊旧会话]' : ''
    }`,
  ]
  if (slice.bridgeLine !== null && slice.bridgeLine !== '') {
    lines.push(`- 续聊前语境：${slice.bridgeLine}`)
  }
  lines.push('- 用户发言：')
  if (slice.userMessages.length === 0) {
    lines.push('  - （无）')
  } else {
    slice.userMessages.forEach((message, index) => {
      lines.push(`  - U${index + 1}: ${message}`)
    })
  }
  lines.push(`- 助手结论摘要：${slice.assistantSummary !== '' ? slice.assistantSummary : '（无）'}`)
  return lines.join('\n')
}

export type DistillPromptInput = {
  date: string
  currentProfile: string
  currentMonthDigest: string | null
  slices: readonly SessionSlice[]
}

/** 滚动蒸馏的 user prompt。 */
export const buildDistillUserPrompt = (input: DistillPromptInput): string => {
  const profile = input.currentProfile.trim()
  const monthDigest = input.currentMonthDigest?.trim() ?? ''
  return [
    `当前日期：${input.date}。`,
    '',
    '## 现有用户画像',
    profile === '' ? '（空，尚无画像）' : profile,
    '',
    '## 当月已有摘要（如有）',
    monthDigest === '' ? '（无）' : monthDigest,
    '',
    `## 本批次新增对话切片（共 ${input.slices.length} 条）`,
    input.slices.map(formatSlice).join('\n\n'),
    '',
    '请输出更新后的 <profile> 与 <digest>：',
  ].join('\n')
}

export type ReanchorPromptInput = {
  date: string
  currentProfile: string
  digests: readonly Digest[]
}

/** 季度重锚定的 user prompt。 */
export const buildReanchorUserPrompt = (input: ReanchorPromptInput): string => {
  const profile = input.currentProfile.trim()
  const digests =
    input.digests.length === 0
      ? '（无）'
      : input.digests.map((digest) => `- ${digest.text}`).join('\n')
  return [
    `当前日期：${input.date}。`,
    '',
    '## 当前画像',
    profile === '' ? '（空，尚无画像）' : profile,
    '',
    '## 历史全部月度摘要账本',
    digests,
    '',
    '请直接输出校准后的 Markdown 用户画像：',
  ].join('\n')
}

export type CompressPromptInput = {
  profile: string
  currentChars: number
}

/** 超长画像纯精简的 user prompt，明确告知当前字数。 */
export const buildCompressUserPrompt = (input: CompressPromptInput): string =>
  [
    `当前画像共 ${input.currentChars} 字，已超过 600 字上限。`,
    '请在不丢核心事实、不新增内容、不改变三个二级标题的前提下，将其压缩到 550 字以内（严格不超过 600 字）：',
    '',
    input.profile.trim(),
  ].join('\n')

/** 系统提示词里「关于用户」这一节的开场白，逐字取自 26-memory-prompts.md。 */
export const MEMORY_SECTION_NOTE =
  '（以下信息仅作自然背景参考。除非与当前问题直接相关，否则不要主动提及你知道这些信息，也不要刻意说出“根据我的记忆”。）'

export type MemoryInjection = {
  /** 总开关关着时整节省略，返回空串。 */
  enabled: boolean
  /** M5 手动设定 */
  entries: readonly MemoryEntry[]
  /** 动态画像 */
  profile: string
  /** 客户端时区，缺省或非法时按 UTC 标日期 */
  timeZone?: string
}

const memoryDateFormatter = (timeZone?: string): Intl.DateTimeFormat => {
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }
  if (timeZone !== undefined && timeZone !== '') {
    try {
      return new Intl.DateTimeFormat('en-US', { ...options, timeZone })
    } catch {
      // 时区不合法时退回 UTC
    }
  }
  return new Intl.DateTimeFormat('en-US', { ...options, timeZone: 'UTC' })
}

const formatWith = (formatter: Intl.DateTimeFormat, at: number): string => {
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) {
    return ''
  }
  const parts = formatter.formatToParts(date)
  const value = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? ''
  return `${value('year')}-${value('month')}-${value('day')}`
}

/** 时间戳在指定时区里的 YYYY-MM-DD，复用 context.ts 的算法。 */
export const formatMemoryDate = (at: number, timeZone?: string): string =>
  formatWith(memoryDateFormatter(timeZone), at)

/** 一条手动设定占一行，正文里的换行换成空格。 */
const manualLine = (formatter: Intl.DateTimeFormat, entry: MemoryEntry): string => {
  const oneLine = entry.text.replace(/[^\S ]+/g, ' ').trim()
  return `- ${formatWith(formatter, entry.updatedAt)} ${oneLine}`
}

/**
 * 构造系统提示词里的「关于用户」一节。
 * enabled 为 false，或者手动设定和画像都为空时返回空串，调用方据此省略整节，
 * 系统提示词和没有记忆功能时逐字节相同。
 */
export const buildMemorySection = (input: MemoryInjection): string => {
  if (!input.enabled) {
    return ''
  }
  const profile = input.profile.trim()
  const formatter = memoryDateFormatter(input.timeZone)
  const manual = input.entries
    .filter((entry) => entry.text.trim() !== '')
    .map((entry) => manualLine(formatter, entry))
  if (manual.length === 0 && profile === '') {
    return ''
  }
  const lines = ['关于用户：', MEMORY_SECTION_NOTE]
  if (manual.length > 0) {
    lines.push('', '### 用户手动设定（最高优先级，严格遵守）', ...manual)
  }
  if (profile !== '') {
    lines.push('', '### 从历史对话整理的背景画像', profile)
  }
  return lines.join('\n')
}

/** 当前月份在 digest 账本里的那条摘要。 */
export const currentMonthDigestText = (digests: readonly Digest[], at: number): string | null =>
  digests.find((digest) => digest.month === monthOf(at))?.text ?? null
