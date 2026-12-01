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

    /**
     * 块级公式：`$$ … $$` 或 `\[ … \]`。[latex] 是定界符之间的内容，首尾空白已去掉。
     * 没有等到闭合定界符（流式中还在写，或者正文到此为止）时 [closed] 为 false。
     */
    data class MathBlock(
        val latex: String,
        override val closed: Boolean,
    ) : MarkdownBlock

    /** GFM 表格一列的对齐方式，由分隔行里的 `:` 决定；没有 `:` 时是 [START]。 */
    enum class TableAlignment {
        START,
        CENTER,
        END,
    }

    /**
     * GFM 管道表格。[headers] 与 [rows] 的单元格是没有做行内解析的原文（首尾空白已去掉，
     * 转义的管道 `\|` 原样保留），渲染时再解析粗体、行内代码、链接、行内公式和引用。
     * 单元格数不足的补空、多出的截掉，每一行都与 [headers] 等长。
     * 流式时行还会增加，直到后面出现空行或别的块，[closed] 才为 true。
     */
    data class Table(
        val headers: List<String>,
        val alignments: List<TableAlignment>,
        val rows: List<List<String>>,
        override val closed: Boolean,
    ) : MarkdownBlock

    data class BlockQuote(
        val text: String,
        override val closed: Boolean,
    ) : MarkdownBlock

    /**
     * 独占一行的图片 `![alt](src)`。[alt] 是行内原文（转义原样保留），[src] 是括号里的地址
     * （尖括号已去掉、标题已丢掉），换成什么地址去加载由显示的时候决定。
     * 这一行还没换行时 [closed] 为 false：它后面再跟几个字就成了段落里的一行。
     */
    data class Image(
        val alt: String,
        val src: String,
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
