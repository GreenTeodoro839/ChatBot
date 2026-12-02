package com.chatbot.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.chatbot.android.domain.AttachmentUploadState
import com.chatbot.android.domain.ChatUiState
import com.chatbot.android.domain.DraftAttachment
import com.chatbot.android.domain.ModelInfo
import com.chatbot.android.domain.ReasoningLevel
import com.chatbot.android.ui.markdown.ReplyIcons
import com.chatbot.android.ui.theme.LocalChatBotColors
import java.io.File

/** 草稿缩略图的边长（Web 的 `.attachment` 是 64px）。 */
private val DRAFT_THUMBNAIL = 64.dp
private val DRAFT_THUMBNAIL_SHAPE = RoundedCornerShape(12.dp)

/** 模型胶囊最宽这么多，再窄时名字用省略号截断；有地方就尽量把名字显示全。 */
private val MODEL_CAPSULE_MAX_WIDTH = 136.dp

/**
 * 底部输入卡片：草稿附件条、1~6 行自适应输入、模型/思考/联网胶囊，以及附件和发送/停止按钮。
 * 不自动聚焦，避免冷启动时抢走键盘。
 *
 * 底部一行在 360dp 宽的屏幕上要放得下三个胶囊加两个按钮，所以模型胶囊排在最后让位：
 * 思考与联网胶囊先按自然宽度占位，剩下的宽度才归模型胶囊，不够时名字用省略号截断，
 * 谁都不会被切掉半个字。
 */
@Composable
fun ChatInputBar(
    state: ChatUiState,
    onDraftChange: (String) -> Unit,
    onSend: () -> Unit,
    onStop: () -> Unit,
    onModelClick: () -> Unit,
    onReasoningClick: () -> Unit,
    onSelectReasoning: (ReasoningLevel) -> Unit,
    onToggleWebSearch: () -> Unit,
    onInputFocusChanged: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
    onAddAttachment: () -> Unit = {},
    onRetryAttachment: (String) -> Unit = {},
    onRemoveAttachment: (String) -> Unit = {},
    onPreviewAttachment: (DraftAttachment) -> Unit = {},
) {
    val scheme = MaterialTheme.colorScheme
    val haptic = LocalHapticFeedback.current

    Column(
        modifier = modifier
            .fillMaxWidth()
            .imePadding()
            .navigationBarsPadding()
            .padding(horizontal = 10.dp, vertical = 6.dp),
    ) {
        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(24.dp),
            color = scheme.surfaceContainer,
            border = BorderStroke(1.dp, scheme.outlineVariant),
        ) {
            // 横向留白分开放在输入区和底部一行上：附件条要一直滚到卡片两边。
            Column(modifier = Modifier.fillMaxWidth()) {
                if (state.draftAttachments.isNotEmpty()) {
                    DraftAttachmentStrip(
                        attachments = state.draftAttachments,
                        onRetry = onRetryAttachment,
                        onRemove = onRemoveAttachment,
                        onPreview = onPreviewAttachment,
                        // 下面输入区自己还有 10dp 的上留白，合起来正好是 Web 的 12px。
                        modifier = Modifier.padding(top = 12.dp, bottom = 2.dp),
                    )
                }

                BasicTextField(
                    value = state.draftText,
                    onValueChange = onDraftChange,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp)
                        .padding(top = 10.dp)
                        .onFocusChanged { onInputFocusChanged(it.isFocused) },
                    textStyle = MaterialTheme.typography.bodyLarge.copy(color = scheme.onSurface),
                    cursorBrush = SolidColor(scheme.primary),
                    maxLines = 6,
                    decorationBox = { innerTextField ->
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 24.dp),
                        ) {
                            if (state.draftText.isEmpty()) {
                                Text(
                                    text = "给 ChatBot 发送消息…",
                                    style = MaterialTheme.typography.bodyLarge,
                                    color = scheme.onSurfaceVariant.copy(alpha = 0.65f),
                                )
                            }
                            innerTextField()
                        }
                    },
                )

                Spacer(Modifier.height(8.dp))

                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 14.dp, end = 14.dp, bottom = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Row(
                        modifier = Modifier.weight(1f),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        // weight(fill = false)：思考与联网胶囊先量，剩下的宽度才轮到它。
                        Box(
                            modifier = Modifier
                                .weight(1f, fill = false)
                                .widthIn(max = MODEL_CAPSULE_MAX_WIDTH),
                        ) {
                            Capsule(
                                text = state.selectedModel?.name ?: "无可用模型",
                                active = false,
                                onClick = onModelClick,
                            )
                        }

                        val info = state.selectedModelInfo
                        if (info != null && info.levels.isNotEmpty()) {
                            val active = state.reasoningLevel != ReasoningLevel.OFF
                            Capsule(
                                text = thinkingCapsuleLabel(info, state.reasoningLevel),
                                active = active,
                                onClick = {
                                    if (info.levels.size == 1 && info.canDisable) {
                                        onSelectReasoning(
                                            if (active) ReasoningLevel.OFF else info.levels.first(),
                                        )
                                    } else {
                                        onReasoningClick()
                                    }
                                },
                                icon = ReplyIcons.Think,
                            )
                        }

                        val webAvailable = state.models?.web?.available == true
                        Capsule(
                            text = "联网",
                            active = state.webSearchEnabled,
                            enabled = webAvailable,
                            onClick = onToggleWebSearch,
                            icon = ReplyIcons.Globe,
                        )
                    }

                    Spacer(Modifier.width(6.dp))

                    AddAttachmentButton(onClick = onAddAttachment)

                    Spacer(Modifier.width(6.dp))

                    SendStopButton(
                        isBusy = state.isBusy,
                        enabled = state.canSend,
                        onSend = onSend,
                        onStop = onStop,
                        haptic = haptic,
                    )
                }
            }
        }
    }
}

