@file:OptIn(ExperimentalSerializationApi::class, InternalSerializationApi::class)

package com.chatbot.android.domain

import kotlinx.serialization.EncodeDefault
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.InternalSerializationApi
import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.builtins.nullable
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.descriptors.SerialKind
import kotlinx.serialization.descriptors.buildSerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonClassDiscriminator
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonEncoder
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.modules.SerializersModule
import kotlinx.serialization.modules.polymorphic
import kotlinx.serialization.serializer

/**
 * Kotlin 侧的协议模型，字段与 shared/protocol.ts、shared/session.ts 一一对应。
 *
 * 运行时用 [ProtocolJson.lenient] 解码（忽略未知字段、未知事件类型降级为
 * [ChatEvent.Unknown]），单测用 [ProtocolJson.strict] 校验已知结构的严格形态。
 * 枚举一律用 @SerialName 固定线上字面量，条目名只影响 Kotlin 代码。
 */

// ---------------------------------------------------------------------------
// 字面量联合
// ---------------------------------------------------------------------------

/** 深度思考的档位。`off` 表示请求里不带推理档位。 */
@Serializable
enum class ReasoningLevel {
    @SerialName("off") OFF,
    @SerialName("minimal") MINIMAL,
    @SerialName("low") LOW,
    @SerialName("medium") MEDIUM,
    @SerialName("high") HIGH,
    @SerialName("xhigh") XHIGH,
    @SerialName("max") MAX,
}

@Serializable
enum class ChatErrorKind {
    @SerialName("model_not_found") MODEL_NOT_FOUND,
    @SerialName("provider_unconfigured") PROVIDER_UNCONFIGURED,
    @SerialName("provider_auth") PROVIDER_AUTH,
    @SerialName("rate_limited") RATE_LIMITED,
    @SerialName("provider_error") PROVIDER_ERROR,
    @SerialName("network") NETWORK,
    @SerialName("context_overflow") CONTEXT_OVERFLOW,
    @SerialName("bad_request") BAD_REQUEST,
    @SerialName("sandbox_unavailable") SANDBOX_UNAVAILABLE,
    @SerialName("search_unavailable") SEARCH_UNAVAILABLE,
    @SerialName("internal") INTERNAL,
}

/** 后端的 [ChatErrorKind] 外加客户端自己识别的 http / protocol / disconnected。 */
@Serializable
enum class ReplyErrorKind {
    @SerialName("model_not_found") MODEL_NOT_FOUND,
    @SerialName("provider_unconfigured") PROVIDER_UNCONFIGURED,
    @SerialName("provider_auth") PROVIDER_AUTH,
    @SerialName("rate_limited") RATE_LIMITED,
    @SerialName("provider_error") PROVIDER_ERROR,
    @SerialName("network") NETWORK,
    @SerialName("context_overflow") CONTEXT_OVERFLOW,
    @SerialName("bad_request") BAD_REQUEST,
    @SerialName("sandbox_unavailable") SANDBOX_UNAVAILABLE,
    @SerialName("search_unavailable") SEARCH_UNAVAILABLE,
    @SerialName("internal") INTERNAL,
    @SerialName("http") HTTP,
    @SerialName("protocol") PROTOCOL,
    @SerialName("disconnected") DISCONNECTED,
}

@Serializable
enum class ToolStatus {
    @SerialName("done") DONE,
    @SerialName("error") ERROR,
    @SerialName("timeout") TIMEOUT,
}

/** 工具块的进行状态；running 表示工具还在执行，其余为 tool_end 给出的结束状态。 */
@Serializable
enum class ToolPartStatus {
    @SerialName("running") RUNNING,
    @SerialName("done") DONE,
    @SerialName("error") ERROR,
    @SerialName("timeout") TIMEOUT,
}

/** pending：已发出请求；streaming：正在接收；done / stopped / error 为收尾状态。 */
@Serializable
enum class ReplyStatus {
    @SerialName("pending") PENDING,
    @SerialName("streaming") STREAMING,
    @SerialName("done") DONE,
    @SerialName("stopped") STOPPED,
    @SerialName("error") ERROR,
}

