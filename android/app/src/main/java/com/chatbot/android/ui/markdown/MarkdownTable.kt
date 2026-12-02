package com.chatbot.android.ui.markdown

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextMeasurer
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.chatbot.android.ui.markdown.MarkdownBlock.Table
import com.chatbot.android.ui.markdown.MarkdownBlock.TableAlignment
import com.chatbot.android.ui.theme.LocalChatBotColors

/** 一套表格排版参数：正文里的内嵌表格和全屏预览各有一套。 */
internal class TableLayout(
    val cell: TextStyle,
    val header: TextStyle,
    val cellPadding: PaddingValues,
    /** 一列最窄、最宽是多少；比最宽的还长的单元格折行。 */
    val minColumnWidth: Dp,
    val maxColumnWidth: Dp,
    /** 表格内容离卡片左右边缘的距离。 */
    val horizontalInset: Dp,
)

private val TableCellText = TextStyle(fontWeight = FontWeight.Normal, fontSize = 15.sp, lineHeight = 25.sp)

/** 正文里的表格：与 Web 的 `--dsw-font-markdown-table` 一致，15px / 25px、表头 500 字重。 */
internal val InlineTableLayout = TableLayout(
    cell = TableCellText,
    header = TableCellText.copy(fontWeight = FontWeight.Medium),
    cellPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
    minColumnWidth = 72.dp,
    maxColumnWidth = 260.dp,
    horizontalInset = 12.dp,
)

/** 全屏预览里的表格：比正文大一号，单元格可以更宽。 */
internal val PreviewTableLayout = TableLayout(
    cell = TableCellText.copy(fontSize = 16.sp, lineHeight = 26.sp),
    header = TableCellText.copy(fontWeight = FontWeight.Medium, fontSize = 16.sp, lineHeight = 26.sp),
    cellPadding = PaddingValues(horizontal = 14.dp, vertical = 12.dp),
    minColumnWidth = 96.dp,
    maxColumnWidth = 360.dp,
    horizontalInset = 16.dp,
)

/** 顶栏上的标签、按钮文字，与代码块顶栏同一套。 */
private val BannerLabel = TextStyle(
    fontFamily = FontFamily.Monospace,
    fontWeight = FontWeight.Normal,
    fontSize = 12.sp,
    lineHeight = 18.sp,
)
private val BannerAction = TextStyle(fontWeight = FontWeight.Normal, fontSize = 13.sp, lineHeight = 20.sp)

/**
 * 正文里的表格：12dp 圆角、一圈很淡的细边框，顶栏左边写「表格 · N 行 × M 列」，
 * 右边是「放大查看」，点了把这张表格交给 [onPreviewTable]；为 null 时不显示顶栏
 * （例如过程区里的表格）。单元格可以横向滚动。
 */
@Composable
internal fun TableBlockView(
    block: Table,
    style: MarkdownStyle,
    textColor: Color,
    onCitationClick: (Int) -> Unit,
    onPreviewTable: ((Table) -> Unit)?,
    modifier: Modifier = Modifier,
) {
    val onExpand = if (onPreviewTable == null) null else { { onPreviewTable(block) } }
    TableCard(block, style, textColor, onCitationClick, InlineTableLayout, onExpand, modifier)
}

/** 表格卡片：顶栏（可选）加上表格本身。全屏预览复用它，只换一套排版。 */
@Composable
internal fun TableCard(
    table: Table,
    style: MarkdownStyle,
    textColor: Color,
    onCitationClick: (Int) -> Unit,
    layout: TableLayout,
    onExpand: (() -> Unit)?,
    modifier: Modifier = Modifier,
) {
    val scheme = MaterialTheme.colorScheme
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(12.dp),
        color = scheme.background,
        border = BorderStroke(1.dp, scheme.outlineVariant),
    ) {
        Column {
            if (onExpand != null) {
                TableBanner(rows = table.rows.size, columns = table.headers.size, onExpand = onExpand)
            }
            val inset = layout.horizontalInset
            BoxWithConstraints(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 4.dp),
            ) {
                TableGrid(
                    table = table,
                    style = style,
                    textColor = textColor,
                    onCitationClick = onCitationClick,
                    layout = layout,
                    availableWidth = maxWidth - inset * 2,
                    modifier = Modifier
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = inset),
                )
            }
        }
    }
}

/** 顶栏：与代码块的顶栏同高同色。 */
@Composable
private fun TableBanner(rows: Int, columns: Int, onExpand: () -> Unit) {
    val scheme = MaterialTheme.colorScheme
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(LocalChatBotColors.current.codeBlockBanner)
            .height(40.dp)
            .padding(horizontal = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = "表格 · $rows 行 × $columns 列",
            modifier = Modifier
                .weight(1f)
                .padding(start = 10.dp),
            style = BannerLabel,
            color = scheme.onSurface,
            maxLines = 1,
        )
        Row(
            modifier = Modifier
                .clip(RoundedCornerShape(8.dp))
                .clickable(onClick = onExpand)
                .semantics { contentDescription = "放大查看表格" }
                .padding(horizontal = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(
                imageVector = ReplyIcons.Expand,
                contentDescription = null,
                modifier = Modifier.size(14.dp),
                tint = scheme.onSurfaceVariant,
            )
            Spacer(Modifier.width(3.dp))
            Text(text = "放大查看", style = BannerAction, color = scheme.onSurfaceVariant, maxLines = 1)
        }
    }
}

