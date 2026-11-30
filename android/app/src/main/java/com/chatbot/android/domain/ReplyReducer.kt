package com.chatbot.android.domain

import kotlin.math.abs
import kotlin.math.floor
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

/**
 * shared/reply.ts 的 1:1 移植。
 *
 * [applyEvent] 对 [ChatEvent] 做无 `else` 的穷举 `when`：新增事件类型时编译器
 * 直接报错，强制处理；未知事件由解码层的 [ChatEvent.Unknown] 显式兜底。
 * 所有函数不依赖 Android SDK，可在纯 JVM 单测里跑。
 */
object ReplyReducer {
    /** 工具输出的界面保存上限，与后端 64 KB 的截断上限一致。 */
    const val MAX_TOOL_OUTPUT = 64 * 1024

    /**
     * 把一条流式事件合并进回复。index 是块在一轮里的序号，用 blockIndexes 映射到
     * blocks 的位置；index 对不上的工具事件、未知事件都跳过。
     */
    fun applyEvent(
        reply: AssistantMessage,
        event: ChatEvent,
        now: Long,
        blockIndexes: MutableMap<Int, Int>,
    ): AssistantMessage {
        val next =
            if (reply.status == ReplyStatus.STREAMING) reply
            else reply.copy(status = ReplyStatus.STREAMING)
        return when (event) {
            is ChatEvent.Start -> next

            is ChatEvent.ThinkingStart -> {
                blockIndexes[event.index] = next.blocks.size
                next.copy(
                    blocks = next.blocks + ThinkingPart(thinking = "", startedAt = now),
                )
            }

            is ChatEvent.ThinkingDelta -> {
                val index = blockIndexes[event.index] ?: return next
                updateBlock(next, index) { block ->
                    if (block is ThinkingPart) {
                        block.copy(thinking = block.thinking + event.delta)
                    } else {
                        block
                    }
                }
            }

            is ChatEvent.ThinkingEnd -> {
                val index = blockIndexes[event.index] ?: return next
                blockIndexes.remove(event.index)
                updateBlock(next, index) { block ->
                    if (block is ThinkingPart && block.endedAt == null) {
                        block.copy(endedAt = now)
                    } else {
                        block
                    }
                }
            }

            is ChatEvent.TextStart -> {
                blockIndexes[event.index] = next.blocks.size
                next.copy(blocks = next.blocks + TextPart(text = ""))
            }

            is ChatEvent.TextDelta -> {
                val index = blockIndexes[event.index] ?: return next
                updateBlock(next, index) { block ->
                    if (block is TextPart) block.copy(text = block.text + event.delta) else block
                }
            }

            is ChatEvent.TextEnd -> {
                blockIndexes.remove(event.index)
                next
            }

            is ChatEvent.ToolStart -> {
                blockIndexes[event.index] = next.blocks.size
                next.copy(
                    blocks = next.blocks + ToolPart(
                        toolCallId = event.toolCallId,
                        tool = event.tool,
                        input = event.input,
                        status = ToolPartStatus.RUNNING,
                        output = "",
                        exitCode = null,
                        durationMs = null,
                        sources = null,
                        pages = null,
                    ),
                )
            }

            is ChatEvent.ToolUpdate -> {
                val index = blockIndexes[event.index] ?: return next
                updateBlock(next, index) { block ->
                    if (block !is ToolPart || block.status != ToolPartStatus.RUNNING) {
                        block
                    } else if (block.output.length >= MAX_TOOL_OUTPUT) {
                        block
                    } else {
                        block.copy(
                            output = (block.output + event.output).take(MAX_TOOL_OUTPUT),
                        )
                    }
                }
            }

            is ChatEvent.ToolEnd -> {
                val index = blockIndexes[event.index] ?: return next
                blockIndexes.remove(event.index)
                updateBlock(next, index) { block ->
                    if (block is ToolPart) {
                        block.copy(
                            status = event.status.toPartStatus(),
                            output = event.output,
                            exitCode = event.exitCode,
                            durationMs = event.durationMs,
                            sources = event.sources,
                            pages = event.pages,
                        )
                    } else {
                        block
                    }
                }
            }

            is ChatEvent.Usage -> next.copy(
                usage = ReplyUsage(
                    input = event.input,
                    output = event.output,
                    cacheRead = event.cacheRead,
                    cacheWrite = event.cacheWrite,
                    cost = event.cost,
                ),
            )

            is ChatEvent.Title -> next

            is ChatEvent.Done -> next.copy(
                stopReason = event.stopReason.toReplyStopReason(),
                replay = event.replay,
                files = event.files,
            )

            is ChatEvent.Error -> next

            ChatEvent.Unknown -> next
        }
    }

