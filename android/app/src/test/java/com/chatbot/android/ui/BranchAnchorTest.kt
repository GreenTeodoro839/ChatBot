package com.chatbot.android.ui

import com.chatbot.android.domain.AssistantMessage
import com.chatbot.android.domain.ChatUiState
import com.chatbot.android.domain.Message
import com.chatbot.android.domain.ModelRef
import com.chatbot.android.domain.ReplyStatus
import com.chatbot.android.domain.TextPart
import com.chatbot.android.domain.UserMessage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 切换版本时的锚点规则，对应 Web `MessageList.tsx` 的 `stickyRef` / `restoreScrollRef`：
 * 用户切换版本不贴底，切换器留在原处；发送、编辑提问和切换会话照常贴底。
 */
class BranchAnchorTest {
    private val model = ModelRef("p", "a")

    @Test
    fun `jump key follows the session and the last question`() {
        assertEquals(null to null, jumpKey(ChatUiState()))
        assertEquals("s1" to "u1", jumpKey(session("s1", question("u1"), reply("r1", "答"))))
        // 最后一条提问之后的回答不参与：它们换了，贴底时机不变。
        assertEquals("s1" to "u1", jumpKey(session("s1", question("u1"), reply("r1", "答"), reply("r2", "答"))))
    }

    @Test
    fun `sending editing and switching sessions jump to the bottom`() {
        val tracker = JumpTracker()
        assertTrue("首次进入会话", tracker.onContentChanged("s1" to "u1", branchSwitchPending = false))
        assertFalse("同一个时机不重复跳", tracker.onContentChanged("s1" to "u1", branchSwitchPending = false))
        assertTrue("发出新消息或编辑提问", tracker.onContentChanged("s1" to "u2", branchSwitchPending = false))
        assertTrue("切换会话", tracker.onContentChanged("s2" to "u1", branchSwitchPending = false))
        assertTrue("新对话", tracker.onContentChanged(null to null, branchSwitchPending = false))
    }

    @Test
    fun `switching the version of the last question does not jump to the bottom`() {
        // u1 有两个版本；切到另一版后，最后一条提问变成了 u2。
        val before = session("s1", question("u1"), reply("r1", "答"))
        val after = session("s1", question("u2"), reply("r2", "另一个答"))
        assertNotEquals("贴底时机确实变了", jumpKey(before), jumpKey(after))
        val tracker = JumpTracker()
        assertTrue(tracker.onContentChanged(jumpKey(before), branchSwitchPending = false))

        assertFalse(
            "这次变化是用户在切换版本：不跳",
            tracker.onContentChanged(jumpKey(after), branchSwitchPending = true),
        )
    }

    @Test
    fun `the next message after a version switch still jumps`() {
        val tracker = JumpTracker()
        assertTrue(tracker.onContentChanged("s1" to "u1", branchSwitchPending = false))
        assertFalse(tracker.onContentChanged("s1" to "u2", branchSwitchPending = true))

        assertTrue(tracker.onContentChanged("s1" to "u3", branchSwitchPending = false))
    }

    @Test
    fun `switching a reply version does not change the jump key`() {
        val before = session("s1", question("u1"), reply("r1", "答"))
        val after = session("s1", question("u1"), reply("r2", "另一个答"))

        assertEquals(jumpKey(before), jumpKey(after))
    }

    @Test
    fun `regenerate keeps the jump key so it has to resume following by itself`() {
        val before = session("s1", question("u1"), reply("r1", "答"))
        val after = session("s1", question("u1"), reply("r2", "新答"))

        assertEquals(jumpKey(before), jumpKey(after))
    }

    @Test
    fun `the scroll delta is how far the switcher moved`() {
        // 新版本更长：切换器被推下去 300px，列表跟着往下滚 300px。
        assertEquals(300, branchScrollDelta(anchorTop = 400, switcherTop = 700))
        // 更短：往回滚。
        assertEquals(-120, branchScrollDelta(anchorTop = 400, switcherTop = 280))
        assertEquals(0, branchScrollDelta(anchorTop = 400, switcherTop = 400))
        // 前后有一个位置量不到时不补滚动量。
        assertNull(branchScrollDelta(anchorTop = null, switcherTop = 700))
        assertNull(branchScrollDelta(anchorTop = 400, switcherTop = null))
    }

