package com.chatbot.android.ui.markdown

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import kotlin.math.ceil
import kotlin.math.ln
import kotlin.math.max

/**
 * 打字机节奏。
 *
 * 模型的输出是一阵一阵到的：一个 SSE 包可能带来几个字，也可能一下子带来几百字。
 * 界面不照单全收，而是按固定的节奏把「已经到齐但还没显示」的字放出来：
 *
 * - 积压不大（1～12 个字）时每秒 55 个字，大约每 16～22ms 出一个字；
 * - 积压越大放得越快，速度是积压量的 8.5 倍，所以不管来得多猛，都只会落后
 *   零点几秒，并且越追越慢，最后平滑地接到正常节奏上。
 *
 * 节奏按「时间」而不是「帧」定义，所以 60Hz 和 120Hz 的屏幕观感一致。
 */
const val TYPEWRITER_MIN_CHARS_PER_SECOND: Double = 55.0
const val TYPEWRITER_CATCH_UP_PER_SECOND: Double = 8.5

/** 当前积压下每秒放出的字数。 */
fun typewriterCharsPerSecond(displayed: Int, target: Int): Double =
    max(TYPEWRITER_MIN_CHARS_PER_SECOND, (target - displayed) * TYPEWRITER_CATCH_UP_PER_SECOND)

/** 再放出 1 个字需要等多少毫秒；没有积压时为 0。 */
fun typewriterPeriodMs(displayed: Int, target: Int): Double =
    if (target <= displayed) 0.0 else 1000.0 / typewriterCharsPerSecond(displayed, target)

/**
 * 从 [displayed] 起经过 [dtMs] 毫秒后应该显示到的长度，不会超过 [target]。
 * 目标比已经显示的还短时直接回到目标（重连回放等情况）。
 */
fun nextTypewriterLength(displayed: Int, target: Int, dtMs: Long): Int {
    if (target <= displayed) {
        return target
    }
    val backlog = target - displayed
    // 追赶阶段每一步都在变快，逐个累加的循环在积压很大时要跑很多次。
    // 放完全部积压的时间不会超过 (1000 / 8.5) * (ln(backlog) + 1) 毫秒，够用就直接到底。
    if (dtMs >= 1000.0 / TYPEWRITER_CATCH_UP_PER_SECOND * (ln(backlog.toDouble()) + 1.0)) {
        return target
    }
    var length = displayed
    var budget = dtMs.toDouble()
    while (length < target) {
        val period = typewriterPeriodMs(length, target)
        if (budget < period) {
            break
        }
        budget -= period
        length += 1
    }
    return length
}

/**
 * 把 [to] 之前刚放出的那几个字「按时长」结算掉：返回它们一共占用的毫秒数。
 * 调用方据此保留零头，下一帧继续累计，不会因为取整而变快或变慢。
 */
fun typewriterElapsedMs(from: Int, to: Int, target: Int): Double {
    var elapsed = 0.0
    for (length in from until to) {
        elapsed += typewriterPeriodMs(length, target)
    }
    return elapsed
}

/**
 * [nextTypewriterLength] 的带文本版本：不会把一个 UTF-16 代理对（emoji、扩展汉字等）
 * 拆成两半显示。算出来的长度如果正好停在高代理上，就连同后面的低代理一起放出。
 */
fun nextTypewriterLength(target: String, displayed: Int, dtMs: Long): Int {
    var length = nextTypewriterLength(displayed.coerceIn(0, target.length), target.length, dtMs)
    if (length > 0 && length < target.length && target[length - 1].isHighSurrogate()) {
        length += 1
    }
    return length
}

/**
 * 逐帧推进的打字机状态。只有 [text] 是快照状态，其余都是普通字段，
 * 由唯一的帧循环串行修改。
 */
private class TypewriterTextState {
    var text by mutableStateOf("")
        private set

    private var displayed = 0
    private var creditMs = 0.0
    private var lastFrameNanos = 0L
    private var lastTarget = ""

    /** 不再打字时对齐到最终文本，下次开始时从这里接着走。 */
    fun snap(target: String) {
        displayed = target.length
        creditMs = 0.0
        lastTarget = target
        text = target
    }

    /**
     * 目标换了：已经显示的必须仍是新目标的前缀，否则退回到两者相同的那一段，
     * 后面的内容重新按节奏打出。目标变短（重连回放）时也走这里。
     */
    private fun reconcile(target: String) {
        val shown = text
        var common = 0
        while (common < shown.length && common < target.length && shown[common] == target[common]) {
            common += 1
        }
        if (common != displayed) {
            displayed = common
            creditMs = 0.0
            text = shown.substring(0, common)
        }
    }

    /**
     * 推进到 [nowNanos] 这一刻。已经追平时不累计时间，
     * 这样新到的字仍然按节奏出现，而不是一到就全部显示。
     */
    fun frame(target: String, nowNanos: Long) {
        if (target !== lastTarget) {
            reconcile(target)
            lastTarget = target
        }
        if (lastFrameNanos == 0L) {
            lastFrameNanos = nowNanos
        }
        val dtMs = ((nowNanos - lastFrameNanos) / 1_000_000.0).coerceAtLeast(0.0)
        lastFrameNanos = nowNanos
        if (displayed == target.length) {
            creditMs = 0.0
            return
        }
        creditMs += dtMs
        val next = nextTypewriterLength(target, displayed, ceil(creditMs).toLong())
        if (next == displayed) {
            return
        }
        creditMs -= typewriterElapsedMs(displayed, next, target.length)
        displayed = next
        text = target.substring(0, displayed)
    }
}

/**
 * 打字机文本：[active] 为 true 时每个显示帧按打字机节奏逼近 [target]；
 * 为 false 时直接返回 [target]，已经结束的消息没有任何延迟。
 */
@Composable
fun rememberTypewriterText(target: String, active: Boolean): String {
    val state = remember { TypewriterTextState() }
    if (!active) {
        SideEffect { state.snap(target) }
        return target
    }
    val currentTarget by rememberUpdatedState(target)
    LaunchedEffect(state) {
        while (true) {
            withFrameNanos { now -> state.frame(currentTarget, now) }
        }
    }
    return state.text
}
