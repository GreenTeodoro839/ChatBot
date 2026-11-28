import type TurndownService from 'turndown'
import { reasonOf, secondsOf } from './http.ts'
import {
  isHttpUrl,
  SearchTimeoutError,
  type FetchedPageContent,
  type FetchProvider,
  type RequestOptions,
} from './types.ts'

/**
 * 后端自己抓取网页：匿名 GET，最多跟 5 跳重定向，限大小和超时，HTML 用 turndown
 * 转成 Markdown。传输策略照 dsh 的 packages/web/web-fetch-http，转换规则照
 * packages/web/tool-web（MIT）。和 dsh 不同的地方见各函数的注释。
 */

export const DEFAULT_LOCAL_FETCH_TIMEOUT_MS = 30_000
export const DEFAULT_LOCAL_FETCH_MAX_BYTES = 5_000_000
const MAX_URL_LENGTH = 2048
const DEFAULT_MAX_REDIRECTS = 5
const DEFAULT_MAX_SOURCE_CHARS = 1_000_000
/** 超过这么多层嵌套就不转换：domino/turndown 对深嵌套是超线性的，会卡住事件循环。 */
const MAX_CONVERSION_DEPTH = 512
const USER_AGENT = 'ChatBot/0.1.4 (+self-hosted)'

export type LocalFetchOptions = {
  timeoutMs?: number
  /** 原始响应最多读多少字节，默认 5,000,000 */
  maxBytes?: number
  /** 转换前源码最多保留多少字符，默认 1,000,000 */
  maxSourceChars?: number
  /** 最多跟几跳重定向，默认 5 */
  maxRedirects?: number
  fetch?: typeof globalThis.fetch
}

type BodyKind = 'html' | 'text'

/** 网址校验：只允许 http/https，不能带用户名密码，长度不超过 2048。 */
const validateUrl = (input: string): URL => {
  if (input.length > MAX_URL_LENGTH) {
    throw new Error(`网址超过 ${MAX_URL_LENGTH} 个字符`)
  }
  if (!isHttpUrl(input)) {
    throw new Error('只支持 http 和 https 的网址')
  }
  const url = new URL(input)
  if (url.username !== '' || url.password !== '') {
    throw new Error('网址里不能带用户名和密码')
  }
  return url
}

/** 和 dsh 的 classifyContentType 一致，没有 Content-Type 也算不支持。 */
const classifyContentType = (contentType: string | null): BodyKind | undefined => {
  const mime = (contentType ?? '').replace(/;.*$/s, '').trim().toLowerCase()
  if (mime === 'text/html' || mime === 'application/xhtml+xml') {
    return 'html'
  }
  if (mime.startsWith('text/')) {
    return 'text'
  }
  if (
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime.endsWith('+json') ||
    mime.endsWith('+xml')
  ) {
    return 'text'
  }
  return undefined
}

const parseCharset = (contentType: string | null): string | undefined => {
  const match = /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(contentType ?? '')
  return match?.[1]?.trim().toLowerCase()
}

/** 响应头没写 charset 时，从 HTML 开头的 <meta charset> 嗅探；我们比 dsh 多这一步。 */
const sniffCharset = (bytes: Uint8Array): string | undefined => {
  const head = new TextDecoder('utf-8').decode(bytes.subarray(0, 4096))
  const match = /<meta[^>]+charset\s*=\s*["']?\s*([^"'\s/>;]+)/i.exec(head)
  return match?.[1]?.toLowerCase()
}

/** 解码器不认识的 charset 退回 UTF-8，不因为一个错标签就放弃整个页面。 */
const decoderFor = (charset: string | undefined): TextDecoder => {
  try {
    return new TextDecoder(charset ?? 'utf-8')
  } catch {
    return new TextDecoder('utf-8')
  }
}

const isRedirect = (status: number): boolean =>
  status === 301 || status === 302 || status === 303 || status === 307 || status === 308

/** 目标网页的状态说明，和搜索接口的密钥说明分开：网页的 401 不是我们的密钥有问题。 */
const pageStatusLabel = (status: number): string => {
  if (status === 401) {
    return '需要登录'
  }
  if (status === 402) {
    return '需要付费'
  }
  if (status === 403) {
    return '禁止访问'
  }
  if (status === 404) {
    return '找不到页面'
  }
  if (status === 429) {
    return '请求过多'
  }
  if (status >= 500) {
    return '服务端错误'
  }
  return '请求失败'
}

/** 整段去掉 script、style，避免先截断时截在脚本中间，转换出一大段 JS 文本。 */
const removeScriptAndStyle = (html: string): string =>
  html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '')

