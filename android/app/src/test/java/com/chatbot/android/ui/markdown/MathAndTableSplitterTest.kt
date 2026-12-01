package com.chatbot.android.ui.markdown

import com.chatbot.android.ui.markdown.MarkdownBlock.BlockQuote
import com.chatbot.android.ui.markdown.MarkdownBlock.BulletList
import com.chatbot.android.ui.markdown.MarkdownBlock.CodeBlock
import com.chatbot.android.ui.markdown.MarkdownBlock.Heading
import com.chatbot.android.ui.markdown.MarkdownBlock.MathBlock
import com.chatbot.android.ui.markdown.MarkdownBlock.OrderedList
import com.chatbot.android.ui.markdown.MarkdownBlock.Paragraph
import com.chatbot.android.ui.markdown.MarkdownBlock.Table
import com.chatbot.android.ui.markdown.MarkdownBlock.TableAlignment
import com.chatbot.android.ui.markdown.MarkdownBlock.TableAlignment.CENTER
import com.chatbot.android.ui.markdown.MarkdownBlock.TableAlignment.END
import com.chatbot.android.ui.markdown.MarkdownBlock.TableAlignment.START
import com.chatbot.android.ui.markdown.MarkdownBlock.ThematicBreak
import kotlin.random.Random
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/** 块级公式与 GFM 表格的切分：定稿时怎么切、流式中每个前缀怎么切。 */
class MathAndTableSplitterTest {

    private fun split(markdown: String, streaming: Boolean = false): List<MarkdownBlock> =
        MarkdownBlockSplitter.split(markdown, streaming)

    // -----------------------------------------------------------------------
    // 块级公式
    // -----------------------------------------------------------------------

    @Test
    fun `dollar math on its own lines`() {
        assertEquals(
            listOf(MathBlock("\\frac{1}{2}", closed = true)),
            split("$$\n\\frac{1}{2}\n$$"),
        )
        // 结尾多一个换行不影响。
        assertEquals(
            listOf(MathBlock("\\frac{1}{2}", closed = true)),
            split("$$\n\\frac{1}{2}\n$$\n"),
        )
    }

    @Test
    fun `single-line dollar math is a block`() {
        assertEquals(listOf(MathBlock("E = mc^2", closed = true)), split("$$ E = mc^2 $$"))
        assertEquals(listOf(MathBlock("E = mc^2", closed = true)), split("$\$E = mc^2$$"))
        assertEquals(listOf(MathBlock("E = mc^2", closed = true)), split("  $$ E = mc^2 $$  "))
        // 前后各留一点空白，公式两头的空白去掉。
        assertEquals(listOf(MathBlock("x", closed = true)), split("$$ x $$"))
    }

    @Test
    fun `bracket math on one line and on several lines`() {
        assertEquals(listOf(MathBlock("E = mc^2", closed = true)), split("\\[ E = mc^2 \\]"))
        assertEquals(listOf(MathBlock("x = 1", closed = true)), split("\\[\nx = 1\n\\]"))
        assertEquals(listOf(MathBlock("x", closed = true)), split("\\[x\\]"))
    }

    @Test
    fun `blank lines inside a math block are kept`() {
        assertEquals(listOf(MathBlock("a\n\nb", closed = true)), split("$$\na\n\nb\n$$"))
        assertEquals(
            listOf(MathBlock("\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}", closed = true)),
            split("$$\n\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}\n$$"),
        )
    }

    @Test
    fun `closing fence may be indented and use more dollars than the opening`() {
        assertEquals(listOf(MathBlock("x", closed = true)), split("$$\nx\n   $$"))
        assertEquals(listOf(MathBlock("x", closed = true)), split("$$$\nx\n$$$"))
        assertEquals(listOf(MathBlock("x", closed = true)), split("$$$\nx\n$$$$"))
        // 闭合行的 `$` 不能比开头少：`$$` 那一行只是内容。
        assertEquals(listOf(MathBlock("a\n$$\nb", closed = true)), split("$$$\na\n$$\nb\n$$$"))
    }

    @Test
    fun `math interrupts a paragraph without a blank line`() {
        assertEquals(
            listOf(Paragraph("text", closed = true), MathBlock("x = 1", closed = true)),
            split("text\n$$\nx = 1\n$$"),
        )
        assertEquals(
            listOf(
                Paragraph("text", closed = true),
                MathBlock("E = mc^2", closed = true),
                Paragraph("more", closed = true),
            ),
            split("text\n$$ E = mc^2 $$\nmore"),
        )
        assertEquals(
            listOf(Paragraph("text", closed = true), MathBlock("x", closed = true), Paragraph("more", closed = true)),
            split("text\n\\[x\\]\nmore"),
        )
    }

