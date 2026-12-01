package com.chatbot.android.ui.markdown

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.random.Random

/**
 * 流式增量切分必须与对全文重新切分逐块相同，并且未变的块沿用同一个实例。
 */
class StreamingMarkdownSplitterTest {

    private fun checkSameAsFullSplit(document: String) {
        val splitter = StreamingMarkdownSplitter()
        for (end in 0..document.length) {
            val prefix = document.substring(0, end)
            assertEquals(
                "prefix length $end of ${document.take(40)}",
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
    fun `matches a full split at every prefix of a typical answer`() {
        checkSameAsFullSplit(
            """
            |## 标题
            |
            |第一段，**粗体** 与 `code`。
            |这一行接在上面那段后面。
            |
            |- 列表一
            |- 列表二
            |  第二行
            |
            |1. 有序一
            |2. 有序二
            |
            |> 引用一
            |> 引用二
            |
            |---
            |
            |```kotlin
            |fun main() {
            |
            |    val x = 1
            |}
            |```
            |
            |结尾 [citation:1] 与半截 [cita
            """.trimMargin(),
        )
    }

    @Test
    fun `matches a full split on random line sequences`() {
        val lines = listOf(
            "",
            "   ",
            "普通一行",
            "# 一级标题",
            "###### 六级标题",
            "- 列表项",
            "* 星号列表项",
            "12. 有序列表项",
            "> 引用",
            "---",
            "***",
            "```",
            "```python",
            "~~~",
            "code line",
            "```",
            "~~~",
            "    indented",
            "[citation:3] 结尾",
            "[citation:",
        )
        val random = Random(seed = 20261201)
        repeat(300) { round ->
            val document = (1..random.nextInt(1, 22))
                .map { lines[random.nextInt(lines.size)] }
                .joinToString("\n")
            checkSameAsFullSplit(document)
        }
    }

    @Test
    fun `closed blocks keep their instances while the tail grows`() {
        val splitter = StreamingMarkdownSplitter()
        val first = splitter.split("第一段\n\n第二段的", isStreaming = true)
        val grown = splitter.split("第一段\n\n第二段的内容", isStreaming = true)
        val next = splitter.split("第一段\n\n第二段的内容\n\n第三段", isStreaming = true)

        assertEquals(MarkdownBlock.Paragraph("第一段", closed = true), first[0])
        assertSame(first[0], grown[0])
        assertSame(grown[0], next[0])
        // 第二段已经闭合，closed 标记变了，所以是新实例；内容不变。
        assertNotSame(grown[1], next[1])
        assertEquals("第二段的内容", (next[1] as MarkdownBlock.Paragraph).text)
        assertEquals(listOf("第一段", "第二段的内容", "第三段"), next.map { (it as MarkdownBlock.Paragraph).text })
        assertEquals(listOf(true, true, false), next.map { it.closed })
    }

    @Test
    fun `a fence keeps a blank line inside it from freezing the prefix`() {
        val splitter = StreamingMarkdownSplitter()
        val open = splitter.split("```\n第一行\n\n", isStreaming = true)
        // 围栏里的空行不是块边界：整段仍是一个没闭合的代码块。
        assertEquals(
            listOf(MarkdownBlock.CodeBlock(language = null, code = "第一行\n", closed = false)),
            open,
        )
        val closed = splitter.split("```\n第一行\n\n第二行\n```\n\n正文", isStreaming = true)
        assertEquals(
            MarkdownBlockSplitter.split("```\n第一行\n\n第二行\n```\n\n正文", isStreaming = true),
            closed,
        )
        assertTrue(closed[0].closed)
    }

    @Test
    fun `text that is not an extension of the previous one starts over`() {
        val splitter = StreamingMarkdownSplitter()
        splitter.split("# 旧标题\n\n旧正文", isStreaming = true)
        val replaced = splitter.split("完全不同的内容\n\n# 新标题", isStreaming = true)
        assertEquals(
            MarkdownBlockSplitter.split("完全不同的内容\n\n# 新标题", isStreaming = true),
            replaced,
        )
    }
}
