package com.chatbot.android.domain

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * `ReplyViewBuilder` 的纯 JVM 测试：时间线、引用角标、来源编号与折叠区标题。
 */
class ReplyViewTest {
    // -----------------------------------------------------------------------
    // 时间线与正文
    // -----------------------------------------------------------------------

    @Test
    fun `builds thinking tool timeline and a citation answer`() {
        val message = assistant(
            blocks = listOf(
                ThinkingPart(thinking = "先想一想", startedAt = 1_000, endedAt = 3_000),
                tool(
                    id = "t-search",
                    name = "web_search",
                    input = json("query" to "kotlin coroutines"),
                    status = ToolPartStatus.DONE,
                    sources = listOf(
                        SearchSource(
                            url = "https://www.a.com/x",
                            title = "A 页",
                            snippet = "摘要",
                            siteName = "A 站",
                            siteIcon = null,
                            publishedAt = null,
                        ),
                    ),
                ),
                tool(
                    id = "t-fetch",
                    name = "web_fetch",
                    input = json("url" to "https://b.com/p"),
                    status = ToolPartStatus.DONE,
                    pages = listOf(FetchedPage("https://b.com/p#frag", "B 页")),
                ),
                tool(
                    id = "t-bash",
                    name = "bash",
                    input = json("command" to "ls -la"),
                    status = ToolPartStatus.DONE,
                    output = "file\n",
                    exitCode = 0,
                    durationMs = 120L,
                ),
                tool(
                    id = "t-read",
                    name = "read_file",
                    input = json("path" to "notes.md"),
                    status = ToolPartStatus.DONE,
                ),
                TextPart(
                    text = "结论见 [x]\n",
                    citations = listOf(
                        TextCitation(
                            url = "https://www.a.com/x",
                            title = "A 页",
                            citedText = "cited",
                            encryptedIndex = "",
                        ),
                    ),
                ),
            ),
        )

        val view = ReplyViewBuilder.build(message, streaming = false)

        assertEquals(5, view.steps.size)
        val thinking = view.steps[0] as ReplyStep.Thinking
        assertEquals("thinking-0", thinking.key)
        assertEquals("先想一想", thinking.blocks.single().thinking)

        val search = view.steps[1] as ReplyStep.Search
        assertEquals("t-search", search.key)
        assertEquals(ServerToolKind.SEARCH, search.kind)
        assertEquals(listOf("kotlin coroutines"), search.queries)
        assertEquals(StepStatus.DONE, search.status)
        assertEquals(listOf("https://www.a.com/x"), search.results.map { it.url })

        val open = view.steps[2] as ReplyStep.Open
        assertEquals("t-fetch", open.key)
        assertEquals(
            PageItem("t-fetch", "https://b.com/p#frag", "B 页", StepStatus.DONE),
            open.pages.single(),
        )

        val command = view.steps[3] as ReplyStep.Command
        assertEquals("t-bash", command.key)
        assertEquals("ls -la", command.command)
        assertEquals(CommandStatus.DONE, command.status)
        assertEquals(0, command.exitCode)
        assertEquals(120L, command.durationMs)
        assertEquals("file\n", command.output)

        val file = view.steps[4] as ReplyStep.File
        assertEquals("t-read", file.key)
        assertEquals("read_file", file.tool)
        assertEquals("notes.md", file.path)
        assertEquals(SandboxStepStatus.DONE, file.status)

        // 引用角标插在块尾空白之前，复制的纯文本不带标记。
        assertEquals("结论见 [x][citation:1]\n", view.answer?.markdown)
        assertEquals("结论见 [x]\n", view.answer?.text)
        assertEquals(listOf("https://www.a.com/x", "https://b.com/p#frag"), view.sources.map { it.url })
        assertEquals(listOf(1, 2), view.sources.map { it.index })
        assertEquals(listOf("https://www.a.com/x"), view.searchResults.map { it.url })
        assertEquals(2, ReplyViewBuilder.getTotalThinkingSeconds(view.steps, nowMs = 0))
    }