/**
 * 草稿附件条（Web 的 `DraftAttachments`）：图片显示 64dp 的缩略图，其余显示文件卡片，
 * 横向排开放不下时滚动。
 */
@Composable
private fun DraftAttachmentStrip(
    attachments: List<DraftAttachment>,
    onRetry: (String) -> Unit,
    onRemove: (String) -> Unit,
    onPreview: (DraftAttachment) -> Unit,
    modifier: Modifier = Modifier,
) {
    LazyRow(
        modifier = modifier.fillMaxWidth(),
        contentPadding = PaddingValues(horizontal = 12.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalAlignment = Alignment.Bottom,
    ) {
        items(attachments, key = { it.id }, contentType = { if (it.isImage) "image" else "document" }) { attachment ->
            if (attachment.isImage) {
                DraftImage(
                    attachment = attachment,
                    onRetry = { onRetry(attachment.id) },
                    onRemove = { onRemove(attachment.id) },
                    onPreview = { onPreview(attachment) },
                )
            } else {
                val failed = attachment.uploadState as? AttachmentUploadState.Failed
                FileCard(
                    name = attachment.name,
                    size = attachment.size,
                    status = when (attachment.uploadState) {
                        AttachmentUploadState.Uploading -> FileStatus.Uploading
                        AttachmentUploadState.Done -> FileStatus.Done
                        is AttachmentUploadState.Failed -> FileStatus.Error
                    },
                    error = failed?.message,
                    onRetry = failed?.takeIf { it.retryable }?.let { { onRetry(attachment.id) } },
                    onRemove = { onRemove(attachment.id) },
                    modifier = Modifier.width(240.dp),
                )
            }
        }
    }
}

/**
 * 草稿里的图片（Web 的 `AttachmentItem`）：本地预览，右上角常显删除按钮。
 * 上传中盖一层半透明黑和转圈；可重试的失败是红描边、深色蒙层和重试图标；
 * 不可重试的失败蒙层更浅，原因贴在底部，删除按钮变红。上传完成之后点图片打开大图。
 */
@Composable
private fun DraftImage(
    attachment: DraftAttachment,
    onRetry: () -> Unit,
    onRemove: () -> Unit,
    onPreview: () -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    val uploadState = attachment.uploadState
    val failed = uploadState as? AttachmentUploadState.Failed
    val preview = attachment.localPreviewPath?.let(::File)
    Box(
        modifier = Modifier
            .size(DRAFT_THUMBNAIL)
            .clip(DRAFT_THUMBNAIL_SHAPE)
            .background(chatColors.skeleton)
            .border(1.dp, if (failed != null) scheme.error else chatColors.borderL2, DRAFT_THUMBNAIL_SHAPE)
            .then(
                if (uploadState == AttachmentUploadState.Done) {
                    Modifier.clickable(onClick = onPreview)
                } else {
                    Modifier
                },
            ),
    ) {
        ChatImage(
            model = preview,
            contentDescription = attachment.name,
            modifier = Modifier.fillMaxSize(),
        )
        when (uploadState) {
            AttachmentUploadState.Uploading -> Box(
                modifier = Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.3f)),
                contentAlignment = Alignment.Center,
            ) {
                LoadingRing(
                    diameter = 16.dp,
                    stroke = 2.dp,
                    track = Color.White.copy(alpha = 0.4f),
                    indicator = Color.White,
                )
            }

            is AttachmentUploadState.Failed -> {
                // 「上传失败」只显示重试图标，其余原因写在图标下面。
                val reason = uploadState.message.takeIf { it.isNotBlank() && it != UPLOAD_FAILED }
                if (uploadState.retryable) {
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .background(Color.Black.copy(alpha = 0.48f))
                            .clickable(onClick = onRetry)
                            .semantics { contentDescription = "上传失败，点击重试" },
                        contentAlignment = Alignment.Center,
                    ) {
                        Column(horizontalAlignment = Alignment.CenterHorizontally) {
                            Icon(
                                imageVector = ReplyIcons.Refresh,
                                contentDescription = null,
                                modifier = Modifier.size(18.dp),
                                tint = Color.White,
                            )
                            if (reason != null) FailureReason(reason)
                        }
                    }
                } else {
                    Box(
                        modifier = Modifier.fillMaxSize().background(Color.Black.copy(alpha = 0.24f)),
                        contentAlignment = Alignment.BottomCenter,
                    ) {
                        if (reason != null) {
                            FailureReason(reason, modifier = Modifier.padding(bottom = 7.dp))
                        }
                    }
                }
            }

            AttachmentUploadState.Done -> Unit
        }
        // 删除按钮压在卡片右上角（Web 的 top/right 4px）；触控热区比看起来大。
        Box(
            modifier = Modifier
                .align(Alignment.TopEnd)
                .size(28.dp)
                .clickable(onClick = onRemove),
            contentAlignment = Alignment.TopEnd,
        ) {
            RemoveButton(
                invalid = failed != null && !failed.retryable,
                onClick = onRemove,
                modifier = Modifier.padding(4.dp),
            )
        }
    }
}

