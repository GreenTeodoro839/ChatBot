package com.chatbot.android.ui.markdown

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.derivedStateOf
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
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.Placeholder
import androidx.compose.ui.text.PlaceholderVerticalAlign
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withLink
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil3.compose.AsyncImage
import coil3.request.ImageRequest
import coil3.request.crossfade
import coil3.size.Precision
import com.chatbot.android.ui.theme.LocalChatBotColors
import kotlin.math.abs
import kotlin.math.roundToInt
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
    fontSize = 13.5.sp,
    lineHeight = 23.sp,
)

/** 助手正文：16.5sp / 29sp，引用角标 18sp 宽、16sp 高。 */
@Composable
fun rememberBodyMarkdownStyle(): MarkdownStyle {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    val base = MaterialTheme.typography.bodyLarge
    return remember(scheme, chatColors) {
        MarkdownStyle(
            body = base,
            strong = base.copy(fontWeight = FontWeight.SemiBold),
            h1 = base.copy(fontWeight = FontWeight.Bold, fontSize = 24.sp, lineHeight = 34.sp),
            h2 = base.copy(fontWeight = FontWeight.Bold, fontSize = 21.sp, lineHeight = 31.sp),
            h3 = base.copy(fontWeight = FontWeight.Bold, fontSize = 19.sp, lineHeight = 29.sp),
            blockSpacing = 14.dp,
            headingTopSpacing = 12.dp,
            listItemSpacing = 10.dp,
            ruleSpacing = 12.dp,
            inline = InlineMarkdownStyles(
                linkColor = scheme.primary,
                inlineCodeBg = chatColors.inlineCode,
                inlineCodeColor = scheme.onSurface,
                citationBg = chatColors.citationBadge,
                citationColor = chatColors.labelTertiary,
                citationBorder = chatColors.borderL1,
                citationWidth = 18.sp,
                citationWideWidth = 23.sp,
                citationHeight = 16.sp,
                citationFontSize = 10.sp,
                mathFallbackColor = scheme.onSurfaceVariant,
            ),
        )
    }
}

/** 过程文字：小一号（14.5sp / 24sp），引用角标也相应小一号。 */
@Composable
fun rememberProcessMarkdownStyle(): MarkdownStyle {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    return remember(scheme, chatColors) {
        val body = TextStyle(
            fontWeight = FontWeight.Normal,
            fontSize = 14.5.sp,
            lineHeight = 24.sp,
        )
        MarkdownStyle(
            body = body,
            strong = body.copy(fontWeight = FontWeight.SemiBold),
            h1 = body.copy(fontWeight = FontWeight.Bold, fontSize = 17.sp, lineHeight = 26.sp),
            h2 = body.copy(fontWeight = FontWeight.Bold, fontSize = 16.sp, lineHeight = 25.sp),
            h3 = body.copy(fontWeight = FontWeight.Bold, fontSize = 15.sp, lineHeight = 24.sp),
            blockSpacing = 10.dp,
            headingTopSpacing = 6.dp,
            listItemSpacing = 6.dp,
            ruleSpacing = 8.dp,
            inline = InlineMarkdownStyles(
                linkColor = scheme.primary,
                inlineCodeBg = chatColors.inlineCode,
                inlineCodeColor = scheme.onSurfaceVariant,
                citationBg = chatColors.citationBadge,
                citationColor = chatColors.labelTertiary,
                citationBorder = chatColors.borderL1,
                citationWidth = 16.sp,
                citationWideWidth = 21.sp,
                citationHeight = 14.sp,
                citationFontSize = 9.sp,
                mathFallbackColor = chatColors.labelTertiary,
            ),
        )
    }
}

// ---------------------------------------------------------------------------
// 块渲染
// ---------------------------------------------------------------------------

/**
 * 正文里的 Markdown 图片怎么显示（Web 的 `ImageAsLink`）。
 *
 * [resolve] 把地址换成能加载的地址（工作区文件换成下载接口的地址，http / https 原样），
 * 不该显示成图片的（data: 等）返回 null，只列出地址。[onOpen] 在点了图片时打开大图预览。
 *
 * 为 null 时不加载图片：过程文字里的图片，以及生成中的正文（Web 也是等这一段写完再加载，
 * 免得去取一个还没写完的文件）。
 */
