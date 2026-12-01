package com.chatbot.android.ui.markdown

import androidx.compose.runtime.Immutable

/**
 * 一段助手正文切出来的顶层 Markdown 块。
 *
 * [closed] 只在流式解析时有意义：为 true 表示这个块已经由「后面还跟着完整的一行」
 * 确定了边界，后续再来的字符不会再改写它。Compose 侧据此配合稳定 key 跳过重组。
 */
@Immutable
sealed interface MarkdownBlock {
    val closed: Boolean

    data class Paragraph(
        val text: String,
        override val closed: Boolean,
    ) : MarkdownBlock

    /** [level] 为 1..6，对应 `#` 到 `######`。 */
    data class Heading(
        val level: Int,
        val text: String,
        override val closed: Boolean,
    ) : MarkdownBlock {
        init {
            require(level in 1..6) { "标题级别必须在 1..6：$level" }
        }
    }

    /** [language] 是围栏信息串里的第一个词，没有时为空；未闭合的围栏也算代码块，避免闪烁。 */
    data class CodeBlock(
        val language: String?,
        val code: String,
        override val closed: Boolean,
    ) : MarkdownBlock

    data class BlockQuote(
        val text: String,
        override val closed: Boolean,
    ) : MarkdownBlock

    /** `- ` / `* ` / `+ ` 开头的连续条目。 */
    data class BulletList(
        val items: List<String>,
        override val closed: Boolean,
    ) : MarkdownBlock

    /** `1. ` 开头的连续条目；[start] 是第一项的序号。 */
    data class OrderedList(
        val start: Int,
        val items: List<String>,
        override val closed: Boolean,
    ) : MarkdownBlock

    /** `---`、`***`、`___`；只有整行完整时才成立，因此恒为闭合。 */
    data object ThematicBreak : MarkdownBlock {
        override val closed: Boolean get() = true
    }
}
