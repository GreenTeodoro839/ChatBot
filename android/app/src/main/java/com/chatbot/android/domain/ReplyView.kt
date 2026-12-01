package com.chatbot.android.domain

import kotlin.math.floor
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * `src/services/chat/view.ts` 的 1:1 移植。
 *
 * 由回复的内容块推导界面需要的结构：思考与工具步骤的时间线、带引用角标的正文、
 * 可引用的来源列表。只做纯计算，不改动内容块（内容块要原样回传）。
 * 不依赖 Android SDK，可在纯 JVM 单测里跑。
 *
 * 与 Web 版一致的地方：
 * - 来源按搜索结果、打开的网页在回复中出现的顺序编号，同一 URL 只编号一次。
 * - 引用角标插在文本块末尾的空白之前，模型自己写的 `[citation:N]` 保留在 markdown 里。
 * - 流式时末尾半截的引用标记先隐藏，避免它以普通正文闪现。
 * - 工具调用前的说明文字进入可折叠区，最后一段正文才是回答。
 */

data class Source(
    val url: String,
    val title: String,
    /** 优先使用服务端站点名，没有时使用域名（去掉 www.） */
    val siteName: String,
    /** 搜索结果为 RFC 3339，阅读链接为爬虫提取的原始日期 */
    val publishedAt: String?,
    /** 明文摘要与站点图标；缺少元数据时为 null */
    val snippet: String?,
    val siteIcon: String?,
    /** 引用角标与搜索结果列表上的编号，从 1 开始 */
    val index: Int,
)

/** 新的工具块只有进行中、成功和失败三种展示状态。 */
enum class StepStatus { WIP, DONE, FAILED }

/** 命令保留超时与停止状态，界面据此显示「已超时」「已停止」而不是普通失败。 */
enum class CommandStatus { WIP, DONE, FAILED, TIMEOUT, STOPPED }

/** 沙箱里的文件与建沙箱步骤；回复被停止时用 STOPPED 而不是失败。 */
enum class SandboxStepStatus { WIP, DONE, FAILED, STOPPED }

data class PageItem(
    val id: String,
    val url: String?,
    val title: String,
    val status: StepStatus,
)

data class FindPattern(
    val id: String,
    val pattern: String,
    val status: StepStatus,
)

/** 思考与工具步骤的时间线。 */
sealed interface ReplyStep {
    /** 该步骤的稳定标识，用作列表 key。 */
    val key: String

    /** 相邻思考块沿用同一个圆点和 Markdown。 */
    data class Thinking(
        override val key: String,
        val blocks: List<ThinkingPart>,
    ) : ReplyStep

    /** 工具调用前输出的说明文字。 */
    data class Preamble(
        override val key: String,
        val markdown: String,
    ) : ReplyStep

    data class Search(
        override val key: String,
        val kind: ServerToolKind,
        val queries: List<String>,
        val results: List<Source>,
        val status: StepStatus,
    ) : ReplyStep

    data class Open(
        override val key: String,
        val pages: List<PageItem>,
    ) : ReplyStep

    data class Find(
        override val key: String,
        val patterns: List<FindPattern>,
    ) : ReplyStep

    data class ReadLink(
        override val key: String,
        val links: List<PageItem>,
    ) : ReplyStep

    /** bash 的调用参数、结束状态和（保存下来的）流式输出。 */
    data class Command(
        override val key: String,
        /** 完整命令；界面把换行压成空格显示在一行，展开后按原文显示 */
        val command: String,
        val status: CommandStatus,
        val exitCode: Int?,
        val durationMs: Long?,
        val output: String,
    ) : ReplyStep

    /** list_dir、read_file、write_file。 */
    data class File(
        override val key: String,
        val tool: String,
        val path: String,
        val status: SandboxStepStatus,
    ) : ReplyStep

    /** 创建沙箱：只显示一句短说明。 */
    data class Sandbox(
        override val key: String,
        val status: SandboxStepStatus,
    ) : ReplyStep
}

/** 最后一个思考或工具块之后的正文；markdown 里在引用处插入了 [citation:N]。 */
data class ReplyAnswer(val markdown: String, val text: String)

