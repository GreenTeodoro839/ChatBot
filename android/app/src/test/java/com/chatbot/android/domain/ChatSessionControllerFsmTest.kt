package com.chatbot.android.domain

import com.chatbot.android.data.ApiException
import com.chatbot.android.data.ChatApi
import com.chatbot.android.data.FakePreferencesDataStore
import com.chatbot.android.data.FakeSecretCipher
import com.chatbot.android.data.ServerConfigStore
import com.chatbot.android.data.SseStreamItem
import java.io.File
import java.io.IOException
import kotlinx.coroutines.DelicateCoroutinesApi
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * 用真实 [ChatSessionController] 回放 `conformance/fsm-traces.json`。
 *
 * 每条 trace 的 `server*` 动作只改假服务端状态，`clientReceive*` 动作才把对应
 * SSE 事件送进当前流；每一步之后都检查 5 条不变量，最后检查 trace 的 `expect`。
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatSessionControllerFsmTest {
    private val traces: TracesFile = ProtocolJson.lenient.decodeFromString(        TracesFile.serializer(),
        conformanceFile("fsm-traces.json"),
    )

    @Test
    fun `fsm trace inventory matches the model`() {
        assertEquals(1, traces.version)
        assertEquals(
            listOf(
                "noStuckStreaming",
                "sessionIsolation",
                "safeOptimisticRollback",
                "eventualConvergence",
                "singleActiveStream",
            ),
            traces.invariants,
        )
        assertEquals(10, traces.traces.size)
        assertEquals(
            listOf(
                "normal-send-complete",
                "disconnect-before-start-404-rollback",
                "accepted-before-start-reconnect",
                "disconnect-after-start-reconnect-converge",
                "reconnect-empty-stream-after-persisted",
                "switch-session-drops-old-events",
                "web-concurrent-stop",
                "conflict-409-rollback",
                "background-disconnect-converge",
                "process-kill-reopen",
            ),
            traces.traces.map { it.name },
        )
    }

    @Test
    fun `every fsm trace replays against the real controller`() {
        for (trace in traces.traces) {
            runTest {
                val runner = TraceRunner(this, trace)
                runner.run()
            }
        }
    }

    // -----------------------------------------------------------------------
    // Trace 回放
    // -----------------------------------------------------------------------

    private class TraceRunner(
        private val scope: TestScope,
        private val trace: Trace,
    ) {
        private val server = FakeServer()
        private val api = FakeApi(server)
        private val ids = ArrayDeque<String>()
        private val controller = ChatSessionController(
            api = api,
            configStore = ServerConfigStore(FakePreferencesDataStore(), FakeSecretCipher()),
            scope = scope,
            clock = { 0L },
            idGenerator = { ids.removeFirstOrNull() ?: "generated" },
            clientSettingsProvider = { ClientSettings("UTC", "en", "") },
            throttleMs = 50L,
            reconnectDelayMs = 1000L,
            maxReconnectAttempts = 5,
        )

        private var foreground = true
        private var awaitingReconnect = false
        private var droppedEvents = 0
        private var optimistic: Optimistic? = null

        private data class Optimistic(
            val sessionId: String,
            val replyId: String,
            val text: String,
            var pending: Boolean,
        )

        suspend fun run() {
            prepare()
            trace.steps.forEachIndexed { index, step ->
                apply(step)
                settle(step)
                checkInvariants(index, step)
            }
            checkExpectations()
            controller.reset()
            scope.advanceUntilIdle()
        }

        private suspend fun prepare() {
            val initial = trace.initial
            initial.server.sessions.forEach { (id, session) ->
                val created = FakeServer.Session(id = id, title = id)
                session.replies.forEach { reply ->
                    created.replies += FakeServer.Reply(reply.id, reply.status, reply.text)
                }
                created.refreshMessages()
                server.sessions[id] = created
            }
            foreground = initial.client["lifecycle"]?.jsonPrimitive?.content != "Background"
            server.lastResponse = initial.lastResponse

            controller.initialize()
            scope.advanceUntilIdle()
            val active = initial.client["activeSessionId"]?.jsonPrimitive?.contentOrNull
            if (active != null) {
                controller.selectSession(active)
                scope.advanceUntilIdle()
            }
            val draft = initial.client["draftText"]?.jsonPrimitive?.contentOrNull
            if (draft != null) {
                controller.updateDraft(draft)
            }
        }

        private fun apply(step: JsonObject) {
            val action = step["action"]!!.jsonPrimitive.content
            val sessionId = step["sessionId"]?.jsonPrimitive?.contentOrNull
            when (action) {
                "clientSend" -> {
                    val replyId = step["replyId"]!!.jsonPrimitive.content
                    val text = step["text"]!!.jsonPrimitive.content
                    ids.clear()
                    ids.add("user-$replyId")
                    ids.add(replyId)
                    controller.updateDraft(text)
                    controller.send()
                    optimistic = Optimistic(sessionId!!, replyId, text, pending = true)
                }

                "serverAccept" -> {
                    server.accept(
                        sessionId = sessionId!!,
                        replyId = step["replyId"]!!.jsonPrimitive.content,
                        turnId = step["turnId"]?.jsonPrimitive?.contentOrNull
                            ?: "turn-${step["replyId"]!!.jsonPrimitive.content}",
                        question = api.lastQuestion,
                    )
                }

                "serverAcceptConflict" -> {
                    server.conflict()
                    api.deliverHttpError(409)
                }

                "serverStart" -> server.start(sessionId!!)

                "serverDelta" -> server.delta(sessionId!!, step["text"]!!.jsonPrimitive.content)

                "serverDone" -> server.done(sessionId!!)

                "serverError" -> server.error(sessionId!!)

                "serverStop" -> server.stop(sessionId!!)

                "serverFinish" -> server.finish(sessionId!!)

                "clientNetworkDrop" -> {
                    server.lastResponse = null
                    api.dropActive()
                    awaitingReconnect = true
                }

                "clientReconnectStream" -> {
                    awaitingReconnect = false
                }

                "clientReloadSession" -> {
                    // 重连返回 404 / 空流时控制器已经自行重读会话；这里只推进调度。
                }

                "clientReceiveStart" -> {
                    val turn = server.sessions[sessionId!!]?.turn
                    if (turn != null) {
                        api.deliverStart(turn.turnId, server.model)
                        optimistic?.pending = false
                    }
                }

                "clientReceiveDelta" -> {
                    api.deliverDelta(step["text"]!!.jsonPrimitive.content)
                }

                "clientReceiveDone" -> {
                    api.deliverTerminal(
                        status = step["status"]!!.jsonPrimitive.content,
                        server = server,
                        sessionId = sessionId!!,
                    )
                }

                "clientDropLateEvent" -> {
                    val before = controller.state.value.messages
                    scope.runCurrent()
                    assertEquals(
                        "${trace.name} 的迟到事件写进了当前会话",
                        before,
                        controller.state.value.messages,
                    )
                    droppedEvents += 1
                }

                "clientSwitchSession" -> {
                    controller.selectSession(sessionId!!)
                    optimistic?.pending = false
                }

                "clientRollbackOptimistic" -> {
                    optimistic?.pending = false
                }

                "clientBackground" -> {
                    controller.onAppBackground()
                    foreground = false
                }

                "clientForeground" -> {
                    controller.onAppForeground()
                    foreground = true
                }

                "clientProcessKill" -> {
                    controller.reset()
                    optimistic = null
                }

                "clientReopen" -> {
                    controller.selectSession(sessionId!!)
                    optimistic = null
                }

                else -> fail("${trace.name} 出现未知动作 $action")
            }
        }

        private fun settle(step: JsonObject) {
            val action = step["action"]!!.jsonPrimitive.content
            val reconnectStep = action == "clientReconnectStream" ||
                action == "clientForeground" ||
                action == "clientReopen" ||
                action == "clientReloadSession"
            if (awaitingReconnect && !reconnectStep) {
                scope.runCurrent()
            } else {
                scope.advanceUntilIdle()
            }
        }

        // -------------------------------------------------------------------
        // 不变量
        // -------------------------------------------------------------------

        private fun checkInvariants(index: Int, step: JsonObject) {
            val action = step["action"]!!.jsonPrimitive.content
            val where = "${trace.name} 第 $index 步（$action）"
            val state = controller.state.value
            val displayed = state.activeSessionId
            val session = displayed?.let { server.sessions[it] }
            val turnActive = session?.turn != null
            val stable = foreground && state.streamState == StreamState.Idle
            val assistants = state.messages.filterIsInstance<AssistantMessage>()

            if (stable && !turnActive &&
                assistants.any {
                    it.status == ReplyStatus.PENDING || it.status == ReplyStatus.STREAMING
                }
            ) {
                fail("$where 违反 noStuckStreaming：${state.messages}")
            }

            if (displayed != null) {
                for (message in assistants) {
                    val pending = optimistic
                    val isOptimistic = pending?.pending == true &&
                        pending.sessionId == displayed &&
                        pending.replyId == message.id
                    val serverHas = session?.replies?.any { it.id == message.id } == true
                    if (!isOptimistic && !serverHas) {
                        fail("$where 违反 sessionIsolation：${message.id} 不属于 $displayed")
                    }
                }
            }

            val pending = optimistic
            if (pending != null && !pending.pending &&
                server.reply(pending.sessionId, pending.replyId) == null &&
                state.draftText != pending.text
            ) {
                fail("$where 违反 safeOptimisticRollback：草稿是 ${state.draftText}，应为 ${pending.text}")
            }

            if (stable && displayed != null && !turnActive) {
                val expected = session?.replies.orEmpty().map {
                    VisibleReply(it.id, it.status, it.text)
                }
                val actual = assistants.map {
                    VisibleReply(it.id, it.status.wireName(), ReplyReducer.getReplyText(it))
                }
                if (expected != actual) {
                    fail("$where 违反 eventualConvergence：服务端 $expected，界面 $actual")
                }
            }

            if (api.activeStreams > 1) {
                fail("$where 违反 singleActiveStream：${api.activeStreams} 条流同时活跃")
            }
            if (api.activeStreams == 1) {
                val streamSession = api.activeStreamSessionId
                if (streamSession != null && streamSession != displayed) {
                    fail("$where 违反 singleActiveStream：活跃流属于 $streamSession，当前是 $displayed")
                }
            }
        }

        // -------------------------------------------------------------------
        // expect 断言
        // -------------------------------------------------------------------

        private fun checkExpectations() {
            val state = controller.state.value
            for (expectation in trace.expects) {
                val path = expectation.path
                val expected = expectation.value
                when {
                    path == "client.streamState" -> assertEquals(
                        "${trace.name} $path",
                        expected.jsonPrimitive.content,
                        state.streamState.name,
                    )

                    path == "client.draftText" -> assertEquals(
                        "${trace.name} $path",
                        expected.jsonPrimitive.content,
                        state.draftText,
                    )

                    path == "client.visible" -> assertEquals(
                        "${trace.name} $path",
                        expected.jsonArray.map { it.toVisible() },
                        visibleReplies(),
                    )

                    path == "client.displayedSession" -> assertEquals(
                        "${trace.name} $path",
                        expected.jsonPrimitive.content,
                        state.activeSessionId,
                    )

                    path == "client.lifecycle" -> assertEquals(
                        "${trace.name} $path",
                        expected.jsonPrimitive.content,
                        if (foreground) "Foreground" else "Background",
                    )

                    path == "client.droppedEvents" -> assertEquals(
                        "${trace.name} $path",
                        expected.jsonPrimitive.content.toInt(),
                        droppedEvents,
                    )

                    path == "client.reconnectStatus" -> assertEquals(
                        "${trace.name} $path",
                        expected.jsonPrimitive.content.toInt(),
                        server.reconnectStatus,
                    )

                    path == "lastResponse" -> assertEquals(
                        "${trace.name} $path",
                        expected.jsonPrimitive.content.toInt(),
                        server.lastResponse,
                    )

                    path == "client.optimistic.pending" -> assertEquals(
                        "${trace.name} $path",
                        expected.jsonPrimitive.content.toBoolean(),
                        optimistic?.pending == true,
                    )

                    path == "client.optimistic.replyId" -> assertEquals(
                        "${trace.name} $path",
                        expected.jsonPrimitive.content,
                        optimistic?.replyId,
                    )

                    path == "client.optimistic" -> {
                        assertTrue("${trace.name} $path 应为 null", expected is JsonNull)
                        assertNull("${trace.name} $path", optimistic)
                    }

                    path.startsWith("server.sessions.") -> checkServerExpectation(path, expected)

                    else -> fail("${trace.name} 出现未知 expect 路径 $path")
                }
            }
        }

        private fun checkServerExpectation(path: String, expected: JsonElement) {
            val rest = path.removePrefix("server.sessions.")
            val sessionId = rest.substringBefore('.')
            val field = rest.substringAfter('.')
            val session = server.sessions[sessionId]
            if (session == null) {
                fail("${trace.name} 缺少服务端会话 $sessionId")
                return
            }
            when (field) {
                "turn" -> {
                    if (expected is JsonNull) {
                        assertNull("${trace.name} $path", session.turn)
                    } else {
                        assertNotNull("${trace.name} $path", session.turn)
                    }
                }

                "replies" -> assertEquals(
                    "${trace.name} $path",
                    expected.jsonArray.map { it.toVisible() },
                    session.replies.map { VisibleReply(it.id, it.status, it.text) },
                )

                else -> fail("${trace.name} 未知服务端字段 $field")
            }
        }

        private fun visibleReplies(): List<VisibleReply> =
            controller.state.value.messages
                .filterIsInstance<AssistantMessage>()
                .map { VisibleReply(it.id, it.status.wireName(), ReplyReducer.getReplyText(it)) }

        private fun JsonElement.toVisible(): VisibleReply {
            val obj = jsonObject
            return VisibleReply(
                id = obj["id"]!!.jsonPrimitive.content,
                status = obj["status"]!!.jsonPrimitive.content,
                text = obj["text"]!!.jsonPrimitive.content,
            )
        }
    }
}

