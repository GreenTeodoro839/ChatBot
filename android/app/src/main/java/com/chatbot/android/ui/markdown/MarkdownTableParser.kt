package com.chatbot.android.ui.markdown

import com.chatbot.android.ui.markdown.MarkdownBlock.Table
import com.chatbot.android.ui.markdown.MarkdownBlock.TableAlignment

/**
 * GFM 管道表格的行级识别，行为对齐 Web 的 `micromark-extension-gfm`：
 *
 * - 表头行后面紧跟一行分隔行（`|---|:---:|---:|`），并且两行的单元格数相同，才是表格。
 * - 单元格按没有被转义的 `|` 切开，首尾的空白去掉；最外层的 `|` 可选。
 *   `\|` 是单元格里的字面管道，转义留给行内解析处理。
 * - 每个分隔单元格是 `:?-+:?`，两端的 `:` 决定对齐。
 * - 单元格数不足的补空、多出的截掉（GFM 表格体的一行可以不够或超出表头）。
 */

private val DELIMITER_CELL = Regex("""^:?-+:?$""")

/** 把一行拆成单元格：按没有转义的 `|` 切开，去掉首尾空白和最外层可选的 `|`。 */
internal fun splitTableCells(line: String): List<String> {
    val cuts = IntArray(line.length)
    var count = 0
    var i = 0
    while (i < line.length) {
        when (line[i]) {
            // `\|`：转义的管道不是分隔符。
            '\\' -> i += 2

            // 行内代码里的管道不是分隔符：跳到配对的反引号串之后。找不到配对时反引号只是普通字符。
            '`' -> {
                val run = backtickRun(line, i)
                val close = closingBackticks(line, i + run, run)
                i = if (close < 0) i + run else close + run
            }

            '|' -> {
                cuts[count++] = i
                i++
            }

            else -> i++
        }
    }

    val cells = ArrayList<String>(count + 1)
    var from = 0
    for (k in 0 until count) {
        cells += line.substring(from, cuts[k]).trim()
        from = cuts[k] + 1
    }
    cells += line.substring(from).trim()

    val firstPipe = line.indexOfFirst { !it.isWhitespace() }
    if (count > 0 && cells.size > 1 && cuts[0] == firstPipe) cells.removeAt(0)
    val lastPipe = line.indexOfLast { !it.isWhitespace() }
    if (count > 0 && cells.size > 1 && cuts[count - 1] == lastPipe) cells.removeAt(cells.lastIndex)
    if (cells.isEmpty()) cells += ""
    return cells
}

/** 分隔行给出的各列对齐；不是分隔行（单元格里有 `:?-+:?` 以外的东西，或行里没有 `|`）时返回 null。 */
internal fun parseTableDelimiter(line: String): List<TableAlignment>? {
    if (!line.contains('|')) return null
    val alignments = ArrayList<TableAlignment>(4)
    for (cell in splitTableCells(line)) {
        if (!DELIMITER_CELL.matches(cell)) return null
        val start = cell.startsWith(':')
        val end = cell.endsWith(':')
        alignments += when {
            start && end -> TableAlignment.CENTER
            end -> TableAlignment.END
            else -> TableAlignment.START
        }
    }
    return alignments
}

/** 表头行。 */
private class TableHeader(val cells: List<String>, val alignments: List<TableAlignment>)

/** [lines] 的 [index] 行是表头、并且下一行是分隔行时返回它，否则返回 null。 */
private fun matchTableHeader(lines: List<String>, index: Int): TableHeader? {
    if (index + 1 >= lines.size) return null
    val header = lines[index]
    if (header.isBlank()) return null
    val alignments = parseTableDelimiter(lines[index + 1]) ?: return null
    val cells = splitTableCells(header)
    if (cells.size != alignments.size) return null
    return TableHeader(cells, alignments)
}

/** [lines] 的 [index] 行开始是不是表格（表头加分隔行）。 */
internal fun isTableStart(lines: List<String>, index: Int): Boolean = matchTableHeader(lines, index) != null

/**
 * 从 [lines] 的 [index]（表头行）起读出整个表格，返回它后面的第一行的下标。
 * 表格在第一个空行或者别的块的开头处结束，中间的每一行都是一行单元格。
 */
internal fun readTable(lines: List<String>, index: Int, isBlockBoundary: (String) -> Boolean): Pair<Table, Int> {
    val header = matchTableHeader(lines, index) ?: throw IllegalArgumentException("第 $index 行不是表头")
    val rows = ArrayList<List<String>>()
    var i = index + 2
    while (i < lines.size && !lines[i].isBlank() && !isBlockBoundary(lines[i])) {
        rows += fitTableRow(splitTableCells(lines[i]), header.cells.size)
        i++
    }
    return Table(header.cells, header.alignments, rows, closed = true) to i
}

/** 单元格数补齐或截到 [columns] 个。 */
internal fun fitTableRow(cells: List<String>, columns: Int): List<String> = when {
    cells.size == columns -> cells
    cells.size > columns -> cells.take(columns)
    else -> cells + List(columns - cells.size) { "" }
}

private fun backtickRun(text: String, start: Int): Int {
    var count = 0
    while (start + count < text.length && text[start + count] == '`') count++
    return count
}

/** 从 [from] 起找一段长度恰好为 [length] 的反引号串，跳过被反斜杠转义的那个；没有时返回 -1。 */
private fun closingBackticks(text: String, from: Int, length: Int): Int {
    var i = from
    while (i < text.length) {
        if (text[i] == '\\' && i + 1 < text.length) {
            i += 2
        } else if (text[i] == '`') {
            val run = backtickRun(text, i)
            if (run == length) return i
            i += run
        } else {
            i++
        }
    }
    return -1
}

/**
 * 把表格还原成 GFM Markdown：表头、带对齐的分隔行、各行单元格。
 * 单元格里没有转义的管道一律写成 `\|`，包括行内代码里的（GFM 的要求），贴回去还是同一张表。
 */
internal fun tableToMarkdown(table: Table): String {
    val lines = ArrayList<String>(table.rows.size + 2)
    lines += markdownRow(table.headers)
    lines += table.alignments.joinToString(" | ", prefix = "| ", postfix = " |") { alignment ->
        when (alignment) {
            TableAlignment.START -> "---"
            TableAlignment.CENTER -> ":-:"
            TableAlignment.END -> "---:"
        }
    }
    for (row in table.rows) lines += markdownRow(row)
    return lines.joinToString("\n")
}

private fun markdownRow(cells: List<String>): String =
    cells.joinToString(" | ", prefix = "| ", postfix = " |", transform = ::escapePipes)

/** 把没有转义的 `|` 写成 `\|`；已经转义的 `\|` 保持原样，`\\` 算一个转义的反斜杠，它后面的管道照样转义。 */
private fun escapePipes(cell: String): String {
    val out = StringBuilder(cell.length + 4)
    var i = 0
    while (i < cell.length) {
        val c = cell[i]
        if (c == '\\' && i + 1 < cell.length) {
            out.append(c).append(cell[i + 1])
            i += 2
        } else if (c == '|') {
            out.append("\\|")
            i++
        } else {
            out.append(c)
            i++
        }
    }
    return out.toString()
}
