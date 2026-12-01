package com.chatbot.android.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.chatbot.android.domain.AssistantMessage
import com.chatbot.android.domain.ChatUiState
import com.chatbot.android.domain.ReplyStatus
import com.chatbot.android.domain.TextPart
import com.chatbot.android.domain.UserMessage
import com.chatbot.android.domain.stripCitations
import com.chatbot.android.ui.markdown.MarkdownBlockView
import com.chatbot.android.ui.markdown.ReplyRenderItem
import com.chatbot.android.ui.markdown.ThinkingCard
import com.chatbot.android.ui.markdown.ToolStatusChip
import com.chatbot.android.ui.markdown.flattenAssistantReply
import com.chatbot.android.ui.theme.LocalChatBotColors
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch

/**
 * 消息列表。
 *
 * 每条助手回复的每个 Markdown 块都是独立的 `LazyColumn` item，Key 稳定；已闭合的块
 * 不会因为后续流式增量而重新解析或重组。自动贴底只在用户没有主动上滑时生效，
 * 一旦用户拖动查看历史就立刻让出手指，直到滑回底部或点「回到底部」。
 */
@Composable
fun MessageList(
    state: ChatUiState,
    onCopied: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val listState = rememberLazyListState()
    val scope = rememberCoroutineScope()
    // 整份列表只保留这一个状态实例。之前按 activeSessionId 重建，切换会话后
    // nestedScroll 和 LaunchedEffect 仍在改旧实例，界面读的是新实例，自动贴底就再也关不掉。
    val autoFollow = remember { mutableStateOf(true) }
    val thinkingExpansion = remember(state.activeSessionId) { mutableStateMapOf<String, Boolean>() }
    val canScrollForward by remember { derivedStateOf { listState.canScrollForward } }
    val showScrollToBottom = !autoFollow.value && canScrollForward && state.messages.isNotEmpty()

    val nestedScroll = remember {
        object : NestedScrollConnection {
            override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                // 手指向下拖 = 往历史方向滚。在 LazyColumn 消费这次拖动之前就让出自动贴底，
                // 否则新到的流式增量会立刻把列表拉回底部，手指也被抢走。
                if (source == NestedScrollSource.UserInput &&
                    available.y > 0f &&
                    listState.canScrollBackward
                ) {
                    autoFollow.value = false
                }
                return Offset.Zero
            }
        }
    }

    LaunchedEffect(listState) {
        snapshotFlow { listState.isScrollInProgress to listState.canScrollForward }
            .collect { (scrolling, canForward) ->
                if (!scrolling && !canForward) {
                    autoFollow.value = true
                }
            }
    }

    // 首次载入、切换会话、新条目加入以及软键盘改变视口高度时贴底；scrollToItem
    // 不带动画，避免 20fps 的流式更新堆积一串滚动动画。切到新会话（包括首条消息让
    // null 变成新会话 id）时重新打开自动贴底：用户刚发完消息，应该看到回复。
    LaunchedEffect(state.activeSessionId) {
        autoFollow.value = true
        snapshotFlow {
            listState.layoutInfo.totalItemsCount to listState.layoutInfo.viewportSize.height
        }.collect { (count, viewportHeight) ->
            if (autoFollow.value && count > 0 && viewportHeight > 0) {
                listState.scrollToItem(count - 1, Int.MAX_VALUE)
            }
        }
    }

    LaunchedEffect(state.messages, state.isBusy, autoFollow.value) {
        val count = listState.layoutInfo.totalItemsCount
        if (autoFollow.value && count > 0) {
            listState.scrollToItem(count - 1, Int.MAX_VALUE)
        }
    }

    Box(modifier = modifier.fillMaxSize()) {
        if (state.messages.isEmpty()) {
            EmptyChatHint(modifier = Modifier.align(Alignment.Center))
        } else {
            LazyColumn(
                state = listState,
                modifier = Modifier
                    .fillMaxSize()
                    .nestedScroll(nestedScroll),
                contentPadding = PaddingValues(top = 12.dp, bottom = 24.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                state.messages.forEach { message ->
                    when (message) {
                        is UserMessage -> item(key = message.id, contentType = "user") {
                            UserMessageItem(
                                message = message,
                                onCopied = onCopied,
                                modifier = Modifier.animateItem(fadeInSpec = tween(150)),
                            )
                        }

                        is AssistantMessage -> {
                            val streaming = message.id == state.activeReplyId && state.isBusy
                            val blocks = flattenAssistantReply(message, isStreaming = streaming)
                            items(
                                items = blocks,
                                key = { it.key },
                                contentType = { item -> item::class },
                            ) { item ->
                                AssistantBlockItem(
                                    item = item,
                                    expanded = thinkingExpansion[item.key],
                                    onToggleThinking = { key, current ->
                                        thinkingExpansion[key] = !current
                                    },
                                    modifier = Modifier.animateItem(fadeInSpec = tween(150)),
                                )
                            }
                            item(key = "${message.id}:footer", contentType = "footer") {
                                AssistantFooter(
                                    message = message,
                                    isStreaming = streaming,
                                    onCopied = onCopied,
                                    modifier = Modifier.animateItem(fadeInSpec = tween(150)),
                                )
                            }
                        }
                    }
                }
            }
        }

        AnimatedVisibility(
            visible = showScrollToBottom,
            modifier = Modifier
                .align(Alignment.BottomEnd)
                .padding(end = 16.dp, bottom = 16.dp),
            enter = fadeIn() + scaleIn(initialScale = 0.9f),
            exit = fadeOut() + scaleOut(targetScale = 0.9f),
        ) {
            ScrollToBottomButton(
                onClick = {
                    autoFollow.value = true
                    scope.launch {
                        val count = listState.layoutInfo.totalItemsCount
                        if (count > 0) {
                            listState.animateScrollToItem(count - 1, Int.MAX_VALUE)
                        }
                    }
                },
            )
        }
    }
}