data class ReplyView(
    val steps: List<ReplyStep>,
    val answer: ReplyAnswer?,
    /** 正文引用可指向的全部来源，按编号排列 */
    val sources: List<Source>,
    /** 搜索到的网页（去重），用于底部汇总与搜索结果列表 */
    val searchResults: List<Source>,
)

fun isDeepSearchKind(kind: ServerToolKind): Boolean =
    kind == ServerToolKind.DEEP_SEARCH || kind == ServerToolKind.DEEP_IMAGE_SEARCH

fun isImageSearchKind(kind: ServerToolKind): Boolean =
    kind == ServerToolKind.IMAGE_SEARCH || kind == ServerToolKind.DEEP_IMAGE_SEARCH

/**
 * 只接受 HTTP / HTTPS：来自服务端或归档的链接会渲染成可点击链接或交给系统浏览器。
 * 与 WHATWG `new URL(value)` 的判断保持一致（域名大小写、反斜杠按斜杠处理）。
 */
fun isWebUrl(value: String): Boolean = webHost(value) != null

/** 优先使用服务端站点名，没有时使用域名（去掉 www.）。 */
fun getSiteName(url: String): String = webHost(url)?.removePrefix("www.").orEmpty()

/**
 * 提取 http(s) 网址的 host。完整复刻 WHATWG 解析器不现实，这里覆盖实际会遇到的形态：
 * 带用户信息、端口、IPv6、反斜杠，以及非 ASCII 域名；解析不出 host 时返回 null。
 */
private fun webHost(value: String): String? {
    val text = jsTrim(value).replace('\\', '/')
    val colon = text.indexOf(':')
    if (colon <= 0) {
        return null
    }
    val scheme = text.substring(0, colon).lowercase()
    if (scheme != "http" && scheme != "https") {
        return null
    }
    if (!text.startsWith("//", colon + 1)) {
        return null
    }
    var rest = text.substring(colon + 3)
    val cut = rest.indexOfFirst { it == '/' || it == '?' || it == '#' }
    if (cut >= 0) {
        rest = rest.substring(0, cut)
    }
    val at = rest.lastIndexOf('@')
    if (at >= 0) {
        rest = rest.substring(at + 1)
    }
    if (rest.isEmpty()) {
        return null
    }
    val host = if (rest.startsWith("[")) {
        val close = rest.indexOf(']')
        if (close <= 1) {
            return null
        }
        rest.substring(1, close)
    } else {
        val portColon = rest.indexOf(':')
        val raw = if (portColon >= 0) rest.substring(0, portColon) else rest
        if (raw.isEmpty()) {
            return null
        }
        if (raw.any { it <= ' ' || it in "<>\"{}|^`" }) {
            return null
        }
        raw
    }
    return host.lowercase()
}

