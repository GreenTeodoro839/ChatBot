package com.chatbot.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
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
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.chatbot.android.domain.ChatUiState
import com.chatbot.android.domain.ModelInfo
import com.chatbot.android.domain.ReasoningLevel

/**
 * 底部输入卡片：1~6 行自适应输入、横向可滚动的模型/思考/联网胶囊，以及发送/停止按钮。
 * 不自动聚焦，避免冷启动时抢走键盘。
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
            Column(
                modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
            ) {
                BasicTextField(
                    value = state.draftText,
                    onValueChange = onDraftChange,
                    modifier = Modifier
                        .fillMaxWidth()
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
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Row(
                        modifier = Modifier
                            .weight(1f)
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Capsule(
                            text = state.selectedModel?.name ?: "无可用模型",
                            active = false,
                            onClick = onModelClick,
                        )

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
                            )
                        }

                        val webAvailable = state.models?.web?.available == true
                        Capsule(
                            text = "联网搜索",
                            active = state.webSearchEnabled,
                            enabled = webAvailable,
                            onClick = onToggleWebSearch,
                        )
                    }

                    Spacer(Modifier.width(8.dp))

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

private fun thinkingCapsuleLabel(info: ModelInfo, level: ReasoningLevel): String =
    if (level != ReasoningLevel.OFF && info.levels.size > 1) {
        "思考 · ${reasoningLevelLabel(level)}"
    } else {
        "深度思考"
    }

@Composable
private fun Capsule(
    text: String,
    active: Boolean,
    onClick: () -> Unit,
    enabled: Boolean = true,
) {
    val scheme = MaterialTheme.colorScheme
    Surface(
        modifier = Modifier.alpha(if (enabled) 1f else 0.45f),
        shape = CircleShape,
        color = if (active) scheme.primaryContainer else Color.Transparent,
        contentColor = if (active) scheme.primary else scheme.onSurfaceVariant,
        border = if (active) null else BorderStroke(1.dp, scheme.outlineVariant),
    ) {
        Text(
            text = text,
            modifier = Modifier
                .clip(CircleShape)
                .clickable(enabled = enabled, onClick = onClick)
                .padding(horizontal = 11.dp, vertical = 7.dp),
            style = MaterialTheme.typography.labelMedium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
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