/** 新协议只有前三种结束原因；refusal / tool_use 只出现在旧版本保存的回复里。 */
@Serializable
enum class ReplyStopReason {
    @SerialName("end_turn") END_TURN,
    @SerialName("max_tokens") MAX_TOKENS,
    @SerialName("max_steps") MAX_STEPS,
    @SerialName("refusal") REFUSAL,
    @SerialName("tool_use") TOOL_USE,
}

/** `done` 事件里的结束原因只有三种，比 [ReplyStopReason] 窄。 */
@Serializable
enum class ChatDoneStopReason {
    @SerialName("end_turn") END_TURN,
    @SerialName("max_tokens") MAX_TOKENS,
    @SerialName("max_steps") MAX_STEPS,
}

/** `POST /api/memory/clear` 的清除范围。 */
@Serializable
enum class MemoryClearScope {
    @SerialName("auto") AUTO,
    @SerialName("all") ALL,
}

@Serializable
enum class LoginMode {
    @SerialName("cookie") COOKIE,
    @SerialName("bearer") BEARER,
}

@Serializable
enum class ServerToolName {
    @SerialName("deepseek_web_search") DEEPSEEK_WEB_SEARCH,
    @SerialName("deepseek_read_url") DEEPSEEK_READ_URL,
}

@Serializable
enum class ServerToolKind {
    @SerialName("search") SEARCH,
    @SerialName("deep_search") DEEP_SEARCH,
    @SerialName("read_link") READ_LINK,
    @SerialName("image_search") IMAGE_SEARCH,
    @SerialName("deep_image_search") DEEP_IMAGE_SEARCH,
}

@Serializable
enum class WebSearchResultKind {
    @SerialName("search") SEARCH,
    @SerialName("deep_search") DEEP_SEARCH,
    @SerialName("image_search") IMAGE_SEARCH,
    @SerialName("deep_image_search") DEEP_IMAGE_SEARCH,
}

@Serializable
enum class WebFetchResultKind {
    @SerialName("read_link") READ_LINK,
    @SerialName("deep_search") DEEP_SEARCH,
}

@Serializable
enum class WebSearchErrorCode {
    @SerialName("unavailable") UNAVAILABLE,
}

@Serializable
enum class WebFetchErrorCode {
    @SerialName("url_not_accessible") URL_NOT_ACCESSIBLE,
    @SerialName("url_not_allowed") URL_NOT_ALLOWED,
    @SerialName("unavailable") UNAVAILABLE,
}

/** 线上字面量：`ReplyStatus.DONE.wireName()` 得到 `"done"`。 */
inline fun <reified T : Enum<T>> T.wireName(): String =
    serializer<T>().descriptor.getElementName(ordinal)

// ---------------------------------------------------------------------------
// 基础协议对象
// ---------------------------------------------------------------------------

/** JSON 里的任意值，对应 protocol.ts 的 JsonValue。 */
typealias JsonValue = JsonElement

/** 后端回放用的消息，原样保存、原样带回。 */
typealias ReplayItem = JsonObject

@Serializable
data class ModelRef(val provider: String, val name: String)

@Serializable
data class StatusResponse(val authRequired: Boolean, val loggedIn: Boolean)

@Serializable
data class LoginRequest(val password: String, val mode: LoginMode? = null)

@Serializable
data class LoginTokenResponse(val token: String?, val expiresAt: Long?)

@Serializable
data class ModelInfo(
    val name: String,
    val levels: List<ReasoningLevel>,
    val canDisable: Boolean,
    val available: Boolean,
)

@Serializable
data class ProviderModels(val name: String, val models: List<ModelInfo>)

@Serializable
data class ModelsResponse(
    val providers: List<ProviderModels>,
    val web: Availability,
    val speech: Availability,
)

@Serializable
data class Availability(val available: Boolean)

@Serializable
data class SessionSummary(
    val id: String,
    val title: String,
    val createdAt: Long,
    val updatedAt: Long,
)

@Serializable
data class SessionsResponse(val sessions: List<SessionSummary>)

@Serializable
data class RenameSessionRequest(val title: String)

@Serializable
data class CreateImportResponse(val id: String)

@Serializable
data class UpdateImportTypesRequest(val types: Map<String, String>, val sessionIds: List<String>)