object ReplyViewBuilder {
    /**
     * 由回复的内容块构建视图。`when (block)` 对 [ReplyBlock] 穷举且没有 else：
     * 新增块类型时编译器直接报错，强制在这里处理。
     */
    fun build(message: AssistantMessage, streaming: Boolean): ReplyView {
        val stoppedReply = message.status == ReplyStatus.STOPPED
        val results = mutableMapOf<String, ReplyBlock>()
        for (block in message.blocks) {
            when (block) {
                is WebSearchToolResultBlock -> results[block.toolUseId] = block
                is WebFetchToolResultBlock -> results[block.toolUseId] = block
                is ThinkingPart, is TextPart, is ToolPart, is ServerToolUseBlock -> Unit
            }
        }

        val registry = SourceRegistry()
        val searchResults = mutableListOf<Source>()
        val steps = mutableListOf<ReplyStep>()
        val mergedSearch = mutableMapOf<ServerToolKind, Int>()
        var mergedThinking: Int? = null
        var pendingText = mutableListOf<PendingText>()

        fun addSearchResult(source: Source?) {
            if (source != null && searchResults.none { it.url == source.url }) {
                searchResults += source
            }
        }

        // 来源编号按搜索结果、打开的网页在回复中出现的顺序，与正文引用无关。
        // 新工具块与后端编号规则一致：搜索成功时按结果数组顺序登记，读网页成功时登记
        // pages[0].url（去掉片段的请求网址）；失败和还没结束的不登记，同一网址只编号一次。
        for (block in message.blocks) {
            when (block) {
                is ServerToolUseBlock -> {
                    val result = results[block.id]
                    if (result is WebSearchToolResultBlock) {
                        for (item in result.content) {
                            if (item is WebSearchResult) {
                                addSearchResult(
                                    registry.add(
                                        url = item.url,
                                        title = item.title,
                                        publishedAt = item.pageAge,
                                        metadata = SourceMetadata(
                                            snippet = item.snippet,
                                            siteIcon = item.siteIcon,
                                            siteName = item.siteName,
                                        ),
                                    ),
                                )
                            }
                        }
                    } else if (result is WebFetchToolResultBlock &&
                        result.content is WebFetchResult &&
                        block.kind == ServerToolKind.DEEP_SEARCH
                    ) {
                        val content = result.content as WebFetchResult
                        registry.add(content.url, content.content.title, content.publishedAt)
                    }
                }

                is ToolPart -> {
                    if (block.status == ToolPartStatus.DONE) {
                        if (block.tool == "web_search") {
                            for (item in block.sources.orEmpty()) {
                                addSearchResult(addSearchSource(registry, item))
                            }
                        } else if (block.tool == "web_fetch") {
                            val page = getFetchedPage(block)
                            if (page != null && page.url.isNotEmpty()) {
                                registry.add(page.url, page.title.ifEmpty { page.url }, null)
                            }
                        }
                    }
                }

                is ThinkingPart,
                is TextPart,
                is WebSearchToolResultBlock,
                is WebFetchToolResultBlock -> Unit
            }
        }

        fun flushPreamble() {
            if (pendingText.isEmpty()) {
                return
            }
            val preamble = joinTextBlocks(pendingText, registry, streaming)
            if (jsTrim(preamble.markdown).isNotEmpty()) {
                steps += ReplyStep.Preamble(
                    key = "text-${pendingText.first().index}",
                    markdown = preamble.markdown,
                )
            }
            pendingText = mutableListOf()
        }

        message.blocks.forEachIndexed { index, block ->
            when (block) {
                is ThinkingPart -> {
                    val merged = mergedThinking
                    if (merged != null) {
                        val step = steps[merged] as ReplyStep.Thinking
                        steps[merged] = step.copy(blocks = step.blocks + block)
                    } else if (block.thinking.isNotEmpty()) {
                        flushPreamble()
                        mergedThinking = steps.size
                        steps += ReplyStep.Thinking(
                            key = "thinking-$index",
                            blocks = listOf(block),
                        )
                    }
                }

                is TextPart -> {
                    // 模板统一由 describeReply 展示，不能混入模型正文或工具步骤前的说明文字；
                    // 它也不打断相邻思考块的合并。
                    if (block.isTemplate == true) {
                        return@forEachIndexed
                    }
                    mergedThinking = null
                    pendingText += PendingText(index, block.text, block.citations)
                }

                is ToolPart -> {
                    mergedThinking = null
                    when (block.tool) {
                        "bash" -> {
                            flushPreamble()
                            steps += ReplyStep.Command(
                                key = block.toolCallId,
                                command = getInputText(block.input, "command") ?: "",
                                status = getCommandStatus(block, stoppedReply),
                                exitCode = block.exitCode,
                                durationMs = block.durationMs,
                                output = block.output,
                            )
                            return@forEachIndexed
                        }

                        "list_dir", "read_file", "write_file" -> {
                            flushPreamble()
                            steps += ReplyStep.File(
                                key = block.toolCallId,
                                tool = block.tool,
                                path = getInputText(block.input, "path")
                                    ?: if (block.tool == "list_dir") "." else "",
                                status = getSandboxStepStatus(block, stoppedReply),
                            )
                            return@forEachIndexed
                        }

                        "create_sandbox" -> {
                            flushPreamble()
                            steps += ReplyStep.Sandbox(
                                key = block.toolCallId,
                                status = getSandboxStepStatus(block, stoppedReply),
                            )
                            return@forEachIndexed
                        }
                    }
                    // 联网工具映射到搜索和浏览步骤，其余工具没有可展示的步骤。
                    if (block.tool != "web_search" && block.tool != "web_fetch") {
                        return@forEachIndexed
                    }
                    flushPreamble()
                    val status = getToolStatus(block)
                    if (block.tool == "web_search") {
                        val query = getInputText(block.input, "query")?.let(::jsTrim) ?: ""
                        val found = if (block.status == ToolPartStatus.DONE) {
                            block.sources.orEmpty().mapNotNull { addSearchSource(registry, it) }
                        } else {
                            emptyList()
                        }
                        // 各次搜索聚合到第一次出现的位置，显示为普通的「已阅读 N 个网页」。
                        val target = mergedSearch[ServerToolKind.SEARCH]
                        if (target != null) {
                            val step = steps[target] as ReplyStep.Search
                            steps[target] = step.copy(
                                queries = if (query.isEmpty()) step.queries else step.queries + query,
                                results = step.results + found.filterNot { source ->
                                    step.results.any { it.url == source.url }
                                },
                                status = mergeStatus(listOf(step.status, status)),
                            )
                        } else {
                            mergedSearch[ServerToolKind.SEARCH] = steps.size
                            steps += ReplyStep.Search(
                                key = block.toolCallId,
                                kind = ServerToolKind.SEARCH,
                                queries = if (query.isEmpty()) emptyList() else listOf(query),
                                results = found,
                                status = status,
                            )
                        }
                        return@forEachIndexed
                    }
                    // 成功了用去掉片段的实际网址，失败或进行中才退回调用参数里的网址。
                    val fetched = getFetchedPage(block)
                    val url = fetched?.url?.takeIf { it.isNotEmpty() }
                        ?: getInputText(block.input, "url")
                        ?: ""
                    val page = PageItem(
                        id = block.toolCallId,
                        url = url.takeIf(::isWebUrl),
                        title = fetched?.title?.takeIf { it.isNotEmpty() } ?: url,
                        status = status,
                    )
                    // 相邻的读网页合并成一步「浏览 N 个页面」。
                    val last = steps.lastOrNull()
                    if (last is ReplyStep.Open) {
                        steps[steps.lastIndex] = last.copy(pages = last.pages + page)
                    } else {
                        steps += ReplyStep.Open(key = page.id, pages = listOf(page))
                    }
                }

                is ServerToolUseBlock -> {
                    mergedThinking = null
                    val result = results[block.id]
                    val fetched = (result as? WebFetchToolResultBlock)?.content as? WebFetchResult
                    // 只有签名、没有明文 URL 的网页仍用于请求，但没有可展示的链接。
                    if (block.input is ServerToolInput.ReadLink &&
                        (block.input as ServerToolInput.ReadLink).url.isEmpty() &&
                        fetched?.url.isNullOrEmpty()
                    ) {
                        return@forEachIndexed
                    }
                    flushPreamble()
                    val status = getStatus(result, streaming)
                    when (val input = block.input) {
                        is ServerToolInput.Search -> {
                            val queries = input.queries
                            val found = if (result is WebSearchToolResultBlock) {
                                result.content.mapNotNull { item ->
                                    if (item is WebSearchResult) {
                                        registry.add(
                                            url = item.url,
                                            title = item.title,
                                            publishedAt = item.pageAge,
                                            metadata = SourceMetadata(
                                                snippet = item.snippet,
                                                siteIcon = item.siteIcon,
                                                siteName = item.siteName,
                                            ),
                                        )
                                    } else {
                                        null
                                    }
                                }
                            } else {
                                emptyList()
                            }
                            // 普通搜索按种类聚合到首次出现的位置；边想边搜只合并相邻、同种类的调用。
                            val last = steps.lastOrNull()
                            val target = if (isDeepSearchKind(block.kind)) {
                                if (last is ReplyStep.Search && last.kind == block.kind) {
                                    steps.lastIndex
                                } else {
                                    null
                                }
                            } else {
                                mergedSearch[block.kind]
                            }
                            if (target != null) {
                                val step = steps[target] as ReplyStep.Search
                                steps[target] = step.copy(
                                    queries = step.queries + queries,
                                    results = step.results + found.filterNot { source ->
                                        step.results.any { it.url == source.url }
                                    },
                                    status = mergeStatus(listOf(step.status, status)),
                                )
                            } else {
                                steps += ReplyStep.Search(
                                    key = block.id,
                                    kind = block.kind,
                                    queries = queries.toList(),
                                    results = found,
                                    status = status,
                                )
                                if (!isDeepSearchKind(block.kind)) {
                                    mergedSearch[block.kind] = steps.lastIndex
                                }
                            }
                        }

                        is ServerToolInput.ReadLink -> {
                            // 阅读链接仅展示进行态；成功、失败或中止后隐藏，原始结果仍保留用于后续请求。
                            if (status != StepStatus.WIP) {
                                return@forEachIndexed
                            }
                            val page = pageItem(block.id, input.url, fetched, status)
                            val last = steps.lastOrNull()
                            if (last is ReplyStep.ReadLink) {
                                steps[steps.lastIndex] = last.copy(links = last.links + page)
                            } else {
                                steps += ReplyStep.ReadLink(key = page.id, links = listOf(page))
                            }
                        }

                        is ServerToolInput.OpenPage -> {
                            val page = pageItem(block.id, input.url, fetched, status)
                            val last = steps.lastOrNull()
                            if (last is ReplyStep.Open) {
                                steps[steps.lastIndex] = last.copy(pages = last.pages + page)
                            } else {
                                steps += ReplyStep.Open(key = page.id, pages = listOf(page))
                            }
                        }

                        is ServerToolInput.FindInPage -> {
                            val item = FindPattern(block.id, input.pattern, status)
                            val last = steps.lastOrNull()
                            if (last is ReplyStep.Find) {
                                steps[steps.lastIndex] = last.copy(patterns = last.patterns + item)
                            } else {
                                steps += ReplyStep.Find(key = item.id, patterns = listOf(item))
                            }
                        }
                    }
                }

                is WebSearchToolResultBlock, is WebFetchToolResultBlock -> {
                    mergedThinking = null
                }
            }
        }

        val answer = if (pendingText.isNotEmpty()) {
            joinTextBlocks(pendingText, registry, streaming)
        } else {
            null
        }
        return ReplyView(
            steps = steps.map { canonicalStep(it, registry) },
            answer = answer?.takeIf { it.text.isNotEmpty() },
            sources = registry.finalList(),
            searchResults = searchResults.map(registry::canonical),
        )
    }