    /**
     * 回复结束：未结束的思考块以当前时间收尾。
     * 停止或出错时还在运行的工具块标成失败，刷新页面后不会再显示成进行中。
     * 旧版本保存的拒绝回复（stop_reason: refusal）仍按原规则丢弃思考与正文。
     */
    fun settleReply(
        reply: AssistantMessage,
        status: ReplyStatus,
        now: Long,
        error: ReplyError? = null,
    ): AssistantMessage {
        val blocks = reply.blocks.flatMap { block ->
            when (block) {
                is ThinkingPart -> when {
                    reply.stopReason == ReplyStopReason.REFUSAL -> emptyList()
                    block.startedAt != null && block.endedAt == null ->
                        listOf(block.copy(endedAt = now))
                    else -> listOf(block)
                }

                is TextPart ->
                    if (reply.stopReason == ReplyStopReason.REFUSAL) emptyList() else listOf(block)

                is ToolPart ->
                    if (status != ReplyStatus.DONE && block.status == ToolPartStatus.RUNNING) {
                        listOf(block.copy(status = ToolPartStatus.ERROR))
                    } else {
                        listOf(block)
                    }

                is ServerToolUseBlock,
                is WebSearchToolResultBlock,
                is WebFetchToolResultBlock -> listOf(block)
            }
        }
        return reply.copy(status = status, error = error, blocks = blocks)
    }

    /** 回复里所有文本块拼起来，用于复制与判断是否有回答。 */
    fun getReplyText(reply: AssistantMessage): String =
        reply.blocks.joinToString(separator = "") { block ->
            when (block) {
                is TextPart -> block.text
                is ThinkingPart -> ""
                is ToolPart -> ""
                is ServerToolUseBlock -> ""
                is WebSearchToolResultBlock -> ""
                is WebFetchToolResultBlock -> ""
            }
        }

    private fun updateBlock(
        reply: AssistantMessage,
        index: Int,
        update: (ReplyBlock) -> ReplyBlock,
    ): AssistantMessage {
        val block = reply.blocks.getOrNull(index) ?: return reply
        val blocks = reply.blocks.toMutableList()
        blocks[index] = update(block)
        return reply.copy(blocks = blocks)
    }

    private fun ToolStatus.toPartStatus(): ToolPartStatus = when (this) {
        ToolStatus.DONE -> ToolPartStatus.DONE
        ToolStatus.ERROR -> ToolPartStatus.ERROR
        ToolStatus.TIMEOUT -> ToolPartStatus.TIMEOUT
    }

    private fun ChatDoneStopReason.toReplyStopReason(): ReplyStopReason = when (this) {
        ChatDoneStopReason.END_TURN -> ReplyStopReason.END_TURN
        ChatDoneStopReason.MAX_TOKENS -> ReplyStopReason.MAX_TOKENS
        ChatDoneStopReason.MAX_STEPS -> ReplyStopReason.MAX_STEPS
    }
}

// ---------------------------------------------------------------------------
// 文本裁剪
// ---------------------------------------------------------------------------

/** 正文里的完整引用标记，由模型直接写在文本里，渲染时换成角标。 */
private val CITATION = Regex("\\[citation:\\d+\\]")

/** 思考内容里的引用标记只说明格式，没有角标可对应，展示时一并去掉。 */
private val CITATION_MENTION = Regex("\\[citation:[^\\]]*\\]")

/**
 * 流式输出时末尾可能只收到 `[citation:N]` 的一部分（如「[citation:」），
 * 先隐藏这段半成品，避免它以普通正文的形式闪现。不匹配单独一个「[」，避免误伤链接开头。
 * 用 `\z` 而不是 `$`：Java 的 `$` 会匹配结尾换行之前，JS 的 `$` 不会。
 */
private val PARTIAL_CITATION =
    Regex("\\[c(?:i(?:t(?:a(?:t(?:i(?:o(?:n(?::\\d*)?)?)?)?)?)?)?)?\\z")

/** 复制的文字、朗读、请求上下文和导出里不带引用标记。 */
fun stripCitations(text: String): String = text.replace(CITATION, "")

/** 思考内容里的引用标记只说明格式，没有角标可对应，展示时一并去掉。 */
fun stripCitationMentions(text: String): String = text.replace(CITATION_MENTION, "")

/** 仅供流式展示：去掉正文末尾还没写完的引用标记。 */
fun stripPartialCitation(text: String): String = text.replace(PARTIAL_CITATION, "")

