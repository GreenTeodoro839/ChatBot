package com.chatbot.android.domain

import com.chatbot.android.data.ApiException
import com.chatbot.android.data.ChatApi
import com.chatbot.android.data.ClientReminder
import com.chatbot.android.data.ServerConfigStore
import com.chatbot.android.data.SseStreamItem
import com.chatbot.android.data.cache.NoOpSessionCache
import com.chatbot.android.data.cache.SessionCache
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonObject

/**
 * 会话流式生命周期状态机。
 *
 * 只依赖 [ChatApi]、[ServerConfigStore] 与注入的 [CoroutineScope]，不碰 Android SDK；
 * 所有异步结果都带 `sessionEpoch`，切会话后旧流的迟到事件、重连结果与 `getSession`
 * 回调都会被丢弃。规则由 `conformance/fsm-model.ts` 与 5 条不变量约束。
 */
class ChatSessionController(
    private val api: ChatApi,
    private val configStore: ServerConfigStore,
    private val scope: CoroutineScope,
    private val clock: () -> Long = System::currentTimeMillis,
    private val idGenerator: () -> String = { UUID.randomUUID().toString() },
    private val clientSettingsProvider: () -> ClientSettings = { ClientReminder.create() },
    private val throttleMs: Long = 16L,
    private val reconnectDelayMs: Long = 1000L,
    private val maxReconnectAttempts: Int = 5,
    private val cache: SessionCache = NoOpSessionCache,
) {
    private val _state = MutableStateFlow(ChatUiState())
    val state: StateFlow<ChatUiState> = _state.asStateFlow()

    private data class Optimistic(
        val sessionId: String,
        val replyId: String,
        val text: String,
        val previousSessionJson: JsonObject?,
        val previousSessionId: String?,
        val previousTitle: String,
        val restoreDraft: Boolean,
        val previousDraftAttachments: List<DraftAttachment>,
        var pending: Boolean = true,
    )

    private var sessionEpoch: Long = 0
    private var streamJob: Job? = null
    private var currentSessionJson: JsonObject? = null
    private var pendingOptimistic: Optimistic? = null
    private var foreground: Boolean = true

    /** 附件字节只在内存里留到发送或删除为止，重试直接用同一份。 */
    private val attachmentBytes = mutableMapOf<String, suspend () -> ByteArray>()

    /** 最近一次 `getSession` 的错误，用来区分「断网但可看缓存」与真正的加载失败。 */
    private var lastFetchError: Throwable? = null

    private val blockIndexes = mutableMapOf<Int, Int>()
    private var streamingReplyId: String? = null
    private val deltaBuffer = mutableListOf<ChatEvent>()
    private var flushJob: Job? = null
    /** 自动标题的基线：当前会话最近接受的自动标题；手动改名后清掉，后续自动标题不再覆盖。 */
    private var autoTitleSessionId: String? = null
    private var lastAutoTitle: String? = null
    /** 这一轮手动改名过的会话；锁定后连重放和正式标题一起忽略，只有新的用户操作才清。 */
    private val autoTitleLockedSessions = mutableSetOf<String>()

    // -----------------------------------------------------------------------
    // 公共操作
    // -----------------------------------------------------------------------

    /**
     * 拉取模型与会话列表，并用本地偏好和模型可用性校正选中的模型与思考档位。
     *
     * 本地缓存先出：会话摘要在发网络请求之前就展示，之后再静默刷新。
     * 冷启动固定停在「新对话」，不自动打开最近会话。
     * [offlineHint] 为 true 时先标成离线，避免界面闪一下在线态。
     */
    fun initialize(offlineHint: Boolean = false) {
        if (offlineHint) {
            _state.update { it.copy(isOffline = true) }
        }
        scope.launch {
            _state.update { it.copy(sessionsLoading = true) }
            hydrateFromCache()
            val config = configStore.current
            val models = try {
                api.getModels().also { markOnline() }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                markOffline(e)
                null
            }
            val sessions = try {
                api.listSessions()
                    .sortedByDescending { it.updatedAt }
                    .also {
                        markOnline()
                        persistSummaries(it)
                    }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                markOffline(e)
                null
            }
            _state.update { current ->
                val chosen = chooseModel(models, config.selectedModel)
                val info = infoOf(models, chosen)
                current.copy(
                    models = models ?: current.models,
                    sessions = sessions ?: current.sessions,
                    sessionsLoading = false,
                    selectedModel = chosen ?: current.selectedModel,
                    reasoningLevel = reconcileReasoning(
                        config.reasoningLevel ?: current.reasoningLevel,
                        info,
                    ),
                    webSearchEnabled = config.webSearchEnabled &&
                        models?.web?.available == true,
                )
            }
            if (sessions != null) {
                refreshActiveSessionIfNeeded()
            }
        }
    }

    /** 联网恢复后手动补一次同步：模型、会话列表与当前会话。 */
    fun retrySync() {
        scope.launch {
            val models = try {
                api.getModels().also { markOnline() }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                markOffline(e)
                null
            }
            val sessions = try {
                api.listSessions()
                    .sortedByDescending { it.updatedAt }
                    .also {
                        markOnline()
                        persistSummaries(it)
                    }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                markOffline(e)
                null
            }
            _state.update { current ->
                val chosen = models?.let { chooseModel(it, current.selectedModel) }
                current.copy(
                    models = models ?: current.models,
                    sessions = sessions ?: current.sessions,
                    sessionsLoading = false,
                    selectedModel = chosen ?: current.selectedModel,
                    reasoningLevel = reconcileReasoning(
                        current.reasoningLevel,
                        infoOf(models ?: current.models, chosen ?: current.selectedModel),
                    ),
                    webSearchEnabled = current.webSearchEnabled &&
                        (models ?: current.models)?.web?.available == true,
                )
            }
            if (sessions != null) {
                refreshActiveSessionIfNeeded()
            }
        }
    }

    fun refreshSessions() {
        scope.launch {
            _state.update { it.copy(sessionsLoading = true) }
            loadSessions()
        }
    }

    fun updateDraft(text: String) {
        _state.update { it.copy(draftText = text) }
    }

    fun selectModel(modelRef: ModelRef) {
        _state.update {
            it.copy(
                selectedModel = modelRef,
                reasoningLevel = reconcileReasoning(it.reasoningLevel, infoOf(it.models, modelRef)),
            )
        }
        scope.launch { runCatching { configStore.setSelectedModel(modelRef) } }
    }

    fun selectReasoningLevel(level: ReasoningLevel) {
        val info = _state.value.selectedModelInfo
        if (info != null) {
            if (info.levels.isEmpty()) {
                _state.update { it.copy(reasoningLevel = ReasoningLevel.OFF) }
                return
            }
            if (level == ReasoningLevel.OFF && !info.canDisable) {
                return
            }
            if (level != ReasoningLevel.OFF && level !in info.levels) {
                return
            }
        }
        _state.update { it.copy(reasoningLevel = level) }
        scope.launch { runCatching { configStore.setReasoningLevel(level) } }
    }

    fun toggleWebSearch() {
        if (_state.value.models?.web?.available != true) {
            _state.update { it.copy(webSearchEnabled = false) }
            return
        }
        val next = !_state.value.webSearchEnabled
        _state.update { it.copy(webSearchEnabled = next) }
        scope.launch { runCatching { configStore.setWebSearchEnabled(next) } }
    }

    fun setDrawerSearchQuery(query: String) {
        _state.update { it.copy(drawerSearchQuery = query) }
    }

    fun clearErrorBanner() {
        _state.update { it.copy(errorBanner = null) }
    }

    /** 乐观写入后立刻开流。失败时按是否收到 `start` 决定回滚还是重连。 */
    fun send() {
        val snapshot = _state.value
        if (!foreground || !snapshot.canSend) {
            return
        }
        val model = snapshot.selectedModel ?: return
        val text = snapshot.draftText
        val attachments = snapshot.draftAttachments
        if (text.isBlank() && attachments.isEmpty()) {
            return
        }
        val files = attachments.map { attachment ->
            FileAttachment(
                id = attachment.id,
                name = attachment.name,
                size = attachment.size,
                isImage = attachment.isImage,
                mimeType = attachment.mimeType,
            )
        }

        cancelStream()
        val sessionId = snapshot.activeSessionId ?: idGenerator()
        // 新的用户操作开始，上一轮的手动改名锁定不再适用。
        autoTitleLockedSessions.remove(sessionId)
        val userMsgId = idGenerator()
        val replyId = idGenerator()
        val now = clock()
        val previousSessionJson = currentSessionJson
        val previousSessionId = snapshot.activeSessionId
        val previousTitle = snapshot.activeSessionTitle

        val user = UserMessage(
            id = userMsgId,
            content = text,
            files = files,
            createdAt = now,
        )
        val assistant = AssistantMessage(
            id = replyId,
            createdAt = now,
            model = model,
            thinking = snapshot.reasoningLevel != ReasoningLevel.OFF,
            search = snapshot.webSearchEnabled,
            status = ReplyStatus.PENDING,
            blocks = emptyList(),
            replay = null,
        )
        val base = currentSessionJson ?: newSessionJson(
            id = sessionId,
            title = snapshot.activeSessionTitle,
            now = now,
        )
        val updated = SessionTree.appendBranch(
            original = base,
            parentId = lastVisibleId(base),
            messages = listOf(encodeMessage(user), encodeMessage(assistant)),
        )
        currentSessionJson = updated
        val optimistic = Optimistic(
            sessionId = sessionId,
            replyId = replyId,
            text = text,
            previousSessionJson = previousSessionJson,
            previousSessionId = previousSessionId,
            previousTitle = previousTitle,
            restoreDraft = true,
            previousDraftAttachments = attachments,
        )
        pendingOptimistic = optimistic
        streamingReplyId = replyId
        blockIndexes.clear()
        deltaBuffer.clear()
        attachments.forEach { attachmentBytes.remove(it.id) }

        sessionEpoch += 1
        val epoch = sessionEpoch
        _state.update {
            it.copy(
                activeSessionId = sessionId,
                activeSessionTitle = snapshot.activeSessionTitle,
                messages = visibleMessagesOf(updated),
                messageVersions = computeMessageVersions(updated, it.messageVersions),
                draftText = "",
                draftAttachments = emptyList(),
                streamState = StreamState.Sending,
                activeTurnId = null,
                activeReplyId = replyId,
                errorBanner = null,
            )
        }

        val command = ChatCommand.Send(
            model = model,
            reasoning = snapshot.reasoningLevel,
            tools = ToolSettings(web = snapshot.webSearchEnabled),
            client = clientSettingsProvider(),
            sessionId = sessionId,
            replyId = replyId,
            question = user,
        )
        launchTurn(command, sessionId, replyId, epoch, optimistic)
    }

    /**
     * 重新生成当前路径上的回答：在原问题下新增一个助手版本，不覆盖旧回答与后续对话。
     * [messageId] 为 null 时取当前路径最后一条消息（必须是助手回复）。
     * 返回 false 表示什么也没做：正在生成、没有可用的模型，或 [messageId] 不是当前路径上的回复。
     */
    fun regenerate(messageId: String? = null): Boolean {
        val snapshot = _state.value
        if (!foreground || snapshot.isBusy) {
            return false
        }
        if (snapshot.selectedModelInfo?.available != true) {
            return false
        }
        val model = snapshot.selectedModel ?: return false
        val sessionId = snapshot.activeSessionId ?: return false
        val json = currentSessionJson ?: return false
        val path = SessionTree.getVisibleMessages(json)
        val index = if (messageId == null) {
            path.lastIndex
        } else {
            path.indexOfFirst { it.string("id") == messageId }
        }
        if (index <= 0) {
            return false
        }
        val question = path[index - 1]
        if (question.string("role") != "user" || path[index].string("role") != "assistant") {
            return false
        }
        val parentId = question.string("id") ?: return false
        val replyId = idGenerator()
        val now = clock()
        val assistant = newPendingReply(
            id = replyId,
            model = model,
            snapshot = snapshot,
            now = now,
        )
        val updated = SessionTree.appendBranch(
            original = json,
            parentId = parentId,
            messages = listOf(encodeMessage(assistant)),
        )
        launchBranchTurn(
            snapshot = snapshot,
            sessionId = sessionId,
            replyId = replyId,
            updated = updated,
            command = {
                ChatCommand.Regenerate(
                    model = model,
                    reasoning = snapshot.reasoningLevel,
                    tools = ToolSettings(web = snapshot.webSearchEnabled),
                    client = it,
                    sessionId = sessionId,
                    replyId = replyId,
                    messageId = messageId,
                )
            },
        )
        return true
    }

    /**
     * 编辑提问：在原问题的父节点下新增「新提问 + 待生成回答」版本，沿用原附件。
     * 旧提问及其全部回答仍保留，可随时切回。
     * 返回 false 表示什么也没做：正在生成、没有可用的模型、内容为空，或 [messageId] 不是当前路径上的提问。
     */
    fun editQuestion(messageId: String, newContent: String): Boolean {
        val snapshot = _state.value
        val content = newContent.trim()
        if (!foreground || snapshot.isBusy || content.isEmpty()) {
            return false
        }
        if (snapshot.selectedModelInfo?.available != true) {
            return false
        }
        val model = snapshot.selectedModel ?: return false
        val sessionId = snapshot.activeSessionId ?: return false
        val json = currentSessionJson ?: return false
        val path = SessionTree.getVisibleMessages(json)
        val index = path.indexOfFirst { it.string("id") == messageId }
        if (index < 0) {
            return false
        }
        val originalJson = path[index]
        if (originalJson.string("role") != "user") {
            return false
        }
        val original = snapshot.messages.firstOrNull { it.id == messageId } as? UserMessage
        val replyId = idGenerator()
        val now = clock()
        val question = UserMessage(
            id = idGenerator(),
            content = content,
            files = original?.files.orEmpty(),
            createdAt = now,
        )
        val assistant = newPendingReply(
            id = replyId,
            model = model,
            snapshot = snapshot,
            now = now,
        )
        val parentId = path.getOrNull(index - 1)?.string("id")
        val updated = SessionTree.appendBranch(
            original = json,
            parentId = parentId,
            messages = listOf(encodeMessage(question), encodeMessage(assistant)),
        )
        launchBranchTurn(
            snapshot = snapshot,
            sessionId = sessionId,
            replyId = replyId,
            updated = updated,
            command = {
                ChatCommand.Edit(
                    model = model,
                    reasoning = snapshot.reasoningLevel,
                    tools = ToolSettings(web = snapshot.webSearchEnabled),
                    client = it,
                    sessionId = sessionId,
                    replyId = replyId,
                    messageId = messageId,
                    question = question,
                )
            },
        )
        return true
    }

    /**
     * 切换当前路径上某条消息的兄弟版本；先本地生效，再用服务端返回的会话校正。
     * 返回 false 表示什么也没做：正在生成，或 [messageId] 不是当前路径上某一版的兄弟版本。
     */
    fun selectVersion(messageId: String): Boolean {
        val snapshot = _state.value
        if (snapshot.isBusy) {
            return false
        }
        val sessionId = snapshot.activeSessionId ?: return false
        val json = currentSessionJson ?: return false
        val epoch = sessionEpoch
        val updated = SessionTree.selectVersion(json, messageId)
        if (updated === json) {
            return false
        }
        currentSessionJson = updated
        _state.update {
            it.copy(
                messages = visibleMessagesOf(updated),
                messageVersions = computeMessageVersions(updated, it.messageVersions),
                errorBanner = null,
            )
        }
        scope.launch {
            val server = try {
                api.selectVersion(sessionId, messageId).also { markOnline() }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                markOffline(e)
                if (currentSessionJson === updated) {
                    currentSessionJson = json
                    _state.update {
                        it.copy(
                            messages = visibleMessagesOf(json),
                            messageVersions = computeMessageVersions(json, it.messageVersions),
                            errorBanner = friendly(e),
                        )
                    }
                }
                return@launch
            }
            if (!isCurrent(sessionId, epoch)) {
                return@launch
            }
            applySession(server)
            persistSnapshot(sessionId, server)
        }
        return true
    }

    /** 加一个草稿附件并立即上传；失败时保留字节以便重试。 */
    fun addAttachment(
        name: String,
        mimeType: String,
        isImage: Boolean,
        bytesProvider: suspend () -> ByteArray,
        localPreviewPath: String? = null,
        size: Long = 0L,
    ) {
        val id = idGenerator()
        attachmentBytes[id] = bytesProvider
        _state.update { current ->
            current.copy(
                draftAttachments = current.draftAttachments + DraftAttachment(
                    id = id,
                    name = name,
                    size = size,
                    isImage = isImage,
                    mimeType = mimeType,
                    localPreviewPath = localPreviewPath,
                    uploadState = AttachmentUploadState.Uploading,
                ),
            )
        }
        uploadAttachment(id)
    }

    /** 重新上传一个失败且可重试的附件。 */
    fun retryAttachment(id: String) {
        val attachment = _state.value.draftAttachments.firstOrNull { it.id == id } ?: return
        if (attachment.uploadState !is AttachmentUploadState.Failed ||
            !attachment.uploadState.retryable
        ) {
            return
        }
        if (!attachmentBytes.containsKey(id)) {
            return
        }
        _state.update { current ->
            current.copy(
                draftAttachments = current.draftAttachments.map {
                    if (it.id == id) it.copy(uploadState = AttachmentUploadState.Uploading) else it
                },
            )
        }
        uploadAttachment(id)
    }

    fun removeAttachment(id: String) {
        attachmentBytes.remove(id)
        _state.update { current ->
            current.copy(draftAttachments = current.draftAttachments.filterNot { it.id == id })
        }
    }

    private fun uploadAttachment(id: String) {
        scope.launch {
            val attachment = _state.value.draftAttachments.firstOrNull { it.id == id } ?: return@launch
            val provider = attachmentBytes[id] ?: return@launch
            val bytes = try {
                provider()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                markAttachmentFailed(id, "读取文件失败", retryable = true)
                return@launch
            }
            try {
                api.uploadFile(id, attachment.name, bytes, attachment.mimeType)
                markOnline()
                _state.update { current ->
                    current.copy(
                        draftAttachments = current.draftAttachments.map {
                            if (it.id == id) {
                                it.copy(
                                    size = if (it.size > 0) it.size else bytes.size.toLong(),
                                    uploadState = AttachmentUploadState.Done,
                                )
                            } else {
                                it
                            }
                        },
                    )
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                markOffline(e)
                markAttachmentFailed(id, uploadFailureMessage(e), isRetryableUpload(e))
            }
        }
    }

    private fun markAttachmentFailed(id: String, message: String, retryable: Boolean) {
        _state.update { current ->
            current.copy(
                draftAttachments = current.draftAttachments.map {
                    if (it.id == id) {
                        it.copy(
                            uploadState = AttachmentUploadState.Failed(
                                message = message,
                                retryable = retryable,
                            ),
                        )
                    } else {
                        it
                    }
                },
            )
        }
    }

    private fun launchTurn(
        command: ChatCommand,
        sessionId: String,
        replyId: String,
        epoch: Long,
        optimistic: Optimistic,
    ) {
        launchStreamJob {
            when (val result = consume(api.streamChat(command), sessionId, replyId, epoch, resetReply = false)) {
                StreamResult.Terminal -> convergeAfterTerminal(sessionId, epoch)
                is StreamResult.Empty -> afterUnavailable(sessionId, replyId, epoch, optimistic, false)
                is StreamResult.Http -> handleSendHttp(sessionId, replyId, epoch, optimistic, result.code)
                is StreamResult.Dropped -> streamAttachUntilSettled(
                    sessionId = sessionId,
                    replyId = replyId,
                    epoch = epoch,
                    optimistic = optimistic,
                    confirmed = result.sawStart,
                    delayFirst = true,
                )
                StreamResult.Cancelled -> Unit
            }
        }
    }

    /** 重新生成与编辑提问共用的乐观分支切换 + 开流。 */
    private fun launchBranchTurn(
        snapshot: ChatUiState,
        sessionId: String,
        replyId: String,
        updated: JsonObject,
        command: (ClientSettings) -> ChatCommand,
    ) {
        cancelStream()
        // 新的重新生成/编辑也是新的用户操作，清掉上一轮的手动改名锁定。
        autoTitleLockedSessions.remove(sessionId)
        val optimistic = Optimistic(
            sessionId = sessionId,
            replyId = replyId,
            text = snapshot.draftText,
            previousSessionJson = currentSessionJson,
            previousSessionId = snapshot.activeSessionId,
            previousTitle = snapshot.activeSessionTitle,
            restoreDraft = false,
            previousDraftAttachments = snapshot.draftAttachments,
        )
        currentSessionJson = updated
        pendingOptimistic = optimistic
        streamingReplyId = replyId
        blockIndexes.clear()
        deltaBuffer.clear()

        sessionEpoch += 1
        val epoch = sessionEpoch
        _state.update {
            it.copy(
                activeSessionId = sessionId,
                activeSessionTitle = snapshot.activeSessionTitle,
                messages = visibleMessagesOf(updated),
                messageVersions = computeMessageVersions(updated, it.messageVersions),
                streamState = StreamState.Sending,
                activeTurnId = null,
                activeReplyId = replyId,
                errorBanner = null,
            )
        }
        launchTurn(command(clientSettingsProvider()), sessionId, replyId, epoch, optimistic)
    }

    private fun newPendingReply(
        id: String,
        model: ModelRef,
        snapshot: ChatUiState,
        now: Long,
    ): AssistantMessage = AssistantMessage(
        id = id,
        createdAt = now,
        model = model,
        thinking = snapshot.reasoningLevel != ReasoningLevel.OFF,
        search = snapshot.webSearchEnabled,
        status = ReplyStatus.PENDING,
        blocks = emptyList(),
        replay = null,
    )

    fun stopGeneration() {
        val snapshot = _state.value
        val sessionId = snapshot.activeSessionId ?: return
        val replyId = snapshot.activeReplyId ?: streamingReplyId
        val turnId = snapshot.activeTurnId
        scope.launch {
            val stopped = if (turnId != null) {
                try {
                    api.stopTurn(turnId)
                    true
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    false
                }
            } else {
                false
            }
            cancelStream()
            val reply = replyId?.let(::findAssistant)
            if (reply != null) {
                setReplyInSession(
                    ReplyReducer.settleReply(reply, ReplyStatus.STOPPED, clock()),
                )
            }
            pendingOptimistic?.pending = false
            _state.update {
                it.copy(
                    streamState = StreamState.Idle,
                    activeTurnId = null,
                    activeReplyId = null,
                    errorBanner = if (stopped) it.errorBanner else "停止请求失败，已在本地停止",
                )
            }
            val epoch = ++sessionEpoch
            if (stopped) {
                fetchAndApply(sessionId, epoch)
            }
            loadSessions()
        }
    }

    /** 开一个新对话：取消当前流，但不影响后端已经在跑的那一轮。 */
    fun startNewChat() {
        sessionEpoch += 1
        cancelStream()
        pendingOptimistic = null
        currentSessionJson = null
        _state.update {
            it.copy(
                activeSessionId = null,
                activeSessionTitle = "",
                messages = emptyList(),
                messageVersions = emptyMap(),
                streamState = StreamState.Idle,
                activeTurnId = null,
                activeReplyId = null,
                errorBanner = null,
            )
        }
    }

    /**
     * 切会话：先读本地快照立即出内容，再后台拉服务端会话。
     * 断网时保留缓存内容，只把 [ChatUiState.isOffline] 标起来。
     */
    fun selectSession(sessionId: String) {
        sessionEpoch += 1
        val epoch = sessionEpoch
        cancelStream()
        pendingOptimistic?.pending = false
        pendingOptimistic = null
        currentSessionJson = null
        lastFetchError = null
        val title = _state.value.sessions.firstOrNull { it.id == sessionId }?.title.orEmpty()
        _state.update {
            it.copy(
                activeSessionId = sessionId,
                activeSessionTitle = title,
                messages = emptyList(),
                messageVersions = emptyMap(),
                streamState = StreamState.Reconnecting,
                activeTurnId = null,
                activeReplyId = null,
                errorBanner = null,
            )
        }
        launchStreamJob {
            val cached = readSnapshot(sessionId)
            if (cached != null && isCurrent(sessionId, epoch)) {
                currentSessionJson = cached
                _state.update { current ->
                    current.copy(
                        messages = visibleMessagesOf(cached),
                        messageVersions = computeMessageVersions(cached, current.messageVersions),
                        streamState = StreamState.Idle,
                    )
                }
                persistSnapshot(sessionId, cached)
            }
            val json = fetchAndApply(sessionId, epoch)
            if (json == null) {
                if (isCurrent(sessionId, epoch)) {
                    val offline = lastFetchError is ApiException.Network
                    _state.update {
                        it.copy(
                            streamState = StreamState.Idle,
                            isOffline = it.isOffline || offline,
                            errorBanner = if (cached != null && offline) null else "无法加载会话",
                        )
                    }
                }
                return@launchStreamJob
            }
            val active = lastStreamingReplyId(json)
            if (active != null && foreground) {
                streamAttachUntilSettled(
                    sessionId = sessionId,
                    replyId = active,
                    epoch = epoch,
                    optimistic = null,
                    confirmed = true,
                    delayFirst = false,
                )
            } else {
                _state.update {
                    it.copy(streamState = StreamState.Idle, activeReplyId = null)
                }
            }
            loadSessions()
        }
    }

    fun renameSession(sessionId: String, newTitle: String) {
        val title = newTitle.trim()
        if (title.isEmpty()) {
            return
        }
        // 手动改名显式锁定这一轮：之后连改回临时标题、重连重放的自动标题都不接受。
        autoTitleLockedSessions.add(sessionId)
        scope.launch {
            try {
                api.renameSession(sessionId, title)
                markOnline()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                markOffline(e)
                _state.update { it.copy(errorBanner = friendly(e)) }
                return@launch
            }
            _state.update { current ->
                current.copy(
                    sessions = current.sessions.map {
                        if (it.id == sessionId) it.copy(title = title) else it
                    },
                    activeSessionTitle = if (current.activeSessionId == sessionId) {
                        title
                    } else {
                        current.activeSessionTitle
                    },
                )
            }
            val summary = _state.value.sessions.firstOrNull { it.id == sessionId }
            if (summary != null) {
                persistSummary(summary)
            }
            if (_state.value.activeSessionId == sessionId) {
                // 手动改名优先：之后的自动标题（临时标题换成正式标题）不再覆盖它。
                autoTitleSessionId = sessionId
                lastAutoTitle = null
                currentSessionJson = currentSessionJson?.let { json ->
                    JsonObject(json + ("title" to JsonPrimitive(title)))
                }
                currentSessionJson?.let { persistSnapshot(sessionId, it) }
            }
        }
    }

    fun deleteSession(sessionId: String) {
        scope.launch {
            try {
                api.deleteSession(sessionId)
                markOnline()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                markOffline(e)
                _state.update { it.copy(errorBanner = friendly(e)) }
                return@launch
            }
            forgetSummary(sessionId)
            autoTitleLockedSessions.remove(sessionId)
            _state.update { current ->
                current.copy(sessions = current.sessions.filterNot { it.id == sessionId })
            }
            if (_state.value.activeSessionId == sessionId) {
                sessionEpoch += 1
                cancelStream()
                pendingOptimistic = null
                currentSessionJson = null
                _state.update {
                    it.copy(
                        activeSessionId = null,
                        activeSessionTitle = "",
                        messages = emptyList(),
                        messageVersions = emptyMap(),
                        streamState = StreamState.Idle,
                        activeTurnId = null,
                        activeReplyId = null,
                        draftText = "",
                    )
                }
            }
        }
    }

    /** 切后台时停掉 SSE；回到前台再重新核对会话并接上进行中的一轮。 */
    fun onAppBackground() {
        foreground = false
        if (_state.value.streamState == StreamState.Sending ||
            _state.value.streamState == StreamState.Streaming
        ) {
            sessionEpoch += 1
            // 退到后台前把缓冲的增量和内存里的回复写回会话 JSON，这是结构性边界。
            flushDeltasNow()
            syncStreamingReplyJson()
            cancelStream()
            _state.update { it.copy(streamState = StreamState.Reconnecting) }
        }
    }

    fun onAppForeground() {
        foreground = true
        val snapshot = _state.value
        if (snapshot.streamState == StreamState.Sending ||
            snapshot.streamState == StreamState.Streaming
        ) {
            return
        }
        val sessionId = snapshot.activeSessionId ?: run {
            if (snapshot.streamState == StreamState.Reconnecting) {
                _state.update { it.copy(streamState = StreamState.Idle) }
            }
            return
        }
        if (snapshot.streamState == StreamState.Idle) {
            sessionEpoch += 1
            val epoch = sessionEpoch
            launchStreamJob {
                val json = fetchAndApply(sessionId, epoch)
                val active = json?.let(::lastStreamingReplyId)
                if (active != null && foreground) {
                    _state.update { it.copy(streamState = StreamState.Reconnecting) }
                    streamAttachUntilSettled(
                        sessionId = sessionId,
                        replyId = active,
                        epoch = epoch,
                        optimistic = null,
                        confirmed = true,
                        delayFirst = false,
                    )
                    return@launchStreamJob
                }
                if (isCurrent(sessionId, epoch)) {
                    _state.update { it.copy(streamState = StreamState.Idle) }
                }
                loadSessions()
            }
            return
        }

        sessionEpoch += 1
        val epoch = sessionEpoch
        launchStreamJob {
            val json = fetchAndApply(sessionId, epoch)
            if (json == null || !isCurrent(sessionId, epoch)) {
                _state.update { it.copy(streamState = StreamState.Idle) }
                return@launchStreamJob
            }
            val active = lastStreamingReplyId(json) ?: snapshot.activeReplyId
            streamAttachUntilSettled(
                sessionId = sessionId,
                replyId = active,
                epoch = epoch,
                optimistic = pendingOptimistic,
                confirmed = pendingOptimistic?.pending != true,
                delayFirst = false,
            )
        }
    }

    /** 退出登录或令牌失效时清空全部状态并取消流。 */
    fun reset() {
        sessionEpoch += 1
        cancelStream()
        pendingOptimistic = null
        currentSessionJson = null
        foreground = true
        attachmentBytes.clear()
        lastFetchError = null
        autoTitleLockedSessions.clear()
        autoTitleSessionId = null
        lastAutoTitle = null
        _state.value = ChatUiState()
    }

    // -----------------------------------------------------------------------
    // 开流与重连
    // -----------------------------------------------------------------------

    private fun launchStreamJob(block: suspend () -> Unit) {
        streamJob?.cancel()
        val job = scope.launch {
            try {
                block()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update {
                    it.copy(
                        streamState = StreamState.Idle,
                        errorBanner = friendly(e),
                    )
                }
            }
        }
        streamJob = job
        job.invokeOnCompletion {
            if (streamJob === job) {
                streamJob = null
            }
        }
    }

    private fun cancelStream() {
        streamJob?.cancel()
        streamJob = null
        flushJob?.cancel()
        flushJob = null
        deltaBuffer.clear()
        blockIndexes.clear()
        streamingReplyId = null
    }

    /**
     * 接到 `/stream` 后持续消费，直到终止事件；网络中断或流没有终止就关闭时按
     * [maxReconnectAttempts] 重试。如果接上后一条事件都没有（服务端没有进行中的
     * 一轮），立即重读会话，不再重试。
     */
    private suspend fun streamAttachUntilSettled(
        sessionId: String,
        replyId: String?,
        epoch: Long,
        optimistic: Optimistic?,
        confirmed: Boolean,
        delayFirst: Boolean,
    ) {
        var attempts = 0
        var started = confirmed
        var shouldDelay = delayFirst
        while (true) {
            if (!isCurrent(sessionId, epoch)) {
                return
            }
            _state.update {
                it.copy(
                    streamState = StreamState.Reconnecting,
                    activeReplyId = replyId ?: it.activeReplyId,
                )
            }
            if (shouldDelay) {
                delay(reconnectDelayMs)
                shouldDelay = false
                if (!isCurrent(sessionId, epoch)) {
                    return
                }
            }
            val result = consume(
                flow = api.attachSessionStream(sessionId),
                sessionId = sessionId,
                replyId = replyId,
                epoch = epoch,
                resetReply = true,
            )
            when (result) {
                StreamResult.Terminal -> {
                    convergeAfterTerminal(sessionId, epoch)
                    return
                }
                is StreamResult.Empty -> {
                    afterUnavailable(sessionId, replyId, epoch, optimistic, started)
                    return
                }
                is StreamResult.Http -> {
                    when (result.code) {
                        HTTP_NOT_FOUND -> {
                            afterUnavailable(sessionId, replyId, epoch, optimistic, started)
                            return
                        }
                        HTTP_UNAUTHORIZED, HTTP_BAD_REQUEST -> {
                            finishWithoutStream(optimistic, started, friendlyHttp(result.code))
                            return
                        }
                        else -> Unit
                    }
                }
                is StreamResult.Dropped -> started = started || result.sawStart
                StreamResult.Cancelled -> return
            }
            attempts += 1
            if (attempts >= maxReconnectAttempts) {
                afterExhausted(sessionId, replyId, epoch, optimistic, started)
                return
            }
            shouldDelay = true
        }
    }

    private suspend fun afterUnavailable(
        sessionId: String,
        replyId: String?,
        epoch: Long,
        optimistic: Optimistic?,
        confirmed: Boolean,
    ) {
        val json = fetchAndApply(sessionId, epoch)
        val targetId = optimistic?.replyId ?: replyId
        val hasReply = json != null && containsReply(json, targetId)
        if (optimistic != null && optimistic.pending && !confirmed && !hasReply) {
            rollbackOptimistic(optimistic, "未能完成发送，已恢复输入")
        } else {
            pendingOptimistic?.pending = false
            _state.update {
                it.copy(
                    streamState = StreamState.Idle,
                    activeTurnId = null,
                    activeReplyId = null,
                )
            }
        }
        loadSessions()
    }

    private suspend fun afterExhausted(
        sessionId: String,
        replyId: String?,
        epoch: Long,
        optimistic: Optimistic?,
        confirmed: Boolean,
    ) {
        val json = fetchAndApply(sessionId, epoch)
        val targetId = optimistic?.replyId ?: replyId
        val hasReply = json != null && containsReply(json, targetId)
        if (optimistic != null && optimistic.pending && !confirmed && !hasReply) {
            rollbackOptimistic(optimistic, "网络中断，消息未发送")
        } else {
            pendingOptimistic?.pending = false
            _state.update {
                it.copy(
                    streamState = StreamState.Idle,
                    activeTurnId = null,
                    activeReplyId = null,
                    errorBanner = "网络中断，请稍后重试",
                )
            }
        }
        loadSessions()
    }

    private suspend fun handleSendHttp(
        sessionId: String,
        replyId: String,
        epoch: Long,
        optimistic: Optimistic,
        statusCode: Int,
    ) {
        when (statusCode) {
            HTTP_CONFLICT -> {
                rollbackOptimistic(optimistic, "这个会话正在生成，已恢复输入")
                val json = fetchAndApply(sessionId, epoch)
                val active = json?.let(::lastStreamingReplyId)
                if (active != null && foreground) {
                    streamAttachUntilSettled(
                        sessionId = sessionId,
                        replyId = active,
                        epoch = epoch,
                        optimistic = null,
                        confirmed = true,
                        delayFirst = false,
                    )
                } else {
                    _state.update { it.copy(streamState = StreamState.Idle) }
                    loadSessions()
                }
            }

            HTTP_UNAUTHORIZED, HTTP_BAD_REQUEST, HTTP_NOT_FOUND -> {
                rollbackOptimistic(optimistic, friendlyHttp(statusCode))
            }

            else -> rollbackOptimistic(optimistic, friendlyHttp(statusCode))
        }
    }

    private suspend fun convergeAfterTerminal(sessionId: String, epoch: Long) {
        if (!isCurrent(sessionId, epoch)) {
            return
        }
        val json = fetchAndApply(sessionId, epoch)
        val active = json?.let(::lastStreamingReplyId)
        if (json != null && active != null && foreground) {
            _state.update { it.copy(streamState = StreamState.Reconnecting) }
            streamAttachUntilSettled(
                sessionId = sessionId,
                replyId = active,
                epoch = epoch,
                optimistic = null,
                confirmed = true,
                delayFirst = false,
            )
            return
        }
        _state.update {
            it.copy(
                streamState = StreamState.Idle,
                activeTurnId = null,
                activeReplyId = null,
            )
        }
        loadSessions()
    }

    // -----------------------------------------------------------------------
    // SSE 消费
    // -----------------------------------------------------------------------

    private sealed interface StreamResult {
        data object Terminal : StreamResult
        data object Cancelled : StreamResult
        data class Empty(val sawStart: Boolean) : StreamResult
        data class Http(val code: Int) : StreamResult
        data class Dropped(val sawStart: Boolean) : StreamResult
    }

    private class TerminalReached : Exception()
    private class HttpStatus(val code: Int) : Exception()
    private class NetworkDrop : Exception()
    private class StaleStream : Exception()

    private suspend fun consume(
        flow: Flow<SseStreamItem>,
        sessionId: String,
        replyId: String?,
        epoch: Long,
        resetReply: Boolean,
    ): StreamResult {
        if (!isCurrent(sessionId, epoch)) {
            return StreamResult.Cancelled
        }
        val targetId = replyId ?: streamingReplyId ?: lastStreamingReplyId(currentSessionJson)
        if (targetId != null) {
            streamingReplyId = targetId
        }
        if (resetReply && targetId != null) {
            resetReplyForReplay(targetId)
        }
        var eventCount = 0
        var sawStart = false
        try {
            flow.collect { item ->
                if (!isCurrent(sessionId, epoch)) {
                    throw StaleStream()
                }
                when (item) {
                    is SseStreamItem.Event -> {
                        eventCount += 1
                        when (val event = item.event) {
                            is ChatEvent.Start -> {
                                sawStart = true
                                flushDeltasNow()
                                applyEvents(listOf(event))
                                pendingOptimistic?.pending = false
                                _state.update {
                                    it.copy(
                                        streamState = StreamState.Streaming,
                                        activeTurnId = event.turnId,
                                        activeReplyId = targetId ?: it.activeReplyId,
                                        errorBanner = null,
                                    )
                                }
                            }

                            is ChatEvent.ThinkingDelta, is ChatEvent.TextDelta -> bufferDelta(event)

                            is ChatEvent.Done -> {
                                flushDeltasNow()
                                applyEvents(listOf(event))
                                settleTerminal(ReplyStatus.DONE, null)
                                throw TerminalReached()
                            }

                            is ChatEvent.Error -> {
                                flushDeltasNow()
                                applyEvents(listOf(event))
                                settleTerminal(
                                    ReplyStatus.ERROR,
                                    ReplyError(
                                        kind = toReplyErrorKind(event.kind),
                                        message = event.message,
                                    ),
                                )
                                throw TerminalReached()
                            }

                            is ChatEvent.Title -> {
                                flushDeltasNow()
                                onTitle(event.title)
                            }

                            else -> {
                                flushDeltasNow()
                                applyEvents(listOf(event))
                            }
                        }
                    }

                    SseStreamItem.Closed -> Unit
                    is SseStreamItem.HttpError -> throw HttpStatus(item.statusCode)
                    is SseStreamItem.Failure -> throw NetworkDrop()
                }
            }
        } catch (e: TerminalReached) {
            return StreamResult.Terminal
        } catch (e: HttpStatus) {
            flushDeltasNow()
            return StreamResult.Http(e.code)
        } catch (e: NetworkDrop) {
            flushDeltasNow()
            return StreamResult.Dropped(sawStart)
        } catch (e: StaleStream) {
            return StreamResult.Cancelled
        }

        flushDeltasNow()
        if (eventCount == 0) {
            return StreamResult.Empty(sawStart)
        }
        return StreamResult.Dropped(sawStart)
    }

    private fun bufferDelta(event: ChatEvent) {
        deltaBuffer += event
        if (flushJob?.isActive != true) {
            flushJob = scope.launch {
                delay(throttleMs)
                flushDeltasNow()
            }
        }
    }

    private fun flushDeltasNow() {
        val job = flushJob
        flushJob = null
        job?.cancel()
        if (deltaBuffer.isEmpty()) {
            return
        }
        val events = deltaBuffer.toList()
        deltaBuffer.clear()
        applyEvents(events)
    }

    private fun applyEvents(events: List<ChatEvent>) {
        if (events.isEmpty()) {
            return
        }
        val replyId = streamingReplyId ?: _state.value.activeReplyId ?: return
        var reply = findAssistant(replyId) ?: return
        for (event in events) {
            reply = ReplyReducer.applyEvent(reply, event, clock(), blockIndexes)
        }
        // 流式增量走内存快路径：不重编码整份会话 JSON，也不在每帧重新解析全部消息。
        updateStreamingReplyInState(reply)
    }

    private fun settleTerminal(status: ReplyStatus, error: ReplyError?) {
        flushDeltasNow()
        val reply = (streamingReplyId ?: _state.value.activeReplyId)?.let(::findAssistant)
        if (reply != null) {
            setReplyInSession(ReplyReducer.settleReply(reply, status, clock(), error))
        }
        pendingOptimistic?.pending = false
        streamingReplyId = null
        blockIndexes.clear()
        _state.update {
            it.copy(
                streamState = StreamState.Idle,
                activeTurnId = null,
                activeReplyId = null,
                errorBanner = if (status == ReplyStatus.ERROR) {
                    error?.message ?: "生成失败"
                } else {
                    it.errorBanner
                },
            )
        }
    }

    private fun onTitle(title: String) {
        if (title.isBlank()) {
            return
        }
        val sessionId = _state.value.activeSessionId
        // 这一轮手动改过名：所有自动标题都忽略，包括断线重连重放的临时标题。
        if (sessionId != null && autoTitleLockedSessions.contains(sessionId)) {
            return
        }
        if (sessionId != autoTitleSessionId) {
            autoTitleSessionId = sessionId
            lastAutoTitle = null
        }
        val currentTitle = _state.value.activeSessionTitle
        // 只接受空标题、本次流里上一个自动标题，或者和当前标题相同的重放事件。
        // 手动改名之后两者都对不上，正式标题不会再覆盖它。
        if (currentTitle.isNotBlank() && currentTitle != lastAutoTitle && currentTitle != title) {
            return
        }
        lastAutoTitle = title
        currentSessionJson = currentSessionJson?.let { json ->
            JsonObject(json + ("title" to JsonPrimitive(title)))
        }
        _state.update { current ->
            current.copy(
                activeSessionTitle = title,
                sessions = current.sessions.map {
                    if (it.id == current.activeSessionId) it.copy(title = title) else it
                },
            )
        }
    }

    private fun resetReplyForReplay(replyId: String) {
        val reply = findAssistant(replyId) ?: return
        setReplyInSession(
            reply.copy(
                status = ReplyStatus.STREAMING,
                blocks = emptyList(),
                stopReason = null,
                usage = null,
                replay = null,
                files = null,
                error = null,
            ),
        )
        blockIndexes.clear()
        deltaBuffer.clear()
    }

    // -----------------------------------------------------------------------
    // 会话 JSON 与状态更新
    // -----------------------------------------------------------------------

    private fun isCurrent(sessionId: String, epoch: Long): Boolean =
        epoch == sessionEpoch && _state.value.activeSessionId == sessionId

    private suspend fun fetchAndApply(sessionId: String, epoch: Long): JsonObject? {
        val json = try {
            api.getSession(sessionId)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            lastFetchError = e
            markOffline(e)
            return null
        }
        lastFetchError = null
        if (!isCurrent(sessionId, epoch)) {
            return null
        }
        markOnline()
        applySession(json)
        persistSnapshot(sessionId, json)
        return json
    }

    private fun applySession(json: JsonObject) {
        currentSessionJson = json
        val session = runCatching {
            ProtocolJson.lenient.decodeFromJsonElement(Session.serializer(), json)
        }.getOrNull()
        _state.update { current ->
            current.copy(
                activeSessionId = session?.id ?: json.string("id") ?: current.activeSessionId,
                activeSessionTitle = session?.title ?: json.string("title") ?: current.activeSessionTitle,
                messages = visibleMessagesOf(json),
                messageVersions = computeMessageVersions(json, current.messageVersions),
            )
        }
    }

    /**
     * 流式期间的快路径：只在内存消息列表里替换这一条回复，
     * 不做整份会话的 JSON 编码/解码，也不重新规范化消息树。
     */
    private fun updateStreamingReplyInState(reply: AssistantMessage) {
        _state.update { current ->
            current.copy(
                messages = current.messages.map { if (it.id == reply.id) reply else it },
            )
        }
    }

    /** 结构性边界（收尾、停止、重放、切后台）才把回复写回会话 JSON。 */
    private fun syncReplyIntoSessionJson(reply: AssistantMessage) {
        val json = currentSessionJson ?: return
        currentSessionJson = replaceMessage(json, reply)
    }

    /** 边界上的完整更新：内存里替换回复，同时写回会话 JSON，供后续分支操作使用。 */
    private fun setReplyInSession(reply: AssistantMessage) {
        updateStreamingReplyInState(reply)
        syncReplyIntoSessionJson(reply)
    }

    /** 把当前流式回复写回会话 JSON。 */
    private fun syncStreamingReplyJson() {
        val reply = (streamingReplyId ?: _state.value.activeReplyId)
            ?.let(::findAssistant)
            ?: return
        syncReplyIntoSessionJson(reply)
    }

    private fun findAssistant(replyId: String): AssistantMessage? =
        _state.value.messages.firstOrNull { it.id == replyId } as? AssistantMessage

    private fun lastVisibleId(json: JsonObject): String? =
        SessionTree.getVisibleMessages(json).lastOrNull()?.string("id")

    private fun lastStreamingReplyId(json: JsonObject?): String? {
        if (json == null) {
            return null
        }
        return visibleMessagesOf(json)
            .lastOrNull { it is AssistantMessage }
            ?.let { it as AssistantMessage }
            ?.takeIf { it.status == ReplyStatus.PENDING || it.status == ReplyStatus.STREAMING }
            ?.id
    }

    private fun containsReply(json: JsonObject, replyId: String?): Boolean {
        if (replyId == null) {
            return false
        }
        return SessionTree.getVisibleMessages(json).any { it.string("id") == replyId }
    }

    private fun visibleMessagesOf(json: JsonObject): List<Message> =
        SessionTree.getVisibleMessages(SessionTree.normalizeSession(json)).mapNotNull { element ->
            runCatching {
                ProtocolJson.lenient.decodeFromJsonElement(Message.serializer(), element)
            }.getOrNull()
        }

    private fun replaceMessage(json: JsonObject, message: Message): JsonObject {
        val messages = json["messages"] as? JsonArray ?: return json
        val encoded = encodeMessage(message)
        val updated = messages.map { element ->
            val obj = element as? JsonObject
            if (obj?.string("id") == message.id) encoded else element
        }
        return JsonObject(json + ("messages" to JsonArray(updated)))
    }

    private fun rollbackOptimistic(optimistic: Optimistic, message: String) {
        if (!optimistic.pending) {
            return
        }
        optimistic.pending = false
        if (pendingOptimistic === optimistic) {
            pendingOptimistic = null
        }
        currentSessionJson = optimistic.previousSessionJson
        streamingReplyId = null
        blockIndexes.clear()
        deltaBuffer.clear()
        flushJob?.cancel()
        flushJob = null
        _state.update {
            val restored = optimistic.previousSessionJson
            it.copy(
                activeSessionId = optimistic.previousSessionId,
                activeSessionTitle = optimistic.previousTitle,
                messages = restored?.let(::visibleMessagesOf).orEmpty(),
                messageVersions = restored?.let { json ->
                    computeMessageVersions(json, it.messageVersions)
                }.orEmpty(),
                draftText = if (optimistic.restoreDraft) optimistic.text else it.draftText,
                draftAttachments = if (optimistic.restoreDraft) {
                    optimistic.previousDraftAttachments
                } else {
                    it.draftAttachments
                },
                streamState = StreamState.Idle,
                activeTurnId = null,
                activeReplyId = null,
                errorBanner = message,
            )
        }
    }

    private fun finishWithoutStream(
        optimistic: Optimistic?,
        confirmed: Boolean,
        message: String,
    ) {
        if (optimistic != null && optimistic.pending && !confirmed) {
            rollbackOptimistic(optimistic, message)
        } else {
            pendingOptimistic?.pending = false
            _state.update {
                it.copy(
                    streamState = StreamState.Idle,
                    activeTurnId = null,
                    activeReplyId = null,
                    errorBanner = message,
                )
            }
        }
    }

    private suspend fun loadSessions() {
        try {
            val sessions = api.listSessions().sortedByDescending { it.updatedAt }
            markOnline()
            persistSummaries(sessions)
            _state.update { it.copy(sessions = sessions, sessionsLoading = false) }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            markOffline(e)
            _state.update { it.copy(sessionsLoading = false) }
        }
    }

    // -----------------------------------------------------------------------
    // 小工具
    // -----------------------------------------------------------------------

    // -----------------------------------------------------------------------
    // 本地缓存与联网状态
    // -----------------------------------------------------------------------

    /**
     * 只把本地会话摘要摆进抽屉，离线冷启动也能立刻看到历史列表。
     * 冷启动固定停在「新对话」，不自动打开最近会话；会话详情由 [selectSession] 按需读取。
     */
    private suspend fun hydrateFromCache() {
        val cached = runCatching { cache.getSummaries() }.getOrNull()
        if (cached.isNullOrEmpty()) {
            return
        }
        _state.update { current ->
            current.copy(sessions = cached.sortedByDescending { it.updatedAt })
        }
    }

    /** 启动或恢复联网后，后台核对当前会话并接上仍在进行的一轮。 */
    private suspend fun refreshActiveSessionIfNeeded() {
        if (_state.value.isBusy) {
            return
        }
        val sessionId = _state.value.activeSessionId ?: return
        val epoch = sessionEpoch
        val json = fetchAndApply(sessionId, epoch) ?: return
        if (!isCurrent(sessionId, epoch)) {
            return
        }
        val active = lastStreamingReplyId(json)
        if (active != null && foreground) {
            _state.update { it.copy(streamState = StreamState.Reconnecting) }
            streamAttachUntilSettled(
                sessionId = sessionId,
                replyId = active,
                epoch = epoch,
                optimistic = null,
                confirmed = true,
                delayFirst = false,
            )
        } else {
            _state.update { it.copy(streamState = StreamState.Idle) }
        }
    }

    private fun markOnline() {
        _state.update { current ->
            if (current.isOffline) current.copy(isOffline = false) else current
        }
    }

    private fun markOffline(error: Throwable) {
        if (error is ApiException.Network) {
            _state.update { it.copy(isOffline = true) }
        }
    }

    private suspend fun persistSummaries(sessions: List<SessionSummary>) {
        runCatching { cache.replaceSummaries(sessions) }
    }

    private suspend fun persistSummary(summary: SessionSummary) {
        runCatching { cache.upsertSummary(summary) }
    }

    private suspend fun forgetSummary(sessionId: String) {
        runCatching { cache.deleteSummary(sessionId) }
        runCatching { cache.deleteSnapshot(sessionId) }
    }

    private suspend fun readSnapshot(sessionId: String): JsonObject? =
        runCatching { cache.getSnapshot(sessionId) }.getOrNull()

    private suspend fun persistSnapshot(sessionId: String, json: JsonObject) {
        runCatching { cache.saveSnapshot(sessionId, json, clock()) }
    }

    private fun isRetryableUpload(error: Throwable): Boolean = when (error) {
        is ApiException.Http ->
            error.statusCode >= HTTP_SERVER_ERROR ||
                error.statusCode == HTTP_REQUEST_TIMEOUT ||
                error.statusCode == HTTP_TOO_MANY_REQUESTS
        else -> true
    }

    private fun uploadFailureMessage(error: Throwable): String = when {
        error is ApiException.Http && error.statusCode == HTTP_PAYLOAD_TOO_LARGE -> "文件过大"
        error is ApiException.Http && error.statusCode == HTTP_UNSUPPORTED_MEDIA_TYPE -> "不支持的文件格式"
        else -> friendly(error)
    }

    private fun chooseModel(models: ModelsResponse?, preferred: ModelRef?): ModelRef? {
        val providers = models?.providers.orEmpty()
        if (preferred != null) {
            val match = providers
                .firstOrNull { it.name == preferred.provider }
                ?.models
                ?.firstOrNull { it.name == preferred.name }
            if (match?.available == true) {
                return preferred
            }
        }
        for (provider in providers) {
            val model = provider.models.firstOrNull { it.available } ?: continue
            return ModelRef(provider = provider.name, name = model.name)
        }
        return null
    }

    private fun infoOf(models: ModelsResponse?, ref: ModelRef?): ModelInfo? {
        if (ref == null) {
            return null
        }
        return models?.providers
            ?.firstOrNull { it.name == ref.provider }
            ?.models
            ?.firstOrNull { it.name == ref.name }
    }

    private fun reconcileReasoning(
        preferred: ReasoningLevel,
        info: ModelInfo?,
    ): ReasoningLevel {
        if (info == null) {
            return preferred
        }
        if (info.levels.isEmpty()) {
            return ReasoningLevel.OFF
        }
        if (!info.canDisable) {
            return info.levels.first()
        }
        return when {
            preferred == ReasoningLevel.OFF -> ReasoningLevel.OFF
            preferred in info.levels -> preferred
            else -> info.levels.first()
        }
    }

    private fun newSessionJson(id: String, title: String, now: Long): JsonObject =
        buildJsonObject {
            put("id", JsonPrimitive(id))
            put("title", JsonPrimitive(title))
            put("createdAt", JsonPrimitive(now))
            put("updatedAt", JsonPrimitive(now))
            put("messages", JsonArray(emptyList()))
        }

    private fun encodeMessage(message: Message): JsonObject =
        ProtocolJson.lenient.encodeToJsonElement(Message.serializer(), message).jsonObject

    private fun friendly(error: Throwable): String = when (error) {
        is ApiException.Unauthorized -> "登录已失效"
        is ApiException.Conflict -> "这个会话正在生成"
        is ApiException.NotFound -> "内容不存在"
        is ApiException.Network -> "网络中断，请稍后重试"
        is ApiException.NotConfigured -> "还没有配置服务器地址"
        is ApiException.RateLimited -> "尝试次数过多，请稍后再试"
        is ApiException.Http -> "请求失败（HTTP ${error.statusCode}）"
        else -> error.message ?: "请求失败"
    }

    private fun friendlyHttp(statusCode: Int): String = when (statusCode) {
        HTTP_UNAUTHORIZED -> "登录已失效"
        HTTP_BAD_REQUEST -> "请求无效"
        HTTP_NOT_FOUND -> "内容不存在"
        HTTP_CONFLICT -> "这个会话正在生成，已恢复输入"
        else -> "请求失败（HTTP $statusCode）"
    }

    private fun toReplyErrorKind(kind: ChatErrorKind): ReplyErrorKind =
        ReplyErrorKind.entries.firstOrNull { it.name == kind.name } ?: ReplyErrorKind.PROVIDER_ERROR

    private fun JsonObject.string(key: String): String? =
        (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

    private companion object {
        const val HTTP_BAD_REQUEST = 400
        const val HTTP_UNAUTHORIZED = 401
        const val HTTP_REQUEST_TIMEOUT = 408
        const val HTTP_PAYLOAD_TOO_LARGE = 413
        const val HTTP_UNSUPPORTED_MEDIA_TYPE = 415
        const val HTTP_NOT_FOUND = 404
        const val HTTP_CONFLICT = 409
        const val HTTP_TOO_MANY_REQUESTS = 429
        const val HTTP_SERVER_ERROR = 500
    }
}
