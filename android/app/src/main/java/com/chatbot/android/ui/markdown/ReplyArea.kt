package com.chatbot.android.ui.markdown

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.keyframes
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf

import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.chatbot.android.domain.AssistantMessage
import com.chatbot.android.domain.CommandStatus
import com.chatbot.android.domain.PageItem
import com.chatbot.android.domain.ReplyStatus
import com.chatbot.android.domain.ReplyStep
import com.chatbot.android.domain.ReplyView
import com.chatbot.android.domain.ReplyViewBuilder
import com.chatbot.android.domain.SandboxStepStatus
import com.chatbot.android.domain.Source
import com.chatbot.android.domain.StepStatus
import com.chatbot.android.domain.stripCitationMentions
import com.chatbot.android.domain.stripPartialCitation
import com.chatbot.android.ui.theme.LocalChatBotColors
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.filter

/**
 * 思考与工具步骤的时间线，移植自 Web 的 `ReplyArea.tsx` 与 `ReplyArea.module.css`：
 * 左侧一列图标，图标之间用细竖线连起来，右侧是小一号的弱化文字，不包卡片。
 *
 * 开启深度思考时带可折叠的标题（正在思考 / 正在搜索 / 正在浏览网页 / 已思考（用时 N 秒）；
 * 未开启时，有两个或以上的工具步骤才有标题（正在处理 / 已完成 / 已停止），否则直接列出步骤。
 * 默认状态：有正文的回答结束后整段折叠成一行，生成中的回答与没有正文就结束的回答展开。
 * 点过标题之后以用户的选择为准。
 */
@Composable
fun ReplyArea(
    message: AssistantMessage,
    view: ReplyView,
    streaming: Boolean,
    hasResponse: Boolean,
    onOpenSources: (List<Source>, Int?) -> Unit,
    onOpenUrl: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    var choice by remember { mutableStateOf<Boolean?>(null) }
    val steps = view.steps
    if (steps.isEmpty() && !(message.thinking == true && streaming)) {
        return
    }
    val titleActive = streaming && !hasResponse
    val nowMs = rememberTickerTime(titleActive, intervalMs = 1_000L)
    val showTitle = ReplyViewBuilder.shouldShowAreaTitle(message, view)
    val stopped = !streaming && !hasResponse
    val open = choice ?: ReplyViewBuilder.defaultAreaExpanded(streaming, hasResponse)
    val context = remember(message, view, streaming, onOpenSources, onOpenUrl) {
        StepContext(
            streaming = streaming,
            replyStopped = message.status == ReplyStatus.STOPPED,
            sources = view.sources,
            onOpenSources = onOpenSources,
            onOpenUrl = onOpenUrl,
        )
    }

    Column(modifier = modifier.fillMaxWidth()) {
        if (showTitle) {
            AreaTitle(
                text = ReplyViewBuilder.getAreaTitle(
                    view = view,
                    streaming = streaming,
                    nowMs = nowMs,
                    hasResponse = hasResponse,
                    thinking = message.thinking ?: steps.any { it is ReplyStep.Thinking },
                ),
                active = titleActive,
                stopped = stopped,
                open = open,
                onToggle = { choice = !open },
            )
        }
        if (open || !showTitle) {
            Column(modifier = Modifier.fillMaxWidth()) {
                steps.forEachIndexed { index, step ->
                    StepRow(step, isLast = index == steps.lastIndex, context = context)
                }
            }
        }
    }
}

/** 渲染步骤时要知道的几样东西，省得每个行都带一长串参数。 */
private class StepContext(
    val streaming: Boolean,
    /** 整条回复是被停止的：没返回结果的搜索显示为「搜索已停止」。 */
    val replyStopped: Boolean,
    val sources: List<Source>,
    val onOpenSources: (List<Source>, Int?) -> Unit,
    val onOpenUrl: (String) -> Unit,
)

