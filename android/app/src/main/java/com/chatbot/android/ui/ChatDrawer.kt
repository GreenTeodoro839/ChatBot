package com.chatbot.android.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.chatbot.android.domain.ChatUiState
import com.chatbot.android.domain.SessionSummary
import com.chatbot.android.domain.groupSessionsByTime
import com.chatbot.android.ui.theme.LocalChatBotColors
import com.chatbot.android.ui.theme.ThemeMode

/**
 * 侧滑抽屉：站点品牌、即时搜索、新建对话、按时间分组的历史会话，以及服务器与外观设置。
 * 会话操作（重命名 / 删除）由 [ChatScreen] 统一弹出 BottomSheet 与对话框。
 */
@Composable
fun ChatDrawer(
    state: ChatUiState,
    baseUrl: String?,
    themeMode: ThemeMode,
    onThemeModeChange: (ThemeMode) -> Unit,
    onSearchChange: (String) -> Unit,
    onNewChat: () -> Unit,
    onSelectSession: (String) -> Unit,
    onSessionMenu: (SessionSummary) -> Unit,
    onCloseDrawer: () -> Unit,
    onLogout: () -> Unit,
    onSwitchServer: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val scheme = MaterialTheme.colorScheme
    val chatColors = LocalChatBotColors.current
    val groups = remember(state.filteredSessions) {
        groupSessionsByTime(state.filteredSessions, System.currentTimeMillis())
    }

    ModalDrawerSheet(
        // 默认宽度在 360dp 手机上会铺满全屏，右侧没有可以点掉的遮罩；留出 0.84 屏宽的
        // 上限和 312dp 的绝对上限，任何屏幕都能露出一条遮罩。
        modifier = modifier
            .fillMaxWidth(0.84f)
            .widthIn(max = 312.dp),
        drawerContainerColor = chatColors.sidebar,
        drawerContentColor = scheme.onSurface,
    ) {
        Column(
            modifier = Modifier
                .fillMaxHeight()
                .imePadding()
                .padding(horizontal = 12.dp),
        ) {
            Text(
                text = "ChatBot",
                modifier = Modifier.padding(start = 8.dp, top = 10.dp, bottom = 2.dp),
                style = MaterialTheme.typography.titleLarge,
                color = scheme.onSurface,
            )

            OutlinedTextField(
                value = state.drawerSearchQuery,
                onValueChange = onSearchChange,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 12.dp),
                singleLine = true,
                placeholder = {
                    Text(
                        text = "搜索对话",
                        style = MaterialTheme.typography.bodyMedium,
                    )
                },
                leadingIcon = {
                    Icon(
                        imageVector = Icons.Filled.Search,
                        contentDescription = null,
                        modifier = Modifier.size(18.dp),
                        tint = scheme.onSurfaceVariant,
                    )
                },
                trailingIcon = if (state.drawerSearchQuery.isNotEmpty()) {
                    {
                        IconButton(
                            onClick = { onSearchChange("") },
                            modifier = Modifier.size(32.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Filled.Close,
                                contentDescription = "清除搜索",
                                modifier = Modifier.size(16.dp),
                                tint = scheme.onSurfaceVariant,
                            )
                        }
                    }
                } else {
                    null
                },
                shape = RoundedCornerShape(12.dp),
                textStyle = MaterialTheme.typography.bodyMedium,
                colors = OutlinedTextFieldDefaults.colors(
                    focusedContainerColor = scheme.surfaceContainerLow,
                    unfocusedContainerColor = scheme.surfaceContainerLow,
                    focusedBorderColor = scheme.outline,
                    unfocusedBorderColor = scheme.outlineVariant,
                ),
            )

            Button(
                onClick = {
                    onNewChat()
                    onCloseDrawer()
                },
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 12.dp)
                    .height(46.dp),
                shape = RoundedCornerShape(50),
            ) {
                Icon(
                    imageVector = Icons.Filled.Add,
                    contentDescription = null,
                    modifier = Modifier.size(18.dp),
                )
                Spacer(Modifier.width(6.dp))
                Text("开启新对话", style = MaterialTheme.typography.labelLarge)
            }

            if (groups.isEmpty()) {
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth(),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = if (state.sessions.isEmpty()) "还没有对话" else "没有匹配的对话",
                        style = MaterialTheme.typography.bodyMedium,
                        color = scheme.onSurfaceVariant,
                    )
                }
            } else {
                LazyColumn(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .padding(top = 6.dp),
                    contentPadding = PaddingValues(bottom = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    groups.forEach { group ->
                        item(key = "group:${group.label}") {
                            Text(
                                text = group.label,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(start = 10.dp, top = 14.dp, bottom = 4.dp),
                                style = MaterialTheme.typography.labelSmall,
                                color = scheme.onSurfaceVariant,
                            )
                        }
                        items(group.sessions, key = { it.id }) { session ->
                            SessionRow(
                                session = session,
                                active = session.id == state.activeSessionId,
                                onClick = {
                                    onSelectSession(session.id)
                                    onCloseDrawer()
                                },
                                onMenu = { onSessionMenu(session) },
                            )
                        }
                    }
                }
            }

            HorizontalDivider(color = scheme.outlineVariant)

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 8.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Canvas(Modifier.size(7.dp)) {
                        drawCircle(
                            color = if (baseUrl != null) scheme.primary else scheme.error,
                        )
                    }
                    Spacer(Modifier.width(8.dp))
                    Text(
                        text = serverHost(baseUrl),
                        modifier = Modifier.weight(1f),
                        style = MaterialTheme.typography.labelMedium,
                        color = scheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                ThemeModeSelector(
                    selected = themeMode,
                    onSelect = onThemeModeChange,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    TextButton(onClick = onLogout) {
                        Text("退出登录", style = MaterialTheme.typography.labelMedium)
                    }
                    TextButton(onClick = onSwitchServer) {
                        Text("切换服务器", style = MaterialTheme.typography.labelMedium)
                    }
                }
            }
        }
    }
}

@Composable
private fun SessionRow(
    session: SessionSummary,
    active: Boolean,
    onClick: () -> Unit,
    onMenu: () -> Unit,
) {
    val scheme = MaterialTheme.colorScheme
    val shape = RoundedCornerShape(10.dp)
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = shape,
        color = if (active) scheme.primaryContainer else Color.Transparent,
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .combinedClickable(onClick = onClick, onLongClick = onMenu)
                .padding(start = 10.dp, end = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = session.title.ifBlank { "新对话" },
                modifier = Modifier
                    .weight(1f)
                    .padding(vertical = 10.dp),
                style = MaterialTheme.typography.bodyMedium,
                color = if (active) scheme.primary else scheme.onSurface,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            IconButton(
                onClick = onMenu,
                modifier = Modifier.size(34.dp),
            ) {
                Icon(
                    imageVector = Icons.Filled.MoreVert,
                    contentDescription = "对话操作",
                    modifier = Modifier.size(18.dp),
                    tint = scheme.onSurfaceVariant,
                )
            }
        }
    }
}

private fun serverHost(baseUrl: String?): String {
    if (baseUrl == null) {
        return "未连接服务器"
    }
    return baseUrl
        .removePrefix("https://")
        .removePrefix("http://")
        .trimEnd('/')
}
