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
import androidx.compose.ui.unit.em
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
    /** 行内公式还没画好（或者 LaTeX 有错）时，显示公式原文用的颜色。 */
    val mathFallbackColor: Color = Color.Unspecified,
)

/**
 * 解析结果：带样式的文本、其中引用角标对应的来源编号（按出现顺序），
 * 以及行内公式（id → LaTeX 原文）。
 */
data class ParsedInlineMarkdown(
    val text: AnnotatedString,
    val citationNumbers: Set<Int>,
    /** 正文里每个行内公式的 id（[mathInlineId]）到它的 LaTeX；界面按 id 换成画好的图片。 */
    val inlineMath: Map<String, String> = emptyMap(),
)

/** 行内内容 id 的前缀；第 [number] 个来源的角标 id 为 `cite:<number>`。 */
const val CITATION_INLINE_PREFIX: String = "cite:"

fun citationInlineId(number: Int): String = CITATION_INLINE_PREFIX + number

/** 行内内容 id 的前缀；正文里第 [index] 个公式的 id 为 `math:<index>`（按出现顺序）。 */
const val MATH_INLINE_PREFIX: String = "math:"

fun mathInlineId(index: Int): String = MATH_INLINE_PREFIX + index

/**
 * 解析行内 Markdown：行内代码、粗体、斜体、粗斜体、删除线、链接、行内公式、`[citation:N]` 角标
 * 与反斜杠转义。返回 [ParsedInlineMarkdown]：`[citation:N]` 变成一个行内内容占位，
 * id 为 [citationInlineId]，由界面换成角标；行内公式同理，id 为 [mathInlineId]。
 *
 * 行内公式有三种写法，与 Web 一致：`$…$`、`$$…$$`、`\(…\)` 和 `\[…\]`，里面不再解析
 * Markdown。`$…$` 容易和价钱混起来，所以只认 Pandoc 的那一套规则（见 [matchDollarMath]）：
 * `$5 and $10`、`costs $5 or $10`、`$100.` 都保持原样，不是公式。
 *
 * [isMathRendered] 为 false 的公式不放占位，改成等宽字体的公式原文，可以正常折行。
 * 公式是异步画的，还没画好或者 LaTeX 有错时界面就用这种方式显示。
 *
 * `_` 只在不贴着字母数字时才算强调（`snake_case_identifiers` 保持原样）。
 */
fun parseInlineMarkdownWithCitations(
    text: String,
    styles: InlineMarkdownStyles,
    isMathRendered: (id: String) -> Boolean = { true },
): ParsedInlineMarkdown {
    if (text.isEmpty()) return ParsedInlineMarkdown(AnnotatedString(""), emptySet())
    val output = InlineOutput()
    val annotated = buildAnnotatedString {
        appendInline(this, text, 0, text.length, styles, output, isMathRendered)
    }
    return ParsedInlineMarkdown(annotated, output.citations, output.math)
}

/** 只需要文本时用的简写。 */
fun parseInlineMarkdown(text: String, styles: InlineMarkdownStyles): AnnotatedString =
    parseInlineMarkdownWithCitations(text, styles).text

private val CITATION = Regex("""\[citation:(\d+)]""")
/** 反斜杠能转义的字符。`$` 在内：`\$` 是字面上的美元符号（与 GFM、Web 一致），不能开头一条公式。 */
private const val ESCAPABLE = "\\`*_{}[]()#+-.!|~>$"

