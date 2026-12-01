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
    fun `citation renders as a compact badge`() {
        val annotated = parse("结果[citation:3]")
        assertEquals("结果[3]", annotated.text)
        assertEquals(styles.citationBg, annotated.styleAt("[3]")?.background)
        assertEquals(styles.citationColor, annotated.styleAt("[3]")?.color)
        // 引用角标不应该被当成链接。
        assertTrue(annotated.getLinkAnnotations(0, annotated.length).isEmpty())
    }

    @Test
    fun `backslash escapes`() {
        val starred = parse("\\*literal\\*")
        assertEquals("*literal*", starred.text)
        assertNull(starred.styleAt("literal"))

        val ticked = parse("\\`not code\\`")
        assertEquals("`not code`", ticked.text)
        assertNull(ticked.styleAt("not code")?.fontFamily)

        val bracketed = parse("\\[x\\]")
        assertEquals("[x]", bracketed.text)
        assertTrue(bracketed.getLinkAnnotations(0, bracketed.length).isEmpty())
    }

    @Test
    fun `plain text passes through unchanged`() {
        val annotated = parse("普通文本，没有任何标记。")
        assertEquals("普通文本，没有任何标记。", annotated.text)
        assertTrue(annotated.spanStyles.isEmpty())
    }
}