@Composable
private fun AssistantBlockItem(
    item: ReplyRenderItem,
    expanded: Boolean?,
    onToggleThinking: (String, Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    when (item) {
        is ReplyRenderItem.Thinking -> {
            val defaultExpanded = item.isStreaming && item.part.endedAt == null
            val isExpanded = expanded ?: defaultExpanded
            ThinkingCard(
                part = item.part,
                isStreaming = item.isStreaming,
                expanded = isExpanded,
                onToggleExpand = { onToggleThinking(item.key, isExpanded) },
                modifier = modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp),
            )
        }

        is ReplyRenderItem.Markdown -> MarkdownBlockView(
            block = item.block,
            modifier = modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp),
        )

        is ReplyRenderItem.ToolSummary -> ToolStatusChip(
            part = item.toolPart,
            modifier = modifier.padding(horizontal = 16.dp),
        )
    }
}

@Composable
private fun UserMessageItem(
    message: UserMessage,
    onCopied: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val chatColors = LocalChatBotColors.current
    BoxWithConstraints(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp),
    ) {
        val maxBubbleWidth = maxWidth * 0.82f
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.End,
        ) {
            Surface(
                shape = RoundedCornerShape(18.dp),
                color = chatColors.bubble,
                modifier = Modifier.widthIn(max = maxBubbleWidth),
            ) {
                Text(
                    text = message.content,
                    modifier = Modifier
                        .combinedClickable(
                            onClick = {},
                            onLongClick = {
                                copyToClipboard(context, message.content)
                                onCopied("已复制")
                            },
                        )
                        .padding(horizontal = 14.dp, vertical = 10.dp),
                    style = MaterialTheme.typography.bodyLarge,
                    color = MaterialTheme.colorScheme.onSurface,
                )
            }
        }
    }
}

