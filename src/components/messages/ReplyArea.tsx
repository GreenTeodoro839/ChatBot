import { useTranslate } from '../../i18n/index.js'
import clsx from 'clsx'
import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  IconBrowseOutline16,
  IconBrowseWarningOutline16,
  IconChevronDownOutline14,
  IconChevronRightOutline14,
  IconCheckedOutline14,
  IconCloseFill14,
  IconFileOutline16,
  IconLinkOutline16,
  IconRightUpOutline14,
  IconSandboxOutline16,
  IconSearchOutline16,
  IconSearchWarningOutline16,
  IconTerminalOutline16,
  IconThinkOutline16,
} from '../base/icons.js'
import { stripCitationMentions, stripPartialCitation } from '../../../shared/reply.js'
import type { AssistantMessage } from '../../../shared/session.js'
import {
  getAreaTitle,
  isDeepSearchKind,
  isImageSearchKind,
  isToolProcess,
  type CommandStep,
  type FileStep,
  type FindStep,
  type OpenStep,
  type PageItem,
  type ReadLinkStep,
  type ReplyView,
  type SandboxStep,
  type SearchStep,
  type Source,
  type Step,
} from '../../services/chat/view.js'
import { Tooltip } from '../base/Tooltip.js'
import { Markdown } from '../markdown/Markdown.js'
import { SiteThumbnails } from '../search/SiteLogo.js'
import { toggleSearchPanel, useSearchPanel } from '../search/searchPanelState.js'
import styles from './ReplyArea.module.css'
import './thinking.markdown.css'

/** 进行中时每秒刷新，用于思考用时与搜索词轮播 */
const useTicker = (active: boolean, interval: number) => {
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!active) {
      return
    }
    const timer = setInterval(() => setTick((value) => value + 1), interval)
    return () => clearInterval(timer)
  }, [active, interval])
  return tick
}

/**
 * 思考与工具步骤的时间线：
 * 开启深度思考时带可折叠的标题（正在思考 / 正在搜索 / 正在浏览网页 / 已思考（用时 N 秒））；
 * 未开启时，有两个或以上的工具步骤才有标题（正在处理 / 已完成 / 已停止），
 * 否则直接列出步骤（如普通搜索的「已阅读 N 个网页」）。
 * 区域默认展开：生成中的回答一直展开；有正文的回答结束后默认折叠，没有正文就结束的（被停止或出错）保持展开。
 * 点击标题后的选择优先于默认，直到组件卸载。
 */
