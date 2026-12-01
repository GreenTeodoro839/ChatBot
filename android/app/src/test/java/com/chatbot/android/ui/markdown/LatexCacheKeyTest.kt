package com.chatbot.android.ui.markdown

import com.chatbot.android.ui.markdown.MarkdownBlock.Table
import com.chatbot.android.ui.markdown.MarkdownBlock.TableAlignment.CENTER
import com.chatbot.android.ui.markdown.MarkdownBlock.TableAlignment.END
import com.chatbot.android.ui.markdown.MarkdownBlock.TableAlignment.START
import kotlin.math.abs
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 公式缓存的键与占位对齐、表格的列宽与单元格逻辑。都是纯逻辑，不需要 Android 运行时。 */
class LatexCacheKeyTest {

    // -----------------------------------------------------------------------
    // MathCacheKey
    // -----------------------------------------------------------------------

    @Test
    fun `equal cache keys are equal and hash alike`() {
        val key = MathCacheKey(latex = "\\frac{1}{2}", textSizePx = 48.5f, colorInt = 0xFF0F1115.toInt(), displayMode = false)
        val same = MathCacheKey(latex = "\\frac{1}{2}", textSizePx = 48.5f, colorInt = 0xFF0F1115.toInt(), displayMode = false)

        assertEquals(key, same)
        assertEquals(key.hashCode(), same.hashCode())
        // 同一段 LaTeX 只画一次：另一个实例照样命中缓存。
        assertEquals("first", mapOf(key to "first")[same])
        assertEquals(key.hashCode(), MathCacheKey("\\frac{1}{2}", 48.5f, 0xFF0F1115.toInt(), false).hashCode())
    }

    @Test
    fun `every field of the cache key matters`() {
        val key = MathCacheKey("x", 40f, 1, displayMode = false)

        assertNotEquals(key, MathCacheKey("y", 40f, 1, displayMode = false))
        assertNotEquals(key, MathCacheKey("x", 41f, 1, displayMode = false))
        // 换了字号之后旧缓存不能再用：字号差一点也是不同的键。
        assertNotEquals(key, MathCacheKey("x", 40.5f, 1, displayMode = false))
        assertNotEquals(key, MathCacheKey("x", 40f, 2, displayMode = false))
        assertNotEquals(key, MathCacheKey("x", 40f, 1, displayMode = true))
        // 浅色和深色主题的文字色不同，各画各的。
        assertEquals(
            setOf(key, MathCacheKey("x", 40f, 2, displayMode = false)),
            setOf(key, MathCacheKey("x", 40f, 2, displayMode = false), MathCacheKey("x", 40f, 2, displayMode = false)),
        )
    }

    @Test
    fun `equation tags and labels are dropped before rendering`() {
        // KaTeX 认识 `\tag` 和 `\label`，JLatexMath 不认识：去掉它们，公式就画得出来。
        assertEquals("a^2 + b^2 = c^2", latexForRendering("\\tag{1} a^2 + b^2 = c^2"))
        assertEquals("x = y", latexForRendering("x = y \\label{eq:x}"))
        assertEquals("f(x)", latexForRendering("f(x) \\label {eq}"))
        // 别的命令、内容里的这些词不受影响。
        assertEquals("\\\\tagents", latexForRendering("\\\\tagents"))
        assertEquals("\\text{tag}", latexForRendering("\\text{tag}"))
        assertEquals("a \\lt b", latexForRendering("a \\lt b"))
    }

    // -----------------------------------------------------------------------
    // 行内公式的基线对齐
    // -----------------------------------------------------------------------