    @Test
    fun `a line that starts with inline math is still a paragraph`() {
        // 与 Web 一致：行首的 `$\$x$$` 后面还跟着字，是段落里的行内公式，不是块级公式。
        assertEquals(listOf(Paragraph("$\$x$$ 是答案", closed = true)), split("$\$x$$ 是答案"))
        assertEquals(listOf(Paragraph("$$ x $$ text", closed = true)), split("$$ x $$ text"))
        // 行内代码里的 `$$` 也不是。
        assertEquals(listOf(Paragraph("用 `\$\$` 包起来", closed = true)), split("用 `\$\$` 包起来"))
    }

    @Test
    fun `what follows the delimiters on the same line follows the web parser`() {
        // `\[` 之后整行都是公式；`\]` 后面还有字时它不算闭合。
        assertEquals(listOf(MathBlock("x\\] text", closed = true)), split("\\[x\\] text"))
        // `$$` 起始行上带着内容，到下一行闭合。Web 把这一段当作注释不显示，这里当作第一行内容。
        assertEquals(listOf(MathBlock("x = 1", closed = true)), split("$$ x = 1\n$$"))
        // 没等到闭合行时后面的内容都留在公式里。
        assertEquals(listOf(MathBlock("x\n$$ trailing\nafter", closed = true)), split("$$\nx\n$$ trailing\nafter"))
    }

    @Test
    fun `adjacent math blocks and math around other blocks`() {
        assertEquals(
            listOf(MathBlock("x", closed = true), MathBlock("y", closed = true)),
            split("$$\nx\n$$\n$$\ny\n$$"),
        )
        assertEquals(
            listOf(
                Heading(2, "公式", closed = true),
                MathBlock("a^2 + b^2 = c^2", closed = true),
                CodeBlock("py", "print(1)", closed = true),
                MathBlock("z", closed = true),
            ),
            split("## 公式\n\n$$ a^2 + b^2 = c^2 $$\n\n```py\nprint(1)\n```\n\n\\[ z \\]"),
        )
    }

    @Test
    fun `unclosed math in a finished reply counts as closed`() {
        assertEquals(listOf(MathBlock("unclosed", closed = true)), split("$$\nunclosed"))
        assertEquals(listOf(MathBlock("unclosed", closed = true)), split("\\[\nunclosed"))
    }

    @Test
    fun `unclosed streaming math stays open and keeps its blank lines`() {
        assertEquals(listOf(MathBlock("", closed = false)), split("$$", streaming = true))
        assertEquals(listOf(MathBlock("\\fr", closed = false)), split("$$\n\\fr", streaming = true))
        // 中间的空行留着；末尾的空行在闭合之前先去掉。
        assertEquals(listOf(MathBlock("a\n\nb\nc", closed = false)), split("$$\na\n\nb\nc\n", streaming = true))
        // 闭合行还没换行时不算闭合：`$$` 后面还可能跟着字。
        assertEquals(
            listOf(MathBlock("\\frac{1}{2}\n$$", closed = false)),
            split("$$\n\\frac{1}{2}\n$$", streaming = true),
        )
        assertEquals(
            listOf(MathBlock("\\frac{1}{2}", closed = true)),
            split("$$\n\\frac{1}{2}\n$$\n", streaming = true),
        )
    }

    @Test
    fun `streaming single-line math renders as math from the start`() {
        assertEquals(listOf(MathBlock("E = mc", closed = false)), split("$$ E = mc", streaming = true))
        assertEquals(listOf(MathBlock("E = mc^2", closed = false)), split("$$ E = mc^2 $$", streaming = true))
        assertEquals(listOf(MathBlock("E = mc^2", closed = true)), split("$$ E = mc^2 $$\n", streaming = true))
        // 后面再跟字就成了段落里的一行，这个块还没闭合，可以变。
        assertEquals(
            listOf(Paragraph("$$ E = mc^2 $$ 是", closed = false)),
            split("$$ E = mc^2 $$ 是", streaming = true),
        )
    }

    @Test
    fun `streaming bracket math is a settled block start`() {
        assertEquals(listOf(MathBlock("x", closed = false)), split("\\[ x", streaming = true))
        assertEquals(
            listOf(Paragraph("text", closed = true), MathBlock("x", closed = false)),
            split("text\n\\[ x", streaming = true),
        )
    }