const decodeEntities = (text: string): string =>
  text
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16))
    )
    .replace(/&#(\d+);/g, (_, decimal: string) => String.fromCodePoint(Number(decimal)))
    .replace(/&amp;/gi, '&')

const titleOf = (html: string, fallback: string): string => {
  const match = /<title[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html)
  const title = decodeEntities(match?.[1] ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  return title === '' ? fallback : title
}

/** Elements that never take a closing tag, so they do not grow the lexical stack. */
const VOID_ELEMENTS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])

/** Elements whose contents HTML parses as text until their matching end tag. */
const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'noscript'])

const isTagBoundary = (char: string | undefined): boolean =>
  char === undefined || char === '>' || char === '/' || /\s/.test(char)

const findRawTextEnd = (lowerHtml: string, name: string, from: number): number => {
  const prefix = `</${name}`
  let candidate = lowerHtml.indexOf(prefix, from)
  while (candidate !== -1 && !isTagBoundary(lowerHtml[candidate + prefix.length])) {
    candidate = lowerHtml.indexOf(prefix, candidate + prefix.length)
  }
  return candidate
}

/**
 * 词法扫描元素栈，超过 512 层就不转换。照搬 dsh 的 exceedsConversionDepth：
 * 忽略注释里的结束标签、跳过 raw-text 正文、尊重引号里的 >，只给当前元素配对
 * 结束标签，畸形输入宁可多算。
 */
const exceedsConversionDepth = (html: string): boolean => {
  const lowerHtml = html.toLowerCase()
  const openElements: string[] = []
  let offset = 0
  let inComment = false

  while (offset < html.length) {
    const start = html.indexOf('<', offset)
    if (inComment) {
      const end = html.indexOf('-->', offset)
      if (end !== -1 && (start === -1 || end < start)) {
        inComment = false
        offset = end + 3
        continue
      }
    }
    if (start === -1) {
      break
    }
    if (!inComment && html.startsWith('<!--', start)) {
      inComment = true
      offset = start + 4
      continue
    }

    let cursor = start + 1
    const closing = html[cursor] === '/'
    if (closing) {
      cursor += 1
    }
    const nameStart = cursor
    while (/[a-zA-Z0-9-]/.test(html[cursor] ?? '')) {
      cursor += 1
    }
    if (cursor === nameStart || !/[a-zA-Z]/.test(html.charAt(nameStart))) {
      offset = start + 1
      continue
    }

    const name = lowerHtml.slice(nameStart, cursor)
    let quote: '"' | "'" | undefined
    while (cursor < html.length) {
      const char = html[cursor]
      cursor += 1
      if (quote !== undefined) {
        if (char === quote) {
          quote = undefined
        }
      } else if (char === '"' || char === "'") {
        quote = char
      } else if (char === '>') {
        break
      }
    }
    if (html[cursor - 1] !== '>') {
      break
    }

    if (closing) {
      if (!inComment && openElements.at(-1) === name) {
        openElements.pop()
      }
    } else {
      let last = cursor - 2
      while (/\s/.test(html.charAt(last))) {
        last -= 1
      }
      if (!VOID_ELEMENTS.has(name) && html[last] !== '/') {
        openElements.push(name)
        if (openElements.length > MAX_CONVERSION_DEPTH) {
          return true
        }
        if (!inComment && RAW_TEXT_ELEMENTS.has(name)) {
          const end = findRawTextEnd(lowerHtml, name, cursor)
          if (end === -1) {
            break
          }
          offset = end
          continue
        }
      }
    }
    offset = cursor
  }
  return false
}