    @Test
    fun `inline math placement puts the formula baseline on the text baseline`() {
        // 一行 15.5sp / 24sp 的文字在 3 倍屏上大约是行顶到基线 52px、基线到行底 20px。
        val line = LineMetrics(ascent = 52f, descent = 20f)
        assertEquals(16f, line.centerAboveBaseline, 0f)

        // 又高又浅的公式：图片贴着盒子顶边，多出来的地方留在下面。
        val tall = inlineMathPlacement(
            imageWidthPx = 100,
            imageHeightPx = 44,
            baselinePx = 40,
            lineCenterAboveBaseline = line.centerAboveBaseline,
        )
        assertEquals(InlineMathPlacement(widthPx = 100, heightPx = 48, topPx = 0), tall)

        // 又矮又深的公式（分式）：上面留白，图片贴着盒子底边。
        val deep = inlineMathPlacement(
            imageWidthPx = 100,
            imageHeightPx = 40,
            baselinePx = 10,
            lineCenterAboveBaseline = line.centerAboveBaseline,
        )
        assertEquals(InlineMathPlacement(widthPx = 100, heightPx = 92, topPx = 52), deep)
    }

    @Test
    fun `the formula baseline lands on the text baseline for any shape`() {
        val lineCenter = 16f
        for (ascent in listOf(6, 12, 20, 34, 52, 80)) {
            for (depth in listOf(0, 2, 8, 18, 40)) {
                val placement = inlineMathPlacement(120, ascent + depth, ascent, lineCenter)
                // 盒子中线到图片顶边的距离，应该等于「公式基线 − 行中线的偏移」。
                val centerFromImageTop = placement.heightPx / 2f - placement.topPx
                val wanted = ascent - lineCenter
                assertTrue(
                    "ascent $ascent depth $depth: $centerFromImageTop != $wanted",
                    abs(centerFromImageTop - wanted) <= 1f,
                )
                assertEquals(120, placement.widthPx)
                assertTrue(placement.topPx >= 0 && placement.topPx <= placement.heightPx)
            }
        }
    }

    // -----------------------------------------------------------------------
    // 表格
    // -----------------------------------------------------------------------

    @Test
    fun `table column widths are clamped then stretched to fill the width`() {
        // 第三列的内容很长：先夹在 72 到 260 之间。
        val narrow = tableColumnWidths(natural = listOf(50f, 300f, 1000f), minPx = 72f, maxPx = 260f, availablePx = 400f)
        assertArrayEquals(floatArrayOf(72f, 260f, 260f), narrow, 0.001f)

        // 比可用宽度窄：按比例拉宽到正好占满，宽的列分得多。
        val stretched = tableColumnWidths(natural = listOf(50f, 300f, 1000f), minPx = 72f, maxPx = 260f, availablePx = 1184f)
        assertArrayEquals(floatArrayOf(144f, 520f, 520f), stretched, 0.01f)
        assertEquals(1184f, stretched.sum(), 0.01f)

        // 正好一样宽时不拉伸；没有列时什么也没有。
        assertArrayEquals(floatArrayOf(72f, 260f), tableColumnWidths(listOf(72f, 260f), 72f, 260f, 332f), 0.001f)
        assertEquals(0, tableColumnWidths(emptyList(), 72f, 260f, 332f).size)
    }

    @Test
    fun `table rows are padded and truncated to the header width`() {
        assertEquals(listOf("a", "", ""), fitTableRow(listOf("a"), columns = 3))
        assertEquals(listOf("a", "b"), fitTableRow(listOf("a", "b", "c", "d"), columns = 2))
        assertEquals(listOf("a"), fitTableRow(listOf("a"), columns = 1))
    }

    @Test
    fun `delimiter row gives the alignments`() {
        assertEquals(
            listOf(START, CENTER, END, START),
            parseTableDelimiter("| :--- | :---: | ---: | --- |"),
        )
        // 行里没有管道的一行 `:-:` 不算分隔行。
        assertNull(parseTableDelimiter(":-:"))
        assertNull(parseTableDelimiter("| === | === |"))
        assertNull(parseTableDelimiter("| --- | :-x: |"))
        assertNull(parseTableDelimiter("abc"))
    }

