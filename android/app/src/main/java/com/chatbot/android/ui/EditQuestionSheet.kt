package com.chatbot.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.unit.dp
import com.chatbot.android.domain.UserMessage
import com.chatbot.android.ui.markdown.ReplyIcons
import com.chatbot.android.ui.theme.LocalChatBotColors

/** Web 的编辑框最高 202px，上下各留 10px，按 24px 的行高算正好是 7 行。 */
private const val EDIT_MAX_LINES = 7

/** Web 的小号按钮（`--ds-control-height-s`）。 */
private val EDIT_BUTTON_HEIGHT = 32.dp

private val EDIT_FIELD_SHAPE = RoundedCornerShape(22.dp)
private val EDIT_BUTTON_SHAPE = RoundedCornerShape(100.dp)

/**
 * 编辑提问，对应 Web `UserMessage.tsx` 里的编辑框，这里是从底部弹出的面板。
 *
 * 原提问已经填好，打开后光标在末尾、键盘直接弹出来。输入框跟着内容长高，最多 7 行，再多在框里滚动。
 * 原来的附件原样保留，只在标题旁提示一句，这里不能增删。
 *
 * 点「重新发送」把去掉首尾空白的文字交给 [onSubmit]；它返回 true 表示已经发出去，面板随即收起。
 * 正在生成或没有可用模型时（[canSubmit] 为 false）不能重新发送。
 *
 * 键盘避让由 `ModalBottomSheet` 自己负责（它在内部已经处理了 `imePadding`），
 * 键盘弹出时整个面板被顶起来，输入框和按钮都在键盘上面，这里不再重复留白。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun EditQuestionSheet(
    message: UserMessage,
    canSubmit: Boolean,
    onSubmit: (text: String) -> Boolean,
    onDismiss: () -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    var draft by remember(message.id) { mutableStateOf(message.content) }
    val focusRequester = remember { FocusRequester() }
    val canSend = canSubmit && draft.isNotBlank()

    // 面板一打开就把焦点放进输入框，键盘跟着弹出来。
    LaunchedEffect(message.id) {
        focusRequester.requestFocus()
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = scheme.surfaceContainerLow,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(start = 16.dp, end = 16.dp, bottom = 16.dp),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 10.dp, bottom = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "编辑提问",
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.titleMedium,
                    color = scheme.onSurface,
                )
                if (message.files.isNotEmpty()) {
                    KeptFilesChip(count = message.files.size)
                }
            }
            OutlinedTextField(
                value = draft,
                onValueChange = { draft = it },
                modifier = Modifier
                    .fillMaxWidth()
                    .focusRequester(focusRequester),
                enabled = canSubmit,
                textStyle = MaterialTheme.typography.bodyLarge.copy(color = scheme.onSurface),
                shape = EDIT_FIELD_SHAPE,
                minLines = 1,
                maxLines = EDIT_MAX_LINES,
                colors = OutlinedTextFieldDefaults.colors(
                    focusedTextColor = scheme.onSurface,
                    unfocusedTextColor = scheme.onSurface,
                    disabledTextColor = chatColors.labelCaption,
                    focusedContainerColor = scheme.background,
                    unfocusedContainerColor = scheme.background,
                    disabledContainerColor = scheme.background,
                    cursorColor = scheme.primary,
                    // Web 的编辑框始终是一圈品牌蓝的细边。
                    focusedBorderColor = scheme.primary,
                    unfocusedBorderColor = scheme.primary,
                    disabledBorderColor = scheme.outline,
                ),
            )
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 12.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
            ) {
                OutlinedButton(
                    onClick = onDismiss,
                    modifier = Modifier.height(EDIT_BUTTON_HEIGHT),
                    shape = EDIT_BUTTON_SHAPE,
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = scheme.onSurface),
                    border = BorderStroke(1.dp, scheme.outline),
                    contentPadding = PaddingValues(horizontal = 14.dp),
                ) {
                    Text(text = "取消", style = MaterialTheme.typography.labelLarge)
                }
                Button(
                    onClick = {
                        if (onSubmit(draft.trim())) {
                            onDismiss()
                        }
                    },
                    enabled = canSend,
                    modifier = Modifier.height(EDIT_BUTTON_HEIGHT),
                    shape = EDIT_BUTTON_SHAPE,
                    contentPadding = PaddingValues(horizontal = 14.dp),
                ) {
                    Text(text = "重新发送", style = MaterialTheme.typography.labelLarge)
                }
            }
        }
    }
}

/** 标题右边的提示：原来带的附件会跟着新提问一起发出去。 */
@Composable
private fun KeptFilesChip(count: Int) {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    Surface(
        shape = RoundedCornerShape(8.dp),
        color = chatColors.tag,
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(
                imageVector = ReplyIcons.File,
                contentDescription = null,
                modifier = Modifier.size(14.dp),
                tint = scheme.onSurfaceVariant,
            )
            Spacer(Modifier.width(4.dp))
            Text(
                text = "保留原有 $count 个附件",
                style = MaterialTheme.typography.labelMedium,
                color = scheme.onSurfaceVariant,
            )
        }
    }
}