private const val UPLOAD_FAILED = "上传失败"

/** 失败原因（Web 的 `.failedReason`）：11sp 的白字，居中，最多两行。 */
@Composable
private fun FailureReason(text: String, modifier: Modifier = Modifier) {
    Text(
        text = text,
        modifier = modifier.padding(horizontal = 3.dp),
        style = FailureReasonText,
        color = Color.White,
        textAlign = TextAlign.Center,
        maxLines = 2,
        overflow = TextOverflow.Ellipsis,
    )
}

private val FailureReasonText = TextStyle(fontWeight = FontWeight.Medium, fontSize = 11.sp, lineHeight = 14.sp)

private fun thinkingCapsuleLabel(info: ModelInfo, level: ReasoningLevel): String =
    if (level != ReasoningLevel.OFF && info.levels.size > 1) {
        "思考·${reasoningLevelLabel(level)}"
    } else {
        "深度思考"
    }

private val CapsuleText = TextStyle(
    fontWeight = FontWeight.Medium,
    fontSize = 12.5.sp,
    lineHeight = 16.sp,
)

/**
 * 底部输入卡的胶囊。模型名在放不下时用省略号截断，思考与联网胶囊带 14dp 图标；
 * 选中时是半透明的品牌蓝底加一圈细蓝边，和 DeepSeek App 的开关一致。
 */
