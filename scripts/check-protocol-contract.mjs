#!/usr/bin/env node
/* eslint-disable no-console -- 命令行脚本的输出就是它的接口 */
/**
 * 协议单一事实源检查：从 shared/ 的类型声明和 server/src/http/ 的路由注册里
 * 提取联合类型字面量和 /api 路由，生成或校验 conformance/protocol-manifest.json。
 *
 * 用法：
 *   node scripts/check-protocol-contract.mjs         校验（不一致时非 0 退出）
 *   node scripts/check-protocol-contract.mjs --write 重新生成清单
 *
 * 只依赖 Node 内置模块。类型提取是一个只认协议文件里那几种写法的轻量解析器，
 * 不追求覆盖全部 TypeScript 语法；解析不出目标类型时直接报错，不会静默生成空清单。
 */

import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MANIFEST = path.join(ROOT, 'conformance', 'protocol-manifest.json')
const TYPE_SOURCES = ['shared/protocol.ts', 'shared/session.ts']
const ROUTE_DIR = 'server/src/http'

/** 清单里的键就是 TS 里读的那个成员：`ChatEvent['type']` 写作 `ChatEvent.type`。 */
const INDEXED_TYPES = [
  { key: 'ChatEvent.type', alias: 'ChatEvent', property: 'type' },
  { key: 'ChatCommand.op', alias: 'ChatCommand', property: 'op' },
  { key: 'ReplyBlock.type', alias: 'ReplyBlock', property: 'type' },
]

/** 直接就是字面量联合的类型。 */
const LITERAL_TYPES = [
  'ChatErrorKind',
  'MemoryClearScope',
  'ReasoningLevel',
  'ReplyStatus',
  'ReplyStopReason',
  'ToolStatus',
]

// ---------------------------------------------------------------------------
// 轻量词法分析：只需要识别标识符、字符串和标点，跳过注释与空白。
// ---------------------------------------------------------------------------

const isIdentStart = (ch) => /[A-Za-z_$]/.test(ch)
const isIdentPart = (ch) => /[A-Za-z0-9_$]/.test(ch)
const isDigit = (ch) => /[0-9]/.test(ch)

const tokenize = (source) => {
  const tokens = []
  let index = 0
  let line = 1
  while (index < source.length) {
    const ch = source[index]
    if (ch === '\n') {
      line += 1
      index += 1
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      index += 1
      continue
    }
    if (ch === '/' && source[index + 1] === '/') {
      while (index < source.length && source[index] !== '\n') {
        index += 1
      }
      continue
    }
    if (ch === '/' && source[index + 1] === '*') {
      index += 2
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
        if (source[index] === '\n') {
          line += 1
        }
        index += 1
      }
      index += 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      let value = ''
      const startLine = line
      index += 1
      while (index < source.length) {
        const current = source[index]
        if (current === '\\') {
          value += source[index + 1] ?? ''
          index += 2
          continue
        }
        if (current === quote) {
          index += 1
          break
        }
        if (current === '\n') {
          line += 1
        }
        value += current
        index += 1
      }
      tokens.push({ kind: 'string', value, line: startLine })
      continue
    }
    if (isIdentStart(ch)) {
      let value = ''
      const startLine = line
      while (index < source.length && isIdentPart(source[index])) {
        value += source[index]
        index += 1
      }
      tokens.push({ kind: 'ident', value, line: startLine })
      continue
    }
    if (isDigit(ch)) {
      let value = ''
      const startLine = line
      while (index < source.length && /[0-9A-Za-z_.]/.test(source[index])) {
        value += source[index]
        index += 1
      }
      tokens.push({ kind: 'number', value, line: startLine })
      continue
    }
    tokens.push({ kind: 'punct', value: ch, line })
    index += 1
  }
  return tokens
}

// ---------------------------------------------------------------------------
// 类型表达式解析：字面量、引用、对象、联合、交叉，其他写法统一记作 other。
// ---------------------------------------------------------------------------

const STATEMENT_KEYWORDS = new Set([
  'export',
  'import',
  'declare',
  'type',
  'interface',
  'const',
  'let',
  'var',
  'function',
  'class',
  'enum',
])

const isPunct = (token, value) =>
  token !== undefined && token.kind === 'punct' && token.value === value
const isIdent = (token, value) =>
  token !== undefined && token.kind === 'ident' && (value === undefined || token.value === value)

