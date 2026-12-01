package com.chatbot.android.ui.markdown

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.unit.dp
import com.chatbot.android.domain.ThinkingPart
import com.chatbot.android.domain.stripCitationMentions
import kotlinx.coroutines.delay

/**
 * 深度思考折叠卡片。
 *
 * 流式思考时标题每秒走一次「正在思考… Xs」，结束后显示「已深度思考 Xs」。
 * 正文用弱化颜色并带一条细竖线，展开/收起由调用方持有状态。
 */
@Composable
fun ThinkingCard(
    part: ThinkingPart,
    isStreaming: Boolean,
    expanded: Boolean,
    onToggleExpand: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val scheme = MaterialTheme.colorScheme
    val running = isStreaming && part.endedAt == null
    var nowMillis by remember { mutableLongStateOf(System.currentTimeMillis()) }

    LaunchedEffect(running, part.startedAt) {
        while (running) {
            nowMillis = System.currentTimeMillis()
            delay(1_000L)
        }
    }

    val seconds = elapsedSeconds(part, running, nowMillis)
    val title = if (running) {
        val suffix = formatElapsed(seconds)?.let { " $it" }.orEmpty()
        "正在思考…$suffix"
    } else {
        val suffix = formatElapsed(seconds)?.let { " $it" }.orEmpty()
        "已深度思考$suffix"
    }

    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(14.dp),
        color = scheme.surfaceContainerLow,
        border = BorderStroke(1.dp, scheme.outlineVariant),
    ) {
        Column {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable(onClick = onToggleExpand)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (running) {
                    ThinkingIndicator(color = scheme.primary)
                    Spacer(Modifier.width(8.dp))
                }
                Text(
                    text = title,
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.labelLarge,
                    color = if (running) scheme.onSurface else scheme.onSurfaceVariant,
                )
                Chevron(expanded = expanded, tint = scheme.onSurfaceVariant)
            }

            AnimatedVisibility(visible = expanded) {
                val body = remember(part.thinking) { stripCitationMentions(part.thinking) }
                if (body.isNotBlank()) {
                    Text(
                        text = body,
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(start = 16.dp, end = 16.dp, bottom = 12.dp)
                            .leftRuleBar(color = scheme.outlineVariant)
                            .padding(start = 10.dp),
                        style = MaterialTheme.typography.bodyMedium,
                        color = scheme.onSurfaceVariant,
                    )
                }
            }
        }
    }
}

private fun Modifier.leftRuleBar(color: Color): Modifier = drawBehind {
    drawRoundRect(
        color = color,
        topLeft = Offset.Zero,
        size = Size(2.dp.toPx(), size.height),
        cornerRadius = CornerRadius(1.dp.toPx()),
    )
}

private fun elapsedSeconds(part: ThinkingPart, running: Boolean, nowMillis: Long): Double? {
    part.elapsedSeconds?.let { return it }
    val started = part.startedAt ?: return null
    val ended = part.endedAt ?: if (running) nowMillis else return null
    return (ended - started).coerceAtLeast(0L) / 1000.0
}

private fun formatElapsed(seconds: Double?): String? = when {
    seconds == null -> null
    seconds < 1.0 -> "<1s"
    else -> "${seconds.toInt()}s"
}

@Composable
private fun ThinkingIndicator(color: Color) {
    val transition = rememberInfiniteTransition(label = "thinking")
    val alpha by transition.animateFloat(
        initialValue = 0.25f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 900),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "thinking-alpha",
    )
    Canvas(Modifier.size(8.dp)) {
        drawCircle(color = color.copy(alpha = alpha), radius = size.minDimension / 2f)
    }
}

@Composable
private fun Chevron(expanded: Boolean, tint: Color) {
    Canvas(Modifier.size(16.dp)) {
        val width = size.width
        val height = size.height
        val path = Path().apply {
            moveTo(width * 0.28f, height * 0.40f)
            lineTo(width * 0.50f, height * 0.62f)
            lineTo(width * 0.72f, height * 0.40f)
        }
        rotate(degrees = if (expanded) 180f else 0f) {
            drawPath(
                path = path,
                color = tint,
                style = Stroke(
                    width = 1.6.dp.toPx(),
                    cap = StrokeCap.Round,
                    join = StrokeJoin.Round,
                ),
            )
        }
    }
}
