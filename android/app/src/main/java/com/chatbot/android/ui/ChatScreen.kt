package com.chatbot.android.ui

import android.net.Uri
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
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.chatbot.android.data.AttachmentHelper
import com.chatbot.android.data.ChatApi
import com.chatbot.android.data.PreparedAttachment
import com.chatbot.android.data.safeFileName
import com.chatbot.android.domain.ChatSessionController
import com.chatbot.android.domain.SessionSummary
import com.chatbot.android.ui.markdown.MarkdownBlock
import com.chatbot.android.ui.theme.ThemeMode
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** 全屏预览中的表格，以及点它里面的引用角标时打开来源列表的回调。 */
private data class TablePreviewRequest(
    val table: MarkdownBlock.Table,
    val onCitationClick: (Int) -> Unit,
)

/** 全屏预览中的一张图：[model] 是服务器上的地址或者本地文件，[name] 显示在顶栏里。 */
private data class ImagePreviewRequest(
    val model: Any,
    val name: String,
)

/**
 * 聊天主界面：侧滑抽屉 + 顶栏 + 消息列表 + 输入栏，以及模型/思考/会话操作弹层。
 *
 * 返回键严格按顺序分层：先关图片或表格的全屏预览，再关任意弹层，再关抽屉，再收键盘，最后交给系统。
 * 弹层（包括消息列表自己弹出的来源列表、长按菜单、编辑提问和 Token 用量）都是独立的窗口，
 * 返回键到不了下面这一层；这里给会话操作弹层留的 `BackHandler` 只是兜底，排位仍然在抽屉和键盘之前。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatScreen(
    controller: ChatSessionController,
    api: ChatApi,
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
    var imagePreview by remember { mutableStateOf<ImagePreviewRequest?>(null) }
    var showAttachmentPicker by remember { mutableStateOf(false) }
    /** 正在下载的文件（产出文件按路径，附件按 `attachmentDownloadKey`）；卡片上据此显示转圈。 */
    var downloading by remember { mutableStateOf<Set<String>>(emptySet()) }
    val context = LocalContext.current

    // 保持同一个实例：消息列表靠它跳过内容没变的块。
    val previewTable = remember {
        { table: MarkdownBlock.Table, onCitationClick: (Int) -> Unit ->
            // 预览盖在整个聊天页上面，先把键盘收起来。
            focusManager.clearFocus()
            keyboard?.hide()
            tablePreview = TablePreviewRequest(table, onCitationClick)
        }
    }

    // 保持同一个实例：消息列表靠它跳过内容没变的块。
    val openImagePreview: (Any, String) -> Unit = remember {
        { model, name ->
            // 预览盖在整个聊天页上面，先把键盘收起来。
            focusManager.clearFocus()
            keyboard?.hide()
            imagePreview = ImagePreviewRequest(model, name)
        }
    }
    fun notify(message: String) {
        scope.launch { snackbarHostState.showSnackbar(message, duration = SnackbarDuration.Short) }
    }

    /** 下载一个文件（本轮产出的文件，或消息里的附件），存下来后用系统应用打开（打不开就弹出分享面板）。 */
    fun openDownloaded(key: String, name: String, load: suspend () -> ByteArray) {
        if (key in downloading) return
        downloading = downloading + key
        scope.launch {
            try {
                val bytes = load()
                val saved = withContext(Dispatchers.IO) { saveDownloadedFile(context, bytes, name) }
                val opened = openSavedFile(context, saved)
                notify(
                    when {
                        !saved.inSystemLibrary -> "已保存到应用目录"
                        opened -> "已保存到「下载」"
                        else -> "已保存到「下载」，没有能直接打开它的应用"
                    },
                )
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                notify("下载失败：${e.message ?: "请稍后重试"}")
            } finally {
                downloading = downloading - key
            }
        }
    }

    fun addAttachment(prepared: PreparedAttachment) {
        controller.addAttachment(
            name = prepared.name,
            mimeType = prepared.mimeType,
            isImage = prepared.isImage,
            // 上传时再从缓存里读，大文件不用一直占着内存。
            bytesProvider = { withContext(Dispatchers.IO) { prepared.file.readBytes() } },
            // 非图片附件也记下暂存文件，从草稿里删掉时好一起清掉。
            localPreviewPath = prepared.file.path,
            size = prepared.size,
        )
    }

    /**
     * 把选中的文件准备好（拷进缓存、压缩图片）并加进草稿开始上传。
     * [cameraPhoto] 是刚拍的照片，导入之后删掉。
     */
    fun importAttachments(uris: List<Uri>, cameraPhoto: File? = null) {
        scope.launch {
            var unreadable = 0
            for (uri in uris) {
                try {
                    addAttachment(AttachmentHelper.prepare(context, uri))
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    unreadable++
                }
            }
            if (cameraPhoto != null) {
                try {
                    addAttachment(
                        AttachmentHelper.prepare(
                            context,
                            Uri.fromFile(cameraPhoto),
                            name = cameraPhoto.name,
                            mimeType = "image/jpeg",
                        ),
                    )
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    unreadable++
                } finally {
                    cameraPhoto.delete()
                }
            }
            if (unreadable > 0) notify(if (unreadable == 1) "有 1 个文件无法读取" else "有 $unreadable 个文件无法读取")
        }
    }

    fun removeAttachment(id: String) {
        state.draftAttachments.firstOrNull { it.id == id }?.let { attachment ->
            scope.launch(Dispatchers.IO) { AttachmentHelper.discard(context, attachment.localPreviewPath) }
        }
        controller.removeAttachment(id)
    }

    val files = remember(api, baseUrl, openImagePreview) {
        MessageFiles(
            baseUrl = baseUrl,
            attachmentUrl = api::fileUrl,
            workspaceFileUrl = api::workspaceFileUrl,
            onOpenImage = openImagePreview,
            onOpenWorkspaceFile = { sessionId, file ->
                openDownloaded(file.path, outputFileName(file)) { api.downloadWorkspaceFile(sessionId, file.path) }
            },
            onOpenAttachmentFile = { file ->
                openDownloaded(attachmentDownloadKey(file.id), safeFileName(file.name)) { api.downloadFile(file.id) }
            },
        )
    }

    // 正文里的链接用的是 LocalUriHandler，换成同一个 Chrome Custom Tabs 打开方式。
    val uriHandler: UriHandler = remember(context) {
        object : UriHandler {
            override fun openUri(uri: String) = openInBrowser(context, uri)
        }
    }

    val anyOverlay = showAttachmentPicker ||
        showModelPicker ||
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
            showAttachmentPicker -> showAttachmentPicker = false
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
                    onAddAttachment = {
                        // 先收键盘，不然弹层会被顶到键盘上面。
                        focusManager.clearFocus()
                        keyboard?.hide()
                        showAttachmentPicker = true
                    },
                    onRetryAttachment = controller::retryAttachment,
                    onRemoveAttachment = ::removeAttachment,
                    onPreviewAttachment = { attachment ->
                        attachment.localPreviewPath?.let { path -> openImagePreview(File(path), attachment.name) }
                    },
                )
            },
        ) { innerPadding ->
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(innerPadding),
            ) {
                if (state.isOffline) {
                    OfflineBanner(
                        onRetry = controller::retrySync,
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                    )
                }
                state.errorBanner?.let { banner ->
                    ErrorBanner(
                        text = banner,
                        onDismiss = controller::clearErrorBanner,
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                    )
                }
                CompositionLocalProvider(LocalUriHandler provides uriHandler) {
                    MessageList(
                        state = state,
                        onCopied = copyAndNotify,
                        modifier = Modifier.weight(1f),
                        onPreviewTable = previewTable,
                        files = files,
                        downloading = downloading,
                        onSelectVersion = controller::selectVersion,
                        onRegenerate = controller::regenerate,
                        onEditQuestion = controller::editQuestion,
                    )
                }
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
    imagePreview?.let { preview ->
        ImageViewerOverlay(
            model = preview.model,
            name = preview.name,
            onDismiss = { imagePreview = null },
        )
    }
    BackHandler(enabled = tablePreview != null || imagePreview != null) {
        imagePreview = null
        tablePreview = null
    }

    // 对系统选择器的登记要一直留在组合里（选完之后弹层已经关了），所以放在最后、不随弹层增删。
    AttachmentPickerHost(
        visible = showAttachmentPicker,
        onDismiss = { showAttachmentPicker = false },
        onPicked = { uris -> importAttachments(uris) },
        onCaptured = { photo -> importAttachments(emptyList(), cameraPhoto = photo) },
        onError = ::notify,
    )
}

/** 离线时的提示条：「当前离线 · 已展示本地缓存」和「重试」，排在顶栏下面，不挡住任何操作。 */
@Composable
private fun OfflineBanner(
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val scheme = MaterialTheme.colorScheme
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(12.dp),
        color = scheme.surfaceContainerHigh,
        border = BorderStroke(1.dp, scheme.outlineVariant),
    ) {
        Row(
            modifier = Modifier.padding(start = 12.dp, end = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = "当前离线 · 已展示本地缓存",
                modifier = Modifier
                    .weight(1f)
                    .padding(vertical = 8.dp),
                style = MaterialTheme.typography.bodySmall,
                color = scheme.onSurfaceVariant,
            )
            TextButton(onClick = onRetry) {
                Text("重试", color = scheme.primary)
            }
        }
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
