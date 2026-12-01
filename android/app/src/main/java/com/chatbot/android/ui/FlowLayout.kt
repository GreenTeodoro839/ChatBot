package com.chatbot.android.ui

import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/**
 * 从左到右依次排开，放不下就换到下一行（对应 Web 的 `flex-wrap: wrap`）。
 *
 * 同一行里高度不同的内容按 [itemAlignment] 对齐（Web 的 `align-items`），整行按 [lineAlignment]
 * 靠左、居中或靠右（Web 的 `justify-content`）。行内两项之间留 [itemSpacing]，行与行之间留 [lineGap]。
 * 宽度没有上限时永远不换行，宽度就是内容本身的宽度。
 */
@Composable
internal fun FlowLayout(
    modifier: Modifier = Modifier,
    lineGap: Dp,
    itemSpacing: Dp = 0.dp,
    lineAlignment: Alignment.Horizontal = Alignment.Start,
    itemAlignment: Alignment.Vertical = Alignment.CenterVertically,
    content: @Composable () -> Unit,
) {
    Layout(content = content, modifier = modifier) { measurables, constraints ->
        val bounded = constraints.hasBoundedWidth
        val width = if (bounded) constraints.maxWidth else 0
        val spacing = itemSpacing.roundToPx()
        val placeables = measurables.map { it.measure(constraints.copy(minWidth = 0, minHeight = 0)) }

        // 每一项所在的行，以及它紧贴着前一项时的左边距。
        val lineOf = IntArray(placeables.size)
        val lefts = IntArray(placeables.size)
        val lineWidths = ArrayList<Int>()
        val lineHeights = ArrayList<Int>()
        var lineStart = 0
        var left = 0
        fun closeLine(end: Int) {
            if (end > lineStart) {
                lineWidths += left
                lineHeights += placeables.subList(lineStart, end).maxOf { it.height }
            }
        }

        placeables.forEachIndexed { index, placeable ->
            var x = if (left > 0) left + spacing else 0
            if (left > 0 && bounded && x + placeable.width > width) {
                closeLine(index)
                lineStart = index
                x = 0
            }
            // 到这里为止收尾的行数，就是这一项所在的行的下标。
            lineOf[index] = lineWidths.size
            lefts[index] = x
            left = x + placeable.width
        }
        closeLine(placeables.size)

        val lineTops = IntArray(lineHeights.size)
        for (line in 1 until lineHeights.size) {
            lineTops[line] = lineTops[line - 1] + lineHeights[line - 1] + lineGap.roundToPx()
        }
        val height = if (lineHeights.isEmpty()) 0 else lineTops.last() + lineHeights.last()
        layout(if (bounded) width else left, height) {
            placeables.forEachIndexed { index, placeable ->
                val line = lineOf[index]
                // 整行在可用宽度里的水平位置；这一项在行高里的竖直位置。
                val shift = if (bounded) {
                    lineAlignment.align(lineWidths[line], width, layoutDirection)
                } else {
                    0
                }
                val lift = itemAlignment.align(placeable.height, lineHeights[line])
                placeable.placeRelative(lefts[index] + shift, lineTops[line] + lift)
            }
        }
    }
}
