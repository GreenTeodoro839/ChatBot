package com.chatbot.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.chatbot.android.domain.MessageVersions
import com.chatbot.android.ui.markdown.ReplyIcons
import com.chatbot.android.ui.theme.LocalChatBotColors

/** 消息底部操作行的高（Web 的 28px）。 */
internal val MESSAGE_ACTION_ROW_HEIGHT = 28.dp

/**
 * 操作行上图标按钮的可点区域。宽度和 Web 的 28px 按钮一样（图标之间的距离不变），
 * 高度是 32dp：上下各多出 2dp 的手指余地，不占行高，也不挡上下相邻的东西。
 */
private val MESSAGE_ACTION_TOUCH_TARGET_WIDTH = 28.dp
private val MESSAGE_ACTION_TOUCH_TARGET_HEIGHT = 32.dp

private val VersionCountText = TextStyle(
    fontWeight = FontWeight.Medium,
    fontSize = 13.sp,
    lineHeight = 18.sp,
    fontFeatureSettings = "tnum",
)

/**
 * 消息的版本切换器，移植自 Web 的 `BranchSwitcher.tsx` 与 `BranchSwitcher.module.css`：
 * 左箭头、「当前 / 总数」、右箭头排成一行，行高 28dp，箭头之间隔 2dp。只有一个版本时什么都不画。
 *
 * 左箭头就是右箭头的图标转 180°。生成中（[disabled]）或已经到了两头时箭头不可点。
 * 点箭头把目标版本交给 [onSelect]，由消息列表记下这个切换器的位置，切换后放回原处。
 */
@Composable
fun BranchSwitcher(
    versions: MessageVersions,
    disabled: Boolean,
    onSelect: (messageId: String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val ids = versions.ids
    val index = versions.index
    if (ids.size <= 1) {
        return
    }
    val chatColors = LocalChatBotColors.current
    Row(
        modifier = modifier.height(MESSAGE_ACTION_ROW_HEIGHT),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        ActionGlyph(
            icon = ReplyIcons.ChevronRight,
            iconSize = 14.dp,
            label = "上一个版本",
            enabled = !disabled && index > 0,
            rotate = 180f,
            onClick = { onSelect(ids[index - 1]) },
        )
        Text(
            text = "${index + 1} / ${ids.size}",
            style = VersionCountText,
            color = chatColors.labelTertiary,
            maxLines = 1,
        )
        ActionGlyph(
            icon = ReplyIcons.ChevronRight,
            iconSize = 14.dp,
            label = "下一个版本",
            enabled = !disabled && index < ids.lastIndex,
            onClick = { onSelect(ids[index + 1]) },
        )
    }
}

/**
 * 消息操作行上的图标按钮（Web 的 `IconButton` xs）：一个图标用第三档文字的颜色，按下时有一圈圆形底色。
 * 可点区域比看起来高（见 [MESSAGE_ACTION_TOUCH_TARGET_HEIGHT]）。
 * 不可用时颜色退到最弱的一档（Web 的 `label-caption`），点了没反应。
 * [rotate] 把图标转一个角度，例如用同一个箭头图标画出反方向的箭头。
 */
@Composable
internal fun ActionGlyph(
    icon: ImageVector,
    label: String,
    enabled: Boolean,
    onClick: () -> Unit,
    iconSize: Dp = 16.dp,
    rotate: Float = 0f,
) {
    val chatColors = LocalChatBotColors.current
    Box(
        modifier = Modifier
            .requiredSize(MESSAGE_ACTION_TOUCH_TARGET_WIDTH, MESSAGE_ACTION_TOUCH_TARGET_HEIGHT)
            .clip(CircleShape)
            .clickable(enabled = enabled, onClick = onClick)
            .semantics {
                role = Role.Button
                contentDescription = label
            },
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            modifier = Modifier
                .size(iconSize)
                .rotate(rotate),
            tint = if (enabled) chatColors.labelTertiary else chatColors.labelCaption,
        )
    }
}