private data class VisibleReply(val id: String, val status: String, val text: String)

// ---------------------------------------------------------------------------
// 假服务端
// ---------------------------------------------------------------------------

private class FakeServer {
    enum class Terminal { DONE, STOPPED, ERROR }

    data class Reply(val id: String, var status: String, var text: String) {
        fun toJson(model: ModelRef): JsonObject = buildJsonObject {
            put("id", JsonPrimitive(id))
            put("role", JsonPrimitive("assistant"))
            put("createdAt", JsonPrimitive(0L))
            put(
                "model",
                buildJsonObject {
                    put("provider", JsonPrimitive(model.provider))
                    put("name", JsonPrimitive(model.name))
                },
            )
            put("status", JsonPrimitive(status))
            put(
                "blocks",
                if (text.isEmpty()) {
                    JsonArray(emptyList())
                } else {
                    JsonArray(
                        listOf(
                            buildJsonObject {
                                put("type", JsonPrimitive("text"))
                                put("text", JsonPrimitive(text))
                            },
                        ),
                    )
                },
            )
            put("replay", JsonNull)
        }
    }

    class Turn(
        val turnId: String,
        val replyId: String,
        var started: Boolean = false,
        var terminal: Terminal? = null,
        val deltas: MutableList<String> = mutableListOf(),
    )

