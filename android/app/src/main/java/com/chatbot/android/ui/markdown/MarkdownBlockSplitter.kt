package com.chatbot.android.ui.markdown

import com.chatbot.android.domain.stripPartialCitation

/**
 * 把助手正文切成顶层 [MarkdownBlock]。
 *
 * 流式约束：一个块是否闭合只由「已经换行结束的行」决定，末尾还没写完的那一行
 * 只会延续或追加在最后一个块上。因此流式期间所有 `closed == true` 的块在后续
 * 快照里保持不变（可以逐块 `==` 比较），Compose 用稳定 key 就能跳过重组。
 *
 * 未闭合的围栏代码块在流式时立刻按 CodeBlock 输出，不会先闪成段落。
 *
 * 块级公式（`$$ … $$`、`\[ … \]`）与围栏一样可以跨过空行，见 [matchMathOpen]；
 * GFM 表格在空行或别的块的开头处结束，见 [readTable]。
 */
object MarkdownBlockSplitter {

    fun split(markdown: String, isStreaming: Boolean): List<MarkdownBlock> {
        val text = prepare(markdown, isStreaming)
        if (text.isEmpty()) return emptyList()
        return parse(text, isStreaming)
    }

    /** 换行统一成 `\n`；流式时隐藏末尾写了一半的 `[citation:...`，避免半截标记闪现。 */
    internal fun prepare(markdown: String, isStreaming: Boolean): String {
        val normalized = markdown.replace("\r\n", "\n").replace('\r', '\n')
        return if (isStreaming) stripPartialCitation(normalized) else normalized
    }

    /** 切分已经由 [prepare] 处理过的文本。 */
    internal fun parse(text: String, isStreaming: Boolean): List<MarkdownBlock> =
        if (text.isEmpty()) emptyList() else Parser(text, isStreaming).parse()
}

/**
 * 流式期间的增量切分：末尾还在增长的文本每帧都要重新切分，全长重切会越来越慢。
 *
 * 以空行结尾、且不在围栏代码块和多行公式里面的前缀已经定型：后面的文字不可能再改写
 * 它里面的块（只有围栏和公式能跨过空行）。于是把它冻结起来只解析一次，每帧只切空行之后的那一小段。
 * 结果与对全文调用 [MarkdownBlockSplitter.split] 逐块相同；未变的块沿用上一次的实例，
 * Compose 据此跳过重组。结束后再调一次 `split(text, isStreaming = false)` 得到最终结果。
 */
class StreamingMarkdownSplitter {
    private var scanned = ""
    private var prefixEnd = 0
    private var frozenEnd = 0
    private var scanEnd = 0
    private var fence: FenceInfo? = null
    /** 没有闭合的多行公式；单行公式当行就结束，不记在这里。 */
    private var math: MathOpen? = null
    private val frozen = ArrayList<MarkdownBlock>()
    private var last = emptyList<MarkdownBlock>()

    fun split(markdown: String, isStreaming: Boolean): List<MarkdownBlock> {
        if (!isStreaming) {
            last = MarkdownBlockSplitter.split(markdown, isStreaming = false)
            return last
        }
        val text = MarkdownBlockSplitter.prepare(markdown, isStreaming = false)
        // 文本不是在原来的基础上变长（换了内容或变短）时从头再来。
        if (text.length < scanEnd || !text.regionMatches(0, scanned, 0, scanEnd)) {
            reset()
        }

        var i = scanEnd
        while (true) {
            val lineEnd = text.indexOf('\n', i)
            // 最后一行还没换行，它随时会变，等写完再看。
            if (lineEnd < 0) break
            val line = text.substring(i, lineEnd)
            val openFence = fence
            val openMath = math
            if (openFence == null && openMath == null) {
                if (line.isBlank()) {
                    prefixEnd = lineEnd + 1
                } else {
                    matchFence(line)?.let { fence = it }
                    matchMathOpen(line)?.let { if (!it.singleLine) math = it }
                }
            } else if (openFence != null) {
                if (isClosingFence(line, openFence)) fence = null
            } else if (openMath != null && isMathClose(line, openMath)) {
                math = null
            }
            i = lineEnd + 1
        }
        scanEnd = i

        if (prefixEnd > frozenEnd) {
            frozen += MarkdownBlockSplitter.parse(text.substring(frozenEnd, prefixEnd), false)
            frozenEnd = prefixEnd
        }
        val tail = MarkdownBlockSplitter.prepare(text.substring(prefixEnd), isStreaming = true)

        val result = ArrayList<MarkdownBlock>(frozen.size + 4)
        result += frozen
        result += MarkdownBlockSplitter.parse(tail, true)
        last = stabilized(result, last)
        scanned = text
        return last
    }

