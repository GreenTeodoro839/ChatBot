package com.chatbot.android.ui.markdown

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CodeSyntaxHighlighterTest {

    private fun AnnotatedString.colorAt(substring: String): Color? {
        val index = text.indexOf(substring)
        if (index < 0) return null
        return spanStyles.firstOrNull { index >= it.start && index < it.end }?.item?.color
    }

    @Test
    fun `kotlin keywords strings comments and numbers`() {
        val source = buildString {
            append("fun main() {\n")
            append("    // hi\n")
            append("    val x: String = 42\n")
            append("    println(\"ok\")\n")
            append("}")
        }
        val highlighted = highlightCode(source, "kotlin", isDark = false)

        assertEquals(source, highlighted.text)
        assertEquals(SyntaxPalettes.Light.keyword, highlighted.colorAt("fun"))
        assertEquals(SyntaxPalettes.Light.keyword, highlighted.colorAt("val"))
        assertEquals(SyntaxPalettes.Light.comment, highlighted.colorAt("// hi"))
        assertEquals(SyntaxPalettes.Light.string, highlighted.colorAt("\"ok\""))
        assertEquals(SyntaxPalettes.Light.number, highlighted.colorAt("42"))
        assertEquals(SyntaxPalettes.Light.type, highlighted.colorAt("String"))
        assertNull(highlighted.colorAt("main"))
    }

    @Test
    fun `python comments keywords and strings`() {
        val source = "# note\ndef greet(name):\n    return f\"hi {name}\""
        val highlighted = highlightCode(source, "py", isDark = true)

        assertEquals(source, highlighted.text)
        assertEquals(SyntaxPalettes.Dark.comment, highlighted.colorAt("# note"))
        assertEquals(SyntaxPalettes.Dark.keyword, highlighted.colorAt("def"))
        assertEquals(SyntaxPalettes.Dark.keyword, highlighted.colorAt("return"))
        assertEquals(SyntaxPalettes.Dark.string, highlighted.colorAt("\"hi"))
    }

    @Test
    fun `json strings numbers and literals`() {
        val source = """{"name": "chat", "count": 3, "ok": true}"""
        val highlighted = highlightCode(source, "json", isDark = false)

        assertEquals(source, highlighted.text)
        assertEquals(SyntaxPalettes.Light.string, highlighted.colorAt("\"name\""))
        assertEquals(SyntaxPalettes.Light.string, highlighted.colorAt("\"chat\""))
        assertEquals(SyntaxPalettes.Light.number, highlighted.colorAt("3"))
        assertEquals(SyntaxPalettes.Light.keyword, highlighted.colorAt("true"))
    }

    @Test
    fun `bash comments variables and keywords`() {
        val source = "# note\necho \$HOME\nif [ -f file ]; then\n  echo ok\nfi\n"
        val highlighted = highlightCode(source, "bash", isDark = false)

        assertEquals(source, highlighted.text)
        assertEquals(SyntaxPalettes.Light.comment, highlighted.colorAt("# note"))
        assertEquals(SyntaxPalettes.Light.annotation, highlighted.colorAt("\$HOME"))
        assertEquals(SyntaxPalettes.Light.keyword, highlighted.colorAt("if"))
        assertEquals(SyntaxPalettes.Light.keyword, highlighted.colorAt("then"))
        assertEquals(SyntaxPalettes.Light.keyword, highlighted.colorAt("fi\n"))
        assertEquals(SyntaxPalettes.Light.type, highlighted.colorAt("echo"))
    }

    @Test
    fun `unknown language is returned unstyled`() {
        val source = "plain text 123 fun"
        val highlighted = highlightCode(source, "unknownlang", isDark = true)

        assertEquals(source, highlighted.text)
        assertTrue(highlighted.spanStyles.isEmpty())
        assertNull(highlighted.colorAt("fun"))
    }

    @Test
    fun `missing language is returned unstyled`() {
        val source = "val x = 1"
        val highlighted = highlightCode(source, null, isDark = false)

        assertEquals(source, highlighted.text)
        assertTrue(highlighted.spanStyles.isEmpty())
    }

    @Test
    fun `dark and light palettes differ`() {
        val source = "fun main() {}"
        val light = highlightCode(source, "kotlin", isDark = false)
        val dark = highlightCode(source, "kotlin", isDark = true)

        assertEquals(SyntaxPalettes.Light.keyword, light.colorAt("fun"))
        assertEquals(SyntaxPalettes.Dark.keyword, dark.colorAt("fun"))
    }

    @Test
    fun `empty code produces empty annotated string`() {
        assertEquals("", highlightCode("", "kotlin", isDark = false).text)
    }
}