    /**
     * 常驻的工具步骤：搜索、浏览、查找、命令、文件和创建沙箱。
     * 思考、工具调用前的说明文字不算调用；阅读链接只在进行中出现，算了会让标题忽隐忽现。
     */
    fun isToolProcess(steps: List<ReplyStep>): Boolean =
        steps.count {
            it is ReplyStep.Search ||
                it is ReplyStep.Open ||
                it is ReplyStep.Find ||
                it is ReplyStep.Command ||
                it is ReplyStep.File ||
                it is ReplyStep.Sandbox
        } >= 2

    /** 思考总用时（秒）：各思考块用时之和，至少 1 秒；有块缺少用时时返回 null。 */
    fun getTotalThinkingSeconds(steps: List<ReplyStep>, nowMs: Long): Int? {
        var total = 0.0
        for (step in steps) {
            if (step !is ReplyStep.Thinking) {
                continue
            }
            for (block in step.blocks) {
                val elapsed = block.elapsedSeconds
                if (elapsed != null) {
                    total += elapsed * 1000
                    continue
                }
                val startedAt = block.startedAt ?: return null
                total += ((block.endedAt ?: nowMs) - startedAt).toDouble()
            }
        }
        return maxOf(1, jsRound(total / 1000.0))
    }

    /**
     * 折叠区标题；thinking 为 false 时描述工具过程（正在处理 / 已完成），而不是思考用时。
     * 文案与 `src/i18n/zh.ts` 完全一致。
     */
    fun getAreaTitle(
        view: ReplyView,
        streaming: Boolean,
        nowMs: Long,
        hasResponse: Boolean = view.answer != null,
        thinking: Boolean = true,
    ): String {
        if (hasResponse) {
            if (!thinking) {
                return "已完成"
            }
            val count = getTotalThinkingSeconds(view.steps, nowMs) ?: return "深度思考"
            return "已思考（用时 $count 秒）"
        }
        if (!streaming) {
            return "已停止"
        }
        val last = view.steps.lastOrNull()
        if (last is ReplyStep.Search && last.status == StepStatus.WIP) {
            return if (isImageSearchKind(last.kind)) "图像搜索中..." else "正在搜索"
        }
        if ((last is ReplyStep.Open && last.pages.any { it.status == StepStatus.WIP }) ||
            (last is ReplyStep.Find && last.patterns.any { it.status == StepStatus.WIP })
        ) {
            return "正在浏览网页"
        }
        if (last is ReplyStep.ReadLink && last.links.any { it.status == StepStatus.WIP }) {
            return "正在阅读"
        }
        if (last is ReplyStep.Command && last.status == CommandStatus.WIP) {
            return "正在运行命令"
        }
        return if (thinking) "正在思考" else "正在处理"
    }

