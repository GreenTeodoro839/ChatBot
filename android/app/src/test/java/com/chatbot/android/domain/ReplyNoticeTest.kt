package com.chatbot.android.domain

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** `describeReply`：出错与未正常结束时的提示，文案与 `src/i18n/zh.ts` 一致。 */
class ReplyNoticeTest {

    private fun reply(
        status: ReplyStatus,
        vararg blocks: ReplyBlock,
    ): AssistantMessage = AssistantMessage(
        id = "r1",
        createdAt = 0L,
        status = status,
        blocks = blocks.toList(),
    )

    private fun failed(kind: ReplyErrorKind, status: Int? = null, message: String = "raw"): AssistantMessage =
        reply(ReplyStatus.ERROR).copy(error = ReplyError(kind = kind, message = message, status = status))

    @Test
    fun `each error kind has its own explanation`() {
        assertEquals("找不到所选模型，请检查服务器上的模型配置", describeReply(failed(ReplyErrorKind.MODEL_NOT_FOUND))?.text)
        assertEquals("网络异常，请检查网络或服务器状态", describeReply(failed(ReplyErrorKind.NETWORK))?.text)
        assertEquals("连接中断，回答可能不完整，请重试", describeReply(failed(ReplyErrorKind.DISCONNECTED))?.text)
        assertEquals("服务器返回了无法识别的内容，请检查前后端版本是否一致", describeReply(failed(ReplyErrorKind.PROTOCOL))?.text)
        assertEquals("沙箱不可用，请检查服务器上的配置", describeReply(failed(ReplyErrorKind.SANDBOX_UNAVAILABLE))?.text)
    }

    @Test
    fun `http errors depend on the status code`() {
        assertEquals("登录已失效，请重新登录", describeReply(failed(ReplyErrorKind.HTTP, status = 401))?.text)
        assertEquals("内容过大，请精简后重试", describeReply(failed(ReplyErrorKind.HTTP, status = 413))?.text)
        assertEquals("请求过于频繁，请稍后再试", describeReply(failed(ReplyErrorKind.HTTP, status = 429))?.text)
        assertEquals("请求失败，请稍后再试", describeReply(failed(ReplyErrorKind.HTTP))?.text)
    }

    @Test
    fun `error is a red notice, template is shown as the response`() {
        val notice = describeReply(failed(ReplyErrorKind.INTERNAL))!!
        assertEquals("服务器内部错误，请稍后再试", notice.text)
        assertFalse(notice.response)

        val template = reply(ReplyStatus.DONE, TextPart(text = "模板答复", isTemplate = true))
        assertEquals(ReplyNotice("模板答复", response = true), describeReply(template))

        val refused = reply(ReplyStatus.DONE).copy(stopReason = ReplyStopReason.REFUSAL)
        assertEquals(ReplyNotice("你好，这个问题我暂时无法回答，让我们换个话题再聊聊吧。", response = true), describeReply(refused))

        // 导入的历史：错误文案在模板里，仍按错误提示展示。
        val imported = reply(ReplyStatus.ERROR, TextPart(text = "导入时的错误", isTemplate = true))
        assertEquals(ReplyNotice("导入时的错误"), describeReply(imported))
    }

    @Test
    fun `normal and stopped replies have no notice`() {
        assertNull(describeReply(reply(ReplyStatus.DONE, TextPart(text = "正文"))))
        assertNull(describeReply(reply(ReplyStatus.STOPPED, TextPart(text = "写了一半"))))
        assertNull(describeReply(reply(ReplyStatus.STREAMING, ThinkingPart(thinking = "想"))))
        assertTrue(describeReply(reply(ReplyStatus.ERROR)) == null)
    }
}