/**
 * 表格本身：表头一行，下面每一行单元格之间一条 0.5dp 的细线。
 *
 * 各列的宽度在表头和所有行之间统一：量出每一列最宽的单元格，夹在 [TableLayout.minColumnWidth]
 * 和 [TableLayout.maxColumnWidth] 之间；加起来比 [availableWidth] 窄时按比例拉宽到占满，
 * 比它宽时保持原样，由外面的横向滚动看。
 *
 * 流式输出时表格一行行变长，只有新来的单元格需要量，已经量过的宽度按原文记住。
 */
@Composable
internal fun TableGrid(
    table: Table,
    style: MarkdownStyle,
    textColor: Color,
    onCitationClick: (Int) -> Unit,
    layout: TableLayout,
    availableWidth: Dp,
    modifier: Modifier = Modifier,
) {
    val measurer = rememberTextMeasurer()
    val density = LocalDensity.current
    val colorInt = textColor.toArgb()
    val measurements = remember(measurer, density, style.inline) {
        TableMeasurements(measurer, density, style.inline)
    }
    // 表格里所有公式的缓存键。公式画好之后列宽要按图片的真实宽度重算，所以下面读的是可观察的状态。
    val mathKeys = remember(table, measurements, layout, density, colorInt) {
        val textSize = mathTextSizePx(with(density) { layout.cell.fontSize.toPx() })
        measurements.formulas(table).map { MathCacheKey(it, textSize, colorInt, displayMode = false) }
    }
    val widths by remember(mathKeys, measurements, layout, availableWidth, density) {
        derivedStateOf {
            val images = mathKeys.associate { it.latex to LatexRenderer.peek(it) }
            tableColumnWidths(
                natural = measurements.columnWidths(table, layout) { images[it] },
                minPx = with(density) { layout.minColumnWidth.toPx() },
                maxPx = with(density) { layout.maxColumnWidth.toPx() },
                availablePx = with(density) { availableWidth.toPx() },
            ).map { with(density) { it.toDp() } }
        }
    }
    // 还没画好的公式去画；画好之后上面的 widths 会变，各列重新排一次。
    LaunchedEffect(mathKeys, widths) { mathKeys.forEach { LatexRenderer.ensure(it) } }
    val dividerColor = LocalChatBotColors.current.borderL2
    val headerDividerColor = LocalChatBotColors.current.borderL3
    val headerBackground = LocalChatBotColors.current.codeBlockBanner

    Column(modifier = modifier) {
        TableRow(
            cells = table.headers,
            alignments = table.alignments,
            widths = widths,
            textStyle = layout.header,
            padding = layout.cellPadding,
            background = headerBackground,
            style = style,
            textColor = textColor,
            onCitationClick = onCitationClick,
        )
        HorizontalDivider(thickness = 0.5.dp, color = headerDividerColor)
        table.rows.forEachIndexed { index, row ->
            if (index > 0) HorizontalDivider(thickness = 0.5.dp, color = dividerColor)
            TableRow(
                cells = row,
                alignments = table.alignments,
                widths = widths,
                textStyle = layout.cell,
                padding = layout.cellPadding,
                background = Color.Transparent,
                style = style,
                textColor = textColor,
                onCitationClick = onCitationClick,
            )
        }
    }
}

/** 一个单元格拆成的几段：公式之间的文字（带样式），以及各个公式的原文。 */
internal class MeasuredCell(val segments: List<AnnotatedString>, val formulas: List<String>) {
    companion object {
        fun of(cell: String, inline: InlineMarkdownStyles): MeasuredCell {
            val parsed = parseInlineMarkdownWithCitations(cell, inline) { true }.text
            val math = parsed.getStringAnnotations(0, parsed.length).filter { it.item.startsWith(MATH_INLINE_PREFIX) }
            val segments = ArrayList<AnnotatedString>(math.size + 1)
            val formulas = ArrayList<String>(math.size)
            var from = 0
            for (range in math) {
                if (range.start > from) segments += parsed.subSequence(from, range.start)
                // 行内内容的备用文字就是 LaTeX 原文。
                formulas += parsed.text.substring(range.start, range.end)
                from = range.end
            }
            if (from < parsed.length) segments += parsed.subSequence(from, parsed.length)
            return MeasuredCell(segments, formulas)
        }
    }
}

