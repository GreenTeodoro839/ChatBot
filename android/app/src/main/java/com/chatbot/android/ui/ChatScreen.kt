package com.chatbot.android.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CenterAlignedTopAppBar
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.rememberDrawerState
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.chatbot.android.domain.ChatSessionController
import com.chatbot.android.domain.SessionSummary
import com.chatbot.android.ui.markdown.MarkdownBlock
import com.chatbot.android.ui.theme.ThemeMode
import kotlinx.coroutines.launch

/** 全屏预览中的表格，以及点它里面的引用角标时打开来源列表的回调。 */
private data class TablePreviewRequest(
    val table: MarkdownBlock.Table,
    val onCitationClick: (Int) -> Unit,
)

/**
 * 聊天主界面：侧滑抽屉 + 顶栏 + 消息列表 + 输入栏，以及模型/思考/会话操作弹层。
 *
 * 返回键严格按顺序分层：先关表格全屏预览，再关任意弹层，再关抽屉，再收键盘，最后交给系统。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatScreen(
    controller: ChatSessionController,
    baseUrl: String?,
    themeMode: ThemeMode,
    onThemeModeChange: (ThemeMode) -> Unit,
    onLogout: () -> Unit,
    onSwitchServer: () -> Unit,
) {
    val state by controller.state.collectAsStateWithLifecycle()
    val drawerState = rememberDrawerState(DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    val snackbarHostState = remember { SnackbarHostState() }
    val focusManager = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current

    var inputFocused by remember { mutableStateOf(false) }
    var showModelPicker by remember { mutableStateOf(false) }
    var showReasoningSheet by remember { mutableStateOf(false) }
    var sessionMenuTarget by remember { mutableStateOf<SessionSummary?>(null) }
    var renameTarget by remember { mutableStateOf<SessionSummary?>(null) }
    var deleteTarget by remember { mutableStateOf<SessionSummary?>(null) }
    var tablePreview by remember { mutableStateOf<TablePreviewRequest?>(null) }

    // 保持同一个实例：消息列表靠它跳过内容没变的块。
    val previewTable = remember {
        { table: MarkdownBlock.Table, onCitationClick: (Int) -> Unit ->
            // 预览盖在整个聊天页上面，先把键盘收起来。
            focusManager.clearFocus()
            keyboard?.hide()
            tablePreview = TablePreviewRequest(table, onCitationClick)
        }
    }

    val anyOverlay = showModelPicker ||
        showReasoningSheet ||
        sessionMenuTarget != null ||
        renameTarget != null ||
        deleteTarget != null

    LifecycleEventEffect(Lifecycle.Event.ON_STOP) {
        controller.onAppBackground()
    }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
        controller.onAppForeground()
    }

    BackHandler(enabled = anyOverlay) {
        when {
            renameTarget != null -> renameTarget = null
            deleteTarget != null -> deleteTarget = null
            sessionMenuTarget != null -> sessionMenuTarget = null
            showModelPicker -> showModelPicker = false
            showReasoningSheet -> showReasoningSheet = false
        }
    }
    BackHandler(enabled = !anyOverlay && drawerState.isOpen) {
        scope.launch { drawerState.close() }
    }
    BackHandler(enabled = !anyOverlay && !drawerState.isOpen && inputFocused) {
        focusManager.clearFocus()
        keyboard?.hide()
    }

    val copyAndNotify: (String) -> Unit = { text ->
        scope.launch {
            snackbarHostState.showSnackbar(text, duration = SnackbarDuration.Short)
        }
    }

    ModalNavigationDrawer(
        drawerState = drawerState,
        gesturesEnabled = true,
        drawerContent = {
            ChatDrawer(
                state = state,
                baseUrl = baseUrl,
                themeMode = themeMode,
                onThemeModeChange = onThemeModeChange,
                onSearchChange = controller::setDrawerSearchQuery,
                onNewChat = controller::startNewChat,
                onSelectSession = controller::selectSession,
                onSessionMenu = { session -> sessionMenuTarget = session },
                onCloseDrawer = { scope.launch { drawerState.close() } },
                onLogout = onLogout,
                onSwitchServer = onSwitchServer,
            )
        },
    ) {
        Scaffold(
            containerColor = MaterialTheme.colorScheme.background,
            topBar = {
                CenterAlignedTopAppBar(
                    title = {
                        Text(
                            text = state.activeSessionTitle.ifBlank { "ChatBot" },
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            style = MaterialTheme.typography.titleMedium,
                        )
                    },
                    navigationIcon = {
                        IconButton(onClick = { scope.launch { drawerState.open() } }) {
                            Icon(
                                imageVector = Icons.Filled.Menu,
                                contentDescription = "打开对话列表",
                            )
                        }
                    },
                    actions = {
                        IconButton(onClick = controller::startNewChat) {
                            Icon(
                                imageVector = Icons.Filled.Add,
                                contentDescription = "开启新对话",
                            )
                        }
                    },
                    colors = TopAppBarDefaults.topAppBarColors(
                        containerColor = MaterialTheme.colorScheme.background,
                        titleContentColor = MaterialTheme.colorScheme.onBackground,
                        navigationIconContentColor = MaterialTheme.colorScheme.onSurface,
                        actionIconContentColor = MaterialTheme.colorScheme.onSurface,
                    ),
                )
            },
            snackbarHost = { SnackbarHost(snackbarHostState) },
            bottomBar = {
                ChatInputBar(
                    state = state,
                    onDraftChange = controller::updateDraft,
                    onSend = {
                        // 发出去之后马上收键盘和焦点，让回复占满屏幕。
                        focusManager.clearFocus()
                        keyboard?.hide()
                        controller.send()
                    },
                    onStop = controller::stopGeneration,
                    onModelClick = { showModelPicker = true },
                    onReasoningClick = { showReasoningSheet = true },
                    onSelectReasoning = controller::selectReasoningLevel,
                    onToggleWebSearch = controller::toggleWebSearch,
                    onInputFocusChanged = { inputFocused = it },
                )
            },
        ) { innerPadding ->
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(innerPadding),
            ) {
                state.errorBanner?.let { banner ->
                    ErrorBanner(
                        text = banner,
                        onDismiss = controller::clearErrorBanner,
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                    )
                }
                MessageList(
                    state = state,
                    onCopied = copyAndNotify,
                    modifier = Modifier.weight(1f),
                    onPreviewTable = previewTable,
                )
            }
        }
    }

    if (showModelPicker) {
        ModelPickerSheet(
            models = state.models,
            selected = state.selectedModel,
            onSelect = controller::selectModel,
            onDismiss = { showModelPicker = false },
        )
    }

    if (showReasoningSheet) {
        val info = state.selectedModelInfo
        if (info != null) {
            ReasoningLevelSheet(
                info = info,
                selected = state.reasoningLevel,
                onSelect = controller::selectReasoningLevel,
                onDismiss = { showReasoningSheet = false },
            )
        }
    }

    val menuTarget = sessionMenuTarget
    if (menuTarget != null) {
        ModalBottomSheet(
            onDismissRequest = { sessionMenuTarget = null },
            sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
            containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .padding(bottom = 16.dp),
            ) {
                Text(
                    text = menuTarget.title.ifBlank { "对话" },
                    modifier = Modifier.padding(horizontal = 20.dp, vertical = 10.dp),
                    style = MaterialTheme.typography.titleSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                SessionActionRow(
                    text = "重命名",
                    onClick = {
                        sessionMenuTarget = null
                        renameTarget = menuTarget
                    },
                )
                SessionActionRow(
                    text = "删除对话",
                    danger = true,
                    onClick = {
                        sessionMenuTarget = null
                        deleteTarget = menuTarget
                    },
                )
            }
        }
    }

    val rename = renameTarget
    if (rename != null) {
        var title by remember(rename.id) { mutableStateOf(rename.title) }
        AlertDialog(
            onDismissRequest = { renameTarget = null },
            title = { Text("重命名对话") },
            text = {
                OutlinedTextField(
                    value = title,
                    onValueChange = { title = it },
                    modifier = Modifier.fillMaxWidth(),
                    singleLine = true,
                    label = { Text("标题") },
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        if (title.isNotBlank()) {
                            controller.renameSession(rename.id, title)
                        }
                        renameTarget = null
                    },
                ) {
                    Text("保存")
                }
            },
            dismissButton = {
                TextButton(onClick = { renameTarget = null }) {
                    Text("取消")
                }
            },
        )
    }

    val delete = deleteTarget
    if (delete != null) {
        AlertDialog(
            onDismissRequest = { deleteTarget = null },
            title = { Text("删除对话") },
            text = {
                Text(
                    "删除后无法恢复，确定删除「${delete.title.ifBlank { "这条对话" }}」吗？",
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        controller.deleteSession(delete.id)
                        deleteTarget = null
                    },
                ) {
                    Text("删除", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = {
                TextButton(onClick = { deleteTarget = null }) {
                    Text("取消")
                }
            },
        )
    }

    // 放在最后组合：盖在聊天页上面，返回键也排在分层的第一位。
    tablePreview?.let { preview ->
        TablePreviewOverlay(
            table = preview.table,
            onCitationClick = preview.onCitationClick,
            onDismiss = { tablePreview = null },
        )
    }
    BackHandler(enabled = tablePreview != null) {
        tablePreview = null
    }
}

@Composable
private fun ErrorBanner(
    text: String,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val scheme = MaterialTheme.colorScheme
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(12.dp),
        color = scheme.errorContainer,
        border = BorderStroke(1.dp, scheme.error.copy(alpha = 0.2f)),
    ) {
        Row(
            modifier = Modifier.padding(start = 12.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = text,
                modifier = Modifier
                    .weight(1f)
                    .padding(vertical = 6.dp),
                style = MaterialTheme.typography.bodySmall,
                color = scheme.onErrorContainer,
            )
            IconButton(
                onClick = onDismiss,
                modifier = Modifier.size(32.dp),
            ) {
                Icon(
                    imageVector = Icons.Filled.Close,
                    contentDescription = "关闭提示",
                    modifier = Modifier.size(16.dp),
                    tint = scheme.onErrorContainer,
                )
            }
        }
    }
}

@Composable
private fun SessionActionRow(
    text: String,
    onClick: () -> Unit,
    danger: Boolean = false,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp)
            .clip(RoundedCornerShape(10.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 8.dp, vertical = 15.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.bodyLarge,
            color = if (danger) {
                MaterialTheme.colorScheme.error
            } else {
                MaterialTheme.colorScheme.onSurface
            },
        )
    }
}