type ElementNode = {
  nodeName: string
  hasAttribute: (name: string) => boolean
  getAttribute: (name: string) => string | null
  parentNode?: ElementNode | null
}

type TableCellNode = ElementNode & {
  parentNode: TableRowNode
  style?: { textAlign?: string }
}

type TableRowNode = ElementNode & {
  cells: ArrayLike<TableCellNode>
  parentElement: {
    nodeName: string
    parentElement: { nodeName: string; rows: ArrayLike<TableRowNode> }
  }
}

/** 元素在 article 里面时，header/footer/aside 往往是文章自己的标题、作者、脚注。 */
const hasArticleAncestor = (node: ElementNode): boolean => {
  let parent = node.parentNode
  while (parent) {
    if (parent.nodeName === 'ARTICLE') {
      return true
    }
    parent = parent.parentNode
  }
  return false
}

/** 一个 GFM 表格单元格；不展开 colspan，输出只和源码成正比。 */
const renderTableCell = (content: string, index: number): string => {
  const prefix = index === 0 ? '| ' : ' '
  const escaped = content
    .trim()
    .replace(/\n\r/g, '<br>')
    .replace(/\n/g, '<br>')
    .replace(/\|+/g, '\\|')
    .padEnd(3, ' ')
  return `${prefix}${escaped} |`
}

/** 这一行是不是表格的标题行（THEAD 里的全 TH 行，或者第一行全 TH）。 */
const isTableHeadingRow = (row: TableRowNode): boolean => {
  const cells = Array.from(row.cells)
  const section = row.parentElement
  const table = section.parentElement
  return (
    (section.nodeName === 'THEAD' || table.rows[0] === row) &&
    cells.every((cell) => cell.nodeName === 'TH')
  )
}

const tableBorder = (cell: TableCellNode): string => {
  const alignment = (cell.getAttribute('align') || cell.style?.textAlign || '').toLowerCase()
  if (alignment === 'left') {
    return ':---'
  }
  if (alignment === 'right') {
    return '---:'
  }
  if (alignment === 'center') {
    return ':---:'
  }
  return '---'
}

type TurndownConstructor = new (options?: {
  headingStyle?: 'setext' | 'atx'
  codeBlockStyle?: 'indented' | 'fenced'
  bulletListMarker?: '-' | '+' | '*'
}) => TurndownService

/** turndown 实例是无状态的，可以共享；只有选了 local 才动态加载。 */
let converter: Promise<{ turndown: (html: string) => string }> | undefined