    @Test
    fun `streaming dollars after an open paragraph wait for the line break`() {
        // `$$` 后面还可能是 `$\$x$$ 是答案` 那样的段落，所以先接在段落上，换行之后才定成公式。
        assertEquals(listOf(Paragraph("text\n$$", closed = false)), split("text\n$$", streaming = true))
        assertEquals(
            listOf(Paragraph("text", closed = true), MathBlock("", closed = false)),
            split("text\n$$\n", streaming = true),
        )
        assertEquals(listOf(Paragraph("text\n$$ E = mc^2 $$", closed = false)), split("text\n$$ E = mc^2 $$", streaming = true))
    }

    // -----------------------------------------------------------------------
    // GFM 表格
    // -----------------------------------------------------------------------

    @Test
    fun `pipe table with alignments`() {
        assertEquals(
            listOf(
                Table(
                    headers = listOf("a", "b", "c", "d"),
                    alignments = listOf(START, CENTER, END, START),
                    rows = listOf(listOf("1", "2", "3", "4")),
                    closed = true,
                ),
            ),
            split("| a | b | c | d |\n| :--- | :---: | ---: | --- |\n| 1 | 2 | 3 | 4 |"),
        )
    }

    @Test
    fun `outer pipes are optional and cells are trimmed`() {
        val expected = Table(
            headers = listOf("a", "b"),
            alignments = listOf(START, START),
            rows = listOf(listOf("1", "2"), listOf("3", "4")),
            closed = true,
        )
        assertEquals(listOf(expected), split("a | b\n--- | ---\n1 | 2\n3 | 4"))
        assertEquals(listOf(expected), split("| a |  b  |\n|  ---  |  ---  |\n|  1 | 2 |\n| 3 | 4 |"))
        assertEquals(listOf(expected), split("|a|b|\n|-|-|\n|1|2|\n|3|4|"))
    }

    @Test
    fun `escaped pipes and pipes inside code spans do not split cells`() {
        assertEquals(
            listOf(
                Table(
                    headers = listOf("`a | b`", "c"),
                    alignments = listOf(START, START),
                    rows = listOf(listOf("x \\| y", "`p \\| q`"), listOf("a\\|", "`unterminated")),
                    closed = true,
                ),
            ),
            split("| `a | b` | c |\n| --- | --- |\n| x \\| y | `p \\| q` |\n| a\\| | `unterminated |"),
        )
        // 没有配对的反引号时，反引号只是普通字符，管道照常切分。
        assertEquals(listOf("`a", "b", "c"), splitTableCells("| `a | b | c |"))
    }

    @Test
    fun `ragged rows are padded and truncated to the header width`() {
        assertEquals(
            listOf(
                Table(
                    headers = listOf("a", "b"),
                    alignments = listOf(START, END),
                    rows = listOf(listOf("1", "2"), listOf("4", ""), listOf("", "7")),
                    closed = true,
                ),
            ),
            split("| a | b |\n| --- | ---: |\n| 1 | 2 | 3 |\n| 4 |\n|  | 7 |"),
        )
    }

    @Test
    fun `a bad delimiter row leaves a paragraph`() {
        for (delimiter in listOf("|---|:-:|--:|", "| === | === |", "| --- | :-x: |", "| --- | --- | extra")) {
            val markdown = "| a | b |\n$delimiter\n| 1 | 2 |"
            assertEquals(delimiter, listOf(Paragraph(markdown, closed = true)), split(markdown))
        }
        // 没有 `|` 的一行 `---` 是主题分隔线，不是只有一列的分隔行。
        assertEquals(
            listOf(Paragraph("abc", closed = true), ThematicBreak, Paragraph("def", closed = true)),
            split("abc\n---\ndef"),
        )
    }

    @Test
    fun `table interrupts a paragraph and ends at a blank line`() {
        val table = Table(listOf("a"), listOf(START), listOf(listOf("1")), closed = true)
        assertEquals(listOf(Paragraph("text", closed = true), table), split("text\n| a |\n|---|\n| 1 |"))
        assertEquals(
            listOf(table, Paragraph("paragraph", closed = true)),
            split("| a |\n|---|\n| 1 |\n\nparagraph"),
        )
        // 只有空白的行同样结束表格。
        assertEquals(listOf(table, Paragraph("| 3 |", closed = true)), split("| a |\n|---|\n| 1 |\n   \n| 3 |"))
    }