    /** 是否显示折叠区标题：开启了深度思考，或有两个及以上的常驻工具步骤。 */
    fun shouldShowAreaTitle(message: AssistantMessage, view: ReplyView): Boolean {
        val thinking = message.thinking ?: view.steps.any { it is ReplyStep.Thinking }
        return thinking || isToolProcess(view.steps)
    }

    /** 生成中、或没有正文就结束的回答（被停止或出错）默认展开；有正文的回答结束后折叠。 */
    fun defaultAreaExpanded(streaming: Boolean, hasResponse: Boolean): Boolean =
        streaming || !hasResponse
}

// ---------------------------------------------------------------------------
// 构建细节
// ---------------------------------------------------------------------------

private data class PendingText(
    val index: Int,
    val text: String,
    val citations: List<TextCitation>?,
)

private data class SourceMetadata(
    val snippet: String?,
    val siteIcon: String?,
    val siteName: String?,
)

/**
 * 来源登记：同一 URL 只编号一次，编号按首次出现的顺序。
 * 同一网页可能先被打开，或先返回不完整元数据；后续结果补齐，不覆盖已有正文信息。
 */
private class SourceRegistry {
    private class Entry(
        val url: String,
        var title: String,
        var siteName: String,
        var publishedAt: String?,
        var snippet: String?,
        var siteIcon: String?,
        val index: Int,
    ) {
        fun snapshot(): Source = Source(
            url = url,
            title = title,
            siteName = siteName,
            publishedAt = publishedAt,
            snippet = snippet,
            siteIcon = siteIcon,
            index = index,
        )
    }