@Serializable
data class ToolSettings(val web: Boolean)

@Serializable
data class ClientSettings(val timeZone: String, val locale: String, val reminder: String)

/** 一轮生成用的设置；[ChatCommand] 的三个操作都平铺带上这些字段。 */
@Serializable
data class TurnSettings(
    val model: ModelRef,
    val reasoning: ReasoningLevel,
    val tools: ToolSettings,
    val client: ClientSettings,
)

@Serializable
data class SelectVersionRequest(val messageId: String)

@Serializable
data class ChatImage(val fileId: String, val mimeType: String)

@Serializable
data class ChatFileRef(val fileId: String, val name: String, val size: Long)

@Serializable
data class ChatQuestion(
    val text: String,
    val images: List<ChatImage>,
    val files: List<ChatFileRef>,
)

@Serializable
data class ChatTurnAssistant(val replay: List<ReplayItem>?, val text: String)

@Serializable
data class ChatTurn(val user: ChatQuestion, val assistant: ChatTurnAssistant?)

@Serializable
data class ApiErrorBody(val error: ApiError)

@Serializable
data class ApiError(val kind: ChatErrorKind? = null, val message: String)

@Serializable
data class SearchSource(
    val url: String,
    val title: String,
    val snippet: String,
    val siteName: String?,
    val siteIcon: String?,
    val publishedAt: String?,
)

@Serializable
data class FetchedPage(val url: String, val title: String)

@Serializable
data class OutputFile(val path: String, val size: Long, val mtime: Long)

@Serializable
data class MemoryEntry(
    val id: String,
    val text: String,
    val createdAt: Long,
    val updatedAt: Long,
)

@Serializable
data class MemoryResponse(
    val enabled: Boolean,
    val entries: List<MemoryEntry>,
    val profile: String,
    val updatedAt: Long?,
)

@Serializable
data class MemoryTextRequest(val text: String)

@Serializable
data class MemorySettingsRequest(val enabled: Boolean)

@Serializable
data class MemoryProfileRequest(val profile: String)

@Serializable
data class MemoryClearRequest(val scope: MemoryClearScope)

// ---------------------------------------------------------------------------
// ChatCommand：POST /api/chat 的请求体
// ---------------------------------------------------------------------------

@Serializable
@JsonClassDiscriminator("op")
sealed interface ChatCommand {
    val model: ModelRef
    val reasoning: ReasoningLevel
    val tools: ToolSettings
    val client: ClientSettings
    val sessionId: String
    val replyId: String

    @Serializable
    @SerialName("send")
    data class Send(
        override val model: ModelRef,
        override val reasoning: ReasoningLevel,
        override val tools: ToolSettings,
        override val client: ClientSettings,
        override val sessionId: String,
        override val replyId: String,
        val question: UserMessage,
    ) : ChatCommand

    @Serializable
    @SerialName("regenerate")
    data class Regenerate(
        override val model: ModelRef,
        override val reasoning: ReasoningLevel,
        override val tools: ToolSettings,
        override val client: ClientSettings,
        override val sessionId: String,
        override val replyId: String,
        val messageId: String? = null,
    ) : ChatCommand

    @Serializable
    @SerialName("edit")
    data class Edit(
        override val model: ModelRef,
        override val reasoning: ReasoningLevel,
        override val tools: ToolSettings,
        override val client: ClientSettings,
        override val sessionId: String,
        override val replyId: String,
        val messageId: String,
        val question: UserMessage,
    ) : ChatCommand
}

// ---------------------------------------------------------------------------
// ChatEvent：SSE 的每条 data
// ---------------------------------------------------------------------------

@Serializable
sealed interface ChatEvent {
    @Serializable
    @SerialName("start")
    data class Start(val turnId: String, val model: ModelRef) : ChatEvent

    @Serializable
    @SerialName("thinking_start")
    data class ThinkingStart(val index: Int) : ChatEvent

    @Serializable
    @SerialName("thinking_delta")
    data class ThinkingDelta(val index: Int, val delta: String) : ChatEvent

    @Serializable
    @SerialName("thinking_end")
    data class ThinkingEnd(val index: Int) : ChatEvent