/** 折叠区的标题行：思考图标 + 标题 + 折叠箭头，高 34dp。 */
@Composable
private fun AreaTitle(
    text: String,
    active: Boolean,
    stopped: Boolean,
    open: Boolean,
    onToggle: () -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(bottom = 2.dp)
            .height(34.dp)
            .clip(RoundedCornerShape(6.dp))
            .clickable(onClick = onToggle),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            imageVector = ReplyIcons.Think,
            contentDescription = null,
            modifier = Modifier.size(16.dp),
            tint = if (stopped) chatColors.labelTertiary else scheme.primary,
        )
        Spacer(Modifier.width(6.dp))
        Text(
            text = text,
            modifier = Modifier
                .weight(1f)
                .shimmer(active, chatColors.labelCaption),
            style = TitleText,
            color = scheme.onSurfaceVariant,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Spacer(Modifier.width(6.dp))
        Icon(
            imageVector = if (open) ReplyIcons.ChevronDown else ReplyIcons.ChevronRight,
            contentDescription = if (open) "收起" else "展开",
            modifier = Modifier.size(14.dp),
            tint = scheme.onSurfaceVariant,
        )
    }
}

/** 一个步骤。`when` 对 [ReplyStep] 穷举且没有 `else`。 */
@Composable
private fun StepRow(step: ReplyStep, isLast: Boolean, context: StepContext) {
    when (step) {
        is ReplyStep.Thinking -> {
            val lastBlock = step.blocks.lastOrNull()
            val active = context.streaming && lastBlock?.startedAt != null && lastBlock.endedAt == null
            ContentRow(
                markdown = step.blocks.joinToString(separator = "") { it.thinking },
                active = active,
                isLast = isLast,
            )
        }

        is ReplyStep.Preamble -> ContentRow(
            markdown = step.markdown,
            active = false,
            isLast = isLast,
        )

        is ReplyStep.Search -> SearchRow(step, isLast, context)
        is ReplyStep.Open -> OpenRow(step, isLast, context)
        is ReplyStep.Find -> FindRow(step, isLast)
        is ReplyStep.ReadLink -> ReadLinkRow(step, isLast, context)
        is ReplyStep.Command -> CommandRow(step, isLast)
        is ReplyStep.File -> FileRow(step, isLast)
        is ReplyStep.Sandbox -> SandboxRow(step, isLast)
    }
}

/**
 * 思考或工具调用前的说明文字：左侧圆点加竖线，右边是小号的 Markdown。
 * 进行中的思考跟正文一样走打字机节奏，逐字出现。
 */
@Composable
private fun ContentRow(
    markdown: String,
    active: Boolean,
    isLast: Boolean,
) {
    val style = rememberProcessMarkdownStyle()
    val chatColors = LocalChatBotColors.current
    val splitter = remember { StreamingMarkdownSplitter() }
    // 思考里的引用标记只是模型的草稿，不换成角标；流式时末尾半截的标记先藏起来。
    val body = remember(markdown) { stripPartialCitation(stripCitationMentions(markdown)) }
    val shown = rememberTypewriterText(body, active = active)
    val blocks = remember(splitter, shown) { splitter.split(shown, isStreaming = active) }
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .drawBehind {
                // 最后一步的竖线到文字底部为止，其余的穿过底边接到下一步的图标上方。
                val bottom = if (isLast) size.height - 1.dp.toPx() else size.height + 7.dp.toPx()
                drawRail(top = 31.dp.toPx(), bottom = bottom, color = chatColors.labelDimmed)
            },
    ) {
        Dot(
            active = active,
            modifier = Modifier.offset(y = 9.dp),
        )
        MarkdownBlocks(
            blocks = blocks,
            style = style,
            textColor = MaterialTheme.colorScheme.onSurfaceVariant,
            // 引用标记已经去掉，这里不会出现角标。
            onCitationClick = {},
            modifier = Modifier
                .padding(start = 22.dp, top = 5.dp)
                .then(if (isLast) Modifier else Modifier.padding(bottom = 5.dp)),
        )
    }
}

/** 思考前面的圆点：进行中是品牌蓝并以 1.5 秒为周期放大缩小，结束后是灰色。 */
@Composable
private fun Dot(active: Boolean, modifier: Modifier = Modifier) {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    val color = if (active) scheme.primary else chatColors.labelTertiary
    val scale = if (active) pulsingScale() else 1f
    Canvas(modifier = modifier.size(16.dp)) {
        scale(scale, scale, pivot = center) {
            drawCircle(color = color, radius = 2.5.dp.toPx())
        }
    }
}

/** Web 的 `pulse`：0% 放大到 130%（40%），保持到 60%，再缩回 100%。 */
@Composable
private fun pulsingScale(): Float {
    val transition = rememberInfiniteTransition(label = "thinking-dot")
    val scale by transition.animateFloat(
        initialValue = 1f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = keyframes {
                durationMillis = 1_500
                1f at 0 using FastOutSlowInEasing
                1.3f at 600 using LinearEasing
                1.3f at 900 using FastOutSlowInEasing
                1f at 1_500
            },
        ),
        label = "thinking-dot-scale",
    )
    return scale
}