const collectTypeAliases = (tokens) => {
  const aliases = new Map()
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.kind !== 'ident' || token.value !== 'type') {
      continue
    }
    if (index > 0 && isPunct(tokens[index - 1], '.')) {
      continue
    }
    const name = tokens[index + 1]
    if (!isIdent(name)) {
      continue
    }
    let cursor = index + 2
    // 泛型参数：type Foo<T> = ...
    if (isPunct(tokens[cursor], '<')) {
      let depth = 0
      while (cursor < tokens.length) {
        if (isPunct(tokens[cursor], '<')) {
          depth += 1
        } else if (isPunct(tokens[cursor], '>')) {
          depth -= 1
          if (depth === 0) {
            cursor += 1
            break
          }
        }
        cursor += 1
      }
    }
    if (!isPunct(tokens[cursor], '=')) {
      continue
    }
    cursor += 1
    const start = cursor
    let depth = 0
    let previousLine = tokens[start - 1]?.line ?? 0
    while (cursor < tokens.length) {
      const current = tokens[cursor]
      const atTop = depth === 0
      if (
        atTop &&
        current.kind === 'ident' &&
        STATEMENT_KEYWORDS.has(current.value) &&
        current.line > previousLine
      ) {
        break
      }
      if (current.kind === 'punct') {
        if (current.value === '{' || current.value === '(' || current.value === '[') {
          depth += 1
        } else if (current.value === '}' || current.value === ')' || current.value === ']') {
          depth = Math.max(0, depth - 1)
        }
      }
      previousLine = current.line
      cursor += 1
    }
    aliases.set(name.value, tokens.slice(start, cursor))
    index = cursor - 1
  }
  return aliases
}

const createTypeParser = (tokens) => {
  let index = 0

  const peek = () => tokens[index]
  const consume = () => tokens[index++]
  const skipBalanced = (open, close) => {
    if (!isPunct(peek(), open)) {
      return
    }
    let depth = 0
    while (index < tokens.length) {
      const token = consume()
      if (isPunct(token, open)) {
        depth += 1
      } else if (isPunct(token, close)) {
        depth -= 1
        if (depth === 0) {
          return
        }
      }
    }
  }

  const parseUnion = () => {
    while (isPunct(peek(), '|')) {
      consume()
    }
    const members = [parseIntersection()]
    while (isPunct(peek(), '|')) {
      consume()
      members.push(parseIntersection())
    }
    return members.length === 1 ? members[0] : { kind: 'union', members }
  }

  const parseIntersection = () => {
    while (isPunct(peek(), '&')) {
      consume()
    }
    const members = [parsePrimary()]
    while (isPunct(peek(), '&')) {
      consume()
      members.push(parsePrimary())
    }
    return members.length === 1 ? members[0] : { kind: 'intersection', members }
  }

  const parsePrimary = () => {
    const token = peek()
    if (token === undefined) {
      return { kind: 'other' }
    }
    if (token.kind === 'string') {
      consume()
      return parseSuffix({ kind: 'literal', value: token.value })
    }
    if (token.kind === 'ident') {
      if (token.value === 'readonly' || token.value === 'keyof' || token.value === 'typeof') {
        consume()
        parsePrimary()
        return { kind: 'other' }
      }
      consume()
      // 泛型实参单独跳过；这里不解析其内部，只保证游标正确。
      if (isPunct(peek(), '<')) {
        skipBalancedAngle()
        return parseSuffix({ kind: 'ref', name: token.value })
      }
      return parseSuffix({ kind: 'ref', name: token.value })
    }
    if (isPunct(token, '(')) {
      consume()
      const inner = parseUnion()
      if (isPunct(peek(), ')')) {
        consume()
      }
      return parseSuffix(inner)
    }
    if (isPunct(token, '{')) {
      return parseSuffix(parseObject())
    }
    if (isPunct(token, '[')) {
      skipBalanced('[', ']')
      return parseSuffix({ kind: 'other' })
    }
    consume()
    return { kind: 'other' }
  }

  const skipBalancedAngle = () => {
    let depth = 0
    while (index < tokens.length) {
      const token = consume()
      if (isPunct(token, '<')) {
        depth += 1
      } else if (isPunct(token, '>')) {
        depth -= 1
        if (depth === 0) {
          return
        }
      }
    }
  }

  const parseSuffix = (node) => {
    let result = node
    for (;;) {
      if (isPunct(peek(), '[')) {
        // T[] 或 T[K]
        consume()
        if (isPunct(peek(), ']')) {
          consume()
        } else {
          let depth = 1
          while (index < tokens.length && depth > 0) {
            const token = consume()
            if (isPunct(token, '[')) {
              depth += 1
            } else if (isPunct(token, ']')) {
              depth -= 1
            }
          }
        }
        result = { kind: 'other' }
        continue
      }
      if (isPunct(peek(), '?')) {
        consume()
        continue
      }
      return result
    }
  }

  const parseObject = () => {
    const props = new Map()
    if (!isPunct(peek(), '{')) {
      return { kind: 'other' }
    }
    consume()
    while (index < tokens.length) {
      const token = peek()
      if (token === undefined) {
        break
      }
      if (isPunct(token, '}')) {
        consume()
        break
      }
      if (isPunct(token, ';') || isPunct(token, ',')) {
        consume()
        continue
      }
      if (isPunct(token, '[')) {
        // 索引签名：[key: string]: JsonValue
        skipBalanced('[', ']')
        if (isPunct(peek(), ':')) {
          consume()
          parseUnion()
        }
        continue
      }
      if (token.kind !== 'ident' && token.kind !== 'string') {
        consume()
        continue
      }
      const name = consume().value
      if (isPunct(peek(), '?')) {
        consume()
      }
      if (isPunct(peek(), '(')) {
        // 方法签名：foo(): T
        skipBalanced('(', ')')
        if (isPunct(peek(), ':')) {
          consume()
          parseUnion()
        }
        continue
      }
      if (!isPunct(peek(), ':')) {
        continue
      }
      consume()
      props.set(name, parseUnion())
    }
    return { kind: 'object', props }
  }

  return {
    parse() {
      index = 0
      return parseUnion()
    },
  }
}