    @Test
    fun `preamble text before tools stays in the steps and trailing text is the answer`() {
        val message = assistant(
            blocks = listOf(
                TextPart("先查一下"),
                ThinkingPart(thinking = "想", startedAt = 0, endedAt = 1_000),
                tool(
                    id = "t-bash",
                    name = "bash",
                    input = json("command" to "echo hi"),
                    status = ToolPartStatus.DONE,
                    output = "hi\n",
                    exitCode = 0,
                ),
                TextPart("最终答案"),
            ),
        )

        val view = ReplyViewBuilder.build(message, streaming = false)

        val preamble = view.steps[0] as ReplyStep.Preamble
        assertEquals("text-0", preamble.key)
        assertEquals("先查一下", preamble.markdown)
        assertTrue(view.steps[1] is ReplyStep.Thinking)
        assertTrue(view.steps[2] is ReplyStep.Command)
        assertEquals("最终答案", view.answer?.markdown)
        assertEquals("最终答案", view.answer?.text)
    }

    @Test
    fun `template text blocks are ignored and do not split adjacent thinking`() {
        val message = assistant(
            blocks = listOf(
                ThinkingPart(thinking = "第一段", startedAt = 0, endedAt = 1_000),
                TextPart(text = "模板提示", isTemplate = true),
                ThinkingPart(thinking = "第二段", startedAt = 1_000, endedAt = 2_000),
            ),
        )

        val view = ReplyViewBuilder.build(message, streaming = false)

        val thinking = view.steps.single() as ReplyStep.Thinking
        assertEquals(2, thinking.blocks.size)
        assertNull(view.answer)
    }

    // -----------------------------------------------------------------------
    // 来源编号与去重
    // -----------------------------------------------------------------------

    @Test
    fun `deduplicates sources and numbers them by first appearance`() {
        val message = assistant(
            blocks = listOf(
                tool(
                    id = "t-search-1",
                    name = "web_search",
                    input = json("query" to "q1"),
                    status = ToolPartStatus.DONE,
                    sources = listOf(
                        SearchSource("https://a.com/1", "A1", "", "站点A", null, null),
                        SearchSource("https://dup.com/x", "Dup", "", null, null, null),
                    ),
                ),
                tool(
                    id = "t-search-2",
                    name = "web_search",
                    input = json("query" to "q2"),
                    status = ToolPartStatus.DONE,
                    sources = listOf(
                        SearchSource("https://dup.com/x", "Dup 2", "补的摘要", null, null, "2026-01-01"),
                        SearchSource("https://b.com/2", "B2", "", null, null, null),
                    ),
                ),
                tool(
                    id = "t-fetch",
                    name = "web_fetch",
                    input = json("url" to "https://dup.com/x"),
                    status = ToolPartStatus.DONE,
                    pages = listOf(FetchedPage("https://dup.com/x", "Dup")),
                ),
                TextPart(
                    text = "引用 ",
                    citations = listOf(
                        TextCitation(
                            url = "https://dup.com/x",
                            citedText = "cited",
                            encryptedIndex = "",
                        ),
                        TextCitation(
                            url = "https://c.com/3",
                            title = "C3",
                            citedText = "cited",
                            encryptedIndex = "",
                        ),
                    ),
                ),
            ),
        )

        val view = ReplyViewBuilder.build(message, streaming = false)

        assertEquals(
            listOf("https://a.com/1", "https://dup.com/x", "https://b.com/2", "https://c.com/3"),
            view.sources.map { it.url },
        )
        assertEquals(listOf(1, 2, 3, 4), view.sources.map { it.index })
        // 同一网页只编号一次，后面的元数据补齐已有条目。
        val dup = view.sources[1]
        assertEquals("Dup", dup.title)
        assertEquals("dup.com", getSiteName(dup.url))
        assertEquals("补的摘要", dup.snippet)
        assertEquals("2026-01-01", dup.publishedAt)
        assertEquals(listOf("https://a.com/1", "https://dup.com/x", "https://b.com/2"), view.searchResults.map { it.url })
        // [citation:N] 插在块尾空白之前。
        assertEquals("引用[citation:2][citation:4] ", view.answer?.markdown)
        val search = view.steps.filterIsInstance<ReplyStep.Search>().single()
        assertEquals(listOf("q1", "q2"), search.queries)
        assertEquals(listOf("https://a.com/1", "https://dup.com/x", "https://b.com/2"), search.results.map { it.url })
        assertEquals("补的摘要", search.results[1].snippet)
    }