/** 搜索：普通搜索为「已阅读 N 个网页」，边想边搜为「搜索到 N 个网页」，点击打开搜索结果。 */
@Composable
private fun SearchRow(step: ReplyStep.Search, isLast: Boolean, context: StepContext) {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    val wip = step.status == StepStatus.WIP
    val tick = rememberTickerTime(wip && step.queries.size > 1, intervalMs = 2_000L)
    val clickable = !wip && step.results.isNotEmpty()
    val rail = Modifier.drawBehind {
        if (!isLast) {
            drawRail(top = 31.dp.toPx(), bottom = size.height + 7.dp.toPx(), color = chatColors.labelDimmed)
        }
    }

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .height(34.dp)
            .then(rail),
        contentAlignment = Alignment.CenterStart,
    ) {
        // 可点击时背景向左右各伸出 10dp，图标与文字的位置不变。
        val bleed = if (clickable) {
            Modifier
                .offset(x = (-10).dp)
                .clip(RoundedCornerShape(100.dp))
                .clickable { context.onOpenSources(step.results, null) }
        } else {
            Modifier
        }
        Row(
            modifier = bleed
                .height(28.dp)
                .padding(horizontal = if (clickable) 10.dp else 0.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            RowIcon(
                icon = if (step.status == StepStatus.FAILED) ReplyIcons.SearchWarning else ReplyIcons.Search,
                tint = scheme.onSurfaceVariant,
            )
            val queryCycle = (tick / 2_000L % step.queries.size.coerceAtLeast(1)).toInt()
            when (val text = searchStepText(step, context.streaming, context.replyStopped)) {
                is SearchStepText.Searching -> {
                    if (text.queries.isEmpty()) {
                        SmallText(if (text.image) IMAGE_SEARCHING else SEARCHING)
                    } else {
                        SmallText(SEARCH_INTRO, tabular = true)
                        Spacer(Modifier.width(6.dp))
                        // 多个查询词每 2 秒换一个，换的时候淡入。
                        key(tick) {
                            val entering = remember { MutableTransitionState(false).apply { targetState = true } }
                            AnimatedVisibility(visibleState = entering, enter = fadeIn(tween(300))) {
                                SmallText(text = text.queries[queryCycle])
                            }
                        }
                    }
                }

                SearchStepText.Stopped -> SmallText("搜索已停止")
                SearchStepText.Failed -> SmallText(SEARCH_FAILED)
                is SearchStepText.NoResult -> SmallText(searchNoResultLabel(text.deep))
                is SearchStepText.Results -> SmallText(
                    text = searchResultsLabel(text.count, text.deep),
                    tabular = true,
                )
            }
        }
    }
}

/** 工具行外壳：左侧图标，右侧可换行的内容，行间 6dp。 */
@Composable
private fun ToolRow(
    icon: ImageVector,
    isLast: Boolean,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    val chatColors = LocalChatBotColors.current
    Row(
        modifier = modifier
            .fillMaxWidth()
            .drawBehind {
                if (!isLast) {
                    drawRail(top = 31.dp.toPx(), bottom = size.height + 7.dp.toPx(), color = chatColors.labelDimmed)
                }
            }
            .padding(vertical = 5.dp),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            modifier = Modifier
                .padding(top = 4.dp)
                .size(16.dp)
                .padding(1.dp),
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Spacer(Modifier.width(6.dp))
        FlowLayout(modifier = Modifier.weight(1f), lineGap = 6.dp) {
            content()
        }
    }
}

/** 搜索行里图标之后留 6dp，与工具行一致。 */
@Composable
private fun RowIcon(icon: ImageVector, tint: Color) {
    Icon(
        imageVector = icon,
        contentDescription = null,
        modifier = Modifier
            .size(16.dp)
            .padding(1.dp),
        tint = tint,
    )
    Spacer(Modifier.width(6.dp))
}