const resolveAlias = (name, aliases) => {
  const tokens = aliases.get(name)
  if (tokens === undefined) {
    return undefined
  }
  return createTypeParser(tokens).parse()
}

/** 直接收集字面量联合里的字符串；引用会展开成它指向的类型。 */
const literalValues = (node, aliases, seen = new Set()) => {
  const values = new Set()
  if (node === undefined) {
    return values
  }
  if (node.kind === 'literal') {
    values.add(node.value)
    return values
  }
  if (node.kind === 'union' || node.kind === 'intersection') {
    for (const member of node.members) {
      for (const value of literalValues(member, aliases, seen)) {
        values.add(value)
      }
    }
    return values
  }
  if (node.kind === 'ref' && !seen.has(node.name)) {
    seen.add(node.name)
    for (const value of literalValues(resolveAlias(node.name, aliases), aliases, seen)) {
      values.add(value)
    }
  }
  return values
}

/** 收集联合/交叉/引用展开后每个对象成员的某个属性上的字面量，例如 ChatEvent 的 type。 */
const indexedValues = (node, property, aliases, seen = new Set()) => {
  const values = new Set()
  if (node === undefined) {
    return values
  }
  if (node.kind === 'union' || node.kind === 'intersection') {
    for (const member of node.members) {
      for (const value of indexedValues(member, property, aliases, seen)) {
        values.add(value)
      }
    }
    return values
  }
  if (node.kind === 'object') {
    const prop = node.props.get(property)
    if (prop !== undefined) {
      for (const value of literalValues(prop, aliases, seen)) {
        values.add(value)
      }
    }
    return values
  }
  if (node.kind === 'ref' && !seen.has(node.name)) {
    seen.add(node.name)
    for (const value of indexedValues(resolveAlias(node.name, aliases), property, aliases, seen)) {
      values.add(value)
    }
  }
  return values
}

// ---------------------------------------------------------------------------
// 清单生成
// ---------------------------------------------------------------------------

const enumOf = (values, key) => {
  const sorted = [...values].sort()
  if (sorted.length === 0) {
    throw new Error(`没有从类型里提取到 ${key} 的任何字面量`)
  }
  return sorted
}

const extractEnums = (aliases) => {
  const enums = {}
  for (const alias of LITERAL_TYPES) {
    const node = resolveAlias(alias, aliases)
    if (node === undefined) {
      throw new Error(`找不到类型 ${alias}`)
    }
    enums[alias] = enumOf(literalValues(node, aliases), alias)
  }
  for (const item of INDEXED_TYPES) {
    const node = resolveAlias(item.alias, aliases)
    if (node === undefined) {
      throw new Error(`找不到类型 ${item.alias}`)
    }
    enums[item.key] = enumOf(indexedValues(node, item.property, aliases), item.key)
  }
  return Object.fromEntries(
    Object.entries(enums).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  )
}

const listFiles = (dir) =>
  readdirSync(path.join(ROOT, dir))
    .filter((name) => name.endsWith('.ts'))
    .sort()
    .map((name) => path.join(dir, name))