    @Serializable
    @SerialName("text_start")
    data class TextStart(val index: Int) : ChatEvent

    @Serializable
    @SerialName("text_delta")
    data class TextDelta(val index: Int, val delta: String) : ChatEvent

    @Serializable
    @SerialName("text_end")
    data class TextEnd(val index: Int) : ChatEvent

    @Serializable
    @SerialName("tool_start")
    data class ToolStart(
        val index: Int,
        val toolCallId: String,
        val tool: String,
        val input: JsonValue,
    ) : ChatEvent

    @Serializable
    @SerialName("tool_update")
    data class ToolUpdate(val index: Int, val output: String) : ChatEvent

    @Serializable
    @SerialName("tool_end")
    data class ToolEnd(
        val index: Int,
        val status: ToolStatus,
        val exitCode: Int?,
        val durationMs: Long,
        val output: String,
        val sources: List<SearchSource>?,
        val pages: List<FetchedPage>?,
    ) : ChatEvent

    @Serializable
    @SerialName("usage")
    data class Usage(
        val input: Long,
        val output: Long,
        val cacheRead: Long,
        val cacheWrite: Long,
        val cost: Double,
    ) : ChatEvent

    @Serializable
    @SerialName("title")
    data class Title(val title: String) : ChatEvent

    @Serializable
    @SerialName("done")
    data class Done(
        val stopReason: ChatDoneStopReason,
        val replay: List<ReplayItem>,
        val files: List<OutputFile>,
    ) : ChatEvent

    @Serializable
    @SerialName("error")
    data class Error(val kind: ChatErrorKind, val message: String) : ChatEvent

    /**
     * 解码层为将来新增的事件类型准备的兜底；不会出现在协议清单里。
     * [ReplyReducer.applyEvent] 对它的处理与 TypeScript 的 default 分支一致：只推进流状态。
     */
    @Serializable(with = UnknownChatEventSerializer::class)
    data object Unknown : ChatEvent
}

private object UnknownChatEventSerializer : KSerializer<ChatEvent.Unknown> {
    override val descriptor: SerialDescriptor =
        buildSerialDescriptor("__unknown__", SerialKind.CONTEXTUAL)

    override fun deserialize(decoder: Decoder): ChatEvent.Unknown {
        if (decoder is JsonDecoder) {
            decoder.decodeJsonElement()
        }
        return ChatEvent.Unknown
    }

    override fun serialize(encoder: Encoder, value: ChatEvent.Unknown) {
        if (encoder is JsonEncoder) {
            encoder.encodeJsonElement(JsonObject(emptyMap()))
        }
    }
}

// ---------------------------------------------------------------------------
// 消息与回复块
// ---------------------------------------------------------------------------

@Serializable
data class FileAttachment(
    val id: String,
    val name: String,
    val size: Long,
    val isImage: Boolean,
    val mimeType: String,
)

/**
 * 消息按 role 区分。这里没有用 @Serializable 的类判别器，而是显式的
 * [MessageSerializer]：role 是对象本身的字段，直接序列化 UserMessage
 * （例如 ChatCommand.question）时也要带上 `role: "user"`。
 */
@Serializable(with = MessageSerializer::class)
sealed interface Message {
    val id: String
    val role: String
}

@Serializable
data class UserMessage(
    override val id: String,
    val content: String,
    val files: List<FileAttachment>,
    val createdAt: Long,
    val parentId: String? = null,
    val selectedChildId: String? = null,
    @EncodeDefault override val role: String = "user",
) : Message

@Serializable
@SerialName("thinking")
data class ThinkingPart(
    val thinking: String,
    val signature: String? = null,
    /** 思考开始的时间；没有事件时间的历史块缺省 */
    val startedAt: Long? = null,
    /** 思考结束的时间 */
    val endedAt: Long? = null,
    /** 仅有耗时、没有事件时间时保存秒数 */
    val elapsedSeconds: Double? = null,
) : ReplyBlock

@Serializable
data class TextCitation(
    @EncodeDefault val type: String = "web_search_result_location",
    val url: String,
    val title: String? = null,
    @SerialName("cited_text") val citedText: String,
    /** 恒为空串 */
    @SerialName("encrypted_index") val encryptedIndex: String,
)

