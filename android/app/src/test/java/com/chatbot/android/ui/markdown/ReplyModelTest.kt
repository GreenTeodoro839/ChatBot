package com.chatbot.android.ui.markdown

import com.chatbot.android.domain.AssistantMessage
import com.chatbot.android.domain.CommandStatus
import com.chatbot.android.domain.ReplyStatus
import com.chatbot.android.domain.ReplyStep
import com.chatbot.android.domain.ReplyViewBuilder
import com.chatbot.android.domain.ServerToolInput
import com.chatbot.android.domain.ServerToolKind
import com.chatbot.android.domain.ServerToolName
import com.chatbot.android.domain.ServerToolUseBlock
import com.chatbot.android.domain.Source
import com.chatbot.android.domain.StepStatus
import com.chatbot.android.domain.TextPart
import com.chatbot.android.domain.ThinkingPart
import com.chatbot.android.domain.ToolCaller
import com.chatbot.android.domain.ToolPart
import com.chatbot.android.domain.ToolPartStatus
import com.chatbot.android.domain.WebFetchResultKind
import com.chatbot.android.domain.WebFetchToolResultBlock
import com.chatbot.android.domain.WebFetchToolResultError
import com.chatbot.android.domain.WebFetchErrorCode
import com.chatbot.android.domain.WebSearchResult
import com.chatbot.android.domain.WebSearchResultKind
import com.chatbot.android.domain.WebSearchToolResultBlock
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 回复的界面模型与步骤文案：正文按 ReplyView 取（工具调用前的文字进入时间线），
 * 已经结束的回复缓存推导结果，生成中的回复每次重新推导。
 */
class ReplyModelTest {

    private fun assistant(vararg blocks: com.chatbot.android.domain.ReplyBlock): AssistantMessage = AssistantMessage(
        id = "m1",
        createdAt = 0L,
        status = ReplyStatus.DONE,
        blocks = blocks.toList(),
    )

    private fun tool(name: String, status: ToolPartStatus): ToolPart = ToolPart(
        toolCallId = "t-$name",
        tool = name,
        input = JsonPrimitive(""),
        status = status,
        output = "",
    )

    private fun source(index: Int): Source = Source(
        url = "https://example.com/$index",
        title = "标题 $index",
        siteName = "example.com",
        publishedAt = null,
        snippet = null,
        siteIcon = null,
        index = index,
    )

    @Test
    fun `finished reply splits only the final answer into blocks`() {
        val message = assistant(
            ThinkingPart(thinking = "想一想", startedAt = 1L),
            TextPart(text = "先查一下"),
            tool("bash", ToolPartStatus.DONE),
            TextPart(text = "# 标题\n\n段落"),
        )

        val reply = ReplyModelCache().get(message, streaming = false)

        val view = reply.view
        assertTrue(view.steps[0] is ReplyStep.Thinking)
        assertEquals("先查一下", (view.steps[1] as ReplyStep.Preamble).markdown)
        assertEquals(
            listOf(MarkdownBlock.Heading(1, "标题", closed = true), MarkdownBlock.Paragraph("段落", closed = true)),
            reply.answerBlocks,
        )
        assertNull(
            ReplyViewBuilder.build(assistant(TextPart("先查一下"), tool("bash", ToolPartStatus.DONE)), streaming = false).answer,
        )
    }

    @Test
    fun `a finished reply is derived once and reused while another reply streams`() {
        val cache = ReplyModelCache()
        val finished = assistant(TextPart("a\n\nb"), tool("bash", ToolPartStatus.DONE))
        val streaming = assistant(TextPart("正在写")).copy(id = "m2", status = ReplyStatus.STREAMING)

        val first = cache.get(finished, streaming = false)
        assertSame(first, cache.get(finished, streaming = false))
        cache.get(streaming, streaming = true)
        assertSame(first, cache.get(finished, streaming = false))

        val active = cache.get(streaming, streaming = true)
        assertNull(active.answerBlocks)
        assertTrue(cache.get(streaming.copy(blocks = listOf(TextPart("正在写更多"))), streaming = true) !== active)
    }

    @Test
    fun `streaming reply gets its blocks once it finishes`() {
        val cache = ReplyModelCache()
        val message = assistant(TextPart("第一段\n\n第二段")).copy(status = ReplyStatus.STREAMING)

        assertNull(cache.get(message, streaming = true).answerBlocks)

        val done = cache.get(message.copy(status = ReplyStatus.DONE), streaming = false)
        assertEquals(listOf(true, true), done.answerBlocks?.map { it.closed })
        assertSame(done, cache.get(done.message, streaming = false))
    }

