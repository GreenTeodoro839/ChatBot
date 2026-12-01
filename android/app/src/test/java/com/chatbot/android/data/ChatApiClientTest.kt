package com.chatbot.android.data

import com.chatbot.android.domain.ChatCommand
import com.chatbot.android.domain.ChatDoneStopReason
import com.chatbot.android.domain.ChatEvent
import com.chatbot.android.domain.ClientSettings
import com.chatbot.android.domain.LoginTokenResponse
import com.chatbot.android.domain.ModelRef
import com.chatbot.android.domain.ReasoningLevel
import com.chatbot.android.domain.StatusResponse
import com.chatbot.android.domain.ToolSettings
import com.chatbot.android.domain.UserMessage
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlinx.coroutines.flow.filterIsInstance
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class ChatApiClientTest {
    private lateinit var server: TestHttpServer
    private lateinit var configStore: ServerConfigStore
    private lateinit var client: OkHttpClient
    private lateinit var api: OkHttpChatApiClient

    @Before
    fun setUp() {
        server = TestHttpServer()
        configStore = ServerConfigStore(FakePreferencesDataStore(), FakeSecretCipher())
        client = OkHttpClient.Builder()
            .addInterceptor(
                AuthInterceptor(
                    tokenProvider = { configStore.current.token },
                    onUnauthorized = {},
                    baseUrlProvider = { configStore.current.baseUrl },
                ),
            )
            .build()
        api = OkHttpChatApiClient(configStore, client)
        runBlocking {
            configStore.setServerUrl(server.baseUrl)
            configStore.setToken("tok")
        }
    }

    @After
    fun tearDown() {
        server.close()
    }

    // -----------------------------------------------------------------------
    // 状态与登录
    // -----------------------------------------------------------------------

    @Test
    fun `getStatus parses the response and sends the bearer token`() = runBlocking {
        var authorization: String? = null
        var method: String? = null
        server.handle("/api/status") { exchange ->
            authorization = exchange.header("Authorization")
            method = exchange.method
            exchange.respondJson(200, """{"authRequired":true,"loggedIn":true}""")
        }

        val status = api.getStatus()

        assertEquals(StatusResponse(authRequired = true, loggedIn = true), status)
        assertEquals("Bearer tok", authorization)
        assertEquals("GET", method)
    }

    @Test
    fun `getStatus uses baseUrlOverride before the url is saved`() = runBlocking {
        server.handle("/api/status") { exchange ->
            exchange.respondJson(200, """{"authRequired":false,"loggedIn":true}""")
        }
        val emptyStore = ServerConfigStore(FakePreferencesDataStore(), FakeSecretCipher())
        val overrideApi = OkHttpChatApiClient(emptyStore, client)

        val status = overrideApi.getStatus(baseUrlOverride = "${server.baseUrl}/")

        assertEquals(StatusResponse(authRequired = false, loggedIn = true), status)
    }

    @Test
    fun `requests without a configured server throw NotConfigured`() = runBlocking {
        val emptyApi = OkHttpChatApiClient(
            ServerConfigStore(FakePreferencesDataStore(), FakeSecretCipher()),
            client,
        )

        val error = runCatching { emptyApi.getModels() }.exceptionOrNull()

        assertTrue("实际异常：$error", error is ApiException.NotConfigured)
    }

    @Test
    fun `login requests a bearer token with the documented headers and body`() = runBlocking {
        var method: String? = null
        var authMode: String? = null
        var authorization: String? = null
        var body: String? = null
        server.handle("/api/auth/login") { exchange ->
            method = exchange.method
            authMode = exchange.header("X-Auth-Mode")
            authorization = exchange.header("Authorization")
            body = exchange.readText()
            exchange.respondJson(
                200,
                """{"token":"new-token","expiresAt":1798531200000}""",
            )
        }

        val token = api.login("correct horse")

        assertEquals(LoginTokenResponse(token = "new-token", expiresAt = 1798531200000), token)
        assertEquals("POST", method)
        assertEquals("bearer", authMode)
        assertNull("登录请求不应该带旧令牌", authorization)
        assertTrue("请求体缺少 password：$body", body!!.contains("\"password\":\"correct horse\""))
        assertTrue("请求体缺少 mode：$body", body!!.contains("\"mode\":\"bearer\""))
    }

    @Test
    fun `login wrong password maps to Unauthorized`() = runBlocking {
        server.handle("/api/auth/login") { exchange ->
            exchange.respondJson(401, """{"error":{"message":"口令错误"}}""")
        }

        val error = runCatching { api.login("wrong") }.exceptionOrNull()

        assertTrue("实际异常：$error", error is ApiException.Unauthorized)
        assertEquals("口令错误", error?.message)
    }

    @Test
    fun `login rate limit maps to RateLimited`() = runBlocking {
        server.handle("/api/auth/login") { exchange ->
            exchange.respondJson(429, """{"error":{"message":"尝试次数过多"}}""")
        }

        val error = runCatching { api.login("wrong") }.exceptionOrNull()

        assertTrue("实际异常：$error", error is ApiException.RateLimited)
        assertEquals("尝试次数过多", error?.message)
    }

    // -----------------------------------------------------------------------
    // 只读与写接口
    // -----------------------------------------------------------------------

    @Test
    fun `getModels parses providers and availability`() = runBlocking {
        server.handle("/api/models") { exchange ->
            exchange.respondJson(
                200,
                """
                {
                  "providers": [
                    {
                      "name": "DeepSeek",
                      "models": [
                        {"name":"Flash","levels":["low","medium","high"],"canDisable":true,"available":true}
                      ]
                    }
                  ],
                  "web": {"available": true},
                  "speech": {"available": false}
                }
                """.trimIndent(),
            )
        }

        val models = api.getModels()

        assertEquals(1, models.providers.size)
        assertEquals("DeepSeek", models.providers[0].name)
        assertEquals("Flash", models.providers[0].models[0].name)
        assertEquals(
            listOf(ReasoningLevel.LOW, ReasoningLevel.MEDIUM, ReasoningLevel.HIGH),
            models.providers[0].models[0].levels,
        )
        assertTrue(models.web.available)
        assertFalse(models.speech.available)
    }

    @Test
    fun `listSessions unwraps the sessions array`() = runBlocking {
        server.handle("/api/sessions") { exchange ->
            exchange.respondJson(
                200,
                """{"sessions":[{"id":"s1","title":"第一课","createdAt":1,"updatedAt":2}]}""",
            )
        }

        val sessions = api.listSessions()

        assertEquals(1, sessions.size)
        assertEquals("s1", sessions[0].id)
        assertEquals("第一课", sessions[0].title)
    }

    @Test
    fun `getSession normalizes the stored session`() = runBlocking {
        server.handle("/api/sessions") { exchange ->
            exchange.respondJson(
                200,
                """
                {
                  "id":"s1","title":"t","createdAt":1,"updatedAt":2,
                  "messages":[
                    {"id":"u1","role":"user","content":"hi","files":[],"createdAt":1}
                  ]
                }
                """.trimIndent(),
            )
        }

        val session = api.getSession("s1")

        assertEquals("u1", session["rootMessageId"]!!.jsonPrimitive.content)
    }

    @Test
    fun `renameSession patches the title`() = runBlocking {
        var method: String? = null
        var body: String? = null
        server.handle("/api/sessions") { exchange ->
            method = exchange.method
            body = exchange.readText()
            exchange.respondEmpty(204)
        }

        api.renameSession("s1", "新标题")

        assertEquals("PATCH", method)
        assertTrue("请求体：$body", body!!.contains("\"title\":\"新标题\""))
    }

    @Test
    fun `deleteSession sends DELETE`() = runBlocking {
        var method: String? = null
        server.handle("/api/sessions") { exchange ->
            method = exchange.method
            exchange.respondEmpty(204)
        }

        api.deleteSession("s1")

        assertEquals("DELETE", method)
    }

    @Test
    fun `stopTurn posts to the turn stop endpoint`() = runBlocking {
        var path: String? = null
        var method: String? = null
        server.handle("/api/chat") { exchange ->
            path = exchange.path
            method = exchange.method
            exchange.respondEmpty(204)
        }

        api.stopTurn("turn-1")

        assertEquals("/api/chat/turn-1/stop", path)
        assertEquals("POST", method)
    }

    @Test
    fun `non 2xx responses map to typed exceptions`() = runBlocking {
        server.handle("/api/sessions") { exchange ->
            exchange.respondJson(404, """{"error":{"message":"会话不存在"}}""")
        }
        val notFound = runCatching { api.getSession("missing") }.exceptionOrNull()
        assertTrue("实际异常：$notFound", notFound is ApiException.NotFound)
        assertEquals("会话不存在", notFound?.message)
    }

    // -----------------------------------------------------------------------
    // A2：版本切换、附件与工作区文件
    // -----------------------------------------------------------------------

    @Test
    fun `selectVersion posts the message id and normalizes the response`() = runBlocking {
        var method: String? = null
        var path: String? = null
        var body: String? = null
        server.handle("/api/sessions") { exchange ->
            method = exchange.method
            path = exchange.path
            body = exchange.readText()
            exchange.respondJson(
                200,
                """
                {
                  "id":"s1","title":"t","createdAt":1,"updatedAt":2,
                  "messages":[
                    {"id":"u1","role":"user","content":"hi","files":[],"createdAt":1},
                    {"id":"a1","role":"assistant","status":"done","blocks":[],"createdAt":1}
                  ]
                }
                """.trimIndent(),
            )
        }

        val session = api.selectVersion("s1", "a1")

        assertEquals("POST", method)
        assertEquals("/api/sessions/s1/select", path)
        assertTrue("请求体：$body", body!!.contains("\"messageId\":\"a1\""))
        assertEquals("u1", session["rootMessageId"]!!.jsonPrimitive.content)
    }

    @Test
    fun `uploadFile sends raw bytes with the encoded name and mime type`() = runBlocking {
        var method: String? = null
        var path: String? = null
        var fileName: String? = null
        var contentType: String? = null
        var body: String? = null
        server.handle("/api/files") { exchange ->
            method = exchange.method
            path = exchange.path
            fileName = exchange.header("X-File-Name")
            contentType = exchange.header("Content-Type")
            body = exchange.readText()
            exchange.respondEmpty(204)
        }

        api.uploadFile(
            fileId = "f1",
            name = "新 图.txt",
            bytes = "hello".toByteArray(Charsets.UTF_8),
            mimeType = "text/plain",
        )

        assertEquals("PUT", method)
        assertEquals("/api/files/f1", path)
        assertEquals("%E6%96%B0%20%E5%9B%BE.txt", fileName)
        assertEquals("text/plain", contentType)
        assertEquals("hello", body)
    }

    @Test
    fun `downloadWorkspaceFile requests the path as a query parameter`() = runBlocking {
        var requestedPath: String? = null
        server.handle("/api/workspaces/s1/file") { exchange ->
            requestedPath = ("http://x" + exchange.path).toHttpUrl().queryParameter("path")
            exchange.respondJson(200, "file-bytes")
        }

        val bytes = api.downloadWorkspaceFile("s1", "charts/plot.png")

        assertEquals("charts/plot.png", requestedPath)
        assertEquals("file-bytes", bytes.toString(Charsets.UTF_8))
    }

    @Test
    fun `downloadFile requests the attachment with the bearer token`() = runBlocking {
        var authorization: String? = null
        var method: String? = null
        server.handle("/api/files/f1") { exchange ->
            authorization = exchange.header("Authorization")
            method = exchange.method
            exchange.respondJson(200, "file-bytes")
        }

        val bytes = api.downloadFile("f1")

        assertEquals("GET", method)
        assertEquals("Bearer tok", authorization)
        assertEquals("file-bytes", bytes.toString(Charsets.UTF_8))
    }

    @Test
    fun `downloadWorkspaceFile maps errors to typed exceptions`() = runBlocking {
        server.handle("/api/workspaces/s1/file") { exchange ->
            exchange.respondJson(404, """{"error":{"message":"文件不存在"}}""")
        }

        val error = runCatching { api.downloadWorkspaceFile("s1", "missing.txt") }
            .exceptionOrNull()

        assertTrue("实际异常：$error", error is ApiException.NotFound)
        assertEquals("文件不存在", error?.message)
    }

    @Test
    fun `url builders produce bearer friendly absolute urls`() {
        assertEquals("${server.baseUrl}/api/files/f1", api.fileUrl("f1"))

        val workspace = api.workspaceFileUrl("s1", "charts/plot.png")!!.toHttpUrl()
        assertEquals("${server.baseUrl}/api/workspaces/s1/file", workspace.toString().substringBefore('?'))
        assertEquals("charts/plot.png", workspace.queryParameter("path"))
    }

    @Test
    fun `url builders return null before a server is configured`() {
        val emptyApi = OkHttpChatApiClient(
            ServerConfigStore(FakePreferencesDataStore(), FakeSecretCipher()),
            client,
        )

        assertNull(emptyApi.fileUrl("f1"))
        assertNull(emptyApi.workspaceFileUrl("s1", "a.txt"))
    }

    // -----------------------------------------------------------------------
    // SSE
    // -----------------------------------------------------------------------

    @Test
    fun `streamChat decodes events and reports a clean close`() = runBlocking {
        var body: String? = null
        var contentType: String? = null
        server.handle("/api/chat") { exchange ->
            body = exchange.readText()
            contentType = exchange.header("Content-Type")
            exchange.respondSse(
                listOf(
                    "data: {\"type\":\"start\",\"turnId\":\"t1\",\"model\":{\"provider\":\"DeepSeek\",\"name\":\"Flash\"}}\n\n",
                    ": heartbeat\n\n",
                    "data: {\"type\":\"thinking_delta\",\"index\":0,\"delta\":\"想\"}\n\n",
                    "data: {\"type\":\"text_delta\",\"index\":1,\"delta\":\"你好\"}\n\n",
                    "data: {\"type\":\"future_event\",\"index\":2}\n\n",
                    "data: {\"type\":\"done\",\"stopReason\":\"end_turn\",\"replay\":[],\"files\":[]}\n\n",
                ),
            )
        }

        val items = withTimeout(TIMEOUT_MS) { api.streamChat(command()).toList() }

        assertEquals(
            listOf(
                SseStreamItem.Event(
                    ChatEvent.Start("t1", ModelRef("DeepSeek", "Flash")),
                ),
                SseStreamItem.Event(ChatEvent.ThinkingDelta(index = 0, delta = "想")),
                SseStreamItem.Event(ChatEvent.TextDelta(index = 1, delta = "你好")),
                SseStreamItem.Event(ChatEvent.Unknown),
                SseStreamItem.Event(
                    ChatEvent.Done(
                        stopReason = ChatDoneStopReason.END_TURN,
                        replay = emptyList(),
                        files = emptyList(),
                    ),
                ),
                SseStreamItem.Closed,
            ),
            items,
        )
        assertTrue("请求体缺少 op：$body", body!!.contains("\"op\":\"send\""))
        assertTrue("Content-Type：$contentType", contentType!!.startsWith("application/json"))
    }

    @Test
    fun `attachSessionStream reads the session stream`() = runBlocking {
        var path: String? = null
        var accept: String? = null
        server.handle("/api/sessions") { exchange ->
            path = exchange.path
            accept = exchange.header("Accept")
            exchange.respondSse(
                listOf(
                    "data: {\"type\":\"text_delta\",\"index\":0,\"delta\":\"续\"}\n\n",
                    "data: {\"type\":\"done\",\"stopReason\":\"max_tokens\",\"replay\":[],\"files\":[]}\n\n",
                ),
            )
        }

        val items = withTimeout(TIMEOUT_MS) { api.attachSessionStream("s1").toList() }

        assertEquals("/api/sessions/s1/stream", path)
        assertEquals("text/event-stream", accept)
        assertEquals(
            listOf(
                SseStreamItem.Event(ChatEvent.TextDelta(index = 0, delta = "续")),
                SseStreamItem.Event(
                    ChatEvent.Done(
                        stopReason = ChatDoneStopReason.MAX_TOKENS,
                        replay = emptyList(),
                        files = emptyList(),
                    ),
                ),
                SseStreamItem.Closed,
            ),
            items,
        )
    }

    @Test
    fun `attachSessionStream reports 404 before the stream opens`() = runBlocking {
        server.handle("/api/sessions") { exchange ->
            exchange.respondJson(404, """{"error":{"message":"没有进行中的一轮"}}""")
        }

        val items = withTimeout(TIMEOUT_MS) { api.attachSessionStream("s1").toList() }

        assertEquals(
            listOf(SseStreamItem.HttpError(404, null, "没有进行中的一轮")),
            items,
        )
    }

    @Test
    fun `attachSessionStream reports 409 with the server message`() = runBlocking {
        server.handle("/api/sessions") { exchange ->
            exchange.respondJson(409, """{"error":{"message":"这个会话正在生成"}}""")
        }

        val items = withTimeout(TIMEOUT_MS) { api.attachSessionStream("s1").toList() }

        assertEquals(
            listOf(SseStreamItem.HttpError(409, null, "这个会话正在生成")),
            items,
        )
    }

    @Test
    fun `attachSessionStream reports an unauthorized status`() = runBlocking {
        server.handle("/api/sessions") { exchange ->
            exchange.respondJson(401, """{"error":{"message":"需要登录"}}""")
        }

        val items = withTimeout(TIMEOUT_MS) { api.attachSessionStream("s1").toList() }

        assertEquals(
            listOf(SseStreamItem.HttpError(401, null, "需要登录")),
            items,
        )
    }

    @Test
    fun `an abrupt disconnect becomes a Failure`() = runBlocking {
        val socket = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val writer = thread(isDaemon = true, name = "abrupt-sse-server") {
            try {
                socket.accept().use { connection ->
                    val reader = connection.getInputStream().bufferedReader()
                    while (true) {
                        val line = reader.readLine() ?: break
                        if (line.isEmpty()) {
                            break
                        }
                    }
                    val out = connection.getOutputStream()
                    out.write(
                        (
                            "HTTP/1.1 200 OK\r\n" +
                                "Content-Type: text/event-stream\r\n" +
                                "Content-Length: 4096\r\n" +
                                "\r\n" +
                                "data: {\"type\":\"start\",\"turnId\":\"t1\"," +
                                "\"model\":{\"provider\":\"p\",\"name\":\"n\"}}\n\n"
                        ).toByteArray(Charsets.UTF_8),
                    )
                    out.flush()
                    // 声明了 4096 字节却提前 RST，客户端应看到读取失败而不是正常 EOF。
                    connection.setSoLinger(true, 0)
                }
            } finally {
                runCatching { socket.close() }
            }
        }
        val abruptApi = apiFor("http://127.0.0.1:${socket.localPort}")

        val items = withTimeout(TIMEOUT_MS) { abruptApi.attachSessionStream("s1").toList() }
        writer.join(TimeUnit.SECONDS.toMillis(5))

        assertTrue("实际收到：$items", items.last() is SseStreamItem.Failure)
    }

    @Test
    fun `cancelling the flow closes the http stream`() = runBlocking {
        val streamClosed = CountDownLatch(1)
        server.handle("/api/sessions") { exchange ->
            exchange.beginSse()
            try {
                repeat(500) { index ->
                    exchange.writeSse(
                        "data: {\"type\":\"text_delta\",\"index\":0,\"delta\":\"$index\"}\n\n",
                    )
                    Thread.sleep(20)
                }
            } catch (e: IOException) {
                streamClosed.countDown()
            }
        }

        val first = withTimeout(TIMEOUT_MS) {
            api.attachSessionStream("s1").filterIsInstance<SseStreamItem.Event>().first()
        }
        assertTrue(first.event is ChatEvent.TextDelta)

        assertTrue(
            "取消 Flow 后底层 HTTP 流应立即关闭",
            streamClosed.await(TIMEOUT_MS, TimeUnit.MILLISECONDS),
        )
    }

    // -----------------------------------------------------------------------

    private suspend fun apiFor(baseUrl: String): OkHttpChatApiClient {
        val store = ServerConfigStore(FakePreferencesDataStore(), FakeSecretCipher())
        store.setServerUrl(baseUrl)
        store.setToken("tok")
        return OkHttpChatApiClient(store, client)
    }

    private fun command(): ChatCommand = ChatCommand.Send(
        model = ModelRef("DeepSeek", "Flash"),
        reasoning = ReasoningLevel.OFF,
        tools = ToolSettings(web = false),
        client = ClientSettings(
            timeZone = "Asia/Shanghai",
            locale = "zh-CN",
            reminder = "2026-12-01,星期二,,Android,中文",
        ),
        sessionId = "s1",
        replyId = "r1",
        question = UserMessage(
            id = "u1",
            content = "你好",
            files = emptyList(),
            createdAt = 1,
        ),
    )

    private companion object {
        const val TIMEOUT_MS = 10_000L
    }
}
