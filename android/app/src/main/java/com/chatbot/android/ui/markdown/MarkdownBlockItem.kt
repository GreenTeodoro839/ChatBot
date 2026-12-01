package com.chatbot.android.ui.markdown

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.Placeholder
import androidx.compose.ui.text.PlaceholderVerticalAlign
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.chatbot.android.ui.theme.LocalChatBotColors
import kotlinx.coroutines.delay

// ---------------------------------------------------------------------------
// 排版
// ---------------------------------------------------------------------------

/**
 * 一档 Markdown 的排版：正文的字号行高、各级标题、块间距和行内样式。
 * 助手正文与过程文字（思考、工具调用前的说明）各有一档。
 */
@Immutable
data class MarkdownStyle(
    val body: TextStyle,
    /** 四级及以下的标题。 */
    val strong: TextStyle,
    val h1: TextStyle,
    val h2: TextStyle,
    val h3: TextStyle,
    /** 块与块之间的距离。 */
    val blockSpacing: Dp,
    /** 标题上方在 [blockSpacing] 之外再加的距离。 */
    val headingTopSpacing: Dp,
    val listItemSpacing: Dp,
    /** 分隔线上下在 [blockSpacing] 之外再加的距离。 */
    val ruleSpacing: Dp,
    val inline: InlineMarkdownStyles,
)

private val CodeText = TextStyle(
    fontFamily = FontFamily.Monospace,
    fontWeight = FontWeight.Normal,
    fontSize = 13.sp,
    lineHeight = 22.sp,
)

/** 助手正文：15.5sp / 24sp，引用角标 14dp 宽、15dp 高。 */
@Composable
fun rememberBodyMarkdownStyle(): MarkdownStyle {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    val base = MaterialTheme.typography.bodyLarge
    return remember(scheme, chatColors) {
        MarkdownStyle(
            body = base,
            strong = base.copy(fontWeight = FontWeight.SemiBold),
            h1 = base.copy(fontWeight = FontWeight.Bold, fontSize = 20.sp, lineHeight = 30.sp),
            h2 = base.copy(fontWeight = FontWeight.Bold, fontSize = 18.sp, lineHeight = 28.sp),
            h3 = base.copy(fontWeight = FontWeight.Bold, fontSize = 16.sp, lineHeight = 26.sp),
            blockSpacing = 8.dp,
            headingTopSpacing = 8.dp,
            listItemSpacing = 4.dp,
            ruleSpacing = 8.dp,
            inline = InlineMarkdownStyles(
                linkColor = scheme.primary,
                inlineCodeBg = chatColors.inlineCode,
                inlineCodeColor = scheme.onSurface,
                citationBg = chatColors.citationBadge,
                citationColor = chatColors.labelTertiary,
                citationBorder = chatColors.borderL1,
                citationWidth = 17.sp,
                citationWideWidth = 22.sp,
                citationHeight = 15.sp,
                citationFontSize = 9.5.sp,
            ),
        )
    }
}

/** 过程文字：小一号（13.5sp / 21sp），引用角标也相应小一号。 */
@Composable
fun rememberProcessMarkdownStyle(): MarkdownStyle {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    return remember(scheme, chatColors) {
        val body = TextStyle(
            fontWeight = FontWeight.Normal,
            fontSize = 13.5.sp,
            lineHeight = 21.sp,
        )
        MarkdownStyle(
            body = body,
            strong = body.copy(fontWeight = FontWeight.SemiBold),
            h1 = body.copy(fontWeight = FontWeight.Bold),
            h2 = body.copy(fontWeight = FontWeight.Bold),
            h3 = body.copy(fontWeight = FontWeight.Bold),
            blockSpacing = 6.dp,
            headingTopSpacing = 6.dp,
            listItemSpacing = 2.dp,
            ruleSpacing = 8.dp,
            inline = InlineMarkdownStyles(
                linkColor = scheme.primary,
                inlineCodeBg = chatColors.inlineCode,
                inlineCodeColor = scheme.onSurfaceVariant,
                citationBg = chatColors.citationBadge,
                citationColor = chatColors.labelTertiary,
                citationBorder = chatColors.borderL1,
                citationWidth = 15.sp,
                citationWideWidth = 20.sp,
                citationHeight = 13.sp,
                citationFontSize = 8.5.sp,
            ),
        )
    }
}

// ---------------------------------------------------------------------------
// 块渲染
// ---------------------------------------------------------------------------

/** 把一批顶层块从上到下排开，块间距取自 [style]。 */
@Composable
fun MarkdownBlocks(
    blocks: List<MarkdownBlock>,
    style: MarkdownStyle,
    textColor: Color,
    onCitationClick: (Int) -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier,
        verticalArrangement = Arrangement.spacedBy(style.blockSpacing),
    ) {
        for (block in blocks) {
            MarkdownBlockView(block, style, textColor, onCitationClick)
        }
    }
}