    @Test
    fun `every reply block subtype is handled by the model`() {
        val serverTool = ServerToolUseBlock(
            id = "srv1",
            name = ServerToolName.DEEPSEEK_WEB_SEARCH,
            input = ServerToolInput.Search(queries = listOf("q")),
            caller = ToolCaller(),
            kind = ServerToolKind.SEARCH,
        )
        val searchResult = WebSearchToolResultBlock(
            toolUseId = "srv1",
            content = listOf(
                WebSearchResult(
                    title = "标题",
                    url = "https://example.com",
                    snippet = "摘要",
                    encryptedContent = "enc",
                ),
            ),
            kind = WebSearchResultKind.SEARCH,
        )
        val fetchResult = WebFetchToolResultBlock(
            toolUseId = "srv-orphan",
            content = WebFetchToolResultError(WebFetchErrorCode.UNAVAILABLE),
            kind = WebFetchResultKind.READ_LINK,
        )

        val reply = ReplyModelCache().get(
            assistant(serverTool, searchResult, fetchResult, TextPart("正文")),
            streaming = false,
        )

        assertEquals(listOf(MarkdownBlock.Paragraph("正文", closed = true)), reply.answerBlocks)
        assertEquals(1, reply.view.sources.size)
    }

    @Test
    fun `a reply without an answer has no blocks`() {
        val reply = ReplyModelCache().get(
            assistant(ThinkingPart(thinking = "想", startedAt = 1L, endedAt = 2L)).copy(status = ReplyStatus.STOPPED),
            streaming = false,
        )
        assertTrue(reply.answerBlocks!!.isEmpty())
    }

    // -----------------------------------------------------------------------
    // 文案
    // -----------------------------------------------------------------------

    @Test
    fun `search row text follows the web copy`() {
        fun search(
            status: StepStatus,
            kind: ServerToolKind = ServerToolKind.SEARCH,
            queries: List<String> = listOf("q"),
            results: List<Source> = emptyList(),
        ) = ReplyStep.Search("k", kind, queries, results, status)

        assertEquals(
            SearchStepText.Searching(listOf("q"), image = false),
            searchStepText(search(StepStatus.WIP), streaming = true, replyStopped = false),
        )
        assertEquals(
            SearchStepText.Searching(emptyList(), image = true),
            searchStepText(search(StepStatus.WIP, ServerToolKind.IMAGE_SEARCH, queries = emptyList()), true, false),
        )
        assertEquals(
            SearchStepText.Stopped,
            searchStepText(search(StepStatus.FAILED), streaming = false, replyStopped = true),
        )
        assertEquals(
            SearchStepText.Failed,
            searchStepText(search(StepStatus.FAILED), streaming = false, replyStopped = false),
        )
        assertEquals(SearchStepText.NoResult(deep = false), searchStepText(search(StepStatus.DONE, results = emptyList()), false, false))
        assertEquals(
            SearchStepText.Results(count = 3, deep = true),
            searchStepText(search(StepStatus.DONE, ServerToolKind.DEEP_SEARCH, results = (1..3).map(::source)), false, false),
        )

        assertEquals("已阅读 3 个网页", searchResultsLabel(3, deep = false))
        assertEquals("已阅读 1 个网页", searchResultsLabel(1, deep = false))
        assertEquals("搜索到 1 个网页", searchResultsLabel(1, deep = true))
        assertEquals("搜索到 12 个网页", searchResultsLabel(12, deep = true))
        assertEquals("未搜索到合适内容", searchNoResultLabel(deep = true))
        assertEquals("未搜索到相关内容", searchNoResultLabel(deep = false))
        assertEquals("浏览 1 个页面", openPagesLabel(1))
        assertEquals("浏览 7 个页面", openPagesLabel(7))
    }

    @Test
    fun `command outcome duration and single-line title`() {
        fun command(
            status: CommandStatus,
            exitCode: Int? = null,
            command: String = "ls",
        ) = ReplyStep.Command("t", command, status, exitCode, durationMs = 0L, output = "")

        assertNull(commandOutcome(command(CommandStatus.WIP)))
        assertNull(commandOutcome(command(CommandStatus.DONE, exitCode = 0)))
        assertNull(commandOutcome(command(CommandStatus.DONE, exitCode = null)))
        assertEquals(CommandOutcome.TimedOut, commandOutcome(command(CommandStatus.TIMEOUT)))
        assertEquals(CommandOutcome.Stopped, commandOutcome(command(CommandStatus.STOPPED)))
        assertEquals(CommandOutcome.ExitCode(127), commandOutcome(command(CommandStatus.FAILED, exitCode = 127)))
        assertEquals(CommandOutcome.Failed, commandOutcome(command(CommandStatus.FAILED)))
        assertEquals("退出码 127", commandOutcomeLabel(CommandOutcome.ExitCode(127)))
        assertEquals("已超时", commandOutcomeLabel(CommandOutcome.TimedOut))
        assertEquals("已停止", commandOutcomeLabel(CommandOutcome.Stopped))
        assertEquals("执行失败", commandOutcomeLabel(CommandOutcome.Failed))

        // 换行连同两侧缩进合成一个空格，制表符换成空格。
        assertEquals("ls -la && echo done", commandTitle("ls -la\n  &&\techo done"))
        assertEquals("320ms", formatDuration(320))
        assertEquals("1.2s", formatDuration(1_200))
        assertEquals("12.0s", formatDuration(12_000))
    }
}
