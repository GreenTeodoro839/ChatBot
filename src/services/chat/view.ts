import { translate } from '../../i18n/index.js'
import { isWebUrl } from '../../utils/url.js'
import type { JsonValue, SearchSource } from '../../../shared/protocol.js'
import type {
  ServerToolKind,
  TextCitation,
  WebFetchToolResultBlock,
  WebSearchResult,
  WebSearchToolResultBlock,
} from '../api/types.js'
import { stripCitations, stripPartialCitation } from '../../../shared/reply.js'
import type { AssistantMessage, ThinkingPart, ToolPart } from '../../../shared/session.js'

/**
 * 由回复的内容块推导界面需要的结构：思考与工具步骤的时间线、带引用角标的正文、可引用的来源列表。
 * 只做纯计算，不改动内容块（内容块要原样回传）。
 */

export type Source = {
  url: string
  title: string
  /** 优先使用服务端站点名，没有时使用域名（去掉 www.） */
  siteName: string
  /** 搜索结果为 RFC 3339，阅读链接为爬虫提取的原始日期 */
  publishedAt: string | null
  /** 明文摘要与站点图标；缺少元数据时为 null */
  snippet: string | null
  siteIcon: string | null
  /** 引用角标与搜索结果列表上的编号，从 1 开始 */
  index: number
}

export type ToolStatus = 'wip' | 'done' | 'failed'

export const isDeepSearchKind = (kind: ServerToolKind) =>
  kind === 'deep_search' || kind === 'deep_image_search'

export const isImageSearchKind = (kind: ServerToolKind) =>
  kind === 'image_search' || kind === 'deep_image_search'

export type SearchStep = {
  type: 'search'
  /** 该步骤首次调用的 ID，空查询的图搜也有稳定标识 */
  key: string
  kind: ServerToolKind
  queries: string[]
  results: Source[]
  status: ToolStatus
}

export type PageItem = {
  id: string
  url?: string
  title: string
  status: ToolStatus
}

export type OpenStep = { type: 'open'; pages: PageItem[] }

export type FindStep = {
  type: 'find'
  patterns: { id: string; pattern: string; status: ToolStatus }[]
}

export type ReadLinkStep = { type: 'read_link'; links: PageItem[] }

export type ThinkingStep = { type: 'thinking'; key: string; blocks: ThinkingPart[] }

/** 工具调用前输出的说明文字 */
export type PreambleStep = { type: 'text'; key: string; markdown: string }

/** 命令步骤：bash 的调用参数、结束状态和（保存下来的）流式输出 */
export type CommandStep = {
  type: 'command'
  key: string
  /** 完整命令；界面把换行压成空格显示在一行，展开后按原文显示 */
  command: string
  status: 'wip' | 'done' | 'failed' | 'timeout' | 'stopped'
  exitCode: number | null
  durationMs: number | null
  output: string
}

/** 沙箱里的文件与建沙箱步骤；回复被停止时用 stopped 而不是失败。 */
export type SandboxStepStatus = ToolStatus | 'stopped'

/** 文件步骤：list_dir、read_file、write_file */
export type FileStep = {
  type: 'file'
  key: string
  tool: 'list_dir' | 'read_file' | 'write_file'
  path: string
  status: SandboxStepStatus
}

/** 创建沙箱：只显示一句短说明 */
export type SandboxStep = { type: 'sandbox'; key: string; status: SandboxStepStatus }

export type Step =
  | SearchStep
  | OpenStep
  | FindStep
  | ReadLinkStep
  | ThinkingStep
  | PreambleStep
  | CommandStep
  | FileStep
  | SandboxStep

export type ReplyView = {
  steps: Step[]
  /** 最后一个思考或工具块之后的正文；markdown 里在引用处插入了 [citation:N] */
  answer: { markdown: string; text: string } | null
  /** 正文引用可指向的全部来源，按编号排列 */
  sources: Source[]
  /** 搜索到的网页（去重），用于底部汇总与搜索结果列表 */
  searchResults: Source[]
}

export const getSiteName = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