// ---------------------------------------------------------------------------
// 规范 JSON：与 TypeScript 端 JSON.stringify 的字段存在性保持一致
// ---------------------------------------------------------------------------

/**
 * 把回复序列化成跨语言比对用的规范 JSON。
 *
 * TypeScript 的 `{ ...reply, status }` 会保留原有字段、`undefined` 在
 * JSON.stringify 时消失；这里按同样规则输出：model / replay 恒在，
 * thinking / search / stopReason / usage / files / error 有值才输出。
 */
object ReplyJson {
    fun encode(reply: AssistantMessage): JsonObject = buildJsonObject {
        put("id", reply.id)
        put("role", reply.role)
        put("createdAt", reply.createdAt)
        put("model", reply.model?.let(::encodeModel) ?: JsonNull)
        put("status", reply.status.wireName())
        put("blocks", JsonArray(reply.blocks.map(::encodeBlock)))
        reply.thinking?.let { put("thinking", it) }
        reply.search?.let { put("search", it) }
        reply.stopReason?.let { put("stopReason", it.wireName()) }
        reply.usage?.let { put("usage", encodeUsage(it)) }
        put("replay", reply.replay?.let { JsonArray(it) } ?: JsonNull)
        reply.files?.let { files -> put("files", JsonArray(files.map(::encodeOutputFile))) }
        reply.error?.let { put("error", encodeError(it)) }
    }

    fun encodeBlock(block: ReplyBlock): JsonObject = when (block) {
        is ThinkingPart -> buildJsonObject {
            put("type", "thinking")
            put("thinking", block.thinking)
            block.signature?.let { put("signature", it) }
            block.startedAt?.let { put("startedAt", it) }
            block.endedAt?.let { put("endedAt", it) }
            block.elapsedSeconds?.let { put("elapsedSeconds", tsNumber(it)) }
        }

        is TextPart -> buildJsonObject {
            put("type", "text")
            put("text", block.text)
            block.citations?.let { citations ->
                put("citations", JsonArray(citations.map(::encodeCitation)))
            }
            block.isTemplate?.let { put("isTemplate", it) }
        }

        is ToolPart -> buildJsonObject {
            put("type", "tool")
            put("toolCallId", block.toolCallId)
            put("tool", block.tool)
            put("input", block.input)
            put("status", block.status.wireName())
            put("output", block.output)
            put("exitCode", block.exitCode?.let(::JsonPrimitive) ?: JsonNull)
            put("durationMs", block.durationMs?.let(::JsonPrimitive) ?: JsonNull)
            put("sources", block.sources?.let { sources -> JsonArray(sources.map(::encodeSearchSource)) } ?: JsonNull)
            put("pages", block.pages?.let { pages -> JsonArray(pages.map(::encodeFetchedPage)) } ?: JsonNull)
        }

        is ServerToolUseBlock -> buildJsonObject {
            put("type", "server_tool_use")
            put("id", block.id)
            put("name", block.name.wireName())
            put("input", encodeServerToolInput(block.input))
            put("caller", buildJsonObject { put("type", block.caller.type) })
            put("kind", block.kind.wireName())
        }

        is WebSearchToolResultBlock -> buildJsonObject {
            put("type", "web_search_tool_result")
            put("tool_use_id", block.toolUseId)
            put("content", JsonArray(block.content.map(::encodeWebSearchContent)))
            put("kind", block.kind.wireName())
        }

        is WebFetchToolResultBlock -> buildJsonObject {
            put("type", "web_fetch_tool_result")
            put("tool_use_id", block.toolUseId)
            put("content", encodeWebFetchContent(block.content))
            put("kind", block.kind.wireName())
            block.signature?.let { put("signature", it) }
        }
    }

    private fun encodeModel(model: ModelRef): JsonObject = buildJsonObject {
        put("provider", model.provider)
        put("name", model.name)
    }

    private fun encodeUsage(usage: ReplyUsage): JsonObject = buildJsonObject {
        put("input", usage.input)
        put("output", usage.output)
        put("cacheRead", usage.cacheRead)
        put("cacheWrite", usage.cacheWrite)
        put("cost", tsNumber(usage.cost))
    }

    private fun encodeOutputFile(file: OutputFile): JsonObject = buildJsonObject {
        put("path", file.path)
        put("size", file.size)
        put("mtime", file.mtime)
    }

    private fun encodeError(error: ReplyError): JsonObject = buildJsonObject {
        put("kind", error.kind.wireName())
        put("message", error.message)
        error.status?.let { put("status", it) }
        error.localMessage?.let { local ->
            put(
                "localMessage",
                buildJsonObject {
                    put("key", local.key)
                    local.params?.let { params -> put("params", JsonObject(params)) }
                },
            )
        }
    }