@Serializable
@SerialName("text")
data class TextPart(
    val text: String,
    val citations: List<TextCitation>? = null,
    /** 服务端模板提示，仅用于展示，不作为模型回答参与上下文 */
    val isTemplate: Boolean? = null,
) : ReplyBlock

@Serializable
@SerialName("tool")
data class ToolPart(
    val toolCallId: String,
    val tool: String,
    val input: JsonValue,
    val status: ToolPartStatus,
    /** 流式输出，tool_update 逐段追加；结束时为 tool_end 给出的完整（已截断）输出 */
    val output: String,
    val exitCode: Int? = null,
    val durationMs: Long? = null,
    /** 只有 web_search 带 */
    val sources: List<SearchSource>? = null,
    /** 只有 web_fetch 带 */
    val pages: List<FetchedPage>? = null,
) : ReplyBlock

@Serializable
@JsonClassDiscriminator("action")
sealed interface ServerToolInput {
    @Serializable
    @SerialName("search")
    data class Search(val query: String? = null, val queries: List<String>) : ServerToolInput

    @Serializable
    @SerialName("open_page")
    data class OpenPage(val url: String) : ServerToolInput

    /** 找不到关联页面时 url 为空串 */
    @Serializable
    @SerialName("find_in_page")
    data class FindInPage(val url: String, val pattern: String) : ServerToolInput

    @Serializable
    @SerialName("read_link")
    data class ReadLink(val url: String) : ServerToolInput
}

@Serializable
data class ToolCaller(@EncodeDefault val type: String = "direct")

@Serializable
@SerialName("server_tool_use")
data class ServerToolUseBlock(
    /** srvtoolu_{s|ds|rl|is|dis}_{序号}_{32 位 hex} */
    val id: String,
    val name: ServerToolName,
    val input: ServerToolInput,
    val caller: ToolCaller,
    val kind: ServerToolKind,
) : ReplyBlock

@Serializable
@JsonClassDiscriminator("type")
sealed interface WebSearchContent

@Serializable
@SerialName("web_search_result")
data class WebSearchResult(
    val title: String,
    val url: String,
    /** 图搜召回的原站图片地址，可能缺省；仅保存，当前不展示图片 */
    @SerialName("image_url") val imageUrl: String? = null,
    val snippet: String,
    /** 站点图标 URL；无法取得注册域名时为 null */
    @SerialName("site_icon") val siteIcon: String? = null,
    /** 无站点名称时为 null */
    @SerialName("site_name") val siteName: String? = null,
    /** 搜索摘要经 AES-256-GCM 加密后的 Base64，客户端无法解密展示 */
    @SerialName("encrypted_content") val encryptedContent: String,
    /** RFC 3339 UTC 时间，没有发布时间时为 null */
    @SerialName("page_age") val pageAge: String? = null,
) : WebSearchContent

@Serializable
@SerialName("web_search_tool_result_error")
data class WebSearchToolResultError(
    @SerialName("error_code") val errorCode: WebSearchErrorCode,
) : WebSearchContent

@Serializable
@SerialName("web_search_tool_result")
data class WebSearchToolResultBlock(
    @SerialName("tool_use_id") val toolUseId: String,
    /** 成功且无可见结果时为 []；失败时为只含一个错误项的数组 */
    val content: List<WebSearchContent>,
    val kind: WebSearchResultKind,
) : ReplyBlock

@Serializable
@JsonClassDiscriminator("type")
sealed interface WebFetchContent

@Serializable
@SerialName("web_fetch_result")
data class WebFetchResult(
    val url: String,
    val content: WebFetchDocument,
    /** read_link 为网页解析出的原始日期字符串；deep_search 为 RFC 3339 */
    @SerialName("published_at") val publishedAt: String? = null,
) : WebFetchContent

@Serializable
data class WebFetchDocument(
    @EncodeDefault val type: String = "document",
    val source: WebFetchSource,
    val title: String? = null,
)

@Serializable
data class WebFetchSource(
    @EncodeDefault val type: String = "text",
    @SerialName("media_type") val mediaType: String = "text/plain",
    val data: String,
)

