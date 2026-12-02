package com.chatbot.android.ui

import com.chatbot.android.domain.ModelRef
import com.chatbot.android.domain.ReplyStatus
import com.chatbot.android.domain.ReplyStopReason
import com.chatbot.android.domain.ReplyUsage
import org.junit.Assert.assertEquals
import org.junit.Test

/** Token 用量弹层的文案：千分位、费用金额、结束原因，以及哪些行要列出来。 */
class TokenUsageFormatTest {

    @Test
    fun `token counts use thousands separators`() {
        assertEquals("0", formatTokenCount(0))
        assertEquals("999", formatTokenCount(999))
        assertEquals("1,234", formatTokenCount(1_234))
        assertEquals("1,234,567", formatTokenCount(1_234_567))
    }

    @Test
    fun `cost keeps four significant digits and at least two decimals`() {
        assertEquals("$0.0012", formatCostUsd(0.0012))
        assertEquals("$0.00027", formatCostUsd(0.00027))
        // 再小的金额只留到小数点后六位。
        assertEquals("$0.000012", formatCostUsd(0.00001234))
        assertEquals("$0.1234", formatCostUsd(0.1234))
        assertEquals("$1.235", formatCostUsd(1.23456))
        assertEquals("$12.35", formatCostUsd(12.3456))
        assertEquals("$1.20", formatCostUsd(1.2))
        assertEquals("$0.00", formatCostUsd(0.0))
        assertEquals("—", formatCostUsd(Double.NaN))
        assertEquals("—", formatCostUsd(Double.POSITIVE_INFINITY))
    }

    @Test
    fun `stop reasons are described in chinese`() {
        assertEquals("正常结束", formatStopReason(ReplyStopReason.END_TURN, ReplyStatus.DONE))
        assertEquals("达到输出上限", formatStopReason(ReplyStopReason.MAX_TOKENS, ReplyStatus.DONE))
        assertEquals("达到步数上限", formatStopReason(ReplyStopReason.MAX_STEPS, ReplyStatus.DONE))
        assertEquals("安全拒绝", formatStopReason(ReplyStopReason.REFUSAL, ReplyStatus.DONE))
        assertEquals("调用工具", formatStopReason(ReplyStopReason.TOOL_USE, ReplyStatus.DONE))
        // 手动停止和出错中断的回复没有记录原因。
        assertEquals("已停止", formatStopReason(null, ReplyStatus.STOPPED))
        assertEquals("出错中断", formatStopReason(null, ReplyStatus.ERROR))
        assertEquals("未记录", formatStopReason(null, ReplyStatus.DONE))
    }

    @Test
    fun `rows list what was recorded in order`() {
        val usage = ReplyUsage(input = 1_234, output = 567, cacheRead = 1_024, cacheWrite = 512, cost = 0.0012)

        val rows = tokenUsageRows(
            model = ModelRef("deepseek", "deepseek-chat"),
            usage = usage,
            stopReason = ReplyStopReason.MAX_TOKENS,
            status = ReplyStatus.DONE,
        )

        assertEquals(
            listOf(
                TokenUsageRow("模型", "deepseek / deepseek-chat"),
                TokenUsageRow("输入 Token", "1,234"),
                TokenUsageRow("输出 Token", "567"),
                TokenUsageRow("缓存读取", "1,024"),
                TokenUsageRow("缓存写入", "512"),
                TokenUsageRow("估算费用", "$0.0012"),
                TokenUsageRow("结束原因", "达到输出上限"),
            ),
            rows,
        )
    }

    @Test
    fun `zero caches and zero cost are left out`() {
        val usage = ReplyUsage(input = 10, output = 20, cacheRead = 0, cacheWrite = 0, cost = 0.0)

        val rows = tokenUsageRows(model = null, usage = usage, stopReason = null, status = ReplyStatus.DONE)

        assertEquals(
            listOf(TokenUsageRow("输入 Token", "10"), TokenUsageRow("输出 Token", "20")),
            rows,
        )
    }

    @Test
    fun `a stopped reply says so even without a recorded reason`() {
        val usage = ReplyUsage(input = 10, output = 20, cacheRead = 0, cacheWrite = 0, cost = 0.0)

        val rows = tokenUsageRows(model = null, usage = usage, stopReason = null, status = ReplyStatus.STOPPED)

        assertEquals(
            listOf(
                TokenUsageRow("输入 Token", "10"),
                TokenUsageRow("输出 Token", "20"),
                TokenUsageRow("结束原因", "已停止"),
            ),
            rows,
        )
    }

    @Test
    fun `a reply still streaming has no rows yet`() {
        val rows = tokenUsageRows(model = null, usage = null, stopReason = null, status = ReplyStatus.STREAMING)

        assertEquals(emptyList<TokenUsageRow>(), rows)
    }
}