    class Session(val id: String, val title: String) {
        val replies = mutableListOf<Reply>()
        var turn: Turn? = null
        val messages = mutableListOf<JsonObject>()

        fun refreshMessages() {
            messages.clear()
            replies.forEach { messages += it.toJson(ModelRef("test", "model")) }
        }
    }

    val sessions = linkedMapOf<String, Session>()
    val model = ModelRef("test", "model")
    var lastResponse: Int? = null
    var reconnectStatus: Int? = null

    fun reply(sessionId: String, replyId: String): Reply? =
        sessions[sessionId]?.replies?.firstOrNull { it.id == replyId }

    fun accept(sessionId: String, replyId: String, turnId: String, question: UserMessage?) {
        val session = sessions.getValue(sessionId)
        if (question != null) {
            session.messages += ProtocolJson.lenient
                .encodeToJsonElement(Message.serializer(), question)
                .jsonObject
        }
        val reply = Reply(replyId, "pending", "")
        session.replies += reply
        session.messages += reply.toJson(model)
        session.turn = Turn(turnId, replyId)
        lastResponse = 200
    }

    fun conflict() {
        lastResponse = 409
    }

    fun start(sessionId: String) {
        val session = sessions.getValue(sessionId)
        val turn = session.turn ?: return
        turn.started = true
        reply(sessionId, turn.replyId)?.status = "streaming"
        sync(session)
    }