const getStatus = (
  result: WebSearchToolResultBlock | WebFetchToolResultBlock | undefined,
  streaming: boolean
): ToolStatus => {
  if (!result) {
    return streaming ? 'wip' : 'failed'
  }
  if (result.type === 'web_search_tool_result') {
    return result.content.some((item) => item.type === 'web_search_tool_result_error')
      ? 'failed'
      : 'done'
  }
  return result.content.type === 'web_fetch_result' ? 'done' : 'failed'
}

const mergeStatus = (statuses: ToolStatus[]): ToolStatus =>
  statuses.includes('wip') ? 'wip' : statuses.every((s) => s === 'failed') ? 'failed' : 'done'

/** 新的工具块只有进行中、成功和失败三种展示状态；出错和超时都按失败展示。 */
const getToolStatus = (tool: ToolPart): ToolStatus =>
  tool.status === 'running' ? 'wip' : tool.status === 'done' ? 'done' : 'failed'

/** 命令保留超时状态，界面据此显示「已超时」而不是普通失败。 */
const getCommandStatus = (tool: ToolPart, stoppedReply: boolean): CommandStep['status'] => {
  if (stoppedReply && tool.status === 'error' && tool.exitCode === null) {
    return 'stopped'
  }
  return tool.status === 'running'
    ? 'wip'
    : tool.status === 'timeout'
      ? 'timeout'
      : tool.status === 'done'
        ? 'done'
        : 'failed'
}

/** 回复被停止时，没收到结果的沙箱文件步骤显示为中立状态，而不是失败。 */
const getSandboxStepStatus = (tool: ToolPart, stoppedReply: boolean): SandboxStepStatus =>
  stoppedReply && tool.status === 'error' ? 'stopped' : getToolStatus(tool)

/** 工具调用参数的字段，不是字符串时按没有处理。 */
const getInputText = (input: JsonValue, key: string): string | null => {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return null
  }
  const value = input[key]
  return typeof value === 'string' ? value : null
}

/** 搜索结果与旧的服务端搜索结果共用同一套编号：同一 URL 只编号一次。 */
const addSearchSource = (registry: SourceRegistry, source: SearchSource) =>
  registry.add(source.url, source.title, source.publishedAt, {
    snippet: source.snippet,
    site_icon: source.siteIcon,
    site_name: source.siteName,
  })

/**
 * 成功读取的网页以 tool_end 的 pages[0] 为准：它的网址已经去掉 #片段，可以直接登记和链接。
 * 失败或还没结束时没有 pages，只能拿调用参数里的网址做展示。
 */
const getFetchedPage = (tool: ToolPart) =>
  tool.status === 'done' && tool.pages?.length ? tool.pages[0] : null

/** 来源登记：同一 URL 只编号一次，编号按首次出现的顺序 */
class SourceRegistry {
  readonly list: Source[] = []
  private byUrl = new Map<string, Source>()

  add(
    url: string,
    title: string | null,
    publishedAt: string | null,
    metadata?: Pick<WebSearchResult, 'snippet' | 'site_icon' | 'site_name'>
  ): Source | null {
    if (!isWebUrl(url)) {
      return null
    }
    const siteName = metadata?.site_name?.trim() || getSiteName(url)
    const snippet = metadata?.snippet?.trim() || null
    const siteIcon = metadata?.site_icon?.trim() || null
    const existing = this.byUrl.get(url)
    if (existing) {
      // 同一网页可能先被打开，或先返回不完整元数据；后续结果补齐，不覆盖已有正文信息。
      if (existing.title === url && title) {
        existing.title = title
      }
      if (existing.siteName === getSiteName(url)) {
        existing.siteName = siteName
      }
      existing.publishedAt ||= publishedAt
      existing.snippet ||= snippet
      existing.siteIcon ||= siteIcon
      return existing
    }
    const source: Source = {
      url,
      title: title || url,
      siteName,
      publishedAt,
      snippet,
      siteIcon,
      index: this.list.length + 1,
    }
    this.list.push(source)
    this.byUrl.set(url, source)
    return source
  }
}

/**
 * 文本块拼成一份 markdown：服务端在挂过引用的块之后另起新块，引用位置即块尾。
 * 引用之后的空白（含换行）仍留在被引用的块里，所以 [citation:N] 插在块尾空白之前。
 * 模型自己写在正文里的引用标记保留在 markdown 里交给渲染器换成角标；
 * 复制的纯文本去掉标记，流式时末尾的半截标记也不会闪成正文。
 */