    private val entries = mutableListOf<Entry>()
    private val byUrl = mutableMapOf<String, Entry>()

    fun add(
        url: String,
        title: String?,
        publishedAt: String?,
        metadata: SourceMetadata? = null,
    ): Source? {
        if (!isWebUrl(url)) {
            return null
        }
        val siteName = metadata?.siteName?.let(::jsTrim)?.takeIf { it.isNotEmpty() }
            ?: getSiteName(url)
        val snippet = metadata?.snippet?.let(::jsTrim)?.takeIf { it.isNotEmpty() }
        val siteIcon = metadata?.siteIcon?.let(::jsTrim)?.takeIf { it.isNotEmpty() }
        val existing = byUrl[url]
        if (existing != null) {
            // 同一网页可能先被打开，或先返回不完整元数据；后续结果补齐，不覆盖已有正文信息。
            if (existing.title == url && !title.isNullOrEmpty()) {
                existing.title = title
            }
            if (existing.siteName == getSiteName(url)) {
                existing.siteName = siteName
            }
            if (existing.publishedAt.isNullOrEmpty()) {
                existing.publishedAt = publishedAt
            }
            if (existing.snippet.isNullOrEmpty()) {
                existing.snippet = snippet
            }
            if (existing.siteIcon.isNullOrEmpty()) {
                existing.siteIcon = siteIcon
            }
            return existing.snapshot()
        }
        val entry = Entry(
            url = url,
            title = if (title.isNullOrEmpty()) url else title,
            siteName = siteName,
            publishedAt = publishedAt,
            snippet = snippet,
            siteIcon = siteIcon,
            index = entries.size + 1,
        )
        entries += entry
        byUrl[url] = entry
        return entry.snapshot()
    }