@Composable
private fun Capsule(
    text: String,
    active: Boolean,
    onClick: () -> Unit,
    enabled: Boolean = true,
    icon: ImageVector? = null,
) {
    val scheme = MaterialTheme.colorScheme
    val contentColor = if (active) scheme.primary else scheme.onSurfaceVariant
    Surface(
        modifier = Modifier.alpha(if (enabled) 1f else 0.45f),
        shape = CircleShape,
        color = if (active) scheme.primary.copy(alpha = 0.10f) else Color.Transparent,
        contentColor = contentColor,
        border = BorderStroke(
            1.dp,
            if (active) scheme.primary.copy(alpha = 0.45f) else scheme.outlineVariant,
        ),
    ) {
        Row(
            modifier = Modifier
                .height(32.dp)
                .clip(CircleShape)
                .clickable(enabled = enabled, onClick = onClick)
                .padding(horizontal = if (icon == null) 10.dp else 9.dp),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (icon != null) {
                Icon(
                    imageVector = icon,
                    contentDescription = null,
                    modifier = Modifier.size(14.dp),
                    tint = contentColor,
                )
            }
            Text(
                text = text,
                style = CapsuleText,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/** 发送按钮左边的「+」附件按钮：34dp 的圆，和旁边的胶囊同一圈细边。 */
@Composable
private fun AddAttachmentButton(onClick: () -> Unit) {
    val scheme = MaterialTheme.colorScheme
    val content = scheme.onSurfaceVariant
    Box(
        modifier = Modifier
            .size(34.dp)
            .clip(CircleShape)
            .border(1.dp, scheme.outlineVariant, CircleShape)
            .clickable(onClick = onClick)
            .semantics {
                role = Role.Button
                contentDescription = "添加附件"
            },
        contentAlignment = Alignment.Center,
    ) {
        Canvas(Modifier.size(18.dp)) {
            val w = size.width
            val h = size.height
            val stroke = 1.8.dp.toPx()
            drawLine(
                color = content,
                start = Offset(w * 0.5f, h * 0.12f),
                end = Offset(w * 0.5f, h * 0.88f),
                strokeWidth = stroke,
                cap = StrokeCap.Round,
            )
            drawLine(
                color = content,
                start = Offset(w * 0.12f, h * 0.5f),
                end = Offset(w * 0.88f, h * 0.5f),
                strokeWidth = stroke,
                cap = StrokeCap.Round,
            )
        }
    }
}

@Composable
private fun SendStopButton(
    isBusy: Boolean,
    enabled: Boolean,
    onSend: () -> Unit,
    onStop: () -> Unit,
    haptic: HapticFeedback,
) {
    val scheme = MaterialTheme.colorScheme
    val clickable = isBusy || enabled
    val background = when {
        isBusy -> scheme.onSurface
        enabled -> scheme.primary
        else -> scheme.surfaceContainerHighest
    }
    val content = when {
        isBusy -> scheme.background
        enabled -> scheme.onPrimary
        else -> scheme.onSurfaceVariant.copy(alpha = 0.5f)
    }

    Box(
        modifier = Modifier
            .size(44.dp)
            .clip(CircleShape)
            .background(background)
            .semantics {
                role = Role.Button
                contentDescription = if (isBusy) "停止生成" else "发送"
            }
            .clickable(enabled = clickable) {
                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                if (isBusy) {
                    onStop()
                } else {
                    onSend()
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        Canvas(Modifier.size(20.dp)) {
            if (isBusy) {
                val side = size.minDimension * 0.42f
                drawRoundRect(
                    color = content,
                    topLeft = Offset((size.width - side) / 2f, (size.height - side) / 2f),
                    size = Size(side, side),
                    cornerRadius = CornerRadius(side * 0.25f),
                )
            } else {
                val w = size.width
                val h = size.height
                val stroke = 2.dp.toPx()
                drawLine(
                    color = content,
                    start = Offset(w * 0.5f, h * 0.78f),
                    end = Offset(w * 0.5f, h * 0.24f),
                    strokeWidth = stroke,
                    cap = StrokeCap.Round,
                )
                drawLine(
                    color = content,
                    start = Offset(w * 0.28f, h * 0.45f),
                    end = Offset(w * 0.5f, h * 0.23f),
                    strokeWidth = stroke,
                    cap = StrokeCap.Round,
                )
                drawLine(
                    color = content,
                    start = Offset(w * 0.72f, h * 0.45f),
                    end = Offset(w * 0.5f, h * 0.23f),
                    strokeWidth = stroke,
                    cap = StrokeCap.Round,
                )
            }
        }
    }
}