    fun delta(sessionId: String, text: String) {
        val session = sessions.getValue(sessionId)
        val turn = session.turn ?: return
        turn.deltas += text
        val reply = reply(sessionId, turn.replyId) ?: return
        reply.text += text
        reply.status = "streaming"
        sync(session)
    }

    fun done(sessionId: String) {
        finishTurn(sessionId, Terminal.DONE, "done")
    }

    fun error(sessionId: String) {
        finishTurn(sessionId, Terminal.ERROR, "error")
    }

    fun stop(sessionId: String) {
        finishTurn(sessionId, Terminal.STOPPED, "stopped")
    }

    private fun finishTurn(sessionId: String, terminal: Terminal, status: String) {
        val session = sessions.getValue(sessionId)
        val turn = session.turn ?: return
        turn.terminal = terminal
        reply(sessionId, turn.replyId)?.status = status
        sync(session)
    }

    fun finish(sessionId: String) {
        sessions.getValue(sessionId).turn = null
    }

    fun replay(sessionId: String): List<ChatEvent> {
        val turn = sessions[sessionId]?.turn ?: return emptyList()
        if (!turn.started || turn.terminal != null) {
            return emptyList()
        }
        val events = mutableListOf<ChatEvent>()
        events += ChatEvent.Start(turn.turnId, model)
        if (turn.deltas.isNotEmpty()) {
            events += ChatEvent.TextStart(0)
            turn.deltas.forEach { events += ChatEvent.TextDelta(0, it) }
            events += ChatEvent.TextEnd(0)
        }
        return events
    }