const createConverter = async (): Promise<{ turndown: (html: string) => string }> => {
  const module = await import('turndown')
  const TurndownServiceClass = (module as unknown as { default: TurndownConstructor }).default
  const { gfm } = await import('@joplin/turndown-plugin-gfm')
  const service = new TurndownServiceClass({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
  })
  service.use(gfm)
  service.addRule('removeNonVisibleContent', {
    filter(node) {
      const element = node as unknown as ElementNode
      if (
        ['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'OBJECT', 'EMBED'].includes(
          element.nodeName
        )
      ) {
        return true
      }
      if (
        element.hasAttribute('hidden') ||
        element.getAttribute('aria-hidden')?.toLowerCase() === 'true'
      ) {
        return true
      }
      if (
        element.nodeName === 'INPUT' &&
        element.getAttribute('type')?.toLowerCase() === 'hidden'
      ) {
        return true
      }
      const declarations = element.getAttribute('style')?.split(';') ?? []
      return declarations.some((declaration) => {
        const separator = declaration.indexOf(':')
        if (separator === -1) {
          return false
        }
        const property = declaration.slice(0, separator).trim().toLowerCase()
        const value = declaration
          .slice(separator + 1)
          .trim()
          .toLowerCase()
          .replace(/\s*!important\s*$/u, '')
        return (
          (property === 'display' && value === 'none') ||
          (property === 'visibility' && (value === 'hidden' || value === 'collapse'))
        )
      })
    },
    replacement() {
      return ''
    },
  })
  // 我们比 dsh 多去掉这些页面框架，减少导航噪音；article 里面的 header/footer/aside
  // 是文章自身的一部分（标题块、作者、脚注），不能删。
  service.addRule('removePageChrome', {
    filter(node) {
      const element = node as unknown as ElementNode
      if (element.nodeName === 'NAV' || element.nodeName === 'FORM') {
        return true
      }
      if (!['HEADER', 'FOOTER', 'ASIDE'].includes(element.nodeName)) {
        return false
      }
      return !hasArticleAncestor(element)
    },
    replacement() {
      return ''
    },
  })
  service.addRule('tableCellWithoutSpanExpansion', {
    filter: ['th', 'td'],
    replacement(content, node) {
      const cell = node as unknown as TableCellNode
      const row = cell.parentNode
      return renderTableCell(content, Array.prototype.indexOf.call(row.cells, cell))
    },
  })
  service.addRule('tableRowWithoutSpanExpansion', {
    filter: 'tr',
    replacement(content, node) {
      const row = node as unknown as TableRowNode
      const border = isTableHeadingRow(row)
        ? Array.from(row.cells, (cell, index) => renderTableCell(tableBorder(cell), index)).join('')
        : ''
      return `\n${content}${border.length > 0 ? `\n${border}` : ''}`
    },
  })
  return { turndown: (html) => service.turndown(html) }
}

const converterFor = (): Promise<{ turndown: (html: string) => string }> => {
  converter ??= createConverter()
  return converter
}

type RenderOptions = {
  maxSourceChars: number
}

/** HTML → Markdown；嵌套过深或转换失败时返回固定的省略说明，不让原始标签进模型。 */
const htmlToMarkdown = async (html: string, options: RenderOptions): Promise<string> => {
  const cleaned = removeScriptAndStyle(html).slice(0, options.maxSourceChars)
  if (exceedsConversionDepth(cleaned)) {
    return '[网页 HTML 嵌套过深，已跳过转换]'
  }
  try {
    const { turndown } = await converterFor()
    return turndown(cleaned)
  } catch {
    return '[网页 HTML 无法转换，已跳过]'
  }
}