/** 边想边搜打开的网页：「浏览 N 个页面」加最多 5 个页面，多出的收进「查看全部」。 */
@Composable
private fun OpenRow(step: ReplyStep.Open, isLast: Boolean, context: StepContext) {
    val allFailed = step.pages.all { it.status == StepStatus.FAILED }
    ToolRow(
        icon = if (allFailed) ReplyIcons.BrowseWarning else ReplyIcons.Browse,
        isLast = isLast,
    ) {
        if (allFailed) {
            Intro(OPEN_FAILED)
        } else {
            Intro(openPagesLabel(step.pages.size))
            step.pages.take(OPEN_ROW_PAGE_LIMIT).forEach { page ->
                PageLink(page = page, onOpenUrl = context.onOpenUrl)
            }
            if (step.pages.size > OPEN_ROW_PAGE_LIMIT) {
                Chip(
                    text = VIEW_ALL,
                    onClick = {
                        context.onOpenSources(
                            context.sources.filter { source -> step.pages.any { it.url == source.url } },
                            null,
                        )
                    },
                )
            }
        }
    }
}

/** 边想边搜的页内查找：「查找关键词」加关键词标签。 */
@Composable
private fun FindRow(step: ReplyStep.Find, isLast: Boolean) {
    val allFailed = step.patterns.all { it.status == StepStatus.FAILED }
    ToolRow(
        icon = if (allFailed) ReplyIcons.BrowseWarning else ReplyIcons.Browse,
        isLast = isLast,
    ) {
        if (allFailed) {
            Intro(FIND_FAILED)
        } else {
            Intro(FIND_INTRO)
            step.patterns.forEach { item ->
                val failed = item.status == StepStatus.FAILED
                Chip(
                    text = item.pattern,
                    failed = failed,
                    icon = when (item.status) {
                        StepStatus.WIP -> null
                        StepStatus.FAILED -> ReplyIcons.Close
                        StepStatus.DONE -> ReplyIcons.Checked
                    },
                )
            }
        }
    }
}

/** 阅读用户消息里的链接：视图只保留仍在读取的链接。 */
@Composable
private fun ReadLinkRow(step: ReplyStep.ReadLink, isLast: Boolean, context: StepContext) {
    ToolRow(icon = ReplyIcons.Link, isLast = isLast) {
        Intro(READING_LINK, active = true)
        step.links.forEach { link ->
            PageLink(page = link, onOpenUrl = context.onOpenUrl)
        }
    }
}

/**
 * 命令步骤：压成一行的完整命令加运行指示；结束后显示退出码或超时，用时在右侧。
 * 命令有换行或有输出时可展开，点开后先显示完整命令再显示输出；
 * 流式输出时跟随到底部，用户往上滚动后暂停跟随。
 */
@Composable
private fun CommandRow(step: ReplyStep.Command, isLast: Boolean) {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    var open by remember { mutableStateOf(false) }
    val running = step.status == CommandStatus.WIP
    val stopped = step.status == CommandStatus.STOPPED
    val outcome = commandOutcome(step)
    val hasOutput = step.output.isNotEmpty()
    val expandable = hasOutput || step.command.any { it == '\n' || it == '\r' }

    ToolRow(icon = ReplyIcons.Terminal, isLast = isLast) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 24.dp)
                    .then(if (expandable) Modifier.clickable { open = !open } else Modifier),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = commandTitle(step.command),
                    modifier = Modifier.weight(1f).shimmer(running, chatColors.labelCaption),
                    style = CodeLine,
                    color = scheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (running) {
                    Spacer(Modifier.width(6.dp))
                    Spinner(track = chatColors.borderL2, indicator = chatColors.labelTertiary)
                }
                if (outcome != null) {
                    Spacer(Modifier.width(6.dp))
                    Text(
                        text = commandOutcomeLabel(outcome),
                        style = CodeLine,
                        color = if (stopped) scheme.onSurfaceVariant else scheme.error,
                        maxLines = 1,
                    )
                }
                val durationMs = step.durationMs
                if (durationMs != null) {
                    Spacer(Modifier.width(6.dp))
                    Text(
                        text = formatDuration(durationMs),
                        style = CodeLineTabular,
                        color = chatColors.labelTertiary,
                        maxLines = 1,
                    )
                }
                if (expandable) {
                    Spacer(Modifier.width(6.dp))
                    Icon(
                        imageVector = if (open) ReplyIcons.ChevronDown else ReplyIcons.ChevronRight,
                        contentDescription = if (open) "收起" else "展开",
                        modifier = Modifier.size(14.dp),
                        tint = scheme.onSurfaceVariant,
                    )
                }
            }
            if (open) {
                Spacer(Modifier.height(6.dp))
                CodeBox(text = step.command)
                if (hasOutput) {
                    Spacer(Modifier.height(6.dp))
                    OutputBox(output = step.output)
                }
            }
        }
    }
}

