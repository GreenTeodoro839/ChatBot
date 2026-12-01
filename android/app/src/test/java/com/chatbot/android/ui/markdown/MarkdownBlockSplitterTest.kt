package com.chatbot.android.ui.markdown

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class MarkdownBlockSplitterTest {

    private fun split(markdown: String, streaming: Boolean = false): List<MarkdownBlock> =
        MarkdownBlockSplitter.split(markdown, streaming)

    @Test
    fun `blank line separates paragraphs`() {
        assertEquals(
            listOf(
                MarkdownBlock.Paragraph("第一段", closed = true),
                MarkdownBlock.Paragraph("第二段", closed = true),
            ),
            split("第一段\n\n第二段"),
        )
    }

    @Test
    fun `consecutive lines join into one paragraph`() {
        assertEquals(
            listOf(MarkdownBlock.Paragraph("第一行\n第二行", closed = true)),
            split("第一行\n第二行"),
        )
    }

    @Test
    fun `crlf is normalized`() {
        assertEquals(
            listOf(
                MarkdownBlock.Paragraph("第一段", closed = true),
                MarkdownBlock.Paragraph("第二段", closed = true),
            ),
            split("第一段\r\n\r\n第二段"),
        )
    }

    @Test
    fun `atx headings keep their level and strip closing hashes`() {
        assertEquals(
            listOf(
                MarkdownBlock.Heading(1, "一级", closed = true),
                MarkdownBlock.Heading(3, "三级", closed = true),
                MarkdownBlock.Heading(6, "标题", closed = true),
            ),
            split("# 一级\n\n### 三级\n\n###### 标题 ######"),
        )
    }

    @Test
    fun `fenced code keeps blank lines and language`() {
        val markdown = "```kotlin\nfun main() {\n\n    println(\"hi\")\n}\n```\n\n尾"
        assertEquals(
            listOf(
                MarkdownBlock.CodeBlock(
                    language = "kotlin",
                    code = "fun main() {\n\n    println(\"hi\")\n}",
                    closed = true,
                ),
                MarkdownBlock.Paragraph("尾", closed = true),
            ),
            split(markdown),
        )
    }

    @Test
    fun `tilde fences work too`() {
        assertEquals(
            listOf(MarkdownBlock.CodeBlock("py", "print(1)", closed = true)),
            split("~~~py\nprint(1)\n~~~"),
        )
    }

    @Test
    fun `unclosed streaming fence renders as a code block without flicker`() {
        assertEquals(
            listOf(MarkdownBlock.CodeBlock("py", "x", closed = false)),
            split("```py\nx", streaming = true),
        )
        assertEquals(
            listOf(MarkdownBlock.CodeBlock("py", "xy", closed = false)),
            split("```py\nxy\n", streaming = true),
        )
        // 最终态（不再流式）视为闭合。
        assertEquals(
            listOf(MarkdownBlock.CodeBlock("py", "xy", closed = true)),
            split("```py\nxy", streaming = false),
        )
    }

    @Test
    fun `fence opening line is a code block as soon as three backticks arrive`() {
        val blocks = split("```kot", streaming = true)
        assertEquals(
            listOf(MarkdownBlock.CodeBlock("kot", "", closed = false)),
            blocks,
        )
    }

    @Test
    fun `blockquote joins its lines`() {
        assertEquals(
            listOf(MarkdownBlock.BlockQuote("引用\n第二行", closed = true)),
            split("> 引用\n> 第二行"),
        )
    }

    @Test
    fun `bullet list collects consecutive items of mixed markers`() {
        assertEquals(
            listOf(MarkdownBlock.BulletList(listOf("a", "b", "c"), closed = true)),
            split("- a\n* b\n+ c"),
        )
    }

    @Test
    fun `ordered list keeps the first number`() {
        assertEquals(
            listOf(MarkdownBlock.OrderedList(3, listOf("three", "four"), closed = true)),
            split("3. three\n4. four"),
        )
    }

    @Test
    fun `thematic breaks`() {
        assertEquals(listOf(MarkdownBlock.ThematicBreak), split("---"))
        assertEquals(listOf(MarkdownBlock.ThematicBreak), split("***"))
        assertEquals(listOf(MarkdownBlock.ThematicBreak), split("___"))
        assertEquals(listOf(MarkdownBlock.ThematicBreak), split("- - -"))
    }

    @Test
    fun `streaming closed flags for paragraphs and lists`() {
        assertEquals(listOf(MarkdownBlock.Paragraph("段落", closed = false)), split("段落", true))
        assertEquals(listOf(MarkdownBlock.Paragraph("段落", closed = false)), split("段落\n", true))
        assertEquals(listOf(MarkdownBlock.Paragraph("段落", closed = true)), split("段落\n\n", true))
        assertEquals(
            listOf(MarkdownBlock.BulletList(listOf("a", "b"), closed = false)),
            split("- a\n- b", true),
        )
        assertEquals(
            listOf(MarkdownBlock.BulletList(listOf("a", "b"), closed = true)),
            split("- a\n- b\n\n", true),
        )
        // 标题是单行块，换行即闭合。
        assertEquals(listOf(MarkdownBlock.Heading(1, "标题", closed = true)), split("# 标题\n", true))
    }

    @Test
    fun `partial citation is hidden while streaming`() {
        assertEquals(
            listOf(MarkdownBlock.Paragraph("答案[citation:1]", closed = false)),
            split("答案[citation:1][citation:1", streaming = true),
        )
        // 普通方括号不能被误伤。
        assertEquals(
            listOf(MarkdownBlock.Paragraph("看 [链接]", closed = false)),
            split("看 [链接]", streaming = true),
        )
    }

    @Test
    fun `links and inline markup are preserved verbatim`() {
        assertEquals(
            listOf(
                MarkdownBlock.Paragraph(
                    "看 [文档](https://example.com) 和 **粗体**",
                    closed = true,
                )
            ),
            split("看 [文档](https://example.com) 和 **粗体**"),
        )
    }

    @Test
    fun `closed blocks stay identical while text streams in`() {
        val document = buildString {
            append("# 标题\n\n")
            append("第一段 **粗体** 和 `代码`\n第二行\n\n")
            append("```kotlin\nfun main() {\n    println(1)\n}\n```\n\n")
            append("- a\n- b\n\n")
            append("> 引用\n\n")
            append("---\n\n")
            append("1. one\n2. two\n\n")
            append("结尾段落")
        }
        val finalBlocks = split(document, streaming = false)
        var previousClosed = emptyList<MarkdownBlock>()

        for (end in 0..document.length) {
            val blocks = split(document.substring(0, end), streaming = true)
            val closed = blocks.filter { it.closed }
            // 已闭合的块只会追加，并且永远等于最终解析里的同位置块。
            assertTrue(
                "prefix $end closed more blocks than the final parse",
                closed.size <= finalBlocks.size,
            )
            assertEquals("prefix $end changed an already closed block", previousClosed, closed.take(previousClosed.size))
            assertEquals("prefix $end closed block differs from final", finalBlocks.take(closed.size), closed)
            previousClosed = closed
        }
        // 完整流式结束后，除最后一段仍在增长外，其余块都已闭合。
        assertEquals(finalBlocks.dropLast(1), previousClosed)
    }
}