/**
 * 渲染一个顶层 Markdown 块。行内解析按文本缓存，代码高亮按代码缓存；
 * 流式时只有末尾那个还在变化的块会重新解析。
 * `when` 对 [MarkdownBlock] 穷举且没有 `else`。
 */
@Composable
fun MarkdownBlockView(
    block: MarkdownBlock,
    style: MarkdownStyle,
    textColor: Color,
    onCitationClick: (Int) -> Unit,
    modifier: Modifier = Modifier,
) {
    when (block) {
        is MarkdownBlock.Paragraph ->
            MarkdownText(block.text, style.body, style, textColor, onCitationClick, modifier)

        is MarkdownBlock.Heading -> {
            val textStyle = when (block.level) {
                1 -> style.h1
                2 -> style.h2
                3 -> style.h3
                else -> style.strong
            }
            MarkdownText(
                text = block.text,
                textStyle = textStyle,
                style = style,
                textColor = textColor,
                onCitationClick = onCitationClick,
                modifier = modifier.padding(top = style.headingTopSpacing),
            )
        }

        is MarkdownBlock.CodeBlock -> CodeBlockCard(block, modifier)

        is MarkdownBlock.BlockQuote -> MarkdownText(
            text = block.text,
            textStyle = style.body,
            style = style,
            textColor = textColor,
            onCitationClick = onCitationClick,
            modifier = modifier
                .padding(start = 14.dp)
                .quoteBar(LocalChatBotColors.current.labelCaption),
        )

        is MarkdownBlock.BulletList -> ListBlock(
            markers = block.items.map { "•" },
            items = block.items,
            style = style,
            textColor = textColor,
            onCitationClick = onCitationClick,
            modifier = modifier,
        )

        is MarkdownBlock.OrderedList -> ListBlock(
            markers = block.items.indices.map { "${block.start + it}." },
            items = block.items,
            style = style,
            textColor = textColor,
            onCitationClick = onCitationClick,
            modifier = modifier,
        )

        MarkdownBlock.ThematicBreak -> HorizontalDivider(
            modifier = modifier.padding(vertical = style.ruleSpacing),
            thickness = 1.dp,
            color = LocalChatBotColors.current.borderL2,
        )
    }
}

/** 一段带行内样式的文字；`[citation:N]` 在这里换成角标。 */
@Composable
private fun MarkdownText(
    text: String,
    textStyle: TextStyle,
    style: MarkdownStyle,
    textColor: Color,
    onCitationClick: (Int) -> Unit,
    modifier: Modifier = Modifier,
) {
    val parsed = remember(text, style.inline) { parseInlineMarkdownWithCitations(text, style.inline) }
    val inlineContent = rememberCitationContent(parsed.citationNumbers, style.inline, onCitationClick)
    Text(
        text = parsed.text,
        modifier = modifier.fillMaxWidth(),
        style = textStyle,
        color = textColor,
        inlineContent = inlineContent,
    )
}