const readCapped = async (
  response: Response,
  maxBytes: number,
  translateReadError: (error: unknown) => Error
): Promise<Uint8Array> => {
  const declared = response.headers.get('content-length')
  if (declared !== null) {
    const length = Number(declared)
    if (Number.isFinite(length) && length > maxBytes) {
      await response.body?.cancel()
      throw new Error(`网页超过 ${maxBytes} 字节，拒绝读取`)
    }
  }
  if (response.body === null) {
    return new Uint8Array(0)
  }
  const chunks: Uint8Array[] = []
  let total = 0
  const reader = response.body.getReader()
  try {
    for (;;) {
      let chunk: Awaited<ReturnType<typeof reader.read>>
      try {
        chunk = await reader.read()
      } catch (error) {
        throw translateReadError(error)
      }
      if (chunk.done) {
        break
      }
      const remaining = maxBytes - total
      if (chunk.value.byteLength > remaining) {
        // 服务器少报了大小或者没有 Content-Length：读到上限就停，保留已读部分
        chunks.push(chunk.value.subarray(0, remaining))
        total += remaining
        break
      }
      chunks.push(chunk.value)
      total += chunk.value.byteLength
      if (total >= maxBytes) {
        break
      }
    }
  } finally {
    await reader.cancel().catch(() => {
      // 读完或超过上限之后的清理，失败无所谓
    })
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

export const createLocalFetch = (options: LocalFetchOptions = {}): FetchProvider => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCAL_FETCH_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? DEFAULT_LOCAL_FETCH_MAX_BYTES
  const maxSourceChars = options.maxSourceChars ?? DEFAULT_MAX_SOURCE_CHARS
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS
  const fetchImpl = options.fetch ?? globalThis.fetch

  return {
    fetch: async (
      input: string,
      fetchOptions: RequestOptions = {}
    ): Promise<FetchedPageContent> => {
      const external = fetchOptions.signal
      const timeout = AbortSignal.timeout(timeoutMs)
      const combined = external ? AbortSignal.any([external, timeout]) : timeout
      const timeoutError = (): SearchTimeoutError =>
        new SearchTimeoutError(`读取网页超时：${secondsOf(timeoutMs)} 秒内没有响应`)

      const translateReadError = (error: unknown): Error => {
        if (external?.aborted) {
          return error instanceof Error ? error : new Error(String(error))
        }
        if (timeout.aborted) {
          return timeoutError()
        }
        return new Error(`读取网页失败（${reasonOf(error)}）`)
      }

      let current = validateUrl(input)
      let redirects = 0
      let response: Response
      for (;;) {
        try {
          response = await fetchImpl(current, {
            method: 'GET',
            redirect: 'manual',
            headers: {
              accept: 'text/html,application/xhtml+xml,text/*;q=0.9,application/json;q=0.8',
              'user-agent': USER_AGENT,
            },
            signal: combined,
          })
        } catch (error) {
          if (external?.aborted) {
            throw error
          }
          if (timeout.aborted) {
            throw timeoutError()
          }
          throw new Error(`无法连接目标网页（${reasonOf(error)}）`)
        }

        if (isRedirect(response.status)) {
          if (redirects >= maxRedirects) {
            await response.body?.cancel()
            throw new Error(`重定向超过 ${maxRedirects} 次`)
          }
          const location = response.headers.get('location')
          if (location === null) {
            await response.body?.cancel()
            throw new Error(`重定向响应（HTTP ${response.status}）没有 Location`)
          }
          let target: URL
          try {
            target = new URL(location, current)
          } catch {
            await response.body?.cancel()
            throw new Error(`重定向地址不合法：${location}`)
          }
          // 每一跳都重新做完整校验；我们允许跨源（dsh 只跟同源）
          const next = validateUrl(target.toString())
          await response.body?.cancel()
          current = next
          redirects += 1
          continue
        }
        break
      }

      if (!response.ok) {
        await response.body?.cancel()
        throw new Error(
          `读取网页失败：目标网页返回 ${response.status}（${pageStatusLabel(response.status)}）`
        )
      }

      const contentType = response.headers.get('content-type')
      const kind = classifyContentType(contentType)
      if (kind === undefined) {
        await response.body?.cancel()
        throw new Error(`不支持的内容类型（${contentType ?? '没有 Content-Type'}）`)
      }

      let bytes: Uint8Array
      try {
        bytes = await readCapped(response, maxBytes, translateReadError)
      } catch (error) {
        if (timeout.aborted && !(error instanceof SearchTimeoutError)) {
          throw timeoutError()
        }
        throw error
      }

      // 响应头的 charset 优先；HTML 没有就嗅探 <meta charset>；再没有用 UTF-8
      const charset =
        parseCharset(contentType) ?? (kind === 'html' ? sniffCharset(bytes) : undefined)
      const text = decoderFor(charset).decode(bytes)
      if (kind === 'text') {
        return { title: current.toString(), content: text }
      }
      return {
        title: titleOf(text, current.toString()),
        content: await htmlToMarkdown(text, { maxSourceChars }),
      }
    },
  }
}