const joinTextBlocks = (
  blocks: { text: string; citations?: TextCitation[] }[],
  registry: SourceRegistry,
  streaming: boolean
) => {
  let markdown = ''
  let text = ''
  for (const block of blocks) {
    text += block.text
    const indexes = new Set<number>()
    for (const citation of block.citations ?? []) {
      const source = registry.add(citation.url, citation.title, null)
      if (source) {
        indexes.add(source.index)
      }
    }
    const body = indexes.size > 0 ? block.text.trimEnd() : block.text
    markdown += body
    for (const index of indexes) {
      markdown += `[citation:${index}]`
    }
    markdown += block.text.slice(body.length)
  }
  const plain = stripCitations(text)
  return {
    markdown: streaming ? stripPartialCitation(markdown) : markdown,
    text: streaming ? stripPartialCitation(plain) : plain,
  }
}

export const buildReplyView = (reply: AssistantMessage, streaming: boolean): ReplyView => {
  const stoppedReply = reply.status === 'stopped'
  const results = new Map<string, WebSearchToolResultBlock | WebFetchToolResultBlock>()
  for (const block of reply.blocks) {
    if (block.type === 'web_search_tool_result' || block.type === 'web_fetch_tool_result') {
      results.set(block.tool_use_id, block)
    }
  }

  const registry = new SourceRegistry()
  const searchResults: Source[] = []
  const steps: Step[] = []
  const mergedSearch = new Map<ServerToolKind, SearchStep>()
  let mergedThinking: ThinkingStep | null = null
  let pendingText: { index: number; text: string; citations?: TextCitation[] }[] = []

  // 来源编号按搜索结果、打开的网页在回复中出现的顺序，与正文引用无关。
  // 新工具块与后端编号规则一致：搜索成功时按结果数组顺序登记，读网页成功时登记
  // pages[0].url（去掉片段的请求网址）；失败和还没结束的不登记，同一网址只编号一次。
  for (const block of reply.blocks) {
    if (block.type === 'server_tool_use') {
      const result = results.get(block.id)
      if (result?.type === 'web_search_tool_result') {
        for (const item of result.content) {
          if (item.type === 'web_search_result') {
            const source = registry.add(item.url, item.title, item.page_age, item)
            if (source && !searchResults.includes(source)) {
              searchResults.push(source)
            }
          }
        }
      } else if (
        result?.type === 'web_fetch_tool_result' &&
        result.content.type === 'web_fetch_result' &&
        block.kind === 'deep_search'
      ) {
        registry.add(result.content.url, result.content.content.title, result.content.published_at)
      }
      continue
    }
    if (block.type !== 'tool' || block.status !== 'done') {
      continue
    }
    if (block.tool === 'web_search') {
      for (const item of block.sources ?? []) {
        const source = addSearchSource(registry, item)
        if (source && !searchResults.includes(source)) {
          searchResults.push(source)
        }
      }
    } else if (block.tool === 'web_fetch') {
      const page = getFetchedPage(block)
      if (page?.url) {
        registry.add(page.url, page.title || page.url, null)
      }
    }
  }

  const flushPreamble = () => {
    if (pendingText.length === 0) {
      return
    }
    const { markdown } = joinTextBlocks(pendingText, registry, streaming)
    if (markdown.trim()) {
      steps.push({ type: 'text', key: `text-${pendingText[0].index}`, markdown })
    }
    pendingText = []
  }

  reply.blocks.forEach((block, index) => {
    // 模板统一由 describeReply 展示，不能混入模型正文或工具步骤前的说明文字。
    if (block.type === 'text' && block.isTemplate) {
      return
    }
    if (block.type !== 'thinking') {
      mergedThinking = null
    }
    if (block.type === 'text') {
      pendingText.push({ index, text: block.text, citations: block.citations })
      return
    }
    if (block.type === 'thinking') {
      // 相邻思考块沿用同一个圆点和 Markdown；原始块与签名不变。
      if (mergedThinking) {
        mergedThinking.blocks.push(block)
      } else if (block.thinking) {
        flushPreamble()
        mergedThinking = { type: 'thinking', key: `thinking-${index}`, blocks: [block] }
        steps.push(mergedThinking)
      }
      return
    }
    if (block.type === 'tool') {
      if (block.tool === 'bash') {
        flushPreamble()
        steps.push({
          type: 'command',
          key: block.toolCallId,
          command: getInputText(block.input, 'command') ?? '',
          status: getCommandStatus(block, stoppedReply),
          exitCode: block.exitCode,
          durationMs: block.durationMs,
          output: block.output,
        })
        return
      }
      if (block.tool === 'list_dir' || block.tool === 'read_file' || block.tool === 'write_file') {
        flushPreamble()
        steps.push({
          type: 'file',
          key: block.toolCallId,
          tool: block.tool,
          path: getInputText(block.input, 'path') ?? (block.tool === 'list_dir' ? '.' : ''),
          status: getSandboxStepStatus(block, stoppedReply),
        })
        return
      }
      if (block.tool === 'create_sandbox') {
        flushPreamble()
        steps.push({
          type: 'sandbox',
          key: block.toolCallId,
          status: getSandboxStepStatus(block, stoppedReply),
        })
        return
      }
      // 联网工具映射到搜索和浏览步骤。
      if (block.tool !== 'web_search' && block.tool !== 'web_fetch') {
        return
      }
      flushPreamble()
      const status = getToolStatus(block)
      const last = steps.at(-1)
      if (block.tool === 'web_search') {
        const query = getInputText(block.input, 'query')?.trim() ?? ''
        const found =
          block.status === 'done'
            ? (block.sources ?? []).flatMap((item) => addSearchSource(registry, item) ?? [])
            : []
        // 各次搜索聚合到第一次出现的位置，显示为普通的「已阅读 N 个网页」。
        const target = mergedSearch.get('search')
        if (target) {
          if (query) {
            target.queries.push(query)
          }
          target.results.push(...found.filter((source) => !target.results.includes(source)))
          target.status = mergeStatus([target.status, status])
        } else {
          const step: SearchStep = {
            type: 'search',
            key: block.toolCallId,
            kind: 'search',
            queries: query ? [query] : [],
            results: found,
            status,
          }
          steps.push(step)
          mergedSearch.set('search', step)
        }
        return
      }
      // 成功了用去掉片段的实际网址，失败或进行中才退回调用参数里的网址。
      const fetched = getFetchedPage(block)
      const url = fetched?.url || getInputText(block.input, 'url') || ''
      const page: PageItem = {
        id: block.toolCallId,
        url: isWebUrl(url) ? url : undefined,
        title: fetched?.title || url,
        status,
      }
      // 相邻的读网页合并成一步「浏览 N 个页面」。
      if (last?.type === 'open') {
        last.pages.push(page)
      } else {
        steps.push({ type: 'open', pages: [page] })
      }
      return
    }
    if (block.type !== 'server_tool_use') {
      return
    }
    const result = results.get(block.id)
    // 只有签名、没有明文 URL 的网页仍用于请求，但没有可展示的链接。
    if (
      block.input.action === 'read_link' &&
      !block.input.url &&
      !(
        result?.type === 'web_fetch_tool_result' &&
        result.content.type === 'web_fetch_result' &&
        result.content.url
      )
    ) {
      return
    }
    flushPreamble()
    const { kind, input } = block
    const status = getStatus(result, streaming)
    const last = steps.at(-1)

    if (input.action === 'search') {
      const { queries } = input
      const found =
        result?.type === 'web_search_tool_result'
          ? result.content.flatMap((item) =>
              item.type === 'web_search_result'
                ? (registry.add(item.url, item.title, item.page_age, item) ?? [])
                : []
            )
          : []
      // 普通搜索按种类聚合到首次出现的位置；边想边搜只合并相邻、同种类的调用。
      const target = isDeepSearchKind(kind)
        ? last?.type === 'search' && last.kind === kind
          ? last
          : null
        : mergedSearch.get(kind)
      if (target) {
        target.queries.push(...queries)
        target.results.push(...found.filter((source) => !target.results.includes(source)))
        target.status = mergeStatus([target.status, status])
      } else {
        const step: SearchStep = {
          type: 'search',
          key: block.id,
          kind,
          queries: [...queries],
          results: found,
          status,
        }
        steps.push(step)
        if (!isDeepSearchKind(kind)) {
          mergedSearch.set(kind, step)
        }
      }
      return
    }

    const fetched = result?.type === 'web_fetch_tool_result' ? result.content : null
    const url = input.url || (fetched?.type === 'web_fetch_result' ? fetched.url : '')
    const page: PageItem = {
      id: block.id,
      url: isWebUrl(url) ? url : undefined,
      title: (fetched?.type === 'web_fetch_result' ? fetched.content.title : null) || input.url,
      status,
    }
    if (input.action === 'read_link') {
      // 阅读链接仅展示进行态；成功、失败或中止后隐藏，原始结果仍保留用于后续请求。
      if (status !== 'wip') {
        return
      }
      if (last?.type === 'read_link') {
        last.links.push(page)
      } else {
        steps.push({ type: 'read_link', links: [page] })
      }
    } else if (input.action === 'open_page') {
      if (last?.type === 'open') {
        last.pages.push(page)
      } else {
        steps.push({ type: 'open', pages: [page] })
      }
    } else {
      const item = { id: block.id, pattern: input.pattern, status }
      if (last?.type === 'find') {
        last.patterns.push(item)
      } else {
        steps.push({ type: 'find', patterns: [item] })
      }
    }
  })

  const answer = pendingText.length > 0 ? joinTextBlocks(pendingText, registry, streaming) : null
  return {
    steps,
    answer: answer && answer.text ? answer : null,
    sources: registry.list,
    searchResults,
  }
}