    fun sessionJson(sessionId: String): JsonObject {
        val session = sessions.getValue(sessionId)
        sync(session)
        return buildJsonObject {
            put("id", JsonPrimitive(sessionId))
            put("title", JsonPrimitive(session.title))
            put("createdAt", JsonPrimitive(0L))
            put("updatedAt", JsonPrimitive(0L))
            put("messages", JsonArray(session.messages.toList()))
        }
    }

    private fun sync(session: Session) {
        session.messages.clear()
        session.replies.forEach { session.messages += it.toJson(model) }
    }
}

// ---------------------------------------------------------------------------
// 假接口
// ---------------------------------------------------------------------------

@OptIn(DelicateCoroutinesApi::class)
private class FakeApi(private val server: FakeServer) : ChatApi {
    var chatChannel: Channel<SseStreamItem>? = null
    var attachChannel: Channel<SseStreamItem>? = null
    var lastQuestion: UserMessage? = null
    var activeStreams = 0
    var activeStreamSessionId: String? = null

    private var chatStartDelivered = false
    private var chatTextStarted = false
    private var attachStartDelivered = false
    private var attachTextStarted = false

    private val models = ModelsResponse(
        providers = listOf(
            ProviderModels(
                name = "test",
                models = listOf(
                    ModelInfo(
                        name = "model",
                        levels = listOf(ReasoningLevel.LOW, ReasoningLevel.HIGH),
                        canDisable = true,
                        available = true,
                    ),
                ),
            ),
        ),
        web = Availability(true),
        speech = Availability(false),
    )