const extractRoutes = () => {
  const routes = []
  for (const file of listFiles(ROUTE_DIR)) {
    const source = readFileSync(path.join(ROOT, file), 'utf8')
    // app.all('/api') / app.all('/api/*') 是 404 兜底，不是操作，不写进清单。
    const pattern = /\bapp\.(get|post|put|patch|delete)\(\s*(['"])([^'"]+)\2/g
    for (const match of source.matchAll(pattern)) {
      const [, method, , route] = match
      if (route.startsWith('/api')) {
        routes.push({ method: method.toUpperCase(), path: route })
      }
    }
  }
  const unique = new Map(routes.map((route) => [`${route.path} ${route.method}`, route]))
  return [...unique.values()].sort((left, right) => {
    if (left.path !== right.path) {
      return left.path < right.path ? -1 : 1
    }
    return left.method < right.method ? -1 : left.method > right.method ? 1 : 0
  })
}

const buildManifest = () => {
  const aliases = new Map()
  for (const file of TYPE_SOURCES) {
    const tokens = tokenize(readFileSync(path.join(ROOT, file), 'utf8'))
    for (const [name, body] of collectTypeAliases(tokens)) {
      aliases.set(name, body)
    }
  }
  const sources = [...TYPE_SOURCES, ...listFiles(ROUTE_DIR)].sort()
  return {
    version: 1,
    sources,
    enums: extractEnums(aliases),
    routes: extractRoutes(),
  }
}

// ---------------------------------------------------------------------------
// 校验与输出
// ---------------------------------------------------------------------------

const format = (value) => `${JSON.stringify(value, null, 2)}\n`

const setDiff = (expected, actual) => {
  const left = new Set(expected)
  const right = new Set(actual)
  return {
    missing: expected.filter((value) => !right.has(value)),
    unexpected: actual.filter((value) => !left.has(value)),
  }
}

const describeDiff = (expected, actual) => {
  const lines = []
  for (const section of Object.keys(expected.enums)) {
    const diff = setDiff(expected.enums[section], actual.enums?.[section] ?? [])
    if (diff.missing.length > 0 || diff.unexpected.length > 0) {
      lines.push(`  enums.${section}:`)
      if (diff.missing.length > 0) {
        lines.push(`    缺少: ${diff.missing.join(', ')}`)
      }
      if (diff.unexpected.length > 0) {
        lines.push(`    多出: ${diff.unexpected.join(', ')}`)
      }
    }
  }
  for (const section of Object.keys(actual.enums ?? {})) {
    if (!(section in expected.enums)) {
      lines.push(`  enums.${section}: 清单里没有这一项`)
    }
  }
  const routeKey = (route) => `${route.method} ${route.path}`
  const routeDiff = setDiff(
    (expected.routes ?? []).map(routeKey),
    (actual.routes ?? []).map(routeKey)
  )
  if (routeDiff.missing.length > 0) {
    lines.push(`  routes 缺少: ${routeDiff.missing.join(', ')}`)
  }
  if (routeDiff.unexpected.length > 0) {
    lines.push(`  routes 多出: ${routeDiff.unexpected.join(', ')}`)
  }
  const sourceDiff = setDiff(expected.sources ?? [], actual.sources ?? [])
  if (sourceDiff.missing.length > 0) {
    lines.push(`  sources 缺少: ${sourceDiff.missing.join(', ')}`)
  }
  if (sourceDiff.unexpected.length > 0) {
    lines.push(`  sources 多出: ${sourceDiff.unexpected.join(', ')}`)
  }
  if (expected.version !== actual.version) {
    lines.push(`  version: 清单是 ${String(expected.version)}，代码是 ${String(actual.version)}`)
  }
  return lines.length > 0 ? lines.join('\n') : '  内容有差异，但没有可归类的字段'
}

const main = () => {
  const write = process.argv.includes('--write')
  const manifest = buildManifest()
  const rendered = format(manifest)

  if (write) {
    writeFileSync(MANIFEST, rendered)
    const routeCount = manifest.routes.length
    const enumCount = Object.keys(manifest.enums).length
    console.log(
      `已写入 ${path.relative(ROOT, MANIFEST)}：${enumCount} 组字面量，${routeCount} 条路由`
    )
    return
  }

  let current
  try {
    current = JSON.parse(readFileSync(MANIFEST, 'utf8'))
  } catch (error) {
    console.error(`读不出 ${path.relative(ROOT, MANIFEST)}：${error.message}`)
    console.error('先运行 node scripts/check-protocol-contract.mjs --write')
    process.exit(1)
  }
  if (format(current) === rendered) {
    console.log(
      `协议清单一致：${Object.keys(manifest.enums).length} 组字面量，${manifest.routes.length} 条路由`
    )
    return
  }
  console.error('conformance/protocol-manifest.json 与代码不一致：')
  console.error(describeDiff(manifest, current))
  console.error('改动协议或路由后运行 node scripts/check-protocol-contract.mjs --write')
  process.exit(1)
}

main()