    @Test
    fun `server tool use and result blocks become one search step`() {
        val message = assistant(
            blocks = listOf(
                ServerToolUseBlock(
                    id = "s1",
                    name = ServerToolName.DEEPSEEK_WEB_SEARCH,
                    input = ServerToolInput.Search(queries = listOf("q")),
                    caller = ToolCaller(),
                    kind = ServerToolKind.SEARCH,
                ),
                WebSearchToolResultBlock(
                    toolUseId = "s1",
                    content = listOf(
                        WebSearchResult(
                            title = "R",
                            url = "https://r.com/1",
                            snippet = "s",
                            siteName = "R 站",
                            encryptedContent = "",
                            pageAge = "2026-01-01T00:00:00Z",
                        ),
                    ),
                    kind = WebSearchResultKind.SEARCH,
                ),
                TextPart(
                    text = "答案",
                    citations = listOf(
                        TextCitation(
                            url = "https://r.com/1",
                            title = "R",
                            citedText = "cited",
                            encryptedIndex = "",
                        ),
                    ),
                ),
            ),
        )

        val view = ReplyViewBuilder.build(message, streaming = false)

        val search = view.steps.single() as ReplyStep.Search
        assertEquals("s1", search.key)
        assertEquals(ServerToolKind.SEARCH, search.kind)
        assertEquals(listOf("q"), search.queries)
        assertEquals(StepStatus.DONE, search.status)
        assertEquals("https://r.com/1", search.results.single().url)
        assertEquals("答案[citation:1]", view.answer?.markdown)
        assertEquals(1, view.sources.size)
        assertEquals(1, view.searchResults.size)
    }

    @Test
    fun `streaming hides a partial citation at the end of the answer`() {
        val message = assistant(
            blocks = listOf(TextPart("正在写 [citation:1")),
            status = ReplyStatus.STREAMING,
        )

        val view = ReplyViewBuilder.build(message, streaming = true)

        assertEquals("正在写 ", view.answer?.markdown)
        assertEquals("正在写 ", view.answer?.text)
    }

    // -----------------------------------------------------------------------
    // 折叠区
    // -----------------------------------------------------------------------

    @Test
    fun `isToolProcess counts only permanent tool steps`() {
        val withoutTools = listOf(
            ReplyStep.Thinking("thinking", emptyList()),
            ReplyStep.Preamble("text", "说明"),
            ReplyStep.ReadLink("read", emptyList()),
            ReplyStep.File("file", "read_file", "a.txt", SandboxStepStatus.DONE),
        )
        assertFalse(ReplyViewBuilder.isToolProcess(withoutTools))
        assertTrue(
            ReplyViewBuilder.isToolProcess(
                withoutTools + ReplyStep.Sandbox("sandbox", SandboxStepStatus.DONE),
            ),
        )
    }

    @Test
    fun `shouldShowAreaTitle follows the thinking flag or tool process`() {
        val search = ReplyStep.Search("s", ServerToolKind.SEARCH, emptyList(), emptyList(), StepStatus.DONE)
        val sandbox = ReplyStep.Sandbox("x", SandboxStepStatus.DONE)

        assertFalse(
            ReplyViewBuilder.shouldShowAreaTitle(
                assistant(blocks = emptyList(), thinking = false),
                viewOf(search),
            ),
        )
        assertTrue(
            ReplyViewBuilder.shouldShowAreaTitle(
                assistant(blocks = emptyList(), thinking = true),
                viewOf(search),
            ),
        )
        // 未记录请求开关时，按是否有思考内容判断。
        assertTrue(
            ReplyViewBuilder.shouldShowAreaTitle(
                assistant(blocks = emptyList(), thinking = null),
                viewOf(ReplyStep.Thinking("t", listOf(ThinkingPart("x")))),
            ),
        )
        assertTrue(
            ReplyViewBuilder.shouldShowAreaTitle(
                assistant(blocks = emptyList(), thinking = false),
                viewOf(search, sandbox),
            ),
        )
    }