/** 文件步骤：文件图标加路径标签，勾或叉表示结束状态。 */
@Composable
private fun FileRow(step: ReplyStep.File, isLast: Boolean) {
    val wip = step.status == SandboxStepStatus.WIP
    val failed = step.status == SandboxStepStatus.FAILED
    val stopped = step.status == SandboxStepStatus.STOPPED
    ToolRow(icon = ReplyIcons.File, isLast = isLast) {
        Chip(
            text = step.path.ifEmpty { "/" },
            failed = failed,
            active = wip,
            icon = when {
                wip || stopped -> null
                failed -> ReplyIcons.Close
                else -> ReplyIcons.Checked
            },
        )
    }
}

/** 创建沙箱：一句短说明，结束时显示勾或叉。 */
@Composable
private fun SandboxRow(step: ReplyStep.Sandbox, isLast: Boolean) {
    val chatColors = LocalChatBotColors.current
    val wip = step.status == SandboxStepStatus.WIP
    ToolRow(icon = ReplyIcons.Sandbox, isLast = isLast) {
        Intro(SANDBOX_STEP, active = wip)
        if (!wip && step.status != SandboxStepStatus.STOPPED) {
            Icon(
                imageVector = if (step.status == SandboxStepStatus.FAILED) ReplyIcons.Close else ReplyIcons.Checked,
                contentDescription = if (step.status == SandboxStepStatus.FAILED) "失败" else "完成",
                modifier = Modifier.size(12.dp),
                tint = chatColors.labelTertiary,
            )
        }
    }
}

// ---------------------------------------------------------------------------
// 小零件
// ---------------------------------------------------------------------------

private val SmallText = TextStyle(fontWeight = FontWeight.Normal, fontSize = 14.sp, lineHeight = 24.sp)
private val SmallTextTabular = SmallText.copy(fontFeatureSettings = "tnum")
private val ChipText = TextStyle(fontWeight = FontWeight.Normal, fontSize = 13.sp, lineHeight = 20.sp)
private val CodeLine = TextStyle(
    fontFamily = FontFamily.Monospace,
    fontWeight = FontWeight.Normal,
    fontSize = 13.sp,
    lineHeight = 22.sp,
)
private val CodeLineTabular = CodeLine.copy(fontFeatureSettings = "tnum")
private val TitleText = TextStyle(fontWeight = FontWeight.Normal, fontSize = 16.sp, lineHeight = 28.sp)

/** 工具行里的文字：14sp / 24sp，第二档文字色，只占一行。 */
@Composable
private fun SmallText(
    text: String,
    modifier: Modifier = Modifier,
    tabular: Boolean = false,
    color: Color = MaterialTheme.colorScheme.onSurfaceVariant,
) {
    Text(
        text = text,
        modifier = modifier,
        style = if (tabular) SmallTextTabular else SmallText,
        color = color,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
    )
}

/** 标签、页面链接前面的说明文字，数字等宽，后面留 6dp。 */
@Composable
private fun Intro(text: String, active: Boolean = false) {
    SmallText(
        text = text,
        modifier = Modifier
            .padding(end = 6.dp)
            .shimmer(active, LocalChatBotColors.current.labelCaption),
        tabular = true,
    )
}