    @Test
    fun `table ends where another block starts`() {
        val table = Table(listOf("a"), listOf(START), listOf(listOf("1")), closed = true)
        assertEquals(listOf(table, Heading(1, "h", closed = true)), split("| a |\n|---|\n| 1 |\n# h"))
        assertEquals(listOf(table, BulletList(listOf("item"), closed = true)), split("| a |\n|---|\n| 1 |\n- item"))
        assertEquals(listOf(table, BlockQuote("q", closed = true)), split("| a |\n|---|\n| 1 |\n> q"))
        assertEquals(listOf(table, CodeBlock(null, "c", closed = true)), split("| a |\n|---|\n| 1 |\n```\nc\n```"))
        assertEquals(listOf(table, ThematicBreak), split("| a |\n|---|\n| 1 |\n---"))
        assertEquals(listOf(table, MathBlock("x", closed = true)), split("| a |\n|---|\n| 1 |\n$$\nx\n$$"))
    }

    @Test
    fun `ordinary lines after the rows are rows`() {
        // 与 GFM 一致：表格体里没有管道的一行是一个单元格的一行，直到空行或别的块。
        assertEquals(
            listOf(Table(listOf("a", "b"), listOf(START, START), listOf(listOf("some text", "")), closed = true)),
            split("| a | b |\n| --- | --- |\nsome text"),
        )
        assertEquals(
            listOf(
                Table(
                    headers = listOf("a"),
                    alignments = listOf(START),
                    rows = listOf(listOf("1"), listOf("**不是一行**"), listOf("indented text")),
                    closed = true,
                ),
            ),
            split("| a |\n|---|\n| 1 |\n**不是一行** | x\n  indented text"),
        )
    }

    @Test
    fun `a list item quote or heading before the delimiter row is not a table`() {
        val rest = Paragraph("---|---\n1|2", closed = true)
        assertEquals(listOf(BulletList(listOf("a | b"), closed = true), rest), split("- a | b\n---|---\n1|2"))
        assertEquals(listOf(OrderedList(1, listOf("a | b"), closed = true), rest), split("1. a | b\n---|---\n1|2"))
        assertEquals(listOf(BlockQuote("a | b", closed = true), rest), split("> a | b\n---|---\n1|2"))
    }

    @Test
    fun `streaming table rows append and the table stays open`() {
        val header = Table(listOf("a"), listOf(START), emptyList(), closed = false)
        assertEquals(listOf(header), split("| a |\n|---|\n", streaming = true))
        assertEquals(listOf(header.copy(rows = listOf(listOf("1")))), split("| a |\n|---|\n| 1 |", streaming = true))
        assertEquals(
            listOf(header.copy(rows = listOf(listOf("1")))),
            split("| a |\n|---|\n| 1 |\n", streaming = true),
        )
        // 还没写完的一行也算一行，所以能看着它一个字一个字长出来。
        assertEquals(
            listOf(header.copy(rows = listOf(listOf("1"), listOf("2")))),
            split("| a |\n|---|\n| 1 |\n| 2", streaming = true),
        )
        assertEquals(
            listOf(header.copy(rows = listOf(listOf("1"), listOf("")))),
            split("| a |\n|---|\n| 1 |\n|", streaming = true),
        )
        // 空行之后才算结束。
        assertEquals(
            listOf(header.copy(rows = listOf(listOf("1"), listOf("2")), closed = true)),
            split("| a |\n|---|\n| 1 |\n| 2 |\n\n", streaming = true),
        )
    }

    @Test
    fun `streaming table yields to a settled block start but not to an unfinished rule`() {
        val rows = listOf(listOf("1"))
        assertEquals(
            listOf(
                Table(listOf("a"), listOf(START), rows, closed = true),
                BulletList(listOf(""), closed = false),
            ),
            split("| a |\n|---|\n| 1 |\n- ", streaming = true),
        )
        // `---` 还可能变成 `---x`，先当作表格的一行。
        assertEquals(
            listOf(Table(listOf("a"), listOf(START), rows + listOf(listOf("---")), closed = false)),
            split("| a |\n|---|\n| 1 |\n---", streaming = true),
        )
        // 表头和分隔行没写完时都还是段落。
        assertEquals(
            listOf(Paragraph("text\n| a |\n|---", closed = false)),
            split("text\n| a |\n|---", streaming = true),
        )
    }

    // -----------------------------------------------------------------------
    // 流式前缀稳定性
    // -----------------------------------------------------------------------

