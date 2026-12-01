package com.chatbot.android.ui.markdown

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class InlineMarkdownParserTest {

    private val styles = InlineMarkdownStyles(
        linkColor = Color(0xFF0000FF),
        inlineCodeBg = Color(0xFFEEEEEE),
        inlineCodeColor = Color(0xFF111111),
        citationBg = Color(0xFFDDEEFF),
        citationColor = Color(0xFF224488),
        mathFallbackColor = Color(0xFF555555),
    )

    private fun parse(text: String): AnnotatedString = parseInlineMarkdown(text, styles)

    private fun AnnotatedString.styleAt(substring: String): SpanStyle? {
        val index = text.indexOf(substring)
        if (index < 0) return null
        return spanStyles.firstOrNull { index >= it.start && index < it.end }?.item
    }

    @Test
    fun `bold with asterisks and underscores`() {
        assertEquals(FontWeight.Bold, parse("这是 **粗体** 文本").styleAt("粗体")?.fontWeight)
        assertEquals(FontWeight.Bold, parse("这是 __粗体__ 文本").styleAt("粗体")?.fontWeight)
    }

    @Test
    fun `italic with asterisks and underscores`() {
        assertEquals(FontStyle.Italic, parse("斜体 *italic*").styleAt("italic")?.fontStyle)
        assertEquals(FontStyle.Italic, parse("斜体 _italic_").styleAt("italic")?.fontStyle)
    }

    @Test
    fun `bold italic`() {
        val span = parse("***both***").styleAt("both")
        assertEquals(FontWeight.Bold, span?.fontWeight)
        assertEquals(FontStyle.Italic, span?.fontStyle)
    }

    @Test
    fun `inline code uses monospace and background`() {
        val span = parse("运行 `val x = 1` 即可").styleAt("val x = 1")
        assertEquals(FontFamily.Monospace, span?.fontFamily)
        assertEquals(styles.inlineCodeBg, span?.background)
    }

    @Test
    fun `strikethrough`() {
        val annotated = parse("~~删掉~~")
        assertEquals("删掉", annotated.text)
        assertEquals(TextDecoration.LineThrough, annotated.styleAt("删掉")?.textDecoration)
    }

    @Test
    fun `snake_case identifiers are left alone`() {
        val annotated = parse("snake_case_identifiers 保持原样")
        assertEquals("snake_case_identifiers 保持原样", annotated.text)
        assertTrue(annotated.spanStyles.isEmpty())
    }

    @Test
    fun `link keeps label and url`() {
        val annotated = parse("see [docs](https://example.com)")
        assertEquals("see docs", annotated.text)

        val links = annotated.getLinkAnnotations(0, annotated.length)
        assertEquals(1, links.size)
        val link = links.single().item as LinkAnnotation.Url
        assertEquals("https://example.com", link.url)
        assertEquals(styles.linkColor, link.styles?.style?.color)
        assertEquals(4, links.single().start)
        assertEquals(8, links.single().end)
    }

    @Test
    fun `link label may contain inline markup`() {
        val annotated = parse("[**hi**](https://x.dev)")
        assertEquals("hi", annotated.text)
        assertEquals(FontWeight.Bold, annotated.styleAt("hi")?.fontWeight)
        assertEquals(1, annotated.getLinkAnnotations(0, annotated.length).size)
    }

    @Test
    fun `citation becomes an inline placeholder without brackets`() {
        val parsed = parseInlineMarkdownWithCitations("结果[citation:3]", styles)

        // 行内内容的备用文字是「[3]」，界面上由 cite:3 对应的角标替换。
        assertEquals("结果[3]", parsed.text.text)
        assertEquals(listOf("cite:3"), parsed.text.getStringAnnotations(0, parsed.text.length).map { it.item })
        assertEquals(setOf(3), parsed.citationNumbers)
        // 角标的样子全部由行内内容决定：文字本身不再带底色、也不再是亮蓝色。
        assertTrue(
            parsed.text.spanStyles.none {
                it.item.background != Color.Unspecified || it.item.color != Color.Unspecified
            },
        )
        // 引用角标不应该被当成链接。
        assertTrue(parsed.text.getLinkAnnotations(0, parsed.text.length).isEmpty())
        assertEquals("cite:3", citationInlineId(3))
    }

    @Test
    fun `every citation number is collected in order`() {
        val parsed = parseInlineMarkdownWithCitations(
            "见[citation:12]与[citation:1]，再看[citation:1][citation:404]",
            styles,
        )
        assertEquals(listOf(12, 1, 404), parsed.citationNumbers.toList())
        assertEquals("见[12]与[1]，再看[1][404]", parsed.text.text)
    }

    @Test
    fun `the convenience overload returns only the text`() {
        assertEquals(
            parseInlineMarkdownWithCitations("**粗体** [citation:2]", styles).text,
            parseInlineMarkdown("**粗体** [citation:2]", styles),
        )
    }

    @Test
    fun `incomplete or malformed citations stay plain text`() {
        // 流式中末尾半截的标记、位数溢出的编号都不是角标。
        for (text in listOf("结果[citation:]", "结果[citation", "结果[citation:99999999999]", "[citation:-1]")) {
            val parsed = parseInlineMarkdownWithCitations(text, styles)
            assertTrue(text, parsed.citationNumbers.isEmpty())
            assertEquals(text, parsed.text.text)
        }
    }

    @Test
    fun `backslash escapes`() {
        val starred = parse("\\*literal\\*")
        assertEquals("*literal*", starred.text)
        assertNull(starred.styleAt("literal"))

        val ticked = parse("\\`not code\\`")
        assertEquals("`not code`", ticked.text)
        assertNull(ticked.styleAt("not code")?.fontFamily)

        // `\[x\]` 是行内公式（与 Web 一致），在下面的公式用例里；没配对的 `\[` 还是普通的转义，也不是链接。
        val bracketed = parse("\\[x")
        assertEquals("[x", bracketed.text)
        assertTrue(bracketed.getLinkAnnotations(0, bracketed.length).isEmpty())
    }

    @Test
    fun `plain text passes through unchanged`() {
        val annotated = parse("普通文本，没有任何标记。")
        assertEquals("普通文本，没有任何标记。", annotated.text)
        assertTrue(annotated.spanStyles.isEmpty())
    }
    // -----------------------------------------------------------------------
    // 行内公式
    // -----------------------------------------------------------------------

    @Test
    fun `single dollar math becomes an inline placeholder`() {
        val parsed = parseInlineMarkdownWithCitations("勾股定理 \$x^2 + y^2 = z^2\$ 成立", styles)

        // 行内内容的备用文字是 LaTeX 原文，界面上由 math:0 对应的图片替换。
        assertEquals("勾股定理 x^2 + y^2 = z^2 成立", parsed.text.text)
        assertEquals(mapOf("math:0" to "x^2 + y^2 = z^2"), parsed.inlineMath)
        assertEquals(listOf("math:0"), parsed.text.getStringAnnotations(0, parsed.text.length).map { it.item })
        assertEquals("math:0", mathInlineId(0))
        assertTrue(parsed.citationNumbers.isEmpty())
        // 公式里面不再解析 Markdown：下划线和星号都原样保留，也不带样式。
        assertTrue(parsed.text.spanStyles.isEmpty())
    }

    @Test
    fun `double dollars and bracket delimiters are inline math too`() {
        assertEquals(
            mapOf("math:0" to "E = mc^2"),
            parseInlineMarkdownWithCitations("前面 \$\$ E = mc^2 \$\$ 后面", styles).inlineMath,
        )
        assertEquals("前面 E = mc^2 后面", parse("前面 \$\$ E = mc^2 \$\$ 后面").text)
        assertEquals(
            mapOf("math:0" to "\\alpha + \\beta"),
            parseInlineMarkdownWithCitations("\\( \\alpha + \\beta \\)", styles).inlineMath,
        )
        assertEquals(
            mapOf("math:0" to "a \\mid b"),
            parseInlineMarkdownWithCitations("设 \\[ a \\mid b \\] 成立", styles).inlineMath,
        )
        assertEquals("设 a \\mid b 成立", parse("设 \\[ a \\mid b \\] 成立").text)
        // `\$ x \$` 两头的空白只是衬垫；内容里转义的 `\$` 不会被当成结尾。
        assertEquals(mapOf("math:0" to "x"), parseInlineMarkdownWithCitations("\$ x \$", styles).inlineMath)
        assertEquals(mapOf("math:0" to "\\\$5"), parseInlineMarkdownWithCitations("\$\\\$5\$", styles).inlineMath)
    }

    @Test
    fun `prices are not math`() {
        val prices = listOf(
            "\$5",
            "\$100.",
            "US\$5",
            "costs \$5 or \$10",
            "\$5 and \$10",
            "\$5,\$10",
            "\$5, \$10, and \$15",
            "100\$ and 200\$",
            "价格是 \$5，另一件 \$7",
        )
        for (text in prices) {
            val parsed = parseInlineMarkdownWithCitations(text, styles)
            assertTrue(text, parsed.inlineMath.isEmpty())
            assertEquals(text, parsed.text.text)
        }
    }

    @Test
    fun `a price does not swallow the real math after it`() {
        val parsed = parseInlineMarkdownWithCitations("\$5, while \$x\$ is the price", styles)

        // 第一个 `$` 配不上（它后面第一个 `$` 前面是空格），于是从第二个 `$` 起才是公式。
        assertEquals("\$5, while x is the price", parsed.text.text)
        assertEquals(mapOf("math:0" to "x"), parsed.inlineMath)
    }

    @Test
    fun `math that is not closed or not padded on both sides stays literal`() {
        val literal = listOf("\$ x", "\$x \$", "\$ x\$", "\$ \$", "\$x\$5", "\$\$")
        for (text in literal) {
            val parsed = parseInlineMarkdownWithCitations(text, styles)
            assertTrue(text, parsed.inlineMath.isEmpty())
            assertEquals(text, parsed.text.text)
        }
        // 找不到配对的 `\(` 时退回普通的反斜杠转义。
        assertEquals("(x", parse("\\(x").text)
        assertEquals("\\(x\\)", parse("\\\\(x\\\\)").text)
    }

    @Test
    fun `math combines with bold links and citations`() {
        val parsed = parseInlineMarkdownWithCitations(
            "**粗体** \$a_1\$ 见[citation:2]，再看 [链接 \$b\$](https://x.dev) 和 \\(c\\)",
            styles,
        )

        assertEquals("粗体 a_1 见[2]，再看 链接 b 和 c", parsed.text.text)
        assertEquals(mapOf("math:0" to "a_1", "math:1" to "b", "math:2" to "c"), parsed.inlineMath)
        assertEquals(setOf(2), parsed.citationNumbers)
        assertEquals(FontWeight.Bold, parsed.text.styleAt("粗体")?.fontWeight)
        val links = parsed.text.getLinkAnnotations(0, parsed.text.length)
        assertEquals(1, links.size)
        assertEquals("https://x.dev", (links.single().item as LinkAnnotation.Url).url)
    }

    @Test
    fun `unrendered math is shown as its monospace source`() {
        // 只有 math:0 画好了。
        val parsed = parseInlineMarkdownWithCitations("设 \$x_i\$ 与 \$y_j\$", styles) { it == "math:0" }

        assertEquals("设 x_i 与 y_j", parsed.text.text)
        assertEquals(mapOf("math:0" to "x_i", "math:1" to "y_j"), parsed.inlineMath)
        val fallback = parsed.text.styleAt("y_j")
        assertEquals(FontFamily.Monospace, fallback?.fontFamily)
        assertEquals(styles.mathFallbackColor, fallback?.color)
        assertNull(parsed.text.styleAt("x_i")?.fontFamily)
        // 一个都没画好时整段都没有占位。
        val none = parseInlineMarkdownWithCitations("设 \$x_i\$ 与 \$y_j\$", styles) { false }
        assertEquals("设 x_i 与 y_j", none.text.text)
        assertEquals(FontFamily.Monospace, none.text.styleAt("x_i")?.fontFamily)
    }

    @Test
    fun `dollars inside code spans and escaped dollars are not math`() {
        val code = parse("运行 `\$x\$` 命令")
        assertEquals("运行 \$x\$ 命令", code.text)
        assertEquals(FontFamily.Monospace, code.styleAt("\$x\$")?.fontFamily)

        val escaped = parseInlineMarkdownWithCitations("\\\$5 和 \\\$x\\\$", styles)
        assertEquals("\$5 和 \$x\$", escaped.text.text)
        assertTrue(escaped.inlineMath.isEmpty())
    }
}