export const ReplyArea = memo(function ReplyArea({
  sessionId,
  message,
  view,
  streaming,
  hasResponse,
}: {
  /** 正文所属会话：工作区图片从这里取 */
  sessionId: string
  message: AssistantMessage
  view: ReplyView
  streaming: boolean
  hasResponse: boolean
}) {
  useTranslate()
  // 没点过时按状态定：生成中、或没有正文就结束的回答展开，有正文的回答结束后折叠；点过之后以用户的选择为准。
  const [choice, setChoice] = useState<boolean | null>(null)
  const titleActive = streaming && !hasResponse
  useTicker(titleActive, 1000)
  if (view.steps.length === 0 && !(message.thinking && streaming)) {
    return null
  }
  // 未记录请求开关时，按是否有思考内容判断是否开启了深度思考。
  const thinking = message.thinking ?? view.steps.some((step) => step.type === 'thinking')
  const title =
    thinking || isToolProcess(view.steps)
      ? getAreaTitle(view, streaming, Date.now(), hasResponse, thinking)
      : null
  const stopped = !streaming && !hasResponse
  const open = choice ?? (streaming || !hasResponse)
  return (
    <div className={styles.area}>
      {title ? (
        <div className={styles.title} onClick={() => setChoice(!open)}>
          <span className={clsx(styles.titleIcon, stopped && styles.stoppedIcon)}>
            <IconThinkOutline16 />
          </span>
          <span className={clsx(styles.titleText, titleActive && styles.shimmer)}>{title}</span>
          {open ? <IconChevronDownOutline14 /> : <IconChevronRightOutline14 />}
        </div>
      ) : null}
      {open || !title ? (
        <div className={styles.steps}>
          {view.steps.map((step, index) => (
            <StepItem
              key={stepKey(step, index)}
              sessionId={sessionId}
              step={step}
              message={message}
              sources={view.sources}
              streaming={streaming}
              isLast={index === view.steps.length - 1}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
})

const stepKey = (step: Step, index: number) =>
  step.type === 'thinking' ||
  step.type === 'text' ||
  step.type === 'search' ||
  step.type === 'command' ||
  step.type === 'file' ||
  step.type === 'sandbox'
    ? step.key
    : `${step.type}-${index}`

const StepItem = ({
  sessionId,
  step,
  message,
  sources,
  streaming,
  isLast,
}: {
  sessionId: string
  step: Step
  message: AssistantMessage
  sources: Source[]
  streaming: boolean
  isLast: boolean
}) => {
  switch (step.type) {
    case 'thinking': {
      const lastBlock = step.blocks.at(-1)
      const thinking =
        streaming && lastBlock?.startedAt !== undefined && lastBlock.endedAt === undefined
      return (
        <ContentItem isLast={isLast} active={thinking}>
          <Markdown
            content={stripPartialCitation(
              stripCitationMentions(step.blocks.map((block) => block.thinking).join(''))
            )}
            loading={thinking}
            cacheKey={`${message.id}-${step.key}`}
            disableLink
          />
        </ContentItem>
      )
    }
    case 'text':
      return (
        <ContentItem isLast={isLast} active={false}>
          <Markdown
            content={step.markdown}
            loading={streaming && isLast}
            cacheKey={`${message.id}-${step.key}`}
            disableLink={false}
            sources={sources}
            sessionId={sessionId}
          />
        </ContentItem>
      )
    case 'search':
      return <SearchRow step={step} message={message} streaming={streaming} isLast={isLast} />
    case 'open':
      return <OpenRow step={step} sources={sources} isLast={isLast} />
    case 'find':
      return <FindRow step={step} isLast={isLast} />
    case 'read_link':
      return <ReadLinkRow step={step} isLast={isLast} />
    case 'command':
      return <CommandRow step={step} isLast={isLast} />
    case 'file':
      return <FileRow step={step} isLast={isLast} />
    case 'sandbox':
      return <SandboxRow step={step} isLast={isLast} />
    default:
      return null
  }
}

/** 思考或过程性文字：左侧圆点 + 竖线，小号 markdown */
const ContentItem = ({
  children,
  active,
  isLast,
}: {
  children: ReactNode
  active: boolean
  isLast: boolean
}) => (
  <div className={clsx(styles.content, 'ds-think-content', isLast && styles.lastItem)}>
    <span className={styles.dot}>
      <span className={clsx(styles.dotInner, !active && styles.inactive)} />
    </span>
    {children}
  </div>
)

/** 搜索：普通搜索为「已阅读 N 个网页」，边想边搜为「搜索到 N 个网页」，点击打开搜索结果 */
const SearchRow = ({
  step,
  message,
  streaming,
  isLast,
}: {
  step: SearchStep
  message: AssistantMessage
  streaming: boolean
  isLast: boolean
}) => {
  const t = useTranslate()
  const entry = useSearchPanel((state) => state.entry)
  const wip = step.status === 'wip'
  const tick = useTicker(wip && step.queries.length > 1, 2000)
  const count = step.results.length
  const clickable = !wip && count > 0
  const panelEntry = `${message.id}-search-${step.key}`
  const failed = step.status === 'failed'
  const interrupted = failed && !streaming && message.status === 'stopped'

  let body: ReactNode
  if (wip) {
    body =
      step.queries.length > 0 ? (
        <>
          <span className={styles.prefix}>{t('toolSearchIntro')}</span>
          <span className={styles.query} key={tick}>
            {step.queries[tick % step.queries.length]}
          </span>
        </>
      ) : (
        <span>{t(isImageSearchKind(step.kind) ? 'imageSearching' : 'messageSearching')}</span>
      )
  } else if (interrupted) {
    body = <span>{t('searchStopped')}</span>
  } else if (failed) {
    body = <span>{t('toolSearchFail')}</span>
  } else if (count === 0) {
    body = (
      <span>{t(isDeepSearchKind(step.kind) ? 'toolSearchNoResult' : 'messageSearchNoResult')}</span>
    )
  } else {
    const text = t(
      isDeepSearchKind(step.kind)
        ? count === 1
          ? 'toolSearch1Result'
          : 'toolSearchResults'
        : count === 1
          ? 'messageSearchResult'
          : 'messageSearchResults',
      { count }
    )
    body = (
      <>
        <span className={styles.summary}>{text}</span>
        <SiteThumbnails sources={step.results} />
      </>
    )
  }
  return (
    <div
      className={clsx(
        styles.row,
        !isLast && styles.withLine,
        clickable && styles.clickable,
        entry === panelEntry && styles.active
      )}
      onClick={clickable ? () => toggleSearchPanel(panelEntry, step.results) : undefined}
    >
      <span className={styles.rowIcon}>
        {failed ? <IconSearchWarningOutline16 /> : <IconSearchOutline16 />}
      </span>
      {body}
    </div>
  )
}

/** 工具行外壳：左侧图标，右侧可换行的内容 */
const ToolRow = ({
  icon,
  children,
  isLast,
}: {
  icon: ReactNode
  children: ReactNode
  isLast: boolean
}) => (
  <div className={clsx(styles.tool, !isLast && styles.withLine)}>
    <span className={clsx(styles.rowIcon, styles.toolIcon)}>{icon}</span>
    <div className={styles.toolBody}>{children}</div>
  </div>
)

/** 标题在一行里显示完整命令：换行连同两侧缩进合成一个空格，制表符换成空格 */
const commandTitle = (command: string) => command.replace(/\s*[\r\n]+\s*/g, ' ').replace(/\t/g, ' ')

/** 用时：不足一秒按毫秒，超过按秒保留一位小数 */
const formatDuration = (ms: number) =>
  ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`

/**
 * 命令步骤：压成一行的完整命令 + 运行指示；结束后显示退出码或超时，用时在右侧。
 * 命令有换行或有输出时可展开，点开后用现有代码块样式先显示完整命令再显示输出；
 * 流式输出时跟随到底部，用户往上滚动后暂停跟随。
 */
const CommandRow = ({ step, isLast }: { step: CommandStep; isLast: boolean }) => {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  const outputRef = useRef<HTMLDivElement>(null)
  const followRef = useRef(true)
  const running = step.status === 'wip'
  const stopped = step.status === 'stopped'
  const outcome = running
    ? null
    : step.status === 'timeout'
      ? t('commandTimedOut')
      : stopped
        ? t('commandStopped')
        : step.exitCode !== null && step.exitCode !== 0
          ? t('commandExitCode', { code: step.exitCode })
          : step.status === 'failed'
            ? t('commandFailed')
            : null
  const hasOutput = step.output.length > 0
  const multiline = /[\r\n]/.test(step.command)
  const expandable = hasOutput || multiline
  const toggle = () => {
    if (!expandable) {
      return
    }
    setOpen((value) => {
      if (!value) {
        followRef.current = true
      }
      return !value
    })
  }

  useLayoutEffect(() => {
    const output = outputRef.current
    if (output && open && followRef.current) {
      output.scrollTop = output.scrollHeight
    }
  }, [step.output, open])

  return (
    <ToolRow icon={<IconTerminalOutline16 />} isLast={isLast}>
      <div className={styles.commandBlock}>
        <div
          className={clsx(styles.commandHeader, expandable && styles.commandExpandable)}
          onClick={toggle}
          role={expandable ? 'button' : undefined}
          tabIndex={expandable ? 0 : undefined}
          aria-expanded={expandable ? open : undefined}
          onKeyDown={(event) => {
            if (expandable && (event.key === 'Enter' || event.key === ' ')) {
              event.preventDefault()
              toggle()
            }
          }}
        >
          <span className={clsx(styles.commandText, running && styles.shimmer)}>
            {commandTitle(step.command)}
          </span>
          {running ? <span className={styles.commandSpinner} aria-hidden /> : null}
          {outcome ? (
            <span className={clsx(styles.commandOutcome, stopped && styles.commandStopped)}>
              {outcome}
            </span>
          ) : null}
          {step.durationMs !== null ? (
            <span className={styles.commandDuration}>{formatDuration(step.durationMs)}</span>
          ) : null}
          {expandable ? open ? <IconChevronDownOutline14 /> : <IconChevronRightOutline14 /> : null}
        </div>
        {open ? (
          <div className={clsx('md-code-block', styles.commandSource)}>
            <pre>{step.command}</pre>
          </div>
        ) : null}
        {open && hasOutput ? (
          <div
            ref={outputRef}
            className={clsx('md-code-block', styles.commandOutput)}
            onScroll={(event) => {
              const output = event.currentTarget
              followRef.current = output.scrollHeight - output.scrollTop - output.clientHeight < 4
            }}
          >
            <pre>{step.output}</pre>
          </div>
        ) : null}
      </div>
    </ToolRow>
  )
}

/** 文件步骤：文件图标 + 路径标签，勾选或叉号表示结束状态 */
const FileRow = ({ step, isLast }: { step: FileStep; isLast: boolean }) => {
  const t = useTranslate()
  const wip = step.status === 'wip'
  const failed = step.status === 'failed'
  const stopped = step.status === 'stopped'
  return (
    <ToolRow icon={<IconFileOutline16 />} isLast={isLast}>
      <span
        className={clsx(styles.chip, failed && styles.chipFailed)}
        title={failed ? t('fileStepFailed') : step.path}
      >
        {wip || stopped ? null : (
          <span className={styles.chipIcon}>
            {failed ? <IconCloseFill14 /> : <IconCheckedOutline14 />}
          </span>
        )}
        <span className={clsx(styles.chipText, wip && styles.shimmer)}>{step.path || '/'}</span>
      </span>
    </ToolRow>
  )
}

/** 创建沙箱：一句短说明，结束时显示勾选或叉号 */
const SandboxRow = ({ step, isLast }: { step: SandboxStep; isLast: boolean }) => {
  const t = useTranslate()
  const wip = step.status === 'wip'
  return (
    <ToolRow icon={<IconSandboxOutline16 />} isLast={isLast}>
      <span className={clsx(styles.intro, wip && styles.shimmer)}>{t('sandboxStep')}</span>
      {wip || step.status === 'stopped' ? null : (
        <span className={styles.rowStatusIcon}>
          {step.status === 'failed' ? <IconCloseFill14 /> : <IconCheckedOutline14 />}
        </span>
      )}
    </ToolRow>
  )
}

const PageLink = ({ page, failedTip }: { page: PageItem; failedTip?: string }) => (
  <span
    className={clsx(
      styles.page,
      page.status === 'failed' || !page.url ? styles.pageFailed : styles.pageDone
    )}
  >
    {page.status === 'failed' ? (
      <Tooltip content={failedTip}>
        <span className={styles.pageText}>{page.title}</span>
      </Tooltip>
    ) : (
      <a className={styles.pageText} href={page.url} target="_blank" rel="noreferrer">
        {page.title}
      </a>
    )}
    <span className={styles.pageIcon}>
      <IconRightUpOutline14 />
    </span>
  </span>
)

/** 边想边搜打开的网页：「浏览 N 个页面」+ 最多 5 个页面 */
const OpenRow = ({
  step,
  sources,
  isLast,
}: {
  step: OpenStep
  sources: Source[]
  isLast: boolean
}) => {
  const t = useTranslate()
  const allFailed = step.pages.every((page) => page.status === 'failed')
  const count = step.pages.length
  const intro = t(count === 1 ? 'toolOpenOneIntro' : 'toolOpensIntro', { count })
  const panelEntry = `open-${step.pages[0]?.id}`
  return (
    <ToolRow
      icon={allFailed ? <IconBrowseWarningOutline16 /> : <IconBrowseOutline16 />}
      isLast={isLast}
    >
      {allFailed ? (
        t('toolOpenFail')
      ) : (
        <>
          <span className={styles.intro}>{intro}</span>
          {step.pages.slice(0, 5).map((page) => (
            <PageLink key={page.id} page={page} failedTip={t('toolOpenFailTooltip')} />
          ))}
          {count > 5 ? (
            <span
              className={styles.chip}
              onClick={() =>
                toggleSearchPanel(
                  panelEntry,
                  sources.filter((source) => step.pages.some((page) => page.url === source.url))
                )
              }
            >
              {t('toolOpenViewAll')}
            </span>
          ) : null}
        </>
      )}
    </ToolRow>
  )
}

/** 边想边搜的页内查找：「查找关键词」+ 关键词标签 */
const FindRow = ({ step, isLast }: { step: FindStep; isLast: boolean }) => {
  const t = useTranslate()
  const allFailed = step.patterns.every((item) => item.status === 'failed')
  return (
    <ToolRow
      icon={allFailed ? <IconBrowseWarningOutline16 /> : <IconBrowseOutline16 />}
      isLast={isLast}
    >
      {allFailed ? (
        t('toolFindFail')
      ) : (
        <>
          <span className={styles.intro}>{t('toolFindIntro')}</span>
          {step.patterns.map((item) => (
            <Tooltip
              key={item.id}
              content={item.status === 'failed' ? t('toolFindFailTooltip') : null}
            >
              <span className={clsx(styles.chip, item.status === 'failed' && styles.chipFailed)}>
                {item.status === 'wip' ? null : (
                  <span className={styles.chipIcon}>
                    {item.status === 'failed' ? <IconCloseFill14 /> : <IconCheckedOutline14 />}
                  </span>
                )}
                <span className={styles.chipText}>{item.pattern}</span>
              </span>
            </Tooltip>
          ))}
        </>
      )}
    </ToolRow>
  )
}

/** 阅读用户消息中的链接：视图只保留仍在读取的链接。 */
const ReadLinkRow = ({ step, isLast }: { step: ReadLinkStep; isLast: boolean }) => {
  const t = useTranslate()
  return (
    <ToolRow icon={<IconLinkOutline16 />} isLast={isLast}>
      <span className={clsx(styles.intro, styles.shimmer)}>{t('readingLink')}</span>
      {step.links.map((link) => (
        <PageLink key={link.id} page={link} />
      ))}
    </ToolRow>
  )
}
