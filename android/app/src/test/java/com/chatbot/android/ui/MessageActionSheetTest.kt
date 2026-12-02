package com.chatbot.android.ui

import com.chatbot.android.domain.AssistantMessage
import com.chatbot.android.domain.FileAttachment
import com.chatbot.android.domain.ModelRef
import com.chatbot.android.domain.ReplyError
import com.chatbot.android.domain.ReplyErrorKind
import com.chatbot.android.domain.ReplyStatus
import com.chatbot.android.domain.ReplyStopReason
import com.chatbot.android.domain.ReplyUsage
import com.chatbot.android.domain.ReplyViewBuilder
import com.chatbot.android.domain.TextPart
import com.chatbot.android.domain.UserMessage
import com.chatbot.android.ui.markdown.AssistantReply
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** 长按菜单列出哪些项、哪些能用，以及「复制全文」复制的内容。 */
class MessageActionSheetTest {
    private val file = FileAttachment("f1", "a.txt", 3, isImage = false, mimeType = "text/plain")

    @Test
    fun `a question offers copy and edit`() {
        val question = UserMessage(id = "u1", content = "问", files = emptyList(), createdAt = 0)

        assertEquals(
            listOf(
                MessageMenuEntry(MessageMenuKey.COPY, enabled = true),
                MessageMenuEntry(MessageMenuKey.EDIT, enabled = true),
            ),
            messageMenuEntries(question, canAct = true, copyable = true),
        )
    }

    @Test
    fun `a question with only attachments cannot be copied`() {
        val question = UserMessage(id = "u1", content = "", files = listOf(file), createdAt = 0)

        assertEquals(
            listOf(
                MessageMenuEntry(MessageMenuKey.COPY, enabled = false),
                MessageMenuEntry(MessageMenuKey.EDIT, enabled = true),
            ),
            messageMenuEntries(question, canAct = true, copyable = false),
        )
    }

    @Test
    fun `nothing can be edited or regenerated while busy or without a model`() {
        val question = UserMessage(id = "u1", content = "问", files = emptyList(), createdAt = 0)
        val reply = reply(text = "答")

        val keys = listOf(MessageMenuKey.EDIT, MessageMenuKey.REGENERATE)
        assertTrue(messageMenuEntries(question, canAct = false, copyable = true).none { it.enabled && it.key in keys })
        assertTrue(messageMenuEntries(reply, canAct = false, copyable = true).none { it.enabled && it.key in keys })
    }

    @Test
    fun `a reply offers copy and regenerate and token usage only when something was recorded`() {
        val bare = reply(text = "答")
        assertEquals(
            listOf(
                MessageMenuEntry(MessageMenuKey.COPY, enabled = true),
                MessageMenuEntry(MessageMenuKey.REGENERATE, enabled = true),
            ),
            messageMenuEntries(bare, canAct = true, copyable = true),
        )

        val withModel = bare.copy(model = ModelRef("p", "a"))
        assertEquals(
            listOf(
                MessageMenuEntry(MessageMenuKey.COPY, enabled = true),
                MessageMenuEntry(MessageMenuKey.REGENERATE, enabled = true),
                MessageMenuEntry(MessageMenuKey.USAGE, enabled = true),
            ),
            messageMenuEntries(withModel, canAct = true, copyable = true),
        )

        val withUsage = bare.copy(
            usage = ReplyUsage(input = 1, output = 2, cacheRead = 0, cacheWrite = 0, cost = 0.0),
        )
        assertTrue(MessageMenuKey.USAGE in messageMenuEntries(withUsage, canAct = true, copyable = true).map { it.key })
    }

    @Test
    fun `a refused reply cannot be regenerated`() {
        val refused = reply(text = "").copy(stopReason = ReplyStopReason.REFUSAL)

        val entries = messageMenuEntries(refused, canAct = true, copyable = true)

        assertEquals(
            MessageMenuEntry(MessageMenuKey.REGENERATE, enabled = false),
            entries.first { it.key == MessageMenuKey.REGENERATE },
        )
    }

    @Test
    fun `copying a reply joins the answer and the template with a blank line`() {
        val both = reply(text = "回答").let { message ->
            message.copy(blocks = message.blocks + TextPart(text = "模板提示", isTemplate = true))
        }

        assertEquals("回答\n\n模板提示", replyCopyText(model(both), streaming = false))
        assertEquals("回答", replyCopyText(model(reply(text = "回答")), streaming = false))
    }

    @Test
    fun `copying a failed reply copies the explanation instead`() {
        val failed = reply(text = "").copy(
            status = ReplyStatus.ERROR,
            error = ReplyError(kind = ReplyErrorKind.INTERNAL, message = "raw"),
        )

        assertEquals("服务器内部错误，请稍后再试", replyCopyText(model(failed), streaming = false))
    }

    @Test
    fun `a refused reply copies only the template answer`() {
        val refused = reply(text = "已按协议丢弃的正文").copy(stopReason = ReplyStopReason.REFUSAL)

        assertEquals(
            "你好，这个问题我暂时无法回答，让我们换个话题再聊聊吧。",
            replyCopyText(model(refused), streaming = false),
        )
    }

    @Test
    fun `a reply still streaming copies the partial answer without notices`() {
        val streaming = reply(text = "写了一半").copy(
            status = ReplyStatus.STREAMING,
            blocks = listOf(TextPart(text = "写了一半"), TextPart(text = "模板", isTemplate = true)),
        )

        assertEquals("写了一半", replyCopyText(model(streaming), streaming = true))
    }

    private fun reply(text: String): AssistantMessage =
        AssistantMessage(
            id = "r1",
            createdAt = 0,
            status = ReplyStatus.DONE,
            blocks = if (text.isEmpty()) emptyList() else listOf(TextPart(text)),
            replay = null,
        )

    private fun model(message: AssistantMessage): AssistantReply =
        AssistantReply(
            message = message,
            view = ReplyViewBuilder.build(message, streaming = false),
            answerBlocks = null,
        )
}