    @Test
    fun `table cells handle outer pipes escapes and code spans`() {
        assertEquals(listOf("a", "b"), splitTableCells("| a | b |"))
        assertEquals(listOf("a", "b"), splitTableCells("a | b"))
        assertEquals(listOf("a", "b"), splitTableCells("| a | b"))
        assertEquals(listOf("a", "b"), splitTableCells(" a | b | "))
        assertEquals(listOf(""), splitTableCells("|"))
        assertEquals(listOf(""), splitTableCells("||"))
        // 转义的管道不是分隔符，原样留给行内解析。
        assertEquals(listOf("a\\|", "b"), splitTableCells("| a\\| | b |"))
        // 行内代码里的管道不是分隔符，包括两个反引号的代码；没有配对的反引号不算。
        assertEquals(listOf("`a | b`", "c"), splitTableCells("| `a | b` | c |"))
        assertEquals(listOf("`` `a | b` ``", "c"), splitTableCells("| `` `a | b` `` | c |"))
        assertEquals(listOf("`a", "b"), splitTableCells("| `a | b |"))
    }

    @Test
    fun `table to markdown round trips`() {
        val table = Table(
            headers = listOf("a \\| b", "`x`"),
            alignments = listOf(START, END),
            rows = listOf(listOf("**1**", "\$x$"), listOf("", "2")),
            closed = true,
        )

        val markdown = tableToMarkdown(table)
        assertEquals("| a \\| b | `x` |\n| --- | ---: |\n| **1** | \$x$ |\n|  | 2 |", markdown)
        assertEquals(listOf(table), MarkdownBlockSplitter.split(markdown, isStreaming = false))

        // 行内代码里没有转义的管道，复制出来时也要转义，这是 GFM 的要求。
        assertEquals("| `a \\| b` |\n| :-: |", tableToMarkdown(Table(listOf("`a | b`"), listOf(CENTER), emptyList(), closed = true)))
        // `\\` 是一个转义的反斜杠，它后面的管道照样要转义。
        assertEquals("| a\\\\\\|b |\n| --- |", tableToMarkdown(Table(listOf("a\\\\|b"), listOf(START), emptyList(), closed = true)))
    }

    // -----------------------------------------------------------------------
    // 缓存
    // -----------------------------------------------------------------------

    @Test
    fun `byte lru cache evicts the least recently used entry`() {
        val evicted = ArrayList<String>()
        val cache = ByteLruCache<String, Int>(maxBytes = 10, sizeOf = { it.toLong() }, onEvict = { key, _ -> evicted += key })

        cache.put("a", 4)
        cache.put("b", 4)
        cache.get("a")
        cache.put("c", 4)

        // 总共 12 字节，超过 10：最久没用的 b 被淘汰。
        assertEquals(2, cache.size())
        assertEquals(8L, cache.byteCount())
        assertTrue(cache.containsKey("a"))
        assertFalse(cache.containsKey("b"))
        assertNull(cache.get("b"))
        assertEquals(listOf("b"), evicted)

        // 调小上限：剩下 a、c 里 a 更久没用。
        cache.limitBytes = 4
        assertFalse(cache.containsKey("a"))
        assertEquals(4, cache.get("c"))
        assertEquals(listOf("b", "a"), evicted)

        // 单独一项就超过上限：放进去马上被淘汰，不会留在缓存里。
        cache.put("d", 20)
        assertEquals(0, cache.size())
        assertEquals(listOf("b", "a", "c", "d"), evicted)

        cache.put("e", 3)
        assertEquals(3, cache.remove("e"))
        assertEquals(listOf("b", "a", "c", "d", "e"), evicted)
        assertNull(cache.remove("missing"))
    }

    @Test
    fun `byte lru cache survives concurrent readers and writers`() {
        val cache = ByteLruCache<Int, Int>(maxBytes = 256, sizeOf = { 1L })
        val writers = (1..4).map { worker ->
            Thread {
                repeat(2_000) { cache.put(worker * 10_000 + it % 300, it) }
            }
        }
        val readers = (1..4).map {
            Thread {
                repeat(2_000) { cache.get(it % 300) }
            }
        }
        (writers + readers).forEach { it.start() }
        (writers + readers).forEach { it.join(10_000) }

        assertTrue(cache.byteCount() <= 256)
    }
}