    @Test
    fun `defaultAreaExpanded collapses after a final answer`() {
        assertTrue(ReplyViewBuilder.defaultAreaExpanded(streaming = true, hasResponse = false))
        assertTrue(ReplyViewBuilder.defaultAreaExpanded(streaming = true, hasResponse = true))
        assertFalse(ReplyViewBuilder.defaultAreaExpanded(streaming = false, hasResponse = true))
        assertTrue(ReplyViewBuilder.defaultAreaExpanded(streaming = false, hasResponse = false))
    }

    @Test
    fun `getAreaTitle follows streaming completed and stopped states`() {
        val searchWip = ReplyStep.Search(
            "s",
            ServerToolKind.SEARCH,
            listOf("q"),
            emptyList(),
            StepStatus.WIP,
        )
        assertEquals("正在搜索", areaTitle(listOf(searchWip), streaming = true))
        assertEquals(
            "图像搜索中...",
            areaTitle(
                listOf(searchWip.copy(kind = ServerToolKind.IMAGE_SEARCH)),
                streaming = true,
            ),
        )
        assertEquals(
            "正在浏览网页",
            areaTitle(
                listOf(ReplyStep.Open("o", listOf(PageItem("p", "https://a.com", "A", StepStatus.WIP)))),
                streaming = true,
            ),
        )
        assertEquals(
            "正在浏览网页",
            areaTitle(
                listOf(ReplyStep.Find("f", listOf(FindPattern("p", "k", StepStatus.WIP)))),
                streaming = true,
            ),
        )
        assertEquals(
            "正在阅读",
            areaTitle(
                listOf(ReplyStep.ReadLink("r", listOf(PageItem("p", "https://a.com", "A", StepStatus.WIP)))),
                streaming = true,
            ),
        )
        assertEquals(
            "正在运行命令",
            areaTitle(
                listOf(ReplyStep.Command("c", "ls", CommandStatus.WIP, null, null, "")),
                streaming = true,
            ),
        )
        assertEquals("正在思考", areaTitle(emptyList(), streaming = true))
        assertEquals("正在处理", areaTitle(emptyList(), streaming = true, thinking = false))
        assertEquals("已停止", areaTitle(listOf(searchWip), streaming = false))

        val thinking = ReplyStep.Thinking(
            "t",
            listOf(ThinkingPart("x", startedAt = 0, endedAt = 2_000)),
        )
        assertEquals(
            "已思考（用时 2 秒）",
            areaTitle(listOf(thinking), streaming = false, answer = ReplyAnswer("答案", "答案")),
        )
        assertEquals(
            "已思考（用时 1 秒）",
            areaTitle(
                listOf(
                    ReplyStep.Thinking(
                        "t",
                        listOf(ThinkingPart("x", startedAt = 0, endedAt = 1_000)),
                    ),
                ),
                streaming = false,
                answer = ReplyAnswer("答案", "答案"),
            ),
        )
        assertEquals(
            "深度思考",
            areaTitle(
                listOf(ReplyStep.Thinking("t", listOf(ThinkingPart("x")))),
                streaming = false,
                answer = ReplyAnswer("答案", "答案"),
            ),
        )
        assertEquals(
            "已完成",
            areaTitle(
                listOf(thinking),
                streaming = false,
                answer = ReplyAnswer("答案", "答案"),
                thinking = false,
            ),
        )
    }

    // -----------------------------------------------------------------------
    // 停止的回复
    // -----------------------------------------------------------------------