@Composable
private fun ListBlock(
    markers: List<String>,
    items: List<String>,
    style: MarkdownStyle,
    textColor: Color,
    onCitationClick: (Int) -> Unit,
    modifier: Modifier = Modifier,
) {
    // 序号一列按最宽的序号留出位置（至少 18dp，与 Web 的列表缩进一致），各位数不同的序号才对得齐。
    val markerWidth = maxOf(MARKER_MIN_WIDTH, MARKER_CHAR_WIDTH * (markers.maxOfOrNull { it.length } ?: 0))
    val markerColor = MaterialTheme.colorScheme.onSurfaceVariant
    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(style.listItemSpacing),
    ) {
        items.forEachIndexed { index, item ->
            Row(modifier = Modifier.fillMaxWidth()) {
                Text(
                    text = markers[index],
                    modifier = Modifier.width(markerWidth),
                    style = style.body,
                    color = markerColor,
                    maxLines = 1,
                    softWrap = false,
                )
                MarkdownText(
                    text = item,
                    textStyle = style.body,
                    style = style,
                    textColor = textColor,
                    onCitationClick = onCitationClick,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

private val MARKER_MIN_WIDTH = 18.dp
private val MARKER_CHAR_WIDTH = 8.dp

/** 引用块左侧的细竖条（2dp），画在文字左边的留白里。 */
private fun Modifier.quoteBar(color: Color): Modifier = drawBehind {
    drawRect(
        color = color,
        topLeft = Offset(-14.dp.toPx(), 0f),
        size = Size(2.dp.toPx(), size.height),
    )
}

// ---------------------------------------------------------------------------
// 引用角标
// ---------------------------------------------------------------------------
/**
 * 正文里每个引用角标对应的行内内容，id 为 [citationInlineId]。
 *
 * 占位的宽高照搬 Web 的 `.ds-markdown-cite`：高 15dp，一位数 14dp、两位数 19dp 宽，
 * 外加左边 2dp、右边 1dp 的留白。占位顶边对齐整行的顶边，所以角标浮在字的上方，
 * 像上标一样，并且不改变这一行的行高与基线。
 */
@Composable
private fun rememberCitationContent(
    numbers: Set<Int>,
    styles: InlineMarkdownStyles,
    onCitationClick: (Int) -> Unit,
): Map<String, InlineTextContent> {
    val currentOnClick by rememberUpdatedState(onCitationClick)
    return remember(numbers, styles) {
        numbers.associate { number ->
            citationInlineId(number) to InlineTextContent(
                Placeholder(
                    width = if (number >= 10) styles.citationWideWidth else styles.citationWidth,
                    height = styles.citationHeight,
                    placeholderVerticalAlign = PlaceholderVerticalAlign.Top,
                ),
            ) {
                CitationBadge(number, styles) { currentOnClick(number) }
            }
        }
    }
}

/** 角标的形状：右上三个角是圆的，左下角是直角（Web 的 `6px 6px 6px 0`）。 */
private val CitationShape = RoundedCornerShape(topStart = 6.dp, topEnd = 6.dp, bottomEnd = 6.dp, bottomStart = 0.dp)

/**
 * 引用角标：浅灰底、半像素细边、只有数字的小标。点一下打开对应的来源。
 */
@Composable
private fun CitationBadge(number: Int, styles: InlineMarkdownStyles, onClick: () -> Unit) {
    val density = LocalDensity.current
    val slotWidth = with(density) {
        (if (number >= 10) styles.citationWideWidth else styles.citationWidth).toDp()
    }
    val height = with(density) { styles.citationHeight.toDp() }
    Box(
        modifier = Modifier
            .size(slotWidth, height)
            .clickable(onClick = onClick),
    ) {
        Box(
            modifier = Modifier
                .offset(x = 2.dp)
                .width(slotWidth - 3.dp)
                .height(height)
                .clip(CitationShape)
                .background(styles.citationBg)
                .border(0.5.dp, styles.citationBorder, CitationShape),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = number.toString(),
                style = TextStyle(
                    fontFamily = FontFamily.Monospace,
                    fontWeight = FontWeight.Medium,
                    fontSize = styles.citationFontSize,
                    lineHeight = 10.sp,
                    fontFeatureSettings = "tnum",
                    color = styles.citationColor,
                    platformStyle = PlatformTextStyle(includeFontPadding = false),
                ),
                maxLines = 1,
                softWrap = false,
            )
        }
    }
}

// ---------------------------------------------------------------------------
// 代码块
// ---------------------------------------------------------------------------

/**
 * 代码块，与 Web 的 `.md-code-block` 一致：12dp 圆角、顶栏放语言名和复制按钮、
 * 代码 13sp / 22sp 等宽并自动换行。着色结果按代码缓存，流式时随末尾一起更新。
 */
@Composable
private fun CodeBlockCard(block: MarkdownBlock.CodeBlock, modifier: Modifier) {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    val context = LocalContext.current
    val isDark = scheme.background.luminance() < 0.5f
    var copied by remember(block.code) { mutableStateOf(false) }
    val highlighted = remember(block.code, block.language, isDark) {
        highlightCode(block.code, block.language, isDark)
    }

    LaunchedEffect(copied) {
        if (copied) {
            delay(1_500L)
            copied = false
        }
    }

    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(12.dp),
        color = chatColors.codeBlock,
    ) {
        Column {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(chatColors.codeBlockBanner)
                    .height(40.dp)
                    .padding(horizontal = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = block.language.orEmpty(),
                    modifier = Modifier
                        .weight(1f)
                        .padding(start = 8.dp),
                    style = TextStyle(
                        fontFamily = FontFamily.Monospace,
                        fontWeight = FontWeight.Normal,
                        fontSize = 12.sp,
                        lineHeight = 18.sp,
                    ),
                    color = scheme.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(8.dp))
                        .clickable {
                            copyCode(context, block.code)
                            copied = true
                        }
                        .padding(horizontal = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(
                        imageVector = ReplyIcons.Copy,
                        contentDescription = null,
                        modifier = Modifier.size(14.dp),
                        tint = scheme.onSurfaceVariant,
                    )
                    Spacer(Modifier.width(3.dp))
                    Text(
                        text = if (copied) "已复制" else "复制",
                        style = TextStyle(
                            fontWeight = FontWeight.Normal,
                            fontSize = 13.sp,
                            lineHeight = 20.sp,
                        ),
                        color = scheme.onSurfaceVariant,
                    )
                }
            }
            if (block.code.isNotEmpty()) {
                Text(
                    text = highlighted,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(16.dp),
                    style = CodeText,
                    color = scheme.onSurface,
                )
            }
        }
    }
}

private fun copyCode(context: Context, code: String) {
    val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        ?: return
    clipboard.setPrimaryClip(ClipData.newPlainText("markdown-code", code))
}