    override suspend fun getStatus(baseUrlOverride: String?): StatusResponse =
        StatusResponse(authRequired = false, loggedIn = true)

    override suspend fun login(password: String, baseUrlOverride: String?): LoginTokenResponse =
        LoginTokenResponse(token = null, expiresAt = null)

    override suspend fun getModels(): ModelsResponse = models

    override suspend fun listSessions(): List<SessionSummary> =
        server.sessions.values.map {
            SessionSummary(id = it.id, title = it.title, createdAt = 0, updatedAt = 0)
        }

    override suspend fun getSession(sessionId: String): JsonObject {
        if (!server.sessions.containsKey(sessionId)) {
            throw ApiException.NotFound()
        }
        server.lastResponse = 200
        return server.sessionJson(sessionId)
    }

    override suspend fun renameSession(sessionId: String, title: String) = Unit

    override suspend fun selectVersion(sessionId: String, messageId: String): JsonObject =
        error("unused")

    override suspend fun uploadFile(
        fileId: String,
        name: String,
        bytes: ByteArray,
        mimeType: String,
    ) = error("unused")

    override suspend fun downloadWorkspaceFile(sessionId: String, path: String): ByteArray =
        error("unused")

    override suspend fun downloadFile(fileId: String): ByteArray = error("unused")

    override fun fileUrl(fileId: String): String? = null

    override fun workspaceFileUrl(sessionId: String, path: String): String? = null

    override suspend fun deleteSession(sessionId: String) {
        server.sessions.remove(sessionId)
    }

    override suspend fun stopTurn(turnId: String) = Unit

    override fun streamChat(command: ChatCommand): Flow<SseStreamItem> {
        if (command is ChatCommand.Send) {
            lastQuestion = command.question
        }
        val channel = Channel<SseStreamItem>(Channel.UNLIMITED)
        chatChannel = channel
        chatStartDelivered = false
        chatTextStarted = false
        return tracked(channel, command.sessionId)
    }

    override fun attachSessionStream(sessionId: String): Flow<SseStreamItem> {
        val session = server.sessions[sessionId]
        val turn = session?.turn
        if (turn == null || turn.terminal != null) {
            server.reconnectStatus = 404
            server.lastResponse = 404
            return flowOf(SseStreamItem.HttpError(404, null, "no active turn"))
        }
        server.reconnectStatus = 200
        server.lastResponse = 200
        val events = server.replay(sessionId)
        val channel = Channel<SseStreamItem>(Channel.UNLIMITED)
        attachChannel = channel
        attachStartDelivered = events.any { it is ChatEvent.Start }
        attachTextStarted = events.any { it is ChatEvent.TextStart }
        events.forEach { channel.trySend(SseStreamItem.Event(it)) }
        return tracked(channel, sessionId)
    }

    private fun tracked(channel: Channel<SseStreamItem>, sessionId: String): Flow<SseStreamItem> =
        flow {
            activeStreams += 1
            activeStreamSessionId = sessionId
            try {
                for (item in channel) {
                    emit(item)
                }
            } finally {
                activeStreams -= 1
                if (activeStreams == 0) {
                    activeStreamSessionId = null
                }
                channel.close()
            }
        }

