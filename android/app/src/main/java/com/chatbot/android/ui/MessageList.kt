package com.chatbot.android.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.LinearEasing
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
import androidx.compose.foundation.background
import androidx.compose.foundation.border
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
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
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
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.chatbot.android.data.isImageFileName
import com.chatbot.android.data.resolveMarkdownImageSrc
import com.chatbot.android.domain.AssistantMessage
import com.chatbot.android.domain.ChatUiState
import com.chatbot.android.domain.FileAttachment
import com.chatbot.android.domain.ReplyAnswer
import com.chatbot.android.domain.ReplyStopReason
import com.chatbot.android.domain.Source
import com.chatbot.android.domain.OutputFile
import com.chatbot.android.domain.UserMessage
import com.chatbot.android.domain.describeReply
import com.chatbot.android.ui.markdown.AssistantReply
import com.chatbot.android.ui.markdown.MarkdownBlock
import com.chatbot.android.ui.markdown.MarkdownBlocks
import com.chatbot.android.ui.markdown.MarkdownImageContext
import com.chatbot.android.ui.markdown.MarkdownBlockSplitter
import com.chatbot.android.ui.markdown.MarkdownStyle
import com.chatbot.android.ui.markdown.ReplyArea
import com.chatbot.android.ui.markdown.ReplyIcons
import com.chatbot.android.ui.markdown.ReplyModelCache
import com.chatbot.android.ui.markdown.SiteThumbnails
import com.chatbot.android.ui.markdown.StreamingMarkdownSplitter
import com.chatbot.android.ui.markdown.rememberBodyMarkdownStyle
import com.chatbot.android.ui.markdown.rememberTypewriterText
import com.chatbot.android.ui.theme.LocalChatBotColors
import kotlin.math.ceil
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch

/** 消息与消息之间的距离。 */
private val TURN_SPACING = 20.dp
private val MESSAGE_PADDING = PaddingValues(top = 12.dp, bottom = 16.dp)

/** 每一帧追上剩余差距的这个比例：再大像跳，再小跟不上打字机。 */
private const val FOLLOW_FRACTION = 0.35f

private val NoticeText = TextStyle(fontWeight = FontWeight.Normal, fontSize = 14.sp, lineHeight = 22.sp)
private val SummaryText = TextStyle(fontWeight = FontWeight.Normal, fontSize = 14.sp, lineHeight = 24.sp)

/**
 * 消息里的图片和工作区文件要用到的几样东西，由聊天页提供（它拿着接口客户端）。
 * 实例保持不变，内容没变的块才能被整体跳过。
 */
@Stable
class MessageFiles(
    private val baseUrl: String?,
    private val attachmentUrl: (fileId: String) -> String?,
    private val workspaceFileUrl: (sessionId: String, path: String) -> String?,
    val onOpenImage: (model: Any, name: String) -> Unit,
    val onOpenWorkspaceFile: (sessionId: String, file: OutputFile) -> Unit,
    val onOpenAttachmentFile: (file: FileAttachment) -> Unit,
) {
    /** 用户消息里附件（`/api/files/:id`）的地址。 */
    fun attachment(fileId: String): String? = attachmentUrl(fileId)

    /** 这一轮产出文件（`/api/workspaces/:sessionId/file`）的地址；没有会话时为 null。 */
    fun workspaceFile(sessionId: String?, path: String): String? =
        if (sessionId == null) null else workspaceFileUrl(sessionId, path)

    /** 正文里 Markdown 图片地址的解析；没有会话时工作区图片解析不出来。 */
    fun imageResolver(sessionId: String?): (src: String) -> String? = { src ->
        if (sessionId == null) {
            null
        } else {
            resolveMarkdownImageSrc(src, sessionId, baseUrl, workspaceFileUrl)
        }
    }
}

/** 要打开的来源列表；[focusIndex] 是从正文角标点进来时对应的那一条。 */
private data class SourcesRequest(val sources: List<Source>, val focusIndex: Int?)

/** 自动贴底每帧观察到的底部情况。 */
private data class BottomGap(
    val itemCount: Int,
    /** 列表的最后一项是否在屏幕里。 */
    val finalVisible: Boolean,
    /** 最后一项的底边（连同列表底部留白）超出视口底部多少像素，负数表示还没到。 */
    val gap: Int,
    val scrolling: Boolean,
    /** 视口自己的高度，键盘弹出、转屏、分屏时会变。 */
    val viewportHeight: Int,
)

