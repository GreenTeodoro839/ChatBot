package com.chatbot.android.ui.markdown

/** 块级公式的定界符：`$$` 或 `\[`。 */
internal enum class MathFence {
    DOLLARS,
    BRACKET,
}

/**
 * 一行作为块级公式开头时识别出的信息。规则照搬 Web 的 `micromark-extension-llm-math`：
 *
 * - 开头是 `\[`：后面的内容都算公式。同一行里有后面只跟空白的 `\]` 时，这一行自己就是一条
 *   公式（[singleLine]）；否则公式延续到后面的行，直到单独一行的 `\]`。
 * - 开头是两个以上的 `$`：后面是空白就是纯粹的起始行；后面是「内容 + 同样多的 `$` + 空白」
 *   就是写在一行里的公式；后面是别的内容、并且行内不再出现 `$`，开头行上就带着第一行内容
 *   （Web 把它当作注释，不显示）。行内还出现别的 `$` 的（`$$x$$ 是答案`）是段落，返回 null。
 *
 * [latex] 在单行公式里是公式本身；其余是开头行上定界符之后的内容，没有时为空串。
 * [dollars] 是开头 `$` 的个数，闭合行里的 `$` 不能比它少。
 */
internal class MathOpen(
    val fence: MathFence,
    val dollars: Int,
    val latex: String,
    val singleLine: Boolean,
)

/** 末尾还没写完的那一行是否已经是确定的块级公式开头（见 [isSettledMathStart]）。 */
internal fun isSettledMathStart(line: String): Boolean {
    var start = 0
    while (start < line.length && start < 3 && line[start] == ' ') start++
    return line.startsWith("\\[", start)
}

/**
 * 这一行是不是块级公式的开头，不是时返回 null。
 *
 * 行首最多允许三个空格，与围栏、标题等其它块一致。
 */
internal fun matchMathOpen(line: String): MathOpen? {
    var start = 0
    while (start < line.length && start < 3 && line[start] == ' ') start++
    if (line.startsWith("\\[", start)) {
        val rest = line.substring(start + 2)
        val close = closingBracket(rest)
        return if (close < 0) {
            MathOpen(MathFence.BRACKET, 0, rest.trim(), singleLine = false)
        } else {
            MathOpen(MathFence.BRACKET, 0, rest.substring(0, close).trim(), singleLine = true)
        }
    }
    var dollars = 0
    while (start + dollars < line.length && line[start + dollars] == '$') dollars++
    if (dollars < 2) return null
    val rest = line.substring(start + dollars)
    if (rest.isBlank()) return MathOpen(MathFence.DOLLARS, dollars, "", singleLine = false)
    val close = closingDollars(rest, dollars)
    if (close >= 0) {
        return MathOpen(MathFence.DOLLARS, dollars, rest.substring(0, close).trim(), singleLine = true)
    }
    if (rest.contains('$')) return null
    return MathOpen(MathFence.DOLLARS, dollars, rest.trim(), singleLine = false)
}

/** 这一行是不是 [open] 那条多行公式的闭合行：只含 `\]`，或者只含不少于开头个数的 `$`。 */
internal fun isMathClose(line: String, open: MathOpen): Boolean {
    val body = line.trim()
    return when (open.fence) {
        MathFence.BRACKET -> body == "\\]"
        MathFence.DOLLARS -> body.length >= open.dollars && body.all { it == '$' }
    }
}

/** `rest` 里第一个后面只跟空白的 `\]` 的位置；没有时返回 -1。 */
private fun closingBracket(rest: String): Int {
    var i = 0
    while (i < rest.length) {
        if (rest[i] == '\\') {
            if (i + 1 < rest.length && rest[i + 1] == ']' && rest.substring(i + 2).isBlank()) return i
            i += 2
        } else {
            i++
        }
    }
    return -1
}

/**
 * `rest` 里闭合定界符的位置：第一个 `$` 串（不少于 [open] 个）后面只跟空白时才算，
 * 否则直接返回 -1，这一行不是单行公式。被反斜杠转义的 `\$` 不算。
 */
private fun closingDollars(rest: String, open: Int): Int {
    var i = 0
    while (i < rest.length) {
        if (rest[i] == '\\') {
            i += 2
        } else if (rest[i] == '$') {
            var run = 0
            while (i + run < rest.length && rest[i + run] == '$') run++
            return if (run >= open && rest.substring(i + run).isBlank()) i else -1
        } else {
            i++
        }
    }
    return -1
}