@Serializable
@SerialName("web_fetch_tool_result_error")
data class WebFetchToolResultError(
    @SerialName("error_code") val errorCode: WebFetchErrorCode,
) : WebFetchContent

@Serializable
@SerialName("web_fetch_tool_result")
data class WebFetchToolResultBlock(
    @SerialName("tool_use_id") val toolUseId: String,
    val content: WebFetchContent,
    val kind: WebFetchResultKind,
    /** 仅 read_link 成功时返回的加密页面，多轮请求原样回传 */
    val signature: String? = null,
) : ReplyBlock

/** 可识别的内容块按接收顺序排列。 */
@Serializable
@JsonClassDiscriminator("type")
sealed interface ReplyBlock

@Serializable
data class ReplyUsage(
    val input: Long,
    val output: Long,
    val cacheRead: Long,
    val cacheWrite: Long,
    val cost: Double,
)

@Serializable
data class LocalMessage(val key: String, val params: Map<String, JsonElement>? = null)

@Serializable
data class ReplyError(
    @Serializable(with = LenientReplyErrorKindSerializer::class) val kind: ReplyErrorKind,
    val message: String,
    val status: Int? = null,
    /** 旧版本保存的提示文案，读取时保留，展示时优先使用 */
    val localMessage: LocalMessage? = null,
)

@Serializable
data class AssistantMessage(
    override val id: String,
    val createdAt: Long,
    /** 未记录模型时为 null；旧版本可能只存了半截对象，解码时归一化为 null */
    @Serializable(with = LenientModelRefSerializer::class) val model: ModelRef? = null,
    /** 请求时实际是否开启了深度思考 */
    val thinking: Boolean? = null,
    /** 请求时的智能搜索开关 */
    val search: Boolean? = null,
    val status: ReplyStatus,
    /** 可识别的内容块按接收顺序排列 */
    val blocks: List<ReplyBlock>,
    val stopReason: ReplyStopReason? = null,
    @Serializable(with = LenientReplyUsageSerializer::class) val usage: ReplyUsage? = null,
    /** 后端原样回传的消息，下次请求时原样带回；旧版本保存的回答为 null */
    val replay: List<ReplayItem>? = null,
    /** 本轮在工作区里新增或修改的文件；旧回复没有此字段 */
    val files: List<OutputFile>? = null,
    val error: ReplyError? = null,
    val parentId: String? = null,
    val selectedChildId: String? = null,
    @EncodeDefault override val role: String = "assistant",
) : Message

/**
 * 会话的完整结构。`rootMessageId` 的“缺省 = 线性列表、null = 空会话”在
 * [SessionTree] 操作的原始 JSON 上区分；这个类型用于界面读取单条消息。
 */
@Serializable
data class Session(
    val id: String,
    val title: String,
    val createdAt: Long,
    val updatedAt: Long,
    val messages: List<Message>,
    val rootMessageId: String? = null,
)

/** 显式提取字段，避免将完整会话的消息带进列表。 */
fun Session.toSessionSummary(): SessionSummary =
    SessionSummary(id = id, title = title, createdAt = createdAt, updatedAt = updatedAt)

// ---------------------------------------------------------------------------
// 宽松解码：旧版本数据与未来事件类型
// ---------------------------------------------------------------------------

object MessageSerializer : KSerializer<Message> {
    override val descriptor: SerialDescriptor =
        buildSerialDescriptor("com.chatbot.android.domain.Message", SerialKind.CONTEXTUAL)

    override fun deserialize(decoder: Decoder): Message {
        val jsonDecoder = decoder as? JsonDecoder
            ?: throw SerializationException("Message 只支持 JSON 解码")
        val element = jsonDecoder.decodeJsonElement()
        val role = element.jsonObject["role"]?.jsonPrimitive?.contentOrNull
        return when (role) {
            "user" -> jsonDecoder.json.decodeFromJsonElement(UserMessage.serializer(), element)
            "assistant" -> jsonDecoder.json.decodeFromJsonElement(AssistantMessage.serializer(), element)
            else -> throw SerializationException("未知的消息 role：$role")
        }
    }

