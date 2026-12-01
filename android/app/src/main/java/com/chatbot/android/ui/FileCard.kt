package com.chatbot.android.ui

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.chatbot.android.data.displayExtension
import com.chatbot.android.data.formatFileSize
import com.chatbot.android.ui.markdown.ReplyIcons
import com.chatbot.android.ui.theme.LocalChatBotColors

/** 文件卡片上显示的状态，对应 Web `FileCard` 的 `status`。 */
enum class FileStatus { Uploading, Done, Error }

private val CaptionText = TextStyle(fontWeight = FontWeight.Normal, fontSize = 14.sp, lineHeight = 22.sp)
private val SubCaptionText = TextStyle(fontWeight = FontWeight.Normal, fontSize = 12.sp, lineHeight = 18.sp)

private val CardShape = RoundedCornerShape(12.dp)

private val IMAGE_EXTENSIONS = setOf("JPG", "JPEG", "PNG", "GIF", "WEBP", "BMP", "SVG", "HEIC", "TIF", "TIFF")
private val TABLE_EXTENSIONS = setOf("XLS", "XLSX", "CSV")
private val PPT_EXTENSIONS = setOf("PPT", "PPTX")

/**
 * 文档文件卡片：类型图标 + 文件名 + 「扩展名 大小」或状态文案，与 Web 的 `FileCard.tsx` 一致。
 *
 * 输入框里：上传中显示转圈和「上传中...」；失败时描边和说明标红，可重试时显示重试图标，
 * 不可重试（过大、格式不支持）时常显红色的删除按钮。消息里的文件只有 [onClick]（下载并打开），
 * 下载中把图标换成转圈。
 */
@Composable
fun FileCard(
    name: String,
    size: Long,
    modifier: Modifier = Modifier,
    status: FileStatus = FileStatus.Done,
    error: String? = null,
    downloading: Boolean = false,
    onRetry: (() -> Unit)? = null,
    onRemove: (() -> Unit)? = null,
    onClick: (() -> Unit)? = null,
) {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    val failed = status == FileStatus.Error
    // 只有输入框里的失败才标红；消息里的文件失败时不在这里出现，保持普通描边。
    val red = failed && (onRetry != null || onRemove != null)
    // 不可重试的失败：删除按钮常显成红色，提醒要先删掉它。
    val invalid = failed && onRetry == null
    val extension = displayExtension(name)
    val description: String
    val icon: @Composable () -> Unit
    when {
        downloading -> {
            description = "下载中..."
            icon = { LoadingRing(diameter = 16.dp, stroke = 2.dp, track = chatColors.borderL2, indicator = chatColors.labelTertiary) }
        }

        status == FileStatus.Uploading -> {
            description = "上传中..."
            icon = { LoadingRing(diameter = 16.dp, stroke = 2.dp, track = chatColors.borderL2, indicator = chatColors.labelTertiary) }
        }

        failed -> {
            // 不可重试（过大、格式不支持）时保留文件图标，只把原因写在下面。
            description = error?.takeIf { it.isNotBlank() } ?: "上传失败"
            icon = if (onRetry != null) {
                {
                    Icon(
                        imageVector = ReplyIcons.Refresh,
                        contentDescription = null,
                        modifier = Modifier.size(18.dp),
                        tint = scheme.onSurfaceVariant,
                    )
                }
            } else {
                { FileTypeIcon(extension) }
            }
        }

        else -> {
            description = listOf(extension, formatFileSize(size)).filter { it.isNotEmpty() }.joinToString(" ")
            icon = { FileTypeIcon(extension) }
        }
    }
    val click: (() -> Unit)? = when {
        failed -> onRetry
        downloading -> null
        status == FileStatus.Done -> onClick
        else -> null
    }

    Box(
        modifier = modifier
            .heightIn(min = 64.dp)
            .clip(CardShape)
            .background(chatColors.input)
            .border(1.dp, if (red) scheme.error else chatColors.borderL2, CardShape)
            .then(if (click != null) Modifier.clickable(onClick = click) else Modifier),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                // 右边多留一截，文件名不压到删除按钮下面。
                .padding(start = 14.dp, end = if (onRemove != null) 24.dp else 12.dp)
                .padding(vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                modifier = Modifier.size(28.dp),
                contentAlignment = Alignment.Center,
            ) {
                icon()
            }
            Spacer(Modifier.width(10.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = name,
                    style = CaptionText,
                    color = scheme.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = description,
                    style = SubCaptionText,
                    color = if (red) scheme.error else chatColors.labelTertiary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        if (onRemove != null) {
            RemoveButton(invalid = invalid, onClick = onRemove)
        }
    }
}

/** 缩略图和文件卡片右上角的删除按钮：18dp 的圆，在 [ReplyIcons.Close] 外面。 */
@Composable
internal fun RemoveButton(invalid: Boolean, onClick: () -> Unit, modifier: Modifier = Modifier) {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    Box(
        modifier = modifier
            .size(18.dp)
            .clip(CircleShape)
            .background(if (invalid) scheme.error else chatColors.contrastFill)
            .clickable(onClick = onClick)
            .semantics { contentDescription = "删除" },
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = ReplyIcons.Close,
            contentDescription = null,
            modifier = Modifier.size(14.dp),
            tint = if (invalid) chatColors.labelForeground else chatColors.labelInverted,
        )
    }
}

/** 文件类型图标（Web 的 `FileIcon`），[extension] 是大写的扩展名。图标自带颜色，这里不用 tint。 */
@Composable
internal fun FileTypeIcon(extension: String, modifier: Modifier = Modifier) {
    val icon: ImageVector = when {
        extension == "PDF" -> ReplyIcons.FilePdf
        extension in TABLE_EXTENSIONS -> ReplyIcons.FileTable
        extension in PPT_EXTENSIONS -> ReplyIcons.FilePpt
        extension in IMAGE_EXTENSIONS -> ReplyIcons.FileImage
        else -> ReplyIcons.FileOther
    }
    Image(
        imageVector = icon,
        contentDescription = null,
        modifier = modifier.size(28.dp),
    )
}

/**
 * 转圈的圆环（Web 的 `.spinner`、`.uploading::after`）：一圈 [track] 色的细线，
 * 顶部一段 [indicator] 色，每 0.8 秒转一圈。
 */
@Composable
internal fun LoadingRing(
    diameter: Dp,
    stroke: Dp,
    track: Color,
    indicator: Color,
    modifier: Modifier = Modifier,
) {
    val transition = rememberInfiniteTransition(label = "loading-ring")
    val angle by transition.animateFloat(
        initialValue = 0f,
        targetValue = 360f,
        animationSpec = infiniteRepeatable(animation = tween(durationMillis = 800, easing = LinearEasing)),
        label = "loading-ring-angle",
    )
    Canvas(modifier = modifier.size(diameter)) {
        val strokePx = stroke.toPx()
        val radius = (size.minDimension - strokePx) / 2f
        drawCircle(color = track, radius = radius, center = center, style = Stroke(width = strokePx))
        rotate(degrees = angle, pivot = center) {
            drawArc(
                color = indicator,
                startAngle = -90f,
                sweepAngle = 90f,
                useCenter = false,
                topLeft = Offset(strokePx / 2f, strokePx / 2f),
                size = Size(size.width - strokePx, size.height - strokePx),
                style = Stroke(width = strokePx),
            )
        }
    }
}
