package com.chatbot.android.domain

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

/**
 * shared/session.ts 的 1:1 移植。
 *
 * TypeScript 版本靠对象展开保留未知字段、靠 `undefined` 与 `null` 的区别决定
 * JSON.stringify 是否输出键，所以这里直接在 [JsonObject] 上操作，逐条复刻
 * 展开、删除和键存在性语义；返回的 JSON 可以和服务端存的会话原样互转。
 * 不依赖 Android SDK，可在纯 JVM 单测里跑。
 */
object SessionTree {
    private val LEGACY_ASSISTANT_FIELDS = setOf("prefix", "latestReminder", "stopDetails")
    private val LEGACY_FILE_FIELDS = setOf("serverId", "imageSizeChecked")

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
        "http" to "http",
        "network" to "network",
        "protocol" to "protocol",
        "interrupted" to "disconnected",
        "stream" to "provider_error",
        "upload" to "http",
    )

    /**
     * 将线性消息列表规范化为单分支，保留消息 ID、内容及时间；同时归一化回复结构。
     * `rootMessageId` 缺省表示线性列表，null 表示空会话。
     */
    fun normalizeSession(session: JsonObject): JsonObject {
        val rawMessages = session.messages()
        val messages = rawMessages.map { message ->
            when (message.string("role")) {
                "assistant" -> normalizeAssistant(message)
                "user" -> normalizeUser(message)
                else -> message
            }
        }
        val linear = !session.containsKey("rootMessageId")
        if (!linear && messages.indices.all { messages[it] === rawMessages[it] }) {
            return session
        }
        val normalizedMessages = if (linear) {
            messages.mapIndexed { index, message ->
                buildJsonObject {
                    message.forEach { (key, value) ->
                        if (key != "selectedChildId") put(key, value)
                    }
                    put("parentId", messages.getOrNull(index - 1)?.get("id") ?: JsonNull)
                    val nextId = messages.getOrNull(index + 1)?.get("id")
                    if (nextId != null) put("selectedChildId", nextId)
                }
            }
        } else {
            messages
        }
        return buildJsonObject {
            session.forEach { (key, value) -> put(key, value) }
            put(
                "rootMessageId",
                if (linear) messages.firstOrNull()?.get("id") ?: JsonNull
                else session["rootMessageId"] ?: JsonNull,
            )
            put("messages", JsonArray(normalizedMessages))
        }
    }

    /**
     * 展示内容与请求上下文共用当前选中的分支路径。
     * 返回原消息对象，未知/旧版字段原样保留。
     */
    fun getVisibleMessages(session: JsonObject): List<JsonObject> {
        if (!session.containsKey("rootMessageId")) {
            return session.messages()
        }
        val byId = LinkedHashMap<String, JsonObject>()
        for (message in session.messages()) {
            val id = message.string("id") ?: continue
            // 与 new Map(...) 一致：重复 id 时后出现的覆盖先出现的。
            byId[id] = message
        }
        val path = mutableListOf<JsonObject>()
        var id = session.string("rootMessageId")
        while (!id.isNullOrEmpty()) {
            val message = byId.remove(id) ?: break
            path += message
            id = message.string("selectedChildId")
        }
        return path
    }

    /** 新消息挂在指定父节点下，并选择新分支；原节点与其后续对话保持不变。 */
    fun appendBranch(
        original: JsonObject,
        parentId: String?,
        messages: List<JsonObject>,
    ): JsonObject {
        val session = normalizeSession(original)
        val first = messages.firstOrNull() ?: return session
        val firstId = first["id"]
        val sessionMessages = session.messages()
        val updated = sessionMessages.map { message ->
            if (parentId != null && message.string("id") == parentId) {
                if (firstId != null) {
                    JsonObject(message + ("selectedChildId" to firstId))
                } else {
                    JsonObject(message.filterKeys { it != "selectedChildId" })
                }
            } else {
                message
            }
        }
        val appended = messages.mapIndexed { index, message ->
            buildJsonObject {
                message.forEach { (key, value) ->
                    if (key != "selectedChildId") put(key, value)
                }
                val previousId = messages.getOrNull(index - 1)?.get("id")
                put("parentId", previousId ?: parentId?.let(::JsonPrimitive) ?: JsonNull)
                val nextId = messages.getOrNull(index + 1)?.get("id")
                if (nextId != null) put("selectedChildId", nextId)
            }
        }
        val rootMessageId = if (parentId == null) firstId else session["rootMessageId"]
        return buildJsonObject {
            session.forEach { (key, value) ->
                if (key != "rootMessageId") put(key, value)
            }
            if (rootMessageId != null) put("rootMessageId", rootMessageId)
            put("messages", JsonArray(updated + appended))
        }
    }

    /** 仅允许切换当前路径上某一节点的兄弟版本，恢复该版本已选中的后续分支。 */
    fun selectVersion(original: JsonObject, messageId: String): JsonObject {
        val session = normalizeSession(original)
        val messages = session.messages()
        val message = messages.firstOrNull { it.string("id") == messageId } ?: return original
        val parentId = message["parentId"]
        val visible = getVisibleMessages(session)
        if (visible.none { it["parentId"] == parentId }) {
            return original
        }
        val rootMessageId = if (parentId is JsonNull) JsonPrimitive(messageId) else session["rootMessageId"]
        return buildJsonObject {
            session.forEach { (key, value) ->
                if (key != "rootMessageId") put(key, value)
            }
            if (rootMessageId != null) put("rootMessageId", rootMessageId)
            put(
                "messages",
                JsonArray(
                    messages.map { item ->
                        if (parentId != null && item["id"] == parentId) {
                            JsonObject(item + ("selectedChildId" to JsonPrimitive(messageId)))
                        } else {
                            item
                        }
                    }
                ),
            )
        }
    }

    // -----------------------------------------------------------------------
    // normalizeAssistant / normalizeUser / normalizeFile
    // -----------------------------------------------------------------------

    /**
     * 存着的回复可能没有 replay、带 prefix / latestReminder / stopDetails，
     * 错误类型和用量结构也不一样。读取时归一化；已经是新结构时原样返回。
     */
    private fun normalizeAssistant(message: JsonObject): JsonObject {
        val rawModel: JsonElement? = message["model"]
        val model: JsonElement? = when {
            rawModel == null -> null
            rawModel is JsonNull -> JsonNull
            rawModel is JsonObject &&
                rawModel.string("provider") != null &&
                rawModel.string("name") != null -> rawModel
            else -> null
        }
        val rawReplay: JsonElement? = message["replay"]
        val replay: JsonElement = if (rawReplay is JsonArray) rawReplay else JsonNull
        val rawUsage: JsonElement? = message["usage"]
        val usage: JsonObject? = normalizeUsage(rawUsage)
        val rawError: JsonElement? = message["error"]
        val error: JsonElement? = normalizeError(rawError)
        val changed =
            rawModel == null || model !== rawModel ||
                rawReplay == null || replay !== rawReplay ||
                usage !== rawUsage ||
                error !== rawError ||
                LEGACY_ASSISTANT_FIELDS.any { message.containsKey(it) }
        if (!changed) {
            return message
        }
        return buildJsonObject {
            message.forEach { (key, value) ->
                if (key !in LEGACY_ASSISTANT_FIELDS && key != "usage" && key != "error") {
                    put(key, value)
                }
            }
            put("model", model ?: JsonNull)
            put("replay", replay)
            if (usage != null) put("usage", usage)
            if (error != null) put("error", error)
        }
    }

    /** 旧版本的用量字段名不同，保留数值并换成新结构。 */
    private fun normalizeUsage(value: JsonElement?): JsonObject? {
        if (value !is JsonObject) {
            return null
        }
        if ("input_tokens" in value) {
            fun count(key: String): JsonElement =
                (value[key] as? JsonPrimitive)?.takeIf { it.content.toLongOrNull() != null }
                    ?: JsonPrimitive(0)
            return buildJsonObject {
                put("input", count("input_tokens"))
                put("output", count("output_tokens"))
                put("cacheRead", count("cache_read_input_tokens"))
                put("cacheWrite", count("cache_creation_input_tokens"))
                put("cost", JsonPrimitive(0))
            }
        }
        val keys = listOf("input", "output", "cacheRead", "cacheWrite", "cost")
        if (keys.all {
                (value[it] as? JsonPrimitive)?.content?.toDoubleOrNull() != null
            }
        ) {
            return value
        }
        return null
    }

    private fun normalizeError(value: JsonElement?): JsonElement? {
        if (value == null) {
            return null
        }
        if (value is JsonNull) {
            return JsonNull
        }
        if (value is JsonObject) {
            val kind = normalizeErrorKind(value["kind"])
            return if (kind == value["kind"]) value else JsonObject(value + ("kind" to kind))
        }
        return value
    }

    /** 旧版本自行分类的错误类型映射到新类型；未知值落到 http。 */
    private fun normalizeErrorKind(kind: JsonElement?): JsonElement {
        val text = (kind as? JsonPrimitive)?.takeIf { it.isString }?.content
        if (text != null && text in ERROR_KINDS) {
            return kind
        }
        return JsonPrimitive(LEGACY_ERROR_KINDS[text] ?: "http")
    }

    /** 旧版本给附件存了服务端 id 和图片尺寸检查标记；读取时去掉多余字段。 */
    private fun normalizeFile(file: JsonObject): JsonObject {
        if (LEGACY_FILE_FIELDS.none { file.containsKey(it) }) {
            return file
        }
        return JsonObject(file.filterKeys { it !in LEGACY_FILE_FIELDS })
    }

    private fun normalizeUser(message: JsonObject): JsonObject {
        val rawFiles = (message["files"] as? JsonArray)
            ?.map { it as? JsonObject ?: JsonObject(emptyMap()) }
            ?: return message
        val files = rawFiles.map(::normalizeFile)
        return if (files.indices.all { files[it] === rawFiles[it] }) {
            message
        } else {
            JsonObject(message + ("files" to JsonArray(files)))
        }
    }

    // -----------------------------------------------------------------------
    // JSON 小工具
    // -----------------------------------------------------------------------

    private fun JsonObject.messages(): List<JsonObject> =
        (this["messages"] as? JsonArray)
            ?.map { it as? JsonObject ?: JsonObject(emptyMap()) }
            ?: emptyList()

    private fun JsonObject.string(key: String): String? =
        (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
}