    private fun reset() {
        scanned = ""
        prefixEnd = 0
        frozenEnd = 0
        scanEnd = 0
        fence = null
        math = null
        frozen.clear()
    }

    /** 与上一次相同位置的块相等时沿用旧实例，内容未变的块就不会触发重组。 */
    private fun stabilized(
        blocks: ArrayList<MarkdownBlock>,
        previous: List<MarkdownBlock>,
    ): List<MarkdownBlock> {
        var identical = blocks.size == previous.size
        for (index in blocks.indices) {
            val old = previous.getOrNull(index)
            val block = blocks[index]
            if (old === block) continue
            identical = false
            if (old == block) blocks[index] = old
        }
        return if (identical) previous else blocks
    }
}

private class Parser(
    private val text: String,
    private val streaming: Boolean,
) {

    fun parse(): List<MarkdownBlock> {
        val endsWithNewline = text.endsWith('\n')
        val rawLines = text.split('\n')
        val completeLines: List<String>
        val partialLine: String?
        if (streaming && !endsWithNewline) {
            completeLines = rawLines.dropLast(1)
            partialLine = rawLines.last()
        } else {
            completeLines = if (endsWithNewline) rawLines.dropLast(1) else rawLines
            partialLine = null
        }

        val blocks = parseLines(completeLines).toMutableList()
        if (blocks.isNotEmpty()) {
            val last = blocks.last()
            val lastLineBlank = completeLines.lastOrNull()?.isBlank() == true
            val open = streaming && when (last) {
                is MarkdownBlock.CodeBlock -> !last.closed
                is MarkdownBlock.MathBlock -> !last.closed
                is MarkdownBlock.Paragraph,
                is MarkdownBlock.BlockQuote,
                is MarkdownBlock.BulletList,
                is MarkdownBlock.OrderedList,
                is MarkdownBlock.Table
                -> !lastLineBlank
                // 独占一行的图片换行之后就定了。
                is MarkdownBlock.Image -> false
                is MarkdownBlock.Heading -> false
                MarkdownBlock.ThematicBreak -> false
            }
            blocks[blocks.lastIndex] = withClosed(last, !open)
        }
        if (partialLine != null) {
            appendPartial(blocks, partialLine)
        }
        return blocks
    }

    private fun parseLines(lines: List<String>): List<MarkdownBlock> {
        val blocks = ArrayList<MarkdownBlock>()
        var i = 0
        while (i < lines.size) {
            val line = lines[i]
            if (line.isBlank()) {
                i++
                continue
            }

            val fence = matchFence(line)
            if (fence != null) {
                val codeLines = ArrayList<String>()
                var j = i + 1
                var closed = false
                while (j < lines.size) {
                    if (isClosingFence(lines[j], fence)) {
                        closed = true
                        j++
                        break
                    }
                    codeLines.add(lines[j])
                    j++
                }
                blocks.add(
                    MarkdownBlock.CodeBlock(
                        language = fence.language,
                        code = codeLines.joinToString("\n"),
                        closed = closed,
                    )
                )
                i = j
                continue
            }

            val math = matchMathOpen(line)
            if (math != null) {
                if (math.singleLine) {
                    blocks.add(MarkdownBlock.MathBlock(math.latex, closed = true))
                    i++
                    continue
                }
                val body = ArrayList<String>()
                if (math.latex.isNotEmpty()) body.add(math.latex)
                var j = i + 1
                var closed = false
                while (j < lines.size) {
                    if (isMathClose(lines[j], math)) {
                        closed = true
                        j++
                        break
                    }
                    body.add(lines[j])
                    j++
                }
                blocks.add(MarkdownBlock.MathBlock(body.joinToString("\n").trim(), closed = closed))
                i = j
                continue
            }

            if (isThematicBreak(line)) {
                blocks.add(MarkdownBlock.ThematicBreak)
                i++
                continue
            }

            val heading = matchHeading(line, requireSpace = false)
            if (heading != null) {
                blocks.add(MarkdownBlock.Heading(heading.level, heading.text, closed = true))
                i++
                continue
            }

            if (isQuoteLine(line)) {
                val quoteLines = ArrayList<String>()
                while (i < lines.size && isQuoteLine(lines[i])) {
                    quoteLines.add(stripQuoteMarker(lines[i]))
                    i++
                }
                blocks.add(
                    MarkdownBlock.BlockQuote(quoteLines.joinToString("\n"), closed = true)
                )
                continue
            }

            val bullet = matchBulletItem(line)
            if (bullet != null) {
                val items = ArrayList<String>()
                items.add(bullet)
                i++
                while (i < lines.size) {
                    val next = matchBulletItem(lines[i]) ?: break
                    items.add(next)
                    i++
                }
                blocks.add(MarkdownBlock.BulletList(items, closed = true))
                continue
            }

            val ordered = matchOrderedItem(line)
            if (ordered != null) {
                val start = ordered.number
                val items = ArrayList<String>()
                items.add(ordered.text)
                i++
                while (i < lines.size) {
                    val next = matchOrderedItem(lines[i]) ?: break
                    items.add(next.text)
                    i++
                }
                blocks.add(MarkdownBlock.OrderedList(start, items, closed = true))
                continue
            }

            val image = matchImageLine(line)
            if (image != null) {
                blocks.add(MarkdownBlock.Image(image.alt, image.src, closed = true))
                i++
                continue
            }

            if (isTableStart(lines, i)) {
                val (table, next) = readTable(lines, i) { startsNewBlock(it) }
                blocks.add(table)
                i = next
                continue
            }

            val paragraphLines = ArrayList<String>()
            paragraphLines.add(line)
            i++
            while (i < lines.size) {
                val next = lines[i]
                // 表格可以接在段落后面（不用空行隔开），所以这里要看下一行是不是分隔行。
                if (next.isBlank() || startsNewBlock(next) || isTableStart(lines, i)) break
                paragraphLines.add(next)
                i++
            }
            blocks.add(MarkdownBlock.Paragraph(paragraphLines.joinToString("\n"), closed = true))
        }
        return blocks
    }

    /** 把末尾还没换行的那一行接到最后一个块上，或者作为新的、必然未闭合的块追加。 */
    private fun appendPartial(blocks: MutableList<MarkdownBlock>, partial: String) {
        if (partial.isBlank()) return
        if (blocks.isEmpty()) {
            blocks.add(provisionalBlock(partial))
            return
        }
        val last = blocks.last()
        when (last) {
            is MarkdownBlock.CodeBlock -> {
                if (last.closed) {
                    blocks.add(provisionalBlock(partial))
                } else {
                    val code = if (last.code.isEmpty()) partial else last.code + "\n" + partial
                    blocks[blocks.lastIndex] = last.copy(code = code, closed = false)
                }
            }

            // 没闭合的公式把这一行接成新的一行内容；闭合行也要等换行之后才算数，
            // 因为 `$$` 后面还可能跟着字，那就不是闭合行了。
            is MarkdownBlock.MathBlock -> {
                if (last.closed) {
                    blocks.add(provisionalBlock(partial))
                } else {
                    val latex = if (last.latex.isEmpty()) partial else last.latex + "\n" + partial
                    blocks[blocks.lastIndex] = last.copy(latex = latex, closed = false)
                }
            }

            // 还在长的表格把这一行接成新的一行；确定的块开头会结束表格。
            is MarkdownBlock.Table -> {
                if (!last.closed && !isBlockStart(partial, complete = false)) {
                    val columns = last.headers.size
                    blocks[blocks.lastIndex] = last.copy(
                        rows = last.rows + listOf(fitTableRow(splitTableCells(partial), columns)),
                        closed = false,
                    )
                } else {
                    blocks[blocks.lastIndex] = withClosed(last, true)
                    blocks.add(provisionalBlock(partial))
                }
            }

            is MarkdownBlock.Paragraph -> {
                if (!last.closed && !isBlockStart(partial, complete = false)) {
                    blocks[blocks.lastIndex] = last.copy(text = last.text + "\n" + partial)
                } else {
                    blocks[blocks.lastIndex] = withClosed(last, true)
                    blocks.add(provisionalBlock(partial))
                }
            }

            is MarkdownBlock.BlockQuote -> {
                when {
                    !last.closed && isQuoteLine(partial) -> blocks[blocks.lastIndex] =
                        last.copy(text = last.text + "\n" + stripQuoteMarker(partial))

                    !last.closed && !isBlockStart(partial, complete = false) -> blocks[blocks.lastIndex] =
                        last.copy(text = last.text + "\n" + partial)

                    else -> {
                        blocks[blocks.lastIndex] = withClosed(last, true)
                        blocks.add(provisionalBlock(partial))
                    }
                }
            }

            is MarkdownBlock.BulletList -> {
                val item = if (!last.closed) matchBulletItem(partial) else null
                when {
                    item != null -> blocks[blocks.lastIndex] = last.copy(items = last.items + item)
                    !last.closed && !isBlockStart(partial, complete = false) -> {
                        val continued = last.items.last() + "\n" + partial.trimStart()
                        blocks[blocks.lastIndex] = last.copy(
                            items = last.items.dropLast(1) + continued
                        )
                    }

                    else -> {
                        blocks[blocks.lastIndex] = withClosed(last, true)
                        blocks.add(provisionalBlock(partial))
                    }
                }
            }

            is MarkdownBlock.OrderedList -> {
                val item = if (!last.closed) matchOrderedItem(partial) else null
                when {
                    item != null -> blocks[blocks.lastIndex] =
                        last.copy(items = last.items + item.text)

                    !last.closed && !isBlockStart(partial, complete = false) -> {
                        val continued = last.items.last() + "\n" + partial.trimStart()
                        blocks[blocks.lastIndex] = last.copy(
                            items = last.items.dropLast(1) + continued
                        )
                    }

                    else -> {
                        blocks[blocks.lastIndex] = withClosed(last, true)
                        blocks.add(provisionalBlock(partial))
                    }
                }
            }

            is MarkdownBlock.Heading -> blocks.add(provisionalBlock(partial))

            is MarkdownBlock.Image -> blocks.add(provisionalBlock(partial))

            MarkdownBlock.ThematicBreak -> blocks.add(provisionalBlock(partial))
        }
    }
}