/** 20dp 高的小标签（Web 的 `.chip`）：13sp，6dp 圆角，浅灰底。 */
@Composable
private fun Chip(
    text: String,
    modifier: Modifier = Modifier,
    failed: Boolean = false,
    icon: ImageVector? = null,
    active: Boolean = false,
    onClick: (() -> Unit)? = null,
) {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    val shape = RoundedCornerShape(6.dp)
    val color = if (failed) chatColors.labelCaption else scheme.onSurfaceVariant
    Row(
        modifier = modifier
            .padding(end = 4.dp)
            .height(20.dp)
            .clip(shape)
            .background(chatColors.tag)
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
            .padding(horizontal = 5.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (icon != null) {
            Icon(imageVector = icon, contentDescription = null, modifier = Modifier.size(12.dp), tint = color)
            Spacer(Modifier.width(2.dp))
        }
        Text(
            text = text,
            modifier = Modifier.shimmer(active, chatColors.labelCaption),
            style = ChipText,
            color = color,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/**
 * 页面链接：标题带点状下划线，后面跟一个向右上的小箭头。
 * 打开失败或没有网址时变淡，不能点。
 */
@Composable
private fun PageLink(page: PageItem, onOpenUrl: (String) -> Unit) {
    val chatColors = LocalChatBotColors.current
    val url = page.url
    val enabled = page.status != StepStatus.FAILED && url != null
    val tint = if (enabled) MaterialTheme.colorScheme.onSurfaceVariant else chatColors.labelCaption
    var baseline by remember { mutableFloatStateOf(0f) }
    Row(
        modifier = Modifier
            .padding(end = 6.dp)
            .then(
                if (enabled) {
                    Modifier
                        .clip(RoundedCornerShape(4.dp))
                        .clickable { onOpenUrl(url) }
                } else {
                    Modifier
                },
            ),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = page.title,
            modifier = Modifier
                .drawBehind {
                    if (baseline > 0f) {
                        val y = baseline + 4.dp.toPx()
                        drawLine(
                            color = chatColors.labelCaption,
                            start = Offset(0f, y),
                            end = Offset(size.width, y),
                            strokeWidth = 1.dp.toPx(),
                            pathEffect = PathEffect.dashPathEffect(floatArrayOf(1.dp.toPx(), 3.dp.toPx())),
                        )
                    }
                }
                .padding(end = 1.dp),
            onTextLayout = { layout: TextLayoutResult -> baseline = layout.firstBaseline },
            style = ChipText,
            color = tint,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Icon(
            imageVector = ReplyIcons.RightUp,
            contentDescription = null,
            modifier = Modifier
                .padding(bottom = 1.dp)
                .size(width = 8.dp, height = 14.dp),
            tint = tint,
        )
    }
}

/** 命令进行中的转圈：2dp 的细环，顶部一段更深，每 0.8 秒转一圈。 */
@Composable
private fun Spinner(track: Color, indicator: Color) {
    val transition = rememberInfiniteTransition(label = "command-spinner")
    val angle by transition.animateFloat(
        initialValue = 0f,
        targetValue = 360f,
        animationSpec = infiniteRepeatable(animation = tween(durationMillis = 800, easing = LinearEasing)),
        label = "command-spinner-angle",
    )
    Canvas(modifier = Modifier.size(12.dp)) {
        val stroke = 2.dp.toPx()
        val radius = (size.minDimension - stroke) / 2f
        drawCircle(color = track, radius = radius, center = center, style = Stroke(width = stroke))
        rotate(degrees = angle, pivot = center) {
            drawArc(
                color = indicator,
                startAngle = -90f,
                sweepAngle = 90f,
                useCenter = false,
                topLeft = Offset(stroke / 2f, stroke / 2f),
                size = Size(size.width - stroke, size.height - stroke),
                style = Stroke(width = stroke),
            )
        }
    }
}

/** 命令原文与输出的容器：与代码块同色，最高 320dp，超出后内部滚动。 */
@Composable
private fun CodeBox(text: String, scroll: ScrollState = rememberScrollState()) {
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(max = 320.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(LocalChatBotColors.current.codeBlock)
            .verticalScroll(scroll),
    ) {
        Text(
            text = text,
            modifier = Modifier.padding(16.dp),
            style = CodeLine,
            color = MaterialTheme.colorScheme.onSurface,
        )
    }
}

/** 命令输出：内容增长时跟随到底部；用户往上翻之后暂停，翻回底部再继续。 */
@Composable
private fun OutputBox(output: String) {
    val scroll = rememberScrollState()
    var follow by remember { mutableStateOf(true) }
    val threshold = with(LocalDensity.current) { 4.dp.roundToPx() }
    // 滚动位置一变（用户拖动或惯性滚动）就记下是否停在底部。
    LaunchedEffect(scroll, threshold) {
        snapshotFlow { scroll.value }.collect { value ->
            follow = value >= scroll.maxValue - threshold
        }
    }
    // 输出变长后（布局排完才知道有多长）仍然跟着，就贴到底部。Int.MAX_VALUE 是还没排版时的占位值。
    LaunchedEffect(scroll) {
        snapshotFlow { scroll.maxValue }
            .filter { it != Int.MAX_VALUE }
            .collect { max -> if (follow) scroll.scrollTo(max) }
    }
    CodeBox(text = output, scroll = scroll)
}

/**
 * 从左到右依次排开，放不下就换到下一行，行与行之间留 [lineGap]；
 * 同一行里高度不同的内容垂直居中（对应 Web 的 `flex-wrap: wrap; align-items: center`）。
 */
@Composable
private fun FlowLayout(
    modifier: Modifier = Modifier,
    lineGap: Dp,
    content: @Composable () -> Unit,
) {
    Layout(content = content, modifier = modifier) { measurables, constraints ->
        val width = if (constraints.hasBoundedWidth) constraints.maxWidth else Constraints.Infinity
        val placeables = measurables.map { it.measure(constraints.copy(minWidth = 0, minHeight = 0)) }
        val lineOf = IntArray(placeables.size)
        val lefts = IntArray(placeables.size)
        val lineHeights = ArrayList<Int>()
        var left = 0
        var lineStart = 0
        placeables.forEachIndexed { index, placeable ->
            if (left > 0 && left + placeable.width > width) {
                lineHeights += placeables.subList(lineStart, index).maxOf { it.height }
                left = 0
                lineStart = index
            }
            lineOf[index] = lineHeights.size
            lefts[index] = left
            left += placeable.width
        }
        if (lineStart < placeables.size) {
            lineHeights += placeables.subList(lineStart, placeables.size).maxOf { it.height }
        }
        val lineTops = IntArray(lineHeights.size)
        for (line in 1 until lineHeights.size) {
            lineTops[line] = lineTops[line - 1] + lineHeights[line - 1] + lineGap.roundToPx()
        }
        val contentWidth = if (constraints.hasBoundedWidth) width else left
        val height = if (lineHeights.isEmpty()) 0 else lineTops.last() + lineHeights.last()
        layout(contentWidth, height) {
            placeables.forEachIndexed { index, placeable ->
                val line = lineOf[index]
                placeable.placeRelative(
                    lefts[index],
                    lineTops[line] + (lineHeights[line] - placeable.height) / 2,
                )
            }
        }
    }
}

/** 步骤之间的细竖线：在图标中心的正下方（x = 8dp），1dp 宽。 */
private fun DrawScope.drawRail(top: Float, bottom: Float, color: Color) {
    if (bottom <= top) return
    drawLine(
        color = color,
        start = Offset(8.dp.toPx(), top),
        end = Offset(8.dp.toPx(), bottom),
        strokeWidth = 1.dp.toPx(),
    )
}

/** 进行中时每隔 [intervalMs] 触发一次重组（思考用时、查询词轮播）；停止后不再计时。 */
@Composable
private fun rememberTickerTime(active: Boolean, intervalMs: Long): Long {
    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(active, intervalMs) {
        if (!active) return@LaunchedEffect
        while (true) {
            delay(intervalMs)
            nowMs = System.currentTimeMillis()
        }
    }
    return nowMs
}

/**
 * 进行中的文字有一道更淡的光带每 2 秒从右往左扫过一次（Web 的 `.shimmer`）。
 * 只重绘，不重新排版。
 */
@Composable
private fun Modifier.shimmer(active: Boolean, highlight: Color): Modifier {
    if (!active) return this
    val transition = rememberInfiniteTransition(label = "shimmer")
    val progress by transition.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(animation = tween(durationMillis = 2_000, easing = FastOutSlowInEasing)),
        label = "shimmer-progress",
    )
    // 光带只盖在文字上（Web 的 `background-clip: text`）：离屏层里把文字当作目标，
    // SrcAtop 保留文字形状、把光带颜色画进文字内部；透明处不碰窗口背景。
    return graphicsLayer(compositingStrategy = CompositingStrategy.Offscreen)
        .drawWithContent {
            drawContent()
            // 光带中心从宽度左侧一半处扫到右侧 1.5 倍处，两侧各 0.3 倍宽度内渐变。
            val bandCenter = (progress * 2f - 0.5f) * size.width
            drawRect(
                brush = Brush.linearGradient(
                    colorStops = arrayOf(
                        0f to Color.Transparent,
                        0.4f to Color.Transparent,
                        0.5f to highlight.copy(alpha = 0.9f),
                        0.6f to Color.Transparent,
                        1f to Color.Transparent,
                    ),
                    start = Offset(bandCenter - 1.5f * size.width, 0f),
                    end = Offset(bandCenter + 1.5f * size.width, 0f),
                ),
                blendMode = BlendMode.SrcAtop,
            )
        }
}