    /** 步骤里保存的是登记当时的快照；输出前换成补齐后的最终值。 */
    fun canonical(source: Source): Source = byUrl[source.url]?.snapshot() ?: source

    fun finalList(): List<Source> = entries.map { it.snapshot() }
}

/** 搜索结果与旧的服务端搜索结果共用同一套编号：同一 URL 只编号一次。 */
private fun addSearchSource(registry: SourceRegistry, source: SearchSource): Source? =
    registry.add(
        url = source.url,
        title = source.title,
        publishedAt = source.publishedAt,
        metadata = SourceMetadata(
            snippet = source.snippet,
            siteIcon = source.siteIcon,
            siteName = source.siteName,
        ),
    )

/**
 * 成功读取的网页以 tool_end 的 pages[0] 为准：它的网址已经去掉 #片段，可以直接登记和链接。
 * 失败或还没结束时没有 pages，只能拿调用参数里的网址做展示。
 */
private fun getFetchedPage(tool: ToolPart): FetchedPage? =
    if (tool.status == ToolPartStatus.DONE && !tool.pages.isNullOrEmpty()) {
        tool.pages[0]
    } else {
        null
    }

/** 服务端工具调用页面的展示项。 */
private fun pageItem(
    id: String,
    inputUrl: String,
    fetched: WebFetchResult?,
    status: StepStatus,
): PageItem {
    val url = inputUrl.ifEmpty { fetched?.url.orEmpty() }
    // 标题回退到调用参数里的原始网址，而不是补全后的网址。
    val title = fetched?.content?.title?.takeIf { it.isNotEmpty() } ?: inputUrl
    return PageItem(
        id = id,
        url = url.takeIf(::isWebUrl),
        title = title,
        status = status,
    )
}

/**
 * 文本块拼成一份 markdown：服务端在挂过引用的块之后另起新块，引用位置即块尾。
 * 引用之后的空白（含换行）仍留在被引用的块里，所以 [citation:N] 插在块尾空白之前。
 * 模型自己写在正文里的引用标记保留在 markdown 里交给渲染器换成角标；
 * 复制的纯文本去掉标记，流式时末尾的半截标记也不会闪成正文。
 */
private fun joinTextBlocks(
    blocks: List<PendingText>,
    registry: SourceRegistry,
    streaming: Boolean,
): ReplyAnswer {
    var markdown = ""
    var text = ""
    for (block in blocks) {
        text += block.text
        val indexes = LinkedHashSet<Int>()
        for (citation in block.citations.orEmpty()) {
            val source = registry.add(citation.url, citation.title, null)
            if (source != null) {
                indexes += source.index
            }
        }
        val body = if (indexes.isNotEmpty()) jsTrimEnd(block.text) else block.text
        markdown += body
        for (index in indexes) {
            markdown += "[citation:$index]"
        }
        markdown += block.text.substring(body.length)
    }
    val plain = stripCitations(text)
    return ReplyAnswer(
        markdown = if (streaming) stripPartialCitation(markdown) else markdown,
        text = if (streaming) stripPartialCitation(plain) else plain,
    )
}

private fun getStatus(result: ReplyBlock?, streaming: Boolean): StepStatus {
    if (result == null) {
        return if (streaming) StepStatus.WIP else StepStatus.FAILED
    }
    return when (result) {
        is WebSearchToolResultBlock ->
            if (result.content.any { it is WebSearchToolResultError }) {
                StepStatus.FAILED
            } else {
                StepStatus.DONE
            }

        is WebFetchToolResultBlock ->
            if (result.content is WebFetchResult) StepStatus.DONE else StepStatus.FAILED

        is ThinkingPart, is TextPart, is ToolPart, is ServerToolUseBlock ->
            if (streaming) StepStatus.WIP else StepStatus.FAILED
    }
}

