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
 * 以空行结尾、且不在围栏代码块里面的前缀已经定型：后面的文字不可能再改写它里面的块
 * （只有围栏能跨过空行）。于是把它冻结起来只解析一次，每帧只切空行之后的那一小段。
 * 结果与对全文调用 [MarkdownBlockSplitter.split] 逐块相同；未变的块沿用上一次的实例，
 * Compose 据此跳过重组。结束后再调一次 `split(text, isStreaming = false)` 得到最终结果。
 */
class StreamingMarkdownSplitter {
    private var scanned = ""
    private var prefixEnd = 0
    private var frozenEnd = 0
    private var scanEnd = 0
    private var fence: FenceInfo? = null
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
            val open = fence
            if (open == null) {
                if (line.isBlank()) {
                    prefixEnd = lineEnd + 1
                } else {
                    matchFence(line)?.let { fence = it }
                }
            } else if (isClosingFence(line, open)) {
                fence = null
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
                is MarkdownBlock.Paragraph,
                is MarkdownBlock.BlockQuote,
                is MarkdownBlock.BulletList,
                is MarkdownBlock.OrderedList
                -> !lastLineBlank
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

            val paragraphLines = ArrayList<String>()
            paragraphLines.add(line)
            i++
            while (i < lines.size) {
                val next = lines[i]
                if (next.isBlank() || startsNewBlock(next)) break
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

            is MarkdownBlock.Paragraph -> {
                if (!last.closed && !isBlockStart(partial)) {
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

                    !last.closed && !isBlockStart(partial) -> blocks[blocks.lastIndex] =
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
                    !last.closed && !isBlockStart(partial) -> {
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

                    !last.closed && !isBlockStart(partial) -> {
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

            MarkdownBlock.ThematicBreak -> blocks.add(provisionalBlock(partial))
        }
    }
}

private fun withClosed(block: MarkdownBlock, closed: Boolean): MarkdownBlock = when (block) {
    is MarkdownBlock.Paragraph -> block.copy(closed = closed)
    is MarkdownBlock.Heading -> block.copy(closed = closed)
    is MarkdownBlock.CodeBlock -> block.copy(closed = closed)
    is MarkdownBlock.BlockQuote -> block.copy(closed = closed)
    is MarkdownBlock.BulletList -> block.copy(closed = closed)
    is MarkdownBlock.OrderedList -> block.copy(closed = closed)
    MarkdownBlock.ThematicBreak -> block
}

// ---------------------------------------------------------------------------
// 行级识别
// ---------------------------------------------------------------------------

private class FenceInfo(val marker: Char, val length: Int, val language: String?)

private class HeadingInfo(val level: Int, val text: String)

private class OrderedItemInfo(val number: Int, val text: String)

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
    isThematicBreak(line) || isBlockStart(line)

/**
 * 末尾半行是否是确定的块开头。
 *
 * 只收字符已经足够、后续追加内容不会改变块类型的写法（` ``` `、`# `、`> `、`- `、`1. `）；
 * 主题分隔线 `---` 不在内，因为它随时可能变成 `---x` 这样的正文。
 */
private fun isBlockStart(line: String): Boolean =
    matchFence(line) != null ||
        isQuoteLine(line) ||
        matchHeading(line, requireSpace = true) != null ||
        matchBulletItem(line) != null ||
        matchOrderedItem(line) != null

private fun provisionalBlock(line: String): MarkdownBlock {
    matchFence(line)?.let { return MarkdownBlock.CodeBlock(it.language, "", closed = false) }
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