    private fun activeChannel(): Channel<SseStreamItem>? {
        val attach = attachChannel
        if (attach != null && !attach.isClosedForSend) {
            return attach
        }
        val chat = chatChannel
        if (chat != null && !chat.isClosedForSend) {
            return chat
        }
        return null
    }

    fun dropActive(): Boolean {
        val channel = activeChannel() ?: return false
        channel.trySend(SseStreamItem.Failure(IOException("network drop")))
        channel.close()
        return true
    }

    fun deliverStart(turnId: String, model: ModelRef): Boolean {
        val channel = activeChannel() ?: return false
        val isAttach = channel === attachChannel
        if (isAttach) {
            if (attachStartDelivered) {
                return false
            }
            attachStartDelivered = true
        } else {
            if (chatStartDelivered) {
                return false
            }
            chatStartDelivered = true
        }
        return channel.trySend(SseStreamItem.Event(ChatEvent.Start(turnId, model))).isSuccess
    }

    fun deliverDelta(text: String): Boolean {
        val channel = activeChannel() ?: return false
        val isAttach = channel === attachChannel
        if (isAttach) {
            if (!attachTextStarted) {
                channel.trySend(SseStreamItem.Event(ChatEvent.TextStart(0)))
                attachTextStarted = true
            }
        } else {
            if (!chatTextStarted) {
                channel.trySend(SseStreamItem.Event(ChatEvent.TextStart(0)))
                chatTextStarted = true
            }
        }
        return channel.trySend(SseStreamItem.Event(ChatEvent.TextDelta(0, text))).isSuccess
    }

    fun deliverTerminal(status: String, server: FakeServer, sessionId: String): Boolean {
        val channel = activeChannel() ?: return false
        val terminal = server.sessions[sessionId]?.turn?.terminal
        val event: ChatEvent = when {
            status == "error" || terminal == FakeServer.Terminal.ERROR ->
                ChatEvent.Error(ChatErrorKind.PROVIDER_ERROR, "boom")

            else -> ChatEvent.Done(
                stopReason = ChatDoneStopReason.END_TURN,
                replay = emptyList(),
                files = emptyList(),
            )
        }
        val sent = channel.trySend(SseStreamItem.Event(event)).isSuccess
        channel.close()
        return sent
    }

    fun deliverHttpError(code: Int): Boolean {
        val channel = activeChannel() ?: return false
        val sent = channel.trySend(SseStreamItem.HttpError(code, null, "HTTP $code")).isSuccess
        channel.close()
        return sent
    }
}

// ---------------------------------------------------------------------------
// trace 文件模型
// ---------------------------------------------------------------------------

@Serializable
private data class TracesFile(
    val version: Int,
    val model: String = "",
    val note: String = "",
    val invariants: List<String> = emptyList(),
    val traces: List<Trace>,
)

@Serializable
private data class Trace(
    val name: String,
    val description: String = "",
    val initial: Initial,
    val steps: List<JsonObject>,
    @SerialName("expect") val expects: List<Expectation>,
)

@Serializable
private data class Initial(
    val server: InitialServer,
    val client: JsonObject = JsonObject(emptyMap()),
    val lastResponse: Int? = null,
)

@Serializable
private data class InitialServer(val sessions: Map<String, InitialSession>)

@Serializable
private data class InitialSession(
    val replies: List<InitialReply> = emptyList(),
    val turn: JsonElement? = null,
)

@Serializable
private data class InitialReply(val id: String, val status: String, val text: String = "")

@Serializable
private data class Expectation(
    val path: String,
    @SerialName("equals") val value: JsonElement,
)

private fun conformanceFile(name: String): String {
    val file = File("../../conformance/$name")
    assertTrue(
        "找不到 ${file.absolutePath}；单测工作目录是 ${File(".").absolutePath}",
        file.isFile,
    )
    return file.readText()
}