/**
 * 消息列表。
 *
 * 每条消息是一个 `LazyColumn` 条目，Key 就是消息 id。已经结束的回复由 [ReplyModelCache]
 * 缓存推导结果和切好的块，最后一条流式输出时它们既不重新解析也不重组；
 * 正在生成的那条里，正文按打字机节奏逐帧变化，只有末尾那个块会重新排版。
 *
 * 正文里表格的「放大查看」把表格交给 [onPreviewTable]，由外层全屏显示；
 * 一并交出去的回调在点预览里的引用角标时打开来源列表。
 *
 * 图片和工作区文件走 [files]：用户附件、回复里的图片点开全屏预览，消息里的文件卡片点了下载并打开；
 * [downloading] 里是正在下载的文件（产出文件按路径，附件按 [attachmentDownloadKey]）。不传 [files] 时
 * 图片不加载、文件点了没反应。
 *
 * 自动贴底只在用户没有主动上滑时生效，一旦用户拖动查看历史就立刻让出手指，
 * 直到滑回底部或点「回到底部」。贴底不是每帧跳到底，而是每帧追上差距的 35%，
 * 新的内容长出来时列表平滑地跟着走。
 */
@Composable
fun MessageList(
    state: ChatUiState,
    onCopied: (String) -> Unit,
    modifier: Modifier = Modifier,
    onPreviewTable: (MarkdownBlock.Table, onCitationClick: (Int) -> Unit) -> Unit = { _, _ -> },
    files: MessageFiles? = null,
    downloading: Set<String> = emptySet(),
) {
    val listState = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    // 整份列表只保留这一个状态实例。之前按 activeSessionId 重建，切换会话后
    // nestedScroll 和 LaunchedEffect 仍在改旧实例，界面读的是新实例，自动贴底就再也关不掉。
    val autoFollow = remember { mutableStateOf(true) }
    val replies = remember(state.activeSessionId) { ReplyModelCache() }
    val canScrollForward by remember { derivedStateOf { listState.canScrollForward } }
    val showScrollToBottom = !autoFollow.value && canScrollForward && state.messages.isNotEmpty()
    var sourcesRequest by remember { mutableStateOf<SourcesRequest?>(null) }
    val openSources: (List<Source>, Int?) -> Unit = remember {
        { sources, focusIndex -> sourcesRequest = SourcesRequest(sources, focusIndex) }
    }
    val openUrl: (String) -> Unit = remember(context) { { url -> openInBrowser(context, url) } }
    val sessionId = state.activeSessionId
    // 生成中的正文不解析图片（Web 也是等这一段写完再加载），所以这里只在定稿的回复里用。
    val images = remember(files, sessionId) {
        files?.let { MarkdownImageContext(resolve = it.imageResolver(sessionId), onOpen = it.onOpenImage) }
    }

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

    // 切换会话或发出新消息后的第一帧直接显示底部：在布局之前就定好位置，不会先闪一下别处，
    // 之后交回给自动贴底。
    val latestUserMessageId = state.messages.lastOrNull { it is UserMessage }?.id
    val jumpKey = state.activeSessionId to latestUserMessageId
    val appliedJump = remember { JumpMarker() }
    SideEffect {
        if (appliedJump.key != jumpKey) {
            appliedJump.key = jumpKey
            autoFollow.value = true
            if (state.messages.isNotEmpty()) {
                listState.requestScrollToItem(state.messages.lastIndex, Int.MAX_VALUE)
            }
        }
    }

    // 追内容的高度变化（流式正文不断长高）只在生成中生效。生成结束后，展开/收起过程区
    // 同样会改变条目高度，但那是用户在看内容，不能把列表拉回底部；这时只贴一次底
    // （新消息加入、切换会话、生成收尾），以及视口自己变大变小时再贴一次（键盘、转屏）。
    val messageCount = state.messages.size
    LaunchedEffect(listState, autoFollow.value, state.isBusy, messageCount) {
        if (!autoFollow.value) {
            return@LaunchedEffect
        }
        if (messageCount > 0) {
            listState.scrollToItem(messageCount - 1, Int.MAX_VALUE)
        }
        var settledViewport = -1
        snapshotFlow {
            val info = listState.layoutInfo
            val last = info.visibleItemsInfo.lastOrNull()
            BottomGap(
                itemCount = info.totalItemsCount,
                finalVisible = last != null && last.index == info.totalItemsCount - 1,
                gap = if (last == null) {
                    0
                } else {
                    last.offset + last.size + info.afterContentPadding - info.viewportEndOffset
                },
                scrolling = listState.isScrollInProgress,
                viewportHeight = info.viewportEndOffset - info.viewportStartOffset,
            )
        }.collect { bottom ->
            // 手指或惯性滚动进行中不插手，免得把用户的滚动打断。
            if (!autoFollow.value || bottom.scrolling || bottom.itemCount == 0) {
                return@collect
            }
            val viewportResized = settledViewport >= 0 && settledViewport != bottom.viewportHeight
            settledViewport = bottom.viewportHeight
            if (!state.isBusy) {
                // 视口变矮（键盘弹出）时底部被遮住，变高时也要让最后一条回到视口底边。
                if (viewportResized) {
                    listState.scrollToItem(bottom.itemCount - 1, Int.MAX_VALUE)
                }
                return@collect
            }
            if (!bottom.finalVisible) {
                // 最后一项整个在屏幕外（刚发出的消息）：直接跳过去。
                listState.scrollToItem(bottom.itemCount - 1, Int.MAX_VALUE)
            } else if (bottom.gap > 0) {
                // 差得不多就一步到位，否则这一帧追上差距的一部分。
                val step = if (bottom.gap <= 2) bottom.gap.toFloat() else ceil(bottom.gap * FOLLOW_FRACTION).toFloat()
                listState.scroll { scrollBy(step) }
            }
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
                contentPadding = MESSAGE_PADDING,
                verticalArrangement = Arrangement.spacedBy(TURN_SPACING),
            ) {
                state.messages.forEach { message ->
                    when (message) {
                        is UserMessage -> item(key = message.id, contentType = "user") {
                            UserMessageItem(
                                message = message,
                                onCopied = onCopied,
                                fileUrl = files?.let { holder -> { fileId -> holder.attachment(fileId) } },
                                onOpenImage = files?.onOpenImage,
                                onOpenFile = files?.onOpenAttachmentFile,
                                downloading = downloading,
                            )
                        }

                        is AssistantMessage -> {
                            val streaming = message.id == state.activeReplyId && state.isBusy
                            val reply = replies.get(message, streaming)
                            item(key = message.id, contentType = "assistant") {
                                AssistantMessageItem(
                                    reply = reply,
                                    streaming = streaming,
                                    sessionId = sessionId,
                                    onCopied = onCopied,
                                    onOpenSources = openSources,
                                    onOpenUrl = openUrl,
                                    onPreviewTable = onPreviewTable,
                                    images = images,
                                    files = files,
                                    downloading = downloading,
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

    sourcesRequest?.let { request ->
        SourcesBottomSheet(
            sources = request.sources,
            focusIndex = request.focusIndex,
            onDismiss = { sourcesRequest = null },
        )
    }
}

/** 记住已经处理过的「跳到底部」时机，这样不必在组合过程里改状态。 */
private class JumpMarker {
    var key: Pair<String?, String?>? = null
}

/**
 * 一条助手回复：过程时间线、正文、提示、本轮产出的文件、搜索汇总与操作行，
 * 与 Web 的 `AssistantMessage.tsx` 一一对应。
 */
@Composable
private fun AssistantMessageItem(
    reply: AssistantReply,
    streaming: Boolean,
    sessionId: String?,
    onCopied: (String) -> Unit,
    onOpenSources: (List<Source>, Int?) -> Unit,
    onOpenUrl: (String) -> Unit,
    onPreviewTable: (MarkdownBlock.Table, onCitationClick: (Int) -> Unit) -> Unit,
    images: MarkdownImageContext?,
    files: MessageFiles?,
    downloading: Set<String>,
    modifier: Modifier = Modifier,
) {
    val message = reply.message
    val view = reply.view
    val context = LocalContext.current
    // 安全拒绝：已下发的思考与正文按协议丢弃，只显示模板答复。
    val refused = message.stopReason == ReplyStopReason.REFUSAL
    val notice = if (streaming) null else remember(message) { describeReply(message) }
    val answer = if (refused) null else view.answer
    // 模板答复按正文样式显示；其余提示是红色的错误说明。
    val template = notice?.takeIf { it.response }
    val errorNotice = notice?.takeIf { !it.response }
    val hasResponse = answer != null || template != null
    val showArea = !refused && (view.steps.isNotEmpty() || (message.thinking == true && streaming))
    // 模型还没开始输出：既没有思考也没有步骤。
    val waiting = streaming && view.steps.isEmpty() && answer == null && message.thinking != true
    val style = rememberBodyMarkdownStyle()
    // 回调保持同一个实例，内容未变的块才能被整体跳过。
    val openTable = remember(view.sources, onOpenSources, onPreviewTable) {
        val onCitationClick = citationClick(view.sources, onOpenSources)
        val open: (MarkdownBlock.Table) -> Unit = { table -> onPreviewTable(table, onCitationClick) }
        open
    }
    val copyText = remember(message, notice) {
        listOfNotNull(answer?.text, template?.text).joinToString("\n\n").ifEmpty { notice?.text.orEmpty() }
    }
    // 回调保持同一个实例：产出文件的地址只随会话变，下载进度由调用方按路径查。
    val workspaceFileUrl = remember(files, sessionId) { { path: String -> files?.workspaceFile(sessionId, path) } }
    val outputFiles = message.files.orEmpty()

    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp),
    ) {
        if (showArea) {
            ReplyArea(
                message = message,
                view = view,
                streaming = streaming,
                hasResponse = hasResponse,
                onOpenSources = onOpenSources,
                onOpenUrl = onOpenUrl,
                modifier = Modifier.padding(bottom = 10.dp),
            )
        }
        if (answer != null) {
            if (streaming) {
                StreamingAnswer(
                    answer = answer,
                    style = style,
                    sources = view.sources,
                    onOpenSources = onOpenSources,
                    onPreviewTable = openTable,
                    modifier = Modifier.padding(bottom = 6.dp),
                )
            } else {
                StaticMarkdown(
                    blocks = reply.answerBlocks.orEmpty(),
                    style = style,
                    sources = view.sources,
                    onOpenSources = onOpenSources,
                    onPreviewTable = openTable,
                    images = images,
                    modifier = Modifier.padding(bottom = 6.dp),
                )
            }
        }
        if (waiting) {
            WaitingDots()
        }
        if (template != null) {
            StaticMarkdown(
                blocks = remember(template.text) { splitFinished(template.text) },
                style = style,
                sources = emptyList(),
                onOpenSources = onOpenSources,
                modifier = Modifier.padding(top = if (answer == null) 0.dp else 8.dp),
                onPreviewTable = openTable,
            )
        }
        if (errorNotice != null) {
            Notice(text = errorNotice.text, modifier = Modifier.padding(top = 8.dp))
        }
        // 本轮产出的工作区文件排在提示之后、搜索汇总之前，与 Web 一致。
        if (outputFiles.isNotEmpty()) {
            WorkspaceFilesSection(
                files = outputFiles,
                workspaceFileUrl = if (sessionId == null) null else workspaceFileUrl,
                downloading = downloading,
                onOpenImage = { model, name -> files?.onOpenImage(model, name) },
                onOpenFile = { file -> sessionId?.let { files?.onOpenWorkspaceFile(it, file) } },
            )
        }
        if (!streaming && !refused && view.searchResults.isNotEmpty()) {
            Spacer(Modifier.height(16.dp))
            SearchSummary(
                count = view.searchResults.size,
                sources = view.searchResults,
                onClick = { onOpenSources(view.searchResults, null) },
            )
        }
        if (!streaming && copyText.isNotEmpty()) {
            Spacer(Modifier.height(10.dp))
            CopyAction(onClick = {
                copyToClipboard(context, copyText)
                onCopied("已复制")
            })
        }
    }
}

private fun splitFinished(markdown: String): List<MarkdownBlock> =
    MarkdownBlockSplitter.split(markdown, isStreaming = false)

/** 生成中的正文：整段按打字机节奏逐帧推进，再只切分已经显示出来的那一段。 */
@Composable
private fun StreamingAnswer(
    answer: ReplyAnswer,
    style: MarkdownStyle,
    sources: List<Source>,
    onOpenSources: (List<Source>, Int?) -> Unit,
    onPreviewTable: (MarkdownBlock.Table) -> Unit,
    modifier: Modifier = Modifier,
) {
    val splitter = remember { StreamingMarkdownSplitter() }
    val shown = rememberTypewriterText(answer.markdown, active = true)
    val blocks = remember(splitter, shown) { splitter.split(shown, isStreaming = true) }
    // 回调保持同一个实例，内容未变的块才能被整体跳过。
    val onCitationClick = remember(sources, onOpenSources) { citationClick(sources, onOpenSources) }
    MarkdownBlocks(
        blocks = blocks,
        style = style,
        textColor = MaterialTheme.colorScheme.onSurface,
        onCitationClick = onCitationClick,
        modifier = modifier,
        onPreviewTable = onPreviewTable,
    )
}

/** 已经定稿的正文。[onPreviewTable] 为 null 时表格没有「放大查看」，[images] 为 null 时图片只列出地址。 */
@Composable
private fun StaticMarkdown(
    blocks: List<MarkdownBlock>,
    style: MarkdownStyle,
    sources: List<Source>,
    onOpenSources: (List<Source>, Int?) -> Unit,
    modifier: Modifier = Modifier,
    onPreviewTable: ((MarkdownBlock.Table) -> Unit)? = null,
    images: MarkdownImageContext? = null,
) {
    MarkdownBlocks(
        blocks = blocks,
        style = style,
        textColor = MaterialTheme.colorScheme.onSurface,
        onCitationClick = remember(sources, onOpenSources) { citationClick(sources, onOpenSources) },
        modifier = modifier,
        onPreviewTable = onPreviewTable,
        images = images,
    )
}

/** 点角标打开来源列表并定位到这一条；正文引用的编号在来源里找不到时不响应。 */
private fun citationClick(sources: List<Source>, onOpenSources: (List<Source>, Int?) -> Unit): (Int) -> Unit =
    { number ->
        if (sources.any { it.index == number }) {
            onOpenSources(sources, number)
        }
    }

/** 模型还没开始输出时的三个小点，与 Web 的 `.waiting` 一致。 */
@Composable
private fun WaitingDots() {
    Row(
        modifier = Modifier.height(34.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        repeat(3) { index ->
            FadingDot(delayMillis = index * 100)
        }
    }
}

@Composable
private fun FadingDot(delayMillis: Int) {
    val color = LocalChatBotColors.current.labelDimmed
    val transition = rememberInfiniteTransition(label = "waiting")
    val alpha by transition.animateFloat(
        initialValue = 0.3f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 450, delayMillis = delayMillis, easing = LinearEasing),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "waiting-alpha",
    )
    Canvas(modifier = Modifier.size(6.dp)) {
        drawCircle(color = color.copy(alpha = alpha))
    }
}

/** 出错或未正常结束时的红色提示：警告图标加一句说明。 */
@Composable
private fun Notice(text: String, modifier: Modifier = Modifier) {
    Row(modifier = modifier.fillMaxWidth()) {
        Icon(
            imageVector = ReplyIcons.Warning,
            contentDescription = null,
            modifier = Modifier
                .padding(top = 3.dp)
                .size(16.dp),
            tint = MaterialTheme.colorScheme.error,
        )
        Spacer(Modifier.width(6.dp))
        Text(
            text = text,
            modifier = Modifier.weight(1f),
            style = NoticeText,
            color = MaterialTheme.colorScheme.error,
        )
    }
}

/** 回答下方的搜索汇总：搜索图标、前几个站点的图标和「N 个网页」，点开是来源列表（Web 的 `.summary`）。 */
@Composable
private fun SearchSummary(count: Int, sources: List<Source>, onClick: () -> Unit) {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    val shape = RoundedCornerShape(100.dp)
    Surface(
        shape = shape,
        color = scheme.background,
        border = BorderStroke(1.dp, chatColors.borderL2),
        modifier = Modifier
            .clip(shape)
            .clickable(onClick = onClick),
    ) {
        Row(
            modifier = Modifier.padding(start = 7.dp, end = 10.dp, top = 4.dp, bottom = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(
                imageVector = ReplyIcons.Search,
                contentDescription = null,
                modifier = Modifier.size(14.dp),
                tint = scheme.onSurfaceVariant,
            )
            Spacer(Modifier.width(6.dp))
            SiteThumbnails(sources = sources)
            Spacer(Modifier.width(6.dp))
            Text(
                text = if (count == 1) "1 个网页" else "$count 个网页",
                style = SummaryText,
                color = scheme.onSurface,
            )
        }
    }
}

/** 回答下方的复制按钮：28dp 的圆形点击区域，图标用弱化的颜色。 */
@Composable
private fun CopyAction(onClick: () -> Unit) {
    val chatColors = LocalChatBotColors.current
    Box(
        modifier = Modifier
            .size(28.dp)
            .clip(CircleShape)
            .clickable(onClick = onClick)
            .semantics {
                role = Role.Button
                contentDescription = "复制"
            },
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = ReplyIcons.Copy,
            contentDescription = null,
            modifier = Modifier.size(16.dp),
            tint = chatColors.labelTertiary,
        )
    }
}

/** 消息里图片的边长（Web 的 `--message-file-image-size`）：纯图片 120，与文件混排时 64。 */
private val USER_IMAGE_SIZE = 120.dp
private val USER_IMAGE_SIZE_MIXED = 64.dp
private val USER_IMAGE_SHAPE = RoundedCornerShape(14.dp)
private val USER_MESSAGE_FILE_GAP = 10.dp

/**
 * 用户消息：靠右的圆角气泡，长按复制。有附件时先在气泡上方靠右排开图片和文件卡片，
 * 间距 10dp、底边对齐（Web 的 `UserMessage.module.css`）；没有文字时不画气泡。
 */
@Composable
private fun UserMessageItem(
    message: UserMessage,
    onCopied: (String) -> Unit,
    modifier: Modifier = Modifier,
    fileUrl: ((fileId: String) -> String?)? = null,
    onOpenImage: ((model: Any, name: String) -> Unit)? = null,
    onOpenFile: ((file: FileAttachment) -> Unit)? = null,
    downloading: Set<String> = emptySet(),
) {
    val context = LocalContext.current
    val chatColors = LocalChatBotColors.current
    BoxWithConstraints(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp),
    ) {
        val maxBubbleWidth = maxWidth - 68.dp
        Column(
            modifier = Modifier.fillMaxWidth(),
            horizontalAlignment = Alignment.End,
        ) {
            if (message.files.isNotEmpty()) {
                UserFiles(
                    files = message.files,
                    fileUrl = fileUrl,
                    onOpenImage = onOpenImage,
                    onOpenFile = onOpenFile,
                    downloading = downloading,
                )
                Spacer(Modifier.height(8.dp))
            }
            if (message.content.isNotEmpty()) {
                Surface(
                    shape = RoundedCornerShape(20.dp),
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
                            .padding(horizontal = 16.dp, vertical = 10.dp),
                        style = MaterialTheme.typography.bodyLarge,
                        color = MaterialTheme.colorScheme.onSurface,
                    )
                }
            }
        }
    }
}

/** [downloading] 里用来标记一个正在下载的附件卡片，与产出文件的路径区分开。 */
internal fun attachmentDownloadKey(fileId: String): String = "attachment/$fileId"

/**
 * 用户消息里的附件（Web 的 `MessageFile.tsx`）：图片是缩略图，点了全屏预览；
 * 文件是名字和大小的卡片，点了下载并用系统应用打开（Web 上它是指向原件的链接）。
 */
@Composable
private fun UserFiles(
    files: List<FileAttachment>,
    fileUrl: ((fileId: String) -> String?)?,
    onOpenImage: ((model: Any, name: String) -> Unit)?,
    onOpenFile: ((file: FileAttachment) -> Unit)?,
    downloading: Set<String> = emptySet(),
) {
    val chatColors = LocalChatBotColors.current
    val imageSide = if (files.any { !isImageFileName(it.name) }) USER_IMAGE_SIZE_MIXED else USER_IMAGE_SIZE
    FlowLayout(
        modifier = Modifier.fillMaxWidth(),
        lineGap = USER_MESSAGE_FILE_GAP,
        itemSpacing = USER_MESSAGE_FILE_GAP,
        lineAlignment = Alignment.End,
        itemAlignment = Alignment.Bottom,
    ) {
        files.forEach { file ->
            if (isImageFileName(file.name)) {
                val url = fileUrl?.invoke(file.id)
                ChatImage(
                    model = url,
                    contentDescription = file.name,
                    modifier = Modifier
                        .size(imageSide)
                        .clip(USER_IMAGE_SHAPE)
                        .background(chatColors.skeleton)
                        .border(1.dp, chatColors.borderL2, USER_IMAGE_SHAPE)
                        .clickable(enabled = url != null && onOpenImage != null) {
                            if (url != null) onOpenImage?.invoke(url, file.name)
                        },
                )
            } else {
                FileCard(
                    name = file.name,
                    size = file.size,
                    modifier = Modifier.width(240.dp),
                    downloading = attachmentDownloadKey(file.id) in downloading,
                    onClick = onOpenFile?.let { open -> { open(file) } },
                )
            }
        }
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