    private fun encodeCitation(citation: TextCitation): JsonObject = buildJsonObject {
        put("type", citation.type)
        put("url", citation.url)
        put("title", citation.title?.let(::JsonPrimitive) ?: JsonNull)
        put("cited_text", citation.citedText)
        put("encrypted_index", citation.encryptedIndex)
    }

    private fun encodeSearchSource(source: SearchSource): JsonObject = buildJsonObject {
        put("url", source.url)
        put("title", source.title)
        put("snippet", source.snippet)
        put("siteName", source.siteName?.let(::JsonPrimitive) ?: JsonNull)
        put("siteIcon", source.siteIcon?.let(::JsonPrimitive) ?: JsonNull)
        put("publishedAt", source.publishedAt?.let(::JsonPrimitive) ?: JsonNull)
    }

    private fun encodeFetchedPage(page: FetchedPage): JsonObject = buildJsonObject {
        put("url", page.url)
        put("title", page.title)
    }

    private fun encodeServerToolInput(input: ServerToolInput): JsonObject = when (input) {
        is ServerToolInput.Search -> buildJsonObject {
            put("action", "search")
            input.query?.let { put("query", it) }
            put("queries", JsonArray(input.queries.map(::JsonPrimitive)))
        }

        is ServerToolInput.OpenPage -> buildJsonObject {
            put("action", "open_page")
            put("url", input.url)
        }

        is ServerToolInput.FindInPage -> buildJsonObject {
            put("action", "find_in_page")
            put("url", input.url)
            put("pattern", input.pattern)
        }

        is ServerToolInput.ReadLink -> buildJsonObject {
            put("action", "read_link")
            put("url", input.url)
        }
    }

    private fun encodeWebSearchContent(content: WebSearchContent): JsonObject = when (content) {
        is WebSearchResult -> buildJsonObject {
            put("type", "web_search_result")
            put("title", content.title)
            put("url", content.url)
            content.imageUrl?.let { put("image_url", it) }
            put("snippet", content.snippet)
            put("site_icon", content.siteIcon?.let(::JsonPrimitive) ?: JsonNull)
            put("site_name", content.siteName?.let(::JsonPrimitive) ?: JsonNull)
            put("encrypted_content", content.encryptedContent)
            put("page_age", content.pageAge?.let(::JsonPrimitive) ?: JsonNull)
        }

        is WebSearchToolResultError -> buildJsonObject {
            put("type", "web_search_tool_result_error")
            put("error_code", content.errorCode.wireName())
        }
    }

    private fun encodeWebFetchContent(content: WebFetchContent): JsonObject = when (content) {
        is WebFetchResult -> buildJsonObject {
            put("type", "web_fetch_result")
            put("url", content.url)
            put(
                "content",
                buildJsonObject {
                    put("type", content.content.type)
                    put(
                        "source",
                        buildJsonObject {
                            put("type", content.content.source.type)
                            put("media_type", content.content.source.mediaType)
                            put("data", content.content.source.data)
                        },
                    )
                    put("title", content.content.title?.let(::JsonPrimitive) ?: JsonNull)
                },
            )
            put("published_at", content.publishedAt?.let(::JsonPrimitive) ?: JsonNull)
        }

        is WebFetchToolResultError -> buildJsonObject {
            put("type", "web_fetch_tool_result_error")
            put("error_code", content.errorCode.wireName())
        }
    }

    /** JSON.stringify 把整数值的 number 输出成 `0` 而不是 `0.0`。 */
    private fun tsNumber(value: Double): JsonPrimitive =
        if (value.isFinite() && value == floor(value) && abs(value) <= 9_007_199_254_740_992.0) {
            JsonPrimitive(value.toLong())
        } else {
            JsonPrimitive(value)
        }
}

// buildJsonObject 的 put 只接受 JsonElement；这几个重载让规范 JSON 的构造保持易读。
private fun JsonObjectBuilder.put(key: String, value: String) {
    put(key, JsonPrimitive(value))
}

private fun JsonObjectBuilder.put(key: String, value: Long) {
    put(key, JsonPrimitive(value))
}

private fun JsonObjectBuilder.put(key: String, value: Int) {
    put(key, JsonPrimitive(value))
}

private fun JsonObjectBuilder.put(key: String, value: Boolean) {
    put(key, JsonPrimitive(value))
}

private fun JsonObjectBuilder.put(key: String, value: Double) {
    put(key, JsonPrimitive(value))
}
