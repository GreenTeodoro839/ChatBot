package com.chatbot.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.chatbot.android.domain.AssistantMessage
import com.chatbot.android.domain.Message
import com.chatbot.android.domain.ReplyStopReason
import com.chatbot.android.domain.UserMessage
import com.chatbot.android.ui.markdown.ReplyIcons
import com.chatbot.android.ui.theme.LocalChatBotColors

/** 长按消息弹出的菜单里的各项。 */
internal enum class MessageMenuKey { COPY, EDIT, REGENERATE, USAGE }

/** 菜单里的一项；[enabled] 为 false 时置灰，点了没反应。 */
internal data class MessageMenuEntry(val key: MessageMenuKey, val enabled: Boolean)

/**
 * 长按 [message] 弹出的菜单项，与 03-ui-ux.md 的「消息分支与操作」一致：
 * 提问是复制全文、编辑提问；回答是复制全文、重新生成、查看 Token 用量（记录了用量或模型时才有）。
 * [canAct] 表示现在能发起新的一轮（没有在生成，也有可用的模型），[copyable] 表示这条消息有可复制的全文。
 * 不依赖 Compose，可以在纯 JVM 里测试。
 */
internal fun messageMenuEntries(message: Message, canAct: Boolean, copyable: Boolean): List<MessageMenuEntry> =
    when (message) {
        is UserMessage -> listOf(
            MessageMenuEntry(MessageMenuKey.COPY, copyable),
            MessageMenuEntry(MessageMenuKey.EDIT, canAct),
        )

        is AssistantMessage -> buildList {
            add(MessageMenuEntry(MessageMenuKey.COPY, copyable))
            add(
                MessageMenuEntry(
                    MessageMenuKey.REGENERATE,
                    canAct && message.stopReason != ReplyStopReason.REFUSAL,
                ),
            )
            if (message.usage != null || message.model != null) {
                add(MessageMenuEntry(MessageMenuKey.USAGE, enabled = true))
            }
        }
    }

/**
 * 长按消息弹出的操作菜单。Web 没有这个菜单（桌面上是消息下面的按钮），样式照本站的其它弹层：
 * 标题位放消息的第一行，下面每一项一个图标加一行字。不可用的项置灰。
 * 点了哪一项先收起菜单，再交给 [onSelect]。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun MessageActionSheet(
    preview: String?,
    entries: List<MessageMenuEntry>,
    onSelect: (MessageMenuKey) -> Unit,
    onDismiss: () -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = scheme.surfaceContainerLow,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(bottom = 16.dp),
        ) {
            if (preview != null) {
                Text(
                    text = preview,
                    modifier = Modifier.padding(horizontal = 20.dp, vertical = 10.dp),
                    style = MaterialTheme.typography.titleSmall,
                    color = scheme.onSurfaceVariant,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            entries.forEach { entry ->
                MenuRow(entry = entry, onClick = onSelect)
            }
        }
    }
}

@Composable
private fun MenuRow(entry: MessageMenuEntry, onClick: (MessageMenuKey) -> Unit) {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    val content = if (entry.enabled) scheme.onSurface else chatColors.labelCaption
    val icon: ImageVector = when (entry.key) {
        MessageMenuKey.COPY -> ReplyIcons.Copy
        MessageMenuKey.EDIT -> ReplyIcons.Edit
        MessageMenuKey.REGENERATE -> ReplyIcons.Refresh
        MessageMenuKey.USAGE -> ReplyIcons.Data
    }
    val label = when (entry.key) {
        MessageMenuKey.COPY -> "复制全文"
        MessageMenuKey.EDIT -> "编辑提问"
        MessageMenuKey.REGENERATE -> "重新生成"
        MessageMenuKey.USAGE -> "查看 Token 用量"
    }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp)
            .clip(RoundedCornerShape(10.dp))
            .clickable(enabled = entry.enabled, onClick = { onClick(entry.key) })
            .padding(horizontal = 12.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            modifier = Modifier.size(20.dp),
            tint = content,
        )
        Spacer(Modifier.width(12.dp))
        Text(
            text = label,
            style = MaterialTheme.typography.bodyLarge,
            color = content,
        )
    }
}