private fun withClosed(block: MarkdownBlock, closed: Boolean): MarkdownBlock = when (block) {
    is MarkdownBlock.Paragraph -> block.copy(closed = closed)
    is MarkdownBlock.Heading -> block.copy(closed = closed)
    is MarkdownBlock.CodeBlock -> block.copy(closed = closed)
    is MarkdownBlock.MathBlock -> block.copy(closed = closed)
    is MarkdownBlock.Table -> block.copy(closed = closed)
    is MarkdownBlock.BlockQuote -> block.copy(closed = closed)
    is MarkdownBlock.BulletList -> block.copy(closed = closed)
    is MarkdownBlock.OrderedList -> block.copy(closed = closed)
    is MarkdownBlock.Image -> block.copy(closed = closed)
    MarkdownBlock.ThematicBreak -> block
}

// ---------------------------------------------------------------------------
// 行级识别
// ---------------------------------------------------------------------------

private class FenceInfo(val marker: Char, val length: Int, val language: String?)

private class HeadingInfo(val level: Int, val text: String)

private class OrderedItemInfo(val number: Int, val text: String)

internal class ImageInfo(val alt: String, val src: String)

private val FENCE_OPEN = Regex("^ {0,3}(`{3,}|~{3,})(.*)$")
private val HEADING = Regex("^ {0,3}(#{1,6})(?:[ \\t]+(.*?))?[ \\t]*$")
private val THEMATIC_BREAK = Regex("^ {0,3}([-*_])(?:[ \\t]*\\1){2,}[ \\t]*$")
private val QUOTE_LINE = Regex("^ {0,3}>")
private val QUOTE_MARKER = Regex("^ {0,3}>[ \\t]?")
private val BULLET_ITEM = Regex("^ {0,3}[-*+][ \\t]+(.*)$")
private val ORDERED_ITEM = Regex("^ {0,3}(\\d{1,9})[.)][ \\t]+(.*)$")
private val CLOSING_HASHES = Regex("[ \\t]+#+[ \\t]*$")