    override fun serialize(encoder: Encoder, value: Message) {
        val jsonEncoder = encoder as? JsonEncoder
            ?: throw SerializationException("Message 只支持 JSON 编码")
        val element = when (value) {
            is UserMessage -> jsonEncoder.json.encodeToJsonElement(UserMessage.serializer(), value)
            is AssistantMessage -> jsonEncoder.json.encodeToJsonElement(AssistantMessage.serializer(), value)
        }
        jsonEncoder.encodeJsonElement(element)
    }
}

/** 回答里的模型引用只认 `{ provider, name }` 这一种形状，别的形状读成 null。 */
private object LenientModelRefSerializer : KSerializer<ModelRef?> {
    override val descriptor: SerialDescriptor = ModelRef.serializer().nullable.descriptor

    override fun deserialize(decoder: Decoder): ModelRef? {
        val jsonDecoder = decoder as? JsonDecoder
            ?: throw SerializationException("ModelRef 只支持 JSON 解码")
        val element = jsonDecoder.decodeJsonElement()
        if (element is JsonNull) {
            return null
        }
        val obj = element as? JsonObject ?: return null
        val provider = (obj["provider"] as? JsonPrimitive)?.takeIf { it.isString }?.content
        val name = (obj["name"] as? JsonPrimitive)?.takeIf { it.isString }?.content
        return if (provider != null && name != null) ModelRef(provider, name) else null
    }

    override fun serialize(encoder: Encoder, value: ModelRef?) {
        if (value == null) {
            encoder.encodeNull()
            return
        }
        val jsonEncoder = encoder as? JsonEncoder
            ?: throw SerializationException("ModelRef 只支持 JSON 编码")
        jsonEncoder.encodeJsonElement(
            JsonObject(
                mapOf(
                    "provider" to JsonPrimitive(value.provider),
                    "name" to JsonPrimitive(value.name),
                )
            )
        )
    }
}

/** 旧版本的用量字段名不同，保留数值并换成新结构；读不出有效结构时为 null。 */
private object LenientReplyUsageSerializer : KSerializer<ReplyUsage?> {
    override val descriptor: SerialDescriptor = ReplyUsage.serializer().nullable.descriptor

    override fun deserialize(decoder: Decoder): ReplyUsage? {
        val jsonDecoder = decoder as? JsonDecoder
            ?: throw SerializationException("ReplyUsage 只支持 JSON 解码")
        val element = jsonDecoder.decodeJsonElement()
        val obj = element as? JsonObject ?: return null
        if ("input_tokens" in obj) {
            fun count(key: String): Long =
                (obj[key] as? JsonPrimitive)?.content?.toLongOrNull() ?: 0
            return ReplyUsage(
                input = count("input_tokens"),
                output = count("output_tokens"),
                cacheRead = count("cache_read_input_tokens"),
                cacheWrite = count("cache_creation_input_tokens"),
                cost = 0.0,
            )
        }
        val input = (obj["input"] as? JsonPrimitive)?.content?.toLongOrNull() ?: return null
        val output = (obj["output"] as? JsonPrimitive)?.content?.toLongOrNull() ?: return null
        val cacheRead = (obj["cacheRead"] as? JsonPrimitive)?.content?.toLongOrNull() ?: return null
        val cacheWrite =
            (obj["cacheWrite"] as? JsonPrimitive)?.content?.toLongOrNull() ?: return null
        val cost = (obj["cost"] as? JsonPrimitive)?.content?.toDoubleOrNull() ?: return null
        return ReplyUsage(
            input = input,
            output = output,
            cacheRead = cacheRead,
            cacheWrite = cacheWrite,
            cost = cost,
        )
    }

    override fun serialize(encoder: Encoder, value: ReplyUsage?) {
        if (value == null) {
            encoder.encodeNull()
            return
        }
        encoder.encodeSerializableValue(ReplyUsage.serializer(), value)
    }
}

private val ERROR_KINDS = setOf(
    "model_not_found",
    "provider_unconfigured",
    "provider_auth",
    "rate_limited",
    "provider_error",
    "network",
    "context_overflow",
    "bad_request",
    "sandbox_unavailable",
    "search_unavailable",
    "internal",
    "http",
    "protocol",
    "disconnected",
)