private fun appendInline(
    builder: AnnotatedString.Builder,
    text: String,
    from: Int,
    to: Int,
    styles: InlineMarkdownStyles,
    output: InlineOutput,
    isMathRendered: (String) -> Boolean,
) {
    var i = from
    while (i < to) {
        when (val c = text[i]) {
            // `\(…\)`、`\[…\]` 是行内公式；找不到配对的闭合时退回普通的反斜杠转义。
            '\\' -> {
                val math = if (i + 1 < to && (text[i + 1] == '(' || text[i + 1] == '[')) {
                    matchBracketMath(text, i, to)
                } else {
                    null
                }
                if (math != null) {
                    i = appendMath(builder, text, math, styles, output, isMathRendered)
                } else if (i + 1 < to && ESCAPABLE.indexOf(text[i + 1]) >= 0) {
                    builder.append(text[i + 1])
                    i += 2
                } else {
                    builder.append(c)
                    i++
                }
            }

            '$' -> {
                val math = matchDollarMath(text, i, to)
                if (math != null) {
                    i = appendMath(builder, text, math, styles, output, isMathRendered)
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
                    output.citations += number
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
                            appendInline(this, text, link.labelStart, link.labelEnd, styles, output, isMathRendered)
                        }
                        i = link.end
                    } else {
                        builder.append(c)
                        i++
                    }
                }
            }

            '*' -> {
                val end = tryEmphasis(builder, text, i, to, styles, '*', false, output, isMathRendered)
                if (end > i) {
                    i = end
                } else {
                    builder.append(c)
                    i++
                }
            }

            '_' -> {
                val end = tryEmphasis(builder, text, i, to, styles, '_', true, output, isMathRendered)
                if (end > i) {
                    i = end
                } else {
                    builder.append(c)
                    i++
                }
            }

            '~' -> {
                val end = tryStrikethrough(builder, text, i, to, styles, output, isMathRendered)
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

/** 解析途中收集的行内结果：引用角标的编号，以及行内公式（id → LaTeX）。 */
private class InlineOutput {
    val citations = LinkedHashSet<Int>()
    val math = LinkedHashMap<String, String>()
}

/**
 * 放一个行内公式并返回它之后的位置。画好了的公式是一个行内内容占位（备用文字是 LaTeX 原文），
 * id 是它在正文里的序号；没画好的是等宽字体的原文，颜色淡一档，太长时正常折行。
 */
private fun appendMath(
    builder: AnnotatedString.Builder,
    text: String,
    match: InlineMathMatch,
    styles: InlineMarkdownStyles,
    output: InlineOutput,
    isMathRendered: (String) -> Boolean,
): Int {
    val latex = text.substring(match.contentStart, match.contentEnd).trim()
    val id = mathInlineId(output.math.size)
    output.math[id] = latex
    if (isMathRendered(id)) {
        builder.appendInlineContent(id = id, alternateText = latex)
    } else {
        builder.withStyle(MATH_FALLBACK_STYLE.copy(color = styles.mathFallbackColor)) {
            append(latex)
        }
    }
    return match.end
}

/** 没画好的行内公式：等宽字体，比正文小一号。 */
private val MATH_FALLBACK_STYLE = SpanStyle(fontFamily = FontFamily.Monospace, fontSize = 0.86.em)

/** [contentStart], [contentEnd] 是定界符之间的内容，[end] 是闭合定界符之后的位置。 */
private class InlineMathMatch(val contentStart: Int, val contentEnd: Int, val end: Int)

/**
 * 从 [start] 处的 `$` 起匹配 `$…$` 或 `$$…$$`，不是公式时返回 null。
 *
 * 开头 `$` 串的个数就是定界符的长度，闭合定界符是后面第一个同样长度的 `$` 串，
 * 别的长度的 `$` 串算内容。规则（Pandoc 那一套，再加上不碰价钱）：
 *
 * - 开头 `$` 的前一个字符不能是数字，否则是写在前面的价钱（`100$ and 200$`）；
 *   也不能是被反斜杠转义的 `\$`，那一种在主循环里已经当成转义处理掉了。
 * - 闭合 `$` 前面不能是空白；除非开头 `$` 后面也是空白（`$ x $`），那样两边的空白都只是衬垫。
 * - 单个 `$` 的闭合 `$` 后面不能紧跟数字：`$5 and $10` 里第二个 `$` 是另一个价钱的开始。
 *   `$$` 不会出现在价钱里，不受这一条限制。
 * - 第一个同长度的 `$` 串不合格，这里就不是公式，不再往后找（`$5, while $x$` 里的第一个 `$`
 *   配不上，第二个 `$` 另起一个公式）；内容里只有空白的也不算。
 */
private fun matchDollarMath(text: String, start: Int, to: Int): InlineMathMatch? {
    val open = countRun(text, start, to, '$')
    val contentStart = start + open
    if (contentStart >= to) return null
    if (open == 1 && start > 0 && text[start - 1].isDigit()) return null
    val padded = text[contentStart].isWhitespace()
    var i = contentStart
    while (i < to) {
        when (text[i]) {
            '\\' -> i += 2

            '$' -> {
                val run = countRun(text, i, to, '$')
                if (run != open) {
                    i += run
                    continue
                }
                val content = text.substring(contentStart, i)
                val closes = content.isNotBlank() &&
                    (if (padded) content.last().isWhitespace() else !text[i - 1].isWhitespace())
                val currency = open == 1 && i + run < to && text[i + run].isDigit()
                return if (closes && !currency) InlineMathMatch(contentStart, i, i + run) else null
            }

            else -> i++
        }
    }
    return null
}

/**
 * 从 [start] 处的 `\(` 或 `\[` 起匹配 `\(…\)`、`\[…\]`，没有配对的闭合时返回 null。
 * 括号必须配对，内容里可以有空白和换行，`\` 加别的字符算内容（转义）。
 */
private fun matchBracketMath(text: String, start: Int, to: Int): InlineMathMatch? {
    val close = if (text[start + 1] == '(') ')' else ']'
    var i = start + 2
    while (i < to) {
        if (text[i] == '\\') {
            if (i + 1 < to && text[i + 1] == close) {
                val content = text.substring(start + 2, i)
                return if (content.isBlank()) null else InlineMathMatch(start + 2, i, i + 2)
            }
            i += 2
        } else {
            i++
        }
    }
    return null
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
    output: InlineOutput,
    isMathRendered: (String) -> Boolean,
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
            appendInline(this, text, start + length, closing, styles, output, isMathRendered)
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
    output: InlineOutput,
    isMathRendered: (String) -> Boolean,
): Int {
    if (start + 1 >= to || text[start + 1] != '~') return -1
    if (start + 2 >= to || text[start + 2].isWhitespace()) return -1
    val closing = findExactRun(text, start + 2, to, '~', 2)
    if (closing < 0 || closing <= start + 2) return -1
    if (text[closing - 1].isWhitespace()) return -1
    builder.withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) {
        appendInline(this, text, start + 2, closing, styles, output, isMathRendered)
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