@Composable
private fun AssistantFooter(
    message: AssistantMessage,
    isStreaming: Boolean,
    onCopied: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val scheme = MaterialTheme.colorScheme
    val context = LocalContext.current
    val copyText = remember(message.id, message.blocks) {
        message.blocks
            .filterIsInstance<TextPart>()
            .joinToString(separator = "") { stripCitations(it.text) }
            .trim()
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        when {
            message.status == ReplyStatus.ERROR -> {
                Surface(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(12.dp),
                    color = scheme.errorContainer,
                    border = BorderStroke(1.dp, scheme.error.copy(alpha = 0.2f)),
                ) {
                    Column(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Text(
                            text = "生成出错",
                            style = MaterialTheme.typography.labelLarge,
                            color = scheme.onErrorContainer,
                        )
                        Text(
                            text = message.error?.message ?: "请稍后重试",
                            style = MaterialTheme.typography.bodySmall,
                            color = scheme.onErrorContainer,
                        )
                    }
                }
            }

            message.status == ReplyStatus.STOPPED -> {
                Text(
                    text = "已停止生成",
                    style = MaterialTheme.typography.labelMedium,
                    color = scheme.onSurfaceVariant,
                )
            }

            message.status == ReplyStatus.PENDING && message.blocks.isEmpty() -> {
                PendingIndicator(thinking = message.thinking == true)
            }

            else -> Unit
        }

        if (!isStreaming && copyText.isNotEmpty()) {
            Text(
                text = "复制",
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .clickable {
                        copyToClipboard(context, copyText)
                        onCopied("已复制")
                    }
                    .padding(horizontal = 6.dp, vertical = 4.dp),
                style = MaterialTheme.typography.labelMedium,
                color = scheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
private fun PendingIndicator(thinking: Boolean) {
    val scheme = MaterialTheme.colorScheme
    val transition = rememberInfiniteTransition(label = "pending")
    val alpha by transition.animateFloat(
        initialValue = 0.3f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 800),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "pending-alpha",
    )
    Row(verticalAlignment = Alignment.CenterVertically) {
        Canvas(Modifier.size(7.dp)) {
            drawCircle(color = scheme.primary.copy(alpha = alpha))
        }
        Spacer(Modifier.width(8.dp))
        Text(
            text = if (thinking) "正在思考…" else "正在响应…",
            style = MaterialTheme.typography.labelMedium,
            color = scheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun ScrollToBottomButton(onClick: () -> Unit) {
    val scheme = MaterialTheme.colorScheme
    Surface(
        onClick = onClick,
        modifier = Modifier
            .size(40.dp)
            .semantics { contentDescription = "回到底部" },
        shape = CircleShape,
        color = scheme.surfaceContainerHigh,
        contentColor = scheme.onSurfaceVariant,
        border = BorderStroke(1.dp, scheme.outlineVariant),
        shadowElevation = 3.dp,
    ) {
        Box(contentAlignment = Alignment.Center) {
            Canvas(Modifier.size(18.dp)) {
                val w = size.width
                val h = size.height
                val stroke = 2.dp.toPx()
                drawLine(
                    color = scheme.onSurfaceVariant,
                    start = Offset(w * 0.5f, h * 0.22f),
                    end = Offset(w * 0.5f, h * 0.78f),
                    strokeWidth = stroke,
                    cap = StrokeCap.Round,
                )
                drawLine(
                    color = scheme.onSurfaceVariant,
                    start = Offset(w * 0.24f, h * 0.54f),
                    end = Offset(w * 0.5f, h * 0.80f),
                    strokeWidth = stroke,
                    cap = StrokeCap.Round,
                )
                drawLine(
                    color = scheme.onSurfaceVariant,
                    start = Offset(w * 0.76f, h * 0.54f),
                    end = Offset(w * 0.5f, h * 0.80f),
                    strokeWidth = stroke,
                    cap = StrokeCap.Round,
                )
            }
        }
    }
}

@Composable
private fun EmptyChatHint(modifier: Modifier = Modifier) {
    val scheme = MaterialTheme.colorScheme
    Column(
        modifier = modifier.padding(horizontal = 32.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            text = "开始新的对话",
            style = MaterialTheme.typography.titleMedium,
            color = scheme.onSurfaceVariant,
        )
        Text(
            text = "给 ChatBot 发送消息，或从左侧选择历史对话。",
            style = MaterialTheme.typography.bodyMedium,
            color = scheme.onSurfaceVariant.copy(alpha = 0.8f),
            textAlign = TextAlign.Center,
        )
    }
}

private fun copyToClipboard(context: Context, text: String) {
    val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        ?: return
    clipboard.setPrimaryClip(ClipData.newPlainText("chatbot-message", text))
}