@Immutable
class MarkdownImageContext(
    val resolve: (src: String) -> String?,
    val onOpen: (url: String, name: String) -> Unit,
)

/**
 * 把一批顶层块从上到下排开，块间距取自 [style]。
 * [onPreviewTable] 不为 null 时表格右上角有「放大查看」，点了把这张表格交给它；
 * [images] 不为 null 时独占一行的图片直接显示出来。
 */
@Composable
fun MarkdownBlocks(
    blocks: List<MarkdownBlock>,
    style: MarkdownStyle,
    textColor: Color,
    onCitationClick: (Int) -> Unit,
    modifier: Modifier = Modifier,
    onPreviewTable: ((MarkdownBlock.Table) -> Unit)? = null,
    images: MarkdownImageContext? = null,
) {
    Column(
        modifier = modifier,
        verticalArrangement = Arrangement.spacedBy(style.blockSpacing),
    ) {
        for (block in blocks) {
            MarkdownBlockView(
                block,
                style,
                textColor,
                onCitationClick,
                onPreviewTable = onPreviewTable,
                images = images,
            )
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
    onPreviewTable: ((MarkdownBlock.Table) -> Unit)? = null,
    images: MarkdownImageContext? = null,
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

        is MarkdownBlock.MathBlock -> MathBlockView(block, style, textColor, modifier)

        is MarkdownBlock.Table -> TableBlockView(block, style, textColor, onCitationClick, onPreviewTable, modifier)

        is MarkdownBlock.Image -> ImageBlockView(block, images, style, textColor, modifier)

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

/** 正文里图片的最高高度；再高的图（长截图）缩到这个高度以内。 */
private val MARKDOWN_IMAGE_MAX_HEIGHT = 400.dp

/** 图片尺寸知道之前先占一块这么高的骨架。 */
private val MARKDOWN_IMAGE_PLACEHOLDER_HEIGHT = 160.dp

/** 正文里图片的圆角。 */
private val MARKDOWN_IMAGE_SHAPE = RoundedCornerShape(12.dp)

/**
 * 独占一行的工作区图片：直接显示，点了在页内预览（Web 的 `MarkdownImage`）。
 *
 * 图片不超过正文宽度，也不超过 [MARKDOWN_IMAGE_MAX_HEIGHT]；比这两者都小的图片按原来的像素数显示，
 * 不放大。解不出来的时候退回一个指向地址的链接。
 */
@Composable
private fun ImageBlockView(
    block: MarkdownBlock.Image,
    images: MarkdownImageContext?,
    style: MarkdownStyle,
    textColor: Color,
    modifier: Modifier = Modifier,
) {
    val url = images?.let { remember(it, block.src) { it.resolve(block.src) } }
    var intrinsic by remember(url) { mutableStateOf<Size?>(null) }
    var failed by remember(url) { mutableStateOf(false) }
    if (images == null || url == null || failed) {
        ImageSourceLink(src = block.src, style = style, textColor = textColor, modifier = modifier)
        return
    }

    val context = LocalContext.current
    val density = LocalDensity.current
    val chatColors = LocalChatBotColors.current
    val maxHeight = MARKDOWN_IMAGE_MAX_HEIGHT
    BoxWithConstraints(modifier = modifier) {
        val maxHeightPx = with(density) { maxHeight.roundToPx() }
        val requestWidth = if (constraints.hasBoundedWidth) constraints.maxWidth else maxHeightPx
    // 预览顶栏里的名字：有说明用说明，没有就用地址的最后一段。
    val displayName = block.alt.ifEmpty { block.src.substringAfterLast('/').substringBefore('?').ifEmpty { block.src } }
        // 解码目标固定成「正文宽 × 最高高度」，不跟着占位块的尺寸变：长图不会被先按占位高度解小一次。
        val request = remember(url, requestWidth, maxHeightPx) {
            ImageRequest.Builder(context)
                .data(url)
                .size(requestWidth, maxHeightPx)
                .precision(Precision.INEXACT)
                .crossfade(true)
                .build()
        }
        val sized = intrinsic?.let { size ->
            with(density) {
                val width = size.width.toDp()
                val height = size.height.toDp()
                val factor = minOf(1f, maxWidth / width, maxHeight / height)
                Modifier.size(width * factor, height * factor)
            }
        }
        AsyncImage(
            model = request,
            contentDescription = block.alt.ifEmpty { null },
            onSuccess = { intrinsic = it.painter.intrinsicSize },
            onError = { failed = true },
            modifier = (sized ?: Modifier.fillMaxWidth().height(MARKDOWN_IMAGE_PLACEHOLDER_HEIGHT))
                .clip(MARKDOWN_IMAGE_SHAPE)
                .background(chatColors.skeleton)
                .clickable { images.onOpen(url, displayName) },
            contentScale = ContentScale.FillBounds,
        )
    }
}

/** 画不了图的时候只给一个指向图片地址的链接（Web 的 `ImageUrlLink`）；不是 http / https 地址时只有文字。 */
@Composable
private fun ImageSourceLink(
    src: String,
    style: MarkdownStyle,
    textColor: Color,
    modifier: Modifier = Modifier,
) {
    val scheme = MaterialTheme.colorScheme
    val linkColor = scheme.primary
    val text = remember(src, linkColor) {
        val web = src.startsWith("http://", ignoreCase = true) || src.startsWith("https://", ignoreCase = true)
        if (web) {
            // 与行内解析里的链接同一种写法：整段地址是一个可点的链接。
            buildAnnotatedString {
                withLink(LinkAnnotation.Url(src, linkStyle(linkColor))) { append(src) }
            }
        } else {
            AnnotatedString(src)
        }
    }
    Text(
        text = text,
        modifier = modifier.fillMaxWidth(),
        style = style.body,
        color = textColor,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
    )
}

/** 正文里链接的样式：品牌蓝加下划线，与行内解析里的链接一致。 */
private fun linkStyle(color: Color): TextLinkStyles =
    TextLinkStyles(style = SpanStyle(color = color, textDecoration = TextDecoration.Underline))

/** 一行文字的度量（像素）：[ascent] 是行顶到基线的距离，[descent] 是基线到行底的距离。 */
internal class LineMetrics(val ascent: Float, val descent: Float) {
    /** 行的中线在基线上方多少像素。 */
    val centerAboveBaseline: Float get() = (ascent - descent) / 2f
}

/**
 * 一段带行内样式的文字：`[citation:N]` 在这里换成角标，行内公式换成画好的图片。
 * 表格单元格里也用它，宽度和对齐由 [modifier]、[textAlign] 决定。
 *
 * 公式是异步渲染的：还没画好或者 LaTeX 有错的公式先显示成等宽字体的原文（能正常折行），
 * 画好之后这一段重新排版。
 */
@Composable
internal fun MarkdownText(
    text: String,
    textStyle: TextStyle,
    style: MarkdownStyle,
    textColor: Color,
    onCitationClick: (Int) -> Unit,
    modifier: Modifier = Modifier,
    textAlign: TextAlign? = null,
) {
    val mathTextSize = rememberMathTextSize(textStyle)
    val line = rememberLineMetrics(textStyle)
    val density = LocalDensity.current
    val colorInt = textColor.toArgb()
    val parsed = remember(text, style.inline) { parseInlineMarkdownWithCitations(text, style.inline) }
    val mathKeys = remember(parsed.inlineMath, mathTextSize, colorInt) {
        parsed.inlineMath.entries.associate { (id, latex) ->
            id to MathCacheKey(latex, mathTextSize, colorInt, displayMode = false)
        }
    }
    // 哪些公式已经画好。这是可观察的状态，画好或者被缓存淘汰时这一段重新组合。
    val renderedById by remember(mathKeys) {
        derivedStateOf { mathKeys.mapValues { LatexRenderer.isRendered(it.value) } }
    }
    val allRendered = renderedById.values.all { it }
    // 还没画全就来画。被淘汰之后 [allRendered] 变回 false，会再进来一次；
    // 有画不出来的公式时键不再变化，不会反复重试。
    LaunchedEffect(mathKeys, allRendered) {
        if (!allRendered) mathKeys.values.forEach { LatexRenderer.ensure(it) }
    }
    // 没画好的公式不放占位，改成等宽字体的原文；全部画好了直接用第一次的解析结果。
    val display = remember(text, style.inline, renderedById) {
        if (renderedById.values.all { it }) {
            parsed
        } else {
            parseInlineMarkdownWithCitations(text, style.inline) { renderedById[it] == true }
        }
    }
    val citations = rememberCitationContent(display.citationNumbers, style.inline, onCitationClick)
    val inlineContent = remember(citations, display.inlineMath, renderedById, line, density) {
        citations + mathInlineContent(display.inlineMath.keys, mathKeys, renderedById, line, density)
    }
    Text(
        text = display.text,
        modifier = modifier.fillMaxWidth(),
        style = textStyle,
        color = textColor,
        inlineContent = inlineContent,
        textAlign = textAlign,
    )
}

/** 公式画图用的字号（像素），跟着正文的字号和系统字体缩放走。 */
@Composable
private fun rememberMathTextSize(textStyle: TextStyle): Float {
    val density = LocalDensity.current
    return remember(textStyle.fontSize, density) {
        mathTextSizePx(with(density) { textStyle.fontSize.toPx() })
    }
}

/**
 * 用 [textStyle] 排一行字，量出这一行的基线位置。行内公式靠它对齐到文字基线，
 * 所以字体、字体缩放变了都会重新量。
 */
@Composable
private fun rememberLineMetrics(textStyle: TextStyle): LineMetrics {
    val measurer = rememberTextMeasurer()
    return remember(measurer, textStyle) {
        val layout = measurer.measure(text = AnnotatedString("x"), style = textStyle, softWrap = false)
        val ascent = layout.firstBaseline
        LineMetrics(ascent = ascent, descent = layout.size.height - ascent)
    }
}

/**
 * 每个画好的行内公式对应的行内内容，id 为 [mathInlineId]；没画好的不在这里（文字里是原文）。
 */
private fun mathInlineContent(
    ids: Collection<String>,
    mathKeys: Map<String, MathCacheKey>,
    renderedById: Map<String, Boolean>,
    line: LineMetrics,
    density: Density,
): Map<String, InlineTextContent> =
    ids.filter { renderedById[it] == true }.mapNotNull { id ->
        // 刚被缓存淘汰时取不到；这一帧文字里的占位没有内容，下一帧就换成原文。
        val math = LatexRenderer.peek(mathKeys.getValue(id)) ?: return@mapNotNull null
        id to mathInlineContent(math, line, density)
    }.toMap()

/**
 * 行内公式在文字里的占位：公式的基线落在文字的基线上。
 *
 * 占位盒子以文字行的中线为中心（`PlaceholderVerticalAlign.Center`）：盒子比行矮时被行包住，
 * 比行高时这一行向上向下各长出一半，上下两行都不受挤。图片在盒子里上下留白，留白多少见
 * [inlineMathPlacement]。
 */
private fun mathInlineContent(math: RenderedMath, line: LineMetrics, density: Density): InlineTextContent {
    val placement = inlineMathPlacement(math.widthPx, math.heightPx, math.baselinePx, line.centerAboveBaseline)
    val width = with(density) { math.widthPx.toDp() }
    val height = with(density) { math.heightPx.toDp() }
    return InlineTextContent(
        Placeholder(
            width = with(density) { placement.widthPx.toSp() },
            height = with(density) { placement.heightPx.toSp() },
            placeholderVerticalAlign = PlaceholderVerticalAlign.Center,
        ),
    ) {
        Image(
            bitmap = math.bitmap,
            contentDescription = null,
            // 原始像素一个对一个地画出来，不再缩放。
            contentScale = ContentScale.FillBounds,
            modifier = Modifier
                .offset(y = with(density) { placement.topPx.toDp() })
                .size(width, height),
        )
    }
}

/** 行内公式占位盒子的大小，以及图片在盒子里离顶边多远（都是像素）。 */
internal data class InlineMathPlacement(val widthPx: Int, val heightPx: Int, val topPx: Int)

/**
 * 算出行内公式占位盒子的上下留白。
 *
 * 盒子的中线要在公式基线上方 [lineCenterAboveBaseline] 像素（文字基线在行中线下方那么多）。
 * 公式比文字行「更高」时图片贴着盒子顶边、下面留白；更深时贴着底边、上面留白。
 */
internal fun inlineMathPlacement(
    imageWidthPx: Int,
    imageHeightPx: Int,
    baselinePx: Int,
    lineCenterAboveBaseline: Float,
): InlineMathPlacement {
    val bottomMinusTop = 2f * baselinePx - 2f * lineCenterAboveBaseline - imageHeightPx
    val padding = abs(bottomMinusTop).roundToInt().coerceAtLeast(0)
    val top = if (bottomMinusTop >= 0f) 0 else padding
    return InlineMathPlacement(
        widthPx = imageWidthPx,
        heightPx = imageHeightPx + padding,
        topPx = top,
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
// 公式
// ---------------------------------------------------------------------------

/** 没画好的公式原文：等宽字体，颜色淡一档。 */
private val LatexSourceText = TextStyle(
    fontFamily = FontFamily.Monospace,
    fontWeight = FontWeight.Normal,
    fontSize = 13.sp,
    lineHeight = 21.sp,
)

/**
 * 块级公式，与 Web 的 `.katex-display` 一致：整块居中，上下各留 10dp，太宽时可以横向滚动。
 *
 * 公式闭合之后才开始渲染；闭合之前（流式中还在写）、还没画好或者 LaTeX 有错时，
 * 显示等宽字体的原文，放在一个浅底的圆角框里。渲染按公式缓存，滚动回来时直接命中。
 */
@Composable
private fun MathBlockView(
    block: MarkdownBlock.MathBlock,
    style: MarkdownStyle,
    textColor: Color,
    modifier: Modifier = Modifier,
) {
    val mathTextSize = rememberMathTextSize(style.body)
    val colorInt = textColor.toArgb()
    val key = MathCacheKey(block.latex, mathTextSize, colorInt, displayMode = true)
    val rendered = if (block.closed) rememberRenderedMath(key) else null
    // 外面的盒子占满宽度并居中；里面的盒子只有公式那么宽，比屏幕宽时可以横向滚动到两头。
    Box(
        modifier = modifier
            .fillMaxWidth()
            .padding(vertical = 10.dp),
        contentAlignment = Alignment.Center,
    ) {
        Box(modifier = Modifier.horizontalScroll(rememberScrollState())) {
            val math = rendered
            if (math != null) {
                val density = LocalDensity.current
                Image(
                    bitmap = math.bitmap,
                    contentDescription = null,
                    contentScale = ContentScale.FillBounds,
                    modifier = Modifier.size(
                        width = with(density) { math.widthPx.toDp() },
                        height = with(density) { math.heightPx.toDp() },
                    ),
                )
            } else if (block.latex.isNotEmpty()) {
                // 刚开始写、还没有内容时不放框，免得闪出一个空的圆角块。
                LatexSource(latex = block.latex)
            }
        }
    }
}

/** 公式原文的浅底圆角框。 */
@Composable
private fun LatexSource(latex: String, modifier: Modifier = Modifier) {
    val chatColors = LocalChatBotColors.current
    val color = MaterialTheme.colorScheme.onSurfaceVariant
    Text(
        text = latex,
        modifier = modifier
            .clip(RoundedCornerShape(10.dp))
            .background(chatColors.inlineCode)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        style = LatexSourceText,
        color = color,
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
 * 代码 13.5sp / 23sp 等宽并自动换行。着色结果按代码缓存，流式时随末尾一起更新。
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