private fun matchFence(line: String): FenceInfo? {
    val match = FENCE_OPEN.find(line) ?: return null
    val run = match.groupValues[1]
    val info = match.groupValues[2].trim()
    // 反引号围栏的信息串里不能再出现反引号。
    if (run[0] == '`' && info.contains('`')) return null
    val language = info.takeWhile { !it.isWhitespace() }.takeIf { it.isNotEmpty() }
    return FenceInfo(run[0], run.length, language)
}

private fun isClosingFence(line: String, fence: FenceInfo): Boolean {
    val trimmed = line.trimStart()
    if (line.length - trimmed.length > 3) return false
    if (trimmed.isEmpty() || trimmed[0] != fence.marker) return false
    var count = 0
    while (count < trimmed.length && trimmed[count] == fence.marker) count++
    if (count < fence.length) return false
    return trimmed.substring(count).isBlank()
}

private fun matchHeading(line: String, requireSpace: Boolean): HeadingInfo? {
    val match = HEADING.find(line) ?: return null
    val level = match.groupValues[1].length
    if (requireSpace) {
        val afterHashes = line.trimStart().getOrNull(level)
        if (afterHashes != ' ' && afterHashes != '\t') return null
    }
    var content = match.groupValues[2].trimEnd()
    if (content.isNotEmpty() && content.all { it == '#' }) {
        content = ""
    } else {
        content = content.replace(CLOSING_HASHES, "").trimEnd()
    }
    return HeadingInfo(level, content)
}