/** 思考总用时（秒）：各思考块用时之和，至少 1 秒；有块缺少用时时返回 null。 */
export const getTotalThinkingSeconds = (steps: Step[], now: number) => {
  let total = 0
  for (const step of steps) {
    if (step.type === 'thinking') {
      for (const block of step.blocks) {
        if (block.elapsedSeconds !== undefined) {
          total += block.elapsedSeconds * 1000
          continue
        }
        if (block.startedAt === undefined) {
          return null
        }
        total += (block.endedAt ?? now) - block.startedAt
      }
    }
  }
  return Math.max(1, Math.round(total / 1000))
}

/**
 * 常驻的工具步骤：搜索、浏览、查找、命令、文件和创建沙箱。
 * 思考、工具调用前的说明文字不算调用；阅读链接只在进行中出现，算了会让标题忽隐忽现。
 */
export const isToolProcess = (steps: Step[]) =>
  steps.filter(
    (step) =>
      step.type === 'search' ||
      step.type === 'open' ||
      step.type === 'find' ||
      step.type === 'command' ||
      step.type === 'file' ||
      step.type === 'sandbox'
  ).length >= 2

/** 折叠区标题；thinking 为 false 时描述工具过程（正在处理 / 已完成），而不是思考用时。 */
export const getAreaTitle = (
  view: ReplyView,
  streaming: boolean,
  now: number,
  hasResponse = view.answer !== null,
  thinking = true
) => {
  if (hasResponse) {
    if (!thinking) {
      return translate('messageCompleted')
    }
    const count = getTotalThinkingSeconds(view.steps, now)
    if (count === null) {
      return translate('thinkingSwitch')
    }
    return translate(count === 1 ? 'messageThinkDuration' : 'messageThinkDurationPlural', { count })
  }
  if (!streaming) {
    return translate('messageThinkStopped')
  }
  const last = view.steps.at(-1)
  if (last?.type === 'search' && last.status === 'wip') {
    return translate(isImageSearchKind(last.kind) ? 'imageSearching' : 'deepSearchSearching')
  }
  if (
    (last?.type === 'open' && last.pages.some((page) => page.status === 'wip')) ||
    (last?.type === 'find' && last.patterns.some((item) => item.status === 'wip'))
  ) {
    return translate('groupTitleToolOpen')
  }
  if (last?.type === 'read_link' && last.links.some((link) => link.status === 'wip')) {
    return translate('readingLink')
  }
  if (last?.type === 'command' && last.status === 'wip') {
    return translate('commandRunning')
  }
  return translate(thinking ? 'messageThinking' : 'messageWorking')
}
