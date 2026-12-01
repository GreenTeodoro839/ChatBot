package com.chatbot.android.ui.markdown

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.chatbot.android.domain.AssistantMessage
import com.chatbot.android.domain.ServerToolUseBlock
import com.chatbot.android.domain.TextPart
import com.chatbot.android.domain.ThinkingPart
import com.chatbot.android.domain.ToolPart
import com.chatbot.android.domain.ToolPartStatus
import com.chatbot.android.domain.WebFetchToolResultBlock
import com.chatbot.android.domain.WebSearchToolResultBlock
import com.chatbot.android.ui.theme.LocalChatBotColors
import kotlinx.coroutines.delay

// ---------------------------------------------------------------------------
// LazyColumn 条目
// ---------------------------------------------------------------------------

/**
 * [ChatScreen] 把一条助手回复展开成的 `LazyColumn` 条目。
 *
 * key 形如 `"${messageId}:${blockIndex}:${subIndex}"`，已闭合的 Markdown 块内容
 * 不再变化，Compose 直接跳过测量与重组。
 */
sealed interface ReplyRenderItem {
    val key: String
    val blockIndex: Int

    data class Thinking(
        override val key: String,
        override val blockIndex: Int,
        val part: ThinkingPart,
        val isStreaming: Boolean,
    ) : ReplyRenderItem

    data class Markdown(
        override val key: String,
        override val blockIndex: Int,
        val subIndex: Int,
        val block: MarkdownBlock,
    ) : ReplyRenderItem

    data class ToolSummary(
        override val key: String,
        override val blockIndex: Int,
        val toolPart: ToolPart,
    ) : ReplyRenderItem
}

/**
 * 把一条助手回复展开成渲染条目。
 *
 * 对 [ReplyBlock] 的 `when` 是穷举的、没有 `else`：后端新增块类型时编译期报错
 * （见 doc/android/04-conformance.md）。服务端搜索/读网页块在 A1 先不展示。
 */
fun flattenAssistantReply(
    message: AssistantMessage,
    isStreaming: Boolean,
): List<ReplyRenderItem> {
    val items = ArrayList<ReplyRenderItem>()
    message.blocks.forEachIndexed { blockIndex, block ->
        when (block) {
            is ThinkingPart -> items.add(
                ReplyRenderItem.Thinking(
                    key = "${message.id}:$blockIndex:0",
                    blockIndex = blockIndex,
                    part = block,
                    isStreaming = isStreaming,
                )
            )

            is TextPart -> MarkdownBlockSplitter.split(block.text, isStreaming)
                .forEachIndexed { subIndex, markdown ->
                    items.add(
                        ReplyRenderItem.Markdown(
                            key = "${message.id}:$blockIndex:$subIndex",
                            blockIndex = blockIndex,
                            subIndex = subIndex,
                            block = markdown,
                        )
                    )
                }

            is ToolPart -> items.add(
                ReplyRenderItem.ToolSummary(
                    key = "${message.id}:$blockIndex:0",
                    blockIndex = blockIndex,
                    toolPart = block,
                )
            )

            is ServerToolUseBlock,
            is WebSearchToolResultBlock,
            is WebFetchToolResultBlock
            -> Unit
        }
    }
    return items
}

// ---------------------------------------------------------------------------
// 块渲染
// ---------------------------------------------------------------------------

/** 渲染一个顶层 Markdown 块；`when` 同样保持穷举、无 `else`。 */
@Composable
fun MarkdownBlockView(block: MarkdownBlock, modifier: Modifier = Modifier) {
    val scheme = MaterialTheme.colorScheme
    val inlineStyles = rememberInlineMarkdownStyles()
    when (block) {
        is MarkdownBlock.Paragraph -> Text(
            text = parseInlineMarkdown(block.text, inlineStyles),
            modifier = modifier.fillMaxWidth(),
            style = MaterialTheme.typography.bodyLarge,
            color = scheme.onSurface,
        )

        is MarkdownBlock.Heading -> {
            val style = when (block.level) {
                1 -> MaterialTheme.typography.titleLarge
                2 -> MaterialTheme.typography.titleMedium
                3 -> MaterialTheme.typography.titleSmall
                else -> MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.SemiBold)
            }
            Text(
                text = parseInlineMarkdown(block.text, inlineStyles),
                modifier = modifier
                    .fillMaxWidth()
                    .padding(top = if (block.level == 1) 6.dp else 2.dp),
                style = style,
                color = scheme.onSurface,
            )
        }

        is MarkdownBlock.CodeBlock -> CodeBlockCard(block, modifier)

        is MarkdownBlock.BlockQuote -> Text(
            text = parseInlineMarkdown(block.text, inlineStyles),
            modifier = modifier
                .fillMaxWidth()
                .padding(start = 12.dp, top = 2.dp, bottom = 2.dp)
                .quoteBar(scheme.outline)
                .padding(start = 10.dp),
            style = MaterialTheme.typography.bodyLarge,
            color = scheme.onSurfaceVariant,
        )

        is MarkdownBlock.BulletList -> Column(
            modifier = modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            block.items.forEach { item ->
                ListRow(
                    marker = "•",
                    text = item,
                    markerColor = scheme.onSurfaceVariant,
                    inlineStyles = inlineStyles,
                )
            }
        }

        is MarkdownBlock.OrderedList -> Column(
            modifier = modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            block.items.forEachIndexed { index, item ->
                ListRow(
                    marker = "${block.start + index}.",
                    text = item,
                    markerColor = scheme.onSurfaceVariant,
                    inlineStyles = inlineStyles,
                )
            }
        }

        MarkdownBlock.ThematicBreak -> HorizontalDivider(
            modifier = modifier.padding(vertical = 8.dp),
            color = scheme.outlineVariant,
        )
    }
}

