package com.chatbot.android.ui.markdown

import com.chatbot.android.domain.AssistantMessage
import com.chatbot.android.domain.ReplyStatus
import com.chatbot.android.domain.ServerToolInput
import com.chatbot.android.domain.ServerToolKind
import com.chatbot.android.domain.ServerToolName
import com.chatbot.android.domain.ServerToolUseBlock
import com.chatbot.android.domain.TextPart
import com.chatbot.android.domain.ThinkingPart
import com.chatbot.android.domain.ToolCaller
import com.chatbot.android.domain.ToolPart
import com.chatbot.android.domain.ToolPartStatus
import com.chatbot.android.domain.WebFetchErrorCode
import com.chatbot.android.domain.WebFetchResultKind
import com.chatbot.android.domain.WebFetchToolResultBlock
import com.chatbot.android.domain.WebFetchToolResultError
import com.chatbot.android.domain.WebSearchResult
import com.chatbot.android.domain.WebSearchResultKind
import com.chatbot.android.domain.WebSearchToolResultBlock
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class FlattenReplyTest {

    private fun assistant(
        vararg blocks: com.chatbot.android.domain.ReplyBlock,
        status: ReplyStatus = ReplyStatus.STREAMING,
    ): AssistantMessage = AssistantMessage(
        id = "m1",
        createdAt = 0L,
        status = status,
        blocks = blocks.toList(),
    )

    private fun tool(status: ToolPartStatus = ToolPartStatus.RUNNING): ToolPart = ToolPart(
        toolCallId = "t1",
        tool = "bash",
        input = JsonPrimitive("ls"),
        status = status,
        output = "",
    )

    @Test
    fun `thinking text and tool become stable keyed items in order`() {
        val message = assistant(
            ThinkingPart(thinking = "想一想", startedAt = 1L),
            TextPart(text = "# 标题\n\n段落"),
            tool(),
        )

        val items = flattenAssistantReply(message, isStreaming = true)

        assertEquals(
            listOf("m1:0:0", "m1:1:0", "m1:1:1", "m1:2:0"),
            items.map { it.key },
        )
        val thinking = items[0] as ReplyRenderItem.Thinking
        assertEquals(0, thinking.blockIndex)
        assertEquals("想一想", thinking.part.thinking)
        assertTrue(thinking.isStreaming)

        val markdown = items.filterIsInstance<ReplyRenderItem.Markdown>()
        assertEquals(listOf(0, 1), markdown.map { it.subIndex })
        assertTrue(markdown[0].block is MarkdownBlock.Heading)
        assertTrue(markdown[1].block is MarkdownBlock.Paragraph)

        val summary = items[3] as ReplyRenderItem.ToolSummary
        assertEquals(2, summary.blockIndex)
        assertEquals("bash", summary.toolPart.tool)
        assertEquals(ToolPartStatus.RUNNING, summary.toolPart.status)
    }

    @Test
    fun `every ReplyBlock subtype is handled`() {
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
                )
            ),
            kind = WebSearchResultKind.SEARCH,
        )
        val fetchResult = WebFetchToolResultBlock(
            toolUseId = "srv1",
            content = WebFetchToolResultError(WebFetchErrorCode.UNAVAILABLE),
            kind = WebFetchResultKind.READ_LINK,
        )

        val items = flattenAssistantReply(
            assistant(serverTool, searchResult, fetchResult, TextPart("正文"), status = ReplyStatus.DONE),
            isStreaming = false,
        )

        assertEquals(1, items.size)
        assertEquals("m1:3:0", items.single().key)
        assertTrue(items.single() is ReplyRenderItem.Markdown)
    }

    @Test
    fun `keys stay unique across multiple text blocks`() {
        val items = flattenAssistantReply(
            assistant(
                TextPart("a\n\nb"),
                tool(status = ToolPartStatus.DONE),
                TextPart("c"),
            ),
            isStreaming = false,
        )

        assertEquals(listOf("m1:0:0", "m1:0:1", "m1:1:0", "m1:2:0"), items.map { it.key })
        assertEquals(items.size, items.map { it.key }.toSet().size)
    }

    @Test
    fun `empty text produces no render items`() {
        assertTrue(flattenAssistantReply(assistant(TextPart("")), isStreaming = true).isEmpty())
    }

    @Test
    fun `streaming flag is forwarded to thinking items`() {
        val streaming = flattenAssistantReply(
            assistant(ThinkingPart(thinking = "想", startedAt = 1L)),
            isStreaming = true,
        ).single() as ReplyRenderItem.Thinking
        assertTrue(streaming.isStreaming)

        val finished = flattenAssistantReply(
            assistant(
                ThinkingPart(thinking = "想", startedAt = 1L, endedAt = 2L),
                status = ReplyStatus.DONE,
            ),
            isStreaming = false,
        ).single() as ReplyRenderItem.Thinking
        assertTrue(!finished.isStreaming)
    }

    @Test
    fun `streaming blocks keep the trailing block open`() {
        val items = flattenAssistantReply(
            assistant(TextPart("第一段\n\n第二段")),
            isStreaming = true,
        ).filterIsInstance<ReplyRenderItem.Markdown>()

        assertEquals(listOf(true, false), items.map { it.block.closed })
    }
}