private fun isThematicBreak(line: String): Boolean = THEMATIC_BREAK.matches(line)

private fun isQuoteLine(line: String): Boolean = QUOTE_LINE.containsMatchIn(line)

private fun stripQuoteMarker(line: String): String = line.replaceFirst(QUOTE_MARKER, "")

private fun matchBulletItem(line: String): String? =
    BULLET_ITEM.find(line)?.groupValues?.get(1)

private fun matchOrderedItem(line: String): OrderedItemInfo? {
    val match = ORDERED_ITEM.find(line) ?: return null
    val number = match.groupValues[1].toIntOrNull() ?: return null
    return OrderedItemInfo(number, match.groupValues[2])
}

/** 完整的一行是否开启了新块（段落遇到它就结束）。 */
private fun startsNewBlock(line: String): Boolean =
    isThematicBreak(line) || isBlockStart(line, complete = true)

/**
 * 这一行是否开启了新块。
 *
 * [complete] 为 true 时是一整行：围栏、引用、标题、列表项、块级公式都算，段落遇到它们就结束。
 * 段落遇到表头加分隔行也结束，那个要看两行，由调用处用 [isTableStart] 另行判断。
 *
 * [complete] 为 false 时是流式末尾还没写完的半行，只收字符已经足够、后续追加内容不会改变
 * 块类型的写法（` ``` `、`# `、`> `、`- `、`1. `、`\[`）。主题分隔线 `---` 不在内，因为它
 * 随时可能变成 `---x` 这样的正文；`$$` 开头的也不在内，因为 `$$ E = mc^2 $$` 后面再跟几个字
 * 就成了段落里的一行，要等这一行换行之后才能定。独占一行的图片也是这样：`![a](b.png)` 后面
 * 再跟几个字就成了段落里的一行，所以半行不把它当成新块的开头。
 */