/**
 * 量单元格的宽度。流式输出时表格一行行变长，解析和量过的结果按原文记住，只有新来的单元格要重新量。
 *
 * 单元格里的公式有两种宽度：还没画好（或者 LaTeX 有错）时显示的是等宽字体的原文，按原文量；
 * 画好之后按图片的真实宽度算。图片可能比原文宽（TeX 在等号两边留空），所以不能一律按原文量。
 */
internal class TableMeasurements(
    private val measurer: TextMeasurer,
    private val density: Density,
    private val inline: InlineMarkdownStyles,
) {
    private val cells = HashMap<String, MeasuredCell>()
    private val textWidths = HashMap<Pair<TextStyle, String>, Float>()
    private val sourceWidths = HashMap<Pair<String, TextUnit>, Float>()

    private fun cell(text: String): MeasuredCell = cells.getOrPut(text) { MeasuredCell.of(text, inline) }

    /** 表格里出现的全部行内公式（表头在前），没有重复。 */
    fun formulas(table: Table): List<String> =
        (table.headers + table.rows.flatten()).map { cell(it).formulas }.flatten().distinct()

    /** 每一列想要的宽度（像素，含单元格的左右留白）。 */
    fun columnWidths(table: Table, layout: TableLayout, imageWidth: (latex: String) -> RenderedMath?): List<Float> {
        val paddingPx = with(density) {
            val horizontal = layout.cellPadding.calculateLeftPadding(LayoutDirection.Ltr) +
                layout.cellPadding.calculateRightPadding(LayoutDirection.Ltr)
            horizontal.toPx()
        }
        return List(table.headers.size) { column ->
            val header = width(text(table.headers, column), layout.header, imageWidth)
            val body = table.rows.maxOfOrNull { it -> width(text(it, column), layout.cell, imageWidth) } ?: 0f
            maxOf(header, body) + paddingPx
        }
    }

    /** 一行里第 [column] 列的单元格；不够长时当作空的。 */
    private fun text(row: List<String>, column: Int): String = row.getOrElse(column) { "" }

    private fun width(text: String, textStyle: TextStyle, imageWidth: (latex: String) -> RenderedMath?): Float {
        val measured = cell(text)
        val plain = measured.segments.sumOf { segment ->
            textWidths.getOrPut(textStyle to segment.text) {
                measurer.measure(text = segment, style = textStyle, softWrap = false).size.width.toFloat()
            }.toDouble()
        }.toFloat()
        val math = measured.formulas.sumOf { latex ->
            (imageWidth(latex)?.widthPx ?: sourceWidth(latex, textStyle)).toDouble()
        }.toFloat()
        return plain + math
    }

    /** 公式原文按等宽字体、小一号显示，和正文里没画好的公式一样。 */
    private fun sourceWidth(latex: String, textStyle: TextStyle): Float = sourceWidths.getOrPut(latex to textStyle.fontSize) {
        measurer.measure(
            text = AnnotatedString(latex),
            style = textStyle.copy(fontFamily = FontFamily.Monospace, fontSize = textStyle.fontSize * 0.86f),
            softWrap = false,
        ).size.width.toFloat()
    }
}

@Composable
private fun TableRow(
    cells: List<String>,
    alignments: List<TableAlignment>,
    widths: List<Dp>,
    textStyle: TextStyle,
    padding: PaddingValues,
    background: Color,
    style: MarkdownStyle,
    textColor: Color,
    onCitationClick: (Int) -> Unit,
) {
    Row(
        modifier = Modifier.background(background),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        cells.forEachIndexed { column, cell ->
            MarkdownText(
                text = cell,
                textStyle = textStyle,
                style = style,
                textColor = textColor,
                onCitationClick = onCitationClick,
                // 列宽包含单元格的左右留白，所以每一列的左右边缘都对得齐。
                modifier = Modifier
                    .width(widths[column])
                    .padding(padding),
                textAlign = when (alignments.getOrElse(column) { TableAlignment.START }) {
                    TableAlignment.START -> TextAlign.Start
                    TableAlignment.CENTER -> TextAlign.Center
                    TableAlignment.END -> TextAlign.End
                },
            )
        }
    }
}

/**
 * 各列的宽度（像素）。[natural] 是每一列想要的宽度（含单元格的左右留白），先夹在
 * [minPx]、[maxPx] 之间；加起来比 [availablePx] 窄时按比例拉宽到正好占满，比它宽时保持原样。
 */
internal fun tableColumnWidths(
    natural: List<Float>,
    minPx: Float,
    maxPx: Float,
    availablePx: Float,
): FloatArray {
    val widths = natural.map { it.coerceIn(minPx, maxPx) }.toFloatArray()
    val total = widths.sum()
    if (widths.isNotEmpty() && total > 0f && total < availablePx) {
        val ratio = availablePx / total
        for (index in widths.indices) widths[index] *= ratio
    }
    return widths
}
