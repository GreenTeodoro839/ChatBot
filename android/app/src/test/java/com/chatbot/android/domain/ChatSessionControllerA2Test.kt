package com.chatbot.android.domain

import com.chatbot.android.data.ApiException
import com.chatbot.android.data.ChatApi
import com.chatbot.android.data.FakePreferencesDataStore
import com.chatbot.android.data.FakeSecretCipher
import com.chatbot.android.data.ServerConfigStore
import com.chatbot.android.data.SseStreamItem
import com.chatbot.android.data.cache.InMemorySessionCache
import java.io.IOException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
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
 * A2 新增能力的协程级测试：缓存秒开、后台同步、版本切换、重新生成、编辑提问
 * 与草稿附件。假服务端只实现控制器用到的接口。
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatSessionControllerA2Test {
    private val model = ModelRef("p", "a")

    // -----------------------------------------------------------------------
    // 缓存秒开与后台同步
    // -----------------------------------------------------------------------

    @Test
    fun `initialize hydrates cached summaries but opens a new chat before the network`() = runTest {
        val api = FakeApi()
        api.modelsGate = CompletableDeferred()
        val cache = InMemorySessionCache()
        cache.replaceSummaries(listOf(SessionSummary("s1", "缓存标题", 0, 10)))
        cache.saveSnapshot(
            "s1",
            linearSession(
                "s1",
                user("u1", "缓存提问"),
                assistant("a1", ReplyStatus.DONE, "缓存回答"),
            ),
            savedAt = 5,
        )
        val h = harness(api, cache)

        h.controller.initialize()
        runCurrent()

        assertEquals(listOf("s1"), h.state.sessions.map { it.id })
        assertEquals("缓存标题", h.state.sessions.single().title)
        assertNull("冷启动固定停在新对话", h.state.activeSessionId)
        assertTrue(h.state.messages.isEmpty())
        assertFalse(h.state.isOffline)

        api.summaries += SessionSummary("s1", "服务端标题", 0, 20)
        api.sessions["s1"] = linearSession(
            "s1",
            user("u1", "缓存提问"),
            assistant("a1", ReplyStatus.DONE, "服务端回答"),
        )
        api.modelsGate?.complete(Unit)
        advanceUntilIdle()

        assertEquals("服务端标题", h.state.sessions.single().title)
        assertNull("联网后也不自动打开最近会话", h.state.activeSessionId)
        assertTrue(h.state.messages.isEmpty())
        assertFalse(h.state.isOffline)
        h.finish()
    }

    @Test
    fun `initialize offline keeps cached summaries and stays on a new chat`() = runTest {
        val api = FakeApi()
        api.modelsError = offline()
        api.listSessionsError = offline()
        api.getSessionError = offline()
        val cache = InMemorySessionCache()
        cache.replaceSummaries(listOf(SessionSummary("s1", "缓存标题", 0, 10)))
        cache.saveSnapshot(
            "s1",
            linearSession("s1", user("u1", "问"), assistant("a1", ReplyStatus.DONE, "答")),
            savedAt = 5,
        )
        val h = harness(api, cache)

        h.controller.initialize()
        advanceUntilIdle()

        assertEquals(listOf("s1"), h.state.sessions.map { it.id })
        assertEquals("缓存标题", h.state.sessions.single().title)
        assertNull(h.state.activeSessionId)
        assertTrue(h.state.messages.isEmpty())
        assertEquals(StreamState.Idle, h.state.streamState)
        assertTrue(h.state.isOffline)
        assertNull(h.state.errorBanner)
        h.finish()
    }

    @Test
    fun `selectSession renders the cached snapshot then replaces it with the server session`() =
        runTest {
            val api = FakeApi()
            api.sessionGate = CompletableDeferred()
            api.summaries += SessionSummary("s1", "标题", 0, 10)
            api.sessions["s1"] = linearSession(
                "s1",
                user("u1", "问"),
                assistant("a1", ReplyStatus.DONE, "服务端回答"),
            )
            val cache = InMemorySessionCache()
            cache.saveSnapshot(
                "s1",
                linearSession("s1", user("u1", "问"), assistant("a1", ReplyStatus.DONE, "缓存回答")),
                savedAt = 5,
            )
            val h = harness(api, cache)
            h.initialize()
            assertNull("冷启动先停在新对话", h.state.activeSessionId)

            h.controller.selectSession("s1")
            runCurrent()

            assertEquals("s1", h.state.activeSessionId)
            assertEquals("缓存回答", h.lastAssistantText())
            assertEquals(StreamState.Idle, h.state.streamState)

            api.sessionGate?.complete(Unit)
            advanceUntilIdle()

            assertEquals("服务端回答", h.lastAssistantText())
            assertTrue(
                "服务端会话应写回缓存",
                cache.getSnapshot("s1")!!.toString().contains("服务端回答"),
            )
            h.finish()
        }

    @Test
    fun `selectSession offline keeps the cached conversation without an error banner`() = runTest {
        val api = FakeApi()
        api.modelsError = offline()
        api.listSessionsError = offline()
        api.getSessionError = offline()
        api.sessionGate = CompletableDeferred()
        val cache = InMemorySessionCache()
        cache.saveSnapshot(
            "s1",
            linearSession("s1", user("u1", "问"), assistant("a1", ReplyStatus.DONE, "缓存回答")),
            savedAt = 5,
        )
        val h = harness(api, cache)

        h.controller.initialize()
        advanceUntilIdle()
        assertNull(h.state.activeSessionId)
        assertTrue(h.state.messages.isEmpty())
        assertTrue(h.state.isOffline)

        h.controller.selectSession("s1")
        runCurrent()

        assertEquals("s1", h.state.activeSessionId)
        assertEquals("缓存回答", h.lastAssistantText())
        assertEquals(StreamState.Idle, h.state.streamState)

        api.sessionGate?.complete(Unit)
        advanceUntilIdle()

        assertTrue(h.state.isOffline)
        assertNull(h.state.errorBanner)
        h.finish()
    }

    // -----------------------------------------------------------------------
    // 版本切换
    // -----------------------------------------------------------------------

    @Test
    fun `selectVersion switches optimistically and applies the server session`() = runTest {
        val api = FakeApi()
        val json = branchedReplies()
        api.summaries += SessionSummary("s1", "标题", 0, 10)
        api.sessions["s1"] = json
        api.selectVersionGate = CompletableDeferred()
        api.selectVersionHandler = { _, messageId -> SessionTree.selectVersion(json, messageId) }
        val h = harness(api)

        h.controller.selectSession("s1")
        advanceUntilIdle()
        assertEquals("第一版", h.lastAssistantText())
        assertEquals(listOf("r2", "r1"), h.state.messageVersions["r1"]?.ids)
        assertEquals(1, h.state.messageVersions["r1"]?.index)
        assertEquals(0, h.state.messageVersions["r2"]?.index)

        h.controller.selectVersion("r2")
        runCurrent()

        assertEquals("第二版", h.lastAssistantText())
        assertEquals(1, api.selectVersionCalls)

        api.selectVersionGate?.complete(Unit)
        advanceUntilIdle()

        assertEquals("第二版", h.lastAssistantText())
        assertNotNull(api.lastSelectedMessageId)
        h.finish()
    }

    @Test
    fun `selectVersion failure restores the previous branch and shows an error`() = runTest {
        val api = FakeApi()
        val json = branchedReplies()
        api.summaries += SessionSummary("s1", "标题", 0, 10)
        api.sessions["s1"] = json
        api.selectVersionError = offline()
        val h = harness(api)

        h.controller.selectSession("s1")
        advanceUntilIdle()
        assertEquals("第一版", h.lastAssistantText())

        h.controller.selectVersion("r2")
        advanceUntilIdle()

        assertEquals("第一版", h.lastAssistantText())
        assertNotNull(h.state.errorBanner)
        assertTrue(h.state.isOffline)
        h.finish()
    }

    // -----------------------------------------------------------------------
    // 重新生成与编辑提问
    // -----------------------------------------------------------------------

    @Test
    fun `regenerate adds a sibling reply and streams it to completion`() = runTest {
        val api = FakeApi()
        api.summaries += SessionSummary("s1", "标题", 0, 10)
        api.sessions["s1"] = linearSession(
            "s1",
            user("u1", "原提问"),
            assistant("r1", ReplyStatus.DONE, "旧回答"),
        )
        val h = harness(api)
        h.initialize()
        h.controller.selectSession("s1")
        advanceUntilIdle()

        h.ids += "r2"
        h.controller.regenerate("r1")
        runCurrent()

        val command = api.commands.last() as ChatCommand.Regenerate
        assertEquals("r1", command.messageId)
        assertEquals("r2", command.replyId)
        assertEquals(listOf("u1", "r2"), h.state.messages.map { it.id })
        assertTrue(h.state.messages.last() is AssistantMessage)
        assertEquals(ReplyStatus.PENDING, (h.state.messages.last() as AssistantMessage).status)

        val chat = api.chatChannel!!
        chat.trySend(SseStreamItem.Event(ChatEvent.Start("t1", model)))
        chat.trySend(SseStreamItem.Event(ChatEvent.TextStart(0)))
        chat.trySend(SseStreamItem.Event(ChatEvent.TextDelta(0, "新回答")))
        advanceTimeBy(50)
        runCurrent()

        api.sessions["s1"] = linearSession(
            "s1",
            user("u1", "原提问"),
            assistant("r2", ReplyStatus.DONE, "新回答"),
        )
        chat.trySend(
            SseStreamItem.Event(
                ChatEvent.Done(ChatDoneStopReason.END_TURN, emptyList(), emptyList()),
            ),
        )
        chat.close()
        advanceUntilIdle()

        assertEquals(StreamState.Idle, h.state.streamState)
        assertEquals("新回答", h.lastAssistantText())
        assertEquals(ReplyStatus.DONE, h.lastAssistantStatus())
        h.finish()
    }

    @Test
    fun `regenerate failure restores the previous reply`() = runTest {
        val api = FakeApi()
        api.summaries += SessionSummary("s1", "标题", 0, 10)
        api.sessions["s1"] = linearSession(
            "s1",
            user("u1", "原提问"),
            assistant("r1", ReplyStatus.DONE, "旧回答"),
        )
        val h = harness(api)
        h.initialize()
        h.controller.selectSession("s1")
        advanceUntilIdle()

        h.ids += "r2"
        h.controller.regenerate("r1")
        runCurrent()

        api.chatChannel!!.trySend(SseStreamItem.HttpError(400, null, "bad request"))
        api.chatChannel!!.close()
        advanceUntilIdle()

        assertEquals(StreamState.Idle, h.state.streamState)
        assertEquals(listOf("u1", "r1"), h.state.messages.map { it.id })
        assertEquals("旧回答", h.lastAssistantText())
        assertNotNull(h.state.errorBanner)
        h.finish()
    }

    @Test
    fun `editQuestion keeps the original files and streams the new branch`() = runTest {
        val api = FakeApi()
        val file = FileAttachment("f1", "notes.txt", 5, isImage = false, mimeType = "text/plain")
        api.summaries += SessionSummary("s1", "标题", 0, 10)
        api.sessions["s1"] = linearSession(
            "s1",
            UserMessage(id = "u1", content = "原提问", files = listOf(file), createdAt = 0),
            assistant("r1", ReplyStatus.DONE, "旧回答"),
        )
        val h = harness(api)
        h.initialize()
        h.controller.selectSession("s1")
        advanceUntilIdle()

        h.ids += listOf("r2", "u2")
        h.controller.editQuestion("u1", " 新提问 ")
        runCurrent()

        val command = api.commands.last() as ChatCommand.Edit
        assertEquals("u1", command.messageId)
        assertEquals("新提问", command.question.content)
        assertEquals(listOf(file), command.question.files)
        val edited = h.state.messages.first() as UserMessage
        assertEquals("新提问", edited.content)
        assertEquals(listOf(file), edited.files)
        assertEquals(listOf("u2", "r2"), h.state.messages.map { it.id })

        val chat = api.chatChannel!!
        chat.trySend(SseStreamItem.Event(ChatEvent.Start("t1", model)))
        chat.trySend(SseStreamItem.Event(ChatEvent.TextStart(0)))
        chat.trySend(SseStreamItem.Event(ChatEvent.TextDelta(0, "新回答")))
        advanceTimeBy(50)
        runCurrent()

        api.sessions["s1"] = linearSession(
            "s1",
            UserMessage(id = "u2", content = "新提问", files = listOf(file), createdAt = 0),
            assistant("r2", ReplyStatus.DONE, "新回答"),
        )
        chat.trySend(
            SseStreamItem.Event(
                ChatEvent.Done(ChatDoneStopReason.END_TURN, emptyList(), emptyList()),
            ),
        )
        chat.close()
        advanceUntilIdle()

        assertEquals(StreamState.Idle, h.state.streamState)
        assertEquals("新回答", h.lastAssistantText())
        assertEquals(listOf(file), (h.state.messages.first() as UserMessage).files)
        h.finish()
    }

    @Test
    fun `editQuestion failure restores the original question and files`() = runTest {
        val api = FakeApi()
        val file = FileAttachment("f1", "notes.txt", 5, isImage = false, mimeType = "text/plain")
        api.summaries += SessionSummary("s1", "标题", 0, 10)
        api.sessions["s1"] = linearSession(
            "s1",
            UserMessage(id = "u1", content = "原提问", files = listOf(file), createdAt = 0),
            assistant("r1", ReplyStatus.DONE, "旧回答"),
        )
        val h = harness(api)
        h.initialize()
        h.controller.selectSession("s1")
        advanceUntilIdle()

        h.ids += listOf("r2", "u2")
        h.controller.editQuestion("u1", "新提问")
        runCurrent()

        api.chatChannel!!.trySend(SseStreamItem.HttpError(409, null, "busy"))
        api.chatChannel!!.close()
        advanceUntilIdle()

        assertEquals(listOf("u1", "r1"), h.state.messages.map { it.id })
        val original = h.state.messages.first() as UserMessage
        assertEquals("原提问", original.content)
        assertEquals(listOf(file), original.files)
        assertNotNull(h.state.errorBanner)
        h.finish()
    }

    @Test
    fun `selectVersion reports whether the path changed`() = runTest {
        val api = FakeApi()
        // 第一条提问有 u1、u1b 两版，u1 下面有 r1、r2 两版回答；当前选中的是 u1b → r1b。
        val json = SessionTree.appendBranch(
            original = branchedReplies(),
            parentId = null,
            messages = listOf(
                encode(user("u1b", "另一个问")),
                encode(assistant("r1b", ReplyStatus.DONE, "另一支的回答")),
            ),
        )
        api.summaries += SessionSummary("s1", "标题", 0, 10)
        api.sessions["s1"] = json
        api.selectVersionGate = CompletableDeferred()
        api.selectVersionHandler = { _, messageId -> SessionTree.selectVersion(json, messageId) }
        val h = harness(api)
        h.controller.selectSession("s1")
        advanceUntilIdle()
        assertEquals("另一支的回答", h.lastAssistantText())

        // 不在会话里的消息，或者它的父节点不在当前路径上（另一条提问下面的回答）：什么也不做。
        assertFalse(h.controller.selectVersion("missing"))
        assertFalse(h.controller.selectVersion("r1"))
        assertEquals(0, api.selectVersionCalls)

        assertTrue(h.controller.selectVersion("u1"))
        assertEquals("第一版", h.lastAssistantText())

        api.selectVersionGate?.complete(Unit)
        advanceUntilIdle()
        assertEquals("第一版", h.lastAssistantText())
        h.finish()
    }

    @Test
    fun `version switch regenerate and edit are refused while a turn is running`() = runTest {
        val api = FakeApi()
        api.summaries += SessionSummary("s1", "标题", 0, 10)
        api.sessions["s1"] = linearSession(
            "s1",
            user("u1", "原提问"),
            assistant("r1", ReplyStatus.DONE, "旧回答"),
        )
        val h = harness(api)
        h.initialize()
        h.controller.selectSession("s1")
        advanceUntilIdle()

        h.ids += "r2"
        assertTrue(h.controller.regenerate("r1"))
        runCurrent()

        assertFalse(h.controller.selectVersion("r1"))
        assertFalse(h.controller.regenerate("r1"))
        assertFalse(h.controller.editQuestion("u1", "新提问"))
        assertEquals("被拒绝的操作不该发请求", 0, api.selectVersionCalls)
        h.finish()
    }

    @Test
    fun `regenerate and editQuestion report whether they were accepted`() = runTest {
        val api = FakeApi()
        api.summaries += SessionSummary("s1", "标题", 0, 10)
        api.sessions["s1"] = linearSession(
            "s1",
            user("u1", "原提问"),
            assistant("r1", ReplyStatus.DONE, "旧回答"),
        )
        val h = harness(api)
        h.initialize()
        h.controller.selectSession("s1")
        advanceUntilIdle()

        // 拿提问的 id 重新生成、拿回答的 id 编辑提问、找不到的消息：都不受理。
        assertFalse(h.controller.regenerate("u1"))
        assertFalse(h.controller.editQuestion("r1", "新提问"))
        assertFalse(h.controller.editQuestion("missing", "新提问"))
        // 空白的新提问不发。
        assertFalse(h.controller.editQuestion("u1", "   "))

        h.ids += "r2"
        assertTrue(h.controller.regenerate("r1"))
        h.finish()
    }

    // -----------------------------------------------------------------------
    // 草稿附件
    // -----------------------------------------------------------------------

    @Test
    fun `send waits for uploads and carries the uploaded file`() = runTest {
        val api = FakeApi()
        api.uploadGate = CompletableDeferred()
        api.summaries += SessionSummary("s1", "标题", 0, 10)
        api.sessions["s1"] = linearSession("s1")
        val h = harness(api)
        h.initialize()
        h.controller.selectSession("s1")
        advanceUntilIdle()

        h.ids += "f1"
        h.controller.addAttachment(
            name = "photo.png",
            mimeType = "image/png",
            isImage = true,
            bytesProvider = { byteArrayOf(1, 2, 3) },
            localPreviewPath = "/tmp/photo.png",
        )
        runCurrent()

        assertEquals(1, h.state.draftAttachments.size)
        assertEquals(AttachmentUploadState.Uploading, h.state.draftAttachments.single().uploadState)
        assertFalse("上传中不能发送", h.state.canSend)

        api.uploadGate?.complete(Unit)
        advanceUntilIdle()

        val draft = h.state.draftAttachments.single()
        assertEquals(AttachmentUploadState.Done, draft.uploadState)
        assertEquals(3L, draft.size)
        assertEquals("/tmp/photo.png", draft.localPreviewPath)
        assertTrue(h.state.canSend)
        assertEquals("photo.png", api.uploads.single().name)
        assertEquals("image/png", api.uploads.single().mimeType)

        h.ids += listOf("u1", "r1")
        h.controller.send()
        runCurrent()

        val sent = h.state.messages.first() as UserMessage
        assertEquals("", sent.content)
        assertEquals(
            listOf(FileAttachment("f1", "photo.png", 3, isImage = true, mimeType = "image/png")),
            sent.files,
        )
        assertTrue(h.state.draftAttachments.isEmpty())

        api.chatChannel!!.trySend(SseStreamItem.HttpError(409, null, "busy"))
        api.chatChannel!!.close()
        advanceUntilIdle()

        assertEquals("回滚后草稿附件应恢复", 1, h.state.draftAttachments.size)
        assertEquals(AttachmentUploadState.Done, h.state.draftAttachments.single().uploadState)
        h.finish()
    }

    @Test
    fun `failed upload retries and non retryable statuses stay failed`() = runTest {
        val api = FakeApi()
        api.summaries += SessionSummary("s1", "标题", 0, 10)
        api.sessions["s1"] = linearSession("s1")
        val h = harness(api)
        h.initialize()
        h.controller.selectSession("s1")
        advanceUntilIdle()

        api.uploadError = offline()
        h.ids += "f1"
        h.controller.addAttachment("a.txt", "text/plain", false, { "hello".toByteArray() })
        advanceUntilIdle()

        val failed = h.state.draftAttachments.single().uploadState
        assertTrue(failed is AttachmentUploadState.Failed)
        assertTrue((failed as AttachmentUploadState.Failed).retryable)

        api.uploadError = null
        h.controller.retryAttachment("f1")
        advanceUntilIdle()

        assertEquals(AttachmentUploadState.Done, h.state.draftAttachments.single().uploadState)
        assertEquals(2, api.uploads.size)

        api.uploadError = ApiException.Http(413, null, "too large")
        h.ids += "f2"
        h.controller.addAttachment("big.bin", "application/octet-stream", false, { ByteArray(8) })
        advanceUntilIdle()

        val rejected = h.state.draftAttachments.last().uploadState
        assertTrue(rejected is AttachmentUploadState.Failed)
        assertFalse((rejected as AttachmentUploadState.Failed).retryable)

        h.controller.retryAttachment("f2")
        advanceUntilIdle()
        assertEquals("不可重试的失败不应再发请求", 3, api.uploads.size)

        h.controller.removeAttachment("f2")
        assertEquals(1, h.state.draftAttachments.size)
        h.finish()
    }

    // -----------------------------------------------------------------------
    // 恢复联网
    // -----------------------------------------------------------------------

    @Test
    fun `retrySync clears the offline flag and refreshes sessions`() = runTest {
        val api = FakeApi()
        api.modelsError = offline()
        api.listSessionsError = offline()
        api.getSessionError = offline()
        val cache = InMemorySessionCache()
        cache.saveSnapshot(
            "s1",
            linearSession("s1", user("u1", "问"), assistant("a1", ReplyStatus.DONE, "缓存回答")),
            savedAt = 1,
        )
        val h = harness(api, cache)
        h.controller.initialize()
        advanceUntilIdle()
        assertTrue(h.state.isOffline)
        assertNull(h.state.activeSessionId)

        h.controller.selectSession("s1")
        advanceUntilIdle()
        assertEquals("缓存回答", h.lastAssistantText())

        api.modelsError = null
        api.listSessionsError = null
        api.getSessionError = null
        api.summaries += SessionSummary("s1", "标题", 0, 10)
        api.sessions["s1"] = linearSession(
            "s1",
            user("u1", "问"),
            assistant("a1", ReplyStatus.DONE, "服务端回答"),
        )
        h.controller.retrySync()
        advanceUntilIdle()

        assertFalse(h.state.isOffline)
        assertEquals("服务端回答", h.lastAssistantText())
        assertEquals(listOf("s1"), h.state.sessions.map { it.id })
        h.finish()
    }

    // -----------------------------------------------------------------------
    // 测试支架
    // -----------------------------------------------------------------------

    private fun offline(): ApiException.Network = ApiException.Network(IOException("offline"))

    private fun TestScope.harness(
        api: FakeApi,
        cache: InMemorySessionCache = InMemorySessionCache(),
    ): Harness = Harness(this, api, cache)

    private class Harness(
        private val scope: TestScope,
        private val api: FakeApi,
        private val cache: InMemorySessionCache,
    ) {
        val ids = ArrayDeque<String>()

        val controller = ChatSessionController(
            api = api,
            configStore = ServerConfigStore(FakePreferencesDataStore(), FakeSecretCipher()),
            scope = scope,
            clock = { 0L },
            idGenerator = { ids.removeFirstOrNull() ?: "generated" },
            clientSettingsProvider = { ClientSettings("UTC", "en", "") },
            throttleMs = 50L,
            reconnectDelayMs = 1000L,
            maxReconnectAttempts = 2,
            cache = cache,
        )

        val state: ChatUiState get() = controller.state.value

        fun initialize() {
            controller.initialize()
            scope.advanceUntilIdle()
        }

        fun lastAssistantText(): String =
            state.messages.filterIsInstance<AssistantMessage>().lastOrNull()
                ?.let(ReplyReducer::getReplyText)
                .orEmpty()

        fun lastAssistantStatus(): ReplyStatus? =
            state.messages.filterIsInstance<AssistantMessage>().lastOrNull()?.status

        /** 结束测试前取消所有子协程，避免 runTest 等待打开的 SSE。 */
        fun finish() {
            controller.reset()
            scope.advanceUntilIdle()
        }
    }

    // -----------------------------------------------------------------------
    // 假接口
    // -----------------------------------------------------------------------

    private inner class FakeApi : ChatApi {
        var modelsError: Throwable? = null
        var listSessionsError: Throwable? = null
        var getSessionError: Throwable? = null
        var uploadError: Throwable? = null
        var selectVersionError: Throwable? = null
        var modelsGate: CompletableDeferred<Unit>? = null
        var sessionGate: CompletableDeferred<Unit>? = null
        var uploadGate: CompletableDeferred<Unit>? = null
        var selectVersionGate: CompletableDeferred<Unit>? = null

        val summaries = mutableListOf<SessionSummary>()
        val sessions = mutableMapOf<String, JsonObject>()
        val uploads = mutableListOf<Uploaded>()
        val commands = mutableListOf<ChatCommand>()

        var chatChannel: Channel<SseStreamItem>? = null
        var attachHandler: (String) -> Flow<SseStreamItem> = {
            flowOf(SseStreamItem.HttpError(404, null, "no active turn"))
        }
        var selectVersionHandler: ((String, String) -> JsonObject)? = null
        var selectVersionCalls = 0
        var lastSelectedMessageId: String? = null

        override suspend fun getStatus(baseUrlOverride: String?): StatusResponse =
            StatusResponse(authRequired = false, loggedIn = true)

        override suspend fun login(
            password: String,
            baseUrlOverride: String?,
        ): LoginTokenResponse = LoginTokenResponse(token = null, expiresAt = null)

        override suspend fun getModels(): ModelsResponse {
            modelsGate?.await()
            modelsError?.let { throw it }
            return MODELS
        }

        override suspend fun listSessions(): List<SessionSummary> {
            listSessionsError?.let { throw it }
            return summaries.sortedByDescending { it.updatedAt }
        }

        override suspend fun getSession(sessionId: String): JsonObject {
            sessionGate?.await()
            getSessionError?.let { throw it }
            return sessions[sessionId] ?: throw ApiException.NotFound()
        }

        override suspend fun selectVersion(sessionId: String, messageId: String): JsonObject {
            selectVersionCalls += 1
            lastSelectedMessageId = messageId
            selectVersionGate?.await()
            selectVersionError?.let { throw it }
            return selectVersionHandler?.invoke(sessionId, messageId)
                ?: throw IllegalStateException("selectVersionHandler 未设置")
        }

        override suspend fun renameSession(sessionId: String, title: String) = Unit

        override suspend fun deleteSession(sessionId: String) {
            sessions.remove(sessionId)
        }

        override suspend fun uploadFile(
            fileId: String,
            name: String,
            bytes: ByteArray,
            mimeType: String,
        ) {
            uploads += Uploaded(fileId, name, mimeType, bytes)
            uploadGate?.await()
            uploadError?.let { throw it }
        }

        override suspend fun downloadWorkspaceFile(
            sessionId: String,
            path: String,
        ): ByteArray = error("unused")

        override suspend fun downloadFile(fileId: String): ByteArray = error("unused")


        override fun fileUrl(fileId: String): String? = null

        override fun workspaceFileUrl(sessionId: String, path: String): String? = null

        override suspend fun stopTurn(turnId: String) = Unit

        override fun streamChat(command: ChatCommand): Flow<SseStreamItem> {
            commands += command
            val channel = Channel<SseStreamItem>(Channel.UNLIMITED)
            chatChannel = channel
            return flow {
                try {
                    for (item in channel) {
                        emit(item)
                    }
                } finally {
                    channel.close()
                }
            }
        }

        override fun attachSessionStream(sessionId: String): Flow<SseStreamItem> =
            attachHandler(sessionId)
    }

    data class Uploaded(
        val id: String,
        val name: String,
        val mimeType: String,
        val bytes: ByteArray,
    )

    // -----------------------------------------------------------------------
    // 会话 JSON 构造
    // -----------------------------------------------------------------------

    private fun linearSession(id: String, vararg messages: Message): JsonObject =
        SessionTree.normalizeSession(
            buildJsonObject {
                put("id", JsonPrimitive(id))
                put("title", JsonPrimitive("标题"))
                put("createdAt", JsonPrimitive(0))
                put("updatedAt", JsonPrimitive(0))
                put(
                    "messages",
                    JsonArray(messages.map { encode(it) }),
                )
            },
        )

    /** u1 下有 r1、r2 两个回答，当前选中第一版。 */
    private fun branchedReplies(): JsonObject {
        val linear = linearSession(
            "s1",
            user("u1", "问"),
            assistant("r2", ReplyStatus.DONE, "第二版"),
        )
        return SessionTree.appendBranch(
            original = linear,
            parentId = "u1",
            messages = listOf(encode(assistant("r1", ReplyStatus.DONE, "第一版"))),
        )
    }

    private fun user(id: String, content: String): UserMessage =
        UserMessage(id = id, content = content, files = emptyList(), createdAt = 0)

    private fun assistant(id: String, status: ReplyStatus, text: String): AssistantMessage =
        AssistantMessage(
            id = id,
            createdAt = 0,
            model = model,
            thinking = false,
            search = false,
            status = status,
            blocks = if (text.isEmpty()) emptyList() else listOf(TextPart(text)),
            replay = null,
        )

    private fun encode(message: Message): JsonObject =
        ProtocolJson.lenient
            .encodeToJsonElement(Message.serializer(), message)
            .jsonObject

    private companion object {
        val MODELS = ModelsResponse(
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
    }
}