private fun mergeStatus(statuses: List<StepStatus>): StepStatus = when {
    statuses.any { it == StepStatus.WIP } -> StepStatus.WIP
    statuses.all { it == StepStatus.FAILED } -> StepStatus.FAILED
    else -> StepStatus.DONE
}

/** 新的工具块只有进行中、成功和失败三种展示状态；出错和超时都按失败展示。 */
private fun getToolStatus(tool: ToolPart): StepStatus = when (tool.status) {
    ToolPartStatus.RUNNING -> StepStatus.WIP
    ToolPartStatus.DONE -> StepStatus.DONE
    ToolPartStatus.ERROR, ToolPartStatus.TIMEOUT -> StepStatus.FAILED
}

/** 命令保留超时状态，界面据此显示「已超时」而不是普通失败。 */
private fun getCommandStatus(tool: ToolPart, stoppedReply: Boolean): CommandStatus {
    if (stoppedReply && tool.status == ToolPartStatus.ERROR && tool.exitCode == null) {
        return CommandStatus.STOPPED
    }
    return when (tool.status) {
        ToolPartStatus.RUNNING -> CommandStatus.WIP
        ToolPartStatus.TIMEOUT -> CommandStatus.TIMEOUT
        ToolPartStatus.DONE -> CommandStatus.DONE
        ToolPartStatus.ERROR -> CommandStatus.FAILED
    }
}

/** 回复被停止时，没收到结果的沙箱文件步骤显示为中立状态，而不是失败。 */
private fun getSandboxStepStatus(tool: ToolPart, stoppedReply: Boolean): SandboxStepStatus {
    if (stoppedReply && tool.status == ToolPartStatus.ERROR) {
        return SandboxStepStatus.STOPPED
    }
    return when (tool.status) {
        ToolPartStatus.RUNNING -> SandboxStepStatus.WIP
        ToolPartStatus.DONE -> SandboxStepStatus.DONE
        ToolPartStatus.ERROR, ToolPartStatus.TIMEOUT -> SandboxStepStatus.FAILED
    }
}

/** 工具调用参数的字段，不是字符串时按没有处理。 */
private fun getInputText(input: JsonValue, key: String): String? {
    val obj = input as? JsonObject ?: return null
    return (obj[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
}

private fun canonicalStep(step: ReplyStep, registry: SourceRegistry): ReplyStep =
    when (step) {
        is ReplyStep.Search -> step.copy(results = step.results.map(registry::canonical))
        is ReplyStep.Thinking,
        is ReplyStep.Preamble,
        is ReplyStep.Open,
        is ReplyStep.Find,
        is ReplyStep.ReadLink,
        is ReplyStep.Command,
        is ReplyStep.File,
        is ReplyStep.Sandbox -> step
    }

// ---------------------------------------------------------------------------
// JS 字符串语义：`trim` / `trimEnd` 与 `Math.round`
// ---------------------------------------------------------------------------

/** JS 的空白集合：C0 空白、NBSP、BOM、Unicode 空格分隔符与行分隔符。 */
private fun isJsWhitespace(char: Char): Boolean =
    char == ' ' || char == '\t' || char == '\n' || char == '\r' || char == '\u000B' ||
        char == '\u000C' || char == ' ' || char == '﻿' ||
        char == ' ' || char == ' ' || char.category == CharCategory.SPACE_SEPARATOR

private fun jsTrim(value: String): String {
    var start = 0
    var end = value.length
    while (start < end && isJsWhitespace(value[start])) {
        start += 1
    }
    while (end > start && isJsWhitespace(value[end - 1])) {
        end -= 1
    }
    return value.substring(start, end)
}

private fun jsTrimEnd(value: String): String {
    var end = value.length
    while (end > 0 && isJsWhitespace(value[end - 1])) {
        end -= 1
    }
    return value.substring(0, end)
}

/** JS `Math.round`：.5 向上取整。 */
private fun jsRound(value: Double): Int = floor(value + 0.5).toInt()