private val LEGACY_ERROR_KINDS = mapOf(
    "interrupted" to ReplyErrorKind.DISCONNECTED,
    "stream" to ReplyErrorKind.PROVIDER_ERROR,
    "upload" to ReplyErrorKind.HTTP,
)

/** 旧版本自行分类的错误类型映射到新类型；未知值落到 http。 */
private object LenientReplyErrorKindSerializer : KSerializer<ReplyErrorKind> {
    override val descriptor: SerialDescriptor = ReplyErrorKind.serializer().descriptor

    override fun deserialize(decoder: Decoder): ReplyErrorKind {
        val jsonDecoder = decoder as? JsonDecoder
            ?: throw SerializationException("ReplyErrorKind 只支持 JSON 解码")
        val element = jsonDecoder.decodeJsonElement()
        val text = (element as? JsonPrimitive)?.takeIf { it.isString }?.content
        if (text != null && text in ERROR_KINDS) {
            ReplyErrorKind.entries.firstOrNull { it.wireName() == text }?.let { return it }
        }
        return LEGACY_ERROR_KINDS[text] ?: ReplyErrorKind.HTTP
    }

    override fun serialize(encoder: Encoder, value: ReplyErrorKind) {
        encoder.encodeSerializableValue(ReplyErrorKind.serializer(), value)
    }
}

/** 运行时容错：未知字段忽略、未知事件类型降级；单测另有严格配置。 */
object ProtocolJson {
    val lenient: Json = Json {
        ignoreUnknownKeys = true
        serializersModule = SerializersModule {
            polymorphic(ChatEvent::class) {
                defaultDeserializer { UnknownChatEventSerializer }
            }
        }
    }

    val strict: Json = Json {
        ignoreUnknownKeys = false
    }
}

// ---------------------------------------------------------------------------
// 路由清单：Android 支持的路由与明确不实现的 Web-only 路由
// ---------------------------------------------------------------------------

data class ApiRoute(val method: String, val path: String) {
    override fun toString(): String = "$method $path"
}

/**
 * 与 conformance/protocol-manifest.json 的路由集合保持一致。
 * [supported] 是 Android 客户端会调用的接口，[webOnly] 是导入相关、原生端明确不做的接口；
 * 两者并集必须精确等于服务端注册的全部 `/api` 路由。
 */
object ApiRoutes {
    val supported: List<ApiRoute> = listOf(
        ApiRoute("POST", "/api/auth/login"),
        ApiRoute("POST", "/api/auth/logout"),
        ApiRoute("POST", "/api/chat"),
        ApiRoute("POST", "/api/chat/:turnId/stop"),
        ApiRoute("GET", "/api/files/:id"),
        ApiRoute("PUT", "/api/files/:id"),
        ApiRoute("GET", "/api/memory"),
        ApiRoute("POST", "/api/memory"),
        ApiRoute("DELETE", "/api/memory/:id"),
        ApiRoute("PATCH", "/api/memory/:id"),
        ApiRoute("POST", "/api/memory/clear"),
        ApiRoute("POST", "/api/memory/distill"),
        ApiRoute("PUT", "/api/memory/profile"),
        ApiRoute("PATCH", "/api/memory/settings"),
        ApiRoute("GET", "/api/models"),
        ApiRoute("GET", "/api/sessions"),
        ApiRoute("DELETE", "/api/sessions/:id"),
        ApiRoute("GET", "/api/sessions/:id"),
        ApiRoute("PATCH", "/api/sessions/:id"),
        ApiRoute("POST", "/api/sessions/:id/select"),
        ApiRoute("GET", "/api/sessions/:id/stream"),
        ApiRoute("GET", "/api/status"),
        ApiRoute("GET", "/api/workspaces/:sessionId/file"),
    )

    /** 会话导入只在 Web 端做，原生端不实现。 */
    val webOnly: List<ApiRoute> = listOf(
        ApiRoute("POST", "/api/imports"),
        ApiRoute("POST", "/api/imports/:id/commit"),
        ApiRoute("PUT", "/api/imports/:id/files/:fileId"),
        ApiRoute("PATCH", "/api/imports/:id/sessions"),
        ApiRoute("POST", "/api/imports/:id/sessions"),
    )

    val all: List<ApiRoute> get() = supported + webOnly
}