    @Test
    fun `closed blocks stay identical while math and tables stream in`() {
        val document = buildString {
            append("先给公式：\n")
            append("\\[ E = mc^2 \\]\n\n")
            append("$$\n\\begin{aligned}\na &= b \\\\\n\n\\text{中间有空行} \\\\\nc &= d\n\\end{aligned}\n$$\n\n")
            append("一行写完的 $$ a^2 + b^2 = c^2 $$\n\n")
            append("| 名称 | 说明 |\n| :--- | ---: |\n| 甲 | `x | y` |\n| 乙 | 2 |\n\n")
            append("- 列表\n\n")
            append("| 只有一列 |\n|---|\n| 1 |\n| 2 |\n\n")
            append("结尾")
        }
        val finalBlocks = split(document, streaming = false)
        var previousClosed = emptyList<MarkdownBlock>()

        for (end in 0..document.length) {
            val blocks = split(document.substring(0, end), streaming = true)
            val closed = blocks.filter { it.closed }
            assertTrue("prefix $end closed more blocks than the final parse", closed.size <= finalBlocks.size)
            assertEquals("prefix $end changed an already closed block", previousClosed, closed.take(previousClosed.size))
            assertEquals("prefix $end closed block differs from final", finalBlocks.take(closed.size), closed)
            previousClosed = closed
        }
        assertEquals(finalBlocks.dropLast(1), previousClosed)
    }

    @Test
    fun `incremental splitter matches a full split on math and tables`() {
        val document = """
            |正文 ${'$'}x^2 + y^2$ 里的行内公式。
            |
            |$$
            |\frac{1}{2}
            |
            |中间有空行
            |$$
            |
            |\[ a \mid b \]
            |
            || a | b |
            ||---|:-:|
            || 1 | 2 |
            || 3 |
            |
            |$$ E = mc^2 $$
            |$$ 没有空行隔开
            |$$
        """.trimMargin()
        val splitter = StreamingMarkdownSplitter()
        for (end in 0..document.length) {
            val prefix = document.substring(0, end)
            assertEquals(
                "prefix length $end",
                MarkdownBlockSplitter.split(prefix, isStreaming = true),
                splitter.split(prefix, isStreaming = true),
            )
        }
        assertEquals(
            MarkdownBlockSplitter.split(document, isStreaming = false),
            splitter.split(document, isStreaming = false),
        )
    }

    @Test
    fun `incremental splitter matches a full split on random lines with math and tables`() {
        val lines = listOf(
            "",
            "  ",
            "普通一行",
            "$$",
            "$$$",
            "$$ E = mc^2 $$",
            "$\$x$$ 是答案",
            "\\[",
            "\\]",
            "\\[ x \\]",
            "x = 1",
            "公式里的空行下面",
            "| a | b |",
            "|---|:-:|",
            "| 1 |",
            "| 2 | 3 |",
            "some text",
            "# 标题",
            "- 列表项",
            "> 引用",
            "---",
            "```",
            "code",
        )
        val random = Random(seed = 20261201)
        repeat(400) { round ->
            val document = (1..random.nextInt(1, 24))
                .map { lines[random.nextInt(lines.size)] }
                .joinToString("\n")
            val splitter = StreamingMarkdownSplitter()
            for (end in 0..document.length) {
                val prefix = document.substring(0, end)
                assertEquals(
                    "round $round prefix length $end of ${document.take(60)}",
                    MarkdownBlockSplitter.split(prefix, isStreaming = true),
                    splitter.split(prefix, isStreaming = true),
                )
            }
            assertEquals(
                "round $round final",
                MarkdownBlockSplitter.split(document, isStreaming = false),
                splitter.split(document, isStreaming = false),
            )
        }
    }

    @Test
    fun `closed math and tables keep their instances while the tail grows`() {
        val splitter = StreamingMarkdownSplitter()
        val first = splitter.split("$$\nx\n$$\n\n| a |\n|---|\n| 1 |", isStreaming = true)
        val grown = splitter.split("$$\nx\n$$\n\n| a |\n|---|\n| 1 |\n| 2 |", isStreaming = true)
        val later = splitter.split("$$\nx\n$$\n\n| a |\n|---|\n| 1 |\n| 2 |\n\n正文", isStreaming = true)

        assertTrue(first[0] is MathBlock && first[0].closed)
        assertSame(first[0], grown[0])
        assertSame(grown[0], later[0])
        // 表格在流式中还没闭合，每来一行都是新的实例；空行之后闭合。
        assertEquals(listOf(listOf("1")), (first[1] as Table).rows)
        assertEquals(listOf(listOf("1"), listOf("2")), (grown[1] as Table).rows)
        assertNotSame(first[1], grown[1])
        assertEquals(Table(listOf("a"), listOf(START), listOf(listOf("1"), listOf("2")), closed = true), later[1])
    }
}
