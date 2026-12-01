package com.chatbot.android.domain

import com.chatbot.android.data.ApiException
import com.chatbot.android.data.ChatApi
import com.chatbot.android.data.ClientReminder
import com.chatbot.android.data.ServerConfigStore
import com.chatbot.android.data.SseStreamItem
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
        var pending: Boolean = true,
    )

    private var sessionEpoch: Long = 0
    private var streamJob: Job? = null
    private var currentSessionJson: JsonObject? = null
    private var pendingOptimistic: Optimistic? = null
    private var foreground: Boolean = true

    private val blockIndexes = mutableMapOf<Int, Int>()
    private var streamingReplyId: String? = null
    private val deltaBuffer = mutableListOf<ChatEvent>()
    private var flushJob: Job? = null

    // -----------------------------------------------------------------------
    // 公共操作
    // -----------------------------------------------------------------------

    /** 拉取模型与会话列表，并用本地偏好和模型可用性校正选中的模型与思考档位。 */
    fun initialize() {
        scope.launch {
            _state.update { it.copy(sessionsLoading = true) }
            val config = configStore.current
            val models = runCatching { api.getModels() }.getOrNull()
            val sessions = runCatching { api.listSessions() }.getOrNull()
                ?.sortedByDescending { it.updatedAt }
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
        if (text.isBlank()) {
            return
        }

        cancelStream()
        val sessionId = snapshot.activeSessionId ?: idGenerator()
        val userMsgId = idGenerator()
        val replyId = idGenerator()
        val now = clock()
        val previousSessionJson = currentSessionJson
        val previousSessionId = snapshot.activeSessionId
        val previousTitle = snapshot.activeSessionTitle

        val user = UserMessage(
            id = userMsgId,
            content = text,
            files = emptyList(),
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
        )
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
                draftText = "",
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
                streamState = StreamState.Idle,
                activeTurnId = null,
                activeReplyId = null,
                errorBanner = null,
            )
        }
    }

    fun selectSession(sessionId: String) {
        sessionEpoch += 1
        val epoch = sessionEpoch
        cancelStream()
        pendingOptimistic?.pending = false
        pendingOptimistic = null
        currentSessionJson = null
        val title = _state.value.sessions.firstOrNull { it.id == sessionId }?.title.orEmpty()
        _state.update {
            it.copy(
                activeSessionId = sessionId,
                activeSessionTitle = title,
                messages = emptyList(),
                streamState = StreamState.Reconnecting,
                activeTurnId = null,
                activeReplyId = null,
                errorBanner = null,
            )
        }
        launchStreamJob {
            val json = fetchAndApply(sessionId, epoch)
            if (json == null) {
                if (isCurrent(sessionId, epoch)) {
                    _state.update {
                        it.copy(streamState = StreamState.Idle, errorBanner = "无法加载会话")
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
        scope.launch {
            try {
                api.renameSession(sessionId, title)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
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
            if (_state.value.activeSessionId == sessionId) {
                currentSessionJson = currentSessionJson?.let { json ->
                    JsonObject(json + ("title" to JsonPrimitive(title)))
                }
            }
        }
    }

    fun deleteSession(sessionId: String) {
        scope.launch {
            try {
                api.deleteSession(sessionId)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _state.update { it.copy(errorBanner = friendly(e)) }
                return@launch
            }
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
            return null
        }
        if (!isCurrent(sessionId, epoch)) {
            return null
        }
        applySession(json)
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
            it.copy(
                activeSessionId = optimistic.previousSessionId,
                activeSessionTitle = optimistic.previousTitle,
                messages = optimistic.previousSessionJson?.let(::visibleMessagesOf).orEmpty(),
                draftText = optimistic.text,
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
            _state.update { it.copy(sessions = sessions, sessionsLoading = false) }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            _state.update { it.copy(sessionsLoading = false) }
        }
    }

    // -----------------------------------------------------------------------
    // 小工具
    // -----------------------------------------------------------------------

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
        const val HTTP_NOT_FOUND = 404
        const val HTTP_CONFLICT = 409
    }
}