    @Test
    fun `scrolling by the delta puts the switcher back at the same height`() {
        val before = FakeList(replyHeight = 300).apply { scrollToEnd() }
        val savedTop = before.switcherTop()

        val after = FakeList(replyHeight = 600).apply { scroll = before.scroll }
        val delta = branchScrollDelta(anchorTop = savedTop, switcherTop = after.switcherTop())!!
        assertEquals(300, delta)
        after.scrollBy(delta)

        assertEquals(savedTop, after.switcherTop())
    }

    @Test
    fun `a longer version that moves the switcher more than a viewport still returns to the same height`() {
        val before = FakeList(replyHeight = 300).apply { scrollToEnd() }
        val savedTop = before.switcherTop()

        // 新版本长了 1600px：切换器被推到两屏之外，要补的滚动量比视口还高。
        val after = FakeList(replyHeight = 1900).apply { scroll = before.scroll }
        val delta = branchScrollDelta(anchorTop = savedTop, switcherTop = after.switcherTop())!!
        assertTrue("补的滚动量超过一屏", delta > VIEWPORT_HEIGHT)
        after.scrollBy(delta)

        assertEquals(savedTop, after.switcherTop())
    }

    @Test
    fun `a shorter version near the top of the conversation is held back by the start of the list`() {
        // 对话不长，列表几乎滚不动：提问上方只有 100px。
        val before = FakeList(replyHeight = 600, historyHeight = 100).apply { scrollToEnd() }
        val savedTop = before.switcherTop()

        val after = FakeList(replyHeight = 300, historyHeight = 100).apply { scroll = before.scroll }
        val delta = branchScrollDelta(anchorTop = savedTop, switcherTop = after.switcherTop())!!
        assertEquals(-172, delta)
        after.scrollBy(delta)

        // 新版本短了一截，列表已经退到开头，上面没有内容可用了：切换器回不到原来的高度，比原来高。
        assertEquals(0, after.scroll)
        assertTrue(after.switcherTop() < savedTop)
    }

    @Test
    fun `switching back and forth returns to the same height`() {
        val short = FakeList(replyHeight = 300).apply { scrollToEnd() }
        val savedTop = short.switcherTop()

        val long = FakeList(replyHeight = 600).apply { scroll = short.scroll }
        long.scrollBy(branchScrollDelta(savedTop, long.switcherTop())!!)
        assertEquals(savedTop, long.switcherTop())

        // 切回短的版本：列表自己先退回内容末尾，切换器已经在原处，不用再滚。
        short.scroll = long.scroll
        assertEquals(0, branchScrollDelta(savedTop, short.switcherTop()))
        assertEquals(savedTop, short.switcherTop())
    }

    // -----------------------------------------------------------------------
    // 支架
    // -----------------------------------------------------------------------

    /**
     * 简化的消息列表：前面有 [historyHeight] 的历史，提问 200px，回答 [replyHeight]，
     * 切换器高 28px 贴在回答底部，它就是内容的最后一段。
     * 内容里的位置减去滚动量就是在屏幕上的高度；视口 800px，滚动量在 0 到内容末尾之间。
     */
    private class FakeList(private val replyHeight: Int, private val historyHeight: Int = HISTORY_HEIGHT) {
        private val contentHeight = historyHeight + QUESTION_HEIGHT + replyHeight + SWITCHER_HEIGHT
        private val maxScroll = (contentHeight - VIEWPORT_HEIGHT).coerceAtLeast(0)

        /** 和 `LazyColumn` 一样：内容变短时，滚动量最多留到内容末尾。 */
        var scroll = 0
            set(value) {
                field = value.coerceIn(0, maxScroll)
            }

        private val switcherTopInContent = historyHeight + QUESTION_HEIGHT + replyHeight

        fun scrollToEnd() {
            scroll = maxScroll
        }

        fun scrollBy(delta: Int) {
            scroll = (scroll + delta).coerceIn(0, maxScroll)
        }

        fun switcherTop(): Int = switcherTopInContent - scroll
    }

    private fun session(sessionId: String, vararg messages: Message): ChatUiState =
        ChatUiState(activeSessionId = sessionId, messages = messages.toList())

    private fun question(id: String): UserMessage =
        UserMessage(id = id, content = "问", files = emptyList(), createdAt = 0)

    private fun reply(id: String, text: String): AssistantMessage =
        AssistantMessage(
            id = id,
            createdAt = 0,
            model = model,
            status = ReplyStatus.DONE,
            blocks = listOf(TextPart(text)),
            replay = null,
        )

    private companion object {
        const val HISTORY_HEIGHT = 1000
        const val QUESTION_HEIGHT = 200
        const val SWITCHER_HEIGHT = 28
        const val VIEWPORT_HEIGHT = 800
    }
}
