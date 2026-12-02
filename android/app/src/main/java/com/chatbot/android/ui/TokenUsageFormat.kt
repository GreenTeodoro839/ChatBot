package com.chatbot.android.ui

import com.chatbot.android.domain.ModelRef
import com.chatbot.android.domain.ReplyStatus
import com.chatbot.android.domain.ReplyStopReason
import com.chatbot.android.domain.ReplyUsage
import java.math.BigDecimal
import java.math.RoundingMode
import java.util.Locale
import kotlin.math.abs

/** Token 用量弹层里的一行：左边是名称，右边是数值。 */
internal data class TokenUsageRow(val label: String, val value: String)

/** Token 数用千分位：`1234567` 显示成 `1,234,567`。 */
internal fun formatTokenCount(count: Long): String = String.format(Locale.US, "%,d", count)

/**
 * 美元金额：保留四位有效数字，至少两位小数，最多六位小数，末尾的 0 去掉。
 * 例如 `$0.0012`、`$0.00027`、`$1.235`、`$12.35`、`$1.20`；不是有限数时显示 `—`。
 */
internal fun formatCostUsd(cost: Double): String {
    if (!cost.isFinite()) {
        return "—"
    }
    val sign = if (cost < 0.0) "-" else ""
    val amount = BigDecimal.valueOf(abs(cost))
    // 整数部分有几位（小于 1 时不是正数）：够四位有效数字要留的小数位数由它算出来。
    val integerDigits = amount.precision() - amount.scale()
    val decimals = (4 - integerDigits).coerceIn(2, 6)
    var rounded = amount.setScale(decimals, RoundingMode.HALF_UP).stripTrailingZeros()
    if (rounded.scale() < 2) {
        rounded = rounded.setScale(2)
    }
    return sign + "$" + rounded.toPlainString()
}

/** 结束原因的中文说法。手动停止和出错中断的回复没有记录原因，按回复状态说。 */
internal fun formatStopReason(reason: ReplyStopReason?, status: ReplyStatus): String = when {
    status == ReplyStatus.STOPPED -> "已停止"
    status == ReplyStatus.ERROR -> "出错中断"
    reason == ReplyStopReason.END_TURN -> "正常结束"
    reason == ReplyStopReason.MAX_TOKENS -> "达到输出上限"
    reason == ReplyStopReason.MAX_STEPS -> "达到步数上限"
    reason == ReplyStopReason.REFUSAL -> "安全拒绝"
    reason == ReplyStopReason.TOOL_USE -> "调用工具"
    else -> "未记录"
}

/**
 * Token 用量弹层里的各行，按显示顺序：
 * 模型（`供应商 / 名称`）、输入与输出 Token、缓存读取与写入（为 0 时不列）、估算费用（为 0 时不列）、结束原因。
 * 没有记录的东西不列；一行都没有时返回空列表。
 */
internal fun tokenUsageRows(
    model: ModelRef?,
    usage: ReplyUsage?,
    stopReason: ReplyStopReason?,
    status: ReplyStatus,
): List<TokenUsageRow> {
    val rows = mutableListOf<TokenUsageRow>()
    if (model != null) {
        rows += TokenUsageRow("模型", "${model.provider} / ${model.name}")
    }
    if (usage != null) {
        rows += TokenUsageRow("输入 Token", formatTokenCount(usage.input))
        rows += TokenUsageRow("输出 Token", formatTokenCount(usage.output))
        if (usage.cacheRead > 0) {
            rows += TokenUsageRow("缓存读取", formatTokenCount(usage.cacheRead))
        }
        if (usage.cacheWrite > 0) {
            rows += TokenUsageRow("缓存写入", formatTokenCount(usage.cacheWrite))
        }
        if (usage.cost > 0) {
            rows += TokenUsageRow("估算费用", formatCostUsd(usage.cost))
        }
    }
    if (stopReason != null || status == ReplyStatus.STOPPED || status == ReplyStatus.ERROR) {
        rows += TokenUsageRow("结束原因", formatStopReason(stopReason, status))
    }
    return rows
}