@Composable
private fun ListRow(
    marker: String,
    text: String,
    markerColor: Color,
    inlineStyles: InlineMarkdownStyles,
) {
    Row(modifier = Modifier.fillMaxWidth()) {
        Text(
            text = marker,
            modifier = Modifier.widthIn(min = 20.dp),
            style = MaterialTheme.typography.bodyLarge,
            color = markerColor,
        )
        Text(
            text = parseInlineMarkdown(text, inlineStyles),
            modifier = Modifier.weight(1f),
            style = MaterialTheme.typography.bodyLarge,
            color = MaterialTheme.colorScheme.onSurface,
        )
    }
}

@Composable
private fun CodeBlockCard(block: MarkdownBlock.CodeBlock, modifier: Modifier) {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    val isDark = scheme.background.luminance() < 0.5f
    val context = LocalContext.current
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
        border = BorderStroke(1.dp, scheme.outlineVariant),
    ) {
        Column {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 12.dp, end = 6.dp, top = 6.dp, bottom = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = block.language?.takeIf { it.isNotBlank() } ?: "代码",
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.labelMedium,
                    color = scheme.onSurfaceVariant,
                )
                Text(
                    text = if (copied) "已复制" else "复制",
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .clickable {
                            copyCode(context, block.code)
                            copied = true
                        }
                        .padding(horizontal = 8.dp, vertical = 4.dp),
                    style = MaterialTheme.typography.labelMedium,
                    color = if (copied) scheme.primary else scheme.onSurfaceVariant,
                )
            }
            if (block.code.isNotEmpty()) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                ) {
                    Text(
                        text = highlighted,
                        modifier = Modifier.padding(
                            start = 12.dp,
                            end = 12.dp,
                            top = 2.dp,
                            bottom = 10.dp,
                        ),
                        style = MaterialTheme.typography.bodySmall.copy(
                            fontFamily = FontFamily.Monospace,
                            fontSize = 13.sp,
                            lineHeight = 20.sp,
                        ),
                        color = scheme.onSurface,
                        softWrap = false,
                    )
                }
            }
        }
    }
}

/** A1 的紧凑工具状态胶囊；A2 会换成完整时间线。 */
@Composable
fun ToolStatusChip(part: ToolPart, modifier: Modifier = Modifier) {
    val scheme = MaterialTheme.colorScheme
    val (label, color) = when (part.status) {
        ToolPartStatus.RUNNING -> "运行中" to scheme.primary
        ToolPartStatus.DONE -> "完成" to scheme.onSurfaceVariant
        ToolPartStatus.ERROR -> "失败" to scheme.error
        ToolPartStatus.TIMEOUT -> "超时" to scheme.error
    }
    Surface(
        modifier = modifier,
        shape = RoundedCornerShape(8.dp),
        color = scheme.surfaceContainerLow,
        border = BorderStroke(1.dp, scheme.outlineVariant),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Canvas(Modifier.size(6.dp)) {
                drawCircle(color = color, radius = size.minDimension / 2f)
            }
            Spacer(Modifier.width(6.dp))
            Text(
                text = part.tool,
                style = MaterialTheme.typography.labelMedium,
                color = scheme.onSurface,
            )
            Spacer(Modifier.width(6.dp))
            Text(
                text = label,
                style = MaterialTheme.typography.labelSmall,
                color = color,
            )
        }
    }
}

@Composable
fun rememberInlineMarkdownStyles(): InlineMarkdownStyles {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    return remember(scheme, chatColors) {
        InlineMarkdownStyles(
            linkColor = scheme.primary,
            inlineCodeBg = chatColors.inlineCode,
            inlineCodeColor = scheme.onSurface,
            citationBg = scheme.primaryContainer,
            citationColor = scheme.primary,
        )
    }
}

private fun copyCode(context: Context, code: String) {
    val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        ?: return
    clipboard.setPrimaryClip(ClipData.newPlainText("markdown-code", code))
}

private fun Modifier.quoteBar(color: Color): Modifier = drawBehind {
    drawRoundRect(
        color = color,
        topLeft = Offset.Zero,
        size = Size(3.dp.toPx(), size.height),
        cornerRadius = CornerRadius(1.5.dp.toPx()),
    )
}
