package com.chatbot.android.data

import com.chatbot.android.domain.ApiError
import com.chatbot.android.domain.ApiErrorBody
import com.chatbot.android.domain.ChatCommand
import com.chatbot.android.domain.ChatErrorKind
import com.chatbot.android.domain.ChatEvent
import com.chatbot.android.domain.LoginMode
import com.chatbot.android.domain.LoginRequest
import com.chatbot.android.domain.LoginTokenResponse
import com.chatbot.android.domain.ModelsResponse
import com.chatbot.android.domain.ProtocolJson
import com.chatbot.android.domain.RenameSessionRequest
import com.chatbot.android.domain.SelectVersionRequest
import com.chatbot.android.domain.SessionSummary
import com.chatbot.android.domain.SessionTree
import com.chatbot.android.domain.SessionsResponse
import com.chatbot.android.domain.StatusResponse
import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.buffer
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.sse.EventSource
import okhttp3.sse.EventSourceListener
import okhttp3.sse.EventSources

/** SSE 流的每一项。非 2xx 在开流之前以 [HttpError] 交付，断线是 [Failure]。 */
sealed interface SseStreamItem {
    data class Event(val event: ChatEvent) : SseStreamItem

    /** 服务端正常关闭流（一轮结束，或接上时恰好没有进行中的一轮）。 */
    data object Closed : SseStreamItem

    /** SSE 没打开就返回了非 2xx，例如 401、404、409、400。 */
    data class HttpError(
        val statusCode: Int,
        val kind: ChatErrorKind?,
        val message: String,
    ) : SseStreamItem

    /** 网络中断、读取失败等没有 HTTP 响应的错误。 */
    data class Failure(val cause: Throwable) : SseStreamItem
}

/**
 * 后端接口的抽象。`ChatSessionController` 依赖这个接口，单测里用假实现即可，
 * 不必起 HTTP 服务。
 */
interface ChatApi {
    suspend fun getStatus(baseUrlOverride: String? = null): StatusResponse

    suspend fun login(password: String, baseUrlOverride: String? = null): LoginTokenResponse

    suspend fun getModels(): ModelsResponse

    suspend fun listSessions(): List<SessionSummary>

    suspend fun getSession(sessionId: String): JsonObject

    suspend fun selectVersion(sessionId: String, messageId: String): JsonObject

    suspend fun renameSession(sessionId: String, title: String)

    suspend fun deleteSession(sessionId: String)

    suspend fun uploadFile(
        fileId: String,
        name: String,
        bytes: ByteArray,
        mimeType: String,
    )

    suspend fun downloadWorkspaceFile(sessionId: String, path: String): ByteArray

    /** 已上传的附件原件（`GET /api/files/:id`）：消息里的文件卡片点了之后下载下来打开。 */
    suspend fun downloadFile(fileId: String): ByteArray

    /** `/api/files/:id` 的完整地址，供 Coil 复用同一个带鉴权的 OkHttpClient。 */
    fun fileUrl(fileId: String): String?

    /** `/api/workspaces/:sessionId/file?path=...` 的完整地址，query 已编码。 */
    fun workspaceFileUrl(sessionId: String, path: String): String?

    suspend fun stopTurn(turnId: String)

    fun streamChat(command: ChatCommand): Flow<SseStreamItem>

    fun attachSessionStream(sessionId: String): Flow<SseStreamItem>
}

/**
 * OkHttp 实现。
 *
 * 基础地址每次请求时从 [ServerConfigStore] 读取，因此用户改了服务器不用重建客户端；
 * 初始化阶段还没保存地址时，`getStatus` / `login` 用 [baseUrlOverride]。
 *
 * SSE 用独立的 [EventSource] 客户端：读超时设为 0，避免长连接被掐断；Kotlin Flow
 * 被取消时 `awaitClose` 立即 `cancel()` 底层请求，HTTP 流随之关闭。
 */
