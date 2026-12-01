package com.chatbot.android.ui.markdown

import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.sp

/** 行内 Markdown 用到的语义色与尺寸，取值由主题在 Composable 里给出。 */
data class InlineMarkdownStyles(
    val linkColor: Color,
    val inlineCodeBg: Color,
    val inlineCodeColor: Color,
    /** 引用角标的底色与文字色。 */
    val citationBg: Color,
    val citationColor: Color,
    /** 引用角标的细边框。 */
    val citationBorder: Color = Color.Unspecified,
    /** 一位数、两位数角标占位宽度（含左右留白）与高度；与 Web 的 `.ds-markdown-cite` 一致。 */
    val citationWidth: TextUnit = 17.sp,
    val citationWideWidth: TextUnit = 22.sp,
    val citationHeight: TextUnit = 15.sp,
    val citationFontSize: TextUnit = 9.5.sp,
)

/** 解析结果：带样式的文本，以及其中引用角标对应的来源编号（按出现顺序）。 */
data class ParsedInlineMarkdown(
    val text: AnnotatedString,
    val citationNumbers: Set<Int>,
)

/** 行内内容 id 的前缀；第 [number] 个来源的角标 id 为 `cite:<number>`。 */
const val CITATION_INLINE_PREFIX: String = "cite:"

fun citationInlineId(number: Int): String = CITATION_INLINE_PREFIX + number

/**
 * 解析行内 Markdown：行内代码、粗体、斜体、粗斜体、删除线、链接、`[citation:N]` 角标
 * 与反斜杠转义。返回 [ParsedInlineMarkdown]：`[citation:N]` 变成一个行内内容占位，
 * id 为 [citationInlineId]，由界面换成角标。
 *
 * `_` 只在不贴着字母数字时才算强调（`snake_case_identifiers` 保持原样）。
 */
fun parseInlineMarkdownWithCitations(text: String, styles: InlineMarkdownStyles): ParsedInlineMarkdown {
    if (text.isEmpty()) return ParsedInlineMarkdown(AnnotatedString(""), emptySet())
    val citations = LinkedHashSet<Int>()
    val annotated = buildAnnotatedString {
        appendInline(this, text, 0, text.length, styles, citations)
    }
    return ParsedInlineMarkdown(annotated, citations)
}

/** 只需要文本时用的简写。 */
fun parseInlineMarkdown(text: String, styles: InlineMarkdownStyles): AnnotatedString =
    parseInlineMarkdownWithCitations(text, styles).text

private val CITATION = Regex("""\[citation:(\d+)]""")
private const val ESCAPABLE = "\\`*_{}[]()#+-.!|~>"

private fun appendInline(
    builder: AnnotatedString.Builder,
    text: String,
    from: Int,
    to: Int,
    styles: InlineMarkdownStyles,
    citations: MutableSet<Int>,
) {
    var i = from
    while (i < to) {
        when (val c = text[i]) {
            '\\' -> {
                if (i + 1 < to && ESCAPABLE.indexOf(text[i + 1]) >= 0) {
                    builder.append(text[i + 1])
                    i += 2
                } else {
                    builder.append(c)
                    i++
                }
            }

            '`' -> i = appendCodeSpan(builder, text, i, to, styles)

            '[' -> {
                val citation = CITATION.matchAt(text, i)
                val number = citation?.groupValues?.get(1)?.toIntOrNull()
                if (citation != null && citation.range.last < to && number != null) {
                    citations += number
                    builder.appendInlineContent(id = citationInlineId(number), alternateText = "[$number]")
                    i = citation.range.last + 1
                } else {
                    val link = matchLink(text, i, to)
                    if (link != null) {
                        val linkStyle = TextLinkStyles(
                            style = SpanStyle(
                                color = styles.linkColor,
                                textDecoration = TextDecoration.Underline,
                            )
                        )
                        builder.withLink(LinkAnnotation.Url(link.url, linkStyle)) {
                            appendInline(this, text, link.labelStart, link.labelEnd, styles, citations)
                        }
                        i = link.end
                    } else {
                        builder.append(c)
                        i++
                    }
                }
            }

            '*' -> {
                val end = tryEmphasis(builder, text, i, to, styles, '*', false, citations)
                if (end > i) {
                    i = end
                } else {
                    builder.append(c)
                    i++
                }
            }

            '_' -> {
                val end = tryEmphasis(builder, text, i, to, styles, '_', true, citations)
                if (end > i) {
                    i = end
                } else {
                    builder.append(c)
                    i++
                }
            }

            '~' -> {
                val end = tryStrikethrough(builder, text, i, to, styles, citations)
                if (end > i) {
                    i = end
                } else {
                    builder.append(c)
                    i++
                }
            }

            else -> {
                builder.append(c)
                i++
            }
        }
    }
}