private fun isBlockStart(line: String, complete: Boolean): Boolean =
    matchFence(line) != null ||
        isQuoteLine(line) ||
        matchHeading(line, requireSpace = true) != null ||
        matchBulletItem(line) != null ||
        matchOrderedItem(line) != null ||
        (complete && matchImageLine(line) != null) ||
        (if (complete) matchMathOpen(line) != null else isSettledMathStart(line))

/**
 * 这一整行只有一张图片（`![alt](src)`，可以带标题）时返回它的说明和地址。
 * 地址两边的尖括号去掉、标题丢掉；CommonMark 规定不带尖括号的地址里不能有空白。
 */
internal fun matchImageLine(line: String): ImageInfo? {
    val text = line.trimEnd()
    var start = 0
    while (start < 4 && start < text.length && text[start] == ' ') start++
    if (start > 3 || !text.startsWith("![", start)) return null
    val altEnd = closingBracket(text, start + 2, '[', ']') ?: return null
    val openParen = altEnd + 1
    if (openParen >= text.length || text[openParen] != '(') return null
    val closeParen = closingBracket(text, openParen + 1, '(', ')') ?: return null
    // 右括号后面不能再有字，否则这一行不是只有一张图片。
    if (text.substring(closeParen + 1).isNotBlank()) return null
    // 括号里是「地址 可选的标题」。地址可以用尖括号包起来（里面允许空白），不包时到第一个空白为止。
    val inner = text.substring(openParen + 1, closeParen).trim()
    val source: String
    val title: String
    if (inner.startsWith("<")) {
        val close = inner.indexOf('>')
        if (close == -1) return null
        source = inner.substring(1, close)
        title = inner.substring(close + 1).trim()
        if (source.isEmpty() || source.any { it == '<' || it == '>' }) return null
    } else {
        val space = inner.indexOfFirst { it == ' ' || it == '\t' }
        source = if (space == -1) inner else inner.substring(0, space)
        title = if (space == -1) "" else inner.substring(space).trim()
    }
    if (source.isEmpty()) return null
    if (title.isNotEmpty()) {
        val validTitle = (title.first() == '"' && title.last() == '"') ||
            (title.first() == '\'' && title.last() == '\'') ||
            (title.first() == '(' && title.last() == ')')
        if (title.length < 2 || !validTitle) return null
    }
    return ImageInfo(alt = text.substring(start + 2, altEnd), src = source)
}

/** 从 [from] 起找到与 [open] 配对的那一个 [close] 的下标；转义的字符和嵌套的同名括号都跳过。 */
private fun closingBracket(text: String, from: Int, open: Char, close: Char): Int? {
    var depth = 0
    var index = from
    while (index < text.length) {
        when (text[index]) {
            '\\' -> index += 2
            open -> {
                depth++
                index++
            }

            close -> {
                if (depth == 0) return index
                depth--
                index++
            }

            else -> index++
        }
    }
    return null
}

private fun provisionalBlock(line: String): MarkdownBlock {
    // 写完的图片写法先按图片显示；这一行后面再跟字时会改回段落，所以它还没闭合。
    matchImageLine(line)?.let { return MarkdownBlock.Image(it.alt, it.src, closed = false) }
    matchFence(line)?.let { return MarkdownBlock.CodeBlock(it.language, "", closed = false) }
    // 半行公式一律先当没闭合的公式显示；它后面再跟字变成段落时，这个块还没闭合，可以改。
    matchMathOpen(line)?.let { return MarkdownBlock.MathBlock(it.latex, closed = false) }
    matchHeading(line, requireSpace = true)?.let {
        return MarkdownBlock.Heading(it.level, it.text, closed = false)
    }
    if (isQuoteLine(line)) {
        return MarkdownBlock.BlockQuote(stripQuoteMarker(line), closed = false)
    }
    matchBulletItem(line)?.let {
        return MarkdownBlock.BulletList(listOf(it), closed = false)
    }
    matchOrderedItem(line)?.let {
        return MarkdownBlock.OrderedList(it.number, listOf(it.text), closed = false)
    }
    return MarkdownBlock.Paragraph(line, closed = false)
}
