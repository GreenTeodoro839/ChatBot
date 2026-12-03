package com.chatbot.android.domain

import com.chatbot.android.data.ApiException
import com.chatbot.android.data.ChatApi
import com.chatbot.android.data.FakePreferencesDataStore
import com.chatbot.android.data.FakeSecretCipher
import com.chatbot.android.data.ServerConfigStore
import com.chatbot.android.data.SseStreamItem
import java.io.IOException
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.ZoneOffset
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * `ChatSessionController` 的协程级测试：用可控假服务端驱动真实的发送、停止、
 * 断线重连、切会话与偏好校正逻辑。
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatSessionControllerTest {
    private val model = ModelRef("p", "a")

    // -----------------------------------------------------------------------
    // 正常发送与节流
    // -----------------------------------------------------------------------

    @Test
    fun `send batches deltas flushes on done and reloads session and summaries`() = runTest {
        val api = FakeChatApi()
        api.addSession("s1")
        val h = harness(api)
        h.initialize()

        h.controller.updateDraft("hello")
        h.ids += listOf("u1", "r1")
        h.controller.send()
        runCurrent()

        val chat = api.chatChannel!!
        chat.trySend(SseStreamItem.Event(ChatEvent.Start("t1", model)))
        chat.trySend(SseStreamItem.Event(ChatEvent.TextStart(0)))
        chat.trySend(SseStreamItem.Event(ChatEvent.TextDelta(0, "A")))
        chat.trySend(SseStreamItem.Event(ChatEvent.TextDelta(0, "B")))
        runCurrent()

        assertEquals("", h.replyText())
        advanceTimeBy(49)
        runCurrent()
        assertEquals("", h.replyText())
        advanceTimeBy(1)
        runCurrent()
        assertEquals("AB", h.replyText())

        api.sessionMessages["s1"] = mutableListOf(assistant("r1", ReplyStatus.DONE, "AB"))
        val gets = api.getSessionCalls
        val lists = api.listSessionsCalls
        chat.trySend(
            SseStreamItem.Event(
                ChatEvent.Done(ChatDoneStopReason.END_TURN, emptyList(), emptyList()),
            ),
        )
        chat.close()
        advanceUntilIdle()

        assertEquals(StreamState.Idle, h.state.streamState)
        assertEquals(ReplyStatus.DONE, h.replyStatus())
        assertEquals("AB", h.replyText())
        assertEquals("", h.state.draftText)
        assertTrue(api.getSessionCalls > gets)
        assertTrue(api.listSessionsCalls > lists)
        h.finish()
    }

    // -----------------------------------------------------------------------
    // 停止生成
    // -----------------------------------------------------------------------

    @Test
    fun `stopGeneration calls stopTurn and converges to stopped`() = runTest {
        val api = FakeChatApi()
        api.addSession("s1")
        val h = harness(api)
        h.initialize()
        h.startTurn()

        api.sessionMessages["s1"] = mutableListOf(assistant("r1", ReplyStatus.STOPPED, ""))
        h.controller.stopGeneration()
        advanceUntilIdle()

        assertEquals(1, api.stopTurnCalls)
        assertEquals(StreamState.Idle, h.state.streamState)
        assertEquals(ReplyStatus.STOPPED, h.replyStatus())
        h.finish()
    }

    @Test
    fun `stopGeneration settles locally when stopTurn fails`() = runTest {
        val api = FakeChatApi()
        api.addSession("s1")
        val h = harness(api)
        h.initialize()
        h.startTurn()

        api.stopTurnError = ApiException.Network(IOException("offline"))
        h.controller.stopGeneration()
        advanceUntilIdle()

        assertEquals(1, api.stopTurnCalls)
        assertEquals(StreamState.Idle, h.state.streamState)
        assertEquals(ReplyStatus.STOPPED, h.replyStatus())
        assertNotNull(h.state.errorBanner)
        h.finish()
    }

    // -----------------------------------------------------------------------
    // 409 冲突
    // -----------------------------------------------------------------------

    @Test
    fun `conflict 409 rolls back the optimistic message and restores the draft`() = runTest {
        val api = FakeChatApi()
        api.addSession("s1")
        val h = harness(api)
        h.initialize()

        h.controller.updateDraft("conflict text")
        h.ids += listOf("u1", "r1")
        h.controller.send()
        runCurrent()

        api.chatChannel!!.trySend(SseStreamItem.HttpError(409, null, "conflict"))
        api.chatChannel!!.close()
        advanceUntilIdle()

        assertEquals("conflict text", h.state.draftText)
        assertEquals(StreamState.Idle, h.state.streamState)
        assertTrue(h.assistants().isEmpty())
        assertNotNull(h.state.errorBanner)
        h.finish()
    }

    // -----------------------------------------------------------------------
    // 断线：start 之前
    // -----------------------------------------------------------------------

    @Test
    fun `disconnect before start with 404 reconnect and missing reply rolls back`() = runTest {
        val api = FakeChatApi()
        api.addSession("s1")
        val h = harness(api)
        h.initialize()

        h.controller.updateDraft("hello")
        h.ids += listOf("u1", "r1")
        h.controller.send()
        runCurrent()

        api.chatChannel!!.trySend(SseStreamItem.Failure(IOException("drop")))
        api.chatChannel!!.close()
        advanceUntilIdle()

        assertEquals(1, api.attachCalls)
        assertEquals("hello", h.state.draftText)
        assertEquals(StreamState.Idle, h.state.streamState)
        assertTrue(h.assistants().isEmpty())
        assertNotNull(h.state.errorBanner)
        h.finish()
    }

    @Test
    fun `disconnect before start keeps the server accepted reply`() = runTest {
        val api = FakeChatApi()
        api.addSession("s1")
        val h = harness(api)
        h.initialize()

        h.controller.updateDraft("hello")
        h.ids += listOf("u1", "r1")
        h.controller.send()
        runCurrent()

        api.sessionMessages["s1"] = mutableListOf(assistant("r1", ReplyStatus.DONE, "answer"))
        api.attachHandler = {
            flowOf(
                SseStreamItem.Event(ChatEvent.Start("t1", model)),
                SseStreamItem.Event(
                    ChatEvent.Done(ChatDoneStopReason.END_TURN, emptyList(), emptyList()),
                ),
            )
        }
        api.chatChannel!!.trySend(SseStreamItem.Failure(IOException("drop")))
        api.chatChannel!!.close()
        advanceUntilIdle()

        assertEquals("", h.state.draftText)
        assertEquals(StreamState.Idle, h.state.streamState)
        assertEquals(ReplyStatus.DONE, h.replyStatus())
        h.finish()
    }

    // -----------------------------------------------------------------------
    // 断线：start 之后
    // -----------------------------------------------------------------------

    @Test
    fun `reconnect after start replays the turn from scratch without duplicating text`() = runTest {
        val api = FakeChatApi()
        api.addSession("s1")
        val h = harness(api)
        h.initialize()
        h.startTurn()

        val chat = api.chatChannel!!
        chat.trySend(SseStreamItem.Event(ChatEvent.TextDelta(0, "part1 ")))
        advanceTimeBy(50)
        runCurrent()
        assertEquals("part1 ", h.replyText())

        api.sessionMessages["s1"] = mutableListOf(
            assistant("r1", ReplyStatus.DONE, "part1 part2"),
        )
        api.attachHandler = {
            flowOf(
                SseStreamItem.Event(ChatEvent.Start("t1", model)),
                SseStreamItem.Event(ChatEvent.TextStart(0)),
                SseStreamItem.Event(ChatEvent.TextDelta(0, "part1 ")),
                SseStreamItem.Event(ChatEvent.TextDelta(0, "part2")),
                SseStreamItem.Event(
                    ChatEvent.Done(ChatDoneStopReason.END_TURN, emptyList(), emptyList()),
                ),
            )
        }
        chat.trySend(SseStreamItem.Failure(IOException("drop")))
        chat.close()
        advanceUntilIdle()

        assertEquals("part1 part2", h.replyText())
        assertEquals(ReplyStatus.DONE, h.replyStatus())
        assertEquals(StreamState.Idle, h.state.streamState)
        h.finish()
    }

    @Test
    fun `reconnect gives up after five attempts`() = runTest {
        val api = FakeChatApi()
        api.addSession("s1")
        val h = harness(api)
        h.initialize()

        h.controller.updateDraft("hello")
        h.ids += listOf("u1", "r1")
        h.controller.send()
        runCurrent()
        api.attachHandler = {
            flowOf(SseStreamItem.Failure(IOException("still offline")))
        }
        api.chatChannel!!.trySend(SseStreamItem.Failure(IOException("drop")))
        api.chatChannel!!.close()
        advanceUntilIdle()

        assertEquals(5, api.attachCalls)
        assertEquals(StreamState.Idle, h.state.streamState)
        assertNotNull(h.state.errorBanner)
        h.finish()
    }

    // -----------------------------------------------------------------------
    // 空流重读
    // -----------------------------------------------------------------------

    @Test
    fun `attached stream closing with zero events reloads without retrying`() = runTest {
        val api = FakeChatApi()
        api.addSession("s1")
        api.sessionMessages["s1"] = mutableListOf(
            assistant("r1", ReplyStatus.STREAMING, "partial"),
        )
        val h = harness(api)
        h.initialize()

        api.attachHandler = {
            flow {
                delay(10)
            }
        }
        h.controller.selectSession("s1")
        runCurrent()
        api.sessionMessages["s1"] = mutableListOf(
            assistant("r1", ReplyStatus.DONE, "partial"),
        )
        advanceUntilIdle()

        assertEquals(1, api.attachCalls)
        assertEquals(StreamState.Idle, h.state.streamState)
        assertEquals(ReplyStatus.DONE, h.replyStatus())
        assertTrue(api.getSessionCalls >= 2)
        h.finish()
    }

    // -----------------------------------------------------------------------
    // 切会话
    // -----------------------------------------------------------------------

    @Test
    fun `switching sessions cancels the old stream and drops late events`() = runTest {
        val api = FakeChatApi()
        api.addSession("s1")
        api.addSession("s2")
        val h = harness(api)
        h.initialize()
        h.startTurn()

        val oldChat = api.chatChannel!!
        h.controller.selectSession("s2")
        advanceUntilIdle()

        assertEquals("s2", h.state.activeSessionId)
        assertEquals(StreamState.Idle, h.state.streamState)
        assertTrue(h.state.messages.isEmpty())
        assertEquals(0, api.activeStreams)

        oldChat.trySend(SseStreamItem.Event(ChatEvent.TextDelta(0, "late")))
        advanceUntilIdle()
        assertTrue(h.state.messages.isEmpty())
        assertEquals("s2", h.state.activeSessionId)
        h.finish()
    }

    // -----------------------------------------------------------------------
    // 前后台
    // -----------------------------------------------------------------------

    @Test
    fun `background then foreground resumes the active turn`() = runTest {
        val api = FakeChatApi()
        api.addSession("s1")
        val h = harness(api)
        h.initialize()
        h.startTurn()

        api.sessionMessages["s1"] = mutableListOf(
            assistant("r1", ReplyStatus.STREAMING, "first"),
        )
        h.controller.onAppBackground()
        advanceUntilIdle()
        assertEquals(StreamState.Reconnecting, h.state.streamState)

        api.attachHandler = {
            api.openAttach(
                ChatEvent.Start("t1", model),
                ChatEvent.TextStart(0),
                ChatEvent.TextDelta(0, "resumed"),
            )
        }
        h.controller.onAppForeground()
        advanceUntilIdle()
        advanceTimeBy(50)
        runCurrent()

        assertEquals(StreamState.Streaming, h.state.streamState)
        assertEquals("resumed", h.replyText())
        h.finish()
    }

    // -----------------------------------------------------------------------
    // 打开会话自动接流
    // -----------------------------------------------------------------------

    @Test
    fun `selectSession attaches when the last reply is still streaming`() = runTest {
        val api = FakeChatApi()
        api.addSession("s1")
        api.sessionMessages["s1"] = mutableListOf(
            assistant("r1", ReplyStatus.STREAMING, "hello"),
        )
        val h = harness(api)
        h.initialize()

        api.attachHandler = {
            api.openAttach(
                ChatEvent.Start("t1", model),
                ChatEvent.TextStart(0),
                ChatEvent.TextDelta(0, "hello"),
            )
        }
        h.controller.selectSession("s1")
        advanceUntilIdle()
        advanceTimeBy(50)
        runCurrent()

        assertEquals(1, api.attachCalls)
        assertEquals(StreamState.Streaming, h.state.streamState)
        assertEquals("hello", h.replyText())
        h.finish()
    }

    // -----------------------------------------------------------------------
    // 模型与偏好
    // -----------------------------------------------------------------------

    @Test
    fun `initialize picks an available model and reconciles reasoning`() = runTest {
        val api = FakeChatApi()
        api.addSession("s1")
        api.models = ModelsResponse(
            providers = listOf(
                ProviderModels(
                    name = "p",
                    models = listOf(
                        ModelInfo("a", listOf(ReasoningLevel.LOW, ReasoningLevel.HIGH), true, true),
                        ModelInfo("b", listOf(ReasoningLevel.MEDIUM), false, true),
                        ModelInfo("c", listOf(ReasoningLevel.LOW), true, false),
                    ),
                ),
            ),
            web = Availability(true),
            speech = Availability(false),
        )
        val config = configStore()
        config.setSelectedModel(ModelRef("p", "c"))
        val h = harness(api, config)
        h.controller.initialize()
        advanceUntilIdle()

        assertEquals(ModelRef("p", "a"), h.state.selectedModel)
        assertEquals(ReasoningLevel.OFF, h.state.reasoningLevel)

        h.controller.selectModel(ModelRef("p", "b"))
        assertEquals(ReasoningLevel.MEDIUM, h.state.reasoningLevel)
        h.controller.selectReasoningLevel(ReasoningLevel.OFF)
        assertEquals(ReasoningLevel.MEDIUM, h.state.reasoningLevel)

        h.controller.selectModel(ModelRef("p", "a"))
        assertEquals(ReasoningLevel.LOW, h.state.reasoningLevel)
        h.controller.selectReasoningLevel(ReasoningLevel.HIGH)
        assertEquals(ReasoningLevel.HIGH, h.state.reasoningLevel)
        h.controller.selectReasoningLevel(ReasoningLevel.OFF)
        assertEquals(ReasoningLevel.OFF, h.state.reasoningLevel)
        h.finish()
    }

    @Test
    fun `web search is forced off when the server has no web capability`() = runTest {
        val api = FakeChatApi()
        api.addSession("s1")
        api.models = api.models.copy(web = Availability(false))
        val config = configStore()
        config.setWebSearchEnabled(true)
        val h = harness(api, config)
        h.controller.initialize()
        advanceUntilIdle()

        assertFalse(h.state.webSearchEnabled)
        h.controller.toggleWebSearch()
        assertFalse(h.state.webSearchEnabled)
        h.finish()
    }

    // -----------------------------------------------------------------------
    // 自动标题
    // -----------------------------------------------------------------------

    @Test
    fun `manual rename locks the turn even when the title is changed back to the temporary one`() = runTest {
        val api = FakeChatApi()
        api.addSession("s1")
        api.summaries[0] = api.summaries[0].copy(title = "")
        val h = harness(api)
        h.initialize()
        h.startTurn()

        val chat = api.chatChannel!!
        chat.trySend(SseStreamItem.Event(ChatEvent.Title("临时A")))
        runCurrent()
        assertEquals("临时A", h.state.activeSessionTitle)

        h.controller.renameSession("s1", "临时A")
        advanceUntilIdle()
        assertEquals("临时A", h.state.activeSessionTitle)

        chat.trySend(SseStreamItem.Event(ChatEvent.Title("正式B")))
        runCurrent()
        assertEquals("临时A", h.state.activeSessionTitle)
        h.finish()
    }

    @Test
    fun `auto title lock survives reconnect replay`() = runTest {
        val api = FakeChatApi()
        api.addSession("s1")
        api.summaries[0] = api.summaries[0].copy(title = "")
        val h = harness(api)
        h.initialize()
        h.startTurn()

        val chat = api.chatChannel!!
        chat.trySend(SseStreamItem.Event(ChatEvent.Title("临时A")))
        runCurrent()
        h.controller.renameSession("s1", "手动B")
        advanceUntilIdle()
        assertEquals("手动B", h.state.activeSessionTitle)

        api.attachHandler = {
            flowOf(
                SseStreamItem.Event(ChatEvent.Start("t1", model)),
                SseStreamItem.Event(ChatEvent.Title("临时A")),
                SseStreamItem.Event(ChatEvent.Title("正式B")),
                SseStreamItem.Event(
                    ChatEvent.Done(ChatDoneStopReason.END_TURN, emptyList(), emptyList()),
                ),
            )
        }
        chat.trySend(SseStreamItem.Failure(IOException("drop")))
        chat.close()
        advanceUntilIdle()

        assertEquals("手动B", h.state.activeSessionTitle)
        assertEquals("手动B", h.state.sessions.first { it.id == "s1" }.title)
        h.finish()
    }

    @Test
    fun `a new user operation clears the auto title lock`() = runTest {
        val api = FakeChatApi()
        api.addSession("s1")
        api.summaries[0] = api.summaries[0].copy(title = "")
        val h = harness(api)
        h.initialize()
        h.startTurn()

        val chat = api.chatChannel!!
        chat.trySend(SseStreamItem.Event(ChatEvent.Title("临时A")))
        runCurrent()
        h.controller.renameSession("s1", "手动B")
        advanceUntilIdle()
        chat.trySend(SseStreamItem.Event(ChatEvent.Title("正式B")))
        runCurrent()
        assertEquals("手动B", h.state.activeSessionTitle)

        val doneChat = chat
        api.sessionMessages["s1"] = mutableListOf(assistant("r1", ReplyStatus.DONE, "hello"))
        doneChat.trySend(
            SseStreamItem.Event(
                ChatEvent.Done(ChatDoneStopReason.END_TURN, emptyList(), emptyList()),
            ),
        )
        doneChat.close()
        advanceUntilIdle()

        h.controller.updateDraft("again")
        h.ids += listOf("u2", "r2")
        h.controller.send()
        runCurrent()
        val nextChat = api.chatChannel!!
        nextChat.trySend(SseStreamItem.Event(ChatEvent.Start("t2", model)))
        nextChat.trySend(SseStreamItem.Event(ChatEvent.Title("手动B")))
        nextChat.trySend(SseStreamItem.Event(ChatEvent.Title("正式C")))
        runCurrent()
        assertEquals("正式C", h.state.activeSessionTitle)
        h.finish()
    }

    // -----------------------------------------------------------------------
    // 重命名与删除
    // -----------------------------------------------------------------------

    @Test
    fun `rename and delete update the drawer and clear the active session`() = runTest {
        val api = FakeChatApi()
        api.addSession("s1")
        api.addSession("s2")
        val h = harness(api)
        h.initialize()

        h.controller.renameSession("s1", "New title")
        advanceUntilIdle()
        assertEquals("New title", api.renamed["s1"])
        assertEquals("New title", h.state.sessions.first { it.id == "s1" }.title)

        h.controller.selectSession("s1")
        advanceUntilIdle()
        assertEquals("s1", h.state.activeSessionId)

        h.controller.deleteSession("s1")
        advanceUntilIdle()
        assertTrue(api.deleted.contains("s1"))
        assertNull(h.state.activeSessionId)
        assertTrue(h.state.messages.isEmpty())
        assertTrue(h.state.sessions.none { it.id == "s1" })
        h.finish()
    }

    // -----------------------------------------------------------------------
    // 时间分组
    // -----------------------------------------------------------------------

    @Test
    fun `groupSessionsByTime covers all five buckets`() {
        val zone = ZoneId.of("UTC")
        val now = LocalDateTime.of(2026, 12, 1, 12, 0)
            .toInstant(ZoneOffset.UTC)
            .toEpochMilli()
        fun session(id: String, daysAgo: Long): SessionSummary {
            val time = now - daysAgo * 86_400_000L
            return SessionSummary(id, id, time, time)
        }

        val groups = groupSessionsByTime(
            sessions = listOf(
                session("today", 0),
                session("yesterday", 1),
                session("week", 3),
                session("month", 10),
                session("older", 40),
                session("older2", 41),
            ),
            nowMs = now,
            zoneId = zone,
        )

        assertEquals(
            listOf("今天", "昨天", "7 天内", "30 天内", "2026-10"),
            groups.map { it.label },
        )
        assertEquals(listOf("today"), groups[0].sessions.map { it.id })
        assertEquals(listOf("yesterday"), groups[1].sessions.map { it.id })
        assertEquals(listOf("week"), groups[2].sessions.map { it.id })
        assertEquals(listOf("month"), groups[3].sessions.map { it.id })
        assertEquals(listOf("older", "older2"), groups[4].sessions.map { it.id })
    }

    // -----------------------------------------------------------------------
    // 测试支架
    // -----------------------------------------------------------------------

    private fun configStore(): ServerConfigStore =
        ServerConfigStore(FakePreferencesDataStore(), FakeSecretCipher())

    private fun TestScope.harness(
        api: FakeChatApi,
        config: ServerConfigStore = configStore(),
    ): Harness = Harness(this, api, config, model)

    private class Harness(
        private val scope: TestScope,
        val api: FakeChatApi,
        config: ServerConfigStore,
        private val model: ModelRef,
    ) {
        val ids = ArrayDeque<String>()
        val controller = ChatSessionController(
            api = api,
            configStore = config,
            scope = scope,
            clock = { 0L },
            idGenerator = { ids.removeFirstOrNull() ?: "generated" },
            clientSettingsProvider = { ClientSettings("UTC", "en", "") },
            throttleMs = 50L,
            reconnectDelayMs = 1000L,
            maxReconnectAttempts = 5,
        )

        val state: ChatUiState get() = controller.state.value

        fun initialize() {
            controller.initialize()
            scope.advanceUntilIdle()
        }

        fun startTurn() {
            controller.selectSession("s1")
            scope.advanceUntilIdle()
            controller.updateDraft("hello")
            ids += listOf("u1", "r1")
            controller.send()
            scope.runCurrent()
            api.chatChannel!!.trySend(
                SseStreamItem.Event(ChatEvent.Start("t1", model)),
            )
            api.chatChannel!!.trySend(
                SseStreamItem.Event(ChatEvent.TextStart(0)),
            )
            scope.runCurrent()
        }

        fun assistants(): List<AssistantMessage> =
            state.messages.filterIsInstance<AssistantMessage>()

        fun replyText(): String =
            assistants().lastOrNull()?.let(ReplyReducer::getReplyText).orEmpty()

        fun replyStatus(): ReplyStatus? = assistants().lastOrNull()?.status

        /** 结束测试前取消所有子协程，避免 runTest 等待打开的 SSE。 */
        fun finish() {
            controller.reset()
            scope.advanceUntilIdle()
        }
    }

    private fun assistant(
        id: String,
        status: ReplyStatus,
        text: String,
    ): AssistantMessage = AssistantMessage(
        id = id,
        createdAt = 0,
        model = model,
        thinking = false,
        search = false,
        status = status,
        blocks = if (text.isEmpty()) emptyList() else listOf(TextPart(text)),
        replay = null,
    )

    // -----------------------------------------------------------------------
    // 假接口
    // -----------------------------------------------------------------------

    private inner class FakeChatApi : ChatApi {
        var models: ModelsResponse = ModelsResponse(
            providers = listOf(
                ProviderModels(
                    name = "p",
                    models = listOf(
                        ModelInfo("a", listOf(ReasoningLevel.LOW, ReasoningLevel.HIGH), true, true),
                    ),
                ),
            ),
            web = Availability(true),
            speech = Availability(false),
        )
        val summaries = mutableListOf<SessionSummary>()
        val sessionMessages = mutableMapOf<String, MutableList<Message>>()
        var attachHandler: (String) -> Flow<SseStreamItem> = {
            flowOf(SseStreamItem.HttpError(404, null, "no active turn"))
        }
        var chatChannel: Channel<SseStreamItem>? = null
        var attachChannel: Channel<SseStreamItem>? = null
        var stopTurnError: Throwable? = null
        var stopTurnCalls = 0
        var getSessionCalls = 0
        var listSessionsCalls = 0
        var attachCalls = 0
        var activeStreams = 0
        val renamed = mutableMapOf<String, String>()
        val deleted = mutableListOf<String>()

        fun addSession(id: String) {
            summaries += SessionSummary(id, id, 0, 0)
            sessionMessages[id] = mutableListOf()
        }

        fun openAttach(vararg events: ChatEvent): Flow<SseStreamItem> {
            val channel = Channel<SseStreamItem>(Channel.UNLIMITED)
            attachChannel = channel
            events.forEach { channel.trySend(SseStreamItem.Event(it)) }
            return channelFlow(channel)
        }

        private fun channelFlow(channel: Channel<SseStreamItem>): Flow<SseStreamItem> =
            flow {
                activeStreams += 1
                try {
                    for (item in channel) {
                        emit(item)
                    }
                } finally {
                    activeStreams -= 1
                    channel.close()
                }
            }

        override suspend fun getStatus(baseUrlOverride: String?): StatusResponse =
            StatusResponse(authRequired = false, loggedIn = true)

        override suspend fun login(
            password: String,
            baseUrlOverride: String?,
        ): LoginTokenResponse = LoginTokenResponse(token = null, expiresAt = null)

        override suspend fun getModels(): ModelsResponse = models

        override suspend fun listSessions(): List<SessionSummary> {
            listSessionsCalls += 1
            return summaries.sortedByDescending { it.updatedAt }
        }

        override suspend fun getSession(sessionId: String): JsonObject {
            getSessionCalls += 1
            val messages = sessionMessages[sessionId] ?: throw ApiException.NotFound()
            val summary = summaries.firstOrNull { it.id == sessionId }
            return buildJsonObject {
                put("id", JsonPrimitive(sessionId))
                put("title", JsonPrimitive(summary?.title ?: sessionId))
                put("createdAt", JsonPrimitive(summary?.createdAt ?: 0L))
                put("updatedAt", JsonPrimitive(summary?.updatedAt ?: 0L))
                put(
                    "messages",
                    JsonArray(
                        messages.map {
                            ProtocolJson.lenient
                                .encodeToJsonElement(Message.serializer(), it)
                                .jsonObject
                        },
                    ),
                )
            }
        }

        override suspend fun selectVersion(sessionId: String, messageId: String): JsonObject =
            error("unused")

        override suspend fun uploadFile(
            fileId: String,
            name: String,
            bytes: ByteArray,
            mimeType: String,
        ) = error("unused")

        override suspend fun downloadWorkspaceFile(
            sessionId: String,
            path: String,
        ): ByteArray = error("unused")

        override suspend fun downloadFile(fileId: String): ByteArray = error("unused")


        override fun fileUrl(fileId: String): String? = null

        override fun workspaceFileUrl(sessionId: String, path: String): String? = null

        override suspend fun renameSession(sessionId: String, title: String) {
            renamed[sessionId] = title
            val index = summaries.indexOfFirst { it.id == sessionId }
            if (index >= 0) {
                summaries[index] = summaries[index].copy(title = title)
            }
        }

        override suspend fun deleteSession(sessionId: String) {
            deleted += sessionId
            summaries.removeAll { it.id == sessionId }
            sessionMessages.remove(sessionId)
        }

        override suspend fun stopTurn(turnId: String) {
            stopTurnCalls += 1
            stopTurnError?.let { throw it }
        }

        override fun streamChat(command: ChatCommand): Flow<SseStreamItem> {
            val channel = Channel<SseStreamItem>(Channel.UNLIMITED)
            chatChannel = channel
            return channelFlow(channel)
        }

        override fun attachSessionStream(sessionId: String): Flow<SseStreamItem> {
            attachCalls += 1
            return attachHandler(sessionId)
        }
    }
}