private fun appendCodeSpan(
    builder: AnnotatedString.Builder,
    text: String,
    start: Int,
    to: Int,
    styles: InlineMarkdownStyles,
): Int {
    val tickCount = countRun(text, start, to, '`')
    val closing = findExactRun(text, start + tickCount, to, '`', tickCount)
    if (closing < 0) {
        builder.append('`')
        return start + 1
    }
    val code = text.substring(start + tickCount, closing)
    builder.withStyle(
        SpanStyle(
            fontFamily = FontFamily.Monospace,
            background = styles.inlineCodeBg,
            color = styles.inlineCodeColor,
        )
    ) {
        append(code)
    }
    return closing + tickCount
}

private class LinkMatch(
    val url: String,
    val labelStart: Int,
    val labelEnd: Int,
    val end: Int,
)

private fun matchLink(text: String, start: Int, to: Int): LinkMatch? {
    var j = start + 1
    var bracketDepth = 0
    while (j < to) {
        when (text[j]) {
            '\\' -> j += 2
            '[' -> {
                bracketDepth++
                j++
            }

            ']' -> {
                if (bracketDepth == 0) break
                bracketDepth--
                j++
            }

            else -> j++
        }
    }
    if (j >= to || text[j] != ']') return null
    val labelEnd = j
    if (j + 1 >= to || text[j + 1] != '(') return null

    var k = j + 2
    var parenDepth = 0
    while (k < to) {
        when (text[k]) {
            '\\' -> k += 2
            '(' -> {
                parenDepth++
                k++
            }

            ')' -> {
                if (parenDepth == 0) break
                parenDepth--
                k++
            }

            else -> k++
        }
    }
    if (k >= to || text[k] != ')') return null
    val url = text.substring(j + 2, k).trim().substringBefore(' ').substringBefore('\t')
    if (url.isEmpty()) return null
    return LinkMatch(url, start + 1, labelEnd, k + 1)
}

/**
 * 尝试在 [start] 处识别强调标记。
 *
 * [underscore] 为 true 时套用 `_` 的边界规则：开头不能贴着字母数字，结尾后面
 * 也不能紧跟字母数字，因此 `snake_case_identifiers` 不会被拆成斜体。
 *
 * @return 强调片段结束后的位置；不是强调时返回 -1。
 */
private fun tryEmphasis(
    builder: AnnotatedString.Builder,
    text: String,
    start: Int,
    to: Int,
    styles: InlineMarkdownStyles,
    marker: Char,
    underscore: Boolean,
    citations: MutableSet<Int>,
): Int {
    val run = countRun(text, start, to, marker).coerceAtMost(3)
    val candidates = when (run) {
        3 -> intArrayOf(3, 2, 1)
        2 -> intArrayOf(2, 1)
        else -> intArrayOf(1)
    }
    if (underscore && start > 0 && text[start - 1].isLetterOrDigit()) return -1
    for (length in candidates) {
        if (start + length >= to) continue
        if (text[start + length].isWhitespace()) continue
        val closing = findExactRun(text, start + length, to, marker, length)
        if (closing < 0 || closing <= start + length) continue
        if (text[closing - 1].isWhitespace()) continue
        if (underscore && closing + length < to && text[closing + length].isLetterOrDigit()) {
            continue
        }
        val style = when {
            length >= 3 -> SpanStyle(fontWeight = FontWeight.Bold, fontStyle = FontStyle.Italic)
            length == 2 -> SpanStyle(fontWeight = FontWeight.Bold)
            else -> SpanStyle(fontStyle = FontStyle.Italic)
        }
        builder.withStyle(style) {
            appendInline(this, text, start + length, closing, styles, citations)
        }
        return closing + length
    }
    return -1
}

private fun tryStrikethrough(
    builder: AnnotatedString.Builder,
    text: String,
    start: Int,
    to: Int,
    styles: InlineMarkdownStyles,
    citations: MutableSet<Int>,
): Int {
    if (start + 1 >= to || text[start + 1] != '~') return -1
    if (start + 2 >= to || text[start + 2].isWhitespace()) return -1
    val closing = findExactRun(text, start + 2, to, '~', 2)
    if (closing < 0 || closing <= start + 2) return -1
    if (text[closing - 1].isWhitespace()) return -1
    builder.withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) {
        appendInline(this, text, start + 2, closing, styles, citations)
    }
    return closing + 2
}

private fun countRun(text: String, start: Int, to: Int, marker: Char): Int {
    var count = 0
    while (start + count < to && text[start + count] == marker) count++
    return count
}

/** 找一段长度恰好为 [length] 的标记串；跳过被反斜杠转义的那一个。 */
private fun findExactRun(
    text: String,
    from: Int,
    to: Int,
    marker: Char,
    length: Int,
): Int {
    var i = from
    while (i < to) {
        if (text[i] == marker && (i == 0 || text[i - 1] != '\\')) {
            val run = countRun(text, i, to, marker)
            if (run == length) return i
            i += run
        } else {
            i++
        }
    }
    return -1
}