class OkHttpChatApiClient(
    private val configStore: ServerConfigStore,
    private val client: OkHttpClient,
) : ChatApi {
    private val sseClient: OkHttpClient = client.newBuilder()
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .callTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    private val sseFactory = EventSources.createFactory(sseClient)

    override suspend fun getStatus(baseUrlOverride: String?): StatusResponse =
        execute(requestBuilder(endpoint(baseUrlOverride, "api", "status")).get().build()) { text ->
            ProtocolJson.lenient.decodeFromString(StatusResponse.serializer(), text)
        }

    override suspend fun login(
        password: String,
        baseUrlOverride: String?,
    ): LoginTokenResponse {
        val body = ProtocolJson.lenient.encodeToString(
            LoginRequest.serializer(),
            LoginRequest(password = password, mode = LoginMode.BEARER),
        )
        val request = requestBuilder(endpoint(baseUrlOverride, "api", "auth", "login"))
            .header(HEADER_AUTH_MODE, AUTH_MODE_BEARER)
            .post(body.toRequestBody(JSON_MEDIA_TYPE))
            .build()
        return execute(request) { text ->
            ProtocolJson.lenient.decodeFromString(LoginTokenResponse.serializer(), text)
        }
    }

    override suspend fun getModels(): ModelsResponse =
        execute(requestBuilder(endpoint(null, "api", "models")).get().build()) { text ->
            ProtocolJson.lenient.decodeFromString(ModelsResponse.serializer(), text)
        }

    override suspend fun listSessions(): List<SessionSummary> =
        execute(requestBuilder(endpoint(null, "api", "sessions")).get().build()) { text ->
            ProtocolJson.lenient.decodeFromString(SessionsResponse.serializer(), text).sessions
        }

    override suspend fun getSession(sessionId: String): JsonObject =
        execute(
            requestBuilder(endpoint(null, "api", "sessions", sessionId)).get().build(),
        ) { text ->
            SessionTree.normalizeSession(
                ProtocolJson.lenient.parseToJsonElement(text).jsonObject,
            )
        }

    override suspend fun selectVersion(sessionId: String, messageId: String): JsonObject {
        val body = ProtocolJson.lenient.encodeToString(
            SelectVersionRequest.serializer(),
            SelectVersionRequest(messageId = messageId),
        )
        val request = requestBuilder(endpoint(null, "api", "sessions", sessionId, "select"))
            .post(body.toRequestBody(JSON_MEDIA_TYPE))
            .build()
        return execute(request) { text ->
            SessionTree.normalizeSession(
                ProtocolJson.lenient.parseToJsonElement(text).jsonObject,
            )
        }
    }

    override suspend fun renameSession(sessionId: String, title: String) {
        val body = ProtocolJson.lenient.encodeToString(
            RenameSessionRequest.serializer(),
            RenameSessionRequest(title = title),
        )
        val request = requestBuilder(endpoint(null, "api", "sessions", sessionId))
            .patch(body.toRequestBody(JSON_MEDIA_TYPE))
            .build()
        execute(request) { Unit }
    }

    override suspend fun deleteSession(sessionId: String) {
        val request = requestBuilder(endpoint(null, "api", "sessions", sessionId))
            .delete()
            .build()
        execute(request) { Unit }
    }

    override suspend fun uploadFile(
        fileId: String,
        name: String,
        bytes: ByteArray,
        mimeType: String,
    ) {
        val request = requestBuilder(endpoint(null, "api", "files", fileId))
            .header(HEADER_FILE_NAME, encodeUriComponent(name))
            .put(bytes.toRequestBody(mimeType.toMediaTypeOrNull() ?: OCTET_STREAM_MEDIA_TYPE))
            .build()
        execute(request) { Unit }
    }

    override suspend fun downloadWorkspaceFile(sessionId: String, path: String): ByteArray {
        val url = endpoint(null, "api", "workspaces", sessionId, "file").newBuilder()
            .addQueryParameter("path", path)
            .build()
        return executeBytes(requestBuilder(url).get().build())
    }

    override suspend fun downloadFile(fileId: String): ByteArray =
        executeBytes(requestBuilder(endpoint(null, "api", "files", fileId)).get().build())

    override fun fileUrl(fileId: String): String? =
        runCatching { endpoint(null, "api", "files", fileId).toString() }.getOrNull()

    override fun workspaceFileUrl(sessionId: String, path: String): String? =
        runCatching {
            endpoint(null, "api", "workspaces", sessionId, "file").newBuilder()
                .addQueryParameter("path", path)
                .build()
                .toString()
        }.getOrNull()

    override suspend fun stopTurn(turnId: String) {
        val request = requestBuilder(endpoint(null, "api", "chat", turnId, "stop"))
            .post(ByteArray(0).toRequestBody(null))
            .build()
        execute(request) { Unit }
    }

    override fun streamChat(command: ChatCommand): Flow<SseStreamItem> {
        val body = ProtocolJson.lenient.encodeToString(ChatCommand.serializer(), command)
        val request = requestBuilder(endpoint(null, "api", "chat"))
            .header(HEADER_ACCEPT, ACCEPT_SSE)
            .post(body.toRequestBody(JSON_MEDIA_TYPE))
            .build()
        return sseFlow(request)
    }

    override fun attachSessionStream(sessionId: String): Flow<SseStreamItem> {
        val request = requestBuilder(endpoint(null, "api", "sessions", sessionId, "stream"))
            .header(HEADER_ACCEPT, ACCEPT_SSE)
            .get()
            .build()
        return sseFlow(request)
    }

    private fun sseFlow(request: Request): Flow<SseStreamItem> = callbackFlow {
        val listener = object : EventSourceListener() {
            override fun onEvent(
                eventSource: EventSource,
                id: String?,
                type: String?,
                data: String,
            ) {
                // 心跳是注释行，不会进到这里；空 data 也直接跳过。
                if (data.isBlank()) {
                    return
                }
                val item = try {
                    SseStreamItem.Event(
                        ProtocolJson.lenient.decodeFromString(ChatEvent.serializer(), data),
                    )
                } catch (e: Exception) {
                    trySend(SseStreamItem.Failure(e))
                    close()
                    return
                }
                trySend(item)
            }

            override fun onClosed(eventSource: EventSource) {
                trySend(SseStreamItem.Closed)
                close()
            }

            override fun onFailure(
                eventSource: EventSource,
                t: Throwable?,
                response: Response?,
            ) {
                val item = if (response != null && !response.isSuccessful) {
                    // 非 2xx 时 okhttp-sse 在 body 关闭前回调，仍可读出错误体。
                    val text = runCatching { response.body?.string() }.getOrNull().orEmpty()
                    val error = parseApiError(text)
                    SseStreamItem.HttpError(
                        statusCode = response.code,
                        kind = error.kind,
                        message = error.message.ifBlank { "HTTP ${response.code}" },
                    )
                } else {
                    SseStreamItem.Failure(t ?: IOException("SSE 流中断"))
                }
                trySend(item)
                close()
            }
        }
        val eventSource = sseFactory.newEventSource(request, listener)
        awaitClose { eventSource.cancel() }
    }.buffer(Channel.UNLIMITED)

    private fun endpoint(baseUrlOverride: String?, vararg segments: String): HttpUrl {
        val raw = baseUrlOverride ?: configStore.current.baseUrl ?: throw ApiException.NotConfigured()
        val normalized = normalizeServerUrl(raw) ?: throw ApiException.NotConfigured()
        val base = normalized.toHttpUrlOrNull() ?: throw ApiException.NotConfigured()
        return base.newBuilder().apply {
            segments.forEach { addPathSegment(it) }
        }.build()
    }

    private fun requestBuilder(url: HttpUrl): Request.Builder = Request.Builder().url(url)

    private suspend fun <T> execute(request: Request, parse: (String) -> T): T =
        withContext(Dispatchers.IO) {
            val response = try {
                client.newCall(request).execute()
            } catch (e: IOException) {
                throw ApiException.Network(e)
            }
            response.use { result ->
                val text = result.body?.string().orEmpty()
                if (!result.isSuccessful) {
                    throw errorFrom(result.code, text)
                }
                parse(text)
            }
        }

    private suspend fun executeBytes(request: Request): ByteArray =
        withContext(Dispatchers.IO) {
            val response = try {
                client.newCall(request).execute()
            } catch (e: IOException) {
                throw ApiException.Network(e)
            }
            response.use { result ->
                if (!result.isSuccessful) {
                    throw errorFrom(result.code, result.body?.string().orEmpty())
                }
                result.body?.bytes() ?: ByteArray(0)
            }
        }

    private fun errorFrom(statusCode: Int, body: String): ApiException {
        val error = parseApiError(body)
        val message = error.message.ifBlank { "HTTP $statusCode" }
        return when (statusCode) {
            HTTP_UNAUTHORIZED -> ApiException.Unauthorized(message)
            HTTP_NOT_FOUND -> ApiException.NotFound(message)
            HTTP_CONFLICT -> ApiException.Conflict(message)
            HTTP_TOO_MANY_REQUESTS -> ApiException.RateLimited(message)
            else -> ApiException.Http(statusCode, error.kind, message)
        }
    }

    private fun parseApiError(body: String): ApiError =
        runCatching {
            ProtocolJson.lenient.decodeFromString(ApiErrorBody.serializer(), body).error
        }.getOrNull() ?: ApiError(message = "")

    companion object {
        private const val HEADER_AUTH_MODE = "X-Auth-Mode"
        private const val AUTH_MODE_BEARER = "bearer"
        private const val HEADER_ACCEPT = "Accept"
        private const val HEADER_FILE_NAME = "X-File-Name"
        private const val ACCEPT_SSE = "text/event-stream"
        private const val HTTP_UNAUTHORIZED = 401
        private const val HTTP_NOT_FOUND = 404
        private const val HTTP_CONFLICT = 409
        private const val HTTP_TOO_MANY_REQUESTS = 429

        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
        private val OCTET_STREAM_MEDIA_TYPE = "application/octet-stream".toMediaType()

        /** 与 JS 的 `encodeURIComponent` 一致：保留 `A-Za-z0-9-_.!~*'()`，其余按 UTF-8 百分号编码。 */
        internal fun encodeUriComponent(value: String): String {
            val hex = "0123456789ABCDEF"
            return buildString {
                for (byte in value.toByteArray(Charsets.UTF_8)) {
                    val code = byte.toInt() and 0xFF
                    val char = code.toChar()
                    val unreserved = (code < 0x80 && char.isLetterOrDigit()) ||
                        char in "-_.!~*'()"
                    if (unreserved) {
                        append(char)
                    } else {
                        append('%')
                        append(hex[code shr 4])
                        append(hex[code and 0x0F])
                    }
                }
            }
        }
    }
}