    @Test
    fun `stopped reply marks unfinished bash and sandbox steps as stopped`() {
        val message = assistant(
            status = ReplyStatus.STOPPED,
            blocks = listOf(
                tool(
                    id = "bash-stopped",
                    name = "bash",
                    input = json("command" to "sleep 100"),
                    status = ToolPartStatus.ERROR,
                    exitCode = null,
                ),
                tool(
                    id = "bash-failed",
                    name = "bash",
                    input = json("command" to "false"),
                    status = ToolPartStatus.ERROR,
                    exitCode = 1,
                ),
                tool(
                    id = "bash-timeout",
                    name = "bash",
                    input = json("command" to "sleep 999"),
                    status = ToolPartStatus.TIMEOUT,
                ),
                tool(
                    id = "sandbox",
                    name = "create_sandbox",
                    input = JsonObject(emptyMap()),
                    status = ToolPartStatus.ERROR,
                ),
                tool(
                    id = "read",
                    name = "read_file",
                    input = json("path" to "a.txt"),
                    status = ToolPartStatus.ERROR,
                ),
                tool(
                    id = "list",
                    name = "list_dir",
                    input = JsonObject(emptyMap()),
                    status = ToolPartStatus.DONE,
                ),
            ),
        )

        val view = ReplyViewBuilder.build(message, streaming = false)
        val commands = view.steps.filterIsInstance<ReplyStep.Command>()
        val files = view.steps.filterIsInstance<ReplyStep.File>()
        val sandbox = view.steps.filterIsInstance<ReplyStep.Sandbox>().single()

        assertEquals(
            listOf(CommandStatus.STOPPED, CommandStatus.FAILED, CommandStatus.TIMEOUT),
            commands.map { it.status },
        )
        assertEquals(SandboxStepStatus.STOPPED, sandbox.status)
        assertEquals(listOf("a.txt", "."), files.map { it.path })
        assertEquals(listOf(SandboxStepStatus.STOPPED, SandboxStepStatus.DONE), files.map { it.status })
    }

    @Test
    fun `errored reply keeps unfinished bash as failed`() {
        val message = assistant(
            status = ReplyStatus.ERROR,
            blocks = listOf(
                tool(
                    id = "bash",
                    name = "bash",
                    input = json("command" to "sleep 100"),
                    status = ToolPartStatus.ERROR,
                    exitCode = null,
                ),
            ),
        )

        val view = ReplyViewBuilder.build(message, streaming = false)

        assertEquals(
            CommandStatus.FAILED,
            (view.steps.single() as ReplyStep.Command).status,
        )
    }

    // -----------------------------------------------------------------------
    // 测试支架
    // -----------------------------------------------------------------------

    private fun assistant(
        blocks: List<ReplyBlock>,
        status: ReplyStatus = ReplyStatus.DONE,
        thinking: Boolean? = true,
    ): AssistantMessage = AssistantMessage(
        id = "r1",
        createdAt = 0,
        model = ModelRef("p", "a"),
        thinking = thinking,
        search = false,
        status = status,
        blocks = blocks,
        replay = null,
    )

    private fun tool(
        id: String,
        name: String,
        input: JsonObject,
        status: ToolPartStatus,
        output: String = "",
        exitCode: Int? = null,
        durationMs: Long? = null,
        sources: List<SearchSource>? = null,
        pages: List<FetchedPage>? = null,
    ): ToolPart = ToolPart(
        toolCallId = id,
        tool = name,
        input = input,
        status = status,
        output = output,
        exitCode = exitCode,
        durationMs = durationMs,
        sources = sources,
        pages = pages,
    )

    private fun json(vararg pairs: Pair<String, String>): JsonObject = buildJsonObject {
        for ((key, value) in pairs) {
            put(key, JsonPrimitive(value))
        }
    }

    private fun viewOf(vararg steps: ReplyStep): ReplyView = ReplyView(
        steps = steps.toList(),
        answer = null,
        sources = emptyList(),
        searchResults = emptyList(),
    )

    private fun areaTitle(
        steps: List<ReplyStep>,
        streaming: Boolean,
        answer: ReplyAnswer? = null,
        thinking: Boolean = true,
    ): String = ReplyViewBuilder.getAreaTitle(
        view = ReplyView(steps, answer, emptyList(), emptyList()),
        streaming = streaming,
        nowMs = 0,
        thinking = thinking,
    )
}
